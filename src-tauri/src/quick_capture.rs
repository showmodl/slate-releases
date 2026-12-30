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
static LAST_EXTERNAL_HWND: AtomicIsize = AtomicIsize::new(0);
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

fn hide_internal(app: &tauri::AppHandle) -> Result<(), String> {
    LAST_EXTERNAL_HWND.store(0, Ordering::SeqCst);
    if let Some(win) = app.get_webview_window(CAPTURE_LABEL) {
        win.hide().map_err(|e| e.to_string())?;
    }
    crate::power_mem::on_quick_capture_hidden(app);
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

    // Explicitly release Alt/Shift/Space modifiers that may linger after Alt+Space.
    let mut release_inputs = Vec::with_capacity(7);
    let mod_vks = [
        VK_MENU.0,
        VK_LMENU.0,
        VK_RMENU.0,
        VK_SHIFT.0,
        VK_LSHIFT.0,
        VK_RSHIFT.0,
        VK_SPACE.0,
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

    let already_visible = win.is_visible().unwrap_or(false);
    if !already_visible {
        capture_prev_foreground_hwnd(app);
    }

    apply_panel_size(&win, resolved, !already_visible);
    LAST_CAPTURE_SHOWN_MS.store(now_ms(), Ordering::Relaxed);
    crate::power_mem::on_quick_capture_shown(app);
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
        let _ = hide_internal(app);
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
                LAST_EXTERNAL_HWND.store(0, Ordering::SeqCst);
                let _ = win_for_events.hide();
                crate::power_mem::on_quick_capture_hidden(win_for_events.app_handle());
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
    _restore_focus: Option<bool>,
) -> Result<(), String> {
    hide_internal(&app)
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
    crate::system_app::show_main_window(&app);
    app.emit_to("main", "slate:navigate-item", payload)
        .map_err(|e| e.to_string())?;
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
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = crate::window_layouts::apply_window_layout(app_clone, slots, hide_after).await;
        });
        return Ok(());
    }
    if show_main {
        crate::system_app::show_main_window(&app);
        app.emit_to("main", "slate:module-bridge", payload)
            .map_err(|e| e.to_string())?;
    } else {
        crate::power_mem::dispatch_to_main_silent(&app, "slate:module-bridge", payload);
    }
    Ok(())
}
