//! Event-driven Windows Notification Platform (`wpndatabase.db`) reader, reversible WNF DND
//! suppressor, and click-to-activate handler for Dynamic Island (0% idle CPU, zero new crates).
//! Opens `wpndatabase.db` strictly read-only per event via system `winsqlite3.dll` and closes immediately.

use crate::settings::{
    normalize_blocked_sources_list, normalize_notification_source_key, save_settings_atomic,
    AppSettings, SettingsState,
};
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

const DEDUP_WINDOW: Duration = Duration::from_millis(2500);
const MAX_STORED_TARGETS: usize = 30;
const MAX_TOAST_IMAGE_BYTES: u64 = 600 * 1024;
const MAX_ICON_IMAGE_BYTES: u64 = 300 * 1024;
const DND_RESTORE_FILE_NAME: &str = "slate_dnd_restore.json";
const MAX_TRACKED_LIVE_TOASTS: usize = 64;
const TRACKED_TOAST_TTL: Duration = Duration::from_secs(180);

static CAPTURE_ENABLED: AtomicBool = AtomicBool::new(true);
static SYS_NOTIF_SEQ: AtomicU64 = AtomicU64::new(1);
static LAST_SEEN_TOAST_ID: AtomicI64 = AtomicI64::new(0);
static DND_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemNotificationPayload {
    pub id: String,
    pub system_id: Option<i64>,
    pub source: String,
    pub source_key: String,
    pub title: String,
    pub body: String,
    pub icon_data_url: Option<String>,
    pub media_data_url: Option<String>,
    pub media_kind: Option<String>,
    pub timestamp_ms: u64,
}

#[derive(Clone, Debug)]
struct StoredNotificationTarget {
    primary_id: String,
    launch_args: String,
    source: String,
    is_test: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedToastXml {
    pub launch: String,
    pub header_title: Option<String>,
    pub title: String,
    pub body: String,
    pub logo_src: Option<String>,
    pub media_src: Option<String>,
}

#[derive(Default)]
pub struct NotificationDeduper {
    recent: HashMap<u64, Instant>,
}

impl NotificationDeduper {
    pub fn is_duplicate_and_record(
        &mut self,
        source_key: &str,
        title: &str,
        body: &str,
        now: Instant,
    ) -> bool {
        self.recent
            .retain(|_, ts| now.saturating_duration_since(*ts) < DEDUP_WINDOW);
        let mut hasher = DefaultHasher::new();
        source_key.trim().to_lowercase().hash(&mut hasher);
        title.trim().hash(&mut hasher);
        body.trim().hash(&mut hasher);
        let hash = hasher.finish();
        if let Some(prev) = self.recent.get(&hash) {
            if now.saturating_duration_since(*prev) < DEDUP_WINDOW {
                return true;
            }
        }
        self.recent.insert(hash, now);
        false
    }
}

#[derive(Default)]
pub struct NotificationHistoryState {
    seen_sources: Mutex<BTreeMap<String, String>>,
    deduper: Mutex<NotificationDeduper>,
    targets: Mutex<VecDeque<(String, StoredNotificationTarget)>>,
}

impl NotificationHistoryState {
    pub fn record_seen_source(&self, source_key: &str, display_name: &str) -> bool {
        let key = source_key.trim().to_lowercase();
        if key.is_empty() {
            return false;
        }
        let clean_name = display_name.trim();
        let Ok(mut map) = self.seen_sources.lock() else {
            return false;
        };
        if map.contains_key(&key) {
            false
        } else {
            map.insert(
                key,
                if clean_name.is_empty() {
                    display_name_from_key(source_key)
                } else {
                    clean_name.to_string()
                },
            );
            true
        }
    }

    fn seed_from_blocked(&self, blocked: &[String]) {
        for key in blocked {
            self.record_seen_source(key, &display_name_from_key(key));
        }
    }

    pub fn list_sources(&self, blocked: &[String]) -> Vec<String> {
        let mut merged: BTreeMap<String, String> = self
            .seen_sources
            .lock()
            .map(|m| m.clone())
            .unwrap_or_default();
        for key in blocked {
            if let Some(norm) = normalize_notification_source_key(key) {
                merged
                    .entry(norm.clone())
                    .or_insert_with(|| display_name_from_key(&norm));
            }
        }
        merged.into_values().collect()
    }

    fn is_duplicate_and_record(&self, source_key: &str, title: &str, body: &str) -> bool {
        self.deduper
            .lock()
            .map(|mut d| d.is_duplicate_and_record(source_key, title, body, Instant::now()))
            .unwrap_or(false)
    }

    fn store_target(&self, id: String, target: StoredNotificationTarget) {
        if let Ok(mut q) = self.targets.lock() {
            q.retain(|(existing_id, _)| existing_id != &id);
            while q.len() >= MAX_STORED_TARGETS {
                q.pop_front();
            }
            q.push_back((id, target));
        }
    }

    fn get_target(&self, id: &str) -> Option<StoredNotificationTarget> {
        self.targets
            .lock()
            .ok()?
            .iter()
            .rev()
            .find(|(k, _)| k == id)
            .map(|(_, v)| v.clone())
    }
}

pub fn set_capture_enabled_flag(enabled: bool) {
    let was_enabled = CAPTURE_ENABLED.swap(enabled, Ordering::SeqCst);
    if enabled && !was_enabled {
        #[cfg(windows)]
        {
            if let Some(db_path) = wpn_database_path() {
                if let Some(max_id) = winsqlite::query_max_toast_id(&db_path) {
                    LAST_SEEN_TOAST_ID.store(max_id, Ordering::SeqCst);
                }
            }
        }
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn wpn_notifications_dir() -> Option<PathBuf> {
    let base = std::env::var_os("LOCALAPPDATA")?;
    Some(
        PathBuf::from(base)
            .join("Microsoft")
            .join("Windows")
            .join("Notifications"),
    )
}

#[cfg(windows)]
fn wpn_database_path() -> Option<PathBuf> {
    Some(wpn_notifications_dir()?.join("wpndatabase.db"))
}

fn dnd_restore_file_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join(DND_RESTORE_FILE_NAME))
}

fn clear_dnd_restore_state(path: &Path) {
    let _ = fs::remove_file(path);
}

#[cfg(windows)]
mod wnf_dnd {
    use std::ffi::c_void;
    use std::sync::OnceLock;
    use windows::core::{s, w};
    use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct WnfStateName {
        data: [u32; 2],
    }

    const WNF_SHEL_QUIETHOURS_ACTIVE_PROFILE_CHANGED: WnfStateName = WnfStateName {
        data: [0xA3BF1C75, 0x0D83063E],
    };

    const WNF_SHEL_NOTIFICATIONS: WnfStateName = WnfStateName {
        data: [0xA3BC1035, 0x0D83063E],
    };

    type WnfUserCallback = unsafe extern "system" fn(
        WnfStateName,
        u32,
        *const c_void,
        *mut c_void,
        *const c_void,
        u32,
    ) -> i32;

    type FnRtlQueryWnfStateData = unsafe extern "system" fn(
        *mut u32,
        WnfStateName,
        WnfUserCallback,
        *mut c_void,
        *const c_void,
    ) -> i32;

    type FnRtlSubscribeWnfStateChangeNotification = unsafe extern "system" fn(
        *mut *mut c_void,
        WnfStateName,
        u32,
        WnfUserCallback,
        *mut c_void,
        *const c_void,
        u32,
        u32,
    ) -> i32;

    struct WnfApi {
        query: FnRtlQueryWnfStateData,
        subscribe: Option<FnRtlSubscribeWnfStateChangeNotification>,
    }

    unsafe impl Send for WnfApi {}
    unsafe impl Sync for WnfApi {}

    static WNF_API: OnceLock<Option<WnfApi>> = OnceLock::new();
    static NOTIF_CALLBACK: OnceLock<fn()> = OnceLock::new();
    static NOTIF_SUBSCRIPTION: OnceLock<usize> = OnceLock::new();

    fn api() -> Option<&'static WnfApi> {
        WNF_API
            .get_or_init(|| unsafe {
                let module = LoadLibraryW(w!("ntdll.dll")).ok()?;
                let q_sym = GetProcAddress(module, s!("RtlQueryWnfStateData"))?;
                let sub_sym = GetProcAddress(module, s!("RtlSubscribeWnfStateChangeNotification"));
                Some(WnfApi {
                    query: std::mem::transmute::<_, FnRtlQueryWnfStateData>(q_sym),
                    subscribe: sub_sym.map(|sym| {
                        std::mem::transmute::<_, FnRtlSubscribeWnfStateChangeNotification>(sym)
                    }),
                })
            })
            .as_ref()
    }

    unsafe extern "system" fn query_u32_callback(
        _state_name: WnfStateName,
        _change_stamp: u32,
        _type_id: *const c_void,
        context: *mut c_void,
        buffer: *const c_void,
        length: u32,
    ) -> i32 {
        if !context.is_null() && !buffer.is_null() && length >= 4 {
            let mut raw = [0u8; 4];
            unsafe {
                std::ptr::copy_nonoverlapping(buffer as *const u8, raw.as_mut_ptr(), 4);
                *(context as *mut u32) = u32::from_le_bytes(raw);
            }
        }
        0
    }

    unsafe extern "system" fn notif_change_callback(
        _state_name: WnfStateName,
        _change_stamp: u32,
        _type_id: *const c_void,
        _context: *mut c_void,
        _buffer: *const c_void,
        _length: u32,
    ) -> i32 {
        if let Some(cb) = NOTIF_CALLBACK.get() {
            cb();
        }
        0
    }

    pub fn query_profile() -> Option<u32> {
        let wnf = api()?;
        let mut stamp = 0u32;
        let mut value = 0u32;
        let status = unsafe {
            (wnf.query)(
                &mut stamp,
                WNF_SHEL_QUIETHOURS_ACTIVE_PROFILE_CHANGED,
                query_u32_callback,
                (&mut value as *mut u32) as *mut c_void,
                std::ptr::null(),
            )
        };
        if status >= 0 {
            Some(value)
        } else {
            None
        }
    }

    pub fn subscribe_notifications(on_change: fn()) -> bool {
        if NOTIF_SUBSCRIPTION.get().is_some() {
            return true;
        }
        let Some(sub_fn) = api().and_then(|a| a.subscribe) else {
            return false;
        };
        let _ = NOTIF_CALLBACK.set(on_change);
        let mut subscription: *mut c_void = std::ptr::null_mut();
        let status = unsafe {
            (sub_fn)(
                &mut subscription,
                WNF_SHEL_NOTIFICATIONS,
                0,
                notif_change_callback,
                std::ptr::null_mut(),
                std::ptr::null(),
                0,
                0,
            )
        };
        if status >= 0 {
            let _ = NOTIF_SUBSCRIPTION.set(subscription as usize);
            true
        } else {
            false
        }
    }
}

pub fn sync_windows_dnd_for_settings(app: &tauri::AppHandle, _settings: &AppSettings) {
    let Ok(_guard) = DND_LOCK.lock() else {
        return;
    };
    if let Ok(restore_path) = dnd_restore_file_path(app) {
        clear_dnd_restore_state(&restore_path);
    }
}

pub fn restore_windows_dnd_on_exit(app: &tauri::AppHandle) {
    let Ok(_guard) = DND_LOCK.lock() else {
        return;
    };
    if let Ok(restore_path) = dnd_restore_file_path(app) {
        clear_dnd_restore_state(&restore_path);
    }
}

fn display_name_from_key(key: &str) -> String {
    let clean = key.trim();
    if clean.is_empty() {
        return "Windows".to_string();
    }
    clean
        .split_whitespace()
        .map(|w| {
            let mut chars = w.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<String>>()
        .join(" ")
}

fn clean_known_display_name(raw: &str) -> String {
    let trimmed = raw.trim();
    let lower = trimmed.to_lowercase();
    if lower == "telegram desktop" || lower == "telegram.exe" {
        return "Telegram".to_string();
    }
    if lower == "google chrome" {
        return "Chrome".to_string();
    }
    if lower == "microsoft edge" {
        return "Edge".to_string();
    }
    if lower == "opera internet browser" {
        return "Opera".to_string();
    }
    trimmed.to_string()
}

pub fn resolve_source_display_name(
    display_name: Option<&str>,
    primary_id: Option<&str>,
    header_title: Option<&str>,
) -> String {
    if let Some(dn) = display_name.map(str::trim) {
        let low = dn.to_lowercase();
        let invalid = dn.is_empty()
            || low.starts_with("ms-resource:")
            || dn.starts_with('{')
            || dn.contains(r":\")
            || dn.starts_with(r"\\");
        if !invalid {
            return clean_known_display_name(dn);
        }
    }

    if let Some(pid) = primary_id.map(str::trim).filter(|s| !s.is_empty()) {
        let low = pid.to_lowercase();
        if low.contains("telegram") {
            return "Telegram".to_string();
        }
        if low.contains("operagx") || low.contains("opera gx") {
            return "Opera GX".to_string();
        }
        if low.contains("opera") {
            return "Opera".to_string();
        }
        if low.contains("discord") {
            return "Discord".to_string();
        }
        if low.contains("chrome") {
            return "Chrome".to_string();
        }
        if low.contains("msedge") || low.contains("microsoft.microsoftedge") {
            return "Edge".to_string();
        }
        if low.contains("firefox") {
            return "Firefox".to_string();
        }
        if low.contains("brave") {
            return "Brave".to_string();
        }
        if low.contains("vivaldi") {
            return "Vivaldi".to_string();
        }
        if low.contains("whatsapp") {
            return "WhatsApp".to_string();
        }
        if low.contains("viber") {
            return "Viber".to_string();
        }
        if low.contains("slack") {
            return "Slack".to_string();
        }
        if low.contains("msteams") || low.contains("microsoft.teams") {
            return "Teams".to_string();
        }
        if low.contains("steam") {
            return "Steam".to_string();
        }
        if low.contains("spotify") {
            return "Spotify".to_string();
        }
        if low.contains("visualstudiocode") || low.contains("vscode") {
            return "VS Code".to_string();
        }
        if low.contains("sechealthui") || low.contains("windowsdefender") {
            return "Windows Security".to_string();
        }
        if low.starts_with("windows.immersivecontrolpanel") || low.starts_with("windows.systemtoast") {
            return "Windows".to_string();
        }
        if pid.contains('\\') || pid.contains('/') || low.ends_with(".exe") {
            if let Some(stem) = Path::new(pid).file_stem().and_then(|s| s.to_str()) {
                let s = stem.trim();
                if !s.is_empty() {
                    return display_name_from_key(s);
                }
            }
        }
        // Clean UWP AUMID (`Publisher.AppName_hash!App`) -> `AppName`.
        let before_bang = pid.split('!').next().unwrap_or(pid);
        let before_hash = before_bang.split('_').next().unwrap_or(before_bang);
        let segment = before_hash.rsplit('.').next().unwrap_or(before_hash).trim();
        if !segment.is_empty() && !segment.eq_ignore_ascii_case("app") {
            return segment.to_string();
        }
    }

    if let Some(ht) = header_title.map(str::trim).filter(|s| !s.is_empty()) {
        return clean_known_display_name(ht);
    }
    "Windows".to_string()
}

fn is_self_slate_handler(primary_id: Option<&str>) -> bool {
    let Some(pid) = primary_id else {
        return false;
    };
    let low = pid.to_lowercase();
    low.contains("com.slate.app") || low.contains("slate.exe")
}

pub fn is_notification_source_blocked(source: &str, blocked: &[String]) -> bool {
    let Some(key) = normalize_notification_source_key(source) else {
        return false;
    };
    blocked.iter().any(|entry| {
        let Some(b) = normalize_notification_source_key(entry) else {
            return false;
        };
        if key == b {
            return true;
        }
        b.chars().count() >= 3 && (key.contains(&b) || b.contains(&key))
    })
}

fn has_ascii_word(haystack: &str, word: &str) -> bool {
    haystack
        .split(|c: char| !c.is_alphanumeric())
        .any(|tok| tok == word)
}

pub fn detect_media_kind(title: &str, body: &str, has_media_image: bool) -> Option<String> {
    let combined = format!("{title}\n{body}");
    let lower = combined.to_lowercase();

    let is_video = ['📹', '🎥', '🎬', '🎞'].iter().any(|c| combined.contains(*c))
        || lower.contains("видеосообщение")
        || lower.contains("кружочек")
        || lower.contains("video message")
        || lower.contains("видео")
        || lower.contains("відео")
        || has_ascii_word(&lower, "video")
        || has_ascii_word(&lower, "gif");
    if is_video {
        return Some("video".to_string());
    }

    let is_audio = ['🎤', '🎧', '🎵'].iter().any(|c| combined.contains(*c))
        || lower.contains("голосовое")
        || lower.contains("голосове")
        || lower.contains("voice message")
        || lower.contains("audio message")
        || lower.contains("аудиосообщение")
        || lower.contains("аудіоповідомлення");
    if is_audio {
        return Some("audio".to_string());
    }

    let is_photo = ['📷', '🖼', '📸'].iter().any(|c| combined.contains(*c))
        || lower.contains("фотография")
        || lower.contains("фотографія")
        || lower.contains("изображение")
        || lower.contains("зображення")
        || lower.contains("стикер")
        || lower.contains("стікер")
        || has_ascii_word(&lower, "фото")
        || has_ascii_word(&lower, "photo")
        || has_ascii_word(&lower, "sticker");
    if is_photo {
        return Some("photo".to_string());
    }

    let is_file = ['📎', '📄'].iter().any(|c| combined.contains(*c))
        || lower.contains("документ")
        || lower.contains("файл")
        || has_ascii_word(&lower, "document")
        || has_ascii_word(&lower, "attachment");
    if is_file {
        return Some("file".to_string());
    }

    if has_media_image {
        return Some("photo".to_string());
    }
    None
}

pub fn unescape_xml(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp_idx) = rest.find('&') {
        out.push_str(&rest[..amp_idx]);
        let after_amp = &rest[amp_idx + 1..];
        if let Some(semi_idx) = after_amp.find(';') {
            let entity = &after_amp[..semi_idx];
            let decoded = match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                    u32::from_str_radix(&entity[2..], 16)
                        .ok()
                        .and_then(char::from_u32)
                }
                _ if entity.starts_with('#') => entity[1..]
                    .parse::<u32>()
                    .ok()
                    .and_then(char::from_u32),
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
                rest = &after_amp[semi_idx + 1..];
                continue;
            }
        }
        out.push('&');
        rest = after_amp;
    }
    out.push_str(rest);
    out
}

fn find_tag_end(s: &str, from: usize) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut quote: Option<u8> = None;
    let mut i = from;
    while i < bytes.len() {
        let b = bytes[i];
        match quote {
            Some(q) if b == q => quote = None,
            None if b == b'"' || b == b'\'' => quote = Some(b),
            None if b == b'>' => return Some(i),
            _ => {}
        }
        i += 1;
    }
    None
}

fn extract_xml_attr(attrs: &str, attr_name: &str) -> Option<String> {
    let lower = attrs.to_ascii_lowercase();
    let target = attr_name.to_ascii_lowercase();
    let mut search_from = 0usize;

    while let Some(rel_idx) = lower[search_from..].find(&target) {
        let idx = search_from + rel_idx;
        let boundary_ok = idx == 0
            || attrs.as_bytes()[idx - 1].is_ascii_whitespace()
            || attrs.as_bytes()[idx - 1] == b'<';
        let after_name = idx + target.len();
        if boundary_ok && after_name < attrs.len() {
            let tail = attrs[after_name..].trim_start();
            if let Some(after_eq) = tail.strip_prefix('=') {
                let val_part = after_eq.trim_start();
                let quote = val_part.as_bytes().first().copied()?;
                if quote == b'"' || quote == b'\'' {
                    let inner = &val_part[1..];
                    let end = inner.find(quote as char)?;
                    return Some(unescape_xml(&inner[..end]));
                }
            }
        }
        search_from = after_name;
    }
    None
}

fn strip_tag_section(xml: &str, tag_name: &str) -> String {
    let open_pat = format!("<{tag_name}");
    let close_pat = format!("</{tag_name}>");
    let mut out = String::with_capacity(xml.len());
    let mut cur = xml;

    while let Some(start) = cur.find(&open_pat) {
        let next_ch = cur[start + open_pat.len()..].chars().next();
        if !matches!(next_ch, Some(' ' | '\t' | '\r' | '\n' | '>' | '/')) {
            out.push_str(&cur[..start + open_pat.len()]);
            cur = &cur[start + open_pat.len()..];
            continue;
        }
        out.push_str(&cur[..start]);
        let Some(tag_end) = find_tag_end(cur, start + open_pat.len()) else {
            return out;
        };
        if cur[..tag_end].trim_end().ends_with('/') {
            cur = &cur[tag_end + 1..];
            continue;
        }
        if let Some(close_rel) = cur[tag_end + 1..].find(&close_pat) {
            cur = &cur[tag_end + 1 + close_rel + close_pat.len()..];
        } else {
            return out;
        }
    }
    out.push_str(cur);
    out
}

fn find_open_tag_case_insensitive(xml: &str, tag_ascii_lower: &[u8]) -> Option<usize> {
    let bytes = xml.as_bytes();
    let pat_len = 1 + tag_ascii_lower.len();
    if bytes.len() < pat_len {
        return None;
    }
    let mut i = 0usize;
    while i + pat_len <= bytes.len() {
        if bytes[i] == b'<'
            && bytes[i + 1..i + pat_len].eq_ignore_ascii_case(tag_ascii_lower)
        {
            let next = bytes.get(i + pat_len).copied();
            if matches!(
                next,
                None | Some(b' ' | b'\t' | b'\r' | b'\n' | b'>' | b'/')
            ) {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

pub fn parse_toast_xml(xml: &str) -> Option<ParsedToastXml> {
    let trimmed = xml.trim();
    if trimmed.is_empty() {
        return None;
    }

    let mut launch = String::new();
    if let Some(toast_idx) = find_open_tag_case_insensitive(trimmed, b"toast") {
        if let Some(end) = find_tag_end(trimmed, toast_idx + 6) {
            if let Some(val) = extract_xml_attr(&trimmed[toast_idx + 6..end], "launch") {
                launch = val;
            }
        }
    }

    let cleaned = strip_tag_section(trimmed, "actions");

    let mut header_title = None;
    if let Some(hdr_idx) = cleaned.find("<header") {
        let next_ch = cleaned[hdr_idx + 7..].chars().next();
        if matches!(next_ch, Some(' ' | '\t' | '\r' | '\n' | '/' | '>')) {
            if let Some(end) = find_tag_end(&cleaned, hdr_idx + 7) {
                header_title = extract_xml_attr(&cleaned[hdr_idx + 7..end], "title")
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
            }
        }
    }

    let mut texts: Vec<String> = Vec::new();
    let mut rest = cleaned.as_str();
    while let Some(idx) = rest.find("<text") {
        let after = &rest[idx + 5..];
        let next_ch = after.chars().next();
        if !matches!(next_ch, Some(' ' | '\t' | '\r' | '\n' | '>' | '/')) {
            rest = after;
            continue;
        }
        let Some(tag_end) = find_tag_end(rest, idx + 5) else {
            break;
        };
        if rest[..tag_end].trim_end().ends_with('/') {
            rest = &rest[tag_end + 1..];
            continue;
        }
        let inner_start = tag_end + 1;
        let Some(close_rel) = rest[inner_start..].find("</text>") else {
            break;
        };
        let raw_text = &rest[inner_start..inner_start + close_rel];
        let decoded = unescape_xml(raw_text).replace("\r\n", "\n").replace('\r', "\n");
        let clean_text = decoded.trim().to_string();
        if !clean_text.is_empty() {
            texts.push(clean_text);
        }
        rest = &rest[inner_start + close_rel + 7..];
    }

    let mut logo_src: Option<String> = None;
    let mut media_src: Option<String> = None;
    let mut media_is_hero = false;
    let mut img_rest = cleaned.as_str();
    while let Some(idx) = img_rest.find("<image") {
        let after = &img_rest[idx + 6..];
        let next_ch = after.chars().next();
        if !matches!(next_ch, Some(' ' | '\t' | '\r' | '\n' | '>' | '/')) {
            img_rest = after;
            continue;
        }
        let Some(tag_end) = find_tag_end(img_rest, idx + 6) else {
            break;
        };
        let attrs = &img_rest[idx + 6..tag_end];
        if let Some(src) = extract_xml_attr(attrs, "src").map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
            let placement = extract_xml_attr(attrs, "placement")
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase();
            if placement == "applogooverride" {
                if logo_src.is_none() {
                    logo_src = Some(src);
                }
            } else if placement == "hero" {
                if !media_is_hero {
                    media_src = Some(src);
                    media_is_hero = true;
                }
            } else if media_src.is_none() {
                media_src = Some(src);
            }
        }
        img_rest = &img_rest[tag_end + 1..];
    }

    let title = texts.first().cloned().unwrap_or_default();
    let body = if texts.len() >= 2 {
        texts[1..].join("\n")
    } else {
        String::new()
    };

    if title.is_empty() && body.is_empty() && media_src.is_none() {
        return None;
    }

    Some(ParsedToastXml {
        launch,
        header_title,
        title,
        body,
        logo_src,
        media_src,
    })
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn sniff_image_mime(bytes: &[u8], path: &Path) -> &'static str {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return "image/png";
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return "image/jpeg";
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "image/webp";
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return "image/gif";
    }
    if bytes.starts_with(b"BM") {
        return "image/bmp";
    }
    if bytes.starts_with(&[0x00, 0x00, 0x01, 0x00]) {
        return "image/x-icon";
    }
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        _ => "image/png",
    }
}

fn load_local_image_data_url(raw_uri: &str, max_bytes: u64) -> Option<String> {
    let trimmed = raw_uri.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        return None;
    }
    let low = trimmed.to_ascii_lowercase();
    if low.starts_with("http://")
        || low.starts_with("https://")
        || low.starts_with("ms-appx:")
        || low.starts_with("ms-appdata:")
        || low.starts_with("ms-resource:")
    {
        return None;
    }
    let stripped = if let Some(rest) = trimmed.strip_prefix("file:///") {
        rest
    } else if let Some(rest) = trimmed.strip_prefix("FILE:///") {
        rest
    } else if let Some(rest) = trimmed.strip_prefix("file://localhost/") {
        rest
    } else {
        trimmed
    };
    let decoded = percent_decode_utf8(stripped).replace('/', r"\");
    if decoded.starts_with(r"\\") || decoded.contains('\0') {
        return None;
    }
    let path = Path::new(&decoded);
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return None;
    }
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > max_bytes {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    let mime = sniff_image_mime(&bytes, path);
    let b64 = crate::system_app::encode_base64(&bytes);
    Some(format!("data:{mime};base64,{b64}"))
}

fn encode_bgr24_bmp_data_url(width: u32, height: u32, bgr24: &[u8]) -> Option<String> {
    if width == 0 || height == 0 || width > 512 || height > 512 {
        return None;
    }
    let expected = (width as usize) * (height as usize) * 3;
    if bgr24.len() < expected {
        return None;
    }
    let row_bytes = (width as usize) * 3;
    let stride = (row_bytes + 3) & !3;
    let pixel_data_size = stride * (height as usize);
    let file_size = 54 + pixel_data_size;

    let mut bmp = Vec::with_capacity(file_size);
    bmp.extend_from_slice(b"BM");
    bmp.extend_from_slice(&(file_size as u32).to_le_bytes());
    bmp.extend_from_slice(&0u16.to_le_bytes());
    bmp.extend_from_slice(&0u16.to_le_bytes());
    bmp.extend_from_slice(&54u32.to_le_bytes());
    bmp.extend_from_slice(&40u32.to_le_bytes());
    bmp.extend_from_slice(&(width as i32).to_le_bytes());
    bmp.extend_from_slice(&(-(height as i32)).to_le_bytes());
    bmp.extend_from_slice(&1u16.to_le_bytes());
    bmp.extend_from_slice(&24u16.to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());
    bmp.extend_from_slice(&(pixel_data_size as u32).to_le_bytes());
    bmp.extend_from_slice(&0i32.to_le_bytes());
    bmp.extend_from_slice(&0i32.to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());

    let pad = stride - row_bytes;
    for y in 0..(height as usize) {
        let start = y * row_bytes;
        bmp.extend_from_slice(&bgr24[start..start + row_bytes]);
        for _ in 0..pad {
            bmp.push(0);
        }
    }
    Some(format!(
        "data:image/bmp;base64,{}",
        crate::system_app::encode_base64(&bmp)
    ))
}

fn build_test_media_preview() -> Option<String> {
    let w = 128u32;
    let h = 80u32;
    let mut bgr = Vec::with_capacity((w * h * 3) as usize);
    for y in 0..h {
        for x in 0..w {
            let fx = x as f32 / w as f32;
            let fy = y as f32 / h as f32;
            let r = (24.0 + fx * 66.0 + fy * 32.0).clamp(0.0, 255.0) as u8;
            let g = (38.0 + fx * 80.0 + (1.0 - fy) * 58.0).clamp(0.0, 255.0) as u8;
            let b = (92.0 + fx * 110.0 + (1.0 - fy) * 44.0).clamp(0.0, 255.0) as u8;
            bgr.extend_from_slice(&[b, g, r]);
        }
    }
    encode_bgr24_bmp_data_url(w, h, &bgr)
}

#[derive(Clone, Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ForegroundWindowInfo {
    pub process_name: String,
    pub window_title: String,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemovedNotificationsPayload {
    pub ids: Vec<String>,
    pub system_ids: Vec<i64>,
    pub clear_all: bool,
}

fn extract_exe_basename(path: &str) -> String {
    let trimmed = path.trim().trim_matches('"');
    if trimmed.is_empty() {
        return String::new();
    }
    trimmed
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(trimmed)
        .trim()
        .to_string()
}

#[cfg(any(windows, test))]
fn prune_tracked_live_toasts(tracked: &mut HashMap<i64, (String, Instant)>, now: Instant) {
    tracked.retain(|_, (_, seen_at)| now.saturating_duration_since(*seen_at) <= TRACKED_TOAST_TTL);
    while tracked.len() > MAX_TRACKED_LIVE_TOASTS {
        let oldest_key = tracked
            .iter()
            .min_by_key(|(_, (_, seen_at))| *seen_at)
            .map(|(k, _)| *k);
        if let Some(k) = oldest_key {
            tracked.remove(&k);
        } else {
            break;
        }
    }
}

#[cfg(any(windows, test))]
fn diff_removed_notifications(
    tracked: &mut HashMap<i64, (String, Instant)>,
    present_ids: &HashSet<i64>,
) -> Option<RemovedNotificationsPayload> {
    if tracked.is_empty() {
        return None;
    }
    let mut removed_keys = Vec::new();
    let mut ids = Vec::new();
    let mut system_ids = Vec::new();
    for (&wpn_id, (slate_id, _)) in tracked.iter() {
        if !present_ids.contains(&wpn_id) {
            removed_keys.push(wpn_id);
            ids.push(slate_id.clone());
            system_ids.push(wpn_id);
        }
    }
    if removed_keys.is_empty() {
        return None;
    }
    for key in removed_keys {
        tracked.remove(&key);
    }
    system_ids.sort_unstable();
    ids.sort();
    Some(RemovedNotificationsPayload {
        ids,
        system_ids,
        clear_all: present_ids.is_empty(),
    })
}

#[cfg(windows)]
fn query_foreground_window_info() -> ForegroundWindowInfo {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId,
    };

    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            return ForegroundWindowInfo::default();
        }

        let title_len = GetWindowTextLengthW(hwnd);
        let window_title = if title_len > 0 {
            let cap = (title_len as usize).saturating_add(1).min(1024);
            let mut title_buf = vec![0u16; cap];
            let read = GetWindowTextW(hwnd, &mut title_buf);
            if read > 0 {
                let n = (read as usize).min(title_buf.len());
                String::from_utf16_lossy(&title_buf[..n]).trim().to_string()
            } else {
                String::new()
            }
        } else {
            String::new()
        };

        let mut pid: u32 = 0;
        let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
        let mut process_name = String::new();
        if pid != 0 {
            if let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
                if !handle.is_invalid() {
                    let mut path_buf = [0u16; 1024];
                    let mut path_len = path_buf.len() as u32;
                    if QueryFullProcessImageNameW(
                        handle,
                        PROCESS_NAME_WIN32,
                        PWSTR(path_buf.as_mut_ptr()),
                        &mut path_len,
                    )
                    .is_ok()
                        && path_len > 0
                    {
                        let n = (path_len as usize).min(path_buf.len());
                        let full = String::from_utf16_lossy(&path_buf[..n]);
                        process_name = extract_exe_basename(&full);
                    }
                    let _ = CloseHandle(handle);
                }
            }
        }

        ForegroundWindowInfo {
            process_name,
            window_title,
        }
    }
}

#[tauri::command]
pub fn get_foreground_window_info() -> ForegroundWindowInfo {
    #[cfg(windows)]
    {
        query_foreground_window_info()
    }
    #[cfg(not(windows))]
    {
        ForegroundWindowInfo::default()
    }
}

#[cfg(windows)]
mod winsqlite {
    use std::collections::HashSet;
    use std::ffi::{c_char, c_void, CString};
    use std::path::Path;
    use std::sync::OnceLock;
    use std::time::Duration;
    use windows::core::{s, w};
    use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};

    const SQLITE_OK: i32 = 0;
    const SQLITE_BUSY: i32 = 5;
    const SQLITE_LOCKED: i32 = 6;
    const SQLITE_ROW: i32 = 100;
    const SQLITE_OPEN_READONLY: i32 = 0x0000_0001;

    type FnOpenV2 = unsafe extern "system" fn(*const c_char, *mut *mut c_void, i32, *const c_char) -> i32;
    type FnClose = unsafe extern "system" fn(*mut c_void) -> i32;
    type FnBusyTimeout = unsafe extern "system" fn(*mut c_void, i32) -> i32;
    type FnPrepareV2 =
        unsafe extern "system" fn(*mut c_void, *const c_char, i32, *mut *mut c_void, *mut *const c_char) -> i32;
    type FnBindInt64 = unsafe extern "system" fn(*mut c_void, i32, i64) -> i32;
    type FnStep = unsafe extern "system" fn(*mut c_void) -> i32;
    type FnColumnInt64 = unsafe extern "system" fn(*mut c_void, i32) -> i64;
    type FnColumnText = unsafe extern "system" fn(*mut c_void, i32) -> *const u8;
    type FnColumnBlob = unsafe extern "system" fn(*mut c_void, i32) -> *const c_void;
    type FnColumnBytes = unsafe extern "system" fn(*mut c_void, i32) -> i32;
    type FnFinalize = unsafe extern "system" fn(*mut c_void) -> i32;

    struct WinSqliteApi {
        open_v2: FnOpenV2,
        close: FnClose,
        busy_timeout: FnBusyTimeout,
        prepare_v2: FnPrepareV2,
        bind_int64: FnBindInt64,
        step: FnStep,
        column_int64: FnColumnInt64,
        column_text: FnColumnText,
        column_blob: FnColumnBlob,
        column_bytes: FnColumnBytes,
        finalize: FnFinalize,
    }

    unsafe impl Send for WinSqliteApi {}
    unsafe impl Sync for WinSqliteApi {}

    static API: OnceLock<Option<WinSqliteApi>> = OnceLock::new();

    fn api() -> Option<&'static WinSqliteApi> {
        API.get_or_init(|| unsafe {
            let module = LoadLibraryW(w!("winsqlite3.dll")).ok()?;
            let open_v2 = GetProcAddress(module, s!("sqlite3_open_v2"))?;
            let close = GetProcAddress(module, s!("sqlite3_close_v2"))
                .or_else(|| GetProcAddress(module, s!("sqlite3_close")))?;
            let busy_timeout = GetProcAddress(module, s!("sqlite3_busy_timeout"))?;
            let prepare_v2 = GetProcAddress(module, s!("sqlite3_prepare_v2"))?;
            let bind_int64 = GetProcAddress(module, s!("sqlite3_bind_int64"))?;
            let step = GetProcAddress(module, s!("sqlite3_step"))?;
            let column_int64 = GetProcAddress(module, s!("sqlite3_column_int64"))?;
            let column_text = GetProcAddress(module, s!("sqlite3_column_text"))?;
            let column_blob = GetProcAddress(module, s!("sqlite3_column_blob"))?;
            let column_bytes = GetProcAddress(module, s!("sqlite3_column_bytes"))?;
            let finalize = GetProcAddress(module, s!("sqlite3_finalize"))?;
            Some(WinSqliteApi {
                open_v2: std::mem::transmute::<_, FnOpenV2>(open_v2),
                close: std::mem::transmute::<_, FnClose>(close),
                busy_timeout: std::mem::transmute::<_, FnBusyTimeout>(busy_timeout),
                prepare_v2: std::mem::transmute::<_, FnPrepareV2>(prepare_v2),
                bind_int64: std::mem::transmute::<_, FnBindInt64>(bind_int64),
                step: std::mem::transmute::<_, FnStep>(step),
                column_int64: std::mem::transmute::<_, FnColumnInt64>(column_int64),
                column_text: std::mem::transmute::<_, FnColumnText>(column_text),
                column_blob: std::mem::transmute::<_, FnColumnBlob>(column_blob),
                column_bytes: std::mem::transmute::<_, FnColumnBytes>(column_bytes),
                finalize: std::mem::transmute::<_, FnFinalize>(finalize),
            })
        })
        .as_ref()
    }

    struct DbConn {
        api: &'static WinSqliteApi,
        raw: *mut c_void,
    }

    impl DbConn {
        fn open_readonly(db_path: &Path) -> Result<Self, i32> {
            let api = api().ok_or(-1)?;
            let path_c = CString::new(db_path.to_string_lossy().as_bytes()).map_err(|_| -2)?;
            let mut raw: *mut c_void = std::ptr::null_mut();
            let rc = unsafe { (api.open_v2)(path_c.as_ptr(), &mut raw, SQLITE_OPEN_READONLY, std::ptr::null()) };
            if rc != SQLITE_OK || raw.is_null() {
                if !raw.is_null() {
                    unsafe { (api.close)(raw) };
                }
                return Err(rc);
            }
            unsafe { (api.busy_timeout)(raw, 300) };
            Ok(Self { api, raw })
        }

        fn prepare(&self, sql: &str) -> Result<Stmt<'_>, i32> {
            let sql_c = CString::new(sql).map_err(|_| -2)?;
            let mut stmt_raw: *mut c_void = std::ptr::null_mut();
            let rc = unsafe {
                (self.api.prepare_v2)(
                    self.raw,
                    sql_c.as_ptr(),
                    sql.len() as i32,
                    &mut stmt_raw,
                    std::ptr::null_mut(),
                )
            };
            if rc != SQLITE_OK || stmt_raw.is_null() {
                if !stmt_raw.is_null() {
                    unsafe { (self.api.finalize)(stmt_raw) };
                }
                return Err(rc);
            }
            Ok(Stmt {
                api: self.api,
                raw: stmt_raw,
                _conn: self,
            })
        }
    }

    impl Drop for DbConn {
        fn drop(&mut self) {
            unsafe { (self.api.close)(self.raw) };
        }
    }

    struct Stmt<'a> {
        api: &'static WinSqliteApi,
        raw: *mut c_void,
        _conn: &'a DbConn,
    }

    impl<'a> Stmt<'a> {
        fn bind_int64(&self, idx: i32, val: i64) {
            unsafe { (self.api.bind_int64)(self.raw, idx, val) };
        }

        fn step(&self) -> i32 {
            unsafe { (self.api.step)(self.raw) }
        }

        fn col_i64(&self, col: i32) -> i64 {
            unsafe { (self.api.column_int64)(self.raw, col) }
        }

        fn col_string(&self, col: i32) -> Option<String> {
            let ptr = unsafe { (self.api.column_text)(self.raw, col) };
            let len = unsafe { (self.api.column_bytes)(self.raw, col) };
            if ptr.is_null() || len <= 0 {
                return None;
            }
            let slice = unsafe { std::slice::from_raw_parts(ptr, len as usize) };
            Some(String::from_utf8_lossy(slice).into_owned())
        }

        fn col_payload_utf8(&self, col: i32) -> Option<String> {
            let ptr = unsafe { (self.api.column_blob)(self.raw, col) };
            let len = unsafe { (self.api.column_bytes)(self.raw, col) };
            if ptr.is_null() || len <= 0 {
                return self.col_string(col);
            }
            let slice = unsafe { std::slice::from_raw_parts(ptr as *const u8, len as usize) };
            Some(String::from_utf8_lossy(slice).into_owned())
        }
    }

    impl<'a> Drop for Stmt<'a> {
        fn drop(&mut self) {
            unsafe { (self.api.finalize)(self.raw) };
        }
    }

    #[derive(Clone, Debug)]
    pub struct RawWpnRow {
        pub id: i64,
        pub payload_xml: String,
        pub primary_id: Option<String>,
        pub display_name: Option<String>,
        pub icon_uri: Option<String>,
    }

    pub fn query_max_toast_id(db_path: &Path) -> Option<i64> {
        let conn = DbConn::open_readonly(db_path).ok()?;
        let stmt = conn
            .prepare("SELECT COALESCE(MAX(Id), 0) FROM Notification WHERE Type = 'toast'")
            .ok()?;
        if stmt.step() == SQLITE_ROW {
            Some(stmt.col_i64(0))
        } else {
            None
        }
    }

    pub fn query_recent_sources(db_path: &Path) -> Vec<(String, Option<String>)> {
        let Ok(conn) = DbConn::open_readonly(db_path) else {
            return Vec::new();
        };
        let sql_full = "SELECT DISTINCT nh.PrimaryId, (SELECT ha.AssetValue FROM HandlerAssets ha WHERE ha.HandlerId = nh.RecordId AND ha.AssetKey = 'DisplayName' LIMIT 1) FROM Notification n JOIN NotificationHandler nh ON n.HandlerId = nh.RecordId WHERE n.Type = 'toast' ORDER BY n.Id DESC LIMIT 25";
        let sql_fallback = "SELECT DISTINCT nh.PrimaryId FROM Notification n JOIN NotificationHandler nh ON n.HandlerId = nh.RecordId WHERE n.Type = 'toast' ORDER BY n.Id DESC LIMIT 25";

        let mut out = Vec::new();
        if let Ok(stmt) = conn.prepare(sql_full) {
            while stmt.step() == SQLITE_ROW {
                if let Some(pid) = stmt.col_string(0) {
                    out.push((pid, stmt.col_string(1)));
                }
            }
        } else if let Ok(stmt) = conn.prepare(sql_fallback) {
            while stmt.step() == SQLITE_ROW {
                if let Some(pid) = stmt.col_string(0) {
                    out.push((pid, None));
                }
            }
        }
        out
    }

    fn query_toasts_once(db_path: &Path, last_id: i64) -> Result<Vec<RawWpnRow>, i32> {
        let conn = DbConn::open_readonly(db_path)?;
        let sql_full = "SELECT n.Id, n.Payload, n.ArrivalTime, nh.PrimaryId, \
            (SELECT ha.AssetValue FROM HandlerAssets ha WHERE ha.HandlerId = nh.RecordId AND ha.AssetKey = 'DisplayName' LIMIT 1) AS DisplayName, \
            (SELECT ha.AssetValue FROM HandlerAssets ha WHERE ha.HandlerId = nh.RecordId AND ha.AssetKey = 'IconUri' LIMIT 1) AS IconUri \
            FROM Notification n \
            LEFT JOIN NotificationHandler nh ON n.HandlerId = nh.RecordId \
            WHERE n.Id > ?1 AND n.Type = 'toast' \
            ORDER BY n.Id ASC \
            LIMIT 15";
        let sql_fallback = "SELECT n.Id, n.Payload, n.ArrivalTime, nh.PrimaryId \
            FROM Notification n \
            LEFT JOIN NotificationHandler nh ON n.HandlerId = nh.RecordId \
            WHERE n.Id > ?1 AND n.Type = 'toast' \
            ORDER BY n.Id ASC \
            LIMIT 15";

        let (stmt, has_assets) = match conn.prepare(sql_full) {
            Ok(s) => (s, true),
            Err(SQLITE_BUSY | SQLITE_LOCKED) => return Err(SQLITE_BUSY),
            Err(_) => (conn.prepare(sql_fallback)?, false),
        };
        stmt.bind_int64(1, last_id);

        let mut rows = Vec::new();
        loop {
            let rc = stmt.step();
            if rc == SQLITE_ROW {
                let id = stmt.col_i64(0);
                let payload_xml = stmt.col_payload_utf8(1).unwrap_or_default();
                let primary_id = stmt.col_string(3);
                let (display_name, icon_uri) = if has_assets {
                    (stmt.col_string(4), stmt.col_string(5))
                } else {
                    (None, None)
                };
                rows.push(RawWpnRow {
                    id,
                    payload_xml,
                    primary_id,
                    display_name,
                    icon_uri,
                });
            } else if rc == SQLITE_BUSY || rc == SQLITE_LOCKED {
                return Err(rc);
            } else {
                break;
            }
        }
        Ok(rows)
    }

    pub fn query_toasts_since(db_path: &Path, last_id: i64) -> Vec<RawWpnRow> {
        match query_toasts_once(db_path, last_id) {
            Ok(rows) => rows,
            Err(SQLITE_BUSY | SQLITE_LOCKED) => {
                std::thread::sleep(Duration::from_millis(50));
                query_toasts_once(db_path, last_id).unwrap_or_default()
            }
            Err(_) => Vec::new(),
        }
    }

    fn query_present_toast_ids_once(db_path: &Path) -> Result<HashSet<i64>, i32> {
        let conn = DbConn::open_readonly(db_path)?;
        let stmt = conn.prepare("SELECT Id FROM Notification WHERE Type = 'toast'")?;
        let mut ids = HashSet::new();
        loop {
            let rc = stmt.step();
            if rc == SQLITE_ROW {
                ids.insert(stmt.col_i64(0));
            } else if rc == SQLITE_BUSY || rc == SQLITE_LOCKED {
                return Err(rc);
            } else {
                break;
            }
        }
        Ok(ids)
    }

    pub fn query_present_toast_ids(db_path: &Path) -> Option<HashSet<i64>> {
        match query_present_toast_ids_once(db_path) {
            Ok(ids) => Some(ids),
            Err(SQLITE_BUSY | SQLITE_LOCKED) => {
                std::thread::sleep(Duration::from_millis(50));
                query_present_toast_ids_once(db_path).ok()
            }
            Err(_) => None,
        }
    }
}

#[cfg(windows)]
mod win_watcher {
    use super::{
        detect_media_kind, diff_removed_notifications, is_notification_source_blocked,
        is_self_slate_handler, load_local_image_data_url, now_epoch_ms, parse_toast_xml,
        prune_tracked_live_toasts, resolve_source_display_name, winsqlite, wnf_dnd,
        wpn_database_path, wpn_notifications_dir, NotificationHistoryState,
        StoredNotificationTarget, SystemNotificationPayload, CAPTURE_ENABLED, LAST_SEEN_TOAST_ID,
        MAX_ICON_IMAGE_BYTES, MAX_TOAST_IMAGE_BYTES, SYS_NOTIF_SEQ,
    };
    use crate::settings::{normalize_notification_source_key, SettingsState};
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::io::Read;
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::Ordering;
    use std::sync::{Condvar, Mutex, OnceLock};
    use std::time::{Duration, Instant};
    use tauri::{Emitter, Manager};
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, ReadDirectoryChangesW, FILE_FLAG_BACKUP_SEMANTICS, FILE_LIST_DIRECTORY,
        FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE, FILE_NOTIFY_CHANGE_SIZE,
        FILE_NOTIFY_INFORMATION, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        OPEN_EXISTING,
    };

    static WATCHER_STARTED: OnceLock<()> = OnceLock::new();
    static WAKE_SIGNAL: OnceLock<(Mutex<bool>, Condvar)> = OnceLock::new();

    fn wake_signal() -> &'static (Mutex<bool>, Condvar) {
        WAKE_SIGNAL.get_or_init(|| (Mutex::new(false), Condvar::new()))
    }

    fn trigger_wake() {
        let (lock, cvar) = wake_signal();
        if let Ok(mut pending) = lock.lock() {
            *pending = true;
            cvar.notify_one();
        }
    }

    pub(super) fn read_db_fingerprint(db_path: &Path) -> ([u8; 48], u64) {
        let mut shm_os = db_path.as_os_str().to_os_string();
        shm_os.push("-shm");
        let shm_path = PathBuf::from(shm_os);

        let mut wal_os = db_path.as_os_str().to_os_string();
        wal_os.push("-wal");
        let wal_path = PathBuf::from(wal_os);

        let mut header = [0u8; 48];
        if let Ok(mut file) = std::fs::File::open(&shm_path) {
            let mut total = 0usize;
            while total < header.len() {
                match file.read(&mut header[total..]) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => total += n,
                }
            }
        }
        let wal_len = std::fs::metadata(&wal_path).map(|m| m.len()).unwrap_or(0);
        (header, wal_len)
    }

    fn spawn_dir_watcher(dir: PathBuf) {
        std::thread::Builder::new()
            .name("slate-wpn-dir-watcher".to_string())
            .spawn(move || {
                let dir_w: Vec<u16> = dir
                    .as_os_str()
                    .encode_wide()
                    .chain(std::iter::once(0))
                    .collect();
                let handle = unsafe {
                    CreateFileW(
                        PCWSTR(dir_w.as_ptr()),
                        FILE_LIST_DIRECTORY.0,
                        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                        None,
                        OPEN_EXISTING,
                        FILE_FLAG_BACKUP_SEMANTICS,
                        None,
                    )
                };
                let Ok(dir_handle) = handle else {
                    return;
                };

                let mut aligned_buf = [0u32; 1024];
                let byte_buf_len = (aligned_buf.len() * std::mem::size_of::<u32>()) as u32;
                let filter = FILE_NOTIFY_CHANGE_LAST_WRITE
                    | FILE_NOTIFY_CHANGE_SIZE
                    | FILE_NOTIFY_CHANGE_FILE_NAME;

                loop {
                    let mut bytes_returned = 0u32;
                    let ok = unsafe {
                        ReadDirectoryChangesW(
                            dir_handle,
                            aligned_buf.as_mut_ptr() as *mut c_void,
                            byte_buf_len,
                            false,
                            filter,
                            Some(&mut bytes_returned),
                            None,
                            None,
                        )
                        .is_ok()
                    };
                    if !ok {
                        break;
                    }
                    let raw_bytes = unsafe {
                        std::slice::from_raw_parts(
                            aligned_buf.as_ptr() as *const u8,
                            byte_buf_len as usize,
                        )
                    };
                    if notify_buffer_mentions_wpndb(raw_bytes, bytes_returned) {
                        trigger_wake();
                    }
                }

                unsafe {
                    let _ = CloseHandle(dir_handle);
                }
            })
            .ok();
    }

    fn notify_buffer_mentions_wpndb(buf: &[u8], bytes_returned: u32) -> bool {
        if bytes_returned == 0 {
            return true;
        }
        let max_len = (bytes_returned as usize).min(buf.len());
        let mut offset = 0usize;
        while offset + std::mem::size_of::<FILE_NOTIFY_INFORMATION>() <= max_len {
            let info = unsafe { &*(buf.as_ptr().add(offset) as *const FILE_NOTIFY_INFORMATION) };
            let name_bytes = info.FileNameLength as usize;
            let name_start = offset + 12;
            if name_bytes > 0 && name_start + name_bytes <= max_len {
                let u16_len = name_bytes / 2;
                let units = unsafe {
                    std::slice::from_raw_parts(buf.as_ptr().add(name_start) as *const u16, u16_len)
                };
                let fname = String::from_utf16_lossy(units).to_ascii_lowercase();
                if fname.contains("wpndatabase") {
                    return true;
                }
            }
            if info.NextEntryOffset == 0 {
                break;
            }
            offset += info.NextEntryOffset as usize;
        }
        false
    }

    fn handle_new_rows(
        app: &tauri::AppHandle,
        db_path: &std::path::Path,
        tracked_live_toasts: &mut HashMap<i64, (String, Instant)>,
    ) {
        let prev_id = LAST_SEEN_TOAST_ID.load(Ordering::SeqCst);
        let rows = winsqlite::query_toasts_since(db_path, prev_id);
        if rows.is_empty() {
            return;
        }

        let mut max_id = prev_id;
        for row in &rows {
            if row.id > max_id {
                max_id = row.id;
            }
        }
        LAST_SEEN_TOAST_ID.store(max_id, Ordering::SeqCst);

        let (enabled, _, blocked_list) = app
            .try_state::<SettingsState>()
            .map(|s| s.notification_capture_config())
            .unwrap_or_else(|| (true, true, Vec::new()));
        if !enabled {
            return;
        }

        for row in rows {
            if is_self_slate_handler(row.primary_id.as_deref()) {
                continue;
            }
            let Some(parsed) = parse_toast_xml(&row.payload_xml) else {
                continue;
            };
            let source = resolve_source_display_name(
                row.display_name.as_deref(),
                row.primary_id.as_deref(),
                parsed.header_title.as_deref(),
            );
            let source_key = normalize_notification_source_key(&source)
                .unwrap_or_else(|| "windows".to_string());

            if let Some(history) = app.try_state::<NotificationHistoryState>() {
                if history.record_seen_source(&source_key, &source) {
                    let _ = app.emit("slate://notification-sources-changed", &source_key);
                }
            }

            if is_notification_source_blocked(&source_key, &blocked_list) {
                continue;
            }

            if let Some(history) = app.try_state::<NotificationHistoryState>() {
                if history.is_duplicate_and_record(&source_key, &parsed.title, &parsed.body) {
                    continue;
                }
            }

            let icon_data_url = parsed
                .logo_src
                .as_deref()
                .and_then(|u| load_local_image_data_url(u, MAX_TOAST_IMAGE_BYTES))
                .or_else(|| {
                    row.icon_uri
                        .as_deref()
                        .and_then(|u| load_local_image_data_url(u, MAX_ICON_IMAGE_BYTES))
                });
            let media_data_url = parsed
                .media_src
                .as_deref()
                .and_then(|u| load_local_image_data_url(u, MAX_TOAST_IMAGE_BYTES));
            let media_kind =
                detect_media_kind(&parsed.title, &parsed.body, media_data_url.is_some());

            let id = format!("sys-{}", SYS_NOTIF_SEQ.fetch_add(1, Ordering::Relaxed));
            if let Some(history) = app.try_state::<NotificationHistoryState>() {
                history.store_target(
                    id.clone(),
                    StoredNotificationTarget {
                        primary_id: row.primary_id.unwrap_or_default(),
                        launch_args: parsed.launch,
                        source: source.clone(),
                        is_test: false,
                    },
                );
            }

            let payload = SystemNotificationPayload {
                id: id.clone(),
                system_id: Some(row.id),
                source,
                source_key,
                title: parsed.title,
                body: parsed.body,
                icon_data_url,
                media_data_url,
                media_kind,
                timestamp_ms: now_epoch_ms(),
            };
            tracked_live_toasts.insert(row.id, (id, Instant::now()));
            prune_tracked_live_toasts(tracked_live_toasts, Instant::now());
            crate::island::push_system_notification(app, payload);
        }
    }

    fn sync_removed_rows(
        app: &tauri::AppHandle,
        db_path: &Path,
        tracked_live_toasts: &mut HashMap<i64, (String, Instant)>,
    ) {
        prune_tracked_live_toasts(tracked_live_toasts, Instant::now());
        if tracked_live_toasts.is_empty() {
            return;
        }
        let Some(present_ids) = winsqlite::query_present_toast_ids(db_path) else {
            return;
        };
        if let Some(removed_payload) =
            diff_removed_notifications(tracked_live_toasts, &present_ids)
        {
            let _ = app.emit("island-notifications-removed", &removed_payload);
        }
    }

    pub fn start(app: &tauri::AppHandle) {
        if WATCHER_STARTED.set(()).is_err() {
            return;
        }
        let app_handle = app.clone();
        std::thread::Builder::new()
            .name("slate-wpn-watcher".to_string())
            .spawn(move || {
                let (Some(dir), Some(db_path)) = (wpn_notifications_dir(), wpn_database_path()) else {
                    return;
                };
                if let Some(max_id) = winsqlite::query_max_toast_id(&db_path) {
                    LAST_SEEN_TOAST_ID.store(max_id, Ordering::SeqCst);
                }
                if let Some(history) = app_handle.try_state::<NotificationHistoryState>() {
                    for (pid, dn) in winsqlite::query_recent_sources(&db_path) {
                        if is_self_slate_handler(Some(&pid)) {
                            continue;
                        }
                        let src = resolve_source_display_name(dn.as_deref(), Some(&pid), None);
                        if let Some(key) = normalize_notification_source_key(&src) {
                            history.record_seen_source(&key, &src);
                        }
                    }
                }

                let _ = wnf_dnd::subscribe_notifications(trigger_wake);
                spawn_dir_watcher(dir);

                let mut last_fp = read_db_fingerprint(&db_path);
                let mut tracked_live_toasts: HashMap<i64, (String, Instant)> = HashMap::new();
                loop {
                    let woken_by_event = {
                        let (lock, cvar) = wake_signal();
                        let Ok(mut pending) = lock.lock() else {
                            break;
                        };
                        if *pending {
                            *pending = false;
                            true
                        } else {
                            match cvar.wait_timeout(pending, Duration::from_millis(500)) {
                                Ok((mut guard, _)) => {
                                    let was_signaled = *guard;
                                    *guard = false;
                                    was_signaled
                                }
                                Err(_) => break,
                            }
                        }
                    };

                    if !CAPTURE_ENABLED.load(Ordering::Relaxed) {
                        continue;
                    }

                    if woken_by_event {
                        // Brief debounce so Windows finishes flushing the WAL commit before our read-only open.
                        std::thread::sleep(Duration::from_millis(45));
                        last_fp = read_db_fingerprint(&db_path);
                        handle_new_rows(&app_handle, &db_path, &mut tracked_live_toasts);
                        sync_removed_rows(&app_handle, &db_path, &mut tracked_live_toasts);
                    } else {
                        let cur_fp = read_db_fingerprint(&db_path);
                        if cur_fp != last_fp {
                            last_fp = cur_fp;
                            std::thread::sleep(Duration::from_millis(25));
                            handle_new_rows(&app_handle, &db_path, &mut tracked_live_toasts);
                            sync_removed_rows(&app_handle, &db_path, &mut tracked_live_toasts);
                        }
                    }
                }
            })
            .ok();
    }
}

pub fn start_notification_listener(app: &tauri::AppHandle, initial_settings: &AppSettings) {
    set_capture_enabled_flag(initial_settings.island_notifications_enabled);
    if let Some(history) = app.try_state::<NotificationHistoryState>() {
        history.seed_from_blocked(&initial_settings.blocked_notification_sources);
    }
    sync_windows_dnd_for_settings(app, initial_settings);
    #[cfg(windows)]
    win_watcher::start(app);
}

fn is_direct_uri(s: &str) -> bool {
    let low = s.trim().to_ascii_lowercase();
    [
        "http://",
        "https://",
        "tg://",
        "discord://",
        "ms-settings:",
        "mailto:",
        "slack://",
        "viber://",
        "whatsapp://",
        "steam://",
    ]
    .iter()
    .any(|p| low.starts_with(p))
}

pub fn extract_pid_from_launch(launch: &str) -> Option<u32> {
    let main_part = launch.split('#').next().unwrap_or("");
    let before_pipe = main_part.split("||").next().unwrap_or("");
    for token in before_pipe.split(['&', '?', ';']) {
        if let Some((key, val)) = token.split_once('=') {
            if key.trim().eq_ignore_ascii_case("pid") {
                return val.trim().parse::<u32>().ok().filter(|&p| p > 0);
            }
        }
    }
    None
}

pub fn extract_embedded_uri(launch: &str) -> Option<&str> {
    let trimmed = launch.trim();
    if is_direct_uri(trimmed) {
        return Some(trimmed);
    }
    for part in trimmed.split("||").skip(1) {
        let cand = part.trim();
        if is_direct_uri(cand) {
            return Some(cand);
        }
    }
    None
}

pub fn build_telegram_channel_uri(launch: &str) -> Option<String> {
    let main_part = launch.split('#').next().unwrap_or("");
    let before_pipe = main_part.split("||").next().unwrap_or("");
    let mut peer: Option<u64> = None;
    let mut msg: Option<u64> = None;
    let mut topic: Option<u64> = None;

    for token in before_pipe.split(['&', '?', ';']) {
        if let Some((key, val)) = token.split_once('=') {
            let k = key.trim();
            let v = val.trim();
            if k.eq_ignore_ascii_case("peer") {
                peer = v.parse::<u64>().ok();
            } else if k.eq_ignore_ascii_case("msg") {
                msg = v.parse::<u64>().ok();
            } else if k.eq_ignore_ascii_case("topic") {
                topic = v.parse::<u64>().ok();
            }
        }
    }

    let p = peer?;
    let m = msg?;
    if (p >> 48) != 2 || m == 0 {
        return None;
    }
    let channel_id = p & 0xFFFF_FFFF_FFFF;
    if channel_id == 0 {
        return None;
    }
    let mut uri = format!("tg://privatepost?channel={channel_id}&post={m}");
    if let Some(t) = topic {
        if t > 1 {
            uri.push_str(&format!("&thread={t}"));
        }
    }
    Some(uri)
}

fn is_call_window_title(title_lower: &str) -> bool {
    [
        "call",
        "звонок",
        "дзвінок",
        "видеозвонок",
        "відеодзвінок",
        "voice chat",
        "голосовой чат",
    ]
    .iter()
    .any(|kw| title_lower.contains(kw))
}

#[allow(clippy::too_many_arguments)]
pub fn score_candidate_window(
    title: &str,
    width: i32,
    height: i32,
    is_iconic: bool,
    has_owner: bool,
    is_tool_window: bool,
    win_pid: u32,
    launch_pid: Option<u32>,
) -> Option<i32> {
    if has_owner || is_tool_window {
        return None;
    }
    if !is_iconic && (width < 260 || height < 200) {
        return None;
    }
    let title_lower = title.trim().to_lowercase();
    if title_lower.is_empty() || is_call_window_title(&title_lower) {
        return None;
    }

    let mut score = 10i32;
    if launch_pid.is_some_and(|lp| lp > 0 && lp == win_pid) {
        score += 100;
    }
    if !is_iconic {
        let area = (width.max(0) as i64) * (height.max(0) as i64);
        score += (area / 50_000).min(40) as i32;
    }
    Some(score)
}

#[cfg(windows)]
mod activate {
    use super::{
        build_telegram_channel_uri, extract_embedded_uri, extract_pid_from_launch,
        is_call_window_title, score_candidate_window, StoredNotificationTarget,
    };
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::{Mutex, OnceLock};
    use windows::core::{w, GUID, PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, ERROR_NO_MORE_ITEMS, ERROR_SUCCESS, HWND, LPARAM, RECT, S_FALSE, S_OK,
    };
    use windows::Win32::System::Com::{
        CLSIDFromString, CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_LOCAL_SERVER,
        COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegGetValueW, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER,
        HKEY_LOCAL_MACHINE, KEY_ENUMERATE_SUB_KEYS, KEY_QUERY_VALUE, RRF_RT_REG_SZ,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::Notifications::INotificationActivationCallback;
    use windows::Win32::UI::Shell::{
        ApplicationActivationManager, IApplicationActivationManager, ShellExecuteW, AO_NONE,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, BringWindowToTop, EnumWindows, GetForegroundWindow, GetWindow,
        GetWindowLongW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
        IsWindowVisible, SetForegroundWindow, ShowWindow, ASFW_ANY, GWL_EXSTYLE, GW_OWNER,
        SW_RESTORE, SW_SHOWNORMAL, WS_EX_TOOLWINDOW,
    };

    static ACTIVATOR_CLSID_CACHE: OnceLock<Mutex<HashMap<String, GUID>>> = OnceLock::new();

    fn activator_cache() -> &'static Mutex<HashMap<String, GUID>> {
        ACTIVATOR_CLSID_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
    }

    struct CoUninitGuard(bool);
    impl Drop for CoUninitGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    struct RegKeyGuard(HKEY);
    impl Drop for RegKeyGuard {
        fn drop(&mut self) {
            if !self.0.0.is_null() {
                unsafe {
                    let _ = RegCloseKey(self.0);
                }
            }
        }
    }

    fn to_wide_null(s: &str) -> Vec<u16> {
        use std::os::windows::ffi::OsStrExt;
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    pub fn shell_open_target(raw: &str) -> Result<(), String> {
        let wide = to_wide_null(raw.trim());
        let hinst = unsafe {
            ShellExecuteW(
                HWND::default(),
                w!("open"),
                PCWSTR(wide.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        if (hinst.0 as isize) <= 32 {
            Err(format!("ShellExecuteW failed ({})", hinst.0 as isize))
        } else {
            Ok(())
        }
    }

    fn candidate_process_stems(target: &StoredNotificationTarget) -> Vec<String> {
        let combined = format!("{} {}", target.primary_id, target.source).to_lowercase();
        let mut out = Vec::new();
        let mut push_unique = |s: &str| {
            let k = s.trim().to_lowercase();
            if !k.is_empty() && !out.iter().any(|e| e == &k) {
                out.push(k);
            }
        };
        if combined.contains("telegram") {
            push_unique("telegram");
        }
        if combined.contains("opera") {
            push_unique("opera");
        }
        if combined.contains("discord") {
            push_unique("discord");
        }
        if combined.contains("chrome") {
            push_unique("chrome");
        }
        if combined.contains("edge") || combined.contains("msedge") {
            push_unique("msedge");
        }
        if combined.contains("firefox") {
            push_unique("firefox");
        }
        if combined.contains("steam") {
            push_unique("steam");
            push_unique("steamwebhelper");
        }
        if combined.contains("vscode") || combined.contains("visualstudiocode") {
            push_unique("code");
        }
        if let Some(stem) = Path::new(&target.primary_id)
            .file_stem()
            .and_then(|s| s.to_str())
        {
            push_unique(stem);
        }
        let pid_trimmed = target.primary_id.trim();
        if !pid_trimmed.contains('\\') && !pid_trimmed.contains('/') {
            if let Some(first_seg) = pid_trimmed.split(['.', '!']).next() {
                let first_lower = first_seg.to_ascii_lowercase();
                if first_lower.len() >= 3
                    && !matches!(
                        first_lower.as_str(),
                        "com" | "org" | "net" | "app" | "microsoft" | "windows"
                    )
                {
                    push_unique(&first_lower);
                }
            }
        }
        push_unique(&target.source);
        out
    }

    struct EnumMatchCtx {
        stems: Vec<String>,
        launch_pid: Option<u32>,
        best_hwnd: isize,
        best_score: i32,
    }

    fn process_image_path_for_pid(pid: u32) -> Option<PathBuf> {
        if pid == 0 {
            return None;
        }
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()? };
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        let ok = unsafe {
            QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(buf.as_mut_ptr()),
                &mut len,
            )
            .is_ok()
        };
        unsafe {
            let _ = CloseHandle(handle);
        }
        if !ok || len == 0 {
            return None;
        }
        Some(PathBuf::from(String::from_utf16_lossy(&buf[..len as usize])))
    }

    fn process_stem_for_hwnd(hwnd: HWND) -> Option<String> {
        let mut pid = 0u32;
        unsafe {
            let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        process_image_path_for_pid(pid)?
            .file_stem()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
    }

    fn window_title_string(hwnd: HWND) -> String {
        let mut title_buf = [0u16; 256];
        let title_len = unsafe { GetWindowTextW(hwnd, &mut title_buf) };
        if title_len <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&title_buf[..title_len as usize])
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> windows::Win32::Foundation::BOOL {
        let ctx = unsafe { &mut *(lparam.0 as *mut EnumMatchCtx) };
        if !unsafe { IsWindowVisible(hwnd).as_bool() } {
            return true.into();
        }
        let mut win_pid = 0u32;
        unsafe {
            let _ = GetWindowThreadProcessId(hwnd, Some(&mut win_pid));
        }
        let pid_hit = ctx.launch_pid.is_some_and(|lp| lp > 0 && lp == win_pid);
        if !pid_hit {
            let Some(stem) = process_image_path_for_pid(win_pid)
                .and_then(|p| p.file_stem().and_then(|s| s.to_str()).map(|s| s.to_ascii_lowercase()))
            else {
                return true.into();
            };
            let stem_hit = ctx.stems.iter().any(|s| stem == *s || stem.contains(s.as_str()));
            if !stem_hit {
                return true.into();
            }
        }

        let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
        let is_tool_window = (ex_style & WS_EX_TOOLWINDOW.0) != 0;
        let has_owner = unsafe { GetWindow(hwnd, GW_OWNER) }
            .ok()
            .is_some_and(|o| !o.0.is_null());
        let is_iconic = unsafe { IsIconic(hwnd).as_bool() };
        let mut rect = RECT::default();
        let (width, height) = if unsafe { GetWindowRect(hwnd, &mut rect) }.is_ok() {
            (rect.right - rect.left, rect.bottom - rect.top)
        } else {
            (0, 0)
        };
        let title = window_title_string(hwnd);

        if let Some(score) = score_candidate_window(
            &title,
            width,
            height,
            is_iconic,
            has_owner,
            is_tool_window,
            win_pid,
            ctx.launch_pid,
        ) {
            if score > ctx.best_score {
                ctx.best_score = score;
                ctx.best_hwnd = hwnd.0 as isize;
            }
        }
        true.into()
    }

    fn parse_clsid_str(raw: &str) -> Option<GUID> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        let normalized = if trimmed.starts_with('{') && trimmed.ends_with('}') {
            trimmed.to_string()
        } else {
            format!("{{{trimmed}}}")
        };
        let clsid_w = to_wide_null(&normalized);
        unsafe { CLSIDFromString(PCWSTR(clsid_w.as_ptr())).ok() }
    }

    fn query_reg_sz_value(root: HKEY, subkey: &str, value_name: PCWSTR) -> Option<String> {
        let subkey_w = to_wide_null(subkey);
        let mut buf = [0u16; 512];
        let mut cb_data = (buf.len() * std::mem::size_of::<u16>()) as u32;
        let status = unsafe {
            RegGetValueW(
                root,
                PCWSTR(subkey_w.as_ptr()),
                value_name,
                RRF_RT_REG_SZ,
                None,
                Some(buf.as_mut_ptr() as *mut std::ffi::c_void),
                Some(&mut cb_data),
            )
        };
        if status != ERROR_SUCCESS {
            return None;
        }
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let raw = String::from_utf16_lossy(&buf[..len]);
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    }

    fn push_unique_guid(out: &mut Vec<GUID>, guid: GUID) {
        if !out.contains(&guid) {
            out.push(guid);
        }
    }

    fn scan_hkcu_clsid_for_exe(exe_path: &Path) -> Vec<GUID> {
        let full_norm = exe_path
            .to_string_lossy()
            .trim()
            .trim_matches('"')
            .replace('/', "\\")
            .to_lowercase();
        let file_norm = exe_path
            .file_name()
            .and_then(|n| n.to_str())
            .map(|s| s.to_lowercase())
            .unwrap_or_default();
        if full_norm.is_empty() && file_norm.is_empty() {
            return Vec::new();
        }

        let root_subkey = to_wide_null(r"Software\Classes\CLSID");
        let mut hkey = HKEY::default();
        let open_status = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(root_subkey.as_ptr()),
                0,
                KEY_ENUMERATE_SUB_KEYS | KEY_QUERY_VALUE,
                &mut hkey,
            )
        };
        if open_status != ERROR_SUCCESS || hkey.0.is_null() {
            return Vec::new();
        }
        let _guard = RegKeyGuard(hkey);

        let mut full_toast = Vec::new();
        let mut full_other = Vec::new();
        let mut name_toast = Vec::new();
        let mut name_other = Vec::new();

        let mut index = 0u32;
        let mut name_buf = [0u16; 256];
        loop {
            let mut name_len = name_buf.len() as u32;
            let status = unsafe {
                RegEnumKeyExW(
                    hkey,
                    index,
                    PWSTR(name_buf.as_mut_ptr()),
                    &mut name_len,
                    None,
                    PWSTR::null(),
                    None,
                    None,
                )
            };
            if status == ERROR_NO_MORE_ITEMS {
                break;
            }
            if status != ERROR_SUCCESS {
                index += 1;
                continue;
            }
            let key_name = String::from_utf16_lossy(&name_buf[..name_len as usize]);
            index += 1;
            if !key_name.starts_with('{') {
                continue;
            }

            let local_srv_subkey = format!(r"{key_name}\LocalServer32");
            let Some(server_cmd) = query_reg_sz_value(hkey, &local_srv_subkey, PCWSTR::null()) else {
                continue;
            };
            let srv_low = server_cmd.replace('/', "\\").to_lowercase();
            let is_toast_srv = srv_low.contains("toastactivated");
            let full_hit = !full_norm.is_empty() && srv_low.contains(&full_norm);
            let file_hit = !file_norm.is_empty() && srv_low.contains(&file_norm);
            if !full_hit && !file_hit {
                continue;
            }
            let Some(guid) = parse_clsid_str(&key_name) else {
                continue;
            };
            match (full_hit, is_toast_srv) {
                (true, true) => push_unique_guid(&mut full_toast, guid),
                (true, false) => push_unique_guid(&mut full_other, guid),
                (false, true) => push_unique_guid(&mut name_toast, guid),
                (false, false) => push_unique_guid(&mut name_other, guid),
            }
        }

        let mut out = Vec::new();
        for guid in full_toast
            .into_iter()
            .chain(full_other)
            .chain(name_toast)
            .chain(name_other)
        {
            push_unique_guid(&mut out, guid);
        }
        out
    }

    const FMTID_APP_USER_MODEL: [u8; 16] = [
        0x55, 0x28, 0x4C, 0x9F, 0x79, 0x9F, 0x39, 0x4B, 0xA8, 0xD0, 0xE1, 0xD4, 0x2D, 0xE1, 0xD5,
        0xF3,
    ];
    const MAX_LNK_SIZE: u64 = 256 * 1024;
    const MAX_LNK_DEPTH: usize = 4;

    pub(super) fn parse_lnk_toast_activator(bytes: &[u8], target_aumid: &str) -> Option<GUID> {
        let target = target_aumid.trim();
        if target.is_empty() || bytes.len() < 16 {
            return None;
        }

        let mut search_from = 0usize;
        while search_from + 16 <= bytes.len() {
            let Some(rel) = bytes[search_from..]
                .windows(16)
                .position(|w| w == FMTID_APP_USER_MODEL)
            else {
                break;
            };
            let pos = search_from + rel;
            let mut offset = pos + 16;
            let mut found_aumid: Option<String> = None;
            let mut found_clsid: Option<GUID> = None;

            while offset + 4 <= bytes.len() {
                let value_size =
                    u32::from_le_bytes(bytes[offset..offset + 4].try_into().ok()?) as usize;
                if value_size == 0
                    || value_size < 13
                    || offset.checked_add(value_size).is_none_or(|end| end > bytes.len())
                {
                    break;
                }
                let rec = &bytes[offset..offset + value_size];
                let prop_id = u32::from_le_bytes(rec[4..8].try_into().ok()?);
                let vt_type = u32::from_le_bytes(rec[9..13].try_into().ok()?);

                if prop_id == 26 && vt_type == 0x0048 && value_size >= 29 {
                    let d1 = u32::from_le_bytes(rec[13..17].try_into().ok()?);
                    let d2 = u16::from_le_bytes(rec[17..19].try_into().ok()?);
                    let d3 = u16::from_le_bytes(rec[19..21].try_into().ok()?);
                    let d4: [u8; 8] = rec[21..29].try_into().ok()?;
                    found_clsid = Some(GUID::from_values(d1, d2, d3, d4));
                } else if prop_id == 5 && vt_type == 0x001F && value_size >= 17 {
                    let char_count = u32::from_le_bytes(rec[13..17].try_into().ok()?) as usize;
                    let avail_u16 = (value_size - 17) / 2;
                    let count = char_count.min(avail_u16);
                    let mut utf16 = Vec::with_capacity(count);
                    for i in 0..count {
                        let start = 17 + i * 2;
                        utf16.push(u16::from_le_bytes([rec[start], rec[start + 1]]));
                    }
                    let trimmed_len = utf16.iter().position(|&c| c == 0).unwrap_or(utf16.len());
                    let s = String::from_utf16_lossy(&utf16[..trimmed_len]);
                    let clean = s.trim();
                    if !clean.is_empty() {
                        found_aumid = Some(clean.to_string());
                    }
                }
                offset += value_size;
            }

            if let (Some(aumid), Some(clsid)) = (found_aumid, found_clsid) {
                if aumid.eq_ignore_ascii_case(target) {
                    return Some(clsid);
                }
            }
            search_from = pos + 16;
        }
        None
    }

    fn scan_lnk_dir_recursive(dir: &Path, depth: usize, aumid: &str) -> Option<GUID> {
        let Ok(read_dir) = std::fs::read_dir(dir) else {
            return None;
        };
        for entry in read_dir.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let path = entry.path();
            if ft.is_dir() {
                if depth < MAX_LNK_DEPTH {
                    if let Some(guid) = scan_lnk_dir_recursive(&path, depth + 1, aumid) {
                        return Some(guid);
                    }
                }
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            let is_lnk = path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("lnk"));
            if !is_lnk {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.len() > MAX_LNK_SIZE {
                continue;
            }
            let Ok(bytes) = std::fs::read(&path) else {
                continue;
            };
            if let Some(guid) = parse_lnk_toast_activator(&bytes, aumid) {
                return Some(guid);
            }
        }
        None
    }

    fn find_clsid_in_start_menu_shortcuts(aumid: &str) -> Option<GUID> {
        let aumid = aumid.trim();
        if aumid.is_empty() {
            return None;
        }
        for env_key in ["APPDATA", "PROGRAMDATA"] {
            let Some(base) = std::env::var_os(env_key) else {
                continue;
            };
            let programs_dir = PathBuf::from(base)
                .join("Microsoft")
                .join("Windows")
                .join("Start Menu")
                .join("Programs");
            if programs_dir.is_dir() {
                if let Some(guid) = scan_lnk_dir_recursive(&programs_dir, 0, aumid) {
                    return Some(guid);
                }
            }
        }
        None
    }

    fn resolve_toast_activator_clsids(aumid: &str, exe_path: Option<&Path>) -> Vec<GUID> {
        let mut out = Vec::new();
        let aumid = aumid.trim();
        let cache_key = aumid.to_lowercase();

        if !cache_key.is_empty() {
            if let Ok(cache) = activator_cache().lock() {
                if let Some(&cached) = cache.get(&cache_key) {
                    push_unique_guid(&mut out, cached);
                }
            }
        }

        if !aumid.is_empty()
            && !aumid.contains('\0')
            && !aumid.contains('\\')
            && !aumid.contains('/')
        {
            let subkey = format!(r"Software\Classes\AppUserModelId\{aumid}");
            for root in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
                if let Some(raw) = query_reg_sz_value(root, &subkey, w!("CustomActivator")) {
                    if let Some(guid) = parse_clsid_str(&raw) {
                        push_unique_guid(&mut out, guid);
                    }
                }
            }
        }

        if !aumid.is_empty() {
            if let Some(guid) = find_clsid_in_start_menu_shortcuts(aumid) {
                push_unique_guid(&mut out, guid);
            }
        }

        if let Some(exe) = exe_path {
            for guid in scan_hkcu_clsid_for_exe(exe) {
                push_unique_guid(&mut out, guid);
            }
        }
        out
    }

    fn find_best_candidate_window(
        target: &StoredNotificationTarget,
        launch_pid: Option<u32>,
    ) -> Option<(HWND, u32)> {
        let mut ctx = EnumMatchCtx {
            stems: candidate_process_stems(target),
            launch_pid,
            best_hwnd: 0,
            best_score: 0,
        };
        unsafe {
            let _ = EnumWindows(Some(enum_proc), LPARAM((&mut ctx as *mut EnumMatchCtx) as isize));
        }
        if ctx.best_hwnd == 0 {
            return None;
        }
        let hwnd = HWND(ctx.best_hwnd as *mut std::ffi::c_void);
        let mut win_pid = 0u32;
        unsafe {
            let _ = GetWindowThreadProcessId(hwnd, Some(&mut win_pid));
        }
        Some((hwnd, win_pid))
    }

    fn focus_matching_window(target: &StoredNotificationTarget, launch_pid: Option<u32>) -> bool {
        let Some((hwnd, win_pid)) = find_best_candidate_window(target, launch_pid) else {
            return false;
        };
        unsafe {
            if win_pid > 0 {
                let _ = AllowSetForegroundWindow(win_pid);
            }
            if IsIconic(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_RESTORE);
            }
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
        }
        true
    }

    fn ensure_target_foreground(target: &StoredNotificationTarget, launch_pid: Option<u32>) {
        let fg = unsafe { GetForegroundWindow() };
        if !fg.0.is_null() && !unsafe { IsIconic(fg).as_bool() } {
            let mut fg_pid = 0u32;
            unsafe {
                let _ = GetWindowThreadProcessId(fg, Some(&mut fg_pid));
            }
            if let Some(lp) = launch_pid {
                if lp > 0 && fg_pid == lp {
                    return;
                }
            } else if let Some(stem) = process_stem_for_hwnd(fg) {
                let title_lower = window_title_string(fg).to_lowercase();
                let stems = candidate_process_stems(target);
                if stems.iter().any(|s| stem == *s || stem.contains(s.as_str()))
                    && !is_call_window_title(&title_lower)
                {
                    return;
                }
            }
        }
        let _ = focus_matching_window(target, launch_pid);
    }

    fn activate_single_clsid(clsid: &GUID, aumid_w: &[u16], args_w: &[u16]) -> bool {
        unsafe {
            CoCreateInstance::<_, INotificationActivationCallback>(
                clsid,
                None,
                CLSCTX_LOCAL_SERVER,
            )
            .and_then(|callback| {
                callback.Activate(PCWSTR(aumid_w.as_ptr()), PCWSTR(args_w.as_ptr()), &[])
            })
            .is_ok()
        }
    }

    fn try_activate_toast_clsids(
        aumid: &str,
        launch_args: &str,
        exe_path: Option<&Path>,
    ) -> bool {
        let cache_key = aumid.trim().to_lowercase();
        let aumid_w = to_wide_null(aumid);
        // Never pass PCWSTR::null() for invokedArgs: out-of-process RPC rejects null pointers.
        let args_w = to_wide_null(launch_args);

        let cached_clsid = if !cache_key.is_empty() {
            activator_cache().lock().ok().and_then(|c| c.get(&cache_key).copied())
        } else {
            None
        };
        if let Some(clsid) = cached_clsid {
            if activate_single_clsid(&clsid, &aumid_w, &args_w) {
                return true;
            }
            if let Ok(mut cache) = activator_cache().lock() {
                if cache.get(&cache_key) == Some(&clsid) {
                    cache.remove(&cache_key);
                }
            }
        }

        let candidates = resolve_toast_activator_clsids(aumid, exe_path);
        for clsid in candidates {
            if Some(clsid) == cached_clsid {
                continue;
            }
            if activate_single_clsid(&clsid, &aumid_w, &args_w) {
                if !cache_key.is_empty() {
                    if let Ok(mut cache) = activator_cache().lock() {
                        cache.insert(cache_key, clsid);
                    }
                }
                return true;
            }
        }
        false
    }

    pub fn activate_target(target: StoredNotificationTarget) -> Result<(), String> {
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        let _com = CoUninitGuard(hr == S_OK || hr == S_FALSE);

        let launch_trimmed = target.launch_args.trim();
        let pid_trimmed = target.primary_id.trim();
        let looks_like_exe_path = pid_trimmed.contains('\\')
            || pid_trimmed.contains('/')
            || pid_trimmed.to_ascii_lowercase().ends_with(".exe");
        let launch_pid = extract_pid_from_launch(launch_trimmed);

        unsafe {
            let _ = AllowSetForegroundWindow(ASFW_ANY);
            if let Some(pid) = launch_pid {
                let _ = AllowSetForegroundWindow(pid);
            }
        }

        let exe_path = launch_pid
            .and_then(process_image_path_for_pid)
            .or_else(|| looks_like_exe_path.then(|| PathBuf::from(pid_trimmed)))
            .or_else(|| {
                find_best_candidate_window(&target, launch_pid)
                    .and_then(|(_, win_pid)| process_image_path_for_pid(win_pid))
            });

        // 1) Win32 desktop COM ToastActivatorCLSID (cache + AppUserModelId + Start Menu .lnk + HKCU CLSID).
        if try_activate_toast_clsids(pid_trimmed, launch_trimmed, exe_path.as_deref()) {
            std::thread::sleep(std::time::Duration::from_millis(90));
            ensure_target_foreground(&target, launch_pid);
            return Ok(());
        }

        // 1.5) Fallback for Telegram channel/supergroup posts if COM activator did not succeed.
        if let Some(tg_uri) = build_telegram_channel_uri(launch_trimmed) {
            if let Some(exe) = exe_path.as_deref().filter(|p| p.is_file()) {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                if std::process::Command::new(exe)
                    .args(["--", &tg_uri])
                    .creation_flags(CREATE_NO_WINDOW)
                    .spawn()
                    .is_ok()
                {
                    return Ok(());
                }
            }
            if shell_open_target(&tg_uri).is_ok() {
                return Ok(());
            }
        }

        // 2) Direct or embedded URI launch payload (e.g. Discord "...||discord://...").
        if let Some(uri) = extract_embedded_uri(launch_trimmed) {
            return shell_open_target(uri);
        }

        // 3) UWP/MSIX path: COM IApplicationActivationManager.
        if !pid_trimmed.is_empty() && !looks_like_exe_path {
            let mgr: Result<IApplicationActivationManager, _> = unsafe {
                CoCreateInstance(&ApplicationActivationManager, None, CLSCTX_LOCAL_SERVER)
            };
            if let Ok(manager) = mgr {
                let aumid_w = to_wide_null(pid_trimmed);
                let args_w = to_wide_null(launch_trimmed);
                let args_ptr = if launch_trimmed.is_empty() {
                    PCWSTR::null()
                } else {
                    PCWSTR(args_w.as_ptr())
                };
                if let Ok(pid) =
                    unsafe { manager.ActivateApplication(PCWSTR(aumid_w.as_ptr()), args_ptr, AO_NONE) }
                {
                    if pid != 0 {
                        return Ok(());
                    }
                }
            }
        }

        // 4) Smart fallback: focus main running window via EnumWindows (call windows excluded).
        if focus_matching_window(&target, launch_pid) {
            return Ok(());
        }

        // 5) Last fallback: launch exe path if present on disk.
        if looks_like_exe_path && Path::new(pid_trimmed).is_file() {
            return shell_open_target(pid_trimmed);
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn activate_notification(
    state: tauri::State<'_, NotificationHistoryState>,
    id: String,
) -> Result<(), String> {
    let Some(target) = state.get_target(id.trim()) else {
        return Ok(());
    };
    if target.is_test {
        return Ok(());
    }
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || activate::activate_target(target))
            .await
            .map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = target;
        Ok(())
    }
}

#[tauri::command]
pub fn open_windows_notification_settings() -> Result<(), String> {
    #[cfg(windows)]
    {
        activate::shell_open_target("ms-settings:notifications")
    }
    #[cfg(not(windows))]
    {
        Err("unsupported_platform".to_string())
    }
}

#[tauri::command]
pub fn get_windows_dnd_active() -> bool {
    #[cfg(windows)]
    {
        wnf_dnd::query_profile().unwrap_or(0) > 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}

#[tauri::command]
pub fn get_seen_notification_sources(
    history: tauri::State<'_, NotificationHistoryState>,
    settings: tauri::State<'_, SettingsState>,
) -> Vec<String> {
    let (_, _, blocked) = settings.notification_capture_config();
    history.list_sources(&blocked)
}

#[tauri::command]
pub fn block_notification_source(
    app: tauri::AppHandle,
    settings: tauri::State<'_, SettingsState>,
    history: tauri::State<'_, NotificationHistoryState>,
    source: String,
) -> Result<Vec<String>, String> {
    let key = normalize_notification_source_key(&source)
        .ok_or_else(|| "empty_source".to_string())?;
    history.record_seen_source(&key, source.trim());

    let mut updated = settings
        .0
        .lock()
        .map_err(|_| "SettingsState lock poisoned".to_string())?
        .clone();
    updated.blocked_notification_sources.push(key);
    updated.blocked_notification_sources =
        normalize_blocked_sources_list(updated.blocked_notification_sources);
    save_settings_atomic(&app, &updated)?;
    if let Ok(mut guard) = settings.0.lock() {
        guard.blocked_notification_sources = updated.blocked_notification_sources.clone();
    }
    let _ = app.emit(
        "slate://notification-sources-changed",
        &updated.blocked_notification_sources,
    );
    Ok(updated.blocked_notification_sources)
}

#[tauri::command]
pub fn unblock_notification_source(
    app: tauri::AppHandle,
    settings: tauri::State<'_, SettingsState>,
    source: String,
) -> Result<Vec<String>, String> {
    let Some(key) = normalize_notification_source_key(&source) else {
        return Ok(settings
            .0
            .lock()
            .map(|s| s.blocked_notification_sources.clone())
            .unwrap_or_default());
    };
    let mut updated = settings
        .0
        .lock()
        .map_err(|_| "SettingsState lock poisoned".to_string())?
        .clone();
    let prev_len = updated.blocked_notification_sources.len();
    updated.blocked_notification_sources.retain(|existing| {
        normalize_notification_source_key(existing).as_deref() != Some(key.as_str())
    });
    if updated.blocked_notification_sources.len() != prev_len {
        save_settings_atomic(&app, &updated)?;
        if let Ok(mut guard) = settings.0.lock() {
            guard.blocked_notification_sources = updated.blocked_notification_sources.clone();
        }
        let _ = app.emit(
            "slate://notification-sources-changed",
            &updated.blocked_notification_sources,
        );
    }
    Ok(updated.blocked_notification_sources)
}

#[tauri::command]
pub fn push_test_island_notification(
    app: tauri::AppHandle,
    history: tauri::State<'_, NotificationHistoryState>,
    long_mode: Option<bool>,
) -> Result<(), String> {
    let lang = crate::settings::app_effective_language(&app);
    let is_long = long_mode.unwrap_or(false);

    let (source, title, body, media_data_url, media_kind) = if is_long {
        let (title, body) = match lang.as_str() {
            "en" => (
                "Alex · Design Team",
                "Sent the new video preview for the release.\nLine 2: check contrast on the top bar.\nLine 3: scrollbar stays dark and thin.\nLine 4: capsule grows only slightly past 3 lines.\nLine 5: hover pauses the auto-hide timer.\nLine 6: scroll down with the mouse wheel.\nLine 7: press the bell button to mute this app.",
            ),
            "uk" => (
                "Олексій · Команда дизайну",
                "Надіслав нове відео-прев’ю до релізу.\nРядок 2: перевір контраст верхньої панелі.\nРядок 3: скролбар залишається тонким і темним.\nРядок 4: капсула лише трохи збільшується.\nРядок 5: наведення ставить таймер на паузу.\nРядок 6: гортайте вниз коліщатком миші.\nРядок 7: натисніть дзвіночок, щоб вимкнути це джерело.",
            ),
            _ => (
                "Алексей · Команда дизайна",
                "Отправил новое видео-превью к релизу.\nСтрока 2: проверь контраст верхней панели.\nСтрока 3: скроллбар остаётся тонким и тёмным.\nСтрока 4: капсула увеличивается лишь слегка.\nСтрока 5: наведение ставит таймер на паузу.\nСтрока 6: прокрутите текст колёсиком мыши.\nСтрока 7: нажмите колокольчик, чтобы заблокировать источник.",
            ),
        };
        (
            "Telegram",
            title,
            body,
            build_test_media_preview(),
            Some("video".to_string()),
        )
    } else {
        let (title, body) = match lang.as_str() {
            "en" => (
                "Slate Dynamic Island",
                "Short system notification preview.\nFits cleanly in compact mode (1–3 lines).",
            ),
            "uk" => (
                "Slate Dynamic Island",
                "Коротке системне сповіщення.\nАкуратно вміщується в компактному режимі.",
            ),
            _ => (
                "Slate Dynamic Island",
                "Короткое системное уведомление.\nАккуратно помещается в компактном режиме.",
            ),
        };
        ("Windows", title, body, None, None)
    };

    let id = format!("test-{}", SYS_NOTIF_SEQ.fetch_add(1, Ordering::Relaxed));
    history.store_target(
        id.clone(),
        StoredNotificationTarget {
            primary_id: String::new(),
            launch_args: String::new(),
            source: source.to_string(),
            is_test: true,
        },
    );

    let payload = SystemNotificationPayload {
        id,
        system_id: None,
        source: source.to_string(),
        source_key: normalize_notification_source_key(source)
            .unwrap_or_else(|| "windows".to_string()),
        title: title.to_string(),
        body: body.to_string(),
        icon_data_url: None,
        media_data_url,
        media_kind,
        timestamp_ms: now_epoch_ms(),
    };
    crate::island::push_system_notification(&app, payload);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        detect_media_kind, is_notification_source_blocked, parse_toast_xml,
        resolve_source_display_name, unescape_xml, NotificationDeduper,
    };
    use std::time::{Duration, Instant};

    #[test]
    fn parses_real_toast_xml_with_launch_multiline_text_and_images() {
        let xml = r#"<toast launch="tg://resolve?domain=slate&amp;post=42" scenario="default">
            <visual>
                <binding template="ToastGeneric">
                    <text id="1">Alex &amp; Team</text>
                    <text id="2">Line 1&#10;Line 2 &lt;ok&gt;</text>
                    <text id="3">Line 3 &quot;done&quot;</text>
                    <image id="1" placement="appLogoOverride" src="file:///C:/Temp/avatar%201.png"/>
                    <image id="2" placement="hero" src="file:///C:/Temp/preview.jpg"/>
                </binding>
            </visual>
            <actions>
                <action content="Reply" arguments="reply"/>
                <input id="tb" type="text" placeHolderContent="Write..."/>
            </actions>
        </toast>"#;

        let parsed = parse_toast_xml(xml).expect("toast xml");
        assert_eq!(parsed.launch, "tg://resolve?domain=slate&post=42");
        assert_eq!(parsed.title, "Alex & Team");
        assert_eq!(parsed.body, "Line 1\nLine 2 <ok>\nLine 3 \"done\"");
        assert_eq!(
            parsed.logo_src.as_deref(),
            Some("file:///C:/Temp/avatar%201.png")
        );
        assert_eq!(
            parsed.media_src.as_deref(),
            Some("file:///C:/Temp/preview.jpg")
        );
    }

    #[test]
    fn parses_telegram_desktop_launch_args_and_mixed_case_toast_tag() {
        let lower = r#"<toast launch="msg?account=0&amp;peer=123456&amp;msgid=789"><visual><binding template="ToastGeneric"><text>Pavel</text><text>Hello</text></binding></visual></toast>"#;
        let parsed_lower = parse_toast_xml(lower).expect("lower toast xml");
        assert_eq!(
            parsed_lower.launch,
            "msg?account=0&peer=123456&msgid=789"
        );

        let mixed = r#"<Toast Launch="msg?account=1&amp;peer=987654&amp;msgid=321"><visual><binding template="ToastGeneric"><text>İvan</text><text>Hi</text></binding></visual></Toast>"#;
        let parsed_mixed = parse_toast_xml(mixed).expect("mixed toast xml");
        assert_eq!(
            parsed_mixed.launch,
            "msg?account=1&peer=987654&msgid=321"
        );

        let upper = r#"<TOAST launch="action=openChat&amp;chat_id=42"><visual><binding template="ToastGeneric"><text>Chat</text><text>Ping</text></binding></visual></TOAST>"#;
        let parsed_upper = parse_toast_xml(upper).expect("upper toast xml");
        assert_eq!(parsed_upper.launch, "action=openChat&chat_id=42");
    }

    #[test]
    fn unescapes_named_and_numeric_xml_entities() {
        assert_eq!(
            unescape_xml("A &amp; B &lt;C&gt; &quot;D&quot; &apos;E&apos; &#x2192; &#65;"),
            "A & B <C> \"D\" 'E' → A"
        );
        assert_eq!(unescape_xml("raw & unknown;"), "raw & unknown;");
    }

    #[test]
    fn resolves_primary_id_and_display_name_to_clean_sources() {
        assert_eq!(
            resolve_source_display_name(
                Some("ms-resource:DisplayName"),
                Some("Telegram.TelegramDesktop_t4vj0pshhgkwm!Telegram.TelegramDesktop.Store"),
                None
            ),
            "Telegram"
        );
        assert_eq!(
            resolve_source_display_name(None, Some("OperaSoftware.OperaGXWebBrowser"), None),
            "Opera GX"
        );
        assert_eq!(
            resolve_source_display_name(None, Some("OperaSoftware.OperaWebBrowser"), None),
            "Opera"
        );
        assert_eq!(
            resolve_source_display_name(None, Some("com.squirrel.Discord.Discord"), None),
            "Discord"
        );
        assert_eq!(
            resolve_source_display_name(
                None,
                Some("Microsoft.Windows.SecHealthUI_cw5n1h2txyewy!SecHealthUI"),
                None
            ),
            "Windows Security"
        );
        assert_eq!(
            resolve_source_display_name(Some("Telegram Desktop"), Some("foo"), None),
            "Telegram"
        );
        assert_eq!(
            resolve_source_display_name(None, Some(r"C:\Apps\MyTool.exe"), None),
            "MyTool"
        );
    }

    #[test]
    fn matches_and_normalizes_blocked_notification_sources() {
        let blocked = vec![
            "windows security".to_string(),
            "opera.exe".to_string(),
            "discord".to_string(),
        ];
        assert!(is_notification_source_blocked("Windows Security", &blocked));
        assert!(is_notification_source_blocked("Opera", &blocked));
        assert!(is_notification_source_blocked("Opera GX", &blocked));
        assert!(is_notification_source_blocked("  DISCORD.EXE  ", &blocked));
        assert!(!is_notification_source_blocked("Telegram", &blocked));
        assert!(!is_notification_source_blocked("   ", &blocked));
    }

    #[test]
    fn detects_media_kind_and_deduplicates() {
        assert_eq!(
            detect_media_kind("Chat", "📹 Видеосообщение", false).as_deref(),
            Some("video")
        );
        assert_eq!(
            detect_media_kind("Alex", "🎤 Голосовое сообщение", false).as_deref(),
            Some("audio")
        );
        assert_eq!(
            detect_media_kind("Channel", "Check this out", true).as_deref(),
            Some("photo")
        );
        assert_eq!(detect_media_kind("Channel", "Plain message", false), None);

        let mut dedup = NotificationDeduper::default();
        let t0 = Instant::now();
        assert!(!dedup.is_duplicate_and_record("telegram", "Alex", "Hello", t0));
        assert!(dedup.is_duplicate_and_record(
            "Telegram",
            "Alex",
            "Hello",
            t0 + Duration::from_millis(800)
        ));
        assert!(!dedup.is_duplicate_and_record(
            "telegram",
            "Alex",
            "Hello",
            t0 + Duration::from_millis(2600)
        ));
    }

    #[cfg(windows)]
    #[test]
    fn db_fingerprint_tracks_shm_header_and_wal_len() {
        use super::{fs, now_epoch_ms, win_watcher, PathBuf};
        let base = std::env::temp_dir().join(format!(
            "slate_wpn_fp_test_{}.db",
            now_epoch_ms()
        ));
        let shm = PathBuf::from(format!("{}-shm", base.display()));
        let wal = PathBuf::from(format!("{}-wal", base.display()));

        let _ = fs::remove_file(&shm);
        let _ = fs::remove_file(&wal);
        let fp0 = win_watcher::read_db_fingerprint(&base);
        assert_eq!(fp0, ([0u8; 48], 0));

        let mut hdr1 = vec![0u8; 64];
        hdr1[0] = 7;
        fs::write(&shm, &hdr1).unwrap();
        let fp1 = win_watcher::read_db_fingerprint(&base);
        assert_ne!(fp1, fp0);
        assert_eq!(fp1.0[0], 7);

        // Changing bytes past offset 48 should not affect the 48-byte header slice.
        hdr1[60] = 99;
        fs::write(&shm, &hdr1).unwrap();
        assert_eq!(win_watcher::read_db_fingerprint(&base), fp1);

        // WAL length change updates the fingerprint even when SHM stays identical.
        fs::write(&wal, [1u8; 128]).unwrap();
        let fp2 = win_watcher::read_db_fingerprint(&base);
        assert_ne!(fp2, fp1);
        assert_eq!(fp2.1, 128);

        let _ = fs::remove_file(&shm);
        let _ = fs::remove_file(&wal);
    }

    #[test]
    fn extract_pid_from_launch_parses_telegram_payload() {
        let launch =
            "action=open&pid=316&session=771947796&peer=281480558050381&topic=1&monoforumpeer=0&msg=1122373";
        assert_eq!(super::extract_pid_from_launch(launch), Some(316));
        assert_eq!(super::extract_pid_from_launch("action=open&msg=42"), None);
        assert_eq!(super::extract_pid_from_launch("pid=0&action=open"), None);
    }

    #[test]
    fn extract_embedded_uri_parses_discord_and_direct_uris() {
        let discord =
            "channel:1.1....||discord://-/channels/@me/1443070381899645120/1581278496720945284";
        assert_eq!(
            super::extract_embedded_uri(discord),
            Some("discord://-/channels/@me/1443070381899645120/1581278496720945284")
        );
        assert_eq!(
            super::extract_embedded_uri("tg://resolve?domain=slate"),
            Some("tg://resolve?domain=slate")
        );
        assert_eq!(
            super::extract_embedded_uri("action=open&pid=316&peer=123"),
            None
        );
    }

    #[test]
    fn score_candidate_window_prefers_main_telegram_over_call_window() {
        let main_score =
            super::score_candidate_window("Telegram", 1200, 800, false, false, false, 316, Some(316))
                .expect("main telegram window");
        let sender_popup_score =
            super::score_candidate_window("Alex", 420, 520, false, false, false, 316, Some(316))
                .expect("untagged smaller window");
        assert!(main_score > sender_popup_score);

        // Call titles, owned popups, tool windows, and tiny windows are rejected outright.
        assert_eq!(
            super::score_candidate_window("Alex — Call", 420, 520, false, false, false, 316, Some(316)),
            None
        );
        assert_eq!(
            super::score_candidate_window("Звонок — Alex", 420, 520, false, false, false, 316, Some(316)),
            None
        );
        assert_eq!(
            super::score_candidate_window("Telegram", 420, 520, false, true, false, 316, Some(316)),
            None
        );
        assert_eq!(
            super::score_candidate_window("Telegram", 420, 520, false, false, true, 316, Some(316)),
            None
        );
        assert_eq!(
            super::score_candidate_window("Telegram", 200, 150, false, false, false, 316, Some(316)),
            None
        );
    }

    #[cfg(windows)]
    #[test]
    fn parses_telegram_lnk_toast_activator_clsid() {
        use windows::core::GUID;

        let mut lnk = vec![0xAAu8; 12];
        // FMTID_AppUserModel {9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3}
        lnk.extend_from_slice(&[
            0x55, 0x28, 0x4C, 0x9F, 0x79, 0x9F, 0x39, 0x4B, 0xA8, 0xD0, 0xE1, 0xD4, 0x2D, 0xE1,
            0xD5, 0xF3,
        ]);

        // SerializedPropertyValue for PKEY_AppUserModel_ID (prop_id = 5, VT_LPWSTR = 0x001F)
        let aumid_utf16: Vec<u16> = "Telegram.TelegramDesktop\0".encode_utf16().collect();
        let prop5_size = (17 + aumid_utf16.len() * 2) as u32;
        lnk.extend_from_slice(&prop5_size.to_le_bytes());
        lnk.extend_from_slice(&5u32.to_le_bytes());
        lnk.push(0); // reserved byte
        lnk.extend_from_slice(&0x001Fu32.to_le_bytes());
        lnk.extend_from_slice(&(aumid_utf16.len() as u32).to_le_bytes());
        for ch in aumid_utf16 {
            lnk.extend_from_slice(&ch.to_le_bytes());
        }

        // SerializedPropertyValue for PKEY_AppUserModel_ToastActivatorCLSID (prop_id = 26, VT_CLSID = 0x0048)
        // {F11932D3-6110-4BBC-9B02-B2EC07A1BD19}
        let expected_clsid = GUID::from_values(
            0xF11932D3,
            0x6110,
            0x4BBC,
            [0x9B, 0x02, 0xB2, 0xEC, 0x07, 0xA1, 0xBD, 0x19],
        );
        let prop26_size = 29u32;
        lnk.extend_from_slice(&prop26_size.to_le_bytes());
        lnk.extend_from_slice(&26u32.to_le_bytes());
        lnk.push(0); // reserved byte
        lnk.extend_from_slice(&0x0048u32.to_le_bytes());
        lnk.extend_from_slice(&expected_clsid.data1.to_le_bytes());
        lnk.extend_from_slice(&expected_clsid.data2.to_le_bytes());
        lnk.extend_from_slice(&expected_clsid.data3.to_le_bytes());
        lnk.extend_from_slice(&expected_clsid.data4);

        // End of property storage + trailing bytes
        lnk.extend_from_slice(&0u32.to_le_bytes());
        lnk.extend_from_slice(&[0x55u8; 8]);

        assert_eq!(
            super::activate::parse_lnk_toast_activator(&lnk, "Telegram.TelegramDesktop"),
            Some(expected_clsid)
        );
        assert_eq!(
            super::activate::parse_lnk_toast_activator(&lnk, "telegram.telegramdesktop"),
            Some(expected_clsid)
        );
        assert_eq!(
            super::activate::parse_lnk_toast_activator(&lnk, "Other.App"),
            None
        );

        let chan_peer = (2u64 << 48) | 1234567890;
        assert_eq!(
            super::build_telegram_channel_uri(&format!(
                "action=open&pid=316&peer={chan_peer}&topic=7&msg=55"
            ))
            .as_deref(),
            Some("tg://privatepost?channel=1234567890&post=55&thread=7")
        );
        assert_eq!(
            super::build_telegram_channel_uri(&format!(
                "action=open&pid=316&peer={chan_peer}&topic=1&msg=55"
            ))
            .as_deref(),
            Some("tg://privatepost?channel=1234567890&post=55")
        );
        let user_peer = (0u64 << 48) | 1234567890;
        assert_eq!(
            super::build_telegram_channel_uri(&format!(
                "action=open&pid=316&peer={user_peer}&msg=55"
            )),
            None
        );
    }

    #[test]
    fn extracts_exe_basename_safely() {
        assert_eq!(
            super::extract_exe_basename(r"C:\Users\Alex\AppData\Roaming\Telegram Desktop\Telegram.exe"),
            "Telegram.exe"
        );
        assert_eq!(
            super::extract_exe_basename(r#""C:/Program Files/Discord/Discord.exe""#),
            "Discord.exe"
        );
        assert_eq!(super::extract_exe_basename("  "), "");
    }

    #[test]
    fn diffs_removed_live_toast_ids_accurately() {
        use std::collections::{HashMap, HashSet};
        let now = Instant::now();
        let mut tracked: HashMap<i64, (String, Instant)> = HashMap::new();
        tracked.insert(101, ("sys-1".to_string(), now));
        tracked.insert(102, ("sys-2".to_string(), now));
        tracked.insert(103, ("sys-3".to_string(), now));

        let all_present: HashSet<i64> = [101, 102, 103, 999].into_iter().collect();
        assert_eq!(super::diff_removed_notifications(&mut tracked, &all_present), None);

        let partial: HashSet<i64> = [102].into_iter().collect();
        let removed = super::diff_removed_notifications(&mut tracked, &partial).expect("removed");
        assert!(!removed.clear_all);
        assert_eq!(removed.ids, vec!["sys-1".to_string(), "sys-3".to_string()]);
        assert_eq!(removed.system_ids, vec![101, 103]);
        assert_eq!(tracked.len(), 1);

        let empty: HashSet<i64> = HashSet::new();
        let cleared = super::diff_removed_notifications(&mut tracked, &empty).expect("cleared");
        assert!(cleared.clear_all);
        assert_eq!(cleared.ids, vec!["sys-2".to_string()]);
        assert_eq!(cleared.system_ids, vec![102]);
        assert!(tracked.is_empty());
    }

    #[test]
    fn prunes_expired_and_overflow_tracked_toasts() {
        use std::collections::HashMap;
        let now = Instant::now();
        let mut tracked: HashMap<i64, (String, Instant)> = HashMap::new();
        let expired_time = now
            .checked_sub(super::TRACKED_TOAST_TTL + Duration::from_secs(5))
            .unwrap_or(now);
        if expired_time < now {
            tracked.insert(1, ("sys-old".to_string(), expired_time));
        }
        for i in 0..(super::MAX_TRACKED_LIVE_TOASTS + 5) {
            let ts = now
                .checked_sub(Duration::from_millis((100 - i) as u64))
                .unwrap_or(now);
            tracked.insert(10 + i as i64, (format!("sys-{i}"), ts));
        }
        super::prune_tracked_live_toasts(&mut tracked, now);
        assert_eq!(tracked.len(), super::MAX_TRACKED_LIVE_TOASTS);
        assert!(!tracked.contains_key(&1));
        assert!(!tracked.contains_key(&10));
        assert!(tracked.contains_key(&(10 + (super::MAX_TRACKED_LIVE_TOASTS + 4) as i64)));
    }
}
