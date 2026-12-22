//! Focus-or-Launch для Полки: если нужная папка/программа уже открыта — поднимаем её окно,
//! иначе запускаем как обычно. Только публичные API Windows (без хуков и инъекций).

use std::ffi::c_void;
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::Command;

use windows::core::{Interface, PCWSTR, PWSTR, VARIANT};
use windows::Win32::Foundation::{CloseHandle, BOOL, HWND, LPARAM, MAX_PATH};
use windows::Win32::Storage::FileSystem::WIN32_FIND_DATAW;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER,
    CLSCTX_LOCAL_SERVER, COINIT_APARTMENTTHREADED, STGM_READ,
};
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentProcessId, GetCurrentThreadId, OpenProcess,
    QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Shell::{
    IShellLinkW, IShellWindows, IWebBrowserApp, ShellLink, ShellWindows,
};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, EnumWindows, GetForegroundWindow, GetWindow, GetWindowTextLengthW,
    GetWindowThreadProcessId, IsIconic, IsWindowVisible, SetForegroundWindow, ShowWindow,
    GW_OWNER, SW_RESTORE,
};

pub(crate) fn norm(p: &str) -> String {
    p.trim().replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

pub(crate) fn file_url_to_path(url: &str) -> Option<String> {
    let rest = url.strip_prefix("file://")?;
    let (unc, rest) = match rest.strip_prefix('/') {
        Some(r) => (false, r),
        None => (true, rest),
    };
    let bytes = rest.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Some(v) = std::str::from_utf8(&bytes[i + 1..i + 3])
                .ok()
                .and_then(|h| u8::from_str_radix(h, 16).ok())
            {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    let s = String::from_utf8_lossy(&out).replace('/', "\\");
    Some(if unc { format!("\\\\{s}") } else { s })
}

pub(crate) struct StaComGuard(bool);

impl StaComGuard {
    pub(crate) fn new() -> Self {
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        Self(hr.is_ok())
    }
}

impl Drop for StaComGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

pub(crate) fn wide_buf_to_string(buf: &[u16]) -> String {
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..len])
}

struct LnkInfo {
    target: String,
    args: String,
    working_dir: String,
}

fn bring_to_front(hwnd: HWND) {
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        let cur = GetCurrentThreadId();
        let fg = GetForegroundWindow();
        let fg_thread = if fg.0.is_null() { 0 } else { GetWindowThreadProcessId(fg, None) };
        let attached = fg_thread != 0
            && fg_thread != cur
            && AttachThreadInput(cur, fg_thread, true).as_bool();
        let _ = BringWindowToTop(hwnd);
        let _ = SetForegroundWindow(hwnd);
        if attached {
            let _ = AttachThreadInput(cur, fg_thread, false);
        }
    }
}

fn focus_explorer_folder(target: &str) -> bool {
    let want = norm(target);
    let _com = StaComGuard::new();
    let found = unsafe {
        (|| -> Option<HWND> {
            let shell: IShellWindows =
                CoCreateInstance(&ShellWindows, None, CLSCTX_LOCAL_SERVER).ok()?;
            let count = shell.Count().ok()?;
            for i in 0..count {
                let Ok(disp) = shell.Item(&VARIANT::from(i)) else { continue };
                let Ok(app) = disp.cast::<IWebBrowserApp>() else { continue };
                let Ok(url) = app.LocationURL() else { continue };
                let Some(path) = file_url_to_path(&url.to_string()) else { continue };
                if norm(&path) == want {
                    if let Ok(h) = app.HWND() {
                        return Some(HWND(h.0 as isize as *mut c_void));
                    }
                }
            }
            None
        })()
    };
    found.map(bring_to_front).is_some()
}

fn resolve_lnk_info(lnk: &str) -> Option<LnkInfo> {
    let _com = StaComGuard::new();
    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
        let file: IPersistFile = link.cast().ok()?;
        let wide: Vec<u16> = lnk.encode_utf16().chain(Some(0)).collect();
        file.Load(PCWSTR(wide.as_ptr()), STGM_READ).ok()?;

        let mut path_buf = [0u16; MAX_PATH as usize];
        let mut fd = WIN32_FIND_DATAW::default();
        link.GetPath(&mut path_buf, &mut fd, 0).ok()?;
        let target = wide_buf_to_string(&path_buf);
        if target.is_empty() {
            return None;
        }

        let mut args_buf = [0u16; 2048];
        let args = if link.GetArguments(&mut args_buf).is_ok() {
            wide_buf_to_string(&args_buf)
        } else {
            String::new()
        };

        let mut dir_buf = [0u16; MAX_PATH as usize];
        let working_dir = if link.GetWorkingDirectory(&mut dir_buf).is_ok() {
            wide_buf_to_string(&dir_buf)
        } else {
            String::new()
        };

        Some(LnkInfo {
            target,
            args,
            working_dir,
        })
    }
}

struct FindCtx {
    want: String,
    own_pid: u32,
    found: Option<HWND>,
}

#[allow(unsafe_op_in_unsafe_fn)]
unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam.0 as *mut FindCtx);
    if !IsWindowVisible(hwnd).as_bool()
        || GetWindowTextLengthW(hwnd) == 0
        || GetWindow(hwnd, GW_OWNER).map(|h| !h.0.is_null()).unwrap_or(false)
    {
        return BOOL(1);
    }
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == 0 || pid == ctx.own_pid {
        return BOOL(1);
    }
    let Ok(proc) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
        return BOOL(1);
    };
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    let ok = QueryFullProcessImageNameW(proc, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len)
        .is_ok();
    let _ = CloseHandle(proc);
    if ok && norm(&String::from_utf16_lossy(&buf[..len as usize])) == ctx.want {
        ctx.found = Some(hwnd);
        return BOOL(0);
    }
    BOOL(1)
}

fn focus_exe_window(exe: &str) -> bool {
    let mut ctx = FindCtx { want: norm(exe), own_pid: unsafe { GetCurrentProcessId() }, found: None };
    unsafe {
        let _ = EnumWindows(Some(enum_cb), LPARAM(&mut ctx as *mut FindCtx as isize));
    }
    match ctx.found {
        Some(h) => {
            bring_to_front(h);
            true
        }
        None => false,
    }
}

pub(crate) fn resolve_exe_target_path(path: &str) -> String {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if ext == "lnk" {
        if let Some(info) = resolve_lnk_info(path) {
            if info.target.to_ascii_lowercase().ends_with(".exe") {
                return info.target;
            }
        }
    }
    path.to_string()
}

pub(crate) fn try_focus(path: &str) -> bool {
    let p = Path::new(path);
    if p.is_dir() {
        return focus_explorer_folder(path);
    }
    let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "exe" => focus_exe_window(path),
        "lnk" => resolve_lnk_info(path)
            .filter(|i| i.target.to_ascii_lowercase().ends_with(".exe"))
            .map(|i| focus_exe_window(&i.target))
            .unwrap_or(false),
        _ => false,
    }
}

pub(crate) fn launch_new_instance(path: &str) -> Result<(), String> {
    let p = Path::new(path);
    if p.is_dir() {
        let win_path = path.replace('/', "\\");
        return Command::new("explorer.exe")
            .raw_arg(format!("/n,\"{}\"", win_path))
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string());
    }
    let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let info = match ext.as_str() {
        "exe" => Some(LnkInfo {
            target: path.to_string(),
            args: String::new(),
            working_dir: String::new(),
        }),
        "lnk" => resolve_lnk_info(path).filter(|i| i.target.to_ascii_lowercase().ends_with(".exe")),
        _ => None,
    };
    if let Some(info) = info {
        let mut cmd = Command::new(&info.target);
        if !info.working_dir.is_empty() && Path::new(&info.working_dir).is_dir() {
            cmd.current_dir(&info.working_dir);
        } else if let Some(dir) = Path::new(&info.target).parent().filter(|d| !d.as_os_str().is_empty()) {
            cmd.current_dir(dir);
        }
        if !info.args.is_empty() {
            cmd.raw_arg(&info.args);
        }
        return cmd.spawn().map(|_| ()).map_err(|e| e.to_string());
    }
    crate::system_app::launch_with_shell_execute(path)
}

#[tauri::command]
pub async fn focus_or_launch_shelf_item(path: String, force_new: bool) -> Result<(), String> {
    let trimmed = path.trim().to_string();
    if trimmed.is_empty() {
        return Err("Пустой путь".into());
    }
    if force_new {
        return tauri::async_runtime::spawn_blocking(move || launch_new_instance(&trimmed))
            .await
            .map_err(|e| e.to_string())?;
    }
    let p = trimmed.clone();
    let focused = tauri::async_runtime::spawn_blocking(move || try_focus(&p))
        .await
        .unwrap_or(false);
    if focused {
        return Ok(());
    }
    crate::system_app::launch_with_shell_execute(&trimmed)
}

#[cfg(test)]
mod tests {
    use super::file_url_to_path;

    #[test]
    fn decodes_ascii_and_spaces() {
        assert_eq!(
            file_url_to_path("file:///C:/Program%20Files/My%20App").as_deref(),
            Some(r"C:\Program Files\My App")
        );
    }

    #[test]
    fn decodes_utf8_cyrillic() {
        assert_eq!(
            file_url_to_path("file:///C:/Users/%D0%9F%D0%B0%D0%BF%D0%BA%D0%B0").as_deref(),
            Some(r"C:\Users\Папка")
        );
    }

    #[test]
    fn handles_invalid_percent_before_cyrillic_without_panic() {
        assert_eq!(
            file_url_to_path("file:///C:/100%папка").as_deref(),
            Some(r"C:\100%папка")
        );
        assert_eq!(
            file_url_to_path("file:///C:/trailing%").as_deref(),
            Some(r"C:\trailing%")
        );
    }
}
