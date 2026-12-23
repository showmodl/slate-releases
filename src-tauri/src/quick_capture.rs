use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, LogicalSize, Manager, PhysicalPosition, Size};
use tauri_plugin_global_shortcut::ShortcutState;

const CAPTURE_LABEL: &str = "quick_capture";
const FOCUS_GRACE_MS: u64 = 220;
const PALETTE_WIDTH_LOGICAL: f64 = 560.0;
const PALETTE_HEIGHT_LOGICAL: f64 = 432.0;
const NOTE_WIDTH_LOGICAL: f64 = 540.0;
const NOTE_HEIGHT_LOGICAL: f64 = 196.0;
const CLIPBOARD_WIDTH_LOGICAL: f64 = 560.0;
const CLIPBOARD_HEIGHT_LOGICAL: f64 = 476.0;

static LAST_CAPTURE_SHOWN_MS: AtomicU64 = AtomicU64::new(0);
static PREV_FOREGROUND_HWND: AtomicIsize = AtomicIsize::new(0);
static LAST_TARGET_HWND: AtomicIsize = AtomicIsize::new(0);
static IS_FILE_DRAGGING: AtomicBool = AtomicBool::new(false);

pub fn set_file_dragging(active: bool) {
    IS_FILE_DRAGGING.store(active, Ordering::SeqCst);
    if !active {
        LAST_CAPTURE_SHOWN_MS.store(now_ms(), Ordering::Relaxed);
    }
}

pub fn is_file_dragging() -> bool {
    IS_FILE_DRAGGING.load(Ordering::SeqCst)
}

pub fn hide_after_file_drop(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window(CAPTURE_LABEL) {
        let _ = win.hide();
    }
    PREV_FOREGROUND_HWND.store(0, Ordering::SeqCst);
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
    const EXCLUDED_LABELS: &[&str] = &["quick_capture", "dynamic_island", "island", "startup_toast"];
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
            PREV_FOREGROUND_HWND.store(raw, Ordering::SeqCst);
            LAST_TARGET_HWND.store(raw, Ordering::SeqCst);
        } else {
            PREV_FOREGROUND_HWND.store(0, Ordering::SeqCst);
        }
    }
}

#[cfg(not(windows))]
fn capture_prev_foreground_hwnd(_app: &tauri::AppHandle) {
    PREV_FOREGROUND_HWND.store(0, Ordering::SeqCst);
}

#[cfg(windows)]
fn restore_prev_foreground_hwnd(restore: bool) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{IsWindow, SetForegroundWindow};

    let raw = PREV_FOREGROUND_HWND.swap(0, Ordering::SeqCst);
    if !restore || raw == 0 {
        return;
    }
    let hwnd = HWND(raw as *mut std::ffi::c_void);
    unsafe {
        if IsWindow(hwnd).as_bool() {
            let _ = SetForegroundWindow(hwnd);
        }
    }
}

#[cfg(not(windows))]
fn restore_prev_foreground_hwnd(_restore: bool) {
    PREV_FOREGROUND_HWND.store(0, Ordering::SeqCst);
}

fn apply_panel_size(win: &tauri::WebviewWindow, tab: &str, recenter: bool) {
    let (w, h) = tab_size(tab);
    LAST_CAPTURE_SHOWN_MS.store(now_ms(), Ordering::Relaxed);
    let _ = win.set_size(Size::Logical(LogicalSize::new(w, h)));
    if recenter {
        let _ = win.center();
        return;
    }
    if let (Ok(pos), Ok(scale), Ok(Some(mon))) = (
        win.outer_position(),
        win.scale_factor(),
        win.current_monitor(),
    ) {
        let phys_w = (w * scale).round() as i32;
        let phys_h = (h * scale).round() as i32;
        let mon_pos = mon.position();
        let mon_size = mon.size();
        let margin = (16.0 * scale).round() as i32;
        let min_x = mon_pos.x + margin;
        let max_x = mon_pos.x + mon_size.width as i32 - phys_w - margin;
        let min_y = mon_pos.y + margin;
        let max_y = mon_pos.y + mon_size.height as i32 - phys_h - margin;
        let x = pos.x.clamp(min_x, max_x.max(min_x));
        let y = pos.y.clamp(min_y, max_y.max(min_y));
        let _ = win.set_position(PhysicalPosition::new(x, y));
    }
}

fn hide_internal(app: &tauri::AppHandle, restore_focus: bool) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(CAPTURE_LABEL) {
        win.hide().map_err(|e| e.to_string())?;
    }
    restore_prev_foreground_hwnd(restore_focus);
    Ok(())
}

#[cfg(windows)]
fn send_ctrl_v_to_previous(target_raw: isize) {
    use std::time::Duration;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP,
        VIRTUAL_KEY, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT, VK_V,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, IsWindow, SetForegroundWindow,
    };

    std::thread::sleep(Duration::from_millis(80));

    if target_raw != 0 {
        let target = HWND(target_raw as *mut std::ffi::c_void);
        unsafe {
            if IsWindow(target).as_bool() && GetForegroundWindow() != target {
                let _ = SetForegroundWindow(target);
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    }

    // Wait briefly for Alt/Win/Shift modifiers to be released before sending Ctrl+V.
    for _ in 0..10 {
        let mod_held = unsafe {
            let alt = (GetAsyncKeyState(VK_MENU.0 as i32) as u16 & 0x8000) != 0;
            let lwin = (GetAsyncKeyState(VK_LWIN.0 as i32) as u16 & 0x8000) != 0;
            let rwin = (GetAsyncKeyState(VK_RWIN.0 as i32) as u16 & 0x8000) != 0;
            let shift = (GetAsyncKeyState(VK_SHIFT.0 as i32) as u16 & 0x8000) != 0;
            alt || lwin || rwin || shift
        };
        if !mod_held {
            break;
        }
        std::thread::sleep(Duration::from_millis(15));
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
    let target_raw = LAST_TARGET_HWND.load(Ordering::SeqCst);
    PREV_FOREGROUND_HWND.store(0, Ordering::SeqCst);
    if let Some(win) = app.get_webview_window(CAPTURE_LABEL) {
        let _ = win.hide();
    }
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

    let already_visible = win.is_visible().unwrap_or(false);
    if !already_visible {
        capture_prev_foreground_hwnd(app);
    }

    apply_panel_size(&win, resolved, !already_visible);
    LAST_CAPTURE_SHOWN_MS.store(now_ms(), Ordering::Relaxed);
    let _ = win.show();
    let _ = win.set_focus();
    let _ = app.emit_to(
        CAPTURE_LABEL,
        "slate:capture-open",
        CaptureOpenPayload {
            tab: resolved.to_string(),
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

    if win.is_visible().unwrap_or(false) {
        let _ = hide_internal(app, true);
        return;
    }

    let _ = open_quick_panel_internal(app, Some("palette"));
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
    win.on_window_event(move |event| {
        if let tauri::WindowEvent::Focused(false) = event {
            if is_file_dragging() {
                return;
            }
            let elapsed = now_ms().saturating_sub(LAST_CAPTURE_SHOWN_MS.load(Ordering::Relaxed));
            if elapsed >= FOCUS_GRACE_MS {
                let _ = win_for_events.hide();
                PREV_FOREGROUND_HWND.store(0, Ordering::SeqCst);
            }
        }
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
    if let Some(win) = app.get_webview_window(CAPTURE_LABEL) {
        apply_panel_size(&win, resolved, false);
    }
    Ok(())
}

#[tauri::command]
pub fn hide_quick_capture(
    app: tauri::AppHandle,
    restore_focus: Option<bool>,
) -> Result<(), String> {
    hide_internal(&app, restore_focus.unwrap_or(true))
}

#[tauri::command]
pub fn submit_quick_capture(
    app: tauri::AppHandle,
    space_id: String,
    target_type: String,
    text: String,
) -> Result<(), String> {
    let clean_text = text.trim();
    if !clean_text.is_empty() {
        app.emit_to(
            "main",
            "slate:quick-capture",
            QuickCapturePayload {
                space_id,
                target_type,
                text: clean_text.to_string(),
            },
        )
        .map_err(|e| e.to_string())?;
    }

    hide_internal(&app, true)
}
