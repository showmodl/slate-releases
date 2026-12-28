import { initI18n, t, onLanguageChange } from './i18n.js';
import { initSurface } from './surface.js';
import { createRichEditor, legacyMarkdownToRichHtml } from './rich-editor.js';
import { initDiagnosticsLogger } from './diagnostics-logger.js';

initDiagnosticsLogger({ windowLabel: 'pinned_note' });

const STORAGE_PREFIX = 'slate_workspace_';
const LAST_WORKSPACE_KEY = 'slate_last_workspace';
const SPACE_THEMES_KEY = 'slate_space_themes';
const DEFAULT_ACCENT = '#6366f1';
const OPACITY_STEPS = [1.0, 0.85, 0.65];

function hexToRgbTuple(hex) {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) || 99;
  const g = parseInt(clean.slice(2, 4), 16) || 102;
  const b = parseInt(clean.slice(4, 6), 16) || 241;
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
    // keep default accent
  }
  const rootStyle = document.documentElement.style;
  rootStyle.setProperty('--accent', accent);
  rootStyle.setProperty('--accent-rgb', hexToRgbTuple(accent));
}

function parsePinId(noteId) {
  const raw = String(noteId || '');
  const sep = raw.indexOf('::');
  if (sep < 0) return { widgetId: raw, tabId: '' };
  return { widgetId: raw.slice(0, sep), tabId: raw.slice(sep + 2) };
}

function findNoteInLocalStorage(noteId) {
  const { widgetId, tabId } = parsePinId(noteId);
  if (!widgetId) return null;
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(STORAGE_PREFIX)) continue;
      const spaceId = key.slice(STORAGE_PREFIX.length);
      if (!spaceId || spaceId === 'games') continue;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const widgets = JSON.parse(raw);
      if (!Array.isArray(widgets)) continue;
      const widget = widgets.find((w) => w && w.id === widgetId && w.type === 'note');
      if (!widget) continue;
      const tabs = Array.isArray(widget.data?.tabs) ? widget.data.tabs : [];
      const tab = tabId ? tabs.find((x) => x && x.id === tabId) : tabs[0];
      if (!tab) continue;
      const html = tab.rich ? String(tab.content || '') : legacyMarkdownToRichHtml(tab.content || '');
      return {
        spaceId,
        widgetId: widget.id,
        tabId: tab.id,
        title: String(tab.title || '').trim(),
        content: html,
      };
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

document.addEventListener('DOMContentLoaded', async () => {
  const params = new URLSearchParams(window.location.search);
  const noteId = params.get('id') || '';
  const windowOrigin = `pinned:${noteId}:${Math.random().toString(36).slice(2, 8)}`;

  const invoke = (cmd, args = {}) => {
    const fn = window.__TAURI__?.core?.invoke;
    return typeof fn === 'function' ? fn(cmd, args) : Promise.resolve(null);
  };
  const emit = (event, payload) => {
    const fn = window.__TAURI__?.event?.emit;
    return typeof fn === 'function' ? fn(event, payload) : Promise.resolve();
  };
  const listen = (event, handler) => {
    const fn = window.__TAURI__?.event?.listen;
    return typeof fn === 'function' ? fn(event, handler) : Promise.resolve(() => {});
  };
  const currentWin = window.__TAURI__?.window?.getCurrentWindow?.()
    || window.__TAURI__?.webviewWindow?.getCurrentWebviewWindow?.()
    || null;
  const windowLabel = currentWin?.label || '';

  const shellEl = document.getElementById('pn-shell');
  const headerEl = document.getElementById('pn-header');
  const titleEl = document.getElementById('pn-title');
  const titleInput = document.getElementById('pn-title-input');
  const opacityBadge = document.getElementById('pn-opacity-badge');
  const btnOpacity = document.getElementById('pn-btn-opacity');
  const btnCollapse = document.getElementById('pn-btn-collapse');
  const collapseIcon = document.getElementById('pn-collapse-icon');
  const btnOpenMain = document.getElementById('pn-btn-open-main');
  const btnClose = document.getElementById('pn-btn-close');
  const editorHost = document.getElementById('pn-editor-host');
  const statsEl = document.getElementById('pn-stats');
  const btnFmt = document.getElementById('pn-btn-fmt');

  syncAccentFromStorage();
  window.addEventListener('storage', syncAccentFromStorage);

  try {
    await initI18n();
  } catch {
    // fallback language
  }
  initSurface({ windowKind: 'pinned-note' });

  const initial = findNoteInLocalStorage(noteId);
  let noteMeta = {
    spaceId: initial?.spaceId || null,
    widgetId: initial?.widgetId || parsePinId(noteId).widgetId,
    tabId: initial?.tabId || parsePinId(noteId).tabId,
  };
  let currentTitle = initial?.title || t('pinnedNote.untitled');
  let opacity = 1.0;
  let badgeTimer = null;
  let collapsed = false;
  let expandedHeight = 380;
  let applyingRemote = false;
  let syncTimer = null;
  let dirty = false;
  let isRenaming = false;

  const updateTitleUi = () => {
    const shown = currentTitle || t('pinnedNote.untitled');
    titleEl.textContent = shown;
    titleEl.title = t('pinnedNote.renameHint');
    document.title = shown;
  };

  const flashOpacityBadge = () => {
    if (!opacityBadge) return;
    opacityBadge.textContent = `${Math.round(opacity * 100)}%`;
    opacityBadge.classList.add('is-visible');
    if (badgeTimer !== null) clearTimeout(badgeTimer);
    badgeTimer = setTimeout(() => {
      badgeTimer = null;
      opacityBadge.classList.remove('is-visible');
    }, 900);
  };

  const setOpacity = (next) => {
    opacity = Math.max(0.45, Math.min(1.0, Math.round(next * 100) / 100));
    shellEl.style.opacity = String(opacity);
    flashOpacityBadge();
  };

  const updateCollapseUi = () => {
    shellEl.classList.toggle('is-collapsed', collapsed);
    if (collapseIcon) {
      collapseIcon.innerHTML = collapsed
        ? '<path d="m6 9 6 6 6-6"/>'
        : '<path d="m18 15-6-6-6 6"/>';
    }
    const label = collapsed ? t('pinnedNote.expandTitle') : t('pinnedNote.collapseTitle');
    btnCollapse.title = label;
    btnCollapse.setAttribute('aria-label', label);
  };

  const applyTranslationsLocal = () => {
    btnOpacity.title = t('pinnedNote.opacityTitle');
    btnOpacity.setAttribute('aria-label', t('pinnedNote.opacityTitle'));
    btnOpenMain.title = t('pinnedNote.openInSlateTitle');
    btnOpenMain.setAttribute('aria-label', t('pinnedNote.openInSlateTitle'));
    btnClose.title = t('pinnedNote.closeTitle');
    btnClose.setAttribute('aria-label', t('pinnedNote.closeTitle'));
    btnFmt.title = t('editor.toggleToolbarTitle');
    btnFmt.setAttribute('aria-label', t('editor.toggleToolbarTitle'));
    updateTitleUi();
    updateCollapseUi();
  };

  const updateStats = (stats) => {
    const words = Number(stats?.words) || 0;
    const chars = Number(stats?.chars) || 0;
    statsEl.textContent = t('editor.statsWordsChars', { words, chars });
  };

  let editor = null;

  const emitUpdate = () => {
    if (!noteId || !editor) return;
    dirty = false;
    emit('slate:pinned-note-update', {
      noteId,
      title: currentTitle,
      content: editor.getHtml(),
      origin: windowOrigin,
    }).catch(() => {});
  };

  const flushPendingUpdate = () => {
    if (syncTimer !== null) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
    if (dirty) emitUpdate();
  };

  const scheduleUpdate = () => {
    dirty = true;
    if (syncTimer !== null) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      syncTimer = null;
      if (dirty) emitUpdate();
    }, 300);
  };

  editor = createRichEditor(editorHost, {
    initialHtml: initial?.content || '',
    placeholder: t('editor.placeholder'),
    toolbarVisible: false,
    onChange: (_html, stats) => {
      if (applyingRemote) return;
      updateStats(stats);
      scheduleUpdate();
    },
    onBlur: (_html, stats) => {
      if (applyingRemote) return;
      updateStats(stats);
      flushPendingUpdate();
    },
    onOpenExternalUrl: (url) => {
      invoke('open_local_path', { path: url }).catch(() => {});
    },
    onRequestDeleteMedia: () => {
      // Flush deletion update to main; main remains single writer for storage & orphan cleanup.
      flushPendingUpdate();
    },
  });

  updateStats(editor.getStats());
  applyTranslationsLocal();

  onLanguageChange(() => {
    applyTranslationsLocal();
    editor.refreshLanguage();
    updateStats(editor.getStats());
  });

  btnFmt.addEventListener('click', () => {
    const next = !editor.isToolbarVisible();
    editor.setToolbarVisible(next);
    btnFmt.classList.toggle('is-active', next);
  });

  btnOpacity.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const curIdx = OPACITY_STEPS.findIndex((v) => Math.abs(v - opacity) < 0.04);
    const next = OPACITY_STEPS[(curIdx + 1) % OPACITY_STEPS.length];
    setOpacity(next);
  });

  headerEl.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const dir = ev.deltaY < 0 ? 1 : -1;
    setOpacity(opacity + dir * 0.05);
  }, { passive: false });

  btnCollapse.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    flushPendingUpdate();
    if (!collapsed) {
      expandedHeight = Math.max(180, Math.round(window.innerHeight));
      collapsed = true;
    } else {
      collapsed = false;
    }
    updateCollapseUi();
    if (windowLabel) {
      invoke('notes_pin_set_collapsed', {
        label: windowLabel,
        collapsed,
        expandedHeight,
      }).catch((err) => {
        console.error('Slate: notes_pin_set_collapsed failed:', err);
      });
    }
  });

  btnOpenMain.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    flushPendingUpdate();
    await invoke('notes_pin_open_in_main', {
      payload: {
        entityType: 'note',
        spaceId: noteMeta.spaceId,
        widgetId: noteMeta.widgetId,
        tabId: noteMeta.tabId,
      },
    }).catch((err) => {
      console.error('Slate: notes_pin_open_in_main failed:', err);
    });
  });

  btnClose.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    flushPendingUpdate();
    if (noteId) {
      await invoke('notes_pin_close', { noteId }).catch((err) => {
        console.error('Slate: notes_pin_close failed:', err);
        currentWin?.close?.();
      });
    } else {
      currentWin?.close?.();
    }
  });

  const startRename = () => {
    if (isRenaming) return;
    isRenaming = true;
    titleInput.value = currentTitle;
    titleEl.hidden = true;
    titleInput.hidden = false;
    titleInput.focus();
    titleInput.select();
  };

  const finishRename = (commit) => {
    if (!isRenaming) return;
    isRenaming = false;
    if (commit) {
      const next = titleInput.value.trim();
      if (next && next !== currentTitle) {
        currentTitle = next;
        updateTitleUi();
        emitUpdate();
      }
    }
    titleInput.hidden = true;
    titleEl.hidden = false;
  };

  titleEl.addEventListener('dblclick', (ev) => {
    ev.stopPropagation();
    startRename();
  });
  titleInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      finishRename(true);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      finishRename(false);
    }
  });
  titleInput.addEventListener('blur', () => finishRename(true));

  // Esc blurs editor/input without accidentally closing the sticky note window.
  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (isRenaming) {
        ev.preventDefault();
        finishRename(false);
        return;
      }
      const active = document.activeElement;
      if (active && active !== document.body && typeof active.blur === 'function') {
        ev.preventDefault();
        active.blur();
      }
    }
  });

  window.addEventListener('beforeunload', () => {
    flushPendingUpdate();
  });

  await listen('slate:pinned-note-sync', (ev) => {
    const payload = ev?.payload;
    if (!payload || payload.noteId !== noteId || payload.origin === windowOrigin) return;
    if (payload.spaceId) noteMeta.spaceId = payload.spaceId;
    if (payload.widgetId) noteMeta.widgetId = payload.widgetId;
    if (payload.tabId) noteMeta.tabId = payload.tabId;
    if (typeof payload.title === 'string' && payload.title.trim() && payload.title !== currentTitle && !isRenaming) {
      currentTitle = payload.title.trim();
      updateTitleUi();
    }
    if (typeof payload.content === 'string' && payload.content !== editor.getHtml()) {
      applyingRemote = true;
      try {
        editor.setHtml(payload.content);
        updateStats(editor.getStats());
      } finally {
        applyingRemote = false;
      }
    }
  });

  await listen('slate:pinned-note-deleted', (ev) => {
    if (ev?.payload?.noteId === noteId) {
      invoke('notes_pin_close', { noteId }).catch(() => {
        currentWin?.close?.();
      });
    }
  });

  if (noteId) {
    emit('slate:pinned-note-request', { noteId }).catch(() => {});
  }
});
