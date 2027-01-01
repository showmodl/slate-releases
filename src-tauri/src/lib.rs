mod apps;
mod audio_diagnostics;
mod backup;
mod bg_alarms;
mod bug_report;
mod clipboard;
mod diagnostics;
mod drop_studio;
mod file_search;
mod games;
mod hotkeys;
mod image_cache;
mod island;
mod keep_awake;
mod launcher;
mod local_games;
mod media_audio;
mod media_tools;
mod memory_profiler;
mod mic_mute;
mod note_media;
mod notifications;
mod notify_sound;
mod ocr;
mod pinned_notes;
mod power_mem;
mod power_timer;
mod quick_capture;
mod routines;
mod storage;
mod screen_tools;
mod sessions;
mod settings;
mod sounds;
mod startup_toast;
mod surface;
mod sys_monitor;
mod system_app;
mod translator;
mod updater;
mod web_clipper;
mod web_panels;
mod window_focus;
mod window_layouts;
mod window_manager;
mod window_switcher;

use std::path::Path;
use std::sync::atomic::Ordering;
use tauri::{Emitter, Manager};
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
    if lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:") {
        app.opener()
            .open_url(trimmed, None::<&str>)
            .map_err(|e| e.to_string())
    } else {
        file_search::open_validated_local_path(trimmed)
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
    let _suspend_guard = crate::power_mem::acquire_suspend_blocker("native_dialog");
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

pub fn dialog_with_main_parent(
    dialog: rfd::FileDialog,
    parent: Option<&tauri::WebviewWindow>,
) -> rfd::FileDialog {
    if let Some(win) = parent {
        dialog.set_parent(win)
    } else {
        dialog
    }
}

#[tauri::command]
async fn pick_local_files(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let lang = crate::settings::app_effective_language(&app);
    let parent_win = app.get_webview_window("main");
    run_on_sta_thread(move || system_app::pick_files_no_dereference(&lang, parent_win.as_ref()))
        .await
}

#[tauri::command]
async fn pick_local_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let lang = crate::settings::app_effective_language(&app);
    let title = match lang.as_str() {
        "en" => "Choose folder",
        "uk" => "Вибрати папку",
        _ => "Выбрать папку",
    };
    let parent_win = app.get_webview_window("main");
    run_on_sta_thread(move || {
        dialog_with_main_parent(rfd::FileDialog::new().set_title(title), parent_win.as_ref())
            .pick_folder()
            .map(|p| p.to_string_lossy().into_owned())
    })
    .await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if !args.iter().any(|a| a == "--minimized") {
                system_app::show_main_window(app);
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    hotkeys::handle_shortcut_event(app, shortcut, event.state);
                })
                .build(),
        )
        .manage(settings::SettingsState::default())
        .manage(surface::SurfaceState::default())
        .manage(web_panels::WebPanelState::default())
        .manage(keep_awake::KeepAwakeState::default())
        .manage(sys_monitor::MonitorState::default())
        .manage(system_app::AppTrayState::default())
        .manage(bg_alarms::BgAlarmsState::default())
        .manage(power_timer::PowerTimerState::default())
        .manage(clipboard::ClipboardState::default())
        .manage(launcher::LauncherState::default())
        .manage(file_search::FileSearchState::default())
        .manage(notifications::NotificationHistoryState::default())
        .manage(ocr::OcrOverlayState::default())
        .manage(screen_tools::ScreenToolsState::default())
        .manage(pinned_notes::PinnedNotesState::default())
        .manage(drop_studio::DropServerState::default())
        .setup(|app| {
            diagnostics::install_panic_hook();
            diagnostics::mark_process_started();
            diagnostics::init_flight_recorder(app.handle());
            let initial_settings = settings::load_settings_from_disk(app.handle());
            if let Ok(mut guard) = app.state::<settings::SettingsState>().0.lock() {
                *guard = initial_settings.clone();
            }
            surface::apply_initial_surface(app.handle(), &initial_settings);
            app.state::<system_app::AppTrayState>()
                .minimize_to_tray
                .store(initial_settings.close_to_tray, Ordering::SeqCst);

            quick_capture::setup_quick_capture(app)?;
            island::setup_dynamic_island(app)?;
            system_app::setup_tray(app.handle())?;
            clipboard::init_clipboard_manager(app.handle());
            notifications::start_notification_listener(app.handle(), &initial_settings);
            window_manager::start_win_event_watcher(app.handle());
            window_switcher::init_pocket_from_settings(app.handle());
            let _ = hotkeys::init_hotkeys(app.handle(), &initial_settings);

            // Load persisted custom games filter immediately, then warm lightweight install-dir filter in background.
            games::init_custom_games_filter_from_disk(app.handle());
            let warmup_app = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                games::warmup_games_filter(warmup_app);
            });
            translator::spawn_startup_warmup();

            if let Some(main_win) = app.get_window("main") {
                settings::install_display_change_hook(app.handle(), &main_win);
                surface::sync_main_window_corners(&main_win);
            }

            let is_minimized = std::env::args().any(|a| a == "--minimized");
            let is_legacy_autostart = std::env::args().any(|a| a == "--autostart");

            if is_minimized || is_legacy_autostart {
                // Keep main window hidden in the system tray (0% CPU) with no startup greeting toast.
                media_audio::set_main_visible_flag(false);
                power_mem::on_main_hidden(app.handle());
            } else if let Some(main_win) = app.get_window("main") {
                media_audio::set_main_visible_flag(true);
                settings::force_apply_borderless_bounds(
                    &main_win,
                    initial_settings.target_monitor.as_deref(),
                );
                let _ = main_win.show();
                let _ = main_win.set_focus();
                settings::schedule_borderless_settle(app.handle().clone());
                let _ = app.emit("slate://main-wake", ());
            }
            power_mem::on_quick_capture_hidden(app.handle());
            media_audio::start_audio_poller(app.handle().clone());
            audio_diagnostics::start_device_change_listener();
            diagnostics::record_info(
                "ui",
                format!(
                    "Slate v{} started (minimized={})",
                    env!("CARGO_PKG_VERSION"),
                    is_minimized || is_legacy_autostart
                ),
            );
            Ok(())
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::Focused(true) => {
                if window.label() == "main" && window.is_visible().unwrap_or(false) {
                    power_mem::on_main_focused(window.app_handle());
                    let target = window.state::<settings::SettingsState>().target_monitor();
                    settings::apply_borderless_bounds(window, target.as_deref());
                    settings::schedule_borderless_settle(window.app_handle().clone());
                }
            }
            tauri::WindowEvent::Resized(_) => {
                if window.label() == "main" {
                    surface::sync_main_window_corners(window);
                }
            }
            tauri::WindowEvent::ScaleFactorChanged { .. } => {
                if window.label() == "main" && media_audio::is_main_window_visible() {
                    let target = window.state::<settings::SettingsState>().target_monitor();
                    settings::apply_borderless_bounds(window, target.as_deref());
                    settings::schedule_borderless_settle(window.app_handle().clone());
                }
            }
            tauri::WindowEvent::CloseRequested { api, .. } => {
                if window.label() == "main" {
                    let tray_state = window.state::<system_app::AppTrayState>();
                    if tray_state.is_quitting.load(Ordering::SeqCst) {
                        return;
                    }
                    // Always hide to tray on system CloseRequested; full exit runs only via tray Quit.
                    api.prevent_close();
                    system_app::hide_main_window_to_tray(window.app_handle());
                } else if window.label() == "dynamic_island" {
                    let tray_state = window.state::<system_app::AppTrayState>();
                    if !tray_state.is_quitting.load(Ordering::SeqCst) {
                        api.prevent_close();
                        let _ = island::hide_island_for_app(window.app_handle());
                    }
                }
            }
            tauri::WindowEvent::Destroyed => {
                if window.label() == "main" {
                    let state = window.state::<system_app::AppTrayState>();
                    if state.is_quitting.load(Ordering::SeqCst)
                        || !state.minimize_to_tray.load(Ordering::SeqCst)
                    {
                        power_mem::resume_all_for_exit(window.app_handle());
                        system_app::cleanup_tray(window.app_handle());
                        window.app_handle().exit(0);
                    }
                } else if window.label() == "dynamic_island" {
                    island::set_island_visible(window.app_handle(), false);
                } else if window.label().starts_with("pinned-note-") {
                    pinned_notes::handle_window_destroyed(window.app_handle(), window.label());
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            games::scan_games,
            games::launch_game,
            games::pick_custom_game_exe,
            games::inspect_custom_game_path,
            games::pick_game_cover,
            games::load_game_cover,
            games::delete_game_cover,
            games::launch_custom_game,
            games::set_registered_games_filter,
            local_games::scan_local_game_folders,
            local_games::match_local_game_cover,
            local_games::pick_local_game_folder,
            local_games::pick_local_game_cover_file,
            local_games::load_local_game_covers,
            settings::get_app_settings,
            settings::update_app_settings,
            settings::mark_onboarding_completed,
            settings::mark_changelog_seen,
            settings::get_app_language,
            settings::set_app_language,
            settings::get_hidden_audio_apps,
            settings::hide_audio_app,
            settings::unhide_audio_app,
            settings::list_monitors,
            settings::close_main_window,
            hotkeys::update_hotkeys,
            hotkeys::reset_hotkeys,
            hotkeys::set_hotkeys_suspended,
            web_panels::upsert_web_panel,
            web_panels::set_web_panel_visible,
            web_panels::hide_all_web_panels,
            web_panels::reload_web_panel,
            web_panels::remove_web_panel,
            web_panels::set_web_panel_dark_mode,
            web_panels::set_web_panel_theme,
            web_panels::set_web_panel_zoom,
            web_panels::set_web_panel_locked,
            web_panels::replay_web_panel_sector,
            web_panels::set_web_panel_clip_paused,
            web_panels::pin_web_panel_sector_now,
            web_panels::close_web_panels_except,
            web_clipper::open_clipper_picker,
            open_local_path,
            reveal_local_path,
            get_path_meta,
            pick_local_files,
            pick_local_folder,
            sys_monitor::get_system_stats,
            routines::run_workspace_routine,
            quick_capture::open_quick_capture,
            quick_capture::set_quick_capture_mode,
            quick_capture::reset_quick_capture_position,
            quick_capture::hide_quick_capture,
            quick_capture::submit_quick_capture,
            quick_capture::palette_navigate_item,
            quick_capture::palette_dispatch_bridge,
            window_switcher::list_live_windows,
            window_switcher::focus_live_window,
            window_switcher::snap_window_side_by_side,
            window_switcher::place_live_window,
            window_switcher::close_live_window,
            window_switcher::minimize_live_window,
            window_switcher::sweep_background_windows,
            window_switcher::undo_sweep_windows,
            window_switcher::get_pocket_window,
            window_switcher::set_pocket_window,
            window_switcher::clear_pocket_window,
            window_switcher::toggle_pocket_window,
            media_audio::get_media_state,
            media_audio::get_media_sessions,
            media_audio::get_audio_media_snapshot,
            media_audio::get_main_sleep_state,
            media_audio::media_control,
            media_audio::media_control_target,
            media_audio::set_system_volume,
            media_audio::toggle_system_mute,
            media_audio::get_audio_sessions,
            media_audio::set_app_session_volume,
            media_audio::set_app_session_mute,
            media_audio::set_master_volume,
            media_audio::set_master_mute,
            media_audio::set_island_volume,
            media_audio::toggle_island_mute,
            media_audio::list_audio_outputs,
            media_audio::set_audio_output,
            island::show_dynamic_island,
            island::hide_dynamic_island,
            island::toggle_dynamic_island,
            island::set_dynamic_island_height,
            island::get_dynamic_island_visible,
            island::push_island_notification,
            island::push_pomodoro_toast,
            island::push_deadline_toast,
            island::island_notification_action,
            island::set_island_input_mode,
            island::set_island_notification_mode,
            island::set_island_media_active,
            island::hide_dynamic_island_after_toast,
            island::drain_pending_island_notifications,
            island::drain_pending_system_notifications,
            keep_awake::keep_awake_set,
            keep_awake::keep_awake_get,
            notifications::get_seen_notification_sources,
            notifications::block_notification_source,
            notifications::unblock_notification_source,
            notifications::push_test_island_notification,
            notifications::activate_notification,
            notifications::open_windows_notification_settings,
            notifications::get_windows_dnd_active,
            notifications::get_foreground_window_info,
            notify_sound::play_notification_sound,
            sounds::sounds_pick_and_import,
            sounds::sounds_list_custom,
            sounds::sounds_read_data_url,
            sounds::sounds_delete_custom,
            startup_toast::show_startup_toast,
            startup_toast::dismiss_startup_toast,
            startup_toast::accept_startup_toast,
            startup_toast::show_deadline_toast,
            startup_toast::focus_main_from_toast,
            startup_toast::get_startup_greeting_enabled,
            startup_toast::set_startup_greeting_enabled,
            sessions::list_sessions,
            sessions::save_session_snapshot,
            sessions::load_session_snapshot,
            sessions::delete_session_snapshot,
            sessions::export_session_to_file,
            sessions::import_session_from_file,
            system_app::get_minimize_to_tray,
            system_app::set_minimize_to_tray,
            system_app::hide_main_to_tray,
            system_app::pick_space_wallpaper,
            system_app::load_space_wallpaper,
            system_app::copy_space_wallpaper,
            system_app::clear_non_global_wallpapers,
            system_app::clear_space_wallpaper,
            system_app::inspect_shelf_path,
            system_app::open_shelf_item,
            window_focus::focus_or_launch_shelf_item,
            window_layouts::capture_open_windows_layout,
            window_layouts::apply_window_layout,
            power_timer::get_power_timer_status,
            power_timer::start_power_timer,
            power_timer::snooze_power_timer,
            power_timer::cancel_power_timer,
            clipboard::get_clipboard_history,
            clipboard::get_clipboard_image_preview,
            clipboard::copy_clipboard_item,
            clipboard::paste_clipboard_item,
            clipboard::toggle_pin_clipboard_item,
            clipboard::delete_clipboard_item,
            clipboard::clear_clipboard_history,
            clipboard::set_clipboard_paused,
            mic_mute::get_mic_mute_status,
            mic_mute::toggle_mic_mute,
            mic_mute::set_mic_mute,
            backup::export_full_backup,
            backup::pick_and_inspect_backup,
            backup::apply_full_backup,
            note_media::save_note_image,
            note_media::load_note_image,
            note_media::delete_note_image,
            note_media::pick_note_image_file,
            note_media::cleanup_orphaned_note_media,
            launcher::get_installed_apps,
            launcher::launch_installed_app,
            apps::scan_installed_apps,
            apps::resolve_app_entry,
            apps::launch_app,
            apps::open_app_folder,
            apps::cache_custom_app_icon,
            apps::pick_app_executable,
            apps::pick_custom_app_icon,
            apps::load_app_icons,
            file_search::search_local_files,
            file_search::refresh_file_search_index,
            file_search::reveal_in_explorer,
            file_search::start_file_drag,
            ocr::start_screen_ocr,
            ocr::cancel_screen_ocr,
            ocr::get_ocr_languages,
            ocr::complete_screen_ocr,
            ocr::complete_screen_ocr_translate,
            ocr::ocr_clipboard_image,
            ocr::ocr_image_bytes,
            ocr::ai_panel_inject_text,
            translator::trigger_screen_translate,
            translator::dismiss_screen_translate,
            screen_tools::start_screen_pin,
            screen_tools::start_color_picker,
            screen_tools::get_overlay_capture_meta,
            screen_tools::get_overlay_capture_bmp,
            screen_tools::cancel_screen_overlay,
            screen_tools::create_screen_pin,
            screen_tools::get_pin_meta,
            screen_tools::get_pin_image_bmp,
            screen_tools::resize_pin_window,
            screen_tools::copy_pin_to_clipboard,
            screen_tools::close_pin_window,
            screen_tools::send_pin_to_module,
            screen_tools::complete_picker_copy,
            pinned_notes::notes_pin_open,
            pinned_notes::notes_pin_close,
            pinned_notes::notes_pin_list,
            pinned_notes::notes_pin_set_collapsed,
            pinned_notes::notes_pin_open_in_main,
            surface::surface_get_state,
            surface::surface_set_shell,
            surface::surface_apply_runtime,
            surface::surface_refresh_wallpaper_color,
            surface::get_main_window_maximized,
            drop_studio::generate_qr_svg,
            drop_studio::drop_server_start,
            drop_studio::drop_server_stop,
            drop_studio::drop_server_status,
            drop_studio::drop_share_files,
            drop_studio::drop_remove_shared_file,
            drop_studio::drop_set_shared_text,
            drop_studio::drop_pick_files,
            drop_studio::drop_pick_save_dir,
            drop_studio::drop_set_save_dir,
            drop_studio::drop_open_save_dir,
            media_tools::media_default_dirs,
            media_tools::media_pick_images,
            media_tools::media_pick_pdfs,
            media_tools::media_pick_output_dir,
            media_tools::media_open_folder,
            media_tools::img_inspect_files,
            media_tools::img_convert_batch,
            media_tools::media_inspect_images,
            media_tools::media_preview_image,
            media_tools::media_convert_batch,
            media_tools::media_paste_clipboard_image,
            media_tools::media_save_temp_bytes,
            media_tools::media_copy_result_to_clipboard,
            media_tools::pdf_inspect_files,
            media_tools::pdf_images_to_pdf,
            media_tools::pdf_merge,
            media_tools::pdf_extract_pages,
            updater::get_app_version,
            updater::check_for_update,
            updater::install_available_update,
            storage::storage_load,
            storage::storage_save,
            storage::storage_ensure_pre_280_backup,
            storage::storage_list_backups,
            storage::storage_restore_backup,
            storage::storage_set_data_dir,
            storage::storage_pick_data_dir,
            storage::storage_inspect_dir,
            storage::storage_open_data_dir,
            diagnostics::diagnostics_get_info,
            diagnostics::diagnostics_get_compact_report,
            memory_profiler::get_memory_diagnostics,
            bg_alarms::sync_background_alarms,
            bg_alarms::drain_fired_background_alarms,
            power_mem::acquire_frontend_suspend_blocker,
            power_mem::release_frontend_suspend_blocker,
            power_mem::confirm_before_suspend_flushed,
            power_mem::confirm_silent_dispatch,
            power_mem::confirm_main_resume_paint,
            diagnostics::diagnostics_save_full_log,
            diagnostics::diagnostics_log_frontend_error,
            diagnostics::diagnostics_clear_events,
            diagnostics::mark_bug_moment,
            bug_report::get_bug_report_status,
            bug_report::get_bug_report_preview,
            bug_report::submit_bug_report
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            match event {
                tauri::RunEvent::ExitRequested { api, .. } => {
                    let state = app_handle.state::<system_app::AppTrayState>();
                    if !state.is_quitting.load(Ordering::SeqCst)
                        && state.minimize_to_tray.load(Ordering::SeqCst)
                    {
                        api.prevent_exit();
                    }
                }
                tauri::RunEvent::Exit => {
                    diagnostics::record_info("ui", "Slate shutting down");
                    window_manager::stop_win_event_watcher();
                    audio_diagnostics::stop_device_change_listener();
                    keep_awake::shutdown_keep_awake(app_handle);
                    notifications::restore_windows_dnd_on_exit(app_handle);
                    clipboard::stop_clipboard_listener();
                    screen_tools::close_all_screen_tools(app_handle);
                    pinned_notes::close_all_pinned_notes(app_handle);
                    drop_studio::shutdown_drop_server(app_handle);
                    system_app::cleanup_tray(app_handle);
                }
                _ => {}
            }
        });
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
