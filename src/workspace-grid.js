import {
  normalizeExtraWidgetData,
  renderShelfBody,
  renderPomodoroBody,
  renderMonitorBody,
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

const WIDGET_META = {
  note: { title: 'Блокнот', icon: '📝', width: 360, height: 340, minW: DEFAULT_MIN_W, minH: DEFAULT_MIN_H, colSpan: 4, rowSpan: 5 },
  checklist: { title: 'Чек-лист', icon: '☑', width: 360, height: 360, minW: DEFAULT_MIN_W, minH: DEFAULT_MIN_H, colSpan: 4, rowSpan: 5 },
  ai: { title: 'Панель ИИ', icon: '✦', width: 460, height: 400, minW: 300, minH: 220, colSpan: 6, rowSpan: 5 },
  webclip: { title: 'Веб-блок', icon: '🌐', width: 460, height: 380, minW: 320, minH: 240, colSpan: 5, rowSpan: 5 },
  shelf: { title: 'Полка', icon: '📂', width: 390, height: 340, minW: DEFAULT_MIN_W, minH: DEFAULT_MIN_H, colSpan: 4, rowSpan: 4 },
  pomodoro: { title: 'Pomodoro', icon: '⏱', width: 330, height: 320, minW: DEFAULT_MIN_W, minH: DEFAULT_MIN_H, colSpan: 4, rowSpan: 4 },
  monitor: { title: 'Монитор ПК', icon: '📊', width: 350, height: 290, minW: DEFAULT_MIN_W, minH: DEFAULT_MIN_H, colSpan: 4, rowSpan: 3 }
};

const REFRESH_INTERVAL_OPTIONS = [
  { value: 0, label: 'Выкл' },
  { value: 5, label: '5 мин' },
  { value: 15, label: '15 мин' },
  { value: 30, label: '30 мин' },
  { value: 60, label: '60 мин' }
];
const VALID_REFRESH_INTERVALS = new Set(REFRESH_INTERVAL_OPTIONS.map((o) => o.value));
const AUTO_REFRESH_CHECK_MS = 30_000;

const AI_PROVIDERS = [
  { value: 'lmstudio', label: 'LM Studio (Локально)', url: null },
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
let aiDrawerState = { open: false, pinned: false, width: 440 };
let leftDrawerState = { open: false, pinned: false, width: 268 };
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

function getCanvasSize(gridEl) {
  return {
    width: Math.max(360, gridEl?.clientWidth || window.innerWidth - 48),
    height: Math.max(260, gridEl?.clientHeight || window.innerHeight - 164)
  };
}

function getWindowCanvasRect(widget, canvasW, canvasH) {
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
  const isPageVisible = document.visibilityState === 'visible';
  const dockRect = document.querySelector('.bottom-dock')?.getBoundingClientRect();
  const dockLimit = dockRect && dockRect.height > 0 ? dockRect.top - 8 : window.innerHeight;

  for (const state of spaces.values()) {
    const isSpaceActive = Boolean(state.container.closest('.workspace-view')?.classList.contains('active'));
    const canShow =
      isSpaceActive && isPageVisible && !isLayoutDragging && !isRoutineModalOpen && !isExternalModalOpen;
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

      const myRect = getWindowCanvasRect(widget, canvasW, canvasH);
      const occludedByWindow =
        !widget.minimized &&
        state.widgets.some(
          (other) =>
            other.id !== widget.id &&
            !other.minimized &&
            (other.zIndex || 0) > (widget.zIndex || 0) &&
            rectsOverlapPx(myRect, getWindowCanvasRect(other, canvasW, canvasH))
        );

      if (occludedEl) {
        occludedEl.hidden = !(isSpaceActive && !widget.minimized && occludedByWindow);
      }

      const webHostEl = state.webHostMap?.get(widget.id);
      if (canShow && !widget.minimized && !occludedByWindow && webHostEl) {
        const rect = computeClippedPanelRect(webHostEl, state.grid, dockLimit);
        const overlappedByAiDrawer =
          aiDrawerState.open &&
          !aiDrawerState.pinned &&
          rect.x + rect.width > window.innerWidth - aiDrawerState.width - 4;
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
    const text =
      typeof rawData === 'string'
        ? rawData
        : typeof rawData?.text === 'string'
          ? rawData.text
          : typeof rawData?.content === 'string'
            ? rawData.content
            : '';
    return { text };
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
  if (type === 'shelf' || type === 'pomodoro' || type === 'monitor') {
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
      make('note', 'Конспекты', 18, 16, 350, 350, 1),
      make('checklist', 'Задачи по учёбе', 386, 16, 350, 350, 2),
      make('pomodoro', 'Pomodoro', 754, 16, 330, 320, 3)
    ];
  }
  if (spaceId === 'work') {
    return [
      make('checklist', 'Рабочие задачи', 20, 16, 450, 380, 1),
      make('note', 'Рабочие заметки', 490, 16, 450, 380, 2)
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
        title: !oldTitle || oldTitle === 'Закладки' ? WIDGET_META.shelf.title : oldTitle,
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
      x = clamp(Math.round(Number(rawItem.x)), -width + 80, refW - 80);
      y = clamp(Math.round(Number(rawItem.y)), 0, Math.max(0, refH - 42));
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
  cardEl.classList.toggle('is-focused', Boolean(state && state.focusedId === widget.id && !widget.minimized));
  cardEl.style.zIndex = String(widget.zIndex || 1);

  if (widget.maximized) {
    cardEl.style.left = '0px';
    cardEl.style.top = '0px';
    cardEl.style.width = '100%';
    cardEl.style.height = '100%';
  } else {
    cardEl.style.left = `${Math.round(widget.x)}px`;
    cardEl.style.top = `${Math.round(widget.y)}px`;
    cardEl.style.width = `${Math.round(widget.width)}px`;
    cardEl.style.height = `${Math.round(widget.height)}px`;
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
    pill.title = `Развернуть «${w.title}»`;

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
      hint.textContent = 'Нажмите ⊞ слева вверху или подведите курсор к левому краю, чтобы добавить окна';
      state.grid.appendChild(hint);
    }
  } else if (hint) {
    hint.remove();
  }
}

function renderNoteBody(bodyEl, widget, state) {
  const textarea = document.createElement('textarea');
  textarea.className = 'note-textarea';
  textarea.placeholder = 'Пишите заметки здесь...';
  textarea.value = widget.data.text || '';
  textarea.addEventListener('input', () => {
    widget.data.text = textarea.value;
    saveWidgets(state.spaceId, state.widgets);
  });
  bodyEl.appendChild(textarea);
}

function renderChecklistBody(bodyEl, widget, state) {
  const form = document.createElement('form');
  form.className = 'todo-add-row';

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'todo-input';
  input.placeholder = 'Новая задача...';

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
    delBtn.setAttribute('aria-label', 'Удалить задачу');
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
    opt.textContent = p.label;
    providerSelect.appendChild(opt);
  }
  providerSelect.value = VALID_PROVIDERS.has(widget.data.provider) ? widget.data.provider : 'lmstudio';

  const portInput = document.createElement('input');
  portInput.type = 'text';
  portInput.inputMode = 'numeric';
  portInput.maxLength = 5;
  portInput.className = 'ai-port-input';
  portInput.placeholder = DEFAULT_AI_PORT;
  portInput.title = 'Порт локального сервера (например, 1234 или 1235)';
  portInput.value = widget.data.port || getAiPort();

  const reloadBtn = document.createElement('button');
  reloadBtn.type = 'button';
  reloadBtn.className = 'ai-reload-btn';
  reloadBtn.title = 'Перезагрузить панель';
  reloadBtn.setAttribute('aria-label', 'Перезагрузить панель');
  reloadBtn.textContent = '↻';

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'ai-clear-btn';
  clearBtn.textContent = 'Очистить';

  toolbar.append(providerSelect, portInput, reloadBtn, clearBtn);

  const messagesEl = document.createElement('div');
  messagesEl.className = 'ai-messages';

  const form = document.createElement('form');
  form.className = 'ai-input-row';

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'ai-input';
  input.placeholder = 'Спросить нейросеть...';

  const sendBtn = document.createElement('button');
  sendBtn.type = 'submit';
  sendBtn.className = 'ai-send-btn';
  sendBtn.textContent = 'Отправить';

  form.append(input, sendBtn);

  const webHostEl = document.createElement('div');
  webHostEl.className = 'ai-web-host';
  const placeholderEl = document.createElement('span');
  placeholderEl.className = 'ai-web-placeholder';
  placeholderEl.textContent = 'Веб-панель ИИ';
  const occludedBtn = document.createElement('button');
  occludedBtn.type = 'button';
  occludedBtn.className = 'webclip-occluded-overlay';
  occludedBtn.hidden = true;
  occludedBtn.textContent = 'Веб-блок перекрыт — нажмите, чтобы поднять наверх';
  occludedBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    focusWidget(state, widget.id);
  });
  webHostEl.append(placeholderEl, occludedBtn);
  state.webHostMap.set(widget.id, webHostEl);
  state.occludedMap?.set(widget.id, occludedBtn);
  state.resizeObserver?.observe(webHostEl);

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
      appendMessageEl('system', 'Укажите корректный порт (1–65535).');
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
    const pendingEl = appendMessageEl('system', 'Думаю...');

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
        const errText = data?.error?.message || (!res.ok ? `Ошибка HTTP ${res.status}` : 'Модель не вернула ответ');
        appendMessageEl('system', errText);
        return;
      }

      widget.data.messages.push({ role: 'assistant', content });
      appendMessageEl('assistant', content);
      saveWidgets(state.spaceId, state.widgets);
    } catch {
      appendMessageEl(
        'system',
        `Ошибка подключения к локальному серверу (порт ${rawPort}). Убедитесь, что сервер запущен и включён CORS.`
      );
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
  urlInput.title = 'Адрес сайта (Enter — применить)';
  urlInput.value = widget.data.url || '';

  const pickBtn = document.createElement('button');
  pickBtn.type = 'button';
  pickBtn.className = 'webclip-pick-btn';
  pickBtn.title = 'Выбрать блок на сайте';
  pickBtn.textContent = '✂';

  const lockBtn = document.createElement('button');
  lockBtn.type = 'button';
  lockBtn.className = 'webclip-lock-btn';
  lockBtn.title = 'Блокировка кликов внутри блока';
  lockBtn.setAttribute('aria-label', 'Блокировка кликов внутри блока');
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
  darkBtn.title = 'Тёмный режим';
  darkBtn.setAttribute('aria-label', 'Тёмный режим');
  darkBtn.textContent = '🌙';

  const intervalSelect = document.createElement('select');
  intervalSelect.className = 'webclip-interval-select';
  intervalSelect.title = 'Автообновление';
  for (const optDef of REFRESH_INTERVAL_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = String(optDef.value);
    opt.textContent = optDef.label;
    intervalSelect.appendChild(opt);
  }
  intervalSelect.value = String(widget.data.refreshMin ?? 0);

  const reloadBtn = document.createElement('button');
  reloadBtn.type = 'button';
  reloadBtn.className = 'ai-reload-btn';
  reloadBtn.title = 'Обновить блок';
  reloadBtn.setAttribute('aria-label', 'Обновить блок');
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
  occludedBtn.textContent = 'Веб-блок перекрыт — нажмите, чтобы поднять наверх';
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
      placeholderEl.textContent = 'Вставьте ссылку и нажмите ✂, чтобы вырезать блок с сайта';
    } else if (widget.data.selector) {
      placeholderEl.textContent = 'Загрузка вырезанного блока…';
    } else {
      placeholderEl.textContent = 'Загрузка сайта… (нажмите ✂ для вырезки блока)';
    }
  };
  updatePlaceholder();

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
  titleEl.title = 'ПКМ — переименовать, двойной клик по шапке — развернуть';
  titleEl.textContent = widget.title;

  const controlsEl = document.createElement('div');
  controlsEl.className = 'widget-controls';

  const minBtn = document.createElement('button');
  minBtn.type = 'button';
  minBtn.className = 'widget-ctrl-btn ctrl-min';
  minBtn.title = 'Свернуть';
  minBtn.setAttribute('aria-label', 'Свернуть');
  minBtn.textContent = '—';

  const maxBtn = document.createElement('button');
  maxBtn.type = 'button';
  maxBtn.className = 'widget-ctrl-btn ctrl-max';
  const syncMaxBtnUi = () => {
    maxBtn.textContent = widget.maximized ? '❐' : '□';
    maxBtn.title = widget.maximized ? 'Восстановить' : 'Развернуть';
    maxBtn.setAttribute('aria-label', maxBtn.title);
  };
  syncMaxBtnUi();

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'widget-ctrl-btn ctrl-close';
  closeBtn.title = 'Закрыть';
  closeBtn.setAttribute('aria-label', 'Закрыть');
  closeBtn.textContent = '✕';

  controlsEl.append(minBtn, maxBtn, closeBtn);

  if (widget.type === 'webclip') {
    const dotEl = document.createElement('span');
    dotEl.className = 'widget-change-dot';
    dotEl.classList.toggle('is-active', Boolean(widget.data?.hasChanges));
    dotEl.title = 'Контент блока обновился (нажмите, чтобы сбросить)';
    dotEl.addEventListener('pointerdown', (e) => e.stopPropagation());
    dotEl.addEventListener('click', (e) => {
      e.stopPropagation();
      clearWebClipChanges(widget, state);
    });
    state.changeDotMap.set(widget.id, dotEl);
    headerEl.append(dotEl, iconEl, titleEl, controlsEl);
  } else {
    headerEl.append(iconEl, titleEl, controlsEl);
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
      const orig = { x: widget.x, y: widget.y, width: widget.width, height: widget.height };
      const origRight = orig.x + orig.width;
      const origBottom = orig.y + orig.height;

      window.getSelection()?.removeAllRanges();
      isLayoutDragging = true;
      cardEl.classList.add('is-resizing');
      document.body.classList.add('slate-resizing');
      hideAllWebPanels();
      dispatchLayoutEvent('slate:layout-drag', { spaceId: state.spaceId, dragging: true });

      const onMove = (ev) => {
        if (ev.pointerId !== pointerId) return;
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;

        let { x, y, width, height } = orig;
        if (dir.includes('e')) {
          width = clamp(Math.round(orig.width + dx), meta.minW, canvasW - orig.x + 120);
        } else if (dir.includes('w')) {
          const maxLeft = origRight - meta.minW;
          x = clamp(Math.round(orig.x + dx), -200, maxLeft);
          width = origRight - x;
        }
        if (dir.includes('s')) {
          height = clamp(Math.round(orig.height + dy), meta.minH, Math.max(meta.minH, canvasH - orig.y));
        } else if (dir.includes('n')) {
          const maxTop = origBottom - meta.minH;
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
        saveWidgets(state.spaceId, state.widgets);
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

  // Right-click title to rename
  titleEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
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

    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        finish(true);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
    input.addEventListener('pointerdown', (ev) => ev.stopPropagation());
  });

  // Double-click titlebar to maximize / restore
  headerEl.addEventListener('dblclick', (e) => {
    if (headerEl.dataset.editing === 'true') return;
    if (e.target.closest('.widget-controls, button, input')) return;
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

    let active = false;
    let offsetX = startX - canvasRect.left - widget.x;
    let offsetY = startY - canvasRect.top - widget.y;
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
        widget.width = clamp(preDragBounds.width, meta.minW, canvasW);
        widget.height = clamp(preDragBounds.height, meta.minH, canvasH);
        widget.x = clamp(Math.round(localX - widget.width * ratio), -widget.width + 80, canvasW - 80);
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
      widget.x = clamp(Math.round(localX - offsetX), -widget.width + 80, canvasW - 80);
      widget.y = clamp(Math.round(localY - offsetY), 0, Math.max(0, canvasH - 42));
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
    title: meta.title,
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
      title: w.title,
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
  state.occludedMap?.delete(widgetId);
  state.maxBtnSyncMap?.delete(widgetId);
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

function loadRoutineConfig(spaceId) {
  const empty = { targets: [], closeOtherWebPanels: false, startPomodoro: false };
  try {
    const raw = localStorage.getItem(ROUTINE_PREFIX + spaceId);
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    const targets = Array.isArray(parsed?.targets)
      ? parsed.targets
          .filter((t) => t && typeof t.path === 'string' && t.path.trim())
          .map((t) => ({
            id: typeof t.id === 'string' && t.id ? t.id : generateId(),
            path: t.path.trim(),
            name: String(t.name || t.path).trim() || t.path.trim()
          }))
      : [];
    return {
      targets,
      closeOtherWebPanels: Boolean(parsed?.closeOtherWebPanels),
      startPomodoro: Boolean(parsed?.startPomodoro)
    };
  } catch {
    return empty;
  }
}

function saveRoutineConfig(spaceId, cfg) {
  try {
    localStorage.setItem(ROUTINE_PREFIX + spaceId, JSON.stringify(cfg));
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
  title.textContent = 'Настройка сценария «▶ Сессия»';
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
  addFileBtn.textContent = '+ Файл';
  const addFolderBtn = document.createElement('button');
  addFolderBtn.type = 'button';
  addFolderBtn.className = 'shelf-action-btn';
  addFolderBtn.textContent = '+ Папка';
  addBar.append(addFileBtn, addFolderBtn);

  const linkRow = document.createElement('form');
  linkRow.className = 'routine-link-row';
  const linkInput = document.createElement('input');
  linkInput.type = 'text';
  linkInput.className = 'shelf-link-input';
  linkInput.placeholder = '+ Ссылка (github.com) или путь (Enter)';
  const linkBtn = document.createElement('button');
  linkBtn.type = 'submit';
  linkBtn.className = 'shelf-link-submit';
  linkBtn.textContent = 'Добавить';
  linkRow.append(linkInput, linkBtn);

  const listEl = document.createElement('ul');
  listEl.className = 'routine-target-list';

  const renderTargets = () => {
    listEl.replaceChildren();
    if (cfg.targets.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'routine-target-empty';
      empty.textContent = 'Пока нет программ, папок или ссылок';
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

  const optClose = makeCheck(
    cfg.closeOtherWebPanels,
    'Выгрузить фоновые веб-панели других вкладок (освободить ОЗУ)',
    (val) => {
      cfg.closeOtherWebPanels = val;
      saveRoutineConfig(spaceId, cfg);
    }
  );

  const optPomo = makeCheck(
    cfg.startPomodoro,
    'Запустить таймер Pomodoro на этой вкладке',
    (val) => {
      cfg.startPomodoro = val;
      saveRoutineConfig(spaceId, cfg);
    }
  );

  const footer = document.createElement('div');
  footer.className = 'routine-modal-footer';
  const doneBtn = document.createElement('button');
  doneBtn.type = 'button';
  doneBtn.className = 'routine-done-btn';
  doneBtn.textContent = 'Готово';
  footer.appendChild(doneBtn);

  modal.append(header, addBar, linkRow, listEl, optClose, optPomo, footer);
  backdrop.appendChild(modal);
  document.body.appendChild(backdrop);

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
  const cfg = loadRoutineConfig(spaceId);
  if (cfg.targets.length === 0 && !cfg.closeOtherWebPanels && !cfg.startPomodoro) {
    openRoutineModal(spaceId);
    return;
  }

  const invoke = window.__TAURI__?.core?.invoke;
  if (cfg.targets.length > 0 && typeof invoke === 'function') {
    try {
      await invoke('run_workspace_routine', { targets: cfg.targets.map((t) => t.path) });
    } catch (err) {
      console.warn('Slate: ошибка запуска сценария:', err);
    }
  }

  if (cfg.closeOtherWebPanels) {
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
  }

  if (cfg.startPomodoro) {
    window.dispatchEvent(new CustomEvent('slate:start-pomodoro', { detail: { spaceId } }));
  }

  if (runBtn) {
    const prevText = runBtn.dataset.baseLabel || '▶ Сессия';
    runBtn.dataset.baseLabel = prevText;
    runBtn.textContent = '✓ Запущено';
    runBtn.classList.add('is-launched');
    clearTimeout(runBtn._resetTimer);
    runBtn._resetTimer = setTimeout(() => {
      runBtn.textContent = prevText;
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
    occludedMap: new Map(),
    maxBtnSyncMap: new Map(),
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
      const prev = typeof widget.data.text === 'string' ? widget.data.text : '';
      const nextText = prev ? `${prev.replace(/\s+$/, '')}\n${stamp}${text}` : `${stamp}${text}`;
      widget.data.text = nextText;
      const cardEl = state.cardMap.get(widget.id);
      const textarea = cardEl?.querySelector('.note-textarea');
      if (textarea) textarea.value = nextText;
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
  if (autoRefreshTimerId !== null) return;
  autoRefreshTimerId = setInterval(() => {
    if (document.visibilityState !== 'visible' || isLayoutDragging) return;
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

window.addEventListener('slate:workspace-changed', () => {
  hideAllWebPanels();
  scheduleWebPanelsSync();
  setTimeout(scheduleWebPanelsSync, 220);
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
  aiDrawerState = {
    open: Boolean(e.detail?.open),
    pinned: Boolean(e.detail?.pinned),
    width: Number(e.detail?.width) || 440
  };
  syncAllWebPanels();
  setTimeout(scheduleWebPanelsSync, 260);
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

window.addEventListener('resize', () => {
  scheduleWebPanelsSync();
  // Re-sync after the Windows maximize/restore animation finishes,
  // so panel coordinates are recalculated against the final window size.
  setTimeout(() => scheduleWebPanelsSync(), 150);
  setTimeout(() => scheduleWebPanelsSync(), 320);
});
document.addEventListener('visibilitychange', scheduleWebPanelsSync);