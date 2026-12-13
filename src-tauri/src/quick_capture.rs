use serde::Serialize;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

const CAPTURE_LABEL: &str = "quick_capture";
const FOCUS_GRACE_MS: u64 = 180;

static LAST_CAPTURE_SHOWN_MS: AtomicU64 = AtomicU64::new(0);

fn primary_shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::ALT), Code::Space)
}

fn fallback_shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::Space)
}

pub fn is_quick_capture_shortcut(shortcut: &Shortcut) -> bool {
    *shortcut == primary_shortcut() || *shortcut == fallback_shortcut()
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct QuickCapturePayload {
    space_id: String,
    target_type: String,
    text: String,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn handle_global_shortcut(app: &tauri::AppHandle, state: ShortcutState) {
    if state != ShortcutState::Pressed {
        return;
    }

    let Some(win) = app.get_webview_window(CAPTURE_LABEL) else {
        return;
    };

    if win.is_visible().unwrap_or(false) {
        let _ = win.hide();
        return;
    }

    LAST_CAPTURE_SHOWN_MS.store(now_ms(), Ordering::Relaxed);
    let _ = win.center();
    let _ = win.show();
    let _ = win.set_focus();
    let _ = app.emit_to(CAPTURE_LABEL, "slate:capture-open", ());
}

pub fn setup_quick_capture(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let win = tauri::WebviewWindowBuilder::new(
        app,
        CAPTURE_LABEL,
        tauri::WebviewUrl::App("capture.html".into()),
    )
    .title("Slate — Быстрый ввод")
    .inner_size(540.0, 156.0)
    .decorations(false)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(false)
    .center()
    .build()?;

    let win_for_events = win.clone();
    win.on_window_event(move |event| {
        if let tauri::WindowEvent::Focused(false) = event {
            let elapsed = now_ms().saturating_sub(LAST_CAPTURE_SHOWN_MS.load(Ordering::Relaxed));
            if elapsed >= FOCUS_GRACE_MS {
                let _ = win_for_events.hide();
            }
        }
    });

    if let Err(err) = app.global_shortcut().register(primary_shortcut()) {
        eprintln!("Slate Quick Capture: Alt+Space unavailable ({err}), trying Ctrl+Shift+Space");
        if let Err(fb_err) = app.global_shortcut().register(fallback_shortcut()) {
            eprintln!("Slate Quick Capture: fallback Ctrl+Shift+Space failed ({fb_err})");
        }
    }

    Ok(())
}

#[tauri::command]
pub fn hide_quick_capture(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(CAPTURE_LABEL) {
        win.hide().map_err(|e| e.to_string())?;
    }
    Ok(())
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

    if let Some(win) = app.get_webview_window(CAPTURE_LABEL) {
        let _ = win.hide();
    }
    Ok(())
}
