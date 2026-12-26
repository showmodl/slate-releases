import { getLang, t, onLanguageChange, getAllTranslations } from './i18n.js';

const clamp = (val, min, max) => Math.max(min, Math.min(max, val));

const shelfRegistry = new Map();
const pomoControllers = new Map();
const monitorControllers = new Map();
const deadlineControllers = new Map();

let shelfDragBound = false;
let lastHoveredShelfId = null;
let pomoStartBound = false;
let draggingShelfItem = null;
let closeActiveShelfOverlay = null;
const hydratedIconPaths = new Set();

const DOC_EXTS = new Set([
  'pdf', 'doc', 'docx', 'txt', 'md', 'rtf', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'odt'
]);
const CODE_EXTS = new Set([
  'js', 'ts', 'jsx', 'tsx', 'rs', 'py', 'html', 'css', 'json', 'toml',
  'yaml', 'yml', 'c', 'cpp', 'h', 'cs', 'go', 'java', 'ps1', 'bat', 'cmd', 'sh', 'sql', 'xml'
]);
const EXE_EXTS = new Set(['exe', 'lnk', 'msi', 'url', 'bat', 'cmd', 'appref-ms']);
const APP_SHORTCUT_EXTS = new Set(['exe', 'lnk', 'bat', 'cmd', 'appref-ms']);
const STRIP_DISPLAY_EXTS = new Set(['lnk', 'url', 'exe']);
const IMG_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif']);

const POMO_MODES = [
  { id: 'focus', labelKey: 'pomodoro.modeFocus', key: 'focusMin', min: 1, max: 180, def: 25 },
  { id: 'short', labelKey: 'pomodoro.modeShort', key: 'shortMin', min: 1, max: 60, def: 5 },
  { id: 'long', labelKey: 'pomodoro.modeLong', key: 'longMin', min: 1, max: 90, def: 15 }
];
const POMO_MODE_MAP = new Map(POMO_MODES.map((m) => [m.id, m]));

const NOISE_OPTIONS = [
  { value: 'off', labelKey: 'pomodoro.noiseOff' },
  { value: 'brown', labelKey: 'pomodoro.noiseBrown' },
  { value: 'pink', labelKey: 'pomodoro.noisePink' },
  { value: 'rain', labelKey: 'pomodoro.noiseRain' }
];
const VALID_NOISE = new Set(NOISE_OPTIONS.map((o) => o.value));

export const DEADLINE_THRESHOLD_DEFS = [
  { min: 10080, labelKey: 'deadlines.thresh7d' },
  { min: 4320, labelKey: 'deadlines.thresh3d' },
  { min: 1440, labelKey: 'deadlines.thresh1d' },
  { min: 720, labelKey: 'deadlines.thresh12h' },
  { min: 360, labelKey: 'deadlines.thresh6h' },
  { min: 180, labelKey: 'deadlines.thresh3h' },
  { min: 120, labelKey: 'deadlines.thresh2h' },
  { min: 60, labelKey: 'deadlines.thresh1h' },
  { min: 30, labelKey: 'deadlines.thresh30m' }
];
const VALID_DEADLINE_THRESHOLDS = new Set(DEADLINE_THRESHOLD_DEFS.map((d) => d.min));
const DEFAULT_DEADLINE_THRESHOLDS = DEADLINE_THRESHOLD_DEFS.map((d) => d.min);

export const DEADLINE_REMIND_BEFORE_OPTIONS = [
  { value: 0, labelKey: 'deadlines.remindOff' },
  { value: 15, labelKey: 'deadlines.remind15m' },
  { value: 60, labelKey: 'deadlines.remind1h' },
  { value: 180, labelKey: 'deadlines.remind3h' },
  { value: 1440, labelKey: 'deadlines.remind1d' },
  { value: 4320, labelKey: 'deadlines.remind3d' },
  { value: 10080, labelKey: 'deadlines.remind7d' }
];
const VALID_REMIND_BEFORE = new Set(DEADLINE_REMIND_BEFORE_OPTIONS.map((o) => o.value));

export const DEADLINE_REMIND_EVERY_OPTIONS = [
  { value: 0, labelKey: 'deadlines.everyOnce' },
  { value: 30, labelKey: 'deadlines.every30m' },
  { value: 60, labelKey: 'deadlines.every1h' },
  { value: 180, labelKey: 'deadlines.every3h' },
  { value: 1440, labelKey: 'deadlines.every1d' }
];
const VALID_REMIND_EVERY = new Set(DEADLINE_REMIND_EVERY_OPTIONS.map((o) => o.value));

export const DEADLINE_DEFAULTS_STORAGE_KEY = 'slate_deadline_notify_defaults';

export function normalizeDeadlineNotifyDefaults(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const enabled = src.enabled !== undefined ? Boolean(src.enabled) : true;
  const rawBefore = Number(src.remindBeforeMinutes);
  const remindBeforeMinutes = VALID_REMIND_BEFORE.has(rawBefore) ? rawBefore : 1440;
  const rawEvery = Number(src.remindEveryMinutes);
  const remindEveryMinutes = VALID_REMIND_EVERY.has(rawEvery) ? rawEvery : 0;
  const notifyOnExpire = src.notifyOnExpire !== undefined ? Boolean(src.notifyOnExpire) : true;
  return { enabled, remindBeforeMinutes, remindEveryMinutes, notifyOnExpire };
}

export function loadDeadlineNotifyDefaults(fallbackWidgetData = null) {
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem(DEADLINE_DEFAULTS_STORAGE_KEY);
      if (saved) return normalizeDeadlineNotifyDefaults(JSON.parse(saved));
    }
  } catch {
    // ignore storage errors
  }
  if (fallbackWidgetData && typeof fallbackWidgetData === 'object') {
    return normalizeDeadlineNotifyDefaults({
      enabled:
        fallbackWidgetData.defaultNotify !== undefined
          ? Boolean(fallbackWidgetData.defaultNotify)
          : true,
      remindBeforeMinutes: fallbackWidgetData.defaultRemindBeforeMinutes,
      remindEveryMinutes: fallbackWidgetData.defaultRemindEveryMinutes,
      notifyOnExpire: fallbackWidgetData.defaultNotifyOnExpire
    });
  }
  return normalizeDeadlineNotifyDefaults(null);
}

export function saveDeadlineNotifyDefaults(next) {
  const normalized = normalizeDeadlineNotifyDefaults(next);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(DEADLINE_DEFAULTS_STORAGE_KEY, JSON.stringify(normalized));
    }
  } catch {
    // ignore storage errors
  }
  return normalized;
}

function isLegacyCustomDeadlineItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.notifyEnabled === false || item.notifyOnExpire === false) return true;
  if (item.remindBeforeMinutes !== undefined && Number(item.remindBeforeMinutes) !== 1440) {
    return true;
  }
  if (item.remindEveryMinutes !== undefined && Number(item.remindEveryMinutes) !== 0) {
    return true;
  }
  return false;
}

export function resolveEffectiveDeadlineNotify(item, globalDefaults = null) {
  const defaults = normalizeDeadlineNotifyDefaults(globalDefaults);
  const isCustom =
    item?.customNotify === true
      ? true
      : item?.customNotify === false
        ? false
        : isLegacyCustomDeadlineItem(item);

  if (isCustom) {
    const rawBefore = Number(item.remindBeforeMinutes);
    const rawEvery = Number(item.remindEveryMinutes);
    return {
      remindBeforeMinutes: VALID_REMIND_BEFORE.has(rawBefore) ? rawBefore : 0,
      remindEveryMinutes: VALID_REMIND_EVERY.has(rawEvery) ? rawEvery : 0,
      notifyOnExpire: item.notifyOnExpire !== false
    };
  }
  if (!defaults.enabled) {
    return { remindBeforeMinutes: 0, remindEveryMinutes: 0, notifyOnExpire: false };
  }
  return {
    remindBeforeMinutes: defaults.remindBeforeMinutes,
    remindEveryMinutes: defaults.remindEveryMinutes,
    notifyOnExpire: defaults.notifyOnExpire
  };
}

function formatLocalDatePart(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function formatLocalTimePart(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function normalizeDueTime(raw, fallback = '23:59') {
  const s = String(raw ?? '').trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) return fallback;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return fallback;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function getDeadlineTimestamp(item) {
  if (!item || typeof item !== 'object') return NaN;
  if (typeof item.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.date)) {
    const [y, mo, d] = item.date.split('-').map(Number);
    const timeStr = normalizeDueTime(item.dueTime, '23:59');
    const [hh, mm] = timeStr.split(':').map(Number);
    return new Date(y, mo - 1, d, hh, mm, 0, 0).getTime();
  }
  return Date.parse(item.targetIso || '');
}

export function evaluateDeadlineScheduleItem(item, nowMs, globalDefaults = null) {
  if (!item || item.done) {
    return { action: null, nextCheckAt: null, msLeft: NaN };
  }
  const dueTs = getDeadlineTimestamp(item);
  if (!Number.isFinite(dueTs)) {
    return { action: null, nextCheckAt: null, msLeft: NaN };
  }
  const msLeft = dueTs - nowMs;
  const eff = resolveEffectiveDeadlineNotify(item, globalDefaults ?? loadDeadlineNotifyDefaults());

  if (nowMs >= dueTs) {
    if (eff.notifyOnExpire && !item.expiredNotified) {
      return { action: 'expired', nextCheckAt: null, msLeft };
    }
    return { action: null, nextCheckAt: null, msLeft };
  }

  let nextAt = eff.notifyOnExpire && !item.expiredNotified ? dueTs : null;
  const beforeMin = eff.remindBeforeMinutes;
  const everyMin = eff.remindEveryMinutes;
  const lastReminded = Number.isFinite(Number(item.lastRemindedAt)) ? Number(item.lastRemindedAt) : null;

  if (beforeMin > 0) {
    const windowStart = dueTs - beforeMin * 60_000;
    if (nowMs >= windowStart) {
      const dueNow =
        everyMin === 0
          ? !lastReminded || lastReminded < windowStart
          : !lastReminded || nowMs - lastReminded >= everyMin * 60_000;
      if (dueNow) {
        const afterNext =
          everyMin > 0 ? Math.min(dueTs, nowMs + everyMin * 60_000) : nextAt;
        return { action: 'remind', nextCheckAt: afterNext, msLeft };
      }
      if (everyMin > 0 && lastReminded) {
        const nextRepeat = lastReminded + everyMin * 60_000;
        if (nextRepeat < dueTs) {
          nextAt = nextAt === null ? nextRepeat : Math.min(nextAt, nextRepeat);
        }
      }
    } else {
      nextAt = nextAt === null ? windowStart : Math.min(nextAt, windowStart);
    }
  }

  return { action: null, nextCheckAt: nextAt, msLeft };
}

function formatCategoryName(cat) {
  if (cat?.id === 'cat-default' && getAllTranslations('shelf.defaultCategory').includes(cat.name)) {
    return t('shelf.defaultCategory');
  }
  return cat?.name || '';
}

function cleanPathString(raw) {
  return String(raw ?? '').trim().replace(/^"+|"+$/g, '').trim();
}

function isHttpUrl(str) {
  return /^https?:\/\//i.test(str);
}

function isLocalWindowsOrRelPath(str) {
  if (/^[a-zA-Z]:([\\/]|$)/.test(str)) return true;
  if (str.startsWith('\\\\') || str.startsWith('/') || /^\.\.?[\\/]/.test(str)) return true;
  return false;
}

function clampInt(val, min, max, fallback) {
  const n = Math.round(Number(val));
  return Number.isFinite(n) && n >= min ? clamp(n, min, max) : fallback;
}

function inferPathMeta(path) {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  const name = parts.length > 0 ? parts[parts.length - 1] : path;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : '';
  return { name, isDir: false, ext };
}

function stripShelfDisplayExt(name, ext, isDir) {
  if (isDir || !name) return name;
  const lowerExt = String(ext || '').toLowerCase();
  if (!STRIP_DISPLAY_EXTS.has(lowerExt)) return name;
  const dot = name.lastIndexOf('.');
  if (dot > 0) {
    const stem = name.slice(0, dot).trim();
    if (stem) return stem;
  }
  return name;
}

function deriveUrlTitle(target) {
  if (isHttpUrl(target)) {
    try {
      return new URL(target).hostname.replace(/^www\./i, '') || target;
    } catch {
      return target;
    }
  }
  return inferPathMeta(target).name;
}

export function normalizeExtraWidgetData(type, rawData, generateId) {
  if (type === 'monitor') {
    return {};
  }
  if (type === 'deadlines') {
    const defaults = loadDeadlineNotifyDefaults(rawData);
    const defaultNotify = defaults.enabled;
    const rawThresholds = Array.isArray(rawData?.defaultThresholds)
      ? rawData.defaultThresholds.map((n) => Number(n)).filter((n) => VALID_DEADLINE_THRESHOLDS.has(n))
      : null;
    const defaultThresholds =
      rawThresholds !== null ? Array.from(new Set(rawThresholds)) : [...DEFAULT_DEADLINE_THRESHOLDS];

    const now = Date.now();
    const items = Array.isArray(rawData?.items)
      ? rawData.items
          .map((item) => {
            if (!item || typeof item !== 'object') return null;
            const title = String(item.title ?? '').trim();
            const parsedLegacyMs = Date.parse(item.targetIso || '');
            const hasExplicitDate =
              typeof item.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.date);
            const date = hasExplicitDate
              ? item.date
              : Number.isFinite(parsedLegacyMs)
                ? formatLocalDatePart(parsedLegacyMs)
                : '';
            const dueTime = item.dueTime
              ? normalizeDueTime(item.dueTime, '23:59')
              : Number.isFinite(parsedLegacyMs)
                ? formatLocalTimePart(parsedLegacyMs)
                : '23:59';
            const targetMs = hasExplicitDate
              ? getDeadlineTimestamp({ date, dueTime })
              : parsedLegacyMs;
            if (!title || !Number.isFinite(targetMs)) return null;

            const legacyNotify =
              item.notifyEnabled !== undefined ? Boolean(item.notifyEnabled) : defaultNotify;
            const rawBefore = Number(item.remindBeforeMinutes);
            const remindBeforeMinutes = VALID_REMIND_BEFORE.has(rawBefore)
              ? rawBefore
              : legacyNotify
                ? 1440
                : 0;
            const rawEvery = Number(item.remindEveryMinutes);
            const remindEveryMinutes = VALID_REMIND_EVERY.has(rawEvery) ? rawEvery : 0;
            const notifyOnExpire =
              item.notifyOnExpire !== undefined ? Boolean(item.notifyOnExpire) : true;
            const customNotify =
              item.customNotify !== undefined
                ? Boolean(item.customNotify)
                : isLegacyCustomDeadlineItem(item);
            const lastRemindedAt =
              item.lastRemindedAt !== null &&
              item.lastRemindedAt !== undefined &&
              Number.isFinite(Number(item.lastRemindedAt))
                ? Number(item.lastRemindedAt)
                : null;
            const expiredNotified =
              item.expiredNotified !== undefined
                ? Boolean(item.expiredNotified)
                : targetMs <= now;

            const thresholds = Array.isArray(item.thresholds)
              ? Array.from(
                  new Set(item.thresholds.map((n) => Number(n)).filter((n) => VALID_DEADLINE_THRESHOLDS.has(n)))
                )
              : [...defaultThresholds];
            const fired = Array.isArray(item.fired)
              ? Array.from(
                  new Set(item.fired.map((n) => Number(n)).filter((n) => VALID_DEADLINE_THRESHOLDS.has(n)))
                )
              : [];

            return {
              id: typeof item.id === 'string' && item.id ? item.id : generateId(),
              title,
              date,
              dueTime,
              targetIso: new Date(targetMs).toISOString(),
              done: Boolean(item.done),
              customNotify,
              notifyEnabled: remindBeforeMinutes > 0 || notifyOnExpire,
              remindBeforeMinutes,
              remindEveryMinutes,
              notifyOnExpire,
              lastRemindedAt,
              expiredNotified,
              thresholds,
              fired
            };
          })
          .filter(Boolean)
      : [];

    return {
      defaultNotify: defaults.enabled,
      defaultRemindBeforeMinutes: defaults.remindBeforeMinutes,
      defaultRemindEveryMinutes: defaults.remindEveryMinutes,
      defaultNotifyOnExpire: defaults.notifyOnExpire,
      defaultThresholds,
      items
    };
  }
  if (type === 'shelf') {
    const rawCats = Array.isArray(rawData?.categories)
      ? rawData.categories
          .map((c) => {
            if (!c || typeof c !== 'object') return null;
            const name = String(c.name ?? '').trim().slice(0, 32);
            if (!name) return null;
            const id = typeof c.id === 'string' && c.id && c.id !== 'all' ? c.id : generateId();
            return { id, name };
          })
          .filter(Boolean)
      : [{ id: 'cat-default', name: t('shelf.defaultCategory') }];

    const seenCatIds = new Set();
    const categories = [];
    for (const cat of rawCats) {
      if (seenCatIds.has(cat.id)) continue;
      seenCatIds.add(cat.id);
      categories.push(cat);
    }

    const activeCategoryId =
      typeof rawData?.activeCategoryId === 'string' && seenCatIds.has(rawData.activeCategoryId)
        ? rawData.activeCategoryId
        : 'all';

    const items = Array.isArray(rawData?.items)
      ? rawData.items
          .map((x) => {
            if (!x || typeof x !== 'object') return null;
            const path = cleanPathString(x.path ?? x.url ?? x.target);
            if (!path) return null;
            const lowerPath = path.toLowerCase();
            const isLink =
              x.kind === 'url' ||
              x.kind === 'link' ||
              isHttpUrl(path) ||
              lowerPath.endsWith('.url');
            const isDir = !isLink && (x.kind === 'folder' || Boolean(x.isDir));
            const inferred = inferPathMeta(path);
            const ext = isLink || isDir ? '' : String(x.ext || inferred.ext || '').toLowerCase();
            const kind = isDir
              ? 'folder'
              : isLink
                ? 'link'
                : x.kind === 'app' || APP_SHORTCUT_EXTS.has(ext)
                  ? 'app'
                  : 'file';
            const fallbackName = isHttpUrl(path)
              ? deriveUrlTitle(path)
              : stripShelfDisplayExt(inferred.name, ext, isDir);
            const categoryId =
              typeof x.categoryId === 'string' && seenCatIds.has(x.categoryId)
                ? x.categoryId
                : null;
            const icon =
              typeof x.icon === 'string' && x.icon.startsWith('data:image/')
                ? x.icon
                : null;
            return {
              id: typeof x.id === 'string' && x.id ? x.id : generateId(),
              path,
              name: String(x.name ?? x.title ?? '').trim() || fallbackName || path,
              customName: String(x.customName ?? '').trim(),
              kind,
              categoryId,
              icon,
              isDir,
              ext
            };
          })
          .filter(Boolean)
      : [];
    return { categories, activeCategoryId, items };
  }

  const mode = POMO_MODE_MAP.has(rawData?.mode) ? rawData.mode : 'focus';
  const rawVol = Number(rawData?.volume);
  return {
    mode,
    focusMin: clampInt(rawData?.focusMin, 1, 180, 25),
    shortMin: clampInt(rawData?.shortMin, 1, 60, 5),
    longMin: clampInt(rawData?.longMin, 1, 90, 15),
    completedSessions: Math.max(0, Math.floor(Number(rawData?.completedSessions) || 0)),
    noiseType: VALID_NOISE.has(rawData?.noiseType) ? rawData.noiseType : 'off',
    volume: Number.isFinite(rawVol) ? clamp(rawVol, 0, 1) : 0.4,
    noiseOnlyInFocus: rawData?.noiseOnlyInFocus !== undefined ? Boolean(rawData.noiseOnlyInFocus) : true
  };
}

/* ==========================================================================
 * А) Полка (файлы, папки, программы и веб-ссылки в одном списке)
 * ========================================================================== */

function getShelfIcon(item) {
  if (item.kind === 'url' || item.kind === 'link' || isHttpUrl(item.path)) return '🌐';
  if (item.kind === 'folder' || item.isDir) return '📁';
  const ext = String(item.ext || '').toLowerCase();
  if (item.kind === 'app' || EXE_EXTS.has(ext)) return '⚙';
  if (DOC_EXTS.has(ext)) return '📄';
  if (CODE_EXTS.has(ext)) return '💻';
  if (IMG_EXTS.has(ext)) return '🖼';
  return '📎';
}

function normalizeLinkOrPathInput(raw) {
  const trimmed = cleanPathString(raw);
  if (!trimmed) return { value: '', isUrl: false };
  if (isLocalWindowsOrRelPath(trimmed)) {
    return { value: trimmed, isUrl: false };
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(trimmed)) {
    return { value: trimmed, isUrl: isHttpUrl(trimmed) };
  }
  return { value: `https://${trimmed}`, isUrl: true };
}

function itemDedupeKey(path, isUrl) {
  return isUrl ? path : path.toLowerCase();
}

function closeShelfFloatingUi() {
  if (typeof closeActiveShelfOverlay === 'function') {
    const closeFn = closeActiveShelfOverlay;
    closeActiveShelfOverlay = null;
    closeFn();
    window.syncWebviewModalOverlay?.();
  }
}

function positionFloatingEl(el, anchorX, anchorY) {
  el.style.left = `${Math.round(anchorX)}px`;
  el.style.top = `${Math.round(anchorY)}px`;
  if (typeof window.clampPopoverToViewport === 'function') {
    window.clampPopoverToViewport(el, 12);
  } else {
    const pad = 12;
    const rect = el.getBoundingClientRect();
    const left = clamp(anchorX, pad, Math.max(pad, window.innerWidth - rect.width - pad));
    const top = clamp(anchorY, pad, Math.max(pad, window.innerHeight - rect.height - pad));
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
  }
}

function findShelfAtPosition(pos) {
  if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return null;

  const activeEntries = [];
  for (const entry of shelfRegistry.values()) {
    const hitEl = entry.cardEl || entry.dropzoneEl;
    if (!hitEl.isConnected) continue;
    if (entry.cardEl?.hidden) continue;
    const view = hitEl.closest('.workspace-view');
    if (view && !view.classList.contains('active')) continue;
    activeEntries.push(entry);
  }
  if (activeEntries.length === 0) return null;

  activeEntries.sort(
    (a, b) => (Number(b.widget?.zIndex) || 0) - (Number(a.widget?.zIndex) || 0)
  );

  const hitAt = (x, y) => {
    for (const entry of activeEntries) {
      const hitEl = entry.cardEl || entry.dropzoneEl;
      const rect = hitEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
        return entry;
      }
    }
    return null;
  };

  const dpr = window.devicePixelRatio || 1;
  const scaledHit = hitAt(pos.x / dpr, pos.y / dpr);
  if (scaledHit) return scaledHit;
  return dpr !== 1 ? hitAt(pos.x, pos.y) : null;
}

function clearShelfDragHighlights(exceptId = null) {
  for (const [id, entry] of shelfRegistry.entries()) {
    if (id !== exceptId) {
      entry.dropzoneEl.classList.remove('is-drag-over');
      entry.cardEl?.classList.remove('is-shelf-drag-over');
    }
  }
}

function handleDragPayload(payload) {
  if (!payload || typeof payload !== 'object') return;
  const type = payload.type;

  if (type === 'enter' || type === 'over') {
    const matched = findShelfAtPosition(payload.position);
    clearShelfDragHighlights(matched ? matched.widget.id : null);
    if (matched) {
      matched.dropzoneEl.classList.add('is-drag-over');
      matched.cardEl?.classList.add('is-shelf-drag-over');
      lastHoveredShelfId = matched.widget.id;
    } else {
      lastHoveredShelfId = null;
    }
    return;
  }

  if (type === 'leave') {
    clearShelfDragHighlights();
    lastHoveredShelfId = null;
    return;
  }

  if (type === 'drop') {
    const target =
      findShelfAtPosition(payload.position) ||
      (lastHoveredShelfId ? shelfRegistry.get(lastHoveredShelfId) : null);
    clearShelfDragHighlights();
    lastHoveredShelfId = null;
    if (target && Array.isArray(payload.paths) && payload.paths.length > 0) {
      target.addPaths(payload.paths);
    }
  }
}

function bindGlobalShelfDragDrop() {
  if (shelfDragBound) return;

  // onDragDropEvent internally subscribes to tauri://drag-*; never attach both.
  const currentWebview = window.__TAURI__?.webview?.getCurrentWebview?.();
  if (typeof currentWebview?.onDragDropEvent === 'function') {
    shelfDragBound = true;
    currentWebview.onDragDropEvent((event) => {
      handleDragPayload(event?.payload);
    });
    return;
  }

  const listen = window.__TAURI__?.event?.listen;
  if (typeof listen !== 'function') return;
  shelfDragBound = true;

  listen('tauri://drag-enter', (event) => {
    handleDragPayload({ type: 'enter', ...(event?.payload || {}) });
  });
  listen('tauri://drag-over', (event) => {
    handleDragPayload({ type: 'over', ...(event?.payload || {}) });
  });
  listen('tauri://drag-drop', (event) => {
    handleDragPayload({ type: 'drop', ...(event?.payload || {}) });
  });
  listen('tauri://drag-leave', () => {
    handleDragPayload({ type: 'leave' });
  });
}

export function renderShelfBody(bodyEl, widget, _state, helpers) {
  bindGlobalShelfDragDrop();
  if (!Array.isArray(widget.data.categories)) {
    widget.data.categories = [{ id: 'cat-default', name: t('shelf.defaultCategory') }];
  }
  if (!widget.data.activeCategoryId) {
    widget.data.activeCategoryId = 'all';
  }

  const cardEl = bodyEl.closest('.widget-card');

  const toolbarEl = document.createElement('div');
  toolbarEl.className = 'shelf-toolbar';

  const pickFileBtn = document.createElement('button');
  pickFileBtn.type = 'button';
  pickFileBtn.className = 'shelf-action-btn';
  pickFileBtn.title = t('shelf.addFileTitle');
  pickFileBtn.textContent = t('shelf.addFile');

  const pickFolderBtn = document.createElement('button');
  pickFolderBtn.type = 'button';
  pickFolderBtn.className = 'shelf-action-btn';
  pickFolderBtn.title = t('shelf.addFolderTitle');
  pickFolderBtn.textContent = t('shelf.addFolder');

  const toggleLinkBtn = document.createElement('button');
  toggleLinkBtn.type = 'button';
  toggleLinkBtn.className = 'shelf-action-btn';
  toggleLinkBtn.title = t('shelf.addLinkTitle');
  toggleLinkBtn.textContent = t('shelf.addLink');

  toolbarEl.append(pickFileBtn, pickFolderBtn, toggleLinkBtn);

  const linkForm = document.createElement('form');
  linkForm.className = 'shelf-link-form';
  linkForm.hidden = true;

  const titleInput = document.createElement('input');
  titleInput.type = 'text';
  titleInput.className = 'shelf-link-input';
  titleInput.placeholder = t('shelf.nameOptionalPlaceholder');
  titleInput.maxLength = 64;

  const urlRow = document.createElement('div');
  urlRow.className = 'shelf-link-row';

  const targetInput = document.createElement('input');
  targetInput.type = 'text';
  targetInput.className = 'shelf-link-input';
  targetInput.placeholder = t('shelf.targetPlaceholder');

  const submitBtn = document.createElement('button');
  submitBtn.type = 'submit';
  submitBtn.className = 'shelf-link-submit';
  submitBtn.textContent = t('common.ok');

  urlRow.append(targetInput, submitBtn);
  linkForm.append(titleInput, urlRow);

  const tabsBarEl = document.createElement('div');
  tabsBarEl.className = 'shelf-tabs-bar';

  const dropzoneEl = document.createElement('div');
  dropzoneEl.className = 'shelf-dropzone';
  dropzoneEl.dataset.widgetId = widget.id;

  dropzoneEl.addEventListener('dragover', (e) => e.preventDefault());
  dropzoneEl.addEventListener('drop', (e) => e.preventDefault());

  const listEl = document.createElement('ul');
  listEl.className = 'shelf-list';

  const emptyEl = document.createElement('div');
  emptyEl.className = 'shelf-empty-hint';
  emptyEl.textContent = t('shelf.emptyAll');

  dropzoneEl.append(listEl, emptyEl);
  bodyEl.append(toolbarEl, linkForm, tabsBarEl, dropzoneEl);

  let editingCatId = null;
  let creatingCategory = false;

  const getActiveCategoryId = () => {
    const cats = widget.data.categories;
    if (widget.data.activeCategoryId !== 'all' && cats.some((c) => c.id === widget.data.activeCategoryId)) {
      return widget.data.activeCategoryId;
    }
    widget.data.activeCategoryId = 'all';
    return 'all';
  };

  const getVisibleItems = () => {
    const activeCat = getActiveCategoryId();
    if (activeCat === 'all') return widget.data.items;
    return widget.data.items.filter((item) => item.categoryId === activeCat);
  };

  const startInlineCategoryRename = (catId) => {
    editingCatId = catId;
    creatingCategory = false;
    renderTabs();
  };

  const startInlineCategoryCreate = () => {
    creatingCategory = true;
    editingCatId = null;
    renderTabs();
  };

  const openItemEditPopover = (item, anchorRect) => {
    closeShelfFloatingUi();

    const pop = document.createElement('form');
    pop.className = 'shelf-edit-popover';

    const popTitle = document.createElement('div');
    popTitle.className = 'shelf-edit-title';
    popTitle.textContent = t('shelf.itemPropsTitle');

    const nameField = document.createElement('label');
    nameField.className = 'shelf-edit-field';
    const nameLbl = document.createElement('span');
    nameLbl.textContent = t('shelf.customNameLabel');
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'shelf-link-input';
    nameInput.value = item.customName || '';
    nameInput.placeholder = item.name;
    nameInput.maxLength = 72;
    nameField.append(nameLbl, nameInput);

    const catField = document.createElement('label');
    catField.className = 'shelf-edit-field';
    const catLbl = document.createElement('span');
    catLbl.textContent = t('shelf.categoryLabel');
    const catSelect = document.createElement('select');
    catSelect.className = 'shelf-edit-select';

    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = t('shelf.noCategoryOption');
    catSelect.appendChild(noneOpt);
    for (const cat of widget.data.categories) {
      const opt = document.createElement('option');
      opt.value = cat.id;
      opt.textContent = formatCategoryName(cat);
      catSelect.appendChild(opt);
    }
    catSelect.value = item.categoryId || '';
    catField.append(catLbl, catSelect);

    let urlInput = null;
    let urlField = null;
    if (isHttpUrl(item.path)) {
      urlField = document.createElement('label');
      urlField.className = 'shelf-edit-field';
      const urlLbl = document.createElement('span');
      urlLbl.textContent = 'URL';
      urlInput = document.createElement('input');
      urlInput.type = 'text';
      urlInput.className = 'shelf-link-input';
      urlInput.value = item.path;
      urlField.append(urlLbl, urlInput);
    }

    const actions = document.createElement('div');
    actions.className = 'shelf-edit-actions';

    const saveBtn = document.createElement('button');
    saveBtn.type = 'submit';
    saveBtn.className = 'shelf-link-submit';
    saveBtn.textContent = t('common.save');

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'shelf-action-btn';
    cancelBtn.textContent = t('common.cancel');

    actions.append(saveBtn);

    if (item.customName) {
      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'shelf-action-btn';
      resetBtn.textContent = t('common.reset');
      resetBtn.title = t('shelf.resetNameTitle');
      resetBtn.addEventListener('click', () => {
        item.customName = '';
        helpers.save();
        closeShelfFloatingUi();
        renderList();
      });
      actions.append(resetBtn);
    }
    actions.append(cancelBtn);

    pop.append(popTitle, nameField, catField);
    if (urlField) pop.append(urlField);
    pop.append(actions);

    document.body.appendChild(pop);
    positionFloatingEl(pop, anchorRect.left, anchorRect.bottom + 6);
    window.syncWebviewModalOverlay?.();
    requestAnimationFrame(() => {
      if (pop.isConnected) window.clampPopoverToViewport?.(pop, 12);
    });

    const onResize = () => {
      if (document.body.classList.contains('slate-sleeping')) return;
      if (pop.isConnected) window.clampPopoverToViewport?.(pop, 12);
    };
    const teardown = () => {
      window.removeEventListener('pointerdown', onOutside, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
      pop.remove();
    };
    const onOutside = (ev) => {
      if (!pop.contains(ev.target)) closeShelfFloatingUi();
    };
    const onKey = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        closeShelfFloatingUi();
      }
    };

    closeActiveShelfOverlay = teardown;
    cancelBtn.addEventListener('click', () => closeShelfFloatingUi());
    window.addEventListener('pointerdown', onOutside, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);

    pop.addEventListener('submit', (ev) => {
      ev.preventDefault();
      item.customName = nameInput.value.trim();
      const nextCat = catSelect.value.trim();
      item.categoryId = nextCat || null;
      if (urlInput) {
        const { value, isUrl } = normalizeLinkOrPathInput(urlInput.value);
        if (value && isUrl) {
          item.path = value;
          item.name = deriveUrlTitle(value);
        }
      }
      helpers.save();
      closeShelfFloatingUi();
      renderTabs();
      renderList();
    });

    nameInput.focus();
    nameInput.select();
  };

  const openItemContextMenu = (item, clientX, clientY, anchorEl) => {
    closeShelfFloatingUi();

    const menu = document.createElement('div');
    menu.className = 'shelf-context-menu';

    const addMenuItem = (label, onClick, isDanger = false) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `shelf-context-item${isDanger ? ' is-danger' : ''}`;
      btn.textContent = label;
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeShelfFloatingUi();
        onClick();
      });
      menu.appendChild(btn);
    };

    addMenuItem(t('shelf.ctxRenameCategory'), () => {
      const rect = anchorEl.getBoundingClientRect();
      openItemEditPopover(item, rect);
    });

    if (item.customName) {
      addMenuItem(t('shelf.ctxResetName'), () => {
        item.customName = '';
        helpers.save();
        renderList();
      });
    }

    if (!isHttpUrl(item.path)) {
      addMenuItem(t('shelf.ctxRevealFolder'), () => {
        helpers.invoke('reveal_local_path', { path: item.path }).catch((err) => {
          console.warn('Slate: не удалось показать путь:', err);
        });
      });
    }

    addMenuItem(
      t('shelf.ctxRemoveFromShelf'),
      () => {
        widget.data.items = widget.data.items.filter((x) => x.id !== item.id);
        helpers.save();
        renderTabs();
        renderList();
      },
      true
    );

    document.body.appendChild(menu);
    positionFloatingEl(menu, clientX, clientY);
    window.syncWebviewModalOverlay?.();
    requestAnimationFrame(() => {
      if (menu.isConnected) window.clampPopoverToViewport?.(menu, 12);
    });

    const onResize = () => {
      if (document.body.classList.contains('slate-sleeping')) return;
      if (menu.isConnected) window.clampPopoverToViewport?.(menu, 12);
    };
    const teardown = () => {
      window.removeEventListener('pointerdown', onOutside, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
      menu.remove();
    };
    const onOutside = (ev) => {
      if (!menu.contains(ev.target)) closeShelfFloatingUi();
    };
    const onKey = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        closeShelfFloatingUi();
      }
    };

    closeActiveShelfOverlay = teardown;
    window.addEventListener('pointerdown', onOutside, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);
  };

  const launchShelfItem = (item, forceNew) => {
    helpers
      .invoke('focus_or_launch_shelf_item', { path: item.path, forceNew })
      .catch((err) => console.warn('Slate: не удалось открыть элемент полки:', err));
  };

  const renderTabs = () => {
    const activeCat = getActiveCategoryId();
    tabsBarEl.replaceChildren();

    const makeDropTarget = (tabEl, targetCatId) => {
      tabEl.addEventListener('dragover', (e) => {
        if (!draggingShelfItem || draggingShelfItem.widgetId !== widget.id) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        tabEl.classList.add('is-drop-target');
      });
      tabEl.addEventListener('dragleave', () => {
        tabEl.classList.remove('is-drop-target');
      });
      tabEl.addEventListener('drop', (e) => {
        tabEl.classList.remove('is-drop-target');
        if (!draggingShelfItem || draggingShelfItem.widgetId !== widget.id) return;
        e.preventDefault();
        e.stopPropagation();
        const moved = widget.data.items.find((x) => x.id === draggingShelfItem.itemId);
        draggingShelfItem = null;
        if (!moved) return;
        moved.categoryId = targetCatId === 'all' ? null : targetCatId;
        helpers.save();
        renderTabs();
        renderList();
      });
    };

    const allTab = document.createElement('button');
    allTab.type = 'button';
    allTab.className = `shelf-tab${activeCat === 'all' ? ' is-active' : ''}`;
    allTab.textContent = t('shelf.allTab', { count: widget.data.items.length });
    allTab.title = t('shelf.allTabTitle');
    allTab.addEventListener('click', () => {
      widget.data.activeCategoryId = 'all';
      helpers.save();
      renderTabs();
      renderList();
    });
    makeDropTarget(allTab, 'all');
    tabsBarEl.appendChild(allTab);

    for (const cat of widget.data.categories) {
      if (editingCatId === cat.id) {
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'shelf-tab-input';
        input.value = cat.name;
        input.maxLength = 32;
        let done = false;
        const finishRename = (commit) => {
          if (done) return;
          done = true;
          editingCatId = null;
          const nextName = input.value.trim();
          if (commit && nextName) {
            cat.name = nextName;
            helpers.save();
          }
          renderTabs();
        };
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            finishRename(true);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            finishRename(false);
          }
        });
        input.addEventListener('blur', () => finishRename(true));
        tabsBarEl.appendChild(input);
        requestAnimationFrame(() => {
          input.focus();
          input.select();
        });
        continue;
      }

      const catDisplayName = formatCategoryName(cat);
      const isAct = activeCat === cat.id;
      const tabEl = document.createElement('div');
      tabEl.className = `shelf-tab${isAct ? ' is-active' : ''}`;
      tabEl.title = t('shelf.catTabTitle', { name: catDisplayName });

      const nameSpan = document.createElement('span');
      nameSpan.className = 'shelf-tab-label';
      nameSpan.textContent = catDisplayName;
      tabEl.appendChild(nameSpan);

      if (isAct) {
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'shelf-tab-edit';
        editBtn.textContent = '✎';
        editBtn.title = t('shelf.renameCatTitle');
        editBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          startInlineCategoryRename(cat.id);
        });
        tabEl.appendChild(editBtn);
      }

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'shelf-tab-close';
      closeBtn.textContent = '×';
      closeBtn.title = t('shelf.deleteCatTitle');
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        widget.data.categories = widget.data.categories.filter((c) => c.id !== cat.id);
        for (const item of widget.data.items) {
          if (item.categoryId === cat.id) item.categoryId = null;
        }
        if (widget.data.activeCategoryId === cat.id) {
          widget.data.activeCategoryId = 'all';
        }
        helpers.save();
        renderTabs();
        renderList();
      });
      tabEl.appendChild(closeBtn);

      tabEl.addEventListener('click', () => {
        widget.data.activeCategoryId = cat.id;
        helpers.save();
        renderTabs();
        renderList();
      });
      tabEl.addEventListener('dblclick', (e) => {
        e.preventDefault();
        e.stopPropagation();
        startInlineCategoryRename(cat.id);
      });

      makeDropTarget(tabEl, cat.id);
      tabsBarEl.appendChild(tabEl);
    }

    if (creatingCategory) {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'shelf-tab-input';
      input.placeholder = t('shelf.catPlaceholder');
      input.maxLength = 32;
      let done = false;
      const finishCreate = (commit) => {
        if (done) return;
        done = true;
        creatingCategory = false;
        const nextName = input.value.trim();
        if (commit && nextName) {
          const existingIds = new Set(widget.data.categories.map((c) => c.id));
          const newId = helpers.generateId(existingIds);
          widget.data.categories.push({ id: newId, name: nextName });
          widget.data.activeCategoryId = newId;
          helpers.save();
        }
        renderTabs();
        renderList();
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          finishCreate(true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          finishCreate(false);
        }
      });
      input.addEventListener('blur', () => finishCreate(true));
      tabsBarEl.appendChild(input);
      requestAnimationFrame(() => input.focus());
    } else {
      const addTabBtn = document.createElement('button');
      addTabBtn.type = 'button';
      addTabBtn.className = 'shelf-tab-add';
      addTabBtn.textContent = '+';
      addTabBtn.title = t('shelf.createCatTitle');
      addTabBtn.addEventListener('click', startInlineCategoryCreate);
      tabsBarEl.appendChild(addTabBtn);
    }
  };

  const hydrateMissingItemIcon = (item, iconWrap) => {
    if (item.icon || isHttpUrl(item.path) || hydratedIconPaths.has(item.path)) return;
    hydratedIconPaths.add(item.path);
    helpers
      .invoke('inspect_shelf_path', { path: item.path })
      .then((meta) => {
        if (!meta || typeof meta !== 'object') return;
        if (typeof meta.iconDataUrl === 'string' && meta.iconDataUrl.startsWith('data:image/')) {
          item.icon = meta.iconDataUrl;
          helpers.save();
          if (iconWrap.isConnected) {
            const img = document.createElement('img');
            img.className = 'shelf-item-img';
            img.alt = '';
            img.src = meta.iconDataUrl;
            iconWrap.replaceChildren(img);
          }
        }
      })
      .catch(() => {});
  };

  const renderList = () => {
    const activeCat = getActiveCategoryId();
    const items = getVisibleItems();
    const isEmpty = items.length === 0;
    listEl.replaceChildren();

    listEl.hidden = isEmpty;
    listEl.style.display = isEmpty ? 'none' : 'flex';
    emptyEl.hidden = !isEmpty;
    emptyEl.style.display = isEmpty ? 'flex' : 'none';
    emptyEl.textContent =
      activeCat === 'all' ? t('shelf.emptyAll') : t('shelf.emptyCategory');

    if (isEmpty) return;

    for (const item of items) {
      const isWeb = isHttpUrl(item.path);
      const li = document.createElement('li');
      li.className = 'shelf-item';
      li.title = item.path;
      li.draggable = true;

      const iconWrap = document.createElement('span');
      iconWrap.className = 'shelf-item-icon';
      if (item.icon) {
        const img = document.createElement('img');
        img.className = 'shelf-item-img';
        img.alt = '';
        img.src = item.icon;
        iconWrap.appendChild(img);
      } else {
        iconWrap.textContent = getShelfIcon(item);
        hydrateMissingItemIcon(item, iconWrap);
      }

      const nameSpan = document.createElement('span');
      nameSpan.className = 'shelf-item-name';
      nameSpan.textContent = item.customName || item.name;

      const actionsEl = document.createElement('span');
      actionsEl.className = 'shelf-item-actions';

      const newWinBtn = document.createElement('button');
      newWinBtn.type = 'button';
      newWinBtn.className = 'shelf-item-btn is-new';
      newWinBtn.title = t('shelf.openNewWindowTitle');
      newWinBtn.textContent = '+';
      newWinBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        launchShelfItem(item, true);
      });
      actionsEl.appendChild(newWinBtn);

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'shelf-item-btn is-edit';
      editBtn.title = t('shelf.renameOrCatTitle');
      editBtn.textContent = '✎';
      editBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openItemEditPopover(item, li.getBoundingClientRect());
      });
      actionsEl.appendChild(editBtn);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'shelf-item-btn is-del';
      delBtn.title = t('shelf.removeFromShelfTitle');
      delBtn.textContent = '×';
      delBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        widget.data.items = widget.data.items.filter((x) => x.id !== item.id);
        helpers.save();
        renderTabs();
        renderList();
      });
      actionsEl.appendChild(delBtn);

      li.append(iconWrap, nameSpan, actionsEl);

      li.addEventListener('dragstart', (e) => {
        draggingShelfItem = { widgetId: widget.id, itemId: item.id };
        li.classList.add('is-dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', item.id);
        }
      });

      li.addEventListener('dragend', () => {
        draggingShelfItem = null;
        li.classList.remove('is-dragging');
        tabsBarEl.querySelectorAll('.is-drop-target').forEach((el) => {
          el.classList.remove('is-drop-target');
        });
      });

      li.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openItemContextMenu(item, e.clientX, e.clientY, li);
      });

      li.addEventListener('click', (e) => launchShelfItem(item, e.ctrlKey));

      listEl.appendChild(li);
    }
  };

  const addLocalPaths = async (rawPaths, customTitle = '') => {
    const existingKeys = new Set(
      widget.data.items.map((x) => itemDedupeKey(x.path, isHttpUrl(x.path)))
    );
    const candidates = [];
    for (const raw of rawPaths) {
      const cleaned = cleanPathString(raw);
      if (!cleaned) continue;
      const key = itemDedupeKey(cleaned, false);
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
      candidates.push(cleaned);
    }
    if (candidates.length === 0) return;

    const activeCat = getActiveCategoryId();
    const bindCategoryId = activeCat !== 'all' ? activeCat : null;
    const existingIds = new Set(widget.data.items.map((x) => x.id));

    for (const path of candidates) {
      let info = null;
      try {
        info = await helpers.invoke('inspect_shelf_path', { path });
      } catch {
        info = null;
      }
      const fallback = inferPathMeta(path);
      const id = helpers.generateId(existingIds);
      existingIds.add(id);

      const kind =
        info && typeof info.kind === 'string'
          ? info.kind
          : fallback.ext && APP_SHORTCUT_EXTS.has(fallback.ext)
            ? 'app'
            : 'file';
      const isDir = kind === 'folder';
      const name = String(info?.name || stripShelfDisplayExt(fallback.name, fallback.ext, isDir) || path).trim();
      const customName = candidates.length === 1 && customTitle.trim() ? customTitle.trim() : '';
      const icon =
        typeof info?.iconDataUrl === 'string' && info.iconDataUrl.startsWith('data:image/')
          ? info.iconDataUrl
          : null;

      widget.data.items.push({
        id,
        path,
        name,
        customName,
        kind,
        categoryId: bindCategoryId,
        icon,
        isDir,
        ext: fallback.ext
      });
    }

    helpers.save();
    renderTabs();
    renderList();
  };

  const addUrlItem = (url, customTitle = '') => {
    const existingKeys = new Set(
      widget.data.items.map((x) => itemDedupeKey(x.path, isHttpUrl(x.path)))
    );
    if (existingKeys.has(itemDedupeKey(url, true))) return;

    const activeCat = getActiveCategoryId();
    const existingIds = new Set(widget.data.items.map((x) => x.id));
    const derivedName = deriveUrlTitle(url);
    widget.data.items.push({
      id: helpers.generateId(existingIds),
      path: url,
      name: derivedName,
      customName: customTitle.trim(),
      kind: 'link',
      categoryId: activeCat !== 'all' ? activeCat : null,
      icon: null,
      isDir: false,
      ext: ''
    });
    helpers.save();
    renderTabs();
    renderList();
  };

  pickFileBtn.addEventListener('click', async () => {
    if (pickFileBtn.disabled) return;
    pickFileBtn.disabled = true;
    try {
      const picked = await helpers.invoke('pick_local_files');
      if (Array.isArray(picked) && picked.length > 0) {
        await addLocalPaths(picked);
      }
    } catch (err) {
      console.error('Slate: диалог выбора файлов завершился с ошибкой:', err);
    } finally {
      pickFileBtn.disabled = false;
    }
  });

  pickFolderBtn.addEventListener('click', async () => {
    if (pickFolderBtn.disabled) return;
    pickFolderBtn.disabled = true;
    try {
      const folder = await helpers.invoke('pick_local_folder');
      if (typeof folder === 'string' && folder.trim()) {
        await addLocalPaths([folder]);
      }
    } catch (err) {
      console.error('Slate: диалог выбора папки завершился с ошибкой:', err);
    } finally {
      pickFolderBtn.disabled = false;
    }
  });

  toggleLinkBtn.addEventListener('click', () => {
    const nextHidden = !linkForm.hidden;
    linkForm.hidden = nextHidden;
    toggleLinkBtn.classList.toggle('active', !nextHidden);
    if (!nextHidden) {
      targetInput.focus();
    }
  });

  linkForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const { value, isUrl } = normalizeLinkOrPathInput(targetInput.value);
    if (!value) {
      targetInput.focus();
      return;
    }
    const customName = titleInput.value.trim();
    titleInput.value = '';
    targetInput.value = '';
    linkForm.hidden = true;
    toggleLinkBtn.classList.remove('active');

    if (isUrl) {
      addUrlItem(value, customName);
    } else {
      await addLocalPaths([value], customName);
    }
  });

  linkForm.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      linkForm.hidden = true;
      toggleLinkBtn.classList.remove('active');
    }
  });

  const refreshLang = () => {
    pickFileBtn.title = t('shelf.addFileTitle');
    pickFileBtn.textContent = t('shelf.addFile');
    pickFolderBtn.title = t('shelf.addFolderTitle');
    pickFolderBtn.textContent = t('shelf.addFolder');
    toggleLinkBtn.title = t('shelf.addLinkTitle');
    toggleLinkBtn.textContent = t('shelf.addLink');
    titleInput.placeholder = t('shelf.nameOptionalPlaceholder');
    targetInput.placeholder = t('shelf.targetPlaceholder');
    submitBtn.textContent = t('common.ok');
    if (!tabsBarEl.querySelector('input')) {
      renderTabs();
    }
    renderList();
  };

  shelfRegistry.set(widget.id, {
    widget,
    cardEl,
    dropzoneEl,
    addPaths: (paths) => addLocalPaths(paths),
    refreshLang
  });
  renderTabs();
  renderList();
}

/* ==========================================================================
 * Б) Pomodoro + офлайн-генератор шума (Web Audio API)
 * ========================================================================== */

function formatSeconds(sec) {
  const s = Math.max(0, Math.ceil(sec));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function ensureAudioContext(ctrl) {
  if (!ctrl.audioCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    ctrl.audioCtx = new AudioCtx();
  }
  if (ctrl.audioCtx.state === 'suspended') {
    ctrl.audioCtx.resume().catch(() => {});
  }
  return ctrl.audioCtx;
}

function buildNoiseBuffer(ctx, type) {
  const seconds = 3;
  const sampleRate = ctx.sampleRate;
  const length = Math.floor(sampleRate * seconds);
  const buffer = ctx.createBuffer(1, length, sampleRate);
  const data = buffer.getChannelData(0);

  if (type === 'brown') {
    let last = 0;
    for (let i = 0; i < length; i++) {
      const white = Math.random() * 2 - 1;
      last = (last + 0.02 * white) / 1.02;
      data[i] = clamp(last * 3.2, -1, 1);
    }
  } else {
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < length; i++) {
      const white = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      const pink = b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362;
      b6 = white * 0.115926;
      const sample = type === 'rain' ? pink * 0.09 + white * 0.12 : pink * 0.11;
      data[i] = clamp(sample, -1, 1);
    }
  }

  // Short crossfade at loop seam so repeating never clicks.
  const fade = Math.min(Math.floor(sampleRate * 0.15), Math.floor(length / 4));
  for (let i = 0; i < fade; i++) {
    const t = i / fade;
    data[i] = data[i] * t + data[length - fade + i] * (1 - t);
  }
  return buffer;
}

function stopNoiseNodes(ctrl) {
  try {
    ctrl.sourceNode?.stop();
  } catch {
    // ignore already stopped
  }
  try {
    ctrl.lfoNode?.stop();
  } catch {
    // ignore already stopped
  }
  ctrl.sourceNode?.disconnect();
  ctrl.lfoNode?.disconnect();
  ctrl.filterNode?.disconnect();
  ctrl.lfoGain?.disconnect();
  ctrl.modGain?.disconnect();
  ctrl.masterGain?.disconnect();

  ctrl.sourceNode = null;
  ctrl.lfoNode = null;
  ctrl.filterNode = null;
  ctrl.lfoGain = null;
  ctrl.modGain = null;
  ctrl.masterGain = null;
  ctrl.activeNoiseType = 'off';
}

function syncPomodoroNoise(ctrl, data) {
  const shouldPlay =
    data.noiseType !== 'off' &&
    (!data.noiseOnlyInFocus || (ctrl.running && data.mode === 'focus'));

  if (!shouldPlay) {
    stopNoiseNodes(ctrl);
    return;
  }

  if (ctrl.activeNoiseType === data.noiseType && ctrl.masterGain) {
    ctrl.masterGain.gain.setTargetAtTime(data.volume, ctrl.audioCtx.currentTime, 0.04);
    return;
  }

  stopNoiseNodes(ctrl);
  const ctx = ensureAudioContext(ctrl);
  if (!ctx) return;

  const source = ctx.createBufferSource();
  source.buffer = buildNoiseBuffer(ctx, data.noiseType);
  source.loop = true;

  const filter = ctx.createBiquadFilter();
  const masterGain = ctx.createGain();
  masterGain.gain.value = data.volume;

  if (data.noiseType === 'brown') {
    filter.type = 'lowpass';
    filter.frequency.value = 420;
    source.connect(filter);
    filter.connect(masterGain);
  } else if (data.noiseType === 'pink') {
    filter.type = 'lowpass';
    filter.frequency.value = 1900;
    source.connect(filter);
    filter.connect(masterGain);
  } else {
    filter.type = 'bandpass';
    filter.frequency.value = 1150;
    filter.Q.value = 0.55;

    const modGain = ctx.createGain();
    modGain.gain.value = 0.78;

    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 0.17;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = 0.22;

    lfo.connect(lfoGain);
    lfoGain.connect(modGain.gain);
    source.connect(filter);
    filter.connect(modGain);
    modGain.connect(masterGain);
    lfo.start();

    ctrl.lfoNode = lfo;
    ctrl.lfoGain = lfoGain;
    ctrl.modGain = modGain;
  }

  masterGain.connect(ctx.destination);
  source.start();

  ctrl.sourceNode = source;
  ctrl.filterNode = filter;
  ctrl.masterGain = masterGain;
  ctrl.activeNoiseType = data.noiseType;
}

function playPomodoroChime(ctrl) {
  const ctx = ensureAudioContext(ctrl);
  if (!ctx) return;

  const notes = [523.25, 659.25];
  const baseTime = ctx.currentTime;
  notes.forEach((freq, idx) => {
    const start = baseTime + idx * 0.16;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, start);
    gain.gain.setValueAtTime(0.001, start);
    gain.gain.exponentialRampToValueAtTime(0.14, start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.45);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(start);
    osc.stop(start + 0.48);
  });
}

function bindGlobalPomodoroStart() {
  if (pomoStartBound) return;
  pomoStartBound = true;
  const triggerStart = (spaceId) => {
    if (!spaceId) return;
    for (const [id, ctrl] of pomoControllers.entries()) {
      if (ctrl.bodyEl && !ctrl.bodyEl.isConnected) {
        cleanupWidgetResources(id);
        continue;
      }
      if (ctrl.spaceId === spaceId && typeof ctrl.startFocus === 'function') {
        ctrl.startFocus();
      }
    }
  };
  window.addEventListener('slate:start-pomodoro', (e) => {
    triggerStart(e.detail?.spaceId);
  });
  window.addEventListener('slate:pomodoro-control', (e) => {
    if (e.detail?.action === 'start') {
      triggerStart(e.detail?.spaceId);
    }
  });
}

export function renderPomodoroBody(bodyEl, widget, state, helpers) {
  cleanupWidgetResources(widget.id);
  bindGlobalPomodoroStart();

  const getModeDurationSec = (modeId) => {
    const def = POMO_MODE_MAP.get(modeId) || POMO_MODES[0];
    return clampInt(widget.data[def.key], def.min, def.max, def.def) * 60;
  };

  const ctrl = {
    spaceId: state?.spaceId || '',
    bodyEl,
    intervalId: null,
    completeTimeoutId: null,
    running: false,
    endTime: 0,
    totalSec: getModeDurationSec(widget.data.mode),
    remainingSec: getModeDurationSec(widget.data.mode),
    audioCtx: null,
    sourceNode: null,
    lfoNode: null,
    filterNode: null,
    lfoGain: null,
    modGain: null,
    masterGain: null,
    activeNoiseType: 'off',
    startFocus: null
  };
  pomoControllers.set(widget.id, ctrl);

  const modesRow = document.createElement('div');
  modesRow.className = 'pomo-modes';

  const modeBtns = new Map();
  for (const modeDef of POMO_MODES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pomo-mode-btn';
    btn.textContent = t(modeDef.labelKey);
    modeBtns.set(modeDef.id, btn);
    modesRow.appendChild(btn);
  }

  const minWrap = document.createElement('label');
  minWrap.className = 'pomo-min-wrap';
  minWrap.title = t('pomodoro.durationTitle');
  const minInput = document.createElement('input');
  minInput.type = 'number';
  minInput.className = 'pomo-min-input';
  const minUnit = document.createElement('span');
  minUnit.textContent = t('pomodoro.minShort');
  minWrap.append(minInput, minUnit);
  modesRow.appendChild(minWrap);

  const centerEl = document.createElement('div');
  centerEl.className = 'pomo-center';

  const clockEl = document.createElement('div');
  clockEl.className = 'pomo-clock';

  const metaEl = document.createElement('div');
  metaEl.className = 'pomo-meta';

  const progressBar = document.createElement('div');
  progressBar.className = 'pomo-progress-bar';
  const progressFill = document.createElement('div');
  progressFill.className = 'pomo-progress-fill';
  progressBar.appendChild(progressFill);

  const controlsEl = document.createElement('div');
  controlsEl.className = 'pomo-controls';

  const startBtn = document.createElement('button');
  startBtn.type = 'button';
  startBtn.className = 'pomo-btn pomo-btn-primary';

  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.className = 'pomo-btn';
  resetBtn.textContent = t('pomodoro.resetBtn');

  controlsEl.append(startBtn, resetBtn);
  centerEl.append(clockEl, metaEl, progressBar, controlsEl);

  const noiseBox = document.createElement('div');
  noiseBox.className = 'pomo-noise-box';

  const noiseRow = document.createElement('div');
  noiseRow.className = 'pomo-noise-row';

  const noiseSelect = document.createElement('select');
  noiseSelect.className = 'pomo-noise-select';
  for (const optDef of NOISE_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = optDef.value;
    opt.textContent = t(optDef.labelKey);
    noiseSelect.appendChild(opt);
  }
  noiseSelect.value = widget.data.noiseType;

  const volInput = document.createElement('input');
  volInput.type = 'range';
  volInput.className = 'pomo-volume';
  volInput.min = '0';
  volInput.max = '1';
  volInput.step = '0.02';
  volInput.title = t('pomodoro.noiseVolumeTitle');
  volInput.value = String(widget.data.volume);

  noiseRow.append(noiseSelect, volInput);

  const onlyFocusLabel = document.createElement('label');
  onlyFocusLabel.className = 'pomo-only-focus';
  const onlyFocusCb = document.createElement('input');
  onlyFocusCb.type = 'checkbox';
  onlyFocusCb.checked = Boolean(widget.data.noiseOnlyInFocus);
  const onlyFocusText = document.createElement('span');
  onlyFocusText.textContent = t('pomodoro.onlyInFocus');
  onlyFocusLabel.append(onlyFocusCb, onlyFocusText);

  noiseBox.append(noiseRow, onlyFocusLabel);
  bodyEl.append(modesRow, centerEl, noiseBox);

  const syncUi = () => {
    const activeDef = POMO_MODE_MAP.get(widget.data.mode) || POMO_MODES[0];
    for (const [id, btn] of modeBtns.entries()) {
      btn.classList.toggle('active', id === widget.data.mode);
    }
    minInput.min = String(activeDef.min);
    minInput.max = String(activeDef.max);
    minInput.value = String(widget.data[activeDef.key]);

    clockEl.textContent = formatSeconds(ctrl.remainingSec);
    metaEl.textContent = t('pomodoro.sessionsCount', { count: widget.data.completedSessions });
    const doneRatio =
      ctrl.totalSec > 0 ? clamp((ctrl.totalSec - ctrl.remainingSec) / ctrl.totalSec, 0, 1) : 0;
    progressFill.style.width = `${Math.round(doneRatio * 100)}%`;
    startBtn.textContent = ctrl.running ? t('pomodoro.pauseBtn') : t('pomodoro.startBtn');
  };

  ctrl.refreshLang = () => {
    for (const modeDef of POMO_MODES) {
      const btn = modeBtns.get(modeDef.id);
      if (btn) btn.textContent = t(modeDef.labelKey);
    }
    minWrap.title = t('pomodoro.durationTitle');
    minUnit.textContent = t('pomodoro.minShort');
    resetBtn.textContent = t('pomodoro.resetBtn');
    Array.from(noiseSelect.options).forEach((opt) => {
      const def = NOISE_OPTIONS.find((o) => o.value === opt.value);
      if (def) opt.textContent = t(def.labelKey);
    });
    volInput.title = t('pomodoro.noiseVolumeTitle');
    onlyFocusText.textContent = t('pomodoro.onlyInFocus');
    syncUi();
  };

  const stopInterval = () => {
    if (ctrl.intervalId !== null) {
      clearInterval(ctrl.intervalId);
      ctrl.intervalId = null;
    }
    if (ctrl.completeTimeoutId !== null) {
      clearTimeout(ctrl.completeTimeoutId);
      ctrl.completeTimeoutId = null;
    }
  };

  const switchMode = (nextMode) => {
    stopInterval();
    ctrl.running = false;
    widget.data.mode = nextMode;
    ctrl.totalSec = getModeDurationSec(nextMode);
    ctrl.remainingSec = ctrl.totalSec;
    helpers.save();
    syncUi();
    syncPomodoroNoise(ctrl, widget.data);
  };

  const onIntervalComplete = () => {
    const wasRunning = ctrl.running;
    stopInterval();
    if (!wasRunning) return;
    ctrl.running = false;
    playPomodoroChime(ctrl);

    const finishedMode = widget.data.mode;
    let toastTitle = '';
    let toastSub = '';

    if (finishedMode === 'focus') {
      widget.data.completedSessions += 1;
      const nextMode = widget.data.completedSessions % 4 === 0 ? 'long' : 'short';
      const nextDef = POMO_MODE_MAP.get(nextMode) || POMO_MODES[1];
      const nextMin = clampInt(widget.data[nextDef.key], nextDef.min, nextDef.max, nextDef.def);
      toastTitle = t('pomodoro.toastFocusDoneTitle');
      toastSub = t(
        nextMode === 'long' ? 'pomodoro.toastNextLongSub' : 'pomodoro.toastNextShortSub',
        { min: nextMin },
      );
      switchMode(nextMode);
    } else {
      const focusDef = POMO_MODES[0];
      const focusMin = clampInt(widget.data[focusDef.key], focusDef.min, focusDef.max, focusDef.def);
      toastTitle = t(
        finishedMode === 'long' ? 'pomodoro.toastLongDoneTitle' : 'pomodoro.toastBreakDoneTitle',
      );
      toastSub = t('pomodoro.toastNextFocusSub', { min: focusMin });
      switchMode('focus');
    }

    window.__TAURI__?.core
      ?.invoke?.('push_pomodoro_toast', {
        phase: finishedMode,
        title: toastTitle,
        subtitle: toastSub,
      })
      ?.catch?.(() => {});
  };

  for (const [modeId, btn] of modeBtns.entries()) {
    btn.addEventListener('click', () => {
      if (modeId !== widget.data.mode) {
        switchMode(modeId);
      }
    });
  }

  minInput.addEventListener('change', () => {
    const def = POMO_MODE_MAP.get(widget.data.mode) || POMO_MODES[0];
    const nextMin = clampInt(minInput.value, def.min, def.max, def.def);
    widget.data[def.key] = nextMin;
    minInput.value = String(nextMin);
    if (!ctrl.running) {
      ctrl.totalSec = nextMin * 60;
      ctrl.remainingSec = ctrl.totalSec;
    }
    helpers.save();
    syncUi();
  });

  const beginTimer = () => {
    if (ctrl.remainingSec <= 0) {
      ctrl.totalSec = getModeDurationSec(widget.data.mode);
      ctrl.remainingSec = ctrl.totalSec;
    }
    ctrl.running = true;
    ctrl.endTime = Date.now() + ctrl.remainingSec * 1000;
    syncUi();
    syncPomodoroNoise(ctrl, widget.data);

    stopInterval();
    ctrl.completeTimeoutId = setTimeout(() => {
      ctrl.completeTimeoutId = null;
      if (ctrl.running && Date.now() >= ctrl.endTime) {
        ctrl.remainingSec = 0;
        syncUi();
        onIntervalComplete();
      }
    }, Math.max(50, ctrl.endTime - Date.now() + 20));
    ctrl.intervalId = setInterval(() => {
      const left = Math.ceil((ctrl.endTime - Date.now()) / 1000);
      if (left <= 0) {
        ctrl.remainingSec = 0;
        syncUi();
        onIntervalComplete();
      } else if (left !== ctrl.remainingSec) {
        ctrl.remainingSec = left;
        if (!document.body.classList.contains('slate-sleeping')) {
          syncUi();
        }
      }
    }, 250);
  };

  if (ctrl.onSleepChanged) {
    window.removeEventListener('slate:sleep-changed', ctrl.onSleepChanged);
  }
  ctrl.onSleepChanged = (e) => {
    if (!e.detail?.sleeping && ctrl.running) {
      const left = Math.max(0, Math.ceil((ctrl.endTime - Date.now()) / 1000));
      ctrl.remainingSec = left;
      syncUi();
      if (left <= 0) {
        onIntervalComplete();
      }
    }
  };
  window.addEventListener('slate:sleep-changed', ctrl.onSleepChanged);

  ctrl.startFocus = () => {
    if (widget.data.mode !== 'focus') {
      switchMode('focus');
    }
    if (!ctrl.running) {
      beginTimer();
    }
  };

  startBtn.addEventListener('click', () => {
    if (ctrl.running) {
      ctrl.remainingSec = Math.max(0, Math.ceil((ctrl.endTime - Date.now()) / 1000));
      ctrl.running = false;
      stopInterval();
      syncUi();
      syncPomodoroNoise(ctrl, widget.data);
      return;
    }
    beginTimer();
  });

  resetBtn.addEventListener('click', () => {
    stopInterval();
    ctrl.running = false;
    ctrl.totalSec = getModeDurationSec(widget.data.mode);
    ctrl.remainingSec = ctrl.totalSec;
    syncUi();
    syncPomodoroNoise(ctrl, widget.data);
  });

  noiseSelect.addEventListener('change', () => {
    widget.data.noiseType = VALID_NOISE.has(noiseSelect.value) ? noiseSelect.value : 'off';
    helpers.save();
    syncPomodoroNoise(ctrl, widget.data);
  });

  volInput.addEventListener('input', () => {
    widget.data.volume = clamp(Number(volInput.value) || 0, 0, 1);
    helpers.save();
    syncPomodoroNoise(ctrl, widget.data);
  });

  onlyFocusCb.addEventListener('change', () => {
    widget.data.noiseOnlyInFocus = onlyFocusCb.checked;
    helpers.save();
    syncPomodoroNoise(ctrl, widget.data);
  });

  syncUi();
}

/* ==========================================================================
 * В) Монитор ПК (CPU, RAM, GPU, температура, VRAM)
 * ========================================================================== */

function formatShortGpuName(name) {
  return String(name || 'GPU')
    .replace(/^NVIDIA\s+GeForce\s+/i, '')
    .replace(/^AMD\s+Radeon\s+/i, '')
    .trim();
}

function setTempBadge(el, temp) {
  if (typeof temp !== 'number' || !Number.isFinite(temp)) {
    el.hidden = true;
    el.textContent = '';
    el.classList.remove('is-cool', 'is-warm', 'is-hot');
    return;
  }
  const rounded = Math.round(temp);
  el.hidden = false;
  el.textContent = `${rounded}°C`;
  el.classList.remove('is-cool', 'is-warm', 'is-hot');
  if (rounded >= 80) {
    el.classList.add('is-hot');
  } else if (rounded >= 65) {
    el.classList.add('is-warm');
  } else {
    el.classList.add('is-cool');
  }
}

function createMonitorRow(labelText, barClass) {
  const row = document.createElement('div');
  row.className = 'mon-row';

  const head = document.createElement('div');
  head.className = 'mon-head';

  const label = document.createElement('span');
  label.className = 'mon-label';
  label.textContent = labelText;

  const right = document.createElement('div');
  right.className = 'mon-right';

  const temp = document.createElement('span');
  temp.className = 'mon-temp';
  temp.hidden = true;

  const val = document.createElement('span');
  val.className = 'mon-val';
  val.textContent = '—';

  right.append(temp, val);
  head.append(label, right);

  const bar = document.createElement('div');
  bar.className = 'mon-bar';
  const fill = document.createElement('div');
  fill.className = `mon-fill ${barClass}`;
  bar.appendChild(fill);

  row.append(head, bar);
  return { row, label, temp, val, fill };
}

export function renderMonitorBody(bodyEl, widget, _state, helpers) {
  cleanupWidgetResources(widget.id);

  const wrap = document.createElement('div');
  wrap.className = 'mon-wrap';

  const cpu = createMonitorRow('CPU', 'is-cpu');
  const ram = createMonitorRow('RAM', 'is-ram');
  const gpuSection = document.createElement('div');
  gpuSection.className = 'mon-gpu-group';
  const gpu = createMonitorRow('GPU', 'is-gpu');
  const vram = createMonitorRow('VRAM', 'is-vram');
  gpuSection.append(gpu.row, vram.row);
  gpuSection.hidden = true;

  wrap.append(cpu.row, ram.row, gpuSection);
  bodyEl.appendChild(wrap);

  let inFlight = false;
  let lastStats = null;
  const renderStats = (stats) => {
    if (!stats || typeof stats !== 'object' || !bodyEl.isConnected) return;
    lastStats = stats;

    const cpuPct = Math.round(clamp(Number(stats.cpuUsage) || 0, 0, 100));
    cpu.val.textContent = `${cpuPct}%`;
    cpu.fill.style.width = `${cpuPct}%`;
    setTempBadge(cpu.temp, stats.cpuTemp);

    const ramUsed = Number(stats.ramUsedGb) || 0;
    const ramTotal = Number(stats.ramTotalGb) || 0;
    const ramPct = Math.round(clamp(Number(stats.ramPercent) || 0, 0, 100));
    ram.val.textContent = t('monitor.ramFormat', {
      used: ramUsed.toFixed(1),
      total: ramTotal.toFixed(1),
      percent: ramPct
    });
    ram.fill.style.width = `${ramPct}%`;

    const hasGpu = Boolean(stats.gpuName) || typeof stats.gpuUsage === 'number';
    gpuSection.hidden = !hasGpu;
    if (hasGpu) {
      const shortName = formatShortGpuName(stats.gpuName);
      gpu.label.textContent = shortName || 'GPU';
      gpu.label.title = stats.gpuName || 'GPU';

      if (typeof stats.gpuUsage === 'number') {
        const gPct = Math.round(clamp(stats.gpuUsage, 0, 100));
        gpu.val.textContent = `${gPct}%`;
        gpu.fill.style.width = `${gPct}%`;
      } else {
        gpu.val.textContent = '—';
        gpu.fill.style.width = '0%';
      }
      setTempBadge(gpu.temp, stats.gpuTemp);

      const hasVram = typeof stats.vramUsedGb === 'number' && typeof stats.vramTotalGb === 'number' && stats.vramTotalGb > 0;
      vram.row.hidden = !hasVram;
      if (hasVram) {
        const vPct = Math.round(clamp((stats.vramUsedGb / stats.vramTotalGb) * 100, 0, 100));
        vram.val.textContent = t('monitor.vramFormat', {
          used: stats.vramUsedGb.toFixed(1),
          total: stats.vramTotalGb.toFixed(1)
        });
        vram.fill.style.width = `${vPct}%`;
      }
    }
  };
  const pollStats = async () => {
    if (inFlight || !bodyEl.isConnected) return;
    if (document.visibilityState !== 'visible' || document.body.classList.contains('slate-sleeping')) return;
    const view = bodyEl.closest('.workspace-view');
    if (view && !view.classList.contains('active')) return;

    inFlight = true;
    try {
      const stats = await helpers.invoke('get_system_stats');
      renderStats(stats);
    } catch {
      // ignore transient IPC error
    } finally {
      inFlight = false;
    }
  };

  let intervalId = null;
  const startPoll = () => {
    if (intervalId !== null || document.body.classList.contains('slate-sleeping')) return;
    intervalId = setInterval(pollStats, 2000);
  };
  const stopPoll = () => {
    if (intervalId !== null) {
      clearInterval(intervalId);
      intervalId = null;
    }
  };
  const onWake = () => {
    if (document.body.classList.contains('slate-sleeping')) return;
    startPoll();
    pollStats();
  };
  const onSleepChanged = (e) => {
    if (e.detail?.sleeping) {
      stopPoll();
    } else {
      startPoll();
      pollStats();
    }
  };

  window.addEventListener('slate:workspace-changed', onWake);
  document.addEventListener('visibilitychange', onWake);
  window.addEventListener('slate:sleep-changed', onSleepChanged);

  const refreshLang = () => {
    if (lastStats) renderStats(lastStats);
  };
  monitorControllers.set(widget.id, { stopPoll, onWake, onSleepChanged, refreshLang });
  startPoll();
  pollStats();
}

/* ==========================================================================
 * Г) Трекер дедлайнов с обратным отсчётом и боковыми уведомлениями
 * ========================================================================== */

export function formatDeadlineCountdown(msLeft) {
  if (!Number.isFinite(msLeft) || msLeft <= 0) return t('deadlines.timeUpBadge');
  const totalSec = Math.floor(msLeft / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const p = (n) => String(n).padStart(2, '0');

  if (days >= 3) return t('deadlines.fmtDaysHours', { days, hours });
  if (days >= 1) return t('deadlines.fmtDaysHoursMins', { days, hours: p(hours), mins: p(mins) });
  return `${p(hours)}:${p(mins)}:${p(secs)}`;
}

function getDeadlineUrgency(item, nowMs) {
  if (item.done) return 'done';
  const msLeft = getDeadlineTimestamp(item) - nowMs;
  if (!Number.isFinite(msLeft) || msLeft <= 0) return 'expired';
  if (msLeft < 24 * 3600_000) return 'critical';
  if (msLeft < 72 * 3600_000) return 'warn';
  return 'calm';
}

function notifyDeadlinesChanged() {
  window.dispatchEvent(new CustomEvent('slate:deadlines-changed'));
}

function toDatetimeLocalValue(isoOrMs) {
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function defaultTomorrowDatetimeValue() {
  const d = new Date(Date.now() + 24 * 3600_000);
  d.setHours(18, 0, 0, 0);
  return toDatetimeLocalValue(d.getTime());
}

function premarkPassedThresholds(targetMs, thresholds) {
  const minsLeft = (targetMs - Date.now()) / 60000;
  return thresholds.filter((t) => minsLeft <= t);
}

export function renderDeadlinesBody(bodyEl, widget, state, helpers) {
  const prevCtrl = deadlineControllers.get(widget.id);
  if (prevCtrl) {
    prevCtrl.stopTick?.();
    if (prevCtrl.intervalId != null) clearInterval(prevCtrl.intervalId);
    window.removeEventListener('slate:deadlines-fired', prevCtrl.onFired);
    if (prevCtrl.onSleepChanged) window.removeEventListener('slate:sleep-changed', prevCtrl.onSleepChanged);
    deadlineControllers.delete(widget.id);
  }

  const root = document.createElement('div');
  root.className = 'deadlines-wrap';

  const toolbar = document.createElement('div');
  toolbar.className = 'deadlines-toolbar';

  const addToggleBtn = document.createElement('button');
  addToggleBtn.type = 'button';
  addToggleBtn.className = 'shelf-action-btn deadlines-add-btn';
  addToggleBtn.textContent = t('deadlines.addBtn');

  const notifBtn = document.createElement('button');
  notifBtn.type = 'button';
  notifBtn.className = 'shelf-action-btn deadlines-notif-btn';
  notifBtn.textContent = t('deadlines.notificationsBtn');
  notifBtn.title = t('deadlines.notificationsTitle');

  toolbar.append(addToggleBtn, notifBtn);

  // Collapsible unified notification defaults
  const notifPanel = document.createElement('div');
  notifPanel.className = 'deadlines-settings-panel';
  notifPanel.hidden = true;

  const masterLabel = document.createElement('label');
  masterLabel.className = 'deadlines-check-label';
  const masterCheck = document.createElement('input');
  masterCheck.type = 'checkbox';
  const masterSpan = document.createElement('span');
  masterSpan.textContent = t('deadlines.notifyMasterLabel');
  masterLabel.append(masterCheck, masterSpan);

  const defRemindRow = document.createElement('div');
  defRemindRow.className = 'deadlines-form-row';

  const defBeforeWrap = document.createElement('label');
  defBeforeWrap.className = 'deadlines-field';
  const defBeforeLbl = document.createElement('span');
  defBeforeLbl.className = 'deadlines-field-label';
  const defBeforeSelect = document.createElement('select');
  defBeforeSelect.className = 'deadlines-select';
  for (const optDef of DEADLINE_REMIND_BEFORE_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = String(optDef.value);
    opt.textContent = t(optDef.labelKey);
    defBeforeSelect.appendChild(opt);
  }
  defBeforeWrap.append(defBeforeLbl, defBeforeSelect);

  const defEveryWrap = document.createElement('label');
  defEveryWrap.className = 'deadlines-field';
  const defEveryLbl = document.createElement('span');
  defEveryLbl.className = 'deadlines-field-label';
  const defEverySelect = document.createElement('select');
  defEverySelect.className = 'deadlines-select';
  for (const optDef of DEADLINE_REMIND_EVERY_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = String(optDef.value);
    opt.textContent = t(optDef.labelKey);
    defEverySelect.appendChild(opt);
  }
  defEveryWrap.append(defEveryLbl, defEverySelect);
  defRemindRow.append(defBeforeWrap, defEveryWrap);

  const defExpireLabel = document.createElement('label');
  defExpireLabel.className = 'deadlines-check-label';
  const defExpireCheck = document.createElement('input');
  defExpireCheck.type = 'checkbox';
  const defExpireText = document.createElement('span');
  defExpireLabel.append(defExpireCheck, defExpireText);

  const syncNotifUi = () => {
    notifBtn.classList.toggle('is-active', !notifPanel.hidden);
    const defaults = loadDeadlineNotifyDefaults(widget.data);
    masterCheck.checked = defaults.enabled;
    defBeforeSelect.value = String(defaults.remindBeforeMinutes);
    defEverySelect.value = String(defaults.remindEveryMinutes);
    defExpireCheck.checked = defaults.notifyOnExpire;

    const disabledAll = !defaults.enabled;
    defRemindRow.classList.toggle('is-disabled', disabledAll);
    defExpireLabel.classList.toggle('is-disabled', disabledAll);
    defBeforeSelect.disabled = disabledAll;
    defExpireCheck.disabled = disabledAll;
    const everyOff = disabledAll || defaults.remindBeforeMinutes === 0;
    defEverySelect.disabled = everyOff;
    defEveryWrap.classList.toggle('is-disabled', !disabledAll && defaults.remindBeforeMinutes === 0);
  };

  const persistGlobalDefaults = () => {
    const saved = saveDeadlineNotifyDefaults({
      enabled: masterCheck.checked,
      remindBeforeMinutes: Number(defBeforeSelect.value),
      remindEveryMinutes: Number(defEverySelect.value),
      notifyOnExpire: defExpireCheck.checked
    });
    widget.data.defaultNotify = saved.enabled;
    widget.data.defaultRemindBeforeMinutes = saved.remindBeforeMinutes;
    widget.data.defaultRemindEveryMinutes = saved.remindEveryMinutes;
    widget.data.defaultNotifyOnExpire = saved.notifyOnExpire;
    syncNotifUi();
    helpers.save();
    updateSpoilerText();
    renderList();
    notifyDeadlinesChanged();
  };

  masterCheck.addEventListener('change', persistGlobalDefaults);
  defBeforeSelect.addEventListener('change', persistGlobalDefaults);
  defEverySelect.addEventListener('change', persistGlobalDefaults);
  defExpireCheck.addEventListener('change', persistGlobalDefaults);

  const testToastBtn = document.createElement('button');
  testToastBtn.type = 'button';
  testToastBtn.className = 'shelf-action-btn deadlines-test-btn';
  testToastBtn.textContent = t('deadlines.testToastBtn');
  testToastBtn.addEventListener('click', () => {
    helpers
      .invoke('push_deadline_toast', {
        kind: 'deadline_reminder',
        title: t('deadlines.testToastTitle'),
        subtitle: t('deadlines.testToastSubtitle')
      })
      .catch(() => {});
  });

  notifPanel.append(masterLabel, defRemindRow, defExpireLabel, testToastBtn);

  // Collapsible Add/Edit form (Deadlines 2.0)
  const formEl = document.createElement('form');
  formEl.className = 'deadlines-form';
  formEl.hidden = true;

  const titleInput = document.createElement('input');
  titleInput.type = 'text';
  titleInput.className = 'todo-input';
  titleInput.placeholder = t('deadlines.eventTitlePlaceholder');
  titleInput.maxLength = 90;

  const dtRow = document.createElement('div');
  dtRow.className = 'deadlines-form-row';

  const dateWrap = document.createElement('label');
  dateWrap.className = 'deadlines-field';
  const dateLbl = document.createElement('span');
  dateLbl.className = 'deadlines-field-label';
  const dateInput = document.createElement('input');
  dateInput.type = 'date';
  dateInput.className = 'deadlines-dt-input';
  dateWrap.append(dateLbl, dateInput);

  const timeWrap = document.createElement('label');
  timeWrap.className = 'deadlines-field deadlines-field-time';
  const timeLbl = document.createElement('span');
  timeLbl.className = 'deadlines-field-label';
  const timeInput = document.createElement('input');
  timeInput.type = 'time';
  timeInput.className = 'deadlines-dt-input';
  timeWrap.append(timeLbl, timeInput);

  dtRow.append(dateWrap, timeWrap);

  const spoilerBtn = document.createElement('button');
  spoilerBtn.type = 'button';
  spoilerBtn.className = 'deadlines-spoiler-btn';
  const spoilerLabel = document.createElement('span');
  spoilerLabel.className = 'deadlines-spoiler-label';
  const spoilerCaret = document.createElement('span');
  spoilerCaret.className = 'deadlines-spoiler-caret';
  spoilerBtn.append(spoilerLabel, spoilerCaret);

  const customBox = document.createElement('div');
  customBox.className = 'deadlines-custom-box';
  customBox.hidden = true;

  const remindRow = document.createElement('div');
  remindRow.className = 'deadlines-form-row';

  const beforeWrap = document.createElement('label');
  beforeWrap.className = 'deadlines-field';
  const beforeLbl = document.createElement('span');
  beforeLbl.className = 'deadlines-field-label';
  const beforeSelect = document.createElement('select');
  beforeSelect.className = 'deadlines-select';
  for (const optDef of DEADLINE_REMIND_BEFORE_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = String(optDef.value);
    opt.textContent = t(optDef.labelKey);
    beforeSelect.appendChild(opt);
  }
  beforeWrap.append(beforeLbl, beforeSelect);

  const everyWrap = document.createElement('label');
  everyWrap.className = 'deadlines-field';
  const everyLbl = document.createElement('span');
  everyLbl.className = 'deadlines-field-label';
  const everySelect = document.createElement('select');
  everySelect.className = 'deadlines-select';
  for (const optDef of DEADLINE_REMIND_EVERY_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = String(optDef.value);
    opt.textContent = t(optDef.labelKey);
    everySelect.appendChild(opt);
  }
  everyWrap.append(everyLbl, everySelect);

  remindRow.append(beforeWrap, everyWrap);

  let formCustomNotify = false;

  const syncEveryDisabled = () => {
    const off = Number(beforeSelect.value) === 0;
    everySelect.disabled = off;
    everyWrap.classList.toggle('is-disabled', off);
  };

  const expireLabel = document.createElement('label');
  expireLabel.className = 'deadlines-check-label';
  const expireCheck = document.createElement('input');
  expireCheck.type = 'checkbox';
  const expireText = document.createElement('span');
  expireLabel.append(expireCheck, expireText);

  const useDefaultBtn = document.createElement('button');
  useDefaultBtn.type = 'button';
  useDefaultBtn.className = 'deadlines-reset-default-btn';
  useDefaultBtn.hidden = true;

  const updateSpoilerText = () => {
    spoilerCaret.textContent = customBox.hidden ? '▾' : '▴';
    spoilerBtn.classList.toggle('is-custom', formCustomNotify);
    useDefaultBtn.hidden = !formCustomNotify;
    if (!formCustomNotify) {
      spoilerLabel.textContent = t('deadlines.spoilerDefault');
      return;
    }
    const beforeVal = Number(beforeSelect.value);
    const everyVal = Number(everySelect.value);
    if (beforeVal === 0 && !expireCheck.checked) {
      spoilerLabel.textContent = t('deadlines.spoilerOff');
      return;
    }
    const parts = [];
    if (beforeVal > 0) {
      const bDef = DEADLINE_REMIND_BEFORE_OPTIONS.find((o) => o.value === beforeVal);
      if (bDef) parts.push(t(bDef.labelKey));
      if (everyVal > 0) {
        const eDef = DEADLINE_REMIND_EVERY_OPTIONS.find((o) => o.value === everyVal);
        if (eDef) parts.push(t(eDef.labelKey));
      }
    } else if (expireCheck.checked) {
      parts.push(t('deadlines.notifyOnExpireCheck'));
    }
    spoilerLabel.textContent = t('deadlines.spoilerCustom', { summary: parts.join(' · ') });
  };

  const onFormCustomChange = () => {
    formCustomNotify = true;
    syncEveryDisabled();
    updateSpoilerText();
  };
  beforeSelect.addEventListener('change', onFormCustomChange);
  everySelect.addEventListener('change', onFormCustomChange);
  expireCheck.addEventListener('change', onFormCustomChange);

  spoilerBtn.addEventListener('click', () => {
    customBox.hidden = !customBox.hidden;
    updateSpoilerText();
  });

  useDefaultBtn.addEventListener('click', () => {
    formCustomNotify = false;
    const defaults = loadDeadlineNotifyDefaults(widget.data);
    beforeSelect.value = String(defaults.remindBeforeMinutes);
    everySelect.value = String(defaults.remindEveryMinutes);
    expireCheck.checked = defaults.notifyOnExpire;
    syncEveryDisabled();
    updateSpoilerText();
  });

  customBox.append(remindRow, expireLabel, useDefaultBtn);

  const formBtns = document.createElement('div');
  formBtns.className = 'deadlines-form-row';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'submit';
  saveBtn.className = 'shelf-action-btn deadlines-save-btn';
  saveBtn.textContent = t('common.save');

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'shelf-action-btn';
  cancelBtn.textContent = t('common.cancel');

  formBtns.append(saveBtn, cancelBtn);
  formEl.append(titleInput, dtRow, spoilerBtn, customBox, formBtns);

  const listEl = document.createElement('div');
  listEl.className = 'deadlines-list';

  root.append(toolbar, notifPanel, formEl, listEl);
  bodyEl.appendChild(root);

  let editingId = null;
  const rowRefs = new Map();

  const openFormFor = (item = null) => {
    notifPanel.hidden = true;
    syncNotifUi();
    customBox.hidden = true;
    const defaults = loadDeadlineNotifyDefaults(widget.data);
    editingId = item ? item.id : null;
    titleInput.value = item ? item.title : '';
    if (item) {
      const ts = getDeadlineTimestamp(item);
      dateInput.value = item.date || (Number.isFinite(ts) ? formatLocalDatePart(ts) : '');
      timeInput.value = normalizeDueTime(
        item.dueTime,
        Number.isFinite(ts) ? formatLocalTimePart(ts) : '23:59'
      );
      formCustomNotify =
        item.customNotify !== undefined ? Boolean(item.customNotify) : isLegacyCustomDeadlineItem(item);
      const eff = formCustomNotify ? resolveEffectiveDeadlineNotify(item, defaults) : defaults;
      beforeSelect.value = String(eff.remindBeforeMinutes);
      everySelect.value = String(eff.remindEveryMinutes);
      expireCheck.checked = eff.notifyOnExpire;
    } else {
      const defMs = Date.now() + 24 * 3600_000;
      const d = new Date(defMs);
      d.setHours(18, 0, 0, 0);
      dateInput.value = formatLocalDatePart(d.getTime());
      timeInput.value = '18:00';
      formCustomNotify = false;
      beforeSelect.value = String(defaults.remindBeforeMinutes);
      everySelect.value = String(defaults.remindEveryMinutes);
      expireCheck.checked = defaults.notifyOnExpire;
    }
    syncEveryDisabled();
    updateSpoilerText();
    formEl.hidden = false;
    titleInput.focus();
  };

  addToggleBtn.addEventListener('click', () => {
    if (!formEl.hidden && !editingId) {
      formEl.hidden = true;
    } else {
      openFormFor(null);
    }
  });

  notifBtn.addEventListener('click', () => {
    formEl.hidden = true;
    notifPanel.hidden = !notifPanel.hidden;
    syncNotifUi();
  });

  cancelBtn.addEventListener('click', () => {
    formEl.hidden = true;
    editingId = null;
  });

  const updateTick = () => {
    const now = Date.now();
    rowRefs.forEach((ref, itemId) => {
      const item = widget.data.items.find((it) => it.id === itemId);
      if (!item) return;
      const msLeft = getDeadlineTimestamp(item) - now;
      const urgency = getDeadlineUrgency(item, now);
      ref.row.classList.remove('is-calm', 'is-warn', 'is-critical', 'is-expired', 'is-done');
      ref.row.classList.add(`is-${urgency}`);
      ref.countdown.textContent = item.done ? t('deadlines.doneStatus') : formatDeadlineCountdown(msLeft);
    });
  };

  let intervalId = null;
  const stopTick = () => {
    if (intervalId !== null) {
      clearInterval(intervalId);
      intervalId = null;
    }
  };
  const startTick = () => {
    if (
      intervalId !== null ||
      document.body.classList.contains('slate-sleeping') ||
      !widget.data.items.some((it) => !it.done)
    ) {
      return;
    }
    intervalId = setInterval(updateTick, 1000);
  };

  const renderList = () => {
    listEl.replaceChildren();
    rowRefs.clear();

    const sorted = [...widget.data.items].sort((a, b) => {
      if (Boolean(a.done) !== Boolean(b.done)) return a.done ? 1 : -1;
      return getDeadlineTimestamp(a) - getDeadlineTimestamp(b);
    });

    if (sorted.length === 0) {
      stopTick();
      const empty = document.createElement('div');
      empty.className = 'shelf-empty';
      empty.textContent = t('deadlines.emptyList');
      listEl.appendChild(empty);
      return;
    }

    const now = Date.now();
    const defaults = loadDeadlineNotifyDefaults(widget.data);
    for (const item of sorted) {
      const dueTs = getDeadlineTimestamp(item);
      const eff = resolveEffectiveDeadlineNotify(item, defaults);
      const row = document.createElement('div');
      row.className = `deadline-item is-${getDeadlineUrgency(item, now)}`;

      const doneCheck = document.createElement('input');
      doneCheck.type = 'checkbox';
      doneCheck.className = 'deadline-done-check';
      doneCheck.checked = Boolean(item.done);
      doneCheck.title = t('deadlines.markDoneTitle');
      doneCheck.addEventListener('change', () => {
        item.done = doneCheck.checked;
        helpers.save();
        renderList();
        notifyDeadlinesChanged();
      });

      const main = document.createElement('div');
      main.className = 'deadline-main';

      const nameEl = document.createElement('div');
      nameEl.className = 'deadline-title';
      nameEl.textContent = item.title;

      const metaEl = document.createElement('div');
      metaEl.className = 'deadline-meta';
      const dt = new Date(dueTs);
      const localeTag = getLang() === 'uk' ? 'uk-UA' : getLang() === 'ru' ? 'ru-RU' : 'en-US';
      const dateStr = dt.toLocaleDateString(localeTag, { day: 'numeric', month: 'short' });
      const timeStr = normalizeDueTime(item.dueTime, formatLocalTimePart(dueTs));
      const beforeDef = DEADLINE_REMIND_BEFORE_OPTIONS.find(
        (o) => o.value === eff.remindBeforeMinutes
      );
      metaEl.textContent =
        beforeDef && beforeDef.value > 0
          ? `${dateStr}, ${timeStr} · ${t(beforeDef.labelKey)}`
          : `${dateStr}, ${timeStr}`;

      main.append(nameEl, metaEl);

      const countdown = document.createElement('span');
      countdown.className = 'deadline-countdown';
      countdown.textContent = item.done
        ? t('deadlines.doneStatus')
        : formatDeadlineCountdown(dueTs - now);

      const actions = document.createElement('div');
      actions.className = 'deadline-actions';

      const hasNotif = eff.remindBeforeMinutes > 0 || eff.notifyOnExpire;
      const bellBtn = document.createElement('button');
      bellBtn.type = 'button';
      bellBtn.className = 'shelf-row-btn';
      bellBtn.textContent = hasNotif ? '🔔' : '🔕';
      bellBtn.title = hasNotif ? t('deadlines.notifOnTitle') : t('deadlines.notifOffTitle');
      bellBtn.addEventListener('click', () => {
        const curDefaults = loadDeadlineNotifyDefaults(widget.data);
        if (hasNotif) {
          item.customNotify = true;
          item.remindBeforeMinutes = 0;
          item.remindEveryMinutes = 0;
          item.notifyOnExpire = false;
          item.notifyEnabled = false;
        } else if (
          curDefaults.enabled &&
          (curDefaults.remindBeforeMinutes > 0 || curDefaults.notifyOnExpire)
        ) {
          item.customNotify = false;
          item.remindBeforeMinutes = curDefaults.remindBeforeMinutes;
          item.remindEveryMinutes = curDefaults.remindEveryMinutes;
          item.notifyOnExpire = curDefaults.notifyOnExpire;
          item.notifyEnabled = true;
          item.lastRemindedAt = null;
        } else {
          item.customNotify = true;
          item.remindBeforeMinutes = 1440;
          item.remindEveryMinutes = 0;
          item.notifyOnExpire = true;
          item.notifyEnabled = true;
          item.lastRemindedAt = null;
        }
        helpers.save();
        renderList();
        notifyDeadlinesChanged();
      });

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'shelf-row-btn';
      editBtn.textContent = '✎';
      editBtn.title = t('deadlines.editTitle');
      editBtn.addEventListener('click', () => openFormFor(item));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'shelf-row-btn shelf-row-del';
      delBtn.textContent = '✕';
      delBtn.title = t('deadlines.deleteTitle');
      delBtn.addEventListener('click', () => {
        widget.data.items = widget.data.items.filter((x) => x.id !== item.id);
        helpers.save();
        renderList();
        notifyDeadlinesChanged();
      });

      actions.append(bellBtn, editBtn, delBtn);
      row.append(doneCheck, main, countdown, actions);
      listEl.appendChild(row);
      rowRefs.set(item.id, { row, countdown });
    }

    if (widget.data.items.some((it) => !it.done)) {
      startTick();
    } else {
      stopTick();
    }
  };

  formEl.addEventListener('submit', (e) => {
    e.preventDefault();
    const title = titleInput.value.trim();
    const dateVal = dateInput.value.trim();
    const timeVal = normalizeDueTime(timeInput.value, '18:00');
    const targetMs = getDeadlineTimestamp({ date: dateVal, dueTime: timeVal });
    if (!title || !Number.isFinite(targetMs)) return;

    const defaults = loadDeadlineNotifyDefaults(widget.data);
    const remindBeforeMinutes = formCustomNotify
      ? VALID_REMIND_BEFORE.has(Number(beforeSelect.value))
        ? Number(beforeSelect.value)
        : 1440
      : defaults.remindBeforeMinutes;
    const remindEveryMinutes = formCustomNotify
      ? VALID_REMIND_EVERY.has(Number(everySelect.value))
        ? Number(everySelect.value)
        : 0
      : defaults.remindEveryMinutes;
    const notifyOnExpire = formCustomNotify
      ? Boolean(expireCheck.checked)
      : defaults.notifyOnExpire;
    const isFuture = targetMs > Date.now();
    const existingIds = new Set(widget.data.items.map((x) => x.id));
    const thresholds = [...(widget.data.defaultThresholds || DEFAULT_DEADLINE_THRESHOLDS)];
    const preFired = premarkPassedThresholds(targetMs, thresholds);

    if (editingId) {
      const target = widget.data.items.find((x) => x.id === editingId);
      if (target) {
        const deadlineChanged = target.date !== dateVal || target.dueTime !== timeVal;
        target.title = title;
        target.date = dateVal;
        target.dueTime = timeVal;
        target.targetIso = new Date(targetMs).toISOString();
        target.customNotify = formCustomNotify;
        target.remindBeforeMinutes = remindBeforeMinutes;
        target.remindEveryMinutes = remindEveryMinutes;
        target.notifyOnExpire = notifyOnExpire;
        target.notifyEnabled = remindBeforeMinutes > 0 || notifyOnExpire;
        target.thresholds = thresholds;
        target.fired = preFired;
        if (deadlineChanged && isFuture) {
          target.expiredNotified = false;
          target.lastRemindedAt = null;
        }
      }
    } else {
      widget.data.items.push({
        id: helpers.generateId(existingIds),
        title,
        date: dateVal,
        dueTime: timeVal,
        targetIso: new Date(targetMs).toISOString(),
        done: false,
        customNotify: formCustomNotify,
        remindBeforeMinutes,
        remindEveryMinutes,
        notifyOnExpire,
        notifyEnabled: remindBeforeMinutes > 0 || notifyOnExpire,
        lastRemindedAt: null,
        expiredNotified: !isFuture,
        thresholds,
        fired: preFired
      });
    }

    formEl.hidden = true;
    editingId = null;
    helpers.save();
    renderList();
    notifyDeadlinesChanged();
  });

  const onFired = (e) => {
    if (e.detail?.widgetId !== widget.id) return;
    const item = widget.data.items.find((x) => x.id === e.detail.itemId);
    if (!item) return;
    if (Array.isArray(e.detail.fired)) item.fired = [...e.detail.fired];
    if (e.detail.lastRemindedAt !== undefined) item.lastRemindedAt = e.detail.lastRemindedAt;
    if (e.detail.expiredNotified !== undefined) {
      item.expiredNotified = Boolean(e.detail.expiredNotified);
      updateTick();
    }
  };

  window.addEventListener('slate:deadlines-fired', onFired);
  const onSleepChanged = (e) => {
    if (e.detail?.sleeping) {
      stopTick();
    } else {
      updateTick();
      startTick();
    }
  };
  const refreshLang = () => {
    addToggleBtn.textContent = t('deadlines.addBtn');
    notifBtn.textContent = t('deadlines.notificationsBtn');
    notifBtn.title = t('deadlines.notificationsTitle');
    masterSpan.textContent = t('deadlines.notifyMasterLabel');
    defBeforeLbl.textContent = t('deadlines.remindBeforeLabel');
    defEveryLbl.textContent = t('deadlines.remindEveryLabel');
    Array.from(defBeforeSelect.options).forEach((opt) => {
      const def = DEADLINE_REMIND_BEFORE_OPTIONS.find((o) => String(o.value) === opt.value);
      if (def) opt.textContent = t(def.labelKey);
    });
    Array.from(defEverySelect.options).forEach((opt) => {
      const def = DEADLINE_REMIND_EVERY_OPTIONS.find((o) => String(o.value) === opt.value);
      if (def) opt.textContent = t(def.labelKey);
    });
    defExpireText.textContent = t('deadlines.notifyOnExpireCheck');
    testToastBtn.textContent = t('deadlines.testToastBtn');
    titleInput.placeholder = t('deadlines.eventTitlePlaceholder');
    dateLbl.textContent = t('deadlines.dateLabel');
    timeLbl.textContent = t('deadlines.timeLabel');
    beforeLbl.textContent = t('deadlines.remindBeforeLabel');
    everyLbl.textContent = t('deadlines.remindEveryLabel');
    Array.from(beforeSelect.options).forEach((opt) => {
      const def = DEADLINE_REMIND_BEFORE_OPTIONS.find((o) => String(o.value) === opt.value);
      if (def) opt.textContent = t(def.labelKey);
    });
    Array.from(everySelect.options).forEach((opt) => {
      const def = DEADLINE_REMIND_EVERY_OPTIONS.find((o) => String(o.value) === opt.value);
      if (def) opt.textContent = t(def.labelKey);
    });
    expireText.textContent = t('deadlines.notifyOnExpireCheck');
    useDefaultBtn.textContent = t('deadlines.useDefaultBtn');
    saveBtn.textContent = t('common.save');
    cancelBtn.textContent = t('common.cancel');
    updateSpoilerText();
    renderList();
  };

  window.addEventListener('slate:sleep-changed', onSleepChanged);
  deadlineControllers.set(widget.id, { stopTick, onFired, onSleepChanged, refreshLang });
  refreshLang();

  syncNotifUi();
  renderList();
}

onLanguageChange(() => {
  shelfRegistry.forEach((entry) => entry.refreshLang?.());
  pomoControllers.forEach((ctrl) => ctrl.refreshLang?.());
  monitorControllers.forEach((mon) => mon.refreshLang?.());
  deadlineControllers.forEach((dl) => dl.refreshLang?.());
});

export function registerExternalDropTarget(widgetId, entry) {
  if (!widgetId || !entry || !entry.dropzoneEl) return;
  bindGlobalShelfDragDrop();
  shelfRegistry.set(widgetId, entry);
}

export function unregisterExternalDropTarget(widgetId) {
  if (!widgetId) return;
  shelfRegistry.delete(widgetId);
  if (lastHoveredShelfId === widgetId) {
    lastHoveredShelfId = null;
  }
}

export function cleanupWidgetResources(widgetId) {
  if (!widgetId) return;
  shelfRegistry.delete(widgetId);
  if (lastHoveredShelfId === widgetId) {
    lastHoveredShelfId = null;
  }

  const dl = deadlineControllers.get(widgetId);
  if (dl) {
    dl.stopTick?.();
    if (dl.intervalId != null) clearInterval(dl.intervalId);
    window.removeEventListener('slate:deadlines-fired', dl.onFired);
    if (dl.onSleepChanged) window.removeEventListener('slate:sleep-changed', dl.onSleepChanged);
    deadlineControllers.delete(widgetId);
  }

  const mon = monitorControllers.get(widgetId);
  if (mon) {
    mon.stopPoll?.();
    if (mon.intervalId != null) clearInterval(mon.intervalId);
    window.removeEventListener('slate:workspace-changed', mon.onWake);
    document.removeEventListener('visibilitychange', mon.onWake);
    if (mon.onSleepChanged) window.removeEventListener('slate:sleep-changed', mon.onSleepChanged);
    monitorControllers.delete(widgetId);
  }

  const ctrl = pomoControllers.get(widgetId);
  if (!ctrl) return;
  if (ctrl.onSleepChanged) {
    window.removeEventListener('slate:sleep-changed', ctrl.onSleepChanged);
    ctrl.onSleepChanged = null;
  }
  if (ctrl.intervalId !== null) {
    clearInterval(ctrl.intervalId);
    ctrl.intervalId = null;
  }
  if (ctrl.completeTimeoutId !== null) {
    clearTimeout(ctrl.completeTimeoutId);
    ctrl.completeTimeoutId = null;
  }
  ctrl.running = false;
  stopNoiseNodes(ctrl);
  if (ctrl.audioCtx) {
    ctrl.audioCtx.close().catch(() => {});
    ctrl.audioCtx = null;
  }
  pomoControllers.delete(widgetId);
}
