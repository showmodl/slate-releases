use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager};

pub struct AppTrayState {
    pub minimize_to_tray: AtomicBool,
    pub is_quitting: AtomicBool,
}

impl Default for AppTrayState {
    fn default() -> Self {
        Self {
            minimize_to_tray: AtomicBool::new(true),
            is_quitting: AtomicBool::new(false),
        }
    }
}

pub fn show_main_window(app: &tauri::AppHandle) {
    if let Some(main_win) = app.get_window("main") {
        let _ = main_win.unminimize();
        let _ = main_win.show();
        let _ = main_win.set_focus();
        let _ = app.emit("slate:main-restored", ());
    }
}

pub fn setup_tray(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let open_item = MenuItem::with_id(app, "open", "Открыть Slate", true, None::<&str>)?;
    let island_item =
        MenuItem::with_id(app, "island", "Динамический остров", true, None::<&str>)?;
    let capture_item = MenuItem::with_id(app, "capture", "Быстрый ввод", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "quit", "Выход из Slate", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &open_item,
            &island_item,
            &capture_item,
            &separator,
            &quit_item,
        ],
    )?;

    let mut builder = TrayIconBuilder::with_id("slate-tray")
        .tooltip("Slate")
        .menu(&menu)
        .show_menu_on_left_click(false);

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => {
                show_main_window(app);
            }
            "island" => {
                crate::island::toggle_island_shortcut(app);
            }
            "capture" => {
                crate::quick_capture::handle_global_shortcut(
                    app,
                    tauri_plugin_global_shortcut::ShortcutState::Pressed,
                );
            }
            "quit" => {
                app.state::<AppTrayState>()
                    .is_quitting
                    .store(true, Ordering::SeqCst);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                show_main_window(tray.app_handle());
            }
            _ => {}
        })
        .build(app)?;

    Ok(())
}

#[tauri::command]
pub fn get_minimize_to_tray(state: tauri::State<'_, AppTrayState>) -> bool {
    state.minimize_to_tray.load(Ordering::SeqCst)
}

#[tauri::command]
pub fn set_minimize_to_tray(state: tauri::State<'_, AppTrayState>, enabled: bool) -> bool {
    state.minimize_to_tray.store(enabled, Ordering::SeqCst);
    enabled
}

#[cfg(test)]
mod tests {
    use super::AppTrayState;
    use std::sync::atomic::Ordering;

    #[test]
    fn default_tray_state_minimizes_and_is_not_quitting() {
        let state = AppTrayState::default();
        assert!(state.minimize_to_tray.load(Ordering::SeqCst));
        assert!(!state.is_quitting.load(Ordering::SeqCst));
    }
}
