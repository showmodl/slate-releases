import { initI18n, t, applyTranslations, onLanguageChange } from './i18n.js';

const OCR_LANG_KEY = 'slate_ocr_lang';
const OCR_MODE_KEY = 'slate_ocr_mode';
const MIN_SELECTION_PX = 10;

document.addEventListener('DOMContentLoaded', async () => {
  const stage = document.getElementById('ocr-stage');
  const veil = document.getElementById('ocr-veil');
  const selBox = document.getElementById('ocr-selection');
  const dimsEl = document.getElementById('ocr-dims');
  const hudEl = document.getElementById('ocr-hud');
  const langSelect = document.getElementById('ocr-lang-select');
  const modeCopyBtn = document.getElementById('ocr-mode-copy');
  const modeTranslateBtn = document.getElementById('ocr-mode-translate');

  const invoke = (cmd, args = {}) => {
    const fn = window.__TAURI__?.core?.invoke;
    return typeof fn === 'function' ? fn(cmd, args) : Promise.resolve();
  };

  let dragging = false;
  let startX = 0;
  let startY = 0;
  let curRect = null;
  let availableLangs = [];

  const getSelectedLang = () => {
    try {
      return localStorage.getItem(OCR_LANG_KEY) || 'auto';
    } catch {
      return 'auto';
    }
  };

  const setSelectedLang = (val) => {
    try {
      localStorage.setItem(OCR_LANG_KEY, val || 'auto');
    } catch {
      // ignore storage errors
    }
  };

  const getSelectedMode = () => {
    try {
      return localStorage.getItem(OCR_MODE_KEY) === 'translate' ? 'translate' : 'copy';
    } catch {
      return 'copy';
    }
  };

  const applyModeVisuals = (mode) => {
    const isTr = mode === 'translate';
    document.body.classList.toggle('is-translate-mode', isTr);
    modeCopyBtn?.classList.toggle('is-active', !isTr);
    modeTranslateBtn?.classList.toggle('is-active', isTr);
  };

  const setSelectedMode = (mode) => {
    const clean = mode === 'translate' ? 'translate' : 'copy';
    try {
      localStorage.setItem(OCR_MODE_KEY, clean);
    } catch {
      // ignore storage errors
    }
    applyModeVisuals(clean);
  };
  applyModeVisuals(getSelectedMode());

  const shortLangCode = (tag) => {
    const clean = String(tag || '').trim();
    const base = clean.split('-')[0] || clean;
    return base.toUpperCase();
  };

  const populateLangSelect = (langs) => {
    if (Array.isArray(langs)) availableLangs = langs;
    if (!langSelect) return;
    if (availableLangs.length <= 1) {
      langSelect.hidden = true;
      langSelect.replaceChildren();
      return;
    }

    const saved = getSelectedLang();
    langSelect.replaceChildren();
    const autoOpt = document.createElement('option');
    autoOpt.value = 'auto';
    autoOpt.textContent = t('ocr.langAuto');
    langSelect.appendChild(autoOpt);

    for (const item of availableLangs) {
      if (!item?.tag) continue;
      const opt = document.createElement('option');
      opt.value = item.tag;
      opt.textContent = shortLangCode(item.tag);
      opt.title = item.displayName || item.tag;
      langSelect.appendChild(opt);
    }
    const valid = saved === 'auto' || availableLangs.some((l) => l.tag === saved);
    langSelect.value = valid ? saved : 'auto';
    langSelect.hidden = false;
  };

  const resetVisuals = () => {
    dragging = false;
    curRect = null;
    if (veil) veil.hidden = false;
    if (selBox) selBox.hidden = true;
    if (dimsEl) dimsEl.hidden = true;
  };

  const updateSelectionRect = (x1, y1, x2, y2) => {
    const left = Math.max(0, Math.min(x1, x2));
    const top = Math.max(0, Math.min(y1, y2));
    const right = Math.min(window.innerWidth, Math.max(x1, x2));
    const bottom = Math.min(window.innerHeight, Math.max(y1, y2));
    const w = Math.max(0, right - left);
    const h = Math.max(0, bottom - top);
    curRect = { left, top, w, h };

    if (veil) veil.hidden = true;
    if (selBox) {
      selBox.hidden = false;
      selBox.style.left = `${left}px`;
      selBox.style.top = `${top}px`;
      selBox.style.width = `${w}px`;
      selBox.style.height = `${h}px`;
    }
    if (dimsEl) {
      dimsEl.hidden = w < 2 || h < 2;
      dimsEl.textContent = `${Math.round(w)} × ${Math.round(h)}`;
      const chipTop = top >= 28 ? top - 26 : Math.min(window.innerHeight - 26, bottom + 6);
      const chipLeft = Math.min(Math.max(4, left), Math.max(4, window.innerWidth - 96));
      dimsEl.style.left = `${chipLeft}px`;
      dimsEl.style.top = `${chipTop}px`;
    }
  };

  const cancel = () => {
    resetVisuals();
    invoke('cancel_screen_ocr').catch(() => {});
  };

  hudEl?.addEventListener('pointerdown', (e) => e.stopPropagation());
  hudEl?.addEventListener('mousedown', (e) => e.stopPropagation());
  hudEl?.addEventListener('click', (e) => e.stopPropagation());
  langSelect?.addEventListener('change', () => setSelectedLang(langSelect.value));
  modeCopyBtn?.addEventListener('click', () => setSelectedMode('copy'));
  modeTranslateBtn?.addEventListener('click', () => setSelectedMode('translate'));

  stage?.addEventListener('pointerdown', (e) => {
    if (e.button === 2) {
      e.preventDefault();
      cancel();
      return;
    }
    if (e.button !== 0) return;
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    updateSelectionRect(startX, startY, startX, startY);
  });

  window.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    updateSelectionRect(startX, startY, e.clientX, e.clientY);
  });

  window.addEventListener('pointerup', (e) => {
    if (!dragging) return;
    if (e.button !== 0) return;
    updateSelectionRect(startX, startY, e.clientX, e.clientY);
    const rect = curRect;
    resetVisuals();

    if (!rect || rect.w < MIN_SELECTION_PX || rect.h < MIN_SELECTION_PX) {
      cancel();
      return;
    }

    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    const cmd =
      getSelectedMode() === 'translate' ? 'complete_screen_ocr_translate' : 'complete_screen_ocr';
    invoke(cmd, {
      normX: rect.left / vw,
      normY: rect.top / vh,
      normW: rect.w / vw,
      normH: rect.h / vh,
      lang: getSelectedLang(),
    }).catch(() => {});
  });

  window.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    cancel();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      setSelectedMode(getSelectedMode() === 'translate' ? 'copy' : 'translate');
    }
  });

  await initI18n();
  applyTranslations(document);
  onLanguageChange(() => {
    applyTranslations(document);
    populateLangSelect(availableLangs);
  });

  invoke('get_ocr_languages')
    .then((langs) => populateLangSelect(langs))
    .catch(() => {});

  const listen = window.__TAURI__?.event?.listen;
  if (typeof listen === 'function') {
    listen('slate://ocr-overlay-opened', (ev) => {
      resetVisuals();
      applyModeVisuals(getSelectedMode());
      applyTranslations(document);
      populateLangSelect(ev?.payload?.languages || availableLangs);
    });
  }
});
