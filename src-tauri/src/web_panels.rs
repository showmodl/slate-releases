use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};
use tauri::{Emitter, Manager};

pub const CHROME_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

pub fn shared_webview_data_dir(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    let dir = app.path().app_data_dir().ok()?.join("webview_data").join("panels");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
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

#[derive(Clone, Debug, PartialEq)]
pub struct PanelEntry {
    pub url: String,
    pub clip_selector: Option<String>,
    pub clip_actions: Option<String>,
    pub dark_mode: bool,
    pub adblock: bool,
    pub locked: bool,
    pub zoom: f64,
    pub is_ai: bool,
    pub bounds: PanelBounds,
}

/// Tracks the currently loaded URL, clip config, and display options for each child web panel.
#[derive(Default)]
pub struct WebPanelState(pub Mutex<HashMap<String, PanelEntry>>);

impl WebPanelState {
    fn lock_entries(&self) -> Result<MutexGuard<'_, HashMap<String, PanelEntry>>, String> {
        self.0.lock().map_err(|e| e.to_string())
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ClipperHashPayload {
    panel_id: String,
    hash: String,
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

fn parse_panel_url(raw: &str) -> Result<tauri::Url, String> {
    raw.parse::<tauri::Url>().map_err(|e| e.to_string())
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

fn build_dark_mode_script(dark_mode: bool) -> String {
    let default_flag = if dark_mode { "true" } else { "false" };
    format!(
        r#"
(() => {{
  if (window !== window.top || window.__slateDarkModeInstalled) return;
  window.__slateDarkModeInstalled = true;

  const STYLE_ID = 'slate-dark-style';
  const STORAGE_KEY = '__slate_dark_mode__';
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

  let currentEnabled = false;
  try {{
    const stored = sessionStorage.getItem(STORAGE_KEY);
    currentEnabled = stored === '1' ? true : stored === '0' ? false : {default_flag};
  }} catch {{
    currentEnabled = {default_flag};
  }}

  function applyStyle() {{
    const existing = document.getElementById(STYLE_ID);
    if (!currentEnabled) {{
      if (existing) existing.remove();
      return;
    }}
    if (existing) return;
    const parent = document.head || document.documentElement;
    if (!parent) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = DARK_CSS;
    parent.appendChild(style);
  }}

  window.__slateSetDarkMode = (enabled, persist = true) => {{
    currentEnabled = Boolean(enabled);
    if (persist) {{
      try {{
        sessionStorage.setItem(STORAGE_KEY, currentEnabled ? '1' : '0');
      }} catch {{}}
    }}
    applyStyle();
  }};

  if (currentEnabled) {{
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

    const active = lastCropTop > 1 || (lastFullH > 0 && lastFullH - window.innerHeight > 3);
    if (!active) {{
      if (style.textContent !== '') style.textContent = '';
      return;
    }}

    const fullH = Math.round(lastFullH);
    const cropY = Math.round(lastCropTop);
    style.textContent = `
      html:root {{ overflow: hidden !important; }}
      html:root > body {{
        min-height: ${{fullH}}px !important;
        height: ${{fullH}}px !important;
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
    dark_mode: bool,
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

    parts.push(build_dark_mode_script(dark_mode));
    parts.push(build_lock_script(locked));
    parts.push(build_viewport_sync_script(full_height, crop_top));

    if clip_selector.is_some() || clip_actions.is_some() {
        parts.push(build_clip_and_replay_script(clip_selector, clip_actions, lang)?);
    }

    Ok(parts.join("\n"))
}

#[allow(clippy::too_many_arguments)]
fn create_child_panel(
    app: &tauri::AppHandle,
    window: &tauri::Window,
    entries: &mut HashMap<String, PanelEntry>,
    id: String,
    url: String,
    clip_selector: Option<String>,
    clip_actions: Option<String>,
    dark_mode: bool,
    adblock: bool,
    locked: bool,
    zoom: f64,
    is_ai: bool,
    bounds: PanelBounds,
) -> Result<(), String> {
    let parsed_url = parse_panel_url(&url)?;
    let lang = crate::settings::app_effective_language(app);
    let init_script = build_panel_init_script(
        clip_selector.as_deref(),
        clip_actions.as_deref(),
        dark_mode,
        adblock,
        locked,
        bounds.full_height,
        bounds.crop_top,
        is_ai,
        &lang,
    )?;

    let app_title = app.clone();
    let id_title = id.clone();

    // Clean Chrome UA + persistent data directory + DisableAutomationControlled avoid Google OAuth blocks.
    // OAuth/login popups stay Allowed even when adblock is enabled on web-clip panels.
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

    let wv = window
        .add_child(builder, bounds.position(), bounds.size())
        .map_err(|e| e.to_string())?;
    if !is_ai && (zoom - 1.0).abs() > 0.001 {
        let _ = wv.set_zoom(zoom);
    }

    entries.insert(
        id,
        PanelEntry {
            url,
            clip_selector,
            clip_actions,
            dark_mode,
            adblock,
            locked,
            zoom,
            is_ai,
            bounds,
        },
    );
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn update_existing_panel(
    app: &tauri::AppHandle,
    window: &tauri::Window,
    wv: &tauri::Webview,
    entries: &mut HashMap<String, PanelEntry>,
    id: String,
    url: String,
    clip_selector: Option<String>,
    clip_actions: Option<String>,
    dark_mode: bool,
    adblock: bool,
    locked: bool,
    zoom: f64,
    is_ai: bool,
    bounds: PanelBounds,
) -> Result<(), String> {
    let needs_recreate = entries.get(&id).is_some_and(|e| {
        e.clip_selector != clip_selector
            || e.clip_actions != clip_actions
            || e.adblock != adblock
            || e.is_ai != is_ai
    });

    if needs_recreate {
        entries.remove(&id);
        wv.close().map_err(|e| e.to_string())?;
        return create_child_panel(
            app,
            window,
            entries,
            id,
            url,
            clip_selector,
            clip_actions,
            dark_mode,
            adblock,
            locked,
            zoom,
            is_ai,
            bounds,
        );
    }

    let url_changed = entries.get(&id).is_none_or(|current| current.url != url);
    if url_changed {
        let parsed_url = parse_panel_url(&url)?;
        wv.navigate(parsed_url).map_err(|e| e.to_string())?;
    }

    let zoom_changed = entries
        .get(&id)
        .is_some_and(|current| (current.zoom - zoom).abs() > 0.001);

    if !is_ai {
        let dark_changed = entries
            .get(&id)
            .is_some_and(|current| current.dark_mode != dark_mode);
        if dark_changed {
            let js = format!(
                "if (typeof window.__slateSetDarkMode === 'function') {{ window.__slateSetDarkMode({dark_mode}, true); }}"
            );
            let _ = wv.eval(js);
        }

        let lock_changed = entries
            .get(&id)
            .is_some_and(|current| current.locked != locked);
        if lock_changed {
            let js = format!(
                "if (typeof window.__slateSetLocked === 'function') {{ window.__slateSetLocked({locked}, true); }}"
            );
            let _ = wv.eval(js);
        }
    }

    entries.insert(
        id,
        PanelEntry {
            url,
            clip_selector,
            clip_actions,
            dark_mode,
            adblock,
            locked,
            zoom,
            is_ai,
            bounds,
        },
    );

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
/// Runs on Tauri's async threadpool so `Window::add_child` does not deadlock on Windows WebView2.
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
    adblock: Option<bool>,
    locked: Option<bool>,
    full_height: Option<f64>,
    crop_top: Option<f64>,
    zoom: Option<f64>,
) -> Result<(), String> {
    let mut entries = state.lock_entries()?;

    if !visible
        || !(width > 1.0 && height > 1.0)
        || !crate::media_audio::is_main_window_visible()
        || !window.is_visible().unwrap_or(false)
    {
        if let Some(wv) = app.get_webview(&id) {
            wv.hide().map_err(|e| e.to_string())?;
        }
        return Ok(());
    }

    let is_ai = panel_type.as_deref() == Some("ai") || id.starts_with(AI_DRAWER_PREFIX);
    let clean_zoom = if is_ai { 1.0 } else { sanitize_zoom(zoom) };
    let (clip_selector, clip_actions, dark_mode, adblock, locked) = if is_ai {
        (None, None, false, false, false)
    } else {
        let clip_selector = normalize_selector(clip_selector);
        let clip_actions = normalize_actions_json(clip_actions);
        let is_clip = clip_selector.is_some() || clip_actions.is_some() || adblock == Some(true);
        (
            clip_selector,
            clip_actions,
            dark_mode.unwrap_or(is_clip),
            adblock.unwrap_or(is_clip),
            locked.unwrap_or(is_clip),
        )
    };

    let bounds = PanelBounds {
        x,
        y,
        width,
        height,
        full_height: full_height.unwrap_or(height).max(0.0),
        crop_top: crop_top.unwrap_or(0.0).max(0.0),
    };

    if let Some(wv) = app.get_webview(&id) {
        return update_existing_panel(
            &app,
            &window,
            &wv,
            &mut entries,
            id,
            url,
            clip_selector,
            clip_actions,
            dark_mode,
            adblock,
            locked,
            clean_zoom,
            is_ai,
            bounds,
        );
    }

    create_child_panel(
        &app,
        &window,
        &mut entries,
        id,
        url,
        clip_selector,
        clip_actions,
        dark_mode,
        adblock,
        locked,
        clean_zoom,
        is_ai,
        bounds,
    )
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

/// Toggles smart dark mode on an already open child web panel without reloading the page.
#[tauri::command(async)]
pub fn set_web_panel_dark_mode(
    app: tauri::AppHandle,
    state: tauri::State<'_, WebPanelState>,
    id: String,
    dark_mode: bool,
) -> Result<(), String> {
    {
        let mut entries = state.lock_entries()?;
        if let Some(entry) = entries.get_mut(&id) {
            entry.dark_mode = dark_mode;
        }
    }

    if let Some(wv) = app.get_webview(&id) {
        let js = format!(
            "if (typeof window.__slateSetDarkMode === 'function') {{ window.__slateSetDarkMode({dark_mode}, true); }}"
        );
        wv.eval(js).map_err(|e| e.to_string())?;
    }

    Ok(())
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
            wv.show().map_err(|e| e.to_string())?;
            if let Some(bounds) = saved_bounds {
                let _ = wv.set_position(bounds.position());
                let _ = wv.set_size(bounds.size());
            }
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

/// Reloads a child web panel cleanly (preserving current SPA state/cookies while re-running init scripts).
#[tauri::command(async)]
pub fn reload_web_panel(
    app: tauri::AppHandle,
    state: tauri::State<'_, WebPanelState>,
    id: String,
) -> Result<(), String> {
    if let Some(wv) = app.get_webview(&id) {
        if wv.reload().is_ok() {
            return Ok(());
        }
        let maybe_url = {
            let entries = state.lock_entries()?;
            entries.get(&id).map(|e| e.url.clone())
        };
        if let Some(url) = maybe_url {
            let parsed_url = parse_panel_url(&url)?;
            wv.navigate(parsed_url).map_err(|e| e.to_string())?;
        }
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
        let mut entries = state.lock_entries()?;
        entries.remove(&id);
    }

    if let Some(wv) = app.get_webview(&id) {
        wv.close().map_err(|e| e.to_string())?;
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
        if wv.close().is_ok() {
            closed += 1;
        }
    }

    Ok(closed)
}

#[cfg(test)]
mod tests {
    use super::{build_panel_init_script, is_auth_or_trusted_popup_url};

    #[test]
    fn escapes_clip_selector_in_init_script() {
        let sel = r#"div#app > table.schedule[data-name="dtek's"]:nth-of-type(2)"#;
        let actions = r##"[{"kind":"input","selector":"#street","value":"Хрещатик"}]"##;
        let script = build_panel_init_script(Some(sel), Some(actions), true, true, true, 400.0, 40.0, false, "ru").unwrap();
        assert!(script.contains("__slateBlockF11Installed"));
        assert!(script.contains("slate-adblock-style"));
        assert!(script.contains("__slateSetDarkMode"));
        assert!(script.contains("__slateSetLocked"));
        assert!(script.contains("__slateSyncViewport"));
        assert!(script.contains("__slate_replay_retry"));
        assert!(script.contains("slate-replay-overlay"));
        assert!(script.contains("__SLATE_HASH__:"));
        assert!(script.contains(r#"\"dtek's\""#));
        assert!(script.contains("Slate: обновляем данные..."));

        let en_script = build_panel_init_script(Some(sel), Some(actions), false, false, false, 400.0, 0.0, false, "en").unwrap();
        assert!(en_script.contains("Slate: updating data..."));
        assert!(en_script.contains("Slate: step "));

        let uk_script = build_panel_init_script(Some(sel), Some(actions), false, false, false, 400.0, 0.0, false, "uk").unwrap();
        assert!(uk_script.contains("Slate: оновлюємо дані..."));
        assert!(uk_script.contains("Slate: крок "));

        let non_clip_script = build_panel_init_script(None, None, false, false, false, 400.0, 0.0, false, "en").unwrap();
        assert!(!non_clip_script.contains("slate-adblock-style"));
        assert!(!non_clip_script.contains("__slateClipInstalled"));
        assert!(!non_clip_script.contains("slate-clip-style"));
        assert!(non_clip_script.contains("__slateSetLocked"));
        assert!(non_clip_script.contains("__slateSyncViewport"));

        let ai_script = build_panel_init_script(None, None, true, true, true, 400.0, 0.0, true, "en").unwrap();
        assert!(ai_script.contains("__slateBlockF11Installed"));
        assert!(!ai_script.contains("slate-adblock-style"));
        assert!(!ai_script.contains("__slateSetDarkMode"));
        assert!(!ai_script.contains("__slateSetLocked"));
        assert!(!ai_script.contains("__slateSyncViewport"));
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
