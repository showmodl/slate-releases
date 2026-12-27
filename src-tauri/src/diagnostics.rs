use serde::Serialize;
use std::sync::OnceLock;
use std::time::Instant;

use crate::hotkeys::{get_hotkey_statuses, HotkeyStatus};
use crate::storage::{get_storage_diagnostics, StorageDiagnostics};

static PROCESS_START: OnceLock<Instant> = OnceLock::new();

pub fn mark_process_started() {
    let _ = PROCESS_START.get_or_init(Instant::now);
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsInfo {
    pub app_version: String,
    pub os: String,
    pub arch: String,
    pub uptime_secs: u64,
    pub storage: StorageDiagnostics,
    pub hotkeys: Vec<HotkeyStatus>,
}

pub fn build_diagnostics_info(
    uptime_secs: u64,
    storage: StorageDiagnostics,
    hotkeys: Vec<HotkeyStatus>,
) -> DiagnosticsInfo {
    DiagnosticsInfo {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        uptime_secs,
        storage,
        hotkeys,
    }
}

#[tauri::command]
pub fn diagnostics_get_info(app: tauri::AppHandle) -> Result<DiagnosticsInfo, String> {
    let uptime_secs = PROCESS_START
        .get()
        .map(|t| t.elapsed().as_secs())
        .unwrap_or(0);
    let storage = get_storage_diagnostics(&app);
    let hotkeys = get_hotkey_statuses();
    Ok(build_diagnostics_info(uptime_secs, storage, hotkeys))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_storage() -> StorageDiagnostics {
        StorageDiagnostics {
            data_dir: "C:\\slate\\data".to_string(),
            is_custom_dir: false,
            file_size_bytes: 2048,
            backup_count: 3,
            last_backup_date: Some("2026-12-27".to_string()),
        }
    }

    #[test]
    fn build_diagnostics_handles_empty_hotkeys() {
        let info = build_diagnostics_info(42, sample_storage(), Vec::new());
        assert_eq!(info.app_version, env!("CARGO_PKG_VERSION"));
        assert_eq!(info.uptime_secs, 42);
        assert!(info.hotkeys.is_empty());
        assert_eq!(info.storage.backup_count, 3);
        let json = serde_json::to_string(&info).unwrap();
        assert!(json.contains("\"appVersion\""));
        assert!(json.contains("\"uptimeSecs\":42"));
    }

    #[test]
    fn build_diagnostics_preserves_mixed_hotkey_statuses() {
        let hotkeys = vec![
            HotkeyStatus {
                id: "toggleMain".to_string(),
                shortcut: "Control+Alt+S".to_string(),
                status: "ok".to_string(),
                error: None,
            },
            HotkeyStatus {
                id: "screenPin".to_string(),
                shortcut: String::new(),
                status: "disabled".to_string(),
                error: None,
            },
            HotkeyStatus {
                id: "quickCapture".to_string(),
                shortcut: "Alt+Space".to_string(),
                status: "error".to_string(),
                error: Some("conflict".to_string()),
            },
        ];
        let info = build_diagnostics_info(120, sample_storage(), hotkeys);
        assert_eq!(info.hotkeys.len(), 3);
        assert_eq!(info.hotkeys[0].status, "ok");
        assert_eq!(info.hotkeys[1].status, "disabled");
        assert_eq!(info.hotkeys[2].status, "error");
        assert_eq!(info.hotkeys[2].error.as_deref(), Some("conflict"));
    }
}
