use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};
use tauri::Manager;

const CHROME_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const WEBPANEL_PREFIX: &str = "webpanel_";

/// Tracks the currently loaded URL for each child web panel by webview ID.
#[derive(Default)]
pub struct WebPanelState(pub Mutex<HashMap<String, String>>);

impl WebPanelState {
    fn lock_urls(&self) -> Result<MutexGuard<'_, HashMap<String, String>>, String> {
        self.0.lock().map_err(|e| e.to_string())
    }
}

struct PanelBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl PanelBounds {
    fn position(&self) -> tauri::LogicalPosition<f64> {
        tauri::LogicalPosition::new(self.x, self.y)
    }

    fn size(&self) -> tauri::LogicalSize<f64> {
        tauri::LogicalSize::new(self.width, self.height)
    }
}

fn parse_panel_url(raw: &str) -> Result<tauri::Url, String> {
    raw.parse::<tauri::Url>().map_err(|e| e.to_string())
}

fn update_existing_panel(
    wv: &tauri::Webview,
    urls: &mut HashMap<String, String>,
    id: String,
    url: String,
    bounds: PanelBounds,
) -> Result<(), String> {
    let url_changed = urls.get(&id).is_none_or(|current| current != &url);
    if url_changed {
        let parsed_url = parse_panel_url(&url)?;
        wv.navigate(parsed_url).map_err(|e| e.to_string())?;
        urls.insert(id, url);
    }

    wv.set_position(bounds.position())
        .map_err(|e| e.to_string())?;
    wv.set_size(bounds.size()).map_err(|e| e.to_string())?;
    wv.show().map_err(|e| e.to_string())?;
    Ok(())
}

fn create_child_panel(
    window: &tauri::WebviewWindow,
    urls: &mut HashMap<String, String>,
    id: String,
    url: String,
    bounds: PanelBounds,
) -> Result<(), String> {
    let parsed_url = parse_panel_url(&url)?;
    // Chrome UA avoids OAuth/login blocks; Allow lets Google OAuth popups open.
    let builder = tauri::webview::WebviewBuilder::new(&id, tauri::WebviewUrl::External(parsed_url))
        .user_agent(CHROME_USER_AGENT)
        .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Allow);

    window
        .as_ref()
        .window()
        .add_child(builder, bounds.position(), bounds.size())
        .map_err(|e| e.to_string())?;

    urls.insert(id, url);
    Ok(())
}

/// Creates, updates, or hides a child AI web panel inside the main window.
/// Runs on Tauri's async threadpool so `Window::add_child` does not deadlock on Windows WebView2.
#[allow(clippy::too_many_arguments)]
#[tauri::command(async)]
pub fn upsert_web_panel(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, WebPanelState>,
    id: String,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
) -> Result<(), String> {
    let mut urls = state.lock_urls()?;

    if !visible || !(width > 1.0 && height > 1.0) {
        if let Some(wv) = app.get_webview(&id) {
            wv.hide().map_err(|e| e.to_string())?;
        }
        return Ok(());
    }

    let bounds = PanelBounds {
        x,
        y,
        width,
        height,
    };

    if let Some(wv) = app.get_webview(&id) {
        return update_existing_panel(&wv, &mut urls, id, url, bounds);
    }

    create_child_panel(&window, &mut urls, id, url, bounds)
}

/// Shows or hides a child web panel by its webview ID.
#[tauri::command(async)]
pub fn set_web_panel_visible(
    app: tauri::AppHandle,
    id: String,
    visible: bool,
) -> Result<(), String> {
    if let Some(wv) = app.get_webview(&id) {
        if visible {
            wv.show().map_err(|e| e.to_string())?;
        } else {
            wv.hide().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Hides every child web panel whose label starts with `"webpanel_"`.
#[tauri::command(async)]
pub fn hide_all_web_panels(app: tauri::AppHandle) -> Result<(), String> {
    for wv in app.webviews().into_values() {
        if wv.label().starts_with(WEBPANEL_PREFIX) {
            wv.hide().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Reloads a child web panel by navigating back to its stored provider URL.
#[tauri::command(async)]
pub fn reload_web_panel(
    app: tauri::AppHandle,
    state: tauri::State<'_, WebPanelState>,
    id: String,
) -> Result<(), String> {
    let maybe_url = {
        let urls = state.lock_urls()?;
        urls.get(&id).cloned()
    };

    let Some(url) = maybe_url else {
        return Ok(());
    };

    if let Some(wv) = app.get_webview(&id) {
        let parsed_url = parse_panel_url(&url)?;
        wv.navigate(parsed_url).map_err(|e| e.to_string())?;
    }

    Ok(())
}

/// Removes a child web panel from state and closes its webview if it exists.
#[tauri::command(async)]
pub fn remove_web_panel(
    app: tauri::AppHandle,
    state: tauri::State<'_, WebPanelState>,
    id: String,
) -> Result<(), String> {
    {
        let mut urls = state.lock_urls()?;
        urls.remove(&id);
    }

    if let Some(wv) = app.get_webview(&id) {
        wv.close().map_err(|e| e.to_string())?;
    }

    Ok(())
}
