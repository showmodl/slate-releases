mod games;
mod web_clipper;
mod web_panels;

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
        .manage(web_panels::WebPanelState::default())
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
            web_clipper::open_clipper_picker
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
