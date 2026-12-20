use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{Emitter, Manager};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut};

const ISLAND_LABEL: &str = "dynamic_island";
const ISLAND_WIDTH_LOGICAL: f64 = 452.0;
const ISLAND_HEIGHT_LOGICAL: f64 = 104.0;
const ISLAND_MIN_HEIGHT_LOGICAL: f64 = 72.0;
const ISLAND_TOP_MARGIN_LOGICAL: f64 = 14.0;

static ISLAND_VISIBLE: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Serialize)]
struct IslandVisibilityPayload {
    visible: bool,
}

fn primary_shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::ALT), Code::KeyM)
}

fn fallback_shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::KeyM)
}

pub fn is_island_shortcut(shortcut: &Shortcut) -> bool {
    *shortcut == primary_shortcut() || *shortcut == fallback_shortcut()
}

fn compute_top_center_physical(win: &tauri::WebviewWindow, width_logical: f64) -> Option<(i32, i32)> {
    let monitor = win
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| win.current_monitor().ok().flatten())?;
    let pos = monitor.position();
    let size = monitor.size();
    let scale = monitor.scale_factor();

    let island_w = (width_logical * scale).round() as i32;
    let margin_y = (ISLAND_TOP_MARGIN_LOGICAL * scale).round() as i32;

    let x = pos.x + ((size.width as i32 - island_w) / 2);
    let y = pos.y + margin_y;
    Some((x, y))
}

#[cfg(windows)]
fn apply_no_activate_styles(win: &tauri::WebviewWindow) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, GWL_EXSTYLE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
        WS_EX_TOPMOST,
    };

    if let Ok(raw_hwnd) = win.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let next =
                ex | (WS_EX_NOACTIVATE.0 as isize) | (WS_EX_TOOLWINDOW.0 as isize) | (WS_EX_TOPMOST.0 as isize);
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next);
        }
    }
}

#[cfg(not(windows))]
fn apply_no_activate_styles(_win: &tauri::WebviewWindow) {}

#[cfg(windows)]
fn show_window_noactivate(win: &tauri::WebviewWindow, pos: Option<(i32, i32)>) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, ShowWindow, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        SWP_SHOWWINDOW, SW_SHOWNOACTIVATE,
    };

    if let Ok(raw_hwnd) = win.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            match pos {
                Some((x, y)) => {
                    let _ = SetWindowPos(
                        hwnd,
                        HWND_TOPMOST,
                        x,
                        y,
                        0,
                        0,
                        SWP_NOACTIVATE | SWP_NOSIZE | SWP_SHOWWINDOW,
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
        return;
    }

    let _ = win.show();
}

#[cfg(not(windows))]
fn show_window_noactivate(win: &tauri::WebviewWindow, pos: Option<(i32, i32)>) {
    if let Some((x, y)) = pos {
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
fn resize_island_noactivate(win: &tauri::WebviewWindow, width_logical: f64, height_logical: f64) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER,
    };

    let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(
        width_logical,
        height_logical,
    )));

    if let Some((x, y)) = compute_top_center_physical(win, width_logical) {
        if let Ok(raw_hwnd) = win.hwnd() {
            let hwnd = HWND(raw_hwnd.0 as _);
            unsafe {
                let _ = SetWindowPos(
                    hwnd,
                    HWND_TOPMOST,
                    x,
                    y,
                    0,
                    0,
                    SWP_NOACTIVATE | SWP_NOSIZE | SWP_NOZORDER,
                );
            }
        } else {
            let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
        }
    }
}

#[cfg(not(windows))]
fn resize_island_noactivate(win: &tauri::WebviewWindow, width_logical: f64, height_logical: f64) {
    let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(
        width_logical,
        height_logical,
    )));
    if let Some((x, y)) = compute_top_center_physical(win, width_logical) {
        let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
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

    if let Some((x, y)) = compute_top_center_physical(&win, ISLAND_WIDTH_LOGICAL) {
        let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
    }
    apply_no_activate_styles(&win);
    ISLAND_VISIBLE.store(false, Ordering::SeqCst);
    crate::media_audio::set_island_visible_flag(false);

    if let Err(err) = app.global_shortcut().register(primary_shortcut()) {
        eprintln!("Slate Island: Alt+M unavailable ({err}), trying Ctrl+Shift+M");
        if let Err(fb_err) = app.global_shortcut().register(fallback_shortcut()) {
            eprintln!("Slate Island: fallback Ctrl+Shift+M failed ({fb_err})");
        }
    }

    Ok(())
}

pub fn set_island_visible(app: &tauri::AppHandle, visible: bool) {
    ISLAND_VISIBLE.store(visible, Ordering::SeqCst);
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
    let pos = compute_top_center_physical(&win, ISLAND_WIDTH_LOGICAL);
    apply_no_activate_styles(&win);
    show_window_noactivate(&win, pos);
    set_island_visible(app, true);
    Ok(())
}

pub fn hide_island_for_app(app: &tauri::AppHandle) -> Result<(), String> {
    let Some(win) = app.get_webview_window(ISLAND_LABEL) else {
        return Ok(());
    };
    hide_window_win32(&win);
    resize_island_noactivate(&win, ISLAND_WIDTH_LOGICAL, ISLAND_HEIGHT_LOGICAL);
    set_island_visible(app, false);
    Ok(())
}

fn hide_island_internal(app: &tauri::AppHandle) -> Result<(), String> {
    hide_island_for_app(app)
}

pub fn toggle_island_shortcut(app: &tauri::AppHandle) {
    let _ = if ISLAND_VISIBLE.load(Ordering::SeqCst) {
        hide_island_internal(app)
    } else {
        show_island_internal(app)
    };
}

#[tauri::command]
pub fn show_dynamic_island(app: tauri::AppHandle) -> Result<(), String> {
    show_island_internal(&app)
}

#[tauri::command]
pub fn hide_dynamic_island(app: tauri::AppHandle) -> Result<(), String> {
    hide_island_internal(&app)
}

#[tauri::command]
pub fn toggle_dynamic_island(app: tauri::AppHandle) -> Result<bool, String> {
    if ISLAND_VISIBLE.load(Ordering::SeqCst) {
        hide_island_internal(&app)?;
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
    if !ISLAND_VISIBLE.load(Ordering::SeqCst) {
        return Ok(());
    }
    let target_w = width.unwrap_or(ISLAND_WIDTH_LOGICAL).clamp(320.0, 560.0);
    let target_h = height.clamp(ISLAND_MIN_HEIGHT_LOGICAL, 460.0);
    let Some(win) = app.get_webview_window(ISLAND_LABEL) else {
        return Ok(());
    };
    resize_island_noactivate(&win, target_w, target_h);
    Ok(())
}

#[tauri::command]
pub fn get_dynamic_island_visible() -> bool {
    ISLAND_VISIBLE.load(Ordering::SeqCst)
}
