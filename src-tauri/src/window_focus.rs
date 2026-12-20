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

fn norm(p: &str) -> String {
    p.trim().replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

fn file_url_to_path(url: &str) -> Option<String> {
    let rest = url.strip_prefix("file://")?;
    let (unc, rest) = match rest.strip_prefix('/') {
        Some(r) => (false, r),
        None => (true, rest),
    };
    let bytes = rest.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() + 0 && i + 2 <= bytes.len() - 1 {
            if let Ok(v) = u8::from_str_radix(&rest[i + 1..i + 3], 16) {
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
    unsafe {
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let inited = hr.is_ok();
        let found = (|| -> Option<HWND> {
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
        })();
        let ok = found.map(bring_to_front).is_some();
        if inited {
            CoUninitialize();
        }
        ok
    }
}

fn resolve_lnk_target(lnk: &str) -> Option<String> {
    unsafe {
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let inited = hr.is_ok();
        let res = (|| -> Option<String> {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
            let file: IPersistFile = link.cast().ok()?;
            let wide: Vec<u16> = lnk.encode_utf16().chain(Some(0)).collect();
            file.Load(PCWSTR(wide.as_ptr()), STGM_READ).ok()?;
            let mut buf = [0u16; MAX_PATH as usize];
            let mut fd = WIN32_FIND_DATAW::default();
            link.GetPath(&mut buf, &mut fd, 0).ok()?;
            let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            let s = String::from_utf16_lossy(&buf[..len]);
            (!s.is_empty()).then_some(s)
        })();
        if inited {
            CoUninitialize();
        }
        res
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

fn try_focus(path: &str) -> bool {
    let p = Path::new(path);
    if p.is_dir() {
        return focus_explorer_folder(path);
    }
    let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "exe" => focus_exe_window(path),
        "lnk" => resolve_lnk_target(path)
            .filter(|t| t.to_ascii_lowercase().ends_with(".exe"))
            .map(|t| focus_exe_window(&t))
            .unwrap_or(false),
        _ => false,
    }
}

fn launch_new_instance(path: &str) -> Result<(), String> {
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
    let exe = match ext.as_str() {
        "exe" => Some(path.to_string()),
        "lnk" => resolve_lnk_target(path).filter(|t| t.to_ascii_lowercase().ends_with(".exe")),
        _ => None,
    };
    if let Some(exe_path) = exe {
        let mut cmd = Command::new(&exe_path);
        if let Some(dir) = Path::new(&exe_path).parent().filter(|d| !d.as_os_str().is_empty()) {
            cmd.current_dir(dir);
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
