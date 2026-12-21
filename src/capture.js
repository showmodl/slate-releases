import {
  initI18n,
  t,
  applyTranslations,
  onLanguageChange,
  getBaseSpaceName,
} from './i18n.js';

const CUSTOM_SPACES_KEY = 'slate_custom_spaces';
const CAPTURE_PREFS_KEY = 'slate_capture_prefs';

document.addEventListener('DOMContentLoaded', () => {
  const shell = document.querySelector('.capture-shell');
  const typeBtns = Array.from(document.querySelectorAll('.capture-type-btn'));
  const spaceSelect = document.getElementById('capture-space');
  const input = document.getElementById('capture-input');

  let currentType = 'note';

  const loadPrefs = () => {
    try {
      const raw = localStorage.getItem(CAPTURE_PREFS_KEY);
      if (!raw) return { targetType: 'note', spaceId: 'study' };
      const parsed = JSON.parse(raw);
      return {
        targetType: parsed?.targetType === 'checklist' ? 'checklist' : 'note',
        spaceId: typeof parsed?.spaceId === 'string' && parsed.spaceId ? parsed.spaceId : 'study'
      };
    } catch {
      return { targetType: 'note', spaceId: 'study' };
    }
  };

  const savePrefs = (targetType, spaceId) => {
    try {
      localStorage.setItem(CAPTURE_PREFS_KEY, JSON.stringify({ targetType, spaceId }));
    } catch {
      // ignore storage failure
    }
  };

  const loadAvailableSpaces = () => {
    const custom = [];
    try {
      const raw = localStorage.getItem(CUSTOM_SPACES_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const s of parsed) {
            if (s && typeof s.id === 'string' && typeof s.name === 'string' && s.id && s.name) {
              custom.push({ id: s.id, name: s.name });
            }
          }
        }
      }
    } catch {
      // ignore invalid JSON
    }
    return [
      { id: 'study', name: getBaseSpaceName('study') },
      { id: 'work', name: getBaseSpaceName('work') },
      ...custom,
    ];
  };

  const setActiveType = (nextType) => {
    currentType = nextType === 'checklist' ? 'checklist' : 'note';
    for (const btn of typeBtns) {
      btn.classList.toggle('active', btn.dataset.type === currentType);
    }
  };

  const populateSpaces = (preferredId) => {
    const list = loadAvailableSpaces();
    const prevValue = preferredId || spaceSelect.value || loadPrefs().spaceId;
    spaceSelect.replaceChildren();
    for (const space of list) {
      const opt = document.createElement('option');
      opt.value = space.id;
      opt.textContent = space.name;
      spaceSelect.appendChild(opt);
    }
    const exists = list.some((s) => s.id === prevValue);
    spaceSelect.value = exists ? prevValue : 'study';
  };

  const prepareForInput = (clearText, replayAnim = false) => {
    const prefs = loadPrefs();
    setActiveType(prefs.targetType);
    populateSpaces(prefs.spaceId);
    if (clearText) input.value = '';
    if (replayAnim && shell) {
      shell.classList.remove('is-entering');
      void shell.offsetWidth;
      shell.classList.add('is-entering');
    }
    requestAnimationFrame(() => input.focus());
  };

  applyTranslations(document);
  document.title = t('capture.title');
  const prefs = loadPrefs();
  setActiveType(prefs.targetType);
  populateSpaces(prefs.spaceId);
  initI18n();
  onLanguageChange(() => {
    applyTranslations(document);
    document.title = t('capture.title');
    populateSpaces();
  });

  for (const btn of typeBtns) {
    btn.addEventListener('click', () => {
      setActiveType(btn.dataset.type);
      savePrefs(currentType, spaceSelect.value);
      input.focus();
    });
  }

  spaceSelect.addEventListener('change', () => {
    savePrefs(currentType, spaceSelect.value);
    input.focus();
  });

  const invoke = (cmd, args = {}) => {
    const fn = window.__TAURI__?.core?.invoke;
    return typeof fn === 'function' ? fn(cmd, args) : Promise.resolve();
  };

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      invoke('hide_quick_capture');
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      const spaceId = spaceSelect.value || 'study';
      savePrefs(currentType, spaceId);
      input.value = '';
      invoke('submit_quick_capture', {
        spaceId,
        targetType: currentType,
        text
      });
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      invoke('hide_quick_capture');
    }
  });

  window.addEventListener('focus', () => {
    prepareForInput(false);
  });

  const listen = window.__TAURI__?.event?.listen;
  if (typeof listen === 'function') {
    listen('slate:capture-open', () => {
      prepareForInput(true, true);
    });
  }
});
