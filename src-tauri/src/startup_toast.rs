use tauri::Emitter;

#[tauri::command]
pub fn show_startup_toast(_app: tauri::AppHandle) -> Result<(), String> {
    Ok(())
}

#[tauri::command]
pub fn dismiss_startup_toast(app: tauri::AppHandle) -> Result<(), String> {
    crate::island::hide_dynamic_island_after_toast_internal(&app, true)
}

#[tauri::command]
pub fn accept_startup_toast(app: tauri::AppHandle) -> Result<(), String> {
    let _ = crate::island::hide_dynamic_island_after_toast_internal(&app, false);
    let _ = app.emit("slate:fullscreen-reveal", ());
    crate::system_app::show_main_window(&app);
    Ok(())
}

#[tauri::command]
pub fn show_deadline_toast(
    app: tauri::AppHandle,
    title: String,
    subtitle: String,
    urgency: String,
) -> Result<(), String> {
    let clean_urgency = match urgency.trim() {
        "critical" => "critical",
        "warn" => "warn",
        _ => "calm",
    };
    let sound = if clean_urgency == "critical" {
        "critical"
    } else {
        "normal"
    };
    let payload = crate::island::IslandNotificationPayload {
        id: String::new(),
        kind: "deadline".to_string(),
        title,
        subtitle,
        urgency: clean_urgency.to_string(),
        duration_ms: 12_000,
        sound: sound.to_string(),
        interactive: true,
        actions: vec![
            crate::island::IslandNotificationAction {
                id: "open_main".to_string(),
                label: String::new(),
                primary: true,
            },
            crate::island::IslandNotificationAction {
                id: "dismiss".to_string(),
                label: String::new(),
                primary: false,
            },
        ],
        ocr_text: None,
        detected_url: None,
        accent_color: None,
    };
    crate::island::push_notification_internal(&app, payload)
}

#[tauri::command]
pub fn focus_main_from_toast(app: tauri::AppHandle) -> Result<(), String> {
    let _ = crate::island::hide_dynamic_island_after_toast_internal(&app, false);
    crate::system_app::show_main_window(&app);
    Ok(())
}

#[tauri::command]
pub fn get_startup_greeting_enabled(state: tauri::State<'_, crate::settings::SettingsState>) -> bool {
    state.startup_greeting_enabled()
}

#[tauri::command]
pub fn set_startup_greeting_enabled(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::settings::SettingsState>,
    enabled: bool,
) -> Result<(), String> {
    let mut updated = state
        .0
        .lock()
        .map_err(|_| "SettingsState lock poisoned".to_string())?
        .clone();
    updated.startup_greeting_enabled = enabled;
    crate::settings::save_settings_atomic(&app, &updated)?;
    {
        let mut guard = state
            .0
            .lock()
            .map_err(|_| "SettingsState lock poisoned".to_string())?;
        guard.startup_greeting_enabled = enabled;
    }
    Ok(())
}
