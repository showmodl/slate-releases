//! Unified read-only Win32 window core for Slate v2.9.0+.
//! Centralizes window visibility/cloak/UWP helpers, monitor queries, `PKEY_AppUserModel_ID`,
//! elevation checks, and an event-driven `SetWinEventHook` foreground watcher (0% idle CPU).

use serde::Serialize;
use std::collections::VecDeque;

pub const MAX_MRU_ENTRIES: usize = 64;

pub fn mru_touch(ring: &mut VecDeque<isize>, hwnd: isize, cap: usize) {
    if hwnd == 0 || cap == 0 {
        return;
    }
    ring.retain(|&h| h != hwnd);
    ring.push_front(hwnd);
    if ring.len() > cap {
        ring.truncate(cap);
    }
}

pub fn mru_remove(ring: &mut VecDeque<isize>, hwnd: isize) {
    ring.retain(|&h| h != hwnd);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RectI32 {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkMonitor {
    pub hmonitor: isize,
    pub device_id: String,
    pub rc_work: RectI32,
    pub is_primary: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct WindowSnapshot {
    pub hwnd: isize,
    pub pid: u32,
    pub process_name: String,
    pub exe_path: Option<String>,
    pub window_title: String,
    pub aumid: Option<String>,
    pub is_elevated: bool,
    pub is_cloaked: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForegroundSnapshot {
    pub hwnd: isize,
    pub process_name: String,
    pub window_title: String,
    pub aumid: Option<String>,
}

pub fn foreground_snapshot_changed(prev: &ForegroundSnapshot, next: &ForegroundSnapshot) -> bool {
    (prev.hwnd, prev.process_name.as_str(), prev.window_title.as_str())
        != (next.hwnd, next.process_name.as_str(), next.window_title.as_str())
}

pub fn extract_exe_basename(path: &str) -> String {
    let trimmed = path.trim().trim_matches('"');
    if trimmed.is_empty() {
        return String::new();
    }
    trimmed
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(trimmed)
        .trim()
        .to_string()
}

pub fn is_explorer_file_window_class(class: &str) -> bool {
    matches!(class, "CabinetWClass" | "ExploreWClass")
}

pub fn is_ignored_window_class(class: &str) -> bool {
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

#[cfg(windows)]
pub fn should_skip_by_ex_style(ex_style: isize) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{WS_EX_APPWINDOW, WS_EX_TOOLWINDOW};
    (ex_style & WS_EX_TOOLWINDOW.0 as isize) != 0 && (ex_style & WS_EX_APPWINDOW.0 as isize) == 0
}

#[cfg(not(windows))]
pub fn should_skip_by_ex_style(_ex_style: isize) -> bool {
    false
}

pub fn should_skip_by_owner(has_owner: bool, owner_visible: bool, is_app_window: bool) -> bool {
    has_owner && owner_visible && !is_app_window
}

pub fn is_application_frame_host_exe(exe_path: &str) -> bool {
    std::path::Path::new(exe_path)
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.eq_ignore_ascii_case("applicationframehost.exe"))
        .unwrap_or(false)
}

pub fn is_ignored_host_exe(exe_path: &str) -> bool {
    let base = std::path::Path::new(exe_path)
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
    monitors
        .iter()
        .find(|m| m.is_primary)
        .or_else(|| monitors.first())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WinEventKind {
    Foreground,
    MoveSizeEnd,
    MinimizeStart,
    MinimizeEnd,
    Created,
    Destroyed,
    NameChange,
    Cloaked,
    Uncloaked,
}

pub const EVT_SYSTEM_FOREGROUND: u32 = 0x0003;
pub const EVT_SYSTEM_MOVESIZEEND: u32 = 0x000B;
pub const EVT_SYSTEM_MINIMIZESTART: u32 = 0x0016;
pub const EVT_SYSTEM_MINIMIZEEND: u32 = 0x0017;
pub const EVT_OBJECT_CREATE: u32 = 0x8000;
pub const EVT_OBJECT_DESTROY: u32 = 0x8001;
pub const EVT_OBJECT_NAMECHANGE: u32 = 0x800C;
pub const EVT_OBJECT_CLOAKED: u32 = 0x8017;
pub const EVT_OBJECT_UNCLOAKED: u32 = 0x8018;
pub const OBJID_WINDOW_RAW: i32 = 0;
pub const CHILDID_SELF_RAW: i32 = 0;

/// Strict zero-syscall filter run directly inside the `SetWinEventHook` callback.
pub fn should_accept_win_event(
    event: u32,
    hwnd_raw: isize,
    id_object: i32,
    id_child: i32,
    current_fg_hwnd: isize,
) -> Option<WinEventKind> {
    if hwnd_raw == 0 {
        return None;
    }
    match event {
        EVT_SYSTEM_FOREGROUND => Some(WinEventKind::Foreground),
        EVT_SYSTEM_MOVESIZEEND => Some(WinEventKind::MoveSizeEnd),
        EVT_SYSTEM_MINIMIZESTART => Some(WinEventKind::MinimizeStart),
        EVT_SYSTEM_MINIMIZEEND => Some(WinEventKind::MinimizeEnd),
        EVT_OBJECT_CREATE => (id_object == OBJID_WINDOW_RAW && id_child == CHILDID_SELF_RAW)
            .then_some(WinEventKind::Created),
        EVT_OBJECT_DESTROY => (id_object == OBJID_WINDOW_RAW && id_child == CHILDID_SELF_RAW)
            .then_some(WinEventKind::Destroyed),
        EVT_OBJECT_NAMECHANGE => {
            if id_object != OBJID_WINDOW_RAW || id_child != CHILDID_SELF_RAW {
                return None;
            }
            if current_fg_hwnd == 0 || hwnd_raw != current_fg_hwnd {
                return None;
            }
            Some(WinEventKind::NameChange)
        }
        EVT_OBJECT_CLOAKED => (id_object == OBJID_WINDOW_RAW && id_child == CHILDID_SELF_RAW)
            .then_some(WinEventKind::Cloaked),
        EVT_OBJECT_UNCLOAKED => (id_object == OBJID_WINDOW_RAW && id_child == CHILDID_SELF_RAW)
            .then_some(WinEventKind::Uncloaked),
        _ => None,
    }
}

#[cfg(windows)]
mod win_impl {
    use super::{
        extract_exe_basename, foreground_snapshot_changed, is_application_frame_host_exe,
        is_explorer_file_window_class, is_ignored_host_exe, is_ignored_window_class, mru_remove,
        mru_touch, should_accept_win_event, should_skip_by_ex_style, should_skip_by_owner,
        ForegroundSnapshot, RectI32, WinEventKind, WindowSnapshot, WorkMonitor,
        EVT_OBJECT_CLOAKED, EVT_OBJECT_CREATE, EVT_OBJECT_DESTROY, EVT_OBJECT_NAMECHANGE,
        EVT_OBJECT_UNCLOAKED, EVT_SYSTEM_FOREGROUND, EVT_SYSTEM_MINIMIZEEND,
        EVT_SYSTEM_MINIMIZESTART, EVT_SYSTEM_MOVESIZEEND, MAX_MRU_ENTRIES,
    };
    use std::collections::{HashMap, VecDeque};
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, Ordering};
    use std::sync::{Mutex, OnceLock};
    use tauri::{Emitter, Manager};
    use tokio::sync::{mpsc, watch};
    use windows::core::{GUID, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, BOOL, ERROR_ACCESS_DENIED, HANDLE, HWND, LPARAM, RECT, S_FALSE, S_OK, WPARAM,
    };
    use windows::Win32::Graphics::Dwm::{
        DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
    };
    use windows::Win32::Graphics::Gdi::{
        EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO, MONITORINFOEXW,
    };
    use windows::Win32::Security::{
        GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
    };
    use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
    use windows::Win32::System::Com::{
        CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::System::Threading::{
        GetCurrentProcessId, GetCurrentThreadId, OpenProcess, OpenProcessToken,
        QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
    use windows::Win32::UI::Shell::PropertiesSystem::{
        IPropertyStore, SHGetPropertyStoreForWindow, PROPERTYKEY,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, EnumChildWindows, EnumWindows, GetClassNameW, GetForegroundWindow,
        GetMessageW, GetWindow, GetWindowLongPtrW, GetWindowRect, GetWindowTextLengthW,
        GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, PeekMessageW,
        PostThreadMessageW, TranslateMessage, GWL_EXSTYLE, GW_OWNER, MONITORINFOF_PRIMARY, MSG,
        PM_NOREMOVE, WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS, WM_QUIT, WS_EX_APPWINDOW,
    };

    const PKEY_APP_USER_MODEL_ID: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0x9f4c2855_9f79_4b39_a8d0_e1d42de1d5f3),
        pid: 5,
    };
    const MAX_LIFECYCLE_ENTRIES: usize = 512;
    const EVENT_QUEUE_CAPACITY: usize = 256;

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

    pub(crate) struct ProcessHandleGuard(pub(crate) HANDLE);

    impl Drop for ProcessHandleGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    struct ThreadComGuard(bool);

    impl ThreadComGuard {
        fn init() -> Self {
            let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
            Self(hr == S_OK || hr == S_FALSE)
        }
    }

    impl Drop for ThreadComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    struct WinEventHooksGuard(Vec<HWINEVENTHOOK>);

    impl Drop for WinEventHooksGuard {
        fn drop(&mut self) {
            for hook in self.0.drain(..) {
                if !hook.is_invalid() {
                    unsafe {
                        let _ = UnhookWinEvent(hook);
                    }
                }
            }
        }
    }

    #[derive(Clone, Copy, Debug)]
    struct RawWinEvent {
        kind: WinEventKind,
        hwnd: isize,
    }

    #[allow(dead_code)]
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub struct WindowLifecycleEntry {
        pub last_event: WinEventKind,
        pub is_cloaked: bool,
        pub is_minimized: bool,
    }

    static FOREGROUND_WATCH: OnceLock<(
        watch::Sender<ForegroundSnapshot>,
        watch::Receiver<ForegroundSnapshot>,
    )> = OnceLock::new();
    static CURRENT_FG_HWND: AtomicIsize = AtomicIsize::new(0);
    static EVENT_TX: OnceLock<mpsc::Sender<RawWinEvent>> = OnceLock::new();
    static HOOK_THREAD_ID: AtomicU32 = AtomicU32::new(0);
    static WATCHER_STARTED: AtomicBool = AtomicBool::new(false);
    static LIFECYCLE_REGISTRY: OnceLock<Mutex<HashMap<isize, WindowLifecycleEntry>>> =
        OnceLock::new();
    static MRU_HWNDS: OnceLock<Mutex<VecDeque<isize>>> = OnceLock::new();

    fn fg_watch() -> &'static (
        watch::Sender<ForegroundSnapshot>,
        watch::Receiver<ForegroundSnapshot>,
    ) {
        FOREGROUND_WATCH.get_or_init(|| watch::channel(ForegroundSnapshot::default()))
    }

    fn lifecycle_registry() -> &'static Mutex<HashMap<isize, WindowLifecycleEntry>> {
        LIFECYCLE_REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
    }

    fn mru_ring() -> &'static Mutex<VecDeque<isize>> {
        MRU_HWNDS.get_or_init(|| Mutex::new(VecDeque::with_capacity(MAX_MRU_ENTRIES)))
    }

    fn record_mru_hwnd(hwnd: isize) {
        if let Ok(mut ring) = mru_ring().lock() {
            mru_touch(&mut ring, hwnd, MAX_MRU_ENTRIES);
        }
    }

    fn remove_mru_hwnd(hwnd: isize) {
        if let Ok(mut ring) = mru_ring().lock() {
            mru_remove(&mut ring, hwnd);
        }
    }

    pub fn get_mru_hwnds() -> Vec<isize> {
        mru_ring()
            .lock()
            .map(|r| r.iter().copied().collect())
            .unwrap_or_default()
    }

    fn wide_buf_to_string(buf: &[u16]) -> String {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..len])
    }

    pub(crate) fn get_window_class(hwnd: HWND) -> String {
        let mut buf = [0u16; 128];
        let len = unsafe { GetClassNameW(hwnd, &mut buf) };
        if len <= 0 {
            String::new()
        } else {
            String::from_utf16_lossy(&buf[..len as usize])
        }
    }

    pub(crate) fn get_window_title(hwnd: HWND) -> String {
        let len = unsafe { GetWindowTextLengthW(hwnd) };
        if len <= 0 {
            return String::new();
        }
        let cap = (len as usize).saturating_add(1).min(1024);
        let mut buf = vec![0u16; cap];
        let read = unsafe { GetWindowTextW(hwnd, &mut buf) };
        if read <= 0 {
            String::new()
        } else {
            let n = (read as usize).min(buf.len());
            String::from_utf16_lossy(&buf[..n]).trim().to_string()
        }
    }

    pub(crate) fn is_window_cloaked(hwnd: HWND) -> bool {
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

    pub(crate) fn get_window_rects(hwnd: HWND) -> Option<(RectI32, RectI32)> {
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
        let ext_rect = if ext_ok {
            RectI32::from(ext_r)
        } else {
            win_rect
        };
        Some((win_rect, ext_rect))
    }

    pub(crate) fn get_process_exe_path(pid: u32) -> Option<String> {
        if pid == 0 {
            return None;
        }
        let handle =
            unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()? };
        let _guard = ProcessHandleGuard(handle);
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = unsafe {
            QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len)
                .is_ok()
        };
        if !ok || len == 0 {
            return None;
        }
        let n = (len as usize).min(buf.len());
        Some(String::from_utf16_lossy(&buf[..n]))
    }

    pub(crate) fn is_explorer_file_window(hwnd: HWND) -> bool {
        is_explorer_file_window_class(&get_window_class(hwnd))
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

    pub(crate) fn resolve_uwp_child_pid(hwnd: HWND, host_pid: u32) -> Option<u32> {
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

    pub(crate) fn resolve_effective_window_pid_and_exe(hwnd: HWND) -> (u32, Option<String>) {
        let mut pid = 0u32;
        unsafe {
            let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        if pid == 0 {
            return (0, None);
        }
        let mut exe_path = get_process_exe_path(pid);
        if let Some(ref p) = exe_path
            && is_application_frame_host_exe(p)
            && let Some(child_pid) = resolve_uwp_child_pid(hwnd, pid)
        {
            pid = child_pid;
            if let Some(child_exe) = get_process_exe_path(child_pid) {
                exe_path = Some(child_exe);
            }
        }
        (pid, exe_path)
    }

    pub(crate) fn query_monitor_info(hmon: HMONITOR) -> Option<WorkMonitor> {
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

    pub(crate) fn collect_work_monitors() -> Vec<WorkMonitor> {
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

    /// Reads `PKEY_AppUserModel_ID` from a window's property store (distinguishes Chrome/Edge `--app=` windows).
    pub(crate) fn get_window_aumid(hwnd: HWND) -> Option<String> {
        if hwnd.0.is_null() {
            return None;
        }
        let _com = ThreadComGuard::init();
        unsafe {
            let store: IPropertyStore = SHGetPropertyStoreForWindow(hwnd).ok()?;
            let prop = store.GetValue(&PKEY_APP_USER_MODEL_ID).ok()?;
            if prop.is_empty() {
                return None;
            }
            let pwstr = PropVariantToStringAlloc(&prop).ok()?;
            if pwstr.0.is_null() {
                return None;
            }
            let text = pwstr.to_string().ok();
            CoTaskMemFree(Some(pwstr.0.cast::<c_void>()));
            text.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
        }
    }

    /// Returns `true` if `pid` runs elevated or cannot be queried due to `ERROR_ACCESS_DENIED` (UIPI).
    #[allow(dead_code)]
    pub fn is_process_elevated(pid: u32) -> bool {
        if pid == 0 {
            return false;
        }
        let handle = match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
            Ok(h) => h,
            Err(e) => return e.code() == ERROR_ACCESS_DENIED.to_hresult(),
        };
        let _proc_guard = ProcessHandleGuard(handle);

        let mut token = HANDLE::default();
        if let Err(e) = unsafe { OpenProcessToken(handle, TOKEN_QUERY, &mut token) } {
            return e.code() == ERROR_ACCESS_DENIED.to_hresult();
        }
        let _tok_guard = ProcessHandleGuard(token);

        let mut elev = TOKEN_ELEVATION::default();
        let mut ret_len = 0u32;
        let ok = unsafe {
            GetTokenInformation(
                token,
                TokenElevation,
                Some((&mut elev as *mut TOKEN_ELEVATION).cast::<c_void>()),
                size_of::<TOKEN_ELEVATION>() as u32,
                &mut ret_len,
            )
            .is_ok()
        };
        ok && elev.TokenIsElevated != 0
    }

    #[derive(Clone, Debug)]
    pub(crate) struct EnumeratedUserWindow {
        pub hwnd: HWND,
        pub pid: u32,
        pub class: String,
        pub title: String,
        pub exe_path: Option<String>,
        pub is_cloaked: bool,
        #[allow(dead_code)]
        pub is_iconic: bool,
    }

    struct EnumRawCtx {
        own_pid: u32,
        include_minimized: bool,
        items: Vec<EnumeratedUserWindow>,
    }

    #[allow(unsafe_op_in_unsafe_fn)]
    unsafe extern "system" fn enum_raw_windows_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam.0 as *mut EnumRawCtx);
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
        if let Ok(owner) = GetWindow(hwnd, GW_OWNER)
            && !owner.0.is_null()
        {
            let owner_visible = IsWindowVisible(owner).as_bool();
            if should_skip_by_owner(true, owner_visible, is_app_window) {
                return BOOL(1);
            }
        }
        // Windows 11 may DWM-cloak minimized shell/UWP windows; never drop iconic candidates.
        let cloaked = is_window_cloaked(hwnd);
        if !iconic && cloaked {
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
        let (pid, exe_path) = resolve_effective_window_pid_and_exe(hwnd);
        if pid == 0 || pid == ctx.own_pid {
            return BOOL(1);
        }
        if let Some(ref p) = exe_path
            && is_ignored_host_exe(p)
        {
            return BOOL(1);
        }

        ctx.items.push(EnumeratedUserWindow {
            hwnd,
            pid,
            class,
            title,
            exe_path,
            is_cloaked: cloaked,
            is_iconic: iconic,
        });
        BOOL(1)
    }

    pub(crate) fn enumerate_raw_user_windows(include_minimized: bool) -> Vec<EnumeratedUserWindow> {
        let mut ctx = EnumRawCtx {
            own_pid: unsafe { GetCurrentProcessId() },
            include_minimized,
            items: Vec::new(),
        };
        unsafe {
            let _ = EnumWindows(
                Some(enum_raw_windows_cb),
                LPARAM(&mut ctx as *mut EnumRawCtx as isize),
            );
        }
        ctx.items
    }

    #[allow(dead_code)]
    pub fn enumerate_user_windows() -> Vec<WindowSnapshot> {
        enumerate_raw_user_windows(false)
            .into_iter()
            .map(|w| {
                let process_name = w
                    .exe_path
                    .as_deref()
                    .map(extract_exe_basename)
                    .unwrap_or_default();
                let aumid = get_window_aumid(w.hwnd);
                let is_elevated = is_process_elevated(w.pid);
                WindowSnapshot {
                    hwnd: w.hwnd.0 as isize,
                    pid: w.pid,
                    process_name,
                    exe_path: w.exe_path,
                    window_title: w.title,
                    aumid,
                    is_elevated,
                    is_cloaked: w.is_cloaked,
                }
            })
            .collect()
    }

    pub(crate) fn find_window_by_exe_norm(want_norm: &str) -> Option<HWND> {
        if want_norm.is_empty() {
            return None;
        }
        enumerate_raw_user_windows(true)
            .into_iter()
            .find(|w| {
                w.exe_path
                    .as_deref()
                    .is_some_and(|p| crate::window_focus::norm(p) == want_norm)
            })
            .map(|w| w.hwnd)
    }

    fn query_snapshot_for_hwnd(hwnd: HWND) -> ForegroundSnapshot {
        if hwnd.0.is_null() {
            return ForegroundSnapshot::default();
        }
        let window_title = get_window_title(hwnd);
        let (_pid, exe_path) = resolve_effective_window_pid_and_exe(hwnd);
        let process_name = exe_path
            .as_deref()
            .map(extract_exe_basename)
            .unwrap_or_default();
        let aumid = get_window_aumid(hwnd);
        ForegroundSnapshot {
            hwnd: hwnd.0 as isize,
            process_name,
            window_title,
            aumid,
        }
    }

    fn query_foreground_snapshot_direct() -> ForegroundSnapshot {
        let hwnd = unsafe { GetForegroundWindow() };
        query_snapshot_for_hwnd(hwnd)
    }

    pub fn get_foreground_snapshot() -> ForegroundSnapshot {
        let (tx, rx) = fg_watch();
        let cached = rx.borrow().clone();
        if cached.hwnd != 0 {
            return cached;
        }
        let direct = query_foreground_snapshot_direct();
        if direct.hwnd != 0 {
            CURRENT_FG_HWND.store(direct.hwnd, Ordering::Relaxed);
            tx.send_replace(direct.clone());
        }
        direct
    }

    #[allow(dead_code)]
    pub fn subscribe_foreground() -> watch::Receiver<ForegroundSnapshot> {
        fg_watch().1.clone()
    }

    fn record_lifecycle_event(ev: RawWinEvent) {
        let Ok(mut reg) = lifecycle_registry().lock() else {
            return;
        };
        if ev.kind == WinEventKind::Destroyed {
            reg.remove(&ev.hwnd);
            remove_mru_hwnd(ev.hwnd);
            return;
        }
        if reg.len() >= MAX_LIFECYCLE_ENTRIES && !reg.contains_key(&ev.hwnd) {
            if let Some(oldest_key) = reg.keys().next().copied() {
                reg.remove(&oldest_key);
            }
        }
        let entry = reg.entry(ev.hwnd).or_insert(WindowLifecycleEntry {
            last_event: ev.kind,
            is_cloaked: false,
            is_minimized: false,
        });
        entry.last_event = ev.kind;
        match ev.kind {
            WinEventKind::Cloaked => entry.is_cloaked = true,
            WinEventKind::Uncloaked => entry.is_cloaked = false,
            WinEventKind::MinimizeStart => entry.is_minimized = true,
            WinEventKind::MinimizeEnd => entry.is_minimized = false,
            _ => {}
        }
    }

    #[allow(unsafe_op_in_unsafe_fn)]
    unsafe extern "system" fn win_event_proc(
        _hook: HWINEVENTHOOK,
        event: u32,
        hwnd: HWND,
        id_object: i32,
        id_child: i32,
        _id_event_thread: u32,
        _dwms_event_time: u32,
    ) {
        let hwnd_raw = hwnd.0 as isize;
        if event == EVT_SYSTEM_FOREGROUND && hwnd_raw != 0 {
            CURRENT_FG_HWND.store(hwnd_raw, Ordering::Relaxed);
        }
        let fg_now = CURRENT_FG_HWND.load(Ordering::Relaxed);
        let Some(kind) = should_accept_win_event(event, hwnd_raw, id_object, id_child, fg_now)
        else {
            return;
        };
        if let Some(tx) = EVENT_TX.get() {
            let _ = tx.try_send(RawWinEvent {
                kind,
                hwnd: hwnd_raw,
            });
        }
    }

    pub fn start_win_event_watcher(app: &tauri::AppHandle) {
        if WATCHER_STARTED.swap(true, Ordering::SeqCst) {
            return;
        }
        let (watch_tx, _) = fg_watch();
        let initial = query_foreground_snapshot_direct();
        if initial.hwnd != 0 {
            CURRENT_FG_HWND.store(initial.hwnd, Ordering::Relaxed);
            record_mru_hwnd(initial.hwnd);
            watch_tx.send_replace(initial.clone());
        }

        let (tx, mut rx) = mpsc::channel::<RawWinEvent>(EVENT_QUEUE_CAPACITY);
        let _ = EVENT_TX.set(tx);

        let app_worker = app.clone();
        let _ = std::thread::Builder::new()
            .name("slate-win-event-worker".to_string())
            .spawn(move || {
                let _com = ThreadComGuard::init();
                let mut prev = initial;
                while let Some(ev) = rx.blocking_recv() {
                    match ev.kind {
                        WinEventKind::Foreground | WinEventKind::NameChange => {
                            if ev.kind == WinEventKind::Foreground {
                                record_mru_hwnd(ev.hwnd);
                            }
                            if ev.kind == WinEventKind::NameChange
                                && ev.hwnd != CURRENT_FG_HWND.load(Ordering::Relaxed)
                            {
                                continue;
                            }
                            let next = query_snapshot_for_hwnd(HWND(ev.hwnd as *mut c_void));
                            if next.hwnd != 0 && foreground_snapshot_changed(&prev, &next) {
                                prev = next.clone();
                                watch_tx.send_replace(next.clone());
                                if app_worker.get_webview_window("dynamic_island").is_some() {
                                    let _ = app_worker.emit_to(
                                        "dynamic_island",
                                        "slate:foreground-changed",
                                        &next,
                                    );
                                }
                            }
                        }
                        _ => record_lifecycle_event(ev),
                    }
                }
            });

        let _ = std::thread::Builder::new()
            .name("slate-win-event-hook".to_string())
            .spawn(move || unsafe {
                let mut msg = MSG::default();
                // Ensure the Win32 message queue exists before exposing thread ID for WM_QUIT.
                let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE);
                HOOK_THREAD_ID.store(GetCurrentThreadId(), Ordering::SeqCst);

                let flags = WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS;
                let ranges = [
                    (EVT_SYSTEM_FOREGROUND, EVT_SYSTEM_FOREGROUND),
                    (EVT_SYSTEM_MOVESIZEEND, EVT_SYSTEM_MOVESIZEEND),
                    (EVT_SYSTEM_MINIMIZESTART, EVT_SYSTEM_MINIMIZEEND),
                    (EVT_OBJECT_CREATE, EVT_OBJECT_DESTROY),
                    (EVT_OBJECT_NAMECHANGE, EVT_OBJECT_NAMECHANGE),
                    (EVT_OBJECT_CLOAKED, EVT_OBJECT_UNCLOAKED),
                ];
                let mut hooks = Vec::with_capacity(ranges.len());
                for (min_ev, max_ev) in ranges {
                    let h = SetWinEventHook(min_ev, max_ev, None, Some(win_event_proc), 0, 0, flags);
                    if !h.is_invalid() {
                        hooks.push(h);
                    }
                }
                let _guard = WinEventHooksGuard(hooks);

                while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }

                HOOK_THREAD_ID.store(0, Ordering::SeqCst);
            });
    }

    pub fn stop_win_event_watcher() {
        let tid = HOOK_THREAD_ID.swap(0, Ordering::SeqCst);
        if tid != 0 {
            unsafe {
                let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
            }
        }
    }
}

#[cfg(windows)]
pub(crate) use win_impl::{
    collect_work_monitors, enumerate_raw_user_windows, find_window_by_exe_norm, get_window_aumid,
    get_window_class, get_window_rects, get_window_title, is_explorer_file_window,
    query_monitor_info,
};
#[cfg(windows)]
#[allow(unused_imports)]
pub use win_impl::{
    enumerate_user_windows, get_foreground_snapshot, get_mru_hwnds, is_process_elevated,
    start_win_event_watcher, stop_win_event_watcher, subscribe_foreground,
};

#[cfg(not(windows))]
pub fn get_mru_hwnds() -> Vec<isize> {
    Vec::new()
}

#[cfg(not(windows))]
pub fn get_foreground_snapshot() -> ForegroundSnapshot {
    ForegroundSnapshot::default()
}

#[cfg(not(windows))]
#[allow(dead_code)]
pub fn enumerate_user_windows() -> Vec<WindowSnapshot> {
    Vec::new()
}

#[cfg(not(windows))]
#[allow(dead_code)]
pub fn is_process_elevated(_pid: u32) -> bool {
    false
}

#[cfg(not(windows))]
pub fn start_win_event_watcher(_app: &tauri::AppHandle) {}

#[cfg(not(windows))]
pub fn stop_win_event_watcher() {}

#[cfg(test)]
mod tests {
    use super::{
        foreground_snapshot_changed, should_accept_win_event, ForegroundSnapshot, WinEventKind,
        CHILDID_SELF_RAW, EVT_OBJECT_CLOAKED, EVT_OBJECT_CREATE, EVT_OBJECT_DESTROY,
        EVT_OBJECT_NAMECHANGE, EVT_OBJECT_UNCLOAKED, EVT_SYSTEM_FOREGROUND,
        EVT_SYSTEM_MINIMIZEEND, EVT_SYSTEM_MINIMIZESTART, EVT_SYSTEM_MOVESIZEEND, OBJID_WINDOW_RAW,
    };

    #[test]
    fn should_accept_win_event_filters_non_window_non_self_and_background_namechange() {
        let active_hwnd = 0x1001_isize;
        let bg_hwnd = 0x2002_isize;

        // Non-OBJID_WINDOW or non-CHILDID_SELF must be dropped immediately.
        assert_eq!(
            should_accept_win_event(EVT_OBJECT_NAMECHANGE, active_hwnd, -4, CHILDID_SELF_RAW, active_hwnd),
            None
        );
        assert_eq!(
            should_accept_win_event(EVT_OBJECT_NAMECHANGE, active_hwnd, OBJID_WINDOW_RAW, 1, active_hwnd),
            None
        );
        assert_eq!(
            should_accept_win_event(EVT_OBJECT_CREATE, bg_hwnd, 1, CHILDID_SELF_RAW, active_hwnd),
            None
        );
        assert_eq!(
            should_accept_win_event(EVT_OBJECT_CLOAKED, bg_hwnd, OBJID_WINDOW_RAW, 2, active_hwnd),
            None
        );

        // Background NAMECHANGE must be ignored; active window NAMECHANGE passes.
        assert_eq!(
            should_accept_win_event(EVT_OBJECT_NAMECHANGE, bg_hwnd, OBJID_WINDOW_RAW, CHILDID_SELF_RAW, active_hwnd),
            None
        );
        assert_eq!(
            should_accept_win_event(EVT_OBJECT_NAMECHANGE, active_hwnd, OBJID_WINDOW_RAW, CHILDID_SELF_RAW, active_hwnd),
            Some(WinEventKind::NameChange)
        );
        assert_eq!(
            should_accept_win_event(EVT_OBJECT_NAMECHANGE, active_hwnd, OBJID_WINDOW_RAW, CHILDID_SELF_RAW, 0),
            None
        );

        // Foreground & narrow lifecycle events pass when valid.
        assert_eq!(
            should_accept_win_event(EVT_SYSTEM_FOREGROUND, bg_hwnd, 0, 0, active_hwnd),
            Some(WinEventKind::Foreground)
        );
        assert_eq!(
            should_accept_win_event(EVT_SYSTEM_MOVESIZEEND, bg_hwnd, 0, 0, active_hwnd),
            Some(WinEventKind::MoveSizeEnd)
        );
        assert_eq!(
            should_accept_win_event(EVT_SYSTEM_MINIMIZESTART, bg_hwnd, 0, 0, active_hwnd),
            Some(WinEventKind::MinimizeStart)
        );
        assert_eq!(
            should_accept_win_event(EVT_SYSTEM_MINIMIZEEND, bg_hwnd, 0, 0, active_hwnd),
            Some(WinEventKind::MinimizeEnd)
        );
        assert_eq!(
            should_accept_win_event(EVT_OBJECT_CREATE, bg_hwnd, OBJID_WINDOW_RAW, CHILDID_SELF_RAW, active_hwnd),
            Some(WinEventKind::Created)
        );
        assert_eq!(
            should_accept_win_event(EVT_OBJECT_DESTROY, bg_hwnd, OBJID_WINDOW_RAW, CHILDID_SELF_RAW, active_hwnd),
            Some(WinEventKind::Destroyed)
        );
        assert_eq!(
            should_accept_win_event(EVT_OBJECT_CLOAKED, bg_hwnd, OBJID_WINDOW_RAW, CHILDID_SELF_RAW, active_hwnd),
            Some(WinEventKind::Cloaked)
        );
        assert_eq!(
            should_accept_win_event(EVT_OBJECT_UNCLOAKED, bg_hwnd, OBJID_WINDOW_RAW, CHILDID_SELF_RAW, active_hwnd),
            Some(WinEventKind::Uncloaked)
        );

        // Invalid HWND or unknown event dropped.
        assert_eq!(
            should_accept_win_event(EVT_SYSTEM_FOREGROUND, 0, 0, 0, active_hwnd),
            None
        );
        assert_eq!(
            should_accept_win_event(0x800B, active_hwnd, OBJID_WINDOW_RAW, CHILDID_SELF_RAW, active_hwnd),
            None
        );
    }

    #[test]
    fn foreground_snapshot_diff_skips_identical_and_detects_changes() {
        let base = ForegroundSnapshot {
            hwnd: 42,
            process_name: "Telegram.exe".to_string(),
            window_title: "Alex".to_string(),
            aumid: Some("Telegram.TelegramDesktop".to_string()),
        };
        assert!(!foreground_snapshot_changed(&base, &base.clone()));

        let mut diff_hwnd = base.clone();
        diff_hwnd.hwnd = 43;
        assert!(foreground_snapshot_changed(&base, &diff_hwnd));

        let mut diff_proc = base.clone();
        diff_proc.process_name = "Discord.exe".to_string();
        assert!(foreground_snapshot_changed(&base, &diff_proc));

        let mut diff_title = base.clone();
        diff_title.window_title = "General".to_string();
        assert!(foreground_snapshot_changed(&base, &diff_title));
    }

    #[test]
    fn mru_ring_tracks_order_deduplicates_and_removes_destroyed() {
        use super::{mru_remove, mru_touch};
        use std::collections::VecDeque;

        let mut ring = VecDeque::new();
        mru_touch(&mut ring, 0, 3);
        assert!(ring.is_empty());

        mru_touch(&mut ring, 10, 3);
        mru_touch(&mut ring, 20, 3);
        mru_touch(&mut ring, 30, 3);
        assert_eq!(ring.iter().copied().collect::<Vec<_>>(), vec![30, 20, 10]);

        mru_touch(&mut ring, 10, 3);
        assert_eq!(ring.iter().copied().collect::<Vec<_>>(), vec![10, 30, 20]);

        mru_touch(&mut ring, 40, 3);
        assert_eq!(ring.iter().copied().collect::<Vec<_>>(), vec![40, 10, 30]);

        mru_remove(&mut ring, 10);
        assert_eq!(ring.iter().copied().collect::<Vec<_>>(), vec![40, 30]);
    }
}
