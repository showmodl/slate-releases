//! Customizable global hotkeys and on-demand fullscreen game guard.
//! Zero background threads: fullscreen detection runs strictly inside hotkey callbacks.

use serde::Serialize;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use crate::settings::{
    normalize_optional_shortcut_str, normalize_shortcut_str, save_settings_atomic, AppSettings,
    HotkeySettings, SettingsState,
};

static HOTKEYS_SUSPENDED: AtomicBool = AtomicBool::new(false);
static LAST_MIC_TOGGLE_MS: AtomicU64 = AtomicU64::new(0);
static LAST_TRANSLATE_TOGGLE_MS: AtomicU64 = AtomicU64::new(0);
const MIC_TOGGLE_DEBOUNCE_MS: u64 = 250;
const TRANSLATE_TOGGLE_DEBOUNCE_MS: u64 = 260;
static REGISTERED_HOTKEYS: OnceLock<Mutex<RegisteredHotkeys>> = OnceLock::new();
static HOTKEY_STATUSES: OnceLock<Mutex<Vec<HotkeyStatus>>> = OnceLock::new();

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyStatus {
    pub id: String,
    pub shortcut: String,
    pub status: String,
    pub error: Option<String>,
}

fn statuses_slot() -> &'static Mutex<Vec<HotkeyStatus>> {
    HOTKEY_STATUSES.get_or_init(|| Mutex::new(Vec::new()))
}

pub fn get_hotkey_statuses() -> Vec<HotkeyStatus> {
    statuses_slot()
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default()
}

fn set_hotkey_statuses(list: Vec<HotkeyStatus>) {
    if let Ok(mut guard) = statuses_slot().lock() {
        *guard = list;
    }
}

fn should_allow_mic_toggle(last_ms: u64, now_ms: u64, cooldown_ms: u64) -> bool {
    last_ms == 0 || now_ms.saturating_sub(last_ms) >= cooldown_ms
}

#[derive(Default, Clone)]
struct RegisteredHotkeys {
    toggle_main: Option<Shortcut>,
    toggle_island: Option<Shortcut>,
    quick_capture: Option<Shortcut>,
    toggle_mic_mute: Option<Shortcut>,
    toggle_ai_panel: Option<Shortcut>,
    screen_ocr: Option<Shortcut>,
    screen_translate: Option<Shortcut>,
    screen_pin: Option<Shortcut>,
    color_picker: Option<Shortcut>,
    peek_window: Option<Shortcut>,
    quick_clipboard: Option<Shortcut>,
}

fn registered_slot() -> &'static Mutex<RegisteredHotkeys> {
    REGISTERED_HOTKEYS.get_or_init(|| Mutex::new(RegisteredHotkeys::default()))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyApplyResult {
    pub hotkeys: HotkeySettings,
    pub failed: Vec<String>,
    pub error_code: Option<String>,
    pub statuses: Vec<HotkeyStatus>,
}

fn is_borderless_covering_monitor(
    style: u32,
    win: (i32, i32, i32, i32),
    mon: (i32, i32, i32, i32),
) -> bool {
    const WS_CAPTION_BITS: u32 = 0x00C0_0000;
    const WS_POPUP_BITS: u32 = 0x8000_0000;
    let is_borderless = (style & WS_CAPTION_BITS) == 0 || (style & WS_POPUP_BITS) != 0;
    if !is_borderless {
        return false;
    }
    const TOL: i32 = 2;
    win.0 <= mon.0 + TOL
        && win.1 <= mon.1 + TOL
        && win.2 >= mon.2 - TOL
        && win.3 >= mon.3 - TOL
}

#[cfg(windows)]
pub fn is_fullscreen_game_active() -> bool {
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::System::Threading::GetCurrentProcessId;
    use windows::Win32::UI::Shell::{
        SHQueryUserNotificationState, QUNS_BUSY, QUNS_RUNNING_D3D_FULL_SCREEN,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetClassNameW, GetForegroundWindow, GetWindowLongW, GetWindowRect,
        GetWindowThreadProcessId, GWL_STYLE,
    };

    unsafe {
        let fg: HWND = GetForegroundWindow();
        let own_pid = GetCurrentProcessId();
        let mut fg_pid = 0u32;
        if !fg.0.is_null() {
            let _ = GetWindowThreadProcessId(fg, Some(&mut fg_pid));
        }
        let fg_is_own = fg_pid != 0 && fg_pid == own_pid;

        if let Ok(state) = SHQueryUserNotificationState() {
            if (state == QUNS_RUNNING_D3D_FULL_SCREEN || state == QUNS_BUSY) && !fg_is_own {
                return true;
            }
        }

        if fg.0.is_null() || fg_is_own {
            return false;
        }

        let mut class_buf = [0u16; 128];
        let class_len = GetClassNameW(fg, &mut class_buf);
        if class_len > 0 {
            let class_name = String::from_utf16_lossy(&class_buf[..class_len as usize]);
            if matches!(
                class_name.as_str(),
                "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd"
            ) {
                return false;
            }
        }

        let style = GetWindowLongW(fg, GWL_STYLE) as u32;
        let mut win_rect = RECT::default();
        if GetWindowRect(fg, &mut win_rect).is_err() {
            return false;
        }
        let hmon = MonitorFromWindow(fg, MONITOR_DEFAULTTONEAREST);
        let mut mon_info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(hmon, &mut mon_info).as_bool() {
            return false;
        }

        is_borderless_covering_monitor(
            style,
            (win_rect.left, win_rect.top, win_rect.right, win_rect.bottom),
            (
                mon_info.rcMonitor.left,
                mon_info.rcMonitor.top,
                mon_info.rcMonitor.right,
                mon_info.rcMonitor.bottom,
            ),
        )
    }
}

#[cfg(not(windows))]
pub fn is_fullscreen_game_active() -> bool {
    false
}

fn parse_shortcut(raw: &str) -> Result<Shortcut, String> {
    let normalized = normalize_shortcut_str(raw)?;
    Shortcut::from_str(&normalized).map_err(|_| "invalid".to_string())
}

fn parse_optional_shortcut(raw: &str) -> Result<Option<Shortcut>, String> {
    let normalized = normalize_optional_shortcut_str(raw)?;
    if normalized.is_empty() {
        return Ok(None);
    }
    Shortcut::from_str(&normalized)
        .map(Some)
        .map_err(|_| "invalid".to_string())
}

fn normalize_and_validate_hotkeys(hotkeys: &HotkeySettings) -> Result<HotkeySettings, String> {
    let normalized = HotkeySettings {
        toggle_main: normalize_shortcut_str(&hotkeys.toggle_main)?,
        toggle_island: normalize_shortcut_str(&hotkeys.toggle_island)?,
        quick_capture: normalize_shortcut_str(&hotkeys.quick_capture)?,
        toggle_mic_mute: normalize_shortcut_str(&hotkeys.toggle_mic_mute)?,
        toggle_ai_panel: normalize_optional_shortcut_str(&hotkeys.toggle_ai_panel)?,
        screen_ocr: normalize_shortcut_str(&hotkeys.screen_ocr)?,
        screen_translate: normalize_optional_shortcut_str(&hotkeys.screen_translate)?,
        screen_pin: normalize_optional_shortcut_str(&hotkeys.screen_pin)?,
        color_picker: normalize_optional_shortcut_str(&hotkeys.color_picker)?,
        peek_window: normalize_optional_shortcut_str(&hotkeys.peek_window)?,
        quick_clipboard: normalize_optional_shortcut_str(&hotkeys.quick_clipboard)?,
    };

    let all = [
        &normalized.toggle_main,
        &normalized.toggle_island,
        &normalized.quick_capture,
        &normalized.toggle_mic_mute,
        &normalized.toggle_ai_panel,
        &normalized.screen_ocr,
        &normalized.screen_translate,
        &normalized.screen_pin,
        &normalized.color_picker,
        &normalized.peek_window,
        &normalized.quick_clipboard,
    ];
    for i in 0..all.len() {
        if all[i].is_empty() {
            continue;
        }
        for j in (i + 1)..all.len() {
            if !all[j].is_empty() && all[i] == all[j] {
                return Err("duplicate".to_string());
            }
        }
    }
    Ok(normalized)
}

fn register_lenient(app: &tauri::AppHandle, hotkeys: &HotkeySettings) -> Vec<String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    let mut next = RegisteredHotkeys::default();
    let mut failed = Vec::new();
    let mut statuses = Vec::with_capacity(10);

    for (action, raw, optional) in [
        ("toggleMain", hotkeys.toggle_main.as_str(), false),
        ("toggleIsland", hotkeys.toggle_island.as_str(), false),
        ("quickCapture", hotkeys.quick_capture.as_str(), false),
        ("quickClipboard", hotkeys.quick_clipboard.as_str(), true),
        ("toggleMicMute", hotkeys.toggle_mic_mute.as_str(), false),
        ("toggleAiPanel", hotkeys.toggle_ai_panel.as_str(), true),
        ("screenOcr", hotkeys.screen_ocr.as_str(), false),
        ("screenTranslate", hotkeys.screen_translate.as_str(), true),
        ("screenPin", hotkeys.screen_pin.as_str(), true),
        ("colorPicker", hotkeys.color_picker.as_str(), true),
        ("peekWindow", hotkeys.peek_window.as_str(), true),
    ] {
        if optional && raw.trim().is_empty() {
            statuses.push(HotkeyStatus {
                id: action.to_string(),
                shortcut: String::new(),
                status: "disabled".to_string(),
                error: None,
            });
            continue;
        }
        match parse_shortcut(raw) {
            Ok(sc) => match gs.register(sc) {
                Ok(()) => {
                    match action {
                        "toggleMain" => next.toggle_main = Some(sc),
                        "toggleIsland" => next.toggle_island = Some(sc),
                        "quickCapture" => next.quick_capture = Some(sc),
                        "toggleMicMute" => next.toggle_mic_mute = Some(sc),
                        "toggleAiPanel" => next.toggle_ai_panel = Some(sc),
                        "screenOcr" => next.screen_ocr = Some(sc),
                        "screenTranslate" => next.screen_translate = Some(sc),
                        "screenPin" => next.screen_pin = Some(sc),
                        "colorPicker" => next.color_picker = Some(sc),
                        "peekWindow" => next.peek_window = Some(sc),
                        "quickClipboard" => next.quick_clipboard = Some(sc),
                        _ => {}
                    }
                    statuses.push(HotkeyStatus {
                        id: action.to_string(),
                        shortcut: raw.trim().to_string(),
                        status: "ok".to_string(),
                        error: None,
                    });
                }
                Err(err) => {
                    eprintln!("Slate hotkey '{action}' ({raw}) unavailable: {err}");
                    crate::diagnostics::record_warn(
                        "hotkey",
                        format!("Hotkey '{action}' ({raw}) unavailable: {err}"),
                    );
                    failed.push(action.to_string());
                    statuses.push(HotkeyStatus {
                        id: action.to_string(),
                        shortcut: raw.trim().to_string(),
                        status: "error".to_string(),
                        error: Some("conflict".to_string()),
                    });
                }
            },
            Err(_) => {
                eprintln!("Slate hotkey '{action}' ({raw}) invalid");
                crate::diagnostics::record_warn(
                    "hotkey",
                    format!("Hotkey '{action}' ({raw}) invalid"),
                );
                failed.push(action.to_string());
                statuses.push(HotkeyStatus {
                    id: action.to_string(),
                    shortcut: raw.trim().to_string(),
                    status: "error".to_string(),
                    error: Some("invalid".to_string()),
                });
            }
        }
    }

    if let Ok(mut guard) = registered_slot().lock() {
        *guard = next;
    }
    set_hotkey_statuses(statuses);
    failed
}

fn register_strict(app: &tauri::AppHandle, hotkeys: &HotkeySettings) -> Result<(), String> {
    let main_sc = parse_shortcut(&hotkeys.toggle_main)?;
    let island_sc = parse_shortcut(&hotkeys.toggle_island)?;
    let capture_sc = parse_shortcut(&hotkeys.quick_capture)?;
    let mic_sc = parse_shortcut(&hotkeys.toggle_mic_mute)?;
    let ai_sc = parse_optional_shortcut(&hotkeys.toggle_ai_panel)?;
    let ocr_sc = parse_shortcut(&hotkeys.screen_ocr)?;
    let translate_sc = parse_optional_shortcut(&hotkeys.screen_translate)?;
    let pin_sc = parse_optional_shortcut(&hotkeys.screen_pin)?;
    let picker_sc = parse_optional_shortcut(&hotkeys.color_picker)?;
    let peek_sc = parse_optional_shortcut(&hotkeys.peek_window)?;
    let clip_sc = parse_optional_shortcut(&hotkeys.quick_clipboard)?;

    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    let mut next = RegisteredHotkeys::default();
    let mut statuses = Vec::with_capacity(11);
    for (action, raw, sc_opt) in [
        ("toggleMain", hotkeys.toggle_main.as_str(), Some(main_sc)),
        ("toggleIsland", hotkeys.toggle_island.as_str(), Some(island_sc)),
        ("quickCapture", hotkeys.quick_capture.as_str(), Some(capture_sc)),
        ("quickClipboard", hotkeys.quick_clipboard.as_str(), clip_sc),
        ("toggleMicMute", hotkeys.toggle_mic_mute.as_str(), Some(mic_sc)),
        ("toggleAiPanel", hotkeys.toggle_ai_panel.as_str(), ai_sc),
        ("screenOcr", hotkeys.screen_ocr.as_str(), Some(ocr_sc)),
        ("screenTranslate", hotkeys.screen_translate.as_str(), translate_sc),
        ("screenPin", hotkeys.screen_pin.as_str(), pin_sc),
        ("colorPicker", hotkeys.color_picker.as_str(), picker_sc),
        ("peekWindow", hotkeys.peek_window.as_str(), peek_sc),
    ] {
        let Some(sc) = sc_opt else {
            statuses.push(HotkeyStatus {
                id: action.to_string(),
                shortcut: String::new(),
                status: "disabled".to_string(),
                error: None,
            });
            continue;
        };
        if let Err(err) = gs.register(sc) {
            eprintln!("Slate hotkey conflict on '{action}': {err}");
            crate::diagnostics::record_warn(
                "hotkey",
                format!("Hotkey conflict on '{action}' ({raw}): {err}"),
            );
            return Err(format!("conflict:{action}"));
        }
        match action {
            "toggleMain" => next.toggle_main = Some(sc),
            "toggleIsland" => next.toggle_island = Some(sc),
            "quickCapture" => next.quick_capture = Some(sc),
            "toggleMicMute" => next.toggle_mic_mute = Some(sc),
            "toggleAiPanel" => next.toggle_ai_panel = Some(sc),
            "screenOcr" => next.screen_ocr = Some(sc),
            "screenTranslate" => next.screen_translate = Some(sc),
            "screenPin" => next.screen_pin = Some(sc),
            "colorPicker" => next.color_picker = Some(sc),
            "peekWindow" => next.peek_window = Some(sc),
            "quickClipboard" => next.quick_clipboard = Some(sc),
            _ => {}
        }
        statuses.push(HotkeyStatus {
            id: action.to_string(),
            shortcut: raw.trim().to_string(),
            status: "ok".to_string(),
            error: None,
        });
    }

    if let Ok(mut guard) = registered_slot().lock() {
        *guard = next;
    }
    set_hotkey_statuses(statuses);
    Ok(())
}

pub fn apply_hotkeys_lenient(app: &tauri::AppHandle, hotkeys: &HotkeySettings) -> Vec<String> {
    HOTKEYS_SUSPENDED.store(false, Ordering::SeqCst);
    register_lenient(app, hotkeys)
}

pub fn init_hotkeys(app: &tauri::AppHandle, settings: &AppSettings) -> HotkeyApplyResult {
    HOTKEYS_SUSPENDED.store(false, Ordering::SeqCst);
    let failed = register_lenient(app, &settings.hotkeys);
    let error_code = if failed.is_empty() {
        None
    } else {
        Some(format!("conflict:{}", failed[0]))
    };
    HotkeyApplyResult {
        hotkeys: settings.hotkeys.clone(),
        failed,
        error_code,
        statuses: get_hotkey_statuses(),
    }
}

pub fn handle_shortcut_event(app: &tauri::AppHandle, shortcut: &Shortcut, state: ShortcutState) {
    if state != ShortcutState::Pressed || HOTKEYS_SUSPENDED.load(Ordering::SeqCst) {
        return;
    }
    let reg = registered_slot()
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();

    if reg.toggle_island.as_ref() == Some(shortcut) {
        // Dynamic Island always stays available over fullscreen games.
        crate::island::toggle_island_shortcut(app);
        return;
    }

    if reg.toggle_mic_mute.as_ref() == Some(shortcut) {
        // Ignore OS key-repeat presses within cooldown so holding the mic mute shortcut never flips mute back on.
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let prev_ms = LAST_MIC_TOGGLE_MS.load(Ordering::Relaxed);
        if !should_allow_mic_toggle(prev_ms, now_ms, MIC_TOGGLE_DEBOUNCE_MS) {
            return;
        }
        LAST_MIC_TOGGLE_MS.store(now_ms, Ordering::Relaxed);

        // Microphone mute always stays available over fullscreen games.
        let app_handle = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _ = crate::mic_mute::apply_mic_mute_action(&app_handle, None, true);
        });
        return;
    }

    if reg.screen_translate.as_ref() == Some(shortcut) {
        // Screen Translate explicitly works inside fullscreen / borderless games (bypasses game_guard).
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let prev_ms = LAST_TRANSLATE_TOGGLE_MS.load(Ordering::Relaxed);
        if !should_allow_mic_toggle(prev_ms, now_ms, TRANSLATE_TOGGLE_DEBOUNCE_MS) {
            return;
        }
        LAST_TRANSLATE_TOGGLE_MS.store(now_ms, Ordering::Relaxed);
        crate::translator::toggle_screen_translate_for_hotkey(app);
        return;
    }

    let guard_games = app
        .try_state::<SettingsState>()
        .map(|s| s.disable_hotkeys_in_fullscreen_games())
        .unwrap_or(true);

    if reg.toggle_main.as_ref() == Some(shortcut) {
        if guard_games && is_fullscreen_game_active() {
            return;
        }
        crate::settings::handle_main_toggle_shortcut(app);
    } else if reg.toggle_ai_panel.as_ref() == Some(shortcut) {
        if guard_games && is_fullscreen_game_active() {
            return;
        }
        let was_hidden = app
            .get_window("main")
            .map(|w| !w.is_visible().unwrap_or(false) || w.is_minimized().unwrap_or(false))
            .unwrap_or(true);
        crate::system_app::show_main_window(app);
        let _ = app.emit_to(
            "main",
            "slate://toggle-ai-panel",
            serde_json::json!({ "wasHidden": was_hidden }),
        );
    } else if reg.quick_capture.as_ref() == Some(shortcut) {
        if guard_games && is_fullscreen_game_active() {
            return;
        }
        crate::quick_capture::handle_global_shortcut(app, state);
    } else if reg.quick_clipboard.as_ref() == Some(shortcut) {
        if guard_games && is_fullscreen_game_active() {
            return;
        }
        crate::quick_capture::handle_clipboard_shortcut(app, state);
    } else if reg.screen_ocr.as_ref() == Some(shortcut) {
        if guard_games && is_fullscreen_game_active() {
            return;
        }
        let app_handle = app.clone();
        let _ = std::thread::Builder::new()
            .name("slate-ocr-open".to_string())
            .spawn(move || {
                let _ = crate::ocr::open_ocr_overlay(&app_handle);
            });
    } else if reg.screen_pin.as_ref() == Some(shortcut) {
        if guard_games && is_fullscreen_game_active() {
            return;
        }
        let app_handle = app.clone();
        let _ = std::thread::Builder::new()
            .name("slate-pin-open".to_string())
            .spawn(move || {
                let _ = crate::screen_tools::open_pin_overlay(&app_handle);
            });
    } else if reg.color_picker.as_ref() == Some(shortcut) {
        if guard_games && is_fullscreen_game_active() {
            return;
        }
        let app_handle = app.clone();
        let _ = std::thread::Builder::new()
            .name("slate-picker-open".to_string())
            .spawn(move || {
                let _ = crate::screen_tools::open_picker_overlay(&app_handle, "picker");
            });
    } else if reg.peek_window.as_ref() == Some(shortcut) {
        if guard_games && is_fullscreen_game_active() {
            return;
        }
        let app_handle = app.clone();
        let _ = std::thread::Builder::new()
            .name("slate-pocket-peek".to_string())
            .spawn(move || {
                let _ = crate::window_switcher::toggle_pocket_window_for_hotkey(&app_handle);
            });
    }
}

#[tauri::command]
pub fn update_hotkeys(
    app: tauri::AppHandle,
    state: tauri::State<'_, SettingsState>,
    hotkeys: HotkeySettings,
) -> Result<HotkeyApplyResult, String> {
    let normalized = normalize_and_validate_hotkeys(&hotkeys)?;

    let prev_settings = state
        .0
        .lock()
        .map_err(|_| "SettingsState lock poisoned".to_string())?
        .clone();

    if let Err(err_code) = register_strict(&app, &normalized) {
        let _ = register_lenient(&app, &prev_settings.hotkeys);
        return Err(err_code);
    }

    let mut updated = prev_settings.clone();
    updated.hotkeys = normalized.clone();
    updated.toggle_hotkey = normalized.toggle_main.clone();

    if let Err(save_err) = save_settings_atomic(&app, &updated) {
        let _ = register_lenient(&app, &prev_settings.hotkeys);
        return Err(save_err);
    }

    if let Ok(mut guard) = state.0.lock() {
        *guard = updated;
    }
    HOTKEYS_SUSPENDED.store(false, Ordering::SeqCst);
    let _ = app.emit("slate://hotkeys-changed", &normalized);

    Ok(HotkeyApplyResult {
        hotkeys: normalized,
        failed: Vec::new(),
        error_code: None,
        statuses: get_hotkey_statuses(),
    })
}

#[tauri::command]
pub fn reset_hotkeys(
    app: tauri::AppHandle,
    state: tauri::State<'_, SettingsState>,
) -> Result<HotkeyApplyResult, String> {
    let defaults = HotkeySettings::default();
    let failed = register_lenient(&app, &defaults);

    let mut updated = state
        .0
        .lock()
        .map_err(|_| "SettingsState lock poisoned".to_string())?
        .clone();
    updated.hotkeys = defaults.clone();
    updated.toggle_hotkey = defaults.toggle_main.clone();
    save_settings_atomic(&app, &updated)?;

    if let Ok(mut guard) = state.0.lock() {
        *guard = updated;
    }
    HOTKEYS_SUSPENDED.store(false, Ordering::SeqCst);
    let _ = app.emit("slate://hotkeys-changed", &defaults);

    let error_code = if failed.is_empty() {
        None
    } else {
        Some(format!("conflict:{}", failed[0]))
    };
    Ok(HotkeyApplyResult {
        hotkeys: defaults,
        failed,
        error_code,
        statuses: get_hotkey_statuses(),
    })
}

#[tauri::command]
pub fn set_hotkeys_suspended(
    app: tauri::AppHandle,
    state: tauri::State<'_, SettingsState>,
    suspended: bool,
) -> Result<(), String> {
    HOTKEYS_SUSPENDED.store(suspended, Ordering::SeqCst);
    if suspended {
        let _ = app.global_shortcut().unregister_all();
        if let Ok(mut guard) = registered_slot().lock() {
            *guard = RegisteredHotkeys::default();
        }
    } else {
        let current = state.hotkeys();
        let _ = register_lenient(&app, &current);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::is_borderless_covering_monitor;

    #[test]
    fn detects_borderless_fullscreen_without_matching_maximized_apps() {
        let mon = (0, 0, 1920, 1080);
        // Borderless popup covering full monitor (including taskbar area) -> game.
        assert!(is_borderless_covering_monitor(0x9000_0000, (0, 0, 1920, 1080), mon));
        // Maximized normal app with WS_CAPTION fitting inside rcWork -> NOT a game.
        assert!(!is_borderless_covering_monitor(0x01CF_0000, (0, 0, 1920, 1032), mon));
        // Captionless window that does NOT cover the taskbar -> NOT a fullscreen game.
        assert!(!is_borderless_covering_monitor(0x8000_0000, (100, 100, 1200, 800), mon));
    }

    #[test]
    fn default_hotkeys_pass_validation_with_zero_collisions() {
        use super::normalize_and_validate_hotkeys;
        use crate::settings::HotkeySettings;
        use std::collections::HashSet;

        let validated =
            normalize_and_validate_hotkeys(&HotkeySettings::default()).expect("defaults valid");
        let all = [
            validated.toggle_main,
            validated.toggle_island,
            validated.quick_capture,
            validated.toggle_mic_mute,
            validated.toggle_ai_panel,
            validated.screen_ocr,
            validated.screen_translate,
            validated.screen_pin,
            validated.color_picker,
            validated.peek_window,
            validated.quick_clipboard,
        ];
        let mut set = HashSet::new();
        for s in all {
            assert!(!s.is_empty());
            assert!(set.insert(s), "duplicate default");
        }
        assert_eq!(set.len(), 11);
    }

    #[test]
    fn validates_duplicate_and_empty_optional_hotkeys() {
        use super::normalize_and_validate_hotkeys;
        use crate::settings::HotkeySettings;

        let mut custom = HotkeySettings::default();
        custom.color_picker = "ctrl+alt+c".to_string();
        custom.screen_pin = "   ".to_string();
        let validated = normalize_and_validate_hotkeys(&custom).expect("valid custom hotkeys");
        assert_eq!(validated.color_picker, "Control+Alt+C");
        assert_eq!(validated.screen_pin, "");

        let mut all_cleared = HotkeySettings::default();
        all_cleared.screen_pin = String::new();
        all_cleared.color_picker = String::new();
        all_cleared.toggle_ai_panel = String::new();
        all_cleared.peek_window = String::new();
        assert!(normalize_and_validate_hotkeys(&all_cleared).is_ok());

        let mut dup = HotkeySettings::default();
        dup.color_picker = "alt+shift+t".to_string();
        assert_eq!(
            normalize_and_validate_hotkeys(&dup).unwrap_err(),
            "duplicate"
        );

        let mut dup_ai = HotkeySettings::default();
        dup_ai.toggle_ai_panel = "alt+shift+m".to_string();
        assert_eq!(
            normalize_and_validate_hotkeys(&dup_ai).unwrap_err(),
            "duplicate"
        );

        let mut dup_peek = HotkeySettings::default();
        dup_peek.peek_window = "alt+m".to_string();
        assert_eq!(
            normalize_and_validate_hotkeys(&dup_peek).unwrap_err(),
            "duplicate"
        );
    }
}
