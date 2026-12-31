use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager};

const MAX_WALLPAPER_BYTES: u64 = 25 * 1024 * 1024;
const ALLOWED_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp"];

pub const TRAY_ID: &str = "slate-main-tray";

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

pub fn hide_main_window_to_tray(app: &tauri::AppHandle) {
    crate::power_mem::cancel_and_uncloak_main(app);
    crate::media_audio::set_main_visible_flag(false);
    crate::web_panels::hide_all_panels_sync(app);
    let _ = app.emit("slate://main-sleep", ());
    if let Some(main_win) = app.get_window("main") {
        let _ = main_win.hide();
    } else if let Some(main_wv) = app.get_webview_window("main") {
        let _ = main_wv.hide();
    }
    crate::power_mem::on_main_hidden(app);
}

static PENDING_MAIN_EVENTS: OnceLock<Mutex<Vec<(&'static str, serde_json::Value)>>> =
    OnceLock::new();
const MAX_PENDING_MAIN_EVENTS: usize = 16;

fn pending_main_events() -> &'static Mutex<Vec<(&'static str, serde_json::Value)>> {
    PENDING_MAIN_EVENTS.get_or_init(|| Mutex::new(Vec::new()))
}

fn enqueue_pending_main_event_in(
    queue: &mut Vec<(&'static str, serde_json::Value)>,
    event_name: &'static str,
    payload: serde_json::Value,
) {
    if queue.len() >= MAX_PENDING_MAIN_EVENTS {
        queue.remove(0);
    }
    queue.push((event_name, payload));
}

fn enqueue_pending_main_event(event_name: &'static str, payload: serde_json::Value) {
    if let Ok(mut queue) = pending_main_events().lock() {
        enqueue_pending_main_event_in(&mut queue, event_name, payload);
    }
}

fn take_pending_main_events() -> Vec<(&'static str, serde_json::Value)> {
    let Ok(mut queue) = pending_main_events().lock() else {
        return Vec::new();
    };
    std::mem::take(&mut *queue)
}

fn flush_pending_main_events(app: &tauri::AppHandle) {
    for (event_name, payload) in take_pending_main_events() {
        let _ = app.emit_to("main", event_name, payload);
    }
}

fn emit_main_wake_events(app: &tauri::AppHandle) {
    let _ = app.emit("slate://main-wake", ());
    let _ = app.emit("slate:main-restored", ());
    let _ = app.emit("slate:window-restored", ());
    let _ = app.emit("slate:layout-changed", ());
    crate::power_mem::emit_main_sync_state(app);
    flush_pending_main_events(app);
}

fn finish_show_main_window(app: &tauri::AppHandle, target_monitor: Option<&str>) {
    if let Some(main_win) = app.get_window("main") {
        crate::settings::force_apply_borderless_bounds(&main_win, target_monitor);
        let _ = main_win.unminimize();
        let _ = main_win.show();
        let _ = main_win.set_focus();
        crate::settings::schedule_borderless_settle(app.clone());
        emit_main_wake_events(app);
    } else if let Some(main_wv) = app.get_webview_window("main") {
        let _ = main_wv.unminimize();
        let _ = main_wv.show();
        let _ = main_wv.set_focus();
        emit_main_wake_events(app);
    }
}

pub fn show_main_window(app: &tauri::AppHandle) {
    if crate::power_mem::is_main_wake_in_flight() {
        return;
    }
    let needs_cloak = crate::power_mem::needs_main_cloak_on_wake();
    let target_monitor = app
        .try_state::<crate::settings::SettingsState>()
        .and_then(|s| s.target_monitor());

    if !needs_cloak {
        if crate::power_mem::is_main_cloaked() {
            crate::power_mem::set_main_window_cloak(app, false);
        }
        let _ = crate::power_mem::on_main_shown(app);
        if let Some(main_win) = app.get_window("main") {
            let already_visible = main_win.is_visible().unwrap_or(false)
                && !main_win.is_minimized().unwrap_or(false);
            if already_visible {
                crate::surface::sync_main_window_corners(&main_win);
                let _ = main_win.set_focus();
                crate::power_mem::emit_main_sync_state(app);
                flush_pending_main_events(app);
                return;
            }
        }
        finish_show_main_window(app, target_monitor.as_deref());
        return;
    }

    let wake_gen = crate::power_mem::next_main_wake_seq();
    let paint_waiter = crate::power_mem::register_resume_paint_waiter(wake_gen);
    let cloaked = crate::power_mem::set_main_window_cloak(app, true);
    let (_, resume_barrier) = crate::power_mem::on_main_shown(app);

    if let Some(main_win) = app.get_window("main") {
        crate::settings::force_apply_borderless_bounds(&main_win, target_monitor.as_deref());
        let _ = main_win.unminimize();
        let _ = main_win.show();
    } else if let Some(main_wv) = app.get_webview_window("main") {
        let _ = main_wv.unminimize();
        let _ = main_wv.show();
    }

    if !cloaked {
        crate::power_mem::unregister_resume_paint_waiter(wake_gen);
        finish_show_main_window(app, target_monitor.as_deref());
        return;
    }

    crate::power_mem::set_main_wake_in_flight(true);
    let app_clone = app.clone();
    let spawn_res = std::thread::Builder::new()
        .name("slate-main-uncloak".to_string())
        .spawn(move || {
            struct UncloakGuard {
                app: tauri::AppHandle,
                wake_gen: u64,
            }
            impl Drop for UncloakGuard {
                fn drop(&mut self) {
                    crate::power_mem::unregister_resume_paint_waiter(self.wake_gen);
                    if crate::power_mem::current_main_wake_seq() == self.wake_gen {
                        crate::power_mem::set_main_window_cloak(&self.app, false);
                        crate::power_mem::set_main_wake_in_flight(false);
                    }
                }
            }
            let guard = UncloakGuard {
                app: app_clone.clone(),
                wake_gen,
            };

            if let Some(barrier) = resume_barrier {
                let (lock, cvar) = &*barrier;
                if let Ok(g) = lock.lock() {
                    let _ = cvar.wait_timeout_while(
                        g,
                        std::time::Duration::from_millis(45),
                        |done| !*done,
                    );
                }
            }

            let _ = app_clone.emit_to(
                "main",
                "slate:await-resume-paint",
                serde_json::json!({ "wakeGen": wake_gen }),
            );

            let deadline = std::time::Instant::now()
                + std::time::Duration::from_millis(crate::power_mem::RESUME_PAINT_TIMEOUT_MS);
            let (lock, cvar) = &*paint_waiter;
            if let Ok(mut done) = lock.lock() {
                while !*done {
                    let now = std::time::Instant::now();
                    if now >= deadline {
                        break;
                    }
                    let wait_dur = deadline.saturating_duration_since(now);
                    let (next_guard, res) = match cvar.wait_timeout(done, wait_dur) {
                        Ok(pair) => pair,
                        Err(_) => break,
                    };
                    done = next_guard;
                    if res.timed_out() {
                        break;
                    }
                }
            }

            drop(guard);

            if !crate::media_audio::is_main_window_visible()
                || crate::power_mem::current_main_wake_seq() != wake_gen
            {
                return;
            }
            if let Some(main_win) = app_clone.get_window("main") {
                let _ = main_win.set_focus();
                crate::settings::schedule_borderless_settle(app_clone.clone());
            } else if let Some(main_wv) = app_clone.get_webview_window("main") {
                let _ = main_wv.set_focus();
            }
            emit_main_wake_events(&app_clone);
        });

    if spawn_res.is_err() {
        crate::power_mem::unregister_resume_paint_waiter(wake_gen);
        crate::power_mem::set_main_window_cloak(app, false);
        crate::power_mem::set_main_wake_in_flight(false);
        finish_show_main_window(app, target_monitor.as_deref());
    }
}

pub fn show_main_window_and_emit(
    app: &tauri::AppHandle,
    event_name: &'static str,
    payload: serde_json::Value,
) {
    let needs_async_wake = crate::power_mem::needs_main_cloak_on_wake()
        || crate::power_mem::is_main_wake_in_flight()
        || crate::power_mem::is_main_suspended();
    if needs_async_wake {
        enqueue_pending_main_event(event_name, payload);
        show_main_window(app);
        if !crate::power_mem::is_main_wake_in_flight() && !crate::power_mem::is_main_suspended() {
            flush_pending_main_events(app);
        }
    } else {
        show_main_window(app);
        let _ = app.emit_to("main", event_name, payload);
    }
}

pub fn cleanup_tray(app: &tauri::AppHandle) {
    crate::notifications::restore_windows_dnd_on_exit(app);
    if let Some(tray) = app.remove_tray_by_id(TRAY_ID) {
        let _ = tray.set_visible(false);
        drop(tray);
    }
}

fn build_tray_menu(
    app: &tauri::AppHandle,
    lang: &str,
) -> Result<Menu<tauri::Wry>, tauri::Error> {
    let (open_lbl, island_lbl, capture_lbl, mark_bug_lbl, report_bug_lbl, quit_lbl) = match lang {
        "uk" => (
            "Відкрити Slate",
            "Динамічний острів",
            "Швидкий ввід",
            "Зафіксувати момент бага",
            "Повідомити про проблему",
            "Вихід зі Slate",
        ),
        "ru" => (
            "Открыть Slate",
            "Динамический остров",
            "Быстрый ввод",
            "Зафиксировать момент бага",
            "Сообщить о проблеме",
            "Выход из Slate",
        ),
        _ => (
            "Open Slate",
            "Dynamic Island",
            "Quick Capture",
            "Mark bug moment",
            "Report a problem",
            "Quit Slate",
        ),
    };

    let open_item = MenuItem::with_id(app, "open", open_lbl, true, None::<&str>)?;
    let island_item = MenuItem::with_id(app, "island", island_lbl, true, None::<&str>)?;
    let capture_item = MenuItem::with_id(app, "capture", capture_lbl, true, None::<&str>)?;
    let mark_bug_item = MenuItem::with_id(app, "mark_bug", mark_bug_lbl, true, None::<&str>)?;
    let report_bug_item = MenuItem::with_id(app, "report_bug", report_bug_lbl, true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "quit", quit_lbl, true, None::<&str>)?;

    Menu::with_items(
        app,
        &[
            &open_item,
            &island_item,
            &capture_item,
            &mark_bug_item,
            &report_bug_item,
            &separator,
            &quit_item,
        ],
    )
}

pub fn refresh_tray_menu(app: &tauri::AppHandle, lang: &str) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if let Ok(menu) = build_tray_menu(app, lang) {
            let _ = tray.set_menu(Some(menu));
        }
    }
}

pub fn setup_tray(app: &tauri::AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    if app.tray_by_id(TRAY_ID).is_some() {
        return Ok(());
    }

    let lang = app
        .try_state::<crate::settings::SettingsState>()
        .map(|s| s.effective_language())
        .unwrap_or_else(|| crate::settings::detect_os_language().to_string());
    let menu = build_tray_menu(app, &lang)?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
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
            "mark_bug" => {
                let app_handle = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let _ = crate::diagnostics::capture_bug_moment(&app_handle, Some("tray"), true);
                });
            }
            "report_bug" => {
                show_main_window(app);
                let _ = app.emit("slate://open-bug-report", ());
            }
            "quit" => {
                app.state::<AppTrayState>()
                    .is_quitting
                    .store(true, Ordering::SeqCst);
                crate::power_mem::resume_all_for_exit(app);
                cleanup_tray(app);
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

#[tauri::command]
pub fn hide_main_to_tray(app: tauri::AppHandle) {
    hide_main_window_to_tray(&app);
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

pub(crate) fn encode_base64(input: &[u8]) -> String {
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

pub(crate) fn mime_for_ext(ext: &str) -> Option<&'static str> {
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

#[tauri::command]
pub async fn pick_space_wallpaper(
    app: tauri::AppHandle,
    space_id: String,
) -> Result<Option<crate::image_cache::AssetFileRef>, String> {
    let safe_id = validate_space_id(&space_id)?.to_string();
    let lang = app
        .try_state::<crate::settings::SettingsState>()
        .map(|s| s.effective_language())
        .unwrap_or_else(|| crate::settings::detect_os_language().to_string());
    let (title, filter_label) = match lang.as_str() {
        "uk" => ("Вибрати шпалери простору", "Зображення"),
        "ru" => ("Выбрать обои пространства", "Изображения"),
        _ => ("Choose workspace wallpaper", "Images"),
    };

    let parent_win = app.get_webview_window("main");
    let picked = crate::run_on_sta_thread(move || {
        crate::dialog_with_main_parent(
            rfd::FileDialog::new()
                .set_title(title)
                .add_filter(filter_label, ALLOWED_EXTS),
            parent_win.as_ref(),
        )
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
    let _mime = mime_for_ext(&ext)
        .ok_or_else(|| "Поддерживаются только изображения PNG, JPG, JPEG и WEBP".to_string())?;

    let meta = fs::metadata(&src_path).map_err(|e| format!("Не удалось прочитать файл: {e}"))?;
    if meta.len() > MAX_WALLPAPER_BYTES {
        return Err("Файл обоев слишком большой (максимум 25 МБ)".to_string());
    }

    let dir = wallpapers_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = fs::read(&src_path).map_err(|e| format!("Не удалось прочитать файл: {e}"))?;
        let (out_bytes, out_ext) = crate::image_cache::compress_wallpaper_bytes(&bytes, &ext)?;
        remove_existing_wallpapers(&dir, &safe_id);
        let dest_path = dir.join(format!("{safe_id}.{out_ext}"));
        let tmp_path = dir.join(format!("{safe_id}.{out_ext}.tmp"));
        fs::write(&tmp_path, &out_bytes).map_err(|e| format!("Не удалось сохранить обои: {e}"))?;
        if dest_path.exists() {
            let _ = fs::remove_file(&dest_path);
        }
        fs::rename(&tmp_path, &dest_path).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            format!("Не удалось сохранить обои: {e}")
        })?;
        Ok(crate::image_cache::asset_ref_for_path(&dest_path))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn load_space_wallpaper(
    app: tauri::AppHandle,
    space_id: String,
) -> Result<Option<crate::image_cache::AssetFileRef>, String> {
    let safe_id = validate_space_id(&space_id)?;
    let dir = wallpapers_dir(&app)?;
    for ext in ALLOWED_EXTS {
        let candidate = dir.join(format!("{safe_id}.{ext}"));
        if candidate.is_file()
            && mime_for_ext(ext).is_some()
            && let Some(asset) = crate::image_cache::asset_ref_for_path(&candidate)
        {
            return Ok(Some(asset));
        }
    }
    Ok(None)
}

fn copy_wallpaper_in_dir(
    dir: &Path,
    from_id: &str,
    to_id: &str,
) -> Result<Option<(PathBuf, &'static str)>, String> {
    let mut found: Option<(PathBuf, &'static str, &'static str)> = None;
    for ext in ALLOWED_EXTS {
        let candidate = dir.join(format!("{from_id}.{ext}"));
        if candidate.is_file()
            && let Some(mime) = mime_for_ext(ext)
        {
            found = Some((candidate, ext, mime));
            break;
        }
    }
    let Some((src_path, ext, mime)) = found else {
        return Ok(None);
    };
    if from_id == to_id {
        return Ok(Some((src_path, mime)));
    }
    remove_existing_wallpapers(dir, to_id);
    let dest_path = dir.join(format!("{to_id}.{ext}"));
    fs::copy(&src_path, &dest_path).map_err(|e| format!("Failed to copy wallpaper: {e}"))?;
    Ok(Some((dest_path, mime)))
}

fn clear_non_global_wallpapers_in_dir(dir: &Path) {
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file()
                && let Some(name) = path.file_name().and_then(|n| n.to_str())
                && !name.starts_with("__global__.")
            {
                let _ = fs::remove_file(path);
            }
        }
    }
}

#[tauri::command]
pub fn copy_space_wallpaper(
    app: tauri::AppHandle,
    from_space_id: String,
    to_space_id: String,
) -> Result<Option<crate::image_cache::AssetFileRef>, String> {
    let from_id = validate_space_id(&from_space_id)?;
    let to_id = validate_space_id(&to_space_id)?;
    let dir = wallpapers_dir(&app)?;
    match copy_wallpaper_in_dir(&dir, from_id, to_id)? {
        Some((dest, _mime)) => Ok(crate::image_cache::asset_ref_for_path(&dest)),
        None => Ok(None),
    }
}

#[tauri::command]
pub fn clear_non_global_wallpapers(app: tauri::AppHandle) -> Result<(), String> {
    let dir = wallpapers_dir(&app)?;
    clear_non_global_wallpapers_in_dir(&dir);
    Ok(())
}

#[tauri::command]
pub fn clear_space_wallpaper(app: tauri::AppHandle, space_id: String) -> Result<(), String> {
    let safe_id = validate_space_id(&space_id)?;
    let dir = wallpapers_dir(&app)?;
    remove_existing_wallpapers(&dir, safe_id);
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShelfItemMeta {
    pub path: String,
    pub name: String,
    pub kind: String,
    pub icon_data_url: Option<String>,
}

const APP_SHORTCUT_EXTS: &[&str] = &["exe", "lnk", "bat", "cmd", "appref-ms"];
const STRIP_DISPLAY_EXTS: &[&str] = &["lnk", "url", "exe"];

pub fn classify_shelf_kind(trimmed: &str, is_dir: bool) -> &'static str {
    if is_dir {
        return "folder";
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") || lower.ends_with(".url") {
        return "link";
    }
    if let Some(ext) = Path::new(trimmed)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        && APP_SHORTCUT_EXTS.contains(&ext.as_str())
    {
        return "app";
    }
    "file"
}

pub fn derive_shelf_display_name(trimmed: &str, is_dir: bool) -> String {
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        let without_proto = trimmed
            .split_once("://")
            .map(|(_, rest)| rest)
            .unwrap_or(trimmed)
            .trim_start_matches("www.")
            .trim_end_matches('/');
        if !without_proto.is_empty() {
            return without_proto.to_string();
        }
        return trimmed.to_string();
    }

    let p = Path::new(trimmed);
    let raw_name = p
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(trimmed);

    if is_dir {
        return raw_name.to_string();
    }

    if let Some(ext) = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        && STRIP_DISPLAY_EXTS.contains(&ext.as_str())
        && let Some(stem) = p.file_stem().and_then(|s| s.to_str())
        && !stem.trim().is_empty()
    {
        return stem.trim().to_string();
    }

    raw_name.to_string()
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

fn adler32(data: &[u8]) -> u32 {
    let mut a = 1u32;
    let mut b = 0u32;
    for &byte in data {
        a = (a + byte as u32) % 65521;
        b = (b + a) % 65521;
    }
    (b << 16) | a
}

fn push_png_chunk(out: &mut Vec<u8>, kind: &[u8; 4], payload: &[u8]) {
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(payload);
    let mut crc_buf = Vec::with_capacity(4 + payload.len());
    crc_buf.extend_from_slice(kind);
    crc_buf.extend_from_slice(payload);
    out.extend_from_slice(&crc32(&crc_buf).to_be_bytes());
}

/// Minimal pure-Rust PNG encoder (uncompressed zlib/DEFLATE) for small UI icons.
pub fn encode_rgba_to_png(width: u32, height: u32, rgba: &[u8]) -> Vec<u8> {
    if width == 0 || height == 0 || rgba.len() < (width * height * 4) as usize {
        return Vec::new();
    }

    let row_bytes = (width as usize) * 4;
    let mut raw_scanlines = Vec::with_capacity((row_bytes + 1) * height as usize);
    for y in 0..height as usize {
        raw_scanlines.push(0); // Filter type 0 (None)
        let row_start = y * row_bytes;
        raw_scanlines.extend_from_slice(&rgba[row_start..row_start + row_bytes]);
    }

    let mut zlib = Vec::with_capacity(raw_scanlines.len() + 32);
    zlib.push(0x78);
    zlib.push(0x01);
    let mut offset = 0usize;
    while offset < raw_scanlines.len() {
        let remaining = raw_scanlines.len() - offset;
        let block_len = remaining.min(65535);
        let is_final = u8::from(offset + block_len >= raw_scanlines.len());
        zlib.push(is_final);
        let len_u16 = block_len as u16;
        zlib.extend_from_slice(&len_u16.to_le_bytes());
        zlib.extend_from_slice(&(!len_u16).to_le_bytes());
        zlib.extend_from_slice(&raw_scanlines[offset..offset + block_len]);
        offset += block_len;
    }
    zlib.extend_from_slice(&adler32(&raw_scanlines).to_be_bytes());

    let mut png = Vec::with_capacity(zlib.len() + 64);
    png.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);

    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.push(8); // bit depth
    ihdr.push(6); // color type RGBA
    ihdr.push(0); // compression
    ihdr.push(0); // filter
    ihdr.push(0); // interlace
    push_png_chunk(&mut png, b"IHDR", &ihdr);
    push_png_chunk(&mut png, b"IDAT", &zlib);
    push_png_chunk(&mut png, b"IEND", &[]);
    png
}

fn downsample_rgba_if_needed(
    width: u32,
    height: u32,
    rgba: Vec<u8>,
    max_dim: u32,
) -> (u32, u32, Vec<u8>) {
    if width <= max_dim && height <= max_dim {
        return (width, height, rgba);
    }
    let target_w = max_dim.min(width).max(1);
    let target_h = max_dim.min(height).max(1);
    let mut out = vec![0u8; (target_w * target_h * 4) as usize];
    for ty in 0..target_h {
        let sy0 = (ty * height) / target_h;
        let sy1 = (((ty + 1) * height) / target_h).max(sy0 + 1).min(height);
        for tx in 0..target_w {
            let sx0 = (tx * width) / target_w;
            let sx1 = (((tx + 1) * width) / target_w).max(sx0 + 1).min(width);
            let mut sum_r = 0u32;
            let mut sum_g = 0u32;
            let mut sum_b = 0u32;
            let mut sum_a = 0u32;
            let mut count = 0u32;
            for sy in sy0..sy1 {
                for sx in sx0..sx1 {
                    let idx = ((sy * width + sx) * 4) as usize;
                    sum_r += rgba[idx] as u32;
                    sum_g += rgba[idx + 1] as u32;
                    sum_b += rgba[idx + 2] as u32;
                    sum_a += rgba[idx + 3] as u32;
                    count += 1;
                }
            }
            let dst = ((ty * target_w + tx) * 4) as usize;
            if count > 0 {
                out[dst] = (sum_r / count) as u8;
                out[dst + 1] = (sum_g / count) as u8;
                out[dst + 2] = (sum_b / count) as u8;
                out[dst + 3] = (sum_a / count) as u8;
            }
        }
    }
    (target_w, target_h, out)
}

#[cfg(windows)]
mod win_shelf {
    use super::{downsample_rgba_if_needed, encode_base64, encode_rgba_to_png};
    use std::mem::size_of;
    use std::path::Path;
    use windows::Win32::Foundation::{ERROR_CANCELLED, HINSTANCE, HWND, MAX_PATH};
    use windows::Win32::Graphics::Gdi::{
        BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CreateCompatibleDC, DIB_RGB_COLORS,
        DeleteDC, DeleteObject, GetDIBits, GetObjectW, HBITMAP, HDC, HGDIOBJ,
    };
    use windows::Win32::Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES;
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
        CoTaskMemFree, CoUninitialize,
    };
    use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
    use windows::Win32::UI::Shell::{
        FOS_ALLOWMULTISELECT, FOS_FORCEFILESYSTEM, FOS_NODEREFERENCELINKS, FileOpenDialog,
        IFileOpenDialog, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON, SHGetFileInfoW,
        SIGDN_FILESYSPATH, ShellExecuteW,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        DestroyIcon, GetIconInfo, HICON, ICONINFO, SW_SHOWNORMAL,
    };
    use windows::core::{PCWSTR, PWSTR};

    fn to_wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    struct StaComGuard(bool);
    impl StaComGuard {
        fn init() -> Self {
            // Only uninitialize COM if this thread initialized it; ignore RPC_E_CHANGED_MODE.
            let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
            Self(hr.is_ok())
        }
    }
    impl Drop for StaComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    struct IconGuard(HICON);
    impl Drop for IconGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                let _ = unsafe { DestroyIcon(self.0) };
            }
        }
    }

    struct BitmapGuard(HBITMAP);
    impl Drop for BitmapGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                let _ = unsafe { DeleteObject(HGDIOBJ(self.0.0)) };
            }
        }
    }

    struct DcGuard(HDC);
    impl Drop for DcGuard {
        fn drop(&mut self) {
            if !self.0.0.is_null() {
                let _ = unsafe { DeleteDC(self.0) };
            }
        }
    }

    fn file_filter_labels(lang: &str) -> (&'static str, &'static str) {
        match lang {
            "en" => ("All files & shortcuts", "Programs & shortcuts"),
            "uk" => ("Усі файли та ярлики", "Програми та ярлики"),
            _ => ("Все файлы и ярлыки", "Программы и ярлыки"),
        }
    }

    pub fn pick_files_no_dereference(
        lang: &str,
        parent: Option<&tauri::WebviewWindow>,
    ) -> Vec<String> {
        let _com = StaComGuard::init();
        let (all_label, prog_label) = file_filter_labels(lang);
        let owner_hwnd = parent
            .and_then(|w| w.hwnd().ok())
            .map(|h| HWND(h.0 as _))
            .unwrap_or_default();

        if let Some(paths) = try_native_open_dialog(all_label, prog_label, owner_hwnd) {
            return paths;
        }

        crate::dialog_with_main_parent(
            rfd::FileDialog::new().add_filter(all_label, &["*"]).add_filter(
                prog_label,
                &["exe", "lnk", "url", "bat", "cmd", "appref-ms"],
            ),
            parent,
        )
        .pick_files()
        .unwrap_or_default()
        .into_iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect()
    }

    fn try_native_open_dialog(
        all_label: &str,
        prog_label: &str,
        owner_hwnd: HWND,
    ) -> Option<Vec<String>> {
        unsafe {
            let dialog: IFileOpenDialog =
                CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER).ok()?;

            let cur_opts = dialog.GetOptions().ok()?;
            dialog
                .SetOptions(
                    cur_opts | FOS_ALLOWMULTISELECT | FOS_NODEREFERENCELINKS | FOS_FORCEFILESYSTEM,
                )
                .ok()?;

            let n1 = to_wide_null(all_label);
            let s1 = to_wide_null("*.*");
            let n2 = to_wide_null(prog_label);
            let s2 = to_wide_null("*.exe;*.lnk;*.url;*.bat;*.cmd;*.appref-ms");
            let specs = [
                COMDLG_FILTERSPEC {
                    pszName: PCWSTR(n1.as_ptr()),
                    pszSpec: PCWSTR(s1.as_ptr()),
                },
                COMDLG_FILTERSPEC {
                    pszName: PCWSTR(n2.as_ptr()),
                    pszSpec: PCWSTR(s2.as_ptr()),
                },
            ];
            let _ = dialog.SetFileTypes(&specs);

            match dialog.Show(owner_hwnd) {
                Ok(()) => {}
                Err(e) if e.code() == ERROR_CANCELLED.to_hresult() => return Some(Vec::new()),
                Err(_) => return None,
            }

            let results = dialog.GetResults().ok()?;
            let count = results.GetCount().ok()?;
            let mut out = Vec::with_capacity(count as usize);
            for i in 0..count {
                if let Ok(item) = results.GetItemAt(i)
                    && let Ok(pwstr) = item.GetDisplayName(SIGDN_FILESYSPATH)
                {
                    if let Ok(text) = pwstr.to_string() {
                        let trimmed = text.trim();
                        if !trimmed.is_empty() {
                            out.push(trimmed.to_string());
                        }
                    }
                    CoTaskMemFree(Some(pwstr.0 as *const _));
                }
            }
            Some(out)
        }
    }

    unsafe fn read_bitmap_bgra(hdc: HDC, hbm: HBITMAP, width: u32, height: u32) -> Option<Vec<u8>> {
        if hbm.is_invalid() || width == 0 || height == 0 {
            return None;
        }
        let mut bmi = BITMAPINFO::default();
        bmi.bmiHeader = BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            biHeight: -(height as i32), // top-down
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        };
        let mut buf = vec![0u8; (width * height * 4) as usize];
        let lines = unsafe {
            GetDIBits(
                hdc,
                hbm,
                0,
                height,
                Some(buf.as_mut_ptr() as *mut _),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        };
        if lines == 0 {
            None
        } else {
            Some(buf)
        }
    }

    pub fn extract_icon_data_url(path: &str) -> Option<String> {
        let _com = StaComGuard::init();
        let trimmed = path.trim();
        if trimmed.is_empty() || trimmed.len() > (MAX_PATH as usize * 4) {
            return None;
        }

        let wide = to_wide_null(trimmed);
        let mut sfi = SHFILEINFOW::default();
        let ok = unsafe {
            SHGetFileInfoW(
                PCWSTR(wide.as_ptr()),
                FILE_FLAGS_AND_ATTRIBUTES(0),
                Some(&mut sfi),
                size_of::<SHFILEINFOW>() as u32,
                SHGFI_ICON | SHGFI_LARGEICON,
            )
        };
        if ok == 0 || sfi.hIcon.is_invalid() {
            return None;
        }

        let _icon_guard = IconGuard(sfi.hIcon);
        let mut icon_info = ICONINFO::default();
        if unsafe { GetIconInfo(sfi.hIcon, &mut icon_info) }.is_err() {
            return None;
        }
        let _color_guard = BitmapGuard(icon_info.hbmColor);
        let _mask_guard = BitmapGuard(icon_info.hbmMask);

        if icon_info.hbmColor.is_invalid() {
            return None;
        }

        let mut bmp = BITMAP::default();
        let got = unsafe {
            GetObjectW(
                HGDIOBJ(icon_info.hbmColor.0),
                size_of::<BITMAP>() as i32,
                Some(&mut bmp as *mut _ as *mut _),
            )
        };
        if got == 0 || bmp.bmWidth <= 0 || bmp.bmHeight <= 0 {
            return None;
        }

        let width = bmp.bmWidth as u32;
        let height = bmp.bmHeight as u32;
        if width > 256 || height > 256 {
            return None;
        }

        let dc = unsafe { CreateCompatibleDC(None) };
        if dc.0.is_null() {
            return None;
        }
        let _dc_guard = DcGuard(dc);

        let mut bgra = unsafe { read_bitmap_bgra(dc, icon_info.hbmColor, width, height) }?;
        let has_alpha = bgra.chunks_exact(4).any(|px| px[3] != 0);
        if !has_alpha {
            let mask_bgra = if !icon_info.hbmMask.is_invalid() {
                unsafe { read_bitmap_bgra(dc, icon_info.hbmMask, width, height) }
            } else {
                None
            };
            if let Some(mask) = mask_bgra {
                for (px, mpx) in bgra.chunks_exact_mut(4).zip(mask.chunks_exact(4)) {
                    // AND mask: 0 = opaque icon pixel, non-zero = transparent background
                    px[3] = if mpx[0] == 0 { 255 } else { 0 };
                }
            } else {
                for px in bgra.chunks_exact_mut(4) {
                    px[3] = 255;
                }
            }
        }

        for px in bgra.chunks_exact_mut(4) {
            px.swap(0, 2); // BGRA -> RGBA
        }

        let (final_w, final_h, final_rgba) = downsample_rgba_if_needed(width, height, bgra, 32);
        let png = encode_rgba_to_png(final_w, final_h, &final_rgba);
        if png.is_empty() {
            return None;
        }
        Some(format!("data:image/png;base64,{}", encode_base64(&png)))
    }

    pub fn launch_with_shell_execute_args(raw: &str, params: Option<&str>) -> Result<(), String> {
        let _com = StaComGuard::init();
        let trimmed = raw.trim().trim_matches('"').trim();
        if trimmed.is_empty() {
            return Err("Пустой путь для запуска".to_string());
        }

        let op_w = to_wide_null("open");
        let file_w = to_wide_null(trimmed);
        let params_w = params
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(to_wide_null);
        let params_ptr = params_w
            .as_ref()
            .map(|v| PCWSTR(v.as_ptr()))
            .unwrap_or_else(|| PCWSTR(PWSTR::null().0));

        let lower = trimmed.to_ascii_lowercase();
        let is_url = lower.starts_with("http://") || lower.starts_with("https://");
        let dir_w = if !is_url {
            Path::new(trimmed)
                .parent()
                .and_then(|p| p.to_str())
                .filter(|s| !s.is_empty())
                .map(to_wide_null)
        } else {
            None
        };

        let dir_ptr = dir_w
            .as_ref()
            .map(|v| PCWSTR(v.as_ptr()))
            .unwrap_or(PCWSTR::null());

        let hinst: HINSTANCE = unsafe {
            ShellExecuteW(
                HWND::default(),
                PCWSTR(op_w.as_ptr()),
                PCWSTR(file_w.as_ptr()),
                params_ptr,
                dir_ptr,
                SW_SHOWNORMAL,
            )
        };

        let code = hinst.0 as isize;
        if code <= 32 {
            return Err(format!("Не удалось открыть объект (код ShellExecute {code})"));
        }
        Ok(())
    }
}

#[cfg(not(windows))]
mod win_shelf {
    pub fn pick_files_no_dereference(
        lang: &str,
        parent: Option<&tauri::WebviewWindow>,
    ) -> Vec<String> {
        let all_label = match lang {
            "en" => "All files & shortcuts",
            "uk" => "Усі файли та ярлики",
            _ => "Все файлы и ярлыки",
        };
        crate::dialog_with_main_parent(
            rfd::FileDialog::new().add_filter(all_label, &["*"]),
            parent,
        )
        .pick_files()
        .unwrap_or_default()
        .into_iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect()
    }

    pub fn extract_icon_data_url(_path: &str) -> Option<String> {
        None
    }

    pub fn launch_with_shell_execute_args(_raw: &str, _params: Option<&str>) -> Result<(), String> {
        Err("ShellExecuteW поддерживается только на Windows".to_string())
    }
}

pub fn pick_files_no_dereference(
    lang: &str,
    parent: Option<&tauri::WebviewWindow>,
) -> Vec<String> {
    win_shelf::pick_files_no_dereference(lang, parent)
}

pub fn extract_path_icon_data_url(path: &str) -> Option<String> {
    win_shelf::extract_icon_data_url(path)
}

pub fn launch_with_shell_execute_args(raw: &str, params: Option<&str>) -> Result<(), String> {
    win_shelf::launch_with_shell_execute_args(raw, params)
}

pub fn launch_with_shell_execute(raw: &str) -> Result<(), String> {
    win_shelf::launch_with_shell_execute_args(raw, None)
}

#[tauri::command]
pub async fn inspect_shelf_path(path: String) -> Result<ShelfItemMeta, String> {
    let trimmed = path.trim().trim_matches('"').trim().to_string();
    if trimmed.is_empty() {
        return Err("Пустой путь".to_string());
    }

    crate::run_on_sta_thread(move || {
        let lower = trimmed.to_ascii_lowercase();
        let is_http = lower.starts_with("http://") || lower.starts_with("https://");
        let is_dir = !is_http && fs::metadata(Path::new(&trimmed)).is_ok_and(|m| m.is_dir());
        let kind = classify_shelf_kind(&trimmed, is_dir).to_string();
        let name = derive_shelf_display_name(&trimmed, is_dir);
        let icon_data_url = if is_http {
            None
        } else {
            win_shelf::extract_icon_data_url(&trimmed)
        };

        ShelfItemMeta {
            path: trimmed,
            name,
            kind,
            icon_data_url,
        }
    })
    .await
}

#[tauri::command]
pub fn open_shelf_item(path: String) -> Result<(), String> {
    launch_with_shell_execute(&path)
}

#[cfg(test)]
mod tests {
    use super::{
        AppTrayState, classify_shelf_kind, clear_non_global_wallpapers_in_dir,
        copy_wallpaper_in_dir, derive_shelf_display_name, encode_base64, encode_rgba_to_png,
        validate_space_id,
    };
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

    #[test]
    fn classifies_and_names_shelf_items() {
        assert_eq!(classify_shelf_kind(r"C:\Users\Desktop\Telegram.lnk", false), "app");
        assert_eq!(classify_shelf_kind(r"C:\Games\Hades.url", false), "link");
        assert_eq!(classify_shelf_kind("https://github.com/tauri-apps", false), "link");
        assert_eq!(classify_shelf_kind(r"C:\Projects", true), "folder");
        assert_eq!(classify_shelf_kind(r"C:\Docs\notes.pdf", false), "file");

        assert_eq!(derive_shelf_display_name(r"C:\Users\Desktop\Telegram.lnk", false), "Telegram");
        assert_eq!(derive_shelf_display_name(r"C:\Tools\app.exe", false), "app");
        assert_eq!(derive_shelf_display_name(r"C:\Games\Hades.url", false), "Hades");
        assert_eq!(derive_shelf_display_name(r"C:\Docs\notes.pdf", false), "notes.pdf");
    }

    #[test]
    fn encodes_valid_png_signature() {
        let rgba = [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255];
        let png = encode_rgba_to_png(2, 2, &rgba);
        assert!(png.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]));
        assert!(png.windows(4).any(|w| w == b"IHDR"));
        assert!(png.windows(4).any(|w| w == b"IDAT"));
        assert!(png.windows(4).any(|w| w == b"IEND"));
    }

    #[test]
    fn copies_and_clears_non_global_wallpapers() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("slate_wp_test_{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();

        std::fs::write(dir.join("study.png"), b"png-bytes").unwrap();
        std::fs::write(dir.join("work.jpg"), b"jpg-bytes").unwrap();

        let copied = copy_wallpaper_in_dir(&dir, "study", "__global__").unwrap();
        assert!(copied.is_some());
        let (dest, mime) = copied.unwrap();
        assert_eq!(mime, "image/png");
        assert!(dest.is_file());
        assert_eq!(std::fs::read(dir.join("__global__.png")).unwrap(), b"png-bytes");

        clear_non_global_wallpapers_in_dir(&dir);
        assert!(dir.join("__global__.png").is_file());
        assert!(!dir.join("study.png").exists());
        assert!(!dir.join("work.jpg").exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pending_main_events_preserves_order_and_caps_at_limit() {
        use super::{enqueue_pending_main_event_in, MAX_PENDING_MAIN_EVENTS};
        let mut queue = Vec::new();
        for i in 0..20 {
            enqueue_pending_main_event_in(
                &mut queue,
                "slate:module-bridge",
                serde_json::json!({ "idx": i }),
            );
        }
        assert_eq!(queue.len(), MAX_PENDING_MAIN_EVENTS);
        let first = queue.first().and_then(|(_, v)| v.get("idx")).and_then(|v| v.as_i64());
        let last = queue.last().and_then(|(_, v)| v.get("idx")).and_then(|v| v.as_i64());
        assert_eq!(first, Some(4));
        assert_eq!(last, Some(19));

        let drained = std::mem::take(&mut queue);
        assert_eq!(drained.len(), MAX_PENDING_MAIN_EVENTS);
        assert!(queue.is_empty());
    }
}
