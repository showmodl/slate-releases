use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager};

const MAX_WALLPAPER_BYTES: u64 = 25 * 1024 * 1024;
const ALLOWED_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp"];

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

fn validate_space_id(space_id: &str) -> Result<&str, String> {
    let trimmed = space_id.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err("Некорректный идентификатор пространства".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("Идентификатор пространства содержит недопустимые символы".to_string());
    }
    Ok(trimmed)
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = chunk.get(1).copied().unwrap_or(0) as usize;
        let b2 = chunk.get(2).copied().unwrap_or(0) as usize;

        out.push(TABLE[b0 >> 2] as char);
        out.push(TABLE[((b0 & 0x03) << 4) | (b1 >> 4)] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((b1 & 0x0f) << 2) | (b2 >> 6)] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[b2 & 0x3f] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

fn wallpapers_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("wallpapers");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn remove_existing_wallpapers(dir: &Path, safe_id: &str) {
    let prefix = format!("{safe_id}.");
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file()
                && let Some(name) = path.file_name().and_then(|n| n.to_str())
                && name.starts_with(&prefix)
            {
                let _ = fs::remove_file(path);
            }
        }
    }
}

fn file_to_data_url(path: &Path, mime: &str) -> Result<String, String> {
    let meta = fs::metadata(path).map_err(|e| format!("Не удалось прочитать файл обоев: {e}"))?;
    if meta.len() > MAX_WALLPAPER_BYTES {
        return Err("Файл обоев слишком большой (максимум 25 МБ)".to_string());
    }
    let bytes = fs::read(path).map_err(|e| format!("Не удалось прочитать файл обоев: {e}"))?;
    Ok(format!("data:{mime};base64,{}", encode_base64(&bytes)))
}

#[tauri::command]
pub async fn pick_space_wallpaper(
    app: tauri::AppHandle,
    space_id: String,
) -> Result<Option<String>, String> {
    let safe_id = validate_space_id(&space_id)?.to_string();

    let picked = crate::run_on_sta_thread(|| {
        rfd::FileDialog::new()
            .set_title("Выбрать обои пространства")
            .add_filter("Images", ALLOWED_EXTS)
            .pick_file()
    })
    .await?;

    let Some(src_path) = picked else {
        return Ok(None);
    };

    let ext = src_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = mime_for_ext(&ext)
        .ok_or_else(|| "Поддерживаются только изображения PNG, JPG, JPEG и WEBP".to_string())?;

    let meta = fs::metadata(&src_path).map_err(|e| format!("Не удалось прочитать файл: {e}"))?;
    if meta.len() > MAX_WALLPAPER_BYTES {
        return Err("Файл обоев слишком большой (максимум 25 МБ)".to_string());
    }

    let dir = wallpapers_dir(&app)?;
    remove_existing_wallpapers(&dir, &safe_id);

    let dest_path = dir.join(format!("{safe_id}.{ext}"));
    fs::copy(&src_path, &dest_path).map_err(|e| format!("Не удалось сохранить обои: {e}"))?;

    let data_url = file_to_data_url(&dest_path, mime)?;
    Ok(Some(data_url))
}

#[tauri::command]
pub fn load_space_wallpaper(
    app: tauri::AppHandle,
    space_id: String,
) -> Result<Option<String>, String> {
    let safe_id = validate_space_id(&space_id)?;
    let dir = wallpapers_dir(&app)?;
    for ext in ALLOWED_EXTS {
        let candidate = dir.join(format!("{safe_id}.{ext}"));
        if candidate.is_file()
            && let Some(mime) = mime_for_ext(ext)
        {
            return file_to_data_url(&candidate, mime).map(Some);
        }
    }
    Ok(None)
}

#[tauri::command]
pub fn clear_space_wallpaper(app: tauri::AppHandle, space_id: String) -> Result<(), String> {
    let safe_id = validate_space_id(&space_id)?;
    let dir = wallpapers_dir(&app)?;
    remove_existing_wallpapers(&dir, safe_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{encode_base64, validate_space_id, AppTrayState};
    use std::sync::atomic::Ordering;

    #[test]
    fn default_tray_state_minimizes_and_is_not_quitting() {
        let state = AppTrayState::default();
        assert!(state.minimize_to_tray.load(Ordering::SeqCst));
        assert!(!state.is_quitting.load(Ordering::SeqCst));
    }

    #[test]
    fn encodes_base64_rfc4648() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"Slate"), "U2xhdGU=");
    }

    #[test]
    fn validates_space_ids() {
        assert_eq!(validate_space_id("space-123"), Ok("space-123"));
        assert_eq!(validate_space_id("study"), Ok("study"));
        assert!(validate_space_id("").is_err());
        assert!(validate_space_id("../bad").is_err());
        assert!(validate_space_id("a/b").is_err());
    }
}
