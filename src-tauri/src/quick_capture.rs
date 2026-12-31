use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, LogicalSize, Manager, PhysicalPosition, Size};
use tauri_plugin_global_shortcut::ShortcutState;

const CAPTURE_LABEL: &str = "quick_capture";
const FOCUS_GRACE_MS: u64 = 220;
const MOVE_SAVE_DEBOUNCE_MS: u64 = 350;
const PROGRAMMATIC_MOVE_IGNORE_MS: u64 = 400;
const PALETTE_WIDTH_LOGICAL: f64 = 560.0;
const PALETTE_HEIGHT_LOGICAL: f64 = 432.0;
const NOTE_WIDTH_LOGICAL: f64 = 540.0;
const NOTE_HEIGHT_LOGICAL: f64 = 196.0;
const CLIPBOARD_WIDTH_LOGICAL: f64 = 560.0;
const CLIPBOARD_HEIGHT_LOGICAL: f64 = 476.0;

static LAST_CAPTURE_SHOWN_MS: AtomicU64 = AtomicU64::new(0);
static LAST_EXTERNAL_HWND: AtomicIsize = AtomicIsize::new(0);
static IS_FILE_DRAGGING: AtomicBool = AtomicBool::new(false);
static IS_PROGRAMMATIC_MOVE: AtomicBool = AtomicBool::new(false);
static LAST_PROGRAMMATIC_MOVE_MS: AtomicU64 = AtomicU64::new(0);
static LAST_PROGRAMMATIC_POS: OnceLock<Mutex<Option<(i32, i32)>>> = OnceLock::new();
static PENDING_USER_POS: OnceLock<Mutex<Option<(i32, i32)>>> = OnceLock::new();
static MOVE_SAVE_GEN: AtomicU64 = AtomicU64::new(0);
static CAPTURE_OPEN_SEQ: AtomicU64 = AtomicU64::new(0);
static CAPTURE_VIS_GEN: AtomicU64 = AtomicU64::new(0);
static CAPTURE_CLOSING: AtomicBool = AtomicBool::new(false);
static CURRENT_TAB: OnceLock<Mutex<&'static str>> = OnceLock::new();

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CaptureHidePayload {
    gen_id: u64,
}

fn should_finalize_capture_hide(expected_gen: u64, current_gen: u64) -> bool {
    expected_gen != 0 && expected_gen == current_gen
}

#[derive(Clone, Copy, Debug)]
pub struct MonitorWorkArea {
    pub left: i32,
    pub top: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
}

impl PartialEq for MonitorWorkArea {
    fn eq(&self, other: &Self) -> bool {
        self.left == other.left
            && self.top == other.top
            && self.width == other.width
            && self.height == other.height
            && self.scale_factor.to_bits() == other.scale_factor.to_bits()
    }
}
impl Eq for MonitorWorkArea {}

pub fn set_file_dragging(active: bool) {
    IS_FILE_DRAGGING.store(active, Ordering::SeqCst);
    if !active {
        LAST_CAPTURE_SHOWN_MS.store(now_ms(), Ordering::Relaxed);
    }
}

pub fn is_file_dragging() -> bool {
    IS_FILE_DRAGGING.load(Ordering::SeqCst)
}

pub fn last_external_hwnd() -> isize {
    LAST_EXTERNAL_HWND.load(Ordering::SeqCst)
}

pub fn hide_for_window_action(app: &tauri::AppHandle) {
    MOVE_SAVE_GEN.fetch_add(1, Ordering::SeqCst);
    flush_pending_user_pos(app);
    if let Some(win) = app.get_webview_window(CAPTURE_LABEL) {
        let _ = win.hide();
    }
    crate::power_mem::on_quick_capture_hidden(app);
}

pub fn hide_after_file_drop(app: &tauri::AppHandle) {
    MOVE_SAVE_GEN.fetch_add(1, Ordering::SeqCst);
    flush_pending_user_pos(app);
    LAST_EXTERNAL_HWND.store(0, Ordering::SeqCst);
    if let Some(win) = app.get_webview_window(CAPTURE_LABEL) {
        let _ = win.hide();
    }
    crate::power_mem::on_quick_capture_hidden(app);
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct QuickCapturePayload {
    space_id: String,
    target_type: String,
    text: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CaptureOpenPayload {
    tab: String,
    seq: u64,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn normalize_tab(raw: Option<&str>) -> &'static str {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("note") => "note",
        Some("clipboard") => "clipboard",
        _ => "palette",
    }
}

fn tab_size(tab: &str) -> (f64, f64) {
    match tab {
        "clipboard" => (CLIPBOARD_WIDTH_LOGICAL, CLIPBOARD_HEIGHT_LOGICAL),
        "note" => (NOTE_WIDTH_LOGICAL, NOTE_HEIGHT_LOGICAL),
        _ => (PALETTE_WIDTH_LOGICAL, PALETTE_HEIGHT_LOGICAL),
    }
}

#[cfg(windows)]
fn is_auxiliary_slate_window(app: &tauri::AppHandle, fg_raw: isize) -> bool {
    const EXCLUDED_LABELS: &[&str] = &[
        "quick_capture",
        "dynamic_island",
        "island",
        "startup_toast",
        "ocr_overlay",
    ];
    for label in EXCLUDED_LABELS {
        if let Some(w) = app.get_webview_window(label) {
            if let Ok(hwnd) = w.hwnd() {
                if hwnd.0 as isize == fg_raw {
                    return true;
                }
            }
        }
    }
    false
}

#[cfg(windows)]
fn capture_prev_foreground_hwnd(app: &tauri::AppHandle) {
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, IsWindow};

    unsafe {
        let fg = GetForegroundWindow();
        let raw = fg.0 as isize;
        if raw != 0 && IsWindow(fg).as_bool() && !is_auxiliary_slate_window(app, raw) {
            LAST_EXTERNAL_HWND.store(raw, Ordering::SeqCst);
        } else {
            LAST_EXTERNAL_HWND.store(0, Ordering::SeqCst);
        }
    }
}

#[cfg(not(windows))]
fn capture_prev_foreground_hwnd(_app: &tauri::AppHandle) {
    LAST_EXTERNAL_HWND.store(0, Ordering::SeqCst);
}

fn last_programmatic_pos_slot() -> &'static Mutex<Option<(i32, i32)>> {
    LAST_PROGRAMMATIC_POS.get_or_init(|| Mutex::new(None))
}

fn pending_user_pos_slot() -> &'static Mutex<Option<(i32, i32)>> {
    PENDING_USER_POS.get_or_init(|| Mutex::new(None))
}

fn current_tab_slot() -> &'static Mutex<&'static str> {
    CURRENT_TAB.get_or_init(|| Mutex::new("palette"))
}

struct ProgrammaticMoveGuard;

impl ProgrammaticMoveGuard {
    fn new() -> Self {
        IS_PROGRAMMATIC_MOVE.store(true, Ordering::SeqCst);
        Self
    }
}

impl Drop for ProgrammaticMoveGuard {
    fn drop(&mut self) {
        IS_PROGRAMMATIC_MOVE.store(false, Ordering::SeqCst);
    }
}

fn record_programmatic_pos(x: i32, y: i32) {
    if let Ok(mut slot) = last_programmatic_pos_slot().lock() {
        *slot = Some((x, y));
    }
    LAST_PROGRAMMATIC_MOVE_MS.store(now_ms(), Ordering::Relaxed);
}

fn is_programmatic_move_event(x: i32, y: i32) -> bool {
    if IS_PROGRAMMATIC_MOVE.load(Ordering::SeqCst) {
        return true;
    }
    let elapsed = now_ms().saturating_sub(LAST_PROGRAMMATIC_MOVE_MS.load(Ordering::Relaxed));
    if elapsed < PROGRAMMATIC_MOVE_IGNORE_MS {
        if let Ok(slot) = last_programmatic_pos_slot().lock() {
            return *slot == Some((x, y));
        }
    }
    false
}

fn flush_pending_user_pos(app: &tauri::AppHandle) {
    let pending = pending_user_pos_slot()
        .lock()
        .ok()
        .and_then(|mut slot| slot.take());
    if let Some(pos) = pending {
        let _ = crate::settings::set_quick_capture_pos(app, Some(pos));
    }
}

pub fn clamp_pos_to_work_area(
    x: i32,
    y: i32,
    win_w: i32,
    win_h: i32,
    wa: MonitorWorkArea,
) -> (i32, i32) {
    let min_x = wa.left;
    let max_x = (wa.left.saturating_add(wa.width as i32) - win_w).max(min_x);
    let min_y = wa.top;
    let max_y = (wa.top.saturating_add(wa.height as i32) - win_h).max(min_y);
    (x.clamp(min_x, max_x), y.clamp(min_y, max_y))
}

pub fn center_in_work_area(logical_w: f64, logical_h: f64, wa: MonitorWorkArea) -> (i32, i32) {
    let scale = wa.scale_factor.max(0.5);
    let phys_w = (logical_w * scale).round() as i32;
    let phys_h = (logical_h * scale).round() as i32;
    let raw_x = wa.left + (wa.width as i32 - phys_w) / 2;
    let raw_y = wa.top + (wa.height as i32 - phys_h) / 2;
    clamp_pos_to_work_area(raw_x, raw_y, phys_w, phys_h, wa)
}

pub fn resolve_saved_position(
    saved: Option<(i32, i32)>,
    logical_w: f64,
    logical_h: f64,
    monitors: &[MonitorWorkArea],
    active_monitor: Option<MonitorWorkArea>,
) -> Option<(i32, i32)> {
    let fallback = active_monitor.or_else(|| monitors.first().copied());
    let Some((sx, sy)) = saved else {
        return fallback.map(|wa| center_in_work_area(logical_w, logical_h, wa));
    };

    let mut best: Option<(i64, MonitorWorkArea, i32, i32)> = None;
    for &m in monitors {
        let scale = m.scale_factor.max(0.5);
        let phys_w = (logical_w * scale).round() as i32;
        let phys_h = (logical_h * scale).round() as i32;
        let mon_r = m.left.saturating_add(m.width as i32);
        let mon_b = m.top.saturating_add(m.height as i32);
        let ix = (sx.saturating_add(phys_w).min(mon_r) - sx.max(m.left)).max(0) as i64;
        let iy = (sy.saturating_add(phys_h).min(mon_b) - sy.max(m.top)).max(0) as i64;
        let area = ix * iy;
        if area > 0 && best.is_none_or(|(best_area, _, _, _)| area > best_area) {
            best = Some((area, m, phys_w, phys_h));
        }
    }

    if let Some((_, best_mon, phys_w, phys_h)) = best {
        Some(clamp_pos_to_work_area(sx, sy, phys_w, phys_h, best_mon))
    } else {
        fallback.map(|wa| center_in_work_area(logical_w, logical_h, wa))
    }
}

fn monitor_to_work_area(mon: &tauri::Monitor) -> MonitorWorkArea {
    let wa = mon.work_area();
    MonitorWorkArea {
        left: wa.position.x,
        top: wa.position.y,
        width: wa.size.width,
        height: wa.size.height,
        scale_factor: mon.scale_factor(),
    }
}

#[cfg(windows)]
fn monitor_work_area_under_cursor(available: &[tauri::Monitor]) -> Option<MonitorWorkArea> {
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
            if let Some(found) = available.iter().find(|m| {
                m.position().x == info.rcMonitor.left && m.position().y == info.rcMonitor.top
            }) {
                return Some(monitor_to_work_area(found));
            }
        }
    }
    None
}

#[cfg(not(windows))]
fn monitor_work_area_under_cursor(_available: &[tauri::Monitor]) -> Option<MonitorWorkArea> {
    None
}

fn apply_panel_size(
    app: &tauri::AppHandle,
    win: &tauri::WebviewWindow,
    tab: &'static str,
    opening: bool,
) {
    let (w, h) = tab_size(tab);
    if let Ok(mut slot) = current_tab_slot().lock() {
        *slot = tab;
    }
    LAST_CAPTURE_SHOWN_MS.store(now_ms(), Ordering::Relaxed);
    let _guard = ProgrammaticMoveGuard::new();

    let available = win.available_monitors().unwrap_or_default();
    let monitors: Vec<MonitorWorkArea> = available.iter().map(monitor_to_work_area).collect();
    let active_mon = monitor_work_area_under_cursor(&available)
        .or_else(|| {
            win.current_monitor()
                .ok()
                .flatten()
                .map(|m| monitor_to_work_area(&m))
        })
        .or_else(|| {
            win.primary_monitor()
                .ok()
                .flatten()
                .map(|m| monitor_to_work_area(&m))
        })
        .or_else(|| monitors.first().copied());

    if opening {
        let saved = app
            .try_state::<crate::settings::SettingsState>()
            .and_then(|s| s.quick_capture_pos());
        if let Some((tx, ty)) = resolve_saved_position(saved, w, h, &monitors, active_mon) {
            record_programmatic_pos(tx, ty);
            let _ = win.set_position(PhysicalPosition::new(tx, ty));
            let _ = win.set_size(Size::Logical(LogicalSize::new(w, h)));
            if let Ok(Some(cur_mon)) = win.current_monitor() {
                let wa = monitor_to_work_area(&cur_mon);
                let scale = wa.scale_factor.max(0.5);
                let phys_w = (w * scale).round() as i32;
                let phys_h = (h * scale).round() as i32;
                let (cx, cy) = clamp_pos_to_work_area(tx, ty, phys_w, phys_h, wa);
                if (cx, cy) != (tx, ty) {
                    record_programmatic_pos(cx, cy);
                    let _ = win.set_position(PhysicalPosition::new(cx, cy));
                }
            }
        } else {
            let _ = win.set_size(Size::Logical(LogicalSize::new(w, h)));
            let _ = win.center();
        }
        return;
    }

    let _ = win.set_size(Size::Logical(LogicalSize::new(w, h)));
    let cur_wa = win
        .current_monitor()
        .ok()
        .flatten()
        .map(|m| monitor_to_work_area(&m))
        .or(active_mon);
    if let (Ok(pos), Some(wa)) = (win.outer_position(), cur_wa) {
        let scale = wa.scale_factor.max(0.5);
        let phys_w = (w * scale).round() as i32;
        let phys_h = (h * scale).round() as i32;
        let (cx, cy) = clamp_pos_to_work_area(pos.x, pos.y, phys_w, phys_h, wa);
        if (cx, cy) != (pos.x, pos.y) {
            record_programmatic_pos(cx, cy);
            let _ = win.set_position(PhysicalPosition::new(cx, cy));
        }
    }
}

fn hide_internal(app: &tauri::AppHandle) -> Result<(), String> {
    CAPTURE_VIS_GEN.fetch_add(1, Ordering::SeqCst);
    CAPTURE_CLOSING.store(false, Ordering::SeqCst);
    MOVE_SAVE_GEN.fetch_add(1, Ordering::SeqCst);
    flush_pending_user_pos(app);
    LAST_EXTERNAL_HWND.store(0, Ordering::SeqCst);
    if let Some(win) = app.get_webview_window(CAPTURE_LABEL) {
        win.hide().map_err(|e| e.to_string())?;
    }
    crate::power_mem::on_quick_capture_hidden(app);
    Ok(())
}

fn finalize_capture_hide(app: &tauri::AppHandle, expected_gen: u64) -> Result<(), String> {
    if !should_finalize_capture_hide(expected_gen, CAPTURE_VIS_GEN.load(Ordering::SeqCst)) {
        return Ok(());
    }
    CAPTURE_CLOSING.store(false, Ordering::SeqCst);
    if let Some(win) = app.get_webview_window(CAPTURE_LABEL) {
        win.hide().map_err(|e| e.to_string())?;
    }
    crate::power_mem::on_quick_capture_hidden(app);
    Ok(())
}

fn request_animated_hide(app: &tauri::AppHandle, restore_focus: bool) -> Result<(), String> {
    let Some(win) = app.get_webview_window(CAPTURE_LABEL) else {
        CAPTURE_CLOSING.store(false, Ordering::SeqCst);
        return Ok(());
    };
    if !win.is_visible().unwrap_or(false) {
        CAPTURE_CLOSING.store(false, Ordering::SeqCst);
        return Ok(());
    }
    if CAPTURE_CLOSING.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    let gen_id = CAPTURE_VIS_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    MOVE_SAVE_GEN.fetch_add(1, Ordering::SeqCst);
    flush_pending_user_pos(app);
    let target_raw = LAST_EXTERNAL_HWND.swap(0, Ordering::SeqCst);
    if restore_focus && target_raw != 0 {
        focus_target_hwnd_best_effort(target_raw);
    }
    let _ = app.emit_to(
        CAPTURE_LABEL,
        "slate:capture-begin-hide",
        CaptureHidePayload { gen_id },
    );
    let app_clone = app.clone();
    std::thread::Builder::new()
        .name("slate-capture-hide".to_string())
        .spawn(move || {
            std::thread::sleep(Duration::from_millis(190));
            let _ = finalize_capture_hide(&app_clone, gen_id);
        })
        .ok();
    Ok(())
}

#[cfg(windows)]
fn focus_target_hwnd_best_effort(target_raw: isize) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowThreadProcessId, IsWindow, SetForegroundWindow,
    };

    if target_raw == 0 {
        return;
    }
    let target = HWND(target_raw as *mut std::ffi::c_void);
    unsafe {
        if !IsWindow(target).as_bool() {
            return;
        }
        if GetForegroundWindow() == target {
            return;
        }
        let _ = SetForegroundWindow(target);
        if GetForegroundWindow() == target {
            return;
        }
        let fg = GetForegroundWindow();
        let cur_tid = GetCurrentThreadId();
        let fg_tid = if (fg.0 as isize) != 0 {
            GetWindowThreadProcessId(fg, None)
        } else {
            0
        };
        let attached = fg_tid != 0 && fg_tid != cur_tid && AttachThreadInput(cur_tid, fg_tid, true).as_bool();
        let _ = SetForegroundWindow(target);
        if attached {
            let _ = AttachThreadInput(cur_tid, fg_tid, false);
        }
    }
}

#[cfg(not(windows))]
fn focus_target_hwnd_best_effort(_target_raw: isize) {}

#[cfg(windows)]
fn send_ctrl_v_to_previous(target_raw: isize) {
    use std::time::Duration;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP,
        VIRTUAL_KEY, VK_CONTROL, VK_LMENU, VK_LSHIFT, VK_MENU, VK_RMENU, VK_RSHIFT, VK_SHIFT,
        VK_SPACE, VK_V,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, IsWindow};

    if target_raw == 0 {
        return;
    }
    let target = HWND(target_raw as *mut std::ffi::c_void);
    unsafe {
        if !IsWindow(target).as_bool() {
            return;
        }
        if GetForegroundWindow() != target {
            focus_target_hwnd_best_effort(target_raw);
        }
    }
    std::thread::sleep(Duration::from_millis(60));

    // Bail cleanly if UIPI/Admin prevented focus switch (item stays in system clipboard).
    unsafe {
        if !IsWindow(target).as_bool() || GetForegroundWindow() != target {
            return;
        }
    }

    let make_key = |vk: u16, up: bool| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: 0,
                dwFlags: if up { KEYEVENTF_KEYUP } else { Default::default() },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };

    // Explicitly release Alt/Shift/Space/V modifiers that may linger after Alt+Space or Alt+V.
    let mut release_inputs = Vec::with_capacity(8);
    let mod_vks = [
        VK_MENU.0,
        VK_LMENU.0,
        VK_RMENU.0,
        VK_SHIFT.0,
        VK_LSHIFT.0,
        VK_RSHIFT.0,
        VK_SPACE.0,
        VK_V.0,
    ];
    let mut any_held = false;
    for &vk in &mod_vks {
        let held = unsafe { (GetAsyncKeyState(vk as i32) as u16 & 0x8000) != 0 };
        if held {
            any_held = true;
            release_inputs.push(make_key(vk, true));
        }
    }
    if any_held {
        for &vk in &[VK_MENU.0, VK_LMENU.0, VK_RMENU.0, VK_SHIFT.0, VK_SPACE.0] {
            if !release_inputs.iter().any(|inp| unsafe { inp.Anonymous.ki.wVk.0 == vk }) {
                release_inputs.push(make_key(vk, true));
            }
        }
        unsafe {
            let _ = SendInput(&release_inputs, std::mem::size_of::<INPUT>() as i32);
        }
        std::thread::sleep(Duration::from_millis(12));
    }

    let inputs = [
        make_key(VK_CONTROL.0, false),
        make_key(VK_V.0, false),
        make_key(VK_V.0, true),
        make_key(VK_CONTROL.0, true),
    ];
    unsafe {
        let _ = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

#[cfg(not(windows))]
fn send_ctrl_v_to_previous(_target_raw: isize) {}

pub fn hide_and_paste_to_previous(app: &tauri::AppHandle) {
    CAPTURE_VIS_GEN.fetch_add(1, Ordering::SeqCst);
    CAPTURE_CLOSING.store(false, Ordering::SeqCst);
    MOVE_SAVE_GEN.fetch_add(1, Ordering::SeqCst);
    flush_pending_user_pos(app);
    let target_raw = LAST_EXTERNAL_HWND.swap(0, Ordering::SeqCst);
    if let Some(win) = app.get_webview_window(CAPTURE_LABEL) {
        let _ = win.hide();
    }
    crate::power_mem::on_quick_capture_hidden(app);
    // Restore foreground immediately while Slate still owns foreground transition permission.
    focus_target_hwnd_best_effort(target_raw);
    std::thread::Builder::new()
        .name("slate-auto-paste".to_string())
        .spawn(move || send_ctrl_v_to_previous(target_raw))
        .ok();
}

pub fn open_quick_panel_internal(app: &tauri::AppHandle, tab: Option<&str>) -> Result<(), String> {
    let resolved = normalize_tab(tab);
    let Some(win) = app.get_webview_window(CAPTURE_LABEL) else {
        return Ok(());
    };

    CAPTURE_VIS_GEN.fetch_add(1, Ordering::SeqCst);
    let was_closing = CAPTURE_CLOSING.swap(false, Ordering::SeqCst);
    let already_visible = win.is_visible().unwrap_or(false) && !was_closing;
    if !already_visible {
        capture_prev_foreground_hwnd(app);
    }

    apply_panel_size(app, &win, resolved, !already_visible);
    if let Ok(mut slot) = current_tab_slot().lock() {
        *slot = resolved;
    }
    let seq = CAPTURE_OPEN_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    LAST_CAPTURE_SHOWN_MS.store(now_ms(), Ordering::Relaxed);
    crate::power_mem::on_quick_capture_shown(app);
    let _ = win.show();
    let _ = win.set_focus();
    let _ = app.emit_to(
        CAPTURE_LABEL,
        "slate:capture-open",
        CaptureOpenPayload {
            tab: resolved.to_string(),
            seq,
        },
    );
    let _ = app.emit_to(
        "main",
        "slate:quick-capture-opened",
        CaptureOpenPayload {
            tab: resolved.to_string(),
            seq,
        },
    );
    Ok(())
}

pub fn handle_global_shortcut(app: &tauri::AppHandle, state: ShortcutState) {
    if state != ShortcutState::Pressed {
        return;
    }

    let Some(win) = app.get_webview_window(CAPTURE_LABEL) else {
        return;
    };

    let is_open = win.is_visible().unwrap_or(false) && !CAPTURE_CLOSING.load(Ordering::SeqCst);
    if is_open {
        let cur = current_tab_slot().lock().map(|s| *s).unwrap_or("palette");
        if cur == "palette" {
            let _ = request_animated_hide(app, true);
        } else {
            let _ = open_quick_panel_internal(app, Some("palette"));
        }
        return;
    }

    let _ = open_quick_panel_internal(app, Some("palette"));
}

pub fn handle_clipboard_shortcut(app: &tauri::AppHandle, state: ShortcutState) {
    if state != ShortcutState::Pressed {
        return;
    }

    let Some(win) = app.get_webview_window(CAPTURE_LABEL) else {
        return;
    };

    let is_open = win.is_visible().unwrap_or(false) && !CAPTURE_CLOSING.load(Ordering::SeqCst);
    if is_open {
        let cur = current_tab_slot().lock().map(|s| *s).unwrap_or("palette");
        if cur == "clipboard" {
            let _ = request_animated_hide(app, true);
        } else {
            let _ = open_quick_panel_internal(app, Some("clipboard"));
        }
        return;
    }

    let _ = open_quick_panel_internal(app, Some("clipboard"));
}

pub fn setup_quick_capture(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let win = tauri::WebviewWindowBuilder::new(
        app,
        CAPTURE_LABEL,
        tauri::WebviewUrl::App("capture.html".into()),
    )
    .title("Slate — Quick Panel")
    .inner_size(PALETTE_WIDTH_LOGICAL, PALETTE_HEIGHT_LOGICAL)
    .decorations(false)
    .transparent(true)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(false)
    .shadow(false)
    .center()
    .build()?;

    let win_for_events = win.clone();
    win.on_window_event(move |event| match event {
        tauri::WindowEvent::Moved(pos) => {
            if !win_for_events.is_visible().unwrap_or(false)
                || is_programmatic_move_event(pos.x, pos.y)
            {
                return;
            }
            LAST_CAPTURE_SHOWN_MS.store(now_ms(), Ordering::Relaxed);
            if let Ok(mut slot) = pending_user_pos_slot().lock() {
                *slot = Some((pos.x, pos.y));
            }
            let save_gen = MOVE_SAVE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
            let app_handle = win_for_events.app_handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(MOVE_SAVE_DEBOUNCE_MS));
                if MOVE_SAVE_GEN.load(Ordering::SeqCst) == save_gen {
                    flush_pending_user_pos(&app_handle);
                }
            });
        }
        tauri::WindowEvent::Focused(false) => {
            if is_file_dragging() || CAPTURE_CLOSING.load(Ordering::SeqCst) {
                return;
            }
            let elapsed = now_ms().saturating_sub(LAST_CAPTURE_SHOWN_MS.load(Ordering::Relaxed));
            if elapsed >= FOCUS_GRACE_MS {
                let _ = request_animated_hide(win_for_events.app_handle(), false);
            }
        }
        _ => {}
    });

    Ok(())
}

#[tauri::command]
pub fn open_quick_capture(app: tauri::AppHandle, tab: Option<String>) -> Result<(), String> {
    open_quick_panel_internal(&app, tab.as_deref())
}

#[tauri::command]
pub fn set_quick_capture_mode(app: tauri::AppHandle, tab: String) -> Result<(), String> {
    let resolved = normalize_tab(Some(&tab));
    if let Ok(mut slot) = current_tab_slot().lock() {
        *slot = resolved;
    }
    if let Some(win) = app.get_webview_window(CAPTURE_LABEL) {
        apply_panel_size(&app, &win, resolved, false);
    }
    Ok(())
}

#[tauri::command]
pub fn reset_quick_capture_position(app: tauri::AppHandle) -> Result<(), String> {
    MOVE_SAVE_GEN.fetch_add(1, Ordering::SeqCst);
    if let Ok(mut slot) = pending_user_pos_slot().lock() {
        *slot = None;
    }
    crate::settings::set_quick_capture_pos(&app, None)?;
    if let Some(win) = app.get_webview_window(CAPTURE_LABEL) {
        let tab = current_tab_slot()
            .lock()
            .map(|s| *s)
            .unwrap_or("palette");
        let (w, h) = tab_size(tab);
        let mon = win
            .current_monitor()
            .ok()
            .flatten()
            .or_else(|| win.primary_monitor().ok().flatten());
        let _guard = ProgrammaticMoveGuard::new();
        if let Some(m) = mon {
            let wa = monitor_to_work_area(&m);
            let (cx, cy) = center_in_work_area(w, h, wa);
            record_programmatic_pos(cx, cy);
            let _ = win.set_position(PhysicalPosition::new(cx, cy));
        } else {
            let _ = win.center();
        }
        LAST_CAPTURE_SHOWN_MS.store(now_ms(), Ordering::Relaxed);
        let _ = win.set_focus();
    }
    Ok(())
}

#[tauri::command]
pub fn hide_quick_capture(
    app: tauri::AppHandle,
    restore_focus: Option<bool>,
    gen_id: Option<u64>,
    immediate: Option<bool>,
) -> Result<(), String> {
    if let Some(expected_gen) = gen_id {
        return finalize_capture_hide(&app, expected_gen);
    }
    if immediate == Some(true) {
        if restore_focus == Some(true) {
            let target_raw = LAST_EXTERNAL_HWND.swap(0, Ordering::SeqCst);
            hide_internal(&app)?;
            if target_raw != 0 {
                focus_target_hwnd_best_effort(target_raw);
            }
            return Ok(());
        }
        return hide_internal(&app);
    }
    request_animated_hide(&app, restore_focus.unwrap_or(true))
}

#[tauri::command]
pub fn submit_quick_capture(
    app: tauri::AppHandle,
    space_id: String,
    target_type: String,
    text: String,
) -> Result<(), String> {
    let clean_text = text.trim();
    hide_internal(&app)?;
    if !clean_text.is_empty() {
        crate::power_mem::dispatch_to_main_silent(
            &app,
            "slate:quick-capture",
            QuickCapturePayload {
                space_id,
                target_type,
                text: clean_text.to_string(),
            },
        );
    }

    Ok(())
}

#[tauri::command]
pub fn palette_navigate_item(
    app: tauri::AppHandle,
    payload: serde_json::Value,
) -> Result<(), String> {
    hide_internal(&app)?;
    crate::system_app::show_main_window_and_emit(&app, "slate:navigate-item", payload);
    Ok(())
}

#[tauri::command]
pub fn palette_dispatch_bridge(
    app: tauri::AppHandle,
    payload: serde_json::Value,
    show_main: bool,
) -> Result<(), String> {
    hide_internal(&app)?;
    if payload.get("action").and_then(|v| v.as_str()) == Some("applyWindowLayout")
        && let Some(raw_slots) = payload.get("slots").or_else(|| payload.get("layout"))
        && let Ok(slots) = serde_json::from_value::<Vec<crate::window_layouts::WindowLayoutSlot>>(raw_slots.clone())
    {
        let hide_after = payload.get("hideMainAfter").and_then(|v| v.as_bool());
        let sweep_others = payload.get("sweepOthers").and_then(|v| v.as_bool());
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = crate::window_layouts::apply_window_layout(
                app_clone,
                slots,
                hide_after,
                sweep_others,
            )
            .await;
        });
        return Ok(());
    }
    if show_main {
        crate::system_app::show_main_window_and_emit(&app, "slate:module-bridge", payload);
    } else {
        crate::power_mem::dispatch_to_main_silent(&app, "slate:module-bridge", payload);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        center_in_work_area, clamp_pos_to_work_area, resolve_saved_position, MonitorWorkArea,
    };

    #[test]
    fn clamp_saved_position_primary_negative_and_disconnected_monitor() {
        let primary = MonitorWorkArea {
            left: 0,
            top: 0,
            width: 1920,
            height: 1040,
            scale_factor: 1.0,
        };
        let left_neg = MonitorWorkArea {
            left: -1920,
            top: -1080,
            width: 1920,
            height: 1040,
            scale_factor: 1.0,
        };

        // Inside primary stays exact.
        assert_eq!(
            resolve_saved_position(Some((200, 150)), 560.0, 432.0, &[primary], Some(primary)),
            Some((200, 150))
        );

        // Partially past right/bottom edges clamps cleanly inside work area (above taskbar).
        assert_eq!(
            clamp_pos_to_work_area(1600, 800, 560, 476, primary),
            (1360, 564)
        );
        assert_eq!(
            resolve_saved_position(Some((1600, 800)), 560.0, 476.0, &[primary], Some(primary)),
            Some((1360, 564))
        );

        // Negative-coordinate monitor stays and clamps inside its own work area.
        assert_eq!(
            resolve_saved_position(
                Some((-400, -300)),
                560.0,
                432.0,
                &[primary, left_neg],
                Some(primary)
            ),
            Some((-560, -472))
        );

        // Disconnected second monitor falls back to center of active monitor's work area.
        assert_eq!(
            resolve_saved_position(Some((2200, 200)), 560.0, 432.0, &[primary], Some(primary)),
            Some(center_in_work_area(560.0, 432.0, primary))
        );

        // No saved position centers on active monitor.
        assert_eq!(
            resolve_saved_position(None, 560.0, 432.0, &[primary], Some(primary)),
            Some((680, 304))
        );
    }

    #[test]
    fn capture_hide_generation_guard_rejects_zero_and_stale_tokens() {
        assert!(!super::should_finalize_capture_hide(0, 0));
        assert!(!super::should_finalize_capture_hide(0, 5));
        assert!(!super::should_finalize_capture_hide(4, 5));
        assert!(super::should_finalize_capture_hide(5, 5));
    }
}
