use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};
use tauri::{Emitter, Manager};

pub const CHROME_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

pub fn shared_webview_data_dir(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    let mut candidates = Vec::with_capacity(3);
    if let Ok(dir) = app.path().app_data_dir() {
        candidates.push(dir.join("webview_data").join("panels"));
    }
    if let Ok(dir) = app.path().app_local_data_dir() {
        candidates.push(dir.join("webview_data").join("panels"));
    }
    candidates.push(std::env::temp_dir().join("slate_webview_panels"));

    for dir in candidates {
        if std::fs::create_dir_all(&dir).is_ok() {
            return Some(dir);
        }
    }
    None
}

pub fn is_auth_or_trusted_popup_url(url: &tauri::Url) -> bool {
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let full = url.as_str().to_ascii_lowercase();

    let trusted_hosts = [
        "accounts.google.com",
        "google.com",
        "chatgpt.com",
        "openai.com",
        "auth0.com",
        "claude.ai",
        "anthropic.com",
        "appleid.apple.com",
        "login.microsoftonline.com",
        "live.com",
    ];

    if trusted_hosts
        .iter()
        .any(|h| host == *h || host.ends_with(&format!(".{h}")))
    {
        return true;
    }

    if host == "github.com" && (full.contains("/login") || full.contains("/sessions")) {
        return true;
    }

    full.contains("oauth")
        || full.contains("/auth")
        || full.contains("login")
        || full.contains("signin")
        || full.contains("sso")
}
const WEBPANEL_PREFIX: &str = "webpanel_";
const AI_DRAWER_PREFIX: &str = "ai-drawer-";
const HASH_TITLE_PREFIX: &str = "__SLATE_HASH__:";

const BLOCK_F11_SCRIPT: &str = r#"
(() => {
  try {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  } catch {}
  if (window.__slateBlockF11Installed) return;
  window.__slateBlockF11Installed = true;
  window.addEventListener('keydown', (e) => {
    if (e.code === 'F11' || e.key === 'F11') {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
})();
"#;

const ADBLOCK_SCRIPT: &str = r#"
(() => {
  if (window.__slateAdblockInstalled) return;
  window.__slateAdblockInstalled = true;

  try {
    const origOpen = window.open.bind(window);
    window.open = function(url, ...rest) {
      const s = String(url || '').toLowerCase();
      if (/accounts\.google\.|oauth|\/auth|login|signin|sso|chatgpt\.com|openai\.com|claude\.ai|anthropic\.com|appleid\.apple\.com|login\.microsoftonline\.com/.test(s)) {
        return origOpen(url, ...rest);
      }
      return null;
    };
  } catch {}

  const ADBLOCK_CSS = `
    ins.adsbygoogle,
    [id^="google_ads"],
    [id*="adfox"],
    [id*="admixer"],
    [class*="adsbygoogle"],
    [class*="ad-banner"],
    [class*="ad_banner"],
    [data-ad-slot],
    [data-google-query-id],
    iframe[src*="doubleclick"],
    iframe[src*="googlesyndication"],
    iframe[src*="adnxs"],
    iframe[src*="admixer"],
    iframe[src*="mgid"],
    iframe[src*="taboola"],
    iframe[src*="outbrain"] {
      display: none !important;
      visibility: hidden !important;
      pointer-events: none !important;
    }
  `;

  const AD_DOMAINS = [
    'googlesyndication.com',
    'doubleclick.net',
    'googleadservices.com',
    'adservice.google',
    'admixer.net',
    'mgid.com',
    'taboola.com',
    'outbrain.com',
    'criteo.com',
    'holder.com.ua',
    'popads.net',
    'exoclick.com',
    'yandex.ru/ads'
  ];

  function isAdUrl(src) {
    if (!src) return false;
    const lower = String(src).toLowerCase();
    return AD_DOMAINS.some((domain) => lower.includes(domain));
  }

  function ensureAdblockStyle() {
    const parent = document.head || document.documentElement;
    if (!parent || document.getElementById('slate-adblock-style')) return;
    const style = document.createElement('style');
    style.id = 'slate-adblock-style';
    style.textContent = ADBLOCK_CSS;
    parent.appendChild(style);
  }

  function stripAdsInNode(root) {
    if (!root || root.nodeType !== 1) return;
    const tag = root.tagName;
    if ((tag === 'SCRIPT' || tag === 'IFRAME') && isAdUrl(root.src || root.getAttribute('src'))) {
      root.remove();
      return;
    }
    if (typeof root.querySelectorAll === 'function') {
      root.querySelectorAll('script[src], iframe[src]').forEach((el) => {
        if (isAdUrl(el.src || el.getAttribute('src'))) {
          el.remove();
        }
      });
    }
  }

  ensureAdblockStyle();
  if (document.documentElement) {
    stripAdsInNode(document.documentElement);
  }

  if (typeof MutationObserver === 'function' && document.documentElement) {
    const observer = new MutationObserver((mutations) => {
      ensureAdblockStyle();
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          stripAdsInNode(node);
        }
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }
  document.addEventListener('DOMContentLoaded', ensureAdblockStyle);
})();
"#;

fn sanitize_zoom(zoom: Option<f64>) -> f64 {
    zoom.filter(|z| z.is_finite())
        .map(|z| z.clamp(0.5, 2.0))
        .unwrap_or(1.0)
}

fn normalize_site_theme(site_theme: Option<&str>, dark_mode_fallback: Option<bool>) -> String {
    match site_theme.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("dark") => "dark".to_string(),
        Some("light") => "light".to_string(),
        Some("auto") => "auto".to_string(),
        _ => {
            if dark_mode_fallback == Some(true) {
                "dark".to_string()
            } else {
                "auto".to_string()
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct PanelEntry {
    pub url: String,
    pub clip_selector: Option<String>,
    pub clip_actions: Option<String>,
    pub site_theme: String,
    pub adblock: bool,
    pub locked: bool,
    pub zoom: f64,
    pub is_ai: bool,
    pub bounds: PanelBounds,
}

/// Tracks the currently loaded URL, clip config, and display options for each child web panel.
/// `op_lock` serializes lifecycle mutations without holding `entries` across Win32 calls.
#[derive(Default)]
pub struct WebPanelState {
    pub entries: Mutex<HashMap<String, PanelEntry>>,
    pub op_lock: Mutex<()>,
}

impl WebPanelState {
    fn lock_entries(&self) -> Result<MutexGuard<'_, HashMap<String, PanelEntry>>, String> {
        self.entries.lock().map_err(|e| e.to_string())
    }

    fn lock_ops(&self) -> Result<MutexGuard<'_, ()>, String> {
        self.op_lock.lock().map_err(|e| e.to_string())
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ClipperHashPayload {
    panel_id: String,
    hash: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WebPanelStatusPayload {
    panel_id: String,
    status: &'static str,
    url: String,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PanelBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    full_height: f64,
    crop_top: f64,
}

impl PanelBounds {
    fn position(&self) -> tauri::LogicalPosition<f64> {
        tauri::LogicalPosition::new(self.x, self.y)
    }

    fn size(&self) -> tauri::LogicalSize<f64> {
        tauri::LogicalSize::new(self.width, self.height)
    }
}

pub fn sanitize_panel_bounds(
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    full_height: Option<f64>,
    crop_top: Option<f64>,
) -> Option<PanelBounds> {
    if !(x.is_finite() && y.is_finite() && width.is_finite() && height.is_finite()) {
        return None;
    }
    if width < 2.0 || height < 2.0 {
        return None;
    }
    let sx = x.round();
    let sy = y.ceil();
    let sw = width.floor().max(1.0);
    let sh = height.floor().max(1.0);
    let sfh = full_height
        .filter(|v| v.is_finite())
        .unwrap_or(sh)
        .max(sh);
    let sct = crop_top
        .filter(|v| v.is_finite() && *v > 1.0)
        .unwrap_or(0.0);

    Some(PanelBounds {
        x: sx,
        y: sy,
        width: sw,
        height: sh,
        full_height: sfh,
        crop_top: sct,
    })
}

fn is_local_host_input(s: &str) -> bool {
    let host_part = s.split(['/', '?', '#']).next().unwrap_or("").to_ascii_lowercase();
    let host = if let Some(rest) = host_part.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host_part.split(':').next().unwrap_or("")
    };
    if host == "localhost"
        || host == "127.0.0.1"
        || host == "::1"
        || host == "0.0.0.0"
        || host.ends_with(".local")
        || host.starts_with("192.168.")
        || host.starts_with("10.")
    {
        return true;
    }
    if let Some(rest) = host.strip_prefix("172.") {
        if let Some(second) = rest.split('.').next().and_then(|n| n.parse::<u8>().ok()) {
            return (16..=31).contains(&second);
        }
    }
    false
}

pub fn normalize_panel_url(raw: &str) -> Result<tauri::Url, String> {
    let trimmed = raw
        .trim()
        .trim_matches(|c| c == '"' || c == '\'')
        .trim();
    if trimmed.is_empty() {
        return Err("Empty URL".to_string());
    }

    let lower = trimmed.to_ascii_lowercase();
    let has_http = lower.starts_with("http://") || lower.starts_with("https://");
    if !has_http {
        let is_dangerous_scheme = [
            "javascript:",
            "data:",
            "file:",
            "vbscript:",
            "about:",
            "blob:",
            "chrome:",
            "edge:",
        ]
        .iter()
        .any(|p| lower.starts_with(p));
        if is_dangerous_scheme {
            return Err("Only http:// and https:// URLs are supported".to_string());
        }
    }

    let with_scheme = if has_http {
        trimmed.to_string()
    } else if is_local_host_input(trimmed) {
        format!("http://{trimmed}")
    } else {
        format!("https://{trimmed}")
    };

    let encoded = with_scheme.replace(' ', "%20");
    let parsed = tauri::Url::parse(&encoded).map_err(|e| format!("Invalid URL: {e}"))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Only http:// and https:// URLs are supported".to_string());
    }
    if parsed.host_str().is_none_or(|h| h.trim().is_empty()) {
        return Err("Invalid URL host".to_string());
    }
    Ok(parsed)
}

fn parse_panel_url(raw: &str) -> Result<tauri::Url, String> {
    normalize_panel_url(raw)
}

#[cfg(windows)]
fn disable_webview_dwm_shadow(wv: &tauri::Webview) {
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMNCRP_DISABLED, DWMNCRENDERINGPOLICY, DWMWA_NCRENDERING_POLICY,
    };

    // Child webviews don't have a standalone .hwnd(); apply DWM policy to their parent/hosting
    // window only when it isn't a top-level decorated window, and keep this best-effort.
    if let Ok(raw_hwnd) = wv.window().hwnd() {
        let hwnd = windows::Win32::Foundation::HWND(raw_hwnd.0 as _);
        let policy: DWMNCRENDERINGPOLICY = DWMNCRP_DISABLED;
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_NCRENDERING_POLICY,
                &policy as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<DWMNCRENDERINGPOLICY>() as u32,
            );
        }
    }
}

#[cfg(not(windows))]
fn disable_webview_dwm_shadow(_wv: &tauri::Webview) {}

#[cfg(windows)]
pub fn invalidate_main_window(app: &tauri::AppHandle) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::InvalidateRect;

    if let Some(main_win) = app.get_window("main") {
        if let Ok(raw_hwnd) = main_win.hwnd() {
            let hwnd = HWND(raw_hwnd.0 as _);
            unsafe {
                let _ = InvalidateRect(hwnd, None, false);
            }
        }
    }
}

#[cfg(not(windows))]
pub fn invalidate_main_window(_app: &tauri::AppHandle) {}

pub fn hide_all_panels_sync(app: &tauri::AppHandle) {
    for wv in app.webviews().into_values() {
        if wv.label().starts_with(WEBPANEL_PREFIX) || wv.label().starts_with(AI_DRAWER_PREFIX) {
            let _ = wv.hide();
        }
    }
    invalidate_main_window(app);
}

fn normalize_selector(raw: Option<String>) -> Option<String> {
    raw.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn normalize_actions_json(raw: Option<String>) -> Option<String> {
    let actions = crate::web_clipper::parse_recorded_actions(raw.as_deref());
    if actions.is_empty() {
        None
    } else {
        serde_json::to_string(&actions).ok()
    }
}

fn build_site_theme_script(site_theme: &str) -> String {
    let default_mode = match site_theme {
        "dark" => "dark",
        "light" => "light",
        _ => "auto",
    };
    format!(
        r#"
(() => {{
  if (window !== window.top || window.__slateDarkModeInstalled) return;
  window.__slateDarkModeInstalled = true;

  const STYLE_ID = 'slate-dark-style';
  const STORAGE_KEY = '__slate_site_theme__';
  const DARK_CSS = `
    html {{
      background: #12141c !important;
      filter: invert(0.92) hue-rotate(180deg) !important;
      color-scheme: dark !important;
    }}
    img,
    video,
    picture,
    canvas,
    svg:not(svg svg):not(picture svg),
    [style*="background-image"]:not(img):not(video),
    #slate-replay-overlay {{
      filter: invert(1) hue-rotate(180deg) !important;
    }}
    picture img {{
      filter: none !important;
    }}
  `;
  const LIGHT_CSS = `
    html {{
      color-scheme: light !important;
    }}
  `;

  function normTheme(val) {{
    const s = String(val || '').toLowerCase();
    if (s === 'dark' || s === 'light' || s === 'auto') return s;
    return 'auto';
  }}

  let currentTheme = '{default_mode}';
  try {{
    const stored = sessionStorage.getItem(STORAGE_KEY);
    if (stored === 'dark' || stored === 'light' || stored === 'auto') {{
      currentTheme = stored;
    }}
  }} catch {{}}

  function applyStyle() {{
    const existing = document.getElementById(STYLE_ID);
    if (currentTheme === 'auto') {{
      if (existing) existing.remove();
      return;
    }}
    const css = currentTheme === 'dark' ? DARK_CSS : LIGHT_CSS;
    if (existing) {{
      if (existing.textContent !== css) existing.textContent = css;
      return;
    }}
    const parent = document.head || document.documentElement;
    if (!parent) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = css;
    parent.appendChild(style);
  }}

  window.__slateSetTheme = (mode, persist = true) => {{
    currentTheme = normTheme(mode);
    if (persist) {{
      try {{
        sessionStorage.setItem(STORAGE_KEY, currentTheme);
      }} catch {{}}
    }}
    applyStyle();
  }};

  window.__slateSetDarkMode = (enabled, persist = true) => {{
    window.__slateSetTheme(enabled ? 'dark' : 'auto', persist);
  }};

  if (currentTheme !== 'auto') {{
    applyStyle();
  }}
  document.addEventListener('DOMContentLoaded', applyStyle);
}})();
"#
    )
}

fn build_lock_script(locked: bool) -> String {
    let default_flag = if locked { "true" } else { "false" };
    format!(
        r#"
(() => {{
  if (window !== window.top || window.__slateLockInstalled) return;
  window.__slateLockInstalled = true;

  const STYLE_ID = 'slate-lock-style';
  const STORAGE_KEY = '__slate_locked__';
  const LOCK_CSS = `
    a, button, [role="button"], video, iframe {{
      cursor: default !important;
    }}
  `;

  let currentLocked = false;
  try {{
    const stored = sessionStorage.getItem(STORAGE_KEY);
    currentLocked = stored === '1' ? true : stored === '0' ? false : {default_flag};
  }} catch {{
    currentLocked = {default_flag};
  }}

  function applyLockStyle() {{
    const existing = document.getElementById(STYLE_ID);
    if (!currentLocked) {{
      if (existing) existing.remove();
      return;
    }}
    if (existing) return;
    const parent = document.head || document.documentElement;
    if (!parent) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = LOCK_CSS;
    parent.appendChild(style);
  }}

  const blockPointerInteraction = (e) => {{
    if (!currentLocked || window.__slateReplaying || !e.isTrusted) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }};

  ['click', 'auxclick', 'dblclick', 'submit'].forEach((evt) => {{
    window.addEventListener(evt, blockPointerInteraction, true);
  }});

  window.addEventListener('keydown', (e) => {{
    if (!currentLocked || window.__slateReplaying || !e.isTrusted) return;
    if (e.key !== 'Enter' && e.key !== ' ' && e.code !== 'Space') return;
    const interactive = e.target?.closest?.('a, button, [role="button"], input[type="button"], input[type="submit"], summary');
    if (interactive) {{
      e.preventDefault();
      e.stopImmediatePropagation();
    }}
  }}, true);

  window.__slateSetLocked = (enabled, persist = true) => {{
    currentLocked = Boolean(enabled);
    if (persist) {{
      try {{
        sessionStorage.setItem(STORAGE_KEY, currentLocked ? '1' : '0');
      }} catch {{}}
    }}
    applyLockStyle();
  }};

  if (currentLocked) {{
    applyLockStyle();
  }}
  document.addEventListener('DOMContentLoaded', applyLockStyle);
}})();
"#
    )
}

fn build_viewport_sync_script(full_height: f64, crop_top: f64) -> String {
    let fh = full_height.max(0.0).round() as i64;
    let ct = crop_top.max(0.0).round() as i64;
    format!(
        r#"
(() => {{
  if (window !== window.top || window.__slateViewportInstalled) return;
  window.__slateViewportInstalled = true;

  const STYLE_ID = 'slate-scroll-clip';
  let lastFullH = {fh};
  let lastCropTop = {ct};

  function applyViewportClip() {{
    const parent = document.head || document.documentElement;
    if (!parent) return;
    let style = document.getElementById(STYLE_ID);
    if (!style) {{
      style = document.createElement('style');
      style.id = STYLE_ID;
      parent.appendChild(style);
    }}

    const active = lastCropTop > 1;
    if (!active) {{
      if (style.textContent !== '') style.textContent = '';
      return;
    }}

    const cropY = Math.round(lastCropTop);
    const minH = lastFullH > 0 ? Math.round(lastFullH) : 0;
    const heightRule = minH > 0 ? `min-height: ${{minH}}px !important;` : '';
    style.textContent = `
      html:root {{ overflow: hidden !important; }}
      html:root > body {{
        ${{heightRule}}
        transform: translateY(-${{cropY}}px) !important;
        will-change: transform !important;
      }}
    `;
  }}

  window.__slateSyncViewport = (fullH, cropTop) => {{
    lastFullH = Number(fullH) || 0;
    lastCropTop = Math.max(0, Number(cropTop) || 0);
    applyViewportClip();
  }};

  window.addEventListener('resize', applyViewportClip);
  document.addEventListener('DOMContentLoaded', applyViewportClip);
  applyViewportClip();
}})();
"#
    )
}

fn replay_overlay_strings(
    lang: &str,
) -> (
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    &'static str,
) {
    match lang {
        "en" => (
            "Slate: updating data...",
            "Slate: loading page...",
            "typing text...",
            "selecting from list...",
            "selecting item...",
            "Slate: step",
            "Slate: loading block...",
            "Slate: reloading...",
        ),
        "uk" => (
            "Slate: оновлюємо дані...",
            "Slate: завантаження сторінки...",
            "введення тексту...",
            "вибір зі списку...",
            "вибір пункту...",
            "Slate: крок",
            "Slate: завантаження блоку...",
            "Slate: повторне завантаження...",
        ),
        _ => (
            "Slate: обновляем данные...",
            "Slate: загрузка страницы...",
            "ввод текста...",
            "выбор из списка...",
            "выбор пункта...",
            "Slate: шаг",
            "Slate: загрузка блока...",
            "Slate: повторная загрузка...",
        ),
    }
}

fn build_clip_and_replay_script(
    clip_selector: Option<&str>,
    clip_actions: Option<&str>,
    lang: &str,
) -> Result<String, String> {
    let sel_json = serde_json::to_string(&clip_selector).map_err(|e| e.to_string())?;
    let actions_json = clip_actions.unwrap_or("[]");
    let (
        txt_updating,
        txt_loading_page,
        txt_input,
        txt_select,
        txt_click,
        txt_step_prefix,
        txt_loading_block,
        txt_reloading,
    ) = replay_overlay_strings(lang);

    Ok(format!(
        r#"
(() => {{
  if (window !== window.top || window.__slateClipInstalled) return;
  window.__slateClipInstalled = true;

  const SEL = {sel_json};
  const ACTIONS = {actions_json};
  const STYLE_ID = 'slate-clip-style';
  const OVERLAY_ID = 'slate-replay-overlay';
  const RETRY_KEY = '__slate_replay_retry';
  let currentTarget = null;
  let lastSentHash = '';
  let hashTimer = null;
  let mutationTimer = null;
  let isolationStarted = false;
  let replayHadFailure = false;

  function showReplayOverlay(message) {{
    const root = document.documentElement;
    if (!root) return;
    let el = document.getElementById(OVERLAY_ID);
    if (!el) {{
      el = document.createElement('div');
      el.id = OVERLAY_ID;
      el.style.cssText = [
        'position: fixed',
        'inset: 0',
        'z-index: 2147483646',
        'background: #12141c',
        'color: #cbd5e1',
        'display: flex',
        'align-items: center',
        'justify-content: center',
        'padding: 16px',
        'text-align: center',
        'font-family: "Segoe UI", Inter, sans-serif',
        'font-size: 13px',
        'font-weight: 500',
        'letter-spacing: 0.01em'
      ].join(';');
      root.appendChild(el);
    }}
    el.textContent = message || '{txt_updating}';
  }}

  function setOverlayStatus(message) {{
    showReplayOverlay(message);
  }}

  function removeReplayOverlay() {{
    document.getElementById(OVERLAY_ID)?.remove();
  }}

  function ensureClipStyle() {{
    const parent = document.head || document.documentElement;
    if (!parent || document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      body > *:not([data-slate-clip-ancestor]):not([data-slate-clip-target]):not(#slate-replay-overlay),
      body [data-slate-clip-ancestor] > *:not([data-slate-clip-ancestor]):not([data-slate-clip-target]) {{
        display: none !important;
      }}
      html, body {{
        margin: 0 !important;
        padding: 0 !important;
        min-width: 0 !important;
        min-height: 0 !important;
        width: 100% !important;
        height: auto !important;
        overflow: auto !important;
      }}
      body::before, body::after,
      [data-slate-clip-ancestor]::before, [data-slate-clip-ancestor]::after {{
        display: none !important;
        content: none !important;
      }}
      body [data-slate-clip-ancestor] {{
        display: block !important;
        margin: 0 !important;
        padding: 0 !important;
        border: none !important;
        box-shadow: none !important;
        min-width: 0 !important;
        max-width: none !important;
        min-height: 0 !important;
        max-height: none !important;
        width: 100% !important;
        height: auto !important;
        position: static !important;
        transform: none !important;
      }}
      [data-slate-clip-target] {{
        margin: 0 !important;
        max-width: 100% !important;
        box-sizing: border-box !important;
      }}
    `;
    parent.appendChild(style);
  }}

  function clearMarks() {{
    document.querySelectorAll('[data-slate-clip-target]').forEach((el) => {{
      el.removeAttribute('data-slate-clip-target');
    }});
    document.querySelectorAll('[data-slate-clip-ancestor]').forEach((el) => {{
      el.removeAttribute('data-slate-clip-ancestor');
    }});
  }}

  function fnv1aHex(str) {{
    let hash = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {{
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }}
    return hash.toString(16).padStart(8, '0');
  }}

  function normalizedText(el) {{
    if (!el) return '';
    const raw = el.innerText !== undefined ? el.innerText : el.textContent;
    return String(raw || '').replace(/\s+/g, ' ').trim();
  }}

  function scheduleHashCheck() {{
    if (hashTimer !== null) clearTimeout(hashTimer);
    hashTimer = setTimeout(() => {{
      hashTimer = null;
      if (!currentTarget || !currentTarget.isConnected) return;
      const text = normalizedText(currentTarget);
      if (!text) return;
      const hash = fnv1aHex(text);
      if (hash && hash !== lastSentHash) {{
        lastSentHash = hash;
        document.title = '__SLATE_HASH__:' + hash;
      }}
    }}, 1000);
  }}

  function isClipTargetNonEmpty(target) {{
    return Boolean(target) && (
      normalizedText(target).length > 0 ||
      Boolean(target.querySelector && target.querySelector('img, canvas, svg, video'))
    );
  }}

  function applyClip() {{
    if (!SEL || !document.documentElement) return false;
    let target = null;
    try {{
      target = document.querySelector(SEL);
    }} catch {{
      return false;
    }}
    if (!target) return false;

    if (target !== currentTarget || !target.hasAttribute('data-slate-clip-target')) {{
      clearMarks();
      currentTarget = target;
      target.setAttribute('data-slate-clip-target', '1');
      let p = target.parentElement;
      while (p) {{
        p.setAttribute('data-slate-clip-ancestor', '1');
        if (p === document.documentElement) break;
        p = p.parentElement;
      }}
    }}
    ensureClipStyle();
    if (isClipTargetNonEmpty(target)) {{
      removeReplayOverlay();
      if (!replayHadFailure) {{
        try {{ sessionStorage.removeItem(RETRY_KEY); }} catch {{}}
      }}
    }}
    scheduleHashCheck();
    return true;
  }}

  function startIsolation() {{
    if (isolationStarted) return;
    isolationStarted = true;
    if (!SEL) {{
      removeReplayOverlay();
      return;
    }}

    applyClip();
    if (typeof MutationObserver === 'function' && document.documentElement) {{
      const observer = new MutationObserver(() => {{
        if (mutationTimer !== null) return;
        mutationTimer = setTimeout(() => {{
          mutationTimer = null;
          applyClip();
        }}, 200);
      }});
      observer.observe(document.documentElement, {{
        childList: true,
        subtree: true,
        characterData: true
      }});
    }}

    let elapsed = 0;
    const poll = setInterval(() => {{
      elapsed += 300;
      applyClip();
      if (elapsed >= 15000) {{
        clearInterval(poll);
        removeReplayOverlay();
      }}
    }}, 300);

    setTimeout(removeReplayOverlay, 10000);
  }}

  function sleep(ms) {{
    return new Promise((resolve) => setTimeout(resolve, ms));
  }}

  function safeQuery(selector) {{
    if (!selector) return null;
    try {{
      return document.querySelector(selector);
    }} catch {{
      return null;
    }}
  }}

  function safeQueryAll(selector) {{
    if (!selector) return [];
    try {{
      return Array.from(document.querySelectorAll(selector));
    }} catch {{
      return [];
    }}
  }}

  function isElementVisible(el) {{
    if (!el || !el.isConnected) return false;
    if (el.id === OVERLAY_ID) return false;
    const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (style) {{
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {{
        return false;
      }}
      if (el.offsetParent === null && style.position !== 'fixed' && el !== document.body) {{
        return false;
      }}
    }} else if (el.offsetParent === null && el !== document.body) {{
      return false;
    }}
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }}

  function isControlInteractive(el, requireWritable) {{
    if (!el || el.disabled) return false;
    if (requireWritable && el.readOnly) return false;
    return true;
  }}

  function findFormFieldFallback(step, selectorTagFilter, requireWritable) {{
    const fieldId = typeof step.fieldId === 'string' ? step.fieldId.trim() : '';
    const fieldName = typeof step.fieldName === 'string' ? step.fieldName.trim() : '';
    const placeholder = typeof step.placeholder === 'string' ? step.placeholder.trim() : '';
    if (!fieldId && !fieldName && !placeholder) return null;

    const controls = Array.from(document.querySelectorAll(selectorTagFilter || 'input, textarea, select'))
      .filter((c) => isElementVisible(c) && isControlInteractive(c, requireWritable));
    if (controls.length === 0) return null;

    if (fieldId) {{
      const byId = controls.find((c) => c.id === fieldId);
      if (byId) return byId;
    }}
    if (fieldName) {{
      const byName = controls.find((c) => c.name === fieldName || c.getAttribute('name') === fieldName);
      if (byName) return byName;
    }}
    if (placeholder) {{
      const byExactPh = controls.find((c) => (c.placeholder || '').trim() === placeholder);
      if (byExactPh) return byExactPh;
      const lowerPh = placeholder.toLowerCase();
      const byLowerPh = controls.find((c) => (c.placeholder || '').trim().toLowerCase() === lowerPh);
      if (byLowerPh) return byLowerPh;
    }}
    return null;
  }}

  function pickLeafMatch(root, targetText, caseInsensitive) {{
    if (!root || !targetText) return null;
    const needle = caseInsensitive ? targetText.toLowerCase() : targetText;
    const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'PATH', 'HEAD', 'META', 'LINK']);
    const all = root.querySelectorAll('*');
    const matches = [];

    for (let i = 0; i < all.length; i++) {{
      const c = all[i];
      if (skipTags.has(c.tagName) || c.id === OVERLAY_ID || c.disabled) continue;
      if (!isElementVisible(c)) continue;
      const txt = normalizedText(c);
      if (!txt) continue;
      const cmp = caseInsensitive ? txt.toLowerCase() : txt;
      if (cmp === needle) {{
        matches.push(c);
      }}
    }}

    if (matches.length === 0) return null;
    for (let i = matches.length - 1; i >= 0; i--) {{
      const c = matches[i];
      const hasMatchingChild = matches.some((other) => other !== c && c.contains(other));
      if (!hasMatchingChild) return c;
    }}
    return matches[matches.length - 1];
  }}

  function findTargetElement(step) {{
    if (step.kind === 'input' || step.kind === 'select') {{
      const requireWritable = step.kind === 'input';
      const bySelector = safeQueryAll(step.selector).find(
        (el) => isElementVisible(el) && isControlInteractive(el, requireWritable)
      );
      if (bySelector) return bySelector;
      return findFormFieldFallback(step, 'input, textarea, select', requireWritable);
    }}

    const targetText = typeof step.text === 'string' ? step.text.replace(/\s+/g, ' ').trim() : '';
    if (targetText) {{
      const exact = safeQuery(step.selector);
      if (exact && isElementVisible(exact) && !exact.disabled && normalizedText(exact) === targetText) {{
        return pickLeafMatch(exact, targetText, false) || exact;
      }}

      const lastSep = step.selector.lastIndexOf(' > ');
      const parentEl = lastSep > 0 ? safeQuery(step.selector.slice(0, lastSep)) : null;
      const bodyRoot = document.body || document.documentElement;

      const exactLeaf =
        (parentEl ? pickLeafMatch(parentEl, targetText, false) : null) ||
        pickLeafMatch(bodyRoot, targetText, false);
      if (exactLeaf) return exactLeaf;

      const lowerLeaf =
        (parentEl ? pickLeafMatch(parentEl, targetText, true) : null) ||
        pickLeafMatch(bodyRoot, targetText, true);
      if (lowerLeaf) return lowerLeaf;

      return null;
    }}

    const bySelector = safeQueryAll(step.selector).find((el) => isElementVisible(el) && !el.disabled);
    if (bySelector) return bySelector;
    return findFormFieldFallback(step, 'input, textarea, select, button', false);
  }}

  async function waitForStepElement(step, timeoutMs = 8000) {{
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {{
      const el = findTargetElement(step);
      if (el) return el;
      await sleep(150);
    }}
    return null;
  }}

  async function waitForReadyClipTarget(timeoutMs = 10000) {{
    if (!SEL) return null;
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {{
      const el = safeQuery(SEL);
      if (isClipTargetNonEmpty(el)) return el;
      await sleep(200);
    }}
    return null;
  }}

  function setNativeValue(el, value) {{
    const proto =
      el.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement?.prototype
        : window.HTMLInputElement?.prototype;
    const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
    if (setter) {{
      setter.call(el, value);
    }} else {{
      el.value = value;
    }}
  }}

  function dispatchFullClick(el) {{
    try {{ el.scrollIntoView({{ block: 'nearest' }}); }} catch {{}}
    const rect = el.getBoundingClientRect();
    const clientX = Math.round(rect.left + rect.width / 2);
    const clientY = Math.round(rect.top + rect.height / 2);
    const baseOpts = {{ bubbles: true, cancelable: true, view: window, clientX, clientY, button: 0 }};

    try {{
      if (typeof PointerEvent === 'function') {{
        el.dispatchEvent(new PointerEvent('pointerdown', {{ ...baseOpts, buttons: 1 }}));
      }}
      el.dispatchEvent(new MouseEvent('mousedown', {{ ...baseOpts, buttons: 1 }}));
      if (typeof PointerEvent === 'function') {{
        el.dispatchEvent(new PointerEvent('pointerup', {{ ...baseOpts, buttons: 0 }}));
      }}
      el.dispatchEvent(new MouseEvent('mouseup', {{ ...baseOpts, buttons: 0 }}));
      el.dispatchEvent(new MouseEvent('click', {{ ...baseOpts, buttons: 0 }}));
    }} catch {{
      try {{ el.click(); }} catch {{}}
    }}
  }}

  function waitForDocumentComplete() {{
    if (document.readyState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {{
      let done = false;
      const finish = () => {{
        if (done) return;
        done = true;
        resolve();
      }};
      window.addEventListener('load', finish, {{ once: true }});
      setTimeout(finish, 10000);
    }});
  }}

  async function typeTextCharByChar(el, text) {{
    try {{ el.scrollIntoView({{ block: 'nearest' }}); }} catch {{}}
    try {{ el.focus(); }} catch {{}}
    dispatchFullClick(el);
    try {{ el.focus(); }} catch {{}}

    setNativeValue(el, '');
    try {{
      el.dispatchEvent(new InputEvent('input', {{ bubbles: true, cancelable: true, inputType: 'deleteContentBackward', data: null }}));
    }} catch {{
      el.dispatchEvent(new Event('input', {{ bubbles: true }}));
    }}

    const chars = Array.from(String(text ?? ''));
    const charDelay = chars.length > 25 ? 10 : 30;
    let acc = '';

    for (const ch of chars) {{
      el.dispatchEvent(new KeyboardEvent('keydown', {{ key: ch, bubbles: true, cancelable: true }}));
      acc += ch;
      setNativeValue(el, acc);
      try {{
        el.dispatchEvent(new InputEvent('input', {{ bubbles: true, cancelable: true, inputType: 'insertText', data: ch }}));
      }} catch {{
        el.dispatchEvent(new Event('input', {{ bubbles: true }}));
      }}
      el.dispatchEvent(new KeyboardEvent('keyup', {{ key: ch, bubbles: true, cancelable: true }}));
      await sleep(charDelay);
    }}

    el.dispatchEvent(new Event('change', {{ bubbles: true }}));
  }}

  async function runReplayAndIsolation() {{
    let stepFailed = false;
    const hasActions = Array.isArray(ACTIONS) && ACTIONS.length > 0;

    if (hasActions) {{
      setOverlayStatus('{txt_loading_page}');
      await waitForDocumentComplete();
      await sleep(900);

      window.__slateReplaying = true;
      try {{
        const total = ACTIONS.length;
        for (let i = 0; i < total; i++) {{
          const step = ACTIONS[i];
          if (!step || !step.kind || !step.selector) continue;

          const label =
            step.kind === 'input'
              ? '{txt_input}'
              : step.kind === 'select'
                ? '{txt_select}'
                : '{txt_click}';
          setOverlayStatus(`{txt_step_prefix} ${{i + 1}}/${{total}} — ${{label}}`);
          console.log('[Slate Replay]', `step ${{i + 1}}/${{total}} start`, step);

          const timeoutMs = i === 0 ? 10000 : 8000;
          const el = await waitForStepElement(step, timeoutMs);
          if (!el) {{
            console.log('[Slate Replay]', `step ${{i + 1}}/${{total}} element NOT found`, step.selector, step.text || '');
            stepFailed = true;
            replayHadFailure = true;
            continue;
          }}
          console.log('[Slate Replay]', `step ${{i + 1}}/${{total}} found`, el.tagName, el.id || '', el.name || '');

          if (step.kind === 'input') {{
            const expected = String(step.value ?? '');
            await typeTextCharByChar(el, expected);
            await sleep(120);
            if (expected && !String(el.value ?? '').includes(expected)) {{
              console.log('[Slate Replay]', `step ${{i + 1}} value reset by site, retrying...`);
              await sleep(230);
              const retryEl = findTargetElement(step) || el;
              await typeTextCharByChar(retryEl, expected);
              await sleep(800);
            }} else {{
              await sleep(680);
            }}
          }} else if (step.kind === 'select') {{
            try {{ el.focus(); }} catch {{}}
            el.value = String(step.value ?? '');
            el.dispatchEvent(new Event('input', {{ bubbles: true }}));
            el.dispatchEvent(new Event('change', {{ bubbles: true }}));
            await sleep(400);
          }} else if (step.kind === 'click') {{
            dispatchFullClick(el);
            await sleep(650);
          }}
        }}
        console.log('[Slate Replay]', 'all steps finished', {{ stepFailed }});
      }} finally {{
        window.__slateReplaying = false;
      }}

      let clipReady = !SEL;
      if (!stepFailed && SEL) {{
        setOverlayStatus('{txt_loading_block}');
        clipReady = Boolean(await waitForReadyClipTarget(10000));
      }}

      if (stepFailed || !clipReady) {{
        let alreadyRetried = false;
        try {{
          alreadyRetried = sessionStorage.getItem(RETRY_KEY) === '1';
        }} catch {{}}
        if (!alreadyRetried) {{
          try {{ sessionStorage.setItem(RETRY_KEY, '1'); }} catch {{}}
          setOverlayStatus('{txt_reloading}');
          location.reload();
          return;
        }}
      }} else {{
        try {{ sessionStorage.removeItem(RETRY_KEY); }} catch {{}}
      }}

      startIsolation();
      return;
    }}

    startIsolation();
    if (SEL) {{
      await waitForDocumentComplete();
      const readyEl = await waitForReadyClipTarget(10000);
      if (readyEl) {{
        try {{ sessionStorage.removeItem(RETRY_KEY); }} catch {{}}
      }} else {{
        let alreadyRetried = false;
        try {{
          alreadyRetried = sessionStorage.getItem(RETRY_KEY) === '1';
        }} catch {{}}
        if (!alreadyRetried) {{
          try {{ sessionStorage.setItem(RETRY_KEY, '1'); }} catch {{}}
          location.reload();
        }}
      }}
    }}
  }}

  if (Array.isArray(ACTIONS) && ACTIONS.length > 0) {{
    if (document.documentElement) {{
      showReplayOverlay();
    }} else {{
      document.addEventListener('DOMContentLoaded', showReplayOverlay, {{ once: true }});
    }}
  }}

  if (document.readyState === 'loading') {{
    document.addEventListener('DOMContentLoaded', () => {{ runReplayAndIsolation(); }}, {{ once: true }});
  }} else {{
    runReplayAndIsolation();
  }}
  window.addEventListener('load', () => {{
    if (isolationStarted) applyClip();
  }});
}})();
"#
    ))
}

fn build_panel_init_script(
    clip_selector: Option<&str>,
    clip_actions: Option<&str>,
    site_theme: &str,
    adblock: bool,
    locked: bool,
    full_height: f64,
    crop_top: f64,
    is_ai: bool,
    lang: &str,
) -> Result<String, String> {
    if is_ai {
        return Ok(BLOCK_F11_SCRIPT.to_string());
    }

    let mut parts = Vec::with_capacity(6);
    parts.push(BLOCK_F11_SCRIPT.to_string());

    if adblock {
        parts.push(ADBLOCK_SCRIPT.to_string());
    }

    parts.push(build_site_theme_script(site_theme));
    parts.push(build_lock_script(locked));
    parts.push(build_viewport_sync_script(full_height, crop_top));

    if clip_selector.is_some() || clip_actions.is_some() {
        parts.push(build_clip_and_replay_script(clip_selector, clip_actions, lang)?);
    }

    Ok(parts.join("\n"))
}

fn eval_panel_state_sync(wv: &tauri::Webview, entry: &PanelEntry) {
    if entry.is_ai {
        return;
    }
    let theme_js = format!(
        "if (typeof window.__slateSetTheme === 'function') {{ window.__slateSetTheme('{}', true); }}",
        entry.site_theme
    );
    let _ = wv.eval(theme_js);
    let lock_js = format!(
        "if (typeof window.__slateSetLocked === 'function') {{ window.__slateSetLocked({}, true); }}",
        entry.locked
    );
    let _ = wv.eval(lock_js);
    let viewport_js = format!(
        "if (typeof window.__slateSyncViewport === 'function') {{ window.__slateSyncViewport({}, {}); }}",
        entry.bounds.full_height.max(0.0).round() as i64,
        entry.bounds.crop_top.max(0.0).round() as i64
    );
    let _ = wv.eval(viewport_js);
    let _ = wv.set_zoom(entry.zoom);
}

#[allow(clippy::too_many_arguments)]
fn create_child_panel(
    app: &tauri::AppHandle,
    window: &tauri::Window,
    state: &WebPanelState,
    id: String,
    url: String,
    clip_selector: Option<String>,
    clip_actions: Option<String>,
    site_theme: String,
    adblock: bool,
    locked: bool,
    zoom: f64,
    is_ai: bool,
    bounds: PanelBounds,
) -> Result<(), String> {
    let parsed_url = parse_panel_url(&url)?;
    let lang = crate::settings::app_effective_language(app);
    // Start viewport clip at (0, 0) so reloads never inherit a stale crop offset.
    let init_script = build_panel_init_script(
        clip_selector.as_deref(),
        clip_actions.as_deref(),
        &site_theme,
        adblock,
        locked,
        0.0,
        0.0,
        is_ai,
        &lang,
    )?;

    let app_title = app.clone();
    let id_title = id.clone();
    let app_load = app.clone();
    let id_load = id.clone();

    let mut builder = tauri::webview::WebviewBuilder::new(&id, tauri::WebviewUrl::External(parsed_url))
        .background_color(tauri::window::Color(18, 20, 28, 255))
        .user_agent(CHROME_USER_AGENT)
        .additional_browser_args("--disable-blink-features=AutomationControlled")
        .initialization_script(&init_script)
        .on_new_window(move |new_url, _features| {
            if is_ai || !adblock || is_auth_or_trusted_popup_url(&new_url) {
                tauri::webview::NewWindowResponse::Allow
            } else {
                tauri::webview::NewWindowResponse::Deny
            }
        })
        .on_page_load(move |wv, payload| {
            let status = match payload.event() {
                tauri::webview::PageLoadEvent::Started => "loading",
                tauri::webview::PageLoadEvent::Finished => "loaded",
            };
            let _ = app_load.emit_to(
                "main",
                "slate:webpanel-status",
                WebPanelStatusPayload {
                    panel_id: id_load.clone(),
                    status,
                    url: payload.url().to_string(),
                },
            );
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                let maybe_entry = app_load
                    .try_state::<WebPanelState>()
                    .and_then(|st| st.lock_entries().ok().and_then(|m| m.get(&id_load).cloned()));
                if let Some(entry) = maybe_entry {
                    eval_panel_state_sync(&wv, &entry);
                }
            }
        })
        .on_document_title_changed(move |_wv, title| {
            if let Some(hash) = title.strip_prefix(HASH_TITLE_PREFIX) {
                let clean = hash.trim();
                if !clean.is_empty() {
                    let _ = app_title.emit_to(
                        "main",
                        "slate:clipper-hash",
                        ClipperHashPayload {
                            panel_id: id_title.clone(),
                            hash: clean.to_string(),
                        },
                    );
                }
            }
        });

    if let Some(data_dir) = shared_webview_data_dir(app) {
        builder = builder.data_directory(data_dir);
    }

    let entry = PanelEntry {
        url,
        clip_selector,
        clip_actions,
        site_theme,
        adblock,
        locked,
        zoom,
        is_ai,
        bounds,
    };

    {
        let mut entries = state.lock_entries()?;
        entries.insert(id.clone(), entry.clone());
    }

    let wv = match window.add_child(builder, bounds.position(), bounds.size()) {
        Ok(wv) => wv,
        Err(e) => {
            if let Ok(mut entries) = state.lock_entries() {
                entries.remove(&id);
            }
            return Err(e.to_string());
        }
    };

    disable_webview_dwm_shadow(&wv);
    let _ = wv.show();
    let _ = wv.set_position(bounds.position());
    let _ = wv.set_size(bounds.size());
    if !is_ai && (zoom - 1.0).abs() > 0.001 {
        let _ = wv.set_zoom(zoom);
    }
    if !is_ai && bounds.crop_top > 1.0 {
        let viewport_js = format!(
            "if (typeof window.__slateSyncViewport === 'function') {{ window.__slateSyncViewport({}, {}); }}",
            bounds.full_height.max(0.0).round() as i64,
            bounds.crop_top.max(0.0).round() as i64
        );
        let _ = wv.eval(viewport_js);
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn update_existing_panel(
    app: &tauri::AppHandle,
    window: &tauri::Window,
    wv: &tauri::Webview,
    state: &WebPanelState,
    id: String,
    url: String,
    clip_selector: Option<String>,
    clip_actions: Option<String>,
    site_theme: String,
    adblock: bool,
    locked: bool,
    zoom: f64,
    is_ai: bool,
    bounds: PanelBounds,
) -> Result<(), String> {
    let prev = {
        let entries = state.lock_entries()?;
        entries.get(&id).cloned()
    };

    let needs_recreate = prev.as_ref().is_some_and(|e| {
        e.clip_selector != clip_selector
            || e.clip_actions != clip_actions
            || e.adblock != adblock
            || e.is_ai != is_ai
    });

    if needs_recreate {
        {
            let mut entries = state.lock_entries()?;
            entries.remove(&id);
        }
        wv.close().map_err(|e| e.to_string())?;
        invalidate_main_window(app);
        return create_child_panel(
            app,
            window,
            state,
            id,
            url,
            clip_selector,
            clip_actions,
            site_theme,
            adblock,
            locked,
            zoom,
            is_ai,
            bounds,
        );
    }

    let url_changed = prev.as_ref().is_none_or(|current| current.url != url);
    if url_changed {
        let parsed_url = parse_panel_url(&url)?;
        wv.navigate(parsed_url).map_err(|e| e.to_string())?;
    }

    let zoom_changed = prev
        .as_ref()
        .is_some_and(|current| (current.zoom - zoom).abs() > 0.001);
    let theme_changed = prev
        .as_ref()
        .is_some_and(|current| current.site_theme != site_theme);
    let lock_changed = prev
        .as_ref()
        .is_some_and(|current| current.locked != locked);

    {
        let mut entries = state.lock_entries()?;
        entries.insert(
            id,
            PanelEntry {
                url,
                clip_selector,
                clip_actions,
                site_theme: site_theme.clone(),
                adblock,
                locked,
                zoom,
                is_ai,
                bounds,
            },
        );
    }

    if !is_ai {
        if theme_changed {
            let js = format!(
                "if (typeof window.__slateSetTheme === 'function') {{ window.__slateSetTheme('{site_theme}', true); }}"
            );
            let _ = wv.eval(js);
        }
        if lock_changed {
            let js = format!(
                "if (typeof window.__slateSetLocked === 'function') {{ window.__slateSetLocked({locked}, true); }}"
            );
            let _ = wv.eval(js);
        }
    }

    disable_webview_dwm_shadow(wv);
    // Critical for Windows WebView2: show() MUST precede set_position() and set_size().
    wv.show().map_err(|e| e.to_string())?;
    wv.set_position(bounds.position())
        .map_err(|e| e.to_string())?;
    wv.set_size(bounds.size()).map_err(|e| e.to_string())?;

    if !is_ai {
        if zoom_changed || (zoom - 1.0).abs() > 0.001 {
            let _ = wv.set_zoom(zoom);
        }
        let viewport_js = format!(
            "if (typeof window.__slateSyncViewport === 'function') {{ window.__slateSyncViewport({}, {}); }}",
            bounds.full_height.max(0.0).round() as i64,
            bounds.crop_top.max(0.0).round() as i64
        );
        let _ = wv.eval(viewport_js);
    }
    Ok(())
}

/// Creates, updates, or hides a child AI or web-clip panel inside the main window.
/// Returns `Ok(true)` when shown/updated, `Ok(false)` when hidden or deferred (e.g. main window hidden).
#[allow(clippy::too_many_arguments)]
#[tauri::command(async)]
pub fn upsert_web_panel(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: tauri::State<'_, WebPanelState>,
    id: String,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
    panel_type: Option<String>,
    clip_selector: Option<String>,
    clip_actions: Option<String>,
    dark_mode: Option<bool>,
    site_theme: Option<String>,
    adblock: Option<bool>,
    locked: Option<bool>,
    full_height: Option<f64>,
    crop_top: Option<f64>,
    zoom: Option<f64>,
) -> Result<bool, String> {
    let _op_guard = state.lock_ops()?;
    let maybe_bounds = sanitize_panel_bounds(x, y, width, height, full_height, crop_top);

    if !visible
        || maybe_bounds.is_none()
        || !crate::media_audio::is_main_window_visible()
        || !window.is_visible().unwrap_or(false)
    {
        if let Some(wv) = app.get_webview(&id) {
            let _ = wv.hide();
            invalidate_main_window(&app);
        }
        return Ok(false);
    }
    let bounds = maybe_bounds.expect("checked above");

    let is_ai = panel_type.as_deref() == Some("ai") || id.starts_with(AI_DRAWER_PREFIX);
    let clean_zoom = if is_ai { 1.0 } else { sanitize_zoom(zoom) };
    let (clip_selector, clip_actions, resolved_theme, adblock, locked) = if is_ai {
        (None, None, "auto".to_string(), false, false)
    } else {
        let clip_selector = normalize_selector(clip_selector);
        let clip_actions = normalize_actions_json(clip_actions);
        let is_clip = clip_selector.is_some() || clip_actions.is_some() || adblock == Some(true);
        (
            clip_selector,
            clip_actions,
            normalize_site_theme(site_theme.as_deref(), dark_mode),
            adblock.unwrap_or(is_clip),
            locked.unwrap_or(is_clip),
        )
    };

    if let Some(wv) = app.get_webview(&id) {
        update_existing_panel(
            &app,
            &window,
            &wv,
            state.inner(),
            id,
            url,
            clip_selector,
            clip_actions,
            resolved_theme,
            adblock,
            locked,
            clean_zoom,
            is_ai,
            bounds,
        )?;
        return Ok(true);
    }

    create_child_panel(
        &app,
        &window,
        state.inner(),
        id,
        url,
        clip_selector,
        clip_actions,
        resolved_theme,
        adblock,
        locked,
        clean_zoom,
        is_ai,
        bounds,
    )?;
    Ok(true)
}

/// Updates zoom level on an existing child web panel without reloading the page.
#[tauri::command(async)]
pub fn set_web_panel_zoom(
    app: tauri::AppHandle,
    state: tauri::State<'_, WebPanelState>,
    id: String,
    zoom: f64,
) -> Result<(), String> {
    let clean_zoom = sanitize_zoom(Some(zoom));
    {
        let mut entries = state.lock_entries()?;
        if let Some(entry) = entries.get_mut(&id) {
            entry.zoom = clean_zoom;
        }
    }
    if let Some(wv) = app.get_webview(&id) {
        wv.set_zoom(clean_zoom).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Toggles click/interaction lock on an already open child web panel without reloading the page.
#[tauri::command(async)]
pub fn set_web_panel_locked(
    app: tauri::AppHandle,
    state: tauri::State<'_, WebPanelState>,
    id: String,
    locked: bool,
) -> Result<(), String> {
    {
        let mut entries = state.lock_entries()?;
        if let Some(entry) = entries.get_mut(&id) {
            entry.locked = locked;
        }
    }

    if let Some(wv) = app.get_webview(&id) {
        let js = format!(
            "if (typeof window.__slateSetLocked === 'function') {{ window.__slateSetLocked({locked}, true); }}"
        );
        wv.eval(js).map_err(|e| e.to_string())?;
    }

    Ok(())
}

/// Updates site theme (`auto`, `dark`, `light`) on an open child web panel without reloading.
#[tauri::command(async)]
pub fn set_web_panel_theme(
    app: tauri::AppHandle,
    state: tauri::State<'_, WebPanelState>,
    id: String,
    theme: String,
) -> Result<(), String> {
    let clean = normalize_site_theme(Some(&theme), None);
    {
        let mut entries = state.lock_entries()?;
        if let Some(entry) = entries.get_mut(&id) {
            entry.site_theme = clean.clone();
        }
    }

    if let Some(wv) = app.get_webview(&id) {
        let js = format!(
            "if (typeof window.__slateSetTheme === 'function') {{ window.__slateSetTheme('{clean}', true); }}"
        );
        wv.eval(js).map_err(|e| e.to_string())?;
    }

    Ok(())
}

/// Toggles smart dark mode on an already open child web panel without reloading the page.
#[tauri::command(async)]
pub fn set_web_panel_dark_mode(
    app: tauri::AppHandle,
    state: tauri::State<'_, WebPanelState>,
    id: String,
    dark_mode: bool,
) -> Result<(), String> {
    let theme = if dark_mode { "dark" } else { "auto" };
    set_web_panel_theme(app, state, id, theme.to_string())
}

/// Shows or hides a child web panel by its webview ID.
#[tauri::command(async)]
pub fn set_web_panel_visible(
    app: tauri::AppHandle,
    state: tauri::State<'_, WebPanelState>,
    id: String,
    visible: bool,
) -> Result<(), String> {
    if let Some(wv) = app.get_webview(&id) {
        if visible {
            let saved_bounds = state
                .lock_entries()
                .ok()
                .and_then(|entries| entries.get(&id).map(|e| e.bounds));
            disable_webview_dwm_shadow(&wv);
            wv.show().map_err(|e| e.to_string())?;
            if let Some(bounds) = saved_bounds {
                let _ = wv.set_position(bounds.position());
                let _ = wv.set_size(bounds.size());
            }
        } else {
            wv.hide().map_err(|e| e.to_string())?;
            invalidate_main_window(&app);
        }
    }
    Ok(())
}

/// Hides every child web panel whose label starts with `"webpanel_"`.
#[tauri::command(async)]
pub fn hide_all_web_panels(app: tauri::AppHandle) -> Result<(), String> {
    for wv in app.webviews().into_values() {
        if wv.label().starts_with(WEBPANEL_PREFIX) {
            let _ = wv.hide();
        }
    }
    invalidate_main_window(&app);
    Ok(())
}

/// Reloads a child web panel cleanly. Returns `Ok(false)` if the webview does not exist yet.
#[tauri::command(async)]
pub fn reload_web_panel(
    app: tauri::AppHandle,
    state: tauri::State<'_, WebPanelState>,
    id: String,
) -> Result<bool, String> {
    if let Some(wv) = app.get_webview(&id) {
        if wv.reload().is_ok() {
            return Ok(true);
        }
        let maybe_url = {
            let entries = state.lock_entries()?;
            entries.get(&id).map(|e| e.url.clone())
        };
        if let Some(url) = maybe_url {
            let parsed_url = parse_panel_url(&url)?;
            wv.navigate(parsed_url).map_err(|e| e.to_string())?;
            return Ok(true);
        }
    }

    Ok(false)
}

/// Removes a child web panel from state and closes its webview if it exists.
#[tauri::command(async)]
pub fn remove_web_panel(
    app: tauri::AppHandle,
    state: tauri::State<'_, WebPanelState>,
    id: String,
) -> Result<(), String> {
    let _op_guard = state.lock_ops()?;
    {
        let mut entries = state.lock_entries()?;
        entries.remove(&id);
    }

    if let Some(wv) = app.get_webview(&id) {
        let _ = wv.hide();
        wv.close().map_err(|e| e.to_string())?;
        invalidate_main_window(&app);
    }

    Ok(())
}

/// Closes and removes from state all child web panels whose IDs are not in `keep_ids`.
#[tauri::command(async)]
pub fn close_web_panels_except(
    app: tauri::AppHandle,
    state: tauri::State<'_, WebPanelState>,
    keep_ids: Vec<String>,
) -> Result<usize, String> {
    let _op_guard = state.lock_ops()?;
    let keep: std::collections::HashSet<&str> = keep_ids.iter().map(String::as_str).collect();
    let mut to_close = Vec::new();

    for (label, wv) in app.webviews() {
        if (label.starts_with(WEBPANEL_PREFIX) || label.starts_with(AI_DRAWER_PREFIX))
            && !keep.contains(label.as_str())
        {
            to_close.push(wv);
        }
    }

    {
        let mut entries = state.lock_entries()?;
        entries.retain(|id, _| keep.contains(id.as_str()));
    }

    let mut closed = 0usize;
    for wv in to_close {
        let _ = wv.hide();
        if wv.close().is_ok() {
            closed += 1;
        }
    }
    if closed > 0 {
        invalidate_main_window(&app);
    }

    Ok(closed)
}

#[cfg(test)]
mod tests {
    use super::{
        build_panel_init_script, is_auth_or_trusted_popup_url, normalize_panel_url,
        sanitize_panel_bounds,
    };

    #[test]
    fn escapes_clip_selector_in_init_script() {
        let sel = r#"div#app > table.schedule[data-name="dtek's"]:nth-of-type(2)"#;
        let actions = r##"[{"kind":"input","selector":"#street","value":"Хрещатик"}]"##;
        let script = build_panel_init_script(Some(sel), Some(actions), "dark", true, true, 400.0, 40.0, false, "ru").unwrap();
        assert!(script.contains("__slateBlockF11Installed"));
        assert!(script.contains("slate-adblock-style"));
        assert!(script.contains("__slateSetTheme"));
        assert!(script.contains("__slateSetDarkMode"));
        assert!(script.contains("__slateSetLocked"));
        assert!(script.contains("__slateSyncViewport"));
        assert!(script.contains("__slate_replay_retry"));
        assert!(script.contains("slate-replay-overlay"));
        assert!(script.contains("__SLATE_HASH__:"));
        assert!(script.contains(r#"\"dtek's\""#));
        assert!(script.contains("Slate: обновляем данные..."));

        let en_script = build_panel_init_script(Some(sel), Some(actions), "auto", false, false, 400.0, 0.0, false, "en").unwrap();
        assert!(en_script.contains("Slate: updating data..."));
        assert!(en_script.contains("Slate: step "));

        let uk_script = build_panel_init_script(Some(sel), Some(actions), "light", false, false, 400.0, 0.0, false, "uk").unwrap();
        assert!(uk_script.contains("Slate: оновлюємо дані..."));
        assert!(uk_script.contains("Slate: крок "));

        let non_clip_script = build_panel_init_script(None, None, "auto", false, false, 400.0, 0.0, false, "en").unwrap();
        assert!(!non_clip_script.contains("slate-adblock-style"));
        assert!(!non_clip_script.contains("__slateClipInstalled"));
        assert!(!non_clip_script.contains("slate-clip-style"));
        assert!(non_clip_script.contains("__slateSetLocked"));
        assert!(non_clip_script.contains("__slateSyncViewport"));
        assert!(!non_clip_script.contains("lastFullH - window.innerHeight"));

        let ai_script = build_panel_init_script(None, None, "dark", true, true, 400.0, 0.0, true, "en").unwrap();
        assert!(ai_script.contains("__slateBlockF11Installed"));
        assert!(!ai_script.contains("slate-adblock-style"));
        assert!(!ai_script.contains("__slateSetDarkMode"));
        assert!(!ai_script.contains("__slateSetLocked"));
        assert!(!ai_script.contains("__slateSyncViewport"));
    }

    #[test]
    fn normalizes_panel_urls_localhost_domains_cyrillic_and_spaces() {
        assert_eq!(
            normalize_panel_url("localhost:3000").unwrap().as_str(),
            "http://localhost:3000/"
        );
        assert_eq!(
            normalize_panel_url("127.0.0.1:5173/app").unwrap().as_str(),
            "http://127.0.0.1:5173/app"
        );
        assert_eq!(
            normalize_panel_url("wikipedia.org").unwrap().as_str(),
            "https://wikipedia.org/"
        );
        assert_eq!(
            normalize_panel_url("  ru.wikipedia.org/wiki/Киев  ").unwrap().as_str(),
            "https://ru.wikipedia.org/wiki/%D0%9A%D0%B8%D0%B5%D0%B2"
        );
        assert_eq!(
            normalize_panel_url("example.com/docs/мой файл").unwrap().as_str(),
            "https://example.com/docs/%D0%BC%D0%BE%D0%B9%20%D1%84%D0%B0%D0%B9%D0%BB"
        );
        assert!(normalize_panel_url("   ").is_err());
        assert!(normalize_panel_url("javascript:alert(1)").is_err());
        assert!(normalize_panel_url("file:///C:/Windows/win.ini").is_err());
    }

    #[test]
    fn sanitizes_panel_bounds_rounding_and_rejects_invalid_rects() {
        let b = sanitize_panel_bounds(10.4, 20.2, 300.9, 199.8, Some(220.0), Some(3.6)).unwrap();
        assert_eq!(b.x, 10.0);
        assert_eq!(b.y, 21.0);
        assert_eq!(b.width, 300.0);
        assert_eq!(b.height, 199.0);
        assert_eq!(b.full_height, 220.0);
        assert_eq!(b.crop_top, 3.6);

        let b_no_crop = sanitize_panel_bounds(0.0, 0.0, 100.0, 50.0, Some(10.0), Some(0.8)).unwrap();
        assert_eq!(b_no_crop.full_height, 50.0);
        assert_eq!(b_no_crop.crop_top, 0.0);

        assert!(sanitize_panel_bounds(0.0, 0.0, 0.0, 50.0, None, None).is_none());
        assert!(sanitize_panel_bounds(0.0, 0.0, 100.0, -5.0, None, None).is_none());
        assert!(sanitize_panel_bounds(f64::NAN, 0.0, 100.0, 50.0, None, None).is_none());
        assert!(sanitize_panel_bounds(0.0, 0.0, 1.0, 1.0, None, None).is_none());
    }

    #[test]
    fn allows_oauth_popups_even_with_adblock() {
        let google = tauri::Url::parse("https://accounts.google.com/v3/signin/identifier").unwrap();
        let github_auth = tauri::Url::parse("https://github.com/login/oauth/authorize").unwrap();
        let ad = tauri::Url::parse("https://doubleclick.net/promo-popup").unwrap();
        assert!(is_auth_or_trusted_popup_url(&google));
        assert!(is_auth_or_trusted_popup_url(&github_auth));
        assert!(!is_auth_or_trusted_popup_url(&ad));
    }

    #[test]
    fn sanitizes_panel_zoom_bounds() {
        assert_eq!(super::sanitize_zoom(None), 1.0);
        assert_eq!(super::sanitize_zoom(Some(f64::NAN)), 1.0);
        assert_eq!(super::sanitize_zoom(Some(0.1)), 0.5);
        assert_eq!(super::sanitize_zoom(Some(0.75)), 0.75);
        assert_eq!(super::sanitize_zoom(Some(1.15)), 1.15);
        assert_eq!(super::sanitize_zoom(Some(5.0)), 2.0);
    }
}
