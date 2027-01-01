use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::{Emitter, Manager};

const ISLAND_LABEL: &str = "dynamic_island";
const ISLAND_WIDTH_LOGICAL: f64 = 452.0;
const ISLAND_HEIGHT_LOGICAL: f64 = 104.0;
const ISLAND_MIN_HEIGHT_LOGICAL: f64 = 72.0;
const ISLAND_TOP_MARGIN_LOGICAL: f64 = 14.0;

static ISLAND_WINDOW_VISIBLE: AtomicBool = AtomicBool::new(false);
static ISLAND_MEDIA_ACTIVE: AtomicBool = AtomicBool::new(false);
static ISLAND_JS_READY: AtomicBool = AtomicBool::new(false);
static SYS_NOTIF_ACTIVE: AtomicBool = AtomicBool::new(false);
static ISLAND_VIS_GEN: AtomicU64 = AtomicU64::new(0);
static LAST_REQUESTED_INTERACTIVE: AtomicBool = AtomicBool::new(true);
static PREV_FOREGROUND_HWND: AtomicIsize = AtomicIsize::new(0);
static NOTIFICATION_SEQ: AtomicU64 = AtomicU64::new(1);
static PENDING_NOTIFICATIONS: OnceLock<Mutex<Vec<IslandNotificationPayload>>> = OnceLock::new();
static PENDING_SYS_NOTIFICATIONS: OnceLock<
    Mutex<Vec<crate::notifications::SystemNotificationPayload>>,
> = OnceLock::new();
static LAST_OCR_CONTEXT: OnceLock<Mutex<Option<OcrToastContext>>> = OnceLock::new();

#[derive(Clone, Debug)]
struct OcrToastContext {
    text: String,
    detected_url: Option<String>,
}

fn ocr_context_slot() -> &'static Mutex<Option<OcrToastContext>> {
    LAST_OCR_CONTEXT.get_or_init(|| Mutex::new(None))
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum IslandInputMode {
    Interactive,
    ClickThrough,
}

#[derive(Clone, Serialize)]
struct IslandVisibilityPayload {
    visible: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct IslandHideRequestPayload {
    gen_id: u64,
}

fn should_finalize_hide_gen(expected_gen: u64, current_gen: u64) -> bool {
    expected_gen != 0 && expected_gen == current_gen
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandNotificationAction {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub primary: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandNotificationPayload {
    #[serde(default)]
    pub id: String,
    #[serde(default = "default_notif_kind")]
    pub kind: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub subtitle: String,
    #[serde(default = "default_notif_urgency")]
    pub urgency: String,
    #[serde(default = "default_notif_duration")]
    pub duration_ms: u64,
    #[serde(default = "default_notif_sound")]
    pub sound: String,
    #[serde(default)]
    pub interactive: bool,
    #[serde(default)]
    pub actions: Vec<IslandNotificationAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ocr_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detected_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent_color: Option<String>,
}

fn default_notif_kind() -> String {
    "info".to_string()
}

fn default_notif_urgency() -> String {
    "calm".to_string()
}

fn default_notif_duration() -> u64 {
    4500
}

fn default_notif_sound() -> String {
    "normal".to_string()
}

fn pending_queue() -> &'static Mutex<Vec<IslandNotificationPayload>> {
    PENDING_NOTIFICATIONS.get_or_init(|| Mutex::new(Vec::new()))
}

fn pending_sys_queue() -> &'static Mutex<Vec<crate::notifications::SystemNotificationPayload>> {
    PENDING_SYS_NOTIFICATIONS.get_or_init(|| Mutex::new(Vec::new()))
}

fn clamp_island_logical_width(target_w: f64, logical_monitor_w: f64) -> f64 {
    target_w.min((logical_monitor_w - 32.0).max(320.0))
}

pub fn compute_island_physical_rect(
    mon_x: i32,
    mon_y: i32,
    mon_w: u32,
    scale_factor: f64,
    target_logical_w: f64,
    target_logical_h: f64,
) -> (i32, i32, u32, u32) {
    let scale = scale_factor.max(0.5);
    let logical_mon_w = mon_w as f64 / scale;
    let clamped_w = clamp_island_logical_width(target_logical_w, logical_mon_w);
    let clamped_h = target_logical_h.max(ISLAND_MIN_HEIGHT_LOGICAL);
    let phys_win_w = (clamped_w * scale).round().max(1.0) as i32;
    let phys_win_h = (clamped_h * scale).round().max(1.0) as i32;
    let margin_y = (ISLAND_TOP_MARGIN_LOGICAL * scale).round() as i32;
    let x = mon_x + (mon_w as i32 - phys_win_w) / 2;
    let y = mon_y + margin_y;
    (x, y, phys_win_w as u32, phys_win_h as u32)
}

#[cfg(test)]
fn center_island_physical_coords(
    mon_x: i32,
    mon_y: i32,
    mon_w: u32,
    scale: f64,
    clamped_w_logical: f64,
) -> (i32, i32) {
    let (x, y, _, _) =
        compute_island_physical_rect(mon_x, mon_y, mon_w, scale, clamped_w_logical, ISLAND_HEIGHT_LOGICAL);
    (x, y)
}

#[cfg(windows)]
fn monitor_under_cursor(available: &[tauri::Monitor]) -> Option<tauri::Monitor> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;

    if available.is_empty() {
        return None;
    }

    unsafe {
        let mut pt = POINT::default();
        if GetCursorPos(&mut pt).is_err() {
            return None;
        }
        let hmon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(hmon, &mut info).as_bool() {
            let left = info.rcMonitor.left;
            let top = info.rcMonitor.top;
            if let Some(found) = available
                .iter()
                .find(|m| m.position().x == left && m.position().y == top)
            {
                return Some(found.clone());
            }
        }

        available
            .iter()
            .find(|m| {
                let p = m.position();
                let s = m.size();
                pt.x >= p.x
                    && pt.x < p.x + s.width as i32
                    && pt.y >= p.y
                    && pt.y < p.y + s.height as i32
            })
            .cloned()
    }
}

#[cfg(not(windows))]
fn monitor_under_cursor(_available: &[tauri::Monitor]) -> Option<tauri::Monitor> {
    None
}

fn resolve_island_monitor(
    app: &tauri::AppHandle,
    win: &tauri::WebviewWindow,
) -> Option<tauri::Monitor> {
    let available = win.available_monitors().unwrap_or_default();
    if let Some(target) = app
        .try_state::<crate::settings::SettingsState>()
        .and_then(|s| s.target_monitor())
    {
        if let Some(found) = available
            .iter()
            .find(|m| crate::settings::monitor_matches_target(m, &target))
        {
            return Some(found.clone());
        }
    }
    if let Some(cursor_mon) = monitor_under_cursor(&available) {
        return Some(cursor_mon);
    }
    win.primary_monitor()
        .ok()
        .flatten()
        .or_else(|| win.current_monitor().ok().flatten())
        .or_else(|| available.into_iter().next())
}

fn compute_island_placement(
    app: &tauri::AppHandle,
    win: &tauri::WebviewWindow,
    target_width_logical: f64,
    target_height_logical: f64,
) -> Option<(i32, i32, u32, u32)> {
    let monitor = resolve_island_monitor(app, win)?;
    let pos = monitor.position();
    let size = monitor.size();
    let scale = monitor.scale_factor().max(0.5);
    Some(compute_island_physical_rect(
        pos.x,
        pos.y,
        size.width,
        scale,
        target_width_logical,
        target_height_logical,
    ))
}

#[cfg(windows)]
fn apply_island_input_mode(win: &tauri::WebviewWindow, mode: IslandInputMode) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, GWL_EXSTYLE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
        WS_EX_TOPMOST, WS_EX_TRANSPARENT,
    };

    if let Ok(raw_hwnd) = win.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let mut next = ex | (WS_EX_TOOLWINDOW.0 as isize) | (WS_EX_TOPMOST.0 as isize);
            match mode {
                IslandInputMode::Interactive => {
                    next &= !(WS_EX_TRANSPARENT.0 as isize);
                    next &= !(WS_EX_NOACTIVATE.0 as isize);
                }
                IslandInputMode::ClickThrough => {
                    next |= (WS_EX_TRANSPARENT.0 as isize) | (WS_EX_NOACTIVATE.0 as isize);
                }
            }
            if next != ex {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next);
            }
        }
    }
}

#[cfg(not(windows))]
fn apply_island_input_mode(_win: &tauri::WebviewWindow, _mode: IslandInputMode) {}

#[cfg(windows)]
fn capture_prev_foreground_hwnd(app: &tauri::AppHandle) {
    use windows::Win32::System::Threading::GetCurrentProcessId;
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};

    unsafe {
        let fg = GetForegroundWindow();
        if (fg.0 as isize) == 0 {
            PREV_FOREGROUND_HWND.store(0, Ordering::SeqCst);
            return;
        }
        let mut fg_pid: u32 = 0;
        let _ = GetWindowThreadProcessId(fg, Some(&mut fg_pid));
        let self_pid = GetCurrentProcessId();
        if fg_pid != 0 && fg_pid != self_pid {
            PREV_FOREGROUND_HWND.store(fg.0 as isize, Ordering::SeqCst);
            return;
        }
        let is_island_fg = app
            .get_webview_window(ISLAND_LABEL)
            .and_then(|w| w.hwnd().ok())
            .is_some_and(|h| (h.0 as isize) == (fg.0 as isize));
        if !is_island_fg {
            PREV_FOREGROUND_HWND.store(0, Ordering::SeqCst);
        }
    }
}

#[cfg(not(windows))]
fn capture_prev_foreground_hwnd(_app: &tauri::AppHandle) {}

#[cfg(windows)]
fn restore_prev_foreground_hwnd_if_needed(app: &tauri::AppHandle, restore_focus: bool) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, IsWindow, SetForegroundWindow,
    };

    let prev_raw = PREV_FOREGROUND_HWND.swap(0, Ordering::SeqCst);
    if !restore_focus || prev_raw == 0 {
        return;
    }

    let island_hwnd_raw = app
        .get_webview_window(ISLAND_LABEL)
        .and_then(|w| w.hwnd().ok())
        .map(|h| h.0 as isize);

    unsafe {
        let fg = GetForegroundWindow();
        let fg_raw = fg.0 as isize;
        // Only hand focus back when Dynamic Island itself currently owns foreground;
        // never steal focus away from `main`, `quick_capture`, or another app.
        if fg_raw == 0 || Some(fg_raw) != island_hwnd_raw || Some(prev_raw) == island_hwnd_raw {
            return;
        }
        let target = HWND(prev_raw as _);
        if IsWindow(target).as_bool() {
            let _ = SetForegroundWindow(target);
        }
    }
}

#[cfg(not(windows))]
fn restore_prev_foreground_hwnd_if_needed(_app: &tauri::AppHandle, _restore_focus: bool) {
    PREV_FOREGROUND_HWND.store(0, Ordering::SeqCst);
}

#[cfg(windows)]
fn sync_island_webview_bounds_noactivate(
    win: &tauri::WebviewWindow,
    phys_w: u32,
    phys_h: u32,
) {
    let target_w = phys_w as i32;
    let target_h = phys_h as i32;
    let _ = win.with_webview(move |platform_wv| unsafe {
        let controller = platform_wv.controller();
        let mut bounds = std::mem::zeroed();
        let _ = controller.Bounds(&mut bounds);
        if bounds.left != 0
            || bounds.top != 0
            || bounds.right != target_w
            || bounds.bottom != target_h
        {
            bounds.left = 0;
            bounds.top = 0;
            bounds.right = target_w;
            bounds.bottom = target_h;
            let _ = controller.SetBounds(bounds);
        }
    });
}

#[cfg(windows)]
fn show_window_noactivate_rect(win: &tauri::WebviewWindow, rect: Option<(i32, i32, u32, u32)>) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, ShowWindow, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        SWP_SHOWWINDOW, SW_SHOWNOACTIVATE,
    };

    if let Ok(raw_hwnd) = win.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            match rect {
                Some((x, y, phys_w, phys_h)) => {
                    let _ = SetWindowPos(
                        hwnd,
                        HWND_TOPMOST,
                        x,
                        y,
                        phys_w as i32,
                        phys_h as i32,
                        SWP_NOACTIVATE | SWP_SHOWWINDOW,
                    );
                }
                None => {
                    let _ = SetWindowPos(
                        hwnd,
                        HWND_TOPMOST,
                        0,
                        0,
                        0,
                        0,
                        SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
                    );
                }
            }
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
        if let Some((_, _, phys_w, phys_h)) = rect {
            sync_island_webview_bounds_noactivate(win, phys_w, phys_h);
        }
        return;
    }

    let _ = win.show();
}

#[cfg(not(windows))]
fn show_window_noactivate_rect(win: &tauri::WebviewWindow, rect: Option<(i32, i32, u32, u32)>) {
    if let Some((x, y, phys_w, phys_h)) = rect {
        let _ = win.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(
            phys_w, phys_h,
        )));
        let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
    }
    let _ = win.show();
}

#[cfg(windows)]
fn hide_window_win32(win: &tauri::WebviewWindow) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};

    if let Ok(raw_hwnd) = win.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            let _ = ShowWindow(hwnd, SW_HIDE);
        }
        return;
    }
    let _ = win.hide();
}

#[cfg(not(windows))]
fn hide_window_win32(win: &tauri::WebviewWindow) {
    let _ = win.hide();
}

#[cfg(windows)]
fn apply_island_rect_noactivate(
    win: &tauri::WebviewWindow,
    x: i32,
    y: i32,
    phys_w: u32,
    phys_h: u32,
) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOZORDER,
    };

    if let Ok(raw_hwnd) = win.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            let _ = SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                x,
                y,
                phys_w as i32,
                phys_h as i32,
                SWP_NOACTIVATE | SWP_NOZORDER,
            );
        }
        sync_island_webview_bounds_noactivate(win, phys_w, phys_h);
    } else {
        let _ = win.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(
            phys_w, phys_h,
        )));
        let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
    }
}

#[cfg(not(windows))]
fn apply_island_rect_noactivate(
    win: &tauri::WebviewWindow,
    x: i32,
    y: i32,
    phys_w: u32,
    phys_h: u32,
) {
    let _ = win.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(
        phys_w, phys_h,
    )));
    let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
}

fn resize_island_noactivate(
    app: &tauri::AppHandle,
    win: &tauri::WebviewWindow,
    width_logical: f64,
    height_logical: f64,
) {
    if let Some((x, y, phys_w, phys_h)) =
        compute_island_placement(app, win, width_logical, height_logical)
    {
        apply_island_rect_noactivate(win, x, y, phys_w, phys_h);
    } else {
        let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(
            width_logical,
            height_logical,
        )));
    }
}

pub fn setup_dynamic_island(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let win = tauri::WebviewWindowBuilder::new(
        app,
        ISLAND_LABEL,
        tauri::WebviewUrl::App("island.html".into()),
    )
    .title("Slate — Dynamic Island")
    .inner_size(ISLAND_WIDTH_LOGICAL, ISLAND_HEIGHT_LOGICAL)
    .decorations(false)
    .transparent(true)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(false)
    .visible(false)
    .shadow(false)
    .build()?;

    if let Some((x, y, phys_w, phys_h)) =
        compute_island_placement(app.handle(), &win, ISLAND_WIDTH_LOGICAL, ISLAND_HEIGHT_LOGICAL)
    {
        let _ = win.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(
            phys_w, phys_h,
        )));
        let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
    }
    apply_island_input_mode(&win, IslandInputMode::Interactive);
    ISLAND_WINDOW_VISIBLE.store(false, Ordering::SeqCst);
    ISLAND_MEDIA_ACTIVE.store(false, Ordering::SeqCst);
    ISLAND_JS_READY.store(false, Ordering::SeqCst);
    crate::media_audio::set_island_visible_flag(false);
    crate::power_mem::on_island_hidden(app.handle());

    Ok(())
}

pub fn set_island_visible(app: &tauri::AppHandle, visible: bool) {
    ISLAND_MEDIA_ACTIVE.store(visible, Ordering::SeqCst);
    if visible {
        ISLAND_WINDOW_VISIBLE.store(true, Ordering::SeqCst);
    }
    crate::media_audio::set_island_visible_flag(visible);
    if visible {
        let _ = app.emit("slate://island-wake", ());
    } else {
        let _ = app.emit("slate://island-sleep", ());
    }
    let _ = app.emit(
        "slate:island-visibility",
        IslandVisibilityPayload { visible },
    );
}

fn show_island_internal(app: &tauri::AppHandle) -> Result<(), String> {
    let Some(win) = app.get_webview_window(ISLAND_LABEL) else {
        return Ok(());
    };
    ISLAND_VIS_GEN.fetch_add(1, Ordering::SeqCst);
    capture_prev_foreground_hwnd(app);
    crate::power_mem::on_island_shown(app);
    apply_island_input_mode(&win, IslandInputMode::Interactive);
    let rect =
        compute_island_placement(app, &win, ISLAND_WIDTH_LOGICAL, ISLAND_HEIGHT_LOGICAL);
    show_window_noactivate_rect(&win, rect);
    ISLAND_WINDOW_VISIBLE.store(true, Ordering::SeqCst);
    set_island_visible(app, true);
    Ok(())
}

pub fn hide_island_for_app(app: &tauri::AppHandle) -> Result<(), String> {
    ISLAND_VIS_GEN.fetch_add(1, Ordering::SeqCst);
    let Some(win) = app.get_webview_window(ISLAND_LABEL) else {
        ISLAND_WINDOW_VISIBLE.store(false, Ordering::SeqCst);
        set_island_visible(app, false);
        crate::power_mem::on_island_hidden(app);
        return Ok(());
    };
    // Must restore foreground BEFORE hiding our window so Windows grants SetForegroundWindow.
    restore_prev_foreground_hwnd_if_needed(app, true);
    hide_window_win32(&win);
    ISLAND_WINDOW_VISIBLE.store(false, Ordering::SeqCst);
    resize_island_noactivate(app, &win, ISLAND_WIDTH_LOGICAL, ISLAND_HEIGHT_LOGICAL);
    apply_island_input_mode(&win, IslandInputMode::Interactive);
    set_island_visible(app, false);
    crate::power_mem::on_island_hidden(app);
    Ok(())
}

fn finalize_hide_island_for_gen(app: &tauri::AppHandle, expected_gen: u64) -> Result<(), String> {
    if !should_finalize_hide_gen(expected_gen, ISLAND_VIS_GEN.load(Ordering::SeqCst)) {
        return Ok(());
    }
    let Some(win) = app.get_webview_window(ISLAND_LABEL) else {
        ISLAND_WINDOW_VISIBLE.store(false, Ordering::SeqCst);
        ISLAND_MEDIA_ACTIVE.store(false, Ordering::SeqCst);
        SYS_NOTIF_ACTIVE.store(false, Ordering::SeqCst);
        crate::media_audio::set_island_visible_flag(false);
        let _ = app.emit("slate://island-sleep", ());
        crate::power_mem::on_island_hidden(app);
        return Ok(());
    };
    hide_window_win32(&win);
    ISLAND_WINDOW_VISIBLE.store(false, Ordering::SeqCst);
    ISLAND_MEDIA_ACTIVE.store(false, Ordering::SeqCst);
    SYS_NOTIF_ACTIVE.store(false, Ordering::SeqCst);
    crate::media_audio::set_island_visible_flag(false);
    resize_island_noactivate(app, &win, ISLAND_WIDTH_LOGICAL, ISLAND_HEIGHT_LOGICAL);
    apply_island_input_mode(&win, IslandInputMode::Interactive);
    let _ = app.emit("slate://island-sleep", ());
    crate::power_mem::on_island_hidden(app);
    Ok(())
}

fn request_hide_island_animated(app: &tauri::AppHandle) -> Result<(), String> {
    if !ISLAND_JS_READY.load(Ordering::SeqCst) || !ISLAND_WINDOW_VISIBLE.load(Ordering::SeqCst) {
        return hide_island_for_app(app);
    }
    let Some(win) = app.get_webview_window(ISLAND_LABEL) else {
        return hide_island_for_app(app);
    };
    let gen_id = ISLAND_VIS_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    ISLAND_MEDIA_ACTIVE.store(false, Ordering::SeqCst);
    crate::media_audio::set_island_visible_flag(false);
    // Restore foreground before starting exit animation so Windows grants SetForegroundWindow.
    restore_prev_foreground_hwnd_if_needed(app, true);
    apply_island_input_mode(&win, IslandInputMode::ClickThrough);
    let _ = app.emit("slate://island-request-hide", IslandHideRequestPayload { gen_id });
    let _ = app.emit(
        "slate:island-visibility",
        IslandVisibilityPayload { visible: false },
    );
    let app_clone = app.clone();
    std::thread::Builder::new()
        .name("slate-island-hide".to_string())
        .spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(240));
            if should_finalize_hide_gen(gen_id, ISLAND_VIS_GEN.load(Ordering::SeqCst))
                && ISLAND_WINDOW_VISIBLE.load(Ordering::SeqCst)
            {
                let _ = finalize_hide_island_for_gen(&app_clone, gen_id);
            }
        })
        .ok();
    Ok(())
}

pub fn hide_dynamic_island_after_toast_internal(
    app: &tauri::AppHandle,
    restore_focus: bool,
) -> Result<(), String> {
    if ISLAND_MEDIA_ACTIVE.load(Ordering::SeqCst) {
        return Ok(());
    }
    let Some(win) = app.get_webview_window(ISLAND_LABEL) else {
        ISLAND_WINDOW_VISIBLE.store(false, Ordering::SeqCst);
        crate::media_audio::set_island_visible_flag(false);
        crate::power_mem::on_island_hidden(app);
        return Ok(());
    };
    restore_prev_foreground_hwnd_if_needed(app, restore_focus);
    hide_window_win32(&win);
    ISLAND_WINDOW_VISIBLE.store(false, Ordering::SeqCst);
    SYS_NOTIF_ACTIVE.store(false, Ordering::SeqCst);
    crate::media_audio::set_island_visible_flag(false);
    resize_island_noactivate(app, &win, ISLAND_WIDTH_LOGICAL, ISLAND_HEIGHT_LOGICAL);
    apply_island_input_mode(&win, IslandInputMode::Interactive);
    crate::power_mem::on_island_hidden(app);
    Ok(())
}

pub fn push_system_notification(
    app: &tauri::AppHandle,
    payload: crate::notifications::SystemNotificationPayload,
) {
    if !ISLAND_JS_READY.load(Ordering::SeqCst) {
        if let Ok(mut q) = pending_sys_queue().lock() {
            if q.len() >= 10 {
                q.remove(0);
            }
            q.push(payload);
        }
        return;
    }

    let Some(win) = app.get_webview_window(ISLAND_LABEL) else {
        return;
    };

    ISLAND_VIS_GEN.fetch_add(1, Ordering::SeqCst);
    SYS_NOTIF_ACTIVE.store(true, Ordering::SeqCst);
    capture_prev_foreground_hwnd(app);
    apply_island_input_mode(&win, IslandInputMode::Interactive);
    if !ISLAND_WINDOW_VISIBLE.load(Ordering::SeqCst) || !win.is_visible().unwrap_or(false) {
        crate::power_mem::on_island_shown(app);
        let rect =
            compute_island_placement(app, &win, ISLAND_WIDTH_LOGICAL, ISLAND_HEIGHT_LOGICAL);
        show_window_noactivate_rect(&win, rect);
        ISLAND_WINDOW_VISIBLE.store(true, Ordering::SeqCst);
    }

    let _ = app.emit("slate://island-sys-notify", &payload);
}

fn hide_island_internal(app: &tauri::AppHandle) -> Result<(), String> {
    hide_island_for_app(app)
}

pub fn toggle_island_shortcut(app: &tauri::AppHandle) {
    let _ = if ISLAND_MEDIA_ACTIVE.load(Ordering::SeqCst) {
        request_hide_island_animated(app)
    } else {
        show_island_internal(app)
    };
}

pub fn push_notification_internal(
    app: &tauri::AppHandle,
    mut payload: IslandNotificationPayload,
) -> Result<(), String> {
    if payload.id.trim().is_empty() {
        payload.id = format!("notif-{}", NOTIFICATION_SEQ.fetch_add(1, Ordering::Relaxed));
    }
    let is_interactive = payload.interactive || !payload.actions.is_empty();
    payload.interactive = is_interactive;

    let sound = payload.sound.trim().to_ascii_lowercase();
    payload.sound = if sound == "critical" || sound == "normal" {
        sound
    } else {
        "none".to_string()
    };

    if !ISLAND_JS_READY.load(Ordering::SeqCst) {
        if let Ok(mut q) = pending_queue().lock() {
            q.retain(|existing| existing.id != payload.id);
            q.push(payload);
        }
        return Ok(());
    }

    let Some(win) = app.get_webview_window(ISLAND_LABEL) else {
        return Ok(());
    };

    ISLAND_VIS_GEN.fetch_add(1, Ordering::SeqCst);
    if !ISLAND_WINDOW_VISIBLE.load(Ordering::SeqCst) || !win.is_visible().unwrap_or(false) {
        if is_interactive {
            capture_prev_foreground_hwnd(app);
        }
        crate::power_mem::on_island_shown(app);
        let mode = if is_interactive {
            IslandInputMode::Interactive
        } else {
            IslandInputMode::ClickThrough
        };
        apply_island_input_mode(&win, mode);
        let rect =
            compute_island_placement(app, &win, ISLAND_WIDTH_LOGICAL, ISLAND_HEIGHT_LOGICAL);
        show_window_noactivate_rect(&win, rect);
        ISLAND_WINDOW_VISIBLE.store(true, Ordering::SeqCst);
    } else if is_interactive {
        capture_prev_foreground_hwnd(app);
    }

    let _ = app.emit("slate://island-notify", &payload);
    Ok(())
}

pub fn push_power_warning(
    app: &tauri::AppHandle,
    action: &str,
    remaining_secs: u64,
    target_epoch_ms: u64,
    duration_ms: u64,
) {
    let payload = IslandNotificationPayload {
        id: format!("power-warn-{target_epoch_ms}"),
        kind: "power_warning".to_string(),
        title: format!("power:{action}"),
        subtitle: format!("{remaining_secs}:{target_epoch_ms}"),
        urgency: "critical".to_string(),
        duration_ms,
        sound: "critical".to_string(),
        interactive: true,
        actions: vec![
            IslandNotificationAction {
                id: "power_snooze_15".to_string(),
                label: "+15m".to_string(),
                primary: false,
            },
            IslandNotificationAction {
                id: "power_cancel".to_string(),
                label: "Cancel".to_string(),
                primary: true,
            },
        ],
        ocr_text: None,
        detected_url: None,
        accent_color: None,
    };
    let _ = push_notification_internal(app, payload);
}

pub fn push_power_info(app: &tauri::AppHandle, info_code: &str) {
    let payload = IslandNotificationPayload {
        id: String::new(),
        kind: "power_info".to_string(),
        title: info_code.to_string(),
        subtitle: String::new(),
        urgency: "calm".to_string(),
        duration_ms: 2400,
        sound: "normal".to_string(),
        interactive: false,
        actions: Vec::new(),
        ocr_text: None,
        detected_url: None,
        accent_color: None,
    };
    let _ = push_notification_internal(app, payload);
}

pub fn push_mic_status_toast(
    app: &tauri::AppHandle,
    muted: bool,
    device_name: Option<String>,
) {
    let payload = IslandNotificationPayload {
        id: "mic-status".to_string(),
        kind: if muted {
            "mic_muted".to_string()
        } else {
            "mic_unmuted".to_string()
        },
        title: String::new(),
        subtitle: device_name.unwrap_or_default(),
        urgency: "normal".to_string(),
        duration_ms: 1800,
        sound: "normal".to_string(),
        interactive: false,
        actions: Vec::new(),
        ocr_text: None,
        detected_url: None,
        accent_color: None,
    };
    let _ = push_notification_internal(app, payload);
}

pub fn push_keep_awake_finished_toast(app: &tauri::AppHandle) {
    let payload = IslandNotificationPayload {
        id: "keep-awake-done".to_string(),
        kind: "keep_awake_done".to_string(),
        title: String::new(),
        subtitle: String::new(),
        urgency: "calm".to_string(),
        duration_ms: 3200,
        sound: "normal".to_string(),
        interactive: false,
        actions: Vec::new(),
        ocr_text: None,
        detected_url: None,
        accent_color: None,
    };
    let _ = push_notification_internal(app, payload);
}

pub fn push_diagnostics_marker_toast(app: &tauri::AppHandle) {
    let payload = IslandNotificationPayload {
        id: "diag-marker".to_string(),
        kind: "diag_marker".to_string(),
        title: String::new(),
        subtitle: String::new(),
        urgency: "calm".to_string(),
        duration_ms: 2200,
        sound: "none".to_string(),
        interactive: false,
        actions: Vec::new(),
        ocr_text: None,
        detected_url: None,
        accent_color: None,
    };
    let _ = push_notification_internal(app, payload);
}

pub fn push_pocket_hint_toast(app: &tauri::AppHandle, title: String, subtitle: String) {
    let payload = IslandNotificationPayload {
        id: "pocket-hint".to_string(),
        kind: "pocket_hint".to_string(),
        title,
        subtitle,
        urgency: "calm".to_string(),
        duration_ms: 2400,
        sound: "none".to_string(),
        interactive: false,
        actions: Vec::new(),
        ocr_text: None,
        detected_url: None,
        accent_color: None,
    };
    let _ = push_notification_internal(app, payload);
}

pub fn push_bug_report_sent_toast(app: &tauri::AppHandle) {
    let payload = IslandNotificationPayload {
        id: "bug-report-sent".to_string(),
        kind: "bug_report_sent".to_string(),
        title: String::new(),
        subtitle: String::new(),
        urgency: "calm".to_string(),
        duration_ms: 2600,
        sound: "none".to_string(),
        interactive: false,
        actions: Vec::new(),
        ocr_text: None,
        detected_url: None,
        accent_color: None,
    };
    let _ = push_notification_internal(app, payload);
}

pub fn push_screen_tool_toast(
    app: &tauri::AppHandle,
    kind: &str,
    title: String,
    subtitle: String,
    accent_color: Option<String>,
) {
    let payload = IslandNotificationPayload {
        id: format!("screen-tool-{kind}"),
        kind: kind.to_string(),
        title,
        subtitle,
        urgency: "calm".to_string(),
        duration_ms: 2200,
        sound: "normal".to_string(),
        interactive: false,
        actions: Vec::new(),
        ocr_text: None,
        detected_url: None,
        accent_color,
    };
    let _ = push_notification_internal(app, payload);
}

pub fn push_drop_received_toast(app: &tauri::AppHandle, is_file: bool, summary: String) {
    let lang = crate::settings::app_effective_language(app);
    let title = match (lang.as_str(), is_file) {
        ("en", true) => "File received",
        ("en", false) => "Text received",
        ("uk", true) => "Файл отримано",
        ("uk", false) => "Текст отримано",
        (_, true) => "Файл получен",
        (_, false) => "Текст получен",
    };
    let payload = IslandNotificationPayload {
        id: format!(
            "drop-rx-{}",
            NOTIFICATION_SEQ.fetch_add(1, Ordering::Relaxed)
        ),
        kind: "drop_received".to_string(),
        title: title.to_string(),
        subtitle: summary,
        urgency: "calm".to_string(),
        duration_ms: 2800,
        sound: "normal".to_string(),
        interactive: false,
        actions: Vec::new(),
        ocr_text: None,
        detected_url: None,
        accent_color: Some("#34d399".to_string()),
    };
    let _ = push_notification_internal(app, payload);
}

pub fn push_ocr_toast(app: &tauri::AppHandle, found: bool, full_text: String) {
    if !found {
        if let Ok(mut slot) = ocr_context_slot().lock() {
            *slot = None;
        }
        let payload = IslandNotificationPayload {
            id: "ocr-result".to_string(),
            kind: "ocr_empty".to_string(),
            title: String::new(),
            subtitle: String::new(),
            urgency: "warn".to_string(),
            duration_ms: 2400,
            sound: "normal".to_string(),
            interactive: false,
            actions: Vec::new(),
            ocr_text: None,
            detected_url: None,
            accent_color: None,
        };
        let _ = push_notification_internal(app, payload);
        return;
    }

    let bounded_text = truncate_utf8_bytes(full_text.trim(), 16 * 1024);
    let detected_url = crate::ocr::extract_first_url(&bounded_text);
    if let Ok(mut slot) = ocr_context_slot().lock() {
        *slot = Some(OcrToastContext {
            text: bounded_text.clone(),
            detected_url: detected_url.clone(),
        });
    }

    let compact = bounded_text
        .split_whitespace()
        .collect::<Vec<&str>>()
        .join(" ");
    let subtitle = if compact.chars().count() > 120 {
        let mut s: String = compact.chars().take(119).collect();
        s.push('…');
        s
    } else {
        compact
    };

    let mut actions = vec![
        IslandNotificationAction {
            id: "ocr_to_note".to_string(),
            label: "To Notepad".to_string(),
            primary: true,
        },
        IslandNotificationAction {
            id: "ocr_to_ai".to_string(),
            label: "To AI Panel".to_string(),
            primary: false,
        },
    ];
    if detected_url.is_some() {
        actions.push(IslandNotificationAction {
            id: "ocr_open_url".to_string(),
            label: "Open link".to_string(),
            primary: false,
        });
    }

    let payload = IslandNotificationPayload {
        id: "ocr-result".to_string(),
        kind: "ocr_ok".to_string(),
        title: String::new(),
        subtitle,
        urgency: "calm".to_string(),
        duration_ms: 6000,
        sound: "normal".to_string(),
        interactive: true,
        actions,
        ocr_text: Some(bounded_text),
        detected_url,
        accent_color: None,
    };
    let _ = push_notification_internal(app, payload);
}

pub fn push_translate_toast(
    app: &tauri::AppHandle,
    ok: bool,
    badge_title: String,
    full_text: String,
) {
    if !ok {
        let payload = IslandNotificationPayload {
            id: "translate-result".to_string(),
            kind: "ocr_empty".to_string(),
            title: badge_title,
            subtitle: full_text,
            urgency: "warn".to_string(),
            duration_ms: 3400,
            sound: "normal".to_string(),
            interactive: false,
            actions: Vec::new(),
            ocr_text: None,
            detected_url: None,
            accent_color: None,
        };
        let _ = push_notification_internal(app, payload);
        return;
    }

    let bounded_text = truncate_utf8_bytes(full_text.trim(), 16 * 1024);
    let detected_url = crate::ocr::extract_first_url(&bounded_text);
    if let Ok(mut slot) = ocr_context_slot().lock() {
        *slot = Some(OcrToastContext {
            text: bounded_text.clone(),
            detected_url: detected_url.clone(),
        });
    }

    let compact = bounded_text
        .split_whitespace()
        .collect::<Vec<&str>>()
        .join(" ");
    let subtitle = if compact.chars().count() > 160 {
        let mut s: String = compact.chars().take(159).collect();
        s.push('…');
        s
    } else {
        compact
    };

    let actions = vec![
        IslandNotificationAction {
            id: "ocr_to_note".to_string(),
            label: "To Notepad".to_string(),
            primary: true,
        },
        IslandNotificationAction {
            id: "ocr_to_ai".to_string(),
            label: "To AI Panel".to_string(),
            primary: false,
        },
    ];

    let payload = IslandNotificationPayload {
        id: "translate-result".to_string(),
        kind: "ocr_ok".to_string(),
        title: badge_title,
        subtitle,
        urgency: "calm".to_string(),
        duration_ms: 7500,
        sound: "normal".to_string(),
        interactive: true,
        actions,
        ocr_text: Some(bounded_text),
        detected_url,
        accent_color: None,
    };
    let _ = push_notification_internal(app, payload);
}

#[tauri::command]
pub fn push_pomodoro_toast(
    app: tauri::AppHandle,
    phase: String,
    title: String,
    subtitle: String,
) -> Result<(), String> {
    let clean_phase = match phase.trim() {
        "short" => "short",
        "long" => "long",
        _ => "focus",
    };
    let payload = IslandNotificationPayload {
        id: "pomodoro-event".to_string(),
        kind: format!("pomodoro_{clean_phase}"),
        title,
        subtitle,
        urgency: "calm".to_string(),
        duration_ms: 4500,
        sound: "normal".to_string(),
        interactive: false,
        actions: Vec::new(),
        ocr_text: None,
        detected_url: None,
        accent_color: None,
    };
    push_notification_internal(&app, payload)
}

#[tauri::command]
pub fn push_deadline_toast(
    app: tauri::AppHandle,
    kind: String,
    title: String,
    subtitle: String,
) -> Result<(), String> {
    let is_expired = kind.trim() == "deadline_expired";
    let payload = IslandNotificationPayload {
        id: "deadline-event".to_string(),
        kind: if is_expired {
            "deadline_expired".to_string()
        } else {
            "deadline_reminder".to_string()
        },
        title,
        subtitle,
        urgency: if is_expired {
            "critical".to_string()
        } else {
            "warn".to_string()
        },
        duration_ms: if is_expired { 6000 } else { 4800 },
        sound: if is_expired {
            "critical".to_string()
        } else {
            "normal".to_string()
        },
        interactive: false,
        actions: Vec::new(),
        ocr_text: None,
        detected_url: None,
        accent_color: None,
    };
    push_notification_internal(&app, payload)
}

#[tauri::command]
pub fn show_dynamic_island(app: tauri::AppHandle) -> Result<(), String> {
    show_island_internal(&app)
}

#[tauri::command]
pub fn hide_dynamic_island(app: tauri::AppHandle, gen_id: Option<u64>) -> Result<(), String> {
    if let Some(expected_gen) = gen_id {
        finalize_hide_island_for_gen(&app, expected_gen)
    } else {
        hide_island_internal(&app)
    }
}

#[tauri::command]
pub fn toggle_dynamic_island(app: tauri::AppHandle) -> Result<bool, String> {
    if ISLAND_MEDIA_ACTIVE.load(Ordering::SeqCst) {
        request_hide_island_animated(&app)?;
        Ok(false)
    } else {
        show_island_internal(&app)?;
        Ok(true)
    }
}

#[tauri::command]
pub fn set_dynamic_island_height(
    app: tauri::AppHandle,
    height: f64,
    width: Option<f64>,
) -> Result<(), String> {
    if !ISLAND_WINDOW_VISIBLE.load(Ordering::SeqCst) {
        return Ok(());
    }
    let target_w = width.unwrap_or(ISLAND_WIDTH_LOGICAL).clamp(320.0, 560.0);
    let target_h = height.clamp(ISLAND_MIN_HEIGHT_LOGICAL, 460.0);
    let Some(win) = app.get_webview_window(ISLAND_LABEL) else {
        return Ok(());
    };
    resize_island_noactivate(&app, &win, target_w, target_h);
    Ok(())
}

#[tauri::command]
pub fn get_dynamic_island_visible() -> bool {
    ISLAND_MEDIA_ACTIVE.load(Ordering::SeqCst)
}

#[tauri::command]
pub fn push_island_notification(
    app: tauri::AppHandle,
    _state: tauri::State<'_, crate::settings::SettingsState>,
    payload: IslandNotificationPayload,
) -> Result<(), String> {
    push_notification_internal(&app, payload)
}

#[tauri::command]
pub fn island_notification_action(
    app: tauri::AppHandle,
    action_id: String,
    kind: String,
) -> Result<(), String> {
    match action_id.as_str() {
        "open_main" | "accept_greeting" => {
            let _ = hide_dynamic_island_after_toast_internal(&app, false);
            if action_id == "accept_greeting" || kind == "greeting" {
                let _ = app.emit("slate:fullscreen-reveal", ());
            }
            crate::system_app::show_main_window(&app);
        }
        "dismiss" => {
            let _ = hide_dynamic_island_after_toast_internal(&app, true);
        }
        "power_snooze_15" => {
            let _ = crate::power_timer::snooze_from_island(&app, 15);
            if let Some(win) = app.get_webview_window(ISLAND_LABEL) {
                apply_island_input_mode(&win, IslandInputMode::ClickThrough);
            }
            restore_prev_foreground_hwnd_if_needed(&app, true);
            push_power_info(&app, "snoozed:15");
        }
        "power_cancel" => {
            let _ = crate::power_timer::cancel_from_island(&app);
            if let Some(win) = app.get_webview_window(ISLAND_LABEL) {
                apply_island_input_mode(&win, IslandInputMode::ClickThrough);
            }
            restore_prev_foreground_hwnd_if_needed(&app, true);
            push_power_info(&app, "cancelled");
        }
        "ocr_to_note" => {
            let maybe_text = ocr_context_slot()
                .lock()
                .ok()
                .and_then(|g| g.as_ref().map(|c| c.text.clone()));
            if let Some(text) = maybe_text.filter(|s| !s.trim().is_empty()) {
                let _ = app.emit_to(
                    "main",
                    "slate:module-bridge",
                    serde_json::json!({
                        "target": "note",
                        "action": "createNoteFromText",
                        "source": "ocr",
                        "content": text,
                        "focusMain": false
                    }),
                );
            }
            if let Some(win) = app.get_webview_window(ISLAND_LABEL) {
                apply_island_input_mode(&win, IslandInputMode::ClickThrough);
            }
            restore_prev_foreground_hwnd_if_needed(&app, true);
            let _ = push_notification_internal(
                &app,
                IslandNotificationPayload {
                    id: "ocr-note-saved".to_string(),
                    kind: "ocr_note_saved".to_string(),
                    title: String::new(),
                    subtitle: String::new(),
                    urgency: "calm".to_string(),
                    duration_ms: 1800,
                    sound: "normal".to_string(),
                    interactive: false,
                    actions: Vec::new(),
                    ocr_text: None,
                    detected_url: None,
                    accent_color: None,
                },
            );
        }
        "ocr_to_ai" => {
            let maybe_text = ocr_context_slot()
                .lock()
                .ok()
                .and_then(|g| g.as_ref().map(|c| c.text.clone()))
                .unwrap_or_default();
            let _ = hide_dynamic_island_after_toast_internal(&app, false);
            crate::system_app::show_main_window(&app);
            let _ = app.emit_to(
                "main",
                "slate:open-ai-with-text",
                serde_json::json!({ "text": maybe_text }),
            );
        }
        "ocr_open_url" => {
            let maybe_url = ocr_context_slot()
                .lock()
                .ok()
                .and_then(|g| g.as_ref().and_then(|c| c.detected_url.clone()));
            let _ = hide_dynamic_island_after_toast_internal(&app, false);
            if let Some(url) = maybe_url {
                use tauri_plugin_opener::OpenerExt;
                let _ = app.opener().open_url(&url, None::<&str>);
            }
        }
        _ => {}
    }
    Ok(())
}

#[tauri::command]
pub fn set_island_input_mode(app: tauri::AppHandle, interactive: bool) -> Result<(), String> {
    LAST_REQUESTED_INTERACTIVE.store(interactive, Ordering::SeqCst);
    let Some(win) = app.get_webview_window(ISLAND_LABEL) else {
        return Ok(());
    };
    let effective_interactive = interactive || SYS_NOTIF_ACTIVE.load(Ordering::SeqCst);
    if effective_interactive {
        capture_prev_foreground_hwnd(&app);
    }
    apply_island_input_mode(
        &win,
        if effective_interactive {
            IslandInputMode::Interactive
        } else {
            IslandInputMode::ClickThrough
        },
    );
    if !ISLAND_WINDOW_VISIBLE.load(Ordering::SeqCst) {
        crate::power_mem::on_island_shown(&app);
        let rect =
            compute_island_placement(&app, &win, ISLAND_WIDTH_LOGICAL, ISLAND_HEIGHT_LOGICAL);
        show_window_noactivate_rect(&win, rect);
        ISLAND_WINDOW_VISIBLE.store(true, Ordering::SeqCst);
    }
    Ok(())
}

#[tauri::command]
pub fn set_island_notification_mode(
    app: tauri::AppHandle,
    active: bool,
    expanded: bool,
    height: Option<f64>,
) -> Result<(), String> {
    SYS_NOTIF_ACTIVE.store(active, Ordering::SeqCst);
    let Some(win) = app.get_webview_window(ISLAND_LABEL) else {
        return Ok(());
    };
    if active {
        apply_island_input_mode(&win, IslandInputMode::Interactive);
        let target_h = height
            .unwrap_or(if expanded { 196.0 } else { 132.0 })
            .clamp(ISLAND_MIN_HEIGHT_LOGICAL, 360.0);
        if ISLAND_WINDOW_VISIBLE.load(Ordering::SeqCst) {
            resize_island_noactivate(&app, &win, ISLAND_WIDTH_LOGICAL, target_h);
        } else {
            let rect = compute_island_placement(&app, &win, ISLAND_WIDTH_LOGICAL, target_h);
            show_window_noactivate_rect(&win, rect);
            ISLAND_WINDOW_VISIBLE.store(true, Ordering::SeqCst);
        }
    } else {
        let keep_interactive = ISLAND_MEDIA_ACTIVE.load(Ordering::SeqCst)
            || LAST_REQUESTED_INTERACTIVE.load(Ordering::SeqCst);
        apply_island_input_mode(
            &win,
            if keep_interactive {
                IslandInputMode::Interactive
            } else {
                IslandInputMode::ClickThrough
            },
        );
        if ISLAND_WINDOW_VISIBLE.load(Ordering::SeqCst) && ISLAND_MEDIA_ACTIVE.load(Ordering::SeqCst) {
            resize_island_noactivate(&app, &win, ISLAND_WIDTH_LOGICAL, ISLAND_HEIGHT_LOGICAL);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn drain_pending_system_notifications(
    app: tauri::AppHandle,
) -> Result<Vec<crate::notifications::SystemNotificationPayload>, String> {
    let drained = pending_sys_queue()
        .lock()
        .map(|mut q| std::mem::take(&mut *q))
        .unwrap_or_default();
    if !drained.is_empty() && !ISLAND_WINDOW_VISIBLE.load(Ordering::SeqCst) {
        if let Some(win) = app.get_webview_window(ISLAND_LABEL) {
            SYS_NOTIF_ACTIVE.store(true, Ordering::SeqCst);
            capture_prev_foreground_hwnd(&app);
            crate::power_mem::on_island_shown(&app);
            apply_island_input_mode(&win, IslandInputMode::Interactive);
            let rect =
                compute_island_placement(&app, &win, ISLAND_WIDTH_LOGICAL, ISLAND_HEIGHT_LOGICAL);
            show_window_noactivate_rect(&win, rect);
            ISLAND_WINDOW_VISIBLE.store(true, Ordering::SeqCst);
        }
    }
    Ok(drained)
}

#[tauri::command]
pub fn set_island_media_active(active: bool) {
    ISLAND_MEDIA_ACTIVE.store(active, Ordering::SeqCst);
    crate::media_audio::set_island_visible_flag(active);
}

#[tauri::command]
pub fn hide_dynamic_island_after_toast(
    app: tauri::AppHandle,
    restore_focus: bool,
) -> Result<(), String> {
    hide_dynamic_island_after_toast_internal(&app, restore_focus)
}

#[tauri::command]
pub fn drain_pending_island_notifications(
    app: tauri::AppHandle,
) -> Result<Vec<IslandNotificationPayload>, String> {
    ISLAND_JS_READY.store(true, Ordering::SeqCst);
    let drained = pending_queue()
        .lock()
        .map(|mut q| std::mem::take(&mut *q))
        .unwrap_or_default();

    if let Some(first) = drained.first() {
        if !ISLAND_WINDOW_VISIBLE.load(Ordering::SeqCst) {
            if let Some(win) = app.get_webview_window(ISLAND_LABEL) {
                let is_interactive = first.interactive || !first.actions.is_empty();
                if is_interactive {
                    capture_prev_foreground_hwnd(&app);
                }
                crate::power_mem::on_island_shown(&app);
                apply_island_input_mode(
                    &win,
                    if is_interactive {
                        IslandInputMode::Interactive
                    } else {
                        IslandInputMode::ClickThrough
                    },
                );
                let rect = compute_island_placement(
                    &app,
                    &win,
                    ISLAND_WIDTH_LOGICAL,
                    ISLAND_HEIGHT_LOGICAL,
                );
                show_window_noactivate_rect(&win, rect);
                ISLAND_WINDOW_VISIBLE.store(true, Ordering::SeqCst);
            }
        }
    }

    Ok(drained)
}

#[cfg(test)]
mod tests {
    use super::{
        center_island_physical_coords, clamp_island_logical_width, compute_island_physical_rect,
        ISLAND_HEIGHT_LOGICAL, ISLAND_TOP_MARGIN_LOGICAL, ISLAND_WIDTH_LOGICAL,
    };

    #[test]
    fn clamps_island_width_for_narrow_and_standard_monitors() {
        assert_eq!(clamp_island_logical_width(452.0, 1920.0), 452.0);
        assert_eq!(clamp_island_logical_width(452.0, 640.0), 452.0);
        assert_eq!(clamp_island_logical_width(452.0, 420.0), 388.0);
        assert_eq!(clamp_island_logical_width(452.0, 300.0), 320.0);
    }

    #[test]
    fn centers_island_with_negative_monitor_origins_and_dpi() {
        // Secondary left monitor at x=-1920, y=-100, 125% DPI.
        let (x, y) = center_island_physical_coords(-1920, -100, 1920, 1.25, 452.0);
        // island_w = round(452 * 1.25) = 565, margin_y = round(14 * 1.25) = 18
        assert_eq!(x, -1920 + (1920 - 565) / 2);
        assert_eq!(y, -100 + 18);
    }

    #[test]
    fn computes_centered_physical_island_x_across_100_125_150_dpi() {
        for &(mon_x, mon_y, mon_w) in &[(0, 0, 1920u32), (0, 0, 2560u32), (-1920, 0, 1920u32)] {
            for &scale in &[1.0f64, 1.25f64, 1.5f64] {
                let (x, y, phys_w, phys_h) = compute_island_physical_rect(
                    mon_x,
                    mon_y,
                    mon_w,
                    scale,
                    ISLAND_WIDTH_LOGICAL,
                    ISLAND_HEIGHT_LOGICAL,
                );
                let expected_w = (ISLAND_WIDTH_LOGICAL * scale).round() as u32;
                let expected_h = (ISLAND_HEIGHT_LOGICAL * scale).round() as u32;
                let expected_x = mon_x + (mon_w as i32 - expected_w as i32) / 2;
                let expected_y = mon_y + (ISLAND_TOP_MARGIN_LOGICAL * scale).round() as i32;
                assert_eq!(phys_w, expected_w);
                assert_eq!(phys_h, expected_h);
                assert_eq!(x, expected_x);
                assert_eq!(y, expected_y);
            }
        }
    }

    #[test]
    fn hide_generation_guard_rejects_zero_and_stale_tokens() {
        assert!(!super::should_finalize_hide_gen(0, 0));
        assert!(!super::should_finalize_hide_gen(0, 3));
        assert!(!super::should_finalize_hide_gen(2, 3));
        assert!(super::should_finalize_hide_gen(3, 3));
    }
}
