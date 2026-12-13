use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{Emitter, Manager, PhysicalPosition};

const TOAST_LABEL: &str = "startup_toast";
const TOAST_WIDTH_LOGICAL: f64 = 368.0;
const TOAST_HEIGHT_LOGICAL: f64 = 154.0;
const TOAST_RIGHT_MARGIN_LOGICAL: f64 = 20.0;
const TOAST_BOTTOM_MARGIN_LOGICAL: f64 = 68.0;

#[cfg(windows)]
const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(windows)]
const RUN_VALUE: &str = "Slate";
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub struct StartupGreetingState {
    pub enabled: AtomicBool,
}

impl Default for StartupGreetingState {
    fn default() -> Self {
        Self {
            enabled: AtomicBool::new(true),
        }
    }
}

#[derive(Serialize, Deserialize)]
struct GreetingConfig {
    enabled: bool,
}

fn config_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("startup_greeting.json"))
}

fn load_greeting_config(app: &tauri::AppHandle) -> bool {
    let Some(path) = config_path(app) else {
        return true;
    };
    let Ok(raw) = fs::read_to_string(path) else {
        return true;
    };
    serde_json::from_str::<GreetingConfig>(&raw)
        .map(|cfg| cfg.enabled)
        .unwrap_or(true)
}

fn save_greeting_config(app: &tauri::AppHandle, enabled: bool) -> Result<(), String> {
    let path = config_path(app).ok_or_else(|| "Не удалось определить app_data_dir".to_string())?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(&GreetingConfig { enabled }).map_err(|e| e.to_string())?;
    fs::write(path, json).map_err(|e| e.to_string())
}

#[cfg(windows)]
fn autostart_command_string() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    Ok(format!("\"{}\" --autostart", exe.to_string_lossy()))
}

#[cfg(windows)]
fn query_registry_autostart() -> Option<String> {
    use std::os::windows::process::CommandExt;

    let out = std::process::Command::new("reg")
        .creation_flags(CREATE_NO_WINDOW)
        .args(["query", RUN_KEY, "/v", RUN_VALUE])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

#[cfg(not(windows))]
fn query_registry_autostart() -> Option<String> {
    None
}

pub fn ensure_autostart_arg_if_enabled() {
    if let Some(val) = query_registry_autostart() {
        if !val.contains("--autostart") {
            let _ = set_autostart_enabled(true);
        }
    }
}

#[tauri::command]
pub fn get_autostart_enabled() -> bool {
    query_registry_autostart().is_some()
}

#[cfg(windows)]
#[tauri::command]
pub fn set_autostart_enabled(enabled: bool) -> Result<bool, String> {
    use std::os::windows::process::CommandExt;

    if enabled {
        let cmd = autostart_command_string()?;
        let status = std::process::Command::new("reg")
            .creation_flags(CREATE_NO_WINDOW)
            .args(["add", RUN_KEY, "/v", RUN_VALUE, "/t", "REG_SZ", "/d", &cmd, "/f"])
            .status()
            .map_err(|e| format!("Не удалось запустить reg add: {e}"))?;
        if !status.success() {
            return Err("Не удалось записать автозапуск в реестр Windows".to_string());
        }
        Ok(true)
    } else {
        let _ = std::process::Command::new("reg")
            .creation_flags(CREATE_NO_WINDOW)
            .args(["delete", RUN_KEY, "/v", RUN_VALUE, "/f"])
            .status();
        Ok(false)
    }
}

#[cfg(not(windows))]
#[tauri::command]
pub fn set_autostart_enabled(_enabled: bool) -> Result<bool, String> {
    Ok(false)
}

fn compute_bottom_right_physical(win: &tauri::WebviewWindow) -> Option<(i32, i32)> {
    let monitor = win
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| win.current_monitor().ok().flatten())?;
    let pos = monitor.position();
    let size = monitor.size();
    let scale = monitor.scale_factor();

    let toast_w = (TOAST_WIDTH_LOGICAL * scale).round() as i32;
    let toast_h = (TOAST_HEIGHT_LOGICAL * scale).round() as i32;
    let margin_x = (TOAST_RIGHT_MARGIN_LOGICAL * scale).round() as i32;
    let margin_y = (TOAST_BOTTOM_MARGIN_LOGICAL * scale).round() as i32;

    let x = pos.x + size.width as i32 - toast_w - margin_x;
    let y = pos.y + size.height as i32 - toast_h - margin_y;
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
            let next = ex
                | (WS_EX_NOACTIVATE.0 as isize)
                | (WS_EX_TOOLWINDOW.0 as isize)
                | (WS_EX_TOPMOST.0 as isize);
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
    } else {
        let _ = win.show();
    }
}

#[cfg(not(windows))]
fn show_window_noactivate(win: &tauri::WebviewWindow, pos: Option<(i32, i32)>) {
    if let Some((x, y)) = pos {
        let _ = win.set_position(PhysicalPosition::new(x, y));
    }
    let _ = win.show();
}

#[cfg(windows)]
fn hide_window_native(win: &tauri::WebviewWindow) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};

    if let Ok(raw_hwnd) = win.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            let _ = ShowWindow(hwnd, SW_HIDE);
        }
    } else {
        let _ = win.hide();
    }
}

#[cfg(not(windows))]
fn hide_window_native(win: &tauri::WebviewWindow) {
    let _ = win.hide();
}

pub fn setup_startup_toast(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let initial_enabled = load_greeting_config(app.handle());
    app.state::<StartupGreetingState>()
        .enabled
        .store(initial_enabled, Ordering::Relaxed);

    ensure_autostart_arg_if_enabled();

    let win = tauri::WebviewWindowBuilder::new(
        app,
        TOAST_LABEL,
        tauri::WebviewUrl::App("toast.html".into()),
    )
    .title("Slate Greeting")
    .inner_size(TOAST_WIDTH_LOGICAL, TOAST_HEIGHT_LOGICAL)
    .decorations(false)
    .transparent(true)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(false)
    .shadow(false)
    .visible(false)
    .build()?;

    if let Some((x, y)) = compute_bottom_right_physical(&win) {
        let _ = win.set_position(PhysicalPosition::new(x, y));
    }
    apply_no_activate_styles(&win);

    Ok(())
}

fn show_toast_internal(app: &tauri::AppHandle) -> Result<(), String> {
    let win = app
        .get_webview_window(TOAST_LABEL)
        .ok_or_else(|| "Окно startup_toast не найдено".to_string())?;
    let pos = compute_bottom_right_physical(&win);
    apply_no_activate_styles(&win);
    show_window_noactivate(&win, pos);
    let _ = app.emit_to(TOAST_LABEL, "slate:toast-show", ());
    Ok(())
}

pub fn trigger_autostart_greeting(app: &tauri::AppHandle) {
    if app
        .state::<StartupGreetingState>()
        .enabled
        .load(Ordering::Relaxed)
    {
        let _ = show_toast_internal(app);
    }
}

#[tauri::command]
pub fn show_startup_toast(app: tauri::AppHandle) -> Result<(), String> {
    show_toast_internal(&app)
}

#[tauri::command]
pub fn dismiss_startup_toast(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(TOAST_LABEL) {
        hide_window_native(&win);
    }
    Ok(())
}

#[tauri::command]
pub fn accept_startup_toast(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(TOAST_LABEL) {
        hide_window_native(&win);
    }

    let _ = app.emit("slate:fullscreen-reveal", ());

    if let Some(main_win) = app.get_window("main") {
        let _ = main_win.unminimize();
        let _ = main_win.show();
        if main_win.is_maximized().unwrap_or(false) {
            let _ = main_win.unmaximize();
        }
        let _ = main_win.set_fullscreen(true);
        let _ = main_win.set_focus();
    }

    Ok(())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeadlineToastPayload {
    title: String,
    subtitle: String,
    urgency: String,
}

#[tauri::command]
pub fn show_deadline_toast(
    app: tauri::AppHandle,
    title: String,
    subtitle: String,
    urgency: String,
) -> Result<(), String> {
    let win = app
        .get_webview_window(TOAST_LABEL)
        .ok_or_else(|| "Окно startup_toast не найдено".to_string())?;
    let pos = compute_bottom_right_physical(&win);
    apply_no_activate_styles(&win);
    show_window_noactivate(&win, pos);
    let _ = app.emit_to(
        TOAST_LABEL,
        "slate:deadline-toast",
        DeadlineToastPayload {
            title,
            subtitle,
            urgency,
        },
    );
    Ok(())
}

#[tauri::command]
pub fn focus_main_from_toast(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(TOAST_LABEL) {
        hide_window_native(&win);
    }
    crate::system_app::show_main_window(&app);
    Ok(())
}

#[tauri::command]
pub fn get_startup_greeting_enabled(state: tauri::State<'_, StartupGreetingState>) -> bool {
    state.enabled.load(Ordering::Relaxed)
}

#[tauri::command]
pub fn set_startup_greeting_enabled(
    app: tauri::AppHandle,
    state: tauri::State<'_, StartupGreetingState>,
    enabled: bool,
) -> Result<(), String> {
    state.enabled.store(enabled, Ordering::Relaxed);
    save_greeting_config(&app, enabled)
}
