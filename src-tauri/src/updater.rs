use serde::Serialize;
use std::sync::{
    atomic::{AtomicU64, AtomicU8, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};
use tauri_plugin_updater::UpdaterExt;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub available: bool,
    pub current_version: String,
    pub version: Option<String>,
    pub notes: Option<String>,
    pub date: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    pub downloaded: u64,
    pub total: Option<u64>,
    pub percent: Option<u8>,
    pub stage: String,
}

/// Converts raw updater errors into concise user-facing Russian messages.
pub fn humanize_updater_error(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("404") || lower.contains("not found") || lower.contains("release json") {
        return "Релизы обновлений на GitHub ещё не опубликованы (latest.json не найден).".to_string();
    }
    if lower.contains("network")
        || lower.contains("dns")
        || lower.contains("connect")
        || lower.contains("timed out")
        || lower.contains("timeout")
        || lower.contains("error sending request")
        || lower.contains("failed to lookup")
    {
        return "Не удалось подключиться к серверу обновлений GitHub. Проверьте интернет.".to_string();
    }
    if lower.contains("signature") {
        return "Ошибка проверки цифровой подписи обновления.".to_string();
    }
    format!("Ошибка обновления: {raw}")
}

#[tauri::command]
pub fn get_app_version(app: tauri::AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
pub async fn check_for_update(app: tauri::AppHandle) -> Result<UpdateInfo, String> {
    let current_version = app.package_info().version.to_string();
    let updater = app
        .updater()
        .map_err(|e| humanize_updater_error(&e.to_string()))?;
    let update = updater
        .check()
        .await
        .map_err(|e| humanize_updater_error(&e.to_string()))?;

    if let Some(update) = update {
        Ok(UpdateInfo {
            available: true,
            current_version,
            version: Some(update.version),
            notes: update.body,
            date: update.date.map(|d| d.to_string()),
        })
    } else {
        Ok(UpdateInfo {
            available: false,
            current_version,
            version: None,
            notes: None,
            date: None,
        })
    }
}

#[tauri::command]
pub async fn install_available_update(app: tauri::AppHandle) -> Result<(), String> {
    let _suspend_guard = crate::power_mem::acquire_suspend_blocker("updater_install");
    let updater = app
        .updater()
        .map_err(|e| humanize_updater_error(&e.to_string()))?;
    let Some(update) = updater
        .check()
        .await
        .map_err(|e| humanize_updater_error(&e.to_string()))?
    else {
        return Err("Обновление не найдено".to_string());
    };

    let downloaded = Arc::new(AtomicU64::new(0));
    let last_percent = Arc::new(AtomicU8::new(u8::MAX));
    let last_emit = Arc::new(Mutex::new(None::<Instant>));

    let app_for_chunk = app.clone();
    let downloaded_for_chunk = Arc::clone(&downloaded);
    let last_percent_for_chunk = Arc::clone(&last_percent);
    let last_emit_for_chunk = Arc::clone(&last_emit);

    let app_for_finish = app.clone();
    let downloaded_for_finish = Arc::clone(&downloaded);

    let result = update
        .download_and_install(
            move |chunk_length, content_length| {
                let prev = downloaded_for_chunk.fetch_add(chunk_length as u64, Ordering::SeqCst);
                let total_downloaded = prev + chunk_length as u64;
                let percent = content_length.and_then(|total| {
                    if total == 0 {
                        None
                    } else {
                        Some(((total_downloaded.saturating_mul(100) / total).min(100)) as u8)
                    }
                });

                let now = Instant::now();
                let prev_pct = last_percent_for_chunk.load(Ordering::Relaxed);
                let pct_step = match percent {
                    Some(p) => prev_pct == u8::MAX || p >= 100 || p.saturating_sub(prev_pct) >= 2,
                    None => false,
                };
                let time_step = last_emit_for_chunk
                    .lock()
                    .map(|guard| match *guard {
                        None => true,
                        Some(t) => now.duration_since(t) >= Duration::from_millis(120),
                    })
                    .unwrap_or(true);

                if pct_step || time_step {
                    if let Some(p) = percent {
                        last_percent_for_chunk.store(p, Ordering::Relaxed);
                    }
                    if let Ok(mut guard) = last_emit_for_chunk.lock() {
                        *guard = Some(now);
                    }
                    let _ = app_for_chunk.emit(
                        "slate:update-progress",
                        UpdateProgress {
                            downloaded: total_downloaded,
                            total: content_length,
                            percent,
                            stage: "downloading".to_string(),
                        },
                    );
                }
            },
            move || {
                // Allow CloseRequested / ExitRequested to close Slate and release WebView2 locks before NSIS runs.
                app_for_finish
                    .state::<crate::system_app::AppTrayState>()
                    .is_quitting
                    .store(true, Ordering::SeqCst);
                crate::power_mem::resume_all_for_exit(&app_for_finish);
                std::thread::sleep(Duration::from_millis(80));
                crate::system_app::cleanup_tray(&app_for_finish);
                let total_bytes = downloaded_for_finish.load(Ordering::SeqCst);
                let _ = app_for_finish.emit(
                    "slate:update-progress",
                    UpdateProgress {
                        downloaded: total_bytes,
                        total: None,
                        percent: Some(100),
                        stage: "installing".to_string(),
                    },
                );
            },
        )
        .await;

    if let Err(err) = result {
        app.state::<crate::system_app::AppTrayState>()
            .is_quitting
            .store(false, Ordering::SeqCst);
        let _ = crate::system_app::setup_tray(&app);
        return Err(humanize_updater_error(&err.to_string()));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::humanize_updater_error;

    #[test]
    fn maps_missing_release_errors() {
        let msg = humanize_updater_error("Could not fetch a valid release JSON from remote (404 Not Found)");
        assert!(msg.contains("не опубликованы"));
    }

    #[test]
    fn maps_network_errors() {
        let msg = humanize_updater_error("error sending request for url: dns error");
        assert!(msg.contains("подключиться"));
    }

    #[test]
    fn maps_signature_errors() {
        let msg = humanize_updater_error("invalid minisign signature");
        assert!(msg.contains("подписи"));
    }

    #[test]
    fn preserves_generic_errors_with_prefix() {
        let msg = humanize_updater_error("disk full");
        assert_eq!(msg, "Ошибка обновления: disk full");
    }
}
