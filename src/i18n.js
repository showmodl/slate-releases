import en from './locales/en.js';
import uk from './locales/uk.js';
import ru from './locales/ru.js';

export const SUPPORTED_LANGS = ['en', 'uk', 'ru'];
const STORAGE_KEY = 'slate_lang';
const DICTS = { en, uk, ru };

const listeners = new Set();
let initPromise = null;
let eventBound = false;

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

function lookupKey(dict, key) {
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
  return SUPPORTED_LANGS.map((lang) => lookupKey(DICTS[lang], key)).filter(
    (v) => typeof v === 'string' && v.length > 0,
  );
}

export function t(key, vars = {}) {
  const dict = DICTS[currentLang] || en;
  let template = lookupKey(dict, key);
  if (template === undefined) template = lookupKey(en, key);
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

const AUDIO_DEVICE_CANONICAL_KEYS = {
  speakers: 'speakers',
  headphones: 'headphones',
  headset: 'headset',
  headsetEarphone: 'headset',
  digitalAudio: 'digitalAudio',
  lineOut: 'lineOut',
  microphone: 'microphone',
  headsetMicrophone: 'headsetMicrophone',
};

const AUDIO_DEVICE_PREFIX_MAP = (() => {
  const map = new Map();
  for (const lang of SUPPORTED_LANGS) {
    const group = DICTS[lang]?.audioDevices;
    if (!group || typeof group !== 'object') continue;
    for (const [key, canonical] of Object.entries(AUDIO_DEVICE_CANONICAL_KEYS)) {
      const label = group[key];
      if (typeof label === 'string' && label.trim()) {
        map.set(label.trim().toLowerCase(), canonical);
      }
    }
  }
  return map;
})();

export function localizeAudioDeviceName(rawName) {
  if (typeof rawName !== 'string') return '';
  const trimmed = rawName.trim();
  if (!trimmed) return '';
  const parenIdx = trimmed.indexOf('(');
  const prefix = (parenIdx === -1 ? trimmed : trimmed.slice(0, parenIdx)).trim();
  if (!prefix) return rawName;
  const canonical = AUDIO_DEVICE_PREFIX_MAP.get(prefix.toLowerCase());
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

function setLocalLang(nextLang, { forceApply = false } = {}) {
  const valid = normalizeLang(nextLang);
  if (!valid) return false;
  const changed = valid !== currentLang;
  currentLang = valid;
  saveCachedLang(valid);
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

  if (typeof document !== 'undefined') applyTranslations(document);

  initPromise = (async () => {
    const invoke = typeof window !== 'undefined' ? window.__TAURI__?.core?.invoke : null;
    if (typeof invoke === 'function') {
      try {
        const backendLang = await invoke('get_app_language');
        setLocalLang(backendLang, { forceApply: true });
      } catch {
        // keep cached/fallback language
      }
    }

    const listen = typeof window !== 'undefined' ? window.__TAURI__?.event?.listen : null;
    if (!eventBound && typeof listen === 'function') {
      eventBound = true;
      try {
        await listen('slate://language-changed', (event) => {
          setLocalLang(event?.payload);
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
    setLocalLang(resolved, { forceApply: true });
    return resolved;
  }
  setLocalLang(valid, { forceApply: true });
  return valid;
}
