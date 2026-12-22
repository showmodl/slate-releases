//! Full 1-file Slate backup export/import (`.slate-backup.json`) with pre-import safety snapshots.
//! Uses already-bundled `rfd`, `serde`, `serde_json`, and `std::fs` with zero background threads.

use crate::clipboard::{ClipboardItem, ClipboardState};
use crate::settings::{self, AppSettings, SettingsState};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

pub const BACKUP_FORMAT: &str = "slate-backup";
pub const BACKUP_SCHEMA_VERSION: u32 = 1;
pub const MAX_BACKUP_BYTES: usize = 20 * 1024 * 1024;
const SAFETY_BACKUP_KEEP: usize = 3;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlateBackupFile {
    pub format: String,
    pub schema_version: u32,
    #[serde(default)]
    pub app_version: String,
    #[serde(default)]
    pub exported_at_ms: u64,
    #[serde(default)]
    pub settings: AppSettings,
    #[serde(default)]
    pub local_storage: BTreeMap<String, String>,
    #[serde(default)]
    pub clipboard: Option<Vec<ClipboardItem>>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupPreview {
    pub file_path: String,
    pub app_version: String,
    pub exported_at_ms: u64,
    pub storage_keys_count: usize,
    pub layouts_count: usize,
    pub has_clipboard: bool,
    pub clipboard_count: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupExportResult {
    pub saved: bool,
    pub file_path: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupImportResult {
    pub local_storage: BTreeMap<String, String>,
    pub settings: AppSettings,
    pub safety_backup_path: Option<String>,
    pub hotkey_warnings: Vec<String>,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Converts Unix epoch seconds to UTC `YYYY-MM-DD` (Howard Hinnant civil-from-days algorithm).
fn format_utc_date_from_epoch_secs(secs: u64) -> String {
    let z = (secs / 86_400) as i64 + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}")
}

pub fn filter_slate_storage(raw: BTreeMap<String, String>) -> BTreeMap<String, String> {
    raw.into_iter()
        .filter(|(k, _)| {
            let trimmed = k.trim();
            !trimmed.is_empty() && trimmed.starts_with("slate_")
        })
        .collect()
}

pub fn validate_and_parse_backup(raw: &str) -> Result<SlateBackupFile, String> {
    if raw.len() > MAX_BACKUP_BYTES {
        return Err("too_large".to_string());
    }
    let mut parsed: SlateBackupFile =
        serde_json::from_str(raw).map_err(|_| "invalid_format".to_string())?;
    if parsed.format != BACKUP_FORMAT {
        return Err("invalid_format".to_string());
    }
    if parsed.schema_version < 1 || parsed.schema_version > BACKUP_SCHEMA_VERSION {
        return Err("unsupported_version".to_string());
    }
    settings::normalize_settings(&mut parsed.settings);
    parsed.local_storage = filter_slate_storage(std::mem::take(&mut parsed.local_storage));
    Ok(parsed)
}

pub fn build_backup_preview(file_path: String, backup: &SlateBackupFile) -> BackupPreview {
    let layouts_count = backup
        .local_storage
        .get("slate_window_layouts")
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
        .and_then(|v| v.as_array().map(|a| a.len()))
        .unwrap_or(0);
    let has_clipboard = backup.clipboard.is_some();
    let clipboard_count = backup.clipboard.as_ref().map(|c| c.len()).unwrap_or(0);

    BackupPreview {
        file_path,
        app_version: backup.app_version.clone(),
        exported_at_ms: backup.exported_at_ms,
        storage_keys_count: backup.local_storage.len(),
        layouts_count,
        has_clipboard,
        clipboard_count,
    }
}

pub fn prune_old_safety_backups(dir: &Path, keep: usize) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(std::time::SystemTime, String, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if !path.is_file() {
                return None;
            }
            let name = path.file_name()?.to_str()?.to_string();
            if !name.starts_with("pre-import-") || !name.ends_with(".json") {
                return None;
            }
            let modified = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(UNIX_EPOCH);
            Some((modified, name, path))
        })
        .collect();

    files.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    for (_, _, path) in files.into_iter().skip(keep) {
        let _ = fs::remove_file(path);
    }
}

fn write_json_atomic<T: Serialize>(target: &Path, value: &T) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create directory: {e}"))?;
    }
    let json =
        serde_json::to_vec_pretty(value).map_err(|e| format!("Failed to serialize backup: {e}"))?;
    let mut tmp = target.to_path_buf();
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("backup.json");
    tmp.set_file_name(format!("{file_name}.tmp"));

    let mut file =
        File::create(&tmp).map_err(|e| format!("Failed to create temp backup file: {e}"))?;
    file.write_all(&json)
        .map_err(|e| format!("Failed to write temp backup file: {e}"))?;
    file.sync_all()
        .map_err(|e| format!("Failed to sync temp backup file: {e}"))?;
    drop(file);

    if target.exists() {
        let _ = fs::remove_file(target);
    }
    fs::rename(&tmp, target).map_err(|e| format!("Failed to finalize backup file: {e}"))?;
    Ok(())
}

fn read_and_validate_backup_file(path: &Path) -> Result<SlateBackupFile, String> {
    let meta = fs::metadata(path).map_err(|_| "read_failed".to_string())?;
    if !meta.is_file() {
        return Err("read_failed".to_string());
    }
    if meta.len() > MAX_BACKUP_BYTES as u64 {
        return Err("too_large".to_string());
    }
    let raw = fs::read_to_string(path).map_err(|_| "read_failed".to_string())?;
    validate_and_parse_backup(&raw)
}

#[tauri::command]
pub async fn export_full_backup(
    app: tauri::AppHandle,
    settings_state: tauri::State<'_, SettingsState>,
    clipboard_state: tauri::State<'_, ClipboardState>,
    local_storage: BTreeMap<String, String>,
    include_clipboard: bool,
) -> Result<BackupExportResult, String> {
    let lang = settings::app_effective_language(&app);
    let title = match lang.as_str() {
        "en" => "Export Slate backup",
        "uk" => "Експорт резервної копії Slate",
        _ => "Экспорт резервной копии Slate",
    };
    let now_ms = now_epoch_ms();
    let default_name = format!(
        "slate-backup-{}.slate-backup.json",
        format_utc_date_from_epoch_secs(now_ms / 1_000)
    );

    let picked = crate::run_on_sta_thread(move || {
        rfd::FileDialog::new()
            .set_title(title)
            .add_filter("Slate Backup", &["slate-backup.json", "json"])
            .set_file_name(&default_name)
            .save_file()
    })
    .await?;

    let Some(path) = picked else {
        return Ok(BackupExportResult {
            saved: false,
            file_path: None,
        });
    };

    let current_settings = settings_state
        .0
        .lock()
        .map_err(|_| "SettingsState lock poisoned".to_string())?
        .clone();
    let clipboard = if include_clipboard {
        Some(clipboard_state.snapshot_items())
    } else {
        None
    };

    let backup = SlateBackupFile {
        format: BACKUP_FORMAT.to_string(),
        schema_version: BACKUP_SCHEMA_VERSION,
        app_version: app.package_info().version.to_string(),
        exported_at_ms: now_ms,
        settings: current_settings,
        local_storage: filter_slate_storage(local_storage),
        clipboard,
    };

    let target = path.clone();
    tauri::async_runtime::spawn_blocking(move || write_json_atomic(&target, &backup))
        .await
        .map_err(|e| e.to_string())??;

    Ok(BackupExportResult {
        saved: true,
        file_path: Some(path.to_string_lossy().into_owned()),
    })
}

#[tauri::command]
pub async fn pick_and_inspect_backup(app: tauri::AppHandle) -> Result<Option<BackupPreview>, String> {
    let lang = settings::app_effective_language(&app);
    let title = match lang.as_str() {
        "en" => "Import Slate backup",
        "uk" => "Імпорт резервної копії Slate",
        _ => "Импорт резервной копии Slate",
    };

    let picked = crate::run_on_sta_thread(move || {
        rfd::FileDialog::new()
            .set_title(title)
            .add_filter("Slate Backup", &["slate-backup.json", "json"])
            .pick_file()
    })
    .await?;

    let Some(path) = picked else {
        return Ok(None);
    };

    let display_path = path.to_string_lossy().into_owned();
    let backup = tauri::async_runtime::spawn_blocking(move || read_and_validate_backup_file(&path))
        .await
        .map_err(|e| e.to_string())??;

    Ok(Some(build_backup_preview(display_path, &backup)))
}

#[tauri::command]
pub async fn apply_full_backup(
    app: tauri::AppHandle,
    settings_state: tauri::State<'_, SettingsState>,
    clipboard_state: tauri::State<'_, ClipboardState>,
    file_path: String,
    current_local_storage: BTreeMap<String, String>,
) -> Result<BackupImportResult, String> {
    let path_buf = PathBuf::from(file_path.trim());
    let backup =
        tauri::async_runtime::spawn_blocking(move || read_and_validate_backup_file(&path_buf))
            .await
            .map_err(|e| e.to_string())??;

    let app_version = app.package_info().version.to_string();
    let prev_settings = settings_state
        .0
        .lock()
        .map_err(|_| "SettingsState lock poisoned".to_string())?
        .clone();
    let prev_clipboard = clipboard_state.snapshot_items();

    // Save an automatic safety snapshot of the user's current state before overwriting anything.
    let safety_backup_path = match app.path().app_data_dir() {
        Ok(data_dir) => {
            let backups_dir = data_dir.join("backups");
            let now_ms = now_epoch_ms();
            let safety_path = backups_dir.join(format!("pre-import-{now_ms}.slate-backup.json"));
            let safety_payload = SlateBackupFile {
                format: BACKUP_FORMAT.to_string(),
                schema_version: BACKUP_SCHEMA_VERSION,
                app_version: app_version.clone(),
                exported_at_ms: now_ms,
                settings: prev_settings.clone(),
                local_storage: filter_slate_storage(current_local_storage),
                clipboard: Some(prev_clipboard),
            };
            let safety_path_clone = safety_path.clone();
            let wrote = tauri::async_runtime::spawn_blocking(move || {
                let res = write_json_atomic(&safety_path_clone, &safety_payload);
                if res.is_ok() {
                    prune_old_safety_backups(&backups_dir, SAFETY_BACKUP_KEEP);
                }
                res
            })
            .await
            .map_err(|e| e.to_string())?;
            if wrote.is_ok() {
                Some(safety_path.to_string_lossy().into_owned())
            } else {
                None
            }
        }
        Err(_) => None,
    };

    let mut new_settings = backup.settings;
    new_settings.onboarding_completed = true;
    if new_settings.last_seen_version.is_none() {
        new_settings.last_seen_version = Some(app_version);
    }
    settings::normalize_settings(&mut new_settings);

    let app_for_save = app.clone();
    let settings_for_save = new_settings.clone();
    tauri::async_runtime::spawn_blocking(move || {
        settings::save_settings_atomic(&app_for_save, &settings_for_save)
    })
    .await
    .map_err(|e| e.to_string())??;

    {
        let mut guard = settings_state
            .0
            .lock()
            .map_err(|_| "SettingsState lock poisoned".to_string())?;
        *guard = new_settings.clone();
    }

    if let Some(tray_state) = app.try_state::<crate::system_app::AppTrayState>() {
        tray_state
            .minimize_to_tray
            .store(new_settings.close_to_tray, Ordering::SeqCst);
    }

    if prev_settings.launch_at_startup != new_settings.launch_at_startup
        || prev_settings.start_minimized != new_settings.start_minimized
    {
        let _ = settings::sync_autostart_registry(
            new_settings.launch_at_startup,
            new_settings.start_minimized,
        );
    }

    let effective_lang = settings::app_effective_language(&app);
    crate::system_app::refresh_tray_menu(&app, &effective_lang);
    let _ = app.emit("slate://language-changed", &effective_lang);
    let _ = app.emit(
        "slate://audio-blacklist-changed",
        &new_settings.hidden_audio_apps,
    );

    let hotkey_warnings = crate::hotkeys::apply_hotkeys_lenient(&app, &new_settings.hotkeys);

    if let Some(items) = backup.clipboard {
        clipboard_state.replace_items(&app, items);
    }

    Ok(BackupImportResult {
        local_storage: backup.local_storage,
        settings: new_settings,
        safety_backup_path,
        hotkey_warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::{
        build_backup_preview, format_utc_date_from_epoch_secs, prune_old_safety_backups,
        validate_and_parse_backup, BACKUP_FORMAT, BACKUP_SCHEMA_VERSION, MAX_BACKUP_BYTES,
    };
    use std::fs;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    #[test]
    fn validates_backup_and_filters_non_slate_keys() {
        let raw = r#"{
            "format": "slate-backup",
            "schemaVersion": 1,
            "appVersion": "1.8.0",
            "exportedAtMs": 1700000000000,
            "settings": {
                "hotkeys": {
                    "toggleMain": "ctrl+alt+s",
                    "toggleMicMute": "alt+g"
                }
            },
            "localStorage": {
                "slate_lang": "uk",
                "slate_workspace_study": "[]",
                "other_app_key": "ignored",
                "   ": "ignored"
            },
            "clipboard": [
                { "id": "c1", "text": "hello", "pinned": true, "createdAtMs": 100, "charCount": 5 }
            ]
        }"#;

        let parsed = validate_and_parse_backup(raw).expect("valid backup");
        assert_eq!(parsed.format, BACKUP_FORMAT);
        assert_eq!(parsed.schema_version, BACKUP_SCHEMA_VERSION);
        assert_eq!(parsed.settings.hotkeys.toggle_main, "Control+Alt+S");
        assert_eq!(parsed.settings.hotkeys.toggle_mic_mute, "Alt+G");
        assert_eq!(parsed.local_storage.len(), 2);
        assert!(parsed.local_storage.contains_key("slate_lang"));
        assert!(parsed.local_storage.contains_key("slate_workspace_study"));
        assert!(!parsed.local_storage.contains_key("other_app_key"));
        assert_eq!(parsed.clipboard.as_ref().unwrap().len(), 1);
    }

    #[test]
    fn rejects_invalid_unsupported_and_oversized_backups() {
        assert_eq!(
            validate_and_parse_backup("{not json").unwrap_err(),
            "invalid_format"
        );
        assert_eq!(
            validate_and_parse_backup(r#"{"format":"something-else","schemaVersion":1}"#)
                .unwrap_err(),
            "invalid_format"
        );
        assert_eq!(
            validate_and_parse_backup(r#"{"format":"slate-backup","schemaVersion":99}"#)
                .unwrap_err(),
            "unsupported_version"
        );
        assert_eq!(
            validate_and_parse_backup(r#"{"format":"slate-backup","schemaVersion":0}"#)
                .unwrap_err(),
            "unsupported_version"
        );
        let huge = "a".repeat(MAX_BACKUP_BYTES + 1);
        assert_eq!(validate_and_parse_backup(&huge).unwrap_err(), "too_large");
    }

    #[test]
    fn builds_preview_with_safe_layout_and_clipboard_counts() {
        let raw = r#"{
            "format": "slate-backup",
            "schemaVersion": 1,
            "appVersion": "1.8.0",
            "exportedAtMs": 42,
            "localStorage": {
                "slate_window_layouts": "[{\"id\":\"l1\"},{\"id\":\"l2\"}]",
                "slate_lang": "en"
            },
            "clipboard": null
        }"#;
        let parsed = validate_and_parse_backup(raw).unwrap();
        let preview = build_backup_preview("C:\\tmp\\b.json".to_string(), &parsed);
        assert_eq!(preview.storage_keys_count, 2);
        assert_eq!(preview.layouts_count, 2);
        assert!(!preview.has_clipboard);
        assert_eq!(preview.clipboard_count, 0);

        let raw_bad_layouts = r#"{
            "format": "slate-backup",
            "schemaVersion": 1,
            "localStorage": { "slate_window_layouts": "broken" }
        }"#;
        let bad_parsed = validate_and_parse_backup(raw_bad_layouts).unwrap();
        let bad_preview = build_backup_preview("b.json".to_string(), &bad_parsed);
        assert_eq!(bad_preview.layouts_count, 0);
        assert_eq!(format_utc_date_from_epoch_secs(0), "1970-01-01");
    }

    #[test]
    fn prunes_old_safety_backups_keeping_newest_three() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("slate_backup_prune_test_{unique}"));
        fs::create_dir_all(&dir).unwrap();

        for i in 1..=5 {
            let p = dir.join(format!("pre-import-000{i}.slate-backup.json"));
            fs::write(&p, "{}").unwrap();
            std::thread::sleep(Duration::from_millis(12));
        }
        let unrelated = dir.join("keep-me.json");
        fs::write(&unrelated, "{}").unwrap();

        prune_old_safety_backups(&dir, 3);

        let remaining: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter_map(|e| e.file_name().to_str().map(String::from))
            .collect();
        assert_eq!(remaining.len(), 4);
        assert!(dir.join("keep-me.json").exists());
        assert!(dir.join("pre-import-0005.slate-backup.json").exists());
        assert!(dir.join("pre-import-0004.slate-backup.json").exists());
        assert!(dir.join("pre-import-0003.slate-backup.json").exists());
        assert!(!dir.join("pre-import-0001.slate-backup.json").exists());
        assert!(!dir.join("pre-import-0002.slate-backup.json").exists());

        let _ = fs::remove_dir_all(&dir);
    }
}
