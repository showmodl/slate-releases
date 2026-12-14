use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::{Emitter, Manager};

const PICKER_LABEL: &str = "clipper_picker";
const PICKER_HOST: &str = "slate-clip.local";
const MAX_RECORDED_ACTIONS: usize = 20;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipAction {
    pub kind: String,
    pub selector: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ClipperSelectedPayload {
    widget_id: String,
    selector: String,
    url: String,
    actions: Vec<ClipAction>,
}

fn clean_opt_meta(raw: Option<String>, max_chars: usize) -> Option<String> {
    let raw = raw?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let truncated: String = trimmed.chars().take(max_chars).collect();
    if truncated.is_empty() {
        None
    } else {
        Some(truncated)
    }
}

pub fn parse_recorded_actions(raw: Option<&str>) -> Vec<ClipAction> {
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<Vec<ClipAction>>(raw) else {
        return Vec::new();
    };

    let mut list: Vec<ClipAction> = parsed
        .into_iter()
        .filter(|a| {
            matches!(a.kind.as_str(), "input" | "select" | "click")
                && !a.selector.trim().is_empty()
        })
        .map(|mut a| {
            a.selector = a.selector.trim().to_string();
            a.text = clean_opt_meta(a.text.take(), 80);
            a.field_id = clean_opt_meta(a.field_id.take(), 120);
            a.field_name = clean_opt_meta(a.field_name.take(), 120);
            a.placeholder = clean_opt_meta(a.placeholder.take(), 120);
            a
        })
        .collect();

    if list.len() > MAX_RECORDED_ACTIONS {
        list.drain(0..list.len() - MAX_RECORDED_ACTIONS);
    }
    list
}

const PICKER_INIT_SCRIPT: &str = r#"
(() => {
  if (window !== window.top || window.__slatePickerInstalled) return;
  window.__slatePickerInstalled = true;

  let mode = 'pick';
  let currentTarget = null;
  let lastHoverRaw = null;
  let childStack = [];
  let recordedActions = [];
  const lastTrackedValues = new WeakMap();
  let pointerSnapshot = null;
  let bar = null;
  let overlay = null;
  let btnPick = null;
  let btnSite = null;
  let stepsBadge = null;
  let btnResetSteps = null;

  function markUi(el) {
    el.setAttribute('data-slate-picker-ui', '1');
    return el;
  }

  function isPickerUi(el) {
    return !!(el && typeof el.closest === 'function' && el.closest('[data-slate-picker-ui]'));
  }

  function isUniqueMatch(selector, target) {
    try {
      const list = document.querySelectorAll(selector);
      return list.length === 1 && list[0] === target;
    } catch {
      return false;
    }
  }

  function usableId(node) {
    if (!node || !node.id || typeof node.id !== 'string') return null;
    const trimmed = node.id.trim();
    if (!trimmed) return null;
    if (/^(:r[0-9a-z]+:|mui-\d+|ember\d+)$/i.test(trimmed)) return null;
    if (typeof CSS === 'undefined' || typeof CSS.escape !== 'function') return null;
    const idSel = '#' + CSS.escape(trimmed);
    try {
      return document.querySelectorAll(idSel).length === 1 ? idSel : null;
    } catch {
      return null;
    }
  }

  function buildNthChildFallback(target) {
    const parts = [];
    let node = target;
    while (node && node.nodeType === 1) {
      if (node === document.body) {
        parts.unshift('body');
        break;
      }
      if (node === document.documentElement) {
        parts.unshift('html');
        break;
      }
      const parent = node.parentElement;
      if (!parent) break;
      const idx = Array.prototype.indexOf.call(parent.children, node) + 1;
      const tag = node.tagName.toLowerCase();
      parts.unshift(tag + ':nth-child(' + idx + ')');
      node = parent;
    }
    return parts.join(' > ');
  }

  function uniqueNameSelector(target) {
    if (!target || target.nodeType !== 1) return null;
    if (!['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(target.tagName)) return null;
    const rawName = typeof target.name === 'string' ? target.name : (target.getAttribute('name') || '');
    const name = rawName.trim();
    if (!name) return null;
    const escaped = name.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, ' ');
    const baseSel = target.tagName.toLowerCase() + '[name="' + escaped + '"]';
    if (isUniqueMatch(baseSel, target)) return baseSel;

    const form = target.closest('form');
    const formId = form ? usableId(form) : null;
    if (formId) {
      const scoped = formId + ' ' + baseSel;
      if (isUniqueMatch(scoped, target)) return scoped;
    }
    return null;
  }

  function computeSelector(target) {
    if (!target || target.nodeType !== 1) return '';
    if (target === document.body) return 'body';

    const directId = usableId(target);
    if (directId) return directId;

    const directName = uniqueNameSelector(target);
    if (directName) return directName;

    const parts = [];
    let node = target;
    while (node && node.nodeType === 1) {
      const idSel = usableId(node);
      if (idSel) {
        parts.unshift(idSel);
        break;
      }
      if (node === document.body) {
        parts.unshift('body');
        break;
      }
      const parent = node.parentElement;
      if (!parent) {
        parts.unshift(node.tagName.toLowerCase());
        break;
      }
      const tag = node.tagName.toLowerCase();
      let sameTagCount = 0;
      let sameTagIndex = 0;
      const siblings = parent.children;
      for (let i = 0; i < siblings.length; i++) {
        if (siblings[i].tagName === node.tagName) {
          sameTagCount++;
          if (siblings[i] === node) {
            sameTagIndex = sameTagCount;
          }
        }
      }
      parts.unshift(sameTagCount > 1 ? tag + ':nth-of-type(' + sameTagIndex + ')' : tag);
      node = parent;
    }

    const sel = parts.join(' > ');
    if (sel && isUniqueMatch(sel, target)) return sel;

    const fallback = buildNthChildFallback(target);
    return fallback || sel;
  }

  function normalizeText(el) {
    if (!el) return '';
    const raw = el.innerText !== undefined ? el.innerText : el.textContent;
    return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  }

  function isTextInput(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName !== 'INPUT') return false;
    const t = (el.type || 'text').toLowerCase();
    return !['password', 'file', 'button', 'submit', 'reset', 'checkbox', 'radio', 'image', 'hidden'].includes(t);
  }

  function resolveClickElement(raw) {
    if (!raw || raw.nodeType !== 1 || isPickerUi(raw)) return null;
    const interactive = raw.closest('button, a, label, summary, [role="option"], [role="menuitem"], [role="tab"], [role="button"]');
    if (interactive && !isPickerUi(interactive)) return interactive;

    let el = raw;
    const inlineTags = ['STRONG', 'B', 'EM', 'I', 'U', 'SMALL', 'MARK', 'ABBR'];
    while (el && el.parentElement && (!(el instanceof HTMLElement) || inlineTags.includes(el.tagName))) {
      el = el.parentElement;
    }
    if (!el || isPickerUi(el)) return null;

    if (
      el.tagName === 'SPAN' &&
      el.parentElement &&
      ['LI', 'DIV', 'TD'].includes(el.parentElement.tagName) &&
      el.parentElement.children.length <= 3 &&
      normalizeText(el.parentElement).length <= 80
    ) {
      el = el.parentElement;
    }

    if (['HTML', 'BODY', 'SELECT', 'OPTION'].includes(el.tagName)) return null;
    return el;
  }

  function syncStepsUi() {
    if (!stepsBadge || !btnResetSteps) return;
    if (recordedActions.length > 0) {
      stepsBadge.textContent = 'Шагов: ' + recordedActions.length;
      stepsBadge.style.display = '';
      btnResetSteps.style.display = '';
    } else {
      stepsBadge.style.display = 'none';
      btnResetSteps.style.display = 'none';
    }
  }

  function pushAction(step) {
    recordedActions.push(step);
    if (recordedActions.length > 20) {
      recordedActions.shift();
    }
    syncStepsUi();
  }

  function extractFieldMeta(el) {
    if (!el || el.nodeType !== 1) return {};
    const fieldId = typeof el.id === 'string' ? el.id.trim() : '';
    const fieldName = (typeof el.name === 'string' ? el.name : (el.getAttribute('name') || '')).trim();
    const placeholder = (typeof el.placeholder === 'string' ? el.placeholder : (el.getAttribute('placeholder') || '')).trim();
    const meta = {};
    if (fieldId) meta.fieldId = fieldId;
    if (fieldName) meta.fieldName = fieldName;
    if (placeholder) meta.placeholder = placeholder;
    return meta;
  }

  function sameField(last, selector, meta) {
    if (!last) return false;
    if (last.selector === selector) return true;
    if (meta.fieldId && last.fieldId === meta.fieldId) return true;
    if (meta.fieldName && last.fieldName === meta.fieldName) return true;
    return false;
  }

  function recordOrUpdateTextValue(el) {
    if (!isTextInput(el)) return;
    const selector = computeSelector(el);
    if (!selector) return;

    const value = el.value ?? '';
    lastTrackedValues.set(el, value);
    const meta = extractFieldMeta(el);
    const last = recordedActions[recordedActions.length - 1];

    if (last && last.kind === 'input' && sameField(last, selector, meta)) {
      last.value = value;
      Object.assign(last, meta);
      syncStepsUi();
    } else if (last && last.kind === 'click' && sameField(last, selector, meta)) {
      last.kind = 'input';
      last.value = value;
      delete last.text;
      Object.assign(last, meta);
      syncStepsUi();
    } else {
      pushAction({ kind: 'input', selector, value, ...meta });
    }
  }

  function recordOrUpdateSelectValue(el) {
    if (!el || el.tagName !== 'SELECT') return;
    const selector = computeSelector(el);
    if (!selector) return;

    const value = el.value ?? '';
    const meta = extractFieldMeta(el);
    const last = recordedActions[recordedActions.length - 1];

    if (last && last.kind === 'select' && sameField(last, selector, meta)) {
      last.value = value;
      Object.assign(last, meta);
      syncStepsUi();
    } else {
      pushAction({ kind: 'select', selector, value, ...meta });
    }
  }

  function syncActiveInputBeforeAction(clickTarget) {
    const active = document.activeElement;
    if (!active || isPickerUi(active) || !isTextInput(active)) return;
    pointerSnapshot = {
      el: active,
      valueBefore: active.value,
      clickTarget,
      ts: Date.now()
    };
    if (active.value !== '' && lastTrackedValues.get(active) !== active.value) {
      recordOrUpdateTextValue(active);
    }
  }

  function updateOverlay() {
    if (!overlay) return;
    if (mode !== 'pick' || !currentTarget || !currentTarget.isConnected) {
      overlay.style.display = 'none';
      return;
    }
    const r = currentTarget.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) {
      overlay.style.display = 'none';
      return;
    }
    overlay.style.display = 'block';
    overlay.style.left = Math.round(r.left) + 'px';
    overlay.style.top = Math.round(r.top) + 'px';
    overlay.style.width = Math.round(r.width) + 'px';
    overlay.style.height = Math.round(r.height) + 'px';
  }

  function syncModeButtons() {
    if (!btnPick || !btnSite) return;
    const pickActive = mode === 'pick';
    btnPick.style.background = pickActive ? '#6366f1' : 'rgba(255,255,255,0.08)';
    btnPick.style.color = pickActive ? '#ffffff' : '#d1d5db';
    btnSite.style.background = !pickActive ? '#6366f1' : 'rgba(255,255,255,0.08)';
    btnSite.style.color = !pickActive ? '#ffffff' : '#d1d5db';
    updateOverlay();
  }

  function cancelPicker() {
    window.location.href = 'https://slate-clip.local/?cancel=1';
  }

  function ensureUi() {
    const root = document.documentElement;
    if (!root) return;

    if (!overlay) {
      overlay = markUi(document.createElement('div'));
      overlay.style.cssText = [
        'pointer-events: none',
        'position: fixed',
        'border: 2px solid #6366f1',
        'background: rgba(99, 102, 241, 0.16)',
        'border-radius: 6px',
        'box-sizing: border-box',
        'z-index: 2147483646',
        'display: none',
        'margin: 0',
        'padding: 0'
      ].join(';');
    }

    if (!bar) {
      bar = markUi(document.createElement('div'));
      bar.style.cssText = [
        'position: fixed',
        'top: 12px',
        'left: 50%',
        'transform: translateX(-50%)',
        'z-index: 2147483647',
        'display: flex',
        'align-items: center',
        'gap: 8px',
        'padding: 7px 12px',
        'border-radius: 12px',
        'background: rgba(15, 17, 23, 0.94)',
        'border: 1px solid rgba(255, 255, 255, 0.16)',
        'box-shadow: 0 10px 30px rgba(0, 0, 0, 0.55)',
        'font-family: "Segoe UI", Inter, sans-serif',
        'font-size: 12.5px',
        'color: #e5e7eb',
        'backdrop-filter: blur(12px)',
        'user-select: none'
      ].join(';');

      const btnBase = [
        'border: none',
        'border-radius: 8px',
        'padding: 5px 10px',
        'font-size: 12.5px',
        'font-weight: 600',
        'cursor: pointer',
        'font-family: inherit',
        'line-height: 1.2',
        'white-space: nowrap'
      ].join(';');

      btnPick = markUi(document.createElement('button'));
      btnPick.type = 'button';
      btnPick.textContent = '✂ Выбор блока';
      btnPick.style.cssText = btnBase;
      btnPick.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        mode = 'pick';
        syncModeButtons();
      });

      btnSite = markUi(document.createElement('button'));
      btnSite.type = 'button';
      btnSite.textContent = '👆 Режим сайта';
      btnSite.style.cssText = btnBase;
      btnSite.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        mode = 'site';
        syncModeButtons();
      });

      const hint = markUi(document.createElement('span'));
      hint.textContent = '↑ / ↓ — шире / уже';
      hint.style.cssText = 'color: #9ca3af; font-size: 12px; padding: 0 4px; white-space: nowrap;';

      stepsBadge = markUi(document.createElement('span'));
      stepsBadge.style.cssText = [
        'display: none',
        'padding: 3px 8px',
        'border-radius: 999px',
        'background: rgba(99, 102, 241, 0.22)',
        'border: 1px solid rgba(99, 102, 241, 0.45)',
        'color: #c7d2fe',
        'font-size: 11.5px',
        'font-weight: 600',
        'white-space: nowrap'
      ].join(';');

      btnResetSteps = markUi(document.createElement('button'));
      btnResetSteps.type = 'button';
      btnResetSteps.textContent = 'Сбросить шаги';
      btnResetSteps.style.cssText = btnBase + ';display: none; background: rgba(255,255,255,0.08); color: #d1d5db;';
      btnResetSteps.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        recordedActions = [];
        syncStepsUi();
      });

      const btnCancel = markUi(document.createElement('button'));
      btnCancel.type = 'button';
      btnCancel.textContent = 'Отмена (Esc)';
      btnCancel.style.cssText = btnBase + ';background: rgba(239,68,68,0.18); color: #fca5a5;';
      btnCancel.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        cancelPicker();
      });

      bar.append(btnPick, btnSite, hint, stepsBadge, btnResetSteps, btnCancel);
      syncModeButtons();
      syncStepsUi();
    }

    if (!overlay.isConnected) root.appendChild(overlay);
    if (!bar.isConnected) root.appendChild(bar);
  }

  document.addEventListener('mousemove', (e) => {
    ensureUi();
    if (mode !== 'pick') return;
    const raw = document.elementFromPoint(e.clientX, e.clientY);
    if (!raw || raw === document.documentElement || isPickerUi(raw)) return;
    if (raw !== lastHoverRaw) {
      lastHoverRaw = raw;
      currentTarget = raw;
      childStack = [];
      updateOverlay();
    }
  }, true);

  window.addEventListener('scroll', updateOverlay, { capture: true, passive: true });
  window.addEventListener('resize', updateOverlay, { passive: true });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cancelPicker();
      return;
    }
    if (mode !== 'pick') return;
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      if (
        currentTarget &&
        currentTarget !== document.body &&
        currentTarget.parentElement &&
        currentTarget.parentElement !== document.documentElement
      ) {
        childStack.push(currentTarget);
        currentTarget = currentTarget.parentElement;
        updateOverlay();
      }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      if (childStack.length > 0) {
        currentTarget = childStack.pop();
        updateOverlay();
      }
    }
  }, true);

  document.addEventListener('input', (e) => {
    if (mode !== 'site' || isPickerUi(e.target)) return;
    if (!isTextInput(e.target)) return;
    recordOrUpdateTextValue(e.target);
  }, true);

  const handleFieldCommit = (e) => {
    if (mode !== 'site' || isPickerUi(e.target)) return;
    const target = e.target;
    if (!target || target.nodeType !== 1) return;

    if (e.type === 'change' && target.tagName === 'SELECT') {
      recordOrUpdateSelectValue(target);
      return;
    }

    if (isTextInput(target)) {
      if (
        pointerSnapshot &&
        pointerSnapshot.el === target &&
        pointerSnapshot.clickTarget !== target &&
        Date.now() - pointerSnapshot.ts < 450 &&
        target.value !== pointerSnapshot.valueBefore
      ) {
        lastTrackedValues.set(target, target.value);
        return;
      }

      if (
        lastTrackedValues.get(target) !== target.value &&
        (target.value !== '' || lastTrackedValues.has(target))
      ) {
        recordOrUpdateTextValue(target);
      }
    }
  };
  document.addEventListener('change', handleFieldCommit, true);
  document.addEventListener('blur', handleFieldCommit, true);

  const handleSitePointerDown = (e) => {
    if (isPickerUi(e.target)) return;
    if (mode === 'site') {
      syncActiveInputBeforeAction(e.target);
      return;
    }
    if (mode === 'pick') {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  document.addEventListener('pointerdown', handleSitePointerDown, true);
  document.addEventListener('mousedown', handleSitePointerDown, true);

  document.addEventListener('click', (e) => {
    if (isPickerUi(e.target)) return;

    if (mode === 'site') {
      if (!pointerSnapshot || pointerSnapshot.clickTarget !== e.target || Date.now() - pointerSnapshot.ts > 450) {
        syncActiveInputBeforeAction(e.target);
      }

      if (isTextInput(e.target)) {
        const selector = computeSelector(e.target);
        if (!selector) return;
        const meta = extractFieldMeta(e.target);
        const last = recordedActions[recordedActions.length - 1];
        if (!last || !((last.kind === 'click' || last.kind === 'input') && sameField(last, selector, meta))) {
          pushAction({ kind: 'click', selector, text: '', ...meta });
        }
        return;
      }

      const el = resolveClickElement(e.target);
      if (!el) return;
      const selector = computeSelector(el);
      if (!selector) return;
      const text = normalizeText(el);
      pushAction({ kind: 'click', selector, text });
      return;
    }

    if (mode !== 'pick') return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    const chosen = currentTarget && currentTarget.isConnected ? currentTarget : e.target;
    if (!chosen || chosen === document.documentElement || isPickerUi(chosen)) return;

    const selector = computeSelector(chosen);
    if (!selector) return;

    window.location.href =
      'https://slate-clip.local/?selector=' +
      encodeURIComponent(selector) +
      '&pageUrl=' +
      encodeURIComponent(window.location.href) +
      '&actions=' +
      encodeURIComponent(JSON.stringify(recordedActions));
  }, true);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ensureUi);
  } else {
    ensureUi();
  }
  setInterval(ensureUi, 700);
})();
"#;

pub fn normalize_picker_url(raw: &str) -> Result<tauri::Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Введите URL сайта".to_string());
    }

    let with_scheme = if trimmed.len() >= 7
        && (trimmed[..7].eq_ignore_ascii_case("http://")
            || (trimmed.len() >= 8 && trimmed[..8].eq_ignore_ascii_case("https://")))
    {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };

    let parsed = with_scheme
        .parse::<tauri::Url>()
        .map_err(|e| format!("Некорректный URL: {e}"))?;

    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Поддерживаются только http:// и https:// адреса".to_string());
    }

    Ok(parsed)
}

#[tauri::command(async)]
pub fn open_clipper_picker(
    app: tauri::AppHandle,
    widget_id: String,
    url: String,
) -> Result<(), String> {
    if widget_id.trim().is_empty() {
        return Err("Не указан идентификатор виджета".to_string());
    }

    let parsed_url = normalize_picker_url(&url)?;
    let initial_url_str = parsed_url.as_str().to_string();

    if let Some(existing) = app.get_webview_window(PICKER_LABEL) {
        let _ = existing.destroy();
    } else if let Some(existing) = app.get_window(PICKER_LABEL) {
        let _ = existing.destroy();
    }

    for _ in 0..40 {
        if app.get_window(PICKER_LABEL).is_none() && app.get_webview(PICKER_LABEL).is_none() {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }

    let app_nav = app.clone();
    let widget_id_nav = widget_id;

    let mut picker_builder = tauri::WebviewWindowBuilder::new(&app, PICKER_LABEL, tauri::WebviewUrl::External(parsed_url))
        .title("Slate — Выбор фрагмента")
        .inner_size(1150.0, 780.0)
        .center()
        .background_color(tauri::window::Color(18, 20, 28, 255))
        .user_agent(crate::web_panels::CHROME_USER_AGENT)
        .additional_browser_args("--disable-blink-features=AutomationControlled")
        .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Allow)
        .initialization_script(PICKER_INIT_SCRIPT);

    if let Some(data_dir) = crate::web_panels::shared_webview_data_dir(&app) {
        picker_builder = picker_builder.data_directory(data_dir);
    }

    picker_builder
        .on_navigation(move |nav_url| {
            if nav_url.host_str() != Some(PICKER_HOST) {
                return true;
            }

            let mut cancel = false;
            let mut selector: Option<String> = None;
            let mut page_url: Option<String> = None;
            let mut actions_raw: Option<String> = None;

            for (k, v) in nav_url.query_pairs() {
                match k.as_ref() {
                    "cancel" if v == "1" => cancel = true,
                    "selector" => {
                        let s = v.trim().to_string();
                        if !s.is_empty() {
                            selector = Some(s);
                        }
                    }
                    "pageUrl" => {
                        let u = v.trim().to_string();
                        if !u.is_empty() {
                            page_url = Some(u);
                        }
                    }
                    "actions" => {
                        actions_raw = Some(v.into_owned());
                    }
                    _ => {}
                }
            }

            if !cancel && let Some(selector) = selector {
                let actions = parse_recorded_actions(actions_raw.as_deref());
                let payload = ClipperSelectedPayload {
                    widget_id: widget_id_nav.clone(),
                    selector,
                    url: page_url.unwrap_or_else(|| initial_url_str.clone()),
                    actions,
                };
                let _ = app_nav.emit_to("main", "slate:clipper-selected", payload);
            }

            let app_close = app_nav.clone();
            tauri::async_runtime::spawn(async move {
                if let Some(win) = app_close.get_webview_window(PICKER_LABEL) {
                    let _ = win.destroy();
                } else if let Some(win) = app_close.get_window(PICKER_LABEL) {
                    let _ = win.destroy();
                }
            });

            false
        })
        .build()
        .map_err(|e| e.to_string())?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{normalize_picker_url, parse_recorded_actions};

    #[test]
    fn normalizes_urls() {
        let u1 = normalize_picker_url("dtek-krem.com.ua/ua/shutdowns").unwrap();
        assert_eq!(u1.as_str(), "https://dtek-krem.com.ua/ua/shutdowns");

        let u2 = normalize_picker_url("  https://example.com/test  ").unwrap();
        assert_eq!(u2.as_str(), "https://example.com/test");

        assert!(normalize_picker_url("   ").is_err());
        assert!(normalize_picker_url("javascript:alert(1)").is_err());
    }

    #[test]
    fn parses_and_caps_recorded_actions() {
        assert!(parse_recorded_actions(None).is_empty());
        assert!(parse_recorded_actions(Some("not-json")).is_empty());

        let mut items = Vec::new();
        for i in 0..25 {
            items.push(serde_json::json!({
                "kind": "click",
                "selector": format!("li:nth-of-type({})", i + 1),
                "text": format!("Item {}", i + 1)
            }));
        }
        items.push(serde_json::json!({
            "kind": "invalid",
            "selector": "#bad"
        }));

        let raw = serde_json::to_string(&items).unwrap();
        let parsed = parse_recorded_actions(Some(&raw));
        assert_eq!(parsed.len(), 20);
        assert_eq!(parsed[0].selector, "li:nth-of-type(6)");
        assert_eq!(parsed[19].selector, "li:nth-of-type(25)");

        let input_json = r##"[{
            "kind": "input",
            "selector": "input[name=\"city\"]",
            "value": "Київ",
            "fieldId": "city",
            "fieldName": "city",
            "placeholder": "Введіть місто"
        }]"##;
        let parsed_input = parse_recorded_actions(Some(input_json));
        assert_eq!(parsed_input.len(), 1);
        assert_eq!(parsed_input[0].field_id.as_deref(), Some("city"));
        assert_eq!(parsed_input[0].field_name.as_deref(), Some("city"));
        assert_eq!(parsed_input[0].placeholder.as_deref(), Some("Введіть місто"));
    }
}
