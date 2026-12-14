use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;

const MAX_GAME_COVER_BYTES: u64 = 15 * 1024 * 1024;
const ALLOWED_COVER_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp"];

#[derive(Default)]
struct RegisteredGamesFilter {
    scanned_exe_stems: HashSet<String>,
    scanned_install_dirs: Vec<String>,
    frontend_exe_stems: HashSet<String>,
    frontend_install_dirs: Vec<String>,
}

static REGISTERED_GAMES_FILTER: OnceLock<Mutex<RegisteredGamesFilter>> = OnceLock::new();

fn games_filter_lock() -> &'static Mutex<RegisteredGamesFilter> {
    REGISTERED_GAMES_FILTER.get_or_init(|| Mutex::new(RegisteredGamesFilter::default()))
}

fn normalize_exe_stem(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let name = Path::new(trimmed)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(trimmed);
    name.strip_suffix(".exe")
        .or_else(|| name.strip_suffix(".EXE"))
        .unwrap_or(name)
        .trim()
        .to_ascii_lowercase()
}

fn normalize_install_dir_filter(raw: &str) -> Option<String> {
    let norm = raw
        .trim()
        .trim_matches('"')
        .trim()
        .trim_end_matches(['\\', '/'])
        .replace('/', "\\")
        .to_ascii_lowercase();
    // Skip drive roots ("c:") and overly broad system/user folders.
    if norm.len() <= 3 || !norm.contains('\\') {
        return None;
    }
    let leaf = norm.rsplit('\\').next().unwrap_or("");
    if matches!(
        leaf,
        "desktop"
            | "рабочий стол"
            | "downloads"
            | "загрузки"
            | "windows"
            | "system32"
            | "syswow64"
            | "program files"
            | "program files (x86)"
            | "common"
            | "games"
    ) {
        return None;
    }
    Some(norm)
}

pub fn update_scanned_games_filter(exe_names: Vec<String>, install_dirs: Vec<String>) {
    let Ok(mut guard) = games_filter_lock().lock() else {
        return;
    };
    guard.scanned_exe_stems = exe_names
        .into_iter()
        .map(|s| normalize_exe_stem(&s))
        .filter(|s| !s.is_empty())
        .collect();

    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
    for raw in install_dirs {
        if let Some(norm) = normalize_install_dir_filter(&raw)
            && seen.insert(norm.clone())
        {
            dirs.push(norm);
        }
    }
    guard.scanned_install_dirs = dirs;
}

pub fn update_frontend_games_filter(exe_names: Vec<String>, install_dirs: Vec<String>) {
    let Ok(mut guard) = games_filter_lock().lock() else {
        return;
    };
    guard.frontend_exe_stems = exe_names
        .into_iter()
        .map(|s| normalize_exe_stem(&s))
        .filter(|s| !s.is_empty())
        .collect();

    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
    for raw in install_dirs {
        if let Some(norm) = normalize_install_dir_filter(&raw)
            && seen.insert(norm.clone())
        {
            dirs.push(norm);
        }
    }
    guard.frontend_install_dirs = dirs;
}

fn path_starts_with_dir(full_path_norm: &str, dir_norm: &str) -> bool {
    if full_path_norm == dir_norm {
        return true;
    }
    full_path_norm.starts_with(dir_norm)
        && full_path_norm.as_bytes().get(dir_norm.len()) == Some(&b'\\')
}

pub fn is_process_registered_game(proc_stem: &str, full_exe_path: Option<&str>) -> bool {
    let stem = normalize_exe_stem(proc_stem);
    let full_norm = full_exe_path
        .map(|p| {
            p.trim()
                .trim_matches('"')
                .replace('/', "\\")
                .to_ascii_lowercase()
        })
        .unwrap_or_default();

    let Ok(guard) = games_filter_lock().lock() else {
        return false;
    };

    if !stem.is_empty()
        && (guard.scanned_exe_stems.contains(&stem) || guard.frontend_exe_stems.contains(&stem))
    {
        return true;
    }

    if !full_norm.is_empty() {
        if guard
            .scanned_install_dirs
            .iter()
            .any(|d| path_starts_with_dir(&full_norm, d))
            || guard
                .frontend_install_dirs
                .iter()
                .any(|d| path_starts_with_dir(&full_norm, d))
        {
            return true;
        }
    }

    false
}

#[tauri::command]
pub fn set_registered_games_filter(exe_names: Vec<String>, install_dirs: Vec<String>) {
    update_frontend_games_filter(exe_names, install_dirs);
}

#[derive(Debug, Clone, Serialize)]
pub struct GameInfo {
    pub id: String,
    pub title: String,
    pub platform: String,
    pub launch_uri: String,
    pub cover_url: String,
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

fn query_reg_sz(key: &str, value_name: &str) -> Option<String> {
    let mut cmd = Command::new("reg");
    cmd.args(["query", key, "/v", value_name]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    for line in text.lines() {
        if let Some(pos) = line.find("REG_SZ") {
            let raw = line[pos + "REG_SZ".len()..].trim().trim_matches('"');
            if !raw.is_empty() {
                return Some(raw.replace('/', "\\"));
            }
        }
    }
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

fn scan_steam_games_with_dirs() -> (Vec<GameInfo>, Vec<String>) {
    let mut games = Vec::new();
    let mut install_dirs = Vec::new();
    let Some(steam_path) = steam_base_path() else {
        return (games, install_dirs);
    };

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

            if let Some(dir_name) = installdir.filter(|s| !s.trim().is_empty()) {
                let full_dir = steamapps.join("common").join(dir_name.trim());
                install_dirs.push(full_dir.to_string_lossy().into_owned());
            }

            let title = name.unwrap_or_else(|| format!("App {}", appid));

            games.push(GameInfo {
                id: format!("steam_{}", appid),
                title,
                platform: "Steam".to_string(),
                launch_uri: format!("steam://rungameid/{}", appid),
                cover_url: format!(
                    "https://cdn.cloudflare.steamstatic.com/steam/apps/{}/library_600x900.jpg",
                    appid
                ),
                exe_path: String::new(),
            });
        }
    }

    (games, install_dirs)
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
    let preferred = ["DieselGameBoxTall", "Thumbnail", "DieselGameBox", "Featured"];
    for kind in preferred {
        for img in images {
            if img.get("type").and_then(|v| v.as_str()) == Some(kind) {
                if let Some(url) = img.get("url").and_then(|v| v.as_str()) {
                    if !url.trim().is_empty() {
                        return url.trim().to_string();
                    }
                }
            }
        }
    }
    String::new()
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
        let Some(id) = item.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let title = item
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .trim()
            .to_string();
        let cover = pick_catalog_cover(&item);
        if !id.trim().is_empty() && (!title.is_empty() || !cover.is_empty()) {
            map.entry(id.trim().to_string()).or_insert((title, cover));
        }
    }
}

fn collect_epic_manifest_dirs() -> Vec<PathBuf> {
    let mut raw_candidates: Vec<PathBuf> = Vec::new();

    for (key, val_name) in [
        (r"HKLM\SOFTWARE\WOW6432Node\Epic Games\EpicGamesLauncher", "AppDataPath"),
        (r"HKLM\SOFTWARE\Epic Games\EpicGamesLauncher", "AppDataPath"),
        (r"HKCU\Software\Epic Games\EpicGamesLauncher", "AppDataPath"),
        (r"HKCU\Software\Epic Games\EpicGamesLauncher", "ModSdkMetadataDir"),
    ] {
        if let Some(reg_val) = query_reg_sz(key, val_name) {
            let base = PathBuf::from(&reg_val);
            if base
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case("Manifests"))
            {
                raw_candidates.push(base);
            } else {
                raw_candidates.push(base.join("Manifests"));
                raw_candidates.push(base);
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

    let mut seen = HashSet::new();
    let mut dirs = Vec::new();
    for cand in raw_candidates {
        if !cand.is_dir() {
            continue;
        }
        let key = normalize_path_key(&cand.to_string_lossy());
        if seen.insert(key) {
            dirs.push(cand);
        }
    }
    dirs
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

fn build_epic_launch_uri(namespace: &str, item_id: &str, app_name: &str) -> String {
    if !namespace.is_empty() && !item_id.is_empty() {
        format!("com.epicgames.launcher://apps/{namespace}%3A{item_id}%3A{app_name}?action=launch&silent=true")
    } else if !app_name.is_empty() {
        format!("com.epicgames.launcher://apps/{app_name}?action=launch&silent=true")
    } else {
        "exe://direct".to_string()
    }
}

fn should_include_epic_manifest(value: &Value, check_disk: bool) -> bool {
    if value.get("bIsIncompleteInstall").and_then(|v| v.as_bool()) == Some(true) {
        return false;
    }

    let install_loc = json_str(value, "InstallLocation").trim_matches('"').trim();
    if install_loc.is_empty() || (check_disk && !Path::new(install_loc).is_dir()) {
        return false;
    }

    let app_name = json_str(value, "AppName");
    if app_name.is_empty() || app_name.to_ascii_uppercase().starts_with("UE_") {
        return false;
    }

    let display_name = json_str(value, "DisplayName");
    if display_name.to_ascii_lowercase().starts_with("unreal engine") {
        return false;
    }

    let main_game = json_str(value, "MainGameAppName");
    if !main_game.is_empty() && !main_game.eq_ignore_ascii_case(app_name) {
        return false;
    }

    if let Some(cats) = value.get("AppCategories").and_then(|v| v.as_array()) {
        let lower: Vec<String> = cats
            .iter()
            .filter_map(|c| c.as_str())
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        if !lower.is_empty() {
            let has_games = lower.iter().any(|c| c == "games");
            let is_non_game = lower
                .iter()
                .any(|c| matches!(c.as_str(), "engines" | "plugins" | "mods" | "dlc"));
            if is_non_game && !has_games {
                return false;
            }
        }
    }

    true
}

fn parse_epic_manifest_value(
    value: &Value,
    catalog: &HashMap<String, (String, String)>,
    check_disk: bool,
) -> Option<(GameInfo, String, String)> {
    if !should_include_epic_manifest(value, check_disk) {
        return None;
    }

    let install_loc = json_str(value, "InstallLocation").trim_matches('"').trim();
    let app_name = json_str(value, "AppName");
    let namespace = json_str(value, "CatalogNamespace");
    let item_id = json_str(value, "CatalogItemId");
    let launch_exe = json_str(value, "LaunchExecutable");

    let cat_entry = catalog.get(item_id);
    let mut title = json_str(value, "DisplayName").to_string();
    if title.is_empty() {
        if let Some((cat_title, _)) = cat_entry {
            if !cat_title.is_empty() {
                title = cat_title.clone();
            }
        }
    }
    if title.is_empty() {
        title = Path::new(install_loc)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(app_name)
            .to_string();
    }

    let mut cover_url = cat_entry.map(|(_, c)| c.clone()).unwrap_or_default();
    let exe_path = if !launch_exe.is_empty() {
        let candidate = Path::new(install_loc).join(launch_exe);
        if candidate.is_file() {
            candidate.to_string_lossy().into_owned()
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    if cover_url.is_empty() && check_disk && !exe_path.is_empty() {
        if let Some(icon) = crate::system_app::extract_path_icon_data_url(&exe_path) {
            cover_url = icon;
        }
    }

    let info = GameInfo {
        id: format!("epic_{app_name}"),
        title,
        platform: "Epic".to_string(),
        launch_uri: build_epic_launch_uri(namespace, item_id, app_name),
        cover_url,
        exe_path,
    };

    Some((info, app_name.to_ascii_lowercase(), normalize_path_key(install_loc)))
}

pub fn scan_epic_games() -> Vec<GameInfo> {
    let mut games = Vec::new();
    let mut seen_apps = HashSet::new();
    let mut seen_paths = HashSet::new();

    let manifest_dirs = collect_epic_manifest_dirs();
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

            let Ok(raw_bytes) = fs::read(&path) else {
                continue;
            };
            let text = String::from_utf8_lossy(&raw_bytes);
            let clean = text.trim_start_matches('\u{feff}');
            let Ok(value) = serde_json::from_str::<Value>(clean) else {
                continue;
            };

            if let Some((info, app_key, path_key)) =
                parse_epic_manifest_value(&value, &catalog, true)
            {
                if seen_apps.insert(app_key) {
                    seen_paths.insert(path_key);
                    games.push(info);
                }
            }
        }
    }

    let mut launcher_candidates = vec![program_data
        .join("Epic")
        .join("UnrealEngineLauncher")
        .join("LauncherInstalled.dat")];
    if let Some(all_users) = std::env::var_os("ALLUSERSPROFILE").filter(|s| !s.is_empty()) {
        launcher_candidates.push(
            PathBuf::from(all_users)
                .join("Epic")
                .join("UnrealEngineLauncher")
                .join("LauncherInstalled.dat"),
        );
    }

    for launcher_installed in launcher_candidates {
        let Ok(raw_bytes) = fs::read(&launcher_installed) else {
            continue;
        };
        let text = String::from_utf8_lossy(&raw_bytes);
        let clean = text.trim_start_matches('\u{feff}');
        let Ok(value) = serde_json::from_str::<Value>(clean) else {
            continue;
        };
        let Some(list) = value.get("InstallationList").and_then(|v| v.as_array()) else {
            continue;
        };
        for item in list {
            let app_name = json_str(item, "AppName");
            if app_name.is_empty() || app_name.to_ascii_uppercase().starts_with("UE_") {
                continue;
            }
            let install_loc = json_str(item, "InstallLocation").trim_matches('"').trim();
            if install_loc.is_empty() || !Path::new(install_loc).is_dir() {
                continue;
            }

            let app_key = app_name.to_ascii_lowercase();
            let path_key = normalize_path_key(install_loc);
            if seen_apps.contains(&app_key) || seen_paths.contains(&path_key) {
                continue;
            }

            let namespace = json_str(item, "NamespaceId");
            let item_id = json_str(item, "ItemId");
            let cat_entry = catalog.get(item_id);

            let title = cat_entry
                .map(|(t, _)| t.as_str())
                .filter(|t| !t.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| {
                    Path::new(install_loc)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .filter(|s| !s.is_empty())
                        .unwrap_or(app_name)
                        .to_string()
                });
            if title.to_ascii_lowercase().starts_with("unreal engine") {
                continue;
            }
            let cover_url = cat_entry.map(|(_, c)| c.clone()).unwrap_or_default();

            seen_apps.insert(app_key);
            seen_paths.insert(path_key);
            games.push(GameInfo {
                id: format!("epic_{app_name}"),
                title,
                platform: "Epic".to_string(),
                launch_uri: build_epic_launch_uri(namespace, item_id, app_name),
                cover_url,
                exe_path: String::new(),
            });
        }
    }

    games
}

#[tauri::command]
pub fn scan_games() -> Vec<GameInfo> {
    let (mut games, mut install_dirs) = scan_steam_games_with_dirs();
    let epic_games = scan_epic_games();
    for g in &epic_games {
        if !g.exe_path.is_empty()
            && let Some(parent) = Path::new(&g.exe_path).parent()
        {
            install_dirs.push(parent.to_string_lossy().into_owned());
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

    games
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
        return launch_executable_with_cwd(exe, None);
    }

    let allowed =
        trimmed.starts_with("steam://") || trimmed.starts_with("com.epicgames.launcher://");
    if !allowed {
        return Err("Неподдерживаемый адрес запуска игры".to_string());
    }

    match app.opener().open_url(trimmed, None::<&str>) {
        Ok(()) => Ok(()),
        Err(uri_err) => {
            if let Some(exe) = exe_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if Path::new(exe).is_file() {
                    return launch_executable_with_cwd(exe, None)
                        .map_err(|e| format!("{uri_err}; exe fallback failed: {e}"));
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

fn cover_file_to_data_url(path: &Path, mime: &str) -> Result<String, String> {
    let meta = fs::metadata(path).map_err(|e| format!("Не удалось прочитать обложку: {e}"))?;
    if meta.len() > MAX_GAME_COVER_BYTES {
        return Err("Файл обложки слишком большой (максимум 15 МБ)".to_string());
    }
    let bytes = fs::read(path).map_err(|e| format!("Не удалось прочитать обложку: {e}"))?;
    Ok(format!(
        "data:{mime};base64,{}",
        crate::system_app::encode_base64(&bytes)
    ))
}

#[tauri::command]
pub async fn pick_custom_game_exe() -> Result<Option<CustomGamePick>, String> {
    let picked = crate::run_on_sta_thread(|| {
        rfd::FileDialog::new()
            .set_title("Выбрать файл игры")
            .add_filter("Игры и ярлыки", &["exe", "lnk", "bat", "cmd"])
            .add_filter("Все файлы", &["*"])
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
) -> Result<Option<String>, String> {
    let safe_id = validate_game_id(&game_id)?.to_string();

    let picked = crate::run_on_sta_thread(|| {
        rfd::FileDialog::new()
            .set_title("Выбрать обложку игры")
            .add_filter("Изображения", ALLOWED_COVER_EXTS)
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
    let mime = crate::system_app::mime_for_ext(&ext)
        .ok_or_else(|| "Поддерживаются только PNG, JPG, JPEG и WEBP".to_string())?;

    let meta = fs::metadata(&src_path).map_err(|e| format!("Не удалось прочитать файл: {e}"))?;
    if meta.len() > MAX_GAME_COVER_BYTES {
        return Err("Файл обложки слишком большой (максимум 15 МБ)".to_string());
    }

    let dir = game_covers_dir(&app)?;
    remove_existing_game_covers(&dir, &safe_id);

    let dest = dir.join(format!("{safe_id}.{ext}"));
    fs::copy(&src_path, &dest).map_err(|e| format!("Не удалось сохранить обложку: {e}"))?;
    cover_file_to_data_url(&dest, mime).map(Some)
}

#[tauri::command]
pub fn load_game_cover(app: tauri::AppHandle, game_id: String) -> Result<Option<String>, String> {
    let safe_id = validate_game_id(&game_id)?;
    let dir = game_covers_dir(&app)?;
    for ext in ALLOWED_COVER_EXTS {
        let candidate = dir.join(format!("{safe_id}.{ext}"));
        if candidate.is_file()
            && let Some(mime) = crate::system_app::mime_for_ext(ext)
        {
            return cover_file_to_data_url(&candidate, mime).map(Some);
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
pub fn launch_custom_game(path: String, args: Option<String>) -> Result<(), String> {
    launch_executable_with_cwd(&path, args.as_deref())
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
        let raw = "\u{feff}{\"DisplayName\":\"Alan Wake\",\"InstallLocation\":\"C:\\\\Games\\\\AW\",\"AppName\":\"aw1\",\"CatalogNamespace\":\"ns\",\"CatalogItemId\":\"it\"}";
        let val: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}')).unwrap();
        assert!(should_include_epic_manifest(&val, false));

        let catalog = HashMap::new();
        let (info, _, _) = parse_epic_manifest_value(&val, &catalog, false).unwrap();
        assert_eq!(info.title, "Alan Wake");
        assert_eq!(info.platform, "Epic");
        assert_eq!(
            info.launch_uri,
            "com.epicgames.launcher://apps/ns%3Ait%3Aaw1?action=launch&silent=true"
        );

        let dlc: Value = serde_json::from_str(
            r#"{"InstallLocation":"C:\\Games\\AW","AppName":"dlc1","MainGameAppName":"aw1"}"#,
        )
        .unwrap();
        assert!(!should_include_epic_manifest(&dlc, false));

        let engine: Value = serde_json::from_str(
            r#"{"InstallLocation":"C:\\UE","AppName":"UE_5.4","AppCategories":["engines"]}"#,
        )
        .unwrap();
        assert!(!should_include_epic_manifest(&engine, false));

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

        let ue_name: Value = serde_json::from_str(
            r#"{"DisplayName":"Unreal Engine 5.4","InstallLocation":"C:\\UE","AppName":"UnrealEngine5"}"#,
        )
        .unwrap();
        assert!(!should_include_epic_manifest(&ue_name, false));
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
    fn registered_games_filter_matches_exes_and_install_subdirs() {
        super::update_scanned_games_filter(
            vec![r"C:\Games\Hades\Hades.exe".into()],
            vec![r"D:\SteamLibrary\steamapps\common\Cyberpunk 2077".into()],
        );
        super::update_frontend_games_filter(
            vec!["Witcher3.exe".into()],
            vec![r"E:\Repacks\Elden Ring".into()],
        );

        assert!(super::is_process_registered_game("hades", None));
        assert!(super::is_process_registered_game("witcher3.exe", None));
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
}
