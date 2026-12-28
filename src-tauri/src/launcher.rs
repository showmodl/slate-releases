//! On-demand Windows Start Menu app indexer and launcher for Command Palette (`Alt + Space`).
//! Zero background threads, watchers, or polling timers: cached lazily in memory after first call.

use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const MAX_SCAN_DEPTH: usize = 4;

const NOISE_KEYWORDS: &[&str] = &[
    "uninstall",
    "удалить",
    "деинсталлировать",
    "видалити",
    "readme",
    "manual",
    "help",
    "справка",
    "довідка",
    "documentation",
    "license",
    "release notes",
    "changelog",
    "website",
    "web site",
    "visit ",
    "safe mode",
    "troubleshoot",
];

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstalledApp {
    pub id: String,
    pub name: String,
    pub path: String,
}

#[derive(Default)]
pub struct LauncherState(pub Mutex<Option<Vec<InstalledApp>>>);

fn start_menu_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for var in ["PROGRAMDATA", "APPDATA"] {
        if let Some(base) = std::env::var_os(var) {
            let candidate = PathBuf::from(base)
                .join("Microsoft")
                .join("Windows")
                .join("Start Menu")
                .join("Programs");
            if candidate.is_dir() {
                roots.push(candidate);
            }
        }
    }
    for var in ["USERPROFILE", "PUBLIC"] {
        if let Some(base) = std::env::var_os(var) {
            let desktop = PathBuf::from(base).join("Desktop");
            if desktop.is_dir() {
                roots.push(desktop);
            }
        }
    }
    roots
}

fn is_shortcut_ext(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    matches!(ext.to_ascii_lowercase().as_str(), "lnk" | "appref-ms")
}

pub fn is_noise_shortcut(name: &str) -> bool {
    let lower = name.trim().to_lowercase();
    if lower.is_empty() {
        return true;
    }
    NOISE_KEYWORDS.iter().any(|kw| lower.contains(kw))
}

fn collect_shortcuts_recursive(dir: &Path, depth: usize, out: &mut Vec<(String, PathBuf)>) {
    if depth > MAX_SCAN_DEPTH {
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
            if !ft.is_symlink() && depth < MAX_SCAN_DEPTH {
                collect_shortcuts_recursive(&path, depth + 1, out);
            }
            continue;
        }
        if !ft.is_file() || !is_shortcut_ext(&path) {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let clean_name = stem.trim();
        if clean_name.is_empty() || is_noise_shortcut(clean_name) {
            continue;
        }
        out.push((clean_name.to_string(), path));
    }
}

pub fn dedupe_and_sort_shortcuts(candidates: Vec<(String, PathBuf)>) -> Vec<InstalledApp> {
    let mut by_key: HashMap<String, InstalledApp> = HashMap::new();

    for (name, path) in candidates {
        let clean_name = name.trim();
        if clean_name.is_empty() || is_noise_shortcut(clean_name) {
            continue;
        }
        let norm = clean_name.to_lowercase();
        let path_str = path.to_string_lossy().into_owned();
        if let Some(existing) = by_key.get_mut(&norm) {
            if path_str.chars().count() < existing.path.chars().count() {
                existing.name = clean_name.to_string();
                existing.path = path_str;
            }
        } else {
            by_key.insert(
                norm.clone(),
                InstalledApp {
                    id: format!("app:{norm}"),
                    name: clean_name.to_string(),
                    path: path_str,
                },
            );
        }
    }

    let mut list: Vec<InstalledApp> = by_key.into_values().collect();
    list.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.name.cmp(&b.name))
    });
    list
}

pub fn scan_start_menu_roots(roots: &[PathBuf]) -> Vec<InstalledApp> {
    let mut candidates = Vec::new();
    for root in roots {
        if root.is_dir() {
            collect_shortcuts_recursive(root, 0, &mut candidates);
        }
    }
    dedupe_and_sort_shortcuts(candidates)
}

pub fn scan_start_menu_apps() -> Vec<InstalledApp> {
    scan_start_menu_roots(&start_menu_roots())
}

pub fn validate_launch_shortcut_path(
    raw_path: &str,
    cached: Option<&[InstalledApp]>,
    roots: &[PathBuf],
) -> Result<PathBuf, String> {
    let trimmed = raw_path.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        return Err("empty_path".to_string());
    }
    let path = Path::new(trimmed);
    if !is_shortcut_ext(path) {
        return Err("unsupported_shortcut".to_string());
    }
    if !path.is_file() {
        return Err("shortcut_not_found".to_string());
    }

    let in_cache = cached
        .map(|list| list.iter().any(|item| item.path.eq_ignore_ascii_case(trimmed)))
        .unwrap_or(false);

    if !in_cache {
        let canon_target = fs::canonicalize(path).map_err(|_| "shortcut_not_found".to_string())?;
        let in_root = roots.iter().any(|root| {
            fs::canonicalize(root)
                .map(|canon_root| canon_target.starts_with(&canon_root))
                .unwrap_or(false)
        });
        if !in_root {
            return Err("path_not_allowed".to_string());
        }
    }

    // Keep the non-verbatim path so Win32 ShellExecuteW resolves shell links reliably.
    Ok(path.to_path_buf())
}

#[cfg(windows)]
fn shell_open_shortcut(path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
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
    let code = hinst.0 as isize;
    if code <= 32 {
        return Err(format!("ShellExecuteW failed with code {code}"));
    }
    Ok(())
}

#[cfg(not(windows))]
fn shell_open_shortcut(_path: &Path) -> Result<(), String> {
    Err("Launching shortcuts is supported only on Windows".to_string())
}

#[tauri::command]
pub async fn get_installed_apps(
    state: tauri::State<'_, LauncherState>,
    refresh: Option<bool>,
) -> Result<Vec<InstalledApp>, String> {
    if !refresh.unwrap_or(false) {
        if let Ok(guard) = state.0.lock() {
            if let Some(cached) = guard.as_ref() {
                return Ok(cached.clone());
            }
        }
    }

    let scanned = tauri::async_runtime::spawn_blocking(scan_start_menu_apps)
        .await
        .map_err(|e| e.to_string())?;

    if let Ok(mut guard) = state.0.lock() {
        *guard = Some(scanned.clone());
    }
    Ok(scanned)
}

#[tauri::command]
pub async fn launch_installed_app(
    state: tauri::State<'_, LauncherState>,
    path: String,
) -> Result<(), String> {
    let cached_snapshot = state.0.lock().ok().and_then(|g| g.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let valid = validate_launch_shortcut_path(
            &path,
            cached_snapshot.as_deref(),
            &start_menu_roots(),
        )?;
        shell_open_shortcut(&valid)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::{
        dedupe_and_sort_shortcuts, is_noise_shortcut, scan_start_menu_roots,
        validate_launch_shortcut_path, InstalledApp,
    };
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(prefix: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("{prefix}_{unique}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn filters_multilingual_noise_shortcuts() {
        for noisy in [
            "Uninstall Discord",
            "Удалить программу",
            "Деинсталлировать 7-Zip",
            "Видалити Telegram",
            "Readme",
            "User Manual",
            "App Help",
            "Справка",
            "Довідка",
            "Documentation",
            "License Agreement",
            "Release Notes",
            "Changelog",
            "Project Website",
            "Official Web Site",
            "Visit Vendor",
            "Firefox Safe Mode",
            "Troubleshoot Network",
        ] {
            assert!(is_noise_shortcut(noisy), "expected noisy: {noisy}");
        }

        for real in ["Discord", "Visual Studio Code", "OBS Studio", "Telegram", "Steam"] {
            assert!(!is_noise_shortcut(real), "expected valid app: {real}");
        }
    }

    #[test]
    fn deduplicates_case_insensitively_preferring_shorter_path_and_sorts() {
        let candidates = vec![
            (
                "Telegram".to_string(),
                PathBuf::from(r"C:\Users\Alice\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Telegram Desktop\Telegram.lnk"),
            ),
            (
                "telegram".to_string(),
                PathBuf::from(r"C:\ProgramData\Telegram.lnk"),
            ),
            ("Discord".to_string(), PathBuf::from(r"C:\ProgramData\Discord.lnk")),
            ("Uninstall App".to_string(), PathBuf::from(r"C:\ProgramData\Uninstall App.lnk")),
        ];

        let res = dedupe_and_sort_shortcuts(candidates);
        assert_eq!(res.len(), 2);
        assert_eq!(res[0].id, "app:discord");
        assert_eq!(res[0].name, "Discord");
        assert_eq!(res[1].id, "app:telegram");
        assert_eq!(res[1].path, r"C:\ProgramData\Telegram.lnk");
    }

    #[test]
    fn scans_temp_tree_up_to_depth_four_and_ignores_non_shortcuts() {
        let root = make_temp_dir("slate_launcher_scan");
        let d4 = root.join("a").join("b").join("c").join("d");
        let d5 = d4.join("e");
        fs::create_dir_all(&d5).unwrap();

        fs::write(root.join("Discord.lnk"), b"lnk").unwrap();
        fs::write(root.join("Notes.appref-ms"), b"appref").unwrap();
        fs::write(root.join("Ignored.exe"), b"exe").unwrap();
        fs::write(root.join("Read.txt"), b"txt").unwrap();
        fs::write(root.join("Uninstall Foo.lnk"), b"noise").unwrap();
        fs::write(d4.join("DeepOk.lnk"), b"ok").unwrap();
        fs::write(d5.join("TooDeep.lnk"), b"skip").unwrap();

        let apps = scan_start_menu_roots(&[root.clone()]);
        let names: Vec<&str> = apps.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(names, vec!["DeepOk", "Discord", "Notes"]);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn validates_launch_path_rejecting_traversal_wrong_ext_and_outside_files() {
        let root = make_temp_dir("slate_launcher_root");
        let outside = make_temp_dir("slate_launcher_outside");
        let inside_lnk = root.join("Code.lnk");
        let inside_appref = root.join("Tool.appref-ms");
        let inside_exe = root.join("Evil.exe");
        let outside_lnk = outside.join("Foreign.lnk");
        let cached_outside_lnk = outside.join("Cached.lnk");

        fs::write(&inside_lnk, b"lnk").unwrap();
        fs::write(&inside_appref, b"appref").unwrap();
        fs::write(&inside_exe, b"exe").unwrap();
        fs::write(&outside_lnk, b"lnk").unwrap();
        fs::write(&cached_outside_lnk, b"lnk").unwrap();

        let roots = vec![root.clone()];
        let cached = vec![InstalledApp {
            id: "app:cached".to_string(),
            name: "Cached".to_string(),
            path: cached_outside_lnk.to_string_lossy().into_owned(),
        }];

        assert!(validate_launch_shortcut_path(
            &inside_lnk.to_string_lossy(),
            None,
            &roots
        )
        .is_ok());
        assert!(validate_launch_shortcut_path(
            &inside_appref.to_string_lossy(),
            None,
            &roots
        )
        .is_ok());
        assert!(validate_launch_shortcut_path(
            &cached_outside_lnk.to_string_lossy(),
            Some(&cached),
            &roots
        )
        .is_ok());

        assert!(validate_launch_shortcut_path(
            &inside_exe.to_string_lossy(),
            None,
            &roots
        )
        .is_err());
        assert!(validate_launch_shortcut_path(
            &outside_lnk.to_string_lossy(),
            Some(&cached),
            &roots
        )
        .is_err());
        assert!(validate_launch_shortcut_path(
            &root.join("Missing.lnk").to_string_lossy(),
            None,
            &roots
        )
        .is_err());
        assert!(validate_launch_shortcut_path("   ", None, &roots).is_err());

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }
}
