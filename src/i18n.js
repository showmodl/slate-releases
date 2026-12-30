import { AUDIO_DEVICE_PREFIX_MAP, BUILTIN_TITLE_VARIANTS } from './locales/shared-meta.js';

export const SUPPORTED_LANGS = ['en', 'uk', 'ru'];
const STORAGE_KEY = 'slate_lang';

const loadedLocales = new Map();
const loadingPromises = new Map();
const listeners = new Set();
let initPromise = null;
let eventBound = false;
let fallbackLoadStarted = false;

function normalizeLang(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  return SUPPORTED_LANGS.includes(clean) ? clean : null;
}

function readCachedLang() {
  try {
    return normalizeLang(localStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

function saveCachedLang(lang) {
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    // ignore storage errors
  }
}

let currentLang = readCachedLang() || 'en';

export async function ensureLocaleLoaded(lang) {
  const safeLang = normalizeLang(lang) || 'en';
  if (loadedLocales.has(safeLang)) {
    return loadedLocales.get(safeLang);
  }
  if (loadingPromises.has(safeLang)) {
    return loadingPromises.get(safeLang);
  }
  const promise = import(`./locales/${safeLang}.js`)
    .then((mod) => {
      const dict = mod?.default && typeof mod.default === 'object' ? mod.default : {};
      loadedLocales.set(safeLang, dict);
      return dict;
    })
    .finally(() => {
      loadingPromises.delete(safeLang);
    });
  loadingPromises.set(safeLang, promise);
  return promise;
}

function lookupKey(dict, key) {
  if (!dict) return undefined;
  const parts = String(key || '').split('.');
  let cur = dict;
  for (const part of parts) {
    if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, part)) {
      cur = cur[part];
    } else {
      return undefined;
    }
  }
  return typeof cur === 'string' ? cur : undefined;
}

export function getLang() {
  return currentLang;
}

export function getAllTranslations(key) {
  const out = new Set(BUILTIN_TITLE_VARIANTS[key] || []);
  for (const dict of loadedLocales.values()) {
    const val = lookupKey(dict, key);
    if (typeof val === 'string' && val.length > 0) {
      out.add(val);
    }
  }
  return Array.from(out);
}

export function t(key, vars = {}) {
  const activeDict = loadedLocales.get(currentLang);
  let template = lookupKey(activeDict, key);
  if (template === undefined && currentLang !== 'en') {
    const enDict = loadedLocales.get('en');
    if (enDict) {
      template = lookupKey(enDict, key);
    } else if (!fallbackLoadStarted) {
      fallbackLoadStarted = true;
      ensureLocaleLoaded('en')
        .then(() => {
          if (typeof document !== 'undefined') applyTranslations(document);
          notifySubscribers();
        })
        .catch(() => {
          fallbackLoadStarted = false;
        });
    }
  }
  if (template === undefined) return String(key);
  if (!vars || typeof vars !== 'object') return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) && vars[name] !== undefined && vars[name] !== null
      ? String(vars[name])
      : match,
  );
}

export function getBaseSpaceName(spaceId) {
  if (spaceId === 'games') return t('spaces.games');
  if (spaceId === 'study') return t('spaces.study');
  if (spaceId === 'work') return t('spaces.work');
  return String(spaceId || '');
}

export function localizeAudioDeviceName(rawName) {
  if (typeof rawName !== 'string') return '';
  const trimmed = rawName.trim();
  if (!trimmed) return '';
  const parenIdx = trimmed.indexOf('(');
  const prefix = (parenIdx === -1 ? trimmed : trimmed.slice(0, parenIdx)).trim();
  if (!prefix) return rawName;
  const canonical = AUDIO_DEVICE_PREFIX_MAP[prefix.toLowerCase()];
  if (!canonical) return rawName;
  const localized = t(`audioDevices.${canonical}`);
  if (parenIdx === -1) return localized;
  return `${localized} ${trimmed.slice(parenIdx)}`;
}

export function applyTranslations(root = typeof document !== 'undefined' ? document : null) {
  if (!root) return;
  if (typeof document !== 'undefined' && root === document && document.documentElement) {
    document.documentElement.lang = currentLang;
  }
  root.querySelectorAll?.('[data-i18n]').forEach((el) => {
    const key = el.getAttribute('data-i18n');
    if (!key) return;
    if (el.children.length > 0) {
      console.warn(`Slate i18n: skipping data-i18n="${key}" on non-leaf element`, el);
      return;
    }
    el.textContent = t(key);
  });
  root.querySelectorAll?.('[data-i18n-title]').forEach((el) => {
    const key = el.getAttribute('data-i18n-title');
    if (key) el.setAttribute('title', t(key));
  });
  root.querySelectorAll?.('[data-i18n-placeholder]').forEach((el) => {
    const key = el.getAttribute('data-i18n-placeholder');
    if (key) el.setAttribute('placeholder', t(key));
  });
  root.querySelectorAll?.('[data-i18n-aria]').forEach((el) => {
    const key = el.getAttribute('data-i18n-aria');
    if (key) el.setAttribute('aria-label', t(key));
  });
}

function notifySubscribers() {
  for (const fn of Array.from(listeners)) {
    try {
      if (fn(currentLang) === false) listeners.delete(fn);
    } catch (err) {
      console.warn('Slate i18n listener error:', err);
    }
  }
}

async function switchLocalLang(nextLang, { forceApply = false, evictInactive = true } = {}) {
  const valid = normalizeLang(nextLang);
  if (!valid) return false;
  await ensureLocaleLoaded(valid);
  const changed = valid !== currentLang;
  currentLang = valid;
  saveCachedLang(valid);
  if (evictInactive) {
    for (const key of Array.from(loadedLocales.keys())) {
      if (key !== valid) {
        loadedLocales.delete(key);
        if (key === 'en') fallbackLoadStarted = false;
      }
    }
  }
  if ((changed || forceApply) && typeof document !== 'undefined') {
    applyTranslations(document);
  }
  if (changed) {
    notifySubscribers();
  }
  return changed;
}

export function onLanguageChange(callback) {
  if (typeof callback !== 'function') return () => {};
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}

export function initI18n() {
  if (initPromise) return initPromise;

  initPromise = (async () => {
    let targetLang = readCachedLang() || 'en';
    const invoke = typeof window !== 'undefined' ? window.__TAURI__?.core?.invoke : null;
    if (typeof invoke === 'function') {
      try {
        const backendLang = normalizeLang(await invoke('get_app_language'));
        if (backendLang) targetLang = backendLang;
      } catch {
        // keep cached/fallback language
      }
    }

    await ensureLocaleLoaded(targetLang);
    await switchLocalLang(targetLang, { forceApply: true, evictInactive: true });

    const listen = typeof window !== 'undefined' ? window.__TAURI__?.event?.listen : null;
    if (!eventBound && typeof listen === 'function') {
      eventBound = true;
      try {
        await listen('slate://language-changed', (event) => {
          switchLocalLang(event?.payload, { evictInactive: true }).catch(() => {});
        });
      } catch {
        eventBound = false;
      }
    }

    return currentLang;
  })();

  return initPromise;
}

export async function setLanguage(lang) {
  const valid = normalizeLang(lang);
  if (!valid) {
    throw new Error(`Unsupported language: ${lang}`);
  }
  const invoke = typeof window !== 'undefined' ? window.__TAURI__?.core?.invoke : null;
  if (typeof invoke === 'function') {
    const saved = await invoke('set_app_language', { language: valid });
    const resolved = normalizeLang(saved) || valid;
    await switchLocalLang(resolved, { forceApply: true, evictInactive: true });
    return resolved;
  }
  await switchLocalLang(valid, { forceApply: true, evictInactive: true });
  return valid;
}
