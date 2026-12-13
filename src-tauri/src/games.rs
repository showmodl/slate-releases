use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri_plugin_opener::OpenerExt;

#[derive(Debug, Clone, Serialize)]
pub struct GameInfo {
    pub id: String,
    pub title: String,
    pub platform: String,
    pub launch_uri: String,
    pub cover_url: String,
    pub exe_path: String,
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

fn registry_steam_path() -> Option<PathBuf> {
    let mut cmd = Command::new("reg");
    cmd.args(["query", r"HKCU\Software\Valve\Steam", "/v", "SteamPath"]);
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
            let raw = line[pos + "REG_SZ".len()..].trim();
            if !raw.is_empty() {
                return Some(PathBuf::from(raw.replace('/', "\\")));
            }
        }
    }
    None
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

pub fn scan_steam_games() -> Vec<GameInfo> {
    let mut games = Vec::new();
    let Some(steam_path) = steam_base_path() else {
        return games;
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
            for line in text.lines() {
                if appid.is_none() {
                    appid = extract_acf_value(line, "appid");
                }
                if name.is_none() {
                    name = extract_acf_value(line, "name");
                }
            }

            let Some(appid) = appid else {
                continue;
            };
            if appid == "228980" {
                continue;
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

    games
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

fn load_epic_catalog_cache(program_data: &Path) -> HashMap<String, (String, String)> {
    let mut map = HashMap::new();
    let cache_path = program_data
        .join("Epic")
        .join("EpicGamesLauncher")
        .join("Data")
        .join("Catalog")
        .join("catcache.bin");
    let Ok(raw) = fs::read_to_string(&cache_path) else {
        return map;
    };
    let Some(bytes) = decode_base64(raw.trim()) else {
        return map;
    };
    let Ok(text) = String::from_utf8(bytes) else {
        return map;
    };
    let clean = text.trim_start_matches('\u{feff}');
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(clean) else {
        return map;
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
            map.insert(id.trim().to_string(), (title, cover));
        }
    }
    map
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
    } else {
        format!("com.epicgames.launcher://apps/{app_name}?action=launch&silent=true")
    }
}

fn should_include_epic_manifest(value: &Value, check_disk: bool) -> bool {
    if value.get("bIsIncompleteInstall").and_then(|v| v.as_bool()) == Some(true) {
        return false;
    }

    let install_loc = json_str(value, "InstallLocation");
    if install_loc.is_empty() || (check_disk && !Path::new(install_loc).is_dir()) {
        return false;
    }

    let app_name = json_str(value, "AppName");
    if app_name.is_empty() || app_name.to_ascii_uppercase().starts_with("UE_") {
        return false;
    }

    let main_game = json_str(value, "MainGameAppName");
    if !main_game.is_empty() && main_game != app_name {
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

    let install_loc = json_str(value, "InstallLocation");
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

    let cover_url = cat_entry.map(|(_, c)| c.clone()).unwrap_or_default();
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

    let program_data = program_data_dir();
    let catalog = load_epic_catalog_cache(&program_data);

    let manifests_dir = program_data
        .join("Epic")
        .join("EpicGamesLauncher")
        .join("Data")
        .join("Manifests");

    if let Ok(entries) = fs::read_dir(&manifests_dir) {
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

            let Ok(text) = fs::read_to_string(&path) else {
                continue;
            };
            let clean = text.trim_start_matches('\u{feff}');
            let Ok(value) = serde_json::from_str::<Value>(clean) else {
                continue;
            };

            if let Some((info, app_key, path_key)) = parse_epic_manifest_value(&value, &catalog, true) {
                seen_apps.insert(app_key);
                seen_paths.insert(path_key);
                games.push(info);
            }
        }
    }

    let launcher_installed = program_data
        .join("Epic")
        .join("UnrealEngineLauncher")
        .join("LauncherInstalled.dat");

    if let Ok(text) = fs::read_to_string(&launcher_installed) {
        let clean = text.trim_start_matches('\u{feff}');
        if let Ok(value) = serde_json::from_str::<Value>(clean) {
            if let Some(list) = value.get("InstallationList").and_then(|v| v.as_array()) {
                for item in list {
                    let app_name = json_str(item, "AppName");
                    if app_name.is_empty() || app_name.to_ascii_uppercase().starts_with("UE_") {
                        continue;
                    }
                    let install_loc = json_str(item, "InstallLocation");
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
        }
    }

    games
}

#[tauri::command]
pub fn scan_games() -> Vec<GameInfo> {
    let mut games = scan_steam_games();
    games.extend(scan_epic_games());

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
                    return app
                        .opener()
                        .open_path(exe, None::<&str>)
                        .map_err(|e| format!("{uri_err}; exe fallback failed: {e}"));
                }
            }
            Err(uri_err.to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{decode_base64, parse_epic_manifest_value, should_include_epic_manifest};
    use serde_json::Value;
    use std::collections::HashMap;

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
    }
}
