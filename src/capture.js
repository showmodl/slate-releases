import {
  initI18n,
  t,
  applyTranslations,
  onLanguageChange,
  getBaseSpaceName,
} from './i18n.js';
import { createClipboardTabView } from './clipboard-history.js';

const CUSTOM_SPACES_KEY = 'slate_custom_spaces';
const CAPTURE_PREFS_KEY = 'slate_capture_prefs';
const LAST_WORKSPACE_KEY = 'slate_last_workspace';
const SPACE_THEMES_KEY = 'slate_space_themes';
const DEFAULT_ACCENT = '#6366f1';

function hexToRgbTuple(hex) {
  const clean = hex.slice(1);
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `${r}, ${g}, ${b}`;
}

function syncAccentFromStorage() {
  let accent = DEFAULT_ACCENT;
  try {
    const spaceId = localStorage.getItem(LAST_WORKSPACE_KEY);
    const raw = localStorage.getItem(SPACE_THEMES_KEY);
    if (spaceId && raw) {
      const parsed = JSON.parse(raw);
      const candidate = parsed?.[spaceId]?.accent;
      if (typeof candidate === 'string' && /^#[0-9a-f]{6}$/i.test(candidate)) {
        accent = candidate;
      }
    }
  } catch {
    // fallback to default accent
  }
  const rootStyle = document.documentElement.style;
  rootStyle.setProperty('--accent', accent);
  rootStyle.setProperty('--accent-rgb', hexToRgbTuple(accent));
}

document.addEventListener('DOMContentLoaded', () => {
  const shell = document.querySelector('.capture-shell');
  const tabNoteBtn = document.getElementById('qp-tab-note');
  const tabClipBtn = document.getElementById('qp-tab-clipboard');
  const clipCountBadge = document.getElementById('qp-clip-count');
  const closeBtn = document.getElementById('qp-close-btn');
  const panelNote = document.getElementById('qp-panel-note');
  const panelClip = document.getElementById('qp-panel-clipboard');
  const typeBtns = Array.from(document.querySelectorAll('.capture-type-btn'));
  const spaceSelect = document.getElementById('capture-space');
  const input = document.getElementById('capture-input');
  const saveBtn = document.getElementById('capture-save-btn');

  let currentType = 'note';
  let activeTab = 'note';

  const invoke = (cmd, args = {}) => {
    const fn = window.__TAURI__?.core?.invoke;
    return typeof fn === 'function' ? fn(cmd, args) : Promise.resolve();
  };

  const loadPrefs = () => {
    try {
      const raw = localStorage.getItem(CAPTURE_PREFS_KEY);
      if (!raw) return { targetType: 'note', spaceId: 'study' };
      const parsed = JSON.parse(raw);
      return {
        targetType: parsed?.targetType === 'checklist' ? 'checklist' : 'note',
        spaceId: typeof parsed?.spaceId === 'string' && parsed.spaceId ? parsed.spaceId : 'study',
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

  const updateClipCount = (count) => {
    if (!clipCountBadge) return;
    const n = Number(count) || 0;
    clipCountBadge.hidden = n <= 0;
    clipCountBadge.textContent = String(n);
  };

  const syncSaveBtnState = () => {
    if (saveBtn) saveBtn.disabled = !input.value.trim();
  };

  const submitNote = () => {
    const text = input.value.trim();
    if (!text) return;
    const spaceId = spaceSelect.value || 'study';
    savePrefs(currentType, spaceId);
    input.value = '';
    syncSaveBtnState();
    invoke('submit_quick_capture', {
      spaceId,
      targetType: currentType,
      text,
    });
  };

  const clipView = createClipboardTabView({
    container: panelClip,
    invoke,
    onCopyDone: () => {
      invoke('hide_quick_capture', { restoreFocus: true });
    },
    onSendToNote: (text) => {
      input.value = String(text || '').trim();
      syncSaveBtnState();
      switchTab('note', { notifyRust: true, focus: true });
      requestAnimationFrame(() => {
        input.focus();
        const len = input.value.length;
        input.setSelectionRange(len, len);
      });
    },
    onCountChange: updateClipCount,
  });

  const switchTab = (nextTab, { notifyRust = true, focus = true } = {}) => {
    activeTab = nextTab === 'clipboard' ? 'clipboard' : 'note';
    const isClip = activeTab === 'clipboard';

    tabNoteBtn?.classList.toggle('is-active', !isClip);
    tabNoteBtn?.setAttribute('aria-selected', !isClip ? 'true' : 'false');
    tabClipBtn?.classList.toggle('is-active', isClip);
    tabClipBtn?.setAttribute('aria-selected', isClip ? 'true' : 'false');

    if (panelNote) panelNote.hidden = isClip;
    if (panelClip) panelClip.hidden = !isClip;

    if (notifyRust) {
      invoke('set_quick_capture_mode', { tab: activeTab }).catch(() => {});
    }

    if (isClip) {
      clipView.refresh();
      if (focus) clipView.focusSearch();
    } else if (focus) {
      requestAnimationFrame(() => input.focus());
    }
  };

  const prepareForOpen = (tab = 'note', clearNoteText = false, replayAnim = false) => {
    document.body.classList.remove('slate-sleeping');
    syncAccentFromStorage();
    const prefs = loadPrefs();
    setActiveType(prefs.targetType);
    populateSpaces(prefs.spaceId);
    if (clearNoteText) input.value = '';
    syncSaveBtnState();
    if (replayAnim && shell) {
      shell.classList.remove('is-entering');
      void shell.offsetWidth;
      shell.classList.add('is-entering');
    }
    switchTab(tab, { notifyRust: false, focus: true });
    if (tab !== 'clipboard') {
      clipView.refresh();
    }
  };

  syncAccentFromStorage();
  applyTranslations(document);
  document.title = t('capture.title');
  const prefs = loadPrefs();
  setActiveType(prefs.targetType);
  populateSpaces(prefs.spaceId);
  syncSaveBtnState();
  initI18n();
  onLanguageChange(() => {
    applyTranslations(document);
    document.title = t('capture.title');
    populateSpaces();
    clipView.refreshLanguage();
  });

  document.addEventListener('visibilitychange', () => {
    document.body.classList.toggle('slate-sleeping', document.visibilityState === 'hidden');
  });

  window.addEventListener('storage', (ev) => {
    if (ev.key === LAST_WORKSPACE_KEY || ev.key === SPACE_THEMES_KEY) {
      syncAccentFromStorage();
    }
  });

  closeBtn?.addEventListener('click', () => {
    invoke('hide_quick_capture', { restoreFocus: true });
  });
  tabNoteBtn?.addEventListener('click', () => switchTab('note'));
  tabClipBtn?.addEventListener('click', () => switchTab('clipboard'));
  saveBtn?.addEventListener('click', submitNote);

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

  input.addEventListener('input', syncSaveBtnState);

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.altKey && (e.ctrlKey || !e.shiftKey)) {
      e.preventDefault();
      submitNote();
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      invoke('hide_quick_capture', { restoreFocus: true });
      return;
    }
    if (e.ctrlKey && e.key === 'Tab') {
      e.preventDefault();
      switchTab(activeTab === 'note' ? 'clipboard' : 'note');
      return;
    }
    if (e.altKey && (e.code === 'Digit1' || e.key === '1')) {
      e.preventDefault();
      switchTab('note');
      return;
    }
    if (e.altKey && (e.code === 'Digit2' || e.key === '2')) {
      e.preventDefault();
      switchTab('clipboard');
      return;
    }
    if (activeTab === 'clipboard') {
      clipView.handleKeyDown(e);
    }
  });

  const listen = window.__TAURI__?.event?.listen;
  if (typeof listen === 'function') {
    listen('slate:capture-open', (ev) => {
      const requestedTab = ev?.payload?.tab === 'clipboard' ? 'clipboard' : 'note';
      prepareForOpen(requestedTab, requestedTab === 'note', true);
    });
    listen('slate://clipboard-updated', () => {
      clipView.refresh();
    });
  }
});
