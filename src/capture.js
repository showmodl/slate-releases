import {
  initI18n,
  t,
  applyTranslations,
  onLanguageChange,
} from './i18n.js';
import { loadSpaces, getSpaceDisplayName, isPureGamesSpace } from './spaces.js';
import { createClipboardTabView } from './clipboard-history.js';
import { createCommandPaletteView } from './command-palette.js';
import { initSurface } from './surface.js';
import { initDiagnosticsLogger } from './diagnostics-logger.js';

initDiagnosticsLogger({ windowLabel: 'quick_capture' });

const DEFAULT_TAB_ORDER = ['palette', 'note', 'clipboard'];
const TAB_ORDER_KEY = 'slate_capture_tab_order';

function loadTabOrder() {
  try {
    const raw = localStorage.getItem(TAB_ORDER_KEY);
    if (!raw) return [...DEFAULT_TAB_ORDER];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_TAB_ORDER];
    const order = [];
    for (const item of parsed) {
      if (typeof item === 'string' && DEFAULT_TAB_ORDER.includes(item) && !order.includes(item)) {
        order.push(item);
      }
    }
    for (const fallback of DEFAULT_TAB_ORDER) {
      if (!order.includes(fallback)) order.push(fallback);
    }
    return order;
  } catch {
    return [...DEFAULT_TAB_ORDER];
  }
}

function saveTabOrder(order) {
  try {
    localStorage.setItem(TAB_ORDER_KEY, JSON.stringify(order));
  } catch {
    // ignore storage errors
  }
}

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

document.addEventListener('DOMContentLoaded', async () => {
  await initI18n();
  const shell = document.querySelector('.capture-shell');
  const headerEl = document.querySelector('.qp-header');
  const tabsContainer = document.querySelector('.qp-tabs');
  const tabPaletteBtn = document.getElementById('qp-tab-palette');
  const tabNoteBtn = document.getElementById('qp-tab-note');
  const tabClipBtn = document.getElementById('qp-tab-clipboard');
  const tabButtons = {
    palette: tabPaletteBtn,
    note: tabNoteBtn,
    clipboard: tabClipBtn,
  };
  const clipCountBadge = document.getElementById('qp-clip-count');
  const closeBtn = document.getElementById('qp-close-btn');
  const panelPalette = document.getElementById('qp-panel-palette');
  const panelNote = document.getElementById('qp-panel-note');
  const panelClip = document.getElementById('qp-panel-clipboard');
  const typeBtns = Array.from(document.querySelectorAll('.capture-type-btn'));
  const spaceSelect = document.getElementById('capture-space');
  const input = document.getElementById('capture-input');
  const saveBtn = document.getElementById('capture-save-btn');

  const invoke = (cmd, args = {}) => {
    const fn = window.__TAURI__?.core?.invoke;
    return typeof fn === 'function' ? fn(cmd, args) : Promise.resolve();
  };
  const emit = (event, payload) => {
    const fn = window.__TAURI__?.event?.emit;
    return typeof fn === 'function' ? fn(event, payload) : Promise.resolve();
  };
  const CAPTURE_HIDE_MS = 135;
  let hideAnimTimer = null;

  const parkShellHidden = () => {
    if (!shell) return;
    shell.classList.remove('is-entering', 'is-closing');
    shell.classList.add('is-parked');
  };

  const hidePanel = (restoreFocus = true, { immediate = false } = {}) => {
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (immediate || reduced) {
      if (hideAnimTimer !== null) {
        clearTimeout(hideAnimTimer);
        hideAnimTimer = null;
      }
      parkShellHidden();
      return invoke('hide_quick_capture', {
        restoreFocus: Boolean(restoreFocus),
        immediate: true,
      }).catch(() => {
        window.__TAURI__?.window?.getCurrentWindow?.()?.hide?.();
        window.__TAURI__?.webviewWindow?.getCurrentWebviewWindow?.()?.hide?.();
      });
    }
    return invoke('hide_quick_capture', {
      restoreFocus: Boolean(restoreFocus),
      immediate: false,
    }).catch(() => {
      parkShellHidden();
      window.__TAURI__?.window?.getCurrentWindow?.()?.hide?.();
      window.__TAURI__?.webviewWindow?.getCurrentWebviewWindow?.()?.hide?.();
    });
  };

  const stopCloseDrag = (e) => {
    e.stopPropagation();
  };
  closeBtn?.addEventListener('pointerdown', stopCloseDrag);
  closeBtn?.addEventListener('mousedown', stopCloseDrag);
  closeBtn?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    hidePanel();
  });

  const DRAG_IGNORE_SELECTOR =
    'button, input, textarea, select, option, a, [role="tab"], [role="option"], [role="listbox"], .qp-tabs, .qp-close-btn, .pal-list, .clip-list, .pal-item, .clip-card, .capture-input, .capture-space-select, .capture-type-btn, .capture-save-btn';

  const isWindowDragZone = (ev) => {
    const target = ev.target;
    if (!(target instanceof Element)) return false;
    if (target.closest(DRAG_IGNORE_SELECTOR)) return false;
    if (ev.offsetX > target.clientWidth || ev.offsetY > target.clientHeight) return false;
    return (
      Boolean(target.closest('.qp-header')) ||
      target === shell ||
      target.classList.contains('capture-bottom')
    );
  };

  const clearDraggingClass = () => {
    headerEl?.classList.remove('is-window-dragging');
  };

  shell?.addEventListener('pointerdown', (downEvent) => {
    if (
      downEvent.button !== 0 ||
      downEvent.ctrlKey ||
      downEvent.altKey ||
      downEvent.metaKey ||
      downEvent.detail >= 2 ||
      !isWindowDragZone(downEvent)
    ) {
      return;
    }

    const startX = downEvent.clientX;
    const startY = downEvent.clientY;
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
    };
    const onEnd = () => {
      cleanup();
      clearDraggingClass();
    };
    const onMove = (moveEv) => {
      if ((moveEv.buttons & 1) === 0) {
        onEnd();
        return;
      }
      if (Math.hypot(moveEv.clientX - startX, moveEv.clientY - startY) < 3) return;
      cleanup();
      headerEl?.classList.add('is-window-dragging');
      const win =
        window.__TAURI__?.window?.getCurrentWindow?.() ||
        window.__TAURI__?.webviewWindow?.getCurrentWebviewWindow?.();
      const dragPromise = win?.startDragging?.();
      if (dragPromise && typeof dragPromise.finally === 'function') {
        dragPromise.catch(() => {}).finally(clearDraggingClass);
      } else {
        window.addEventListener('pointerup', clearDraggingClass, { once: true });
        window.addEventListener('blur', clearDraggingClass, { once: true });
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  });

  shell?.addEventListener('dblclick', (ev) => {
    if (!isWindowDragZone(ev)) return;
    ev.preventDefault();
    invoke('reset_quick_capture_position').catch(() => {});
  });

  let tabOrder = loadTabOrder();
  let currentType = 'note';
  let activeTab = tabOrder[0];
  let clipboardAutoPaste = true;
  let suppressNextTabClick = false;
  let suppressClickTimer = null;
  let lastOpenSeq = 0;
  let lastUserTabSwitchAt = 0;

  const refreshClipboardAutoPasteSetting = () => {
    invoke('get_app_settings')
      .then((cfg) => {
        if (typeof cfg?.clipboard_auto_paste === 'boolean') {
          clipboardAutoPaste = cfg.clipboard_auto_paste;
        }
      })
      .catch(() => {});
  };

  const applyTabOrderDom = () => {
    if (!tabsContainer) return;
    for (const key of tabOrder) {
      const btn = tabButtons[key];
      if (btn) tabsContainer.appendChild(btn);
    }
  };
  applyTabOrderDom();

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
    const all = loadSpaces();
    const modular = all.filter((s) => !isPureGamesSpace(s));
    const list = modular.length > 0 ? modular : all;
    return list.map((s) => ({ id: s.id, name: getSpaceDisplayName(s) }));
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
    spaceSelect.value = exists ? prevValue : (list[0]?.id || 'study');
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

  const paletteView = createCommandPaletteView({
    container: panelPalette,
    shellEl: shell,
    invoke,
    emit,
    onClose: (restoreFocus) =>
      hidePanel(Boolean(restoreFocus), { immediate: restoreFocus === false }),
  });

  const clipView = createClipboardTabView({
    container: panelClip,
    invoke,
    getAutoPaste: () => clipboardAutoPaste,
    onCopyDone: ({ autoPasted } = {}) => {
      if (!autoPasted) hidePanel(true);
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

  const normalizeTab = (raw) => {
    if (raw === 'palette' || raw === 'note' || raw === 'clipboard') return raw;
    return tabOrder[0];
  };

  const switchTab = (nextTab, { notifyRust = true, focus = true, animatePanel = false } = {}) => {
    const prevTab = activeTab;
    activeTab = normalizeTab(nextTab);
    const isPal = activeTab === 'palette';
    const isNote = activeTab === 'note';
    const isClip = activeTab === 'clipboard';

    tabPaletteBtn?.classList.toggle('is-active', isPal);
    tabPaletteBtn?.setAttribute('aria-selected', isPal ? 'true' : 'false');
    tabNoteBtn?.classList.toggle('is-active', isNote);
    tabNoteBtn?.setAttribute('aria-selected', isNote ? 'true' : 'false');
    tabClipBtn?.classList.toggle('is-active', isClip);
    tabClipBtn?.setAttribute('aria-selected', isClip ? 'true' : 'false');

    if (panelPalette) panelPalette.hidden = !isPal;
    if (panelNote) panelNote.hidden = !isNote;
    if (panelClip) panelClip.hidden = !isClip;

    if (animatePanel && prevTab !== activeTab) {
      const shownPanel = isPal ? panelPalette : isClip ? panelClip : panelNote;
      if (shownPanel) {
        shownPanel.classList.remove('is-panel-entering');
        void shownPanel.offsetWidth;
        shownPanel.classList.add('is-panel-entering');
      }
    }

    if (notifyRust) {
      invoke('set_quick_capture_mode', { tab: activeTab }).catch(() => {});
    }

    if (isPal) {
      clipView.closeQr();
      paletteView.prepareOpen();
    } else if (isClip) {
      clipView.closeQr();
      clipView.refresh();
      if (focus) clipView.focusSearch();
    } else if (focus) {
      clipView.closeQr();
      requestAnimationFrame(() => input.focus());
    }
  };

  const prepareForOpen = (
    tab = tabOrder[0],
    clearNoteText = false,
    replayAnim = false,
    notifyRust = false,
  ) => {
    if (hideAnimTimer !== null) {
      clearTimeout(hideAnimTimer);
      hideAnimTimer = null;
    }
    const resolved = normalizeTab(tab);
    document.body.classList.remove('slate-sleeping');
    syncAccentFromStorage();
    refreshClipboardAutoPasteSetting();
    const prefs = loadPrefs();
    setActiveType(prefs.targetType);
    populateSpaces(prefs.spaceId);
    if (clearNoteText) input.value = '';
    syncSaveBtnState();
    if (shell) {
      shell.classList.remove('is-closing', 'is-parked');
      if (replayAnim) {
        shell.classList.remove('is-entering');
        void shell.offsetWidth;
        shell.classList.add('is-entering');
      }
    }
    switchTab(resolved, { notifyRust, focus: true });
    if (resolved !== 'clipboard') {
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
  refreshClipboardAutoPasteSetting();
  initSurface({ windowKind: 'palette' });
  onLanguageChange(() => {
    applyTranslations(document);
    document.title = t('capture.title');
    populateSpaces();
    paletteView.refreshLanguage();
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
  window.__TAURI__?.event?.listen?.('slate://theme-accent-changed', () => {
    syncAccentFromStorage();
  });
  window.__TAURI__?.event?.listen?.('slate://file-index-ready', () => {
    if (document.visibilityState === 'hidden' || activeTab !== 'palette') return;
    const palInput = panelPalette?.querySelector('.pal-search-input');
    if (palInput && palInput.value.trim().length >= 2) {
      palInput.dispatchEvent(new Event('input'));
    }
  });

  const bindTabButton = (tabKey, btn) => {
    if (!btn) return;
    btn.addEventListener('click', (e) => {
      if (suppressNextTabClick) {
        suppressNextTabClick = false;
        e.preventDefault();
        return;
      }
      lastUserTabSwitchAt = performance.now();
      switchTab(tabKey, { notifyRust: true, focus: true, animatePanel: true });
    });

    btn.addEventListener('pointerdown', (downEvent) => {
      if (downEvent.button !== 0) return;
      const startX = downEvent.clientX;
      let dragging = false;

      const onMove = (moveEvent) => {
        if (!dragging) {
          if (Math.abs(moveEvent.clientX - startX) <= 10) return;
          dragging = true;
          btn.classList.add('is-dragging');
          document.body.classList.add('is-tab-reordering');
        }
        const curIdx = tabOrder.indexOf(tabKey);
        if (curIdx < 0) return;
        if (curIdx > 0) {
          const leftBtn = tabButtons[tabOrder[curIdx - 1]];
          const rect = leftBtn?.getBoundingClientRect();
          if (rect && moveEvent.clientX < rect.left + rect.width / 2) {
            [tabOrder[curIdx - 1], tabOrder[curIdx]] = [tabOrder[curIdx], tabOrder[curIdx - 1]];
            applyTabOrderDom();
            return;
          }
        }
        if (curIdx < tabOrder.length - 1) {
          const rightBtn = tabButtons[tabOrder[curIdx + 1]];
          const rect = rightBtn?.getBoundingClientRect();
          if (rect && moveEvent.clientX > rect.left + rect.width / 2) {
            [tabOrder[curIdx], tabOrder[curIdx + 1]] = [tabOrder[curIdx + 1], tabOrder[curIdx]];
            applyTabOrderDom();
          }
        }
      };

      const finishDrag = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', finishDrag);
        window.removeEventListener('pointercancel', finishDrag);
        btn.classList.remove('is-dragging');
        document.body.classList.remove('is-tab-reordering');
        if (dragging) {
          saveTabOrder(tabOrder);
          suppressNextTabClick = true;
          if (suppressClickTimer !== null) clearTimeout(suppressClickTimer);
          suppressClickTimer = setTimeout(() => {
            suppressNextTabClick = false;
            suppressClickTimer = null;
          }, 120);
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', finishDrag);
      window.addEventListener('pointercancel', finishDrag);
    });
  };

  bindTabButton('palette', tabPaletteBtn);
  bindTabButton('note', tabNoteBtn);
  bindTabButton('clipboard', tabClipBtn);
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
      if (activeTab === 'palette' && paletteView.handleEscape()) {
        return;
      }
      if (activeTab === 'clipboard' && clipView.handleEscape()) {
        return;
      }
      hidePanel(true);
      return;
    }
    if (e.ctrlKey && e.key === 'Tab') {
      e.preventDefault();
      lastUserTabSwitchAt = performance.now();
      const idx = tabOrder.indexOf(activeTab);
      const dir = e.shiftKey ? -1 : 1;
      const next = tabOrder[(idx + dir + tabOrder.length) % tabOrder.length];
      switchTab(next, { notifyRust: true, focus: true, animatePanel: true });
      return;
    }
    if (e.altKey && (e.code === 'Digit1' || e.key === '1')) {
      e.preventDefault();
      lastUserTabSwitchAt = performance.now();
      switchTab(tabOrder[0], { notifyRust: true, focus: true, animatePanel: true });
      return;
    }
    if (e.altKey && (e.code === 'Digit2' || e.key === '2')) {
      e.preventDefault();
      lastUserTabSwitchAt = performance.now();
      switchTab(tabOrder[1], { notifyRust: true, focus: true, animatePanel: true });
      return;
    }
    if (e.altKey && (e.code === 'Digit3' || e.key === '3')) {
      e.preventDefault();
      lastUserTabSwitchAt = performance.now();
      switchTab(tabOrder[2], { notifyRust: true, focus: true, animatePanel: true });
      return;
    }
    if (activeTab === 'palette') {
      paletteView.handleKeyDown(e);
    } else if (activeTab === 'clipboard') {
      clipView.handleKeyDown(e);
    }
  });

  const listen = window.__TAURI__?.event?.listen;
  if (typeof listen === 'function') {
    listen('slate:capture-open', (ev) => {
      const seq = Number(ev?.payload?.seq) || 0;
      if (seq > 0 && seq < lastOpenSeq) return;
      if (seq > 0) lastOpenSeq = seq;
      if (document.visibilityState === 'visible' && performance.now() - lastUserTabSwitchAt < 260) {
        return;
      }
      const rawTab = ev?.payload?.tab;
      const hasExplicitTab = rawTab === 'palette' || rawTab === 'clipboard' || rawTab === 'note';
      const targetTab = hasExplicitTab ? rawTab : tabOrder[0];
      const needsRustResize = !hasExplicitTab && targetTab !== 'palette';
      prepareForOpen(targetTab, targetTab === 'note', true, needsRustResize);
    });
    listen('slate:capture-begin-hide', (ev) => {
      const genId = Number(ev?.payload?.genId) || null;
      if (hideAnimTimer !== null) {
        clearTimeout(hideAnimTimer);
        hideAnimTimer = null;
      }
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      const delay = reduced ? 0 : CAPTURE_HIDE_MS;
      if (shell && delay > 0) {
        shell.classList.remove('is-entering', 'is-parked');
        void shell.offsetWidth;
        shell.classList.add('is-closing');
      } else {
        parkShellHidden();
      }
      hideAnimTimer = setTimeout(() => {
        hideAnimTimer = null;
        parkShellHidden();
        if (genId) {
          invoke('hide_quick_capture', { genId }).catch(() => {});
        }
      }, delay);
    });
    listen('slate://clipboard-updated', () => {
      clipView.refresh();
    });
    listen('slate://settings-changed', (ev) => {
      if (typeof ev?.payload?.clipboard_auto_paste === 'boolean') {
        clipboardAutoPaste = ev.payload.clipboard_auto_paste;
      }
    });
  }
  switchTab(tabOrder[0], { notifyRust: tabOrder[0] !== 'palette', focus: true });
});
