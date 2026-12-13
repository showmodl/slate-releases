import {
  normalizeExtraWidgetData,
  renderShelfBody,
  renderPomodoroBody,
  renderMonitorBody,
  cleanupWidgetResources
} from './widgets-extra.js';

const GRID_COLS = 12;
const ROW_HEIGHT = 72;
const GRID_GAP = 12;
const ROW_STEP = 84;
const MIN_COL_SPAN = 3;
const MIN_ROW_SPAN = 2;
const DEFAULT_ROW_SPAN = 5;
const DEFAULT_COL_SPAN = 4;

const STORAGE_PREFIX = 'slate_workspace_';
const ROUTINE_PREFIX = 'slate_routine_';
const AI_PORT_KEY = 'slate_local_ai_port';
const DEFAULT_AI_PORT = '1234';
const WEBPANEL_PREFIX = 'webpanel_';
const MIN_PANEL_VISIBLE_PX = 20;

const RESIZE_DIRS = ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'];

const WIDGET_META = {
  note: { title: 'Блокнот', colSpan: DEFAULT_COL_SPAN, rowSpan: DEFAULT_ROW_SPAN },
  checklist: { title: 'Чек-лист', colSpan: DEFAULT_COL_SPAN, rowSpan: DEFAULT_ROW_SPAN },
  ai: { title: 'Панель ИИ', colSpan: 6, rowSpan: DEFAULT_ROW_SPAN },
  webclip: { title: 'Веб-блок', colSpan: 5, rowSpan: DEFAULT_ROW_SPAN },
  shelf: { title: 'Полка', colSpan: 4, rowSpan: 4 },
  pomodoro: { title: 'Pomodoro', colSpan: 4, rowSpan: 4 },
  monitor: { title: 'Монитор ПК', colSpan: 4, rowSpan: 3 }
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

function syncAllWebPanels() {
  const isPageVisible = document.visibilityState === 'visible';
  const dockRect = document.querySelector('.bottom-dock')?.getBoundingClientRect();
  const dockLimit = dockRect && dockRect.height > 0 ? dockRect.top - 8 : window.innerHeight;

  for (const state of spaces.values()) {
    const isSpaceActive = Boolean(state.container.closest('.workspace-view')?.classList.contains('active'));
    const canShow =
      isSpaceActive && isPageVisible && !isLayoutDragging && !isRoutineModalOpen && !isExternalModalOpen;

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
      if (!url) {
        if (createdPanels.has(panelId)) {
          removeWebPanel(widget.id);
        }
        continue;
      }

      const webHostEl = state.webHostMap?.get(widget.id);
      if (canShow && webHostEl) {
        const rect = computeClippedPanelRect(webHostEl, state.grid, dockLimit);
        const overlappedByAiDrawer =
          aiDrawerState.open &&
          !aiDrawerState.pinned &&
          rect.x + rect.width > window.innerWidth - aiDrawerState.width - 4;
        if (
          !overlappedByAiDrawer &&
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

function rectsOverlap(a, b) {
  return (
    a.colStart < b.colStart + b.colSpan &&
    a.colStart + a.colSpan > b.colStart &&
    a.rowStart < b.rowStart + b.rowSpan &&
    a.rowStart + a.rowSpan > b.rowStart
  );
}

function findFreePosition(widgets, colSpan, rowSpan) {
  const maxExistingRow = widgets.reduce((max, w) => Math.max(max, w.rowStart + w.rowSpan - 1), 0);
  for (let row = 1; row <= maxExistingRow + 1; row++) {
    for (let col = 1; col <= GRID_COLS - colSpan + 1; col++) {
      const candidate = { colStart: col, rowStart: row, colSpan, rowSpan };
      if (!widgets.some((w) => rectsOverlap(candidate, w))) {
        return { colStart: col, rowStart: row };
      }
    }
  }
  return { colStart: 1, rowStart: maxExistingRow + 1 };
}

function resolveCollisions(widgets, anchorId) {
  const anchor = anchorId ? widgets.find((w) => w.id === anchorId) : null;
  const others = widgets
    .filter((w) => w.id !== anchorId)
    .sort((a, b) => a.rowStart - b.rowStart || a.colStart - b.colStart);

  const placed = anchor ? [anchor] : [];
  for (const w of others) {
    let moved = true;
    while (moved) {
      moved = false;
      for (const p of placed) {
        if (rectsOverlap(w, p)) {
          w.rowStart = p.rowStart + p.rowSpan;
          moved = true;
          break;
        }
      }
    }
    placed.push(w);
  }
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
  const make = (type, title, colStart, colSpan, rowStart = 1, rowSpan = DEFAULT_ROW_SPAN) => {
    const id = generateId(usedIds);
    usedIds.add(id);
    return {
      id,
      type,
      title,
      colStart,
      rowStart,
      colSpan,
      rowSpan,
      data: normalizeWidgetData(type, null)
    };
  };

  if (spaceId === 'study') {
    return [
      make('note', 'Конспекты', 1, 4),
      make('checklist', 'Задачи по учёбе', 5, 4),
      make('pomodoro', 'Pomodoro', 9, 4)
    ];
  }
  if (spaceId === 'work') {
    return [
      make('checklist', 'Рабочие задачи', 1, 6),
      make('note', 'Рабочие заметки', 7, 6)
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

function loadAndMigrateWidgets(spaceId) {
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

  const seenIds = new Set();
  const positioned = [];
  const legacy = [];
  let changed = false;

  for (const item of parsed) {
    if (!item || typeof item !== 'object') {
      changed = true;
      continue;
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
    let id = typeof rawItem.id === 'string' ? rawItem.id.trim() : '';
    if (!id || seenIds.has(id)) {
      id = generateId(seenIds);
      changed = true;
    }
    seenIds.add(id);

    const title = typeof rawItem.title === 'string' && rawItem.title.trim() ? rawItem.title : WIDGET_META[type].title;
    const colSpan = clamp(Math.round(Number(rawItem.colSpan)) || WIDGET_META[type].colSpan, MIN_COL_SPAN, GRID_COLS);
    const hasCoords =
      rawItem.colStart !== undefined &&
      rawItem.colStart !== null &&
      rawItem.rowStart !== undefined &&
      rawItem.rowStart !== null &&
      Number.isFinite(Number(rawItem.colStart)) &&
      Number.isFinite(Number(rawItem.rowStart));

    if (!hasCoords) {
      const rawRow = Math.round(Number(rawItem.rowSpan));
      const rowSpan = LEGACY_ROW_MAP[rawRow] ?? Math.max(MIN_ROW_SPAN, rawRow || DEFAULT_ROW_SPAN);
      changed = true;
      legacy.push({
        id,
        type,
        title,
        colStart: 1,
        rowStart: 1,
        colSpan,
        rowSpan,
        data: normalizeWidgetData(type, rawItem.data)
      });
    } else {
      const colStart = clamp(Math.round(Number(rawItem.colStart)), 1, GRID_COLS - colSpan + 1);
      const rowStart = Math.max(1, Math.round(Number(rawItem.rowStart)));
      const rowSpan = Math.max(
        MIN_ROW_SPAN,
        Math.round(Number(rawItem.rowSpan)) || WIDGET_META[type].rowSpan || DEFAULT_ROW_SPAN
      );
      if (
        colStart !== rawItem.colStart ||
        rowStart !== rawItem.rowStart ||
        colSpan !== rawItem.colSpan ||
        rowSpan !== rawItem.rowSpan
      ) {
        changed = true;
      }
      positioned.push({
        id,
        type,
        title,
        colStart,
        rowStart,
        colSpan,
        rowSpan,
        data: normalizeWidgetData(type, rawItem.data)
      });
    }
  }

  const placed = [];
  for (const w of positioned) {
    if (placed.some((p) => rectsOverlap(w, p))) {
      const prevRow = w.rowStart;
      let moved = true;
      while (moved) {
        moved = false;
        for (const p of placed) {
          if (rectsOverlap(w, p)) {
            w.rowStart = p.rowStart + p.rowSpan;
            moved = true;
            break;
          }
        }
      }
      if (w.rowStart !== prevRow) changed = true;
    }
    placed.push(w);
  }

  for (const w of legacy) {
    const pos = findFreePosition(placed, w.colSpan, w.rowSpan);
    w.colStart = pos.colStart;
    w.rowStart = pos.rowStart;
    placed.push(w);
  }

  if (changed) saveWidgets(spaceId, placed);
  return placed;
}

function getGridMetrics(grid) {
  const style = getComputedStyle(grid);
  const padLeft = parseFloat(style.paddingLeft) || 0;
  const padRight = parseFloat(style.paddingRight) || 0;
  const parsedColGap = parseFloat(style.columnGap);
  const parsedRowGap = parseFloat(style.rowGap);
  const colGap = Number.isFinite(parsedColGap) ? parsedColGap : GRID_GAP;
  const rowGap = Number.isFinite(parsedRowGap) ? parsedRowGap : GRID_GAP;
  const contentWidth = Math.max(GRID_COLS * 40, grid.clientWidth - padLeft - padRight);
  const colWidth = (contentWidth - (GRID_COLS - 1) * colGap) / GRID_COLS;
  return {
    colStep: colWidth + colGap,
    rowStep: ROW_HEIGHT + rowGap || ROW_STEP
  };
}

function updateCardPosition(cardEl, widget) {
  cardEl.style.gridColumn = `${widget.colStart} / span ${widget.colSpan}`;
  cardEl.style.gridRow = `${widget.rowStart} / span ${widget.rowSpan}`;
}

function applyAllPositions(state) {
  for (const widget of state.widgets) {
    const cardEl = state.cardMap.get(widget.id);
    if (cardEl) updateCardPosition(cardEl, widget);
  }
}

function syncEmptyHint(state) {
  let hint = state.grid.querySelector('.grid-empty-hint');
  if (state.widgets.length === 0) {
    if (!hint) {
      hint = document.createElement('div');
      hint.className = 'grid-empty-hint';
      hint.textContent = 'Добавьте виджеты с помощью панели сверху';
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
  webHostEl.appendChild(placeholderEl);
  state.webHostMap.set(widget.id, webHostEl);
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
  webHostEl.appendChild(placeholderEl);
  state.webHostMap.set(widget.id, webHostEl);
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

function attachGridPointerSession({
  triggerEvent,
  grid,
  cardEl,
  state,
  threshold,
  activeClass,
  bodyClass,
  computeTarget,
  onCommit
}) {
  const pointerId = triggerEvent.pointerId;
  const startX = triggerEvent.clientX;
  const startY = triggerEvent.clientY;
  const startRect = grid.getBoundingClientRect();
  const startContentX = startX - startRect.left + grid.scrollLeft;
  const startContentY = startY - startRect.top + grid.scrollTop;

  let lastX = startX;
  let lastY = startY;
  let active = false;
  let previewEl = null;
  let target = null;

  const updatePreview = () => {
    const metrics = getGridMetrics(grid);
    const curRect = grid.getBoundingClientRect();
    const dx = lastX - curRect.left + grid.scrollLeft - startContentX;
    const dy = lastY - curRect.top + grid.scrollTop - startContentY;
    target = computeTarget(Math.round(dx / metrics.colStep), Math.round(dy / metrics.rowStep));
    if (previewEl) {
      previewEl.style.gridColumn = `${target.colStart} / span ${target.colSpan}`;
      previewEl.style.gridRow = `${target.rowStart} / span ${target.rowSpan}`;
    }
  };

  const activate = () => {
    active = true;
    window.getSelection()?.removeAllRanges();
    cardEl.classList.add(activeClass);
    document.body.classList.add(bodyClass);
    previewEl = document.createElement('div');
    previewEl.className = 'grid-drop-preview';
    grid.appendChild(previewEl);
    grid.addEventListener('scroll', updatePreview);
    dispatchLayoutEvent('slate:layout-drag', { spaceId: state.spaceId, dragging: true });
    updatePreview();
  };

  const cleanup = (commit) => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('blur', onCancel);
    grid.removeEventListener('scroll', updatePreview);
    if (!active) return;

    cardEl.classList.remove(activeClass);
    document.body.classList.remove(bodyClass);
    previewEl?.remove();
    dispatchLayoutEvent('slate:layout-drag', { spaceId: state.spaceId, dragging: false });
    if (commit && target) onCommit(target);
  };

  const onMove = (ev) => {
    if (ev.pointerId !== pointerId) return;
    lastX = ev.clientX;
    lastY = ev.clientY;
    if (!active) {
      if (Math.hypot(lastX - startX, lastY - startY) <= threshold) return;
      activate();
      return;
    }
    updatePreview();
  };

  const onUp = (ev) => {
    if (ev.pointerId !== pointerId) return;
    lastX = ev.clientX;
    lastY = ev.clientY;
    if (active) updatePreview();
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

  if (threshold === 0) activate();
}

function createWidgetCard(widget, state) {
  const cardEl = document.createElement('div');
  cardEl.className = `widget-card widget-type-${widget.type}`;
  cardEl.dataset.widgetId = widget.id;
  updateCardPosition(cardEl, widget);

  const headerEl = document.createElement('div');
  headerEl.className = 'widget-header';

  const titleEl = document.createElement('span');
  titleEl.className = 'widget-title';
  titleEl.title = 'Двойной клик — переименовать';
  titleEl.textContent = widget.title;

  const controlsEl = document.createElement('div');
  controlsEl.className = 'widget-controls';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'widget-ctrl-btn';
  closeBtn.title = 'Удалить виджет';
  closeBtn.setAttribute('aria-label', 'Удалить виджет');
  closeBtn.textContent = '✕';

  controlsEl.appendChild(closeBtn);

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
    headerEl.append(dotEl, titleEl, controlsEl);
  } else {
    headerEl.append(titleEl, controlsEl);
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

  for (const dir of RESIZE_DIRS) {
    const handle = document.createElement('div');
    handle.className = `widget-resize-handle resize-${dir}`;
    handle.dataset.resizeDir = dir;
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();

      const orig = {
        colStart: widget.colStart,
        rowStart: widget.rowStart,
        colSpan: widget.colSpan,
        rowSpan: widget.rowSpan
      };
      const rightEdge = orig.colStart + orig.colSpan;
      const bottomEdge = orig.rowStart + orig.rowSpan;

      attachGridPointerSession({
        triggerEvent: e,
        grid: state.grid,
        cardEl,
        state,
        threshold: 0,
        activeClass: 'is-resizing',
        bodyClass: 'slate-resizing',
        computeTarget: (colDelta, rowDelta) => {
          let { colStart, rowStart, colSpan, rowSpan } = orig;
          if (dir.includes('e')) {
            colSpan = clamp(orig.colSpan + colDelta, MIN_COL_SPAN, GRID_COLS - orig.colStart + 1);
          } else if (dir.includes('w')) {
            colStart = clamp(orig.colStart + colDelta, 1, rightEdge - MIN_COL_SPAN);
            colSpan = rightEdge - colStart;
          }
          if (dir.includes('s')) {
            rowSpan = Math.max(MIN_ROW_SPAN, orig.rowSpan + rowDelta);
          } else if (dir.includes('n')) {
            rowStart = clamp(orig.rowStart + rowDelta, 1, bottomEdge - MIN_ROW_SPAN);
            rowSpan = bottomEdge - rowStart;
          }
          return { colStart, rowStart, colSpan, rowSpan };
        },
        onCommit: (next) => {
          if (
            next.colStart === widget.colStart &&
            next.rowStart === widget.rowStart &&
            next.colSpan === widget.colSpan &&
            next.rowSpan === widget.rowSpan
          ) {
            return;
          }
          Object.assign(widget, next);
          resolveCollisions(state.widgets, widget.id);
          applyAllPositions(state);
          saveWidgets(state.spaceId, state.widgets);
          dispatchLayoutEvent('slate:layout-changed', { spaceId: state.spaceId });
        }
      });
    });
    cardEl.appendChild(handle);
  }

  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const webHostEl = state.webHostMap?.get(widget.id);
    if (webHostEl) state.resizeObserver?.unobserve(webHostEl);
    state.widgets = state.widgets.filter((w) => w.id !== widget.id);
    state.cardMap.delete(widget.id);
    state.webHostMap?.delete(widget.id);
    state.changeDotMap?.delete(widget.id);
    state.webClipUiMap?.delete(widget.id);
    state.checklistAppendMap?.delete(widget.id);
    cardEl.remove();
    syncEmptyHint(state);
    saveWidgets(state.spaceId, state.widgets);
    dispatchLayoutEvent('slate:widget-removed', { spaceId: state.spaceId, widgetId: widget.id });
    dispatchLayoutEvent('slate:layout-changed', { spaceId: state.spaceId });
  });

  titleEl.addEventListener('dblclick', (e) => {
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
      if (changed) dispatchLayoutEvent('slate:layout-changed', { spaceId: state.spaceId });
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

  headerEl.addEventListener('pointerdown', (e) => {
    if (widget.type === 'webclip' && widget.data?.hasChanges) {
      clearWebClipChanges(widget, state);
    }
    if (e.button !== 0) return;
    if (headerEl.dataset.editing === 'true') return;
    if (e.target.closest('.widget-controls, button, input')) return;

    const origCol = widget.colStart;
    const origRow = widget.rowStart;

    attachGridPointerSession({
      triggerEvent: e,
      grid: state.grid,
      cardEl,
      state,
      threshold: 4,
      activeClass: 'is-dragging',
      bodyClass: 'slate-dragging',
      computeTarget: (colDelta, rowDelta) => ({
        colStart: clamp(origCol + colDelta, 1, GRID_COLS - widget.colSpan + 1),
        rowStart: Math.max(1, origRow + rowDelta),
        colSpan: widget.colSpan,
        rowSpan: widget.rowSpan
      }),
      onCommit: (next) => {
        if (next.colStart === widget.colStart && next.rowStart === widget.rowStart) return;
        widget.colStart = next.colStart;
        widget.rowStart = next.rowStart;
        resolveCollisions(state.widgets, widget.id);
        applyAllPositions(state);
        saveWidgets(state.spaceId, state.widgets);
        dispatchLayoutEvent('slate:layout-changed', { spaceId: state.spaceId });
      }
    });
  });

  return cardEl;
}

function addWidget(spaceId, type) {
  const state = spaces.get(spaceId);
  if (!state || !WIDGET_META[type]) return;

  const meta = WIDGET_META[type];
  const existingIds = new Set(state.widgets.map((w) => w.id));
  const pos = findFreePosition(state.widgets, meta.colSpan, meta.rowSpan);
  const widget = {
    id: generateId(existingIds),
    type,
    title: meta.title,
    colStart: pos.colStart,
    rowStart: pos.rowStart,
    colSpan: meta.colSpan,
    rowSpan: meta.rowSpan,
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
  setTimeout(finishEnter, 320);
  state.cardMap.set(widget.id, cardEl);
  state.grid.appendChild(cardEl);
  saveWidgets(spaceId, state.widgets);
  cardEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  dispatchLayoutEvent('slate:layout-changed', { spaceId });
  return widget;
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
    scheduleWebPanelsSync();
    return;
  }
  existingState?.resizeObserver?.disconnect();

  container.innerHTML = '';

  const toolbar = document.createElement('div');
  toolbar.className = 'grid-toolbar';

  const defs = [
    { type: 'note', label: '+ Блокнот' },
    { type: 'checklist', label: '+ Чек-лист' },
    { type: 'webclip', label: '+ Веб-блок' },
    { type: 'shelf', label: '+ Полка' },
    { type: 'pomodoro', label: '+ Pomodoro' },
    { type: 'monitor', label: '+ Монитор' }
  ];
  for (const def of defs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'grid-add-btn';
    btn.textContent = def.label;
    btn.addEventListener('click', () => addWidget(spaceId, def.type));
    toolbar.appendChild(btn);
  }

  const routineGroup = document.createElement('div');
  routineGroup.className = 'grid-routine-group';

  const runRoutineBtn = document.createElement('button');
  runRoutineBtn.type = 'button';
  runRoutineBtn.className = 'grid-routine-run-btn';
  runRoutineBtn.title = 'Запустить рабочий сценарий вкладки';
  runRoutineBtn.textContent = '▶ Сессия';
  runRoutineBtn.addEventListener('click', () => executeSpaceRoutine(spaceId, runRoutineBtn));

  const cfgRoutineBtn = document.createElement('button');
  cfgRoutineBtn.type = 'button';
  cfgRoutineBtn.className = 'grid-routine-cfg-btn';
  cfgRoutineBtn.title = 'Настроить сценарий запуска';
  cfgRoutineBtn.setAttribute('aria-label', 'Настроить сценарий запуска');
  cfgRoutineBtn.textContent = '⚙';
  cfgRoutineBtn.addEventListener('click', () => openRoutineModal(spaceId));

  routineGroup.append(runRoutineBtn, cfgRoutineBtn);
  toolbar.appendChild(routineGroup);

  const grid = document.createElement('div');
  grid.className = 'modular-grid';

  container.append(toolbar, grid);

  const widgets = loadAndMigrateWidgets(spaceId);
  const state = {
    spaceId,
    container,
    grid,
    widgets,
    cardMap: new Map(),
    webHostMap: new Map(),
    changeDotMap: new Map(),
    webClipUiMap: new Map(),
    checklistAppendMap: new Map(),
    resizeObserver: null
  };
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
  syncEmptyHint(state);

  grid.addEventListener('scroll', scheduleWebPanelsSync, { passive: true });

  scheduleWebPanelsSync();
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