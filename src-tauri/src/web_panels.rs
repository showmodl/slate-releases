use crate::web_clipper::{ClipProfile, parse_clip_profile};
use serde::{Deserialize, Serialize};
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
const EVT_TITLE_PREFIX: &str = "__SLATE_EVT__:";
const MAX_REPLAY_TRACE: usize = 40;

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

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReplayPhase {
    Idle,
    CheckingTarget,
    NavigatingStart,
    Running,
    WaitingTarget,
    Isolated,
    PausedManual,
    Failed,
}

impl Default for ReplayPhase {
    fn default() -> Self {
        Self::Idle
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayTraceEntry {
    pub step: u32,
    pub status: String,
    pub detail: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PanelReplayState {
    pub run_id: u64,
    pub step_index: usize,
    pub total_steps: usize,
    pub phase: ReplayPhase,
    pub tried_start_url: bool,
    pub clip_paused: bool,
    pub last_error: Option<String>,
    pub trace: Vec<ReplayTraceEntry>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReplayBridgeEvent {
    run_id: u64,
    #[serde(default)]
    step_index: Option<usize>,
    #[serde(default)]
    phase: Option<ReplayPhase>,
    #[serde(default)]
    tried_start_url: Option<bool>,
    #[serde(default)]
    last_error: Option<String>,
    #[serde(default)]
    trace_entry: Option<ReplayTraceEntry>,
}

impl PanelReplayState {
    pub fn new_for_profile(profile: Option<&ClipProfile>) -> Self {
        let Some(profile) = profile else {
            return Self::default();
        };
        Self {
            run_id: 1,
            step_index: 0,
            total_steps: profile.actions.len(),
            phase: ReplayPhase::CheckingTarget,
            tried_start_url: false,
            clip_paused: false,
            last_error: None,
            trace: Vec::new(),
        }
    }

    pub fn start_new_run(&mut self, total_steps: usize) -> u64 {
        self.run_id = self.run_id.wrapping_add(1).max(1);
        self.step_index = 0;
        self.total_steps = total_steps;
        self.phase = ReplayPhase::CheckingTarget;
        self.tried_start_url = false;
        self.clip_paused = false;
        self.last_error = None;
        self.trace.clear();
        self.run_id
    }

    pub fn set_paused(&mut self, paused: bool) {
        self.clip_paused = paused;
        if paused {
            self.phase = ReplayPhase::PausedManual;
        } else {
            self.phase = ReplayPhase::CheckingTarget;
            self.last_error = None;
        }
    }

    fn apply_bridge_event(&mut self, evt: &ReplayBridgeEvent) -> bool {
        if self.run_id == 0 || evt.run_id != self.run_id {
            return false;
        }
        let mut changed = false;
        if let Some(idx) = evt.step_index
            && idx != self.step_index
        {
            self.step_index = idx;
            changed = true;
        }
        if let Some(phase) = evt.phase
            && phase != self.phase
        {
            self.phase = phase;
            changed = true;
        }
        if let Some(tried) = evt.tried_start_url
            && tried != self.tried_start_url
        {
            self.tried_start_url = tried;
            changed = true;
        }
        if let Some(ref err) = evt.last_error {
            let trimmed = err.trim();
            let next_err = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.chars().take(240).collect())
            };
            if next_err != self.last_error {
                self.last_error = next_err;
                changed = true;
            }
        }
        if let Some(ref entry) = evt.trace_entry {
            let clean = ReplayTraceEntry {
                step: entry.step,
                status: entry.status.chars().take(24).collect(),
                detail: entry.detail.chars().take(180).collect(),
            };
            self.trace.push(clean);
            if self.trace.len() > MAX_REPLAY_TRACE {
                self.trace.drain(0..self.trace.len() - MAX_REPLAY_TRACE);
            }
            changed = true;
        }
        changed
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct WebPanelReplayPayload {
    panel_id: String,
    run_id: u64,
    step_index: usize,
    total_steps: usize,
    phase: ReplayPhase,
    clip_paused: bool,
    last_error: Option<String>,
    trace: Vec<ReplayTraceEntry>,
}

fn replay_payload_for(panel_id: &str, replay: &PanelReplayState) -> WebPanelReplayPayload {
    WebPanelReplayPayload {
        panel_id: panel_id.to_string(),
        run_id: replay.run_id,
        step_index: replay.step_index,
        total_steps: replay.total_steps,
        phase: replay.phase,
        clip_paused: replay.clip_paused,
        last_error: replay.last_error.clone(),
        trace: replay.trace.clone(),
    }
}

fn emit_replay_state(app: &tauri::AppHandle, panel_id: &str, replay: &PanelReplayState) {
    let _ = app.emit_to(
        "main",
        "slate:webpanel-replay-state",
        replay_payload_for(panel_id, replay),
    );
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReplayBootstrapPayload<'a> {
    run_id: u64,
    step_index: usize,
    phase: ReplayPhase,
    tried_start_url: bool,
    clip_paused: bool,
    profile: &'a ClipProfile,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PanelEntry {
    pub url: String,
    pub clip_selector: Option<String>,
    pub clip_actions: Option<String>,
    pub clip_profile: Option<String>,
    pub parsed_profile: Option<ClipProfile>,
    pub replay: PanelReplayState,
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
) {
    match lang {
        "en" => (
            "Checking area...",
            "Opening start page...",
            "Typing...",
            "Selecting...",
            "Clicking...",
            "Step",
            "Waiting for area...",
        ),
        "uk" => (
            "Перевірка області...",
            "Відкриття старту...",
            "Введення...",
            "Вибір зі списку...",
            "Клік...",
            "Крок",
            "Очікування області...",
        ),
        _ => (
            "Проверка области...",
            "Открытие старта...",
            "Ввод...",
            "Выбор из списка...",
            "Клик...",
            "Шаг",
            "Ожидание области...",
        ),
    }
}

const CLIP_REPLAY_SCRIPT_TEMPLATE: &str = r#"
(() => {
  if (window !== window.top || window.__slateClipInstalled) return;
  window.__slateClipInstalled = true;

  let PROFILE = __PROFILE_JSON__;
  const TXT_CHECKING = __TXT_CHECKING__;
  const TXT_NAV_START = __TXT_NAV_START__;
  const TXT_FILL = __TXT_FILL__;
  const TXT_SELECT = __TXT_SELECT__;
  const TXT_CLICK = __TXT_CLICK__;
  const TXT_STEP = __TXT_STEP__;
  const TXT_WAITING = __TXT_WAITING__;

  const STYLE_ID = 'slate-clip-style';
  const PILL_ID = 'slate-replay-pill';
  const CKPT_KEY = '__slate_run_ckpt_v2';

  let activeRunId = 0;
  let runningRunId = 0;
  let triedStartUrl = false;
  let clipPaused = false;
  let currentTarget = null;
  let isolationObserver = null;
  let isolationResizeObserver = null;
  let isolationRebindTimer = null;
  let lastSentHash = '';
  let hashTimer = null;
  let evtQueue = [];
  let evtFlushTimer = null;
  let savedDocTitle = null;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function normalizedText(el) {
    if (!el) return '';
    const raw = el.innerText !== undefined ? el.innerText : el.textContent;
    return String(raw || '').replace(/\s+/g, ' ').trim();
  }

  function fnv1aHex(str) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
  }

  function isSlateTitle(t) {
    return typeof t === 'string' && (t.startsWith('__SLATE_EVT__:') || t.startsWith('__SLATE_HASH__:'));
  }

  function flushEvtQueue() {
    evtFlushTimer = null;
    if (evtQueue.length === 0) return;
    const payload = evtQueue.shift();
    if (!isSlateTitle(document.title)) savedDocTitle = document.title;
    try {
      document.title = payload;
    } catch {}
    evtFlushTimer = setTimeout(() => {
      if (evtQueue.length > 0) {
        flushEvtQueue();
      } else {
        evtFlushTimer = null;
        if (savedDocTitle !== null && isSlateTitle(document.title)) {
          try { document.title = savedDocTitle; } catch {}
        }
      }
    }, 45);
  }

  function sendTitleMessage(prefix, raw) {
    evtQueue.push(prefix + raw);
    if (evtFlushTimer === null) flushEvtQueue();
  }

  function sendReplayEvent(evt) {
    try {
      sendTitleMessage('__SLATE_EVT__:', JSON.stringify(evt));
    } catch {}
  }

  function readCheckpoint() {
    try {
      const raw = sessionStorage.getItem(CKPT_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function writeCheckpoint(runId, stepIndex, tried) {
    try {
      sessionStorage.setItem(CKPT_KEY, JSON.stringify({ runId, stepIndex, triedStartUrl: Boolean(tried) }));
    } catch {}
  }

  function clearCheckpoint() {
    try { sessionStorage.removeItem(CKPT_KEY); } catch {}
  }

  function showPill(text) {
    const root = document.documentElement;
    if (!root) return;
    let el = document.getElementById(PILL_ID);
    if (!el) {
      el = document.createElement('div');
      el.id = PILL_ID;
      el.style.cssText = [
        'position:fixed',
        'top:10px',
        'right:10px',
        'z-index:2147483647',
        'pointer-events:none',
        'padding:4px 10px',
        'border-radius:999px',
        'background:rgba(15,17,23,0.9)',
        'border:1px solid rgba(255,255,255,0.14)',
        'color:#e2e8f0',
        'font-family:"Segoe UI",Inter,sans-serif',
        'font-size:11.5px',
        'font-weight:500',
        'backdrop-filter:blur(8px)',
        'box-shadow:0 4px 16px rgba(0,0,0,0.35)'
      ].join(';');
      root.appendChild(el);
    }
    el.textContent = text;
  }

  function removePill() {
    document.getElementById(PILL_ID)?.remove();
  }

  function safeQuery(selector) {
    if (!selector) return null;
    try { return document.querySelector(selector); } catch { return null; }
  }

  function safeQueryAll(selector) {
    if (!selector) return [];
    try { return Array.from(document.querySelectorAll(selector)); } catch { return []; }
  }

  function escCssAttr(val) {
    return String(val || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, ' ');
  }

  function byIdSafe(id) {
    if (!id) return null;
    try {
      const el = document.getElementById(id);
      if (el) return el;
      if (typeof CSS !== 'undefined' && CSS.escape) return document.querySelector('#' + CSS.escape(id));
    } catch {}
    return null;
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.id === PILL_ID) return false;
    const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (style) {
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
        return false;
      }
      if (el.offsetParent === null && style.position !== 'fixed' && style.position !== 'sticky' && el !== document.body) {
        return false;
      }
    } else if (el.offsetParent === null && el !== document.body) {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function isControlUsable(el, writable) {
    if (!el || el.disabled) return false;
    if (writable && el.readOnly) return false;
    return isElementVisible(el);
  }

  function isValidTargetArea(el) {
    if (!el || !el.isConnected || !isElementVisible(el)) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 20 || r.height <= 20) return false;
    const txt = normalizedText(el);
    if (txt.length > 0) return true;
    return Boolean(el.querySelector && el.querySelector('img, canvas, svg, video, table tr, iframe'));
  }

  function pickLeafByText(root, targetText, opts) {
    if (!root || !targetText) return null;
    const ci = Boolean(opts && opts.ci);
    const partial = Boolean(opts && opts.partial);
    const preferTag = opts && opts.tag ? String(opts.tag).toUpperCase() : '';
    const preferRole = opts && opts.role ? String(opts.role).toLowerCase() : '';
    const needle = (ci ? targetText.toLowerCase() : targetText).replace(/\s+/g, ' ').trim();
    if (!needle) return null;

    const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'PATH', 'HEAD', 'META', 'LINK']);
    const all = root.querySelectorAll('*');
    const matches = [];
    for (let i = 0; i < all.length; i++) {
      const c = all[i];
      if (skipTags.has(c.tagName) || c.id === PILL_ID || c.disabled) continue;
      if (!isElementVisible(c)) continue;
      const txt = normalizedText(c);
      if (!txt) continue;
      const cmp = ci ? txt.toLowerCase() : txt;
      const hit = partial
        ? (cmp.includes(needle) && txt.length <= Math.max(needle.length * 2.2, needle.length + 28))
        : (cmp === needle);
      if (hit) matches.push(c);
    }
    if (matches.length === 0) return null;
    const leaves = matches.filter((c) => !matches.some((other) => other !== c && c.contains(other)));
    const pool = leaves.length > 0 ? leaves : matches;
    if (preferRole) {
      const byRole = pool.find((c) => (c.getAttribute('role') || '').toLowerCase() === preferRole);
      if (byRole) return byRole;
    }
    if (preferTag) {
      const byTag = pool.find((c) => c.tagName === preferTag);
      if (byTag) return byTag;
    }
    return pool[pool.length - 1];
  }

  function findByLabelText(labelText, writable) {
    if (!labelText) return null;
    const needle = labelText.toLowerCase().trim();
    const labels = Array.from(document.querySelectorAll('label'));
    for (const lbl of labels) {
      const t = normalizedText(lbl).toLowerCase();
      if (!t || (t !== needle && !t.includes(needle))) continue;
      if (lbl.control && isControlUsable(lbl.control, writable)) return lbl.control;
      const forId = lbl.getAttribute('for');
      if (forId) {
        const el = byIdSafe(forId);
        if (el && isControlUsable(el, writable)) return el;
      }
      const inside = lbl.querySelector('input, textarea, select');
      if (inside && isControlUsable(inside, writable)) return inside;
    }
    return null;
  }

  function findFormControl(step) {
    const loc = step.locators || {};
    const writable = step.kind === 'fill';
    const wantTag = step.kind === 'select' ? 'SELECT' : null;
    const check = (el) => el && (!wantTag || el.tagName === wantTag) && isControlUsable(el, writable);

    const id = loc.id || step.fieldId;
    if (id) {
      const el = byIdSafe(id);
      if (check(el)) return el;
    }
    if (loc.dataTestId) {
      for (const attr of ['data-testid', 'data-test', 'data-qa', 'data-cy']) {
        const el = safeQueryAll('[' + attr + '="' + escCssAttr(loc.dataTestId) + '"]').find(check);
        if (el) return el;
      }
    }
    const name = loc.name || step.fieldName;
    if (name) {
      const el = safeQueryAll('[name="' + escCssAttr(name) + '"]').find(check);
      if (el) return el;
    }
    if (loc.ariaLabel) {
      const el = safeQueryAll('[aria-label="' + escCssAttr(loc.ariaLabel) + '"]').find(check);
      if (el) return el;
    }
    const ph = loc.placeholder || step.placeholder;
    if (ph) {
      const controls = safeQueryAll('input, textarea, select').filter(check);
      const exact = controls.find((c) => (c.placeholder || '').trim() === ph);
      if (exact) return exact;
      const lower = ph.toLowerCase();
      const ci = controls.find((c) => (c.placeholder || '').trim().toLowerCase() === lower);
      if (ci) return ci;
    }
    if (loc.labelText) {
      const el = findByLabelText(loc.labelText, writable);
      if (check(el)) return el;
    }
    const css = loc.css || step.selector;
    if (css) {
      const el = safeQueryAll(css).find(check);
      if (el) return el;
    }
    return null;
  }

  function findClickElement(step) {
    const loc = step.locators || {};
    const targetText = String(loc.text || step.text || '').replace(/\s+/g, ' ').trim();
    const css = loc.css || step.selector || '';
    const dropdownRoots = safeQueryAll('[role="listbox"], .ui-autocomplete, .select2-results, .tt-menu, [class*="autocompl" i], [class*="suggest" i], [class*="dropdown" i]').filter(isElementVisible);

    if (step.preferText && targetText) {
      for (const root of dropdownRoots) {
        const hit = pickLeafByText(root, targetText, { ci: false, tag: loc.tag, role: loc.role })
          || pickLeafByText(root, targetText, { ci: true, tag: loc.tag, role: loc.role })
          || pickLeafByText(root, targetText, { ci: true, partial: true, tag: loc.tag, role: loc.role });
        if (hit) return hit;
      }
      const body = document.body || document.documentElement;
      const exact = pickLeafByText(body, targetText, { ci: false, tag: loc.tag, role: loc.role });
      if (exact) return exact;
      const ci = pickLeafByText(body, targetText, { ci: true, tag: loc.tag, role: loc.role });
      if (ci) return ci;
      const partialOpt = safeQueryAll('[role="option"], [role="menuitem"], li').filter((el) => {
        if (!isElementVisible(el)) return false;
        const t = normalizedText(el).toLowerCase();
        const n = targetText.toLowerCase();
        return t.includes(n) && t.length <= Math.max(n.length * 2.2, n.length + 28);
      });
      if (partialOpt.length > 0) return partialOpt[0];
      if (css) {
        const el = safeQueryAll(css).find((c) => isElementVisible(c) && !c.disabled);
        if (el) return el;
      }
      return null;
    }

    if (loc.id) {
      const el = byIdSafe(loc.id);
      if (el && isElementVisible(el) && !el.disabled) return el;
    }
    if (loc.dataTestId) {
      for (const attr of ['data-testid', 'data-test', 'data-qa', 'data-cy']) {
        const el = safeQueryAll('[' + attr + '="' + escCssAttr(loc.dataTestId) + '"]').find((c) => isElementVisible(c) && !c.disabled);
        if (el) return el;
      }
    }
    if (loc.ariaLabel) {
      const el = safeQueryAll('[aria-label="' + escCssAttr(loc.ariaLabel) + '"]').find((c) => isElementVisible(c) && !c.disabled);
      if (el) return el;
    }
    if (css) {
      const candidates = safeQueryAll(css).filter((c) => isElementVisible(c) && !c.disabled);
      if (candidates.length > 0) {
        if (!targetText) return candidates[0];
        const matching = candidates.find((c) => normalizedText(c).toLowerCase() === targetText.toLowerCase());
        if (matching) return matching;
      }
    }
    if (targetText) {
      const body = document.body || document.documentElement;
      const hit = pickLeafByText(body, targetText, { ci: false, tag: loc.tag, role: loc.role })
        || pickLeafByText(body, targetText, { ci: true, tag: loc.tag, role: loc.role });
      if (hit) return hit;
    }
    if (css) {
      return safeQueryAll(css).find((c) => isElementVisible(c) && !c.disabled) || null;
    }
    return null;
  }

  function findStepElement(step) {
    if (!step || !step.kind) return null;
    if (step.kind === 'fill' || step.kind === 'input' || step.kind === 'select') {
      return findFormControl({ ...step, kind: step.kind === 'input' ? 'fill' : step.kind });
    }
    return findClickElement(step);
  }

  function findValidTarget(targetLocators) {
    if (!targetLocators) return null;
    if (targetLocators.id) {
      const el = byIdSafe(targetLocators.id);
      if (isValidTargetArea(el)) return el;
    }
    if (targetLocators.dataTestId) {
      for (const attr of ['data-testid', 'data-test', 'data-qa', 'data-cy']) {
        const el = safeQueryAll('[' + attr + '="' + escCssAttr(targetLocators.dataTestId) + '"]').find(isValidTargetArea);
        if (el) return el;
      }
    }
    if (targetLocators.ariaLabel) {
      const el = safeQueryAll('[aria-label="' + escCssAttr(targetLocators.ariaLabel) + '"]').find(isValidTargetArea);
      if (el) return el;
    }
    if (targetLocators.css) {
      const el = safeQueryAll(targetLocators.css).find(isValidTargetArea);
      if (el) return el;
    }
    if (targetLocators.heading) {
      const needle = targetLocators.heading.toLowerCase();
      const tag = targetLocators.tag || 'section, article, table, div';
      const headings = safeQueryAll('h1, h2, h3, h4, caption, legend');
      for (const h of headings) {
        if (!normalizedText(h).toLowerCase().includes(needle)) continue;
        const wrap = h.closest(tag) || h.parentElement;
        if (isValidTargetArea(wrap)) return wrap;
      }
    }
    return null;
  }

  function describeStep(step) {
    const loc = step.locators || {};
    return loc.text || step.text || loc.labelText || loc.placeholder || loc.name || loc.id || loc.css || step.selector || step.kind;
  }

  function waitForCondition(checkFn, timeoutMs, runId) {
    return new Promise((resolve) => {
      const immediate = checkFn();
      if (immediate) return resolve(immediate);
      if (runId !== activeRunId || clipPaused) return resolve(null);

      let done = false;
      let observer = null;
      let interval = null;
      let timer = null;

      const finish = (val) => {
        if (done) return;
        done = true;
        if (observer) observer.disconnect();
        if (interval !== null) clearInterval(interval);
        if (timer !== null) clearTimeout(timer);
        resolve(val);
      };

      const check = () => {
        if (runId !== activeRunId || clipPaused) return finish(null);
        const res = checkFn();
        if (res) finish(res);
      };

      if (typeof MutationObserver === 'function' && document.documentElement) {
        observer = new MutationObserver(check);
        observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      }
      interval = setInterval(check, 150);
      timer = setTimeout(() => finish(null), timeoutMs);
    });
  }

  function waitForDomReady() {
    if (document.readyState !== 'loading') return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      document.addEventListener('DOMContentLoaded', fin, { once: true });
      setTimeout(fin, 4000);
    });
  }

  function setNativeValue(el, value) {
    const proto =
      el.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement?.prototype
        : el.tagName === 'SELECT'
          ? window.HTMLSelectElement?.prototype
          : window.HTMLInputElement?.prototype;
    const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
    if (setter) setter.call(el, value);
    else el.value = value;
  }

  function dispatchFill(el, value) {
    try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch {}
    try { el.focus(); } catch {}
    const strVal = String(value ?? '');

    setNativeValue(el, '');
    try {
      el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'deleteContentBackward', data: null }));
    } catch {
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }

    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }));
    setNativeValue(el, strVal);
    try {
      el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: strVal }));
    } catch {
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    el.dispatchEvent(new KeyboardEvent('keyup', { key: strVal.slice(-1) || 'Unidentified', bubbles: true, cancelable: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    // Intentionally do NOT press Enter or blur el so AJAX autocomplete stays open!
  }

  function dispatchSelect(el, value, label) {
    try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch {}
    try { el.focus(); } catch {}
    const strVal = String(value ?? '');
    let chosen = strVal;
    const opts = Array.from(el.options || []);
    const hasExactValue = opts.some((o) => o.value === strVal);
    if (!hasExactValue && label) {
      const needle = String(label).replace(/\s+/g, ' ').trim().toLowerCase();
      const byLbl = opts.find((o) => String(o.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase() === needle);
      if (byLbl) chosen = byLbl.value;
    }
    setNativeValue(el, chosen);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function dispatchClickSequence(el) {
    try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch {}
    const rect = el.getBoundingClientRect();
    const clientX = Math.round(rect.left + rect.width / 2);
    const clientY = Math.round(rect.top + rect.height / 2);
    const baseOpts = { bubbles: true, cancelable: true, view: window, clientX, clientY, button: 0 };

    try {
      if (typeof PointerEvent === 'function') {
        el.dispatchEvent(new PointerEvent('pointerdown', { ...baseOpts, buttons: 1 }));
      }
      el.dispatchEvent(new MouseEvent('mousedown', { ...baseOpts, buttons: 1 }));
      if (!el.isConnected) return;
      if (typeof PointerEvent === 'function') {
        el.dispatchEvent(new PointerEvent('pointerup', { ...baseOpts, buttons: 0 }));
      }
      el.dispatchEvent(new MouseEvent('mouseup', { ...baseOpts, buttons: 0 }));
      if (el.isConnected) {
        el.dispatchEvent(new MouseEvent('click', { ...baseOpts, buttons: 0 }));
      }
    } catch {
      try { el.click(); } catch {}
    }
  }

  function ensureClipStyle() {
    const parent = document.head || document.documentElement;
    if (!parent || document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      html[data-slate-clip-active="1"] body > *:not([data-slate-clip-ancestor]):not([data-slate-clip-target]):not(#slate-replay-pill),
      html[data-slate-clip-active="1"] body [data-slate-clip-ancestor] > *:not([data-slate-clip-ancestor]):not([data-slate-clip-target]) {
        display: none !important;
      }
      html[data-slate-clip-active="1"],
      html[data-slate-clip-active="1"] body {
        margin: 0 !important;
        padding: 0 !important;
        min-width: 0 !important;
        width: 100% !important;
        height: 100% !important;
        overflow: hidden !important;
      }
      html[data-slate-clip-active="1"] body::before,
      html[data-slate-clip-active="1"] body::after,
      html[data-slate-clip-active="1"] [data-slate-clip-ancestor]::before,
      html[data-slate-clip-active="1"] [data-slate-clip-ancestor]::after {
        display: none !important;
        content: none !important;
      }
      html[data-slate-clip-active="1"] body [data-slate-clip-ancestor] {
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
        height: 100% !important;
        position: static !important;
        transform: none !important;
      }
      html[data-slate-clip-active="1"] [data-slate-clip-target] {
        margin: 0 !important;
        width: 100% !important;
        max-width: 100% !important;
        height: 100% !important;
        overflow: auto !important;
        box-sizing: border-box !important;
      }
    `;
    parent.appendChild(style);
  }

  function clearClipMarks() {
    document.documentElement?.removeAttribute('data-slate-clip-active');
    document.querySelectorAll('[data-slate-clip-target]').forEach((el) => el.removeAttribute('data-slate-clip-target'));
    document.querySelectorAll('[data-slate-clip-ancestor]').forEach((el) => el.removeAttribute('data-slate-clip-ancestor'));
  }

  function stopIsolationObservers() {
    if (isolationObserver) {
      isolationObserver.disconnect();
      isolationObserver = null;
    }
    if (isolationResizeObserver) {
      isolationResizeObserver.disconnect();
      isolationResizeObserver = null;
    }
    if (isolationRebindTimer !== null) {
      clearTimeout(isolationRebindTimer);
      isolationRebindTimer = null;
    }
  }

  function scheduleHashCheck() {
    if (hashTimer !== null) clearTimeout(hashTimer);
    hashTimer = setTimeout(() => {
      hashTimer = null;
      if (!currentTarget || !currentTarget.isConnected || clipPaused) return;
      const text = normalizedText(currentTarget);
      if (!text) return;
      const hash = fnv1aHex(text);
      if (hash && hash !== lastSentHash) {
        lastSentHash = hash;
        sendTitleMessage('__SLATE_HASH__:', hash);
      }
    }, 900);
  }

  function applyNonDestructiveIsolation(target) {
    if (!target || clipPaused || !document.documentElement) return false;
    ensureClipStyle();
    if (target !== currentTarget || !target.hasAttribute('data-slate-clip-target')) {
      document.querySelectorAll('[data-slate-clip-target]').forEach((el) => el.removeAttribute('data-slate-clip-target'));
      document.querySelectorAll('[data-slate-clip-ancestor]').forEach((el) => el.removeAttribute('data-slate-clip-ancestor'));
      currentTarget = target;
      target.setAttribute('data-slate-clip-target', '1');
      let p = target.parentElement;
      while (p) {
        p.setAttribute('data-slate-clip-ancestor', '1');
        if (p === document.documentElement) break;
        p = p.parentElement;
      }
    }
    document.documentElement.setAttribute('data-slate-clip-active', '1');
    scheduleHashCheck();
    return true;
  }

  function startIsolationWatch(initialTarget) {
    stopIsolationObservers();
    applyNonDestructiveIsolation(initialTarget);
    if (typeof MutationObserver === 'function' && document.documentElement) {
      isolationObserver = new MutationObserver(() => {
        if (clipPaused || isolationRebindTimer !== null) return;
        isolationRebindTimer = setTimeout(() => {
          isolationRebindTimer = null;
          if (clipPaused) return;
          if (!currentTarget || !currentTarget.isConnected || !currentTarget.hasAttribute('data-slate-clip-target')) {
            const rebound = findValidTarget(PROFILE?.targetLocators);
            if (rebound) applyNonDestructiveIsolation(rebound);
          } else {
            scheduleHashCheck();
          }
        }, 250);
      });
      isolationObserver.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    }
    if (typeof ResizeObserver === 'function' && initialTarget) {
      try {
        isolationResizeObserver = new ResizeObserver(() => {
          if (clipPaused) return;
          if (currentTarget && (!currentTarget.isConnected || currentTarget.getBoundingClientRect().height <= 20)) {
            const rebound = findValidTarget(PROFILE?.targetLocators);
            if (rebound) applyNonDestructiveIsolation(rebound);
          }
        });
        isolationResizeObserver.observe(initialTarget);
      } catch {}
    }
  }

  function normalizedUrlKey(raw) {
    try {
      const u = new URL(raw, window.location.href);
      return u.origin + u.pathname.replace(/\/+$/, '') + u.search;
    } catch {
      return String(raw || '').split('#')[0].replace(/\/+$/, '');
    }
  }

  async function runScenario(runId, startIndex) {
    if (runningRunId === runId) return;
    runningRunId = runId;
    activeRunId = runId;

    await waitForDomReady();
    if (runId !== activeRunId || clipPaused) return;

    const actions = Array.isArray(PROFILE?.actions) ? PROFILE.actions : [];
    const targetLoc = PROFILE?.targetLocators || null;

    if (!targetLoc && actions.length === 0) {
      removePill();
      return;
    }

    // Step 0: "Already on target" check before running any steps.
    if (startIndex === 0 && targetLoc) {
      showPill(TXT_CHECKING);
      sendReplayEvent({ runId, phase: 'checkingTarget', stepIndex: 0 });
      const existing = await waitForCondition(() => findValidTarget(targetLoc), 1300, runId);
      if (runId !== activeRunId || clipPaused) return;
      if (existing) {
        clearCheckpoint();
        removePill();
        sendReplayEvent({
          runId,
          phase: 'isolated',
          stepIndex: actions.length,
          traceEntry: { step: 0, status: 'skip', detail: 'Target already visible' }
        });
        startIsolationWatch(existing);
        return;
      }
    }

    // Jump to startUrl once if this is a fresh run on a different page.
    if (startIndex === 0 && actions.length > 0 && !triedStartUrl && PROFILE?.startUrl) {
      const startKey = normalizedUrlKey(PROFILE.startUrl);
      const hereKey = normalizedUrlKey(window.location.href);
      if (startKey && hereKey && startKey !== hereKey) {
        const firstElNow = findStepElement(actions[0]);
        if (!firstElNow) {
          triedStartUrl = true;
          writeCheckpoint(runId, 0, true);
          showPill(TXT_NAV_START);
          sendReplayEvent({
            runId,
            phase: 'navigatingStart',
            stepIndex: 0,
            triedStartUrl: true,
            traceEntry: { step: 0, status: 'nav', detail: PROFILE.startUrl }
          });
          window.location.href = PROFILE.startUrl;
          return;
        }
      }
    }

    // Execute remaining steps sequentially.
    const total = actions.length;
    for (let i = startIndex; i < total; i++) {
      if (runId !== activeRunId || clipPaused) return;
      const step = actions[i];
      if (!step || !step.kind) continue;

      const label = (step.kind === 'fill' || step.kind === 'input')
        ? TXT_FILL
        : step.kind === 'select'
          ? TXT_SELECT
          : TXT_CLICK;
      showPill(TXT_STEP + ' ' + (i + 1) + '/' + total + ' — ' + label);
      sendReplayEvent({ runId, phase: 'running', stepIndex: i });

      const timeoutMs = step.optional ? 2000 : 10000;
      const el = await waitForCondition(() => findStepElement(step), timeoutMs, runId);
      if (runId !== activeRunId || clipPaused) return;

      if (!el) {
        if (step.optional) {
          writeCheckpoint(runId, i + 1, triedStartUrl);
          sendReplayEvent({
            runId,
            stepIndex: i + 1,
            traceEntry: { step: i + 1, status: 'skip', detail: 'optional: ' + describeStep(step) }
          });
          continue;
        }
        const reason = 'Step ' + (i + 1) + ' not found: ' + describeStep(step);
        removePill();
        clearCheckpoint();
        sendReplayEvent({
          runId,
          phase: 'failed',
          stepIndex: i,
          lastError: reason,
          traceEntry: { step: i + 1, status: 'fail', detail: reason }
        });
        return;
      }

      if (step.kind === 'fill' || step.kind === 'input') {
        const expected = String(step.value ?? '');
        dispatchFill(el, expected);
        await sleep(250);
        if (runId !== activeRunId || clipPaused) return;
        if (expected && !String(el.value ?? '').includes(expected)) {
          const retryEl = findStepElement(step) || el;
          dispatchFill(retryEl, expected);
          await sleep(250);
        }
        writeCheckpoint(runId, i + 1, triedStartUrl);
        sendReplayEvent({
          runId,
          stepIndex: i + 1,
          traceEntry: { step: i + 1, status: 'ok', detail: 'fill: ' + describeStep(step) }
        });
      } else if (step.kind === 'select') {
        dispatchSelect(el, step.value, step.label);
        await sleep(300);
        writeCheckpoint(runId, i + 1, triedStartUrl);
        sendReplayEvent({
          runId,
          stepIndex: i + 1,
          traceEntry: { step: i + 1, status: 'ok', detail: 'select: ' + (step.label || step.value || '') }
        });
      } else {
        // Persist checkpoint synchronously BEFORE click in case it triggers navigation.
        writeCheckpoint(runId, i + 1, triedStartUrl);
        sendReplayEvent({
          runId,
          stepIndex: i + 1,
          traceEntry: { step: i + 1, status: 'ok', detail: 'click: ' + describeStep(step) }
        });
        dispatchClickSequence(el);
        await sleep(350);
      }
    }

    if (runId !== activeRunId || clipPaused) return;
    if (!targetLoc) {
      clearCheckpoint();
      removePill();
      return;
    }

    showPill(TXT_WAITING);
    sendReplayEvent({ runId, phase: 'waitingTarget', stepIndex: total });
    const targetEl = await waitForCondition(() => findValidTarget(targetLoc), 10000, runId);
    if (runId !== activeRunId || clipPaused) return;

    removePill();
    clearCheckpoint();

    if (!targetEl) {
      const reason = 'Target area not found or empty';
      sendReplayEvent({
        runId,
        phase: 'failed',
        stepIndex: total,
        lastError: reason,
        traceEntry: { step: total + 1, status: 'fail', detail: reason }
      });
      return;
    }

    sendReplayEvent({
      runId,
      phase: 'isolated',
      stepIndex: total,
      lastError: '',
      traceEntry: { step: total + 1, status: 'ok', detail: 'Isolated target area' }
    });
    startIsolationWatch(targetEl);
  }

  window.__slateReplayBootstrap = (boot) => {
    if (!boot || typeof boot !== 'object') return;
    if (boot.profile) PROFILE = boot.profile;
    const bootRunId = Number(boot.runId) || 1;
    clipPaused = Boolean(boot.clipPaused);
    triedStartUrl = Boolean(boot.triedStartUrl);

    if (clipPaused) {
      activeRunId = bootRunId;
      runningRunId = 0;
      removePill();
      stopIsolationObservers();
      clearClipMarks();
      return;
    }

    if (boot.phase === 'failed') {
      activeRunId = bootRunId;
      runningRunId = 0;
      removePill();
      return;
    }

    const ckpt = readCheckpoint();
    let stepIndex = Number(boot.stepIndex) || 0;
    if (ckpt && Number(ckpt.runId) === bootRunId) {
      stepIndex = Math.max(stepIndex, Number(ckpt.stepIndex) || 0);
      triedStartUrl = triedStartUrl || Boolean(ckpt.triedStartUrl);
    }

    if (runningRunId === bootRunId && boot.phase !== 'isolated') return;
    runScenario(bootRunId, stepIndex);
  };

  window.__slatePauseClip = () => {
    clipPaused = true;
    runningRunId = 0;
    removePill();
    stopIsolationObservers();
    clearClipMarks();
  };

  window.__slatePinSectorNow = (runId) => {
    const nextRun = Number(runId) || (activeRunId + 1);
    activeRunId = nextRun;
    runningRunId = 0;
    clipPaused = false;
    clearCheckpoint();
    const targetEl = findValidTarget(PROFILE?.targetLocators);
    if (!targetEl) {
      removePill();
      sendReplayEvent({
        runId: nextRun,
        phase: 'failed',
        lastError: 'Target area is not visible on this page',
        traceEntry: { step: 0, status: 'fail', detail: 'Manual pin: target not visible' }
      });
      return false;
    }
    removePill();
    sendReplayEvent({
      runId: nextRun,
      phase: 'isolated',
      lastError: '',
      traceEntry: { step: 0, status: 'ok', detail: 'Manual pin succeeded' }
    });
    startIsolationWatch(targetEl);
    return true;
  };
})();
"#;

fn build_clip_and_replay_script(
    profile: &ClipProfile,
    lang: &str,
) -> Result<String, String> {
    let profile_json = serde_json::to_string(profile).map_err(|e| e.to_string())?;
    let (
        txt_checking,
        txt_nav_start,
        txt_fill,
        txt_select,
        txt_click,
        txt_step,
        txt_waiting,
    ) = replay_overlay_strings(lang);
    let q = |s: &str| serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string());

    Ok(CLIP_REPLAY_SCRIPT_TEMPLATE
        .replace("__PROFILE_JSON__", &profile_json)
        .replace("__TXT_CHECKING__", &q(txt_checking))
        .replace("__TXT_NAV_START__", &q(txt_nav_start))
        .replace("__TXT_FILL__", &q(txt_fill))
        .replace("__TXT_SELECT__", &q(txt_select))
        .replace("__TXT_CLICK__", &q(txt_click))
        .replace("__TXT_STEP__", &q(txt_step))
        .replace("__TXT_WAITING__", &q(txt_waiting)))
}

fn build_panel_init_script(
    clip_profile: Option<&ClipProfile>,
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

    if let Some(profile) = clip_profile {
        parts.push(build_clip_and_replay_script(profile, lang)?);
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

fn eval_replay_bootstrap(wv: &tauri::Webview, entry: &PanelEntry) {
    if entry.is_ai {
        return;
    }
    let Some(ref profile) = entry.parsed_profile else {
        return;
    };
    let payload = ReplayBootstrapPayload {
        run_id: entry.replay.run_id,
        step_index: entry.replay.step_index,
        phase: entry.replay.phase,
        tried_start_url: entry.replay.tried_start_url,
        clip_paused: entry.replay.clip_paused,
        profile,
    };
    if let Ok(json) = serde_json::to_string(&payload) {
        let js = format!(
            "if (typeof window.__slateReplayBootstrap === 'function') {{ window.__slateReplayBootstrap({json}); }}"
        );
        let _ = wv.eval(js);
    }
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
    clip_profile: Option<String>,
    parsed_profile: Option<ClipProfile>,
    site_theme: String,
    adblock: bool,
    locked: bool,
    zoom: f64,
    is_ai: bool,
    bounds: PanelBounds,
) -> Result<(), String> {
    let parsed_url = parse_panel_url(&url)?;
    let lang = crate::settings::app_effective_language(app);
    let replay = PanelReplayState::new_for_profile(parsed_profile.as_ref());
    // Start viewport clip at (0, 0) so reloads never inherit a stale crop offset.
    let init_script = build_panel_init_script(
        parsed_profile.as_ref(),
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
                    eval_replay_bootstrap(&wv, &entry);
                }
            }
        })
        .on_document_title_changed(move |_wv, title| {
            if let Some(raw_evt) = title.strip_prefix(EVT_TITLE_PREFIX) {
                let Ok(evt) = serde_json::from_str::<ReplayBridgeEvent>(raw_evt) else {
                    return;
                };
                let maybe_payload = app_title.try_state::<WebPanelState>().and_then(|st| {
                    let mut entries = st.lock_entries().ok()?;
                    let entry = entries.get_mut(&id_title)?;
                    if entry.replay.apply_bridge_event(&evt) {
                        Some(replay_payload_for(&id_title, &entry.replay))
                    } else {
                        None
                    }
                });
                if let Some(payload) = maybe_payload {
                    let _ = app_title.emit_to("main", "slate:webpanel-replay-state", payload);
                }
                return;
            }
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
        clip_profile,
        parsed_profile,
        replay: replay.clone(),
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
    if entry.parsed_profile.is_some() {
        emit_replay_state(app, &id, &replay);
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
    clip_profile: Option<String>,
    parsed_profile: Option<ClipProfile>,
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
            || e.clip_profile != clip_profile
            || e.adblock != adblock
            || e.is_ai != is_ai
    });

    if needs_recreate {
        {
            let mut entries = state.lock_entries()?;
            entries.remove(&id);
        }
        crate::power_mem::forget_child_panel(&id);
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
            clip_profile,
            parsed_profile,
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

    // Preserve active replay state across resize/reposition/theme/lock updates.
    let mut replay = prev
        .as_ref()
        .map(|e| e.replay.clone())
        .unwrap_or_else(|| PanelReplayState::new_for_profile(parsed_profile.as_ref()));
    let mut should_emit_replay = false;
    if url_changed && parsed_profile.is_some() {
        let total = parsed_profile.as_ref().map(|p| p.actions.len()).unwrap_or(0);
        replay.start_new_run(total);
        should_emit_replay = true;
    }

    {
        let mut entries = state.lock_entries()?;
        entries.insert(
            id.clone(),
            PanelEntry {
                url,
                clip_selector,
                clip_actions,
                clip_profile,
                parsed_profile,
                replay: replay.clone(),
                site_theme: site_theme.clone(),
                adblock,
                locked,
                zoom,
                is_ai,
                bounds,
            },
        );
    }
    if should_emit_replay {
        emit_replay_state(app, &id, &replay);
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
    crate::power_mem::ensure_child_panel_normal(wv);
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
    clip_profile: Option<String>,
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
        || crate::power_mem::is_main_cloaked()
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
    let (clip_selector, clip_actions, clip_profile, parsed_profile, resolved_theme, adblock, locked) =
        if is_ai {
            (None, None, None, None, "auto".to_string(), false, false)
        } else {
            let clip_selector = normalize_selector(clip_selector);
            let clip_actions = normalize_actions_json(clip_actions);
            let clip_profile_raw = normalize_selector(clip_profile);
            let parsed_profile = parse_clip_profile(
                clip_profile_raw.as_deref(),
                clip_selector.as_deref(),
                clip_actions.as_deref(),
                Some(&url),
            );
            let canonical_profile = parsed_profile
                .as_ref()
                .and_then(|p| serde_json::to_string(p).ok());
            let is_clip = parsed_profile.is_some() || adblock == Some(true);
            (
                clip_selector,
                clip_actions,
                canonical_profile,
                parsed_profile,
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
            clip_profile,
            parsed_profile,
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
        clip_profile,
        parsed_profile,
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
            if crate::power_mem::is_main_cloaked() {
                return Ok(());
            }
            let saved_bounds = state
                .lock_entries()
                .ok()
                .and_then(|entries| entries.get(&id).map(|e| e.bounds));
            disable_webview_dwm_shadow(&wv);
            crate::power_mem::ensure_child_panel_normal(&wv);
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
    let maybe_replay = {
        let mut entries = state.lock_entries()?;
        entries.get_mut(&id).and_then(|entry| {
            let total = entry.parsed_profile.as_ref()?.actions.len();
            entry.replay.start_new_run(total);
            Some((entry.replay.clone(), entry.url.clone()))
        })
    };
    if let Some((replay, _)) = &maybe_replay {
        emit_replay_state(&app, &id, replay);
    }

    if let Some(wv) = app.get_webview(&id) {
        if wv.reload().is_ok() {
            return Ok(true);
        }
        let maybe_url = maybe_replay.map(|(_, u)| u).or_else(|| {
            state
                .lock_entries()
                .ok()
                .and_then(|entries| entries.get(&id).map(|e| e.url.clone()))
        });
        if let Some(url) = maybe_url {
            let parsed_url = parse_panel_url(&url)?;
            wv.navigate(parsed_url).map_err(|e| e.to_string())?;
            return Ok(true);
        }
    }

    Ok(false)
}

/// Restarts a clipped panel scenario cleanly from its start URL (cancelling any previous run).
#[tauri::command(async)]
pub fn replay_web_panel_sector(
    app: tauri::AppHandle,
    state: tauri::State<'_, WebPanelState>,
    id: String,
) -> Result<bool, String> {
    let maybe_target = {
        let mut entries = state.lock_entries()?;
        entries.get_mut(&id).and_then(|entry| {
            let profile = entry.parsed_profile.as_ref()?;
            let total = profile.actions.len();
            entry.replay.start_new_run(total);
            let nav_url = profile
                .start_url
                .clone()
                .or_else(|| profile.target_url.clone())
                .unwrap_or_else(|| entry.url.clone());
            Some((nav_url, entry.locked, entry.replay.clone()))
        })
    };
    let Some((nav_url, locked, replay)) = maybe_target else {
        return Ok(false);
    };
    emit_replay_state(&app, &id, &replay);
    if let Some(wv) = app.get_webview(&id) {
        let _ = wv.eval(format!(
            "if (typeof window.__slateSetLocked === 'function') {{ window.__slateSetLocked({locked}, true); }}"
        ));
        let parsed = parse_panel_url(&nav_url)?;
        wv.navigate(parsed).map_err(|e| e.to_string())?;
        return Ok(true);
    }
    Ok(false)
}

/// Pauses or resumes sector isolation on the live DOM so the user can interact manually.
#[tauri::command(async)]
pub fn set_web_panel_clip_paused(
    app: tauri::AppHandle,
    state: tauri::State<'_, WebPanelState>,
    id: String,
    paused: bool,
) -> Result<bool, String> {
    let maybe_info = {
        let mut entries = state.lock_entries()?;
        entries.get_mut(&id).map(|entry| {
            entry.replay.set_paused(paused);
            if !paused {
                let total = entry.parsed_profile.as_ref().map(|p| p.actions.len()).unwrap_or(0);
                entry.replay.start_new_run(total);
            }
            (entry.locked, entry.replay.clone())
        })
    };
    let Some((locked, replay)) = maybe_info else {
        return Ok(false);
    };
    emit_replay_state(&app, &id, &replay);
    if let Some(wv) = app.get_webview(&id) {
        if paused {
            let _ = wv.eval(
                "if (typeof window.__slateSetLocked === 'function') { window.__slateSetLocked(false, false); } if (typeof window.__slatePauseClip === 'function') { window.__slatePauseClip(); }",
            );
        } else {
            let run_id = replay.run_id;
            let _ = wv.eval(format!(
                "if (typeof window.__slateSetLocked === 'function') {{ window.__slateSetLocked({locked}, true); }} if (typeof window.__slatePinSectorNow === 'function') {{ window.__slatePinSectorNow({run_id}); }}"
            ));
        }
        return Ok(true);
    }
    Ok(false)
}

/// Re-pins the saved target area directly on the current live page without reloading.
#[tauri::command(async)]
pub fn pin_web_panel_sector_now(
    app: tauri::AppHandle,
    state: tauri::State<'_, WebPanelState>,
    id: String,
) -> Result<bool, String> {
    set_web_panel_clip_paused(app, state, id, false)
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
    crate::power_mem::forget_child_panel(&id);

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

    let evicted_ids: Vec<String> = {
        let mut entries = state.lock_entries()?;
        let evicted: Vec<String> = entries
            .keys()
            .filter(|id| !keep.contains(id.as_str()))
            .cloned()
            .collect();
        entries.retain(|id, _| keep.contains(id.as_str()));
        evicted
    };
    for id in evicted_ids {
        crate::power_mem::forget_child_panel(&id);
    }

    let mut closed = 0usize;
    for wv in to_close {
        crate::power_mem::forget_child_panel(wv.label());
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
        PanelReplayState, ReplayBridgeEvent, ReplayPhase, ReplayTraceEntry,
        build_panel_init_script, is_auth_or_trusted_popup_url, normalize_panel_url,
        sanitize_panel_bounds,
    };
    use crate::web_clipper::parse_clip_profile;

    #[test]
    fn escapes_clip_selector_in_init_script() {
        let sel = r#"div#app > table.schedule[data-name="dtek's"]:nth-of-type(2)"#;
        let actions = r##"[{"kind":"input","selector":"#street","value":"Main St"}]"##;
        let profile = parse_clip_profile(None, Some(sel), Some(actions), Some("https://example.com/")).unwrap();
        let script = build_panel_init_script(Some(&profile), "dark", true, true, 400.0, 40.0, false, "ru").unwrap();
        assert!(script.contains("__slateBlockF11Installed"));
        assert!(script.contains("slate-adblock-style"));
        assert!(script.contains("__slateSetTheme"));
        assert!(script.contains("__slateSetDarkMode"));
        assert!(script.contains("__slateSetLocked"));
        assert!(script.contains("__slateSyncViewport"));
        assert!(script.contains("__slateReplayBootstrap"));
        assert!(script.contains("__slatePauseClip"));
        assert!(script.contains("__slatePinSectorNow"));
        assert!(script.contains("data-slate-clip-active"));
        assert!(script.contains("__SLATE_EVT__:"));
        assert!(script.contains("__SLATE_HASH__:"));
        assert!(script.contains(r#"\"dtek's\""#));
        assert!(script.contains("Проверка области..."));
        assert!(script.contains("Шаг"));
        assert!(!script.contains("__PROFILE_JSON__"));
        assert!(!script.contains("location.reload()"));

        let en_script = build_panel_init_script(Some(&profile), "auto", false, false, 400.0, 0.0, false, "en").unwrap();
        assert!(en_script.contains("Checking area..."));
        assert!(en_script.contains("Step"));

        let uk_script = build_panel_init_script(Some(&profile), "light", false, false, 400.0, 0.0, false, "uk").unwrap();
        assert!(uk_script.contains("Перевірка області..."));
        assert!(uk_script.contains("Крок"));

        let non_clip_script = build_panel_init_script(None, "auto", false, false, 400.0, 0.0, false, "en").unwrap();
        assert!(!non_clip_script.contains("slate-adblock-style"));
        assert!(!non_clip_script.contains("__slateClipInstalled"));
        assert!(!non_clip_script.contains("slate-clip-style"));
        assert!(non_clip_script.contains("__slateSetLocked"));
        assert!(non_clip_script.contains("__slateSyncViewport"));
        assert!(!non_clip_script.contains("lastFullH - window.innerHeight"));

        let ai_script = build_panel_init_script(None, "dark", true, true, 400.0, 0.0, true, "en").unwrap();
        assert!(ai_script.contains("__slateBlockF11Installed"));
        assert!(!ai_script.contains("slate-adblock-style"));
        assert!(!ai_script.contains("__slateSetDarkMode"));
        assert!(!ai_script.contains("__slateSetLocked"));
        assert!(!ai_script.contains("__slateSyncViewport"));
    }

    #[test]
    fn replay_state_machine_tracks_steps_rejects_stale_runs_and_caps_trace() {
        let profile = parse_clip_profile(
            None,
            Some("#table"),
            Some(r##"[{"kind":"fill","selector":"#city","value":"Kyiv"},{"kind":"click","selector":"#go"}]"##),
            None,
        )
        .unwrap();
        let mut st = PanelReplayState::new_for_profile(Some(&profile));
        assert_eq!(st.run_id, 1);
        assert_eq!(st.total_steps, 2);
        assert_eq!(st.phase, ReplayPhase::CheckingTarget);

        // Stale run event is rejected.
        assert!(!st.apply_bridge_event(&ReplayBridgeEvent {
            run_id: 999,
            step_index: Some(2),
            phase: Some(ReplayPhase::Failed),
            tried_start_url: None,
            last_error: Some("bad".to_string()),
            trace_entry: None,
        }));
        assert_eq!(st.step_index, 0);
        assert_eq!(st.phase, ReplayPhase::CheckingTarget);

        // Valid progression survives navigation.
        assert!(st.apply_bridge_event(&ReplayBridgeEvent {
            run_id: 1,
            step_index: Some(1),
            phase: Some(ReplayPhase::Running),
            tried_start_url: Some(true),
            last_error: None,
            trace_entry: Some(ReplayTraceEntry {
                step: 1,
                status: "ok".to_string(),
                detail: "fill #city".to_string(),
            }),
        }));
        assert_eq!(st.step_index, 1);
        assert!(st.tried_start_url);
        assert_eq!(st.trace.len(), 1);

        // Pause / resume and trace cap.
        st.set_paused(true);
        assert!(st.clip_paused);
        assert_eq!(st.phase, ReplayPhase::PausedManual);

        let next_run = st.start_new_run(2);
        assert_eq!(next_run, 2);
        assert_eq!(st.step_index, 0);
        assert!(!st.clip_paused);
        assert!(st.trace.is_empty());

        for i in 0..50u32 {
            st.apply_bridge_event(&ReplayBridgeEvent {
                run_id: next_run,
                step_index: None,
                phase: None,
                tried_start_url: None,
                last_error: None,
                trace_entry: Some(ReplayTraceEntry {
                    step: i,
                    status: "ok".to_string(),
                    detail: format!("entry {i}"),
                }),
            });
        }
        assert_eq!(st.trace.len(), 40);
        assert_eq!(st.trace[0].step, 10);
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
