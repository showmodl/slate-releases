use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone, Serialize)]
pub struct GameInfo {
    pub id: String,
    pub title: String,
    pub platform: String,
    pub launch_uri: String,
    pub cover_url: String,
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
            });
        }
    }

    games
}

pub fn scan_epic_games() -> Vec<GameInfo> {
    let mut games = Vec::new();
    let manifests_dir = PathBuf::from(r"C:\ProgramData\Epic\EpicGamesLauncher\Data\Manifests");

    let Ok(entries) = fs::read_dir(&manifests_dir) else {
        return games;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
            continue;
        };
        if !ext.eq_ignore_ascii_case("item") {
            continue;
        }

        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<Value>(&text) else {
            continue;
        };

        if value.get("bIsIncompleteInstall").and_then(|v| v.as_bool()) == Some(true) {
            continue;
        }

        let display_name = value
            .get("DisplayName")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let namespace = value
            .get("CatalogNamespace")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let item_id = value
            .get("CatalogItemId")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let app_name = value
            .get("AppName")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();

        if display_name.is_empty() {
            continue;
        }

        games.push(GameInfo {
            id: format!("epic_{}", app_name),
            title: display_name,
            platform: "Epic".to_string(),
            launch_uri: format!(
                "com.epicgames.launcher://apps/{}%3A{}%3A{}?action=launch&silent=true",
                namespace, item_id, app_name
            ),
            cover_url: String::new(),
        });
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
pub fn launch_game(uri: String) -> Result<(), String> {
    let trimmed = uri.trim();
    let allowed =
        trimmed.starts_with("steam://") || trimmed.starts_with("com.epicgames.launcher://");
    if !allowed {
        return Err("Неподдерживаемый адрес запуска игры".to_string());
    }

    Command::new("explorer")
        .arg(trimmed)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}
