import { t, onLanguageChange, getAllTranslations, localizeAudioDeviceName } from './i18n.js';
import { attachHorizontalScroll } from './utils/horizontal-scroll.js';
import { loadWindowLayouts, applyWindowLayoutById } from './window-layouts.js';
import {
  createRichEditor,
  legacyMarkdownToRichHtml,
  appendPlainTextToRichHtml,
  extractMediaIdsFromHtml
} from './rich-editor.js';
import {
  openChecklistItemDrawer,
  closeChecklistItemDrawer,
  isChecklistDrawerOpenFor,
  isChecklistDrawerOpenForWidget
} from './checklist-drawer.js';
import {
  normalizeExtraWidgetData,
  renderShelfBody,
  renderPomodoroBody,
  renderMonitorBody,
  renderDeadlinesBody,
  cleanupWidgetResources,
  addPathsToShelfWidget,
} from './widgets-extra.js';
import {
  isLazyWidgetType,
  normalizeLazyWidgetData,
  mountLazyWidget,
  cleanupLazyWidget,
} from './lazy-modules.js';
import { createWidgetIconSvg, createChromeIconSvg } from './ui-icons.js';
import { flushStorageSync } from './storage-sync.js';
import { mountGamesModule, detachGamesModuleFrom } from './games.js';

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
  deadlines: 'drawer.widgetDeadlines',
  'drop-studio': 'drawer.widgetDropStudio',
  'image-converter': 'drawer.widgetImageConverter',
  'pdf-tools': 'drawer.widgetPdfTools',
  today: 'drawer.widgetToday',
  schedule: 'drawer.widgetSchedule',
  habits: 'drawer.widgetHabits',
  links: 'drawer.widgetLinks',
  apps: 'drawer.widgetApps',
  games: 'spaces.widgetGames'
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
  pomodoro: { titleKey: 'drawer.widgetPomodoro', icon: '⏱', width: 330, height: 350, minW: DEFAULT_MIN_W, minH: 260, colSpan: 4, rowSpan: 4 },
  monitor: { titleKey: 'drawer.widgetMonitor', icon: '📊', width: 350, height: 290, minW: DEFAULT_MIN_W, minH: DEFAULT_MIN_H, colSpan: 4, rowSpan: 3 },
  deadlines: { titleKey: 'drawer.widgetDeadlines', icon: '⏳', width: 390, height: 390, minW: DEFAULT_MIN_W, minH: 220, colSpan: 4, rowSpan: 5 },
  'drop-studio': { titleKey: 'drawer.widgetDropStudio', icon: '📡', width: 430, height: 520, minW: 340, minH: 340, colSpan: 5, rowSpan: 6 },
  'image-converter': { titleKey: 'drawer.widgetImageConverter', icon: '', width: 700, height: 490, minW: 360, minH: 360, colSpan: 8, rowSpan: 6 },
  'pdf-tools': { titleKey: 'drawer.widgetPdfTools', icon: '', width: 440, height: 540, minW: 340, minH: 360, colSpan: 5, rowSpan: 6 },
  today: { titleKey: 'drawer.widgetToday', icon: '', width: 420, height: 540, minW: 320, minH: 340, colSpan: 5, rowSpan: 6 },
  schedule: { titleKey: 'drawer.widgetSchedule', icon: '', width: 420, height: 500, minW: 320, minH: 320, colSpan: 5, rowSpan: 6 },
  habits: { titleKey: 'drawer.widgetHabits', icon: '', width: 420, height: 500, minW: 320, minH: 320, colSpan: 5, rowSpan: 6 },
  links: { titleKey: 'drawer.widgetLinks', icon: '', width: 430, height: 510, minW: 320, minH: 320, colSpan: 5, rowSpan: 6 },
  apps: { titleKey: 'drawer.widgetApps', icon: '', width: 460, height: 480, minW: 320, minH: 280, colSpan: 5, rowSpan: 6 },
  games: { titleKey: 'spaces.widgetGames', icon: '', width: 780, height: 520, minW: 420, minH: 320, colSpan: 8, rowSpan: 6 }
};

const REFRESH_INTERVAL_OPTIONS = [
  { value: 0, labelKey: 'workspace.refreshOff' },
  { value: 0.5, labelKey: 'webclip.refresh30s' },
  { value: 1, labelKey: 'workspace.refresh1m' },
  { value: 5, labelKey: 'workspace.refresh5m' },
  { value: 15, labelKey: 'workspace.refresh15m' }
];
const VALID_REFRESH_INTERVALS = new Set(REFRESH_INTERVAL_OPTIONS.map((o) => o.value));
const AUTO_REFRESH_CHECK_MS = 5_000;
const WEBCLIP_ZOOM_LEVELS = [0.75, 0.9, 1, 1.15, 1.25, 1.5];
const WEBCLIP_MAX_TABS = 6;
const WEBCLIP_PRESETS = [
  { title: 'Wikipedia', url: 'https://wikipedia.org' },
  { title: 'YouTube', url: 'https://www.youtube.com' },
  { title: 'Excalidraw', url: 'https://excalidraw.com' },
  { title: 'Photopea', url: 'https://www.photopea.com' },
  { title: 'Desmos', url: 'https://www.desmos.com/calculator' },
  { labelKey: 'webclip.presetTranslate', url: 'https://translate.google.com' },
  { labelKey: 'webclip.presetLocalhost', url: 'http://localhost:3000' }
];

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
const pinnedNoteIds = new Set();
let pinnedNoteListenersBound = false;
const panelCache = new Map();
const createdPanels = new Set();
const panelContentSigMap = new Map();
const lastRefreshAt = new Map();
const webClipEditingSet = new Set();
const webClipAddingTabSet = new Set();
const webClipSettingsOpenSet = new Set();
const webPanelStatusMap = new Map();
const webPanelReplayMap = new Map();
const webClipLogOpenSet = new Set();
const webPanelSleepingSet = new Set();
const webPanelHiddenSinceMap = new Map();
let autoSleepWebPanels = Boolean(window.__slateAutoSleepWebPanels);
let webPanelAutoSleepTimer = null;
const WEB_PANEL_AUTO_SLEEP_MS = 30 * 60 * 1000;
let panelRetryTimer = null;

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

function isLocalHostInput(raw) {
  const hostPart = String(raw || '').split(/[/?#]/)[0].toLowerCase();
  const host = hostPart.startsWith('[')
    ? hostPart.slice(1).split(']')[0]
    : hostPart.split(':')[0];
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.startsWith('192.168.') ||
    host.startsWith('10.')
  ) {
    return true;
  }
  const m172 = /^172\.(\d+)\./.exec(host);
  if (m172) {
    const second = Number(m172[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

function normalizeHttpUrl(raw) {
  const trimmed = String(raw ?? '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();
  if (!trimmed) return '';
  const hasScheme = /^https?:\/\//i.test(trimmed);
  const isLocalHost = isLocalHostInput(trimmed);
  if (!hasScheme && !isLocalHost && /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return '';
  }
  const withScheme = hasScheme
    ? trimmed
    : `${isLocalHost ? 'http://' : 'https://'}${trimmed}`;
  const encoded = withScheme.replace(/ /g, '%20');
  try {
    const parsed = new URL(encoded);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.hostname) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

function normalizeSiteTheme(rawTheme, legacyDarkMode) {
  const s = String(rawTheme ?? '').trim().toLowerCase();
  if (s === 'auto' || s === 'dark' || s === 'light') return s;
  if (legacyDarkMode === true) return 'dark';
  return 'auto';
}

function normalizeRefreshInterval(raw) {
  const n = Number(raw);
  if (VALID_REFRESH_INTERVALS.has(n)) return n;
  if (n > 15) return 15;
  return 0;
}

function deriveWebTabTitle(url, customTitle = '') {
  const cleanCustom = String(customTitle ?? '').trim().slice(0, 28);
  if (cleanCustom) return cleanCustom;
  try {
    const host = new URL(url).hostname.replace(/^www\./i, '');
    return host || url.slice(0, 24);
  } catch {
    return String(url || '').slice(0, 24);
  }
}

function normalizeWebZoom(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  let best = 1;
  let bestDiff = Infinity;
  for (const level of WEBCLIP_ZOOM_LEVELS) {
    const diff = Math.abs(level - n);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = level;
    }
  }
  return best;
}

function getActiveWebTab(data) {
  if (!data || !Array.isArray(data.tabs) || data.tabs.length === 0) return null;
  return data.tabs.find((tb) => tb.id === data.activeTabId) || data.tabs[0];
}

function syncActiveWebTabMirror(widget) {
  const tab = getActiveWebTab(widget?.data);
  if (!tab) {
    widget.data.url = '';
    widget.data.selector = '';
    widget.data.actions = [];
    widget.data.clipProfile = null;
    widget.data.lastHash = '';
    widget.data.hasChanges = false;
    widget.data.siteTheme = normalizeSiteTheme(widget?.data?.siteTheme, widget?.data?.darkMode);
    widget.data.darkMode = widget.data.siteTheme === 'dark';
    return null;
  }
  if (!tab.siteTheme) {
    tab.siteTheme = normalizeSiteTheme(widget?.data?.siteTheme, widget?.data?.darkMode);
  }
  widget.data.activeTabId = tab.id;
  widget.data.url = tab.url || '';
  widget.data.selector = tab.selector || '';
  widget.data.actions = Array.isArray(tab.actions) ? tab.actions : [];
  widget.data.clipProfile = tab.clipProfile && typeof tab.clipProfile === 'object' ? tab.clipProfile : null;
  widget.data.lastHash = tab.lastHash || '';
  widget.data.hasChanges = Boolean(tab.hasChanges);
  widget.data.siteTheme = tab.siteTheme;
  widget.data.darkMode = tab.siteTheme === 'dark';
  return tab;
}

function makeWebClipSvg(paths, size = 13) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of paths) {
    const el = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    svg.appendChild(el);
  }
  return svg;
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

function setWebPanelLoadState(widgetId, nextState) {
  if (!widgetId) return;
  if (!nextState) {
    webPanelStatusMap.delete(widgetId);
  } else {
    webPanelStatusMap.set(widgetId, nextState);
  }
  const found = findWidgetById(widgetId);
  const ui = found?.state?.webClipUiMap?.get(widgetId);
  ui?.syncLoadState?.();
}

function scheduleDeferredPanelRetry(delayMs = 180) {
  if (panelRetryTimer !== null) return;
  panelRetryTimer = setTimeout(() => {
    panelRetryTimer = null;
    if (!document.body.classList.contains('slate-sleeping')) {
      scheduleWebPanelsSync();
    }
  }, delayMs);
}

function syncWebPanelAutoSleepTimer() {
  if (!autoSleepWebPanels || createdPanels.size === 0) {
    if (webPanelAutoSleepTimer !== null) {
      clearInterval(webPanelAutoSleepTimer);
      webPanelAutoSleepTimer = null;
    }
    return;
  }
  if (webPanelAutoSleepTimer !== null) return;
  webPanelAutoSleepTimer = setInterval(() => {
    if (!autoSleepWebPanels || createdPanels.size === 0) {
      syncWebPanelAutoSleepTimer();
      return;
    }
    const now = Date.now();
    for (const [widgetId, since] of Array.from(webPanelHiddenSinceMap.entries())) {
      const panelId = getWebPanelId(widgetId);
      if (!createdPanels.has(panelId)) {
        webPanelHiddenSinceMap.delete(widgetId);
        continue;
      }
      if (now - since >= WEB_PANEL_AUTO_SLEEP_MS) {
        webPanelSleepingSet.add(widgetId);
        removeWebPanel(widgetId);
        for (const st of spaces.values()) {
          const ui = st.webClipUiMap?.get(widgetId);
          if (ui?.updatePlaceholder) ui.updatePlaceholder();
        }
      }
    }
    syncWebPanelAutoSleepTimer();
  }, 60_000);
}

function removeWebPanel(widgetId) {
  if (!widgetId) return;
  const panelId = getWebPanelId(widgetId);
  panelCache.delete(panelId);
  createdPanels.delete(panelId);
  panelContentSigMap.delete(panelId);
  lastRefreshAt.delete(widgetId);
  webClipEditingSet.delete(widgetId);
  webClipAddingTabSet.delete(widgetId);
  webClipSettingsOpenSet.delete(widgetId);
  webPanelStatusMap.delete(widgetId);
  webPanelReplayMap.delete(widgetId);
  webClipLogOpenSet.delete(widgetId);
  webPanelHiddenSinceMap.delete(widgetId);
  syncWebPanelAutoSleepTimer();
  queuePanelInvoke('remove_web_panel', { id: panelId });
}

function syncPanelVisibility(panelId, payload, widgetId = null) {
  const prev = panelCache.get(panelId);
  const unchanged =
    prev &&
    prev.visible === payload.visible &&
    (!payload.visible ||
      (prev.url === payload.url &&
        prev.clipSelector === payload.clipSelector &&
        prev.clipActions === payload.clipActions &&
        prev.clipProfile === payload.clipProfile &&
        prev.siteTheme === payload.siteTheme &&
        prev.darkMode === payload.darkMode &&
        prev.adblock === payload.adblock &&
        prev.locked === payload.locked &&
        prev.zoom === payload.zoom &&
        prev.x === payload.x &&
        prev.y === payload.y &&
        prev.width === payload.width &&
        prev.height === payload.height &&
        prev.fullHeight === payload.fullHeight &&
        prev.cropTop === payload.cropTop));

  if (unchanged) return;

  const isWebClip = Boolean(widgetId);
  const contentSig = `${payload.url || ''}\0${payload.clipSelector || ''}\0${payload.clipActions || ''}\0${payload.clipProfile || ''}`;
  const prevSig = panelContentSigMap.get(panelId);
  const urlOrClipChanged =
    payload.visible && (!createdPanels.has(panelId) || prevSig !== contentSig);

  // Store requested state immediately to deduplicate rAF spam, then reconcile with Rust reply.
  panelCache.set(panelId, payload);
  if (isWebClip && urlOrClipChanged) {
    setWebPanelLoadState(widgetId, { status: 'loading', error: '' });
  }

  const invoke = window.__TAURI__?.core?.invoke;
  if (typeof invoke !== 'function') return;

  panelIpcChain = panelIpcChain
    .then(() => invoke('upsert_web_panel', { id: panelId, ...payload }))
    .then((applied) => {
      if (payload.visible) {
        if (applied === false) {
          if (panelCache.get(panelId) === payload) {
            panelCache.delete(panelId);
          }
          scheduleDeferredPanelRetry(180);
          return;
        }
        createdPanels.add(panelId);
        panelContentSigMap.set(panelId, contentSig);
      } else {
        if (panelCache.get(panelId) === payload) {
          panelCache.set(panelId, { ...payload, visible: false });
        }
      }
    })
    .catch((err) => {
      if (panelCache.get(panelId) === payload) {
        panelCache.delete(panelId);
      }
      createdPanels.delete(panelId);
      panelContentSigMap.delete(panelId);
      const message = typeof err === 'string' ? err : err?.message || String(err || '');
      if (isWebClip) {
        setWebPanelLoadState(widgetId, { status: 'error', error: message });
        scheduleWebPanelsSync();
      }
      console.warn('Slate: upsert_web_panel error:', err);
    });
}


function computeClippedPanelRect(webHostEl, gridEl, dockLimit) {
  const hostRect = webHostEl.getBoundingClientRect();
  const gridRect = gridEl.getBoundingClientRect();

  const left = Math.max(0, hostRect.left, gridRect.left);
  const top = Math.max(0, hostRect.top, gridRect.top);
  const right = Math.min(window.innerWidth, hostRect.right, gridRect.right);
  const bottom = Math.min(window.innerHeight, hostRect.bottom, gridRect.bottom, dockLimit);

  if (right <= left || bottom <= top) {
    return { x: 0, y: 0, width: 0, height: 0, fullHeight: 0, cropTop: 0 };
  }

  const x = Math.round(left);
  const y = Math.ceil(top);
  const width = Math.max(1, Math.floor(right - x));
  const height = Math.max(1, Math.floor(bottom - y));
  const rawCrop = top - hostRect.top;

  return {
    x,
    y,
    width,
    height,
    fullHeight: Math.max(height, Math.round(hostRect.height)),
    cropTop: rawCrop > 1 ? Math.round(rawCrop) : 0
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
      let clipProfile = null;
      let siteTheme = 'auto';
      let darkMode = false;
      let adblock = false;
      let locked = false;
      let zoom = 1;
      let isEditingOverlay = false;
      let isWebClipWidget = false;
      let hasLoadError = false;

      if (widget.type === 'ai') {
        url = getProviderUrl(widget.data?.provider);
      } else if (widget.type === 'webclip') {
        isWebClipWidget = true;
        url = normalizeHttpUrl(widget.data?.url);
        const sel = typeof widget.data?.selector === 'string' ? widget.data.selector.trim() : '';
        clipSelector = sel || null;
        clipActions = JSON.stringify(Array.isArray(widget.data?.actions) ? widget.data.actions : []);
        clipProfile = widget.data?.clipProfile && typeof widget.data.clipProfile === 'object'
          ? JSON.stringify(widget.data.clipProfile)
          : null;
        siteTheme = normalizeSiteTheme(widget.data?.siteTheme, widget.data?.darkMode);
        darkMode = siteTheme === 'dark';
        adblock = true;
        locked = widget.data?.locked !== undefined ? Boolean(widget.data.locked) : false;
        zoom = normalizeWebZoom(widget.data?.zoom);
        isEditingOverlay = webClipAddingTabSet.has(widget.id);
        hasLoadError = webPanelStatusMap.get(widget.id)?.status === 'error';
      } else {
        continue;
      }

      const panelId = getWebPanelId(widget.id);
      const occludedEl = state.occludedMap?.get(widget.id);
      const cardEl = state.cardMap?.get(widget.id);
      const isCardAnimating = Boolean(
        cardEl?.classList.contains('is-entering') || cardEl?.classList.contains('is-animating-bounds')
      );

      if (isWebClipWidget && webPanelSleepingSet.has(widget.id)) {
        if (occludedEl) occludedEl.hidden = true;
        if (createdPanels.has(panelId) || panelCache.has(panelId)) {
          removeWebPanel(widget.id);
        }
        continue;
      }

      if (!url) {
        if (occludedEl) occludedEl.hidden = true;
        if (createdPanels.has(panelId) || panelCache.has(panelId)) {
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
        occludedEl.hidden = !(
          isSpaceActive &&
          !widget.minimized &&
          !isEditingOverlay &&
          !hasLoadError &&
          occludedByWindow
        );
      }

      const webHostEl = state.webHostMap?.get(widget.id);
      if (
        canShow &&
        !widget.minimized &&
        !isEditingOverlay &&
        !hasLoadError &&
        !isCardAnimating &&
        !occludedByWindow &&
        webHostEl
      ) {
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
          rect.width >= MIN_PANEL_VISIBLE_PX &&
          rect.height >= MIN_PANEL_VISIBLE_PX
        ) {
          webPanelHiddenSinceMap.delete(widget.id);
          syncPanelVisibility(
            panelId,
            {
              url,
              clipSelector,
              clipActions,
              clipProfile,
              siteTheme,
              darkMode,
              adblock,
              locked,
              zoom,
              ...rect,
              visible: true
            },
            isWebClipWidget ? widget.id : null
          );
          syncWebPanelAutoSleepTimer();
          continue;
        }
        if (rect.width < MIN_PANEL_VISIBLE_PX || rect.height < MIN_PANEL_VISIBLE_PX) {
          scheduleDeferredPanelRetry(160);
        }
      }

      if (createdPanels.has(panelId) || panelCache.get(panelId)?.visible) {
        if (!webPanelHiddenSinceMap.has(widget.id)) {
          webPanelHiddenSinceMap.set(widget.id, Date.now());
        }
        syncPanelVisibility(
          panelId,
          {
            url,
            clipSelector,
            clipActions,
            clipProfile,
            siteTheme,
            darkMode,
            adblock,
            locked,
            zoom,
            x: 0,
            y: 0,
            width: 0,
            height: 0,
            fullHeight: 0,
            cropTop: 0,
            visible: false
          },
          isWebClipWidget ? widget.id : null
        );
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
    const toolbarHidden = Boolean(rawData?.toolbarHidden);
    if (Array.isArray(rawData?.tabs) && rawData.tabs.length > 0) {
      const seen = new Set();
      const tabs = rawData.tabs
        .filter((t) => t && typeof t === 'object')
        .map((t, idx) => {
          let tid = typeof t.id === 'string' && t.id.trim() ? t.id.trim() : `tab-${idx + 1}`;
          while (seen.has(tid)) tid = generateId(seen);
          seen.add(tid);
          const content = typeof t.content === 'string' ? t.content : String(t.text ?? '');
          return {
            id: tid,
            title: String(t.title ?? '').trim() || t('note.defaultTabTitle', { index: idx + 1 }),
            content,
            rich: Boolean(t.rich) || !content
          };
        });
      if (tabs.length > 0) {
        const activeTabId = tabs.some((t) => t.id === rawData.activeTabId) ? rawData.activeTabId : tabs[0].id;
        return { tabs, activeTabId, toolbarHidden };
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
      tabs: [{ id: 'tab-1', title: t('note.defaultTabTitle', { index: 1 }), content: legacyText, rich: !legacyText }],
      activeTabId: 'tab-1',
      toolbarHidden
    };
  }
  if (type === 'checklist') {
    const items = Array.isArray(rawData?.items)
      ? rawData.items.map((item) => ({
          id: typeof item?.id === 'string' && item.id ? item.id : generateId(),
          text: String(item?.text ?? ''),
          done: Boolean(item?.done),
          noteHtml: typeof item?.noteHtml === 'string' ? item.noteHtml : '',
          updatedAt: Number.isFinite(Number(item?.updatedAt)) ? Number(item.updatedAt) : 0
        }))
      : [];
    return { items };
  }
  if (type === 'webclip') {
    const legacyUrl = normalizeHttpUrl(rawData?.url || rawData?.currentUrl || rawData?.link);
    const legacySelector = typeof rawData?.selector === 'string' ? rawData.selector.trim() : '';
    const legacyActions = Array.isArray(rawData?.actions) ? rawData.actions.slice(0, 20) : [];
    const legacyLastHash = typeof rawData?.lastHash === 'string' ? rawData.lastHash.trim() : '';
    const legacyHasChanges = Boolean(rawData?.hasChanges);
    const defaultTheme = normalizeSiteTheme(
      rawData?.siteTheme,
      rawData && Object.prototype.hasOwnProperty.call(rawData, 'darkMode') ? Boolean(rawData.darkMode) : false
    );

    const tabs = [];
    if (Array.isArray(rawData?.tabs)) {
      const seenIds = new Set();
      for (const rawTab of rawData.tabs) {
        if (!rawTab || typeof rawTab !== 'object') continue;
        const tabUrl = normalizeHttpUrl(rawTab.url || rawTab.href || rawTab.link);
        if (!tabUrl) continue;
        let tabId = typeof rawTab.id === 'string' && rawTab.id.trim() ? rawTab.id.trim() : generateId(seenIds);
        if (seenIds.has(tabId)) tabId = generateId(seenIds);
        seenIds.add(tabId);
        tabs.push({
          id: tabId,
          title: deriveWebTabTitle(tabUrl, rawTab.title),
          url: tabUrl,
          selector: typeof rawTab.selector === 'string' ? rawTab.selector.trim() : '',
          actions: Array.isArray(rawTab.actions) ? rawTab.actions.slice(0, 20) : [],
          lastHash: typeof rawTab.lastHash === 'string' ? rawTab.lastHash.trim() : '',
          hasChanges: Boolean(rawTab.hasChanges),
          siteTheme: normalizeSiteTheme(rawTab.siteTheme ?? defaultTheme, rawData?.darkMode)
        });
        if (tabs.length >= WEBCLIP_MAX_TABS) break;
      }
    }
    if (tabs.length === 0 && legacyUrl) {
      tabs.push({
        id: 'tab-1',
        title: deriveWebTabTitle(legacyUrl),
        url: legacyUrl,
        selector: legacySelector,
        actions: legacyActions,
        lastHash: legacyLastHash,
        hasChanges: legacyHasChanges,
        siteTheme: defaultTheme
      });
    }

    const activeTab =
      tabs.find((tb) => tb.id === rawData?.activeTabId) || tabs[0] || null;
    const siteTheme = activeTab ? activeTab.siteTheme : defaultTheme;
    const locked = rawData?.locked !== undefined ? Boolean(rawData.locked) : false;
    const refreshMin = normalizeRefreshInterval(rawData?.refreshMin);
    const zoom = normalizeWebZoom(rawData?.zoom);

    return {
      tabs,
      activeTabId: activeTab ? activeTab.id : '',
      url: activeTab ? activeTab.url : '',
      selector: activeTab ? activeTab.selector : '',
      actions: activeTab ? activeTab.actions : [],
      lastHash: activeTab ? activeTab.lastHash : '',
      hasChanges: activeTab ? Boolean(activeTab.hasChanges) : false,
      siteTheme,
      darkMode: siteTheme === 'dark',
      locked,
      refreshMin,
      zoom
    };
  }
  if (type === 'shelf' || type === 'pomodoro' || type === 'monitor' || type === 'deadlines') {
    return normalizeExtraWidgetData(type, rawData, generateId);
  }
  if (isLazyWidgetType(type)) {
    return normalizeLazyWidgetData(type, rawData);
  }
  if (type === 'games') {
    return {};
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

function buildTiledWidgetsForTypes(types, canvasEl) {
  const valid = (Array.isArray(types) ? types : []).filter((tp) => Boolean(WIDGET_META[tp]));
  if (valid.length === 0) return [];
  const canvasW = Math.max(920, canvasEl?.clientWidth || window.innerWidth - 48);
  const canvasH = Math.max(520, canvasEl?.clientHeight || window.innerHeight - 164);
  const padX = 18;
  const padY = 16;
  const gap = 16;
  const cols = valid.length === 1 ? 1 : valid.length <= 4 ? 2 : 3;
  const rows = Math.ceil(valid.length / cols);
  const cellW = Math.max(DEFAULT_MIN_W, Math.floor((canvasW - padX * 2 - gap * (cols - 1)) / cols));
  const cellH = Math.max(240, Math.floor((canvasH - padY * 2 - gap * (rows - 1)) / Math.min(rows, 2)));
  const usedIds = new Set();

  return valid.map((type, idx) => {
    const meta = WIDGET_META[type];
    const id = generateId(usedIds);
    usedIds.add(id);
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const w = Math.max(meta.minW, Math.min(cellW, valid.length === 1 ? Math.max(meta.width, Math.round(canvasW * 0.72)) : cellW));
    const h = Math.max(meta.minH, Math.min(cellH, valid.length === 1 ? Math.max(meta.height, Math.round(canvasH * 0.8)) : cellH));
    return {
      id,
      type,
      title: getDefaultWidgetTitle(type),
      x: padX + col * (cellW + gap),
      y: padY + row * (cellH + gap),
      width: w,
      height: h,
      zIndex: idx + 1,
      minimized: false,
      maximized: false,
      snapped: null,
      prevBounds: null,
      data: normalizeWidgetData(type, null)
    };
  });
}

function buildAiryStarterWidgets(types, canvasEl) {
  const valid = (Array.isArray(types) ? types : []).filter((tp) => Boolean(WIDGET_META[tp]));
  if (valid.length === 0) return [];
  const canvasW = Math.max(880, canvasEl?.clientWidth || window.innerWidth - 48);
  const canvasH = Math.max(480, canvasEl?.clientHeight || window.innerHeight - 164);
  const padX = 32;
  const padY = 24;
  const gap = 20;
  const w = Math.max(DEFAULT_MIN_W, Math.min(420, Math.floor((canvasW - padX * 2 - gap) / 2)));
  const h = Math.max(DEFAULT_MIN_H, Math.min(400, Math.floor(canvasH * 0.62)));
  const usedIds = new Set();

  return valid.map((type, idx) => {
    const meta = WIDGET_META[type];
    const id = generateId(usedIds);
    usedIds.add(id);
    return {
      id,
      type,
      title: getDefaultWidgetTitle(type),
      x: padX + idx * (w + gap),
      y: padY,
      width: Math.max(meta.minW, w),
      height: Math.max(meta.minH, h),
      zIndex: idx + 1,
      minimized: false,
      maximized: false,
      snapped: null,
      prevBounds: null,
      data: normalizeWidgetData(type, null)
    };
  });
}

function loadAndMigrateWidgets(spaceId, canvasEl, initialWidgets = null, airyStarter = false) {
  const raw = localStorage.getItem(STORAGE_PREFIX + spaceId);
  const makeFresh = () => {
    if (airyStarter && Array.isArray(initialWidgets) && initialWidgets.length > 0 && initialWidgets.length <= 2) {
      return buildAiryStarterWidgets(initialWidgets, canvasEl);
    }
    return Array.isArray(initialWidgets)
      ? buildTiledWidgetsForTypes(initialWidgets, canvasEl)
      : createStarterWidgets(spaceId);
  };
  if (raw === null || raw === '') {
    const starter = makeFresh();
    saveWidgets(spaceId, starter);
    return starter;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const starter = makeFresh();
    saveWidgets(spaceId, starter);
    return starter;
  }

  if (!Array.isArray(parsed)) {
    const starter = makeFresh();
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
    iconSpan.replaceChildren(createWidgetIconSvg(w.type, 13));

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
      hint.className = 'grid-empty-hint workspace-empty-card';

      const iconWrap = document.createElement('div');
      iconWrap.className = 'workspace-empty-icon';
      iconWrap.appendChild(createChromeIconSvg('app', 22));

      const titleEl = document.createElement('div');
      titleEl.className = 'workspace-empty-title';

      const descEl = document.createElement('div');
      descEl.className = 'workspace-empty-desc';

      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'slate-btn slate-btn-primary workspace-empty-btn';
      addBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        window.dispatchEvent(new CustomEvent('slate:open-widgets-drawer'));
      });

      hint.append(iconWrap, titleEl, descEl, addBtn);
      state.grid.appendChild(hint);
    }
    const titleEl = hint.querySelector('.workspace-empty-title');
    const descEl = hint.querySelector('.workspace-empty-desc');
    const addBtn = hint.querySelector('.workspace-empty-btn');
    if (titleEl) titleEl.textContent = t('spaces.emptySpaceTitle');
    if (descEl) descEl.textContent = t('spaces.emptySpaceDesc');
    if (addBtn) addBtn.textContent = t('spaces.emptyAddWidgetsBtn');
  } else if (hint) {
    hint.remove();
  }
}

function ensureNoteTabMigrated(tab) {
  if (!tab || typeof tab !== 'object') return false;
  if (tab.rich) return false;
  const raw = typeof tab.content === 'string' ? tab.content : '';
  tab.content = raw ? legacyMarkdownToRichHtml(raw) : '';
  tab.rich = true;
  return true;
}

function deleteOrphanedNoteMedia(candidateIds, excludeWidgetId = null, excludeTabId = null) {
  const uniqueCandidates = Array.from(new Set((candidateIds || []).filter(Boolean)));
  if (uniqueCandidates.length === 0) return;

  const stillUsed = new Set();
  for (const spState of spaces.values()) {
    for (const w of spState.widgets || []) {
      if (w.type === 'checklist' && Array.isArray(w.data?.items)) {
        for (const it of w.data.items) {
          for (const id of extractMediaIdsFromHtml(it.noteHtml)) stillUsed.add(id);
        }
        continue;
      }
      if (w.type !== 'note' || !Array.isArray(w.data?.tabs)) continue;
      for (const tab of w.data.tabs) {
        if (w.id === excludeWidgetId && tab.id === excludeTabId) continue;
        for (const id of extractMediaIdsFromHtml(tab.content)) {
          stillUsed.add(id);
        }
      }
    }
  }

  for (const id of uniqueCandidates) {
    if (!stillUsed.has(id)) {
      queuePanelInvoke('delete_note_image', { id });
    }
  }
}

function makeFormatToggleSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.85');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', 'M4 7V4h16v3M9 20h6M12 4v16');
  svg.appendChild(p);
  return svg;
}

function renderNoteBody(bodyEl, widget, state) {
  if (!Array.isArray(widget.data?.tabs) || widget.data.tabs.length === 0) {
    widget.data = normalizeWidgetData('note', widget.data);
  }

  let migratedAny = false;
  for (const tabItem of widget.data.tabs) {
    if (ensureNoteTabMigrated(tabItem)) migratedAny = true;
  }
  if (migratedAny) {
    saveWidgets(state.spaceId, state.widgets);
  }

  const shell = document.createElement('div');
  shell.className = 'note-shell';

  const tabsRow = document.createElement('div');
  tabsRow.className = 'note-tabs-row';
  const tabsScroll = document.createElement('div');
  tabsScroll.className = 'note-tabs-scroll';
  const syncTabsFade = () => {
    const overflow = tabsScroll.scrollWidth > tabsScroll.clientWidth + 1;
    tabsScroll.classList.toggle('has-fade-left', overflow && tabsScroll.scrollLeft > 2);
    tabsScroll.classList.toggle(
      'has-fade-right',
      overflow && tabsScroll.scrollLeft + tabsScroll.clientWidth < tabsScroll.scrollWidth - 2,
    );
  };
  const scrollActiveTabIntoView = (behavior = 'auto') => {
    requestAnimationFrame(() => {
      const activeBtn = tabsScroll.querySelector('.note-tab.active');
      activeBtn?.scrollIntoView?.({ behavior, block: 'nearest', inline: 'nearest' });
      syncTabsFade();
    });
  };
  tabsScroll.addEventListener('scroll', syncTabsFade, { passive: true });
  const detachTabsHScroll = attachHorizontalScroll(tabsScroll);
  const tabsResizeObserver =
    typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncTabsFade) : null;
  tabsResizeObserver?.observe(tabsScroll);
  const renameTabBtn = document.createElement('button');
  renameTabBtn.type = 'button';
  renameTabBtn.className = 'note-tab-rename';
  renameTabBtn.replaceChildren(createChromeIconSvg('rename', 12));
  renameTabBtn.title = t('note.renameTabTitle');
  const addTabBtn = document.createElement('button');
  addTabBtn.type = 'button';
  addTabBtn.className = 'note-tab-add';
  addTabBtn.replaceChildren(createChromeIconSvg('plus', 13));
  addTabBtn.title = t('note.newTabTitle');
  const toggleToolbarBtn = document.createElement('button');
  toggleToolbarBtn.type = 'button';
  toggleToolbarBtn.className = `note-tab-fmt-toggle${widget.data.toolbarHidden ? '' : ' is-active'}`;
  toggleToolbarBtn.title = t('editor.toggleToolbarTitle');
  toggleToolbarBtn.appendChild(makeFormatToggleSvg());

  const pinTabBtn = document.createElement('button');
  pinTabBtn.type = 'button';
  pinTabBtn.className = 'note-tab-pin-toggle';
  pinTabBtn.appendChild(
    svgIcon(['M12 17v5', 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z'], 13)
  );
  tabsRow.append(tabsScroll, renameTabBtn, addTabBtn, toggleToolbarBtn, pinTabBtn);

  const editorHost = document.createElement('div');
  editorHost.style.display = 'flex';
  editorHost.style.flex = '1';
  editorHost.style.minHeight = '0';
  editorHost.style.minWidth = '0';

  const footer = document.createElement('div');
  footer.className = 'note-rich-footer';
  const statsEl = document.createElement('span');
  statsEl.className = 'note-rich-stats';
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'note-rich-copy-btn';
  copyBtn.textContent = t('common.copy');
  copyBtn.title = t('editor.copyTextTitle');
  footer.append(statsEl, copyBtn);

  shell.append(tabsRow, editorHost, footer);
  bodyEl.appendChild(shell);

  let saveTimer = null;
  let syncEmitTimer = null;
  let dirty = false;
  let applyingRemoteSync = false;

  const getActiveTab = () => {
    const found = widget.data.tabs.find((tabItem) => tabItem.id === widget.data.activeTabId);
    if (found) return found;
    widget.data.activeTabId = widget.data.tabs[0].id;
    return widget.data.tabs[0];
  };

  const syncPinBtnState = () => {
    const tab = getActiveTab();
    const isPinned = pinnedNoteIds.has(makeNotePinId(widget.id, tab.id));
    pinTabBtn.classList.toggle('is-active', isPinned);
    pinTabBtn.setAttribute('aria-pressed', isPinned ? 'true' : 'false');
    const title = isPinned ? t('note.unpinNoteTitle') : t('note.pinNoteTitle');
    pinTabBtn.title = title;
    pinTabBtn.setAttribute('aria-label', title);
  };

  const schedulePinnedSync = (tab) => {
    const pinId = makeNotePinId(widget.id, tab.id);
    if (!pinnedNoteIds.has(pinId)) return;
    if (syncEmitTimer !== null) clearTimeout(syncEmitTimer);
    syncEmitTimer = setTimeout(() => {
      syncEmitTimer = null;
      emitNoteSyncToPinned(pinId, tab, state.spaceId, widget.id, 'main');
    }, 200);
  };

  const flushPinnedSyncNow = (tab) => {
    if (syncEmitTimer !== null) {
      clearTimeout(syncEmitTimer);
      syncEmitTimer = null;
    }
    const pinId = makeNotePinId(widget.id, tab.id);
    if (pinnedNoteIds.has(pinId)) {
      emitNoteSyncToPinned(pinId, tab, state.spaceId, widget.id, 'main');
    }
  };

  const updateStats = (stats) => {
    const words = Number(stats?.words) || 0;
    const chars = Number(stats?.chars) || 0;
    statsEl.textContent = t('editor.statsWordsChars', { words, chars });
  };

  const flushSave = () => {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (dirty) {
      dirty = false;
      saveWidgets(state.spaceId, state.widgets);
    }
  };

  const scheduleSave = () => {
    dirty = true;
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      if (dirty) {
        dirty = false;
        saveWidgets(state.spaceId, state.widgets);
      }
    }, 300);
  };

  const editor = createRichEditor(editorHost, {
    initialHtml: getActiveTab().content,
    placeholder: t('editor.placeholder'),
    toolbarVisible: !widget.data.toolbarHidden,
    onChange: (html, stats) => {
      if (applyingRemoteSync) return;
      const tab = getActiveTab();
      tab.content = html;
      tab.rich = true;
      updateStats(stats);
      scheduleSave();
      schedulePinnedSync(tab);
    },
    onBlur: (html, stats) => {
      if (applyingRemoteSync) return;
      const tab = getActiveTab();
      tab.content = html;
      tab.rich = true;
      updateStats(stats);
      flushSave();
      flushPinnedSyncNow(tab);
    },
    onOpenExternalUrl: (url) => {
      queuePanelInvoke('open_local_path', { path: url });
    },
    onRequestDeleteMedia: (id) => {
      flushSave();
      deleteOrphanedNoteMedia([id]);
    }
  });

  updateStats(editor.getStats());

  const loadActiveTabIntoEditor = () => {
    const tab = getActiveTab();
    ensureNoteTabMigrated(tab);
    editor.setHtml(tab.content);
    updateStats(editor.getStats());
  };

  toggleToolbarBtn.addEventListener('click', () => {
    const nextVisible = !editor.isToolbarVisible();
    editor.setToolbarVisible(nextVisible);
    widget.data.toolbarHidden = !nextVisible;
    toggleToolbarBtn.classList.toggle('is-active', nextVisible);
    saveWidgets(state.spaceId, state.widgets);
  });

  pinTabBtn.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
  });

  pinTabBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const tab = getActiveTab();
    tab.content = editor.getHtml();
    tab.rich = true;
    flushSave();
    const pinId = makeNotePinId(widget.id, tab.id);
    const invoke = window.__TAURI__?.core?.invoke;
    if (typeof invoke !== 'function') {
      console.error('Slate: Tauri invoke unavailable for pinned note toggle');
      return;
    }
    if (pinnedNoteIds.has(pinId)) {
      invoke('notes_pin_close', { noteId: pinId }).catch((err) => {
        console.error('Slate: notes_pin_close failed:', err);
      });
    } else {
      invoke('notes_pin_open', {
        noteId: pinId,
        title: translateDefaultNoteTabTitle(tab.title),
      }).catch((err) => {
        console.error('Slate: notes_pin_open failed:', err);
      });
    }
  });

  copyBtn.addEventListener('click', async () => {
    const text = editor.getPlainText();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      copyBtn.textContent = t('common.copied');
      setTimeout(() => {
        if (copyBtn.isConnected) copyBtn.textContent = t('common.copy');
      }, 1400);
    } catch {
      copyBtn.textContent = t('common.error');
      setTimeout(() => {
        if (copyBtn.isConnected) copyBtn.textContent = t('common.copy');
      }, 1400);
    }
  });

  const startNoteTabRename = (tabId) => {
    const tab = widget.data.tabs.find((x) => x.id === tabId);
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
        flushPinnedSyncNow(tab);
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

  const renderTabs = ({ scrollBehavior = 'auto' } = {}) => {
    tabsScroll.replaceChildren();
    const active = getActiveTab();

    widget.data.tabs.forEach((tab) => {
      const btn = document.createElement('div');
      btn.className = 'note-tab';
      btn.dataset.tabId = tab.id;
      if (tab.id === active.id) btn.classList.add('active');

      const label = document.createElement('span');
      label.className = 'note-tab-title';
      const displayTitle = translateDefaultNoteTabTitle(tab.title);
      label.textContent = displayTitle;
      label.title = `${displayTitle}\n${t('note.tabRenameHint')}`;

      btn.addEventListener('click', (e) => {
        if (e.target.closest('.note-tab-close, input')) return;
        if (widget.data.activeTabId === tab.id) return;
        getActiveTab().content = editor.getHtml();
        flushSave();
        widget.data.activeTabId = tab.id;
        saveWidgets(state.spaceId, state.widgets);
        tabsScroll.querySelectorAll('.note-tab').forEach((el) => {
          el.classList.toggle('active', el.dataset.tabId === tab.id);
        });
        scrollActiveTabIntoView('smooth');
        loadActiveTabIntoEditor();
        syncPinBtnState();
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
          getActiveTab().content = editor.getHtml();
          const mediaToCheck = extractMediaIdsFromHtml(tab.content);
          const idx = widget.data.tabs.findIndex((x) => x.id === tab.id);
          widget.data.tabs = widget.data.tabs.filter((x) => x.id !== tab.id);
          if (widget.data.activeTabId === tab.id) {
            widget.data.activeTabId = widget.data.tabs[Math.max(0, idx - 1)].id;
          }
          flushSave();
          saveWidgets(state.spaceId, state.widgets);
          closePinnedNotesForTabs(widget.id, [tab]);
          deleteOrphanedNoteMedia(mediaToCheck);
          renderTabs();
          loadActiveTabIntoEditor();
        });
        btn.appendChild(del);
      }

      tabsScroll.appendChild(btn);
    });
    syncPinBtnState();
    scrollActiveTabIntoView(scrollBehavior);
  };

  renameTabBtn.addEventListener('click', () => {
    startNoteTabRename(getActiveTab().id);
  });

  addTabBtn.addEventListener('click', () => {
    getActiveTab().content = editor.getHtml();
    flushSave();
    const used = new Set(widget.data.tabs.map((x) => x.id));
    const newTab = {
      id: generateId(used),
      title: t('note.defaultTabTitle', { index: widget.data.tabs.length + 1 }),
      content: '',
      rich: true
    };
    widget.data.tabs.push(newTab);
    widget.data.activeTabId = newTab.id;
    saveWidgets(state.spaceId, state.widgets);
    renderTabs({ scrollBehavior: 'smooth' });
    loadActiveTabIntoEditor();
    editor.focus();
  });

  shell.addEventListener('keydown', (e) => {
    if (e.key === 'F2' && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      e.stopPropagation();
      startNoteTabRename(getActiveTab().id);
    }
  });

  state.noteAppendMap?.set(widget.id, (plainLine) => {
    if (typeof plainLine === 'string' && plainLine.trim()) {
      editor.appendPlainText(plainLine);
      getActiveTab().content = editor.getHtml();
      getActiveTab().rich = true;
      updateStats(editor.getStats());
      flushSave();
    } else {
      loadActiveTabIntoEditor();
    }
  });

  state.noteSelectTabMap?.set(widget.id, (tabId) => {
    getActiveTab().content = editor.getHtml();
    flushSave();
    const target = widget.data.tabs.find((tab) => tab.id === tabId) || getActiveTab();
    if (target) {
      widget.data.activeTabId = target.id;
      saveWidgets(state.spaceId, state.widgets);
      renderTabs({ scrollBehavior: 'smooth' });
      loadActiveTabIntoEditor();
      syncPinBtnState();
    }
    editor.focus();
  });

  state.noteCreateTabMap?.set(widget.id, ({ title, content, focusEditor } = {}) => {
    getActiveTab().content = editor.getHtml();
    flushSave();
    const used = new Set(widget.data.tabs.map((x) => x.id));
    const cleanTitle = String(title || '').trim() || t('note.defaultTabTitle', { index: widget.data.tabs.length + 1 });
    const newTab = {
      id: generateId(used),
      title: cleanTitle,
      content: appendPlainTextToRichHtml('', String(content || '')),
      rich: true
    };
    widget.data.tabs.push(newTab);
    widget.data.activeTabId = newTab.id;
    saveWidgets(state.spaceId, state.widgets);
    flushStorageSync().catch?.(() => {});
    renderTabs({ scrollBehavior: 'smooth' });
    loadActiveTabIntoEditor();
    if (focusEditor) editor.focus();
    return newTab.id;
  });

  state.noteFlushMap?.set(widget.id, () => {
    getActiveTab().content = editor.getHtml();
    flushSave();
  });

  state.noteCleanupMap?.set(widget.id, () => {
    detachTabsHScroll();
    tabsResizeObserver?.disconnect();
    if (syncEmitTimer !== null) {
      clearTimeout(syncEmitTimer);
      syncEmitTimer = null;
    }
    flushSave();
    editor.destroy();
  });

  state.notePinUiSyncMap?.set(widget.id, syncPinBtnState);

  state.noteRemoteApplyMap?.set(widget.id, ({ tabId, title, content }) => {
    const tab = widget.data.tabs.find((x) => x.id === tabId);
    if (!tab) return;
    if (typeof title === 'string' && title.trim()) {
      tab.title = title.trim();
      const tabBtn = tabsScroll.querySelector(`.note-tab[data-tab-id="${CSS.escape(tabId)}"] .note-tab-title`);
      if (tabBtn && !tabBtn.closest('.note-tab')?.dataset?.renaming) {
        tabBtn.textContent = translateDefaultNoteTabTitle(tab.title);
      }
    }
    if (widget.data.activeTabId === tabId && typeof content === 'string' && content !== editor.getHtml()) {
      applyingRemoteSync = true;
      try {
        editor.setHtml(content);
        updateStats(editor.getStats());
      } finally {
        applyingRemoteSync = false;
      }
    }
  });

  state.langSyncMap?.set(widget.id, () => {
    renameTabBtn.title = t('note.renameTabTitle');
    addTabBtn.title = t('note.newTabTitle');
    toggleToolbarBtn.title = t('editor.toggleToolbarTitle');
    syncPinBtnState();
    copyBtn.textContent = t('common.copy');
    copyBtn.title = t('editor.copyTextTitle');
    editor.refreshLanguage();
    updateStats(editor.getStats());
    if (!tabsScroll.querySelector('input')) {
      renderTabs();
    }
  });

  renderTabs();
}

function svgIcon(paths, size = 12) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

function getChecklistNoteMeta(html) {
  const raw = String(html || '');
  if (!raw) return { hasText: false, images: 0, links: 0 };
  const doc = new DOMParser().parseFromString(raw, 'text/html');
  doc.querySelectorAll('img').forEach((n) => n.remove());
  return {
    hasText: Boolean((doc.body.textContent || '').replace(/\u200b/g, '').trim()),
    images: extractMediaIdsFromHtml(raw).length,
    links: doc.querySelectorAll('a[href]').length
  };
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
  addBtn.setAttribute('aria-label', t('checklist.newTaskPlaceholder'));
  addBtn.replaceChildren(createChromeIconSvg('plus', 15));

  form.append(input, addBtn);

  const progressRow = document.createElement('div');
  progressRow.className = 'todo-progress-row';
  const progressTrack = document.createElement('div');
  progressTrack.className = 'todo-progress-track';
  const progressFill = document.createElement('div');
  progressFill.className = 'todo-progress-fill';
  progressTrack.appendChild(progressFill);
  const progressCount = document.createElement('span');
  progressCount.className = 'todo-progress-count';
  progressRow.append(progressTrack, progressCount);

  const list = document.createElement('ul');
  list.className = 'todo-list';

  const emptyEl = document.createElement('div');
  emptyEl.className = 'slate-empty-state todo-empty';
  const emptyIcon = document.createElement('div');
  emptyIcon.className = 'slate-empty-icon';
  emptyIcon.replaceChildren(createWidgetIconSvg('checklist', 18));
  const emptyText = document.createElement('div');
  emptyText.className = 'slate-empty-text';
  emptyText.textContent = t('checklist.emptyList');
  emptyEl.append(emptyIcon, emptyText);

  const syncProgress = () => {
    const items = Array.isArray(widget.data.items) ? widget.data.items : [];
    const total = items.length;
    const done = items.filter((x) => x.done).length;
    progressRow.hidden = total === 0;
    list.hidden = total === 0;
    emptyEl.hidden = total > 0;
    progressCount.textContent = `${done} / ${total}`;
    progressFill.style.width = total > 0 ? `${Math.round((done / total) * 100)}%` : '0%';
  };

  const refreshBadges = (li, item) => {
    const badges = li.querySelector('.todo-badges');
    if (!badges) return;
    badges.replaceChildren();
    const meta = getChecklistNoteMeta(item.noteHtml);
    const addBadge = (paths, title, count) => {
      const b = document.createElement('span');
      b.className = 'todo-badge';
      b.title = title;
      b.appendChild(svgIcon(paths));
      if (count > 1) b.appendChild(document.createTextNode(String(count)));
      badges.appendChild(b);
    };
    if (meta.hasText) {
      addBadge(['M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z', 'M14 3v5h5', 'M9 13h6', 'M9 17h4'], t('checklist.drawer.indNote'), 0);
    }
    if (meta.images > 0) {
      addBadge(['M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'm21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21', 'M9 8.5h.01'], t('checklist.drawer.indImages', { count: meta.images }), meta.images);
    }
    if (meta.links > 0) {
      addBadge(['M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71', 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71'], t('checklist.drawer.indLinks', { count: meta.links }), meta.links);
    }
  };

  const appendItemRow = (item) => {
    if (typeof item.noteHtml !== 'string') item.noteHtml = '';
    const li = document.createElement('li');
    li.className = 'todo-item is-clickable';
    li.dataset.itemId = item.id;
    li.classList.toggle('done', item.done);

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = item.done;
    checkbox.addEventListener('click', (e) => e.stopPropagation());
    checkbox.addEventListener('change', () => {
      item.done = checkbox.checked;
      li.classList.toggle('done', item.done);
      syncProgress();
      saveWidgets(state.spaceId, state.widgets);
    });

    const textSpan = document.createElement('span');
    textSpan.className = 'todo-text';
    textSpan.textContent = item.text;

    const badges = document.createElement('span');
    badges.className = 'todo-badges';

    const chev = document.createElement('span');
    chev.className = 'todo-chev';
    chev.setAttribute('aria-hidden', 'true');
    chev.replaceChildren(createChromeIconSvg('chevron-right', 13));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'todo-del-btn';
    delBtn.setAttribute('aria-label', t('checklist.deleteTaskAria'));
    delBtn.replaceChildren(createChromeIconSvg('close', 12));
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (isChecklistDrawerOpenFor(widget.id, item.id)) closeChecklistItemDrawer({ immediate: true });
      const mediaIds = extractMediaIdsFromHtml(item.noteHtml);
      widget.data.items = widget.data.items.filter((x) => x !== item);
      li.remove();
      syncProgress();
      saveWidgets(state.spaceId, state.widgets);
      if (mediaIds.length > 0) deleteOrphanedNoteMedia(mediaIds);
    });

    li.append(checkbox, textSpan, badges, chev, delBtn);
    refreshBadges(li, item);

    li.addEventListener('click', (e) => {
      if (e.target.closest('input[type="checkbox"], .todo-del-btn')) return;
      openChecklistItemDrawer({
        widgetId: widget.id,
        itemId: item.id,
        item,
        setActive: (on) => li.classList.toggle('is-active', on),
        onDone: (done) => {
          item.done = done;
          checkbox.checked = done;
          li.classList.toggle('done', done);
          syncProgress();
        },
        onTitle: (text) => {
          item.text = text;
          textSpan.textContent = text;
        },
        onNoteChange: (html) => {
          if (html === item.noteHtml) return;
          item.noteHtml = html;
          item.updatedAt = Date.now();
          refreshBadges(li, item);
        },
        persist: () => saveWidgets(state.spaceId, state.widgets),
        onRequestDeleteMedia: (id) => deleteOrphanedNoteMedia([id])
      });
    });

    list.appendChild(li);
  };

  widget.data.items.forEach(appendItemRow);
  syncProgress();
  state.checklistAppendMap?.set(widget.id, (item) => {
    appendItemRow(item);
    syncProgress();
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    const item = { id: generateId(), text, done: false, noteHtml: '', updatedAt: 0 };
    widget.data.items.push(item);
    appendItemRow(item);
    syncProgress();
    input.value = '';
    saveWidgets(state.spaceId, state.widgets);
  });

  state.langSyncMap?.set(widget.id, () => {
    input.placeholder = t('checklist.newTaskPlaceholder');
    addBtn.setAttribute('aria-label', t('checklist.newTaskPlaceholder'));
    emptyText.textContent = t('checklist.emptyList');
    list.querySelectorAll('.todo-del-btn').forEach((btn) => {
      btn.setAttribute('aria-label', t('checklist.deleteTaskAria'));
    });
    list.querySelectorAll('.todo-item').forEach((li) => {
      const it = widget.data.items.find((x) => x.id === li.dataset.itemId);
      if (it) refreshBadges(li, it);
    });
  });
  state.checklistSyncMap?.set(widget.id, () => {
    list.querySelectorAll('.todo-item').forEach((li) => {
      const it = widget.data.items.find((x) => x.id === li.dataset.itemId);
      if (!it) return;
      li.classList.toggle('done', Boolean(it.done));
      const cb = li.querySelector('input[type="checkbox"]');
      if (cb) cb.checked = Boolean(it.done);
    });
    syncProgress();
  });
  bodyEl.append(form, progressRow, list, emptyEl);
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
  if (!widget || widget.type !== 'webclip') return;
  const activeTab = getActiveWebTab(widget.data);
  if (!widget.data?.hasChanges && !activeTab?.hasChanges) return;
  widget.data.hasChanges = false;
  if (activeTab) activeTab.hasChanges = false;
  state.changeDotMap?.get(widget.id)?.classList.remove('is-active');
  saveWidgets(state.spaceId, state.widgets);
}

function renderWebClipBody(bodyEl, widget, state) {
  if (!Array.isArray(widget.data.tabs)) widget.data.tabs = [];
  syncActiveWebTabMirror(widget);

  // Unified single-row toolbar: scrollable tabs strip + pinned action controls (+, refresh, settings)
  const toolbar = document.createElement('div');
  toolbar.className = 'web-toolbar';

  const tabsStrip = document.createElement('div');
  tabsStrip.className = 'web-tabs-strip';
  attachHorizontalScroll(tabsStrip);

  const actionsEl = document.createElement('div');
  actionsEl.className = 'web-toolbar-actions';

  const addTabBtn = document.createElement('button');
  addTabBtn.type = 'button';
  addTabBtn.className = 'webclip-tab-add';
  addTabBtn.textContent = '+';

  const sleepBtn = document.createElement('button');
  sleepBtn.type = 'button';
  sleepBtn.className = 'webclip-tool-btn';
  sleepBtn.appendChild(
    makeWebClipSvg([['path', { d: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z' }]])
  );

  const reloadBtn = document.createElement('button');
  reloadBtn.type = 'button';
  reloadBtn.className = 'webclip-tool-btn';
  reloadBtn.appendChild(
    makeWebClipSvg([
      ['path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8' }],
      ['path', { d: 'M3 3v5h5' }]
    ])
  );

  const settingsBtn = document.createElement('button');
  settingsBtn.type = 'button';
  settingsBtn.className = 'webclip-tool-btn';
  settingsBtn.appendChild(
    makeWebClipSvg([
      ['circle', { cx: '12', cy: '12', r: '3' }],
      [
        'path',
        {
          d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z'
        }
      ]
    ])
  );

  actionsEl.append(addTabBtn, sleepBtn, reloadBtn, settingsBtn);
  toolbar.append(tabsStrip, actionsEl);

  // In-flow settings drawer sitting ABOVE the native WebView2 viewport (never occluded).
  const settingsDrawer = document.createElement('div');
  settingsDrawer.className = 'web-settings-drawer';
  settingsDrawer.hidden = !webClipSettingsOpenSet.has(widget.id);

  const drawerUrlForm = document.createElement('form');
  drawerUrlForm.className = 'web-settings-url-form';
  const drawerUrlInput = document.createElement('input');
  drawerUrlInput.type = 'text';
  drawerUrlInput.className = 'webclip-url-input';
  const drawerApplyBtn = document.createElement('button');
  drawerApplyBtn.type = 'submit';
  drawerApplyBtn.className = 'web-settings-apply-btn';
  drawerUrlForm.append(drawerUrlInput, drawerApplyBtn);

  const drawerRow = document.createElement('div');
  drawerRow.className = 'web-settings-row';

  const themeGroup = document.createElement('div');
  themeGroup.className = 'web-seg-group';
  const themeBtns = ['auto', 'dark', 'light'].map((mode) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'web-seg-btn';
    btn.dataset.themeMode = mode;
    btn.addEventListener('click', () => applySiteTheme(mode));
    themeGroup.appendChild(btn);
    return { mode, btn };
  });

  const pickBtn = document.createElement('button');
  pickBtn.type = 'button';
  pickBtn.className = 'web-drawer-btn';
  const pickLabel = document.createElement('span');
  pickBtn.append(
    makeWebClipSvg([
      ['path', { d: 'M3 7V5a2 2 0 0 1 2-2h2' }],
      ['path', { d: 'M17 3h2a2 2 0 0 1 2 2v2' }],
      ['path', { d: 'M21 17v2a2 2 0 0 1-2 2h-2' }],
      ['path', { d: 'M7 21H5a2 2 0 0 1-2-2v-2' }],
      ['rect', { x: '7', y: '7', width: '10', height: '10', rx: '1.5' }]
    ], 12),
    pickLabel
  );

  const toggleClipPauseBtn = document.createElement('button');
  toggleClipPauseBtn.type = 'button';
  toggleClipPauseBtn.className = 'web-drawer-btn';
  toggleClipPauseBtn.hidden = true;

  const resetClipBtn = document.createElement('button');
  resetClipBtn.type = 'button';
  resetClipBtn.className = 'web-drawer-btn is-danger';
  resetClipBtn.hidden = true;

  const lockBtn = document.createElement('button');
  lockBtn.type = 'button';
  lockBtn.className = 'web-drawer-btn';
  const lockIconWrap = document.createElement('span');
  lockIconWrap.className = 'web-drawer-icon';
  const lockLabel = document.createElement('span');
  lockBtn.append(lockIconWrap, lockLabel);

  const zoomGroup = document.createElement('div');
  zoomGroup.className = 'web-zoom-group';
  const zoomOutBtn = document.createElement('button');
  zoomOutBtn.type = 'button';
  zoomOutBtn.className = 'web-zoom-step';
  zoomOutBtn.textContent = '−';
  const zoomValBtn = document.createElement('button');
  zoomValBtn.type = 'button';
  zoomValBtn.className = 'web-zoom-val';
  const zoomInBtn = document.createElement('button');
  zoomInBtn.type = 'button';
  zoomInBtn.className = 'web-zoom-step';
  zoomInBtn.textContent = '+';
  zoomGroup.append(zoomOutBtn, zoomValBtn, zoomInBtn);

  const refreshWrap = document.createElement('div');
  refreshWrap.className = 'webclip-refresh-wrap';
  const refreshDot = document.createElement('span');
  refreshDot.className = 'webclip-refresh-dot';
  const intervalSelect = document.createElement('select');
  intervalSelect.className = 'webclip-interval-select';
  for (const optDef of REFRESH_INTERVAL_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = String(optDef.value);
    opt.textContent = t(optDef.labelKey);
    intervalSelect.appendChild(opt);
  }
  refreshWrap.append(refreshDot, intervalSelect);

  const externalBtn = document.createElement('button');
  externalBtn.type = 'button';
  externalBtn.className = 'web-drawer-btn';
  externalBtn.appendChild(
    makeWebClipSvg(
      [
        ['path', { d: 'M15 3h6v6' }],
        ['path', { d: 'M10 14 21 3' }],
        ['path', { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' }]
      ],
      12
    )
  );

  drawerRow.append(themeGroup, pickBtn, toggleClipPauseBtn, resetClipBtn, lockBtn, zoomGroup, refreshWrap, externalBtn);
  settingsDrawer.append(drawerUrlForm, drawerRow);

  // In-flow sector fallback & step log bar strictly above the native WebView2 HWND.
  const sectorBar = document.createElement('div');
  sectorBar.className = 'web-sector-bar';
  sectorBar.hidden = true;

  const sectorHead = document.createElement('div');
  sectorHead.className = 'web-sector-head';
  const sectorMsg = document.createElement('div');
  sectorMsg.className = 'web-sector-msg';
  const sectorActions = document.createElement('div');
  sectorActions.className = 'web-sector-actions';

  const makeSectorBtn = (iconPaths, labelText, isPrimary = false) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `web-sector-btn${isPrimary ? ' is-primary' : ''}`;
    if (iconPaths) b.appendChild(makeWebClipSvg(iconPaths, 12));
    const sp = document.createElement('span');
    sp.textContent = labelText;
    b.appendChild(sp);
    return { btn: b, labelEl: sp };
  };

  const sectorRetry = makeSectorBtn([
    ['path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8' }],
    ['path', { d: 'M3 3v5h5' }]
  ], t('webclip.sectorRetry'));
  const sectorOpenPage = makeSectorBtn([
    ['path', { d: 'M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z' }],
    ['circle', { cx: '12', cy: '12', r: '3' }]
  ], t('webclip.sectorOpenPage'));
  const sectorPinNow = makeSectorBtn([
    ['path', { d: 'M3 7V5a2 2 0 0 1 2-2h2' }],
    ['path', { d: 'M17 3h2a2 2 0 0 1 2 2v2' }],
    ['path', { d: 'M21 17v2a2 2 0 0 1-2 2h-2' }],
    ['path', { d: 'M7 21H5a2 2 0 0 1-2-2v-2' }]
  ], t('webclip.sectorPinNow'), true);
  const sectorRerecord = makeSectorBtn([
    ['circle', { cx: '12', cy: '12', r: '8' }],
    ['circle', { cx: '12', cy: '12', r: '3' }]
  ], t('webclip.sectorRerecord'));
  const sectorLogToggle = makeSectorBtn([
    ['path', { d: 'M8 6h13' }],
    ['path', { d: 'M8 12h13' }],
    ['path', { d: 'M8 18h13' }],
    ['path', { d: 'M3 6h.01' }],
    ['path', { d: 'M3 12h.01' }],
    ['path', { d: 'M3 18h.01' }]
  ], t('webclip.sectorLog'));

  sectorActions.append(
    sectorRetry.btn,
    sectorOpenPage.btn,
    sectorPinNow.btn,
    sectorRerecord.btn,
    sectorLogToggle.btn
  );
  sectorHead.append(sectorMsg, sectorActions);

  const sectorLogList = document.createElement('div');
  sectorLogList.className = 'web-sector-log';
  sectorLogList.hidden = true;
  sectorBar.append(sectorHead, sectorLogList);

  // Viewport shell strictly below toolbar & settings drawer.
  const viewportShell = document.createElement('div');
  viewportShell.className = 'web-viewport-shell';

  const webHostEl = document.createElement('div');
  webHostEl.className = 'web-viewport';

  const loadingEl = document.createElement('div');
  loadingEl.className = 'web-loading-state';
  const loadingSpinner = document.createElement('span');
  loadingSpinner.className = 'web-loading-spinner';
  const loadingLabel = document.createElement('span');
  loadingEl.append(loadingSpinner, loadingLabel);

  const errorEl = document.createElement('div');
  errorEl.className = 'web-error-state';
  errorEl.hidden = true;
  const errorTitle = document.createElement('div');
  errorTitle.className = 'web-error-title';
  const errorDesc = document.createElement('div');
  errorDesc.className = 'web-error-desc';
  const errorActions = document.createElement('div');
  errorActions.className = 'web-error-actions';
  const errorRetryBtn = document.createElement('button');
  errorRetryBtn.type = 'button';
  errorRetryBtn.className = 'webclip-open-btn';
  const errorOpenExtBtn = document.createElement('button');
  errorOpenExtBtn.type = 'button';
  errorOpenExtBtn.className = 'webclip-cancel-btn';
  errorActions.append(errorRetryBtn, errorOpenExtBtn);
  errorEl.append(errorTitle, errorDesc, errorActions);

  const occludedBtn = document.createElement('button');
  occludedBtn.type = 'button';
  occludedBtn.className = 'webclip-occluded-overlay';
  occludedBtn.hidden = true;
  occludedBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    focusWidget(state, widget.id);
  });

  // Add-tab / empty-state setup overlay
  const setupEl = document.createElement('div');
  setupEl.className = 'webclip-setup';

  const setupTitle = document.createElement('div');
  setupTitle.className = 'webclip-setup-title';
  const setupDesc = document.createElement('div');
  setupDesc.className = 'webclip-setup-desc';

  const setupForm = document.createElement('form');
  setupForm.className = 'webclip-setup-form';

  const urlInput = document.createElement('input');
  urlInput.type = 'text';
  urlInput.className = 'webclip-url-input';

  const titleInput = document.createElement('input');
  titleInput.type = 'text';
  titleInput.className = 'webclip-title-input';
  titleInput.maxLength = 28;

  const formActions = document.createElement('div');
  formActions.className = 'webclip-setup-actions';
  const openBtn = document.createElement('button');
  openBtn.type = 'submit';
  openBtn.className = 'webclip-open-btn';
  const cancelEditBtn = document.createElement('button');
  cancelEditBtn.type = 'button';
  cancelEditBtn.className = 'webclip-cancel-btn';
  formActions.append(openBtn, cancelEditBtn);
  setupForm.append(urlInput, titleInput, formActions);

  const presetsEl = document.createElement('div');
  presetsEl.className = 'webclip-presets';
  const presetBtns = [];
  for (const preset of WEBCLIP_PRESETS) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'webclip-preset-chip';
    chip.textContent = preset.labelKey ? t(preset.labelKey) : preset.title;
    chip.addEventListener('click', () => {
      const label = preset.labelKey ? t(preset.labelKey) : preset.title;
      commitTabUrl(preset.url, label, { forceAdd: true });
    });
    presetBtns.push({ chip, preset });
    presetsEl.appendChild(chip);
  }

  const sleepEl = document.createElement('div');
  sleepEl.className = 'web-sleep-state';
  sleepEl.hidden = true;
  const sleepIcon = document.createElement('div');
  sleepIcon.className = 'web-sleep-icon';
  sleepIcon.appendChild(
    makeWebClipSvg([['path', { d: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z' }]], 22)
  );
  const sleepTitleEl = document.createElement('div');
  sleepTitleEl.className = 'web-sleep-title';
  const sleepDescEl = document.createElement('div');
  sleepDescEl.className = 'web-sleep-desc';
  const sleepWakeBtn = document.createElement('button');
  sleepWakeBtn.type = 'button';
  sleepWakeBtn.className = 'slate-btn slate-btn-sm slate-btn-primary';
  sleepEl.append(sleepIcon, sleepTitleEl, sleepDescEl, sleepWakeBtn);

  setupEl.append(setupTitle, setupDesc, setupForm, presetsEl);
  webHostEl.append(loadingEl, errorEl, sleepEl, setupEl, occludedBtn);
  viewportShell.appendChild(webHostEl);

  state.webHostMap.set(widget.id, webHostEl);
  state.occludedMap?.set(widget.id, occludedBtn);
  state.resizeObserver?.observe(webHostEl);

  const openInExternalBrowser = (rawUrl) => {
    const target = normalizeHttpUrl(rawUrl || widget.data.url);
    if (!target) return;
    queuePanelInvoke('open_local_path', { path: target });
  };

  const applySiteTheme = (mode) => {
    const nextTheme = normalizeSiteTheme(mode, false);
    const activeTab = getActiveWebTab(widget.data);
    if (activeTab) activeTab.siteTheme = nextTheme;
    widget.data.siteTheme = nextTheme;
    widget.data.darkMode = nextTheme === 'dark';
    syncToolStates();
    saveWidgets(state.spaceId, state.widgets);
    const panelId = getWebPanelId(widget.id);
    const cached = panelCache.get(panelId);
    if (cached) {
      cached.siteTheme = nextTheme;
      cached.darkMode = nextTheme === 'dark';
    }
    if (createdPanels.has(panelId)) {
      queuePanelInvoke('set_web_panel_theme', { id: panelId, theme: nextTheme });
    }
  };

  const applyZoom = (nextZoom) => {
    const clean = normalizeWebZoom(nextZoom);
    widget.data.zoom = clean;
    syncToolStates();
    saveWidgets(state.spaceId, state.widgets);
    const panelId = getWebPanelId(widget.id);
    const cached = panelCache.get(panelId);
    if (cached) cached.zoom = clean;
    if (createdPanels.has(panelId)) {
      queuePanelInvoke('set_web_panel_zoom', { id: panelId, zoom: clean });
    }
  };

  const syncLoadState = () => {
    const hasUrl = Boolean(widget.data.url);
    const isAdding = !hasUrl || webClipAddingTabSet.has(widget.id);
    const isSleeping = !isAdding && hasUrl && webPanelSleepingSet.has(widget.id);
    const ls = webPanelStatusMap.get(widget.id);
    const isError = !isAdding && !isSleeping && hasUrl && ls?.status === 'error';
    const isLoading = !isAdding && !isSleeping && hasUrl && !isError && ls?.status === 'loading';

    sleepEl.hidden = !isSleeping;
    loadingEl.hidden = !isLoading;
    loadingLabel.textContent = widget.data.selector
      ? t('webclip.placeholderLoadingClip')
      : t('webclip.loadingSite');
    errorEl.hidden = !isError;
    if (isError) {
      errorDesc.textContent = ls.error || t('webclip.invalidUrlError');
    }
    reloadBtn.classList.toggle('is-loading', isLoading);
  };

  const syncToolStates = () => {
    const hasUrl = Boolean(widget.data.url);
    const atLimit = widget.data.tabs.length >= WEBCLIP_MAX_TABS;
    addTabBtn.disabled = atLimit;
    addTabBtn.title = atLimit ? t('webclip.maxTabsReached') : t('webclip.addTabTitle');
    addTabBtn.setAttribute('aria-label', addTabBtn.title);

    sleepBtn.disabled = !hasUrl;
    sleepBtn.classList.toggle('is-active', hasUrl && webPanelSleepingSet.has(widget.id));
    reloadBtn.disabled = !hasUrl;
    settingsBtn.disabled = false;
    settingsBtn.classList.toggle('active', webClipSettingsOpenSet.has(widget.id));

    const zoom = normalizeWebZoom(widget.data.zoom);
    const zIdx = WEBCLIP_ZOOM_LEVELS.indexOf(zoom);
    zoomValBtn.textContent = `${Math.round(zoom * 100)}%`;
    zoomOutBtn.disabled = !hasUrl || zIdx <= 0;
    zoomInBtn.disabled = !hasUrl || zIdx >= WEBCLIP_ZOOM_LEVELS.length - 1;
    zoomValBtn.disabled = !hasUrl;

    const refreshMin = normalizeRefreshInterval(widget.data.refreshMin);
    intervalSelect.value = String(refreshMin);
    intervalSelect.disabled = !hasUrl;
    refreshDot.classList.toggle('is-active', refreshMin > 0 && hasUrl);

    const activeTheme = normalizeSiteTheme(widget.data.siteTheme, widget.data.darkMode);
    for (const { mode, btn } of themeBtns) {
      btn.classList.toggle('is-active', mode === activeTheme);
      btn.disabled = !hasUrl;
    }

    const hasClip = Boolean(
      (typeof widget.data.selector === 'string' && widget.data.selector.trim()) ||
        (Array.isArray(widget.data.actions) && widget.data.actions.length > 0) ||
        Boolean(widget.data.clipProfile)
    );
    const replayState = webPanelReplayMap.get(widget.id);
    const isClipPaused = Boolean(replayState?.clipPaused || replayState?.phase === 'pausedManual');
    pickBtn.disabled = !hasUrl && !drawerUrlInput.value.trim();
    toggleClipPauseBtn.hidden = !hasClip;
    toggleClipPauseBtn.textContent = isClipPaused ? t('webclip.sectorPinNow') : t('webclip.sectorOpenPage');
    resetClipBtn.hidden = !hasClip;

    const isLocked = Boolean(widget.data.locked);
    lockBtn.disabled = !hasUrl;
    lockBtn.classList.toggle('is-active', isLocked);
    lockIconWrap.replaceChildren(
      makeWebClipSvg(
        isLocked
          ? [
              ['rect', { x: '4', y: '11', width: '16', height: '10', rx: '2' }],
              ['path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' }]
            ]
          : [
              ['rect', { x: '4', y: '11', width: '16', height: '10', rx: '2' }],
              ['path', { d: 'M8 11V7a4 4 0 0 1 7.7-1.4' }]
            ],
        12
      )
    );
    lockLabel.textContent = isLocked ? t('webclip.clicksOff') : t('webclip.clicksOn');

    externalBtn.disabled = !hasUrl;
    if (document.activeElement !== drawerUrlInput) {
      drawerUrlInput.value = widget.data.url || '';
    }
  };

  const syncReplayState = () => {
    const hasClip = Boolean(
      (typeof widget.data.selector === 'string' && widget.data.selector.trim()) ||
        (Array.isArray(widget.data.actions) && widget.data.actions.length > 0) ||
        Boolean(widget.data.clipProfile)
    );
    const rs = webPanelReplayMap.get(widget.id);
    const phase = rs?.phase || 'idle';
    const isFailed = hasClip && phase === 'failed';
    const isPaused = hasClip && (Boolean(rs?.clipPaused) || phase === 'pausedManual');
    const logOpen = webClipLogOpenSet.has(widget.id);
    const shouldShowBar = isFailed || isPaused || (hasClip && logOpen);
    const wasHidden = sectorBar.hidden;
    sectorBar.hidden = !shouldShowBar;

    if (shouldShowBar) {
      sectorBar.classList.toggle('is-failed', isFailed);
      sectorBar.classList.toggle('is-paused', isPaused);
      if (isFailed) {
        const errTail = rs?.lastError ? ` — ${rs.lastError}` : '';
        sectorMsg.textContent = `${t('webclip.sectorFailed')}${errTail}`;
      } else if (isPaused) {
        sectorMsg.textContent = t('webclip.sectorPausedHint');
      } else {
        sectorMsg.textContent = t('webclip.sectorLog');
      }
      sectorRetry.btn.hidden = !hasClip;
      sectorOpenPage.btn.hidden = !hasClip || isPaused;
      sectorPinNow.btn.hidden = !isPaused;
      sectorRerecord.btn.hidden = !hasClip;
      sectorLogToggle.btn.classList.toggle('is-active', logOpen);
      sectorLogList.hidden = !logOpen;
      if (logOpen) {
        sectorLogList.replaceChildren();
        const trace = Array.isArray(rs?.trace) ? rs.trace : [];
        if (trace.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'web-sector-log-empty';
          empty.textContent = t('webclip.sectorLogEmpty');
          sectorLogList.appendChild(empty);
        } else {
          for (const item of trace) {
            const row = document.createElement('div');
            row.className = 'web-sector-log-item';
            const tag = document.createElement('span');
            tag.className = `web-sector-tag is-${item.status || 'ok'}`;
            tag.textContent = String(item.status || 'ok').toUpperCase();
            const txt = document.createElement('span');
            txt.textContent = `#${item.step} ${item.detail || ''}`;
            row.append(tag, txt);
            sectorLogList.appendChild(row);
          }
        }
      }
    }

    syncToolStates();
    if (wasHidden !== sectorBar.hidden || logOpen) {
      scheduleWebPanelsSync();
    }
  };

  const updatePlaceholder = () => {
    const hasUrl = Boolean(widget.data.url);
    const showSetup = !hasUrl || webClipAddingTabSet.has(widget.id);
    setupEl.hidden = !showSetup;
    cancelEditBtn.hidden = !hasUrl || !webClipAddingTabSet.has(widget.id);
    syncToolStates();
    syncLoadState();
  };

  const openAddTabOverlay = () => {
    if (widget.data.tabs.length >= WEBCLIP_MAX_TABS) return;
    urlInput.value = '';
    titleInput.value = '';
    urlInput.classList.remove('is-invalid');
    webClipAddingTabSet.add(widget.id);
    webClipEditingSet.add(widget.id);
    updatePlaceholder();
    scheduleWebPanelsSync();
    requestAnimationFrame(() => urlInput.focus());
  };

  const closeAddTabOverlay = () => {
    webClipAddingTabSet.delete(widget.id);
    webClipEditingSet.delete(widget.id);
    updatePlaceholder();
    scheduleWebPanelsSync();
  };

  const toggleSettingsDrawer = () => {
    if (webClipSettingsOpenSet.has(widget.id)) {
      webClipSettingsOpenSet.delete(widget.id);
      settingsDrawer.hidden = true;
    } else {
      webClipSettingsOpenSet.add(widget.id);
      settingsDrawer.hidden = false;
      drawerUrlInput.value = widget.data.url || '';
      drawerUrlInput.classList.remove('is-invalid');
    }
    syncToolStates();
    scheduleWebPanelsSync();
  };

  const renderTabs = () => {
    tabsStrip.replaceChildren();
    let activeTabEl = null;
    for (const tab of widget.data.tabs) {
      const pill = document.createElement('div');
      const isActive = tab.id === widget.data.activeTabId;
      pill.className = `webclip-tab${isActive ? ' is-active' : ''}`;
      pill.title = tab.url;

      const label = document.createElement('button');
      label.type = 'button';
      label.className = 'webclip-tab-label';
      label.textContent = tab.title || deriveWebTabTitle(tab.url);
      label.addEventListener('click', () => {
        if (widget.data.activeTabId === tab.id && !webClipAddingTabSet.has(widget.id)) return;
        widget.data.activeTabId = tab.id;
        syncActiveWebTabMirror(widget);
        webClipAddingTabSet.delete(widget.id);
        webClipEditingSet.delete(widget.id);
        webPanelSleepingSet.delete(widget.id);
        webPanelStatusMap.delete(widget.id);
        state.changeDotMap?.get(widget.id)?.classList.toggle('is-active', Boolean(widget.data.hasChanges));
        lastRefreshAt.set(widget.id, Date.now());
        drawerUrlInput.value = widget.data.url || '';
        saveWidgets(state.spaceId, state.widgets);
        renderTabs();
        updatePlaceholder();
        scheduleWebPanelsSync();
      });

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'webclip-tab-close';
      closeBtn.textContent = '×';
      closeBtn.title = t('webclip.removeTabTitle');
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = widget.data.tabs.findIndex((x) => x.id === tab.id);
        if (idx === -1) return;
        widget.data.tabs.splice(idx, 1);
        if (widget.data.activeTabId === tab.id) {
          const fallback = widget.data.tabs[Math.min(idx, widget.data.tabs.length - 1)] || null;
          widget.data.activeTabId = fallback ? fallback.id : '';
        }
        syncActiveWebTabMirror(widget);
        webPanelStatusMap.delete(widget.id);
        if (widget.data.tabs.length === 0) {
          webClipAddingTabSet.delete(widget.id);
          webClipEditingSet.delete(widget.id);
          urlInput.value = '';
          titleInput.value = '';
          drawerUrlInput.value = '';
        }
        state.changeDotMap?.get(widget.id)?.classList.toggle('is-active', Boolean(widget.data.hasChanges));
        saveWidgets(state.spaceId, state.widgets);
        renderTabs();
        updatePlaceholder();
        scheduleWebPanelsSync();
      });

      pill.append(label, closeBtn);
      tabsStrip.appendChild(pill);
      if (isActive) activeTabEl = pill;
    }

    if (activeTabEl && typeof activeTabEl.scrollIntoView === 'function') {
      requestAnimationFrame(() => {
        activeTabEl.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
      });
    }
    syncToolStates();
  };

  const commitTabUrl = (rawUrl, rawTitle = '', { forceAdd = false, inputEl = urlInput } = {}) => {
    const normalized = normalizeHttpUrl(rawUrl);
    if (!normalized) {
      inputEl.classList.add('is-invalid');
      inputEl.focus();
      return;
    }
    inputEl.classList.remove('is-invalid');

    const title = deriveWebTabTitle(normalized, rawTitle);
    const isAdding =
      forceAdd || webClipAddingTabSet.has(widget.id) || widget.data.tabs.length === 0;

    if (isAdding && widget.data.tabs.length < WEBCLIP_MAX_TABS) {
      const usedIds = new Set(widget.data.tabs.map((x) => x.id));
      const newTab = {
        id: generateId(usedIds),
        title,
        url: normalized,
        selector: '',
        actions: [],
        lastHash: '',
        hasChanges: false,
        siteTheme: 'auto'
      };
      widget.data.tabs.push(newTab);
      widget.data.activeTabId = newTab.id;
    } else {
      const activeTab = getActiveWebTab(widget.data);
      if (activeTab) {
        const urlChanged = activeTab.url !== normalized;
        activeTab.url = normalized;
        if (rawTitle) activeTab.title = title;
        else if (urlChanged) activeTab.title = deriveWebTabTitle(normalized);
        if (urlChanged) {
          activeTab.selector = '';
          activeTab.actions = [];
          activeTab.clipProfile = null;
          activeTab.lastHash = '';
          activeTab.hasChanges = false;
        }
      }
    }

    syncActiveWebTabMirror(widget);
    webPanelStatusMap.delete(widget.id);
    webPanelReplayMap.delete(widget.id);
    webClipLogOpenSet.delete(widget.id);
    state.changeDotMap?.get(widget.id)?.classList.toggle('is-active', Boolean(widget.data.hasChanges));
    lastRefreshAt.set(widget.id, Date.now());
    drawerUrlInput.value = normalized;
    webClipAddingTabSet.delete(widget.id);
    webClipEditingSet.delete(widget.id);
    webPanelSleepingSet.delete(widget.id);
    panelCache.delete(getWebPanelId(widget.id));
    saveWidgets(state.spaceId, state.widgets);
    renderTabs();
    updatePlaceholder();
    syncReplayState();
    scheduleWebPanelsSync();
  };

  const retryLoad = () => {
    const panelId = getWebPanelId(widget.id);
    webPanelStatusMap.set(widget.id, { status: 'loading', error: '' });
    panelCache.delete(panelId);
    panelContentSigMap.delete(panelId);
    updatePlaceholder();
    syncAllWebPanels();
  };

  const syncTexts = () => {
    setupTitle.textContent = t('webclip.setupTitle');
    setupDesc.textContent = t('webclip.setupDesc');
    urlInput.placeholder = t('webclip.urlPlaceholder');
    urlInput.title = t('webclip.urlTitle');
    drawerUrlInput.placeholder = t('webclip.urlPlaceholder');
    drawerUrlInput.title = t('webclip.urlTitle');
    drawerApplyBtn.textContent = t('webclip.applyUrlBtn');
    titleInput.placeholder = t('webclip.titleOptionalPlaceholder');
    openBtn.textContent = t('webclip.openBtn');
    cancelEditBtn.textContent = t('common.cancel');
    pickLabel.textContent = t('webclip.pickBlockTitle');
    resetClipBtn.textContent = t('webclip.resetClipBtn');
    resetClipBtn.title = t('webclip.resetClipTitle');
    sectorRetry.labelEl.textContent = t('webclip.sectorRetry');
    sectorOpenPage.labelEl.textContent = t('webclip.sectorOpenPage');
    sectorPinNow.labelEl.textContent = t('webclip.sectorPinNow');
    sectorRerecord.labelEl.textContent = t('webclip.sectorRerecord');
    sectorLogToggle.labelEl.textContent = t('webclip.sectorLog');
    errorTitle.textContent = t('webclip.loadErrorTitle');
    errorRetryBtn.textContent = t('webclip.retryBtn');
    errorOpenExtBtn.textContent = t('webclip.openInBrowserBtn');
    sleepBtn.title = t('webclip.sleepTitle');
    sleepBtn.setAttribute('aria-label', t('webclip.sleepTitle'));
    sleepTitleEl.textContent = t('webclip.sleepPlaceholderTitle');
    sleepDescEl.textContent = t('webclip.sleepPlaceholderDesc');
    sleepWakeBtn.textContent = t('webclip.wakeBtn');
    reloadBtn.title = t('webclip.reloadBlockTitle');
    reloadBtn.setAttribute('aria-label', t('webclip.reloadBlockTitle'));
    settingsBtn.title = t('webclip.settingsTitle');
    settingsBtn.setAttribute('aria-label', t('webclip.settingsTitle'));
    zoomOutBtn.title = t('webclip.zoomOutTitle');
    zoomValBtn.title = t('webclip.zoomResetTitle');
    zoomInBtn.title = t('webclip.zoomInTitle');
    intervalSelect.title = t('webclip.autoRefreshTitle');
    Array.from(intervalSelect.options).forEach((opt) => {
      const def = REFRESH_INTERVAL_OPTIONS.find((o) => String(o.value) === opt.value);
      if (def) opt.textContent = t(def.labelKey);
    });
    const themeLabelMap = {
      auto: 'webclip.themeAuto',
      dark: 'webclip.themeDark',
      light: 'webclip.themeLight'
    };
    for (const { mode, btn } of themeBtns) {
      btn.textContent = t(themeLabelMap[mode]);
      btn.title = `${t('webclip.themeLabel')}: ${t(themeLabelMap[mode])}`;
    }
    externalBtn.title = t('webclip.openExternalTitle');
    externalBtn.setAttribute('aria-label', t('webclip.openExternalTitle'));
    occludedBtn.textContent = t('workspace.occludedOverlay');
    for (const { chip, preset } of presetBtns) {
      if (preset.labelKey) chip.textContent = t(preset.labelKey);
    }
    renderTabs();
    updatePlaceholder();
  };

  addTabBtn.addEventListener('click', () => {
    if (webClipAddingTabSet.has(widget.id)) {
      closeAddTabOverlay();
    } else {
      openAddTabOverlay();
    }
  });
  settingsBtn.addEventListener('click', toggleSettingsDrawer);

  setupForm.addEventListener('submit', (e) => {
    e.preventDefault();
    commitTabUrl(urlInput.value, titleInput.value, { forceAdd: true, inputEl: urlInput });
  });
  urlInput.addEventListener('input', () => urlInput.classList.remove('is-invalid'));
  cancelEditBtn.addEventListener('click', closeAddTabOverlay);

  drawerUrlForm.addEventListener('submit', (e) => {
    e.preventDefault();
    commitTabUrl(drawerUrlInput.value, '', { forceAdd: false, inputEl: drawerUrlInput });
  });
  drawerUrlInput.addEventListener('input', () => drawerUrlInput.classList.remove('is-invalid'));

  const wakeWebClip = () => {
    if (!webPanelSleepingSet.has(widget.id)) return;
    webPanelSleepingSet.delete(widget.id);
    webPanelHiddenSinceMap.delete(widget.id);
    updatePlaceholder();
    scheduleWebPanelsSync();
  };

  sleepBtn.addEventListener('click', () => {
    if (!widget.data.url) return;
    if (webPanelSleepingSet.has(widget.id)) {
      wakeWebClip();
      return;
    }
    webPanelSleepingSet.add(widget.id);
    webPanelHiddenSinceMap.delete(widget.id);
    removeWebPanel(widget.id);
    updatePlaceholder();
  });

  sleepWakeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    wakeWebClip();
  });

  sleepEl.addEventListener('click', () => {
    wakeWebClip();
  });

  reloadBtn.addEventListener('click', () => {
    clearWebClipChanges(widget, state);
    lastRefreshAt.set(widget.id, Date.now());
    if (webPanelSleepingSet.has(widget.id)) {
      wakeWebClip();
      return;
    }
    const panelId = getWebPanelId(widget.id);
    if (!createdPanels.has(panelId)) {
      retryLoad();
      return;
    }
    setWebPanelLoadState(widget.id, { status: 'loading', error: '' });
    const invoke = window.__TAURI__?.core?.invoke;
    if (typeof invoke !== 'function') return;
    panelIpcChain = panelIpcChain
      .then(() => invoke('reload_web_panel', { id: panelId }))
      .then((reloaded) => {
        if (reloaded === false) {
          retryLoad();
        }
      })
      .catch((err) => {
        setWebPanelLoadState(widget.id, {
          status: 'error',
          error: typeof err === 'string' ? err : err?.message || String(err || '')
        });
        scheduleWebPanelsSync();
      });
  });

  zoomOutBtn.addEventListener('click', () => {
    const idx = WEBCLIP_ZOOM_LEVELS.indexOf(normalizeWebZoom(widget.data.zoom));
    if (idx > 0) applyZoom(WEBCLIP_ZOOM_LEVELS[idx - 1]);
  });
  zoomValBtn.addEventListener('click', () => applyZoom(1));
  zoomInBtn.addEventListener('click', () => {
    const idx = WEBCLIP_ZOOM_LEVELS.indexOf(normalizeWebZoom(widget.data.zoom));
    if (idx < WEBCLIP_ZOOM_LEVELS.length - 1) applyZoom(WEBCLIP_ZOOM_LEVELS[idx + 1]);
  });

  intervalSelect.addEventListener('change', () => {
    widget.data.refreshMin = normalizeRefreshInterval(intervalSelect.value);
    lastRefreshAt.set(widget.id, Date.now());
    syncToolStates();
    saveWidgets(state.spaceId, state.widgets);
    syncAutoRefreshLoop();
  });

  externalBtn.addEventListener('click', () => openInExternalBrowser(widget.data.url));
  errorOpenExtBtn.addEventListener('click', () => openInExternalBrowser(widget.data.url));
  errorRetryBtn.addEventListener('click', retryLoad);

  const launchClipperPicker = () => {
    const startCandidate = widget.data.clipProfile?.startUrl || drawerUrlInput.value || widget.data.url;
    const normalized = normalizeHttpUrl(startCandidate);
    if (!normalized) {
      drawerUrlInput.classList.add('is-invalid');
      drawerUrlInput.focus();
      return;
    }
    const displayUrl = normalizeHttpUrl(drawerUrlInput.value || widget.data.url) || normalized;
    drawerUrlInput.value = displayUrl;
    const activeTab = getActiveWebTab(widget.data);
    if (activeTab && !activeTab.url) activeTab.url = displayUrl;
    if (!widget.data.url) widget.data.url = displayUrl;
    saveWidgets(state.spaceId, state.widgets);
    queuePanelInvoke('open_clipper_picker', { widgetId: widget.id, url: normalized });
  };

  pickBtn.addEventListener('click', launchClipperPicker);
  sectorRerecord.btn.addEventListener('click', launchClipperPicker);

  sectorRetry.btn.addEventListener('click', () => {
    webClipLogOpenSet.delete(widget.id);
    const panelId = getWebPanelId(widget.id);
    queuePanelInvoke('replay_web_panel_sector', { id: panelId });
  });

  const pauseClipManual = () => {
    const panelId = getWebPanelId(widget.id);
    queuePanelInvoke('set_web_panel_clip_paused', { id: panelId, paused: true });
  };

  const pinClipNow = () => {
    const panelId = getWebPanelId(widget.id);
    queuePanelInvoke('pin_web_panel_sector_now', { id: panelId });
  };

  sectorOpenPage.btn.addEventListener('click', pauseClipManual);
  sectorPinNow.btn.addEventListener('click', pinClipNow);
  toggleClipPauseBtn.addEventListener('click', () => {
    const rs = webPanelReplayMap.get(widget.id);
    const isPaused = Boolean(rs?.clipPaused || rs?.phase === 'pausedManual');
    if (isPaused) pinClipNow();
    else pauseClipManual();
  });

  sectorLogToggle.btn.addEventListener('click', () => {
    if (webClipLogOpenSet.has(widget.id)) webClipLogOpenSet.delete(widget.id);
    else webClipLogOpenSet.add(widget.id);
    syncReplayState();
  });

  resetClipBtn.addEventListener('click', () => {
    const activeTab = getActiveWebTab(widget.data);
    if (activeTab) {
      activeTab.selector = '';
      activeTab.actions = [];
      activeTab.clipProfile = null;
      activeTab.lastHash = '';
      activeTab.hasChanges = false;
    }
    widget.data.selector = '';
    widget.data.actions = [];
    widget.data.clipProfile = null;
    widget.data.lastHash = '';
    widget.data.hasChanges = false;
    webPanelReplayMap.delete(widget.id);
    webClipLogOpenSet.delete(widget.id);
    state.changeDotMap?.get(widget.id)?.classList.remove('is-active');
    panelCache.delete(getWebPanelId(widget.id));
    saveWidgets(state.spaceId, state.widgets);
    syncToolStates();
    syncReplayState();
    scheduleWebPanelsSync();
  });

  lockBtn.addEventListener('click', () => {
    const nextLocked = !widget.data.locked;
    widget.data.locked = nextLocked;
    syncToolStates();
    saveWidgets(state.spaceId, state.widgets);
    const panelId = getWebPanelId(widget.id);
    const cached = panelCache.get(panelId);
    if (cached) cached.locked = nextLocked;
    if (createdPanels.has(panelId)) {
      queuePanelInvoke('set_web_panel_locked', { id: panelId, locked: nextLocked });
    }
  });

  state.langSyncMap?.set(widget.id, syncTexts);
  state.webClipUiMap.set(widget.id, {
    urlInput: drawerUrlInput,
    updatePlaceholder,
    renderTabs,
    syncLoadState,
    syncReplayState,
    syncFromClip: (nextUrl) => {
      drawerUrlInput.value = nextUrl;
      drawerUrlInput.classList.remove('is-invalid');
      urlInput.value = nextUrl;
      urlInput.classList.remove('is-invalid');
      webClipAddingTabSet.delete(widget.id);
      webClipEditingSet.delete(widget.id);
      webPanelStatusMap.delete(widget.id);
      webClipLogOpenSet.delete(widget.id);
      renderTabs();
      updatePlaceholder();
      syncReplayState();
    }
  });
  if (!lastRefreshAt.has(widget.id)) {
    lastRefreshAt.set(widget.id, Date.now());
  }

  syncTexts();
  syncReplayState();
  bodyEl.append(toolbar, settingsDrawer, sectorBar, viewportShell);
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
  iconEl.replaceChildren(createWidgetIconSvg(widget.type, 13));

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
  renameBtn.replaceChildren(createChromeIconSvg('rename', 12));

  const minBtn = document.createElement('button');
  minBtn.type = 'button';
  minBtn.className = 'widget-ctrl-btn ctrl-min';
  minBtn.title = t('workspace.minimizeTitle');
  minBtn.setAttribute('aria-label', t('workspace.minimizeTitle'));
  minBtn.replaceChildren(createChromeIconSvg('minimize', 13));

  const maxBtn = document.createElement('button');
  maxBtn.type = 'button';
  maxBtn.className = 'widget-ctrl-btn ctrl-max';
  const syncMaxBtnUi = () => {
    maxBtn.replaceChildren(createChromeIconSvg(widget.maximized ? 'restore' : 'maximize', 11.5));
    maxBtn.title = widget.maximized ? t('workspace.restoreTitle') : t('workspace.maximizeTitle');
    maxBtn.setAttribute('aria-label', maxBtn.title);
  };
  syncMaxBtnUi();

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'widget-ctrl-btn ctrl-close';
  closeBtn.title = t('common.close');
  closeBtn.setAttribute('aria-label', t('common.close'));
  closeBtn.replaceChildren(createChromeIconSvg('close', 13));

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
    spaceId: state.spaceId,
    save: () => saveWidgets(state.spaceId, state.widgets),
    generateId,
    openModule: (type) => focusOrOpenSpaceWidget(state.spaceId, type),
    toggleChecklistTask: (targetSpaceId, targetWidgetId, itemId) =>
      toggleChecklistItemAcrossSpaces(targetSpaceId, targetWidgetId, itemId),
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
  } else if (widget.type === 'games') {
    bodyEl.classList.add('widget-body-games');
    mountGamesModule(bodyEl);
  } else if (isLazyWidgetType(widget.type)) {
    mountLazyWidget(widget.type, bodyEl, widget, state, extraHelpers);
  } else {
    renderAiBody(bodyEl, widget, state);
  }

  cardEl.append(headerEl, bodyEl);
  cardEl.addEventListener('transitionend', () => scheduleWebPanelsSync());
  cardEl.addEventListener('animationend', () => scheduleWebPanelsSync());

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

export function focusOrOpenSpaceWidget(spaceId, type) {
  const state = spaces.get(spaceId);
  if (!state) return null;
  const existing = state.widgets.find((w) => w.type === type);
  if (existing) {
    activateSpaceWindow(spaceId, existing.id);
    return existing;
  }
  return addWidget(spaceId, type);
}

export function toggleChecklistItemAcrossSpaces(targetSpaceId, targetWidgetId, itemId) {
  const state = spaces.get(targetSpaceId);
  if (state) {
    const w = state.widgets.find((item) => item.id === targetWidgetId && item.type === 'checklist');
    if (w && Array.isArray(w.data?.items)) {
      const task = w.data.items.find((it) => it.id === itemId);
      if (!task) return false;
      task.done = !task.done;
      task.updatedAt = Date.now();
      saveWidgets(targetSpaceId, state.widgets);
      state.checklistSyncMap?.get(targetWidgetId)?.();
      return true;
    }
  }
  // Fallback when target space is not mounted in memory.
  const key = STORAGE_PREFIX + targetSpaceId;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return false;
    const widgets = JSON.parse(raw);
    if (!Array.isArray(widgets)) return false;
    const w = widgets.find((item) => item && item.id === targetWidgetId && item.type === 'checklist');
    const task = w?.data?.items?.find((it) => it && it.id === itemId);
    if (!task) return false;
    task.done = !task.done;
    task.updatedAt = Date.now();
    localStorage.setItem(key, JSON.stringify(widgets));
    return true;
  } catch {
    return false;
  }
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

  const removedWidget = state.widgets.find((w) => w.id === widgetId);
  const removedMediaIds =
    removedWidget?.type === 'note' && Array.isArray(removedWidget.data?.tabs)
      ? removedWidget.data.tabs.flatMap((tab) => extractMediaIdsFromHtml(tab.content))
      : [];
  if (removedWidget?.type === 'checklist') {
    if (isChecklistDrawerOpenForWidget(widgetId)) closeChecklistItemDrawer({ immediate: true });
    if (Array.isArray(removedWidget.data?.items)) {
      removedMediaIds.push(...removedWidget.data.items.flatMap((it) => extractMediaIdsFromHtml(it.noteHtml)));
    }
  }
  if (removedWidget?.type === 'note') {
    closePinnedNotesForTabs(widgetId, removedWidget.data?.tabs || []);
  }
  if (removedWidget?.type === 'games' && cardEl) {
    detachGamesModuleFrom(cardEl.querySelector('.widget-body'));
  }
  state.noteCleanupMap?.get(widgetId)?.();
  state.widgets = state.widgets.filter((w) => w.id !== widgetId);
  if (removedMediaIds.length > 0) deleteOrphanedNoteMedia(removedMediaIds);
  state.cardMap.delete(widgetId);
  state.webHostMap?.delete(widgetId);
  state.changeDotMap?.delete(widgetId);
  state.webClipUiMap?.delete(widgetId);
  state.checklistAppendMap?.delete(widgetId);
  state.noteAppendMap?.delete(widgetId);
  state.noteSelectTabMap?.delete(widgetId);
  state.noteCreateTabMap?.delete(widgetId);
  state.notePinUiSyncMap?.delete(widgetId);
  state.noteRemoteApplyMap?.delete(widgetId);
  state.noteFlushMap?.delete(widgetId);
  state.noteCleanupMap?.delete(widgetId);
  state.occludedMap?.delete(widgetId);
  state.maxBtnSyncMap?.delete(widgetId);
  state.langSyncMap?.delete(widgetId);
  state.checklistSyncMap?.delete(widgetId);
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

export function initWorkspaceGrid(spaceId, options = {}) {
  const container = document.getElementById(`grid-${spaceId}`);
  if (!container) return;

  container.classList.remove('empty-grid', 'games-pure-host');
  container.classList.add('modular-workspace');

  const existingState = spaces.get(spaceId);
  if (existingState && existingState.container === container) {
    applyAllPositions(existingState);
    renderMinimizedDock(existingState);
    syncEmptyHint(existingState);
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
  attachHorizontalScroll(minimizedDock);

  container.append(grid, minimizedDock);

  const widgets = loadAndMigrateWidgets(
    spaceId,
    grid,
    options?.initialWidgets ?? null,
    Boolean(options?.airyStarter),
  );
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
    noteSelectTabMap: new Map(),
    noteCreateTabMap: new Map(),
    notePinUiSyncMap: new Map(),
    noteRemoteApplyMap: new Map(),
    noteFlushMap: new Map(),
    noteCleanupMap: new Map(),
    occludedMap: new Map(),
    maxBtnSyncMap: new Map(),
    langSyncMap: new Map(),
    checklistSyncMap: new Map(),
    resizeObserver: null
  };
  state.focusedId = pickTopVisibleWidgetId(state);
  spaces.set(spaceId, state);

  bindClipperEvents();
  syncAutoRefreshLoop();

  if (typeof ResizeObserver === 'function') {
    state.resizeObserver = new ResizeObserver(() => {
      scheduleWebPanelsSync();
    });
    state.resizeObserver.observe(grid);
  }
  grid.addEventListener('scroll', () => scheduleWebPanelsSync(), { capture: true, passive: true });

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

export function disposeSpaceGrid(spaceId) {
  const state = spaceId ? spaces.get(spaceId) : null;
  if (!state) return;
  for (const widget of state.widgets) {
    if (widget.type === 'games') {
      const cardEl = state.cardMap.get(widget.id);
      if (cardEl) detachGamesModuleFrom(cardEl.querySelector('.widget-body'));
    }
    state.noteCleanupMap?.get(widget.id)?.();
    cleanupWidgetResources(widget.id);
    cleanupLazyWidget(widget.id, widget.type);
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
  scheduleWebPanelsSync();
}

export function getSpaceWidgetTypes(spaceId) {
  const state = spaceId ? spaces.get(spaceId) : null;
  if (state) {
    const out = [];
    const seen = new Set();
    for (const w of state.widgets) {
      if (w?.type && !seen.has(w.type)) {
        seen.add(w.type);
        out.push(w.type);
      }
    }
    return out;
  }
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + spaceId);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out = [];
    const seen = new Set();
    for (const w of parsed) {
      if (w?.type && !seen.has(w.type)) {
        seen.add(w.type);
        out.push(w.type);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function syncSpaceWidgets(spaceId, orderedTypes) {
  const state = spaces.get(spaceId);
  if (!state) return;
  const cleanTypes = [];
  const targetSet = new Set();
  for (const raw of Array.isArray(orderedTypes) ? orderedTypes : []) {
    if (typeof raw === 'string' && WIDGET_META[raw] && !targetSet.has(raw)) {
      targetSet.add(raw);
      cleanTypes.push(raw);
    }
  }

  const prevTypesOrder = getSpaceWidgetTypes(spaceId);

  // 1) Remove widgets whose type was turned off
  const toRemoveIds = state.widgets
    .filter((w) => !targetSet.has(w.type))
    .map((w) => w.id);
  for (const wid of toRemoveIds) {
    closeSpaceWindow(spaceId, wid);
  }

  // 2) Add newly enabled widget types without touching existing mounted cards
  const existingTypes = new Set(state.widgets.map((w) => w.type));
  let addedAny = false;
  for (const tp of cleanTypes) {
    if (!existingTypes.has(tp)) {
      addWidget(spaceId, tp);
      existingTypes.add(tp);
      addedAny = true;
    }
  }

  // 3) Reorder widgets array to match cleanTypes order, moving existing DOM cards without remounting
  const typeRank = new Map(cleanTypes.map((tp, idx) => [tp, idx]));
  state.widgets.sort((a, b) => {
    const ra = typeRank.has(a.type) ? typeRank.get(a.type) : 999;
    const rb = typeRank.has(b.type) ? typeRank.get(b.type) : 999;
    return ra - rb;
  });

  const nextTypesOrder = getSpaceWidgetTypes(spaceId);
  const commonPrev = prevTypesOrder.filter((tp) => targetSet.has(tp));
  const commonNext = nextTypesOrder.filter((tp) => prevTypesOrder.includes(tp));
  const orderChanged =
    addedAny ||
    toRemoveIds.length > 0 ||
    commonPrev.length !== commonNext.length ||
    commonPrev.some((tp, i) => tp !== commonNext[i]);

  if (orderChanged && state.widgets.length > 0) {
    const visible = state.widgets.filter((w) => !w.minimized && !w.maximized);
    if (visible.length >= 1) {
      const canvasW = Math.max(920, state.grid?.clientWidth || window.innerWidth - 48);
      const canvasH = Math.max(520, state.grid?.clientHeight || window.innerHeight - 164);
      const padX = 18;
      const padY = 16;
      const gap = 16;
      const cols = visible.length === 1 ? 1 : visible.length <= 4 ? 2 : 3;
      const rows = Math.ceil(visible.length / cols);
      const cellW = Math.max(DEFAULT_MIN_W, Math.floor((canvasW - padX * 2 - gap * (cols - 1)) / cols));
      const cellH = Math.max(240, Math.floor((canvasH - padY * 2 - gap * (rows - 1)) / Math.min(rows, 2)));

      visible.forEach((w, idx) => {
        const meta = WIDGET_META[w.type] || WIDGET_META.note;
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        w.snapped = null;
        w.x = padX + col * (cellW + gap);
        w.y = padY + row * (cellH + gap);
        w.width = Math.max(meta.minW, visible.length === 1 ? Math.max(meta.width, Math.round(canvasW * 0.72)) : cellW);
        w.height = Math.max(meta.minH, visible.length === 1 ? Math.max(meta.height, Math.round(canvasH * 0.8)) : cellH);
        w.zIndex = idx + 1;
      });
      state.topZ = Math.max(state.topZ, visible.length);
    }
    for (const w of state.widgets) {
      const cardEl = state.cardMap.get(w.id);
      if (cardEl && cardEl.parentElement === state.grid) {
        state.grid.appendChild(cardEl);
      }
    }
    applyAllPositions(state);
  }

  renderMinimizedDock(state);
  syncEmptyHint(state);
  saveWidgets(spaceId, state.widgets);
  scheduleWebPanelsSync();
  dispatchLayoutEvent('slate:layout-changed', { spaceId });
  dispatchLayoutEvent('slate:windows-updated', { spaceId });
}

export function initAllWorkspaces(spaceIds = ['study', 'work']) {
  for (const id of spaceIds) {
    initWorkspaceGrid(id);
  }
}

function bindClipperEvents() {
  if (clipperEventsBound) return;
  const listen = window.__TAURI__?.event?.listen;
  if (typeof listen !== 'function') return;
  clipperEventsBound = true;
  bindPinnedNoteEvents();

  listen('slate:clipper-selected', (event) => {
    const payload = event?.payload;
    if (!payload || !payload.widgetId || !payload.selector) return;

    const found = findWidgetById(payload.widgetId);
    if (!found || found.widget.type !== 'webclip') return;

    const { state, widget } = found;
    const nextUrl = normalizeHttpUrl(payload.targetUrl || payload.url) || widget.data.url;
    const startUrl = normalizeHttpUrl(payload.startUrl) || nextUrl;
    const actions = Array.isArray(payload.actions) ? payload.actions.slice(0, 20) : [];
    const targetLocators = payload.targetLocators && typeof payload.targetLocators === 'object'
      ? payload.targetLocators
      : { css: String(payload.selector).trim() };
    const clipProfile = {
      startUrl,
      targetUrl: nextUrl,
      targetLocators,
      actions
    };
    widget.data.url = nextUrl;
    widget.data.selector = String(payload.selector).trim();
    widget.data.actions = actions;
    widget.data.clipProfile = clipProfile;
    widget.data.lastHash = '';
    widget.data.hasChanges = false;
    const activeTab = getActiveWebTab(widget.data);
    if (activeTab) {
      activeTab.url = nextUrl;
      activeTab.selector = widget.data.selector;
      activeTab.actions = actions;
      activeTab.clipProfile = clipProfile;
      activeTab.lastHash = '';
      activeTab.hasChanges = false;
    }
    webPanelReplayMap.delete(widget.id);

    state.changeDotMap?.get(widget.id)?.classList.remove('is-active');
    const ui = state.webClipUiMap?.get(widget.id);
    if (ui) {
      if (typeof ui.syncFromClip === 'function') {
        ui.syncFromClip(nextUrl);
      } else {
        ui.urlInput.value = nextUrl;
        ui.urlInput.classList.remove('is-invalid');
        ui.updatePlaceholder();
      }
    }

    lastRefreshAt.set(widget.id, Date.now());
    panelCache.delete(getWebPanelId(widget.id));
    saveWidgets(state.spaceId, state.widgets);
    scheduleWebPanelsSync();
  });

  listen('slate:webpanel-status', (event) => {
    const payload = event?.payload;
    if (!payload || !payload.panelId || !String(payload.panelId).startsWith(WEBPANEL_PREFIX)) return;
    const widgetId = String(payload.panelId).slice(WEBPANEL_PREFIX.length);
    if (payload.status === 'loading') {
      setWebPanelLoadState(widgetId, { status: 'loading', error: '' });
    } else if (payload.status === 'loaded') {
      setWebPanelLoadState(widgetId, { status: 'loaded', error: '' });
    }
  });

  listen('slate:webpanel-replay-state', (event) => {
    const payload = event?.payload;
    if (!payload || !payload.panelId || !String(payload.panelId).startsWith(WEBPANEL_PREFIX)) return;
    const widgetId = String(payload.panelId).slice(WEBPANEL_PREFIX.length);
    webPanelReplayMap.set(widgetId, payload);
    const found = findWidgetById(widgetId);
    found?.state?.webClipUiMap?.get(widgetId)?.syncReplayState?.();
  });

  let lastMainWakeSyncAt = 0;
  const handleMainWindowWake = () => {
    const now = Date.now();
    if (now - lastMainWakeSyncAt < 150) return;
    lastMainWakeSyncAt = now;
    panelCache.clear();
    scheduleWebPanelsSync();
  };
  listen('slate://main-wake', handleMainWindowWake);
  listen('slate:main-restored', handleMainWindowWake);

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
      ensureNoteTabMigrated(tab);
      const line = `${stamp}${text}`;
      const liveAppend = state.noteAppendMap?.get(widget.id);
      if (liveAppend) {
        liveAppend(line);
      } else {
        tab.content = appendPlainTextToRichHtml(tab.content, line);
        tab.rich = true;
        saveWidgets(state.spaceId, state.widgets);
      }
    } else {
      const existingIds = new Set(widget.data.items.map((x) => x.id));
      const item = { id: generateId(existingIds), text, done: false };
      widget.data.items.push(item);
      state.checklistAppendMap?.get(widget.id)?.(item);
      saveWidgets(state.spaceId, state.widgets);
    }

    Promise.resolve(window.__slateFlushStorage?.()).finally(() => {
      window.__TAURI__?.core?.invoke?.('confirm_silent_dispatch')?.catch?.(() => {});
    });
  });
}

function hasActiveAutoRefresh() {
  for (const state of spaces.values()) {
    for (const widget of state.widgets) {
      if (widget.type === 'webclip' && Number(widget.data?.refreshMin || 0) > 0) {
        return true;
      }
    }
  }
  return false;
}

function stopAutoRefreshLoop() {
  if (autoRefreshTimerId !== null) {
    clearInterval(autoRefreshTimerId);
    autoRefreshTimerId = null;
  }
}

function syncAutoRefreshLoop() {
  if (
    document.hidden ||
    document.visibilityState !== 'visible' ||
    document.body.classList.contains('slate-sleeping') ||
    !hasActiveAutoRefresh()
  ) {
    stopAutoRefreshLoop();
    return;
  }
  if (autoRefreshTimerId !== null) return;
  autoRefreshTimerId = setInterval(() => {
    if (
      document.hidden ||
      document.visibilityState !== 'visible' ||
      document.body.classList.contains('slate-sleeping') ||
      isLayoutDragging
    ) {
      return;
    }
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
  const nextSpaceId = e.detail?.spaceId;
  const activeState = nextSpaceId ? spaces.get(nextSpaceId) : null;
  if (activeState) {
    const gamesWidget = activeState.widgets.find((w) => w.type === 'games');
    if (gamesWidget) {
      const cardEl = activeState.cardMap.get(gamesWidget.id);
      const bodyEl = cardEl?.querySelector('.widget-body');
      if (bodyEl) mountGamesModule(bodyEl);
    }
  }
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
  disposeSpaceGrid(spaceId);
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
    cleanupLazyWidget(widgetId);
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
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !document.body.classList.contains('slate-sleeping')) {
    scheduleWebPanelsSync();
    syncAutoRefreshLoop();
  } else if (document.visibilityState !== 'visible') {
    scheduleWebPanelsSync();
    syncAutoRefreshLoop();
  }
});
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
window.addEventListener('slate:auto-sleep-panels-changed', (e) => {
  autoSleepWebPanels = Boolean(e.detail?.enabled);
  syncWebPanelAutoSleepTimer();
});

window.addEventListener('slate:sleep-changed', (e) => {
  if (e.detail?.sleeping) {
    for (const spState of spaces.values()) {
      for (const flushFn of spState.noteFlushMap?.values() || []) flushFn();
    }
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
    stopAutoRefreshLoop();
    hideAllWebPanels();
  } else {
    if (workspaceResizeTimer !== null) {
      clearTimeout(workspaceResizeTimer);
      workspaceResizeTimer = null;
    }
    syncAutoRefreshLoop();
    applyRuntimeStageClamp();
  }
});
window.addEventListener('beforeunload', () => {
  for (const spState of spaces.values()) {
    for (const flushFn of spState.noteFlushMap?.values() || []) flushFn();
  }
});

function makeNotePinId(widgetId, tabId) {
  return `${widgetId}::${tabId}`;
}

function parseNotePinId(noteId) {
  const raw = String(noteId || '');
  const sep = raw.indexOf('::');
  if (sep < 0) return { widgetId: raw, tabId: '' };
  return { widgetId: raw.slice(0, sep), tabId: raw.slice(sep + 2) };
}

function refreshPinnedNoteButtons() {
  for (const spState of spaces.values()) {
    for (const syncFn of spState.notePinUiSyncMap?.values() || []) {
      syncFn();
    }
  }
}

function emitNoteSyncToPinned(noteId, tab, spaceId, widgetId, origin = 'main') {
  const emit = window.__TAURI__?.event?.emit;
  if (typeof emit !== 'function' || !pinnedNoteIds.has(noteId)) return;
  emit('slate:pinned-note-sync', {
    noteId,
    spaceId,
    widgetId,
    tabId: tab.id,
    title: tab.title,
    content: tab.content,
    origin,
  }).catch(() => {});
}

function closePinnedNotesForTabs(widgetId, tabs) {
  if (!Array.isArray(tabs) || tabs.length === 0) return;
  const emit = window.__TAURI__?.event?.emit;
  for (const tab of tabs) {
    if (!tab?.id) continue;
    const pinId = makeNotePinId(widgetId, tab.id);
    if (!pinnedNoteIds.has(pinId)) continue;
    if (typeof emit === 'function') {
      emit('slate:pinned-note-deleted', { noteId: pinId }).catch(() => {});
    }
    window.__TAURI__?.core?.invoke?.('notes_pin_close', { noteId: pinId })?.catch?.((err) => {
      console.error('Slate: notes_pin_close failed:', err);
    });
  }
}

function findNoteTabByPinId(noteId) {
  const { widgetId, tabId } = parseNotePinId(noteId);
  if (!widgetId) return null;
  for (const spState of spaces.values()) {
    const widget = spState.widgets.find((w) => w.id === widgetId && w.type === 'note');
    if (!widget || !Array.isArray(widget.data?.tabs)) continue;
    const tab = tabId ? widget.data.tabs.find((x) => x.id === tabId) : widget.data.tabs[0];
    if (tab) return { state: spState, widget, tab };
  }
  return null;
}

function bindPinnedNoteEvents() {
  if (pinnedNoteListenersBound) return;
  const listen = window.__TAURI__?.event?.listen;
  const emit = window.__TAURI__?.event?.emit;
  if (typeof listen !== 'function') return;
  pinnedNoteListenersBound = true;

  const invoke = window.__TAURI__?.core?.invoke;
  if (typeof invoke === 'function') {
    invoke('notes_pin_list')
      .then((list) => {
        pinnedNoteIds.clear();
        if (Array.isArray(list)) {
          for (const id of list) {
            if (typeof id === 'string' && id) pinnedNoteIds.add(id);
          }
        }
        refreshPinnedNoteButtons();
      })
      .catch(() => {});
  }

  listen('slate:pinned-notes-changed', (ev) => {
    pinnedNoteIds.clear();
    const list = ev?.payload?.noteIds;
    if (Array.isArray(list)) {
      for (const id of list) {
        if (typeof id === 'string' && id) pinnedNoteIds.add(id);
      }
    }
    refreshPinnedNoteButtons();
  });

  listen('slate:pinned-note-request', (ev) => {
    const noteId = ev?.payload?.noteId;
    if (!noteId || typeof emit !== 'function') return;
    const found = findNoteTabByPinId(noteId);
    if (!found) {
      emit('slate:pinned-note-deleted', { noteId }).catch(() => {});
      return;
    }
    ensureNoteTabMigrated(found.tab);
    emit('slate:pinned-note-sync', {
      noteId,
      spaceId: found.state.spaceId,
      widgetId: found.widget.id,
      tabId: found.tab.id,
      title: found.tab.title,
      content: found.tab.content,
      origin: 'main',
    }).catch(() => {});
  });

  listen('slate:pinned-note-update', (ev) => {
    const payload = ev?.payload;
    if (!payload?.noteId) return;
    const found = findNoteTabByPinId(payload.noteId);
    if (!found) {
      if (typeof emit === 'function') {
        emit('slate:pinned-note-deleted', { noteId: payload.noteId }).catch(() => {});
      }
      return;
    }
    const { state: spState, widget, tab } = found;
    let changed = false;
    if (typeof payload.title === 'string' && payload.title.trim() && payload.title.trim() !== tab.title) {
      tab.title = payload.title.trim();
      changed = true;
    }
    if (typeof payload.content === 'string' && payload.content !== tab.content) {
      tab.content = payload.content;
      tab.rich = true;
      changed = true;
    }
    if (changed) {
      spState.noteRemoteApplyMap?.get(widget.id)?.({
        tabId: tab.id,
        title: tab.title,
        content: tab.content,
      });
      saveWidgets(spState.spaceId, spState.widgets);
    }
  });
}

export function findSpaceWithWidget(type) {
  if (!type) return null;
  for (const [spaceId, spState] of spaces.entries()) {
    if (spaceId === 'games') continue;
    if (spState.widgets.some((w) => w.type === type)) return spaceId;
  }
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(STORAGE_PREFIX)) continue;
      const spaceId = key.slice(STORAGE_PREFIX.length);
      if (!spaceId || spaceId === 'games') continue;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.some((w) => w && w.type === type)) {
        return spaceId;
      }
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

export function getWidgetCardElement(spaceId, widgetId) {
  return spaces.get(spaceId)?.cardMap?.get(widgetId) || null;
}

export function selectNoteTab(spaceId, widgetId, tabId) {
  const fn = spaces.get(spaceId)?.noteSelectTabMap?.get(widgetId);
  if (typeof fn === 'function') fn(tabId);
}

function formatOcrNoteTitle(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `OCR \u00b7 ${p(now.getDate())}.${p(now.getMonth() + 1)} ${p(now.getHours())}:${p(now.getMinutes())}`;
}

export function moveWidgetToSpace(fromSpaceId, toSpaceId, widgetId) {
  if (!fromSpaceId || !toSpaceId || !widgetId) return null;
  if (fromSpaceId === toSpaceId) {
    activateSpaceWindow(toSpaceId, widgetId);
    return spaces.get(toSpaceId)?.widgets?.find((w) => w.id === widgetId) || null;
  }
  const fromState = spaces.get(fromSpaceId);
  const toState = spaces.get(toSpaceId);
  if (!fromState || !toState) return null;

  const widget = fromState.widgets.find((w) => w.id === widgetId);
  if (!widget) return null;

  if (widget.type === 'note') {
    fromState.noteFlushMap?.get(widgetId)?.();
  }
  if (widget.type === 'checklist' && isChecklistDrawerOpenForWidget(widgetId)) {
    closeChecklistItemDrawer({ immediate: true });
  }
  fromState.noteCleanupMap?.get(widgetId)?.();
  if (isLazyWidgetType(widget.type)) {
    cleanupLazyWidget(widgetId, widget.type);
  } else {
    cleanupWidgetResources(widgetId);
  }

  const oldCard = fromState.cardMap.get(widgetId);
  const oldWebHost = fromState.webHostMap?.get(widgetId);
  if (oldWebHost) fromState.resizeObserver?.unobserve(oldWebHost);
  oldCard?.remove();

  fromState.widgets = fromState.widgets.filter((w) => w.id !== widgetId);
  fromState.cardMap.delete(widgetId);
  fromState.webHostMap?.delete(widgetId);
  fromState.changeDotMap?.delete(widgetId);
  fromState.webClipUiMap?.delete(widgetId);
  fromState.checklistAppendMap?.delete(widgetId);
  fromState.noteAppendMap?.delete(widgetId);
  fromState.noteSelectTabMap?.delete(widgetId);
  fromState.noteCreateTabMap?.delete(widgetId);
  fromState.notePinUiSyncMap?.delete(widgetId);
  fromState.noteRemoteApplyMap?.delete(widgetId);
  fromState.noteFlushMap?.delete(widgetId);
  fromState.noteCleanupMap?.delete(widgetId);
  fromState.occludedMap?.delete(widgetId);
  fromState.maxBtnSyncMap?.delete(widgetId);
  fromState.langSyncMap?.delete(widgetId);
  fromState.checklistSyncMap?.delete(widgetId);
  if (fromState.focusedId === widgetId) {
    fromState.focusedId = pickTopVisibleWidgetId(fromState);
  }
  applyAllPositions(fromState);
  renderMinimizedDock(fromState);
  syncEmptyHint(fromState);
  saveWidgets(fromSpaceId, fromState.widgets);
  dispatchLayoutEvent('slate:layout-changed', { spaceId: fromSpaceId });
  dispatchLayoutEvent('slate:windows-updated', { spaceId: fromSpaceId });

  const existingIds = new Set(toState.widgets.map((w) => w.id));
  if (existingIds.has(widget.id)) {
    widget.id = generateId(existingIds);
  }
  const { width: canvasW, height: canvasH } = getCanvasSize(toState.grid);
  const meta = WIDGET_META[widget.type];
  const winWidth = Math.min(widget.width || meta?.width || 420, Math.max(meta?.minW || DEFAULT_MIN_W, canvasW - 32));
  const winHeight = Math.min(widget.height || meta?.height || 320, Math.max(meta?.minH || DEFAULT_MIN_H, canvasH - 32));
  const origin = computeCascadeOrigin(toState, winWidth, winHeight);

  toState.topZ += 1;
  widget.width = winWidth;
  widget.height = winHeight;
  widget.x = origin.x;
  widget.y = origin.y;
  widget.zIndex = toState.topZ;
  widget.minimized = false;

  toState.widgets.push(widget);
  syncEmptyHint(toState);
  const newCard = createWidgetCard(widget, toState);
  toState.cardMap.set(widget.id, newCard);
  toState.grid.appendChild(newCard);
  focusWidget(toState, widget.id, false);
  renderMinimizedDock(toState);
  saveWidgets(toSpaceId, toState.widgets);
  dispatchLayoutEvent('slate:layout-changed', { spaceId: toSpaceId });
  dispatchLayoutEvent('slate:windows-updated', { spaceId: toSpaceId });
  return widget;
}

export function createNoteFromText({ title, content, source, spaceId, focusMain = false } = {}) {
  const cleanContent = String(content || '').trim();
  if (!cleanContent) return null;

  const resolvedTitle = String(title || '').trim()
    || (source === 'ocr' ? formatOcrNoteTitle() : t('note.defaultTabTitle', { index: 1 }));

  let state = null;
  if (spaceId && spaceId !== 'games' && spaces.has(spaceId)) {
    state = spaces.get(spaceId);
  }
  if (!state && (!spaceId || spaceId === 'games')) {
    for (const [sid, spState] of spaces.entries()) {
      if (sid !== 'games' && spState.widgets.some((w) => w.type === 'note')) {
        state = spState;
        break;
      }
    }
    if (!state) {
      state = spaces.get('study') || Array.from(spaces.values()).find((s) => s.spaceId !== 'games') || null;
    }
  }

  if (state) {
    let widget = state.widgets.find((w) => w.type === 'note');
    if (!widget) {
      widget = addWidget(state.spaceId, 'note');
    }
    if (!widget) return null;

    const liveCreate = state.noteCreateTabMap?.get(widget.id);
    if (typeof liveCreate === 'function') {
      const tabId = liveCreate({
        title: resolvedTitle,
        content: cleanContent,
        focusEditor: Boolean(focusMain),
      });
      return { spaceId: state.spaceId, widgetId: widget.id, tabId };
    }

    if (!Array.isArray(widget.data?.tabs) || widget.data.tabs.length === 0) {
      widget.data = normalizeWidgetData('note', widget.data);
    }
    const used = new Set(widget.data.tabs.map((x) => x.id));
    const newTab = {
      id: generateId(used),
      title: resolvedTitle,
      content: appendPlainTextToRichHtml('', cleanContent),
      rich: true,
    };
    widget.data.tabs.push(newTab);
    widget.data.activeTabId = newTab.id;
    saveWidgets(state.spaceId, state.widgets);
    flushStorageSync().catch?.(() => {});
    return { spaceId: state.spaceId, widgetId: widget.id, tabId: newTab.id };
  }

  // Fallback when no modular workspace is mounted yet (e.g., cold start on Games tab).
  const fallbackSpaceId = (spaceId && spaceId !== 'games')
    ? spaceId
    : (findSpaceWithWidget('note') || 'study');
  let widgets = [];
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + fallbackSpaceId);
    const parsed = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) widgets = parsed;
  } catch {
    widgets = [];
  }
  let noteWidget = widgets.find((w) => w && w.type === 'note');
  if (!noteWidget) {
    const meta = WIDGET_META.note;
    const usedWids = new Set(widgets.map((w) => w?.id).filter(Boolean));
    noteWidget = {
      id: generateId(usedWids),
      type: 'note',
      title: meta ? t(meta.titleKey) : 'Note',
      x: 32,
      y: 32,
      width: meta?.width || 420,
      height: meta?.height || 340,
      zIndex: widgets.length + 1,
      minimized: false,
      maximized: false,
      data: normalizeWidgetData('note', {}),
    };
    widgets.push(noteWidget);
  }
  if (!Array.isArray(noteWidget.data?.tabs) || noteWidget.data.tabs.length === 0) {
    noteWidget.data = normalizeWidgetData('note', noteWidget.data);
  }
  const used = new Set(noteWidget.data.tabs.map((x) => x.id));
  const newTab = {
    id: generateId(used),
    title: resolvedTitle,
    content: appendPlainTextToRichHtml('', cleanContent),
    rich: true,
  };
  noteWidget.data.tabs.push(newTab);
  noteWidget.data.activeTabId = newTab.id;
  saveWidgets(fallbackSpaceId, widgets);
  flushStorageSync().catch?.(() => {});
  return { spaceId: fallbackSpaceId, widgetId: noteWidget.id, tabId: newTab.id };
}

export async function addPathToSpaceShelf({ path, name, spaceId, invoke } = {}) {
  const cleanPath = String(path || '').trim();
  if (!cleanPath) return { added: 0, duplicate: false };

  const targetSpace = (spaceId && spaceId !== 'games')
    ? spaceId
    : (findSpaceWithWidget('shelf') || 'study');
  const state = spaces.get(targetSpace);

  if (state) {
    let widget = state.widgets.find((w) => w.type === 'shelf');
    if (!widget) {
      widget = addWidget(state.spaceId, 'shelf');
    }
    if (!widget) return { added: 0, duplicate: false };
    const res = await addPathsToShelfWidget(widget.id, [cleanPath], '');
    flushStorageSync().catch?.(() => {});
    if (res && typeof res.added === 'number') {
      return { added: res.added, duplicate: res.added === 0 && res.duplicates > 0 };
    }
    return { added: 1, duplicate: false };
  }

  // Fallback when modular space is not mounted yet.
  let widgets = [];
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + targetSpace);
    const parsed = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) widgets = parsed;
  } catch {
    widgets = [];
  }
  let shelfWidget = widgets.find((w) => w && w.type === 'shelf');
  if (!shelfWidget) {
    const meta = WIDGET_META.shelf;
    const usedIds = new Set(widgets.map((w) => w?.id).filter(Boolean));
    shelfWidget = {
      id: generateId(usedIds),
      type: 'shelf',
      title: meta ? t(meta.titleKey) : 'Shelf',
      x: 32,
      y: 32,
      width: meta?.width || 360,
      height: meta?.height || 320,
      zIndex: widgets.length + 1,
      minimized: false,
      maximized: false,
      data: normalizeWidgetData('shelf', {}),
    };
    widgets.push(shelfWidget);
  }
  if (!Array.isArray(shelfWidget.data?.items)) {
    shelfWidget.data = normalizeWidgetData('shelf', shelfWidget.data);
  }
  const lower = cleanPath.replace(/\//g, '\\').toLowerCase();
  if (shelfWidget.data.items.some((it) => String(it?.path || '').replace(/\//g, '\\').toLowerCase() === lower)) {
    return { added: 0, duplicate: true };
  }
  let info = null;
  if (typeof invoke === 'function') {
    try {
      info = await invoke('inspect_shelf_path', { path: cleanPath });
    } catch {
      info = null;
    }
  }
  const fileName = cleanPath.split(/[\\/]/).pop() || cleanPath;
  const dot = fileName.lastIndexOf('.');
  const ext = dot > 0 ? fileName.slice(dot + 1).toLowerCase() : '';
  const isApp = ['exe', 'lnk', 'bat', 'cmd', 'appref-ms'].includes(ext);
  const usedItemIds = new Set(shelfWidget.data.items.map((x) => x.id));
  shelfWidget.data.items.push({
    id: generateId(usedItemIds),
    path: cleanPath,
    name: String(info?.name || name || (isApp ? fileName.replace(/\.[^.]+$/, '') : fileName)).trim(),
    customName: '',
    kind: info?.kind || (isApp ? 'app' : 'file'),
    categoryId: null,
    icon: typeof info?.iconDataUrl === 'string' && info.iconDataUrl.startsWith('data:image/') ? info.iconDataUrl : null,
    isDir: info?.kind === 'folder',
    ext,
  });
  saveWidgets(targetSpace, widgets);
  flushStorageSync().catch?.(() => {});
  return { added: 1, duplicate: false };
}
