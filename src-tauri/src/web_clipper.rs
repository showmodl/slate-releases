use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{Emitter, Manager};

const PICKER_LABEL: &str = "clipper_picker";
const PICKER_HOST: &str = "slate-clip.local";
const PICKER_SYNC_PREFIX: &str = "__SLATE_PICKER_SYNC__:";
const MAX_RECORDED_ACTIONS: usize = 20;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElementLocators {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aria_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_test_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub css: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub heading: Option<String>,
}

impl ElementLocators {
    pub fn has_any(&self) -> bool {
        self.id.is_some()
            || self.name.is_some()
            || self.placeholder.is_some()
            || self.aria_label.is_some()
            || self.data_test_id.is_some()
            || self.label_text.is_some()
            || self.text.is_some()
            || self.css.is_some()
            || self.heading.is_some()
    }

    pub fn sanitize(self) -> Self {
        Self {
            id: clean_opt_meta(self.id, 120),
            name: clean_opt_meta(self.name, 120),
            placeholder: clean_opt_meta(self.placeholder, 140),
            aria_label: clean_opt_meta(self.aria_label, 140),
            data_test_id: clean_opt_meta(self.data_test_id, 120),
            label_text: clean_opt_meta(self.label_text, 120),
            text: clean_opt_meta(self.text, 120),
            tag: clean_opt_meta(self.tag, 24).map(|s| s.to_ascii_lowercase()),
            role: clean_opt_meta(self.role, 32).map(|s| s.to_ascii_lowercase()),
            css: clean_opt_meta(self.css, 480),
            heading: clean_opt_meta(self.heading, 100),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipAction {
    pub kind: String,
    #[serde(default)]
    pub selector: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locators: Option<ElementLocators>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub prefer_text: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub optional: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_hint: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipProfile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_locators: Option<ElementLocators>,
    #[serde(default)]
    pub actions: Vec<ClipAction>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ClipperSelectedPayload {
    widget_id: String,
    selector: String,
    url: String,
    start_url: String,
    target_url: String,
    target_locators: Option<ElementLocators>,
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

fn sanitize_action(mut a: ClipAction) -> Option<ClipAction> {
    let normalized_kind = match a.kind.trim().to_ascii_lowercase().as_str() {
        "fill" | "input" => "fill",
        "select" => "select",
        "click" => "click",
        _ => return None,
    };
    a.kind = normalized_kind.to_string();
    a.selector = a.selector.trim().chars().take(480).collect();
    a.value = a.value.map(|v| v.chars().take(400).collect());
    a.label = clean_opt_meta(a.label.take(), 120);
    a.text = clean_opt_meta(a.text.take(), 120);
    a.field_id = clean_opt_meta(a.field_id.take(), 120);
    a.field_name = clean_opt_meta(a.field_name.take(), 120);
    a.placeholder = clean_opt_meta(a.placeholder.take(), 140);
    a.context_hint = clean_opt_meta(a.context_hint.take(), 120);

    let mut loc = a.locators.take().unwrap_or_default().sanitize();
    if loc.id.is_none() {
        loc.id = a.field_id.clone();
    }
    if loc.name.is_none() {
        loc.name = a.field_name.clone();
    }
    if loc.placeholder.is_none() {
        loc.placeholder = a.placeholder.clone();
    }
    if loc.text.is_none() {
        loc.text = a.text.clone();
    }
    if loc.css.is_none() && !a.selector.is_empty() {
        loc.css = Some(a.selector.clone());
    }
    if a.selector.is_empty()
        && let Some(ref css) = loc.css
    {
        a.selector = css.clone();
    }
    if a.text.is_none() {
        a.text = loc.text.clone();
    }

    if a.selector.is_empty() && !loc.has_any() {
        return None;
    }

    a.locators = if loc.has_any() { Some(loc) } else { None };
    Some(a)
}

pub fn sanitize_actions(items: Vec<ClipAction>) -> Vec<ClipAction> {
    let mut list: Vec<ClipAction> = items.into_iter().filter_map(sanitize_action).collect();
    if list.len() > MAX_RECORDED_ACTIONS {
        list.drain(0..list.len() - MAX_RECORDED_ACTIONS);
    }
    list
}

pub fn parse_recorded_actions(raw: Option<&str>) -> Vec<ClipAction> {
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<Vec<ClipAction>>(raw) else {
        return Vec::new();
    };
    sanitize_actions(parsed)
}

pub fn parse_element_locators(raw: Option<&str>) -> Option<ElementLocators> {
    let raw = raw.map(str::trim).filter(|s| !s.is_empty())?;
    let parsed = serde_json::from_str::<ElementLocators>(raw).ok()?.sanitize();
    if parsed.has_any() {
        Some(parsed)
    } else {
        None
    }
}

pub fn parse_clip_profile(
    profile_raw: Option<&str>,
    legacy_selector: Option<&str>,
    legacy_actions: Option<&str>,
    fallback_url: Option<&str>,
) -> Option<ClipProfile> {
    if let Some(raw) = profile_raw.map(str::trim).filter(|s| !s.is_empty())
        && let Ok(mut profile) = serde_json::from_str::<ClipProfile>(raw)
    {
        profile.start_url = clean_opt_meta(profile.start_url.take(), 2000);
        profile.target_url = clean_opt_meta(profile.target_url.take(), 2000);
        profile.target_locators = profile
            .target_locators
            .take()
            .map(ElementLocators::sanitize)
            .filter(ElementLocators::has_any);
        if profile.target_locators.is_none()
            && let Some(sel) = clean_opt_meta(legacy_selector.map(String::from), 480)
        {
            profile.target_locators = Some(ElementLocators {
                css: Some(sel),
                ..ElementLocators::default()
            });
        }
        profile.actions = sanitize_actions(profile.actions);
        if profile.start_url.is_none() {
            profile.start_url = clean_opt_meta(fallback_url.map(String::from), 2000);
        }
        if profile.target_url.is_none() {
            profile.target_url = profile.start_url.clone();
        }
        if profile.target_locators.is_some() || !profile.actions.is_empty() {
            return Some(profile);
        }
    }

    let target_locators = clean_opt_meta(legacy_selector.map(String::from), 480).map(|css| {
        ElementLocators {
            css: Some(css),
            ..ElementLocators::default()
        }
    });
    let actions = parse_recorded_actions(legacy_actions);
    if target_locators.is_none() && actions.is_empty() {
        return None;
    }

    let fallback = clean_opt_meta(fallback_url.map(String::from), 2000);
    Some(ClipProfile {
        start_url: fallback.clone(),
        target_url: fallback,
        target_locators,
        actions,
    })
}

fn picker_ui_strings(lang: &str) -> (&'static str, &'static str, &'static str, &'static str, &'static str, &'static str) {
    match lang {
        "en" => ("Pick area", "Interact", "Up/Down: scope", "Steps:", "Reset", "Cancel (Esc)"),
        "uk" => ("Вибір області", "Дії на сайті", "↑/↓: ширше/вужче", "Кроків:", "Скинути", "Скасувати (Esc)"),
        _ => ("Выбор области", "Действия на сайте", "↑/↓: шире/уже", "Шагов:", "Сбросить", "Отмена (Esc)"),
    }
}

const PICKER_SCRIPT_TEMPLATE: &str = r#"
(() => {
  if (window !== window.top || window.__slatePickerInstalled) return;
  window.__slatePickerInstalled = true;

  const TXT_PICK = __TXT_PICK__;
  const TXT_SITE = __TXT_SITE__;
  const TXT_HINT = __TXT_HINT__;
  const TXT_STEPS = __TXT_STEPS__;
  const TXT_RESET = __TXT_RESET__;
  const TXT_CANCEL = __TXT_CANCEL__;
  const INITIAL_START_URL = __START_URL__;
  const STORE_KEY = '__slate_picker_actions_v2';
  const START_KEY = '__slate_picker_start_url_v2';
  const MODE_KEY = '__slate_picker_mode_v2';
  const MAX_STEPS = 20;

  let mode = 'pick';
  let startUrl = INITIAL_START_URL || window.location.href;
  let currentTarget = null;
  let lastHoverRaw = null;
  let childStack = [];
  let recordedActions = [];
  let lastTrackedValues = new WeakMap();
  let lastFillAt = 0;
  let lastFillMeta = null;
  let suppressInputUntil = 0;
  let pendingOptionCommit = null;
  let lastCommittedClickTs = 0;
  let lastCommittedClickSig = '';
  let lastSyncedJson = '';
  let bar = null;
  let overlay = null;
  let btnPick = null;
  let btnSite = null;
  let stepsBadge = null;
  let btnResetSteps = null;

  try {
    const savedStart = sessionStorage.getItem(START_KEY);
    if (savedStart) startUrl = savedStart;
    else sessionStorage.setItem(START_KEY, startUrl);
    const savedActions = sessionStorage.getItem(STORE_KEY);
    if (savedActions) {
      const parsed = JSON.parse(savedActions);
      if (Array.isArray(parsed)) recordedActions = parsed.slice(-MAX_STEPS);
    }
    const savedMode = sessionStorage.getItem(MODE_KEY);
    if (savedMode === 'site' || savedMode === 'pick') mode = savedMode;
  } catch {}

  function persistPickerState() {
    try {
      sessionStorage.setItem(STORE_KEY, JSON.stringify(recordedActions));
      sessionStorage.setItem(MODE_KEY, mode);
    } catch {}
    syncActionsToHost();
  }

  function syncActionsToHost() {
    try {
      const json = JSON.stringify(recordedActions);
      if (json === lastSyncedJson) return;
      lastSyncedJson = json;
      const prevTitle = document.title;
      document.title = '__SLATE_PICKER_SYNC__:' + json;
      setTimeout(() => {
        if (document.title.startsWith('__SLATE_PICKER_SYNC__:')) {
          document.title = prevTitle;
        }
      }, 30);
    } catch {}
  }

  window.__slatePickerRestoreActions = (actions) => {
    if (!Array.isArray(actions) || actions.length === 0) return;
    if (recordedActions.length === 0) {
      recordedActions = actions.slice(-MAX_STEPS);
      try { sessionStorage.setItem(STORE_KEY, JSON.stringify(recordedActions)); } catch {}
      syncStepsUi();
    }
  };

  function markUi(el) {
    el.setAttribute('data-slate-picker-ui', '1');
    return el;
  }

  function isPickerUi(el) {
    return !!(el && typeof el.closest === 'function' && el.closest('[data-slate-picker-ui]'));
  }

  function makeSvg(paths, size) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', String(size || 13));
    svg.setAttribute('height', String(size || 13));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.flexShrink = '0';
    for (const [tag, attrs] of paths) {
      const node = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      svg.appendChild(node);
    }
    return svg;
  }

  function escAttr(val) {
    return String(val || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, ' ');
  }

  function isUniqueMatch(selector, target) {
    try {
      const list = document.querySelectorAll(selector);
      return list.length === 1 && list[0] === target;
    } catch {
      return false;
    }
  }

  function isDynamicId(id) {
    if (!id || typeof id !== 'string') return true;
    const t = id.trim();
    if (!t || t.length > 80) return true;
    if (/^(:r[0-9a-z]+:|mui-\d+|ember\d+|ui-id-\d+|select2-|ng-|v-\d+|headlessui-|radix-)/i.test(t)) return true;
    if (/^\d+$/.test(t)) return true;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t)) return true;
    if (/\d{5,}/.test(t)) return true;
    if (/[-_][0-9a-f]{6,}$/i.test(t)) return true;
    return false;
  }

  function usableId(node) {
    if (!node || !node.id || typeof node.id !== 'string') return null;
    const trimmed = node.id.trim();
    if (isDynamicId(trimmed)) return null;
    if (typeof CSS === 'undefined' || typeof CSS.escape !== 'function') return null;
    const idSel = '#' + CSS.escape(trimmed);
    try {
      return document.querySelectorAll(idSel).length === 1 ? idSel : null;
    } catch {
      return null;
    }
  }

  function getDataTestId(node) {
    if (!node || !node.getAttribute) return null;
    const attrs = ['data-testid', 'data-test', 'data-qa', 'data-cy'];
    for (const a of attrs) {
      const v = (node.getAttribute(a) || '').trim();
      if (v) return { attr: a, val: v };
    }
    return null;
  }

  const TRANSIENT_CLASS_RE = /^(active|focus|focused|hover|open|opened|show|shown|visible|hidden|selected|checked|disabled|loading|error|valid|invalid|dirty|touched|collapsed|expanded|current|enter|leave|fade|in|out|is-.*|has-.*|ng-.*|css-[a-z0-9]+|sc-[a-z0-9]+|jsx-\d+|ui-state-.*)$/i;
  const HASH_CLASS_RE = /(__[a-zA-Z0-9]{5,}|[-_][0-9a-f]{6,}|[A-Za-z0-9]{18,})/;

  function stableClasses(node) {
    if (!node || !node.classList || node.classList.length === 0) return [];
    const out = [];
    for (let i = 0; i < node.classList.length; i++) {
      const c = node.classList[i];
      if (!c || c.length < 2 || c.length > 42) continue;
      if (TRANSIENT_CLASS_RE.test(c) || HASH_CLASS_RE.test(c)) continue;
      if (/^\d/.test(c)) continue;
      out.push(c);
      if (out.length >= 2) break;
    }
    return out;
  }

  function classSuffix(node) {
    if (typeof CSS === 'undefined' || typeof CSS.escape !== 'function') return '';
    return stableClasses(node).map((c) => '.' + CSS.escape(c)).join('');
  }

  function uniqueNameSelector(target) {
    if (!target || target.nodeType !== 1) return null;
    if (!['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(target.tagName)) return null;
    const rawName = typeof target.name === 'string' ? target.name : (target.getAttribute('name') || '');
    const name = rawName.trim();
    if (!name) return null;
    const baseSel = target.tagName.toLowerCase() + '[name="' + escAttr(name) + '"]';
    if (isUniqueMatch(baseSel, target)) return baseSel;
    const form = target.closest('form');
    const formId = form ? usableId(form) : null;
    if (formId) {
      const scoped = formId + ' ' + baseSel;
      if (isUniqueMatch(scoped, target)) return scoped;
    }
    return null;
  }

  function buildNthChildFallback(target) {
    const parts = [];
    let node = target;
    let depth = 0;
    while (node && node.nodeType === 1 && depth < 12) {
      if (node === document.body) {
        parts.unshift('body');
        break;
      }
      if (node === document.documentElement) {
        parts.unshift('html');
        break;
      }
      const idSel = usableId(node);
      if (idSel) {
        parts.unshift(idSel);
        break;
      }
      const parent = node.parentElement;
      if (!parent) break;
      const idx = Array.prototype.indexOf.call(parent.children, node) + 1;
      parts.unshift(node.tagName.toLowerCase() + ':nth-child(' + idx + ')');
      node = parent;
      depth++;
    }
    return parts.join(' > ');
  }

  function computeSelector(target) {
    if (!target || target.nodeType !== 1) return '';
    if (target === document.body) return 'body';

    const directId = usableId(target);
    if (directId) return directId;

    const dt = getDataTestId(target);
    if (dt) {
      const dtSel = '[' + dt.attr + '="' + escAttr(dt.val) + '"]';
      if (isUniqueMatch(dtSel, target)) return dtSel;
    }

    const directName = uniqueNameSelector(target);
    if (directName) return directName;

    const parts = [];
    let node = target;
    let depth = 0;
    while (node && node.nodeType === 1 && depth < 10) {
      const idSel = usableId(node);
      if (idSel) {
        parts.unshift(idSel);
        break;
      }
      const nodeDt = getDataTestId(node);
      if (nodeDt && depth > 0) {
        const dtSel = '[' + nodeDt.attr + '="' + escAttr(nodeDt.val) + '"]';
        if (isUniqueMatch(dtSel, node)) {
          parts.unshift(dtSel);
          break;
        }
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
      const cls = classSuffix(node);
      const pieceBase = tag + cls;

      let sameBaseCount = 0;
      let sameBaseIndex = 0;
      const siblings = parent.children;
      for (let i = 0; i < siblings.length; i++) {
        const sib = siblings[i];
        if (sib.tagName === node.tagName && classSuffix(sib) === cls) {
          sameBaseCount++;
          if (sib === node) sameBaseIndex = sameBaseCount;
        }
      }

      if (sameBaseCount === 1) {
        parts.unshift(pieceBase);
      } else {
        let sameTagCount = 0;
        let sameTagIndex = 0;
        for (let i = 0; i < siblings.length; i++) {
          if (siblings[i].tagName === node.tagName) {
            sameTagCount++;
            if (siblings[i] === node) sameTagIndex = sameTagCount;
          }
        }
        parts.unshift(sameTagCount > 1 ? tag + ':nth-of-type(' + sameTagIndex + ')' : pieceBase);
      }

      const candidate = parts.join(' > ');
      if (isUniqueMatch(candidate, target)) return candidate;
      node = parent;
      depth++;
    }

    const sel = parts.join(' > ');
    if (sel && isUniqueMatch(sel, target)) return sel;
    return buildNthChildFallback(target) || sel;
  }

  function normalizeText(el, maxLen) {
    if (!el) return '';
    const raw = el.innerText !== undefined ? el.innerText : el.textContent;
    return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, maxLen || 100);
  }

  function isTextInput(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName !== 'INPUT') return false;
    const t = (el.type || 'text').toLowerCase();
    return !['password', 'file', 'button', 'submit', 'reset', 'checkbox', 'radio', 'image', 'hidden'].includes(t);
  }

  function findLabelText(el) {
    if (!el || el.nodeType !== 1) return '';
    try {
      if (el.labels && el.labels.length > 0) {
        const t = normalizeText(el.labels[0], 100);
        if (t) return t;
      }
      if (el.id && typeof CSS !== 'undefined' && CSS.escape) {
        const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lbl) {
          const t = normalizeText(lbl, 100);
          if (t) return t;
        }
      }
      const wrap = el.closest('label');
      if (wrap) {
        const t = normalizeText(wrap, 100);
        if (t) return t;
      }
    } catch {}
    return '';
  }

  function findHeadingText(el) {
    if (!el || !el.querySelector) return '';
    try {
      const h = el.querySelector('h1, h2, h3, h4, caption, legend');
      if (h) {
        const t = normalizeText(h, 80);
        if (t) return t;
      }
    } catch {}
    return '';
  }

  function extractLocators(el, opts) {
    if (!el || el.nodeType !== 1) return {};
    const forTarget = Boolean(opts && opts.forTarget);
    const loc = {};
    const rawId = typeof el.id === 'string' ? el.id.trim() : '';
    if (rawId && !isDynamicId(rawId)) loc.id = rawId;
    const rawName = (typeof el.name === 'string' ? el.name : (el.getAttribute('name') || '')).trim();
    if (rawName) loc.name = rawName;
    const placeholder = (typeof el.placeholder === 'string' ? el.placeholder : (el.getAttribute('placeholder') || '')).trim();
    if (placeholder) loc.placeholder = placeholder;
    const aria = (el.getAttribute('aria-label') || '').trim();
    if (aria) loc.ariaLabel = aria;
    const dt = getDataTestId(el);
    if (dt) loc.dataTestId = dt.val;
    if (!forTarget) {
      const lbl = findLabelText(el);
      if (lbl) loc.labelText = lbl;
      const txt = normalizeText(el, 100);
      if (txt) loc.text = txt;
    } else {
      const h = findHeadingText(el);
      if (h) loc.heading = h;
    }
    loc.tag = el.tagName.toLowerCase();
    const role = (el.getAttribute('role') || '').trim().toLowerCase();
    if (role) loc.role = role;
    const css = computeSelector(el);
    if (css) loc.css = css;
    return loc;
  }

  function isAutocompleteOption(el) {
    if (!el || el.nodeType !== 1) return false;
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (role === 'option' || role === 'menuitem') return true;
    try {
      if (el.closest('[role="listbox"], .ui-autocomplete, .select2-results, .tt-menu, [class*="autocompl" i], [class*="suggest" i]')) {
        return true;
      }
      if (el.tagName === 'LI' && el.closest('[class*="dropdown" i], [class*="option" i], [class*="list" i]')) {
        return true;
      }
    } catch {}
    if (Date.now() - lastFillAt < 10000) {
      if (el.tagName === 'LI' || el.tagName === 'DIV' || el.tagName === 'A' || el.tagName === 'SPAN') {
        const txt = normalizeText(el, 100);
        if (txt && txt.length <= 90 && el.children.length <= 4) {
          return true;
        }
      }
    }
    return false;
  }

  function isOptionalDismiss(el) {
    if (!el || el.nodeType !== 1) return false;
    const combined = [
      normalizeText(el, 80),
      el.getAttribute('aria-label') || '',
      el.getAttribute('title') || '',
      el.className && typeof el.className === 'string' ? el.className : '',
    ].join(' ').toLowerCase();

    const looksDismiss = /(close|dismiss|accept|agree|cookie|кукі|куки|закрит|закрыт|прийнят|принят|погод|зрозуміл|понятн|\bok\b|\b×\b|\b✕\b|\b✖\b|×|✕|✖)/i.test(combined);
    if (!looksDismiss) return false;

    try {
      const container = el.closest('[role="dialog"], [aria-modal="true"], .modal, .popup, [class*="modal" i], [class*="popup" i], [class*="cookie" i], [class*="consent" i], [class*="banner" i], [class*="overlay" i]');
      if (container) return true;
      let node = el;
      for (let i = 0; i < 6 && node && node !== document.body; i++) {
        const st = window.getComputedStyle ? window.getComputedStyle(node) : null;
        if (st && (st.position === 'fixed' || st.position === 'sticky')) return true;
        node = node.parentElement;
      }
    } catch {}
    return false;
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
      normalizeText(el.parentElement, 100).length <= 90
    ) {
      el = el.parentElement;
    }

    if (['HTML', 'BODY', 'SELECT', 'OPTION'].includes(el.tagName)) return null;
    return el;
  }

  function syncStepsUi() {
    if (!stepsBadge || !btnResetSteps) return;
    if (recordedActions.length > 0) {
      stepsBadge.textContent = TXT_STEPS + ' ' + recordedActions.length;
      stepsBadge.style.display = '';
      btnResetSteps.style.display = '';
    } else {
      stepsBadge.style.display = 'none';
      btnResetSteps.style.display = 'none';
    }
  }

  function pushAction(step) {
    recordedActions.push(step);
    if (recordedActions.length > MAX_STEPS) recordedActions.shift();
    syncStepsUi();
    persistPickerState();
  }

  function sameField(last, loc) {
    if (!last) return false;
    const prev = last.locators || {};
    if (loc.id && (prev.id === loc.id || last.fieldId === loc.id)) return true;
    if (loc.name && (prev.name === loc.name || last.fieldName === loc.name)) return true;
    if (loc.css && (prev.css === loc.css || last.selector === loc.css)) return true;
    if (loc.placeholder && (prev.placeholder === loc.placeholder || last.placeholder === loc.placeholder)) return true;
    return false;
  }

  function recordFill(el) {
    if (!isTextInput(el)) return;
    if (Date.now() < suppressInputUntil) return;
    const loc = extractLocators(el, { forTarget: false });
    const selector = loc.css || computeSelector(el);
    if (!selector && !loc.id && !loc.name && !loc.placeholder) return;

    const value = String(el.value ?? '');
    lastTrackedValues.set(el, value);
    lastFillAt = Date.now();
    lastFillMeta = loc.name || loc.id || loc.placeholder || loc.labelText || '';

    const last = recordedActions[recordedActions.length - 1];
    if (last && (last.kind === 'fill' || last.kind === 'input') && sameField(last, loc)) {
      last.kind = 'fill';
      last.value = value;
      last.selector = selector || last.selector;
      last.locators = Object.assign({}, last.locators, loc);
      if (loc.id) last.fieldId = loc.id;
      if (loc.name) last.fieldName = loc.name;
      if (loc.placeholder) last.placeholder = loc.placeholder;
      syncStepsUi();
      persistPickerState();
    } else if (last && last.kind === 'click' && sameField(last, loc)) {
      last.kind = 'fill';
      last.value = value;
      delete last.text;
      delete last.preferText;
      last.selector = selector || last.selector;
      last.locators = Object.assign({}, last.locators, loc);
      syncStepsUi();
      persistPickerState();
    } else {
      const step = {
        kind: 'fill',
        selector,
        locators: loc,
        value,
      };
      if (loc.id) step.fieldId = loc.id;
      if (loc.name) step.fieldName = loc.name;
      if (loc.placeholder) step.placeholder = loc.placeholder;
      pushAction(step);
    }
  }

  function recordSelect(el) {
    if (!el || el.tagName !== 'SELECT') return;
    const loc = extractLocators(el, { forTarget: false });
    const selector = loc.css || computeSelector(el);
    if (!selector) return;
    const value = String(el.value ?? '');
    const opt = el.selectedOptions && el.selectedOptions[0];
    const label = opt ? String(opt.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    const last = recordedActions[recordedActions.length - 1];
    if (last && last.kind === 'select' && sameField(last, loc)) {
      last.value = value;
      if (label) last.label = label;
      last.locators = Object.assign({}, last.locators, loc);
      syncStepsUi();
      persistPickerState();
    } else {
      const step = { kind: 'select', selector, locators: loc, value };
      if (label) step.label = label;
      if (loc.id) step.fieldId = loc.id;
      if (loc.name) step.fieldName = loc.name;
      pushAction(step);
    }
  }

  function commitClickSnapshot(snap) {
    if (!snap || !snap.selector) return;
    const now = Date.now();
    const sig = snap.selector + '|' + (snap.text || '');
    if (sig === lastCommittedClickSig && now - lastCommittedClickTs < 400) return;
    lastCommittedClickSig = sig;
    lastCommittedClickTs = now;

    if (snap.isTextInput) {
      const last = recordedActions[recordedActions.length - 1];
      if (!last || !((last.kind === 'click' || last.kind === 'fill') && sameField(last, snap.locators))) {
        pushAction({ kind: 'click', selector: snap.selector, locators: snap.locators, text: '' });
      }
      return;
    }

    const step = {
      kind: 'click',
      selector: snap.selector,
      locators: snap.locators,
    };
    if (snap.text) step.text = snap.text;
    if (snap.preferText) step.preferText = true;
    if (snap.optional) step.optional = true;
    if (snap.contextHint) step.contextHint = snap.contextHint;
    if (snap.preferText) {
      suppressInputUntil = now + 450;
      lastFillAt = 0;
    }
    pushAction(step);
  }

  function cancelPicker() {
    window.location.href = 'https://slate-clip.local/?cancel=1';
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
    btnPick.style.background = pickActive ? '#6366f1' : 'transparent';
    btnPick.style.color = pickActive ? '#ffffff' : '#cbd5e1';
    btnSite.style.background = !pickActive ? '#6366f1' : 'transparent';
    btnSite.style.color = !pickActive ? '#ffffff' : '#cbd5e1';
    if (pickActive) updateOverlay();
    else if (overlay) overlay.style.display = 'none';
    try { sessionStorage.setItem(MODE_KEY, mode); } catch {}
  }

  function ensureUi() {
    const root = document.documentElement;
    if (!root) return;
    if (!overlay) {
      overlay = markUi(document.createElement('div'));
      overlay.style.cssText = [
        'position: fixed',
        'pointer-events: none',
        'border: 2px solid #6366f1',
        'background: rgba(99, 102, 241, 0.14)',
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
        'padding: 6px 10px',
        'border-radius: 999px',
        'background: rgba(15, 17, 23, 0.94)',
        'border: 1px solid rgba(255, 255, 255, 0.16)',
        'box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5)',
        'font-family: "Segoe UI", Inter, sans-serif',
        'font-size: 12px',
        'color: #e5e7eb',
        'backdrop-filter: blur(12px)',
        'user-select: none'
      ].join(';');

      const pillTrack = markUi(document.createElement('div'));
      pillTrack.style.cssText = 'display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:999px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.09);';

      const btnBase = 'display:inline-flex;align-items:center;gap:5px;border:none;border-radius:999px;padding:5px 10px;font-size:12px;font-weight:600;cursor:pointer;font-family:inherit;line-height:1.1;white-space:nowrap;';

      btnPick = markUi(document.createElement('button'));
      btnPick.type = 'button';
      btnPick.style.cssText = btnBase;
      btnPick.append(
        makeSvg([['path', { d: 'M3 7V5a2 2 0 0 1 2-2h2' }], ['path', { d: 'M17 3h2a2 2 0 0 1 2 2v2' }], ['path', { d: 'M21 17v2a2 2 0 0 1-2 2h-2' }], ['path', { d: 'M7 21H5a2 2 0 0 1-2-2v-2' }], ['rect', { x: '7', y: '7', width: '10', height: '10', rx: '1.5' }]], 13),
        document.createTextNode(TXT_PICK)
      );
      btnPick.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        mode = 'pick';
        syncModeButtons();
      });

      btnSite = markUi(document.createElement('button'));
      btnSite.type = 'button';
      btnSite.style.cssText = btnBase;
      btnSite.append(
        makeSvg([['path', { d: 'M12 3v3' }], ['path', { d: 'M4 4l7.07 17 2.51-7.39L21 11.07z' }]], 13),
        document.createTextNode(TXT_SITE)
      );
      btnSite.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        mode = 'site';
        syncModeButtons();
      });

      pillTrack.append(btnPick, btnSite);

      const hint = markUi(document.createElement('span'));
      hint.textContent = TXT_HINT;
      hint.style.cssText = 'color:#94a3b8;font-size:11.5px;padding:0 4px;white-space:nowrap;';

      stepsBadge = markUi(document.createElement('span'));
      stepsBadge.style.cssText = 'display:none;padding:3px 8px;border-radius:999px;background:rgba(99,102,241,0.22);border:1px solid rgba(99,102,241,0.42);color:#c7d2fe;font-size:11px;font-weight:600;white-space:nowrap;';

      btnResetSteps = markUi(document.createElement('button'));
      btnResetSteps.type = 'button';
      btnResetSteps.textContent = TXT_RESET;
      btnResetSteps.style.cssText = btnBase + 'display:none;background:rgba(255,255,255,0.08);color:#d1d5db;';
      btnResetSteps.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        recordedActions = [];
        lastFillAt = 0;
        lastFillMeta = null;
        syncStepsUi();
        persistPickerState();
      });

      const btnCancel = markUi(document.createElement('button'));
      btnCancel.type = 'button';
      btnCancel.textContent = TXT_CANCEL;
      btnCancel.style.cssText = btnBase + 'background:rgba(239,68,68,0.18);color:#fca5a5;';
      btnCancel.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        cancelPicker();
      });

      bar.append(pillTrack, hint, stepsBadge, btnResetSteps, btnCancel);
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
      if (currentTarget && currentTarget !== document.body && currentTarget.parentElement && currentTarget.parentElement !== document.documentElement) {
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
    recordFill(e.target);
  }, true);

  document.addEventListener('change', (e) => {
    if (mode !== 'site' || isPickerUi(e.target)) return;
    const target = e.target;
    if (!target || target.nodeType !== 1) return;
    if (target.tagName === 'SELECT') {
      recordSelect(target);
      return;
    }
    if (isTextInput(target) && Date.now() >= suppressInputUntil) {
      if (lastTrackedValues.get(target) !== String(target.value ?? '')) {
        recordFill(target);
      }
    }
  }, true);

  const handleSitePointerDown = (e) => {
    if (isPickerUi(e.target)) return;
    if (mode === 'pick') {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (mode !== 'site') return;

    const active = document.activeElement;
    if (active && !isPickerUi(active) && isTextInput(active) && Date.now() >= suppressInputUntil) {
      const val = String(active.value ?? '');
      if (val !== '' && lastTrackedValues.get(active) !== val) {
        recordFill(active);
      }
    }

    if (isTextInput(e.target)) return;
    const el = resolveClickElement(e.target);
    if (!el) return;
    const loc = extractLocators(el, { forTarget: false });
    const selector = loc.css || computeSelector(el);
    if (!selector) return;
    const preferText = isAutocompleteOption(el);
    const optional = !preferText && isOptionalDismiss(el);
    const snap = {
      isTextInput: false,
      selector,
      locators: loc,
      text: normalizeText(el, 100),
      preferText,
      optional,
      contextHint: preferText ? (lastFillMeta || null) : null,
      ts: Date.now(),
    };
    if (pendingOptionCommit && pendingOptionCommit.timer) {
      clearTimeout(pendingOptionCommit.timer);
    }
    const timer = preferText
      ? setTimeout(() => {
          if (pendingOptionCommit && pendingOptionCommit.snap === snap) {
            pendingOptionCommit = null;
            commitClickSnapshot(snap);
          }
        }, 140)
      : null;
    pendingOptionCommit = { snap, timer };
  };
  document.addEventListener('pointerdown', handleSitePointerDown, true);
  document.addEventListener('mousedown', handleSitePointerDown, true);

  document.addEventListener('click', (e) => {
    if (isPickerUi(e.target)) return;

    if (mode === 'site') {
      if (pendingOptionCommit) {
        if (pendingOptionCommit.timer) clearTimeout(pendingOptionCommit.timer);
        const snap = pendingOptionCommit.snap;
        pendingOptionCommit = null;
        commitClickSnapshot(snap);
        return;
      }
      if (isTextInput(e.target)) {
        const loc = extractLocators(e.target, { forTarget: false });
        const selector = loc.css || computeSelector(e.target);
        if (!selector) return;
        commitClickSnapshot({ isTextInput: true, selector, locators: loc, text: '' });
        return;
      }
      const el = resolveClickElement(e.target);
      if (!el) return;
      const loc = extractLocators(el, { forTarget: false });
      const selector = loc.css || computeSelector(el);
      if (!selector) return;
      const preferText = isAutocompleteOption(el);
      commitClickSnapshot({
        isTextInput: false,
        selector,
        locators: loc,
        text: normalizeText(el, 100),
        preferText,
        optional: !preferText && isOptionalDismiss(el),
        contextHint: preferText ? (lastFillMeta || null) : null,
      });
      return;
    }

    if (mode !== 'pick') return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    const chosen = currentTarget && currentTarget.isConnected ? currentTarget : e.target;
    if (!chosen || chosen === document.documentElement || isPickerUi(chosen)) return;

    const targetLocators = extractLocators(chosen, { forTarget: true });
    const selector = targetLocators.css || computeSelector(chosen);
    if (!selector) return;

    const targetUrl = window.location.href;
    window.location.href =
      'https://slate-clip.local/?selector=' +
      encodeURIComponent(selector) +
      '&targetLocators=' +
      encodeURIComponent(JSON.stringify(targetLocators)) +
      '&startUrl=' +
      encodeURIComponent(startUrl || targetUrl) +
      '&pageUrl=' +
      encodeURIComponent(targetUrl) +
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

fn build_picker_init_script(lang: &str, start_url: &str) -> String {
    let (txt_pick, txt_site, txt_hint, txt_steps, txt_reset, txt_cancel) = picker_ui_strings(lang);
    let q = |s: &str| serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string());
    PICKER_SCRIPT_TEMPLATE
        .replace("__TXT_PICK__", &q(txt_pick))
        .replace("__TXT_SITE__", &q(txt_site))
        .replace("__TXT_HINT__", &q(txt_hint))
        .replace("__TXT_STEPS__", &q(txt_steps))
        .replace("__TXT_RESET__", &q(txt_reset))
        .replace("__TXT_CANCEL__", &q(txt_cancel))
        .replace("__START_URL__", &q(start_url))
}

pub fn normalize_picker_url(raw: &str) -> Result<tauri::Url, String> {
    crate::web_panels::normalize_panel_url(raw)
}

#[tauri::command(async)]
pub fn open_clipper_picker(
    app: tauri::AppHandle,
    widget_id: String,
    url: String,
) -> Result<(), String> {
    if widget_id.trim().is_empty() {
        return Err("Missing widget id".to_string());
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
    let tracked_actions: Arc<Mutex<Vec<ClipAction>>> = Arc::new(Mutex::new(Vec::new()));
    let tracked_title = Arc::clone(&tracked_actions);
    let tracked_load = Arc::clone(&tracked_actions);
    let tracked_nav = Arc::clone(&tracked_actions);

    let lang = crate::settings::app_effective_language(&app);
    let picker_title = match lang.as_str() {
        "en" => "Slate — Pick block",
        "uk" => "Slate — Вибір блоку",
        _ => "Slate — Выбор фрагмента",
    };

    let init_script = build_picker_init_script(&lang, &initial_url_str);
    let initial_url_for_nav = initial_url_str.clone();

    let mut picker_builder = tauri::WebviewWindowBuilder::new(
        &app,
        PICKER_LABEL,
        tauri::WebviewUrl::External(parsed_url),
    )
    .title(picker_title)
    .inner_size(1150.0, 780.0)
    .center()
    .background_color(tauri::window::Color(18, 20, 28, 255))
    .user_agent(crate::web_panels::CHROME_USER_AGENT)
    .additional_browser_args("--disable-blink-features=AutomationControlled")
    .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Allow)
    .initialization_script(&init_script)
    .on_document_title_changed(move |_wv, title| {
        if let Some(raw_json) = title.strip_prefix(PICKER_SYNC_PREFIX) {
            let parsed = parse_recorded_actions(Some(raw_json));
            if let Ok(mut guard) = tracked_title.lock() {
                *guard = parsed;
            }
        }
    })
    .on_page_load(move |wv, payload| {
        if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
            let saved = tracked_load
                .lock()
                .ok()
                .map(|g| g.clone())
                .unwrap_or_default();
            if !saved.is_empty()
                && let Ok(json) = serde_json::to_string(&saved)
            {
                let js = format!(
                    "if (typeof window.__slatePickerRestoreActions === 'function') {{ window.__slatePickerRestoreActions({json}); }}"
                );
                let _ = wv.eval(js);
            }
        }
    });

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
            let mut target_locators_raw: Option<String> = None;
            let mut start_url: Option<String> = None;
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
                    "targetLocators" => {
                        target_locators_raw = Some(v.into_owned());
                    }
                    "startUrl" => {
                        let u = v.trim().to_string();
                        if !u.is_empty() {
                            start_url = Some(u);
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
                let mut actions = parse_recorded_actions(actions_raw.as_deref());
                if actions.is_empty()
                    && let Ok(guard) = tracked_nav.lock()
                {
                    actions = guard.clone();
                }
                let target_locators = parse_element_locators(target_locators_raw.as_deref())
                    .or_else(|| {
                        Some(ElementLocators {
                            css: Some(selector.clone()),
                            ..ElementLocators::default()
                        })
                    });
                let resolved_target = page_url.unwrap_or_else(|| initial_url_for_nav.clone());
                let resolved_start = start_url.unwrap_or_else(|| initial_url_for_nav.clone());
                let payload = ClipperSelectedPayload {
                    widget_id: widget_id_nav.clone(),
                    selector,
                    url: resolved_target.clone(),
                    start_url: resolved_start,
                    target_url: resolved_target,
                    target_locators,
                    actions,
                };
                let _ = app_nav.emit_to("main", "slate:clipper-selected", payload);
            }

            let app_close = app_nav.clone();
            tauri::async_runtime::spawn(async move {
                if let Some(win) = app_close.get_webview_window(PICKER_LABEL) {
                    let _ = win.hide();
                    let _ = win.destroy();
                } else if let Some(win) = app_close.get_window(PICKER_LABEL) {
                    let _ = win.hide();
                    let _ = win.destroy();
                }
                crate::web_panels::invalidate_main_window(&app_close);
            });

            false
        })
        .build()
        .map_err(|e| e.to_string())?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        build_picker_init_script, normalize_picker_url, parse_clip_profile, parse_recorded_actions,
    };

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
    fn parses_legacy_and_v2_recorded_actions() {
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

        // Legacy "input" normalizes to "fill" and synthesizes locators.
        let legacy_input = r##"[{
            "kind": "input",
            "selector": "input[name=\"city\"]",
            "value": "Kyiv",
            "fieldId": "city",
            "fieldName": "city",
            "placeholder": "Enter city"
        }]"##;
        let parsed_input = parse_recorded_actions(Some(legacy_input));
        assert_eq!(parsed_input.len(), 1);
        assert_eq!(parsed_input[0].kind, "fill");
        let loc = parsed_input[0].locators.as_ref().unwrap();
        assert_eq!(loc.id.as_deref(), Some("city"));
        assert_eq!(loc.name.as_deref(), Some("city"));
        assert_eq!(loc.placeholder.as_deref(), Some("Enter city"));
        assert_eq!(loc.css.as_deref(), Some("input[name=\"city\"]"));

        // v2 action with preferText, optional, select label, and empty legacy selector.
        let v2_json = r##"[
            { "kind": "click", "preferText": true, "contextHint": "street", "locators": { "text": "Main St", "tag": "li" } },
            { "kind": "click", "optional": true, "locators": { "ariaLabel": "Close", "tag": "button" } },
            { "kind": "select", "value": "2", "label": "District 2", "locators": { "name": "district" } }
        ]"##;
        let parsed_v2 = parse_recorded_actions(Some(v2_json));
        assert_eq!(parsed_v2.len(), 3);
        assert!(parsed_v2[0].prefer_text);
        assert_eq!(parsed_v2[0].context_hint.as_deref(), Some("street"));
        assert_eq!(parsed_v2[0].text.as_deref(), Some("Main St"));
        assert!(parsed_v2[1].optional);
        assert_eq!(parsed_v2[2].label.as_deref(), Some("District 2"));
    }

    #[test]
    fn parses_clip_profile_and_legacy_fallback() {
        let profile_json = r##"{
            "startUrl": "https://example.com/start",
            "targetUrl": "https://example.com/result",
            "targetLocators": { "id": "schedule-table", "heading": "Outages" },
            "actions": [
                { "kind": "input", "selector": "#city", "value": "Kyiv" }
            ]
        }"##;
        let profile = parse_clip_profile(Some(profile_json), None, None, None).unwrap();
        assert_eq!(profile.start_url.as_deref(), Some("https://example.com/start"));
        assert_eq!(profile.target_url.as_deref(), Some("https://example.com/result"));
        assert_eq!(profile.target_locators.as_ref().unwrap().id.as_deref(), Some("schedule-table"));
        assert_eq!(profile.actions[0].kind, "fill");

        // Legacy fallback when no profile JSON is present.
        let legacy = parse_clip_profile(
            None,
            Some("#table"),
            Some(r##"[{"kind":"input","selector":"#q","value":"abc"}]"##),
            Some("https://example.com/"),
        )
        .unwrap();
        assert_eq!(legacy.start_url.as_deref(), Some("https://example.com/"));
        assert_eq!(legacy.target_locators.as_ref().unwrap().css.as_deref(), Some("#table"));
        assert_eq!(legacy.actions.len(), 1);
        assert_eq!(legacy.actions[0].kind, "fill");

        assert!(parse_clip_profile(None, None, None, None).is_none());
    }

    #[test]
    fn builds_picker_script_without_unreplaced_tokens() {
        let script = build_picker_init_script("en", "https://example.com/start");
        assert!(script.contains("Pick area"));
        assert!(script.contains("__SLATE_PICKER_SYNC__:"));
        assert!(script.contains("isDynamicId"));
        assert!(script.contains("isAutocompleteOption"));
        assert!(script.contains("isOptionalDismiss"));
        assert!(!script.contains("__TXT_PICK__"));
        assert!(!script.contains("__START_URL__"));
    }
}
