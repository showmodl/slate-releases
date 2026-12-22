//! Window Layouts for Slate v1.7.0: captures and restores user window positions
//! across monitors with DWM extended-frame shadow compensation and multi-DPI settling.
//! Uses only public Win32/DWM APIs on explicit user action (no hooks or injections).

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::mem::size_of;
use std::path::Path;
use std::time::{Duration, Instant};

use windows::core::{Interface, VARIANT};
use windows::Win32::Foundation::{
    CloseHandle, BOOL, ERROR_ACCESS_DENIED, HANDLE, HWND, LPARAM, RECT, RPC_E_CHANGED_MODE,
    S_FALSE, S_OK,
};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, GetMonitorInfoW, MonitorFromRect, MonitorFromWindow, HDC, HMONITOR,
    MONITORINFO, MONITORINFOEXW, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_LOCAL_SERVER,
    COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::Threading::{
    GetCurrentProcessId, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Shell::{IShellWindows, IWebBrowserApp, ShellWindows};
use windows::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, EnumChildWindows, EnumWindows, GetClassNameW, GetWindow,
    GetWindowLongPtrW, GetWindowLongW, GetWindowPlacement, GetWindowRect, GetWindowTextLengthW,
    GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, IsZoomed,
    SetForegroundWindow, SetWindowPlacement, SetWindowPos, ShowWindow, ASFW_ANY, GWL_EXSTYLE,
    GW_OWNER, HWND_NOTOPMOST, HWND_TOP, HWND_TOPMOST, MONITORINFOF_PRIMARY, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SW_MAXIMIZE, SW_RESTORE, SW_SHOWNORMAL, WINDOWPLACEMENT,
    WINDOWPLACEMENT_FLAGS, WPF_RESTORETOMAXIMIZED, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
    WS_EX_TOPMOST,
};

use crate::window_focus::{
    file_url_to_path, launch_new_instance, norm, resolve_exe_target_path, wide_buf_to_string,
};

fn default_true() -> bool {
    true
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RectI32 {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl From<RECT> for RectI32 {
    fn from(r: RECT) -> Self {
        Self {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowLayoutSlot {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub title: String,
    pub exe_path: String,
    #[serde(default)]
    pub is_folder: bool,
    #[serde(default)]
    pub monitor_id: Option<String>,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    #[serde(default)]
    pub maximized: bool,
    #[serde(default = "default_true")]
    pub launch_if_missing: bool,
}

#[allow(dead_code)]
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowLayoutPreset {
    pub id: String,
    pub name: String,
    pub slots: Vec<WindowLayoutSlot>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyLayoutReport {
    pub placed: usize,
    pub launched: usize,
    pub skipped_admin: usize,
    pub missing: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkMonitor {
    pub hmonitor: isize,
    pub device_id: String,
    pub rc_work: RectI32,
    pub is_primary: bool,
}

struct ProcessHandleGuard(HANDLE);

impl Drop for ProcessHandleGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

fn round4(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

pub fn rel_rect_from_work_area(visible: RectI32, rc_work: RectI32) -> (f64, f64, f64, f64) {
    let work_w = (rc_work.right - rc_work.left).max(1) as f64;
    let work_h = (rc_work.bottom - rc_work.top).max(1) as f64;

    let raw_w = (visible.right - visible.left).max(1) as f64 / work_w;
    let raw_h = (visible.bottom - visible.top).max(1) as f64 / work_h;
    let w = raw_w.clamp(0.05, 1.0);
    let h = raw_h.clamp(0.05, 1.0);

    let raw_x = (visible.left - rc_work.left) as f64 / work_w;
    let raw_y = (visible.top - rc_work.top) as f64 / work_h;
    let x = raw_x.clamp(0.0, (1.0 - w).max(0.0));
    let y = raw_y.clamp(0.0, (1.0 - h).max(0.0));

    (round4(x), round4(y), round4(w), round4(h))
}

pub fn target_window_rect_with_dwm_insets(
    rel: (f64, f64, f64, f64),
    rc_work: RectI32,
    win_rect: RectI32,
    ext_rect: RectI32,
) -> (i32, i32, i32, i32) {
    let work_w = (rc_work.right - rc_work.left).max(1) as f64;
    let work_h = (rc_work.bottom - rc_work.top).max(1) as f64;

    let w_rel = rel.2.clamp(0.05, 1.0);
    let h_rel = rel.3.clamp(0.05, 1.0);
    let x_rel = rel.0.clamp(0.0, (1.0 - w_rel).max(0.0));
    let y_rel = rel.1.clamp(0.0, (1.0 - h_rel).max(0.0));

    // Round edges independently so adjacent splits (e.g. 0.5/0.5 or 0.7/0.3) meet with 0px gap.
    let vis_left = rc_work.left + (x_rel * work_w).round() as i32;
    let vis_top = rc_work.top + (y_rel * work_h).round() as i32;
    let vis_right = rc_work.left + ((x_rel + w_rel) * work_w).round() as i32;
    let vis_bottom = rc_work.top + ((y_rel + h_rel) * work_h).round() as i32;

    let inset_left = (ext_rect.left - win_rect.left).clamp(-64, 64);
    let inset_top = (ext_rect.top - win_rect.top).clamp(-64, 64);
    let inset_right = (win_rect.right - ext_rect.right).clamp(-64, 64);
    let inset_bottom = (win_rect.bottom - ext_rect.bottom).clamp(-64, 64);

    let final_left = vis_left - inset_left;
    let final_top = vis_top - inset_top;
    let final_right = vis_right + inset_right;
    let final_bottom = vis_bottom + inset_bottom;

    let final_w = (final_right - final_left).max(120);
    let final_h = (final_bottom - final_top).max(80);
    (final_left, final_top, final_w, final_h)
}

pub fn resolve_work_monitor<'a>(
    monitors: &'a [WorkMonitor],
    monitor_id: Option<&str>,
) -> Option<&'a WorkMonitor> {
    if let Some(want) = monitor_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(found) = monitors
            .iter()
            .find(|m| m.device_id.eq_ignore_ascii_case(want))
        {
            return Some(found);
        }
    }
    monitors.iter().find(|m| m.is_primary).or_else(|| monitors.first())
}

fn query_monitor_info(hmon: HMONITOR) -> Option<WorkMonitor> {
    let mut info_ex = MONITORINFOEXW::default();
    info_ex.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    let ok = unsafe {
        GetMonitorInfoW(
            hmon,
            (&mut info_ex as *mut MONITORINFOEXW).cast::<MONITORINFO>(),
        )
        .as_bool()
    };
    if !ok {
        return None;
    }
    let device_id = wide_buf_to_string(&info_ex.szDevice);
    let is_primary = (info_ex.monitorInfo.dwFlags & MONITORINFOF_PRIMARY) != 0;
    Some(WorkMonitor {
        hmonitor: hmon.0 as isize,
        device_id,
        rc_work: info_ex.monitorInfo.rcWork.into(),
        is_primary,
    })
}

#[allow(unsafe_op_in_unsafe_fn)]
unsafe extern "system" fn mon_enum_cb(
    hmon: HMONITOR,
    _hdc: HDC,
    _rect: *mut RECT,
    lparam: LPARAM,
) -> BOOL {
    let out = &mut *(lparam.0 as *mut Vec<WorkMonitor>);
    if let Some(m) = query_monitor_info(hmon) {
        out.push(m);
    }
    BOOL(1)
}

fn collect_work_monitors() -> Vec<WorkMonitor> {
    let mut out: Vec<WorkMonitor> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            None,
            None,
            Some(mon_enum_cb),
            LPARAM(&mut out as *mut Vec<WorkMonitor> as isize),
        );
    }
    out
}

struct LocalStaGuard(bool);

impl Drop for LocalStaGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

fn collect_explorer_folders_on_sta() -> HashMap<isize, Vec<String>> {
    let mut map: HashMap<isize, Vec<String>> = HashMap::new();
    unsafe {
        let Ok(shell): Result<IShellWindows, _> =
            CoCreateInstance(&ShellWindows, None, CLSCTX_LOCAL_SERVER)
        else {
            return map;
        };
        let Ok(count) = shell.Count() else {
            return map;
        };
        for i in 0..count {
            let Ok(disp) = shell.Item(&VARIANT::from(i)) else {
                continue;
            };
            let Ok(app) = disp.cast::<IWebBrowserApp>() else {
                continue;
            };
            let Ok(url) = app.LocationURL() else {
                continue;
            };
            let Some(path) = file_url_to_path(&url.to_string()) else {
                continue;
            };
            let trimmed = path.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(h) = app.HWND() {
                let entry = map.entry(h.0 as isize).or_default();
                let key = norm(trimmed);
                if !entry.iter().any(|existing| norm(existing) == key) {
                    entry.push(trimmed.to_string());
                }
            }
        }
    }
    map
}

fn collect_explorer_folders() -> HashMap<isize, Vec<String>> {
    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    if hr == S_OK || hr == S_FALSE {
        let _guard = LocalStaGuard(true);
        return collect_explorer_folders_on_sta();
    }
    if hr == RPC_E_CHANGED_MODE {
        // Current thread is already MTA; query IShellWindows on a clean STA thread.
        return std::thread::spawn(|| {
            let inner_hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
            if inner_hr == S_OK || inner_hr == S_FALSE {
                let _guard = LocalStaGuard(true);
                collect_explorer_folders_on_sta()
            } else {
                HashMap::new()
            }
        })
        .join()
        .unwrap_or_default();
    }
    HashMap::new()
}

fn pick_best_explorer_folder(paths: &[String], window_title: &str) -> Option<String> {
    if paths.is_empty() {
        return None;
    }
    if paths.len() == 1 {
        return Some(paths[0].clone());
    }
    let clean_title = window_title.trim().to_lowercase();
    if !clean_title.is_empty() {
        let title_prefix = [" — ", " – ", " - "]
            .iter()
            .filter_map(|sep| clean_title.split_once(sep).map(|(head, _)| head.trim()))
            .min_by_key(|s| s.len())
            .unwrap_or(&clean_title);
        for p in paths {
            let folder_name = Path::new(p)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(p)
                .trim()
                .to_lowercase();
            if !folder_name.is_empty()
                && (folder_name == clean_title || folder_name == title_prefix)
            {
                return Some(p.clone());
            }
        }
    }
    Some(paths[0].clone())
}

fn get_window_class(hwnd: HWND) -> String {
    let mut buf = [0u16; 128];
    let len = unsafe { GetClassNameW(hwnd, &mut buf) };
    if len <= 0 {
        String::new()
    } else {
        String::from_utf16_lossy(&buf[..len as usize])
    }
}

fn get_window_title(hwnd: HWND) -> String {
    let len = unsafe { GetWindowTextLengthW(hwnd) };
    if len <= 0 {
        return String::new();
    }
    let mut buf = vec![0u16; len as usize + 1];
    let read = unsafe { GetWindowTextW(hwnd, &mut buf) };
    if read <= 0 {
        String::new()
    } else {
        String::from_utf16_lossy(&buf[..read as usize]).trim().to_string()
    }
}

fn is_window_cloaked(hwnd: HWND) -> bool {
    let mut cloaked: u32 = 0;
    let res = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast::<c_void>(),
            size_of::<u32>() as u32,
        )
    };
    res.is_ok() && cloaked != 0
}

fn get_window_rects(hwnd: HWND) -> Option<(RectI32, RectI32)> {
    let mut win_r = RECT::default();
    if unsafe { GetWindowRect(hwnd, &mut win_r) }.is_err() {
        return None;
    }
    let mut ext_r = RECT::default();
    let ext_ok = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut ext_r as *mut RECT).cast::<c_void>(),
            size_of::<RECT>() as u32,
        )
        .is_ok()
    };
    let win_rect = RectI32::from(win_r);
    let ext_rect = if ext_ok { RectI32::from(ext_r) } else { win_rect };
    Some((win_rect, ext_rect))
}

fn get_process_exe_path(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()? };
    let _guard = ProcessHandleGuard(handle);
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    let ok = unsafe {
        QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            windows::core::PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
        .is_ok()
    };
    if !ok || len == 0 {
        return None;
    }
    Some(String::from_utf16_lossy(&buf[..len as usize]))
}

fn is_explorer_file_window_class(class: &str) -> bool {
    matches!(class, "CabinetWClass" | "ExploreWClass")
}

fn is_explorer_file_window(hwnd: HWND) -> bool {
    is_explorer_file_window_class(&get_window_class(hwnd))
}

fn is_explorer_exe_path(path: &str) -> bool {
    let n = norm(path);
    n == "explorer.exe" || n.ends_with("\\explorer.exe")
}

fn is_ignored_window_class(class: &str) -> bool {
    matches!(
        class,
        "Progman"
            | "WorkerW"
            | "Shell_TrayWnd"
            | "Shell_SecondaryTrayWnd"
            | "NotifyIconOverflowWindow"
            | "TaskListThumbnailWnd"
            | "Windows.UI.Core.CoreWindow"
    )
}

fn should_skip_by_ex_style(ex_style: isize) -> bool {
    (ex_style & WS_EX_TOOLWINDOW.0 as isize) != 0 && (ex_style & WS_EX_APPWINDOW.0 as isize) == 0
}

fn should_skip_by_owner(has_owner: bool, owner_visible: bool, is_app_window: bool) -> bool {
    has_owner && owner_visible && !is_app_window
}

fn is_application_frame_host_exe(exe_path: &str) -> bool {
    Path::new(exe_path)
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.eq_ignore_ascii_case("applicationframehost.exe"))
        .unwrap_or(false)
}

fn exe_file_stem_lower(path: &str) -> Option<String> {
    let cleaned = path.trim().trim_matches('"').replace('/', "\\");
    Path::new(&cleaned)
        .file_stem()
        .and_then(|s| s.to_str())
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
}

struct ChildPidCtx {
    host_pid: u32,
    found_pid: Option<u32>,
}

#[allow(unsafe_op_in_unsafe_fn)]
unsafe extern "system" fn enum_uwp_child_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam.0 as *mut ChildPidCtx);
    let mut child_pid = 0u32;
    let _ = GetWindowThreadProcessId(hwnd, Some(&mut child_pid));
    if child_pid != 0 && child_pid != ctx.host_pid {
        ctx.found_pid = Some(child_pid);
        return BOOL(0);
    }
    BOOL(1)
}

fn resolve_uwp_child_pid(hwnd: HWND, host_pid: u32) -> Option<u32> {
    let mut ctx = ChildPidCtx {
        host_pid,
        found_pid: None,
    };
    unsafe {
        let _ = EnumChildWindows(
            hwnd,
            Some(enum_uwp_child_cb),
            LPARAM(&mut ctx as *mut ChildPidCtx as isize),
        );
    }
    ctx.found_pid
}

fn is_ignored_host_exe(exe_path: &str) -> bool {
    let base = Path::new(exe_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(
        base.as_str(),
        "textinputhost.exe"
            | "searchhost.exe"
            | "shellexperiencehost.exe"
            | "startmenuexperiencehost.exe"
            | "lockapp.exe"
    )
}

fn readable_app_name(exe_path: &str, title: &str, is_folder: bool) -> String {
    if is_folder {
        let name = Path::new(exe_path)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty());
        return name.unwrap_or(if title.is_empty() { exe_path } else { title }).to_string();
    }
    let stem = Path::new(exe_path)
        .file_stem()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty());
    if !title.is_empty() {
        title.to_string()
    } else {
        stem.unwrap_or(exe_path).to_string()
    }
}

#[derive(Clone, Debug)]
struct EnumeratedWindow {
    hwnd: HWND,
    title: String,
    exe_path: String,
    is_folder: bool,
    is_explorer_window: bool,
    folder_paths: Vec<String>,
}

struct EnumWinCtx {
    own_pid: u32,
    include_minimized: bool,
    explorer_folders: HashMap<isize, Vec<String>>,
    items: Vec<EnumeratedWindow>,
}

#[allow(unsafe_op_in_unsafe_fn)]
unsafe extern "system" fn enum_windows_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam.0 as *mut EnumWinCtx);
    if !IsWindowVisible(hwnd).as_bool() {
        return BOOL(1);
    }
    let iconic = IsIconic(hwnd).as_bool();
    if !ctx.include_minimized && iconic {
        return BOOL(1);
    }
    let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    let is_app_window = (ex_style & WS_EX_APPWINDOW.0 as isize) != 0;
    if should_skip_by_ex_style(ex_style) {
        return BOOL(1);
    }
    if let Ok(owner) = GetWindow(hwnd, GW_OWNER) {
        if !owner.0.is_null() {
            let owner_visible = IsWindowVisible(owner).as_bool();
            if should_skip_by_owner(true, owner_visible, is_app_window) {
                return BOOL(1);
            }
        }
    }
    // Windows 11 may DWM-cloak minimized shell/UWP windows; never drop iconic candidates during apply.
    if !iconic && is_window_cloaked(hwnd) {
        return BOOL(1);
    }
    let class = get_window_class(hwnd);
    if is_ignored_window_class(&class) {
        return BOOL(1);
    }
    let title = get_window_title(hwnd);
    if title.is_empty() {
        return BOOL(1);
    }
    let mut pid = 0u32;
    let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == 0 || pid == ctx.own_pid {
        return BOOL(1);
    }
    let mut exe_path = get_process_exe_path(pid).unwrap_or_default();
    if !exe_path.is_empty() && is_application_frame_host_exe(&exe_path) {
        if let Some(child_pid) = resolve_uwp_child_pid(hwnd, pid) {
            if child_pid == ctx.own_pid {
                return BOOL(1);
            }
            if let Some(child_exe) = get_process_exe_path(child_pid) {
                exe_path = child_exe;
            }
        }
    }
    if !exe_path.is_empty() && is_ignored_host_exe(&exe_path) {
        return BOOL(1);
    }

    let is_explorer_win = is_explorer_file_window_class(&class);
    if is_explorer_win {
        let tabs = ctx
            .explorer_folders
            .get(&(hwnd.0 as isize))
            .cloned()
            .unwrap_or_default();
        if let Some(folder_path) = pick_best_explorer_folder(&tabs, &title) {
            ctx.items.push(EnumeratedWindow {
                hwnd,
                title: readable_app_name(&folder_path, &title, true),
                exe_path: folder_path,
                is_folder: true,
                is_explorer_window: true,
                folder_paths: tabs,
            });
        } else {
            // Virtual Explorer folders ("This PC", "Home", "Network", "Recycle Bin") have no file:// URL.
            ctx.items.push(EnumeratedWindow {
                hwnd,
                title,
                exe_path: "explorer.exe".to_string(),
                is_folder: true,
                is_explorer_window: true,
                folder_paths: Vec::new(),
            });
        }
        return BOOL(1);
    }

    if !exe_path.is_empty() && is_explorer_exe_path(&exe_path) {
        return BOOL(1);
    }
    if exe_path.is_empty() {
        exe_path = title.clone();
    }

    ctx.items.push(EnumeratedWindow {
        hwnd,
        title: readable_app_name(&exe_path, &title, false),
        exe_path,
        is_folder: false,
        is_explorer_window: false,
        folder_paths: Vec::new(),
    });
    BOOL(1)
}

fn enumerate_candidate_windows(include_minimized: bool) -> Vec<EnumeratedWindow> {
    let mut ctx = EnumWinCtx {
        own_pid: unsafe { GetCurrentProcessId() },
        include_minimized,
        explorer_folders: collect_explorer_folders(),
        items: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(
            Some(enum_windows_cb),
            LPARAM(&mut ctx as *mut EnumWinCtx as isize),
        );
    }
    if include_minimized {
        let seen: HashSet<isize> = ctx.items.iter().map(|w| w.hwnd.0 as isize).collect();
        for (hwnd_raw, tabs) in &ctx.explorer_folders {
            if seen.contains(hwnd_raw) {
                continue;
            }
            let hwnd = HWND(*hwnd_raw as *mut c_void);
            if unsafe { IsWindow(hwnd).as_bool() } && is_explorer_file_window(hwnd) {
                let title = get_window_title(hwnd);
                if let Some(folder_path) = pick_best_explorer_folder(tabs, &title) {
                    ctx.items.push(EnumeratedWindow {
                        hwnd,
                        title: readable_app_name(&folder_path, &title, true),
                        exe_path: folder_path,
                        is_folder: true,
                        is_explorer_window: true,
                        folder_paths: tabs.clone(),
                    });
                }
            }
        }
    }
    ctx.items
}

fn find_matching_hwnd(
    candidates: &[EnumeratedWindow],
    used: &HashSet<isize>,
    slot: &WindowLayoutSlot,
) -> Option<HWND> {
    let is_explorer_slot = slot.is_folder || is_explorer_exe_path(&slot.exe_path);
    if is_explorer_slot {
        let unused_explorers: Vec<&EnumeratedWindow> = candidates
            .iter()
            .filter(|w| !used.contains(&(w.hwnd.0 as isize)) && w.is_explorer_window)
            .collect();

        if is_explorer_exe_path(&slot.exe_path) {
            let want_title = slot.title.trim().to_lowercase();
            return unused_explorers
                .iter()
                .find(|w| !want_title.is_empty() && w.title.trim().to_lowercase() == want_title)
                .or_else(|| unused_explorers.iter().find(|w| w.folder_paths.is_empty()))
                .or_else(|| unused_explorers.first())
                .map(|w| w.hwnd);
        }

        let want = norm(&slot.exe_path);
        if want.is_empty() {
            return None;
        }
        return unused_explorers
            .iter()
            .find(|w| {
                norm(&w.exe_path) == want || w.folder_paths.iter().any(|p| norm(p) == want)
            })
            .map(|w| w.hwnd);
    }

    let want_resolved = norm(&resolve_exe_target_path(&slot.exe_path));
    let want_raw = norm(&slot.exe_path);
    if want_resolved.is_empty() && want_raw.is_empty() {
        return None;
    }

    let unused_apps: Vec<&EnumeratedWindow> = candidates
        .iter()
        .filter(|w| !used.contains(&(w.hwnd.0 as isize)) && !w.is_folder && !w.is_explorer_window)
        .collect();

    // Pass 1: exact case-insensitive executable path match.
    if let Some(found) = unused_apps.iter().find(|w| {
        let cand = norm(&w.exe_path);
        (!want_resolved.is_empty() && cand == want_resolved)
            || (!want_raw.is_empty() && cand == want_raw)
    }) {
        return Some(found.hwnd);
    }

    // Pass 2: case-insensitive file_stem fallback (survives Electron/Discord/VS Code version folders).
    let want_stem = exe_file_stem_lower(&resolve_exe_target_path(&slot.exe_path))
        .or_else(|| exe_file_stem_lower(&slot.exe_path));
    if let Some(stem) = want_stem {
        if stem != "applicationframehost" {
            if let Some(found) = unused_apps.iter().find(|w| {
                exe_file_stem_lower(&w.exe_path).as_deref() == Some(stem.as_str())
                    && w.exe_path.contains('\\')
            }) {
                return Some(found.hwnd);
            }
        }
    }

    // Pass 3: title fallback when exe path could not be read or remained on ApplicationFrameHost.
    let want_title = slot.title.trim().to_lowercase();
    if !want_title.is_empty() {
        if let Some(found) = unused_apps.iter().find(|w| {
            let fallback_candidate = !w.exe_path.contains('\\')
                || is_application_frame_host_exe(&w.exe_path)
                || !slot.exe_path.contains('\\');
            fallback_candidate && w.title.trim().to_lowercase() == want_title
        }) {
            return Some(found.hwnd);
        }
    }

    None
}

fn launch_slot_target(slot: &WindowLayoutSlot) -> Result<(), String> {
    let trimmed = slot.exe_path.trim();
    if trimmed.is_empty() {
        return Err("Empty path".to_string());
    }
    if is_explorer_exe_path(trimmed) {
        return std::process::Command::new("explorer.exe")
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string());
    }
    launch_new_instance(trimmed).or_else(|_| crate::system_app::launch_with_shell_execute(trimmed))
}

pub fn should_maximize_slot(slot: &WindowLayoutSlot) -> bool {
    slot.maximized && slot.w >= 0.98 && slot.h >= 0.98
}

fn desired_visible_rect(rel: (f64, f64, f64, f64), rc_work: RectI32) -> RectI32 {
    let work_w = (rc_work.right - rc_work.left).max(1) as f64;
    let work_h = (rc_work.bottom - rc_work.top).max(1) as f64;

    let w_rel = rel.2.clamp(0.05, 1.0);
    let h_rel = rel.3.clamp(0.05, 1.0);
    let x_rel = rel.0.clamp(0.0, (1.0 - w_rel).max(0.0));
    let y_rel = rel.1.clamp(0.0, (1.0 - h_rel).max(0.0));

    RectI32 {
        left: rc_work.left + (x_rel * work_w).round() as i32,
        top: rc_work.top + (y_rel * work_h).round() as i32,
        right: rc_work.left + ((x_rel + w_rel) * work_w).round() as i32,
        bottom: rc_work.top + ((y_rel + h_rel) * work_h).round() as i32,
    }
}

fn is_valid_normal_window_rect(hwnd: HWND, win_r: RectI32) -> bool {
    if unsafe { IsIconic(hwnd).as_bool() || IsZoomed(hwnd).as_bool() } {
        return false;
    }
    win_r.left > -10_000
        && win_r.top > -10_000
        && (win_r.right - win_r.left) > 0
        && (win_r.bottom - win_r.top) > 0
}

fn clear_restore_to_maximized_flag(flags: u32) -> u32 {
    flags & !WPF_RESTORETOMAXIMIZED.0
}

#[allow(unsafe_op_in_unsafe_fn)]
unsafe fn restore_window_for_layout(hwnd: HWND, should_maximize: bool) {
    let was_iconic = IsIconic(hwnd).as_bool();
    let was_zoomed = IsZoomed(hwnd).as_bool();
    if !was_iconic && !was_zoomed {
        return;
    }

    if !should_maximize {
        let mut wp = WINDOWPLACEMENT {
            length: size_of::<WINDOWPLACEMENT>() as u32,
            ..Default::default()
        };
        if GetWindowPlacement(hwnd, &mut wp).is_ok() {
            wp.flags = WINDOWPLACEMENT_FLAGS(clear_restore_to_maximized_flag(wp.flags.0));
            wp.showCmd = SW_SHOWNORMAL.0 as u32;
            let _ = SetWindowPlacement(hwnd, &wp);
        }
        let _ = ShowWindow(hwnd, SW_RESTORE);
        let _ = ShowWindow(hwnd, SW_SHOWNORMAL);
        std::thread::sleep(Duration::from_millis(if was_iconic { 80 } else { 60 }));

        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
            let _ = ShowWindow(hwnd, SW_SHOWNORMAL);
            std::thread::sleep(Duration::from_millis(60));
        }
        if IsZoomed(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_SHOWNORMAL);
            std::thread::sleep(Duration::from_millis(40));
        }
    } else {
        if was_iconic {
            let _ = ShowWindow(hwnd, SW_RESTORE);
            std::thread::sleep(Duration::from_millis(60));
        }
        if IsZoomed(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_SHOWNORMAL);
            std::thread::sleep(Duration::from_millis(60));
        }
    }
}

fn position_hwnd_on_monitor(
    hwnd: HWND,
    slot: &WindowLayoutSlot,
    target_mon: &WorkMonitor,
) -> Result<(), bool> {
    let should_maximize = should_maximize_slot(slot);
    let rel = (slot.x, slot.y, slot.w, slot.h);
    let zero_r = RectI32 {
        left: 0,
        top: 0,
        right: 100,
        bottom: 100,
    };

    unsafe {
        restore_window_for_layout(hwnd, should_maximize);

        let Some((win_r, ext_r)) = get_window_rects(hwnd) else {
            return Err(false);
        };
        let mon_before = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);

        let (pass1_win, pass1_ext) = if is_valid_normal_window_rect(hwnd, win_r) {
            (win_r, ext_r)
        } else {
            (zero_r, zero_r)
        };
        let (tx, ty, tw, th) =
            target_window_rect_with_dwm_insets(rel, target_mon.rc_work, pass1_win, pass1_ext);

        if let Err(err) = SetWindowPos(hwnd, HWND_TOP, tx, ty, tw, th, SWP_NOACTIVATE) {
            let denied = err.code() == ERROR_ACCESS_DENIED.to_hresult();
            return Err(denied);
        }

        // Wait for per-monitor DPI scaling and Chromium/Electron frame layout to settle.
        std::thread::sleep(Duration::from_millis(50));

        if !should_maximize {
            if IsZoomed(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_SHOWNORMAL);
                std::thread::sleep(Duration::from_millis(30));
            }
            let mon_after = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
            let mon_changed = (mon_before.0 as isize) != (mon_after.0 as isize)
                || (mon_after.0 as isize) != target_mon.hmonitor;

            if let Some((fresh_win, fresh_ext)) = get_window_rects(hwnd) {
                let desired = desired_visible_rect(rel, target_mon.rc_work);
                let max_err = (fresh_ext.left - desired.left)
                    .abs()
                    .max((fresh_ext.top - desired.top).abs())
                    .max((fresh_ext.right - desired.right).abs())
                    .max((fresh_ext.bottom - desired.bottom).abs());

                if mon_changed || max_err > 3 {
                    let (p2_win, p2_ext) = if is_valid_normal_window_rect(hwnd, fresh_win) {
                        (fresh_win, fresh_ext)
                    } else {
                        (zero_r, zero_r)
                    };
                    let (fx, fy, fw, fh) =
                        target_window_rect_with_dwm_insets(rel, target_mon.rc_work, p2_win, p2_ext);

                    if let Err(err) = SetWindowPos(hwnd, HWND_TOP, fx, fy, fw, fh, SWP_NOACTIVATE) {
                        let denied = err.code() == ERROR_ACCESS_DENIED.to_hresult();
                        return Err(denied);
                    }
                }
            }
        } else {
            let _ = ShowWindow(hwnd, SW_MAXIMIZE);
        }
        Ok(())
    }
}

fn bring_layout_windows_to_front(placed_hwnds: &[HWND]) {
    if placed_hwnds.is_empty() {
        return;
    }
    unsafe {
        let _ = AllowSetForegroundWindow(ASFW_ANY);
        for &hwnd in placed_hwnds {
            let was_topmost = (GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOPMOST.0) != 0;
            if !was_topmost {
                let _ = SetWindowPos(
                    hwnd,
                    HWND_TOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                );
                let _ = SetWindowPos(
                    hwnd,
                    HWND_NOTOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                );
            } else {
                let _ = SetWindowPos(
                    hwnd,
                    HWND_TOP,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                );
            }
        }
        if let Some(&last_hwnd) = placed_hwnds.last() {
            let _ = SetForegroundWindow(last_hwnd);
        }
    }
}

fn is_valid_rect_coords(r: RectI32) -> bool {
    r.left > -10_000
        && r.top > -10_000
        && (r.right - r.left) > 0
        && (r.bottom - r.top) > 0
}

fn get_capture_rect_and_monitor(hwnd: HWND) -> Option<(RectI32, WorkMonitor, bool)> {
    let iconic = unsafe { IsIconic(hwnd).as_bool() };
    let zoomed = unsafe { IsZoomed(hwnd).as_bool() };

    let mut wp = WINDOWPLACEMENT {
        length: size_of::<WINDOWPLACEMENT>() as u32,
        ..Default::default()
    };
    let has_wp = unsafe { GetWindowPlacement(hwnd, &mut wp).is_ok() };
    let normal_rect = RectI32::from(wp.rcNormalPosition);

    if iconic {
        let hmon = unsafe {
            if has_wp && is_valid_rect_coords(normal_rect) {
                MonitorFromRect(&wp.rcNormalPosition, MONITOR_DEFAULTTONEAREST)
            } else {
                MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST)
            }
        };
        let mon = query_monitor_info(hmon)?;
        let rect = if has_wp && is_valid_rect_coords(normal_rect) {
            normal_rect
        } else {
            mon.rc_work
        };
        let maximized = has_wp && (wp.flags.0 & WPF_RESTORETOMAXIMIZED.0) != 0;
        return Some((rect, mon, maximized));
    }

    let hmon = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
    let mon = query_monitor_info(hmon)?;
    let ext_rect = get_window_rects(hwnd).map(|(_, ext)| ext);

    if zoomed {
        let rect = ext_rect
            .filter(|r| is_valid_rect_coords(*r))
            .or_else(|| (has_wp && is_valid_rect_coords(normal_rect)).then_some(normal_rect))
            .unwrap_or(mon.rc_work);
        return Some((rect, mon, true));
    }

    let rect = ext_rect
        .filter(|r| is_valid_rect_coords(*r))
        .or_else(|| (has_wp && is_valid_rect_coords(normal_rect)).then_some(normal_rect))?;
    Some((rect, mon, false))
}

#[tauri::command]
pub async fn capture_open_windows_layout() -> Result<Vec<WindowLayoutSlot>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let windows = enumerate_candidate_windows(true);
        let mut slots = Vec::with_capacity(windows.len());

        for (idx, item) in windows.into_iter().enumerate() {
            let Some((rect, mon, maximized)) = get_capture_rect_and_monitor(item.hwnd) else {
                continue;
            };
            let (x, y, w, h) = rel_rect_from_work_area(rect, mon.rc_work);

            slots.push(WindowLayoutSlot {
                id: format!("slot-{}-{}", idx + 1, (item.hwnd.0 as isize).unsigned_abs()),
                title: item.title,
                exe_path: item.exe_path,
                is_folder: item.is_folder,
                monitor_id: (!mon.device_id.is_empty()).then_some(mon.device_id),
                x,
                y,
                w,
                h,
                maximized,
                launch_if_missing: true,
            });
        }

        Ok(slots)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn apply_window_layout(
    app: tauri::AppHandle,
    slots: Vec<WindowLayoutSlot>,
    hide_main_after: Option<bool>,
) -> Result<ApplyLayoutReport, String> {
    let report = tauri::async_runtime::spawn_blocking(move || {
        let monitors = collect_work_monitors();
        if monitors.is_empty() {
            return ApplyLayoutReport {
                missing: slots.len(),
                ..ApplyLayoutReport::default()
            };
        }

        let mut report = ApplyLayoutReport::default();
        let mut used_hwnds: HashSet<isize> = HashSet::new();
        let mut placed_hwnds: Vec<HWND> = Vec::new();
        let mut candidates = enumerate_candidate_windows(true);

        for slot in &slots {
            let Some(target_mon) = resolve_work_monitor(&monitors, slot.monitor_id.as_deref())
            else {
                report.missing += 1;
                continue;
            };

            let mut was_launched = false;
            let mut target_hwnd = find_matching_hwnd(&candidates, &used_hwnds, slot);

            if target_hwnd.is_none() && slot.launch_if_missing {
                if launch_slot_target(slot).is_ok() {
                    let deadline = Instant::now() + Duration::from_millis(2500);
                    while Instant::now() < deadline {
                        std::thread::sleep(Duration::from_millis(120));
                        candidates = enumerate_candidate_windows(true);
                        if let Some(found) = find_matching_hwnd(&candidates, &used_hwnds, slot) {
                            target_hwnd = Some(found);
                            was_launched = true;
                            break;
                        }
                    }
                }
            }

            let Some(hwnd) = target_hwnd else {
                report.missing += 1;
                continue;
            };

            used_hwnds.insert(hwnd.0 as isize);
            match position_hwnd_on_monitor(hwnd, slot, target_mon) {
                Ok(()) => {
                    placed_hwnds.push(hwnd);
                    if was_launched {
                        report.launched += 1;
                    } else {
                        report.placed += 1;
                    }
                }
                Err(true) => {
                    report.skipped_admin += 1;
                }
                Err(false) => {
                    report.missing += 1;
                }
            }
        }

        // Raise the entire layout group ABOVE background apps BEFORE hiding Slate.
        if !placed_hwnds.is_empty() {
            bring_layout_windows_to_front(&placed_hwnds);
            std::thread::sleep(Duration::from_millis(30));
        }

        report
    })
    .await
    .map_err(|e| e.to_string())?;

    if hide_main_after.unwrap_or(false) && (report.placed > 0 || report.launched > 0) {
        crate::system_app::hide_main_window_to_tray(&app);
    }

    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::{
        rel_rect_from_work_area, resolve_work_monitor, target_window_rect_with_dwm_insets, RectI32,
        WorkMonitor,
    };

    #[test]
    fn converts_pixels_to_clamped_work_area_fractions() {
        let work = RectI32 {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1032,
        };
        let left_half = RectI32 {
            left: 0,
            top: 0,
            right: 960,
            bottom: 1032,
        };
        let (x, y, w, h) = rel_rect_from_work_area(left_half, work);
        assert_eq!((x, y, w, h), (0.0, 0.0, 0.5, 1.0));

        // Out-of-bounds window is clamped cleanly to 0.0..=1.0.
        let overflow = RectI32 {
            left: -200,
            top: -50,
            right: 2500,
            bottom: 1200,
        };
        assert_eq!(rel_rect_from_work_area(overflow, work), (0.0, 0.0, 1.0, 1.0));
    }

    #[test]
    fn compensates_dwm_extended_frame_insets_without_gaps() {
        let work = RectI32 {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1032,
        };
        // Typical Windows 11 window with 7px invisible left/right/bottom drop shadow.
        let win_rect = RectI32 {
            left: 93,
            top: 100,
            right: 907,
            bottom: 707,
        };
        let ext_rect = RectI32 {
            left: 100,
            top: 100,
            right: 900,
            bottom: 700,
        };

        let left = target_window_rect_with_dwm_insets((0.0, 0.0, 0.5, 1.0), work, win_rect, ext_rect);
        let right = target_window_rect_with_dwm_insets((0.5, 0.0, 0.5, 1.0), work, win_rect, ext_rect);

        assert_eq!(left, (-7, 0, 974, 1039));
        assert_eq!(right, (953, 0, 974, 1039));
        // Visible inner edge of left (left.0 + 7 + left.2 - 14) meets visible edge of right (right.0 + 7).
        assert_eq!((left.0 + 7) + (left.2 - 14), right.0 + 7);
    }

    #[test]
    fn handles_negative_coordinates_on_left_and_upper_monitors() {
        let left_mon = RectI32 {
            left: -1920,
            top: -120,
            right: 0,
            bottom: 912,
        };
        let win = RectI32 {
            left: -1927,
            top: -120,
            right: -953,
            bottom: 919,
        };
        let ext = RectI32 {
            left: -1920,
            top: -120,
            right: -960,
            bottom: 912,
        };
        let rel = rel_rect_from_work_area(ext, left_mon);
        assert_eq!(rel, (0.0, 0.0, 0.5, 1.0));

        let placed = target_window_rect_with_dwm_insets(rel, left_mon, win, ext);
        assert_eq!(placed, (-1927, -120, 974, 1039));
    }

    #[test]
    fn resolves_saved_monitor_or_falls_back_to_primary() {
        let monitors = vec![
            WorkMonitor {
                hmonitor: 1,
                device_id: r"\\.\DISPLAY2".to_string(),
                rc_work: RectI32 {
                    left: -1920,
                    top: 0,
                    right: 0,
                    bottom: 1080,
                },
                is_primary: false,
            },
            WorkMonitor {
                hmonitor: 2,
                device_id: r"\\.\DISPLAY1".to_string(),
                rc_work: RectI32 {
                    left: 0,
                    top: 0,
                    right: 1920,
                    bottom: 1032,
                },
                is_primary: true,
            },
        ];

        assert_eq!(
            resolve_work_monitor(&monitors, Some(r"\\.\display2"))
                .unwrap()
                .hmonitor,
            1
        );
        // Disconnected monitor falls back gracefully to primary.
        assert_eq!(
            resolve_work_monitor(&monitors, Some(r"\\.\DISPLAY9"))
                .unwrap()
                .hmonitor,
            2
        );
        assert_eq!(resolve_work_monitor(&monitors, None).unwrap().hmonitor, 2);
    }

    #[test]
    fn should_maximize_requires_near_full_work_area() {
        let base = super::WindowLayoutSlot {
            id: "s1".to_string(),
            title: "Opera".to_string(),
            exe_path: r"C:\opera.exe".to_string(),
            is_folder: false,
            monitor_id: None,
            x: 0.0,
            y: 0.0,
            w: 0.5,
            h: 1.0,
            maximized: true,
            launch_if_missing: true,
        };
        assert!(!super::should_maximize_slot(&base));

        let full = super::WindowLayoutSlot {
            w: 1.0,
            h: 1.0,
            maximized: true,
            ..base.clone()
        };
        assert!(super::should_maximize_slot(&full));

        let non_max_full = super::WindowLayoutSlot {
            w: 1.0,
            h: 1.0,
            maximized: false,
            ..base
        };
        assert!(!super::should_maximize_slot(&non_max_full));
    }

    #[test]
    fn clears_restore_to_maximized_placement_flag() {
        use windows::Win32::UI::WindowsAndMessaging::WPF_RESTORETOMAXIMIZED;
        assert_eq!(
            super::clear_restore_to_maximized_flag(WPF_RESTORETOMAXIMIZED.0 | 0x0001),
            0x0001
        );
        assert_eq!(
            super::clear_restore_to_maximized_flag(WPF_RESTORETOMAXIMIZED.0),
            0
        );
    }

    #[test]
    fn distinguishes_explorer_file_windows_from_shell_chrome() {
        assert!(super::is_explorer_file_window_class("CabinetWClass"));
        assert!(super::is_explorer_file_window_class("ExploreWClass"));
        assert!(!super::is_explorer_file_window_class("Progman"));
        assert!(!super::is_explorer_file_window_class("Shell_TrayWnd"));

        assert!(super::is_ignored_window_class("Progman"));
        assert!(super::is_ignored_window_class("WorkerW"));
        assert!(super::is_ignored_window_class("Shell_TrayWnd"));
        assert!(super::is_ignored_window_class("Shell_SecondaryTrayWnd"));
        assert!(super::is_ignored_window_class("NotifyIconOverflowWindow"));
        assert!(super::is_ignored_window_class("TaskListThumbnailWnd"));
        assert!(!super::is_ignored_window_class("CabinetWClass"));
    }

    #[test]
    fn picks_matching_explorer_tab_and_matches_virtual_and_multitab_slots() {
        use std::collections::HashSet;
        use std::ffi::c_void;
        use windows::Win32::Foundation::HWND;

        let tabs = vec![r"C:\Projects\alpha".to_string(), r"C:\slate\slate".to_string()];
        assert_eq!(
            super::pick_best_explorer_folder(&tabs, "slate — File Explorer").as_deref(),
            Some(r"C:\slate\slate")
        );
        assert_eq!(
            super::pick_best_explorer_folder(&tabs, "Other Title").as_deref(),
            Some(r"C:\Projects\alpha")
        );
        assert_eq!(super::pick_best_explorer_folder(&[], "This PC"), None);

        let h_multitab = HWND(101 as *mut c_void);
        let h_virtual = HWND(202 as *mut c_void);
        let h_app = HWND(303 as *mut c_void);
        let candidates = vec![
            super::EnumeratedWindow {
                hwnd: h_app,
                title: "VS Code".to_string(),
                exe_path: r"C:\Apps\Code.exe".to_string(),
                is_folder: false,
                is_explorer_window: false,
                folder_paths: Vec::new(),
            },
            super::EnumeratedWindow {
                hwnd: h_multitab,
                title: "alpha".to_string(),
                exe_path: r"C:\Projects\alpha".to_string(),
                is_folder: true,
                is_explorer_window: true,
                folder_paths: tabs,
            },
            super::EnumeratedWindow {
                hwnd: h_virtual,
                title: "This PC".to_string(),
                exe_path: "explorer.exe".to_string(),
                is_folder: true,
                is_explorer_window: true,
                folder_paths: Vec::new(),
            },
        ];

        let used = HashSet::new();
        let slot_tab = super::WindowLayoutSlot {
            id: "1".to_string(),
            title: "slate".to_string(),
            exe_path: r"C:\slate\slate".to_string(),
            is_folder: true,
            monitor_id: None,
            x: 0.0,
            y: 0.0,
            w: 0.5,
            h: 1.0,
            maximized: false,
            launch_if_missing: true,
        };
        assert_eq!(super::find_matching_hwnd(&candidates, &used, &slot_tab), Some(h_multitab));

        let slot_virtual = super::WindowLayoutSlot {
            id: "2".to_string(),
            title: "This PC".to_string(),
            exe_path: "explorer.exe".to_string(),
            is_folder: true,
            ..slot_tab.clone()
        };
        assert_eq!(super::find_matching_hwnd(&candidates, &used, &slot_virtual), Some(h_virtual));
    }

    #[test]
    fn filters_toolwindow_and_owner_without_dropping_appwindow_or_hidden_owner() {
        use windows::Win32::UI::WindowsAndMessaging::{WS_EX_APPWINDOW, WS_EX_TOOLWINDOW};

        assert!(super::should_skip_by_ex_style(WS_EX_TOOLWINDOW.0 as isize));
        assert!(!super::should_skip_by_ex_style(
            (WS_EX_TOOLWINDOW.0 | WS_EX_APPWINDOW.0) as isize
        ));
        assert!(!super::should_skip_by_ex_style(0));

        // Drop owned child popups only when owner is visible and child lacks WS_EX_APPWINDOW.
        assert!(super::should_skip_by_owner(true, true, false));
        assert!(!super::should_skip_by_owner(true, false, false));
        assert!(!super::should_skip_by_owner(true, true, true));
        assert!(!super::should_skip_by_owner(false, true, false));
    }

    #[test]
    fn matches_exe_case_insensitively_and_falls_back_to_file_stem_on_version_change() {
        use std::collections::HashSet;
        use std::ffi::c_void;
        use windows::Win32::Foundation::HWND;

        let h_discord_new = HWND(401 as *mut c_void);
        let h_elevated = HWND(402 as *mut c_void);
        let h_exact = HWND(403 as *mut c_void);
        let candidates = vec![
            super::EnumeratedWindow {
                hwnd: h_discord_new,
                title: "Discord".to_string(),
                exe_path: r"C:\Users\Me\AppData\Local\Discord\app-1.0.9165\DISCORD.EXE".to_string(),
                is_folder: false,
                is_explorer_window: false,
                folder_paths: Vec::new(),
            },
            super::EnumeratedWindow {
                hwnd: h_elevated,
                title: "Admin Tool".to_string(),
                exe_path: "Admin Tool".to_string(),
                is_folder: false,
                is_explorer_window: false,
                folder_paths: Vec::new(),
            },
            super::EnumeratedWindow {
                hwnd: h_exact,
                title: "Other Discord".to_string(),
                exe_path: r"C:\Users\Me\AppData\Local\Discord\app-1.0.9100\Discord.exe".to_string(),
                is_folder: false,
                is_explorer_window: false,
                folder_paths: Vec::new(),
            },
        ];

        let used = HashSet::new();
        let slot_exact = super::WindowLayoutSlot {
            id: "d1".to_string(),
            title: "Discord".to_string(),
            exe_path: r"c:\users\me\appdata\local\discord\app-1.0.9100\discord.exe".to_string(),
            is_folder: false,
            monitor_id: None,
            x: 0.0,
            y: 0.0,
            w: 0.5,
            h: 1.0,
            maximized: false,
            launch_if_missing: true,
        };
        assert_eq!(super::find_matching_hwnd(&candidates, &used, &slot_exact), Some(h_exact));

        // When exact path moved after auto-update, file_stem fallback finds the new version.
        let slot_updated = super::WindowLayoutSlot {
            exe_path: r"C:\Users\Me\AppData\Local\Discord\app-1.0.9000\Discord.exe".to_string(),
            ..slot_exact.clone()
        };
        assert_eq!(
            super::find_matching_hwnd(&candidates, &used, &slot_updated),
            Some(h_discord_new)
        );

        // Unreadable exe path falls back by case-insensitive title.
        let slot_elevated = super::WindowLayoutSlot {
            title: "admin tool".to_string(),
            exe_path: "Admin Tool".to_string(),
            ..slot_exact
        };
        assert_eq!(
            super::find_matching_hwnd(&candidates, &used, &slot_elevated),
            Some(h_elevated)
        );
    }
}
