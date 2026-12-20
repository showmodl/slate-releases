use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::Write;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::atomic::Ordering;
use std::sync::{Mutex, OnceLock};
use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize, Position, Size};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};

const SETTINGS_FILE_NAME: &str = "settings.json";
const DEFAULT_TOGGLE_HOTKEY: &str = "Ctrl+Alt+S";

static MAIN_TOGGLE_SHORTCUT: OnceLock<Mutex<Option<Shortcut>>> = OnceLock::new();

fn toggle_shortcut_slot() -> &'static Mutex<Option<Shortcut>> {
    MAIN_TOGGLE_SHORTCUT.get_or_init(|| Mutex::new(None))
}

fn default_true() -> bool {
    true
}

fn default_toggle_hotkey() -> String {
    DEFAULT_TOGGLE_HOTKEY.to_string()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct AppSettings {
    #[serde(alias = "launchAtStartup")]
    pub launch_at_startup: bool,
    #[serde(alias = "startMinimized")]
    pub start_minimized: bool,
    #[serde(default = "default_true", alias = "closeToTray")]
    pub close_to_tray: bool,
    #[serde(alias = "targetMonitor")]
    pub target_monitor: Option<String>,
    #[serde(default = "default_toggle_hotkey", alias = "toggleHotkey")]
    pub toggle_hotkey: String,
    #[serde(default = "default_true", alias = "minimizeOnGameLaunch")]
    pub minimize_on_game_launch: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            launch_at_startup: false,
            start_minimized: false,
            close_to_tray: true,
            target_monitor: None,
            toggle_hotkey: default_toggle_hotkey(),
            minimize_on_game_launch: true,
        }
    }
}

pub struct SettingsState(pub Mutex<AppSettings>);

impl Default for SettingsState {
    fn default() -> Self {
        Self(Mutex::new(AppSettings::default()))
    }
}

impl SettingsState {
    pub fn target_monitor(&self) -> Option<String> {
        self.0
            .lock()
            .ok()
            .and_then(|s| s.target_monitor.clone())
            .filter(|s| !s.trim().is_empty())
    }

    pub fn close_to_tray(&self) -> bool {
        self.0.lock().map(|s| s.close_to_tray).unwrap_or(true)
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct MonitorInfo {
    pub id: String,
    pub name: String,
    pub resolution: String,
    pub width: u32,
    pub height: u32,
    pub is_primary: bool,
}

fn normalize_settings(settings: &mut AppSettings) {
    if settings.toggle_hotkey.trim().is_empty() {
        settings.toggle_hotkey = default_toggle_hotkey();
    } else {
        settings.toggle_hotkey = settings.toggle_hotkey.trim().to_string();
    }
    if let Some(ref target) = settings.target_monitor {
        if target.trim().is_empty() {
            settings.target_monitor = None;
        }
    }
}

fn settings_file_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Не удалось определить app_data_dir: {e}"))?;
    Ok(dir.join(SETTINGS_FILE_NAME))
}

pub fn load_settings_from_disk(app: &tauri::AppHandle) -> AppSettings {
    let Ok(path) = settings_file_path(app) else {
        return AppSettings::default();
    };
    let Ok(raw) = fs::read_to_string(&path) else {
        return AppSettings::default();
    };
    match serde_json::from_str::<AppSettings>(&raw) {
        Ok(mut parsed) => {
            normalize_settings(&mut parsed);
            parsed
        }
        Err(err) => {
            eprintln!(
                "Slate: файл {} повреждён ({err}), используются настройки по умолчанию",
                path.display()
            );
            AppSettings::default()
        }
    }
}

pub fn save_settings_atomic(app: &tauri::AppHandle, settings: &AppSettings) -> Result<(), String> {
    let path = settings_file_path(app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Не удалось создать папку настроек: {e}"))?;
    }
    let bytes = serde_json::to_vec_pretty(settings)
        .map_err(|e| format!("Ошибка сериализации settings.json: {e}"))?;
    let tmp_path = path.with_extension("json.tmp");
    {
        let mut file = File::create(&tmp_path)
            .map_err(|e| format!("Не удалось создать временный файл настроек: {e}"))?;
        file.write_all(&bytes)
            .map_err(|e| format!("Ошибка записи настроек: {e}"))?;
        let _ = file.sync_all();
    }
    if let Err(err) = fs::rename(&tmp_path, &path) {
        // Fallback when Windows blocks replacing an existing file across handles.
        let _ = fs::remove_file(&tmp_path);
        fs::write(&path, &bytes)
            .map_err(|e| format!("Не удалось сохранить settings.json ({err} / {e})"))?;
    }
    Ok(())
}

#[cfg(windows)]
pub fn sync_autostart_registry(launch_at_startup: bool, start_minimized: bool) -> Result<(), String> {
    if cfg!(debug_assertions) {
        eprintln!(
            "Slate [dev]: запись в реестр HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run пропущена в debug-сборке (launch_at_startup={launch_at_startup}, start_minimized={start_minimized})"
        );
        return Ok(());
    }

    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyW, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY,
        HKEY_CURRENT_USER, KEY_SET_VALUE, REG_SZ,
    };

    let subkey: Vec<u16> = "Software\\Microsoft\\Windows\\CurrentVersion\\Run\0"
        .encode_utf16()
        .collect();
    let value_name: Vec<u16> = "Slate\0".encode_utf16().collect();

    if launch_at_startup {
        let exe = std::env::current_exe()
            .map_err(|e| format!("Не удалось определить путь к exe: {e}"))?;
        let cmd = if start_minimized {
            format!("\"{}\" --minimized", exe.to_string_lossy())
        } else {
            format!("\"{}\"", exe.to_string_lossy())
        };
        let utf16_cmd: Vec<u16> = cmd.encode_utf16().chain(std::iter::once(0)).collect();
        let byte_slice = unsafe {
            std::slice::from_raw_parts(utf16_cmd.as_ptr() as *const u8, utf16_cmd.len() * 2)
        };

        let mut hkey = HKEY::default();
        let open_err = unsafe {
            RegCreateKeyW(HKEY_CURRENT_USER, PCWSTR(subkey.as_ptr()), &mut hkey)
        };
        if open_err != ERROR_SUCCESS {
            return Err(format!(
                "RegCreateKeyW завершился с ошибкой: {:?}",
                open_err
            ));
        }
        let set_err = unsafe {
            RegSetValueExW(
                hkey,
                PCWSTR(value_name.as_ptr()),
                0,
                REG_SZ,
                Some(byte_slice),
            )
        };
        unsafe {
            let _ = RegCloseKey(hkey);
        }
        if set_err != ERROR_SUCCESS {
            return Err(format!(
                "RegSetValueExW завершился с ошибкой: {:?}",
                set_err
            ));
        }
    } else {
        let mut hkey = HKEY::default();
        let open_err = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey.as_ptr()),
                0,
                KEY_SET_VALUE,
                &mut hkey,
            )
        };
        if open_err == ERROR_FILE_NOT_FOUND {
            return Ok(());
        }
        if open_err != ERROR_SUCCESS {
            return Err(format!("RegOpenKeyExW завершился с ошибкой: {:?}", open_err));
        }
        let del_err = unsafe { RegDeleteValueW(hkey, PCWSTR(value_name.as_ptr())) };
        unsafe {
            let _ = RegCloseKey(hkey);
        }
        if del_err != ERROR_SUCCESS && del_err != ERROR_FILE_NOT_FOUND {
            return Err(format!(
                "RegDeleteValueW завершился с ошибкой: {:?}",
                del_err
            ));
        }
    }

    Ok(())
}

#[cfg(not(windows))]
pub fn sync_autostart_registry(launch_at_startup: bool, start_minimized: bool) -> Result<(), String> {
    if cfg!(debug_assertions) {
        eprintln!(
            "Slate [dev]: автозапуск пропущен в debug-сборке (launch_at_startup={launch_at_startup}, start_minimized={start_minimized})"
        );
    }
    Ok(())
}

fn monitor_stable_id(m: &tauri::Monitor) -> String {
    m.name()
        .cloned()
        .unwrap_or_else(|| format!("pos:{},{}", m.position().x, m.position().y))
}

pub fn friendly_monitor_name(raw: Option<&str>, index: usize) -> String {
    let base = format!("Монитор {}", index + 1);
    let Some(name) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return base;
    };
    let short = name.rsplit('\\').next().unwrap_or(name).trim();
    if short.is_empty() {
        base
    } else {
        format!("{base} ({short})")
    }
}

fn resolve_target_monitor(
    window: &tauri::Window,
    target_monitor: Option<&str>,
) -> Option<tauri::Monitor> {
    let available = window.available_monitors().unwrap_or_default();
    if let Some(target) = target_monitor.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(found) = available
            .iter()
            .find(|m| monitor_stable_id(m) == target || m.name().map(|s| s.as_str()) == Some(target))
        {
            return Some(found.clone());
        }
    }
    window
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| window.current_monitor().ok().flatten())
        .or_else(|| available.into_iter().next())
}

fn set_window_physical_bounds(
    window: &tauri::Window,
    pos: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
) {
    let _ = window.set_position(Position::Physical(pos));
    let _ = window.set_size(Size::Physical(size));
}

pub fn force_apply_borderless_bounds(window: &tauri::Window, target_monitor: Option<&str>) {
    let Some(monitor) = resolve_target_monitor(window, target_monitor) else {
        return;
    };
    let pos = *monitor.position();
    let size = *monitor.size();
    if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
    }
    set_window_physical_bounds(window, pos, size);
}

pub fn apply_borderless_bounds(window: &tauri::Window, target_monitor: Option<&str>) {
    let Some(monitor) = resolve_target_monitor(window, target_monitor) else {
        return;
    };
    let pos = *monitor.position();
    let size = *monitor.size();
    if window.is_minimized().unwrap_or(false) {
        return;
    }
    let cur_pos = window.outer_position().ok();
    let cur_size = window.inner_size().ok();
    if cur_pos != Some(pos) || cur_size != Some(size) {
        set_window_physical_bounds(window, pos, size);
        let _ = window.emit("slate:layout-changed", ());
    }
}

pub fn parse_toggle_shortcut(raw: &str) -> Option<Shortcut> {
    let cleaned = raw.trim();
    if cleaned.is_empty() {
        return None;
    }
    if let Ok(sc) = Shortcut::from_str(cleaned) {
        return Some(sc);
    }
    let normalized = cleaned
        .split('+')
        .map(|part| match part.trim().to_ascii_lowercase().as_str() {
            "ctrl" => "Control".to_string(),
            "cmd" | "win" | "super" => "Super".to_string(),
            _ => part.trim().to_string(),
        })
        .collect::<Vec<_>>()
        .join("+");
    Shortcut::from_str(&normalized).ok()
}

pub fn sync_main_toggle_shortcut(app: &tauri::AppHandle, raw_hotkey: &str) {
    let gs = app.global_shortcut();
    if let Ok(mut slot) = toggle_shortcut_slot().lock() {
        if let Some(prev) = slot.take() {
            let _ = gs.unregister(prev);
        }
        let target_str = if raw_hotkey.trim().is_empty() {
            DEFAULT_TOGGLE_HOTKEY
        } else {
            raw_hotkey.trim()
        };
        let Some(next) = parse_toggle_shortcut(target_str) else {
            eprintln!("Slate: не удалось разобрать хоткей '{target_str}'");
            return;
        };
        if let Err(err) = gs.register(next) {
            eprintln!("Slate: глобальный хоткей '{target_str}' недоступен ({err})");
            return;
        }
        *slot = Some(next);
    }
}

pub fn is_main_toggle_shortcut(shortcut: &Shortcut) -> bool {
    toggle_shortcut_slot()
        .lock()
        .ok()
        .and_then(|s| *s)
        .map(|s| s == *shortcut)
        .unwrap_or(false)
}

pub fn handle_main_toggle_shortcut(app: &tauri::AppHandle) {
    if let Some(main_win) = app.get_window("main") {
        if main_win.is_visible().unwrap_or(false) && !main_win.is_minimized().unwrap_or(false) {
            let _ = main_win.hide();
            return;
        }
    }
    crate::system_app::show_main_window(app);
}

#[tauri::command]
pub fn get_app_settings(state: tauri::State<'_, SettingsState>) -> AppSettings {
    state.0.lock().map(|s| s.clone()).unwrap_or_default()
}

#[tauri::command]
pub fn update_app_settings(
    app: tauri::AppHandle,
    state: tauri::State<'_, SettingsState>,
    tray_state: tauri::State<'_, crate::system_app::AppTrayState>,
    mut settings: AppSettings,
) -> Result<AppSettings, String> {
    normalize_settings(&mut settings);
    save_settings_atomic(&app, &settings)?;
    sync_autostart_registry(settings.launch_at_startup, settings.start_minimized)?;
    tray_state
        .minimize_to_tray
        .store(settings.close_to_tray, Ordering::SeqCst);

    let (hotkey_changed, monitor_changed) = {
        let mut guard = state
            .0
            .lock()
            .map_err(|_| "SettingsState lock poisoned".to_string())?;
        let hk_changed = guard.toggle_hotkey != settings.toggle_hotkey;
        let mon_changed = guard.target_monitor != settings.target_monitor;
        *guard = settings.clone();
        (hk_changed, mon_changed)
    };

    if hotkey_changed {
        sync_main_toggle_shortcut(&app, &settings.toggle_hotkey);
    }
    if monitor_changed {
        if let Some(main_win) = app.get_window("main") {
            if main_win.is_visible().unwrap_or(false) {
                force_apply_borderless_bounds(&main_win, settings.target_monitor.as_deref());
                let _ = app.emit("slate:layout-changed", ());
            }
        }
    }

    Ok(settings)
}

#[tauri::command]
pub fn list_monitors(app: tauri::AppHandle) -> Result<Vec<MonitorInfo>, String> {
    let Some(main_win) = app.get_window("main") else {
        return Ok(Vec::new());
    };
    let primary_id = main_win
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| monitor_stable_id(&m));
    let monitors = main_win
        .available_monitors()
        .map_err(|e| format!("Не удалось получить список мониторов: {e}"))?;

    Ok(monitors
        .into_iter()
        .enumerate()
        .map(|(idx, m)| {
            let id = monitor_stable_id(&m);
            let size = m.size();
            let is_primary = primary_id.as_deref() == Some(id.as_str());
            MonitorInfo {
                name: friendly_monitor_name(m.name().map(|s| s.as_str()), idx),
                resolution: format!("{}×{}", size.width, size.height),
                width: size.width,
                height: size.height,
                id,
                is_primary,
            }
        })
        .collect())
}

#[tauri::command]
pub fn close_main_window(
    app: tauri::AppHandle,
    settings_state: tauri::State<'_, SettingsState>,
    tray_state: tauri::State<'_, crate::system_app::AppTrayState>,
) -> Result<(), String> {
    if settings_state.close_to_tray() {
        if let Some(main_win) = app.get_window("main") {
            let _ = main_win.hide();
        }
    } else {
        tray_state.is_quitting.store(true, Ordering::SeqCst);
        crate::system_app::cleanup_tray(&app);
        app.exit(0);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{friendly_monitor_name, parse_toggle_shortcut, AppSettings};

    #[test]
    fn defaults_and_partial_json_deserialize_safely() {
        let def = AppSettings::default();
        assert!(!def.launch_at_startup);
        assert!(!def.start_minimized);
        assert!(def.close_to_tray);
        assert!(def.target_monitor.is_none());
        assert_eq!(def.toggle_hotkey, "Ctrl+Alt+S");
        assert!(def.minimize_on_game_launch);

        let partial: AppSettings = serde_json::from_str(r#"{"launch_at_startup":true}"#).unwrap();
        assert!(partial.launch_at_startup);
        assert!(partial.close_to_tray);
        assert_eq!(partial.toggle_hotkey, "Ctrl+Alt+S");
        assert!(partial.minimize_on_game_launch);
    }

    #[test]
    fn parses_default_toggle_hotkey() {
        assert!(parse_toggle_shortcut("Ctrl+Alt+S").is_some());
        assert!(parse_toggle_shortcut("Control+Alt+S").is_some());
        assert!(parse_toggle_shortcut("").is_none());
    }

    #[test]
    fn formats_monitor_display_name() {
        assert_eq!(
            friendly_monitor_name(Some(r"\\.\DISPLAY1"), 0),
            "Монитор 1 (DISPLAY1)"
        );
        assert_eq!(friendly_monitor_name(None, 1), "Монитор 2");
    }
}
