mod games;
mod island;
mod media_audio;
mod quick_capture;
mod routines;
mod sys_monitor;
mod web_clipper;
mod web_panels;

use std::path::Path;
use tauri_plugin_opener::OpenerExt;

fn clean_input_path(raw: &str) -> Result<&str, String> {
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        return Err("Пустой путь".to_string());
    }
    Ok(trimmed)
}

fn build_path_meta(raw: &str) -> Result<serde_json::Value, String> {
    let trimmed = clean_input_path(raw)?;
    let p = Path::new(trimmed);
    let meta = std::fs::metadata(p).ok();
    let exists = meta.is_some();
    let is_dir = meta.as_ref().is_some_and(|m| m.is_dir());
    let name = p
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(trimmed)
        .to_string();
    let ext = if is_dir {
        String::new()
    } else {
        p.extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
    };

    Ok(serde_json::json!({
        "name": name,
        "isDir": is_dir,
        "ext": ext,
        "exists": exists
    }))
}

#[tauri::command]
fn open_local_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let trimmed = clean_input_path(&path)?;
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        app.opener()
            .open_url(trimmed, None::<&str>)
            .map_err(|e| e.to_string())
    } else {
        app.opener()
            .open_path(trimmed, None::<&str>)
            .map_err(|e| e.to_string())
    }
}

#[tauri::command]
fn reveal_local_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let trimmed = clean_input_path(&path)?;
    app.opener()
        .reveal_item_in_dir(Path::new(trimmed))
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_path_meta(path: String) -> Result<serde_json::Value, String> {
    build_path_meta(&path)
}

pub async fn run_on_sta_thread<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let (tx, rx) = std::sync::mpsc::channel::<T>();
    std::thread::Builder::new()
        .name("slate-sta-dialog".to_string())
        .spawn(move || {
            let _ = tx.send(f());
        })
        .map_err(|e| format!("Не удалось создать STA-поток диалога: {e}"))?;

    tauri::async_runtime::spawn_blocking(move || {
        rx.recv()
            .map_err(|e| format!("Диалог завершился без ответа: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn pick_local_files() -> Result<Vec<String>, String> {
    run_on_sta_thread(|| {
        rfd::FileDialog::new()
            .pick_files()
            .unwrap_or_default()
            .into_iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect()
    })
    .await
}

#[tauri::command]
async fn pick_local_folder() -> Result<Option<String>, String> {
    run_on_sta_thread(|| {
        rfd::FileDialog::new()
            .pick_folder()
            .map(|p| p.to_string_lossy().into_owned())
    })
    .await
}

// tauri::Window, not WebviewWindow: once a child web panel exists the main window
// stops counting as a "WebviewWindow" and such commands fail.
#[tauri::command]
fn toggle_fullscreen(window: tauri::Window) -> Result<bool, String> {
    web_panels::toggle_main_fullscreen(&window)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state != tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        return;
                    }
                    if quick_capture::is_quick_capture_shortcut(shortcut) {
                        quick_capture::handle_global_shortcut(app, event.state);
                    } else if island::is_island_shortcut(shortcut) {
                        island::toggle_island_shortcut(app);
                    }
                })
                .build(),
        )
        .manage(web_panels::WebPanelState::default())
        .manage(sys_monitor::MonitorState::default())
        .setup(|app| {
            quick_capture::setup_quick_capture(app)?;
            island::setup_dynamic_island(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Focused(true) = event {
                if window.label() == "main" && window.is_fullscreen().unwrap_or(false) {
                    let _ = window.set_fullscreen(true);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            games::scan_games,
            games::launch_game,
            toggle_fullscreen,
            web_panels::upsert_web_panel,
            web_panels::set_web_panel_visible,
            web_panels::hide_all_web_panels,
            web_panels::reload_web_panel,
            web_panels::remove_web_panel,
            web_panels::set_web_panel_dark_mode,
            web_panels::set_web_panel_locked,
            web_panels::close_web_panels_except,
            web_clipper::open_clipper_picker,
            open_local_path,
            reveal_local_path,
            get_path_meta,
            pick_local_files,
            pick_local_folder,
            sys_monitor::get_system_stats,
            routines::run_workspace_routine,
            quick_capture::hide_quick_capture,
            quick_capture::submit_quick_capture,
            media_audio::get_media_state,
            media_audio::media_control,
            media_audio::set_system_volume,
            media_audio::toggle_system_mute,
            media_audio::list_audio_outputs,
            media_audio::set_audio_output,
            island::show_dynamic_island,
            island::hide_dynamic_island,
            island::toggle_dynamic_island
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::build_path_meta;

    #[test]
    fn meta_for_existing_cargo_toml() {
        let manifest = concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml");
        let meta = build_path_meta(manifest).expect("Cargo.toml meta");
        assert_eq!(meta["name"], "Cargo.toml");
        assert_eq!(meta["isDir"], false);
        assert_eq!(meta["ext"], "toml");
        assert_eq!(meta["exists"], true);
    }

    #[test]
    fn meta_for_root_drive() {
        let meta = build_path_meta(r"C:\").expect("root drive meta");
        assert_eq!(meta["name"], r"C:\");
        assert_eq!(meta["isDir"], true);
        assert_eq!(meta["ext"], "");
    }

    #[test]
    fn meta_for_quoted_missing_file() {
        let meta = build_path_meta(r#""C:\__slate_missing_test_file__.PDF""#).expect("quoted meta");
        assert_eq!(meta["name"], "__slate_missing_test_file__.PDF");
        assert_eq!(meta["isDir"], false);
        assert_eq!(meta["ext"], "pdf");
        assert_eq!(meta["exists"], false);
    }

    #[test]
    fn meta_rejects_empty_path() {
        assert!(build_path_meta("   ").is_err());
    }
}
