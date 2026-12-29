//! Smart local game folder auto-discovery and automatic Steam vertical cover matching.

use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::Manager;

const AUTO_COVERS_CACHE_DIR: &str = "covers";
const MAX_GAME_SCAN_DEPTH: usize = 4;
const MAX_COVER_BYTES: usize = 10 * 1024 * 1024;
const MAX_CUSTOM_COVER_BYTES: u64 = 15 * 1024 * 1024;
const COVER_FETCH_TIMEOUT_SECS: u64 = 7;
const MIN_STEAM_MATCH_SCORE: f32 = 0.58;
const ALLOWED_COVER_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp"];

const SKIP_ROOT_WRAPPERS: &[&str] = &[
    "steamlibrary",
    "steam",
    "steamapps",
    "epic games",
    "epic",
    "ubisoft",
    "ea games",
    "origin games",
    "riot games",
    "battle.net",
    "gog galaxy",
    "xboxgames",
    "windowsapps",
    "_redist",
    "_commonredist",
    "commonredist",
    "redist",
    "$recycle.bin",
    "system volume information",
    "temp",
    "tmp",
    "downloads",
    "installers",
    "setup",
    "saves",
    "mods",
    "screenshots",
    "videos",
];

const SKIP_GAME_SUBDIRS: &[&str] = &[
    "_redist",
    "_commonredist",
    "commonredist",
    "redist",
    "directx",
    "vcredist",
    "dotnet",
    "support",
    "bonus",
    "soundtrack",
    "ost",
    "artbook",
    "tools",
    "sdk",
    "crashreport",
    "crashreporter",
    "crashpad",
    "__macosx",
    "thirdparty",
    "redistributables",
    "installers",
    "prerequisites",
    "prereq",
    "easyanticheat",
    "battleye",
    "anticheat",
    "mods",
];

const EXE_BLACKLIST_SUBSTRINGS: &[&str] = &[
    "unins",
    "uninstall",
    "setup",
    "install",
    "vc_redist",
    "vcredist",
    "dxsetup",
    "dotnet",
    "crashreport",
    "crashhandler",
    "unitycrashhandler",
    "ue4prereq",
    "ueprereq",
    "easyanticheat",
    "battleye",
    "beservice",
    "reportbug",
    "bugsplat",
    "cefsubprocess",
    "zfgamebrowser",
    "webhelper",
    "updater",
    "patcher",
    "quicksfv",
    "verify",
    "md5",
    "redist",
    "physx",
    "openal",
    "7za",
    "7z",
    "createdump",
    "dxwebsetup",
];

const NOISE_TITLE_PHRASES: &[&str] = &[
    "r.g. mechanics",
    "r g mechanics",
    "rg mechanics",
    "fitgirl repack",
    "dodi repack",
    "chovka repack",
    "by fitgirl",
    "by dodi",
    "by chovka",
    "by decepticon",
    "by xatab",
    "by igruha",
    "by mechanics",
    "all dlc",
    "incl dlc",
    "with dlc",
    "complete edition",
    "game of the year",
    "goty edition",
];

const NOISE_TITLE_TOKENS: &[&str] = &[
    "repack",
    "portable",
    "steamrip",
    "gog",
    "dlc",
    "dlcs",
    "rus",
    "eng",
    "x64",
    "x86",
    "win64",
    "win32",
    "fitgirl",
    "dodi",
    "chovka",
    "decepticon",
    "xatab",
    "igruha",
    "mechanics",
    "codex",
    "skidrow",
    "plaza",
    "elamigos",
    "tenoke",
    "rune",
    "empress",
    "goldberg",
    "reloaded",
    "cpy",
    "flt",
    "kaos",
];

const GENERIC_FOLDER_NAMES: &[&str] = &[
    "new folder",
    "новая папка",
    "нова папка",
    "games",
    "game",
    "folder",
    "test",
    "temp",
    "backup",
    "downloads",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalGameCandidate {
    pub folder_path: String,
    pub exe_path: String,
    pub clean_name: String,
    pub raw_folder_name: String,
    pub icon_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalCoverMatch {
    pub cover_path: String,
    pub data_url: String,
    pub steam_appid: Option<u64>,
}

#[derive(Debug, Clone)]
struct ExeCandidate {
    path: PathBuf,
    rel_path_low: String,
    file_name_low: String,
    stem_low: String,
    size: u64,
    depth: usize,
}

fn covers_cache_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Failed to resolve cache directory: {e}"))?
        .join(AUTO_COVERS_CACHE_DIR);
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create covers cache dir: {e}"))?;
    Ok(dir)
}

fn hash_hex_16(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(16);
    for b in &digest[..8] {
        use std::fmt::Write as _;
        let _ = write!(hex, "{b:02x}");
    }
    hex
}

fn normalize_win_path(raw: &str) -> String {
    raw.trim()
        .trim_matches('"')
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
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

fn write_bytes_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create parent dir: {e}"))?;
    }
    let tmp = target.with_extension(format!("tmp.{}", std::process::id()));
    let write_res = (|| -> Result<(), String> {
        let mut f = File::create(&tmp).map_err(|e| format!("Failed to create temp file: {e}"))?;
        f.write_all(bytes)
            .map_err(|e| format!("Failed to write temp file: {e}"))?;
        f.sync_all()
            .map_err(|e| format!("Failed to flush temp file: {e}"))?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if target.exists() {
        let _ = fs::remove_file(target);
    }
    fs::rename(&tmp, target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Failed to finalize cached file: {e}")
    })
}

fn strip_bracket_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut square = 0usize;
    let mut round = 0usize;
    for ch in input.chars() {
        match ch {
            '[' => square += 1,
            ']' => {
                if square > 0 {
                    square -= 1;
                }
            }
            '(' => round += 1,
            ')' => {
                if round > 0 {
                    round -= 1;
                }
            }
            _ if square == 0 && round == 0 => out.push(ch),
            _ => {}
        }
    }
    out
}

fn is_version_token(tok_low: &str) -> bool {
    if let Some(rest) = tok_low.strip_prefix('v')
        && rest.starts_with(|c: char| c.is_ascii_digit())
    {
        return rest
            .chars()
            .all(|c| c.is_ascii_digit() || c == '.' || c.is_ascii_alphabetic());
    }
    if let Some(rest) = tok_low.strip_prefix("multi")
        && !rest.is_empty()
        && rest.chars().all(|c| c.is_ascii_digit())
    {
        return true;
    }
    false
}

/// Cleans repack/portable folder names into a readable game title.
pub fn clean_game_title(folder_name: &str) -> String {
    let raw = folder_name.trim();
    if raw.is_empty() {
        return String::new();
    }

    let stripped = strip_bracket_tags(raw);
    let base = if stripped.trim().is_empty() {
        raw.to_string()
    } else {
        stripped
    };

    // Replace underscores, dots, and '+' with spaces while preserving intra-word hyphens (e.g. Half-Life).
    let mut spaced = base
        .replace(['_', '+'], " ")
        .replace('.', " ")
        .to_string();

    // Remove multi-word repack/group phrases case-insensitively.
    for phrase in NOISE_TITLE_PHRASES {
        let p_low = phrase.replace('.', " ");
        loop {
            let s_low = spaced.to_lowercase();
            let Some(pos) = s_low.find(&p_low) else {
                break;
            };
            let end = pos + p_low.len();
            let before_ok = pos == 0
                || s_low[..pos]
                    .chars()
                    .last()
                    .map(|c| !c.is_alphanumeric())
                    .unwrap_or(true);
            let after_ok = end >= s_low.len()
                || s_low[end..]
                    .chars()
                    .next()
                    .map(|c| !c.is_alphanumeric())
                    .unwrap_or(true);
            if before_ok && after_ok {
                spaced.replace_range(pos..end, " ");
            } else {
                break;
            }
        }
    }

    // Tokenize and drop version/build/update/patch/noise markers.
    let raw_tokens: Vec<&str> = spaced.split_whitespace().collect();
    let mut out_tokens: Vec<String> = Vec::with_capacity(raw_tokens.len());
    let mut i = 0usize;
    while i < raw_tokens.len() {
        let tok = raw_tokens[i].trim_matches(|c: char| c == ',' || c == ';');
        let low = tok.to_lowercase();
        let next_is_num = raw_tokens
            .get(i + 1)
            .map(|n| {
                n.chars()
                    .next()
                    .map(|c| c.is_ascii_digit())
                    .unwrap_or(false)
            })
            .unwrap_or(false);

        if low.is_empty() || low == "-" || low == "–" || low == "—" {
            i += 1;
            continue;
        }
        // Handle "v 2 12a" or "build 42" or "update 4" or "patch 1 2"
        if matches!(low.as_str(), "build" | "update" | "patch" | "ver" | "hotfix") {
            i += 1;
            while i < raw_tokens.len() {
                let nt = raw_tokens[i];
                if nt
                    .chars()
                    .all(|c| c.is_ascii_digit() || c == '.' || c.is_ascii_lowercase())
                    && nt.chars().any(|c| c.is_ascii_digit())
                {
                    i += 1;
                } else {
                    break;
                }
            }
            continue;
        }
        // Handle "v2 12a" split by dot -> space replacement: if token is v<digits> drop trailing numeric parts too.
        if is_version_token(&low) {
            i += 1;
            while i < raw_tokens.len() {
                let nt = raw_tokens[i];
                if nt
                    .chars()
                    .all(|c| c.is_ascii_digit() || c.is_ascii_lowercase())
                    && nt.chars().any(|c| c.is_ascii_digit())
                    && nt.len() <= 6
                {
                    i += 1;
                } else {
                    break;
                }
            }
            continue;
        }
        if low == "v" && next_is_num {
            i += 2;
            while i < raw_tokens.len()
                && raw_tokens[i].chars().any(|c| c.is_ascii_digit())
                && raw_tokens[i].len() <= 6
            {
                i += 1;
            }
            continue;
        }
        if NOISE_TITLE_TOKENS.contains(&low.as_str()) {
            i += 1;
            continue;
        }
        out_tokens.push(tok.to_string());
        i += 1;
    }

    while out_tokens
        .last()
        .map(|t| t.eq_ignore_ascii_case("by") || t == "-")
        .unwrap_or(false)
    {
        out_tokens.pop();
    }

    let cleaned = out_tokens
        .join(" ")
        .trim_matches(|c: char| c.is_whitespace() || c == '-' || c == '–' || c == '—')
        .to_string();

    if cleaned.is_empty() {
        raw.to_string()
    } else {
        cleaned
    }
}

fn is_blacklisted_exe(file_name_low: &str) -> bool {
    EXE_BLACKLIST_SUBSTRINGS
        .iter()
        .any(|needle| file_name_low.contains(needle))
}

fn alnum_only(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

fn title_initials(title: &str) -> String {
    let mut out = String::new();
    for word in title.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()) {
        if word.chars().all(|c| c.is_ascii_digit()) {
            out.push_str(word);
        } else if let Some(ch) = word.chars().next() {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
        }
    }
    out
}

fn dir_has_game_markers(dir: &Path) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if matches!(
            name.as_str(),
            "unityplayer.dll"
                | "steam_api.dll"
                | "steam_api64.dll"
                | "d3d11.dll"
                | "d3d12.dll"
                | "vulkan-1.dll"
                | "fmod.dll"
                | "fmodstudio.dll"
                | "bink2w64.dll"
                | "gameassembly.dll"
                | "data"
        ) || name.starts_with("eossdk")
            || name.ends_with(".pak")
            || name.ends_with(".pck")
            || name.ends_with("_data")
        {
            return true;
        }
    }
    false
}

fn collect_exe_candidates(
    root: &Path,
    dir: &Path,
    depth: usize,
    out: &mut Vec<ExeCandidate>,
) {
    if depth > MAX_GAME_SCAN_DEPTH {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if ft.is_dir() {
            if ft.is_symlink() || depth >= MAX_GAME_SCAN_DEPTH {
                continue;
            }
            let dname = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if SKIP_GAME_SUBDIRS.contains(&dname.as_str()) {
                continue;
            }
            collect_exe_candidates(root, &path, depth + 1, out);
            continue;
        }
        if !ft.is_file() {
            continue;
        }
        let ext_ok = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("exe"))
            .unwrap_or(false);
        if !ext_ok {
            continue;
        }
        let file_name_low = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if is_blacklisted_exe(&file_name_low) {
            continue;
        }
        let stem_low = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let rel_path_low = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('/', "\\")
            .to_ascii_lowercase();
        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
        out.push(ExeCandidate {
            path,
            rel_path_low,
            file_name_low,
            stem_low,
            size,
            depth,
        });
    }
}

fn score_title_similarity(clean_title: &str, stem_low: &str) -> i32 {
    let title_alnum = alnum_only(clean_title);
    let stem_alnum = alnum_only(stem_low);
    if title_alnum.is_empty() || stem_alnum.is_empty() {
        return 0;
    }
    if stem_alnum == title_alnum {
        return 65;
    }
    let initials = title_initials(clean_title);
    if initials.len() >= 2 && (stem_alnum == initials || stem_alnum.starts_with(&initials)) {
        return 45;
    }
    if title_alnum.len() >= 4
        && stem_alnum.len() >= 4
        && (title_alnum.contains(&stem_alnum) || stem_alnum.contains(&title_alnum))
    {
        return 42;
    }
    let t_words: HashSet<String> = clean_title
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.len() >= 2)
        .map(|w| w.to_lowercase())
        .collect();
    if !t_words.is_empty() {
        let hits = t_words
            .iter()
            .filter(|w| stem_alnum.contains(w.as_str()))
            .count();
        if (hits as f32) / (t_words.len() as f32) >= 0.5 {
            return 30;
        }
    }
    0
}

fn pick_best_exe_in_game_dir(game_dir: &Path, clean_title: &str) -> Option<PathBuf> {
    let mut cands = Vec::new();
    collect_exe_candidates(game_dir, game_dir, 0, &mut cands);
    if cands.is_empty() {
        return None;
    }

    let root_has_markers = dir_has_game_markers(game_dir);
    let stems: HashSet<String> = cands.iter().map(|c| c.stem_low.clone()).collect();
    let mut marker_cache: HashMap<PathBuf, bool> = HashMap::new();

    let mut best: Option<(i32, u64, PathBuf)> = None;

    for cand in cands {
        let mut score = 0i32;

        // Unreal Engine Shipping binary bonus.
        let is_ue_win64 = cand.rel_path_low.contains("binaries\\win64\\")
            && cand.file_name_low.ends_with("-win64-shipping.exe");
        let is_ue_win32 = cand.rel_path_low.contains("binaries\\win32\\")
            && cand.file_name_low.ends_with("-win32-shipping.exe");
        if is_ue_win64 {
            score += 80;
        } else if is_ue_win32 {
            score += 65;
        }

        // Unity sibling {stem}_Data folder bonus.
        let parent_opt = cand.path.parent();
        let is_unity = parent_opt
            .map(|p| {
                let data_dir = p.join(format!(
                    "{}_Data",
                    cand.path.file_stem().and_then(|s| s.to_str()).unwrap_or("")
                ));
                data_dir.is_dir()
            })
            .unwrap_or(false);
        if is_unity {
            score += 70;
        }

        let name_score = score_title_similarity(clean_title, &cand.stem_low);
        score += name_score;

        let local_markers = parent_opt
            .map(|p| {
                *marker_cache
                    .entry(p.to_path_buf())
                    .or_insert_with(|| dir_has_game_markers(p))
            })
            .unwrap_or(false);
        if local_markers {
            score += 35;
        } else if root_has_markers {
            score += 20;
        }

        // Binary size heuristic.
        if cand.size >= 10 * 1024 * 1024 {
            score += 25;
        } else if cand.size >= 2 * 1024 * 1024 {
            score += 18;
        } else if cand.size >= 500 * 1024 {
            score += 10;
        } else if cand.size < 200 * 1024 {
            score -= 15;
        }

        // Prefer shallow executables or standard bin/x64 / binaries/win64 layouts.
        if cand.depth == 0
            || cand.rel_path_low.contains("bin\\x64\\")
            || cand.rel_path_low.contains("binaries\\win64\\")
        {
            score += 12;
        } else if cand.depth == 1 {
            score += 8;
        }

        // Soft penalties for secondary helpers/launchers.
        if cand.stem_low.contains("launcher") {
            score -= 18;
        }
        for pen in [
            "config",
            "settings",
            "benchmark",
            "server",
            "dedicated",
            "editor",
            "modmanager",
            "tool",
        ] {
            if cand.stem_low.contains(pen) {
                score -= 35;
                break;
            }
        }
        if cand.stem_low.ends_with("32") {
            let sibling64 = format!("{}64", &cand.stem_low[..cand.stem_low.len() - 2]);
            if stems.contains(&sibling64) {
                score -= 12;
            }
        } else if cand.stem_low.ends_with("64") {
            let sibling32 = format!("{}32", &cand.stem_low[..cand.stem_low.len() - 2]);
            if stems.contains(&sibling32) {
                score += 6;
            }
        }

        let qualifies = score >= 25
            && (local_markers
                || root_has_markers
                || cand.size >= 500_000
                || is_ue_win64
                || is_ue_win32
                || is_unity
                || name_score >= 40);
        if !qualifies {
            continue;
        }

        let replace = match &best {
            None => true,
            Some((best_score, best_size, _)) => {
                score > *best_score || (score == *best_score && cand.size > *best_size)
            }
        };
        if replace {
            best = Some((score, cand.size, cand.path));
        }
    }

    best.map(|(_, _, p)| p)
}

fn scan_folders_sync(
    icon_cache_dir: &Path,
    folders: &[String],
    known_paths: &[String],
    ignored_dirs: &[String],
) -> Vec<LocalGameCandidate> {
    let ignored_set: HashSet<String> = ignored_dirs
        .iter()
        .map(|s| normalize_win_path(s))
        .filter(|s| !s.is_empty())
        .collect();
    let known_norm: Vec<String> = known_paths
        .iter()
        .map(|s| normalize_win_path(s))
        .filter(|s| !s.is_empty())
        .collect();

    let mut seen_folders: HashSet<String> = HashSet::new();
    let mut results = Vec::new();

    for raw_root in folders {
        let root_path = PathBuf::from(raw_root.trim().trim_matches('"'));
        if !root_path.is_dir() {
            continue;
        }
        let Ok(entries) = fs::read_dir(&root_path) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if !ft.is_dir() || ft.is_symlink() {
                continue;
            }
            let raw_folder_name = entry.file_name().to_string_lossy().into_owned();
            let dir_low = raw_folder_name.to_ascii_lowercase();
            if SKIP_ROOT_WRAPPERS.contains(&dir_low.as_str()) {
                continue;
            }
            let game_dir = entry.path();
            let folder_str = game_dir.to_string_lossy().into_owned();
            let folder_norm = normalize_win_path(&folder_str);
            if folder_norm.is_empty()
                || ignored_set.contains(&folder_norm)
                || !seen_folders.insert(folder_norm.clone())
            {
                continue;
            }
            let folder_prefix = format!("{folder_norm}\\");
            let already_known = known_norm
                .iter()
                .any(|k| k == &folder_norm || k.starts_with(&folder_prefix));
            if already_known {
                continue;
            }

            let clean_name = clean_game_title(&raw_folder_name);
            let Some(exe_path) = pick_best_exe_in_game_dir(&game_dir, &clean_name) else {
                continue;
            };
            let exe_str = exe_path.to_string_lossy().into_owned();
            let icon_path = crate::apps::ensure_cached_icon_in_dir(icon_cache_dir, &exe_str);
            results.push(LocalGameCandidate {
                folder_path: folder_str,
                exe_path: exe_str,
                clean_name,
                raw_folder_name,
                icon_path,
            });
        }
    }

    results.sort_by(|a, b| {
        a.clean_name
            .to_lowercase()
            .cmp(&b.clean_name.to_lowercase())
            .then_with(|| a.clean_name.cmp(&b.clean_name))
    });
    results
}

fn normalize_match_tokens(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    for raw in s.split(|c: char| !c.is_alphanumeric()) {
        let low = raw.trim().to_lowercase();
        if low.is_empty() || matches!(low.as_str(), "the" | "of" | "a" | "an" | "edition" | "tm") {
            continue;
        }
        let mapped = match low.as_str() {
            "ii" => "2".to_string(),
            "iii" => "3".to_string(),
            "iv" => "4".to_string(),
            "vi" => "6".to_string(),
            "vii" => "7".to_string(),
            "viii" => "8".to_string(),
            "ix" => "9".to_string(),
            _ => low,
        };
        out.push(mapped);
    }
    out
}

pub fn score_steam_search_match(query_title: &str, candidate_name: &str) -> f32 {
    let q_trim = query_title.trim().to_lowercase();
    if q_trim.len() < 2 || GENERIC_FOLDER_NAMES.contains(&q_trim.as_str()) {
        return 0.0;
    }
    let c_trim = candidate_name.trim().to_lowercase();
    if c_trim.is_empty() {
        return 0.0;
    }

    let q_tokens = normalize_match_tokens(&q_trim);
    let c_tokens = normalize_match_tokens(&c_trim);
    if q_tokens.is_empty() || c_tokens.is_empty() {
        return 0.0;
    }

    let q_joined = q_tokens.join(" ");
    let c_joined = c_tokens.join(" ");
    if q_joined == c_joined {
        return 1.0;
    }

    let q_set: HashSet<&str> = q_tokens.iter().map(String::as_str).collect();
    let c_set: HashSet<&str> = c_tokens.iter().map(String::as_str).collect();
    let inter = q_set.intersection(&c_set).count() as f32;
    let union = q_set.union(&c_set).count() as f32;
    let mut score = if union > 0.0 { inter / union } else { 0.0 };

    if c_joined.starts_with(&q_joined) || q_joined.starts_with(&c_joined) {
        score = score.max(0.72);
    }

    // Penalize non-game extras unless explicitly present in the query title.
    for extra in [
        "soundtrack",
        "ost",
        "dlc",
        "demo",
        "artbook",
        "season pass",
        "wallpaper",
        "trial",
    ] {
        if c_trim.contains(extra) && !q_trim.contains(extra) {
            score -= 0.45;
        }
    }

    score.clamp(0.0, 1.0)
}

fn percent_encode_query(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else if b == b' ' {
            out.push('+');
        } else {
            use std::fmt::Write as _;
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

fn build_http_client() -> Option<reqwest::Client> {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .timeout(Duration::from_secs(COVER_FETCH_TIMEOUT_SECS))
        .user_agent("Slate/2.8")
        .build()
        .ok()
}

fn find_cached_local_cover(cache_dir: &Path, stem: &str) -> Option<(String, String)> {
    for ext in ALLOWED_COVER_EXTS {
        let cand = cache_dir.join(format!("{stem}.{ext}"));
        if !cand.is_file() {
            continue;
        }
        let Ok(meta) = fs::metadata(&cand) else {
            continue;
        };
        if meta.len() < 512 || meta.len() > MAX_COVER_BYTES as u64 {
            continue;
        }
        let Ok(bytes) = fs::read(&cand) else {
            continue;
        };
        let Some((mime, _)) = detect_image_mime(&bytes) else {
            continue;
        };
        let data_url = format!(
            "data:{mime};base64,{}",
            crate::system_app::encode_base64(&bytes)
        );
        return Some((cand.to_string_lossy().into_owned(), data_url));
    }
    None
}

async fn download_valid_image(client: &reqwest::Client, url: &str) -> Option<Vec<u8>> {
    let resp = client.get(url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let bytes = resp.bytes().await.ok()?;
    if bytes.len() < 512 || bytes.len() > MAX_COVER_BYTES {
        return None;
    }
    detect_image_mime(&bytes)?;
    Some(bytes.to_vec())
}

#[tauri::command]
pub async fn scan_local_game_folders(
    app: tauri::AppHandle,
    folders: Vec<String>,
    known_paths: Vec<String>,
    ignored_dirs: Vec<String>,
) -> Result<Vec<LocalGameCandidate>, String> {
    let icon_cache_dir = crate::apps::app_icons_cache_dir_pub(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        scan_folders_sync(&icon_cache_dir, &folders, &known_paths, &ignored_dirs)
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn match_local_game_cover(
    app: tauri::AppHandle,
    title: String,
    force: Option<bool>,
) -> Result<Option<LocalCoverMatch>, String> {
    let clean_title = clean_game_title(&title);
    if clean_title.trim().len() < 2
        || GENERIC_FOLDER_NAMES.contains(&clean_title.trim().to_lowercase().as_str())
    {
        return Ok(None);
    }

    let cache_dir = covers_cache_dir(&app)?;
    let stem = format!("local_{}", hash_hex_16(&clean_title.to_lowercase()));
    if force != Some(true)
        && let Some((cover_path, data_url)) = find_cached_local_cover(&cache_dir, &stem)
    {
        return Ok(Some(LocalCoverMatch {
            cover_path,
            data_url,
            steam_appid: None,
        }));
    }

    let Some(client) = build_http_client() else {
        return Ok(None);
    };

    let search_url = format!(
        "https://store.steampowered.com/api/storesearch/?term={}&l=english&cc=US",
        percent_encode_query(&clean_title)
    );
    let Ok(resp) = client.get(&search_url).send().await else {
        return Ok(None);
    };
    if !resp.status().is_success() {
        return Ok(None);
    }
    let Ok(json) = resp.json::<Value>().await else {
        return Ok(None);
    };
    let Some(items) = json.get("items").and_then(|v| v.as_array()) else {
        return Ok(None);
    };

    let mut best: Option<(f32, u64, String)> = None;
    for item in items.iter().take(12) {
        let Some(appid) = item.get("id").and_then(|v| v.as_u64()) else {
            continue;
        };
        let name = item.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let score = score_steam_search_match(&clean_title, name);
        if score < MIN_STEAM_MATCH_SCORE {
            continue;
        }
        let tiny_img = item
            .get("tiny_image")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if best.as_ref().map(|b| score > b.0).unwrap_or(true) {
            best = Some((score, appid, tiny_img));
        }
    }

    let Some((_score, appid, tiny_image)) = best else {
        return Ok(None);
    };

    let mut candidate_urls = vec![
        format!("https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/{appid}/library_600x900_2x.jpg"),
        format!("https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/{appid}/library_600x900.jpg"),
        format!("https://cdn.cloudflare.steamstatic.com/steam/apps/{appid}/library_600x900.jpg"),
    ];

    let mut found_bytes: Option<Vec<u8>> = None;
    for url in &candidate_urls {
        if let Some(bytes) = download_valid_image(&client, url).await {
            found_bytes = Some(bytes);
            break;
        }
    }

    // Fallback to appdetails header_image or storesearch tiny_image.
    if found_bytes.is_none() {
        candidate_urls.clear();
        let details_url = format!(
            "https://store.steampowered.com/api/appdetails?appids={appid}&filters=basic&l=english"
        );
        if let Ok(d_resp) = client.get(&details_url).send().await
            && d_resp.status().is_success()
            && let Ok(d_json) = d_resp.json::<Value>().await
            && let Some(header_img) = d_json
                .get(appid.to_string())
                .and_then(|e| e.get("data"))
                .and_then(|d| d.get("header_image"))
                .and_then(|v| v.as_str())
        {
            candidate_urls.push(header_img.to_string());
        }
        if !tiny_image.is_empty() {
            candidate_urls.push(tiny_image);
        }
        for url in &candidate_urls {
            if let Some(bytes) = download_valid_image(&client, url).await {
                found_bytes = Some(bytes);
                break;
            }
        }
    }

    let Some(bytes) = found_bytes else {
        return Ok(None);
    };
    let Some((mime, ext)) = detect_image_mime(&bytes) else {
        return Ok(None);
    };

    for old_ext in ALLOWED_COVER_EXTS {
        if *old_ext != ext {
            let old = cache_dir.join(format!("{stem}.{old_ext}"));
            if old.is_file() {
                let _ = fs::remove_file(old);
            }
        }
    }
    let target = cache_dir.join(format!("{stem}.{ext}"));
    write_bytes_atomic(&target, &bytes)?;

    let data_url = format!(
        "data:{mime};base64,{}",
        crate::system_app::encode_base64(&bytes)
    );
    Ok(Some(LocalCoverMatch {
        cover_path: target.to_string_lossy().into_owned(),
        data_url,
        steam_appid: Some(appid),
    }))
}

#[tauri::command]
pub async fn pick_local_game_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let lang = crate::settings::app_effective_language(&app);
    let title = match lang.as_str() {
        "en" => "Choose games folder",
        "uk" => "Вибрати папку з іграми",
        _ => "Выбрать папку с играми",
    };
    let parent_win = app.get_webview_window("main");
    crate::run_on_sta_thread(move || {
        crate::dialog_with_main_parent(
            rfd::FileDialog::new().set_title(title),
            parent_win.as_ref(),
        )
        .pick_folder()
        .map(|p| p.to_string_lossy().into_owned())
    })
    .await
}

#[tauri::command]
pub async fn pick_local_game_cover_file(
    app: tauri::AppHandle,
    game_id: String,
) -> Result<Option<LocalCoverMatch>, String> {
    let safe_id: String = game_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(64)
        .collect();
    if safe_id.is_empty() {
        return Err("invalid_game_id".to_string());
    }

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
    let cache_dir = covers_cache_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let meta = fs::metadata(&src_path).map_err(|e| format!("Failed to read file: {e}"))?;
        if meta.len() > MAX_CUSTOM_COVER_BYTES {
            return Err("cover_too_large".to_string());
        }
        let bytes = fs::read(&src_path).map_err(|e| format!("Failed to read image: {e}"))?;
        let Some((mime, ext)) = detect_image_mime(&bytes) else {
            return Err("unsupported_cover_format".to_string());
        };
        let content_hash = hash_hex_16(&format!("{safe_id}:{}", bytes.len()));
        let target = cache_dir.join(format!("custom_{safe_id}_{content_hash}.{ext}"));
        write_bytes_atomic(&target, &bytes)?;
        let data_url = format!(
            "data:{mime};base64,{}",
            crate::system_app::encode_base64(&bytes)
        );
        Ok(Some(LocalCoverMatch {
            cover_path: target.to_string_lossy().into_owned(),
            data_url,
            steam_appid: None,
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn load_local_game_covers(
    app: tauri::AppHandle,
    paths: Vec<String>,
) -> Result<HashMap<String, String>, String> {
    let cache_dir = covers_cache_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let Ok(canon_dir) = fs::canonicalize(&cache_dir) else {
            return HashMap::new();
        };
        let mut out = HashMap::new();
        for raw in paths.into_iter().take(200) {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(canon) = fs::canonicalize(trimmed) else {
                continue;
            };
            if !canon.starts_with(&canon_dir) {
                continue;
            }
            let Ok(meta) = fs::metadata(&canon) else {
                continue;
            };
            if !meta.is_file() || meta.len() < 64 || meta.len() > MAX_CUSTOM_COVER_BYTES {
                continue;
            }
            if let Ok(bytes) = fs::read(&canon)
                && let Some((mime, _)) = detect_image_mime(&bytes)
            {
                let data_url = format!(
                    "data:{mime};base64,{}",
                    crate::system_app::encode_base64(&bytes)
                );
                out.insert(raw, data_url);
            }
        }
        out
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::{clean_game_title, pick_best_exe_in_game_dir, score_steam_search_match};
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("slate_local_games_{label}_{ts}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_dummy(path: &PathBuf, size: usize) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, vec![0u8; size]).unwrap();
    }

    #[test]
    fn clean_game_title_handles_repacks_and_editions() {
        assert_eq!(
            clean_game_title("Cyberpunk.2077.v2.12a.RePack.by.FitGirl"),
            "Cyberpunk 2077"
        );
        assert_eq!(
            clean_game_title("Project_Zomboid_Build_42_[Portable]"),
            "Project Zomboid"
        );
        assert_eq!(
            clean_game_title("The.Witcher.3.Wild.Hunt.Complete.Edition.GOG"),
            "The Witcher 3 Wild Hunt"
        );
        assert_eq!(
            clean_game_title("Elden Ring [DODI Repack]"),
            "Elden Ring"
        );
        assert_eq!(
            clean_game_title("Half-Life 2 Update 4 [RUS/ENG] (2023)"),
            "Half-Life 2"
        );
    }

    #[test]
    fn exe_scoring_prefers_main_game_and_rejects_junk() {
        // Case 1: Unreal Engine shipping binary beats uninstaller and redist
        let ue_dir = make_temp_dir("ue");
        write_dummy(&ue_dir.join("unins000.exe"), 3_000_000);
        write_dummy(&ue_dir.join("_Redist\\vc_redist.x64.exe"), 25_000_000);
        let ue_exe = ue_dir.join("MyGame\\Binaries\\Win64\\MyGame-Win64-Shipping.exe");
        write_dummy(&ue_exe, 4_000_000);
        assert_eq!(pick_best_exe_in_game_dir(&ue_dir, "MyGame"), Some(ue_exe));
        let _ = fs::remove_dir_all(&ue_dir);

        // Case 2: Cyberpunk2077.exe beats UnityCrashHandler64 and launcher
        let cp_dir = make_temp_dir("cp");
        write_dummy(&cp_dir.join("UnityCrashHandler64.exe"), 1_500_000);
        write_dummy(&cp_dir.join("REDlauncher.exe"), 1_200_000);
        let cp_exe = cp_dir.join("bin\\x64\\Cyberpunk2077.exe");
        write_dummy(&cp_exe, 12_000_000);
        write_dummy(&cp_dir.join("bin\\x64\\d3d12.dll"), 256);
        assert_eq!(
            pick_best_exe_in_game_dir(&cp_dir, "Cyberpunk 2077"),
            Some(cp_exe)
        );
        let _ = fs::remove_dir_all(&cp_dir);

        // Case 3: Non-game folder with only redist/uninstaller returns None
        let junk_dir = make_temp_dir("junk");
        write_dummy(&junk_dir.join("unins000.exe"), 2_000_000);
        write_dummy(&junk_dir.join("setup.exe"), 2_000_000);
        write_dummy(&junk_dir.join("_Redist\\dxsetup.exe"), 2_000_000);
        assert_eq!(pick_best_exe_in_game_dir(&junk_dir, "Some Docs"), None);
        let _ = fs::remove_dir_all(&junk_dir);
    }

    #[test]
    fn steam_search_match_threshold_accepts_close_and_rejects_garbage() {
        assert!(score_steam_search_match("Cyberpunk 2077", "Cyberpunk 2077") >= 0.99);
        assert!(score_steam_search_match("Project Zomboid", "Project Zomboid") >= 0.99);
        assert!(
            score_steam_search_match("The Witcher 3", "The Witcher 3: Wild Hunt") >= 0.58
        );
        assert!(
            score_steam_search_match("Witcher III", "The Witcher 3: Wild Hunt") >= 0.58
        );
        assert!(
            score_steam_search_match("Cyberpunk 2077", "Cyberpunk 2077 Soundtrack") < 0.58
        );
        assert!(score_steam_search_match("New Folder", "New World") < 0.1);
        assert!(score_steam_search_match("My Random Folder", "Counter-Strike 2") < 0.2);
    }
}
