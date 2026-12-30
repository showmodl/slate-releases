use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};
use tauri_plugin_opener::OpenerExt;

const MAX_GAME_COVER_BYTES: u64 = 15 * 1024 * 1024;
const ALLOWED_COVER_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp"];
const AUTO_COVERS_CACHE_DIR: &str = "covers";
const AUTO_COVER_MISS_FILE: &str = "_miss.json";
const AUTO_COVER_MISS_TTL_SECS: u64 = 24 * 60 * 60;
const MAX_AUTO_COVER_BYTES: usize = 10 * 1024 * 1024;
const MIN_LOCAL_COVER_BYTES: u64 = 512;
const MAX_CONCURRENT_COVER_FETCHES: usize = 4;
const COVER_FETCH_TIMEOUT_SECS: u64 = 7;
const CUSTOM_GAMES_FILTER_FILE: &str = "custom_games_filter.json";

static IN_FLIGHT_COVERS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static MISS_CACHE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn in_flight_covers() -> &'static Mutex<HashSet<String>> {
    IN_FLIGHT_COVERS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn miss_cache_lock() -> &'static Mutex<()> {
    MISS_CACHE_LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GameCoverUpdatedPayload {
    game_id: String,
    cover_url: String,
    cover_mtime_ms: u64,
}

#[derive(Debug, Clone)]
enum CoverFetchJob {
    Steam {
        game_id: String,
        cache_stem: String,
        appid: String,
        upgrade_vertical_only: bool,
    },
    EpicDownloadUrl {
        game_id: String,
        cache_stem: String,
        url: String,
    },
    EpicLookup {
        game_id: String,
        cache_stem: String,
        namespace: String,
        item_id: String,
        artifact_id: String,
        title: String,
    },
}

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn auto_covers_cache_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_cache_dir().ok()?.join(AUTO_COVERS_CACHE_DIR);
    fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

fn sanitize_cover_cache_stem(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(96));
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
            if out.len() >= 96 {
                break;
            }
        } else {
            out.push('_');
            if out.len() >= 96 {
                break;
            }
        }
    }
    let trimmed = out.trim_matches('_').to_string();
    if trimmed.is_empty() {
        let mut h: u64 = 0xcbf29ce484222325;
        for b in raw.bytes() {
            h ^= b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        format!("cover_{h:016x}")
    } else {
        trimmed
    }
}

fn detect_image_mime(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.len() < 12 {
        return None;
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some(("image/jpeg", "jpg"));
    }
    if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some(("image/png", "png"));
    }
    if bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Some(("image/webp", "webp"));
    }
    None
}

fn find_cached_auto_cover(cache_dir: &Path, stem: &str) -> Option<crate::image_cache::AssetFileRef> {
    for ext in ["jpg", "jpeg", "png", "webp"] {
        let cand = cache_dir.join(format!("{stem}.{ext}"));
        if !cand.is_file() {
            continue;
        }
        let Ok(meta) = fs::metadata(&cand) else {
            continue;
        };
        if meta.len() < 64 || meta.len() > MAX_AUTO_COVER_BYTES as u64 {
            continue;
        }
        if let Some(asset) = crate::image_cache::asset_ref_for_path(&cand) {
            return Some(asset);
        }
    }
    None
}

fn cache_steam_local_cover(
    cache_dir: &Path,
    stem: &str,
    src_path: &Path,
) -> Option<crate::image_cache::AssetFileRef> {
    let meta = fs::metadata(src_path).ok()?;
    if meta.len() < MIN_LOCAL_COVER_BYTES || meta.len() > MAX_GAME_COVER_BYTES {
        return None;
    }
    let bytes = fs::read(src_path).ok()?;
    detect_image_mime(&bytes)?;
    crate::image_cache::save_compressed_cover_atomic(cache_dir, stem, &bytes)
}

fn save_cached_auto_cover(
    cache_dir: &Path,
    stem: &str,
    bytes: &[u8],
) -> Option<crate::image_cache::AssetFileRef> {
    if bytes.len() < 64 || bytes.len() > MAX_AUTO_COVER_BYTES {
        return None;
    }
    detect_image_mime(bytes)?;
    crate::image_cache::save_compressed_cover_atomic(cache_dir, stem, bytes)
}

fn read_miss_cache(cache_dir: &Path) -> HashMap<String, u64> {
    let path = cache_dir.join(AUTO_COVER_MISS_FILE);
    let Ok(raw) = fs::read_to_string(path) else {
        return HashMap::new();
    };
    serde_json::from_str::<HashMap<String, u64>>(&raw).unwrap_or_default()
}

fn is_cover_miss_fresh(cache_dir: &Path, game_id: &str) -> bool {
    let _guard = miss_cache_lock().lock().unwrap_or_else(|e| e.into_inner());
    let map = read_miss_cache(cache_dir);
    if let Some(&ts) = map.get(game_id) {
        return now_epoch_secs().saturating_sub(ts) < AUTO_COVER_MISS_TTL_SECS;
    }
    false
}

fn record_cover_miss(cache_dir: &Path, game_id: &str) {
    let _guard = miss_cache_lock().lock().unwrap_or_else(|e| e.into_inner());
    let now = now_epoch_secs();
    let mut map = read_miss_cache(cache_dir);
    map.retain(|_, ts| now.saturating_sub(*ts) < AUTO_COVER_MISS_TTL_SECS);
    map.insert(game_id.to_string(), now);
    if let Ok(json) = serde_json::to_string(&map) {
        let _ = fs::create_dir_all(cache_dir);
        let _ = fs::write(cache_dir.join(AUTO_COVER_MISS_FILE), json);
    }
}

fn clear_cover_miss(cache_dir: &Path, game_id: &str) {
    let _guard = miss_cache_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut map = read_miss_cache(cache_dir);
    if map.remove(game_id).is_some()
        && let Ok(json) = serde_json::to_string(&map)
    {
        let _ = fs::write(cache_dir.join(AUTO_COVER_MISS_FILE), json);
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct CustomGamesFilterDisk {
    exe_names: Vec<String>,
    install_dirs: Vec<String>,
}

#[derive(Default)]
struct RegisteredGamesFilter {
    scanned_exes: Vec<String>,
    scanned_dirs: Vec<String>,
    custom_exes: Vec<String>,
    custom_dirs: Vec<String>,
    /// Normalized lowercase full `.exe` paths and `.exe` filenames.
    exe_set: HashSet<String>,
    /// Deduplicated normalized lowercase install root dirs ending with `\`.
    install_dirs: Vec<String>,
}

impl RegisteredGamesFilter {
    fn rebuild(&mut self) {
        let mut exe_set = HashSet::new();
        let mut install_dirs = Vec::new();
        let mut seen_dirs = HashSet::new();

        for raw in self.scanned_exes.iter().chain(self.custom_exes.iter()) {
            let norm_path = normalize_win_path(raw);
            if norm_path.ends_with(".exe") && norm_path.contains('\\') {
                exe_set.insert(norm_path.clone());
            }
            if let Some(exe_name) = normalize_exe_filename(raw) {
                exe_set.insert(exe_name);
            }
            for dir in extract_candidate_dirs_from_exe_path(raw) {
                if seen_dirs.insert(dir.clone()) {
                    install_dirs.push(dir);
                }
            }
        }

        for raw in self.scanned_dirs.iter().chain(self.custom_dirs.iter()) {
            if let Some(dir) = normalize_game_install_dir(raw) {
                if seen_dirs.insert(dir.clone()) {
                    install_dirs.push(dir);
                }
            }
        }

        self.exe_set = exe_set;
        self.install_dirs = install_dirs;
    }
}

static REGISTERED_GAMES_FILTER: OnceLock<Mutex<RegisteredGamesFilter>> = OnceLock::new();

fn games_filter_lock() -> &'static Mutex<RegisteredGamesFilter> {
    REGISTERED_GAMES_FILTER.get_or_init(|| Mutex::new(RegisteredGamesFilter::default()))
}

pub fn normalize_win_path(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let mut s = trimmed.replace('/', "\\");
    let lower_prefix = s.to_ascii_lowercase();
    if lower_prefix.starts_with(r"\\?\unc\") {
        s = format!(r"\\{}", &s[8..]);
    } else if lower_prefix.starts_with(r"\\?\") || lower_prefix.starts_with(r"\??\") {
        s = s[4..].to_string();
    }

    let is_unc = s.starts_with(r"\\");
    let mut collapsed = String::with_capacity(s.len());
    let mut prev_slash = false;
    for ch in s.chars() {
        if ch == '\\' {
            if !prev_slash {
                collapsed.push('\\');
                prev_slash = true;
            }
        } else {
            collapsed.push(ch);
            prev_slash = false;
        }
    }
    if is_unc {
        let rest = collapsed.trim_start_matches('\\');
        collapsed = format!(r"\\{rest}");
    }
    collapsed.to_lowercase()
}

pub fn normalize_exe_filename(raw: &str) -> Option<String> {
    let norm = normalize_win_path(raw);
    if norm.is_empty() {
        return None;
    }
    let name = norm.rsplit('\\').next().unwrap_or(&norm).trim();
    if name.is_empty() {
        return None;
    }
    if name.ends_with(".exe") {
        Some(name.to_string())
    } else if !name.contains('.') {
        // Bare process stem from Windows audio sessions (e.g. "fortniteclient-win64-shipping").
        Some(format!("{name}.exe"))
    } else {
        None
    }
}

pub fn normalize_game_install_dir(raw: &str) -> Option<String> {
    let norm = normalize_win_path(raw);
    let trimmed = norm.trim_end_matches('\\');
    // Skip empty strings, drive roots ("c:") and non-Windows paths without separator.
    if trimmed.len() <= 3 || !trimmed.contains('\\') {
        return None;
    }
    if trimmed == r"c:\windows" || trimmed.starts_with(r"c:\windows\") {
        return None;
    }
    // Skip user profile root ("c:\users\<name>").
    if trimmed.starts_with(r"c:\users\") && trimmed.matches('\\').count() == 2 {
        return None;
    }
    let leaf = trimmed.rsplit('\\').next().unwrap_or("");
    if matches!(
        leaf,
        "desktop"
            | "рабочий стол"
            | "downloads"
            | "загрузки"
            | "documents"
            | "документы"
            | "windows"
            | "system32"
            | "syswow64"
            | "program files"
            | "program files (x86)"
            | "programdata"
            | "appdata"
            | "local"
            | "roaming"
            | "programs"
            | "users"
            | "common"
            | "steamapps"
            | "steam"
            | "epic games"
            | "games"
            | "игры"
            | "temp"
            | "tmp"
    ) {
        return None;
    }
    Some(format!("{trimmed}\\"))
}

fn extract_candidate_dirs_from_exe_path(raw_exe: &str) -> Vec<String> {
    let norm = normalize_win_path(raw_exe);
    let Some(slash_idx) = norm.rfind('\\') else {
        return Vec::new();
    };
    let parent = &norm[..slash_idx];
    let mut out = Vec::new();
    if let Some(dir) = normalize_game_install_dir(parent) {
        out.push(dir);
    }
    for marker in [r"\binaries\", r"\bin\"] {
        if let Some(idx) = norm.find(marker) {
            if let Some(root) = normalize_game_install_dir(&norm[..idx]) {
                out.push(root);
            }
        }
    }
    out
}

pub fn update_scanned_games_filter(exe_names: Vec<String>, install_dirs: Vec<String>) {
    let Ok(mut guard) = games_filter_lock().lock() else {
        return;
    };
    guard.scanned_exes = exe_names;
    guard.scanned_dirs = install_dirs;
    guard.rebuild();
}

pub fn update_frontend_games_filter(exe_names: Vec<String>, install_dirs: Vec<String>) {
    let Ok(mut guard) = games_filter_lock().lock() else {
        return;
    };
    guard.custom_exes = exe_names;
    guard.custom_dirs = install_dirs;
    guard.rebuild();
}

fn custom_games_filter_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|d| d.join(CUSTOM_GAMES_FILTER_FILE))
}

pub fn init_custom_games_filter_from_disk(app: &tauri::AppHandle) {
    let Some(path) = custom_games_filter_path(app) else {
        return;
    };
    let Ok(raw) = fs::read_to_string(&path) else {
        return;
    };
    match serde_json::from_str::<CustomGamesFilterDisk>(&raw) {
        Ok(data) => update_frontend_games_filter(data.exe_names, data.install_dirs),
        Err(err) => eprintln!("Slate: {} повреждён ({err}), пропуск", path.display()),
    }
}

fn save_custom_games_filter_to_disk(
    app: &tauri::AppHandle,
    exe_names: &[String],
    install_dirs: &[String],
) {
    let Some(path) = custom_games_filter_path(app) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let payload = CustomGamesFilterDisk {
        exe_names: exe_names.to_vec(),
        install_dirs: install_dirs.to_vec(),
    };
    let Ok(bytes) = serde_json::to_vec_pretty(&payload) else {
        return;
    };
    let tmp_path = path.with_extension("json.tmp");
    let wrote_tmp = File::create(&tmp_path)
        .and_then(|mut f| {
            f.write_all(&bytes)?;
            let _ = f.sync_all();
            Ok(())
        })
        .is_ok();
    if wrote_tmp {
        if fs::rename(&tmp_path, &path).is_err() {
            let _ = fs::remove_file(&tmp_path);
            let _ = fs::write(&path, &bytes);
        }
    } else {
        let _ = fs::write(&path, &bytes);
    }
}

pub fn is_process_registered_game(proc_stem: &str, full_exe_path: Option<&str>) -> bool {
    let full_norm = full_exe_path.map(normalize_win_path).unwrap_or_default();
    let exe_from_path = if !full_norm.is_empty() {
        normalize_exe_filename(&full_norm)
    } else {
        None
    };
    let exe_from_stem = normalize_exe_filename(proc_stem);

    let Ok(guard) = games_filter_lock().lock() else {
        return false;
    };

    if !full_norm.is_empty() && guard.exe_set.contains(&full_norm) {
        return true;
    }
    if exe_from_path
        .as_deref()
        .is_some_and(|n| guard.exe_set.contains(n))
    {
        return true;
    }
    if exe_from_stem
        .as_deref()
        .is_some_and(|n| guard.exe_set.contains(n))
    {
        return true;
    }
    if !full_norm.is_empty()
        && guard
            .install_dirs
            .iter()
            .any(|dir| full_norm.starts_with(dir))
    {
        return true;
    }

    false
}

#[tauri::command]
pub fn set_registered_games_filter(
    app: tauri::AppHandle,
    exe_names: Vec<String>,
    install_dirs: Vec<String>,
) {
    save_custom_games_filter_to_disk(&app, &exe_names, &install_dirs);
    update_frontend_games_filter(exe_names, install_dirs);
}

#[derive(Debug, Clone, Serialize)]
pub struct GameInfo {
    pub id: String,
    pub title: String,
    pub platform: String,
    pub launch_uri: String,
    pub cover_url: String,
    #[serde(default)]
    pub cover_mtime_ms: u64,
    pub icon_url: String,
    pub exe_path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomGamePick {
    pub path: String,
    pub suggested_name: String,
    pub icon_data_url: Option<String>,
}

fn extract_acf_value(line: &str, key: &str) -> Option<String> {
    let needle = format!("\"{}\"", key);
    let pos = line.find(&needle)? + needle.len();
    let rest = &line[pos..];
    let start = rest.find('"')? + 1;
    let after = &rest[start..];
    let end = after.find('"')?;
    Some(after[..end].to_string())
}

#[cfg(windows)]
fn expand_common_env_vars(raw: &str) -> String {
    let mut out = raw.to_string();
    for var in [
        "PROGRAMDATA",
        "LOCALAPPDATA",
        "APPDATA",
        "ALLUSERSPROFILE",
        "USERPROFILE",
    ] {
        let needle = format!("%{var}%");
        if out.to_ascii_uppercase().contains(&needle) {
            if let Ok(val) = std::env::var(var) {
                let mut rebuilt = String::with_capacity(out.len() + val.len());
                let mut rest = out.as_str();
                while let Some(pos) = rest.to_ascii_uppercase().find(&needle) {
                    rebuilt.push_str(&rest[..pos]);
                    rebuilt.push_str(&val);
                    rest = &rest[pos + needle.len()..];
                }
                rebuilt.push_str(rest);
                out = rebuilt;
            }
        }
    }
    out
}

#[cfg(windows)]
fn query_reg_sz(key: &str, value_name: &str) -> Option<String> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE,
        KEY_READ, REG_EXPAND_SZ, REG_SZ, REG_VALUE_TYPE,
    };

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

    let (root, subkey_str) = if let Some(rest) = key.strip_prefix("HKLM\\") {
        (HKEY_LOCAL_MACHINE, rest)
    } else if let Some(rest) = key.strip_prefix("HKCU\\") {
        (HKEY_CURRENT_USER, rest)
    } else {
        return None;
    };

    let subkey: Vec<u16> = subkey_str.encode_utf16().chain(std::iter::once(0)).collect();
    let val_w: Vec<u16> = value_name.encode_utf16().chain(std::iter::once(0)).collect();

    let mut hkey = HKEY::default();
    let open_res = unsafe { RegOpenKeyExW(root, PCWSTR(subkey.as_ptr()), 0, KEY_READ, &mut hkey) };
    if open_res != ERROR_SUCCESS {
        return None;
    }
    let _guard = RegKeyGuard(hkey);

    let mut val_type = REG_VALUE_TYPE(0);
    let mut byte_len: u32 = 0;
    let size_res = unsafe {
        RegQueryValueExW(
            hkey,
            PCWSTR(val_w.as_ptr()),
            None,
            Some(&mut val_type),
            None,
            Some(&mut byte_len),
        )
    };
    if size_res != ERROR_SUCCESS || byte_len == 0 {
        return None;
    }
    if val_type != REG_SZ && val_type != REG_EXPAND_SZ {
        return None;
    }

    let mut buf = vec![0u8; byte_len as usize];
    let read_res = unsafe {
        RegQueryValueExW(
            hkey,
            PCWSTR(val_w.as_ptr()),
            None,
            Some(&mut val_type),
            Some(buf.as_mut_ptr()),
            Some(&mut byte_len),
        )
    };
    if read_res != ERROR_SUCCESS {
        return None;
    }

    let u16_len = (byte_len as usize) / 2;
    let mut wide = Vec::with_capacity(u16_len);
    for chunk in buf[..u16_len * 2].chunks_exact(2) {
        wide.push(u16::from_le_bytes([chunk[0], chunk[1]]));
    }
    while wide.last() == Some(&0) {
        wide.pop();
    }

    let raw = String::from_utf16_lossy(&wide);
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        return None;
    }
    let expanded = if val_type == REG_EXPAND_SZ || trimmed.contains('%') {
        expand_common_env_vars(trimmed)
    } else {
        trimmed.to_string()
    };
    let clean = expanded.trim().trim_matches('"').replace('/', "\\");
    (!clean.is_empty()).then_some(clean)
}

#[cfg(not(windows))]
fn query_reg_sz(_key: &str, _value_name: &str) -> Option<String> {
    None
}

fn registry_steam_path() -> Option<PathBuf> {
    query_reg_sz(r"HKCU\Software\Valve\Steam", "SteamPath").map(PathBuf::from)
}

fn steam_base_path() -> Option<PathBuf> {
    if let Some(path) = registry_steam_path() {
        return Some(path);
    }
    let fallback = PathBuf::from(r"C:\Program Files (x86)\Steam");
    if fallback.exists() {
        Some(fallback)
    } else {
        None
    }
}

fn collect_library_folders(steam_path: &Path) -> Vec<PathBuf> {
    let mut folders: Vec<PathBuf> = vec![steam_path.to_path_buf()];
    let vdf_path = steam_path.join("steamapps").join("libraryfolders.vdf");
    if let Ok(text) = fs::read_to_string(&vdf_path) {
        for line in text.lines() {
            if line.contains("\"path\"") {
                if let Some(value) = extract_acf_value(line, "path") {
                    let folder = PathBuf::from(value.replace("\\\\", "\\"));
                    if !folders.contains(&folder) {
                        folders.push(folder);
                    }
                }
            }
        }
    }
    folders
}

fn classify_steam_cover_filename(file_name: &str, appid: &str) -> Option<(u8, bool)> {
    let low = file_name.to_ascii_lowercase();
    let ext_ok = low.ends_with(".jpg")
        || low.ends_with(".jpeg")
        || low.ends_with(".png")
        || low.ends_with(".webp");
    if !ext_ok {
        return None;
    }
    let stem = low.rsplit_once('.').map(|(s, _)| s).unwrap_or(&low);
    let prefix = format!("{appid}_").to_ascii_lowercase();
    let normalized = stem.strip_prefix(&prefix).unwrap_or(stem);

    if normalized.starts_with("library_hero") || normalized.starts_with("logo") {
        return None;
    }
    if normalized.starts_with("library_600x900") {
        let exact = normalized == "library_600x900" || normalized == "library_600x900_2x";
        return Some((1, exact));
    }
    if normalized.starts_with("library_capsule") {
        let exact = normalized == "library_capsule" || normalized == "library_capsule_2x";
        return Some((2, exact));
    }
    if normalized.starts_with("library_header") || normalized.starts_with("header") {
        let exact = normalized == "library_header" || normalized == "header";
        return Some((3, exact));
    }
    None
}

fn find_steam_local_cover(librarycache_dir: &Path, appid: &str) -> Option<(PathBuf, u8)> {
    if !librarycache_dir.is_dir() || appid.trim().is_empty() {
        return None;
    }
    let mut best: Option<(u8, bool, u64, PathBuf)> = None;
    let mut consider = |path: PathBuf, file_name: &str| {
        let Some((prio, exact)) = classify_steam_cover_filename(file_name, appid) else {
            return;
        };
        let Ok(meta) = fs::metadata(&path) else {
            return;
        };
        if !meta.is_file() || meta.len() < MIN_LOCAL_COVER_BYTES || meta.len() > MAX_GAME_COVER_BYTES {
            return;
        }
        let len = meta.len();
        let better = match &best {
            None => true,
            Some((bp, be, bl, _)) => {
                prio < *bp
                    || (prio == *bp && exact && !*be)
                    || (prio == *bp && exact == *be && len > *bl)
            }
        };
        if better {
            best = Some((prio, exact, len, path));
        }
    };

    // Classic flat layout: appcache/librarycache/{appid}_*.jpg
    let prefix = format!("{appid}_").to_ascii_lowercase();
    for ext in ["jpg", "jpeg", "png", "webp"] {
        for kind in ["library_600x900", "library_capsule", "header"] {
            let name = format!("{appid}_{kind}.{ext}");
            let cand = librarycache_dir.join(&name);
            if cand.is_file() {
                consider(cand, &name);
            }
        }
    }
    if let Ok(rd) = fs::read_dir(librarycache_dir) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.to_ascii_lowercase().starts_with(&prefix) {
                consider(entry.path(), &name);
            }
        }
    }

    // Modern nested layout (2024-2026): appcache/librarycache/{appid}/[{hash}/]library_600x900*.jpg
    let app_dir = librarycache_dir.join(appid);
    if app_dir.is_dir() {
        let mut stack: Vec<(PathBuf, u8)> = vec![(app_dir, 0)];
        while let Some((dir, depth)) = stack.pop() {
            let Ok(rd) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in rd.flatten() {
                let path = entry.path();
                let Ok(ft) = entry.file_type() else {
                    continue;
                };
                if ft.is_dir() {
                    if depth < 3 {
                        stack.push((path, depth + 1));
                    }
                } else if ft.is_file() {
                    let fname = entry.file_name().to_string_lossy().into_owned();
                    consider(path, &fname);
                }
            }
        }
    }

    best.map(|(prio, _, _, path)| (path, prio))
}

fn scan_steam_games_with_dirs(cache_dir: Option<&Path>) -> (Vec<GameInfo>, Vec<String>, Vec<CoverFetchJob>) {
    let mut games = Vec::new();
    let mut install_dirs = Vec::new();
    let mut cover_jobs = Vec::new();
    let Some(steam_path) = steam_base_path() else {
        return (games, install_dirs, cover_jobs);
    };
    let librarycache_dir = steam_path.join("appcache").join("librarycache");

    for library in collect_library_folders(&steam_path) {
        let steamapps = library.join("steamapps");
        let Ok(entries) = fs::read_dir(&steamapps) else {
            continue;
        };

        for entry in entries.flatten() {
            let manifest = entry.path();
            let Some(file_name) = manifest.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !file_name.starts_with("appmanifest_") || !file_name.ends_with(".acf") {
                continue;
            }

            let Ok(text) = fs::read_to_string(&manifest) else {
                continue;
            };

            let mut appid: Option<String> = None;
            let mut name: Option<String> = None;
            let mut installdir: Option<String> = None;
            for line in text.lines() {
                if appid.is_none() {
                    appid = extract_acf_value(line, "appid");
                }
                if name.is_none() {
                    name = extract_acf_value(line, "name");
                }
                if installdir.is_none() {
                    installdir = extract_acf_value(line, "installdir");
                }
            }

            let Some(appid) = appid else {
                continue;
            };
            if appid == "228980" {
                continue;
            }

            let mut full_dir_opt: Option<PathBuf> = None;
            if let Some(dir_name) = installdir.filter(|s| !s.trim().is_empty()) {
                let full_dir = steamapps.join("common").join(dir_name.trim());
                install_dirs.push(full_dir.to_string_lossy().into_owned());
                full_dir_opt = Some(full_dir);
            }

            let title = name.unwrap_or_else(|| format!("App {}", appid));
            let game_id = format!("steam_{}", appid);
            let cache_stem = sanitize_cover_cache_stem(&game_id);

            let local_hit = find_steam_local_cover(&librarycache_dir, &appid);
            let mut cover_url = String::new();
            let mut cover_mtime_ms: u64 = 0;
            let mut icon_url = String::new();

            match local_hit {
                Some((path, prio)) if prio <= 2 => {
                    if let Some(cdir) = cache_dir {
                        if let Some(cached) = find_cached_auto_cover(cdir, &cache_stem) {
                            cover_url = cached.path;
                            cover_mtime_ms = cached.mtime_ms;
                        } else if let Some(cached) = cache_steam_local_cover(cdir, &cache_stem, &path) {
                            cover_url = cached.path;
                            cover_mtime_ms = cached.mtime_ms;
                        }
                    }
                }
                _ => {
                    if let Some(cdir) = cache_dir
                        && let Some(cached) = find_cached_auto_cover(cdir, &cache_stem)
                    {
                        cover_url = cached.path;
                        cover_mtime_ms = cached.mtime_ms;
                    } else if let Some((path, _)) = local_hit
                        && let Some(cdir) = cache_dir
                        && let Some(cached) = cache_steam_local_cover(
                            cdir,
                            &format!("{cache_stem}_hdr"),
                            &path,
                        )
                    {
                        cover_url = cached.path;
                        cover_mtime_ms = cached.mtime_ms;
                        cover_jobs.push(CoverFetchJob::Steam {
                            game_id: game_id.clone(),
                            cache_stem,
                            appid: appid.clone(),
                            upgrade_vertical_only: true,
                        });
                    } else {
                        cover_jobs.push(CoverFetchJob::Steam {
                            game_id: game_id.clone(),
                            cache_stem,
                            appid: appid.clone(),
                            upgrade_vertical_only: false,
                        });
                    }
                }
            }

            let mut exe_path = String::new();
            if cover_url.is_empty()
                && let Some(ref fdir) = full_dir_opt
                && fdir.is_dir()
                && let Some(found_exe) = find_best_game_exe_in_dir(fdir)
            {
                if let Some(icon) = crate::system_app::extract_path_icon_data_url(&found_exe) {
                    icon_url = icon;
                }
                exe_path = found_exe;
            }

            games.push(GameInfo {
                id: game_id,
                title,
                platform: "Steam".to_string(),
                launch_uri: format!("steam://rungameid/{}", appid),
                cover_url,
                cover_mtime_ms,
                icon_url,
                exe_path,
            });
        }
    }

    (games, install_dirs, cover_jobs)
}

fn program_data_dir() -> PathBuf {
    std::env::var_os("PROGRAMDATA")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"))
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity((input.len() * 3) / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;

    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            break;
        }
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return None,
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Some(out)
}

fn pick_catalog_cover(item: &Value) -> String {
    let Some(images) = item.get("keyImages").and_then(|v| v.as_array()) else {
        return String::new();
    };
    let preferred = [
        "DieselGameBoxTall",
        "OfferImageTall",
        "Thumbnail",
        "DieselGameBox",
        "Featured",
    ];
    for kind in preferred {
        for img in images {
            if img
                .get("type")
                .and_then(|v| v.as_str())
                .is_some_and(|t| t.eq_ignore_ascii_case(kind))
                && let Some(url) = img.get("url").and_then(|v| v.as_str())
                && !url.trim().is_empty()
            {
                return url.trim().to_string();
            }
        }
    }
    for img in images {
        let kind = img.get("type").and_then(|v| v.as_str()).unwrap_or_default();
        if kind.to_ascii_lowercase().contains("logo") || kind.to_ascii_lowercase().contains("icon") {
            continue;
        }
        if let Some(url) = img.get("url").and_then(|v| v.as_str())
            && !url.trim().is_empty()
        {
            return url.trim().to_string();
        }
    }
    String::new()
}

fn insert_epic_catalog_item(
    item: &Value,
    outer_key: Option<&str>,
    map: &mut HashMap<String, (String, String)>,
) {
    let title = item
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .trim()
        .to_string();
    let cover = pick_catalog_cover(item);
    if title.is_empty() && cover.is_empty() {
        return;
    }

    let mut insert_key = |k: &str| {
        let trimmed = k.trim();
        if trimmed.is_empty() {
            return;
        }
        match map.get_mut(trimmed) {
            Some((existing_t, existing_c)) => {
                if existing_t.is_empty() && !title.is_empty() {
                    *existing_t = title.clone();
                }
                if existing_c.is_empty() && !cover.is_empty() {
                    *existing_c = cover.clone();
                }
            }
            None => {
                map.insert(trimmed.to_string(), (title.clone(), cover.clone()));
            }
        }
    };

    if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
        insert_key(id);
    }
    if let Some(ok) = outer_key {
        insert_key(ok);
    }
    if let Some(releases) = item.get("releaseInfo").and_then(|v| v.as_array()) {
        for rel in releases {
            if let Some(app_id) = rel.get("appId").and_then(|v| v.as_str()) {
                insert_key(app_id);
            }
        }
    }
    // Index main games (without mainGameItem) by namespace as a last-resort lookup key.
    let is_dlc = item.get("mainGameItem").is_some_and(|v| !v.is_null());
    if !is_dlc
        && let Some(ns) = item.get("namespace").and_then(|v| v.as_str())
        && !ns.trim().is_empty()
    {
        let ns_key = format!("ns:{}", ns.trim().to_ascii_lowercase());
        map.entry(ns_key).or_insert((title, cover));
    }
}

fn load_epic_eglv2_catalog_cache_from_str(
    raw: &str,
    map: &mut HashMap<String, (String, String)>,
) {
    let clean = raw.trim_start_matches('\u{feff}');
    let Ok(val) = serde_json::from_str::<Value>(clean) else {
        return;
    };
    if let Some(arr) = val.as_array() {
        for item in arr {
            insert_epic_catalog_item(item, None, map);
        }
        return;
    }
    if let Some(obj) = val.get("items").and_then(|v| v.as_object()) {
        for (k, entry) in obj {
            let item = entry.get("item").filter(|v| v.is_object()).unwrap_or(entry);
            insert_epic_catalog_item(item, Some(k), map);
        }
    }
}

fn load_epic_eglv2_catalog_caches(
    app_data_paths: &[PathBuf],
    map: &mut HashMap<String, (String, String)>,
) {
    let mut roots: Vec<PathBuf> = Vec::new();
    for p in app_data_paths {
        roots.push(p.clone());
        if let Some(parent) = p.parent() {
            roots.push(parent.to_path_buf());
        }
    }
    if let Some(local_app) = std::env::var_os("LOCALAPPDATA").filter(|s| !s.is_empty()) {
        roots.push(PathBuf::from(local_app).join("com.epicgames.eglv2"));
    } else if let Some(user_profile) = std::env::var_os("USERPROFILE").filter(|s| !s.is_empty()) {
        roots.push(
            PathBuf::from(user_profile)
                .join("AppData")
                .join("Local")
                .join("com.epicgames.eglv2"),
        );
    }

    let mut seen = HashSet::new();
    for root in roots {
        let mut candidates = vec![root.join("cache").join("prod").join("catalog-cache.json")];
        let cache_dir = root.join("cache");
        if let Ok(rd) = fs::read_dir(&cache_dir) {
            for entry in rd.flatten() {
                let sub = entry.path();
                if sub.is_dir() {
                    candidates.push(sub.join("catalog-cache.json"));
                }
            }
        }
        for path in candidates {
            let key = normalize_path_key(&path.to_string_lossy());
            if key.is_empty() || !seen.insert(key) || !path.is_file() {
                continue;
            }
            if let Ok(bytes) = fs::read(&path) {
                let text = String::from_utf8_lossy(&bytes);
                load_epic_eglv2_catalog_cache_from_str(&text, map);
            }
        }
    }
}

fn lookup_epic_catalog<'a>(
    catalog: &'a HashMap<String, (String, String)>,
    item_id: &str,
    extra_item_id: Option<&str>,
    artifact_id: &str,
    namespace: &str,
) -> Option<&'a (String, String)> {
    let candidates = [
        (!item_id.is_empty()).then_some(item_id),
        extra_item_id.filter(|s| !s.is_empty()),
        (!artifact_id.is_empty()).then_some(artifact_id),
    ];
    for cand in candidates.into_iter().flatten() {
        if let Some(entry) = catalog.get(cand)
            && !entry.1.is_empty()
        {
            return Some(entry);
        }
    }
    if !namespace.is_empty() {
        let ns_key = format!("ns:{}", namespace.to_ascii_lowercase());
        if let Some(entry) = catalog.get(&ns_key)
            && !entry.1.is_empty()
        {
            return Some(entry);
        }
    }
    for cand in candidates.into_iter().flatten() {
        if let Some(entry) = catalog.get(cand) {
            return Some(entry);
        }
    }
    if !namespace.is_empty() {
        let ns_key = format!("ns:{}", namespace.to_ascii_lowercase());
        if let Some(entry) = catalog.get(&ns_key) {
            return Some(entry);
        }
    }
    None
}

fn load_epic_catalog_cache_from_data_dir(
    data_dir: &Path,
    map: &mut HashMap<String, (String, String)>,
) {
    let cache_path = data_dir.join("Catalog").join("catcache.bin");
    let Ok(raw_bytes) = fs::read(&cache_path) else {
        return;
    };
    let raw = String::from_utf8_lossy(&raw_bytes);
    let Some(bytes) = decode_base64(raw.trim()) else {
        return;
    };
    let text = String::from_utf8_lossy(&bytes);
    let clean = text.trim_start_matches('\u{feff}');
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(clean) else {
        return;
    };

    for item in items {
        insert_epic_catalog_item(&item, None, map);
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EpicScanDiagnostics {
    pub checked_manifest_dirs: Vec<String>,
    pub existing_manifest_dirs: Vec<String>,
    pub checked_dat_paths: Vec<String>,
    pub existing_dat_paths: Vec<String>,
    pub checked_eglv2_paths: Vec<String>,
    pub existing_eglv2_paths: Vec<String>,
    pub item_files_found: usize,
    pub dat_entries_found: usize,
    pub eglv2_entries_found: usize,
    pub games_found: usize,
    pub skipped_reasons: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CustomGameInspect {
    pub path: String,
    pub args: String,
    pub work_dir: String,
    pub suggested_name: String,
    pub icon_data_url: Option<String>,
}

static LAST_EPIC_DIAG: OnceLock<Mutex<Option<EpicScanDiagnostics>>> = OnceLock::new();

fn epic_diag_slot() -> &'static Mutex<Option<EpicScanDiagnostics>> {
    LAST_EPIC_DIAG.get_or_init(|| Mutex::new(None))
}

fn store_epic_scan_diagnostics(diag: EpicScanDiagnostics) {
    if let Ok(mut guard) = epic_diag_slot().lock() {
        *guard = Some(diag);
    }
}

pub fn get_epic_scan_diagnostics() -> EpicScanDiagnostics {
    if let Ok(guard) = epic_diag_slot().lock() {
        if let Some(cached) = guard.as_ref() {
            return cached.clone();
        }
    }
    let _ = scan_epic_games_with_dirs(None);
    epic_diag_slot()
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .unwrap_or_default()
}

fn bump_skip_reason(map: &mut HashMap<&'static str, usize>, reason: &'static str) {
    *map.entry(reason).or_insert(0) += 1;
}

fn format_skip_reasons(map: HashMap<&'static str, usize>) -> Vec<String> {
    let mut entries: Vec<(&'static str, usize)> = map.into_iter().collect();
    entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(b.0)));
    entries.into_iter().map(|(k, v)| format!("{k}: {v}")).collect()
}

fn collect_epic_registry_app_data_paths() -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for (key, val_name) in [
        (r"HKLM\SOFTWARE\WOW6432Node\Epic Games\EpicGamesLauncher", "AppDataPath"),
        (r"HKLM\SOFTWARE\Epic Games\EpicGamesLauncher", "AppDataPath"),
        (r"HKCU\Software\Epic Games\EpicGamesLauncher", "AppDataPath"),
        (r"HKCU\SOFTWARE\Epic Games\EOS", "AppDataPath"),
    ] {
        if let Some(reg_val) = query_reg_sz(key, val_name) {
            let norm = normalize_path_key(&reg_val);
            if !norm.is_empty() && seen.insert(norm) {
                out.push(PathBuf::from(reg_val));
            }
        }
    }
    out
}

fn collect_epic_manifest_dirs_with_checked(app_data_paths: &[PathBuf]) -> (Vec<PathBuf>, Vec<String>) {
    let mut raw_candidates: Vec<PathBuf> = Vec::new();

    for base in app_data_paths {
        if base
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("Manifests"))
        {
            raw_candidates.push(base.clone());
        } else {
            raw_candidates.push(base.join("Manifests"));
            raw_candidates.push(base.clone());
        }
    }

    for (key, val_name) in [
        (r"HKCU\SOFTWARE\Epic Games\EOS", "ModSdkMetadataDir"),
        (r"HKCU\Software\Epic Games\EpicGamesLauncher", "ModSdkMetadataDir"),
    ] {
        if let Some(reg_val) = query_reg_sz(key, val_name) {
            let base = PathBuf::from(&reg_val);
            raw_candidates.push(base.clone());
            raw_candidates.push(base.join("Manifests"));
            if let Some(parent) = base.parent() {
                raw_candidates.push(parent.join("Manifests"));
            }
        }
    }

    let mut roots = vec![program_data_dir(), PathBuf::from(r"C:\ProgramData")];
    if let Some(all_users) = std::env::var_os("ALLUSERSPROFILE").filter(|s| !s.is_empty()) {
        roots.push(PathBuf::from(all_users));
    }
    for root in roots {
        raw_candidates.push(
            root.join("Epic")
                .join("EpicGamesLauncher")
                .join("Data")
                .join("Manifests"),
        );
    }

    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA").filter(|s| !s.is_empty()) {
        let local = PathBuf::from(local_app_data);
        raw_candidates.push(
            local
                .join("Epic")
                .join("EpicGamesLauncher")
                .join("Data")
                .join("Manifests"),
        );
        raw_candidates.push(local.join("EpicGamesLauncher").join("Saved").join("Config"));
    }

    let mut seen = HashSet::new();
    let mut checked = Vec::new();
    let mut dirs = Vec::new();
    for cand in raw_candidates {
        let key = normalize_path_key(&cand.to_string_lossy());
        if key.is_empty() || !seen.insert(key) {
            continue;
        }
        checked.push(cand.to_string_lossy().into_owned());
        if cand.is_dir() {
            dirs.push(cand);
        }
    }
    (dirs, checked)
}

fn json_str<'a>(value: &'a Value, key: &str) -> &'a str {
    value
        .get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
}

fn normalize_path_key(path: &str) -> String {
    path.trim()
        .trim_end_matches(['\\', '/'])
        .replace('/', "\\")
        .to_ascii_lowercase()
}

fn normalize_install_location(raw: &str) -> String {
    let replaced = raw.trim().trim_matches('"').trim().replace('/', "\\");
    let stripped = replaced.trim_end_matches('\\');
    if stripped.len() == 2 && stripped.as_bytes()[1] == b':' {
        format!("{stripped}\\")
    } else {
        stripped.to_string()
    }
}

fn is_service_epic_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    lower.starts_with("ue_")
        || lower.starts_with("unreal engine")
        || lower.starts_with("unrealengine")
        || lower.starts_with("directx")
        || lower.starts_with("quixel")
        || lower == "fab"
        || lower.starts_with("fab ")
        || lower.starts_with("fab_")
        || lower.starts_with("fab-")
        || lower == "eos"
        || lower.starts_with("eos ")
        || lower.starts_with("eos_")
        || lower.starts_with("eos-")
        || lower.starts_with("eosboot")
        || lower.starts_with("epiconlineservices")
        || lower.starts_with("epic online services")
}

fn json_bool_true(value: &Value, key: &str) -> bool {
    match value.get(key) {
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => s.trim().eq_ignore_ascii_case("true"),
        _ => false,
    }
}

fn epic_app_id(value: &Value) -> &str {
    let primary = json_str(value, "AppName");
    if !primary.is_empty() {
        primary
    } else {
        json_str(value, "ArtifactId")
    }
}

fn classify_epic_manifest(value: &Value, check_disk: bool) -> Result<(), &'static str> {
    if json_bool_true(value, "bIsIncompleteInstall") {
        return Err("incomplete");
    }

    let install_loc = normalize_install_location(json_str(value, "InstallLocation"));
    if install_loc.is_empty() || (check_disk && !Path::new(&install_loc).is_dir()) {
        return Err("missing_dir");
    }

    let app_name = epic_app_id(value);
    if app_name.is_empty() {
        return Err("missing_app_name");
    }
    if is_service_epic_name(app_name) {
        return Err("engine/dlc");
    }

    let display_name = json_str(value, "DisplayName");
    if is_service_epic_name(display_name) {
        return Err("engine/dlc");
    }

    let main_game = json_str(value, "MainGameAppName");
    if !main_game.is_empty() && !main_game.eq_ignore_ascii_case(app_name) {
        return Err("engine/dlc");
    }

    if let Some(cats) = value.get("AppCategories").and_then(|v| v.as_array()) {
        let lower: Vec<String> = cats
            .iter()
            .filter_map(|c| c.as_str())
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        if !lower.is_empty() {
            let has_games = lower.iter().any(|c| c == "games" || c.starts_with("games/"));
            let is_non_game = lower.iter().any(|c| {
                matches!(
                    c.as_str(),
                    "engines" | "plugins" | "samples" | "addons" | "mods" | "dlc"
                ) || c.starts_with("engines/")
                    || c.starts_with("plugins/")
                    || c.starts_with("dlc/")
            });
            if is_non_game && !has_games {
                return Err("engine/dlc");
            }
        }
    }

    Ok(())
}

#[cfg(test)]
fn should_include_epic_manifest(value: &Value, check_disk: bool) -> bool {
    classify_epic_manifest(value, check_disk).is_ok()
}

fn parse_epic_manifest_value(
    value: &Value,
    catalog: &HashMap<String, (String, String)>,
    check_disk: bool,
) -> Option<(GameInfo, String, String)> {
    if classify_epic_manifest(value, check_disk).is_err() {
        return None;
    }

    let install_loc = normalize_install_location(json_str(value, "InstallLocation"));
    let app_name = epic_app_id(value);
    let namespace = json_str(value, "CatalogNamespace");
    let item_id = json_str(value, "CatalogItemId");
    let launch_exe = json_str(value, "LaunchExecutable");

    let cat_entry = lookup_epic_catalog(catalog, item_id, None, app_name, namespace);
    let mut title = json_str(value, "DisplayName").to_string();
    if title.is_empty() {
        if let Some((cat_title, _)) = cat_entry {
            if !cat_title.is_empty() {
                title = cat_title.clone();
            }
        }
    }
    if title.is_empty() {
        title = Path::new(&install_loc)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(app_name)
            .to_string();
    }

    let cover_url = cat_entry.map(|(_, c)| c.clone()).unwrap_or_default();
    let exe_path = if !launch_exe.is_empty() {
        let candidate = Path::new(&install_loc).join(launch_exe);
        if candidate.is_file() {
            candidate.to_string_lossy().into_owned()
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    let icon_url = if check_disk && !exe_path.is_empty() {
        crate::system_app::extract_path_icon_data_url(&exe_path).unwrap_or_default()
    } else {
        String::new()
    };

    let info = GameInfo {
        id: format!("epic_{app_name}"),
        title,
        platform: "Epic".to_string(),
        launch_uri: build_epic_launch_uri(namespace, item_id, app_name),
        cover_url,
        cover_mtime_ms: 0,
        icon_url,
        exe_path,
    };

    Some((
        info,
        app_name.to_ascii_lowercase(),
        normalize_path_key(&install_loc),
    ))
}

fn read_egstore_meta(install_loc: &Path) -> Option<(String, String, String)> {
    let egstore = install_loc.join(".egstore");
    let entries = fs::read_dir(egstore).ok()?;
    let mut best_display = String::new();
    let mut best_item_id = String::new();
    let mut best_launch_exe = String::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let is_meta = path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("mancpn") || e.eq_ignore_ascii_case("item"));
        if !is_meta {
            continue;
        }
        let Ok(raw_bytes) = fs::read(&path) else {
            continue;
        };
        let text = String::from_utf8_lossy(&raw_bytes);
        let clean = text.trim_start_matches('\u{feff}');
        let Ok(val) = serde_json::from_str::<Value>(clean) else {
            continue;
        };
        if best_display.is_empty() {
            best_display = json_str(&val, "DisplayName").to_string();
        }
        if best_item_id.is_empty() {
            best_item_id = json_str(&val, "CatalogItemId").to_string();
        }
        if best_launch_exe.is_empty() {
            best_launch_exe = json_str(&val, "LaunchExecutable").to_string();
        }
    }
    if best_display.is_empty() && best_item_id.is_empty() && best_launch_exe.is_empty() {
        None
    } else {
        Some((best_display, best_item_id, best_launch_exe))
    }
}

fn read_egstore_mancpn_meta(install_loc: &Path) -> Option<(String, String)> {
    let (display_name, catalog_item_id, _) = read_egstore_meta(install_loc)?;
    if display_name.is_empty() && catalog_item_id.is_empty() {
        None
    } else {
        Some((display_name, catalog_item_id))
    }
}

fn is_service_exe_name(file_name: &str) -> bool {
    let low = file_name.to_ascii_lowercase();
    for needle in [
        "unins",
        "crash",
        "vc_redist",
        "vcredist",
        "dxsetup",
        "epicwebhelper",
        "eos",
        "prereq",
        "ue4prereq",
        "easyanticheat",
        "battleye",
    ] {
        if low.contains(needle) {
            return true;
        }
    }
    false
}

fn find_best_game_exe_in_dir(dir: &Path) -> Option<String> {
    let mut best: Option<(u64, PathBuf)> = None;
    let scan_folder = |folder: &Path, best: &mut Option<(u64, PathBuf)>| {
        let Ok(rd) = fs::read_dir(folder) else {
            return;
        };
        for entry in rd.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let is_exe = p
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("exe"));
            if !is_exe {
                continue;
            }
            let name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or_default();
            if is_service_exe_name(name) {
                continue;
            }
            let len = entry.metadata().map(|m| m.len()).unwrap_or(0);
            if best.as_ref().is_none_or(|(b_len, _)| len > *b_len) {
                *best = Some((len, p));
            }
        }
    };

    scan_folder(dir, &mut best);
    if best.is_none() {
        let direct_win64 = dir.join("Binaries").join("Win64");
        if direct_win64.is_dir() {
            scan_folder(&direct_win64, &mut best);
        }
        if best.is_none() {
            if let Ok(rd) = fs::read_dir(dir) {
                for entry in rd.flatten() {
                    let sub = entry.path();
                    if !sub.is_dir() {
                        continue;
                    }
                    let name = sub
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or_default()
                        .to_ascii_lowercase();
                    if name.ends_with("game") {
                        let win64 = sub.join("Binaries").join("Win64");
                        if win64.is_dir() {
                            scan_folder(&win64, &mut best);
                        }
                    }
                }
            }
        }
    }
    best.map(|(_, p)| p.to_string_lossy().into_owned())
}

fn json_str_any<'a>(val: &'a Value, keys: &[&str]) -> &'a str {
    for &k in keys {
        let s = json_str(val, k);
        if !s.is_empty() {
            return s;
        }
    }
    ""
}

fn parse_eglv2_installations_jsonl_with_stats(
    raw_text: &str,
    catalog: &HashMap<String, (String, String)>,
    seen_apps: &mut HashSet<String>,
    seen_paths: &mut HashSet<String>,
    check_disk: bool,
    mut skips: Option<&mut HashMap<&'static str, usize>>,
) -> (Vec<(GameInfo, String)>, usize) {
    let clean_text = raw_text.trim_start_matches('\u{feff}');
    let mut latest: HashMap<String, Value> = HashMap::new();
    let mut order: Vec<String> = Vec::new();

    for line in clean_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            if let Some(s) = skips.as_deref_mut() {
                bump_skip_reason(s, "parse_error");
            }
            continue;
        };
        let inst_id = json_str_any(&val, &["installationId", "InstallationId"]);
        if inst_id.is_empty() {
            // Header/metadata lines without installationId are expected in EGL v2 JSONL.
            continue;
        }
        let key = inst_id.to_string();
        if !latest.contains_key(&key) {
            order.push(key.clone());
        }
        latest.insert(key, val);
    }

    let mut out = Vec::new();
    let mut found_entries = 0usize;

    for inst_id in order {
        let Some(val) = latest.get(&inst_id) else {
            continue;
        };
        let deleted = val
            .get("deleted")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if deleted {
            if let Some(s) = skips.as_deref_mut() {
                bump_skip_reason(s, "deleted");
            }
            continue;
        }
        let complete = val
            .get("complete")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if !complete {
            if let Some(s) = skips.as_deref_mut() {
                bump_skip_reason(s, "incomplete");
            }
            continue;
        }

        let dir = normalize_install_location(json_str_any(val, &["dir", "InstallLocation"]));
        if dir.is_empty() || (check_disk && !Path::new(&dir).exists()) {
            if let Some(s) = skips.as_deref_mut() {
                bump_skip_reason(s, "missing_dir");
            }
            continue;
        }

        let namespace = json_str_any(val, &["namespace", "namespaceId", "NamespaceId"]);
        let item_id = json_str_any(val, &["itemId", "catalogItemId", "ItemId", "CatalogItemId"]);
        let artifact_id_raw = json_str_any(val, &["artifactId", "appName", "AppName"]);
        let artifact_id = if !artifact_id_raw.is_empty() {
            artifact_id_raw
        } else {
            inst_id.as_str()
        };
        found_entries += 1;

        if is_service_epic_name(artifact_id) {
            if let Some(s) = skips.as_deref_mut() {
                bump_skip_reason(s, "engine/dlc");
            }
            continue;
        }

        let app_key = artifact_id.to_ascii_lowercase();
        let path_key = normalize_path_key(&dir);
        if seen_apps.contains(&app_key) || seen_paths.contains(&path_key) {
            if let Some(s) = skips.as_deref_mut() {
                bump_skip_reason(s, "duplicate");
            }
            continue;
        }

        let egstore_meta = check_disk
            .then(|| read_egstore_meta(Path::new(&dir)))
            .flatten();
        let egstore_title = egstore_meta
            .as_ref()
            .map(|(d, _, _)| d.as_str())
            .filter(|s| !s.is_empty());
        let egstore_item_id = egstore_meta
            .as_ref()
            .map(|(_, id, _)| id.as_str())
            .filter(|s| !s.is_empty());
        let egstore_exe = egstore_meta
            .as_ref()
            .map(|(_, _, exe)| exe.as_str())
            .filter(|s| !s.is_empty());

        let cat_entry = lookup_epic_catalog(catalog, item_id, egstore_item_id, artifact_id, namespace);

        let record_title = json_str_any(val, &["displayName", "title", "DisplayName"]);
        let title = if !record_title.is_empty() {
            record_title.to_string()
        } else if let Some(et) = egstore_title {
            et.to_string()
        } else if let Some((ct, _)) = cat_entry.filter(|(t, _)| !t.is_empty()) {
            ct.clone()
        } else {
            Path::new(&dir)
                .file_name()
                .and_then(|n| n.to_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(artifact_id)
                .to_string()
        };

        if is_service_epic_name(&title) {
            if let Some(s) = skips.as_deref_mut() {
                bump_skip_reason(s, "engine/dlc");
            }
            continue;
        }

        let exe_path = if !check_disk {
            String::new()
        } else if let Some(rel) = egstore_exe {
            let cand = Path::new(&dir).join(rel);
            if cand.is_file() {
                cand.to_string_lossy().into_owned()
            } else {
                find_best_game_exe_in_dir(Path::new(&dir)).unwrap_or_default()
            }
        } else {
            find_best_game_exe_in_dir(Path::new(&dir)).unwrap_or_default()
        };

        let cover_url = cat_entry.map(|(_, c)| c.clone()).unwrap_or_default();
        let icon_url = if check_disk && !exe_path.is_empty() {
            crate::system_app::extract_path_icon_data_url(&exe_path).unwrap_or_default()
        } else {
            String::new()
        };

        seen_apps.insert(app_key);
        seen_paths.insert(path_key);
        out.push((
            GameInfo {
                id: format!("epic_{artifact_id}"),
                title,
                platform: "Epic".to_string(),
                launch_uri: build_epic_launch_uri(namespace, item_id, artifact_id),
                cover_url,
                cover_mtime_ms: 0,
                icon_url,
                exe_path,
            },
            dir,
        ));
    }

    (out, found_entries)
}

fn build_epic_launch_uri(namespace: &str, item_id: &str, app_name: &str) -> String {
    if !namespace.is_empty() && !item_id.is_empty() {
        format!("com.epicgames.launcher://apps/{namespace}%3A{item_id}%3A{app_name}?action=launch&silent=true")
    } else if !app_name.is_empty() {
        format!("com.epicgames.launcher://apps/{app_name}?action=launch&silent=true")
    } else {
        "exe://direct".to_string()
    }
}

fn parse_launcher_installed_value_with_stats(
    value: &Value,
    catalog: &HashMap<String, (String, String)>,
    seen_apps: &mut HashSet<String>,
    seen_paths: &mut HashSet<String>,
    check_disk: bool,
    skips: Option<&mut HashMap<&'static str, usize>>,
) -> (Vec<(GameInfo, String)>, usize) {
    let Some(list) = value.get("InstallationList").and_then(|v| v.as_array()) else {
        return (Vec::new(), 0);
    };
    let mut skips_mut = skips;
    let total_entries = list.len();
    let mut out = Vec::new();

    for item in list {
        let app_name = epic_app_id(item);
        if app_name.is_empty() {
            if let Some(s) = skips_mut.as_deref_mut() {
                bump_skip_reason(s, "missing_app_name");
            }
            continue;
        }
        if is_service_epic_name(app_name) {
            if let Some(s) = skips_mut.as_deref_mut() {
                bump_skip_reason(s, "engine/dlc");
            }
            continue;
        }

        let install_loc = normalize_install_location(json_str(item, "InstallLocation"));
        if install_loc.is_empty() || (check_disk && !Path::new(&install_loc).is_dir()) {
            if let Some(s) = skips_mut.as_deref_mut() {
                bump_skip_reason(s, "missing_dir");
            }
            continue;
        }

        let app_key = app_name.to_ascii_lowercase();
        let path_key = normalize_path_key(&install_loc);
        if seen_apps.contains(&app_key) || seen_paths.contains(&path_key) {
            if let Some(s) = skips_mut.as_deref_mut() {
                bump_skip_reason(s, "duplicate");
            }
            continue;
        }

        let namespace = json_str(item, "NamespaceId");
        let item_id_raw = json_str(item, "ItemId");
        let item_id = if !item_id_raw.is_empty() {
            item_id_raw
        } else {
            json_str(item, "CatalogItemId")
        };
        let mancpn = check_disk
            .then(|| read_egstore_mancpn_meta(Path::new(&install_loc)))
            .flatten();
        let mancpn_title = mancpn
            .as_ref()
            .map(|(d, _)| d.as_str())
            .filter(|s| !s.is_empty());
        let mancpn_item_id = mancpn
            .as_ref()
            .map(|(_, id)| id.as_str())
            .filter(|s| !s.is_empty());

        let cat_entry = lookup_epic_catalog(catalog, item_id, mancpn_item_id, app_name, namespace);

        let title = mancpn_title
            .map(str::to_string)
            .or_else(|| {
                cat_entry
                    .map(|(t, _)| t.as_str())
                    .filter(|t| !t.is_empty())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| {
                Path::new(&install_loc)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(app_name)
                    .to_string()
            });
        if is_service_epic_name(&title) {
            if let Some(s) = skips_mut.as_deref_mut() {
                bump_skip_reason(s, "engine/dlc");
            }
            continue;
        }
        let cover_url = cat_entry.map(|(_, c)| c.clone()).unwrap_or_default();
        let exe_path = if check_disk {
            find_best_game_exe_in_dir(Path::new(&install_loc)).unwrap_or_default()
        } else {
            String::new()
        };
        let icon_url = if check_disk && !exe_path.is_empty() {
            crate::system_app::extract_path_icon_data_url(&exe_path).unwrap_or_default()
        } else {
            String::new()
        };

        seen_apps.insert(app_key);
        seen_paths.insert(path_key);
        out.push((
            GameInfo {
                id: format!("epic_{app_name}"),
                title,
                platform: "Epic".to_string(),
                launch_uri: build_epic_launch_uri(namespace, item_id, app_name),
                cover_url,
                cover_mtime_ms: 0,
                icon_url,
                exe_path,
            },
            install_loc,
        ));
    }

    (out, total_entries)
}

#[cfg(test)]
fn parse_launcher_installed_value(
    value: &Value,
    catalog: &HashMap<String, (String, String)>,
    seen_apps: &mut HashSet<String>,
    seen_paths: &mut HashSet<String>,
    check_disk: bool,
) -> Vec<(GameInfo, String)> {
    parse_launcher_installed_value_with_stats(value, catalog, seen_apps, seen_paths, check_disk, None).0
}

fn scan_epic_games_with_dirs(cache_dir: Option<&Path>) -> (Vec<GameInfo>, Vec<String>, Vec<CoverFetchJob>) {
    let mut games = Vec::new();
    let mut install_dirs = Vec::new();
    let mut cover_jobs = Vec::new();
    let mut seen_apps = HashSet::new();
    let mut seen_paths = HashSet::new();
    let mut skip_map: HashMap<&'static str, usize> = HashMap::new();
    let mut item_files_found = 0usize;
    let mut dat_entries_found = 0usize;
    let mut eglv2_entries_found = 0usize;

    let app_data_paths = collect_epic_registry_app_data_paths();
    let (manifest_dirs, checked_manifest_dirs) =
        collect_epic_manifest_dirs_with_checked(&app_data_paths);
    let existing_manifest_dirs: Vec<String> = manifest_dirs
        .iter()
        .map(|d| d.to_string_lossy().into_owned())
        .collect();
    let mut catalog = HashMap::new();
    let program_data = program_data_dir();
    load_epic_catalog_cache_from_data_dir(
        &program_data.join("Epic").join("EpicGamesLauncher").join("Data"),
        &mut catalog,
    );
    for dir in &manifest_dirs {
        if let Some(data_dir) = dir.parent() {
            load_epic_catalog_cache_from_data_dir(data_dir, &mut catalog);
        }
    }
    load_epic_eglv2_catalog_caches(&app_data_paths, &mut catalog);

    for manifests_dir in &manifest_dirs {
        let Ok(entries) = fs::read_dir(manifests_dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
                continue;
            };
            if !ext.eq_ignore_ascii_case("item") {
                continue;
            }
            item_files_found += 1;

            let Ok(raw_bytes) = fs::read(&path) else {
                bump_skip_reason(&mut skip_map, "parse_error");
                continue;
            };
            let text = String::from_utf8_lossy(&raw_bytes);
            let clean = text.trim_start_matches('\u{feff}');
            let Ok(value) = serde_json::from_str::<Value>(clean) else {
                bump_skip_reason(&mut skip_map, "parse_error");
                continue;
            };

            if let Err(reason) = classify_epic_manifest(&value, true) {
                bump_skip_reason(&mut skip_map, reason);
                continue;
            }

            if let Some((info, app_key, path_key)) =
                parse_epic_manifest_value(&value, &catalog, true)
            {
                if !seen_apps.contains(&app_key) && !seen_paths.contains(&path_key) {
                    seen_apps.insert(app_key);
                    seen_paths.insert(path_key);
                    let install_loc =
                        normalize_install_location(json_str(&value, "InstallLocation"));
                    if !install_loc.is_empty() {
                        install_dirs.push(install_loc);
                    }
                    games.push(info);
                } else {
                    bump_skip_reason(&mut skip_map, "duplicate");
                }
            }
        }
    }

    let mut launcher_candidates = vec![
        program_data
            .join("Epic")
            .join("UnrealEngineLauncher")
            .join("LauncherInstalled.dat"),
        PathBuf::from(r"C:\ProgramData\Epic\UnrealEngineLauncher\LauncherInstalled.dat"),
    ];
    if let Some(all_users) = std::env::var_os("ALLUSERSPROFILE").filter(|s| !s.is_empty()) {
        launcher_candidates.push(
            PathBuf::from(all_users)
                .join("Epic")
                .join("UnrealEngineLauncher")
                .join("LauncherInstalled.dat"),
        );
    }
    for app_data in &app_data_paths {
        launcher_candidates.push(app_data.join("LauncherInstalled.dat"));
        launcher_candidates.push(
            app_data
                .join("..")
                .join("..")
                .join("UnrealEngineLauncher")
                .join("LauncherInstalled.dat"),
        );
        launcher_candidates.push(
            app_data
                .join("..")
                .join("UnrealEngineLauncher")
                .join("LauncherInstalled.dat"),
        );
    }

    let mut seen_dat_paths = HashSet::new();
    let mut checked_dat_paths = Vec::new();
    let mut existing_dat_paths = Vec::new();
    for launcher_installed in launcher_candidates {
        let key = normalize_path_key(&launcher_installed.to_string_lossy());
        if key.is_empty() || !seen_dat_paths.insert(key) {
            continue;
        }
        checked_dat_paths.push(launcher_installed.to_string_lossy().into_owned());
        let Ok(raw_bytes) = fs::read(&launcher_installed) else {
            continue;
        };
        existing_dat_paths.push(launcher_installed.to_string_lossy().into_owned());
        let text = String::from_utf8_lossy(&raw_bytes);
        let clean = text.trim_start_matches('\u{feff}');
        let Ok(value) = serde_json::from_str::<Value>(clean) else {
            bump_skip_reason(&mut skip_map, "parse_error");
            continue;
        };
        let (parsed, count) = parse_launcher_installed_value_with_stats(
            &value,
            &catalog,
            &mut seen_apps,
            &mut seen_paths,
            true,
            Some(&mut skip_map),
        );
        dat_entries_found += count;
        for (info, install_loc) in parsed {
            install_dirs.push(install_loc);
            games.push(info);
        }
    }

    let mut eglv2_candidates = Vec::new();
    for app_data in &app_data_paths {
        eglv2_candidates.push(app_data.join("installations.jsonl"));
        if let Some(parent) = app_data.parent() {
            eglv2_candidates.push(parent.join("installations.jsonl"));
        }
    }
    if let Some(local_app) = std::env::var_os("LOCALAPPDATA").filter(|s| !s.is_empty()) {
        eglv2_candidates.push(
            PathBuf::from(local_app)
                .join("com.epicgames.eglv2")
                .join("installations.jsonl"),
        );
    } else if let Some(user_profile) = std::env::var_os("USERPROFILE").filter(|s| !s.is_empty()) {
        eglv2_candidates.push(
            PathBuf::from(user_profile)
                .join("AppData")
                .join("Local")
                .join("com.epicgames.eglv2")
                .join("installations.jsonl"),
        );
    }

    let mut seen_eglv2_paths = HashSet::new();
    let mut checked_eglv2_paths = Vec::new();
    let mut existing_eglv2_paths = Vec::new();
    for candidate in eglv2_candidates {
        let key = normalize_path_key(&candidate.to_string_lossy());
        if key.is_empty() || !seen_eglv2_paths.insert(key) {
            continue;
        }
        checked_eglv2_paths.push(candidate.to_string_lossy().into_owned());
        let Ok(raw_bytes) = fs::read(&candidate) else {
            continue;
        };
        existing_eglv2_paths.push(candidate.to_string_lossy().into_owned());
        let text = String::from_utf8_lossy(&raw_bytes);
        let (parsed, count) = parse_eglv2_installations_jsonl_with_stats(
            &text,
            &catalog,
            &mut seen_apps,
            &mut seen_paths,
            true,
            Some(&mut skip_map),
        );
        eglv2_entries_found += count;
        for (info, install_loc) in parsed {
            install_dirs.push(install_loc);
            games.push(info);
        }
    }

    store_epic_scan_diagnostics(EpicScanDiagnostics {
        checked_manifest_dirs,
        existing_manifest_dirs,
        checked_dat_paths,
        existing_dat_paths,
        checked_eglv2_paths,
        existing_eglv2_paths,
        item_files_found,
        dat_entries_found,
        eglv2_entries_found,
        games_found: games.len(),
        skipped_reasons: format_skip_reasons(skip_map),
    });

    // Unify cover cache & background fetch pipeline across Epic v1 and EGL v2.
    for game in &mut games {
        let raw_artifact = game.id.strip_prefix("epic_").unwrap_or(&game.id);
        let cache_stem = format!("epic_{}", sanitize_cover_cache_stem(raw_artifact));
        if let Some(cdir) = cache_dir
            && let Some(cached) = find_cached_auto_cover(cdir, &cache_stem)
        {
            game.cover_url = cached.path;
            game.cover_mtime_ms = cached.mtime_ms;
            continue;
        }
        if game.cover_url.starts_with("http://") || game.cover_url.starts_with("https://") {
            cover_jobs.push(CoverFetchJob::EpicDownloadUrl {
                game_id: game.id.clone(),
                cache_stem,
                url: game.cover_url.clone(),
            });
        } else if game.cover_url.is_empty() {
            let (namespace, item_id, artifact_id) = parse_epic_launch_uri_ids(&game.launch_uri);
            cover_jobs.push(CoverFetchJob::EpicLookup {
                game_id: game.id.clone(),
                cache_stem,
                namespace,
                item_id,
                artifact_id,
                title: game.title.clone(),
            });
        }
    }

    (games, install_dirs, cover_jobs)
}

fn parse_epic_launch_uri_ids(uri: &str) -> (String, String, String) {
    let Some(rest) = uri.strip_prefix("com.epicgames.launcher://apps/") else {
        return (String::new(), String::new(), String::new());
    };
    let core = rest.split('?').next().unwrap_or(rest);
    let parts: Vec<&str> = core.split("%3A").collect();
    if parts.len() >= 3 {
        (
            parts[0].to_string(),
            parts[1].to_string(),
            parts[2..].join(":"),
        )
    } else {
        (String::new(), String::new(), core.to_string())
    }
}

fn parse_steam_appdetails_image_urls(raw_json: &str, appid: &str) -> Vec<String> {
    let Ok(val) = serde_json::from_str::<Value>(raw_json) else {
        return Vec::new();
    };
    let Some(entry) = val.get(appid) else {
        return Vec::new();
    };
    if !entry.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        return Vec::new();
    }
    let Some(data) = entry.get("data") else {
        return Vec::new();
    };
    let mut urls = Vec::new();
    for key in ["header_image", "capsule_image", "capsule_imagev5"] {
        if let Some(u) = data.get(key).and_then(|v| v.as_str()).map(str::trim)
            && (u.starts_with("http://") || u.starts_with("https://"))
            && !urls.iter().any(|existing| existing == u)
        {
            urls.push(u.to_string());
        }
    }
    urls
}

fn slugify_epic_title(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = true;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && (ch.is_whitespace() || ch == '-' || ch == '_' || ch == ':') {
            out.push('-');
            prev_dash = true;
        }
    }
    out.trim_matches('-').to_string()
}

fn parse_epic_content_product_cover(raw_json: &str) -> Option<String> {
    let val: Value = serde_json::from_str(raw_json).ok()?;
    let pages = val.get("pages").and_then(|v| v.as_array())?;
    for key_path in ["portrait", "about", "background"] {
        for page in pages {
            let data = page.get("data")?;
            let url = match key_path {
                "portrait" => data
                    .get("hero")
                    .and_then(|h| h.get("portraitBackgroundImageUrl"))
                    .and_then(|v| v.as_str()),
                "about" => data
                    .get("about")
                    .and_then(|a| a.get("image"))
                    .and_then(|i| i.get("src"))
                    .and_then(|v| v.as_str()),
                _ => data
                    .get("hero")
                    .and_then(|h| h.get("backgroundImageUrl"))
                    .and_then(|v| v.as_str()),
            };
            if let Some(u) = url.map(str::trim)
                && (u.starts_with("http://") || u.starts_with("https://"))
            {
                return Some(u.to_string());
            }
        }
    }
    None
}

fn build_cover_http_client() -> Option<reqwest::Client> {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .timeout(Duration::from_secs(COVER_FETCH_TIMEOUT_SECS))
        .user_agent("Slate/2.7")
        .build()
        .ok()
}

enum DownloadOutcome {
    Bytes(Vec<u8>),
    NotFound,
    NetworkError,
}

async fn download_cover_bytes(client: &reqwest::Client, url: &str) -> DownloadOutcome {
    let Ok(resp) = client.get(url).send().await else {
        return DownloadOutcome::NetworkError;
    };
    let status = resp.status();
    if status == reqwest::StatusCode::NOT_FOUND || status == reqwest::StatusCode::GONE {
        return DownloadOutcome::NotFound;
    }
    if !status.is_success() {
        return DownloadOutcome::NetworkError;
    }
    let Ok(bytes) = resp.bytes().await else {
        return DownloadOutcome::NetworkError;
    };
    if detect_image_mime(&bytes).is_none() || bytes.len() > MAX_AUTO_COVER_BYTES {
        return DownloadOutcome::NotFound;
    }
    DownloadOutcome::Bytes(bytes.to_vec())
}

async fn execute_cover_job(
    client: &reqwest::Client,
    cache_dir: &Path,
    job: CoverFetchJob,
) -> Option<(String, crate::image_cache::AssetFileRef)> {
    match job {
        CoverFetchJob::Steam {
            game_id,
            cache_stem,
            appid,
            upgrade_vertical_only,
        } => {
            let vertical_urls = [
                format!("https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/{appid}/library_600x900_2x.jpg"),
                format!("https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/{appid}/library_600x900.jpg"),
                format!("https://cdn.cloudflare.steamstatic.com/steam/apps/{appid}/library_600x900.jpg"),
            ];
            let mut saw_network_err = false;
            for url in &vertical_urls {
                match download_cover_bytes(client, url).await {
                    DownloadOutcome::Bytes(bytes) => {
                        if let Some(asset) = save_cached_auto_cover(cache_dir, &cache_stem, &bytes) {
                            clear_cover_miss(cache_dir, &game_id);
                            return Some((game_id, asset));
                        }
                    }
                    DownloadOutcome::NotFound => {}
                    DownloadOutcome::NetworkError => {
                        saw_network_err = true;
                    }
                }
            }
            if !upgrade_vertical_only {
                let api_url = format!(
                    "https://store.steampowered.com/api/appdetails?appids={appid}&filters=basic"
                );
                match client.get(&api_url).send().await {
                    Ok(resp) if resp.status().is_success() => {
                        if let Ok(text) = resp.text().await {
                            for img_url in parse_steam_appdetails_image_urls(&text, &appid) {
                                match download_cover_bytes(client, &img_url).await {
                                    DownloadOutcome::Bytes(bytes) => {
                                        if let Some(asset) =
                                            save_cached_auto_cover(cache_dir, &cache_stem, &bytes)
                                        {
                                            clear_cover_miss(cache_dir, &game_id);
                                            return Some((game_id, asset));
                                        }
                                    }
                                    DownloadOutcome::NotFound => {}
                                    DownloadOutcome::NetworkError => {
                                        saw_network_err = true;
                                    }
                                }
                            }
                        }
                    }
                    Ok(resp)
                        if resp.status() == reqwest::StatusCode::NOT_FOUND
                            || resp.status() == reqwest::StatusCode::GONE => {}
                    _ => {
                        saw_network_err = true;
                    }
                }
            }
            if !saw_network_err {
                record_cover_miss(cache_dir, &game_id);
            }
            None
        }
        CoverFetchJob::EpicDownloadUrl {
            game_id,
            cache_stem,
            url,
        } => match download_cover_bytes(client, &url).await {
            DownloadOutcome::Bytes(bytes) => {
                if let Some(asset) = save_cached_auto_cover(cache_dir, &cache_stem, &bytes) {
                    clear_cover_miss(cache_dir, &game_id);
                    return Some((game_id, asset));
                }
                None
            }
            DownloadOutcome::NotFound => {
                record_cover_miss(cache_dir, &game_id);
                None
            }
            DownloadOutcome::NetworkError => None,
        },
        CoverFetchJob::EpicLookup {
            game_id,
            cache_stem,
            namespace,
            item_id,
            artifact_id,
            title,
        } => {
            let mut slugs: Vec<String> = Vec::new();
            for cand in [title.as_str(), artifact_id.as_str()] {
                let s = slugify_epic_title(cand);
                if !s.is_empty() && !slugs.iter().any(|x| x == &s) {
                    slugs.push(s);
                }
            }
            let mut saw_network_err = false;
            for slug in &slugs {
                let url = format!(
                    "https://store-content-ipv4.ak.epicgames.com/api/en-US/content/products/{slug}"
                );
                match client.get(&url).send().await {
                    Ok(resp) if resp.status().is_success() => {
                        if let Ok(text) = resp.text().await
                            && let Some(img_url) = parse_epic_content_product_cover(&text)
                        {
                            match download_cover_bytes(client, &img_url).await {
                                DownloadOutcome::Bytes(bytes) => {
                                    if let Some(asset) =
                                        save_cached_auto_cover(cache_dir, &cache_stem, &bytes)
                                    {
                                        clear_cover_miss(cache_dir, &game_id);
                                        return Some((game_id, asset));
                                    }
                                }
                                DownloadOutcome::NotFound => {}
                                DownloadOutcome::NetworkError => saw_network_err = true,
                            }
                        }
                    }
                    Ok(resp)
                        if resp.status() == reqwest::StatusCode::NOT_FOUND
                            || resp.status() == reqwest::StatusCode::GONE => {}
                    _ => saw_network_err = true,
                }
            }

            // Secondary Epic public endpoint fallback (covers promos / current catalog titles).
            let promo_url = "https://store-site-backend-static-ipv4.ak.epicgames.com/freeGamesPromotions?locale=en-US&country=US&allowCountries=US";
            if let Ok(resp) = client.get(promo_url).send().await
                && resp.status().is_success()
                && let Ok(val) = resp.json::<Value>().await
                && let Some(elements) = val
                    .get("data")
                    .and_then(|d| d.get("Catalog"))
                    .and_then(|c| c.get("searchStore"))
                    .and_then(|s| s.get("elements"))
                    .and_then(|e| e.as_array())
            {
                let title_low = title.trim().to_ascii_lowercase();
                let matched = elements.iter().find(|el| {
                    let el_ns = el.get("namespace").and_then(|v| v.as_str()).unwrap_or("");
                    let el_id = el.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    let el_title = el
                        .get("title")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_ascii_lowercase();
                    (!namespace.is_empty() && el_ns == namespace)
                        || (!item_id.is_empty() && el_id == item_id)
                        || (!title_low.is_empty() && el_title == title_low)
                });
                if let Some(el) = matched {
                    let img_url = pick_catalog_cover(el);
                    if !img_url.is_empty() {
                        match download_cover_bytes(client, &img_url).await {
                            DownloadOutcome::Bytes(bytes) => {
                                if let Some(asset) =
                                    save_cached_auto_cover(cache_dir, &cache_stem, &bytes)
                                {
                                    clear_cover_miss(cache_dir, &game_id);
                                    return Some((game_id, asset));
                                }
                            }
                            DownloadOutcome::NotFound => {}
                            DownloadOutcome::NetworkError => saw_network_err = true,
                        }
                    }
                }
            }

            if !saw_network_err {
                record_cover_miss(cache_dir, &game_id);
            }
            None
        }
    }
}

fn spawn_cover_fetch_jobs(app: tauri::AppHandle, cache_dir: PathBuf, jobs: Vec<CoverFetchJob>) {
    if jobs.is_empty() {
        return;
    }
    let mut queued = VecDeque::new();
    {
        let mut inflight = in_flight_covers().lock().unwrap_or_else(|e| e.into_inner());
        for job in jobs {
            let gid = match &job {
                CoverFetchJob::Steam { game_id, .. }
                | CoverFetchJob::EpicDownloadUrl { game_id, .. }
                | CoverFetchJob::EpicLookup { game_id, .. } => game_id.clone(),
            };
            if is_cover_miss_fresh(&cache_dir, &gid) {
                continue;
            }
            if inflight.insert(gid) {
                queued.push_back(job);
            }
        }
    }
    if queued.is_empty() {
        return;
    }
    let Some(client) = build_cover_http_client() else {
        let mut inflight = in_flight_covers().lock().unwrap_or_else(|e| e.into_inner());
        for job in queued {
            let gid = match &job {
                CoverFetchJob::Steam { game_id, .. }
                | CoverFetchJob::EpicDownloadUrl { game_id, .. }
                | CoverFetchJob::EpicLookup { game_id, .. } => game_id.as_str(),
            };
            inflight.remove(gid);
        }
        return;
    };

    let workers = queued.len().min(MAX_CONCURRENT_COVER_FETCHES);
    let queue_arc = Arc::new(Mutex::new(queued));
    let client_arc = Arc::new(client);
    for _ in 0..workers {
        let app_c = app.clone();
        let dir_c = cache_dir.clone();
        let q_c = Arc::clone(&queue_arc);
        let cli_c = Arc::clone(&client_arc);
        tauri::async_runtime::spawn(async move {
            loop {
                let job = {
                    let mut guard = q_c.lock().unwrap_or_else(|e| e.into_inner());
                    guard.pop_front()
                };
                let Some(job) = job else {
                    break;
                };
                let gid = match &job {
                    CoverFetchJob::Steam { game_id, .. }
                    | CoverFetchJob::EpicDownloadUrl { game_id, .. }
                    | CoverFetchJob::EpicLookup { game_id, .. } => game_id.clone(),
                };
                if let Some((game_id, asset)) = execute_cover_job(&cli_c, &dir_c, job).await {
                    let _ = app_c.emit(
                        "game-cover-updated",
                        GameCoverUpdatedPayload {
                            game_id,
                            cover_url: asset.path,
                            cover_mtime_ms: asset.mtime_ms,
                        },
                    );
                }
                let mut inflight = in_flight_covers().lock().unwrap_or_else(|e| e.into_inner());
                inflight.remove(&gid);
            }
        });
    }
}

/// Lightweight startup scan collecting ONLY game install dirs & exe paths for the
/// fullscreen hotkey guard (ZERO cover reading, resizing, icon extraction, or HTTP requests).
pub fn warmup_games_filter(_app: tauri::AppHandle) {
    let mut install_dirs = Vec::new();
    let mut exe_names = Vec::new();

    if let Some(steam_path) = steam_base_path() {
        for library in collect_library_folders(&steam_path) {
            let steamapps = library.join("steamapps");
            let Ok(entries) = fs::read_dir(&steamapps) else {
                continue;
            };
            for entry in entries.flatten() {
                let manifest = entry.path();
                let Some(file_name) = manifest.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if !file_name.starts_with("appmanifest_") || !file_name.ends_with(".acf") {
                    continue;
                }
                let Ok(text) = fs::read_to_string(&manifest) else {
                    continue;
                };
                let mut appid: Option<String> = None;
                let mut installdir: Option<String> = None;
                for line in text.lines() {
                    if appid.is_none() {
                        appid = extract_acf_value(line, "appid");
                    }
                    if installdir.is_none() {
                        installdir = extract_acf_value(line, "installdir");
                    }
                }
                if appid.as_deref() == Some("228980") {
                    continue;
                }
                if let Some(dir_name) = installdir.filter(|s| !s.trim().is_empty()) {
                    let full_dir = steamapps.join("common").join(dir_name.trim());
                    install_dirs.push(full_dir.to_string_lossy().into_owned());
                }
            }
        }
    }

    let (epic_games, epic_dirs, _) = scan_epic_games_with_dirs(None);
    install_dirs.extend(epic_dirs);
    for g in &epic_games {
        if !g.exe_path.is_empty() {
            exe_names.push(g.exe_path.clone());
            install_dirs.extend(extract_candidate_dirs_from_exe_path(&g.exe_path));
        }
    }

    update_scanned_games_filter(exe_names, install_dirs);
}

#[tauri::command]
pub fn scan_games(app: tauri::AppHandle) -> Vec<GameInfo> {
    let cache_dir = auto_covers_cache_dir(&app);
    let (mut games, mut install_dirs, mut cover_jobs) =
        scan_steam_games_with_dirs(cache_dir.as_deref());
    let (epic_games, epic_dirs, epic_jobs) = scan_epic_games_with_dirs(cache_dir.as_deref());
    cover_jobs.extend(epic_jobs);
    install_dirs.extend(epic_dirs);
    for g in &epic_games {
        if !g.exe_path.is_empty() {
            install_dirs.extend(extract_candidate_dirs_from_exe_path(&g.exe_path));
        }
    }
    games.extend(epic_games);

    let exe_names: Vec<String> = games
        .iter()
        .filter(|g| !g.exe_path.is_empty())
        .map(|g| g.exe_path.clone())
        .collect();
    update_scanned_games_filter(exe_names, install_dirs);

    games.sort_by(|a, b| a.title.to_lowercase().cmp(&b.title.to_lowercase()));

    let mut seen_ids = HashSet::new();
    games.retain(|game| seen_ids.insert(game.id.clone()));

    if let Some(dir) = cache_dir {
        crate::image_cache::spawn_lazy_cover_cache_compaction(dir.clone());
        spawn_cover_fetch_jobs(app, dir, cover_jobs);
    }

    games
}

#[cfg(windows)]
fn allow_foreground_window_handoff() {
    use windows::Win32::UI::WindowsAndMessaging::{AllowSetForegroundWindow, ASFW_ANY};
    unsafe {
        let _ = AllowSetForegroundWindow(ASFW_ANY);
    }
}

#[cfg(not(windows))]
fn allow_foreground_window_handoff() {}

fn maybe_hide_main_on_game_launch(app: &tauri::AppHandle) {
    let should_minimize = app
        .try_state::<crate::settings::SettingsState>()
        .map(|s| s.minimize_on_game_launch())
        .unwrap_or(true);
    if should_minimize {
        crate::system_app::hide_main_window_to_tray(app);
    }
}

#[tauri::command]
pub fn launch_game(
    app: tauri::AppHandle,
    uri: String,
    exe_path: Option<String>,
) -> Result<(), String> {
    let trimmed = uri.trim();
    if trimmed == "exe://direct" {
        let exe = exe_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Путь к исполняемому файлу не найден".to_string())?;
        allow_foreground_window_handoff();
        launch_executable_with_cwd(exe, None)?;
        maybe_hide_main_on_game_launch(&app);
        return Ok(());
    }

    let allowed =
        trimmed.starts_with("steam://") || trimmed.starts_with("com.epicgames.launcher://");
    if !allowed {
        return Err("Неподдерживаемый адрес запуска игры".to_string());
    }

    allow_foreground_window_handoff();
    match app.opener().open_url(trimmed, None::<&str>) {
        Ok(()) => {
            maybe_hide_main_on_game_launch(&app);
            Ok(())
        }
        Err(uri_err) => {
            if let Some(exe) = exe_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if Path::new(exe).is_file() {
                    allow_foreground_window_handoff();
                    launch_executable_with_cwd(exe, None)
                        .map_err(|e| format!("{uri_err}; exe fallback failed: {e}"))?;
                    maybe_hide_main_on_game_launch(&app);
                    return Ok(());
                }
            }
            Err(uri_err.to_string())
        }
    }
}

pub fn validate_game_id(raw: &str) -> Result<&str, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 80 {
        return Err("Некорректный идентификатор игры".to_string());
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("Идентификатор игры содержит недопустимые символы".to_string());
    }
    Ok(trimmed)
}

pub fn suggest_game_title_from_path(path: &Path) -> String {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .unwrap_or("")
        .trim_end_matches("-Win64-Shipping")
        .trim_end_matches("-Win32-Shipping")
        .trim();

    if ext == "lnk" {
        if !stem.is_empty() {
            return stem.to_string();
        }
    }

    let mut dir = path.parent();
    while let Some(d) = dir {
        if let Some(name) = d.file_name().and_then(|n| n.to_str()).map(str::trim) {
            let lower = name.to_ascii_lowercase();
            if matches!(
                lower.as_str(),
                "bin"
                    | "binaries"
                    | "win64"
                    | "win32"
                    | "x64"
                    | "x86"
                    | "retail"
                    | "release"
                    | "game"
                    | "shipping"
            ) {
                dir = d.parent();
                continue;
            }
            if !name.is_empty()
                && !matches!(
                    lower.as_str(),
                    "games" | "repacks" | "program files" | "program files (x86)" | "desktop" | "downloads"
                )
            {
                return name.to_string();
            }
        }
        break;
    }

    if !stem.is_empty() {
        stem.to_string()
    } else {
        "Моя игра".to_string()
    }
}

pub fn split_launch_args(raw: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;

    for ch in raw.chars() {
        match ch {
            '"' => in_quotes = !in_quotes,
            c if c.is_whitespace() && !in_quotes => {
                if !current.is_empty() {
                    args.push(std::mem::take(&mut current));
                }
            }
            c => current.push(c),
        }
    }
    if !current.is_empty() {
        args.push(current);
    }
    args
}

pub fn launch_executable_with_cwd(path: &str, args: Option<&str>) -> Result<(), String> {
    let trimmed = path.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        return Err("Путь к игре не задан".to_string());
    }
    let target = Path::new(trimmed);
    if !target.exists() {
        return Err(format!("Файл игры не найден: {trimmed}"));
    }

    let ext = target
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let raw_args = args.map(str::trim).filter(|s| !s.is_empty());

    if ext == "lnk" || ext == "url" {
        return crate::system_app::launch_with_shell_execute_args(trimmed, raw_args);
    }

    let mut cmd = Command::new(target);
    if let Some(parent) = target.parent().filter(|p| !p.as_os_str().is_empty()) {
        cmd.current_dir(parent);
    }
    if let Some(arg_str) = raw_args {
        let parsed = split_launch_args(arg_str);
        if !parsed.is_empty() {
            cmd.args(parsed);
        }
    }

    match cmd.spawn() {
        Ok(_) => Ok(()),
        Err(spawn_err) => {
            // Fallback to ShellExecuteW so UAC-elevated repacks/launchers open instead of failing with error 740.
            crate::system_app::launch_with_shell_execute_args(trimmed, raw_args)
                .map_err(|se_err| format!("Не удалось запустить игру: {spawn_err}; {se_err}"))
        }
    }
}

fn game_covers_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("game_covers");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn remove_existing_game_covers(dir: &Path, safe_id: &str) {
    let prefix = format!("{safe_id}.");
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file()
                && p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with(&prefix))
            {
                let _ = fs::remove_file(p);
            }
        }
    }
}

fn should_keep_lnk_path(target_path: &str) -> bool {
    let trimmed = target_path.trim().trim_matches('"');
    if trimmed.is_empty() {
        return true;
    }
    let p = Path::new(trimmed);
    let is_exe = p
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("exe"));
    if !is_exe {
        return true;
    }
    let fname = p
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    matches!(
        fname.as_str(),
        "update.exe"
            | "squirrel.exe"
            | "steam.exe"
            | "epicgameslauncher.exe"
            | "galaxyclient.exe"
            | "battle.net.exe"
            | "battle.net launcher.exe"
            | "eadesktop.exe"
            | "eaapp.exe"
            | "upc.exe"
            | "ubisoftconnect.exe"
            | "riotclientservices.exe"
            | "explorer.exe"
            | "cmd.exe"
            | "powershell.exe"
            | "pwsh.exe"
            | "wscript.exe"
            | "cscript.exe"
    )
}

#[cfg(windows)]
fn utf16_buf_to_string(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end]).trim().to_string()
}

#[cfg(windows)]
fn resolve_lnk_shortcut(lnk_path: &Path) -> Option<(String, String, String)> {
    use windows::core::{Interface, PCWSTR};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED, STGM_READ,
    };
    use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};

    let wide_path: Vec<u16> = lnk_path
        .as_os_str()
        .to_string_lossy()
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();

    unsafe {
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let did_init = hr.0 == 0 || hr.0 == 1;
        let result = (|| -> Option<(String, String, String)> {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
            let persist: IPersistFile = link.cast().ok()?;
            persist.Load(PCWSTR(wide_path.as_ptr()), STGM_READ).ok()?;

            let mut path_buf = vec![0u16; 1024];
            let mut args_buf = vec![0u16; 2048];
            let mut dir_buf = vec![0u16; 1024];
            let _ = link.GetPath(&mut path_buf, std::ptr::null_mut(), 0);
            let _ = link.GetArguments(&mut args_buf);
            let _ = link.GetWorkingDirectory(&mut dir_buf);

            Some((
                utf16_buf_to_string(&path_buf),
                utf16_buf_to_string(&args_buf),
                utf16_buf_to_string(&dir_buf),
            ))
        })();
        if did_init {
            CoUninitialize();
        }
        result
    }
}

#[cfg(not(windows))]
fn resolve_lnk_shortcut(_lnk_path: &Path) -> Option<(String, String, String)> {
    None
}

#[tauri::command]
pub async fn inspect_custom_game_path(path: String) -> Result<CustomGameInspect, String> {
    let trimmed = path.trim().trim_matches('"').trim().to_string();
    if trimmed.is_empty() {
        return Err("empty_path".to_string());
    }
    let path_buf = PathBuf::from(&trimmed);
    if !path_buf.is_file() {
        return Err("file_not_found".to_string());
    }
    let ext = path_buf
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if !matches!(ext.as_str(), "exe" | "lnk" | "bat" | "cmd") {
        return Err("unsupported_game_extension".to_string());
    }

    crate::run_on_sta_thread(move || {
        let suggested_name = suggest_game_title_from_path(&path_buf);
        let orig_str = path_buf.to_string_lossy().into_owned();
        let mut out_path = orig_str.clone();
        let mut out_args = String::new();
        let mut out_dir = path_buf
            .parent()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();

        if ext == "lnk" {
            if let Some((target, args, work_dir)) = resolve_lnk_shortcut(&path_buf) {
                if !should_keep_lnk_path(&target) && Path::new(&target).is_file() {
                    out_path = target;
                    out_args = args;
                    if !work_dir.is_empty() {
                        out_dir = work_dir;
                    } else if let Some(parent) = Path::new(&out_path).parent() {
                        out_dir = parent.to_string_lossy().into_owned();
                    }
                } else if !work_dir.is_empty() {
                    out_dir = work_dir;
                }
            }
        }

        let icon_data_url = crate::system_app::extract_path_icon_data_url(&orig_str).or_else(|| {
            if out_path != orig_str {
                crate::system_app::extract_path_icon_data_url(&out_path)
            } else {
                None
            }
        });

        CustomGameInspect {
            path: out_path,
            args: out_args,
            work_dir: out_dir,
            suggested_name,
            icon_data_url,
        }
    })
    .await
}

#[tauri::command]
pub async fn pick_custom_game_exe(app: tauri::AppHandle) -> Result<Option<CustomGamePick>, String> {
    let lang = crate::settings::app_effective_language(&app);
    let (title, filter_games, filter_all) = match lang.as_str() {
        "en" => ("Choose game file", "Games & shortcuts", "All files"),
        "uk" => ("Вибрати файл гри", "Ігри та ярлики", "Усі файли"),
        _ => ("Выбрать файл игры", "Игры и ярлыки", "Все файлы"),
    };
    let parent_win = app.get_webview_window("main");
    let picked = crate::run_on_sta_thread(move || {
        crate::dialog_with_main_parent(
            rfd::FileDialog::new()
                .set_title(title)
                .add_filter(filter_games, &["exe", "lnk", "bat", "cmd"])
                .add_filter(filter_all, &["*"]),
            parent_win.as_ref(),
        )
        .pick_file()
    })
    .await?;

    let Some(path_buf) = picked else {
        return Ok(None);
    };

    let path_str = path_buf.to_string_lossy().into_owned();
    let suggested_name = suggest_game_title_from_path(&path_buf);
    let icon_path = path_str.clone();
    let icon_data_url = crate::run_on_sta_thread(move || {
        crate::system_app::extract_path_icon_data_url(&icon_path)
    })
    .await
    .ok()
    .flatten();

    Ok(Some(CustomGamePick {
        path: path_str,
        suggested_name,
        icon_data_url,
    }))
}

#[tauri::command]
pub async fn pick_game_cover(
    app: tauri::AppHandle,
    game_id: String,
) -> Result<Option<crate::image_cache::AssetFileRef>, String> {
    let safe_id = validate_game_id(&game_id)?.to_string();

    let lang = crate::settings::app_effective_language(&app);
    let (title, filter_images) = match lang.as_str() {
        "en" => ("Choose game cover", "Images"),
        "uk" => ("Вибрати обкладинку гри", "Зображення"),
        _ => ("Выбрать обложку игры", "Изображения"),
    };
    let parent_win = app.get_webview_window("main");
    let picked = crate::run_on_sta_thread(move || {
        crate::dialog_with_main_parent(
            rfd::FileDialog::new()
                .set_title(title)
                .add_filter(filter_images, ALLOWED_COVER_EXTS),
            parent_win.as_ref(),
        )
        .pick_file()
    })
    .await?;

    let Some(src_path) = picked else {
        return Ok(None);
    };

    let ext = src_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let _mime = crate::system_app::mime_for_ext(&ext)
        .ok_or_else(|| "Поддерживаются только PNG, JPG, JPEG и WEBP".to_string())?;

    let meta = fs::metadata(&src_path).map_err(|e| format!("Не удалось прочитать файл: {e}"))?;
    if meta.len() > MAX_GAME_COVER_BYTES {
        return Err("Файл обложки слишком большой (максимум 15 МБ)".to_string());
    }

    let dir = game_covers_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = fs::read(&src_path).map_err(|e| format!("Не удалось прочитать файл: {e}"))?;
        remove_existing_game_covers(&dir, &safe_id);
        let asset = crate::image_cache::save_compressed_cover_atomic(&dir, &safe_id, &bytes)
            .ok_or_else(|| "Не удалось сохранить обложку".to_string())?;
        Ok(Some(asset))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn load_game_cover(
    app: tauri::AppHandle,
    game_id: String,
) -> Result<Option<crate::image_cache::AssetFileRef>, String> {
    let safe_id = validate_game_id(&game_id)?;
    let dir = game_covers_dir(&app)?;
    for ext in ALLOWED_COVER_EXTS {
        let candidate = dir.join(format!("{safe_id}.{ext}"));
        if candidate.is_file()
            && crate::system_app::mime_for_ext(ext).is_some()
            && let Some(asset) = crate::image_cache::asset_ref_for_path(&candidate)
        {
            return Ok(Some(asset));
        }
    }
    Ok(None)
}

#[tauri::command]
pub fn delete_game_cover(app: tauri::AppHandle, game_id: String) -> Result<(), String> {
    let safe_id = validate_game_id(&game_id)?;
    let dir = game_covers_dir(&app)?;
    remove_existing_game_covers(&dir, safe_id);
    Ok(())
}

#[tauri::command]
pub fn launch_custom_game(
    app: tauri::AppHandle,
    path: String,
    args: Option<String>,
) -> Result<(), String> {
    allow_foreground_window_handoff();
    launch_executable_with_cwd(&path, args.as_deref())?;
    maybe_hide_main_on_game_launch(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        decode_base64, parse_epic_manifest_value, should_include_epic_manifest, split_launch_args,
        suggest_game_title_from_path, validate_game_id,
    };
    use serde_json::Value;
    use std::collections::HashMap;
    use std::path::Path;

    #[test]
    fn decodes_standard_base64() {
        let bytes = decode_base64("W3siaWQiOiIxIn1d").expect("valid base64");
        assert_eq!(String::from_utf8(bytes).unwrap(), r#"[{"id":"1"}]"#);
    }

    #[test]
    fn filters_and_parses_bom_epic_manifest() {
        let raw = "\u{feff}{\"DisplayName\":\"Alan Wake\",\"InstallLocation\":\"C:/Games/AW/\",\"AppName\":\"aw1\",\"CatalogNamespace\":\"ns\",\"CatalogItemId\":\"it\",\"AppCategories\":[]}";
        let val: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}')).unwrap();
        assert!(should_include_epic_manifest(&val, false));

        let catalog = HashMap::new();
        let (info, app_key, path_key) = parse_epic_manifest_value(&val, &catalog, false).unwrap();
        assert_eq!(info.title, "Alan Wake");
        assert_eq!(info.platform, "Epic");
        assert_eq!(
            info.launch_uri,
            "com.epicgames.launcher://apps/ns%3Ait%3Aaw1?action=launch&silent=true"
        );
        assert_eq!(app_key, "aw1");
        assert_eq!(path_key, r"c:\games\aw");

        let dlc: Value = serde_json::from_str(
            r#"{"InstallLocation":"C:\\Games\\AW","AppName":"dlc1","MainGameAppName":"aw1"}"#,
        )
        .unwrap();
        assert!(!should_include_epic_manifest(&dlc, false));

        for non_game_json in [
            r#"{"InstallLocation":"C:\\UE","AppName":"UE_5.4","AppCategories":["engines"]}"#,
            r#"{"InstallLocation":"C:\\S","AppName":"Sample1","AppCategories":["samples"]}"#,
            r#"{"InstallLocation":"C:\\A","AppName":"Addon1","AppCategories":["addons"]}"#,
            r#"{"DisplayName":"Unreal Engine 5.4","InstallLocation":"C:\\UE","AppName":"UnrealEngine5"}"#,
            r#"{"DisplayName":"DirectX Runtime","InstallLocation":"C:\\DX","AppName":"dxrt"}"#,
            r#"{"DisplayName":"Quixel Bridge","InstallLocation":"C:\\QB","AppName":"qb"}"#,
            r#"{"DisplayName":"Fab UE Plugin","InstallLocation":"C:\\Fab","AppName":"fab_ue"}"#,
            r#"{"DisplayName":"EOS Service","InstallLocation":"C:\\EOS","AppName":"eos_svc"}"#,
        ] {
            let v: Value = serde_json::from_str(non_game_json).unwrap();
            assert!(
                !should_include_epic_manifest(&v, false),
                "expected filtered out: {non_game_json}"
            );
        }

        // Game name starting with "Fab" letters must NOT be falsely filtered.
        let fable: Value = serde_json::from_str(
            r#"{"DisplayName":"Fable","InstallLocation":"C:\\Games\\Fable","AppName":"FableApp"}"#,
        )
        .unwrap();
        assert!(should_include_epic_manifest(&fable, false));

        let mod_game: Value = serde_json::from_str(
            r#"{"InstallLocation":"C:\\G","AppName":"Game1","AppCategories":["games","mods"]}"#,
        )
        .unwrap();
        assert!(should_include_epic_manifest(&mod_game, false));

        let no_cats: Value = serde_json::from_str(
            r#"{"DisplayName":"Control","InstallLocation":"C:\\Games\\Control","AppName":"Ctrl"}"#,
        )
        .unwrap();
        assert!(should_include_epic_manifest(&no_cats, false));
    }

    #[test]
    fn parses_launcher_installed_dat_with_bom_mancpn_and_deduplication() {
        use std::collections::HashSet;
        use std::fs;
        use std::time::{SystemTime, UNIX_EPOCH};

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp_dir = std::env::temp_dir().join(format!("slate_epic_test_{stamp}"));
        let game_dir = temp_dir.join("HadesFolder");
        let egstore_dir = game_dir.join(".egstore");
        fs::create_dir_all(&egstore_dir).unwrap();
        fs::write(
            egstore_dir.join("abc123.mancpn"),
            "\u{feff}{\"DisplayName\":\"Hades: Epic Edition\",\"CatalogItemId\":\"cat-hades\"}",
        )
        .unwrap();

        let dup_dir = temp_dir.join("DupGame");
        fs::create_dir_all(&dup_dir).unwrap();

        let app_only_dir = temp_dir.join("Rocket League");
        fs::create_dir_all(&app_only_dir).unwrap();

        let raw_dat = format!(
            "\u{feff}{{\"InstallationList\":[\
                {{\"InstallLocation\":\"{}\",\"NamespaceId\":\"ns1\",\"ItemId\":\"it1\",\"AppName\":\"HadesApp\"}},\
                {{\"InstallLocation\":\"{}\",\"NamespaceId\":\"ns2\",\"ItemId\":\"it2\",\"AppName\":\"ExistingApp\"}},\
                {{\"InstallLocation\":\"{}\",\"NamespaceId\":\"ns3\",\"ItemId\":\"it3\",\"AppName\":\"AnotherNameSamePath\"}},\
                {{\"InstallLocation\":\"{}\",\"AppName\":\"Sugar\"}},\
                {{\"InstallLocation\":\"{}\",\"AppName\":\"UE_5.4\"}}\
            ]}}",
            game_dir.to_string_lossy().replace('\\', "/"),
            dup_dir.to_string_lossy().replace('\\', "\\\\"),
            game_dir.to_string_lossy().replace('\\', "\\\\"),
            app_only_dir.to_string_lossy().replace('\\', "\\\\"),
            dup_dir.to_string_lossy().replace('\\', "\\\\"),
        );

        let val: Value = serde_json::from_str(raw_dat.trim_start_matches('\u{feff}')).unwrap();
        let catalog = HashMap::new();
        let mut seen_apps = HashSet::from(["existingapp".to_string()]);
        let mut seen_paths = HashSet::new();

        let parsed = super::parse_launcher_installed_value(
            &val,
            &catalog,
            &mut seen_apps,
            &mut seen_paths,
            true,
        );

        let _ = fs::remove_dir_all(&temp_dir);

        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].0.title, "Hades: Epic Edition");
        assert_eq!(
            parsed[0].0.launch_uri,
            "com.epicgames.launcher://apps/ns1%3Ait1%3AHadesApp?action=launch&silent=true"
        );
        assert_eq!(parsed[1].0.title, "Rocket League");
        assert_eq!(
            parsed[1].0.launch_uri,
            "com.epicgames.launcher://apps/Sugar?action=launch&silent=true"
        );
    }

    #[test]
    fn custom_game_helpers_work() {
        assert_eq!(
            suggest_game_title_from_path(Path::new(r"D:\Games\Cyberpunk 2077\bin\x64\Cyberpunk2077.exe")),
            "Cyberpunk 2077"
        );
        assert_eq!(
            suggest_game_title_from_path(Path::new(r"C:\Users\me\Desktop\Hades II.lnk")),
            "Hades II"
        );
        assert_eq!(validate_game_id("custom_abc-123"), Ok("custom_abc-123"));
        assert!(validate_game_id("../bad").is_err());
        assert_eq!(
            split_launch_args(r#"-dx11 -locale="ru RU" -windowed"#),
            vec!["-dx11", "-locale=ru RU", "-windowed"]
        );
    }

    #[test]
    fn normalizes_windows_paths_and_install_dirs() {
        assert_eq!(
            super::normalize_win_path(r#" "\\?\C:/Program Files/Epic Games/Fortnite/" "#),
            r"c:\program files\epic games\fortnite\"
        );
        assert_eq!(
            super::normalize_win_path(r"\\?\UNC\Server\Share\Games\Игра.EXE"),
            r"\\server\share\games\игра.exe"
        );
        assert_eq!(
            super::normalize_game_install_dir(r"C:\Program Files\Epic Games\Fortnite"),
            Some(r"c:\program files\epic games\fortnite\".to_string())
        );
        assert_eq!(super::normalize_game_install_dir(r"C:\Windows\System32"), None);
        assert_eq!(super::normalize_game_install_dir(r"C:\Users\Admin\Desktop"), None);
        assert_eq!(super::normalize_game_install_dir(r"C:\Program Files"), None);
        assert_eq!(super::normalize_game_install_dir(r"C:\Program Files\Epic Games"), None);
        assert_eq!(super::normalize_game_install_dir(r"C:\"), None);
    }

    #[test]
    fn registered_games_filter_matches_exes_and_install_subdirs() {
        super::update_scanned_games_filter(
            vec![r"C:\Games\Hades\Hades.exe".into()],
            vec![
                r"D:\SteamLibrary\steamapps\common\Cyberpunk 2077".into(),
                r"C:\Program Files\Epic Games\Fortnite".into(),
            ],
        );
        super::update_frontend_games_filter(
            vec![r"F:\Custom\Witcher3.exe".into()],
            vec![r"E:\Repacks\Elden Ring".into()],
        );

        assert!(super::is_process_registered_game("hades", None));
        assert!(super::is_process_registered_game("witcher3.exe", None));
        assert!(super::is_process_registered_game(
            "witcher3",
            Some(r"\\?\F:/Custom/Witcher3.exe")
        ));
        assert!(super::is_process_registered_game(
            "FortniteClient-Win64-Shipping",
            Some(r"C:\Program Files\Epic Games\Fortnite\FortniteGame\Binaries\Win64\FortniteClient-Win64-Shipping.exe")
        ));
        assert!(!super::is_process_registered_game(
            "other_app",
            Some(r"C:\Program Files\Epic Games\Fortnite2\other_app.exe")
        ));
        assert!(super::is_process_registered_game(
            "REDprelauncher",
            Some(r"D:\SteamLibrary\steamapps\common\Cyberpunk 2077\bin\x64\Cyberpunk2077.exe")
        ));
        assert!(super::is_process_registered_game(
            "eldenring",
            Some(r"E:\Repacks\Elden Ring\Game\eldenring.exe")
        ));
        assert!(!super::is_process_registered_game(
            "opera",
            Some(r"C:\Users\me\AppData\Local\Programs\Opera\opera.exe")
        ));
    }

    #[test]
    fn epic_manifest_bom_missing_optional_fields_and_new_categories() {
        let bom_item = "\u{feff}{\"DisplayName\":\"Cyber Arena\",\"InstallLocation\":\"C:\\\\Games\\\\Cyber\",\"ArtifactId\":\"CyberArt\",\"AppCategories\":[\"games/edition/base\",\"addons\"]}";
        let val: Value = serde_json::from_str(bom_item.trim_start_matches('\u{feff}')).unwrap();
        let catalog = HashMap::new();
        let (info, app_key, _) = parse_epic_manifest_value(&val, &catalog, false).expect("should parse");
        assert_eq!(info.title, "Cyber Arena");
        assert_eq!(app_key, "cyberart");
        assert!(info.launch_uri.starts_with("com.epicgames.launcher://apps/CyberArt"));
    }

    #[test]
    fn epic_filters_unreal_engine_and_incomplete_with_reasons() {
        let ue: Value = serde_json::from_str(r#"{"InstallLocation":"C:\\UE","AppName":"UE_5.4"}"#).unwrap();
        let eos: Value = serde_json::from_str(r#"{"DisplayName":"Epic Online Services","InstallLocation":"C:\\EOS","AppName":"eos_app"}"#).unwrap();
        let inc: Value = serde_json::from_str(r#"{"DisplayName":"Big Game","InstallLocation":"C:\\Big","AppName":"big1","bIsIncompleteInstall":true}"#).unwrap();
        let inc_str: Value = serde_json::from_str(r#"{"DisplayName":"Big Game 2","InstallLocation":"C:\\Big2","AppName":"big2","bIsIncompleteInstall":"true"}"#).unwrap();
        let good: Value = serde_json::from_str(r#"{"DisplayName":"Good Game","InstallLocation":"C:\\Good","AppName":"good1"}"#).unwrap();

        assert_eq!(super::classify_epic_manifest(&ue, false), Err("engine/dlc"));
        assert_eq!(super::classify_epic_manifest(&eos, false), Err("engine/dlc"));
        assert_eq!(super::classify_epic_manifest(&inc, false), Err("incomplete"));
        assert_eq!(super::classify_epic_manifest(&inc_str, false), Err("incomplete"));
        assert_eq!(super::classify_epic_manifest(&good, false), Ok(()));
    }

    #[test]
    fn epic_dat_supports_catalog_item_id_and_artifact_id_fallback() {
        let temp_dir = std::env::temp_dir().join("slate_epic_dat_v27_test");
        let game_dir = temp_dir.join("NovaGame");
        let _ = std::fs::create_dir_all(&game_dir);

        let raw = format!(
            "{{\"InstallationList\":[{{\"InstallLocation\":\"{}\",\"NamespaceId\":\"ns\",\"CatalogItemId\":\"cat123\",\"ArtifactId\":\"NovaArt\"}}]}}",
            game_dir.to_string_lossy().replace('\\', "\\\\")
        );
        let val: Value = serde_json::from_str(&raw).unwrap();
        let mut catalog = HashMap::new();
        catalog.insert("cat123".to_string(), ("Nova".to_string(), String::new()));
        let mut seen_apps = std::collections::HashSet::new();
        let mut seen_paths = std::collections::HashSet::new();
        let mut skips = HashMap::new();

        let (parsed, count) = super::parse_launcher_installed_value_with_stats(
            &val,
            &catalog,
            &mut seen_apps,
            &mut seen_paths,
            true,
            Some(&mut skips),
        );
        let _ = std::fs::remove_dir_all(&temp_dir);

        assert_eq!(count, 1);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].0.title, "Nova");
        assert!(parsed[0].0.launch_uri.contains("ns%3Acat123%3ANovaArt"));
    }

    #[test]
    fn custom_game_lnk_keep_policy_distinguishes_wrappers_from_direct_exe() {
        assert!(super::should_keep_lnk_path(""));
        assert!(super::should_keep_lnk_path(r"C:\Users\me\AppData\Local\Discord\Update.exe"));
        assert!(super::should_keep_lnk_path(r"C:\Program Files (x86)\Steam\Steam.exe"));
        assert!(super::should_keep_lnk_path(r"C:\Program Files\Epic Games\Launcher\Engine\Binaries\Win64\EpicGamesLauncher.exe"));
        assert!(!super::should_keep_lnk_path(r"D:\Games\Hades\Hades.exe"));
    }

    #[test]
    fn eglv2_jsonl_parses_updates_tombstones_fallback_title_and_uri() {
        let temp_dir = std::env::temp_dir().join("slate_eglv2_test_jsonl");
        let fortnite_dir = temp_dir.join("Fortnite");
        let removed_dir = temp_dir.join("OldGame");
        let _ = std::fs::create_dir_all(&fortnite_dir);
        let _ = std::fs::create_dir_all(&removed_dir);

        let fn_esc = fortnite_dir.to_string_lossy().replace('\\', "\\\\");
        let rm_esc = removed_dir.to_string_lossy().replace('\\', "\\\\");
        let jsonl = format!(
            "\u{feff}{{\"schemaVersion\":1,\"type\":\"header\"}}\n\
             {{\"installationId\":\"id-fn\",\"namespace\":\"fn\",\"itemId\":\"4fe75bbc5a674f4f9b356b5c90567da5\",\"artifactId\":\"Fortnite\",\"dir\":\"{fn_esc}\",\"complete\":false}}\n\
             {{\"installationId\":\"id-rm\",\"namespace\":\"ns2\",\"itemId\":\"it2\",\"artifactId\":\"OldGame\",\"dir\":\"{rm_esc}\",\"complete\":true}}\n\
             {{\"installationId\":\"id-fn\",\"namespace\":\"fn\",\"itemId\":\"4fe75bbc5a674f4f9b356b5c90567da5\",\"artifactId\":\"Fortnite\",\"dir\":\"{fn_esc}\",\"complete\":true}}\n\
             {{\"installationId\":\"id-rm\",\"deleted\":true}}\n"
        );

        let catalog = HashMap::new();
        let mut seen_apps = std::collections::HashSet::new();
        let mut seen_paths = std::collections::HashSet::new();
        let mut skips = HashMap::new();

        let (parsed, count) = super::parse_eglv2_installations_jsonl_with_stats(
            &jsonl,
            &catalog,
            &mut seen_apps,
            &mut seen_paths,
            true,
            Some(&mut skips),
        );
        let _ = std::fs::remove_dir_all(&temp_dir);

        assert_eq!(count, 1);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].0.title, "Fortnite");
        assert_eq!(
            parsed[0].0.launch_uri,
            "com.epicgames.launcher://apps/fn%3A4fe75bbc5a674f4f9b356b5c90567da5%3AFortnite?action=launch&silent=true"
        );
        assert_eq!(skips.get("deleted"), Some(&1));
    }

    #[test]
    fn eglv2_deduplicates_against_legacy_v1_by_artifact_and_dir() {
        let jsonl = "\
            {\"installationId\":\"a1\",\"namespace\":\"ns\",\"itemId\":\"it\",\"artifactId\":\"HadesApp\",\"dir\":\"D:\\\\Games\\\\Hades\",\"complete\":true}\n\
            {\"installationId\":\"a2\",\"namespace\":\"ns2\",\"itemId\":\"it2\",\"artifactId\":\"DifferentId\",\"dir\":\"D:\\\\Games\\\\Celeste\",\"complete\":true}\n\
            {\"installationId\":\"a3\",\"namespace\":\"ns3\",\"itemId\":\"it3\",\"artifactId\":\"UniqueGame\",\"dir\":\"D:\\\\Games\\\\UniqueGame\",\"complete\":true}\n";

        let catalog = HashMap::new();
        let mut seen_apps = std::collections::HashSet::new();
        let mut seen_paths = std::collections::HashSet::new();
        seen_apps.insert("hadesapp".to_string());
        seen_paths.insert(super::normalize_path_key(r"D:\Games\Celeste"));
        let mut skips = HashMap::new();

        let (parsed, count) = super::parse_eglv2_installations_jsonl_with_stats(
            jsonl,
            &catalog,
            &mut seen_apps,
            &mut seen_paths,
            false,
            Some(&mut skips),
        );

        assert_eq!(count, 3);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].0.title, "UniqueGame");
        assert_eq!(skips.get("duplicate"), Some(&2));
    }

    #[test]
    fn steam_local_cover_finds_nested_hashed_and_prefers_portrait() {
        let temp_dir = std::env::temp_dir().join("slate_steam_lc_test");
        let _ = std::fs::remove_dir_all(&temp_dir);
        let app_dir = temp_dir.join("999001");
        let hash_dir = app_dir.join("0123456789abcdef0123456789abcdef01234567");
        std::fs::create_dir_all(&hash_dir).unwrap();
        let fake_jpg = vec![0xFFu8, 0xD8, 0xFF, 0xE0].into_iter().chain(vec![0u8; 640]).collect::<Vec<_>>();

        // Classic flat header + nested header -> priority 3
        let flat_hdr = temp_dir.join("999001_header.jpg");
        std::fs::write(&flat_hdr, &fake_jpg).unwrap();
        let (found3, prio3) = super::find_steam_local_cover(&temp_dir, "999001").unwrap();
        assert_eq!(prio3, 3);
        assert_eq!(found3, flat_hdr);

        // Nested library_capsule -> priority 2 beats header
        let capsule = hash_dir.join("library_capsule.jpg");
        std::fs::write(&capsule, &fake_jpg).unwrap();
        let (found2, prio2) = super::find_steam_local_cover(&temp_dir, "999001").unwrap();
        assert_eq!(prio2, 2);
        assert_eq!(found2, capsule);

        // Nested library_600x900 -> priority 1 beats capsule & header
        let portrait = hash_dir.join("library_600x900.jpg");
        std::fs::write(&portrait, &fake_jpg).unwrap();
        let (found1, prio1) = super::find_steam_local_cover(&temp_dir, "999001").unwrap();
        assert_eq!(prio1, 1);
        assert_eq!(found1, portrait);

        // Deeply ignored files (logo.png, library_hero.jpg) do not override
        std::fs::write(hash_dir.join("logo.png"), &fake_jpg).unwrap();
        std::fs::write(hash_dir.join("library_hero.jpg"), &fake_jpg).unwrap();
        let (found_still, prio_still) = super::find_steam_local_cover(&temp_dir, "999001").unwrap();
        assert_eq!(prio_still, 1);
        assert_eq!(found_still, portrait);

        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn epic_catalog_cover_prefers_tall_over_offer_tall_and_wide() {
        let wide_and_offer: Value = serde_json::from_str(
            r#"{
                "keyImages": [
                    {"type": "DieselGameBox", "url": "https://cdn.example/wide.jpg"},
                    {"type": "Thumbnail", "url": "https://cdn.example/thumb.jpg"},
                    {"type": "OfferImageTall", "url": "https://cdn.example/offer_tall.jpg"}
                ]
            }"#,
        )
        .unwrap();
        assert_eq!(
            super::pick_catalog_cover(&wide_and_offer),
            "https://cdn.example/offer_tall.jpg"
        );

        let with_tall: Value = serde_json::from_str(
            r#"{
                "keyImages": [
                    {"type": "OfferImageTall", "url": "https://cdn.example/offer_tall.jpg"},
                    {"type": "DieselGameBoxTall", "url": "https://cdn.example/box_tall.jpg"},
                    {"type": "DieselGameBox", "url": "https://cdn.example/wide.jpg"}
                ]
            }"#,
        )
        .unwrap();
        assert_eq!(
            super::pick_catalog_cover(&with_tall),
            "https://cdn.example/box_tall.jpg"
        );

        let wide_only: Value = serde_json::from_str(
            r#"{
                "keyImages": [
                    {"type": "DieselGameBox", "url": "https://cdn.example/wide.jpg"},
                    {"type": "Featured", "url": "https://cdn.example/feat.jpg"}
                ]
            }"#,
        )
        .unwrap();
        assert_eq!(
            super::pick_catalog_cover(&wide_only),
            "https://cdn.example/wide.jpg"
        );

        // EGL v2 catalog-cache.json wrapper parsing
        let eglv2_json = r#"{
            "schemaVersion": 1,
            "items": {
                "4fe75bbc5a674f4f9b356b5c90567da5": {
                    "item": {
                        "id": "4fe75bbc5a674f4f9b356b5c90567da5",
                        "namespace": "fn",
                        "title": "Fortnite",
                        "releaseInfo": [{"appId": "Fortnite"}],
                        "keyImages": [
                            {"type": "DieselGameBox", "url": "https://cdn.example/fn_wide.jpg"},
                            {"type": "DieselGameBoxTall", "url": "https://cdn.example/fn_tall.jpg"}
                        ]
                    },
                    "cachedAt": 123
                }
            }
        }"#;
        let mut map = HashMap::new();
        super::load_epic_eglv2_catalog_cache_from_str(eglv2_json, &mut map);
        let found = super::lookup_epic_catalog(
            &map,
            "4fe75bbc5a674f4f9b356b5c90567da5",
            None,
            "Fortnite",
            "fn",
        )
        .expect("should find Fortnite cover");
        assert_eq!(found.0, "Fortnite");
        assert_eq!(found.1, "https://cdn.example/fn_tall.jpg");
    }

    #[test]
    fn steam_appdetails_parses_header_and_capsule_images() {
        let json = r#"{
            "3081280": {
                "success": true,
                "data": {
                    "header_image": "https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/3081280/abc/header.jpg?t=1",
                    "capsule_image": "https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/3081280/def/capsule_231x87.jpg?t=1",
                    "capsule_imagev5": "https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/3081280/abc/header.jpg?t=1"
                }
            }
        }"#;
        let urls = super::parse_steam_appdetails_image_urls(json, "3081280");
        assert_eq!(urls.len(), 2);
        assert!(urls[0].ends_with("header.jpg?t=1"));
        assert!(urls[1].ends_with("capsule_231x87.jpg?t=1"));

        let fail = r#"{"3081280": {"success": false}}"#;
        assert!(super::parse_steam_appdetails_image_urls(fail, "3081280").is_empty());
    }

    #[test]
    fn epic_content_product_parses_portrait_cover_and_slugifies() {
        let json = r#"{
            "pages": [
                {
                    "data": {
                        "hero": {
                            "portraitBackgroundImageUrl": "https://cdn2.unrealengine.com/portrait-1200x1600.jpg",
                            "backgroundImageUrl": "https://cdn2.unrealengine.com/wide-2560x1440.jpg"
                        }
                    }
                }
            ]
        }"#;
        assert_eq!(
            super::parse_epic_content_product_cover(json).as_deref(),
            Some("https://cdn2.unrealengine.com/portrait-1200x1600.jpg")
        );
        assert_eq!(super::slugify_epic_title("Alan Wake 2: Deluxe"), "alan-wake-2-deluxe");
        assert_eq!(super::detect_image_mime(b"<html>403</html>"), None);
        assert_eq!(
            super::detect_image_mime(&[0xFF, 0xD8, 0xFF, 0xE0, 0, 0, 0, 0, 0, 0, 0, 0]),
            Some(("image/jpeg", "jpg"))
        );
        assert_eq!(
            super::detect_image_mime(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0]),
            Some(("image/png", "png"))
        );
        assert_eq!(
            super::detect_image_mime(b"RIFF\x00\x00\x00\x00WEBP"),
            Some(("image/webp", "webp"))
        );
    }
}
