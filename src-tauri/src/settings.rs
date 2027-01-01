use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Write;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize, Position, Size};
use tauri_plugin_global_shortcut::Shortcut;

const SETTINGS_FILE_NAME: &str = "settings.json";
const DEFAULT_TOGGLE_HOTKEY: &str = "Ctrl+Alt+S";
pub const DEFAULT_HOTKEY_TOGGLE_MAIN: &str = "Control+Alt+S";
pub const DEFAULT_HOTKEY_TOGGLE_ISLAND: &str = "Alt+M";
pub const DEFAULT_HOTKEY_QUICK_CAPTURE: &str = "Alt+Space";
pub const DEFAULT_HOTKEY_TOGGLE_MIC_MUTE: &str = "Alt+Shift+M";
pub const DEFAULT_HOTKEY_TOGGLE_AI_PANEL: &str = "Alt+Shift+A";
pub const DEFAULT_HOTKEY_SCREEN_OCR: &str = "Alt+Shift+T";
pub const DEFAULT_HOTKEY_SCREEN_PIN: &str = "Alt+Shift+P";
pub const DEFAULT_HOTKEY_COLOR_PICKER: &str = "Alt+Shift+C";
pub const DEFAULT_HOTKEY_PEEK_WINDOW: &str = "Alt+Q";
pub const DEFAULT_HOTKEY_QUICK_CLIPBOARD: &str = "Alt+V";
pub const DEFAULT_HOTKEY_SCREEN_TRANSLATE: &str = "Alt+T";
const DISPLAY_SETTLE_DELAY: Duration = Duration::from_millis(200);

static DISPLAY_SETTLE_GEN: AtomicU64 = AtomicU64::new(0);
static DISPLAY_SETTLE_ACTIVE: AtomicBool = AtomicBool::new(false);

fn default_hotkey_toggle_main() -> String {
    DEFAULT_HOTKEY_TOGGLE_MAIN.to_string()
}

fn default_hotkey_toggle_island() -> String {
    DEFAULT_HOTKEY_TOGGLE_ISLAND.to_string()
}

fn default_hotkey_toggle_mic_mute() -> String {
    DEFAULT_HOTKEY_TOGGLE_MIC_MUTE.to_string()
}

fn default_hotkey_toggle_ai_panel() -> String {
    DEFAULT_HOTKEY_TOGGLE_AI_PANEL.to_string()
}

fn default_hotkey_quick_capture() -> String {
    DEFAULT_HOTKEY_QUICK_CAPTURE.to_string()
}

fn default_hotkey_screen_ocr() -> String {
    DEFAULT_HOTKEY_SCREEN_OCR.to_string()
}

fn default_hotkey_screen_pin() -> String {
    DEFAULT_HOTKEY_SCREEN_PIN.to_string()
}

fn default_hotkey_color_picker() -> String {
    DEFAULT_HOTKEY_COLOR_PICKER.to_string()
}

fn default_hotkey_peek_window() -> String {
    DEFAULT_HOTKEY_PEEK_WINDOW.to_string()
}

fn default_hotkey_quick_clipboard() -> String {
    DEFAULT_HOTKEY_QUICK_CLIPBOARD.to_string()
}

fn default_hotkey_screen_translate() -> String {
    DEFAULT_HOTKEY_SCREEN_TRANSLATE.to_string()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HotkeySettings {
    #[serde(default = "default_hotkey_toggle_main", alias = "toggle_main")]
    pub toggle_main: String,
    #[serde(default = "default_hotkey_toggle_island", alias = "toggle_island")]
    pub toggle_island: String,
    #[serde(default = "default_hotkey_quick_capture", alias = "quick_capture")]
    pub quick_capture: String,
    #[serde(default = "default_hotkey_toggle_mic_mute", alias = "toggle_mic_mute")]
    pub toggle_mic_mute: String,
    #[serde(default = "default_hotkey_toggle_ai_panel", alias = "toggle_ai_panel")]
    pub toggle_ai_panel: String,
    #[serde(default = "default_hotkey_screen_ocr", alias = "screen_ocr")]
    pub screen_ocr: String,
    #[serde(default = "default_hotkey_screen_translate", alias = "screen_translate")]
    pub screen_translate: String,
    #[serde(default = "default_hotkey_screen_pin", alias = "screen_pin")]
    pub screen_pin: String,
    #[serde(default = "default_hotkey_color_picker", alias = "color_picker")]
    pub color_picker: String,
    #[serde(default = "default_hotkey_peek_window", alias = "peek_window")]
    pub peek_window: String,
    #[serde(default = "default_hotkey_quick_clipboard", alias = "quick_clipboard")]
    pub quick_clipboard: String,
}

impl Default for HotkeySettings {
    fn default() -> Self {
        Self {
            toggle_main: default_hotkey_toggle_main(),
            toggle_island: default_hotkey_toggle_island(),
            quick_capture: default_hotkey_quick_capture(),
            toggle_mic_mute: default_hotkey_toggle_mic_mute(),
            toggle_ai_panel: default_hotkey_toggle_ai_panel(),
            screen_ocr: default_hotkey_screen_ocr(),
            screen_translate: default_hotkey_screen_translate(),
            screen_pin: default_hotkey_screen_pin(),
            color_picker: default_hotkey_color_picker(),
            peek_window: default_hotkey_peek_window(),
            quick_clipboard: default_hotkey_quick_clipboard(),
        }
    }
}

pub fn normalize_optional_shortcut_str(raw: &str) -> Result<String, String> {
    if raw.trim().is_empty() {
        return Ok(String::new());
    }
    normalize_shortcut_str(raw)
}

pub fn normalize_shortcut_str(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("invalid".to_string());
    }

    let mut has_ctrl = false;
    let mut has_alt = false;
    let mut has_shift = false;
    let mut has_super = false;
    let mut main_key: Option<String> = None;

    for part in trimmed.split('+') {
        let tok = part.trim();
        if tok.is_empty() {
            return Err("invalid".to_string());
        }
        let lower = tok.to_ascii_lowercase();
        match lower.as_str() {
            "ctrl" | "control" | "commandorcontrol" | "cmdorctrl" => has_ctrl = true,
            "alt" | "option" => has_alt = true,
            "shift" => has_shift = true,
            "super" | "meta" | "win" | "cmd" | "command" => has_super = true,
            _ => {
                if main_key.is_some() {
                    return Err("invalid".to_string());
                }
                let canonical_key = normalize_main_key(tok)?;
                main_key = Some(canonical_key);
            }
        }
    }

    if !(has_ctrl || has_alt || has_shift || has_super) {
        return Err("invalid".to_string());
    }
    let Some(key) = main_key else {
        return Err("invalid".to_string());
    };

    let mut parts: Vec<&str> = Vec::with_capacity(5);
    if has_ctrl {
        parts.push("Control");
    }
    if has_alt {
        parts.push("Alt");
    }
    if has_shift {
        parts.push("Shift");
    }
    if has_super {
        parts.push("Super");
    }
    parts.push(&key);
    let canonical = parts.join("+");

    if Shortcut::from_str(&canonical).is_err() {
        return Err("invalid".to_string());
    }
    Ok(canonical)
}

fn normalize_main_key(raw: &str) -> Result<String, String> {
    let up = raw.trim().to_ascii_uppercase();
    if up.len() == 1 {
        let ch = up.as_bytes()[0];
        if ch.is_ascii_alphabetic() || ch.is_ascii_digit() {
            return Ok(up);
        }
    }
    if let Some(rest) = up.strip_prefix("KEY") {
        if rest.len() == 1 && rest.as_bytes()[0].is_ascii_alphabetic() {
            return Ok(rest.to_string());
        }
    }
    if let Some(rest) = up.strip_prefix("DIGIT") {
        if rest.len() == 1 && rest.as_bytes()[0].is_ascii_digit() {
            return Ok(rest.to_string());
        }
    }
    if let Some(rest) = up.strip_prefix('F') {
        if let Ok(n) = rest.parse::<u8>() {
            if (1..=12).contains(&n) {
                return Ok(format!("F{n}"));
            }
        }
    }
    let mapped = match up.as_str() {
        "SPACE" => "Space",
        "TAB" => "Tab",
        "ENTER" => "Enter",
        "BACKSPACE" => "Backspace",
        "INSERT" => "Insert",
        "DELETE" => "Delete",
        "HOME" => "Home",
        "END" => "End",
        "PAGEUP" => "PageUp",
        "PAGEDOWN" => "PageDown",
        "PAUSE" | "PAUSEBREAK" => "Pause",
        "PRINTSCREEN" => "PrintScreen",
        "ARROWUP" | "UP" => "ArrowUp",
        "ARROWDOWN" | "DOWN" => "ArrowDown",
        "ARROWLEFT" | "LEFT" => "ArrowLeft",
        "ARROWRIGHT" | "RIGHT" => "ArrowRight",
        "BACKQUOTE" | "`" => "Backquote",
        "MINUS" | "-" => "Minus",
        "EQUAL" | "=" => "Equal",
        "BRACKETLEFT" | "[" => "BracketLeft",
        "BRACKETRIGHT" | "]" => "BracketRight",
        "BACKSLASH" | "\\" => "Backslash",
        "SEMICOLON" | ";" => "Semicolon",
        "QUOTE" | "'" => "Quote",
        "COMMA" | "," => "Comma",
        "PERIOD" | "." => "Period",
        "SLASH" | "/" => "Slash",
        "NUMPAD0" | "NUM0" => "Numpad0",
        "NUMPAD1" | "NUM1" => "Numpad1",
        "NUMPAD2" | "NUM2" => "Numpad2",
        "NUMPAD3" | "NUM3" => "Numpad3",
        "NUMPAD4" | "NUM4" => "Numpad4",
        "NUMPAD5" | "NUM5" => "Numpad5",
        "NUMPAD6" | "NUM6" => "Numpad6",
        "NUMPAD7" | "NUM7" => "Numpad7",
        "NUMPAD8" | "NUM8" => "Numpad8",
        "NUMPAD9" | "NUM9" => "Numpad9",
        _ => return Err("invalid".to_string()),
    };
    Ok(mapped.to_string())
}

fn default_true() -> bool {
    true
}

fn default_toggle_hotkey() -> String {
    DEFAULT_TOGGLE_HOTKEY.to_string()
}

fn default_notification_sound_mode() -> String {
    "critical".to_string()
}

pub fn normalize_notification_sound_mode(raw: &str) -> String {
    crate::notify_sound::normalize_sound_mode(raw).to_string()
}

pub fn detect_os_language() -> &'static str {
    #[cfg(windows)]
    {
        let lang_id = unsafe { windows::Win32::Globalization::GetUserDefaultUILanguage() };
        match lang_id & 0x03FF {
            0x22 => "uk",
            0x19 => "ru",
            _ => "en",
        }
    }
    #[cfg(not(windows))]
    {
        "en"
    }
}

pub fn normalize_language(raw: Option<&str>) -> Option<String> {
    let cleaned = raw?.trim().to_ascii_lowercase();
    match cleaned.as_str() {
        "en" | "uk" | "ru" => Some(cleaned),
        _ => None,
    }
}

pub const SETTINGS_SCHEMA_VERSION: u32 = 1;

fn default_settings_schema_version() -> u32 {
    SETTINGS_SCHEMA_VERSION
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedWindowPos {
    pub x: i32,
    pub y: i32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PocketWindowPref {
    pub exe_name: String,
    #[serde(default)]
    pub exe_path: Option<String>,
    #[serde(default)]
    pub aumid: Option<String>,
    #[serde(default)]
    pub class_name: Option<String>,
    #[serde(default)]
    pub title: String,
}

fn default_translator_source_lang() -> String {
    "en".to_string()
}

fn default_translator_target_lang() -> String {
    "auto".to_string()
}

fn default_translator_engine() -> String {
    "fast".to_string()
}

fn default_translator_lmstudio_url() -> String {
    "http://127.0.0.1:1234".to_string()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TranslatorSettings {
    #[serde(default = "default_translator_source_lang", alias = "source_lang")]
    pub source_lang: String,
    #[serde(default = "default_translator_target_lang", alias = "target_lang")]
    pub target_lang: String,
    #[serde(default = "default_translator_engine")]
    pub engine: String,
    #[serde(default, alias = "gemini_api_key")]
    pub gemini_api_key: String,
    #[serde(default = "default_translator_lmstudio_url", alias = "lmstudio_url")]
    pub lmstudio_url: String,
}

impl Default for TranslatorSettings {
    fn default() -> Self {
        Self {
            source_lang: default_translator_source_lang(),
            target_lang: default_translator_target_lang(),
            engine: default_translator_engine(),
            gemini_api_key: String::new(),
            lmstudio_url: default_translator_lmstudio_url(),
        }
    }
}

pub fn normalize_translator_settings(cfg: &mut TranslatorSettings) {
    let src = cfg.source_lang.trim().to_ascii_lowercase();
    cfg.source_lang = match src.as_str() {
        "en" | "ja" | "de" | "fr" | "es" | "ko" | "zh" | "pl" | "it" | "pt" | "auto" => src,
        _ => default_translator_source_lang(),
    };
    let tgt = cfg.target_lang.trim().to_ascii_lowercase();
    cfg.target_lang = match tgt.as_str() {
        "auto" | "ru" | "uk" | "en" => tgt,
        _ => default_translator_target_lang(),
    };
    let eng = cfg.engine.trim().to_ascii_lowercase();
    cfg.engine = match eng.as_str() {
        "fast" | "gemini" | "lmstudio" => eng,
        _ => default_translator_engine(),
    };
    cfg.gemini_api_key = cfg.gemini_api_key.trim().chars().take(256).collect();
    let url = cfg.lmstudio_url.trim().trim_end_matches('/').to_string();
    cfg.lmstudio_url = if url.starts_with("http://") || url.starts_with("https://") {
        url.chars().take(256).collect()
    } else {
        default_translator_lmstudio_url()
    };
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct AppSettings {
    #[serde(default = "default_settings_schema_version", alias = "schemaVersion")]
    pub schema_version: u32,
    #[serde(alias = "launchAtStartup")]
    pub launch_at_startup: bool,
    #[serde(alias = "startMinimized")]
    pub start_minimized: bool,
    #[serde(default = "default_true", alias = "closeToTray")]
    pub close_to_tray: bool,
    #[serde(alias = "targetMonitor")]
    pub target_monitor: Option<String>,
    #[allow(dead_code)]
    #[serde(default = "default_toggle_hotkey", alias = "toggleHotkey")]
    pub toggle_hotkey: String,
    #[serde(default = "default_true", alias = "minimizeOnGameLaunch")]
    pub minimize_on_game_launch: bool,
    #[serde(default, alias = "hiddenAudioApps")]
    pub hidden_audio_apps: Vec<String>,
    #[serde(default, alias = "language")]
    pub language: Option<String>,
    #[serde(default = "default_notification_sound_mode", alias = "notificationSoundMode")]
    pub notification_sound_mode: String,
    #[serde(default = "default_true", alias = "startupGreetingEnabled")]
    pub startup_greeting_enabled: bool,
    #[serde(default, alias = "onboardingCompleted")]
    pub onboarding_completed: bool,
    #[serde(default, alias = "lastSeenVersion")]
    pub last_seen_version: Option<String>,
    #[serde(default, alias = "hotkeys")]
    pub hotkeys: HotkeySettings,
    #[serde(default = "default_true", alias = "disableHotkeysInFullscreenGames")]
    pub disable_hotkeys_in_fullscreen_games: bool,
    #[serde(default = "default_true", alias = "clipboardAutoPaste")]
    pub clipboard_auto_paste: bool,
    #[serde(default = "default_true", alias = "islandNotificationsEnabled")]
    pub island_notifications_enabled: bool,
    #[serde(default = "default_true", alias = "islandSuppressNativeToasts")]
    pub island_suppress_native_toasts: bool,
    #[serde(default, alias = "blockedNotificationSources")]
    pub blocked_notification_sources: Vec<String>,
    #[serde(default = "default_surface_shell", alias = "surfaceShell")]
    pub surface_shell: String,
    #[serde(default = "default_true", alias = "surfaceLiteInGameMode")]
    pub surface_lite_in_game_mode: bool,
    #[serde(default, alias = "materialYouSeed")]
    pub material_you_seed: Option<String>,
    #[serde(default, alias = "autoSleepWebPanels")]
    pub auto_sleep_web_panels: bool,
    #[serde(default, alias = "quickCapturePos")]
    pub quick_capture_pos: Option<SavedWindowPos>,
    #[serde(default, alias = "pocketWindow")]
    pub pocket_window: Option<PocketWindowPref>,
    #[serde(default, alias = "translator")]
    pub translator: TranslatorSettings,
}

pub(crate) fn default_surface_shell() -> String {
    crate::surface::SHELL_SLATE_NOIR.to_string()
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            schema_version: SETTINGS_SCHEMA_VERSION,
            launch_at_startup: false,
            start_minimized: false,
            close_to_tray: true,
            target_monitor: None,
            toggle_hotkey: default_toggle_hotkey(),
            minimize_on_game_launch: true,
            hidden_audio_apps: Vec::new(),
            language: None,
            notification_sound_mode: default_notification_sound_mode(),
            startup_greeting_enabled: true,
            onboarding_completed: false,
            last_seen_version: None,
            hotkeys: HotkeySettings::default(),
            disable_hotkeys_in_fullscreen_games: true,
            clipboard_auto_paste: true,
            island_notifications_enabled: true,
            island_suppress_native_toasts: true,
            blocked_notification_sources: Vec::new(),
            surface_shell: default_surface_shell(),
            surface_lite_in_game_mode: true,
            material_you_seed: None,
            auto_sleep_web_panels: false,
            quick_capture_pos: None,
            pocket_window: None,
            translator: TranslatorSettings::default(),
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(default)]
pub struct UpdateAppSettingsInput {
    #[serde(alias = "launchAtStartup")]
    pub launch_at_startup: bool,
    #[serde(alias = "startMinimized")]
    pub start_minimized: bool,
    #[serde(default = "default_true", alias = "closeToTray")]
    pub close_to_tray: bool,
    #[serde(alias = "targetMonitor")]
    pub target_monitor: Option<String>,
    #[allow(dead_code)]
    #[serde(default = "default_toggle_hotkey", alias = "toggleHotkey")]
    pub toggle_hotkey: String,
    #[serde(default = "default_true", alias = "minimizeOnGameLaunch")]
    pub minimize_on_game_launch: bool,
    #[serde(default, alias = "hiddenAudioApps")]
    pub hidden_audio_apps: Option<Vec<String>>,
    #[serde(default, alias = "language")]
    pub language: Option<String>,
    #[serde(default, alias = "notificationSoundMode")]
    pub notification_sound_mode: Option<String>,
    #[serde(default, alias = "startupGreetingEnabled")]
    pub startup_greeting_enabled: Option<bool>,
    #[serde(default, alias = "onboardingCompleted")]
    pub onboarding_completed: Option<bool>,
    #[serde(default, alias = "lastSeenVersion")]
    pub last_seen_version: Option<String>,
    #[serde(default, alias = "disableHotkeysInFullscreenGames")]
    pub disable_hotkeys_in_fullscreen_games: Option<bool>,
    #[serde(default, alias = "clipboardAutoPaste")]
    pub clipboard_auto_paste: Option<bool>,
    #[serde(default, alias = "islandNotificationsEnabled")]
    pub island_notifications_enabled: Option<bool>,
    #[serde(default, alias = "islandSuppressNativeToasts")]
    pub island_suppress_native_toasts: Option<bool>,
    #[serde(default, alias = "blockedNotificationSources")]
    pub blocked_notification_sources: Option<Vec<String>>,
    #[serde(default, alias = "surfaceShell")]
    pub surface_shell: Option<String>,
    #[serde(default, alias = "surfaceLiteInGameMode")]
    pub surface_lite_in_game_mode: Option<bool>,
    #[serde(default, alias = "materialYouSeed")]
    pub material_you_seed: Option<String>,
    #[serde(default, alias = "autoSleepWebPanels")]
    pub auto_sleep_web_panels: Option<bool>,
    #[serde(default, alias = "translator")]
    pub translator: Option<TranslatorSettings>,
}

impl Default for UpdateAppSettingsInput {
    fn default() -> Self {
        Self {
            launch_at_startup: false,
            start_minimized: false,
            close_to_tray: true,
            target_monitor: None,
            toggle_hotkey: default_toggle_hotkey(),
            minimize_on_game_launch: true,
            hidden_audio_apps: None,
            language: None,
            notification_sound_mode: None,
            startup_greeting_enabled: None,
            onboarding_completed: None,
            last_seen_version: None,
            disable_hotkeys_in_fullscreen_games: None,
            clipboard_auto_paste: None,
            island_notifications_enabled: None,
            island_suppress_native_toasts: None,
            blocked_notification_sources: None,
            surface_shell: None,
            surface_lite_in_game_mode: None,
            material_you_seed: None,
            auto_sleep_web_panels: None,
            translator: None,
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

    pub fn quick_capture_pos(&self) -> Option<(i32, i32)> {
        self.0
            .lock()
            .ok()
            .and_then(|s| s.quick_capture_pos.map(|p| (p.x, p.y)))
    }

    pub fn pocket_window(&self) -> Option<PocketWindowPref> {
        self.0.lock().ok().and_then(|s| s.pocket_window.clone())
    }

    pub fn translator_settings(&self) -> TranslatorSettings {
        self.0
            .lock()
            .map(|s| s.translator.clone())
            .unwrap_or_default()
    }

    pub fn close_to_tray(&self) -> bool {
        self.0.lock().map(|s| s.close_to_tray).unwrap_or(true)
    }

    pub fn minimize_on_game_launch(&self) -> bool {
        self.0
            .lock()
            .map(|s| s.minimize_on_game_launch)
            .unwrap_or(true)
    }

    pub fn effective_language(&self) -> String {
        self.0
            .lock()
            .ok()
            .and_then(|s| normalize_language(s.language.as_deref()))
            .unwrap_or_else(|| detect_os_language().to_string())
    }

    pub fn notification_sound_mode(&self) -> String {
        self.0
            .lock()
            .map(|s| normalize_notification_sound_mode(&s.notification_sound_mode))
            .unwrap_or_else(|_| default_notification_sound_mode())
    }

    pub fn startup_greeting_enabled(&self) -> bool {
        self.0
            .lock()
            .map(|s| s.startup_greeting_enabled)
            .unwrap_or(true)
    }

    pub fn hotkeys(&self) -> HotkeySettings {
        self.0
            .lock()
            .map(|s| s.hotkeys.clone())
            .unwrap_or_default()
    }

    pub fn disable_hotkeys_in_fullscreen_games(&self) -> bool {
        self.0
            .lock()
            .map(|s| s.disable_hotkeys_in_fullscreen_games)
            .unwrap_or(true)
    }

    pub fn notification_capture_config(&self) -> (bool, bool, Vec<String>) {
        self.0
            .lock()
            .map(|s| {
                (
                    s.island_notifications_enabled,
                    s.island_suppress_native_toasts,
                    s.blocked_notification_sources.clone(),
                )
            })
            .unwrap_or_else(|_| (true, true, Vec::new()))
    }
}

pub fn app_effective_language(app: &tauri::AppHandle) -> String {
    app.try_state::<SettingsState>()
        .map(|s| s.effective_language())
        .unwrap_or_else(|| detect_os_language().to_string())
}

#[derive(Clone, Debug, Serialize)]
pub struct MonitorInfo {
    pub id: String,
    pub name: String,
    pub index: usize,
    pub device_name: Option<String>,
    pub resolution: String,
    pub width: u32,
    pub height: u32,
    pub is_primary: bool,
}

pub fn normalize_hidden_audio_key(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        return None;
    }
    let basename = trimmed
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(trimmed)
        .trim()
        .to_lowercase();
    let stem = basename.strip_suffix(".exe").unwrap_or(&basename).trim();
    if stem.is_empty() {
        None
    } else {
        Some(stem.to_string())
    }
}

pub fn normalize_hidden_audio_list(items: Vec<String>) -> Vec<String> {
    let mut out = Vec::with_capacity(items.len());
    let mut seen = HashSet::new();
    for item in items {
        if let Some(key) = normalize_hidden_audio_key(&item) {
            if seen.insert(key.clone()) {
                out.push(key);
            }
        }
    }
    out
}

pub fn normalize_notification_source_key(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        return None;
    }
    let collapsed = trimmed.split_whitespace().collect::<Vec<&str>>().join(" ");
    let lower = collapsed.to_lowercase();
    let stem = lower.strip_suffix(".exe").unwrap_or(&lower).trim();
    if stem.is_empty() {
        None
    } else {
        Some(stem.to_string())
    }
}

pub fn normalize_blocked_sources_list(items: Vec<String>) -> Vec<String> {
    let mut out = Vec::with_capacity(items.len());
    let mut seen = HashSet::new();
    for item in items {
        if let Some(key) = normalize_notification_source_key(&item) {
            if seen.insert(key.clone()) {
                out.push(key);
            }
        }
    }
    out
}

pub(crate) fn normalize_settings(settings: &mut AppSettings) {
    if settings.schema_version == 0 {
        settings.schema_version = SETTINGS_SCHEMA_VERSION;
    }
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
    settings.hidden_audio_apps =
        normalize_hidden_audio_list(std::mem::take(&mut settings.hidden_audio_apps));
    settings.blocked_notification_sources =
        normalize_blocked_sources_list(std::mem::take(&mut settings.blocked_notification_sources));
    settings.language = normalize_language(settings.language.as_deref());
    settings.notification_sound_mode =
        normalize_notification_sound_mode(&settings.notification_sound_mode);
    settings.last_seen_version = settings
        .last_seen_version
        .take()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    settings.surface_shell = crate::surface::normalize_surface_shell(&settings.surface_shell).to_string();
    settings.material_you_seed = settings
        .material_you_seed
        .as_deref()
        .and_then(crate::surface::normalize_hex_color);

    settings.hotkeys.toggle_main = normalize_shortcut_str(&settings.hotkeys.toggle_main)
        .unwrap_or_else(|_| default_hotkey_toggle_main());
    settings.hotkeys.toggle_island = normalize_shortcut_str(&settings.hotkeys.toggle_island)
        .unwrap_or_else(|_| default_hotkey_toggle_island());
    settings.hotkeys.quick_capture = normalize_shortcut_str(&settings.hotkeys.quick_capture)
        .unwrap_or_else(|_| default_hotkey_quick_capture());
    settings.hotkeys.toggle_mic_mute = normalize_shortcut_str(&settings.hotkeys.toggle_mic_mute)
        .unwrap_or_else(|_| default_hotkey_toggle_mic_mute());
    settings.hotkeys.toggle_ai_panel =
        normalize_optional_shortcut_str(&settings.hotkeys.toggle_ai_panel)
            .unwrap_or_else(|_| default_hotkey_toggle_ai_panel());
    settings.hotkeys.screen_ocr = normalize_shortcut_str(&settings.hotkeys.screen_ocr)
        .unwrap_or_else(|_| default_hotkey_screen_ocr());
    settings.hotkeys.screen_translate =
        normalize_optional_shortcut_str(&settings.hotkeys.screen_translate)
            .unwrap_or_else(|_| default_hotkey_screen_translate());
    settings.hotkeys.screen_pin = normalize_optional_shortcut_str(&settings.hotkeys.screen_pin)
        .unwrap_or_else(|_| default_hotkey_screen_pin());
    settings.hotkeys.color_picker = normalize_optional_shortcut_str(&settings.hotkeys.color_picker)
        .unwrap_or_else(|_| default_hotkey_color_picker());
    settings.hotkeys.peek_window = normalize_optional_shortcut_str(&settings.hotkeys.peek_window)
        .unwrap_or_else(|_| default_hotkey_peek_window());
    settings.hotkeys.quick_clipboard =
        normalize_optional_shortcut_str(&settings.hotkeys.quick_clipboard)
            .unwrap_or_else(|_| default_hotkey_quick_clipboard());
    normalize_translator_settings(&mut settings.translator);

    if settings.hotkeys.toggle_main == DEFAULT_HOTKEY_TOGGLE_MAIN {
        if let Ok(legacy) = normalize_shortcut_str(&settings.toggle_hotkey) {
            if legacy != DEFAULT_HOTKEY_TOGGLE_MAIN {
                settings.hotkeys.toggle_main = legacy;
            }
        }
    }

    deduplicate_hotkeys(&mut settings.hotkeys);
}

fn deduplicate_hotkeys(hk: &mut HotkeySettings) {
    let canonical = [
        DEFAULT_HOTKEY_TOGGLE_MAIN,
        DEFAULT_HOTKEY_TOGGLE_ISLAND,
        DEFAULT_HOTKEY_QUICK_CAPTURE,
        DEFAULT_HOTKEY_TOGGLE_MIC_MUTE,
        DEFAULT_HOTKEY_SCREEN_OCR,
        DEFAULT_HOTKEY_SCREEN_TRANSLATE,
        DEFAULT_HOTKEY_SCREEN_PIN,
        DEFAULT_HOTKEY_COLOR_PICKER,
        DEFAULT_HOTKEY_TOGGLE_AI_PANEL,
        DEFAULT_HOTKEY_PEEK_WINDOW,
        DEFAULT_HOTKEY_QUICK_CLIPBOARD,
    ];
    let mut used: HashSet<String> = HashSet::new();
    let slots = [
        (&mut hk.toggle_main, DEFAULT_HOTKEY_TOGGLE_MAIN, false),
        (&mut hk.toggle_island, DEFAULT_HOTKEY_TOGGLE_ISLAND, false),
        (&mut hk.quick_capture, DEFAULT_HOTKEY_QUICK_CAPTURE, false),
        (&mut hk.toggle_mic_mute, DEFAULT_HOTKEY_TOGGLE_MIC_MUTE, false),
        (&mut hk.screen_ocr, DEFAULT_HOTKEY_SCREEN_OCR, false),
        (&mut hk.screen_translate, DEFAULT_HOTKEY_SCREEN_TRANSLATE, true),
        (&mut hk.screen_pin, DEFAULT_HOTKEY_SCREEN_PIN, true),
        (&mut hk.color_picker, DEFAULT_HOTKEY_COLOR_PICKER, true),
        (&mut hk.toggle_ai_panel, DEFAULT_HOTKEY_TOGGLE_AI_PANEL, true),
        (&mut hk.peek_window, DEFAULT_HOTKEY_PEEK_WINDOW, true),
        (&mut hk.quick_clipboard, DEFAULT_HOTKEY_QUICK_CLIPBOARD, true),
    ];
    for (slot, own_default, optional) in slots {
        if slot.is_empty() {
            continue;
        }
        if used.insert(slot.clone()) {
            continue;
        }
        if optional {
            *slot = String::new();
        } else if !used.contains(own_default) {
            *slot = own_default.to_string();
            used.insert(slot.clone());
        } else if let Some(cand) = canonical.iter().find(|c| !used.contains(**c)) {
            *slot = (*cand).to_string();
            used.insert(slot.clone());
        }
    }
}

#[derive(Deserialize)]
struct LegacyGreetingFile {
    enabled: bool,
}

fn apply_legacy_greeting_if_missing(
    raw_settings_json: Option<&str>,
    settings: &mut AppSettings,
    raw_legacy_json: Option<&str>,
) {
    let has_key = raw_settings_json
        .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
        .and_then(|v| v.as_object().cloned())
        .is_some_and(|obj| {
            obj.contains_key("startup_greeting_enabled")
                || obj.contains_key("startupGreetingEnabled")
        });
    if has_key {
        return;
    }
    if let Some(legacy) =
        raw_legacy_json.and_then(|s| serde_json::from_str::<LegacyGreetingFile>(s).ok())
    {
        settings.startup_greeting_enabled = legacy.enabled;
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
    let raw_legacy = app
        .path()
        .app_data_dir()
        .ok()
        .and_then(|d| fs::read_to_string(d.join("startup_greeting.json")).ok());
    let Ok(path) = settings_file_path(app) else {
        let mut def = AppSettings::default();
        apply_legacy_greeting_if_missing(None, &mut def, raw_legacy.as_deref());
        return def;
    };
    let Ok(raw) = fs::read_to_string(&path) else {
        let mut def = AppSettings::default();
        apply_legacy_greeting_if_missing(None, &mut def, raw_legacy.as_deref());
        return def;
    };
    match serde_json::from_str::<AppSettings>(&raw) {
        Ok(mut parsed) => {
            normalize_settings(&mut parsed);
            apply_legacy_greeting_if_missing(Some(&raw), &mut parsed, raw_legacy.as_deref());
            parsed
        }
        Err(err) => {
            eprintln!(
                "Slate: файл {} повреждён ({err}), используются настройки по умолчанию",
                path.display()
            );
            let mut def = AppSettings::default();
            apply_legacy_greeting_if_missing(None, &mut def, raw_legacy.as_deref());
            def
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

fn short_monitor_device_name(raw: Option<&str>) -> Option<String> {
    let name = raw.map(str::trim).filter(|s| !s.is_empty())?;
    let short = name.rsplit('\\').next().unwrap_or(name).trim();
    (!short.is_empty()).then(|| short.to_string())
}

pub fn friendly_monitor_name(raw: Option<&str>, index: usize) -> String {
    let base = format!("Монитор {}", index + 1);
    match short_monitor_device_name(raw) {
        Some(short) => format!("{base} ({short})"),
        None => base,
    }
}

pub fn monitor_matches_target(m: &tauri::Monitor, target: &str) -> bool {
    monitor_stable_id(m) == target || m.name().map(|s| s.as_str()) == Some(target)
}

fn resolve_target_monitor(
    window: &tauri::Window,
    target_monitor: Option<&str>,
) -> Option<tauri::Monitor> {
    let available = window.available_monitors().unwrap_or_default();
    if let Some(target) = target_monitor.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(found) = available.iter().find(|m| monitor_matches_target(m, target)) {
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
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::{HWND, RECT};
        use windows::Win32::UI::WindowsAndMessaging::{
            GetWindowRect, SetWindowPos, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOOWNERZORDER,
            SWP_NOZORDER,
        };
        if let Ok(raw_hwnd) = window.hwnd() {
            let hwnd = HWND(raw_hwnd.0);
            let target_right = pos.x.saturating_add(size.width as i32);
            let target_bottom = pos.y.saturating_add(size.height as i32);
            let mut rect = RECT::default();
            let needs_snap = unsafe {
                GetWindowRect(hwnd, &mut rect).is_ok()
                    && (rect.left != pos.x
                        || rect.top != pos.y
                        || rect.right != target_right
                        || rect.bottom != target_bottom)
            };
            if needs_snap {
                unsafe {
                    let _ = SetWindowPos(
                        hwnd,
                        None,
                        pos.x,
                        pos.y,
                        size.width as i32,
                        size.height as i32,
                        SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_FRAMECHANGED,
                    );
                }
            }
        }
    }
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
    crate::surface::sync_main_window_corners(window);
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
    let cur_outer = window.outer_size().ok();
    let cur_inner = window.inner_size().ok();
    if cur_pos != Some(pos) || cur_outer != Some(size) || cur_inner != Some(size) {
        set_window_physical_bounds(window, pos, size);
        let _ = window.emit("slate:layout-changed", ());
    }
    crate::surface::sync_main_window_corners(window);
}

struct SettleGuard;

impl Drop for SettleGuard {
    fn drop(&mut self) {
        DISPLAY_SETTLE_ACTIVE.store(false, Ordering::SeqCst);
    }
}

/// Schedules a single generation-debounced physical-pixel bounds re-check after 200 ms.
/// Safe to call from bursts of `WM_DISPLAYCHANGE`, `ScaleFactorChanged`, or wake events.
pub fn schedule_borderless_settle(app: tauri::AppHandle) {
    DISPLAY_SETTLE_GEN.fetch_add(1, Ordering::SeqCst);
    if DISPLAY_SETTLE_ACTIVE.swap(true, Ordering::SeqCst) {
        return;
    }

    let spawned = std::thread::Builder::new()
        .name("slate-display-settle".to_string())
        .spawn(move || {
            let _guard = SettleGuard;
            loop {
                let gen_before = DISPLAY_SETTLE_GEN.load(Ordering::SeqCst);
                std::thread::sleep(DISPLAY_SETTLE_DELAY);
                if DISPLAY_SETTLE_GEN.load(Ordering::SeqCst) != gen_before {
                    continue;
                }
                if !crate::media_audio::is_main_window_visible() {
                    return;
                }
                if let Some(main_win) = app.get_window("main") {
                    let target = app
                        .try_state::<SettingsState>()
                        .and_then(|s| s.target_monitor());
                    apply_borderless_bounds(&main_win, target.as_deref());
                }
                return;
            }
        });
    if spawned.is_err() {
        DISPLAY_SETTLE_ACTIVE.store(false, Ordering::SeqCst);
    }
}

#[cfg(windows)]
mod display_hook {
    use std::sync::atomic::{AtomicIsize, Ordering};
    use std::sync::OnceLock;
    use tauri::Manager;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        CallWindowProcW, DefWindowProcW, SetWindowLongPtrW, GWLP_WNDPROC, HTBORDER, HTBOTTOM,
        HTBOTTOMLEFT, HTBOTTOMRIGHT, HTCAPTION, HTCLIENT, HTCLOSE, HTLEFT, HTMAXBUTTON,
        HTMINBUTTON, HTRIGHT, HTSYSMENU, HTTOP, HTTOPLEFT, HTTOPRIGHT, WM_DISPLAYCHANGE,
        WM_NCHITTEST, WNDPROC,
    };

    static MAIN_APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();
    static ORIG_MAIN_WNDPROC: AtomicIsize = AtomicIsize::new(0);

    unsafe extern "system" fn main_display_wndproc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        let orig_ptr = ORIG_MAIN_WNDPROC.load(Ordering::SeqCst);
        let result = if orig_ptr != 0 {
            let orig_fn: WNDPROC = unsafe { std::mem::transmute(orig_ptr) };
            unsafe { CallWindowProcW(orig_fn, hwnd, msg, wparam, lparam) }
        } else {
            unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
        };

        if msg == WM_NCHITTEST {
            let hit = result.0 as u32;
            if hit == HTCLOSE || hit == HTMINBUTTON || hit == HTMAXBUTTON || hit == HTSYSMENU {
                return LRESULT(HTCLIENT as isize);
            }
            if crate::surface::is_main_corner_square()
                && matches!(
                    hit,
                    HTCAPTION
                        | HTBORDER
                        | HTLEFT
                        | HTRIGHT
                        | HTTOP
                        | HTTOPLEFT
                        | HTTOPRIGHT
                        | HTBOTTOM
                        | HTBOTTOMLEFT
                        | HTBOTTOMRIGHT
                )
            {
                return LRESULT(HTCLIENT as isize);
            }
        }

        if msg == WM_DISPLAYCHANGE && crate::media_audio::is_main_window_visible() {
            if let Some(app) = MAIN_APP_HANDLE.get() {
                if let Some(main_win) = app.get_window("main") {
                    let target = app
                        .try_state::<super::SettingsState>()
                        .and_then(|s| s.target_monitor());
                    super::apply_borderless_bounds(&main_win, target.as_deref());
                }
                super::schedule_borderless_settle(app.clone());
            }
        }

        result
    }

    pub fn install(app: &tauri::AppHandle, main_win: &tauri::Window) {
        let _ = MAIN_APP_HANDLE.set(app.clone());
        if ORIG_MAIN_WNDPROC.load(Ordering::SeqCst) != 0 {
            return;
        }
        if let Ok(raw_hwnd) = main_win.hwnd() {
            let hwnd = HWND(raw_hwnd.0 as _);
            let prev = unsafe {
                SetWindowLongPtrW(hwnd, GWLP_WNDPROC, main_display_wndproc as *const () as isize)
            };
            if prev != 0 {
                ORIG_MAIN_WNDPROC.store(prev, Ordering::SeqCst);
            }
        }
    }
}

#[cfg(not(windows))]
mod display_hook {
    pub fn install(_app: &tauri::AppHandle, _main_win: &tauri::Window) {}
}

pub fn install_display_change_hook(app: &tauri::AppHandle, main_win: &tauri::Window) {
    display_hook::install(app, main_win);
}

#[cfg(test)]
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

pub fn handle_main_toggle_shortcut(app: &tauri::AppHandle) {
    if let Some(main_win) = app.get_window("main") {
        if main_win.is_visible().unwrap_or(false) && !main_win.is_minimized().unwrap_or(false) {
            crate::system_app::hide_main_window_to_tray(app);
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
pub fn mark_onboarding_completed(
    app: tauri::AppHandle,
    state: tauri::State<'_, SettingsState>,
    version: Option<String>,
) -> Result<AppSettings, String> {
    let mut updated = state
        .0
        .lock()
        .map_err(|_| "SettingsState lock poisoned".to_string())?
        .clone();
    updated.onboarding_completed = true;
    if let Some(v) = version.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        updated.last_seen_version = Some(v);
    }
    normalize_settings(&mut updated);
    save_settings_atomic(&app, &updated)?;
    let mut guard = state
        .0
        .lock()
        .map_err(|_| "SettingsState lock poisoned".to_string())?;
    *guard = updated.clone();
    Ok(updated)
}

#[tauri::command]
pub fn mark_changelog_seen(
    app: tauri::AppHandle,
    state: tauri::State<'_, SettingsState>,
    version: String,
) -> Result<AppSettings, String> {
    let clean = version.trim();
    if clean.is_empty() {
        return Err("Empty version".to_string());
    }
    let mut updated = state
        .0
        .lock()
        .map_err(|_| "SettingsState lock poisoned".to_string())?
        .clone();
    updated.last_seen_version = Some(clean.to_string());
    normalize_settings(&mut updated);
    save_settings_atomic(&app, &updated)?;
    let mut guard = state
        .0
        .lock()
        .map_err(|_| "SettingsState lock poisoned".to_string())?;
    *guard = updated.clone();
    Ok(updated)
}

#[tauri::command]
pub fn get_app_language(state: tauri::State<'_, SettingsState>) -> String {
    state.effective_language()
}

#[tauri::command]
pub fn set_app_language(
    app: tauri::AppHandle,
    state: tauri::State<'_, SettingsState>,
    language: String,
) -> Result<String, String> {
    let lang = normalize_language(Some(&language))
        .ok_or_else(|| format!("Unsupported language: {language}"))?;
    let mut updated = state
        .0
        .lock()
        .map_err(|_| "SettingsState lock poisoned".to_string())?
        .clone();
    updated.language = Some(lang.clone());
    save_settings_atomic(&app, &updated)?;
    {
        let mut guard = state
            .0
            .lock()
            .map_err(|_| "SettingsState lock poisoned".to_string())?;
        guard.language = Some(lang.clone());
    }
    crate::system_app::refresh_tray_menu(&app, &lang);
    let _ = app.emit("slate://language-changed", &lang);
    Ok(lang)
}

pub(crate) fn merge_app_settings(prev: &AppSettings, settings: UpdateAppSettingsInput) -> AppSettings {
    let mut full = AppSettings {
        schema_version: SETTINGS_SCHEMA_VERSION,
        launch_at_startup: settings.launch_at_startup,
        start_minimized: settings.start_minimized,
        close_to_tray: settings.close_to_tray,
        target_monitor: settings.target_monitor,
        toggle_hotkey: prev.toggle_hotkey.clone(),
        minimize_on_game_launch: settings.minimize_on_game_launch,
        hidden_audio_apps: settings
            .hidden_audio_apps
            .unwrap_or_else(|| prev.hidden_audio_apps.clone()),
        language: match settings.language {
            Some(raw) => normalize_language(Some(&raw)).or_else(|| prev.language.clone()),
            None => prev.language.clone(),
        },
        notification_sound_mode: settings
            .notification_sound_mode
            .unwrap_or_else(|| prev.notification_sound_mode.clone()),
        startup_greeting_enabled: settings
            .startup_greeting_enabled
            .unwrap_or(prev.startup_greeting_enabled),
        onboarding_completed: settings
            .onboarding_completed
            .unwrap_or(prev.onboarding_completed),
        last_seen_version: settings
            .last_seen_version
            .or_else(|| prev.last_seen_version.clone()),
        hotkeys: prev.hotkeys.clone(),
        disable_hotkeys_in_fullscreen_games: settings
            .disable_hotkeys_in_fullscreen_games
            .unwrap_or(prev.disable_hotkeys_in_fullscreen_games),
        clipboard_auto_paste: settings
            .clipboard_auto_paste
            .unwrap_or(prev.clipboard_auto_paste),
        island_notifications_enabled: settings
            .island_notifications_enabled
            .unwrap_or(prev.island_notifications_enabled),
        island_suppress_native_toasts: settings
            .island_suppress_native_toasts
            .unwrap_or(prev.island_suppress_native_toasts),
        blocked_notification_sources: settings
            .blocked_notification_sources
            .unwrap_or_else(|| prev.blocked_notification_sources.clone()),
        surface_shell: settings
            .surface_shell
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| prev.surface_shell.clone()),
        surface_lite_in_game_mode: settings
            .surface_lite_in_game_mode
            .unwrap_or(prev.surface_lite_in_game_mode),
        material_you_seed: settings
            .material_you_seed
            .or_else(|| prev.material_you_seed.clone()),
        auto_sleep_web_panels: settings
            .auto_sleep_web_panels
            .unwrap_or(prev.auto_sleep_web_panels),
        quick_capture_pos: prev.quick_capture_pos,
        pocket_window: prev.pocket_window.clone(),
        translator: settings
            .translator
            .unwrap_or_else(|| prev.translator.clone()),
    };
    normalize_settings(&mut full);
    full
}

pub fn set_pocket_window_pref(
    app: &tauri::AppHandle,
    pref: Option<PocketWindowPref>,
) -> Result<(), String> {
    let Some(state) = app.try_state::<SettingsState>() else {
        return Ok(());
    };
    let updated = {
        let mut guard = state
            .0
            .lock()
            .map_err(|_| "SettingsState lock poisoned".to_string())?;
        if guard.pocket_window == pref {
            return Ok(());
        }
        guard.pocket_window = pref;
        guard.clone()
    };
    save_settings_atomic(app, &updated)
}

pub fn set_quick_capture_pos(
    app: &tauri::AppHandle,
    pos: Option<(i32, i32)>,
) -> Result<(), String> {
    let next = pos.map(|(x, y)| SavedWindowPos { x, y });
    let Some(state) = app.try_state::<SettingsState>() else {
        return Ok(());
    };
    let updated = {
        let mut guard = state
            .0
            .lock()
            .map_err(|_| "SettingsState lock poisoned".to_string())?;
        if guard.quick_capture_pos == next {
            return Ok(());
        }
        guard.quick_capture_pos = next;
        guard.clone()
    };
    save_settings_atomic(app, &updated)
}

#[tauri::command]
pub fn update_app_settings(
    app: tauri::AppHandle,
    state: tauri::State<'_, SettingsState>,
    tray_state: tauri::State<'_, crate::system_app::AppTrayState>,
    settings: UpdateAppSettingsInput,
) -> Result<AppSettings, String> {
    let prev = state
        .0
        .lock()
        .map_err(|_| "SettingsState lock poisoned".to_string())?
        .clone();
    let prev_effective_lang = normalize_language(prev.language.as_deref())
        .unwrap_or_else(|| detect_os_language().to_string());

    let full = merge_app_settings(&prev, settings);
    save_settings_atomic(&app, &full)?;
    sync_autostart_registry(full.launch_at_startup, full.start_minimized)?;
    tray_state
        .minimize_to_tray
        .store(full.close_to_tray, Ordering::SeqCst);
    crate::notifications::set_capture_enabled_flag(full.island_notifications_enabled);
    crate::notifications::sync_windows_dnd_for_settings(&app, &full);

    let blacklist_changed = prev.hidden_audio_apps != full.hidden_audio_apps;
    let monitor_changed = prev.target_monitor != full.target_monitor;
    let auto_paste_changed = prev.clipboard_auto_paste != full.clipboard_auto_paste;
    let blocked_sources_changed =
        prev.blocked_notification_sources != full.blocked_notification_sources;
    let next_effective_lang = normalize_language(full.language.as_deref())
        .unwrap_or_else(|| detect_os_language().to_string());
    let lang_changed = prev_effective_lang != next_effective_lang;

    {
        let mut guard = state
            .0
            .lock()
            .map_err(|_| "SettingsState lock poisoned".to_string())?;
        *guard = full.clone();
    }

    if blacklist_changed {
        let _ = app.emit("slate://audio-blacklist-changed", &full.hidden_audio_apps);
    }
    if auto_paste_changed
        || prev.island_notifications_enabled != full.island_notifications_enabled
        || prev.island_suppress_native_toasts != full.island_suppress_native_toasts
        || blocked_sources_changed
    {
        let _ = app.emit("slate://settings-changed", &full);
    }
    if blocked_sources_changed {
        let _ = app.emit("slate://notification-sources-changed", &full.blocked_notification_sources);
    }
    if lang_changed {
        crate::system_app::refresh_tray_menu(&app, &next_effective_lang);
        let _ = app.emit("slate://language-changed", &next_effective_lang);
    }
    if monitor_changed {
        if let Some(main_win) = app.get_window("main") {
            if crate::media_audio::is_main_window_visible() {
                force_apply_borderless_bounds(&main_win, full.target_monitor.as_deref());
                schedule_borderless_settle(app.clone());
                let _ = app.emit("slate:layout-changed", ());
            }
        }
    }

    Ok(full)
}

#[tauri::command]
pub fn get_hidden_audio_apps(state: tauri::State<'_, SettingsState>) -> Vec<String> {
    state
        .0
        .lock()
        .map(|s| s.hidden_audio_apps.clone())
        .unwrap_or_default()
}

#[tauri::command]
pub fn hide_audio_app(
    app: tauri::AppHandle,
    state: tauri::State<'_, SettingsState>,
    app_key: String,
) -> Result<Vec<String>, String> {
    let key = normalize_hidden_audio_key(&app_key)
        .ok_or_else(|| "Пустое имя аудио-приложения".to_string())?;
    let mut updated = state
        .0
        .lock()
        .map_err(|_| "SettingsState lock poisoned".to_string())?
        .clone();
    if !updated
        .hidden_audio_apps
        .iter()
        .any(|existing| normalize_hidden_audio_key(existing).as_deref() == Some(key.as_str()))
    {
        updated.hidden_audio_apps.push(key);
        updated.hidden_audio_apps = normalize_hidden_audio_list(updated.hidden_audio_apps);
        save_settings_atomic(&app, &updated)?;
        if let Ok(mut guard) = state.0.lock() {
            guard.hidden_audio_apps = updated.hidden_audio_apps.clone();
        }
        let _ = app.emit("slate://audio-blacklist-changed", &updated.hidden_audio_apps);
    }
    Ok(updated.hidden_audio_apps)
}

#[tauri::command]
pub fn unhide_audio_app(
    app: tauri::AppHandle,
    state: tauri::State<'_, SettingsState>,
    app_key: String,
) -> Result<Vec<String>, String> {
    let Some(key) = normalize_hidden_audio_key(&app_key) else {
        return Ok(state
            .0
            .lock()
            .map(|s| s.hidden_audio_apps.clone())
            .unwrap_or_default());
    };
    let mut updated = state
        .0
        .lock()
        .map_err(|_| "SettingsState lock poisoned".to_string())?
        .clone();
    let prev_len = updated.hidden_audio_apps.len();
    updated
        .hidden_audio_apps
        .retain(|existing| normalize_hidden_audio_key(existing).as_deref() != Some(key.as_str()));
    if updated.hidden_audio_apps.len() != prev_len {
        save_settings_atomic(&app, &updated)?;
        if let Ok(mut guard) = state.0.lock() {
            guard.hidden_audio_apps = updated.hidden_audio_apps.clone();
        }
        let _ = app.emit("slate://audio-blacklist-changed", &updated.hidden_audio_apps);
    }
    Ok(updated.hidden_audio_apps)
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
            let raw_name = m.name().map(|s| s.as_str());
            MonitorInfo {
                name: friendly_monitor_name(raw_name, idx),
                index: idx + 1,
                device_name: short_monitor_device_name(raw_name),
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
        crate::system_app::hide_main_window_to_tray(&app);
    } else {
        tray_state.is_quitting.store(true, Ordering::SeqCst);
        crate::power_mem::resume_all_for_exit(&app);
        crate::system_app::cleanup_tray(&app);
        app.exit(0);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        friendly_monitor_name, normalize_hidden_audio_key, normalize_hidden_audio_list,
        normalize_language, normalize_settings, parse_toggle_shortcut, AppSettings,
    };

    #[test]
    fn defaults_and_partial_json_deserialize_safely() {
        let def = AppSettings::default();
        assert_eq!(def.schema_version, super::SETTINGS_SCHEMA_VERSION);
        assert!(!def.launch_at_startup);
        assert!(!def.start_minimized);
        assert!(def.close_to_tray);
        assert!(def.target_monitor.is_none());
        assert_eq!(def.toggle_hotkey, "Ctrl+Alt+S");
        assert!(def.minimize_on_game_launch);
        assert!(def.hidden_audio_apps.is_empty());
        assert_eq!(def.notification_sound_mode, "critical");
        assert!(def.startup_greeting_enabled);
        assert!(!def.onboarding_completed);
        assert!(def.last_seen_version.is_none());
        assert!(def.clipboard_auto_paste);

        let partial: AppSettings = serde_json::from_str(r#"{"launch_at_startup":true}"#).unwrap();
        assert!(partial.launch_at_startup);
        assert!(partial.close_to_tray);
        assert_eq!(partial.toggle_hotkey, "Ctrl+Alt+S");
        assert!(partial.minimize_on_game_launch);
        assert!(partial.hidden_audio_apps.is_empty());
        assert_eq!(partial.notification_sound_mode, "critical");
        assert!(partial.startup_greeting_enabled);
        assert!(!partial.onboarding_completed);
        assert!(partial.last_seen_version.is_none());
        assert!(partial.clipboard_auto_paste);

        let snake: AppSettings = serde_json::from_str(r#"{"clipboard_auto_paste":false}"#).unwrap();
        assert!(!snake.clipboard_auto_paste);
        let camel: AppSettings = serde_json::from_str(r#"{"clipboardAutoPaste":false}"#).unwrap();
        assert!(!camel.clipboard_auto_paste);

        assert!(def.island_notifications_enabled);
        assert!(def.island_suppress_native_toasts);
        assert!(def.blocked_notification_sources.is_empty());
        assert!(partial.island_notifications_enabled);
        assert!(partial.island_suppress_native_toasts);
        assert!(partial.blocked_notification_sources.is_empty());

        let mut notif_cfg: AppSettings = serde_json::from_str(
            r#"{"islandNotificationsEnabled":false,"islandSuppressNativeToasts":false,"blockedNotificationSources":[" Opera.exe ","opera","  Windows Security  "]}"#,
        )
        .unwrap();
        normalize_settings(&mut notif_cfg);
        assert!(!notif_cfg.island_notifications_enabled);
        assert!(!notif_cfg.island_suppress_native_toasts);
        assert_eq!(
            notif_cfg.blocked_notification_sources,
            vec!["opera".to_string(), "windows security".to_string()]
        );
    }

    #[test]
    fn deserializes_onboarding_and_last_seen_version_safely() {
        let old: AppSettings = serde_json::from_str(r#"{"close_to_tray":false}"#).unwrap();
        assert!(!old.onboarding_completed);
        assert_eq!(old.last_seen_version, None);

        let snake: AppSettings = serde_json::from_str(
            r#"{"onboarding_completed":true,"last_seen_version":"1.6.1"}"#,
        )
        .unwrap();
        assert!(snake.onboarding_completed);
        assert_eq!(snake.last_seen_version.as_deref(), Some("1.6.1"));

        let mut camel: AppSettings = serde_json::from_str(
            r#"{"onboardingCompleted":true,"lastSeenVersion":"   "}"#,
        )
        .unwrap();
        normalize_settings(&mut camel);
        assert!(camel.onboarding_completed);
        assert_eq!(camel.last_seen_version, None);
    }

    #[test]
    fn legacy_settings_json_without_schema_version_defaults_to_v1() {
        let legacy_json = r#"{"launch_at_startup":true,"close_to_tray":false,"language":"ru"}"#;
        let mut parsed: AppSettings = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(parsed.schema_version, super::SETTINGS_SCHEMA_VERSION);
        assert!(parsed.launch_at_startup);
        assert!(!parsed.close_to_tray);
        assert_eq!(parsed.language.as_deref(), Some("ru"));

        parsed.schema_version = 0;
        normalize_settings(&mut parsed);
        assert_eq!(parsed.schema_version, 1);

        let saved: serde_json::Value = serde_json::to_value(&parsed).unwrap();
        assert_eq!(saved["schema_version"], 1);
    }

    #[test]
    fn sound_mode_and_legacy_greeting_migration_work() {
        let mut s = AppSettings {
            notification_sound_mode: "LOUD".to_string(),
            ..AppSettings::default()
        };
        normalize_settings(&mut s);
        assert_eq!(s.notification_sound_mode, "critical");

        let mut all: AppSettings =
            serde_json::from_str(r#"{"notificationSoundMode":"all","startupGreetingEnabled":false}"#)
                .unwrap();
        normalize_settings(&mut all);
        assert_eq!(all.notification_sound_mode, "all");
        assert!(!all.startup_greeting_enabled);

        // Migrates from legacy file when key is absent in settings.json.
        let mut migrated = AppSettings::default();
        super::apply_legacy_greeting_if_missing(
            Some(r#"{"launch_at_startup":false}"#),
            &mut migrated,
            Some(r#"{"enabled":false}"#),
        );
        assert!(!migrated.startup_greeting_enabled);

        // Does NOT overwrite explicit value already saved in settings.json.
        let mut explicit = AppSettings {
            startup_greeting_enabled: true,
            ..AppSettings::default()
        };
        super::apply_legacy_greeting_if_missing(
            Some(r#"{"startup_greeting_enabled":true}"#),
            &mut explicit,
            Some(r#"{"enabled":false}"#),
        );
        assert!(explicit.startup_greeting_enabled);
    }

    #[test]
    fn normalizes_and_deduplicates_hidden_audio_apps() {
        assert_eq!(
            normalize_hidden_audio_key("NVContainer"),
            Some("nvcontainer".to_string())
        );
        assert_eq!(
            normalize_hidden_audio_key(r#" "C:\Program Files\MSI\LEDKeeper2.EXE" "#),
            Some("ledkeeper2".to_string())
        );
        assert_eq!(normalize_hidden_audio_key("   "), None);

        let cleaned = normalize_hidden_audio_list(vec![
            "NVContainer".into(),
            "nvcontainer.exe".into(),
            "  LEDKeeper2.EXE  ".into(),
            "".into(),
            r"C:\Temp\ledkeeper2.exe".into(),
        ]);
        assert_eq!(
            cleaned,
            vec!["nvcontainer".to_string(), "ledkeeper2".to_string()]
        );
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

    #[test]
    fn normalizes_supported_languages() {
        assert_eq!(normalize_language(Some("en")), Some("en".to_string()));
        assert_eq!(normalize_language(Some("UK")), Some("uk".to_string()));
        assert_eq!(normalize_language(Some(" ru ")), Some("ru".to_string()));
        assert_eq!(normalize_language(Some("")), None);
        assert_eq!(normalize_language(Some("auto")), None);
        assert_eq!(normalize_language(Some("de")), None);
        assert_eq!(normalize_language(None), None);
    }

    #[test]
    fn deserializes_language_field_safely() {
        let missing: AppSettings = serde_json::from_str(r#"{"launch_at_startup":true}"#).unwrap();
        assert_eq!(missing.language, None);

        let valid: AppSettings = serde_json::from_str(r#"{"language":"uk"}"#).unwrap();
        assert_eq!(valid.language, Some("uk".to_string()));

        let mut invalid: AppSettings = serde_json::from_str(r#"{"language":"fr"}"#).unwrap();
        normalize_settings(&mut invalid);
        assert_eq!(invalid.language, None);
    }

    #[test]
    fn normalizes_and_validates_shortcuts() {
        assert_eq!(
            super::normalize_shortcut_str(" ctrl + alt + s ").unwrap(),
            "Control+Alt+S"
        );
        assert_eq!(
            super::normalize_shortcut_str("Shift+Control+KeyK").unwrap(),
            "Control+Shift+K"
        );
        assert_eq!(
            super::normalize_shortcut_str("Alt+Space").unwrap(),
            "Alt+Space"
        );
        assert_eq!(
            super::normalize_shortcut_str("Ctrl+Digit5").unwrap(),
            "Control+5"
        );
        assert_eq!(
            super::normalize_shortcut_str("Alt+F10").unwrap(),
            "Alt+F10"
        );
        assert!(super::normalize_shortcut_str("").is_err());
        assert!(super::normalize_shortcut_str("S").is_err());
        assert!(super::normalize_shortcut_str("Control+Alt").is_err());
        assert!(super::normalize_shortcut_str("Ctrl+Escape").is_err());
        assert!(super::normalize_shortcut_str("Ctrl+Alt+UnknownKey").is_err());
    }

    #[test]
    fn deserializes_hotkeys_and_game_guard_from_legacy_json() {
        let legacy: AppSettings = serde_json::from_str(r#"{"launch_at_startup":true}"#).unwrap();
        assert_eq!(legacy.hotkeys.toggle_main, "Control+Alt+S");
        assert_eq!(legacy.hotkeys.toggle_island, "Alt+M");
        assert_eq!(legacy.hotkeys.quick_capture, "Alt+Space");
        assert_eq!(legacy.hotkeys.toggle_mic_mute, "Alt+Shift+M");
        assert_eq!(legacy.hotkeys.toggle_ai_panel, "Alt+Shift+A");
        assert_eq!(legacy.hotkeys.screen_ocr, "Alt+Shift+T");
        assert_eq!(legacy.hotkeys.screen_pin, "Alt+Shift+P");
        assert_eq!(legacy.hotkeys.color_picker, "Alt+Shift+C");
        assert_eq!(legacy.hotkeys.peek_window, "Alt+Q");
        assert!(legacy.pocket_window.is_none());
        assert!(legacy.disable_hotkeys_in_fullscreen_games);

        // Old settings.json containing removed clipboardHistory must deserialize cleanly.
        let mut with_legacy_clip: AppSettings = serde_json::from_str(
            r#"{"hotkeys":{"toggleMain":"ctrl+shift+s","toggleIsland":"alt+i","quickCapture":"ctrl+space","toggle_mic_mute":"ctrl+shift+m","screen_ocr":"alt+shift+o","clipboardHistory":"Control+Alt+V"},"disableHotkeysInFullscreenGames":false}"#,
        )
        .unwrap();
        normalize_settings(&mut with_legacy_clip);
        assert_eq!(with_legacy_clip.hotkeys.toggle_main, "Control+Shift+S");
        assert_eq!(with_legacy_clip.hotkeys.toggle_island, "Alt+I");
        assert_eq!(with_legacy_clip.hotkeys.quick_capture, "Control+Space");
        assert_eq!(with_legacy_clip.hotkeys.toggle_mic_mute, "Control+Shift+M");
        assert_eq!(with_legacy_clip.hotkeys.screen_ocr, "Alt+Shift+O");
        assert!(!with_legacy_clip.disable_hotkeys_in_fullscreen_games);
    }

    #[test]
    fn roundtrips_surface_shell_and_seed_without_fallback() {
        let mut my = AppSettings::default();
        my.surface_shell = "material-you".to_string();
        my.material_you_seed = Some("#3B82F6".to_string());
        let my_json = serde_json::to_string(&my).unwrap();
        let mut my_back: AppSettings = serde_json::from_str(&my_json).unwrap();
        normalize_settings(&mut my_back);
        assert_eq!(my_back.surface_shell, "material-you");
        assert_eq!(my_back.material_you_seed.as_deref(), Some("#3B82F6"));

        let mut paper = AppSettings::default();
        paper.surface_shell = "soft-paper".to_string();
        paper.material_you_seed = None;
        let paper_json = serde_json::to_string(&paper).unwrap();
        let mut paper_back: AppSettings = serde_json::from_str(&paper_json).unwrap();
        normalize_settings(&mut paper_back);
        assert_eq!(paper_back.surface_shell, "soft-paper");
        assert_eq!(paper_back.material_you_seed, None);

        let mut from_camel: AppSettings =
            serde_json::from_str(r##"{"surfaceShell":"material-you","materialYouSeed":"#14b8a6"}"##)
                .unwrap();
        normalize_settings(&mut from_camel);
        assert_eq!(from_camel.surface_shell, "material-you");
        assert_eq!(from_camel.material_you_seed.as_deref(), Some("#14B8A6"));
    }

    #[test]
    fn partial_update_preserves_surface_shell_and_seed() {
        let mut prev = AppSettings::default();
        prev.surface_shell = "soft-paper".to_string();
        prev.material_you_seed = Some("#14B8A6".to_string());

        let omitted = super::UpdateAppSettingsInput::default();
        let merged_omitted = super::merge_app_settings(&prev, omitted);
        assert_eq!(merged_omitted.surface_shell, "soft-paper");
        assert_eq!(merged_omitted.material_you_seed.as_deref(), Some("#14B8A6"));

        let mut empty_shell = super::UpdateAppSettingsInput::default();
        empty_shell.surface_shell = Some("   ".to_string());
        let merged_empty = super::merge_app_settings(&prev, empty_shell);
        assert_eq!(merged_empty.surface_shell, "soft-paper");
        assert_eq!(merged_empty.material_you_seed.as_deref(), Some("#14B8A6"));
    }

    #[test]
    fn auto_sleep_web_panels_defaults_false_and_preserves_on_partial_update() {
        let mut prev = AppSettings::default();
        assert!(!prev.auto_sleep_web_panels);
        prev.auto_sleep_web_panels = true;
        let omitted = super::UpdateAppSettingsInput::default();
        assert!(super::merge_app_settings(&prev, omitted).auto_sleep_web_panels);
        let mut off = super::UpdateAppSettingsInput::default();
        off.auto_sleep_web_panels = Some(false);
        assert!(!super::merge_app_settings(&prev, off).auto_sleep_web_panels);
    }

    #[test]
    fn quick_capture_pos_backward_compat_and_preserved_on_merge() {
        let legacy: AppSettings =
            serde_json::from_str(r#"{"launch_at_startup":false,"close_to_tray":true}"#)
                .expect("legacy AppSettings without quick_capture_pos");
        assert_eq!(legacy.quick_capture_pos, None);

        let with_pos: AppSettings =
            serde_json::from_str(r#"{"quickCapturePos":{"x":-400,"y":120}}"#)
                .expect("AppSettings with quickCapturePos");
        assert_eq!(
            with_pos.quick_capture_pos,
            Some(super::SavedWindowPos { x: -400, y: 120 })
        );

        let merged = super::merge_app_settings(&with_pos, super::UpdateAppSettingsInput::default());
        assert_eq!(merged.quick_capture_pos, with_pos.quick_capture_pos);
    }

    #[test]
    fn hotkeys_v22_custom_clear_and_surface_shell_preserved() {
        let mut legacy: AppSettings = serde_json::from_str(
            r##"{"surfaceShell":"material-you","materialYouSeed":"#3b82f6","hotkeys":{"toggleMain":"Control+Alt+S"}}"##,
        )
        .unwrap();
        normalize_settings(&mut legacy);
        assert_eq!(legacy.hotkeys.screen_pin, "Alt+Shift+P");
        assert_eq!(legacy.hotkeys.color_picker, "Alt+Shift+C");
        assert_eq!(legacy.surface_shell, "material-you");
        assert_eq!(legacy.material_you_seed.as_deref(), Some("#3B82F6"));

        legacy.hotkeys.color_picker = "Control+Alt+C".to_string();
        legacy.hotkeys.screen_pin = String::new();
        let raw = serde_json::to_string(&legacy).unwrap();
        let mut roundtrip: AppSettings = serde_json::from_str(&raw).unwrap();
        normalize_settings(&mut roundtrip);
        assert_eq!(roundtrip.hotkeys.color_picker, "Control+Alt+C");
        assert_eq!(roundtrip.hotkeys.screen_pin, "");
        assert_eq!(roundtrip.surface_shell, "material-you");
        assert_eq!(roundtrip.material_you_seed.as_deref(), Some("#3B82F6"));
    }

    #[test]
    fn default_hotkeys_are_all_unique() {
        let defs = super::HotkeySettings::default();
        let fields = [
            defs.toggle_main,
            defs.toggle_island,
            defs.quick_capture,
            defs.toggle_mic_mute,
            defs.toggle_ai_panel,
            defs.screen_ocr,
            defs.screen_translate,
            defs.screen_pin,
            defs.color_picker,
            defs.peek_window,
            defs.quick_clipboard,
        ];
        let mut set = std::collections::HashSet::new();
        for raw in fields {
            let norm = super::normalize_shortcut_str(&raw).expect("valid default hotkey");
            assert!(set.insert(norm), "duplicate default hotkey: {raw}");
        }
        assert_eq!(set.len(), 11);
    }

    #[test]
    fn deduplicates_conflicting_hotkeys_and_preserves_surface_shell() {
        let mut cfg: AppSettings = serde_json::from_str(
            r##"{"surfaceShell":"material-you","materialYouSeed":"#3b82f6","hotkeys":{"toggleMain":"alt+m","toggleIsland":"Alt+M","screenPin":"Alt+Shift+A"}}"##,
        )
        .unwrap();
        normalize_settings(&mut cfg);
        assert_eq!(cfg.surface_shell, "material-you");
        assert_eq!(cfg.material_you_seed.as_deref(), Some("#3B82F6"));
        assert_eq!(cfg.hotkeys.toggle_main, "Alt+M");
        assert_ne!(cfg.hotkeys.toggle_island, "Alt+M");
        assert_eq!(cfg.hotkeys.screen_pin, "Alt+Shift+A");
        assert_eq!(cfg.hotkeys.toggle_ai_panel, "");

        let mut seen = std::collections::HashSet::new();
        for val in [
            &cfg.hotkeys.toggle_main,
            &cfg.hotkeys.toggle_island,
            &cfg.hotkeys.quick_capture,
            &cfg.hotkeys.toggle_mic_mute,
            &cfg.hotkeys.toggle_ai_panel,
            &cfg.hotkeys.screen_ocr,
            &cfg.hotkeys.screen_pin,
            &cfg.hotkeys.color_picker,
            &cfg.hotkeys.peek_window,
        ] {
            if !val.is_empty() {
                assert!(seen.insert(val.clone()), "collision remained: {val}");
            }
        }
    }
}
