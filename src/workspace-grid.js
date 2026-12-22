import { t, onLanguageChange, getAllTranslations, localizeAudioDeviceName } from './i18n.js';
import { loadWindowLayouts, applyWindowLayoutById } from './window-layouts.js';
import {
  normalizeExtraWidgetData,
  renderShelfBody,
  renderPomodoroBody,
  renderMonitorBody,
  renderDeadlinesBody,
  cleanupWidgetResources
} from './widgets-extra.js';

const LEGACY_ROW_HEIGHT = 72;
const LEGACY_GAP = 12;
const LEGACY_ROW_STEP = 84;
const LEGACY_COLS = 12;
const DEFAULT_MIN_W = 280;
const DEFAULT_MIN_H = 190;
const CASCADE_STEP = 28;

const STORAGE_PREFIX = 'slate_workspace_';
const ROUTINE_PREFIX = 'slate_routine_';
const AI_PORT_KEY = 'slate_local_ai_port';
const DEFAULT_AI_PORT = '1234';
const WEBPANEL_PREFIX = 'webpanel_';
const MIN_PANEL_VISIBLE_PX = 20;

const RESIZE_DIRS = ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'];

const WIDGET_TITLE_KEYS = {
  note: 'drawer.widgetNote',
  checklist: 'drawer.widgetChecklist',
  ai: 'workspace.widgetAiTitle',
  webclip: 'drawer.widgetWebclip',
  shelf: 'drawer.widgetShelf',
  pomodoro: 'drawer.widgetPomodoro',
  monitor: 'drawer.widgetMonitor',
  deadlines: 'drawer.widgetDeadlines'
};

const STARTER_TITLE_KEYS = [
  'workspace.starterStudyNotes',
  'workspace.starterStudyTasks',
  'workspace.starterWorkTasks',
  'workspace.starterWorkNotes'
];

const getDefaultWidgetTitle = (type) => {
  const key = WIDGET_TITLE_KEYS[type] || WIDGET_TITLE_KEYS.note;
  return t(key);
};

const translateBuiltInWidgetTitle = (type, currentTitle) => {
  const defKey = WIDGET_TITLE_KEYS[type] || WIDGET_TITLE_KEYS.note;
  if (getAllTranslations(defKey).includes(currentTitle)) {
    return t(defKey);
  }
  for (const key of STARTER_TITLE_KEYS) {
    if (getAllTranslations(key).includes(currentTitle)) {
      return t(key);
    }
  }
  return currentTitle;
};

const translateDefaultNoteTabTitle = (title) => {
  const m = /^(?:Note|Заметка|Нотатка)\s+(\d+)$/.exec(String(title || '').trim());
  if (!m) return title;
  return t('note.defaultTabTitle', { index: m[1] });
};

const WIDGET_META = {
  note: { titleKey: 'drawer.widgetNote', icon: '📝', width: 360, height: 340, minW: DEFAULT_MIN_W, minH: DEFAULT_MIN_H, colSpan: 4, rowSpan: 5 },
  checklist: { titleKey: 'drawer.widgetChecklist', icon: '☑', width: 360, height: 360, minW: DEFAULT_MIN_W, minH: DEFAULT_MIN_H, colSpan: 4, rowSpan: 5 },
  ai: { titleKey: 'workspace.widgetAiTitle', icon: '✦', width: 460, height: 400, minW: 300, minH: 220, colSpan: 6, rowSpan: 5 },
  webclip: { titleKey: 'drawer.widgetWebclip', icon: '🌐', width: 460, height: 380, minW: 320, minH: 240, colSpan: 5, rowSpan: 5 },
  shelf: { titleKey: 'drawer.widgetShelf', icon: '📂', width: 390, height: 340, minW: DEFAULT_MIN_W, minH: DEFAULT_MIN_H, colSpan: 4, rowSpan: 4 },
  pomodoro: { titleKey: 'drawer.widgetPomodoro', icon: '⏱', width: 330, height: 320, minW: DEFAULT_MIN_W, minH: DEFAULT_MIN_H, colSpan: 4, rowSpan: 4 },
  monitor: { titleKey: 'drawer.widgetMonitor', icon: '📊', width: 350, height: 290, minW: DEFAULT_MIN_W, minH: DEFAULT_MIN_H, colSpan: 4, rowSpan: 3 },
  deadlines: { titleKey: 'drawer.widgetDeadlines', icon: '⏳', width: 390, height: 390, minW: DEFAULT_MIN_W, minH: 220, colSpan: 4, rowSpan: 5 }
};

const REFRESH_INTERVAL_OPTIONS = [
  { value: 0, labelKey: 'workspace.refreshOff' },
  { value: 5, labelKey: 'workspace.refresh5m' },
  { value: 15, labelKey: 'workspace.refresh15m' },
  { value: 30, labelKey: 'workspace.refresh30m' },
  { value: 60, labelKey: 'workspace.refresh60m' }
];
const VALID_REFRESH_INTERVALS = new Set(REFRESH_INTERVAL_OPTIONS.map((o) => o.value));
const AUTO_REFRESH_CHECK_MS = 30_000;

const AI_PROVIDERS = [
  { value: 'lmstudio', labelKey: 'workspace.lmStudioLocal', url: null },
  { value: 'gemini', label: 'Gemini', url: 'https://gemini.google.com/app' },
  { value: 'chatgpt', label: 'ChatGPT', url: 'https://chatgpt.com/' },
  { value: 'claude', label: 'Claude', url: 'https://claude.ai/' }
];

const AI_PROVIDER_MAP = new Map(AI_PROVIDERS.map((p) => [p.value, p]));
const VALID_PROVIDERS = new Set(AI_PROVIDERS.map((p) => p.value));
const LEGACY_ROW_MAP = { 1: 3, 2: 5, 3: 7 };

const spaces = new Map();
const panelCache = new Map();
const createdPanels = new Set();
const lastRefreshAt = new Map();

let isLayoutDragging = false;
let isRoutineModalOpen = false;
let isExternalModalOpen = false;
let isWorkspaceTransitioning = false;
let wsTransitionFallbackTimer = null;
let aiDrawerState = { open: false, pinned: false, width: 440 };
let leftDrawerState = { open: false, pinned: false, width: 268 };
let activeManipulatedWidgetId = null;
let activeManipulatedMode = null; // 'drag' | 'resize' | null
let workspaceResizeTimer = null;
let aiLayoutTransitionTimer = null;
let aiDrawerSyncTimer = null;
let syncRafId = null;
let panelIpcChain = Promise.resolve();
let clipperEventsBound = false;
let autoRefreshTimerId = null;

const clamp = (val, min, max) => Math.max(min, Math.min(max, val));

function getWebPanelId(widgetId) {
  return `${WEBPANEL_PREFIX}${widgetId}`;
}

function getProviderUrl(provider) {
  return AI_PROVIDER_MAP.get(provider)?.url || null;
}

function normalizeHttpUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.href;
  } catch {
    return '';
  }
}

function queuePanelInvoke(cmd, args = {}) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (typeof invoke !== 'function') return Promise.resolve();
  panelIpcChain = panelIpcChain
    .then(() => invoke(cmd, args))
    .catch((err) => {
      console.warn(`Slate: ошибка команды ${cmd}:`, err);
    });
  return panelIpcChain;
}

function hideAllWebPanels() {
  panelCache.clear();
  queuePanelInvoke('hide_all_web_panels', {});
}

function removeWebPanel(widgetId) {
  if (!widgetId) return;
  const panelId = getWebPanelId(widgetId);
  panelCache.delete(panelId);
  createdPanels.delete(panelId);
  lastRefreshAt.delete(widgetId);
  queuePanelInvoke('remove_web_panel', { id: panelId });
}

function syncPanelVisibility(panelId, payload) {
  const prev = panelCache.get(panelId);
  const unchanged =
    prev &&
    prev.visible === payload.visible &&
    (!payload.visible ||
      (prev.url === payload.url &&
        prev.clipSelector === payload.clipSelector &&
        prev.clipActions === payload.clipActions &&
        prev.darkMode === payload.darkMode &&
        prev.adblock === payload.adblock &&
        prev.locked === payload.locked &&
        prev.x === payload.x &&
        prev.y === payload.y &&
        prev.width === payload.width &&
        prev.height === payload.height &&
        prev.fullHeight === payload.fullHeight &&
        prev.cropTop === payload.cropTop));

  if (unchanged) return;

  panelCache.set(panelId, payload);
  if (payload.visible) {
    createdPanels.add(panelId);
  }
  queuePanelInvoke('upsert_web_panel', { id: panelId, ...payload });
}


function computeClippedPanelRect(webHostEl, gridEl, dockLimit) {
  const hostRect = webHostEl.getBoundingClientRect();
  const gridRect = gridEl.getBoundingClientRect();

  const left = Math.max(0, hostRect.left, gridRect.left);
  const top = Math.max(0, hostRect.top, gridRect.top);
  const right = Math.min(window.innerWidth, hostRect.right, gridRect.right);
  const bottom = Math.min(window.innerHeight, hostRect.bottom, gridRect.bottom, dockLimit);

  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.round(right - left),
    height: Math.round(bottom - top),
    fullHeight: Math.round(hostRect.height),
    cropTop: Math.max(0, Math.round(top - hostRect.top))
  };
}

function triggerAiLayoutTransition(durationMs = 280) {
  if (
    document.body.classList.contains('slate-sleeping') ||
    document.body.classList.contains('ai-drawer-resizing')
  ) {
    return;
  }
  document.body.classList.add('ai-layout-transitioning');
  if (aiLayoutTransitionTimer !== null) clearTimeout(aiLayoutTransitionTimer);
  aiLayoutTransitionTimer = setTimeout(() => {
    aiLayoutTransitionTimer = null;
    document.body.classList.remove('ai-layout-transitioning');
  }, durationMs);
}

function getVisibleStageWidth(state, isDrawerOpen = Boolean(aiDrawerState.open)) {
  const leftOffset = leftDrawerState.open && leftDrawerState.pinned ? Math.max(0, Number(leftDrawerState.width) || 268) : 0;
  const rightOffset = isDrawerOpen ? Math.max(0, Number(aiDrawerState.width) || 440) : 0;
  const expected = Math.max(260, Math.round(window.innerWidth - leftOffset - rightOffset - 40));
  if (aiLayoutTransitionTimer !== null) {
    return expected;
  }
  const actual = Math.round(state?.grid?.clientWidth || 0);
  if (actual > 120) {
    if (isDrawerOpen || (leftDrawerState.open && leftDrawerState.pinned)) {
      return Math.min(actual, expected);
    }
    return actual;
  }
  return expected;
}

function getVisibleStageHeight(state) {
  const actual = Math.round(state?.grid?.clientHeight || 0);
  return actual > 120 ? actual : Math.max(220, Math.round(window.innerHeight - 158));
}

function computeDisplayBounds(widget, state) {
  const stageW = getVisibleStageWidth(state, Boolean(aiDrawerState.open));
  const stageH = getVisibleStageHeight(state);
  const meta = WIDGET_META[widget.type] || WIDGET_META.note;

  if (widget.maximized) {
    return { x: 0, y: 0, width: stageW, height: stageH };
  }

  if (activeManipulatedMode === 'resize' && activeManipulatedWidgetId === widget.id) {
    return {
      x: Math.round(Number(widget.x) || 0),
      y: Math.round(Number(widget.y) || 0),
      width: Math.max(220, Math.round(Number(widget.width) || meta.width)),
      height: Math.max(160, Math.round(Number(widget.height) || meta.height))
    };
  }

  if (widget.snapped === 'left' || widget.snapped === 'right') {
    const sb = computeSnapBounds(widget.snapped, stageW, stageH);
    const w = Math.min(sb.width, stageW);
    const h = Math.min(sb.height, stageH);
    return {
      x: clamp(sb.x, 0, Math.max(0, stageW - w)),
      y: clamp(sb.y, 0, Math.max(0, stageH - h)),
      width: w,
      height: h
    };
  }

  const savedW = Math.max(meta.minW, Math.round(Number(widget.width) || meta.width));
  const savedH = Math.max(meta.minH, Math.round(Number(widget.height) || meta.height));
  const savedX = Number.isFinite(Number(widget.x)) ? Math.round(Number(widget.x)) : 16;
  const savedY = Number.isFinite(Number(widget.y)) ? Math.round(Number(widget.y)) : 16;

  // Runtime-only clamp: never mutate saved widget coordinates or localStorage.
  const effMinW = Math.min(meta.minW, Math.max(220, stageW - 12));
  const effMinH = Math.min(meta.minH, Math.max(160, stageH - 12));
  const width = savedW > stageW ? Math.max(effMinW, stageW - 12) : savedW;
  const height = savedH > stageH ? Math.max(effMinH, stageH - 12) : savedH;
  const x = clamp(savedX, 0, Math.max(0, stageW - width));
  const y = clamp(savedY, 0, Math.max(0, stageH - height));

  return { x, y, width, height };
}

function fitWindowsToVisibleStage() {
  for (const state of spaces.values()) {
    if (!state?.grid) continue;
    applyAllPositions(state);
  }
  scheduleWebPanelsSync();
}

function getCanvasSize(gridEl) {
  return {
    width: Math.max(360, gridEl?.clientWidth || window.innerWidth - 48),
    height: Math.max(260, gridEl?.clientHeight || window.innerHeight - 164)
  };
}

function getWindowCanvasRect(widget, canvasW, canvasH, state = null) {
  if (state) {
    return computeDisplayBounds(widget, state);
  }
  if (widget.maximized) {
    return { x: 0, y: 0, width: canvasW, height: canvasH };
  }
  return {
    x: Number(widget.x) || 0,
    y: Number(widget.y) || 0,
    width: Number(widget.width) || 320,
    height: Number(widget.height) || 240
  };
}

function rectsOverlapPx(a, b) {
  const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return overlapX > 2 && overlapY > 2;
}

function syncAllWebPanels() {
  const isPageVisible =
    document.visibilityState === 'visible' && !document.body.classList.contains('slate-sleeping');
  const dockRect = document.querySelector('.bottom-dock')?.getBoundingClientRect();
  const dockLimit = dockRect && dockRect.height > 0 ? dockRect.top - 8 : window.innerHeight;

  for (const state of spaces.values()) {
    const isSpaceActive = Boolean(state.container.closest('.workspace-view')?.classList.contains('active'));
    const canShow =
      isSpaceActive &&
      isPageVisible &&
      !isWorkspaceTransitioning &&
      !isLayoutDragging &&
      !isRoutineModalOpen &&
      !isExternalModalOpen;
    const { width: canvasW, height: canvasH } = getCanvasSize(state.grid);

    for (const widget of state.widgets) {
      let url = null;
      let clipSelector = null;
      let clipActions = null;
      let darkMode = false;
      let adblock = false;
      let locked = false;

      if (widget.type === 'ai') {
        url = getProviderUrl(widget.data?.provider);
      } else if (widget.type === 'webclip') {
        url = normalizeHttpUrl(widget.data?.url);
        const sel = typeof widget.data?.selector === 'string' ? widget.data.selector.trim() : '';
        clipSelector = sel || null;
        clipActions = JSON.stringify(Array.isArray(widget.data?.actions) ? widget.data.actions : []);
        darkMode = widget.data?.darkMode !== undefined ? Boolean(widget.data.darkMode) : true;
        adblock = true;
        locked = widget.data?.locked !== undefined ? Boolean(widget.data.locked) : true;
      } else {
        continue;
      }

      const panelId = getWebPanelId(widget.id);
      const occludedEl = state.occludedMap?.get(widget.id);

      if (!url) {
        if (occludedEl) occludedEl.hidden = true;
        if (createdPanels.has(panelId)) {
          removeWebPanel(widget.id);
        }
        continue;
      }

      const myRect = getWindowCanvasRect(widget, canvasW, canvasH, state);
      const occludedByWindow =
        !widget.minimized &&
        state.widgets.some(
          (other) =>
            other.id !== widget.id &&
            !other.minimized &&
            (other.zIndex || 0) > (widget.zIndex || 0) &&
            rectsOverlapPx(myRect, getWindowCanvasRect(other, canvasW, canvasH, state))
        );

      if (occludedEl) {
        occludedEl.hidden = !(isSpaceActive && !widget.minimized && occludedByWindow);
      }

      const webHostEl = state.webHostMap?.get(widget.id);
      if (canShow && !widget.minimized && !occludedByWindow && webHostEl) {
        const rect = computeClippedPanelRect(webHostEl, state.grid, dockLimit);
        const overlappedByAiDrawer =
          aiDrawerState.open &&
          rect.x + rect.width > window.innerWidth - aiDrawerState.width + 2;
        const overlappedByLeftDrawer =
          leftDrawerState.open &&
          !leftDrawerState.pinned &&
          rect.x < leftDrawerState.width + 4;
        if (
          !overlappedByAiDrawer &&
          !overlappedByLeftDrawer &&
          rect.width > MIN_PANEL_VISIBLE_PX &&
          rect.height > MIN_PANEL_VISIBLE_PX
        ) {
          syncPanelVisibility(panelId, {
            url,
            clipSelector,
            clipActions,
            darkMode,
            adblock,
            locked,
            ...rect,
            visible: true
          });
          continue;
        }
      }

      if (createdPanels.has(panelId)) {
        syncPanelVisibility(panelId, {
          url,
          clipSelector,
          clipActions,
          darkMode,
          adblock,
          locked,
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          fullHeight: 0,
          cropTop: 0,
          visible: false
        });
      }
    }
  }
}

function scheduleWebPanelsSync() {
  if (syncRafId !== null) return;
  syncRafId = requestAnimationFrame(() => {
    syncRafId = null;
    syncAllWebPanels();
  });
}

function generateId(existingIds) {
  let id = '';
  do {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      id = crypto.randomUUID().slice(0, 8);
    } else {
      id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    }
  } while (!id || (existingIds && existingIds.has(id)));
  return id;
}

function dispatchLayoutEvent(name, detail) {
  window.dispatchEvent(new CustomEvent(name, { detail }));
}

function getAiPort() {
  const saved = localStorage.getItem(AI_PORT_KEY);
  const port = saved ? saved.replace(/\D/g, '') : '';
  return port !== '' ? port : DEFAULT_AI_PORT;
}

function setAiPort(port) {
  const clean = String(port || '').replace(/\D/g, '') || DEFAULT_AI_PORT;
  localStorage.setItem(AI_PORT_KEY, clean);
  document.querySelectorAll('.ai-port-input').forEach((input) => {
    if (input.value !== clean) input.value = clean;
  });
}

function computeCascadeOrigin(state, winWidth, winHeight) {
  const { width: cw, height: ch } = getCanvasSize(state.grid);
  const maxX = Math.max(16, cw - winWidth - 16);
  const maxY = Math.max(12, ch - winHeight - 16);

  const visible = state.widgets.filter((w) => !w.minimized);
  const focused = visible.find((w) => w.id === state.focusedId) || visible[visible.length - 1];
  if (!focused || focused.maximized) {
    const idx = visible.length % 6;
    return {
      x: clamp(24 + idx * CASCADE_STEP, 12, maxX),
      y: clamp(20 + idx * CASCADE_STEP, 12, maxY)
    };
  }

  let nx = Math.round((focused.x || 0) + CASCADE_STEP);
  let ny = Math.round((focused.y || 0) + CASCADE_STEP);
  if (nx + winWidth > cw - 12 || ny + winHeight > ch - 12) {
    const idx = (visible.length % 5) + 1;
    nx = clamp(24 + idx * 20, 12, maxX);
    ny = clamp(20 + idx * 20, 12, maxY);
  }
  return { x: clamp(nx, 12, maxX), y: clamp(ny, 12, maxY) };
}

function normalizeWidgetData(type, rawData) {
  if (type === 'note') {
    if (Array.isArray(rawData?.tabs) && rawData.tabs.length > 0) {
      const seen = new Set();
      const tabs = rawData.tabs
        .filter((t) => t && typeof t === 'object')
        .map((t, idx) => {
          let tid = typeof t.id === 'string' && t.id.trim() ? t.id.trim() : `tab-${idx + 1}`;
          while (seen.has(tid)) tid = generateId(seen);
          seen.add(tid);
          return {
            id: tid,
            title: String(t.title ?? '').trim() || t('note.defaultTabTitle', { index: idx + 1 }),
            content: typeof t.content === 'string' ? t.content : String(t.text ?? '')
          };
        });
      if (tabs.length > 0) {
        const activeTabId = tabs.some((t) => t.id === rawData.activeTabId) ? rawData.activeTabId : tabs[0].id;
        const mode = rawData.mode === 'preview' ? 'preview' : 'edit';
        return { tabs, activeTabId, mode };
      }
    }

    const legacyText =
      typeof rawData === 'string'
        ? rawData
        : typeof rawData?.text === 'string'
          ? rawData.text
          : typeof rawData?.content === 'string'
            ? rawData.content
            : '';
    return {
      tabs: [{ id: 'tab-1', title: t('note.defaultTabTitle', { index: 1 }), content: legacyText }],
      activeTabId: 'tab-1',
      mode: 'edit'
    };
  }
  if (type === 'checklist') {
    const items = Array.isArray(rawData?.items)
      ? rawData.items.map((item) => ({
          id: typeof item?.id === 'string' && item.id ? item.id : generateId(),
          text: String(item?.text ?? ''),
          done: Boolean(item?.done)
        }))
      : [];
    return { items };
  }
  if (type === 'webclip') {
    const url = normalizeHttpUrl(rawData?.url);
    const selector = typeof rawData?.selector === 'string' ? rawData.selector.trim() : '';
    const actions = Array.isArray(rawData?.actions) ? rawData.actions.slice(0, 20) : [];
    const darkMode = rawData?.darkMode !== undefined ? Boolean(rawData.darkMode) : true;
    const locked = rawData?.locked !== undefined ? Boolean(rawData.locked) : true;
    const rawMin = Number(rawData?.refreshMin);
    const refreshMin = VALID_REFRESH_INTERVALS.has(rawMin) ? rawMin : 0;
    const lastHash = typeof rawData?.lastHash === 'string' ? rawData.lastHash.trim() : '';
    const hasChanges = Boolean(rawData?.hasChanges);
    return { url, selector, actions, darkMode, locked, refreshMin, lastHash, hasChanges };
  }
  if (type === 'shelf' || type === 'pomodoro' || type === 'monitor' || type === 'deadlines') {
    return normalizeExtraWidgetData(type, rawData, generateId);
  }
  const provider = VALID_PROVIDERS.has(rawData?.provider) ? rawData.provider : 'lmstudio';
  const port = String(rawData?.port ?? '').replace(/\D/g, '') || getAiPort();
  const messages = Array.isArray(rawData?.messages)
    ? rawData.messages
        .filter((m) => m && (m.content != null || m.text != null))
        .map((m) => ({
          role: m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user',
          content: String(m.content ?? m.text ?? '')
        }))
    : [];
  return { provider, port, messages };
}

function createStarterWidgets(spaceId) {
  const usedIds = new Set();
  const make = (type, title, x, y, width, height, zIndex) => {
    const id = generateId(usedIds);
    usedIds.add(id);
    return {
      id,
      type,
      title,
      x,
      y,
      width,
      height,
      zIndex,
      minimized: false,
      maximized: false,
      snapped: null,
      prevBounds: null,
      data: normalizeWidgetData(type, null)
    };
  };

  if (spaceId === 'study') {
    return [
      make('note', t('workspace.starterStudyNotes'), 18, 16, 350, 350, 1),
      make('checklist', t('workspace.starterStudyTasks'), 386, 16, 350, 350, 2),
      make('pomodoro', getDefaultWidgetTitle('pomodoro'), 754, 16, 330, 320, 3)
    ];
  }
  if (spaceId === 'work') {
    return [
      make('checklist', t('workspace.starterWorkTasks'), 20, 16, 450, 380, 1),
      make('note', t('workspace.starterWorkNotes'), 490, 16, 450, 380, 2)
    ];
  }
  return [];
}

function saveWidgets(spaceId, widgets) {
  try {
    localStorage.setItem(STORAGE_PREFIX + spaceId, JSON.stringify(widgets));
  } catch (err) {
    console.error('Не удалось сохранить раскладку:', err);
  }
}

function sanitizePrevBounds(raw, meta) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const w = Number(raw.width);
  const h = Number(raw.height);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) {
    return null;
  }
  return {
    x: Math.round(x),
    y: Math.max(0, Math.round(y)),
    width: Math.max(meta.minW, Math.round(w)),
    height: Math.max(meta.minH, Math.round(h))
  };
}

function loadAndMigrateWidgets(spaceId, canvasEl) {
  const raw = localStorage.getItem(STORAGE_PREFIX + spaceId);
  if (raw === null || raw === '') {
    const starter = createStarterWidgets(spaceId);
    saveWidgets(spaceId, starter);
    return starter;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const starter = createStarterWidgets(spaceId);
    saveWidgets(spaceId, starter);
    return starter;
  }

  if (!Array.isArray(parsed)) {
    const starter = createStarterWidgets(spaceId);
    saveWidgets(spaceId, starter);
    return starter;
  }

  const refW = Math.max(880, canvasEl?.clientWidth || window.innerWidth - 48);
  const refH = Math.max(480, canvasEl?.clientHeight || window.innerHeight - 164);
  const colUnit = (refW - (LEGACY_COLS - 1) * LEGACY_GAP) / LEGACY_COLS;

  const seenIds = new Set();
  const migrated = [];
  let changed = false;

  parsed.forEach((item, index) => {
    if (!item || typeof item !== 'object') {
      changed = true;
      return;
    }

    let rawItem = item;
    if (item.type === 'bookmarks') {
      changed = true;
      const oldTitle = typeof item.title === 'string' ? item.title.trim() : '';
      const migratedItems = Array.isArray(item.data?.items)
        ? item.data.items
            .map((b) => {
              const url = String(b?.url ?? b?.target ?? b?.path ?? '').trim();
              if (!url) return null;
              const isUrl = /^https?:\/\//i.test(url);
              return {
                id: typeof b?.id === 'string' && b.id ? b.id : generateId(),
                path: url,
                name: String(b?.title ?? b?.name ?? '').trim() || url,
                kind: isUrl ? 'url' : 'file',
                isDir: false,
                ext: ''
              };
            })
            .filter(Boolean)
        : [];
      rawItem = {
        ...item,
        type: 'shelf',
        title: !oldTitle || oldTitle === '\u0417\u0430\u043a\u043b\u0430\u0434\u043a\u0438' ? getDefaultWidgetTitle('shelf') : oldTitle,
        data: { items: migratedItems }
      };
    }

    const type = WIDGET_META[rawItem.type] ? rawItem.type : 'note';
    const meta = WIDGET_META[type];
    let id = typeof rawItem.id === 'string' ? rawItem.id.trim() : '';
    if (!id || seenIds.has(id)) {
      id = generateId(seenIds);
      changed = true;
    }
    seenIds.add(id);

    const title = typeof rawItem.title === 'string' && rawItem.title.trim() ? rawItem.title : meta.title;
    const hasPixelBounds =
      Number.isFinite(Number(rawItem.x)) &&
      Number.isFinite(Number(rawItem.y)) &&
      Number.isFinite(Number(rawItem.width)) &&
      Number.isFinite(Number(rawItem.height));

    let x;
    let y;
    let width;
    let height;

    if (hasPixelBounds) {
      width = Math.max(meta.minW, Math.round(Number(rawItem.width)));
      height = Math.max(meta.minH, Math.round(Number(rawItem.height)));
      x = Math.max(0, Math.round(Number(rawItem.x)));
      y = Math.max(0, Math.round(Number(rawItem.y)));
    } else {
      changed = true;
      const colSpan = clamp(Math.round(Number(rawItem.colSpan)) || meta.colSpan, 3, LEGACY_COLS);
      const rawRow = Math.round(Number(rawItem.rowSpan));
      const rowSpan = LEGACY_ROW_MAP[rawRow] ?? Math.max(2, rawRow || meta.rowSpan);
      const colStart = Number.isFinite(Number(rawItem.colStart))
        ? clamp(Math.round(Number(rawItem.colStart)), 1, LEGACY_COLS - colSpan + 1)
        : 1;
      const rowStart = Number.isFinite(Number(rawItem.rowStart))
        ? Math.max(1, Math.round(Number(rawItem.rowStart)))
        : 1;

      width = Math.max(meta.minW, Math.min(refW - 32, Math.round(colSpan * colUnit + (colSpan - 1) * LEGACY_GAP)));
      height = Math.max(
        meta.minH,
        Math.min(refH - 24, Math.round(rowSpan * LEGACY_ROW_HEIGHT + (rowSpan - 1) * LEGACY_GAP))
      );
      x = clamp(Math.round((colStart - 1) * (colUnit + LEGACY_GAP)) + 12, 12, Math.max(12, refW - width - 12));
      y = clamp(Math.round((rowStart - 1) * LEGACY_ROW_STEP) + 12, 12, Math.max(12, refH - height - 12));

      while (migrated.some((m) => m.x === x && m.y === y)) {
        x += CASCADE_STEP;
        y += CASCADE_STEP;
        if (x + width > refW || y + height > refH) {
          x = 18 + (migrated.length % 6) * CASCADE_STEP;
          y = 18 + (migrated.length % 6) * CASCADE_STEP;
          break;
        }
      }
    }

    const zIndex = Number.isFinite(Number(rawItem.zIndex)) ? Math.max(1, Math.round(Number(rawItem.zIndex))) : index + 1;
    migrated.push({
      id,
      type,
      title,
      x,
      y,
      width,
      height,
      zIndex,
      minimized: Boolean(rawItem.minimized),
      maximized: Boolean(rawItem.maximized),
      snapped: rawItem.snapped === 'left' || rawItem.snapped === 'right' ? rawItem.snapped : null,
      prevBounds: sanitizePrevBounds(rawItem.prevBounds, meta),
      data: normalizeWidgetData(type, rawItem.data)
    });
  });

  // Compact zIndex cleanly to 1..N while keeping relative order
  const sortedByZ = [...migrated].sort((a, b) => a.zIndex - b.zIndex);
  sortedByZ.forEach((w, idx) => {
    w.zIndex = idx + 1;
  });

  if (changed) saveWidgets(spaceId, migrated);
  return migrated;
}

function updateCardPosition(cardEl, widget, state) {
  cardEl.hidden = Boolean(widget.minimized);
  cardEl.classList.toggle('is-maximized', Boolean(widget.maximized));
  cardEl.classList.toggle('is-snapped', Boolean(widget.snapped) && !widget.maximized);
  cardEl.classList.toggle('is-focused', Boolean(state && state.focusedId === widget.id && !widget.minimized));
  cardEl.style.zIndex = String(widget.zIndex || 1);

  if (widget.maximized) {
    cardEl.style.left = '0px';
    cardEl.style.top = '0px';
    cardEl.style.width = '100%';
    cardEl.style.height = '100%';
  } else {
    const disp = computeDisplayBounds(widget, state);
    cardEl.style.left = `${Math.round(disp.x)}px`;
    cardEl.style.top = `${Math.round(disp.y)}px`;
    cardEl.style.width = `${Math.round(disp.width)}px`;
    cardEl.style.height = `${Math.round(disp.height)}px`;
  }
}

function applyAllPositions(state) {
  for (const widget of state.widgets) {
    const cardEl = state.cardMap.get(widget.id);
    if (cardEl) updateCardPosition(cardEl, widget, state);
  }
}

function pickTopVisibleWidgetId(state) {
  let top = null;
  for (const w of state.widgets) {
    if (w.minimized) continue;
    if (!top || (w.zIndex || 0) > (top.zIndex || 0)) top = w;
  }
  return top ? top.id : null;
}

function renderMinimizedDock(state) {
  const dockEl = state.minimizedDock;
  if (!dockEl) return;
  const minimized = state.widgets.filter((w) => w.minimized);
  dockEl.hidden = minimized.length === 0;
  dockEl.replaceChildren();

  for (const w of minimized) {
    const meta = WIDGET_META[w.type] || WIDGET_META.note;
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'minimized-pill';
    pill.title = t('workspace.restorePillTitle', { title: w.title });

    const iconSpan = document.createElement('span');
    iconSpan.className = 'minimized-pill-icon';
    iconSpan.textContent = meta.icon;

    const textSpan = document.createElement('span');
    textSpan.className = 'minimized-pill-title';
    textSpan.textContent = w.title;

    pill.append(iconSpan, textSpan);
    pill.addEventListener('click', () => activateSpaceWindow(state.spaceId, w.id));
    dockEl.appendChild(pill);
  }
}

function focusWidget(state, widgetId, shouldSave = true) {
  const target = state.widgets.find((w) => w.id === widgetId);
  if (!target) return;

  const changedOrder = (target.zIndex || 0) < state.topZ || state.focusedId !== widgetId;
  if ((target.zIndex || 0) < state.topZ || target.zIndex === undefined) {
    state.topZ += 1;
    if (state.topZ > 2000) {
      const sorted = [...state.widgets].sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));
      sorted.forEach((w, idx) => {
        w.zIndex = idx + 1;
      });
      state.topZ = sorted.length + 1;
    }
    target.zIndex = state.topZ;
  }
  state.focusedId = widgetId;

  for (const w of state.widgets) {
    const cardEl = state.cardMap.get(w.id);
    if (!cardEl) continue;
    cardEl.style.zIndex = String(w.zIndex || 1);
    cardEl.classList.toggle('is-focused', w.id === widgetId && !w.minimized);
  }

  if (changedOrder) {
    if (shouldSave) saveWidgets(state.spaceId, state.widgets);
    scheduleWebPanelsSync();
    dispatchLayoutEvent('slate:windows-updated', { spaceId: state.spaceId });
  }
}

function syncEmptyHint(state) {
  let hint = state.grid.querySelector('.grid-empty-hint');
  if (state.widgets.length === 0) {
    if (!hint) {
      hint = document.createElement('div');
      hint.className = 'grid-empty-hint';
      hint.textContent = t('workspace.emptyCanvasHint');
      state.grid.appendChild(hint);
    }
  } else if (hint) {
    hint.remove();
  }
}

function appendMarkdownInline(parent, text) {
  const tokenRe = /(`[^`\n]+?`|\*\*[^*\n]+?\*\*|~~[^~\n]+?~~|\*[^*\n]+?\*|https?:\/\/[^\s<>"')]+)/g;
  let lastIdx = 0;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parent.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
    }
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      const code = document.createElement('code');
      code.className = 'note-md-inline-code';
      code.textContent = token.slice(1, -1);
      parent.appendChild(code);
    } else if (token.startsWith('**') && token.endsWith('**')) {
      const strong = document.createElement('strong');
      strong.textContent = token.slice(2, -2);
      parent.appendChild(strong);
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      const del = document.createElement('del');
      del.textContent = token.slice(2, -2);
      parent.appendChild(del);
    } else if (token.startsWith('*') && token.endsWith('*')) {
      const em = document.createElement('em');
      em.textContent = token.slice(1, -1);
      parent.appendChild(em);
    } else if (/^https?:\/\//i.test(token)) {
      const a = document.createElement('a');
      a.className = 'note-md-link';
      a.href = '#';
      a.textContent = token;
      a.title = token;
      a.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        queuePanelInvoke('open_local_path', { path: token });
      });
      parent.appendChild(a);
    }
    lastIdx = match.index + token.length;
  }
  if (lastIdx < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIdx)));
  }
}

function renderMarkdownInto(container, markdownText, onToggleTaskLine) {
  container.replaceChildren();
  const lines = String(markdownText || '').split(/\r?\n/);
  let i = 0;
  let listEl = null;

  const flushList = () => {
    if (listEl) {
      container.appendChild(listEl);
      listEl = null;
    }
  };

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    const fenceMatch = line.match(/^```([a-zA-Z0-9_-]*)\s*$/);
    if (fenceMatch) {
      flushList();
      const lang = (fenceMatch[1] || '').trim() || 'code';
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;

      const block = document.createElement('div');
      block.className = 'note-code-block';

      const head = document.createElement('div');
      head.className = 'note-code-head';
      const langEl = document.createElement('span');
      langEl.textContent = lang;

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'note-code-copy';
      copyBtn.textContent = t('common.copy');
      const codeContent = codeLines.join('\n');
      copyBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          await navigator.clipboard.writeText(codeContent);
          copyBtn.dataset.state = 'copied';
          copyBtn.textContent = t('common.copied');
          setTimeout(() => {
            delete copyBtn.dataset.state;
            copyBtn.textContent = t('common.copy');
          }, 1400);
        } catch {
          copyBtn.dataset.state = 'error';
          copyBtn.textContent = t('common.error');
        }
      });

      const pre = document.createElement('pre');
      const codeEl = document.createElement('code');
      codeEl.textContent = codeContent;
      pre.appendChild(codeEl);

      head.append(langEl, copyBtn);
      block.append(head, pre);
      container.appendChild(block);
      continue;
    }

    // Headings (#, ##, ###)
    const headingMatch = line.match(/^(#{1,3})\s+(.*)$/);
    if (headingMatch) {
      flushList();
      const level = headingMatch[1].length;
      const h = document.createElement(`h${level}`);
      h.className = `note-md-h${level}`;
      appendMarkdownInline(h, headingMatch[2]);
      container.appendChild(h);
      i += 1;
      continue;
    }

    // Task checkbox (- [ ] / - [x])
    const taskMatch = line.match(/^[-*]\s+\[([ xX])\]\s*(.*)$/);
    if (taskMatch) {
      if (!listEl || !listEl.classList.contains('is-task-list')) {
        flushList();
        listEl = document.createElement('ul');
        listEl.className = 'note-md-list is-task-list';
      }
      const lineIdx = i;
      const checked = taskMatch[1].toLowerCase() === 'x';
      const li = document.createElement('li');
      li.className = 'note-md-task';
      if (checked) li.classList.add('is-done');

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = checked;
      cb.addEventListener('change', () => onToggleTaskLine(lineIdx));

      const span = document.createElement('span');
      appendMarkdownInline(span, taskMatch[2]);

      li.append(cb, span);
      listEl.appendChild(li);
      i += 1;
      continue;
    }

    // Bullet list (- or *)
    const bulletMatch = line.match(/^[-*]\s+(.*)$/);
    if (bulletMatch) {
      if (!listEl || listEl.classList.contains('is-task-list')) {
        flushList();
        listEl = document.createElement('ul');
        listEl.className = 'note-md-list';
      }
      const li = document.createElement('li');
      appendMarkdownInline(li, bulletMatch[1]);
      listEl.appendChild(li);
      i += 1;
      continue;
    }

    flushList();

    if (!line.trim()) {
      const spacer = document.createElement('div');
      spacer.className = 'note-md-spacer';
      container.appendChild(spacer);
      i += 1;
      continue;
    }

    const p = document.createElement('p');
    p.className = 'note-md-p';
    appendMarkdownInline(p, line);
    container.appendChild(p);
    i += 1;
  }

  flushList();
}

function highlightPreviewMatches(container, query) {
  const clean = query.trim().toLowerCase();
  if (!clean) return [];

  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !node.parentElement) return NodeFilter.FILTER_REJECT;
      if (node.parentElement.closest('button')) return NodeFilter.FILTER_REJECT;
      return node.nodeValue.toLowerCase().includes(clean)
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT;
    }
  });

  const nodes = [];
  let n;
  while ((n = walker.nextNode())) nodes.push(n);

  const hits = [];
  for (const textNode of nodes) {
    const val = textNode.nodeValue;
    const lower = val.toLowerCase();
    const frag = document.createDocumentFragment();
    let pos = 0;
    let found = lower.indexOf(clean, pos);
    while (found !== -1) {
      if (found > pos) frag.appendChild(document.createTextNode(val.slice(pos, found)));
      const mark = document.createElement('mark');
      mark.className = 'note-search-hit';
      mark.textContent = val.slice(found, found + clean.length);
      frag.appendChild(mark);
      hits.push(mark);
      pos = found + clean.length;
      found = lower.indexOf(clean, pos);
    }
    if (pos < val.length) frag.appendChild(document.createTextNode(val.slice(pos)));
    textNode.parentNode.replaceChild(frag, textNode);
  }
  return hits;
}

function renderNoteBody(bodyEl, widget, state) {
  if (!Array.isArray(widget.data?.tabs) || widget.data.tabs.length === 0) {
    widget.data = normalizeWidgetData('note', widget.data);
  }

  const shell = document.createElement('div');
  shell.className = 'note-shell';

  const tabsRow = document.createElement('div');
  tabsRow.className = 'note-tabs-row';
  const tabsScroll = document.createElement('div');
  tabsScroll.className = 'note-tabs-scroll';
  const renameTabBtn = document.createElement('button');
  renameTabBtn.type = 'button';
  renameTabBtn.className = 'note-tab-rename';
  renameTabBtn.textContent = '✎';
  renameTabBtn.title = t('note.renameTabTitle');
  const addTabBtn = document.createElement('button');
  addTabBtn.type = 'button';
  addTabBtn.className = 'note-tab-add';
  addTabBtn.textContent = '+';
  addTabBtn.title = t('note.newTabTitle');
  tabsRow.append(tabsScroll, renameTabBtn, addTabBtn);

  const toolbar = document.createElement('div');
  toolbar.className = 'note-toolbar';

  const modeSwitch = document.createElement('div');
  modeSwitch.className = 'note-mode-switch';
  const editModeBtn = document.createElement('button');
  editModeBtn.type = 'button';
  editModeBtn.className = 'note-mode-btn';
  editModeBtn.textContent = t('note.modeText');
  const previewModeBtn = document.createElement('button');
  previewModeBtn.type = 'button';
  previewModeBtn.className = 'note-mode-btn';
  previewModeBtn.textContent = t('note.modeMarkdown');
  modeSwitch.append(editModeBtn, previewModeBtn);

  const fmtGroup = document.createElement('div');
  fmtGroup.className = 'note-fmt-group';

  const searchToggleBtn = document.createElement('button');
  searchToggleBtn.type = 'button';
  searchToggleBtn.className = 'note-tool-btn';
  searchToggleBtn.textContent = '🔍';
  searchToggleBtn.title = t('note.searchTitle');

  toolbar.append(modeSwitch, fmtGroup, searchToggleBtn);

  const searchBar = document.createElement('div');
  searchBar.className = 'note-search-bar';
  searchBar.hidden = true;
  const searchInput = document.createElement('input');
  searchInput.type = 'text';
  searchInput.className = 'note-search-input';
  searchInput.placeholder = t('note.searchPlaceholder');
  const searchCountEl = document.createElement('span');
  searchCountEl.className = 'note-search-count';
  searchCountEl.textContent = '0 / 0';
  const prevMatchBtn = document.createElement('button');
  prevMatchBtn.type = 'button';
  prevMatchBtn.className = 'note-tool-btn';
  prevMatchBtn.textContent = '↑';
  const nextMatchBtn = document.createElement('button');
  nextMatchBtn.type = 'button';
  nextMatchBtn.className = 'note-tool-btn';
  nextMatchBtn.textContent = '↓';
  const closeSearchBtn = document.createElement('button');
  closeSearchBtn.type = 'button';
  closeSearchBtn.className = 'note-tool-btn';
  closeSearchBtn.textContent = '✕';
  searchBar.append(searchInput, searchCountEl, prevMatchBtn, nextMatchBtn, closeSearchBtn);

  const textarea = document.createElement('textarea');
  textarea.className = 'note-textarea';
  textarea.placeholder = t('note.editorPlaceholder');

  const previewEl = document.createElement('div');
  previewEl.className = 'note-md-preview';

  shell.append(tabsRow, toolbar, searchBar, textarea, previewEl);
  bodyEl.appendChild(shell);

  let matchIdx = -1;
  let editMatchRanges = [];
  let previewHits = [];

  const getActiveTab = () => {
    const found = widget.data.tabs.find((t) => t.id === widget.data.activeTabId);
    if (found) return found;
    widget.data.activeTabId = widget.data.tabs[0].id;
    return widget.data.tabs[0];
  };

  const applySearch = (jumpToCurrent = false) => {
    const q = searchInput.value.trim().toLowerCase();
    const tab = getActiveTab();

    if (widget.data.mode === 'preview') {
      renderMarkdownInto(previewEl, tab.content, onToggleTaskLine);
      previewHits = q ? highlightPreviewMatches(previewEl, q) : [];
      editMatchRanges = [];
      if (previewHits.length === 0) {
        matchIdx = -1;
        searchCountEl.textContent = '0 / 0';
        return;
      }
      if (matchIdx < 0 || matchIdx >= previewHits.length) matchIdx = 0;
      previewHits.forEach((el, idx) => el.classList.toggle('is-current', idx === matchIdx));
      searchCountEl.textContent = `${matchIdx + 1} / ${previewHits.length}`;
      if (jumpToCurrent) {
        previewHits[matchIdx].scrollIntoView({ block: 'nearest' });
      }
    } else {
      previewHits = [];
      editMatchRanges = [];
      if (q) {
        const lower = (tab.content || '').toLowerCase();
        let pos = lower.indexOf(q, 0);
        while (pos !== -1) {
          editMatchRanges.push([pos, pos + q.length]);
          pos = lower.indexOf(q, pos + q.length);
        }
      }
      if (editMatchRanges.length === 0) {
        matchIdx = -1;
        searchCountEl.textContent = '0 / 0';
        return;
      }
      if (matchIdx < 0 || matchIdx >= editMatchRanges.length) matchIdx = 0;
      searchCountEl.textContent = `${matchIdx + 1} / ${editMatchRanges.length}`;
      if (jumpToCurrent) {
        const [start, end] = editMatchRanges[matchIdx];
        textarea.focus();
        textarea.setSelectionRange(start, end);
        const lineNum = tab.content.slice(0, start).split('\n').length;
        textarea.scrollTop = Math.max(0, (lineNum - 2) * 20);
      }
    }
  };

  const onToggleTaskLine = (lineIdx) => {
    const tab = getActiveTab();
    const lines = String(tab.content || '').split(/\r?\n/);
    if (lineIdx < 0 || lineIdx >= lines.length) return;
    lines[lineIdx] = lines[lineIdx].replace(/^([-*]\s+\[)([ xX])(\])/, (_, a, stateChar, b) =>
      `${a}${stateChar.toLowerCase() === 'x' ? ' ' : 'x'}${b}`
    );
    tab.content = lines.join('\n');
    textarea.value = tab.content;
    saveWidgets(state.spaceId, state.widgets);
    syncEditorView();
  };

  const syncEditorView = () => {
    const tab = getActiveTab();
    const isPreview = widget.data.mode === 'preview';
    editModeBtn.classList.toggle('active', !isPreview);
    previewModeBtn.classList.toggle('active', isPreview);
    fmtGroup.hidden = isPreview;
    textarea.hidden = isPreview;
    previewEl.hidden = !isPreview;
    if (textarea.value !== tab.content) textarea.value = tab.content;

    if (isPreview) {
      renderMarkdownInto(previewEl, tab.content, onToggleTaskLine);
      if (!searchBar.hidden && searchInput.value.trim()) applySearch(false);
    } else if (!searchBar.hidden && searchInput.value.trim()) {
      applySearch(false);
    }
  };

  const startNoteTabRename = (tabId) => {
    const tab = widget.data.tabs.find((t) => t.id === tabId);
    const btn = Array.from(tabsScroll.children).find((el) => el.dataset?.tabId === tabId);
    if (!tab || !btn || btn.dataset.renaming === 'true') return;
    const label = btn.querySelector('.note-tab-title');
    if (!label) return;

    btn.dataset.renaming = 'true';
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'note-tab-input';
    inp.value = tab.title;
    inp.maxLength = 24;
    label.style.display = 'none';
    btn.insertBefore(inp, label);
    inp.focus();
    inp.select();

    let done = false;
    const commit = (save) => {
      if (done) return;
      done = true;
      delete btn.dataset.renaming;
      const next = inp.value.trim();
      if (save && next) {
        tab.title = next;
        saveWidgets(state.spaceId, state.widgets);
      }
      inp.remove();
      label.textContent = tab.title;
      label.style.display = '';
    };

    ['click', 'dblclick', 'pointerdown'].forEach((evt) => {
      inp.addEventListener(evt, (ev) => ev.stopPropagation());
    });
    inp.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') {
        ev.preventDefault();
        commit(true);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        commit(false);
      }
    });
    inp.addEventListener('blur', () => commit(true));
  };

  const renderTabs = () => {
    tabsScroll.replaceChildren();
    const active = getActiveTab();

    widget.data.tabs.forEach((tab) => {
      const btn = document.createElement('div');
      btn.className = 'note-tab';
      btn.dataset.tabId = tab.id;
      if (tab.id === active.id) btn.classList.add('active');

      const label = document.createElement('span');
      label.className = 'note-tab-title';
      label.textContent = translateDefaultNoteTabTitle(tab.title);
      label.title = t('note.tabRenameHint');

      btn.addEventListener('click', (e) => {
        if (e.target.closest('.note-tab-close, input')) return;
        if (widget.data.activeTabId === tab.id) return;
        widget.data.activeTabId = tab.id;
        matchIdx = 0;
        saveWidgets(state.spaceId, state.widgets);
        tabsScroll.querySelectorAll('.note-tab').forEach((el) => {
          el.classList.toggle('active', el.dataset.tabId === tab.id);
        });
        syncEditorView();
      });

      btn.addEventListener('dblclick', (e) => {
        if (e.target.closest('.note-tab-close, input')) return;
        e.stopPropagation();
        startNoteTabRename(tab.id);
      });

      btn.addEventListener('contextmenu', (e) => {
        if (e.target.closest('.note-tab-close, input')) return;
        e.preventDefault();
        e.stopPropagation();
        startNoteTabRename(tab.id);
      });

      btn.appendChild(label);

      if (widget.data.tabs.length > 1) {
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'note-tab-close';
        del.textContent = '×';
        del.title = t('note.deleteTabTitle');
        del.addEventListener('click', (e) => {
          e.stopPropagation();
          const idx = widget.data.tabs.findIndex((x) => x.id === tab.id);
          widget.data.tabs = widget.data.tabs.filter((x) => x.id !== tab.id);
          if (widget.data.activeTabId === tab.id) {
            widget.data.activeTabId = widget.data.tabs[Math.max(0, idx - 1)].id;
          }
          saveWidgets(state.spaceId, state.widgets);
          renderTabs();
          syncEditorView();
        });
        btn.appendChild(del);
      }

      tabsScroll.appendChild(btn);
    });
  };

  renameTabBtn.addEventListener('click', () => {
    startNoteTabRename(getActiveTab().id);
  });

  addTabBtn.addEventListener('click', () => {
    const used = new Set(widget.data.tabs.map((t) => t.id));
    const newTab = {
      id: generateId(used),
      title: t('note.defaultTabTitle', { index: widget.data.tabs.length + 1 }),
      content: ''
    };
    widget.data.tabs.push(newTab);
    widget.data.activeTabId = newTab.id;
    saveWidgets(state.spaceId, state.widgets);
    renderTabs();
    syncEditorView();
    if (widget.data.mode === 'edit') textarea.focus();
  });

  const insertMarkdown = (kind) => {
    const tab = getActiveTab();
    const start = textarea.selectionStart ?? tab.content.length;
    const end = textarea.selectionEnd ?? start;
    const selected = tab.content.slice(start, end);
    let insert = '';
    let caretDelta = 0;

    if (kind === 'h') {
      const text = selected || t('note.mdHeadingSample');
      insert = `## ${text}`;
      caretDelta = insert.length;
    } else if (kind === 'b') {
      const text = selected || t('note.mdBoldSample');
      insert = `**${text}**`;
      caretDelta = selected ? insert.length : 2 + text.length;
    } else if (kind === 'code') {
      const text = selected || t('note.mdCodeSample');
      if (text.includes('\n')) {
        insert = `\`\`\`\n${text}\n\`\`\``;
        caretDelta = insert.length;
      } else {
        insert = `\`${text}\``;
        caretDelta = insert.length;
      }
    } else {
      const text = selected || t('note.mdListSample');
      insert = text
        .split('\n')
        .map((l) => `- ${l}`)
        .join('\n');
      caretDelta = insert.length;
    }

    tab.content = tab.content.slice(0, start) + insert + tab.content.slice(end);
    textarea.value = tab.content;
    textarea.focus();
    textarea.setSelectionRange(start + caretDelta, start + caretDelta);
    saveWidgets(state.spaceId, state.widgets);
  };

  const fmtBtns = [];
  [
    { kind: 'h', label: 'H', titleKey: 'note.mdHeadingTitle' },
    { kind: 'b', label: 'B', titleKey: 'note.mdBoldTitle' },
    { kind: 'code', label: '</>', titleKey: 'note.mdCodeTitle' },
    { kind: 'list', label: '•', titleKey: 'note.mdListTitle' }
  ].forEach((btnDef) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'note-tool-btn';
    b.textContent = btnDef.label;
    b.title = t(btnDef.titleKey);
    b.addEventListener('click', () => insertMarkdown(btnDef.kind));
    fmtGroup.appendChild(b);
    fmtBtns.push({ el: b, titleKey: btnDef.titleKey });
  });

  editModeBtn.addEventListener('click', () => {
    widget.data.mode = 'edit';
    saveWidgets(state.spaceId, state.widgets);
    syncEditorView();
  });

  previewModeBtn.addEventListener('click', () => {
    widget.data.mode = 'preview';
    saveWidgets(state.spaceId, state.widgets);
    syncEditorView();
  });

  const openSearch = () => {
    searchBar.hidden = false;
    searchToggleBtn.classList.add('active');
    searchInput.focus();
    searchInput.select();
    applySearch(false);
  };

  const closeSearch = () => {
    searchBar.hidden = true;
    searchToggleBtn.classList.remove('active');
    searchInput.value = '';
    matchIdx = -1;
    if (widget.data.mode === 'preview') {
      renderMarkdownInto(previewEl, getActiveTab().content, onToggleTaskLine);
    }
  };

  searchToggleBtn.addEventListener('click', () => {
    if (searchBar.hidden) openSearch();
    else closeSearch();
  });
  closeSearchBtn.addEventListener('click', closeSearch);

  searchInput.addEventListener('input', () => {
    matchIdx = 0;
    applySearch(false);
  });

  const stepMatch = (delta) => {
    const count = widget.data.mode === 'preview' ? previewHits.length : editMatchRanges.length;
    if (count === 0) return;
    matchIdx = (matchIdx + delta + count) % count;
    applySearch(true);
  };

  prevMatchBtn.addEventListener('click', () => stepMatch(-1));
  nextMatchBtn.addEventListener('click', () => stepMatch(1));
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      stepMatch(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeSearch();
    }
  });

  shell.addEventListener('keydown', (e) => {
    if (e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyF') {
      e.preventDefault();
      e.stopPropagation();
      openSearch();
    } else if (e.key === 'F2' && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      e.stopPropagation();
      startNoteTabRename(getActiveTab().id);
    }
  });

  textarea.addEventListener('input', () => {
    const tab = getActiveTab();
    tab.content = textarea.value;
    saveWidgets(state.spaceId, state.widgets);
    if (!searchBar.hidden && searchInput.value.trim()) applySearch(false);
  });

  state.noteAppendMap?.set(widget.id, () => {
    syncEditorView();
  });

  state.langSyncMap?.set(widget.id, () => {
    renameTabBtn.title = t('note.renameTabTitle');
    addTabBtn.title = t('note.newTabTitle');
    editModeBtn.textContent = t('note.modeText');
    previewModeBtn.textContent = t('note.modeMarkdown');
    searchToggleBtn.title = t('note.searchTitle');
    searchInput.placeholder = t('note.searchPlaceholder');
    textarea.placeholder = t('note.editorPlaceholder');
    fmtBtns.forEach(({ el, titleKey }) => {
      el.title = t(titleKey);
    });
    if (!tabsScroll.querySelector('input')) {
      renderTabs();
    }
    previewEl.querySelectorAll('.note-code-copy').forEach((btn) => {
      if (btn.dataset.state === 'copied') btn.textContent = t('common.copied');
      else if (btn.dataset.state === 'error') btn.textContent = t('common.error');
      else btn.textContent = t('common.copy');
    });
  });
  renderTabs();
  syncEditorView();
}

function renderChecklistBody(bodyEl, widget, state) {
  const form = document.createElement('form');
  form.className = 'todo-add-row';

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'todo-input';
  input.placeholder = t('checklist.newTaskPlaceholder');

  const addBtn = document.createElement('button');
  addBtn.type = 'submit';
  addBtn.className = 'todo-add-btn';
  addBtn.textContent = '+';

  form.append(input, addBtn);

  const list = document.createElement('ul');
  list.className = 'todo-list';

  const appendItemRow = (item) => {
    const li = document.createElement('li');
    li.className = 'todo-item';
    li.classList.toggle('done', item.done);

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = item.done;
    checkbox.addEventListener('change', () => {
      item.done = checkbox.checked;
      li.classList.toggle('done', item.done);
      saveWidgets(state.spaceId, state.widgets);
    });

    const textSpan = document.createElement('span');
    textSpan.className = 'todo-text';
    textSpan.textContent = item.text;

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'todo-del-btn';
    delBtn.setAttribute('aria-label', t('checklist.deleteTaskAria'));
    delBtn.textContent = '×';
    delBtn.addEventListener('click', () => {
      widget.data.items = widget.data.items.filter((x) => x !== item);
      li.remove();
      saveWidgets(state.spaceId, state.widgets);
    });

    li.append(checkbox, textSpan, delBtn);
    list.appendChild(li);
  };

  widget.data.items.forEach(appendItemRow);
  state.checklistAppendMap?.set(widget.id, appendItemRow);

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    const item = { id: generateId(), text, done: false };
    widget.data.items.push(item);
    appendItemRow(item);
    input.value = '';
    saveWidgets(state.spaceId, state.widgets);
  });

  state.langSyncMap?.set(widget.id, () => {
    input.placeholder = t('checklist.newTaskPlaceholder');
    list.querySelectorAll('.todo-del-btn').forEach((btn) => {
      btn.setAttribute('aria-label', t('checklist.deleteTaskAria'));
    });
  });
  bodyEl.append(form, list);
}

function renderAiBody(bodyEl, widget, state) {
  const toolbar = document.createElement('div');
  toolbar.className = 'ai-toolbar';

  const providerSelect = document.createElement('select');
  providerSelect.className = 'ai-provider-select';
  for (const p of AI_PROVIDERS) {
    const opt = document.createElement('option');
    opt.value = p.value;
    opt.textContent = p.labelKey ? t(p.labelKey) : p.label;
    providerSelect.appendChild(opt);
  }
  providerSelect.value = VALID_PROVIDERS.has(widget.data.provider) ? widget.data.provider : 'lmstudio';

  const portInput = document.createElement('input');
  portInput.type = 'text';
  portInput.inputMode = 'numeric';
  portInput.maxLength = 5;
  portInput.className = 'ai-port-input';
  portInput.placeholder = DEFAULT_AI_PORT;
  portInput.title = t('workspace.aiPortTitle');
  portInput.value = widget.data.port || getAiPort();

  const reloadBtn = document.createElement('button');
  reloadBtn.type = 'button';
  reloadBtn.className = 'ai-reload-btn';
  reloadBtn.title = t('workspace.reloadPanelTitle');
  reloadBtn.setAttribute('aria-label', t('workspace.reloadPanelTitle'));
  reloadBtn.textContent = '↻';

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'ai-clear-btn';
  clearBtn.textContent = t('common.clear');

  toolbar.append(providerSelect, portInput, reloadBtn, clearBtn);

  const messagesEl = document.createElement('div');
  messagesEl.className = 'ai-messages';

  const form = document.createElement('form');
  form.className = 'ai-input-row';

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'ai-input';
  input.placeholder = t('workspace.askAiPlaceholder');

  const sendBtn = document.createElement('button');
  sendBtn.type = 'submit';
  sendBtn.className = 'ai-send-btn';
  sendBtn.textContent = t('common.send');

  form.append(input, sendBtn);

  const webHostEl = document.createElement('div');
  webHostEl.className = 'ai-web-host';
  const placeholderEl = document.createElement('span');
  placeholderEl.className = 'ai-web-placeholder';
  placeholderEl.textContent = t('workspace.aiWebPlaceholder');
  const occludedBtn = document.createElement('button');
  occludedBtn.type = 'button';
  occludedBtn.className = 'webclip-occluded-overlay';
  occludedBtn.hidden = true;
  occludedBtn.textContent = t('workspace.occludedOverlay');
  occludedBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    focusWidget(state, widget.id);
  });
  webHostEl.append(placeholderEl, occludedBtn);
  state.webHostMap.set(widget.id, webHostEl);
  state.occludedMap?.set(widget.id, occludedBtn);
  state.resizeObserver?.observe(webHostEl);

  state.langSyncMap?.set(widget.id, () => {
    Array.from(providerSelect.options).forEach((opt) => {
      const def = AI_PROVIDER_MAP.get(opt.value);
      if (def?.labelKey) opt.textContent = t(def.labelKey);
    });
    portInput.title = t('workspace.aiPortTitle');
    reloadBtn.title = t('workspace.reloadPanelTitle');
    reloadBtn.setAttribute('aria-label', t('workspace.reloadPanelTitle'));
    clearBtn.textContent = t('common.clear');
    input.placeholder = t('workspace.askAiPlaceholder');
    sendBtn.textContent = t('common.send');
    placeholderEl.textContent = t('workspace.aiWebPlaceholder');
    occludedBtn.textContent = t('workspace.occludedOverlay');
  });

  bodyEl.append(toolbar, messagesEl, form, webHostEl);

  const appendMessageEl = (role, text) => {
    const msgEl = document.createElement('div');
    msgEl.className = `ai-msg ai-msg-${role}`;
    msgEl.textContent = text;
    messagesEl.appendChild(msgEl);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    return msgEl;
  };

  const syncProviderMode = () => {
    const isLmStudio = providerSelect.value === 'lmstudio';
    portInput.style.display = isLmStudio ? '' : 'none';
    clearBtn.style.display = isLmStudio ? '' : 'none';
    messagesEl.style.display = isLmStudio ? '' : 'none';
    form.style.display = isLmStudio ? '' : 'none';
    reloadBtn.style.display = isLmStudio ? 'none' : '';
    webHostEl.style.display = isLmStudio ? 'none' : '';
  };

  widget.data.messages.forEach((m) => appendMessageEl(m.role, m.content));
  syncProviderMode();

  portInput.addEventListener('input', () => {
    portInput.value = portInput.value.replace(/\D/g, '');
    const valid = portInput.value || DEFAULT_AI_PORT;
    widget.data.port = valid;
    setAiPort(valid);
    saveWidgets(state.spaceId, state.widgets);
  });

  portInput.addEventListener('blur', () => {
    const num = Number(portInput.value);
    const valid = portInput.value && num >= 1 && num <= 65535 ? portInput.value : DEFAULT_AI_PORT;
    portInput.value = valid;
    widget.data.port = valid;
    setAiPort(valid);
    saveWidgets(state.spaceId, state.widgets);
  });

  providerSelect.addEventListener('change', () => {
    const provider = providerSelect.value;
    widget.data.provider = provider;
    syncProviderMode();
    saveWidgets(state.spaceId, state.widgets);
    dispatchLayoutEvent('slate:ai-provider-changed', {
      spaceId: state.spaceId,
      widgetId: widget.id,
      provider
    });
    if (provider === 'lmstudio') {
      removeWebPanel(widget.id);
    } else {
      scheduleWebPanelsSync();
    }
  });

  reloadBtn.addEventListener('click', () => {
    queuePanelInvoke('reload_web_panel', { id: getWebPanelId(widget.id) });
  });

  clearBtn.addEventListener('click', () => {
    widget.data.messages = [];
    messagesEl.replaceChildren();
    saveWidgets(state.spaceId, state.widgets);
  });

  let isSending = false;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (isSending) return;
    if (providerSelect.value !== 'lmstudio') return;

    const text = input.value.trim();
    if (!text) return;

    const rawPort = (portInput.value || getAiPort()).replace(/\D/g, '');
    const portNum = Number(rawPort);
    if (!rawPort || portNum < 1 || portNum > 65535) {
      appendMessageEl('system', t('workspace.invalidPort'));
      return;
    }
    setAiPort(rawPort);

    widget.data.messages.push({ role: 'user', content: text });
    appendMessageEl('user', text);
    input.value = '';
    saveWidgets(state.spaceId, state.widgets);

    const apiMessages = widget.data.messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({ role: m.role, content: m.content }));

    isSending = true;
    sendBtn.disabled = true;
    const pendingEl = appendMessageEl('system', t('workspace.thinking'));

    try {
      const res = await fetch(`http://localhost:${rawPort}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'local-model', messages: apiMessages, temperature: 0.7 })
      });

      let data = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }

      const content = data?.choices?.[0]?.message?.content;
      if (!res.ok || typeof content !== 'string' || !content.trim()) {
        const errText = data?.error?.message || (!res.ok ? t('ai.httpError', { status: res.status }) : t('workspace.noModelReply'));
        appendMessageEl('system', errText);
        return;
      }

      widget.data.messages.push({ role: 'assistant', content });
      appendMessageEl('assistant', content);
      saveWidgets(state.spaceId, state.widgets);
    } catch {
      appendMessageEl('system', t('workspace.localConnectError', { port: rawPort }));
    } finally {
      pendingEl.remove();
      isSending = false;
      sendBtn.disabled = false;
    }
  });
}

function findWidgetById(widgetId) {
  if (!widgetId) return null;
  for (const state of spaces.values()) {
    const widget = state.widgets.find((w) => w.id === widgetId);
    if (widget) return { state, widget };
  }
  return null;
}

function clearWebClipChanges(widget, state) {
  if (!widget || widget.type !== 'webclip' || !widget.data?.hasChanges) return;
  widget.data.hasChanges = false;
  state.changeDotMap?.get(widget.id)?.classList.remove('is-active');
  saveWidgets(state.spaceId, state.widgets);
}

function renderWebClipBody(bodyEl, widget, state) {
  const toolbar = document.createElement('div');
  toolbar.className = 'webclip-toolbar';

  const urlInput = document.createElement('input');
  urlInput.type = 'text';
  urlInput.className = 'webclip-url-input';
  urlInput.placeholder = 'https://...';
  urlInput.title = t('webclip.urlTitle');
  urlInput.value = widget.data.url || '';

  const pickBtn = document.createElement('button');
  pickBtn.type = 'button';
  pickBtn.className = 'webclip-pick-btn';
  pickBtn.title = t('webclip.pickBlockTitle');
  pickBtn.textContent = '✂';

  const lockBtn = document.createElement('button');
  lockBtn.type = 'button';
  lockBtn.className = 'webclip-lock-btn';
  lockBtn.title = t('webclip.lockClicksTitle');
  lockBtn.setAttribute('aria-label', t('webclip.lockClicksTitle'));
  const syncLockUi = () => {
    const isLocked = Boolean(widget.data.locked);
    lockBtn.classList.toggle('active', isLocked);
    lockBtn.textContent = isLocked ? '🔒' : '🔓';
  };
  syncLockUi();

  const darkBtn = document.createElement('button');
  darkBtn.type = 'button';
  darkBtn.className = 'webclip-dark-btn';
  darkBtn.classList.toggle('active', Boolean(widget.data.darkMode));
  darkBtn.title = t('webclip.darkModeTitle');
  darkBtn.setAttribute('aria-label', t('webclip.darkModeTitle'));
  darkBtn.textContent = '🌙';

  const intervalSelect = document.createElement('select');
  intervalSelect.className = 'webclip-interval-select';
  intervalSelect.title = t('webclip.autoRefreshTitle');
  for (const optDef of REFRESH_INTERVAL_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = String(optDef.value);
    opt.textContent = t(optDef.labelKey);
    intervalSelect.appendChild(opt);
  }
  intervalSelect.value = String(widget.data.refreshMin ?? 0);

  const reloadBtn = document.createElement('button');
  reloadBtn.type = 'button';
  reloadBtn.className = 'ai-reload-btn';
  reloadBtn.title = t('webclip.reloadBlockTitle');
  reloadBtn.setAttribute('aria-label', t('webclip.reloadBlockTitle'));
  reloadBtn.textContent = '↻';

  toolbar.append(urlInput, pickBtn, lockBtn, darkBtn, intervalSelect, reloadBtn);

  const webHostEl = document.createElement('div');
  webHostEl.className = 'ai-web-host';
  const placeholderEl = document.createElement('span');
  placeholderEl.className = 'ai-web-placeholder';
  const occludedBtn = document.createElement('button');
  occludedBtn.type = 'button';
  occludedBtn.className = 'webclip-occluded-overlay';
  occludedBtn.hidden = true;
  occludedBtn.textContent = t('workspace.occludedOverlay');
  occludedBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    focusWidget(state, widget.id);
  });
  webHostEl.append(placeholderEl, occludedBtn);
  state.webHostMap.set(widget.id, webHostEl);
  state.occludedMap?.set(widget.id, occludedBtn);
  state.resizeObserver?.observe(webHostEl);

  const updatePlaceholder = () => {
    if (!widget.data.url) {
      placeholderEl.textContent = t('webclip.placeholderEmpty');
    } else if (widget.data.selector) {
      placeholderEl.textContent = t('webclip.placeholderLoadingClip');
    } else {
      placeholderEl.textContent = t('webclip.placeholderLoadingSite');
    }
  };
  updatePlaceholder();

  state.langSyncMap?.set(widget.id, () => {
    urlInput.title = t('webclip.urlTitle');
    pickBtn.title = t('webclip.pickBlockTitle');
    lockBtn.title = t('webclip.lockClicksTitle');
    lockBtn.setAttribute('aria-label', t('webclip.lockClicksTitle'));
    darkBtn.title = t('webclip.darkModeTitle');
    darkBtn.setAttribute('aria-label', t('webclip.darkModeTitle'));
    intervalSelect.title = t('webclip.autoRefreshTitle');
    Array.from(intervalSelect.options).forEach((opt) => {
      const def = REFRESH_INTERVAL_OPTIONS.find((o) => String(o.value) === opt.value);
      if (def) opt.textContent = t(def.labelKey);
    });
    reloadBtn.title = t('webclip.reloadBlockTitle');
    reloadBtn.setAttribute('aria-label', t('webclip.reloadBlockTitle'));
    occludedBtn.textContent = t('workspace.occludedOverlay');
    updatePlaceholder();
  });

  state.webClipUiMap.set(widget.id, { urlInput, updatePlaceholder });
  if (!lastRefreshAt.has(widget.id)) {
    lastRefreshAt.set(widget.id, Date.now());
  }

  bodyEl.append(toolbar, webHostEl);

  const flashInvalidUrl = () => {
    urlInput.classList.add('is-invalid');
    urlInput.focus();
  };

  urlInput.addEventListener('input', () => {
    urlInput.classList.remove('is-invalid');
  });

  urlInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const raw = urlInput.value.trim();
    if (!raw) {
      widget.data.url = '';
      widget.data.selector = '';
      widget.data.actions = [];
      widget.data.lastHash = '';
      clearWebClipChanges(widget, state);
      updatePlaceholder();
      saveWidgets(state.spaceId, state.widgets);
      scheduleWebPanelsSync();
      return;
    }

    const normalized = normalizeHttpUrl(raw);
    if (!normalized) {
      flashInvalidUrl();
      return;
    }

    urlInput.value = normalized;
    if (normalized !== widget.data.url) {
      widget.data.url = normalized;
      widget.data.selector = '';
      widget.data.actions = [];
      widget.data.lastHash = '';
      widget.data.hasChanges = false;
      state.changeDotMap?.get(widget.id)?.classList.remove('is-active');
      lastRefreshAt.set(widget.id, Date.now());
      updatePlaceholder();
      saveWidgets(state.spaceId, state.widgets);
      scheduleWebPanelsSync();
    }
  });

  pickBtn.addEventListener('click', () => {
    const normalized = normalizeHttpUrl(urlInput.value || widget.data.url);
    if (!normalized) {
      flashInvalidUrl();
      return;
    }
    urlInput.value = normalized;
    widget.data.url = normalized;
    updatePlaceholder();
    saveWidgets(state.spaceId, state.widgets);
    queuePanelInvoke('open_clipper_picker', { widgetId: widget.id, url: normalized });
  });

  lockBtn.addEventListener('click', () => {
    const nextLocked = !widget.data.locked;
    widget.data.locked = nextLocked;
    syncLockUi();
    saveWidgets(state.spaceId, state.widgets);

    const panelId = getWebPanelId(widget.id);
    const cached = panelCache.get(panelId);
    if (cached) {
      cached.locked = nextLocked;
    }
    queuePanelInvoke('set_web_panel_locked', { id: panelId, locked: nextLocked });
  });

  darkBtn.addEventListener('click', () => {
    const nextDark = !widget.data.darkMode;
    widget.data.darkMode = nextDark;
    darkBtn.classList.toggle('active', nextDark);
    saveWidgets(state.spaceId, state.widgets);

    const panelId = getWebPanelId(widget.id);
    const cached = panelCache.get(panelId);
    if (cached) {
      cached.darkMode = nextDark;
    }
    queuePanelInvoke('set_web_panel_dark_mode', { id: panelId, darkMode: nextDark });
  });

  intervalSelect.addEventListener('change', () => {
    const val = Number(intervalSelect.value);
    widget.data.refreshMin = VALID_REFRESH_INTERVALS.has(val) ? val : 0;
    lastRefreshAt.set(widget.id, Date.now());
    saveWidgets(state.spaceId, state.widgets);
  });

  reloadBtn.addEventListener('click', () => {
    clearWebClipChanges(widget, state);
    lastRefreshAt.set(widget.id, Date.now());
    const panelId = getWebPanelId(widget.id);
    if (createdPanels.has(panelId)) {
      queuePanelInvoke('reload_web_panel', { id: panelId });
    } else {
      scheduleWebPanelsSync();
    }
  });
}

function animateWindowTransition(cardEl, durationMs = 190, onDone) {
  cardEl.classList.add('is-animating-bounds');
  setTimeout(() => {
    cardEl.classList.remove('is-animating-bounds');
    if (typeof onDone === 'function') onDone();
  }, durationMs);
}

function getAeroSnapZone(localX, localY, canvasW, canvasH) {
  if (localY <= 10) return 'max';
  if (localX <= 14) return 'left';
  if (localX >= canvasW - 14) return 'right';
  return null;
}

function computeSnapBounds(zone, canvasW, canvasH) {
  if (zone === 'max') return { x: 0, y: 0, width: canvasW, height: canvasH };
  if (zone === 'left') return { x: 0, y: 0, width: Math.floor(canvasW / 2), height: canvasH };
  if (zone === 'right') {
    const leftX = Math.ceil(canvasW / 2);
    return { x: leftX, y: 0, width: canvasW - leftX, height: canvasH };
  }
  return null;
}

function createWidgetCard(widget, state) {
  const meta = WIDGET_META[widget.type] || WIDGET_META.note;
  const cardEl = document.createElement('div');
  cardEl.className = `widget-card widget-type-${widget.type}`;
  cardEl.dataset.widgetId = widget.id;
  updateCardPosition(cardEl, widget, state);

  cardEl.addEventListener('pointerdown', () => {
    if (!widget.minimized) focusWidget(state, widget.id);
  });

  const headerEl = document.createElement('div');
  headerEl.className = 'widget-header';

  const iconEl = document.createElement('span');
  iconEl.className = 'widget-type-icon';
  iconEl.textContent = meta.icon;

  const titleEl = document.createElement('span');
  titleEl.className = 'widget-title';
  titleEl.title = t('workspace.windowTitleHint');
  titleEl.textContent = translateBuiltInWidgetTitle(widget.type, widget.title);

  const spacerEl = document.createElement('span');
  spacerEl.className = 'widget-header-spacer';

  const controlsEl = document.createElement('div');
  controlsEl.className = 'widget-controls';

  const renameBtn = document.createElement('button');
  renameBtn.type = 'button';
  renameBtn.className = 'widget-ctrl-btn ctrl-rename';
  renameBtn.title = t('workspace.renameHeaderTitle');
  renameBtn.setAttribute('aria-label', t('workspace.renameHeaderTitle'));
  renameBtn.textContent = '✎';

  const minBtn = document.createElement('button');
  minBtn.type = 'button';
  minBtn.className = 'widget-ctrl-btn ctrl-min';
  minBtn.title = t('workspace.minimizeTitle');
  minBtn.setAttribute('aria-label', t('workspace.minimizeTitle'));
  minBtn.textContent = '—';

  const maxBtn = document.createElement('button');
  maxBtn.type = 'button';
  maxBtn.className = 'widget-ctrl-btn ctrl-max';
  const syncMaxBtnUi = () => {
    maxBtn.textContent = widget.maximized ? '❐' : '□';
    maxBtn.title = widget.maximized ? t('workspace.restoreTitle') : t('workspace.maximizeTitle');
    maxBtn.setAttribute('aria-label', maxBtn.title);
  };
  syncMaxBtnUi();

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'widget-ctrl-btn ctrl-close';
  closeBtn.title = t('common.close');
  closeBtn.setAttribute('aria-label', t('common.close'));
  closeBtn.textContent = '✕';

  controlsEl.append(renameBtn, minBtn, maxBtn, closeBtn);

  if (widget.type === 'webclip') {
    const dotEl = document.createElement('span');
    dotEl.className = 'widget-change-dot';
    dotEl.classList.toggle('is-active', Boolean(widget.data?.hasChanges));
    dotEl.title = t('workspace.webclipUpdatedDot');
    dotEl.addEventListener('pointerdown', (e) => e.stopPropagation());
    dotEl.addEventListener('click', (e) => {
      e.stopPropagation();
      clearWebClipChanges(widget, state);
    });
    state.changeDotMap.set(widget.id, dotEl);
    headerEl.append(dotEl, iconEl, titleEl, spacerEl, controlsEl);
  } else {
    headerEl.append(iconEl, titleEl, spacerEl, controlsEl);
  }

  const bodyEl = document.createElement('div');
  bodyEl.className = 'widget-body';

  const extraHelpers = {
    save: () => saveWidgets(state.spaceId, state.widgets),
    generateId,
    invoke: (cmd, args = {}) => {
      const fn = window.__TAURI__?.core?.invoke;
      return typeof fn === 'function' ? Promise.resolve(fn(cmd, args)) : Promise.resolve(null);
    }
  };

  if (widget.type === 'note') {
    renderNoteBody(bodyEl, widget, state);
  } else if (widget.type === 'checklist') {
    renderChecklistBody(bodyEl, widget, state);
  } else if (widget.type === 'webclip') {
    renderWebClipBody(bodyEl, widget, state);
  } else if (widget.type === 'shelf') {
    renderShelfBody(bodyEl, widget, state, extraHelpers);
  } else if (widget.type === 'pomodoro') {
    renderPomodoroBody(bodyEl, widget, state, extraHelpers);
  } else if (widget.type === 'monitor') {
    renderMonitorBody(bodyEl, widget, state, extraHelpers);
  } else if (widget.type === 'deadlines') {
    renderDeadlinesBody(bodyEl, widget, state, extraHelpers);
  } else {
    renderAiBody(bodyEl, widget, state);
  }

  cardEl.append(headerEl, bodyEl);

  const toggleMaximize = () => {
    isLayoutDragging = true;
    hideAllWebPanels();

    if (!widget.maximized) {
      widget.prevBounds =
        widget.snapped && widget.prevBounds
          ? widget.prevBounds
          : { x: widget.x, y: widget.y, width: widget.width, height: widget.height };
      widget.maximized = true;
      widget.snapped = null;
    } else {
      widget.maximized = false;
      widget.snapped = null;
      if (widget.prevBounds) {
        const { width: cw, height: ch } = getCanvasSize(state.grid);
        widget.width = clamp(widget.prevBounds.width, meta.minW, cw);
        widget.height = clamp(widget.prevBounds.height, meta.minH, ch);
        widget.x = clamp(widget.prevBounds.x, -widget.width + 80, cw - 80);
        widget.y = clamp(widget.prevBounds.y, 0, Math.max(0, ch - 42));
      }
      widget.prevBounds = null;
    }

    syncMaxBtnUi();
    updateCardPosition(cardEl, widget, state);
    saveWidgets(state.spaceId, state.widgets);
    dispatchLayoutEvent('slate:windows-updated', { spaceId: state.spaceId });
    animateWindowTransition(cardEl, 195, () => {
      isLayoutDragging = false;
      scheduleWebPanelsSync();
      dispatchLayoutEvent('slate:layout-changed', { spaceId: state.spaceId });
    });
  };

  minBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
  minBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    widget.minimized = true;
    cardEl.classList.add('is-minimizing');
    setTimeout(() => {
      cardEl.classList.remove('is-minimizing');
      updateCardPosition(cardEl, widget, state);
      state.focusedId = pickTopVisibleWidgetId(state);
      applyAllPositions(state);
      renderMinimizedDock(state);
      saveWidgets(state.spaceId, state.widgets);
      syncAllWebPanels();
      dispatchLayoutEvent('slate:windows-updated', { spaceId: state.spaceId });
    }, 140);
  });

  maxBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
  maxBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleMaximize();
  });

  // 8-direction free pixel resize
  for (const dir of RESIZE_DIRS) {
    const handle = document.createElement('div');
    handle.className = `widget-resize-handle resize-${dir}`;
    handle.dataset.resizeDir = dir;
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || widget.maximized) return;
      e.stopPropagation();
      e.preventDefault();
      focusWidget(state, widget.id, false);

      const pointerId = e.pointerId;
      const startX = e.clientX;
      const startY = e.clientY;
      const { width: canvasW, height: canvasH } = getCanvasSize(state.grid);
      const startDisp = computeDisplayBounds(widget, state);
      const orig = { x: startDisp.x, y: startDisp.y, width: startDisp.width, height: startDisp.height };
      const origRight = orig.x + orig.width;
      const origBottom = orig.y + orig.height;
      const effMinW = Math.min(meta.minW, Math.max(220, canvasW - 12));
      const effMinH = Math.min(meta.minH, Math.max(160, canvasH - 12));
      let moved = false;

      window.getSelection()?.removeAllRanges();
      isLayoutDragging = true;
      activeManipulatedWidgetId = widget.id;
      activeManipulatedMode = 'resize';
      cardEl.classList.add('is-resizing');
      document.body.classList.add('slate-resizing');
      hideAllWebPanels();
      dispatchLayoutEvent('slate:layout-drag', { spaceId: state.spaceId, dragging: true });

      const onMove = (ev) => {
        if (ev.pointerId !== pointerId) return;
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!moved && Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
        moved = true;

        let { x, y, width, height } = orig;
        if (dir.includes('e')) {
          width = clamp(Math.round(orig.width + dx), effMinW, Math.max(effMinW, canvasW - orig.x + 120));
        } else if (dir.includes('w')) {
          const maxLeft = origRight - effMinW;
          x = clamp(Math.round(orig.x + dx), -200, maxLeft);
          width = origRight - x;
        }
        if (dir.includes('s')) {
          height = clamp(Math.round(orig.height + dy), effMinH, Math.max(effMinH, canvasH - orig.y));
        } else if (dir.includes('n')) {
          const maxTop = origBottom - effMinH;
          y = clamp(Math.round(orig.y + dy), 0, maxTop);
          height = origBottom - y;
        }

        widget.x = x;
        widget.y = y;
        widget.width = width;
        widget.height = height;
        widget.snapped = null;
        widget.prevBounds = null;
        updateCardPosition(cardEl, widget, state);
      };

      const finish = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        window.removeEventListener('blur', onUp);
        cardEl.classList.remove('is-resizing');
        document.body.classList.remove('slate-resizing');
        isLayoutDragging = false;
        activeManipulatedWidgetId = null;
        activeManipulatedMode = null;
        applyAllPositions(state);
        if (moved) {
          saveWidgets(state.spaceId, state.widgets);
        }
        dispatchLayoutEvent('slate:layout-drag', { spaceId: state.spaceId, dragging: false });
        dispatchLayoutEvent('slate:layout-changed', { spaceId: state.spaceId });
        dispatchLayoutEvent('slate:windows-updated', { spaceId: state.spaceId });
      };

      const onUp = (ev) => {
        if (ev.type !== 'blur' && ev.pointerId !== pointerId) return;
        finish();
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
      window.addEventListener('blur', onUp);
    });
    cardEl.appendChild(handle);
  }

  closeBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    closeSpaceWindow(state.spaceId, widget.id);
  });

  const startWindowRename = () => {
    if (headerEl.dataset.editing === 'true') return;
    headerEl.dataset.editing = 'true';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'widget-title-input';
    input.value = widget.title;

    titleEl.style.display = 'none';
    headerEl.insertBefore(input, titleEl);
    input.focus();
    input.select();

    let finished = false;
    const finish = (save) => {
      if (finished) return;
      finished = true;
      delete headerEl.dataset.editing;
      const nextTitle = input.value.trim();
      const changed = save && nextTitle && nextTitle !== widget.title;
      if (changed) {
        widget.title = nextTitle;
        saveWidgets(state.spaceId, state.widgets);
      }
      titleEl.textContent = widget.title;
      input.remove();
      titleEl.style.display = '';
      if (changed) dispatchLayoutEvent('slate:windows-updated', { spaceId: state.spaceId });
    };

    ['click', 'dblclick', 'pointerdown'].forEach((evt) => {
      input.addEventListener(evt, (ev) => ev.stopPropagation());
    });
    input.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') {
        ev.preventDefault();
        finish(true);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
  };

  renameBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
  renameBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    startWindowRename();
  });

  titleEl.addEventListener('dblclick', (e) => {
    e.preventDefault();
    e.stopPropagation();
    startWindowRename();
  });

  titleEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    startWindowRename();
  });

  // Double-click empty titlebar spacer to maximize / restore
  headerEl.addEventListener('dblclick', (e) => {
    if (headerEl.dataset.editing === 'true') return;
    if (e.target.closest('.widget-title, .widget-controls, button, input')) return;
    e.stopPropagation();
    toggleMaximize();
  });

  // Free pixel drag + pull-to-restore + Aero Snap
  headerEl.addEventListener('pointerdown', (e) => {
    if (widget.type === 'webclip' && widget.data?.hasChanges) {
      clearWebClipChanges(widget, state);
    }
    if (e.button !== 0) return;
    if (headerEl.dataset.editing === 'true') return;
    if (e.target.closest('.widget-controls, button, input')) return;

    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    const canvasRect = state.grid.getBoundingClientRect();
    const { width: canvasW, height: canvasH } = getCanvasSize(state.grid);

    const preDragBounds = widget.prevBounds
      ? { ...widget.prevBounds }
      : { x: widget.x, y: widget.y, width: widget.width, height: widget.height };
    const startDisp = computeDisplayBounds(widget, state);

    let active = false;
    let offsetX = startX - canvasRect.left - startDisp.x;
    let offsetY = startY - canvasRect.top - startDisp.y;
    let snapZone = null;
    let snapPreviewEl = null;

    const updateSnapPreview = (zone) => {
      if (!zone) {
        snapPreviewEl?.remove();
        snapPreviewEl = null;
        return;
      }
      const bounds = computeSnapBounds(zone, canvasW, canvasH);
      if (!bounds) return;
      if (!snapPreviewEl) {
        snapPreviewEl = document.createElement('div');
        snapPreviewEl.className = 'window-snap-preview';
        state.grid.appendChild(snapPreviewEl);
      }
      snapPreviewEl.style.left = `${bounds.x + 6}px`;
      snapPreviewEl.style.top = `${bounds.y + 6}px`;
      snapPreviewEl.style.width = `${Math.max(40, bounds.width - 12)}px`;
      snapPreviewEl.style.height = `${Math.max(40, bounds.height - 12)}px`;
    };

    const activateDrag = (ev) => {
      active = true;
      window.getSelection()?.removeAllRanges();
      isLayoutDragging = true;
      activeManipulatedWidgetId = widget.id;
      activeManipulatedMode = 'drag';
      cardEl.classList.add('is-dragging');
      document.body.classList.add('slate-dragging');
      hideAllWebPanels();
      dispatchLayoutEvent('slate:layout-drag', { spaceId: state.spaceId, dragging: true });

      if (widget.maximized || widget.snapped) {
        const localX = ev.clientX - canvasRect.left;
        const localY = ev.clientY - canvasRect.top;
        const ratio = clamp(localX / Math.max(1, canvasW), 0.1, 0.9);
        widget.maximized = false;
        widget.snapped = null;
        widget.width = Math.max(meta.minW, Math.round(preDragBounds.width));
        widget.height = Math.max(meta.minH, Math.round(preDragBounds.height));
        const restoredW = computeDisplayBounds(widget, state).width;
        widget.x = clamp(Math.round(localX - restoredW * ratio), 0, Math.max(0, canvasW - restoredW));
        widget.y = clamp(Math.round(localY - 18), 0, Math.max(0, canvasH - 42));
        widget.prevBounds = null;
        offsetX = localX - widget.x;
        offsetY = localY - widget.y;
        syncMaxBtnUi();
      }
    };

    const onMove = (ev) => {
      if (ev.pointerId !== pointerId) return;
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) <= 4) return;
        activateDrag(ev);
      }

      const localX = ev.clientX - canvasRect.left;
      const localY = ev.clientY - canvasRect.top;
      const curDisp = computeDisplayBounds(widget, state);
      widget.x = clamp(Math.round(localX - offsetX), 0, Math.max(0, canvasW - curDisp.width));
      widget.y = clamp(Math.round(localY - offsetY), 0, Math.max(0, canvasH - curDisp.height));
      updateCardPosition(cardEl, widget, state);

      snapZone = getAeroSnapZone(localX, localY, canvasW, canvasH);
      updateSnapPreview(snapZone);
    };

    const cleanup = (commit) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onCancel);
      if (!active) return;

      updateSnapPreview(null);
      cardEl.classList.remove('is-dragging');
      document.body.classList.remove('slate-dragging');
      activeManipulatedWidgetId = null;
      activeManipulatedMode = null;

      if (commit && snapZone) {
        widget.prevBounds = preDragBounds;
        if (snapZone === 'max') {
          widget.maximized = true;
          widget.snapped = null;
        } else {
          const snappedBounds = computeSnapBounds(snapZone, canvasW, canvasH);
          widget.maximized = false;
          widget.snapped = snapZone;
          widget.x = snappedBounds.x;
          widget.y = snappedBounds.y;
          widget.width = Math.max(meta.minW, snappedBounds.width);
          widget.height = Math.max(meta.minH, snappedBounds.height);
        }
        syncMaxBtnUi();
        updateCardPosition(cardEl, widget, state);
        animateWindowTransition(cardEl, 195, () => {
          isLayoutDragging = false;
          dispatchLayoutEvent('slate:layout-drag', { spaceId: state.spaceId, dragging: false });
          scheduleWebPanelsSync();
        });
      } else {
        isLayoutDragging = false;
        applyAllPositions(state);
        dispatchLayoutEvent('slate:layout-drag', { spaceId: state.spaceId, dragging: false });
      }

      saveWidgets(state.spaceId, state.widgets);
      dispatchLayoutEvent('slate:layout-changed', { spaceId: state.spaceId });
      dispatchLayoutEvent('slate:windows-updated', { spaceId: state.spaceId });
    };

    const onUp = (ev) => {
      if (ev.pointerId !== pointerId) return;
      cleanup(true);
    };

    const onCancel = (ev) => {
      if (ev.type !== 'blur' && ev.pointerId !== pointerId) return;
      cleanup(false);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onCancel);
  });

  state.maxBtnSyncMap?.set(widget.id, syncMaxBtnUi);
  return cardEl;
}

function addWidget(spaceId, type) {
  const state = spaces.get(spaceId);
  if (!state || !WIDGET_META[type]) return null;

  const meta = WIDGET_META[type];
  const { width: canvasW, height: canvasH } = getCanvasSize(state.grid);
  const winWidth = Math.min(meta.width, Math.max(meta.minW, canvasW - 32));
  const winHeight = Math.min(meta.height, Math.max(meta.minH, canvasH - 32));
  const origin = computeCascadeOrigin(state, winWidth, winHeight);
  const existingIds = new Set(state.widgets.map((w) => w.id));

  state.topZ += 1;
  const widget = {
    id: generateId(existingIds),
    type,
    title: getDefaultWidgetTitle(type),
    x: origin.x,
    y: origin.y,
    width: winWidth,
    height: winHeight,
    zIndex: state.topZ,
    minimized: false,
    maximized: false,
    snapped: null,
    prevBounds: null,
    data: normalizeWidgetData(type, null)
  };

  state.widgets.push(widget);
  syncEmptyHint(state);
  const cardEl = createWidgetCard(widget, state);
  cardEl.classList.add('is-entering');
  const finishEnter = () => {
    if (!cardEl.classList.contains('is-entering')) return;
    cardEl.classList.remove('is-entering');
    scheduleWebPanelsSync();
  };
  cardEl.addEventListener('animationend', finishEnter, { once: true });
  setTimeout(finishEnter, 280);
  state.cardMap.set(widget.id, cardEl);
  state.grid.appendChild(cardEl);
  focusWidget(state, widget.id, false);
  saveWidgets(spaceId, state.widgets);
  dispatchLayoutEvent('slate:layout-changed', { spaceId });
  dispatchLayoutEvent('slate:windows-updated', { spaceId });
  return widget;
}

export function addWidgetToSpace(spaceId, type) {
  return addWidget(spaceId, type);
}

export function getSpaceWindowsSnapshot(spaceId) {
  const state = spaces.get(spaceId);
  if (!state) return [];
  return [...state.widgets]
    .sort((a, b) => (b.zIndex || 0) - (a.zIndex || 0))
    .map((w) => ({
      id: w.id,
      type: w.type,
      title: translateBuiltInWidgetTitle(w.type, w.title),
      icon: (WIDGET_META[w.type] || WIDGET_META.note).icon,
      minimized: Boolean(w.minimized),
      maximized: Boolean(w.maximized),
      focused: state.focusedId === w.id && !w.minimized
    }));
}

export function activateSpaceWindow(spaceId, widgetId) {
  const state = spaces.get(spaceId);
  if (!state) return;
  const widget = state.widgets.find((w) => w.id === widgetId);
  const cardEl = state.cardMap.get(widgetId);
  if (!widget || !cardEl) return;

  if (widget.minimized) {
    widget.minimized = false;
    cardEl.classList.add('is-entering');
    setTimeout(() => cardEl.classList.remove('is-entering'), 240);
    renderMinimizedDock(state);
  }
  updateCardPosition(cardEl, widget, state);
  focusWidget(state, widgetId, true);
  dispatchLayoutEvent('slate:layout-changed', { spaceId });
}

export function renameSpaceWindow(spaceId, widgetId, nextTitle) {
  const clean = String(nextTitle || '').trim();
  const state = spaces.get(spaceId);
  if (!clean || !state) return;
  const widget = state.widgets.find((w) => w.id === widgetId);
  if (!widget || widget.title === clean) return;
  widget.title = clean;
  const cardEl = state.cardMap.get(widgetId);
  const titleEl = cardEl?.querySelector('.widget-title');
  if (titleEl) titleEl.textContent = clean;
  saveWidgets(spaceId, state.widgets);
  renderMinimizedDock(state);
  dispatchLayoutEvent('slate:windows-updated', { spaceId });
}

export function closeSpaceWindow(spaceId, widgetId) {
  const state = spaces.get(spaceId);
  if (!state) return;
  const cardEl = state.cardMap.get(widgetId);
  const webHostEl = state.webHostMap?.get(widgetId);
  if (webHostEl) state.resizeObserver?.unobserve(webHostEl);

  state.widgets = state.widgets.filter((w) => w.id !== widgetId);
  state.cardMap.delete(widgetId);
  state.webHostMap?.delete(widgetId);
  state.changeDotMap?.delete(widgetId);
  state.webClipUiMap?.delete(widgetId);
  state.checklistAppendMap?.delete(widgetId);
  state.noteAppendMap?.delete(widgetId);
  state.occludedMap?.delete(widgetId);
  state.maxBtnSyncMap?.delete(widgetId);
  state.langSyncMap?.delete(widgetId);
  cardEl?.remove();

  if (state.focusedId === widgetId) {
    state.focusedId = pickTopVisibleWidgetId(state);
  }
  applyAllPositions(state);
  renderMinimizedDock(state);
  syncEmptyHint(state);
  saveWidgets(spaceId, state.widgets);
  dispatchLayoutEvent('slate:widget-removed', { spaceId, widgetId });
  dispatchLayoutEvent('slate:layout-changed', { spaceId });
  dispatchLayoutEvent('slate:windows-updated', { spaceId });
}

export function cascadeSpaceWindows(spaceId) {
  const state = spaces.get(spaceId);
  if (!state) return;
  const visible = state.widgets
    .filter((w) => !w.minimized)
    .sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));
  if (visible.length === 0) return;

  isLayoutDragging = true;
  hideAllWebPanels();
  const { width: cw, height: ch } = getCanvasSize(state.grid);

  visible.forEach((w, idx) => {
    const meta = WIDGET_META[w.type] || WIDGET_META.note;
    w.maximized = false;
    w.snapped = null;
    w.prevBounds = null;
    w.width = clamp(meta.width, meta.minW, Math.max(meta.minW, cw - 60));
    w.height = clamp(meta.height, meta.minH, Math.max(meta.minH, ch - 60));
    const maxX = Math.max(16, cw - w.width - 16);
    const maxY = Math.max(12, ch - w.height - 16);
    w.x = clamp(24 + (idx % 7) * CASCADE_STEP, 12, maxX);
    w.y = clamp(18 + (idx % 7) * CASCADE_STEP, 12, maxY);
    state.maxBtnSyncMap?.get(w.id)?.();
    const cardEl = state.cardMap.get(w.id);
    if (cardEl) {
      cardEl.classList.add('is-animating-bounds');
      updateCardPosition(cardEl, w, state);
    }
  });

  state.focusedId = visible[visible.length - 1].id;
  applyAllPositions(state);
  saveWidgets(spaceId, state.widgets);
  dispatchLayoutEvent('slate:windows-updated', { spaceId });

  setTimeout(() => {
    state.cardMap.forEach((c) => c.classList.remove('is-animating-bounds'));
    isLayoutDragging = false;
    scheduleWebPanelsSync();
  }, 200);
}

export function minimizeAllSpaceWindows(spaceId) {
  const state = spaces.get(spaceId);
  if (!state) return;
  state.widgets.forEach((w) => {
    w.minimized = true;
  });
  state.focusedId = null;
  applyAllPositions(state);
  renderMinimizedDock(state);
  saveWidgets(spaceId, state.widgets);
  syncAllWebPanels();
  dispatchLayoutEvent('slate:windows-updated', { spaceId });
}

export function triggerSpaceRoutine(spaceId, runBtn) {
  return executeSpaceRoutine(spaceId, runBtn);
}

export function openSpaceRoutineSettings(spaceId) {
  return openRoutineModal(spaceId);
}

function normalizeMuteProcessName(raw) {
  const cleaned = String(raw ?? '').trim().replace(/^["']+|["']+$/g, '').trim();
  if (!cleaned) return '';
  const base = cleaned.split(/[\\/]/).pop() || cleaned;
  return base.trim().toLowerCase().replace(/\.exe$/i, '').trim();
}

function normalizeMuteAppsList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const key = normalizeMuteProcessName(item);
    if (key && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

function loadRoutineConfig(spaceId) {
  const empty = {
    targets: [],
    closeOtherWebPanels: false,
    startPomodoro: false,
    audioOutputId: '',
    muteApps: [],
    layoutId: '',
    hideMainAfter: false
  };
  try {
    const raw = localStorage.getItem(ROUTINE_PREFIX + spaceId);
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    const targets = Array.isArray(parsed?.targets)
      ? parsed.targets
          .filter((item) => item && typeof item.path === 'string' && item.path.trim())
          .map((item) => ({
            id: typeof item.id === 'string' && item.id ? item.id : generateId(),
            path: item.path.trim(),
            name: String(item.name || item.path).trim() || item.path.trim()
          }))
      : [];
    return {
      targets,
      closeOtherWebPanels: Boolean(parsed?.closeOtherWebPanels),
      startPomodoro: Boolean(parsed?.startPomodoro),
      audioOutputId: typeof parsed?.audioOutputId === 'string' ? parsed.audioOutputId.trim() : '',
      muteApps: normalizeMuteAppsList(parsed?.muteApps),
      layoutId: typeof parsed?.layoutId === 'string' ? parsed.layoutId.trim() : '',
      hideMainAfter: Boolean(parsed?.hideMainAfter)
    };
  } catch {
    return empty;
  }
}

export function getSpaceRoutineSummary(spaceId) {
  const cfg = loadRoutineConfig(spaceId);
  const layouts = loadWindowLayouts();
  const hasLayout = Boolean(cfg.layoutId && layouts.some((l) => l.id === cfg.layoutId));
  let actionCount = 0;
  if (cfg.targets.length > 0) actionCount += 1;
  if (cfg.audioOutputId) actionCount += 1;
  if (cfg.muteApps.length > 0) actionCount += 1;
  if (hasLayout) actionCount += 1;
  if (cfg.startPomodoro) actionCount += 1;
  if (cfg.closeOtherWebPanels) actionCount += 1;
  return { actionCount, hasLayout, cfg };
}

function saveRoutineConfig(spaceId, cfg) {
  try {
    localStorage.setItem(ROUTINE_PREFIX + spaceId, JSON.stringify(cfg));
    window.dispatchEvent(new CustomEvent('slate:routine-changed', { detail: { spaceId } }));
  } catch (err) {
    console.warn('Slate: не удалось сохранить сценарий запуска:', err);
  }
}

function normalizeRoutineTargetInput(raw) {
  const trimmed = String(raw ?? '').trim().replace(/^"+|"+$/g, '').trim();
  if (!trimmed) return '';
  if (
    /^[a-zA-Z]:([\\/]|$)/.test(trimmed) ||
    trimmed.startsWith('\\\\') ||
    trimmed.startsWith('/') ||
    /^\.\.?[\\/]/.test(trimmed) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(trimmed)
  ) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

function deriveRoutineTargetName(target) {
  if (/^https?:\/\//i.test(target)) {
    try {
      return new URL(target).hostname.replace(/^www\./i, '') || target;
    } catch {
      return target;
    }
  }
  const parts = target.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : target;
}

function openRoutineModal(spaceId) {
  document.querySelector('.routine-modal-backdrop')?.remove();

  isRoutineModalOpen = true;
  hideAllWebPanels();
  window.dispatchEvent(new CustomEvent('slate:modal-open', { detail: { open: true } }));

  const cfg = loadRoutineConfig(spaceId);
  const invoke = (cmd, args = {}) => {
    const fn = window.__TAURI__?.core?.invoke;
    return typeof fn === 'function' ? Promise.resolve(fn(cmd, args)) : Promise.resolve(null);
  };

  const backdrop = document.createElement('div');
  backdrop.className = 'routine-modal-backdrop';

  const modal = document.createElement('div');
  modal.className = 'routine-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');

  const header = document.createElement('div');
  header.className = 'routine-modal-header';
  const title = document.createElement('span');
  title.className = 'routine-modal-title';
  title.textContent = t('routines.modalTitle');
  const closeX = document.createElement('button');
  closeX.type = 'button';
  closeX.className = 'widget-ctrl-btn';
  closeX.textContent = '✕';
  header.append(title, closeX);

  const addBar = document.createElement('div');
  addBar.className = 'routine-add-bar';
  const addFileBtn = document.createElement('button');
  addFileBtn.type = 'button';
  addFileBtn.className = 'shelf-action-btn';
  addFileBtn.textContent = t('routines.addFile');
  const addFolderBtn = document.createElement('button');
  addFolderBtn.type = 'button';
  addFolderBtn.className = 'shelf-action-btn';
  addFolderBtn.textContent = t('routines.addFolder');
  addBar.append(addFileBtn, addFolderBtn);

  const linkRow = document.createElement('form');
  linkRow.className = 'routine-link-row';
  const linkInput = document.createElement('input');
  linkInput.type = 'text';
  linkInput.className = 'shelf-link-input';
  linkInput.placeholder = t('routines.linkPlaceholder');
  const linkBtn = document.createElement('button');
  linkBtn.type = 'submit';
  linkBtn.className = 'shelf-link-submit';
  linkBtn.textContent = t('routines.addBtn');
  linkRow.append(linkInput, linkBtn);

  const listEl = document.createElement('ul');
  listEl.className = 'routine-target-list';

  const renderTargets = () => {
    listEl.replaceChildren();
    if (cfg.targets.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'routine-target-empty';
      empty.textContent = t('routines.emptyTargets');
      listEl.appendChild(empty);
      return;
    }

    for (const item of cfg.targets) {
      const li = document.createElement('li');
      li.className = 'routine-target-item';
      li.title = item.path;

      const icon = document.createElement('span');
      icon.textContent = /^https?:\/\//i.test(item.path) ? '🌐' : '📎';

      const name = document.createElement('span');
      name.className = 'routine-target-name';
      name.textContent = item.name;

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'shelf-item-btn is-del';
      delBtn.textContent = '×';
      delBtn.addEventListener('click', () => {
        cfg.targets = cfg.targets.filter((x) => x.id !== item.id);
        saveRoutineConfig(spaceId, cfg);
        renderTargets();
      });

      li.append(icon, name, delBtn);
      listEl.appendChild(li);
    }
  };

  const appendPaths = async (rawList) => {
    const existing = new Set(cfg.targets.map((t) => t.path.toLowerCase()));
    const existingIds = new Set(cfg.targets.map((t) => t.id));
    let added = false;

    for (const raw of rawList) {
      const target = normalizeRoutineTargetInput(raw);
      if (!target || existing.has(target.toLowerCase())) continue;
      existing.add(target.toLowerCase());

      let name = deriveRoutineTargetName(target);
      if (!/^https?:\/\//i.test(target)) {
        try {
          const meta = await invoke('get_path_meta', { path: target });
          if (meta && typeof meta.name === 'string' && meta.name.trim()) {
            name = meta.name.trim();
          }
        } catch {
          // keep derived name
        }
      }
      const id = generateId(existingIds);
      existingIds.add(id);
      cfg.targets.push({ id, path: target, name });
      added = true;
    }

    if (added) {
      saveRoutineConfig(spaceId, cfg);
      renderTargets();
    }
  };

  addFileBtn.addEventListener('click', async () => {
    if (addFileBtn.disabled) return;
    addFileBtn.disabled = true;
    try {
      const files = await invoke('pick_local_files');
      if (Array.isArray(files) && files.length > 0) await appendPaths(files);
    } catch (err) {
      console.error('Slate routine pick_local_files:', err);
    } finally {
      addFileBtn.disabled = false;
    }
  });

  addFolderBtn.addEventListener('click', async () => {
    if (addFolderBtn.disabled) return;
    addFolderBtn.disabled = true;
    try {
      const folder = await invoke('pick_local_folder');
      if (typeof folder === 'string' && folder.trim()) await appendPaths([folder]);
    } catch (err) {
      console.error('Slate routine pick_local_folder:', err);
    } finally {
      addFolderBtn.disabled = false;
    }
  });

  linkRow.addEventListener('submit', async (e) => {
    e.preventDefault();
    const val = linkInput.value.trim();
    if (!val) return;
    linkInput.value = '';
    await appendPaths([val]);
  });

  const makeCheck = (checked, text, onChange) => {
    const label = document.createElement('label');
    label.className = 'routine-check-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = checked;
    cb.addEventListener('change', () => onChange(cb.checked));
    const span = document.createElement('span');
    span.textContent = text;
    label.append(cb, span);
    return label;
  };

  const contextSec = document.createElement('div');
  contextSec.className = 'routine-context-sec';
  const contextTitle = document.createElement('div');
  contextTitle.className = 'routine-context-title';
  contextTitle.textContent = t('routines.contextSection');

  // Audio output selector
  const audioField = document.createElement('div');
  audioField.className = 'routine-field';
  const audioLbl = document.createElement('div');
  audioLbl.className = 'routine-field-label';
  audioLbl.textContent = t('routines.audioOutputLabel');
  const audioSelect = document.createElement('select');
  audioSelect.className = 'routine-select';
  let loadedDevices = [];
  const renderAudioOptions = () => {
    const curVal = cfg.audioOutputId || '';
    audioSelect.replaceChildren();
    const keepOpt = document.createElement('option');
    keepOpt.value = '';
    keepOpt.textContent = t('routines.audioOutputKeep');
    audioSelect.appendChild(keepOpt);
    let foundCur = !curVal;
    loadedDevices.forEach((dev) => {
      if (!dev?.id) return;
      const opt = document.createElement('option');
      opt.value = dev.id;
      opt.textContent = localizeAudioDeviceName(dev.name || dev.id);
      if (dev.id === curVal) foundCur = true;
      audioSelect.appendChild(opt);
    });
    if (curVal && !foundCur) {
      const missingOpt = document.createElement('option');
      missingOpt.value = curVal;
      missingOpt.textContent = t('routines.audioOutputDisconnected');
      audioSelect.appendChild(missingOpt);
    }
    audioSelect.value = curVal;
  };
  audioSelect.addEventListener('change', () => {
    cfg.audioOutputId = audioSelect.value || '';
    saveRoutineConfig(spaceId, cfg);
  });
  renderAudioOptions();
  audioField.append(audioLbl, audioSelect);

  // Mute apps chips + quick active sessions + manual input
  const muteField = document.createElement('div');
  muteField.className = 'routine-field';
  const muteLbl = document.createElement('div');
  muteLbl.className = 'routine-field-label';
  muteLbl.textContent = t('routines.muteAppsLabel');
  const muteChipsEl = document.createElement('div');
  muteChipsEl.className = 'routine-mute-chips';
  const muteQuickEl = document.createElement('div');
  muteQuickEl.className = 'routine-quick-row';
  let activeAudioSessions = [];

  const renderMuteUi = () => {
    muteChipsEl.replaceChildren();
    cfg.muteApps.forEach((proc) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'routine-chip';
      chip.textContent = `${proc} ×`;
      chip.title = t('common.delete');
      chip.addEventListener('click', () => {
        cfg.muteApps = cfg.muteApps.filter((x) => x !== proc);
        saveRoutineConfig(spaceId, cfg);
        renderMuteUi();
      });
      muteChipsEl.appendChild(chip);
    });

    muteQuickEl.replaceChildren();
    const chosenSet = new Set(cfg.muteApps);
    const available = [];
    const seenQuick = new Set();
    for (const s of activeAudioSessions) {
      if (s?.isRegisteredGame) continue;
      const key = normalizeMuteProcessName(s?.processName);
      if (!key || chosenSet.has(key) || seenQuick.has(key)) continue;
      seenQuick.add(key);
      available.push({ key, label: String(s.displayName || key).trim() || key });
      if (available.length >= 8) break;
    }
    if (available.length > 0) {
      const hint = document.createElement('span');
      hint.className = 'routine-quick-hint';
      hint.textContent = t('routines.muteActiveHint');
      muteQuickEl.appendChild(hint);
      available.forEach((item) => {
        const qBtn = document.createElement('button');
        qBtn.type = 'button';
        qBtn.className = 'routine-quick-chip';
        qBtn.textContent = `+ ${item.label}`;
        qBtn.addEventListener('click', () => {
          cfg.muteApps = normalizeMuteAppsList([...cfg.muteApps, item.key]);
          saveRoutineConfig(spaceId, cfg);
          renderMuteUi();
        });
        muteQuickEl.appendChild(qBtn);
      });
    }
  };

  const muteForm = document.createElement('form');
  muteForm.className = 'routine-mute-form';
  const muteInput = document.createElement('input');
  muteInput.type = 'text';
  muteInput.className = 'shelf-link-input';
  muteInput.placeholder = t('routines.mutePlaceholder');
  const muteAddBtn = document.createElement('button');
  muteAddBtn.type = 'submit';
  muteAddBtn.className = 'shelf-link-submit';
  muteAddBtn.textContent = t('routines.muteAddBtn');
  muteForm.append(muteInput, muteAddBtn);
  muteForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const parts = muteInput.value.split(/[,;]+/).map((p) => p.trim()).filter(Boolean);
    if (parts.length === 0) return;
    muteInput.value = '';
    cfg.muteApps = normalizeMuteAppsList([...cfg.muteApps, ...parts]);
    saveRoutineConfig(spaceId, cfg);
    renderMuteUi();
  });
  renderMuteUi();
  muteField.append(muteLbl, muteChipsEl, muteQuickEl, muteForm);

  // Window layout selector
  const layoutField = document.createElement('div');
  layoutField.className = 'routine-field';
  const layoutLbl = document.createElement('div');
  layoutLbl.className = 'routine-field-label';
  layoutLbl.textContent = t('routines.windowLayoutLabel');
  const layoutSelect = document.createElement('select');
  layoutSelect.className = 'routine-select';
  const renderLayoutOptions = () => {
    const curVal = cfg.layoutId || '';
    const presets = loadWindowLayouts();
    layoutSelect.replaceChildren();
    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = t('routines.layoutNone');
    layoutSelect.appendChild(noneOpt);
    let foundCur = !curVal;
    presets.forEach((p) => {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name;
      if (p.id === curVal) foundCur = true;
      layoutSelect.appendChild(opt);
    });
    if (curVal && !foundCur) {
      const missOpt = document.createElement('option');
      missOpt.value = curVal;
      missOpt.textContent = t('routines.layoutMissing');
      layoutSelect.appendChild(missOpt);
    }
    layoutSelect.value = curVal;
  };
  layoutSelect.addEventListener('change', () => {
    cfg.layoutId = layoutSelect.value || '';
    saveRoutineConfig(spaceId, cfg);
  });
  renderLayoutOptions();
  layoutField.append(layoutLbl, layoutSelect);

  const optClose = makeCheck(
    cfg.closeOtherWebPanels,
    t('routines.unloadOtherWebPanels'),
    (val) => {
      cfg.closeOtherWebPanels = val;
      saveRoutineConfig(spaceId, cfg);
    }
  );

  const optPomo = makeCheck(
    cfg.startPomodoro,
    t('routines.startPomodoroOpt'),
    (val) => {
      cfg.startPomodoro = val;
      saveRoutineConfig(spaceId, cfg);
    }
  );

  const optHideMain = makeCheck(
    cfg.hideMainAfter,
    t('routines.hideMainAfterOpt'),
    (val) => {
      cfg.hideMainAfter = val;
      saveRoutineConfig(spaceId, cfg);
    }
  );

  contextSec.append(contextTitle, audioField, muteField, layoutField, optPomo, optHideMain);

  const footer = document.createElement('div');
  footer.className = 'routine-modal-footer';
  const doneBtn = document.createElement('button');
  doneBtn.type = 'button';
  doneBtn.className = 'routine-done-btn';
  doneBtn.textContent = t('routines.doneBtn');
  footer.appendChild(doneBtn);

  modal.append(header, addBar, linkRow, listEl, optClose, contextSec, footer);
  backdrop.appendChild(modal);
  document.body.appendChild(backdrop);

  invoke('list_audio_outputs')
    .then((devices) => {
      if (!backdrop.isConnected || !Array.isArray(devices)) return;
      loadedDevices = devices;
      renderAudioOptions();
    })
    .catch(() => {});

  invoke('get_audio_sessions')
    .then((mixer) => {
      if (!backdrop.isConnected || !Array.isArray(mixer?.sessions)) return;
      activeAudioSessions = mixer.sessions;
      renderMuteUi();
    })
    .catch(() => {});

  onLanguageChange(() => {
    if (!backdrop.isConnected) return false;
    title.textContent = t('routines.modalTitle');
    addFileBtn.textContent = t('routines.addFile');
    addFolderBtn.textContent = t('routines.addFolder');
    linkInput.placeholder = t('routines.linkPlaceholder');
    linkBtn.textContent = t('routines.addBtn');
    contextTitle.textContent = t('routines.contextSection');
    audioLbl.textContent = t('routines.audioOutputLabel');
    renderAudioOptions();
    muteLbl.textContent = t('routines.muteAppsLabel');
    muteInput.placeholder = t('routines.mutePlaceholder');
    muteAddBtn.textContent = t('routines.muteAddBtn');
    renderMuteUi();
    layoutLbl.textContent = t('routines.windowLayoutLabel');
    renderLayoutOptions();
    const closeSpan = optClose.querySelector('span');
    if (closeSpan) closeSpan.textContent = t('routines.unloadOtherWebPanels');
    const pomoSpan = optPomo.querySelector('span');
    if (pomoSpan) pomoSpan.textContent = t('routines.startPomodoroOpt');
    const hideSpan = optHideMain.querySelector('span');
    if (hideSpan) hideSpan.textContent = t('routines.hideMainAfterOpt');
    doneBtn.textContent = t('routines.doneBtn');
    renderTargets();
    return true;
  });

  let closing = false;
  const closeModal = () => {
    if (closing || !backdrop.isConnected) return;
    closing = true;
    window.removeEventListener('keydown', onEsc, true);
    const delay = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 160;
    backdrop.classList.add('is-closing');
    setTimeout(() => {
      backdrop.remove();
      isRoutineModalOpen = false;
      window.dispatchEvent(new CustomEvent('slate:modal-open', { detail: { open: false } }));
      scheduleWebPanelsSync();
    }, delay);
  };

  const onEsc = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeModal();
    }
  };

  window.addEventListener('keydown', onEsc, true);
  closeX.addEventListener('click', closeModal);
  doneBtn.addEventListener('click', closeModal);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeModal();
  });

  renderTargets();
}

async function executeSpaceRoutine(spaceId, runBtn) {
  const { cfg, hasLayout, actionCount } = getSpaceRoutineSummary(spaceId);
  if (actionCount === 0) {
    openRoutineModal(spaceId);
    return;
  }

  const invoke = window.__TAURI__?.core?.invoke;
  const canInvoke = typeof invoke === 'function';
  let executedSteps = 0;

  // 1) Audio output
  if (cfg.audioOutputId && canInvoke) {
    try {
      await invoke('set_audio_output', { deviceId: cfg.audioOutputId });
      executedSteps += 1;
    } catch (err) {
      console.warn('Slate routine audio output failed:', err);
    }
  }

  // 2) Mute selected apps
  if (cfg.muteApps.length > 0 && canInvoke) {
    let mutedAny = false;
    for (const processName of cfg.muteApps) {
      try {
        await invoke('set_app_session_mute', { processName, muted: true });
        mutedAny = true;
      } catch (err) {
        console.warn('Slate routine mute failed:', processName, err);
      }
    }
    if (mutedAny) executedSteps += 1;
  }

  // 3) Apps & links
  if (cfg.targets.length > 0 && canInvoke) {
    try {
      await invoke('run_workspace_routine', { targets: cfg.targets.map((item) => item.path) });
      executedSteps += 1;
    } catch (err) {
      console.warn('Slate: ошибка запуска сценария:', err);
    }
  }

  if (cfg.closeOtherWebPanels) {
    try {
      const state = spaces.get(spaceId);
      const keepIds = state
        ? state.widgets
            .filter((w) => w.type === 'ai' || w.type === 'webclip')
            .map((w) => getWebPanelId(w.id))
        : [];
      keepIds.push('ai-drawer-gemini', 'ai-drawer-chatgpt', 'ai-drawer-claude');
      const keepSet = new Set(keepIds);
      for (const id of Array.from(createdPanels)) {
        if (!keepSet.has(id)) {
          createdPanels.delete(id);
          panelCache.delete(id);
        }
      }
      queuePanelInvoke('close_web_panels_except', { keepIds });
      executedSteps += 1;
    } catch (err) {
      console.warn('Slate routine close panels failed:', err);
    }
  }

  // 4) Pomodoro auto-start
  if (cfg.startPomodoro) {
    try {
      window.dispatchEvent(
        new CustomEvent('slate:pomodoro-control', { detail: { spaceId, action: 'start' } })
      );
      executedSteps += 1;
    } catch (err) {
      console.warn('Slate routine pomodoro failed:', err);
    }
  }

  // 5) Window Layout (passes hideMainAfter so Z-order raises before hiding Slate)
  let hidViaLayout = false;
  if (hasLayout && canInvoke) {
    try {
      if (cfg.targets.length > 0) {
        await new Promise((resolve) => setTimeout(resolve, 450));
      }
      const rep = await applyWindowLayoutById(cfg.layoutId, {
        hideMainAfter: Boolean(cfg.hideMainAfter),
        invoke
      });
      if (rep) {
        executedSteps += 1;
        hidViaLayout = Boolean(cfg.hideMainAfter) && (Number(rep.placed) > 0 || Number(rep.launched) > 0);
      }
    } catch (err) {
      console.warn('Slate routine layout failed:', err);
    }
  }

  // 6) Hide Slate to tray without layout (never quits app even if close_to_tray is false)
  if (cfg.hideMainAfter && !hidViaLayout && canInvoke) {
    try {
      await invoke('hide_main_to_tray');
    } catch (err) {
      console.warn('Slate routine hide_main_to_tray failed:', err);
    }
  }

  // 7) Passive Dynamic Island notification
  if (canInvoke) {
    invoke('push_island_notification', {
      payload: {
        id: `routine-${Date.now()}`,
        kind: 'info',
        title: t('routines.toastTitle'),
        subtitle: t('routines.toastSubtitle', { count: Math.max(1, executedSteps) }),
        urgency: 'calm',
        durationMs: 3200,
        sound: 'normal',
        interactive: false,
        actions: []
      }
    }).catch(() => {});
  }

  if (runBtn) {
    runBtn.textContent = t('routines.launchedBtn');
    runBtn.classList.add('is-launched');
    clearTimeout(runBtn._resetTimer);
    runBtn._resetTimer = setTimeout(() => {
      runBtn.textContent = t('topbar.routineRun');
      runBtn.classList.remove('is-launched');
    }, 1500);
  }
}

export function initWorkspaceGrid(spaceId) {
  const container = document.getElementById(`grid-${spaceId}`);
  if (!container) return;

  container.classList.remove('empty-grid');
  container.classList.add('modular-workspace');

  const existingState = spaces.get(spaceId);
  if (existingState && existingState.container === container) {
    applyAllPositions(existingState);
    renderMinimizedDock(existingState);
    scheduleWebPanelsSync();
    return;
  }
  existingState?.resizeObserver?.disconnect();

  container.innerHTML = '';

  const grid = document.createElement('div');
  grid.className = 'modular-grid window-canvas';

  const minimizedDock = document.createElement('div');
  minimizedDock.className = 'minimized-dock';
  minimizedDock.hidden = true;

  container.append(grid, minimizedDock);

  const widgets = loadAndMigrateWidgets(spaceId, grid);
  const topZ = widgets.reduce((max, w) => Math.max(max, w.zIndex || 1), 0);
  const state = {
    spaceId,
    container,
    grid,
    minimizedDock,
    widgets,
    topZ,
    focusedId: null,
    cardMap: new Map(),
    webHostMap: new Map(),
    changeDotMap: new Map(),
    webClipUiMap: new Map(),
    checklistAppendMap: new Map(),
    noteAppendMap: new Map(),
    occludedMap: new Map(),
    maxBtnSyncMap: new Map(),
    langSyncMap: new Map(),
    resizeObserver: null
  };
  state.focusedId = pickTopVisibleWidgetId(state);
  spaces.set(spaceId, state);

  bindClipperEvents();
  startAutoRefreshLoop();

  if (typeof ResizeObserver === 'function') {
    state.resizeObserver = new ResizeObserver(() => {
      scheduleWebPanelsSync();
    });
    state.resizeObserver.observe(grid);
  }

  for (const widget of widgets) {
    const cardEl = createWidgetCard(widget, state);
    state.cardMap.set(widget.id, cardEl);
    grid.appendChild(cardEl);
  }
  renderMinimizedDock(state);
  syncEmptyHint(state);

  scheduleWebPanelsSync();
  dispatchLayoutEvent('slate:windows-updated', { spaceId });
}

export function initAllWorkspaces() {
  initWorkspaceGrid('study');
  initWorkspaceGrid('work');
}

function bindClipperEvents() {
  if (clipperEventsBound) return;
  const listen = window.__TAURI__?.event?.listen;
  if (typeof listen !== 'function') return;
  clipperEventsBound = true;

  listen('slate:clipper-selected', (event) => {
    const payload = event?.payload;
    if (!payload || !payload.widgetId || !payload.selector) return;

    const found = findWidgetById(payload.widgetId);
    if (!found || found.widget.type !== 'webclip') return;

    const { state, widget } = found;
    const nextUrl = normalizeHttpUrl(payload.url) || widget.data.url;
    widget.data.url = nextUrl;
    widget.data.selector = String(payload.selector).trim();
    widget.data.actions = Array.isArray(payload.actions) ? payload.actions.slice(0, 20) : [];
    widget.data.lastHash = '';
    widget.data.hasChanges = false;

    state.changeDotMap?.get(widget.id)?.classList.remove('is-active');
    const ui = state.webClipUiMap?.get(widget.id);
    if (ui) {
      ui.urlInput.value = nextUrl;
      ui.urlInput.classList.remove('is-invalid');
      ui.updatePlaceholder();
    }

    lastRefreshAt.set(widget.id, Date.now());
    panelCache.delete(getWebPanelId(widget.id));
    saveWidgets(state.spaceId, state.widgets);
    scheduleWebPanelsSync();
  });

  listen('slate:clipper-hash', (event) => {
    const payload = event?.payload;
    if (!payload || !payload.panelId || !payload.hash) return;
    if (!String(payload.panelId).startsWith(WEBPANEL_PREFIX)) return;

    const widgetId = String(payload.panelId).slice(WEBPANEL_PREFIX.length);
    const found = findWidgetById(widgetId);
    if (!found || found.widget.type !== 'webclip') return;

    const { state, widget } = found;
    const nextHash = String(payload.hash).trim();
    if (!nextHash) return;

    if (!widget.data.lastHash) {
      widget.data.lastHash = nextHash;
      saveWidgets(state.spaceId, state.widgets);
    } else if (widget.data.lastHash !== nextHash) {
      widget.data.lastHash = nextHash;
      widget.data.hasChanges = true;
      state.changeDotMap?.get(widget.id)?.classList.add('is-active');
      saveWidgets(state.spaceId, state.widgets);
    }
  });

  listen('slate:quick-capture', (event) => {
    const payload = event?.payload;
    const text = typeof payload?.text === 'string' ? payload.text.trim() : '';
    if (!text) return;

    const state = spaces.get(payload.spaceId) || spaces.get('study') || spaces.values().next().value;
    if (!state) return;

    const targetType = payload.targetType === 'checklist' ? 'checklist' : 'note';
    let widget = state.widgets.find((w) => w.type === targetType);
    if (!widget) {
      widget = addWidget(state.spaceId, targetType);
    }
    if (!widget) return;

    if (targetType === 'note') {
      const now = new Date();
      const stamp = `[${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}] `;
      if (!Array.isArray(widget.data.tabs) || widget.data.tabs.length === 0) {
        widget.data = normalizeWidgetData('note', widget.data);
      }
      const tab =
        widget.data.tabs.find((t) => t.id === widget.data.activeTabId) || widget.data.tabs[0];
      const prev = typeof tab.content === 'string' ? tab.content : '';
      tab.content = prev ? `${prev.replace(/\s+$/, '')}\n${stamp}${text}` : `${stamp}${text}`;
      state.noteAppendMap?.get(widget.id)?.();
      saveWidgets(state.spaceId, state.widgets);
    } else {
      const existingIds = new Set(widget.data.items.map((x) => x.id));
      const item = { id: generateId(existingIds), text, done: false };
      widget.data.items.push(item);
      state.checklistAppendMap?.get(widget.id)?.(item);
      saveWidgets(state.spaceId, state.widgets);
    }
  });
}

function startAutoRefreshLoop() {
  if (autoRefreshTimerId !== null || document.body.classList.contains('slate-sleeping')) return;
  autoRefreshTimerId = setInterval(() => {
    if (
      document.visibilityState !== 'visible' ||
      document.body.classList.contains('slate-sleeping') ||
      isLayoutDragging
    ) return;
    const now = Date.now();

    for (const state of spaces.values()) {
      const isSpaceActive = Boolean(state.container.closest('.workspace-view')?.classList.contains('active'));
      if (!isSpaceActive) continue;

      for (const widget of state.widgets) {
        if (widget.type !== 'webclip') continue;
        const refreshMin = Number(widget.data?.refreshMin || 0);
        if (!refreshMin || refreshMin <= 0) continue;

        const panelId = getWebPanelId(widget.id);
        if (!createdPanels.has(panelId)) continue;

        const prev = lastRefreshAt.get(widget.id) || 0;
        if (now - prev >= refreshMin * 60_000) {
          lastRefreshAt.set(widget.id, now);
          queuePanelInvoke('reload_web_panel', { id: panelId });
        }
      }
    }
  }, AUTO_REFRESH_CHECK_MS);
}

window.addEventListener('slate:workspace-changed', (e) => {
  hideAllWebPanels();
  if (aiDrawerState.open) {
    fitWindowsToVisibleStage(true);
  }
  clearTimeout(wsTransitionFallbackTimer);
  if (e.detail?.animated) {
    isWorkspaceTransitioning = true;
    wsTransitionFallbackTimer = setTimeout(() => {
      isWorkspaceTransitioning = false;
      scheduleWebPanelsSync();
    }, 320);
  } else {
    isWorkspaceTransitioning = false;
    scheduleWebPanelsSync();
  }
});

window.addEventListener('slate:workspace-transition-end', () => {
  clearTimeout(wsTransitionFallbackTimer);
  wsTransitionFallbackTimer = null;
  isWorkspaceTransitioning = false;
  scheduleWebPanelsSync();
});

window.addEventListener('slate:modal-open', (e) => {
  isExternalModalOpen = Boolean(e.detail?.open);
  if (isExternalModalOpen) {
    hideAllWebPanels();
  } else {
    scheduleWebPanelsSync();
  }
});

window.addEventListener('slate:workspace-removed', (e) => {
  const spaceId = e.detail?.spaceId;
  if (spaceId) {
    try {
      localStorage.removeItem(ROUTINE_PREFIX + spaceId);
    } catch {
      // ignore storage failure
    }
  }
  const state = spaceId ? spaces.get(spaceId) : null;
  if (state) {
    for (const widget of state.widgets) {
      cleanupWidgetResources(widget.id);
      if (
        widget.type === 'ai' ||
        widget.type === 'webclip' ||
        createdPanels.has(getWebPanelId(widget.id))
      ) {
        removeWebPanel(widget.id);
      }
    }
    state.resizeObserver?.disconnect();
    spaces.delete(spaceId);
  }
  scheduleWebPanelsSync();
});

// Native panels sit above the page and would swallow the mouse, so hide them while dragging.
window.addEventListener('slate:layout-drag', (e) => {
  if (e.detail?.dragging === true) {
    isLayoutDragging = true;
    hideAllWebPanels();
  } else {
    isLayoutDragging = false;
    scheduleWebPanelsSync();
  }
});

window.addEventListener('slate:layout-changed', scheduleWebPanelsSync);

window.addEventListener('slate:ai-drawer-changed', (e) => {
  const prev = aiDrawerState;
  const next = {
    open: Boolean(e.detail?.open),
    pinned: Boolean(e.detail?.pinned),
    width: Number(e.detail?.width) || 440
  };
  const changed =
    prev.open !== next.open || prev.pinned !== next.pinned || prev.width !== next.width;
  aiDrawerState = next;

  if (changed && !document.body.classList.contains('ai-drawer-resizing')) {
    triggerAiLayoutTransition(280);
  }
  fitWindowsToVisibleStage(aiDrawerState.open);
  syncAllWebPanels();

  if (aiDrawerSyncTimer !== null) clearTimeout(aiDrawerSyncTimer);
  aiDrawerSyncTimer = setTimeout(() => {
    aiDrawerSyncTimer = null;
    fitWindowsToVisibleStage(aiDrawerState.open);
    scheduleWebPanelsSync();
  }, 260);
});

window.addEventListener('slate:left-drawer-changed', (e) => {
  leftDrawerState = {
    open: Boolean(e.detail?.open),
    pinned: Boolean(e.detail?.pinned),
    width: Number(e.detail?.width) || 268
  };
  syncAllWebPanels();
  setTimeout(scheduleWebPanelsSync, 260);
});

window.addEventListener('slate:widget-removed', (e) => {
  const widgetId = e.detail?.widgetId;
  if (widgetId) {
    cleanupWidgetResources(widgetId);
    removeWebPanel(widgetId);
  }
});

function applyRuntimeStageClamp() {
  if (document.body.classList.contains('slate-sleeping')) return;
  fitWindowsToVisibleStage();
  syncAllWebPanels();
}

window.addEventListener('resize', () => {
  if (document.body.classList.contains('slate-sleeping')) return;
  if (workspaceResizeTimer !== null) clearTimeout(workspaceResizeTimer);
  workspaceResizeTimer = setTimeout(() => {
    workspaceResizeTimer = null;
    applyRuntimeStageClamp();
  }, 80);
});
window.addEventListener('slate:layout-changed', () => {
  if (document.body.classList.contains('slate-sleeping')) return;
  if (workspaceResizeTimer !== null) {
    clearTimeout(workspaceResizeTimer);
    workspaceResizeTimer = null;
  }
  applyRuntimeStageClamp();
});
document.addEventListener('visibilitychange', scheduleWebPanelsSync);
onLanguageChange(() => {
  for (const state of spaces.values()) {
    for (const widget of state.widgets) {
      const cardEl = state.cardMap.get(widget.id);
      if (cardEl) {
        const titleEl = cardEl.querySelector('.widget-title');
        if (titleEl) {
          titleEl.title = t('workspace.windowTitleHint');
          if (!cardEl.querySelector('.widget-title-input')) {
            titleEl.textContent = translateBuiltInWidgetTitle(widget.type, widget.title);
          }
        }
        const renameBtn = cardEl.querySelector('.ctrl-rename');
        if (renameBtn) {
          renameBtn.title = t('workspace.renameHeaderTitle');
          renameBtn.setAttribute('aria-label', t('workspace.renameHeaderTitle'));
        }
        const minBtn = cardEl.querySelector('.ctrl-min');
        if (minBtn) {
          minBtn.title = t('workspace.minimizeTitle');
          minBtn.setAttribute('aria-label', t('workspace.minimizeTitle'));
        }
        const closeBtn = cardEl.querySelector('.ctrl-close');
        if (closeBtn) {
          closeBtn.title = t('common.close');
          closeBtn.setAttribute('aria-label', t('common.close'));
        }
        const dotEl = state.changeDotMap?.get(widget.id);
        if (dotEl) dotEl.title = t('workspace.webclipUpdatedDot');
      }
      state.maxBtnSyncMap?.get(widget.id)?.();
      state.langSyncMap?.get(widget.id)?.();
    }
    renderMinimizedDock(state);
    syncEmptyHint(state);
    dispatchLayoutEvent('slate:windows-updated', { spaceId: state.spaceId });
  }
});
window.addEventListener('slate:sleep-changed', (e) => {
  if (e.detail?.sleeping) {
    if (workspaceResizeTimer !== null) {
      clearTimeout(workspaceResizeTimer);
      workspaceResizeTimer = null;
    }
    if (aiLayoutTransitionTimer !== null) {
      clearTimeout(aiLayoutTransitionTimer);
      aiLayoutTransitionTimer = null;
    }
    if (aiDrawerSyncTimer !== null) {
      clearTimeout(aiDrawerSyncTimer);
      aiDrawerSyncTimer = null;
    }
    document.body.classList.remove('ai-layout-transitioning');
    if (autoRefreshTimerId !== null) {
      clearInterval(autoRefreshTimerId);
      autoRefreshTimerId = null;
    }
    hideAllWebPanels();
  } else {
    if (workspaceResizeTimer !== null) {
      clearTimeout(workspaceResizeTimer);
      workspaceResizeTimer = null;
    }
    startAutoRefreshLoop();
    applyRuntimeStageClamp();
  }
});