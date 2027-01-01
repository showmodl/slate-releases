import { getLang, t } from './i18n.js';
import {
  loadSpaces,
  getSpaceDisplayName,
  getSpaceIconSvgMarkup,
} from './spaces.js';
import {
  loadWindowLayouts,
  applyWindowLayoutById,
  loadAllSpaceScenes,
  applySpaceSceneOneClick,
} from './window-layouts.js';
import { evaluatePaletteQuery, refreshCurrencyRatesIfNeeded } from './palette-calc.js';
import {
  getSnippets,
  saveSnippet,
  deleteSnippet,
  expandSnippetContent,
} from './palette-snippets.js';
import {
  collectSlateSearchIndex,
  searchSlateItems,
} from './global-search.js';

export const PALETTE_USAGE_KEY = 'slate_palette_usage';
export const PALETTE_PINNED_KEY = 'slate_palette_pinned';
export const PALETTE_PINNED_FILES_KEY = 'slate_palette_pinned_files';
const ROUTINE_PREFIX = 'slate_routine_';
const MAX_USAGE_ENTRIES = 100;
const MAX_PINNED_COMMANDS = 24;
const EMPTY_MAX_ITEMS = 11;
const SEARCH_MAX_ITEMS = 30;
const FILE_PREFIX_RE = /^[f\u0444]\s+(.*)$/i;
const DIRECT_PATH_RE = /^(?:[a-zA-Z]:[\\/]|~[\\/])/;

// ASCII QWERTY <-> RU/UK mapping using Unicode escapes so source stays Cyrillic-free.
const EN_TO_RU_ENTRIES = [
  ['`', '\u0451'],
  ['q', '\u0439'], ['w', '\u0446'], ['e', '\u0443'], ['r', '\u043a'], ['t', '\u0435'],
  ['y', '\u043d'], ['u', '\u0433'], ['i', '\u0448'], ['o', '\u0449'], ['p', '\u0437'],
  ['[', '\u0445'], [']', '\u044a'],
  ['a', '\u0444'], ['s', '\u044b'], ['d', '\u0432'], ['f', '\u0430'], ['g', '\u043f'],
  ['h', '\u0440'], ['j', '\u043e'], ['k', '\u043b'], ['l', '\u0434'], [';', '\u0436'],
  ["'", '\u044d'],
  ['z', '\u044f'], ['x', '\u0447'], ['c', '\u0441'], ['v', '\u043c'], ['b', '\u0438'],
  ['n', '\u0442'], ['m', '\u044c'], [',', '\u0431'], ['.', '\u044e'], ['/', '.'],
];

const EN_TO_UK_OVERRIDES = [
  ['`', "'"],
  ['s', '\u0456'],
  [']', '\u0457'],
  ["'", '\u0454'],
  ['\\', '\u0491'],
];

const EN_TO_RU = new Map();
const EN_TO_UK = new Map();
const CYR_TO_EN = new Map();

for (const [en, ru] of EN_TO_RU_ENTRIES) {
  EN_TO_RU.set(en, ru);
  EN_TO_UK.set(en, ru);
  if (ru !== '.' && !CYR_TO_EN.has(ru)) CYR_TO_EN.set(ru, en);
}
for (const [en, uk] of EN_TO_UK_OVERRIDES) {
  EN_TO_UK.set(en, uk);
  if (uk !== "'" && !CYR_TO_EN.has(uk)) CYR_TO_EN.set(uk, en);
}

const HAS_CYR_RE = /[\u0400-\u04FF]/;
const HAS_LAT_RE = /[a-z]/i;

function mapChars(input, table) {
  let out = '';
  for (const ch of String(input || '')) {
    const lower = ch.toLowerCase();
    const mapped = table.get(lower);
    if (mapped !== undefined) {
      out += ch !== lower ? mapped.toUpperCase() : mapped;
    } else {
      out += ch;
    }
  }
  return out;
}

export function flipKeyboardLayout(str) {
  const raw = String(str || '');
  if (!raw) return '';
  if (HAS_CYR_RE.test(raw)) return mapChars(raw, CYR_TO_EN);
  return mapChars(raw, EN_TO_RU);
}

function getFlippedVariants(str) {
  const raw = String(str || '');
  if (!raw) return [];
  const variants = new Set();
  if (HAS_CYR_RE.test(raw)) {
    const en = mapChars(raw, CYR_TO_EN);
    if (en && en !== raw) variants.add(en);
  }
  if (HAS_LAT_RE.test(raw)) {
    const ru = mapChars(raw, EN_TO_RU);
    const uk = mapChars(raw, EN_TO_UK);
    if (ru && ru !== raw) variants.add(ru);
    if (uk && uk !== raw) variants.add(uk);
  }
  return Array.from(variants);
}

export function getPinnedCommandIds() {
  try {
    const raw = localStorage.getItem(PALETTE_PINNED_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out = [];
    const seen = new Set();
    for (const entry of parsed) {
      if (typeof entry !== 'string') continue;
      const clean = entry.trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
      if (out.length >= MAX_PINNED_COMMANDS) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function isCommandPinned(id) {
  const clean = String(id || '').trim();
  return Boolean(clean && getPinnedCommandIds().includes(clean));
}

export function togglePinCommand(id) {
  const clean = String(id || '').trim();
  if (!clean) return false;
  const list = getPinnedCommandIds();
  const idx = list.indexOf(clean);
  let nextPinned;
  if (idx >= 0) {
    list.splice(idx, 1);
    nextPinned = false;
  } else {
    list.push(clean);
    if (list.length > MAX_PINNED_COMMANDS) {
      list.splice(0, list.length - MAX_PINNED_COMMANDS);
    }
    nextPinned = true;
  }
  try {
    localStorage.setItem(PALETTE_PINNED_KEY, JSON.stringify(list));
  } catch {
    // ignore storage errors
  }
  return nextPinned;
}

export function loadPinnedFilesMeta() {
  try {
    const raw = localStorage.getItem(PALETTE_PINNED_FILES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function savePinnedFileMeta(item) {
  if (!item || item.kind !== 'file' || !item.id || !item.path) return;
  try {
    const map = loadPinnedFilesMeta();
    map[item.id] = {
      path: item.path,
      name: item.title,
      parentDisplay: item.parentDisplay || '',
      isDir: Boolean(item.isDir),
      ext: item.ext || '',
      sizeBytes: Number(item.sizeBytes) || 0,
    };
    localStorage.setItem(PALETTE_PINNED_FILES_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function removePinnedFileMeta(id) {
  if (!id) return;
  try {
    const map = loadPinnedFilesMeta();
    if (!(id in map)) return;
    delete map[id];
    localStorage.setItem(PALETTE_PINNED_FILES_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function makeFileCommandId(path) {
  return `file:${String(path || '').trim().toLowerCase()}`;
}

export function loadPaletteUsage() {
  try {
    const raw = localStorage.getItem(PALETTE_USAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function recordPaletteUsage(commandId) {
  if (!commandId) return;
  try {
    const map = loadPaletteUsage();
    const prev = map[commandId];
    map[commandId] = {
      count: (Number(prev?.count) || 0) + 1,
      lastUsed: Date.now(),
    };
    const entries = Object.entries(map);
    if (entries.length > MAX_USAGE_ENTRIES) {
      entries.sort((a, b) => (Number(b[1]?.lastUsed) || 0) - (Number(a[1]?.lastUsed) || 0));
      const trimmed = Object.fromEntries(entries.slice(0, MAX_USAGE_ENTRIES));
      localStorage.setItem(PALETTE_USAGE_KEY, JSON.stringify(trimmed));
      return;
    }
    localStorage.setItem(PALETTE_USAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function frecencyScore(entry) {
  if (!entry) return 0;
  const count = Number(entry.count) || 0;
  if (count <= 0) return 0;
  const ageHours = Math.max(0, (Date.now() - (Number(entry.lastUsed) || 0)) / 3600000);
  const recencyBonus = ageHours < 1 ? 18 : ageHours < 24 ? 10 : ageHours < 168 ? 4 : 0;
  return Math.min(80, Math.round(Math.log2(count + 1) * 22) + recencyBonus);
}

function scoreSingleQuery(titleLower, extraLower, q) {
  if (!q) return 0;
  if (titleLower === q) return 1000;
  if (titleLower.startsWith(q)) return 850 - Math.min(40, titleLower.length - q.length);

  const words = titleLower.split(/[\s\-_.:/()]+/).filter(Boolean);
  if (words.some((w) => w.startsWith(q))) return 720;

  if (q.length >= 2 && words.length >= q.length) {
    const initials = words.map((w) => w[0]).join('');
    if (initials.startsWith(q)) return 680;
  }

  const subIdx = titleLower.indexOf(q);
  if (subIdx >= 0) return 560 - Math.min(40, subIdx);

  if (extraLower && extraLower.includes(q)) return 400;

  // Ordered fuzzy subsequence on title
  let qi = 0;
  let streak = 0;
  let maxStreak = 0;
  let gaps = 0;
  let lastMatch = -1;
  for (let i = 0; i < titleLower.length && qi < q.length; i += 1) {
    if (titleLower[i] === q[qi]) {
      if (lastMatch === i - 1) {
        streak += 1;
      } else {
        streak = 1;
        if (lastMatch >= 0) gaps += i - lastMatch - 1;
      }
      if (streak > maxStreak) maxStreak = streak;
      lastMatch = i;
      qi += 1;
    }
  }
  if (qi === q.length) {
    return Math.max(220, 260 + maxStreak * 20 - Math.min(40, gaps * 2));
  }
  return 0;
}

const DEFAULT_PINNED_IDS = [
  'slate:open-main',
  'slate:toggle-ai',
  'slate:toggle-mic',
  'slate:toggle-island',
  'slate:open-settings',
  'power:sleep-30m',
  'slate:refresh-apps',
];

export function searchCommands(items, rawQuery, usageMap = {}, pinnedIds = null) {
  const list = Array.isArray(items) ? items : [];
  const query = String(rawQuery || '').trim().toLowerCase();
  const pinnedList = Array.isArray(pinnedIds) ? pinnedIds : getPinnedCommandIds();
  const pinnedSet = new Set(pinnedList);

  if (!query) {
    const byId = new Map(list.map((item) => [item.id, item]));
    const picked = [];
    const seen = new Set();
    const pushItem = (item, limit = EMPTY_MAX_ITEMS) => {
      if (!item || seen.has(item.id) || picked.length >= limit) return;
      seen.add(item.id);
      picked.push(item);
    };

    // 1) Active power timer cancel always surfaces first when running.
    const cancelItem = byId.get('power:cancel');
    if (cancelItem) pushItem(cancelItem, Number.POSITIVE_INFINITY);

    // 2) Live open windows in MRU order (primary Alt+Tab replacement).
    const liveItems = list.filter((it) => it.category === 'window');
    for (const w of liveItems.slice(0, 6)) pushItem(w, Number.POSITIVE_INFINITY);

    // 3) All user-pinned commands in exact pin order (silently skipping missing IDs).
    for (const id of pinnedList) {
      pushItem(byId.get(id), Number.POSITIVE_INFINITY);
    }

    // Keep compact ~11 rows, or all live/pinned items plus quick fallbacks if many are present.
    const emptyCap = Math.max(EMPTY_MAX_ITEMS, picked.length);

    // 4) Up to 3 most frequently used unpinned commands.
    const usedItems = list
      .filter(
        (item) =>
          item.id !== 'power:cancel' &&
          item.category !== 'window' &&
          !seen.has(item.id) &&
          (Number(usageMap?.[item.id]?.count) || 0) > 0,
      )
      .sort((a, b) => frecencyScore(usageMap[b.id]) - frecencyScore(usageMap[a.id]))
      .slice(0, 3);
    for (const item of usedItems) pushItem(item, emptyCap);

    // 5) Up to 2 routines / layouts.
    const quickContexts = list.filter(
      (it) => !seen.has(it.id) && (it.category === 'routine' || it.category === 'layout'),
    );
    for (const item of quickContexts.slice(0, 2)) pushItem(item, emptyCap);

    // 6) Core Slate actions.
    for (const id of DEFAULT_PINNED_IDS) {
      pushItem(byId.get(id), emptyCap);
    }
    return picked;
  }

  const flipped = getFlippedVariants(query).map((v) => v.toLowerCase());
  const scored = [];
  const catOrder = { window: 0, snippet: 1, power: 2, routine: 3, layout: 4, slate: 5, app: 6 };

  const scoreTrigger = (triggerLower, q) => {
    if (!triggerLower || !q) return 0;
    if (triggerLower === q) return 1150;
    if (triggerLower.startsWith(q)) return 960;
    return 0;
  };

  for (const item of list) {
    const titleLower = String(item.title || '').toLowerCase();
    const triggerLower = String(item.trigger || '').toLowerCase();
    const extraLower = `${item.subtitle || ''} ${item.keywords || ''}`.toLowerCase();

    let best = Math.max(
      scoreTrigger(triggerLower, query),
      scoreSingleQuery(titleLower, extraLower, query),
    );
    for (const alt of flipped) {
      const altScore = Math.max(
        scoreTrigger(triggerLower, alt),
        scoreSingleQuery(titleLower, extraLower, alt),
      );
      if (altScore > 0) {
        const adjusted = altScore - 15;
        if (adjusted > best) best = adjusted;
      }
    }

    if (best > 0) {
      const freq = frecencyScore(usageMap?.[item.id]);
      const pinBonus = pinnedSet.has(item.id) ? 120 : 0;
      const liveBonus = item.category === 'window' ? 90 : 0;
      scored.push({
        item,
        score: best + freq + pinBonus + liveBonus,
        catRank: catOrder[item.category] ?? 9,
      });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.catRank !== b.catRank) return a.catRank - b.catRank;
    return String(a.item.title).localeCompare(String(b.item.title));
  });

  return scored.slice(0, SEARCH_MAX_ITEMS).map((s) => s.item);
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICON_PATHS = {
  search: ['<circle cx="11" cy="11" r="7"/>', '<path d="m20 20-3.5-3.5"/>'],
  routine: ['<polygon points="6 4 20 12 6 20 6 4"/>'],
  layout: [
    '<rect x="3" y="3" width="18" height="18" rx="2.5"/>',
    '<path d="M12 3v18"/>',
    '<path d="M12 12h9"/>',
  ],
  power: ['<path d="M12 2v10"/>', '<path d="M18.4 6.6a9 9 0 1 1-12.77.04"/>'],
  powerCancel: ['<circle cx="12" cy="12" r="9"/>', '<path d="m15 9-6 6"/>', '<path d="m9 9 6 6"/>'],
  slate: [
    '<rect x="3" y="3" width="7" height="18" rx="1.5"/>',
    '<rect x="14" y="3" width="7" height="7" rx="1.5"/>',
    '<rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  ],
  ai: [
    '<path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2L12 3Z"/>',
  ],
  mic: [
    '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/>',
    '<path d="M19 10v2a7 7 0 0 1-14 0v-2"/>',
    '<line x1="12" y1="19" x2="12" y2="22"/>',
  ],
  island: ['<rect x="3" y="8" width="18" height="8" rx="4"/>', '<circle cx="8" cy="12" r="1.2"/>'],
  settings: [
    '<circle cx="12" cy="12" r="3"/>',
    '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.09a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/>',
  ],
  refresh: [
    '<path d="M21 12a9 9 0 1 1-2.64-6.36"/>',
    '<path d="M21 3v6h-6"/>',
  ],
  app: [
    '<rect x="4" y="4" width="6" height="6" rx="1.2"/>',
    '<rect x="14" y="4" width="6" height="6" rx="1.2"/>',
    '<rect x="4" y="14" width="6" height="6" rx="1.2"/>',
    '<rect x="14" y="14" width="6" height="6" rx="1.2"/>',
  ],
  pin: [
    '<path d="M12 17v5"/>',
    '<path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
  ],
  translate: [
    '<path d="m5 8 6 6"/>',
    '<path d="m4 14 6-6 2-3"/>',
    '<path d="M2 5h12"/>',
    '<path d="M7 2h1"/>',
    '<path d="m22 22-5-10-5 10"/>',
    '<path d="M14 18h6"/>',
  ],
  pinFilled: [
    '<path d="M12 17v5"/>',
    '<path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" fill="currentColor" fill-opacity="0.28"/>',
  ],
  snippet: [
    '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>',
    '<polyline points="14 2 14 8 20 8"/>',
    '<line x1="9" y1="13" x2="15" y2="13"/>',
    '<line x1="9" y1="17" x2="13" y2="17"/>',
  ],
  copy: [
    '<rect x="9" y="9" width="13" height="13" rx="2"/>',
    '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  ],
  back: ['<path d="M19 12H5"/>', '<path d="m12 19-7-7 7-7"/>'],
  plus: ['<path d="M12 5v14"/>', '<path d="M5 12h14"/>'],
  edit: [
    '<path d="M12 20h9"/>',
    '<path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  ],
  close: ['<path d="M18 6 6 18"/>', '<path d="m6 6 12 12"/>'],
  ocr: [
    '<path d="M3 7V5a2 2 0 0 1 2-2h2"/>',
    '<path d="M17 3h2a2 2 0 0 1 2 2v2"/>',
    '<path d="M21 17v2a2 2 0 0 1-2 2h-2"/>',
    '<path d="M7 21H5a2 2 0 0 1-2-2v-2"/>',
    '<line x1="7" y1="12" x2="17" y2="12"/>',
  ],
  eyedropper: [
    '<path d="m2 22 1-1h3l9-9"/>',
    '<path d="M3 21v-3l9-9"/>',
    '<path d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z"/>',
  ],
  ruler: [
    '<path d="M21.3 15.3a2.4 2.4 0 0 1 0 3.4l-2.6 2.6a2.4 2.4 0 0 1-3.4 0L2.7 8.7a2.41 2.41 0 0 1 0-3.4l2.6-2.6a2.41 2.41 0 0 1 3.4 0Z"/>',
    '<path d="m14.5 12.5 2-2"/>',
    '<path d="m11.5 9.5 2-2"/>',
    '<path d="m8.5 6.5 2-2"/>',
    '<path d="m17.5 15.5 2-2"/>',
  ],
  file: [
    '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>',
    '<polyline points="14 2 14 8 20 8"/>',
  ],
  folder: [
    '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
  ],
  revealFolder: [
    '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v3"/>',
    '<path d="M3 7v10a2 2 0 0 0 2 2h7"/>',
    '<circle cx="17.5" cy="16.5" r="2.5"/>',
    '<path d="m21 20-1.7-1.7"/>',
  ],
  grip: [
    '<circle cx="9" cy="6" r="1" fill="currentColor" stroke="none"/>',
    '<circle cx="15" cy="6" r="1" fill="currentColor" stroke="none"/>',
    '<circle cx="9" cy="12" r="1" fill="currentColor" stroke="none"/>',
    '<circle cx="15" cy="12" r="1" fill="currentColor" stroke="none"/>',
    '<circle cx="9" cy="18" r="1" fill="currentColor" stroke="none"/>',
    '<circle cx="15" cy="18" r="1" fill="currentColor" stroke="none"/>',
  ],
  note: [
    '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>',
    '<polyline points="14 2 14 8 20 8"/>',
    '<line x1="8" y1="13" x2="16" y2="13"/>',
    '<line x1="8" y1="17" x2="13" y2="17"/>',
  ],
  link: [
    '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/>',
    '<path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  ],
  deadline: [
    '<circle cx="12" cy="13" r="8"/>',
    '<path d="M12 9v4l2.5 2"/>',
    '<path d="M9 2h6"/>',
  ],
  checklist: [
    '<rect x="3" y="4" width="18" height="16" rx="2"/>',
    '<path d="m8 12 2.5 2.5L16 9"/>',
  ],
  habit: [
    '<path d="M12 22a10 10 0 1 0-7.07-2.93"/>',
    '<path d="m9 12 2 2 4-4"/>',
  ],
  more: [
    '<circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
    '<circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
    '<circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
  ],
  shelf: [
    '<path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h16"/>',
    '<rect x="6" y="4" width="4" height="4" rx="1"/>',
    '<rect x="13" y="10" width="5" height="4" rx="1"/>',
  ],
  games: [
    '<rect x="2" y="7" width="20" height="10" rx="5"/>',
    '<path d="M7 12h4"/><path d="M9 10v4"/>',
    '<circle cx="15.5" cy="11" r="0.8" fill="currentColor" stroke="none"/>',
    '<circle cx="17.5" cy="13" r="0.8" fill="currentColor" stroke="none"/>',
  ],
  image: [
    '<rect x="3" y="4" width="18" height="16" rx="2"/>',
    '<circle cx="9" cy="9.5" r="1.5"/>',
    '<path d="m21 16-5-5-6 6"/>',
  ],
  share: [
    '<path d="M12 16V4"/><path d="m7 9 5-5 5 5"/>',
    '<path d="M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
  ],
  window: [
    '<rect x="3" y="4" width="18" height="16" rx="2"/>',
    '<path d="M3 9h18"/>',
  ],
  split: [
    '<rect x="3" y="4" width="18" height="16" rx="2"/>',
    '<path d="M12 4v16"/>',
  ],
  snapLeft: [
    '<rect x="3" y="4" width="18" height="16" rx="2"/>',
    '<rect x="5" y="6" width="6.5" height="12" rx="1" fill="currentColor" stroke="none"/>',
  ],
  snapRight: [
    '<rect x="3" y="4" width="18" height="16" rx="2"/>',
    '<rect x="12.5" y="6" width="6.5" height="12" rx="1" fill="currentColor" stroke="none"/>',
  ],
  snapMax: [
    '<rect x="3" y="4" width="18" height="16" rx="2"/>',
    '<path d="M6.5 9.5V7h2.5M17.5 9.5V7H15M6.5 14.5V17H9M17.5 14.5V17H15"/>',
  ],
  minimize: ['<path d="M6 12h12"/>'],
  close: ['<path d="M6 6l12 12"/>', '<path d="m18 6-12 12"/>'],
  sweep: [
    '<path d="M3 6h18"/>',
    '<path d="M7 12h10"/>',
    '<path d="M10 18h4"/>',
  ],
  pocket: [
    '<path d="M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v7a7 7 0 0 1-7 7h-2a7 7 0 0 1-7-7V6Z"/>',
    '<path d="M8 9h8"/>',
  ],
};

const GAME_EXTS = new Set(['exe', 'lnk', 'bat', 'cmd']);
const BRIDGE_IMAGE_EXTS = new Set([
  'png', 'jpg', 'jpeg', 'webp', 'bmp', 'tiff', 'tif', 'tga', 'gif', 'ico', 'qoi', 'svg',
]);

function hasLocalFilePath(item) {
  return Boolean(item && typeof item.path === 'string' && /^[a-zA-Z]:[\\/]/.test(item.path.trim()));
}

function getFileExtLower(filePath) {
  const raw = String(filePath || '').trim();
  const base = raw.split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

function makeIcon(name, size = 15) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  if (typeof name === 'string' && name.startsWith('space:')) {
    svg.innerHTML = getSpaceIconSvgMarkup(name.slice(6));
  } else {
    svg.innerHTML = (ICON_PATHS[name] || ICON_PATHS.app).join('');
  }
  return svg;
}

function formatRemaining(secs) {
  const totalMins = Math.max(1, Math.ceil((Number(secs) || 0) / 60));
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  if (h > 0) return t('palette.timeHoursMins', { h, m });
  return t('palette.timeMins', { m });
}

function loadAvailableSpaces() {
  return loadSpaces().map((s) => ({
    id: s.id,
    name: getSpaceDisplayName(s),
    icon: s.icon || 'grid',
    widgets: s.widgets || [],
  }));
}

function countRoutineActions(cfg, layoutIds) {
  if (!cfg || typeof cfg !== 'object') return 0;
  let count = 0;
  if (Array.isArray(cfg.targets) && cfg.targets.length > 0) count += 1;
  if (typeof cfg.audioOutputId === 'string' && cfg.audioOutputId.trim()) count += 1;
  if (Array.isArray(cfg.muteApps) && cfg.muteApps.length > 0) count += 1;
  if (cfg.layoutId && layoutIds.has(cfg.layoutId)) count += 1;
  if (cfg.startPomodoro) count += 1;
  if (cfg.closeOtherWebPanels) count += 1;
  return count;
}

function categoryLabel(cat) {
  switch (cat) {
    case 'window': return t('palette.catWindow');
    case 'file': return t('palette.catFile');
    case 'folder': return t('palette.catFolder');
    case 'snippet': return t('palette.catSnippet');
    case 'routine': return t('palette.catRoutine');
    case 'space': return t('palette.catSpace');
    case 'layout': return t('palette.catLayout');
    case 'power': return t('palette.catPower');
    case 'slate': return t('palette.catSlate');
    case 'slate-note': return t('palette.catNote');
    case 'slate-link': return t('palette.catLink');
    case 'slate-deadline': return t('palette.catDeadline');
    case 'slate-checklist': return t('palette.catChecklist');
    case 'slate-habit': return t('palette.catHabit');
    default: return t('palette.catApp');
  }
}

const KNOWN_FOLDER_KEYS = {
  Desktop: 'palette.folderDesktop',
  Downloads: 'palette.folderDownloads',
  Documents: 'palette.folderDocuments',
  Pictures: 'palette.folderPictures',
  Videos: 'palette.folderVideos',
  Music: 'palette.folderMusic',
};

function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  if (n < 1024) return t('palette.sizeBytes', { n });
  if (n < 1024 * 1024) return t('palette.sizeKb', { n: (n / 1024).toFixed(n < 10240 ? 1 : 0) });
  if (n < 1024 * 1024 * 1024) return t('palette.sizeMb', { n: (n / (1024 * 1024)).toFixed(1) });
  return t('palette.sizeGb', { n: (n / (1024 * 1024 * 1024)).toFixed(2) });
}

function localizeParentDisplay(parentDisplay) {
  const raw = String(parentDisplay || '').trim();
  if (!raw) return '';
  const sepIdx = raw.indexOf('\\');
  const head = sepIdx >= 0 ? raw.slice(0, sepIdx) : raw;
  const tail = sepIdx >= 0 ? raw.slice(sepIdx) : '';
  const key = KNOWN_FOLDER_KEYS[head];
  return key ? `${t(key)}${tail}` : raw;
}

function formatFileSubtitle(meta) {
  const parts = [];
  const locParent = localizeParentDisplay(meta?.parentDisplay);
  if (locParent) parts.push(locParent);
  if (!meta?.isDir && meta?.ext) parts.push(String(meta.ext).toUpperCase());
  if (!meta?.isDir) {
    const sizeLabel = formatFileSize(meta?.sizeBytes);
    if (sizeLabel) parts.push(sizeLabel);
  }
  return parts.join(' \u00b7 ');
}

function parseFileSearchIntent(rawQuery) {
  const trimmed = String(rawQuery || '').trim();
  if (!trimmed) return { isFileOnly: false, isDirectPath: false, fileQuery: '', limit: 0 };
  const prefixMatch = FILE_PREFIX_RE.exec(trimmed);
  if (prefixMatch) {
    const fq = prefixMatch[1].trim();
    return {
      isFileOnly: true,
      isDirectPath: DIRECT_PATH_RE.test(fq),
      fileQuery: fq,
      limit: 25,
    };
  }
  if (DIRECT_PATH_RE.test(trimmed)) {
    return { isFileOnly: true, isDirectPath: true, fileQuery: trimmed, limit: 20 };
  }
  if (trimmed.length >= 2) {
    return { isFileOnly: false, isDirectPath: false, fileQuery: trimmed, limit: 12 };
  }
  return { isFileOnly: false, isDirectPath: false, fileQuery: '', limit: 0 };
}

function toFilePaletteItem(meta) {
  const isDir = Boolean(meta.isDir);
  return {
    id: makeFileCommandId(meta.path),
    category: isDir ? 'folder' : 'file',
    icon: isDir ? 'folder' : 'file',
    title: meta.name || meta.path,
    subtitle: formatFileSubtitle(meta),
    keywords: '',
    kind: 'file',
    path: meta.path,
    parentDisplay: meta.parentDisplay || '',
    isDir,
    ext: meta.ext || '',
    sizeBytes: Number(meta.sizeBytes) || 0,
  };
}

function calcKindLabel(kind) {
  if (kind === 'unit') return t('palette.calc.kindUnit');
  if (kind === 'currency') return t('palette.calc.kindCurrency');
  return t('palette.calc.kindMath');
}

async function copyTextToClipboard(text) {
  const value = String(text ?? '');
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // fallback to execCommand below
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    return true;
  } catch {
    return false;
  }
}

export function createCommandPaletteView({ container, shellEl, invoke, emit, onClose }) {
  const searchViewEl = document.createElement('div');
  searchViewEl.className = 'pal-search-view';

  const searchWrap = document.createElement('div');
  searchWrap.className = 'pal-search-bar';
  const searchIcon = makeIcon('search', 16);
  searchIcon.classList.add('pal-search-icon');

  const searchInput = document.createElement('input');
  searchInput.type = 'text';
  searchInput.className = 'pal-search-input';
  searchInput.autocomplete = 'off';
  searchInput.spellcheck = false;
  searchInput.setAttribute('role', 'combobox');
  searchInput.setAttribute('aria-expanded', 'true');
  searchInput.setAttribute('aria-autocomplete', 'list');

  const statusEl = document.createElement('span');
  statusEl.className = 'pal-inline-status';
  statusEl.setAttribute('aria-live', 'polite');

  const sweepBtn = document.createElement('button');
  sweepBtn.type = 'button';
  sweepBtn.id = 'pal-sweep-btn';
  sweepBtn.className = 'pal-sweep-btn';
  sweepBtn.hidden = true;

  const scopePillsEl = document.createElement('div');
  scopePillsEl.className = 'pal-scope-pills';
  scopePillsEl.setAttribute('role', 'tablist');
  let activeScope = 'all';
  const scopeButtons = {};
  for (const scopeId of ['all', 'windows', 'commands']) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `pal-scope-pill${scopeId === 'all' ? ' is-active' : ''}`;
    b.dataset.scope = scopeId;
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', scopeId === 'all' ? 'true' : 'false');
    scopeButtons[scopeId] = b;
    scopePillsEl.appendChild(b);
  }

  searchWrap.append(searchIcon, searchInput, statusEl, scopePillsEl);

  const listEl = document.createElement('div');
  listEl.className = 'pal-list';
  listEl.setAttribute('role', 'listbox');

  const winHintEl = document.createElement('div');
  winHintEl.className = 'pal-win-hint';
  winHintEl.hidden = true;

  searchViewEl.append(searchWrap, listEl, winHintEl);

  // Embedded Snippets Manager view (inside Commands tab)
  const snippetsMgrEl = document.createElement('div');
  snippetsMgrEl.className = 'snip-manager';
  snippetsMgrEl.hidden = true;

  const snipHead = document.createElement('div');
  snipHead.className = 'snip-mgr-head';
  const snipHeadLeft = document.createElement('div');
  snipHeadLeft.className = 'snip-mgr-head-left';
  const snipBackBtn = document.createElement('button');
  snipBackBtn.type = 'button';
  snipBackBtn.className = 'snip-icon-btn';
  snipBackBtn.appendChild(makeIcon('back', 14));
  const snipHeadTitle = document.createElement('span');
  snipHeadTitle.className = 'snip-mgr-title';
  snipHeadLeft.append(snipBackBtn, snipHeadTitle);

  const snipNewBtn = document.createElement('button');
  snipNewBtn.type = 'button';
  snipNewBtn.className = 'snip-new-btn';
  const snipNewLabel = document.createElement('span');
  snipNewBtn.append(makeIcon('plus', 13), snipNewLabel);
  snipHead.append(snipHeadLeft, snipNewBtn);

  const snipListEl = document.createElement('div');
  snipListEl.className = 'snip-mgr-list';

  const snipForm = document.createElement('form');
  snipForm.className = 'snip-form';
  snipForm.hidden = true;
  const snipTopRow = document.createElement('div');
  snipTopRow.className = 'snip-form-row';
  const snipTitleInput = document.createElement('input');
  snipTitleInput.type = 'text';
  snipTitleInput.className = 'snip-input';
  snipTitleInput.required = true;
  snipTitleInput.maxLength = 80;
  snipTitleInput.autocomplete = 'off';
  const snipTriggerInput = document.createElement('input');
  snipTriggerInput.type = 'text';
  snipTriggerInput.className = 'snip-input is-trigger';
  snipTriggerInput.maxLength = 32;
  snipTriggerInput.autocomplete = 'off';
  snipTopRow.append(snipTitleInput, snipTriggerInput);

  const snipContentInput = document.createElement('textarea');
  snipContentInput.className = 'snip-textarea';
  snipContentInput.rows = 5;
  snipContentInput.required = true;

  const snipFormFoot = document.createElement('div');
  snipFormFoot.className = 'snip-form-foot';
  const snipVarsHint = document.createElement('span');
  snipVarsHint.className = 'snip-vars-hint';
  const snipFormBtns = document.createElement('div');
  snipFormBtns.className = 'snip-form-btns';
  const snipCancelBtn = document.createElement('button');
  snipCancelBtn.type = 'button';
  snipCancelBtn.className = 'snip-btn';
  const snipSaveBtn = document.createElement('button');
  snipSaveBtn.type = 'submit';
  snipSaveBtn.className = 'snip-btn is-primary';
  snipFormBtns.append(snipCancelBtn, snipSaveBtn);
  snipFormFoot.append(snipVarsHint, snipFormBtns);
  snipForm.append(snipTopRow, snipContentInput, snipFormFoot);

  snippetsMgrEl.append(snipHead, snipListEl, snipForm);
  container.replaceChildren(searchViewEl, snippetsMgrEl);

  let installedApps = [];
  let appsLoaded = false;
  let liveWindows = [];
  let sweptCount = 0;
  let sweepCandidateCount = 0;
  let userMovedSelection = false;
  let liveLoadSeq = 0;
  let activeFileResults = [];
  let fileSearchTimer = null;
  let fileSearchSeq = 0;
  let qrTimer = null;
  let qrReqSeq = 0;
  let qrState = { active: false, text: '', svg: '', error: '', loading: false, fromClipboard: false };
  let suppressClickUntil = 0;
  let powerStatus = { active: false, remainingSecs: 0, action: null };
  let micStatus = null;
  let allItems = [];
  let visibleItems = [];
  let selectedIdx = 0;
  let statusTimer = null;
  let isExecuting = false;
  let isSnippetsView = false;
  let editingSnippetId = null;
  let paletteHotkeys = {
    screenTranslate: 'Alt + T',
    screenOcr: 'Alt + Shift + T',
    screenPin: 'Alt + Shift + P',
    colorPicker: 'Alt + Shift + C',
    peekWindow: 'Alt + Q',
  };

  const formatHotkeyLabel = (raw) =>
    String(raw || '')
      .split('+')
      .map((p) => {
        const s = p.trim();
        return s === 'Control' ? 'Ctrl' : s;
      })
      .filter(Boolean)
      .join(' + ');

  const applyHotkeySettingsObj = (hk) => {
    if (!hk || typeof hk !== 'object') return;
    paletteHotkeys = {
      screenTranslate:
        typeof hk.screenTranslate === 'string' ? formatHotkeyLabel(hk.screenTranslate) : 'Alt + T',
      screenOcr: typeof hk.screenOcr === 'string' ? formatHotkeyLabel(hk.screenOcr) : 'Alt + Shift + T',
      screenPin: typeof hk.screenPin === 'string' ? formatHotkeyLabel(hk.screenPin) : 'Alt + Shift + P',
      colorPicker: typeof hk.colorPicker === 'string' ? formatHotkeyLabel(hk.colorPicker) : 'Alt + Shift + C',
      peekWindow: typeof hk.peekWindow === 'string' ? formatHotkeyLabel(hk.peekWindow) : 'Alt + Q',
    };
  };

  invoke?.('get_app_settings')
    ?.then((cfg) => {
      if (cfg?.hotkeys) {
        applyHotkeySettingsObj(cfg.hotkeys);
        renderList();
      }
    })
    ?.catch?.(() => {});

  window.__TAURI__?.event
    ?.listen?.('slate://hotkeys-changed', (ev) => {
      if (ev?.payload) {
        applyHotkeySettingsObj(ev.payload);
        renderList();
      }
    })
    ?.catch?.(() => {});

  const setStatus = (text, clearAfterMs = 0) => {
    if (statusTimer !== null) {
      clearTimeout(statusTimer);
      statusTimer = null;
    }
    statusEl.textContent = text || '';
    if (text && clearAfterMs > 0) {
      statusTimer = setTimeout(() => {
        statusTimer = null;
        statusEl.textContent = '';
      }, clearAfterMs);
    }
  };

  const applyTranslationsLocal = () => {
    searchInput.placeholder = t('palette.searchPlaceholder');
    searchInput.setAttribute('aria-label', t('palette.searchPlaceholder'));
    snipHeadTitle.textContent = t('palette.snippets.managerTitle');
    snipBackBtn.title = t('palette.snippets.backTitle');
    snipBackBtn.setAttribute('aria-label', t('palette.snippets.backTitle'));
    snipNewLabel.textContent = t('palette.snippets.newBtn');
    snipTitleInput.placeholder = t('palette.snippets.titlePlaceholder');
    snipTriggerInput.placeholder = t('palette.snippets.triggerPlaceholder');
    snipContentInput.placeholder = t('palette.snippets.contentPlaceholder');
    snipVarsHint.textContent = t('palette.snippets.varsHint');
    snipCancelBtn.textContent = t('common.cancel');
    snipSaveBtn.textContent = t('common.save');
    winHintEl.textContent = t('palette.winHintBar');
    syncScopePillsUi();
  };

  const syncScopePillsUi = () => {
    const winCount = Array.isArray(liveWindows) ? liveWindows.length : 0;
    if (scopeButtons.all) scopeButtons.all.textContent = t('palette.scopeAll');
    if (scopeButtons.windows) {
      scopeButtons.windows.textContent =
        winCount > 0
          ? `${t('palette.scopeWindows')} · ${winCount}`
          : t('palette.scopeWindows');
    }
    if (scopeButtons.commands) scopeButtons.commands.textContent = t('palette.scopeCommands');
    for (const [id, btn] of Object.entries(scopeButtons)) {
      const on = id === activeScope;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    }
  };

  const setScope = (nextScope) => {
    const resolved = nextScope === 'windows' || nextScope === 'commands' ? nextScope : 'all';
    if (activeScope === resolved) return;
    activeScope = resolved;
    userMovedSelection = false;
    selectedIdx = 0;
    syncScopePillsUi();
    renderList();
    focusSearch();
  };

  scopePillsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('.pal-scope-pill');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    setScope(btn.dataset.scope);
  });

  const updateSweepButton = () => {
    sweepBtn.hidden = true;
    sweepBtn.dataset.mode = '';
  };

  const toLiveWindowItem = (w) => {
    const metaParts = [];
    if (w.appName) metaParts.push(w.appName);
    if (w.folderPath) metaParts.push(w.folderPath);
    if (w.monitorIndex > 1) metaParts.push(t('palette.winMonitorBadge', { n: w.monitorIndex }));
    if (w.isMinimized) metaParts.push(t('palette.winMinimizedBadge'));
    if (w.isElevated) metaParts.push(t('palette.winAdminBadge'));
    return {
      id: `win:${w.hwnd}`,
      category: 'window',
      icon: 'window',
      title: w.primaryTitle || w.title || w.appName || 'Window',
      subtitle: metaParts.join(' · '),
      keywords: `${w.title || ''} ${w.appName || ''} ${w.exeName || ''} ${w.folderPath || ''}`,
      kind: 'live-window',
      hwnd: w.hwnd,
      iconPath: w.iconPath || '',
      isCurrent: Boolean(w.isCurrent),
      isMinimized: Boolean(w.isMinimized),
      isElevated: Boolean(w.isElevated),
      isPocket: Boolean(w.isPocket),
    };
  };

  const resolvePreferredInitialWindowIndex = (items) => {
    // Rule #2: with empty query, default-select the 2nd MRU window (first non-current live window)
    // so Alt+Space -> Enter works as an instant A <-> B toggle.
    const prevIdx = items.findIndex((it) => it.kind === 'live-window' && !it.isCurrent);
    if (prevIdx >= 0) return prevIdx;
    return 0;
  };

  const syncWinHintVisibility = () => {
    const cur = visibleItems[selectedIdx];
    winHintEl.hidden = !(cur && cur.kind === 'live-window');
  };

  const buildItems = () => {
    const items = [];
    const layouts = loadWindowLayouts();
    const layoutIds = new Set(layouts.map((l) => l.id));

    // 1) Power timer cancel (if active)
    if (powerStatus?.active) {
      items.push({
        id: 'power:cancel',
        category: 'power',
        icon: 'powerCancel',
        title: t('palette.powerCancelActive'),
        subtitle: t('palette.powerRemainingMeta', { time: formatRemaining(powerStatus.remainingSecs) }),
        keywords: 'power timer cancel stop off',
        kind: 'power-cancel',
      });
    }

    // 1b) Live open windows in MRU order
    for (const w of liveWindows) {
      if (w && w.hwnd) items.push(toLiveWindowItem(w));
    }
    syncScopePillsUi();

    // 2) Dynamic Spaces switching (in current dock tab order)
    const availableSpaces = loadAvailableSpaces();
    availableSpaces.forEach((space, idx) => {
      items.push({
        id: `space:${space.id}`,
        category: 'space',
        icon: `space:${space.icon}`,
        title: t('palette.switchSpaceTitle', { name: space.name }),
        subtitle: idx < 9 ? `Ctrl+${idx + 1}` : '',
        keywords: `${space.name} space workspace tab switch \u043f\u0440\u043e\u0441\u0442\u0440\u0430\u043d\u0441\u0442\u0432\u043e \u043f\u0440\u043e\u0441\u0442\u0456\u0440 \u0432\u043a\u043b\u0430\u0434\u043a\u0430`,
        kind: 'switch-space',
        spaceId: space.id,
      });
    });

    // 2b) Context Routines
    for (const space of availableSpaces) {
      try {
        const raw = localStorage.getItem(ROUTINE_PREFIX + space.id);
        if (!raw) continue;
        const cfg = JSON.parse(raw);
        const steps = countRoutineActions(cfg, layoutIds);
        if (steps <= 0) continue;
        items.push({
          id: `routine:${space.id}`,
          category: 'routine',
          icon: 'routine',
          title: t('palette.routineItemTitle', { name: space.name }),
          subtitle: t('palette.routineStepsMeta', { count: steps }),
          keywords: `routine session context ${space.name}`,
          kind: 'routine',
          spaceId: space.id,
        });
      } catch {
        // ignore invalid routine JSON
      }
    }

    // 3) Window Layouts
    for (const layout of layouts) {
      const winCount = Array.isArray(layout.slots)
        ? layout.slots.filter((s) => s && s.enabled !== false).length
        : 0;
      items.push({
        id: `layout:${layout.id}`,
        category: 'layout',
        icon: 'layout',
        title: String(layout.name || layout.id),
        subtitle: t('palette.layoutWindowsMeta', { count: winCount }),
        keywords: 'layout snap windows grid',
        kind: 'layout',
        layoutId: layout.id,
      });
    }

    // 3b) 1-Click Space Scenes
    const savedScenes = loadAllSpaceScenes();
    for (const space of availableSpaces) {
      const scene = savedScenes[space.id];
      if (!scene || !Array.isArray(scene.slots) || scene.slots.length === 0) continue;
      items.push({
        id: `scene:${space.id}`,
        category: 'layout',
        icon: 'layout',
        title: t('palette.sceneItemTitle', { name: space.name }),
        subtitle: t('palette.sceneWindowsMeta', { count: scene.slots.length }),
        keywords: `scene focus windows ${space.name} сцена фокус окна вікна`,
        kind: 'space-scene',
        spaceId: space.id,
      });
    }

    // 4) PC Power timer presets
    items.push(
      {
        id: 'power:sleep-30m',
        category: 'power',
        icon: 'power',
        title: t('palette.powerSleep30m'),
        subtitle: '',
        keywords: 'sleep pc timer 30',
        kind: 'power-start',
        powerAction: 'sleep',
        durationSecs: 1800,
      },
      {
        id: 'power:shutdown-1h',
        category: 'power',
        icon: 'power',
        title: t('palette.powerShutdown1h'),
        subtitle: '',
        keywords: 'shutdown off power timer 1h 60',
        kind: 'power-start',
        powerAction: 'shutdown',
        durationSecs: 3600,
      },
      {
        id: 'power:shutdown-2h',
        category: 'power',
        icon: 'power',
        title: t('palette.powerShutdown2h'),
        subtitle: '',
        keywords: 'shutdown off power timer 2h 120',
        kind: 'power-start',
        powerAction: 'shutdown',
        durationSecs: 7200,
      },
    );

    // 5) Core Slate actions
    const micMeta = micStatus?.available
      ? (micStatus.muted ? t('palette.micMutedMeta') : t('palette.micLiveMeta'))
      : '';
    items.push(
      {
        id: 'slate:open-main',
        category: 'slate',
        icon: 'slate',
        title: t('palette.actionOpenSlate'),
        subtitle: '',
        keywords: 'slate open show main window home',
        kind: 'main-action',
        actionType: 'open-slate',
      },
      {
        id: 'slate:toggle-ai',
        category: 'slate',
        icon: 'ai',
        title: t('palette.actionToggleAi'),
        subtitle: '',
        keywords: 'ai gemini chatgpt claude drawer panel',
        kind: 'main-action',
        actionType: 'toggle-ai',
      },
      {
        id: 'slate:toggle-mic',
        category: 'slate',
        icon: 'mic',
        title: t('palette.actionToggleMic'),
        subtitle: micMeta,
        keywords: 'mic microphone mute unmute voice alt g',
        kind: 'toggle-mic',
      },
      {
        id: 'slate:toggle-island',
        category: 'slate',
        icon: 'island',
        title: t('palette.actionToggleIsland'),
        subtitle: '',
        keywords: 'dynamic island media mixer alt m',
        kind: 'toggle-island',
      },
      {
        id: 'slate:open-settings',
        category: 'slate',
        icon: 'settings',
        title: t('palette.actionOpenSettings'),
        subtitle: '',
        keywords: 'settings preferences hotkeys backup language',
        kind: 'main-action',
        actionType: 'open-settings',
      },
      {
        id: 'slate:tool-drop-studio',
        category: 'slate',
        icon: 'share',
        title: t('palette.actionToolDropStudio'),
        subtitle: t('palette.toolModalMeta'),
        keywords: 'drop studio wifi share phone file transfer \u0434\u0440\u043e\u043f \u0441\u0442\u0443\u0434\u0438\u044f \u0441\u0442\u0443\u0434\u0456\u044f \u043f\u0435\u0440\u0435\u0434\u0430\u0442\u044c \u0444\u0430\u0439\u043b \u0442\u0435\u043b\u0435\u0444\u043e\u043d qr',
        kind: 'tool-modal',
        toolType: 'drop-studio',
      },
      {
        id: 'slate:tool-image-converter',
        category: 'slate',
        icon: 'image',
        title: t('palette.actionToolImageConverter'),
        subtitle: t('palette.toolModalMeta'),
        keywords: 'image converter photo png jpg webp ico resize crop \u043a\u043e\u043d\u0432\u0435\u0440\u0442\u0435\u0440 \u0444\u043e\u0442\u043e \u0438\u0437\u043e\u0431\u0440\u0430\u0436\u0435\u043d\u0438\u0439 \u0437\u043e\u0431\u0440\u0430\u0436\u0435\u043d\u044c \u043a\u0430\u0440\u0442\u0438\u043d\u043a\u0430',
        kind: 'tool-modal',
        toolType: 'image-converter',
      },
      {
        id: 'slate:tool-pdf-tools',
        category: 'slate',
        icon: 'file',
        title: t('palette.actionToolPdfTools'),
        subtitle: t('palette.toolModalMeta'),
        keywords: 'pdf tools merge split extract pages images \u043f\u0434\u0444 \u043e\u0431\u044a\u0435\u0434\u0438\u043d\u0438\u0442\u044c \u0440\u0430\u0437\u0434\u0435\u043b\u0438\u0442\u044c \u0456\u043d\u0441\u0442\u0440\u0443\u043c\u0435\u043d\u0442\u0438 \u0438\u043d\u0441\u0442\u0440\u0443\u043c\u0435\u043d\u0442\u044b',
        kind: 'tool-modal',
        toolType: 'pdf-tools',
      },
      {
        id: 'slate:create-space',
        category: 'space',
        icon: 'space:grid',
        title: t('palette.actionCreateSpace'),
        subtitle: '',
        keywords: 'new create add space workspace tab \u0441\u043e\u0437\u0434\u0430\u0442\u044c \u043d\u043e\u0432\u043e\u0435 \u043f\u0440\u043e\u0441\u0442\u0440\u0430\u043d\u0441\u0442\u0432\u043e \u0441\u0442\u0432\u043e\u0440\u0438\u0442\u0438 \u043f\u0440\u043e\u0441\u0442\u0456\u0440',
        kind: 'main-action',
        actionType: 'create-space',
      },
      {
        id: 'slate:configure-space-widgets',
        category: 'space',
        icon: 'settings',
        title: t('palette.actionConfigureSpaceWidgets'),
        subtitle: '',
        keywords: 'configure widgets space modules layout edit \u043d\u0430\u0441\u0442\u0440\u043e\u0438\u0442\u044c \u0432\u0438\u0434\u0436\u0435\u0442\u044b \u043f\u0440\u043e\u0441\u0442\u0440\u0430\u043d\u0441\u0442\u0432\u0430 \u043d\u0430\u043b\u0430\u0448\u0442\u0443\u0432\u0430\u0442\u0438 \u0432\u0456\u0434\u0436\u0435\u0442\u0438',
        kind: 'main-action',
        actionType: 'configure-space-widgets',
      },
      {
        id: 'slate:screen-translate',
        category: 'slate',
        icon: 'translate',
        title: t('palette.actionScreenTranslate'),
        subtitle: paletteHotkeys.screenTranslate,
        keywords:
          'translate screen game overlay ocr subtitle english russian ukrainian \u043f\u0435\u0440\u0435\u0432\u043e\u0434 \u043f\u0435\u0440\u0435\u0432\u0435\u0441\u0442\u0438 \u044d\u043a\u0440\u0430\u043d \u0438\u0433\u0440\u0430 \u043f\u0435\u0440\u0435\u043a\u043b\u0430\u0434 \u043f\u0435\u0440\u0435\u043a\u043b\u0430\u0441\u0442\u0438 \u0435\u043a\u0440\u0430\u043d',
        kind: 'screen-translate',
      },
      {
        id: 'slate:screen-ocr',
        category: 'slate',
        icon: 'ocr',
        title: t('palette.actionScreenOcr'),
        subtitle: paletteHotkeys.screenOcr,
        keywords: 'ocr extract scan text screen photo video \u0442\u0435\u043a\u0441\u0442 \u0441\u043a\u0440\u0438\u043d \u0444\u043e\u0442\u043e \u0432\u0438\u0434\u0435\u043e \u0440\u043e\u0437\u043f\u0456\u0437\u043d\u0430\u0442\u0438 \u0440\u0430\u0441\u043f\u043e\u0437\u043d\u0430\u0442\u044c',
        kind: 'screen-ocr',
      },
      {
        id: 'slate:screen-pin',
        category: 'slate',
        icon: 'pin',
        title: t('palette.actionScreenPin'),
        subtitle: paletteHotkeys.screenPin,
        keywords: 'pin screen pin freeze region float crop \u0437\u0430\u043a\u0440\u0435\u043f\u0438\u0442\u044c \u043f\u0438\u043d \u044d\u043a\u0440\u0430\u043d \u0444\u0440\u0430\u0433\u043c\u0435\u043d\u0442 \u0437\u0430\u043a\u0440\u0456\u043f\u0438\u0442\u0438 \u0435\u043a\u0440\u0430\u043d',
        kind: 'screen-pin',
      },
      {
        id: 'slate:color-picker',
        category: 'slate',
        icon: 'eyedropper',
        title: t('palette.actionColorPicker'),
        subtitle: paletteHotkeys.colorPicker,
        keywords: 'color picker eyedropper hex rgb hsl pip \u0446\u0432\u0435\u0442 \u043f\u0438\u043f\u0435\u0442\u043a\u0430 \u043a\u043e\u043b\u0456\u0440 \u043f\u0456\u043f\u0435\u0442\u043a\u0430',
        kind: 'color-picker',
      },
      {
        id: 'slate:pixel-ruler',
        category: 'slate',
        icon: 'ruler',
        title: t('palette.actionPixelRuler'),
        subtitle: '',
        keywords: 'ruler measure pixel size distance \u043b\u0438\u043d\u0435\u0439\u043a\u0430 \u0438\u0437\u043c\u0435\u0440\u0438\u0442\u044c \u043f\u0438\u043a\u0441\u0435\u043b\u0438 \u043b\u0456\u043d\u0456\u0439\u043a\u0430 \u0432\u0438\u043c\u0456\u0440\u044f\u0442\u0438',
        kind: 'pixel-ruler',
      },
      {
        id: 'slate:manage-snippets',
        category: 'slate',
        icon: 'snippet',
        title: t('palette.actionManageSnippets'),
        subtitle: '',
        keywords: 'snippet snippets template templates macro text \u0441\u043d\u0438\u043f\u043f\u0435\u0442 \u0448\u0430\u0431\u043b\u043e\u043d \u0441\u043d\u0456\u043f\u0435\u0442',
        kind: 'manage-snippets',
      },
      {
        id: 'slate:refresh-apps',
        category: 'slate',
        icon: 'refresh',
        title: t('palette.actionRefreshApps'),
        subtitle: '',
        keywords: 'refresh reload scan apps programs index',
        kind: 'refresh-apps',
      },
    );

    // 5b) Saved text snippets
    for (const snip of getSnippets()) {
      const preview = snip.content.replace(/\s+/g, ' ').trim().slice(0, 70);
      items.push({
        id: `snippet:${snip.id}`,
        category: 'snippet',
        icon: 'snippet',
        title: snip.title,
        trigger: snip.trigger || '',
        subtitle: snip.trigger ? `${snip.trigger} \u00b7 ${preview}` : preview,
        keywords: `${snip.trigger || ''} ${snip.content.slice(0, 120)}`,
        kind: 'snippet',
        snippetId: snip.id,
        snippetContent: snip.content,
      });
    }

    // 6) Installed Windows apps
    for (const app of installedApps) {
      if (!app || !app.path || !app.name) continue;
      items.push({
        id: app.id || `app:${app.name.toLowerCase()}`,
        category: 'app',
        icon: 'app',
        title: app.name,
        subtitle: '',
        keywords: '',
        kind: 'app',
        path: app.path,
      });
    }

    // 7) Pinned local files & folders (instant access even on empty search)
    const pinnedSet = new Set(getPinnedCommandIds());
    const pinnedFilesMeta = loadPinnedFilesMeta();
    for (const [id, meta] of Object.entries(pinnedFilesMeta)) {
      if (!pinnedSet.has(id) || !meta || !meta.path) continue;
      items.push(toFilePaletteItem(meta));
    }

    allItems = items;
  };

  const renderSnippetsManagerList = () => {
    const snippets = getSnippets();
    if (snippets.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'pal-empty';
      empty.textContent = t('palette.snippets.empty');
      snipListEl.replaceChildren(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const snip of snippets) {
      const row = document.createElement('div');
      row.className = 'snip-row';

      const info = document.createElement('div');
      info.className = 'snip-row-info';
      const head = document.createElement('div');
      head.className = 'snip-row-head';
      const titleEl = document.createElement('span');
      titleEl.className = 'snip-row-title';
      titleEl.textContent = snip.title;
      head.appendChild(titleEl);
      if (snip.trigger) {
        const trig = document.createElement('span');
        trig.className = 'snip-trigger-pill';
        trig.textContent = snip.trigger;
        head.appendChild(trig);
      }
      const prev = document.createElement('div');
      prev.className = 'snip-row-preview';
      prev.textContent = snip.content.replace(/\s+/g, ' ').trim();
      info.append(head, prev);

      const actions = document.createElement('div');
      actions.className = 'snip-row-actions';

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'snip-icon-btn';
      editBtn.title = t('palette.snippets.editTitle');
      editBtn.setAttribute('aria-label', t('palette.snippets.editTitle'));
      editBtn.appendChild(makeIcon('edit', 13));
      editBtn.addEventListener('click', () => openSnippetForm(snip));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'snip-icon-btn is-danger';
      delBtn.title = t('palette.snippets.deleteTitle');
      delBtn.setAttribute('aria-label', t('palette.snippets.deleteTitle'));
      delBtn.appendChild(makeIcon('close', 13));
      delBtn.addEventListener('click', () => {
        deleteSnippet(snip.id);
        buildItems();
        renderSnippetsManagerList();
      });

      actions.append(editBtn, delBtn);
      row.append(info, actions);
      frag.appendChild(row);
    }
    snipListEl.replaceChildren(frag);
  };

  const openSnippetForm = (snip = null) => {
    editingSnippetId = snip?.id || null;
    snipTitleInput.value = snip?.title || '';
    snipTriggerInput.value = snip?.trigger || '';
    snipContentInput.value = snip?.content || '';
    snipListEl.hidden = true;
    snipForm.hidden = false;
    snipNewBtn.hidden = true;
    requestAnimationFrame(() => snipTitleInput.focus());
  };

  const closeSnippetForm = () => {
    editingSnippetId = null;
    snipForm.hidden = true;
    snipListEl.hidden = false;
    snipNewBtn.hidden = false;
    renderSnippetsManagerList();
  };

  const openSnippetsManager = () => {
    isSnippetsView = true;
    searchViewEl.hidden = true;
    snippetsMgrEl.hidden = false;
    closeSnippetForm();
  };

  const closeSnippetsManager = () => {
    isSnippetsView = false;
    editingSnippetId = null;
    snipForm.hidden = true;
    snipListEl.hidden = false;
    snipNewBtn.hidden = false;
    snippetsMgrEl.hidden = true;
    searchViewEl.hidden = false;
    buildItems();
    renderList();
    focusSearch();
  };

  snipBackBtn.addEventListener('click', () => {
    if (!snipForm.hidden) {
      closeSnippetForm();
    } else {
      closeSnippetsManager();
    }
  });
  snipNewBtn.addEventListener('click', () => openSnippetForm(null));
  snipCancelBtn.addEventListener('click', closeSnippetForm);
  snipForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const titleVal = snipTitleInput.value.trim();
    const contentVal = snipContentInput.value;
    if (!titleVal || !contentVal.trim()) return;
    saveSnippet({
      id: editingSnippetId || undefined,
      title: titleVal,
      trigger: snipTriggerInput.value.trim(),
      content: contentVal,
    });
    buildItems();
    closeSnippetForm();
  });

  const scheduleFileSearch = (rawQuery) => {
    if (fileSearchTimer !== null) {
      clearTimeout(fileSearchTimer);
      fileSearchTimer = null;
    }
    const intent = parseFileSearchIntent(rawQuery);
    const shouldQuery =
      intent.isDirectPath || (intent.fileQuery && intent.fileQuery.length >= 2);
    if (!shouldQuery) {
      fileSearchSeq += 1;
      if (activeFileResults.length > 0) {
        activeFileResults = [];
      }
      return;
    }

    const mySeq = ++fileSearchSeq;
    fileSearchTimer = setTimeout(async () => {
      fileSearchTimer = null;
      try {
        const altQuery = flipKeyboardLayout(intent.fileQuery);
        const rows = await invoke('search_local_files', {
          query: intent.fileQuery,
          altQuery: altQuery && altQuery !== intent.fileQuery ? altQuery : null,
          limit: intent.limit,
        });
        if (mySeq !== fileSearchSeq || isSnippetsView) return;
        activeFileResults = Array.isArray(rows) ? rows : [];
        const keepId = visibleItems[selectedIdx]?.id || null;
        renderList(keepId);
      } catch {
        if (mySeq === fileSearchSeq) activeFileResults = [];
      }
    }, 70);
  };

  const parseQrQuery = (raw) => {
    const trimmed = String(raw || '').trim();
    const m = /^qr(?:\s+([\s\S]*))?$/i.exec(trimmed);
    if (!m) return null;
    return { text: (m[1] || '').trim() };
  };

  const parseSvgElement = (svgStr) => {
    if (typeof svgStr !== 'string' || !svgStr.trim().startsWith('<svg')) return null;
    const doc = new DOMParser().parseFromString(svgStr, 'image/svg+xml');
    const svg = doc.documentElement;
    if (!svg || svg.nodeName.toLowerCase() !== 'svg') return null;
    return document.importNode(svg, true);
  };

  const readClipboardForQr = async () => {
    try {
      if (navigator.clipboard?.readText) {
        const txt = await navigator.clipboard.readText();
        if (typeof txt === 'string' && txt.trim()) return txt.trim();
      }
    } catch {
      // fall back to clipboard history command
    }
    try {
      const snap = await invoke('get_clipboard_history');
      const items = Array.isArray(snap?.items) ? snap.items : [];
      const firstText = items.find((it) => it?.kind === 'text' && typeof it.text === 'string' && it.text.trim());
      return firstText ? firstText.text.trim() : '';
    } catch {
      return '';
    }
  };

  const clearQrState = () => {
    if (qrTimer !== null) {
      clearTimeout(qrTimer);
      qrTimer = null;
    }
    qrReqSeq += 1;
    qrState = { active: false, text: '', svg: '', error: '', loading: false, fromClipboard: false };
  };

  const scheduleQrLookup = (rawQuery) => {
    const parsed = parseQrQuery(rawQuery);
    if (!parsed) {
      clearQrState();
      return;
    }
    if (qrTimer !== null) {
      clearTimeout(qrTimer);
      qrTimer = null;
    }
    const mySeq = ++qrReqSeq;
    const isBare = !parsed.text;
    qrState = {
      active: true,
      text: parsed.text,
      svg: '',
      error: '',
      loading: true,
      fromClipboard: isBare,
    };

    const run = async () => {
      let targetText = parsed.text;
      if (isBare) {
        targetText = await readClipboardForQr();
        if (mySeq !== qrReqSeq || isSnippetsView) return;
        if (!targetText) {
          qrState = {
            active: true,
            text: '',
            svg: '',
            error: t('palette.qrEmptyClipboard'),
            loading: false,
            fromClipboard: true,
          };
          renderList();
          return;
        }
      }
      if (new TextEncoder().encode(targetText).length > 2048) {
        qrState = {
          active: true,
          text: targetText,
          svg: '',
          error: t('palette.qrTooLong'),
          loading: false,
          fromClipboard: isBare,
        };
        renderList();
        return;
      }
      try {
        const svg = await invoke('generate_qr_svg', { text: targetText });
        if (mySeq !== qrReqSeq || isSnippetsView) return;
        qrState = {
          active: true,
          text: targetText,
          svg: typeof svg === 'string' ? svg : '',
          error: '',
          loading: false,
          fromClipboard: isBare,
        };
      } catch (err) {
        if (mySeq !== qrReqSeq || isSnippetsView) return;
        qrState = {
          active: true,
          text: targetText,
          svg: '',
          error: String(err || ''),
          loading: false,
          fromClipboard: isBare,
        };
      }
      renderList();
    };

    if (isBare) {
      run();
    } else {
      qrTimer = setTimeout(() => {
        qrTimer = null;
        run();
      }, 150);
    }
  };

  const toggleItemPin = (item) => {
    if (!item || item.kind === 'calc-answer' || item.kind === 'qr-card') return;
    const nowPinned = togglePinCommand(item.id);
    if (item.kind === 'file') {
      if (nowPinned) savePinnedFileMeta(item);
      else removePinnedFileMeta(item.id);
      buildItems();
    }
    renderList(item.id);
    searchInput.focus();
  };

  const bindFileDrag = (row, item) => {
    row.addEventListener('pointerdown', (downEvent) => {
      if (downEvent.button !== 0) return;
      if (downEvent.target.closest('button')) return;
      const startX = downEvent.clientX;
      const startY = downEvent.clientY;
      let startedDrag = false;
      const dragTarget = shellEl || container;

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };

      const onMove = async (moveEvent) => {
        if (startedDrag) return;
        const dist = Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY);
        if (dist <= 6) return;
        startedDrag = true;
        cleanup();
        suppressClickUntil = Date.now() + 500;
        dragTarget.classList.add('palette-window-dragging');
        try {
          await invoke('start_file_drag', { path: item.path });
        } catch {
          // ignore drag cancellation or transient errors
        } finally {
          dragTarget.classList.remove('palette-window-dragging');
          suppressClickUntil = Date.now() + 200;
        }
      };

      const onUp = () => {
        cleanup();
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
  };

  const toSlatePaletteItem = (hit) => ({
    id: hit.id,
    kind: 'slate-item',
    entityType: hit.entityType,
    category: `slate-${hit.entityType}`,
    icon: hit.entityType,
    title: hit.title,
    subtitle: hit.subtitle || '',
    payload: hit,
  });

  let slateSearchIndex = collectSlateSearchIndex(localStorage);
  const refreshSlateSearchIndex = () => {
    slateSearchIndex = collectSlateSearchIndex(localStorage);
  };
  window.addEventListener('storage', refreshSlateSearchIndex);

  const renderList = (preferredId = null) => {
    const usage = loadPaletteUsage();
    const pinnedIds = getPinnedCommandIds();
    const pinnedSet = new Set(pinnedIds);
    const rawQuery = searchInput.value;
    const intent = parseFileSearchIntent(rawQuery);
    const fileItems = activeFileResults.map(toFilePaletteItem);
    const trimmedQuery = String(rawQuery || '').trim();

    let matched;
    if (activeScope === 'windows' && !intent.isFileOnly) {
      const winOnly = allItems.filter((it) => it.kind === 'live-window');
      matched = trimmedQuery
        ? searchCommands(winOnly, rawQuery, usage, pinnedIds)
        : winOnly;
    } else if (intent.isFileOnly) {
      matched = fileItems;
    } else {
      const sourceItems =
        activeScope === 'commands'
          ? allItems.filter((it) => it.kind !== 'live-window')
          : allItems;
      const cmdMatched = searchCommands(sourceItems, rawQuery, usage, pinnedIds);
      const slateHits = trimmedQuery.length >= 2
        ? searchSlateItems(rawQuery, slateSearchIndex, {
            limit: 7,
            altQueries: getFlippedVariants(rawQuery),
            labels: {
              done: t('palette.statusDone'),
              active: t('palette.statusActive'),
            },
          }).map(toSlatePaletteItem)
        : [];
      const extraFiles = intent.fileQuery.length >= 2 && fileItems.length > 0
        ? (() => {
            const seenIds = new Set(cmdMatched.map((it) => it.id));
            return fileItems.filter((it) => !seenIds.has(it.id));
          })()
        : [];

      if (slateHits.length > 0) {
        const leadingCmds = cmdMatched.slice(0, 4);
        const trailingCmds = cmdMatched.slice(4);
        matched = [...leadingCmds, ...slateHits, ...trailingCmds, ...extraFiles].slice(0, SEARCH_MAX_ITEMS);
      } else if (extraFiles.length > 0) {
        matched = [...cmdMatched, ...extraFiles].slice(0, SEARCH_MAX_ITEMS);
      } else {
        matched = cmdMatched;
      }
    }
    const calcResult = intent.isFileOnly || qrState.active ? null : evaluatePaletteQuery(rawQuery, getLang());

    if (calcResult?.needsFxRefresh) {
      refreshCurrencyRatesIfNeeded().then((updated) => {
        if (updated && !isSnippetsView) renderList();
      });
    }

    const headItems = [];
    if (qrState.active) {
      headItems.push({ id: '__qr_bridge__', kind: 'qr-card', qr: qrState });
    } else if (calcResult) {
      headItems.push({ id: '__calc_answer__', kind: 'calc-answer', calcResult });
    }
    visibleItems = headItems.length ? [...headItems, ...matched] : matched;

    if (visibleItems.length === 0) {
      selectedIdx = 0;
      const empty = document.createElement('div');
      empty.className = 'pal-empty';
      empty.textContent = t('palette.emptySearch');
      listEl.replaceChildren(empty);
      syncWinHintVisibility();
      return;
    }
    if (preferredId) {
      const keptIdx = visibleItems.findIndex((it) => it.id === preferredId);
      if (keptIdx >= 0) selectedIdx = keptIdx;
    }
    if (selectedIdx >= visibleItems.length) selectedIdx = 0;
    if (selectedIdx < 0) selectedIdx = visibleItems.length - 1;

    const frag = document.createDocumentFragment();
    visibleItems.forEach((item, idx) => {
      if (item.kind === 'qr-card') {
        const q = item.qr;
        const card = document.createElement('div');
        card.className = `palette-qr-card${idx === selectedIdx ? ' is-selected' : ''}`;
        card.setAttribute('role', 'option');
        card.setAttribute('tabindex', '-1');
        card.setAttribute('aria-selected', idx === selectedIdx ? 'true' : 'false');

        const plate = document.createElement('div');
        plate.className = 'pal-qr-box';
        if (q.svg) {
          const svgEl = parseSvgElement(q.svg);
          if (svgEl) plate.appendChild(svgEl);
        } else {
          const ph = document.createElement('span');
          ph.className = 'pal-qr-placeholder';
          ph.textContent = q.loading ? '...' : 'QR';
          plate.appendChild(ph);
        }

        const info = document.createElement('div');
        info.className = 'pal-qr-info';
        const titleRow = document.createElement('div');
        titleRow.className = 'pal-qr-title';
        titleRow.textContent = t('palette.qrTitle');
        if (q.fromClipboard && q.text) {
          const badge = document.createElement('span');
          badge.className = 'pal-qr-badge';
          badge.textContent = t('palette.qrFromClipboard');
          titleRow.appendChild(badge);
        }

        const desc = document.createElement('div');
        desc.className = `pal-qr-text${q.error ? ' is-error' : ''}`;
        desc.textContent = q.error || (q.loading ? t('palette.qrLoading') : q.text);

        const foot = document.createElement('div');
        foot.className = 'pal-qr-foot';
        if (q.text && !q.error) {
          const copyBtn = document.createElement('button');
          copyBtn.type = 'button';
          copyBtn.className = 'pal-qr-copy-btn';
          copyBtn.textContent = t('palette.qrCopyText');
          copyBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            executePaletteItem(item);
          });
          const hint = document.createElement('span');
          hint.className = 'pal-qr-hint';
          hint.textContent = t('palette.qrHint');
          foot.append(copyBtn, hint);
        }

        info.append(titleRow, desc, foot);
        card.append(plate, info);
        card.addEventListener('mouseenter', () => {
          if (selectedIdx !== idx) {
            selectedIdx = idx;
            updateSelectionVisual();
          }
        });
        card.addEventListener('click', () => {
          if (q.text && !q.error) {
            selectedIdx = idx;
            executePaletteItem(item);
          }
        });
        frag.appendChild(card);
        return;
      }

      if (item.kind === 'calc-answer') {
        const res = item.calcResult;
        const card = document.createElement('div');
        card.className = `palette-answer-card${idx === selectedIdx ? ' is-selected' : ''}`;
        card.setAttribute('role', 'option');
        card.setAttribute('tabindex', '-1');
        card.setAttribute('aria-selected', idx === selectedIdx ? 'true' : 'false');

        const left = document.createElement('div');
        left.className = 'pal-ans-left';
        const exprEl = document.createElement('div');
        exprEl.className = 'pal-ans-expr';
        exprEl.textContent = res.expression;
        const metaEl = document.createElement('div');
        metaEl.className = 'pal-ans-meta';
        metaEl.textContent = res.isOfflineRate
          ? `${calcKindLabel(res.kind)} \u00b7 ${t('palette.calc.offlineHint')}`
          : calcKindLabel(res.kind);
        left.append(exprEl, metaEl);

        const right = document.createElement('div');
        right.className = 'pal-ans-right';
        const valEl = document.createElement('span');
        valEl.className = 'pal-ans-value';
        valEl.textContent = res.displayValue;
        const copyIcon = document.createElement('span');
        copyIcon.className = 'pal-ans-copy';
        copyIcon.appendChild(makeIcon('copy', 14));
        right.append(valEl, copyIcon);

        card.append(left, right);
        card.addEventListener('mouseenter', () => {
          if (selectedIdx !== idx) {
            selectedIdx = idx;
            updateSelectionVisual();
          }
        });
        card.addEventListener('click', () => {
          selectedIdx = idx;
          executePaletteItem(item);
        });
        frag.appendChild(card);
        return;
      }

      const pinned = pinnedSet.has(item.id);
      const isLiveWin = item.kind === 'live-window';
      const isFileItem = item.kind === 'file';
      const isAppItem = item.kind === 'app';
      const isLocalPathItem = (isFileItem || isAppItem) && hasLocalFilePath(item);
      const row = document.createElement('div');
      row.className = `pal-item palette-row${idx === selectedIdx ? ' is-selected' : ''}${item.id === 'power:cancel' ? ' is-danger' : ''}`;
      row.setAttribute('role', 'option');
      row.setAttribute('tabindex', '-1');
      row.setAttribute('aria-selected', idx === selectedIdx ? 'true' : 'false');
      row.dataset.index = String(idx);
      if (isLocalPathItem) {
        row.dataset.filePath = item.path;
        row.title = t('palette.dragFileTooltip');
      }

      if (isLocalPathItem) {
        const grip = document.createElement('span');
        grip.className = 'pal-drag-grip';
        grip.setAttribute('aria-hidden', 'true');
        grip.appendChild(makeIcon('grip', 12));
        row.appendChild(grip);
      }

      const iconWrap = document.createElement('span');
      iconWrap.className = 'pal-item-icon';
      if (isLiveWin && item.iconPath && typeof window.__TAURI__?.core?.convertFileSrc === 'function') {
        const img = document.createElement('img');
        img.className = 'pal-win-icon-img';
        img.src = window.__TAURI__.core.convertFileSrc(item.iconPath);
        img.alt = '';
        img.decoding = 'async';
        img.draggable = false;
        img.addEventListener('error', () => {
          iconWrap.replaceChildren(makeIcon('window', 15));
        }, { once: true });
        iconWrap.appendChild(img);
      } else {
        iconWrap.appendChild(makeIcon(item.icon, 15));
      }

      const main = document.createElement('span');
      main.className = 'pal-item-main';
      const titleEl = document.createElement('span');
      titleEl.className = 'pal-item-title';
      titleEl.textContent = item.title;
      main.appendChild(titleEl);
      if (item.subtitle) {
        const subEl = document.createElement('span');
        subEl.className = 'pal-item-sub';
        subEl.textContent = item.subtitle;
        main.appendChild(subEl);
      }

      const catEl = document.createElement('span');
      catEl.className = 'pal-item-cat';
      if (isLiveWin) {
        if (item.isPocket) {
          catEl.textContent = t('palette.winPocketBadge');
          catEl.classList.add('is-pocket');
        } else if (item.isCurrent) {
          catEl.textContent = t('palette.winCurrentBadge');
          catEl.classList.add('is-current');
        } else if (item.isElevated) {
          catEl.textContent = t('palette.winAdminBadge');
          catEl.classList.add('is-admin');
        } else if (item.isMinimized) {
          catEl.textContent = t('palette.winMinimizedBadge');
        } else {
          catEl.textContent = categoryLabel(item.category);
        }
      } else {
        catEl.textContent = categoryLabel(item.category);
      }

      const actionsWrap = document.createElement('span');
      actionsWrap.className = 'pal-item-actions';

      const isSlateItem = item.kind === 'slate-item';
      const isLinkItem = isSlateItem && item.entityType === 'link';

      if (isLiveWin) {
        const pocketBtn = document.createElement('button');
        pocketBtn.type = 'button';
        pocketBtn.className = `pal-win-btn${item.isPocket ? ' is-pocket' : ''}`;
        const hkLabel = paletteHotkeys.peekWindow || 'Alt + Q';
        const pocketLabel = item.isPocket
          ? t('palette.winPocketUnpinBtn')
          : t('palette.winPocketPinBtn', { hotkey: hkLabel });
        pocketBtn.title = pocketLabel;
        pocketBtn.setAttribute('aria-label', pocketLabel);
        pocketBtn.setAttribute('aria-pressed', item.isPocket ? 'true' : 'false');
        pocketBtn.appendChild(makeIcon('pocket', 13));
        pocketBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          executeTogglePocketPin(item);
        });
        actionsWrap.appendChild(pocketBtn);
      }

      if (isLiveWin && !item.isElevated) {
        const snapGroup = document.createElement('div');
        snapGroup.className = 'pal-win-snap-group';

        const addPlaceBtn = (mode, iconName, labelKey) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'pal-win-snap-btn';
          const lbl = t(labelKey);
          b.title = lbl;
          b.setAttribute('aria-label', lbl);
          b.appendChild(makeIcon(iconName, 13));
          b.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            executePlaceWindow(item, mode);
          });
          snapGroup.appendChild(b);
        };

        addPlaceBtn('left', 'snapLeft', 'palette.winSnapLeftBtn');
        addPlaceBtn('right', 'snapRight', 'palette.winSnapRightBtn');
        if (!item.isCurrent) {
          addPlaceBtn('pair', 'split', 'palette.winSplitBtn');
        }
        addPlaceBtn('maximize', 'snapMax', 'palette.winMaximizeBtn');
        actionsWrap.appendChild(snapGroup);
      }

      if (isLiveWin) {
        const moreWinBtn = document.createElement('button');
        moreWinBtn.type = 'button';
        moreWinBtn.className = 'palette-more-btn pal-win-more-btn';
        const moreLabel = t('palette.moreActionsTitle');
        moreWinBtn.title = moreLabel;
        moreWinBtn.setAttribute('aria-label', moreLabel);
        moreWinBtn.appendChild(makeIcon('more', 13));
        moreWinBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          selectedIdx = idx;
          updateSelectionVisual();
          openActionMenu(item, moreWinBtn);
        });
        actionsWrap.appendChild(moreWinBtn);
      }

      if (isLinkItem) {
        const copyLinkBtn = document.createElement('button');
        copyLinkBtn.type = 'button';
        copyLinkBtn.className = 'palette-copy-link-btn';
        const copyLabel = t('palette.copyLinkBtn');
        copyLinkBtn.title = copyLabel;
        copyLinkBtn.setAttribute('aria-label', copyLabel);
        copyLinkBtn.appendChild(makeIcon('copy', 13));
        copyLinkBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          executeCopyLink(item);
        });
        actionsWrap.appendChild(copyLinkBtn);
      }

      if (isFileItem) {
        const revealBtn = document.createElement('button');
        revealBtn.type = 'button';
        revealBtn.className = 'palette-reveal-btn';
        const revealLabel = t('palette.revealInExplorer');
        revealBtn.title = revealLabel;
        revealBtn.setAttribute('aria-label', revealLabel);
        revealBtn.appendChild(makeIcon('revealFolder', 13));
        revealBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          executeRevealFile(item);
        });
        actionsWrap.appendChild(revealBtn);
      }

      if (isLocalPathItem) {
        const moreBtn = document.createElement('button');
        moreBtn.type = 'button';
        moreBtn.className = 'palette-more-btn';
        const moreLabel = t('palette.moreActionsTitle');
        moreBtn.title = moreLabel;
        moreBtn.setAttribute('aria-label', moreLabel);
        moreBtn.appendChild(makeIcon('more', 13));
        moreBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          selectedIdx = idx;
          updateSelectionVisual();
          openActionMenu(item, moreBtn);
        });
        actionsWrap.appendChild(moreBtn);
      }

      if (!isSlateItem && !isLiveWin) {
        const pinBtn = document.createElement('button');
        pinBtn.type = 'button';
        pinBtn.className = `palette-pin-btn${pinned ? ' is-pinned' : ''}`;
        const pinLabel = pinned ? t('palette.unpinCommand') : t('palette.pinCommand');
        pinBtn.title = pinLabel;
        pinBtn.setAttribute('aria-label', pinLabel);
        pinBtn.setAttribute('aria-pressed', pinned ? 'true' : 'false');
        pinBtn.appendChild(makeIcon(pinned ? 'pinFilled' : 'pin', 13));
        pinBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          toggleItemPin(item);
        });
        actionsWrap.appendChild(pinBtn);
      }

      row.append(iconWrap, main, catEl, actionsWrap);
      if (isLiveWin) {
        row.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          selectedIdx = idx;
          updateSelectionVisual();
          openActionMenu(item, row);
        });
      }
      if (isLocalPathItem) {
        bindFileDrag(row, item);
        row.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          selectedIdx = idx;
          updateSelectionVisual();
          openActionMenu(item, row);
        });
      }
      row.addEventListener('mouseenter', () => {
        if (selectedIdx !== idx) {
          selectedIdx = idx;
          updateSelectionVisual();
        }
      });
      row.addEventListener('click', () => {
        if (Date.now() < suppressClickUntil) return;
        selectedIdx = idx;
        executePaletteItem(item);
      });
      frag.appendChild(row);
    });
    listEl.replaceChildren(frag);
    syncWinHintVisibility();
  };

  const updateSelectionVisual = () => {
    const rows = listEl.querySelectorAll('[role="option"]');
    rows.forEach((row, idx) => {
      const active = idx === selectedIdx;
      row.classList.toggle('is-selected', active);
      row.setAttribute('aria-selected', active ? 'true' : 'false');
      if (active) row.scrollIntoView({ block: 'nearest' });
    });
    syncWinHintVisibility();
  };

  const refreshLiveWindows = async ({ preserveSelection = false } = {}) => {
    const seq = ++liveLoadSeq;
    const prevId = preserveSelection ? visibleItems[selectedIdx]?.id || null : null;
    try {
      const payload = await invoke('list_live_windows');
      if (seq !== liveLoadSeq || !payload || typeof payload !== 'object') return;
      liveWindows = Array.isArray(payload.windows) ? payload.windows : [];
      sweptCount = Number(payload.sweptCount) || 0;
      sweepCandidateCount = Number(payload.sweepCandidateCount) || 0;
      updateSweepButton();
      buildItems();
      if (!preserveSelection && !userMovedSelection && !searchInput.value.trim()) {
        const usage = loadPaletteUsage();
        const pinnedIds = getPinnedCommandIds();
        const preview = searchCommands(allItems, '', usage, pinnedIds);
        selectedIdx = resolvePreferredInitialWindowIndex(preview);
      }
      renderList(prevId);
    } catch {
      // ignore transient Win32 listing error
    }
  };

  const refreshDynamicData = async (forceAppsRefresh = false) => {
    const tasks = [
      invoke('get_power_timer_status').catch(() => null),
      invoke('get_mic_mute_status').catch(() => null),
    ];
    if (!appsLoaded || forceAppsRefresh) {
      tasks.push(invoke('get_installed_apps', { refresh: forceAppsRefresh }).catch(() => null));
    }
    const [nextPower, nextMic, nextApps] = await Promise.all(tasks);
    if (nextPower && typeof nextPower === 'object') powerStatus = nextPower;
    if (nextMic && typeof nextMic === 'object') micStatus = nextMic;
    if (Array.isArray(nextApps)) {
      installedApps = nextApps;
      appsLoaded = true;
    }
    buildItems();
    renderList();
  };

  const executePaletteItem = async (item) => {
    if (!item || isExecuting) return;
    isExecuting = true;
    try {
      if (item.kind === 'qr-card') {
        if (!item.qr?.text || item.qr?.error) return;
        await copyTextToClipboard(item.qr.text);
        setStatus(t('palette.qrCopied'), 1200);
        return;
      }

      if (item.kind === 'calc-answer') {
        await copyTextToClipboard(item.calcResult.copyValue);
        setStatus(t('palette.calc.copied'), 1200);
        await new Promise((r) => setTimeout(r, 140));
        await onClose(true);
        return;
      }

      if (item.kind === 'screen-translate') {
        await onClose(false);
        invoke('trigger_screen_translate').catch(() => {});
        return;
      }

      if (item.kind === 'screen-ocr') {
        await onClose(false);
        setTimeout(() => {
          invoke('start_screen_ocr').catch(() => {});
        }, 60);
        return;
      }

      if (item.kind === 'screen-pin') {
        await onClose(false);
        setTimeout(() => {
          invoke('start_screen_pin').catch(() => {});
        }, 80);
        return;
      }

      if (item.kind === 'color-picker') {
        await onClose(false);
        setTimeout(() => {
          invoke('start_color_picker', { mode: 'picker' }).catch(() => {});
        }, 80);
        return;
      }

      if (item.kind === 'pixel-ruler') {
        await onClose(false);
        setTimeout(() => {
          invoke('start_color_picker', { mode: 'ruler' }).catch(() => {});
        }, 80);
        return;
      }

      if (item.kind === 'manage-snippets') {
        openSnippetsManager();
        return;
      }

      if (item.kind === 'refresh-apps') {
        setStatus(t('palette.appsRefreshing'));
        const [, fileCount] = await Promise.all([
          refreshDynamicData(true),
          invoke('refresh_file_search_index').catch(() => 0),
        ]);
        setStatus(
          t('palette.appsAndFilesRefreshed', {
            apps: installedApps.length,
            files: Number(fileCount) || 0,
          }),
          2800,
        );
        requestAnimationFrame(() => searchInput.focus());
        return;
      }

      recordPaletteUsage(item.id);

      if (item.kind === 'live-window') {
        await invoke('focus_live_window', { hwnd: item.hwnd });
      } else if (item.kind === 'window-sweep') {
        await executeSweepAction();
      } else if (item.kind === 'window-undo-sweep') {
        await executeUndoSweepAction();
      } else if (item.kind === 'file') {
        await onClose(false);
        await invoke('open_local_path', { path: item.path });
      } else if (item.kind === 'snippet') {
        const expanded = expandSnippetContent(item.snippetContent, getLang());
        await copyTextToClipboard(expanded);
        setStatus(t('palette.calc.copied'), 1200);
        await new Promise((r) => setTimeout(r, 140));
        await onClose(true);
      } else if (item.kind === 'app') {
        await onClose(false);
        await invoke('launch_installed_app', { path: item.path });
      } else if (item.kind === 'toggle-mic') {
        await invoke('toggle_mic_mute', { showToast: true });
        await onClose(true);
      } else if (item.kind === 'toggle-island') {
        await onClose(true);
        await invoke('toggle_dynamic_island');
      } else if (item.kind === 'power-cancel') {
        await invoke('cancel_power_timer');
        await onClose(true);
      } else if (item.kind === 'power-start') {
        await invoke('start_power_timer', {
          action: item.powerAction,
          durationSecs: item.durationSecs,
        });
        await onClose(true);
      } else if (item.kind === 'layout') {
        await onClose(false);
        await applyWindowLayoutById(item.layoutId, { invoke });
      } else if (item.kind === 'space-scene') {
        await onClose(false);
        await applySpaceSceneOneClick(item.spaceId, invoke);
      } else if (item.kind === 'switch-space') {
        await onClose(false);
        await invoke('focus_main_from_toast');
        await emit('slate://palette-action', { type: 'switch-space', id: item.spaceId });
      } else if (item.kind === 'routine') {
        await onClose(false);
        await emit('slate://palette-action', { type: 'run-routine', id: item.spaceId });
      } else if (item.kind === 'slate-item') {
        if (item.entityType === 'link' && item.payload?.url) {
          await onClose(false);
          await invoke('open_local_path', { path: item.payload.url });
        } else {
          await invoke('palette_navigate_item', { payload: item.payload });
        }
      } else if (item.kind === 'tool-modal' && item.toolType) {
        await invoke('palette_dispatch_bridge', {
          payload: { action: 'openToolModal', target: item.toolType },
          showMain: true,
        });
      } else if (item.kind === 'main-action') {
        await onClose(false);
        await invoke('focus_main_from_toast');
        await emit('slate://palette-action', { type: item.actionType });
      }
    } catch {
      // ignore transient action error
    } finally {
      isExecuting = false;
    }
  };

  const executeTogglePocketPin = async (item) => {
    if (!item || item.kind !== 'live-window' || isExecuting) return;
    isExecuting = true;
    try {
      if (item.isPocket) {
        await invoke('clear_pocket_window');
        setStatus(t('palette.winPocketClearedStatus'), 1600);
      } else {
        await invoke('set_pocket_window', { hwnd: item.hwnd });
        setStatus(
          t('palette.winPocketPinnedStatus', {
            name: item.title,
            hotkey: paletteHotkeys.peekWindow || 'Alt + Q',
          }),
          2000,
        );
      }
      await refreshLiveWindows({ preserveSelection: true });
    } catch {
      // ignore transient error
    } finally {
      isExecuting = false;
    }
  };

  const executePlaceWindow = async (item, mode) => {
    if (!item || item.kind !== 'live-window' || isExecuting) return;
    if (mode === 'pair' && item.isCurrent) {
      setStatus(t('palette.winCannotSplitSelf'), 1800);
      return;
    }
    if (item.isElevated) {
      setStatus(t('palette.winElevatedBlocked'), 2000);
      return;
    }
    isExecuting = true;
    try {
      await invoke('place_live_window', { targetHwnd: item.hwnd, mode });
    } catch (err) {
      const code = String(err || '');
      if (code.includes('cannot_split_same_window')) {
        setStatus(t('palette.winCannotSplitSelf'), 1800);
      } else if (code.includes('elevated_window')) {
        setStatus(t('palette.winElevatedBlocked'), 2000);
      }
    } finally {
      isExecuting = false;
    }
  };

  const executeSnapSideBySide = (item) => executePlaceWindow(item, 'pair');

  const executeMinimizeWindow = async (item) => {
    if (!item || item.kind !== 'live-window' || isExecuting) return;
    if (item.isElevated) {
      setStatus(t('palette.winElevatedBlocked'), 2000);
      return;
    }
    isExecuting = true;
    try {
      await invoke('minimize_live_window', { hwnd: item.hwnd });
      setStatus(t('palette.winMinimizedStatus'), 1200);
      setTimeout(() => {
        refreshLiveWindows({ preserveSelection: true });
      }, 90);
    } catch {
      setStatus(t('palette.winElevatedBlocked'), 2000);
    } finally {
      isExecuting = false;
    }
  };

  const executeCloseWindow = async (item) => {
    if (!item || item.kind !== 'live-window' || isExecuting) return;
    if (item.isElevated) {
      setStatus(t('palette.winElevatedBlocked'), 2000);
      return;
    }
    isExecuting = true;
    try {
      await invoke('close_live_window', { hwnd: item.hwnd });
      setStatus(t('palette.winClosedStatus'), 1400);
      setTimeout(() => {
        refreshLiveWindows({ preserveSelection: true });
      }, 150);
    } catch {
      setStatus(t('palette.winElevatedBlocked'), 2000);
    } finally {
      isExecuting = false;
    }
  };

  const executeSweepAction = async () => {
    if (isExecuting) return;
    isExecuting = true;
    try {
      const count = Number(await invoke('sweep_background_windows')) || 0;
      setStatus(t('palette.winSweepDone', { count }), 1800);
      setTimeout(() => {
        refreshLiveWindows({ preserveSelection: false });
      }, 120);
    } catch {
      // ignore transient error
    } finally {
      isExecuting = false;
    }
  };

  const executeUndoSweepAction = async () => {
    if (isExecuting) return;
    isExecuting = true;
    try {
      const count = Number(await invoke('undo_sweep_windows')) || 0;
      setStatus(t('palette.winUndoSweepDone', { count }), 1800);
      setTimeout(() => {
        refreshLiveWindows({ preserveSelection: false });
      }, 120);
    } catch {
      // ignore transient error
    } finally {
      isExecuting = false;
    }
  };

  sweepBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (sweepBtn.dataset.mode === 'undo') {
      executeUndoSweepAction();
    } else if (sweepBtn.dataset.mode === 'sweep') {
      executeSweepAction();
    }
    focusSearch();
  });

  const executeCopyLink = async (item) => {
    if (!item || item.kind !== 'slate-item' || item.entityType !== 'link' || !item.payload?.url || isExecuting) return;
    isExecuting = true;
    try {
      await copyTextToClipboard(item.payload.url);
      setStatus(t('palette.linkCopied'), 1200);
      await new Promise((r) => setTimeout(r, 140));
      await onClose(true);
    } catch {
      // ignore transient error
    } finally {
      isExecuting = false;
    }
  };

  const executeRevealFile = async (item) => {
    if (!item || !hasLocalFilePath(item) || isExecuting) return;
    isExecuting = true;
    try {
      recordPaletteUsage(item.id);
      await onClose(false);
      await invoke('reveal_in_explorer', { path: item.path });
    } catch {
      // ignore transient error
    } finally {
      isExecuting = false;
    }
  };

  let actionMenuState = null;

  const closeActionMenu = () => {
    if (!actionMenuState) return;
    actionMenuState.menuEl.remove();
    window.removeEventListener('pointerdown', actionMenuState.onOutside, true);
    actionMenuState = null;
  };

  const buildQuickActions = (item) => {
    if (!item) return [];
    if (item.kind === 'live-window') {
      const hkLabel = paletteHotkeys.peekWindow || 'Alt + Q';
      const winActions = [];
      if (!item.isElevated) {
        winActions.push(
          { id: 'win-left', icon: 'snapLeft', label: t('palette.winSnapLeftMenu') },
          { id: 'win-right', icon: 'snapRight', label: t('palette.winSnapRightMenu') },
        );
        if (!item.isCurrent) {
          winActions.push({ id: 'win-pair', icon: 'split', label: t('palette.winSnapPairMenu') });
        }
        winActions.push({ id: 'win-max', icon: 'snapMax', label: t('palette.winMaximizeMenu') });
      }
      winActions.push({
        id: 'win-pocket',
        icon: 'pocket',
        label: item.isPocket
          ? t('palette.winPocketUnpinBtn')
          : t('palette.winPocketPinBtn', { hotkey: hkLabel }),
      });
      if (!item.isElevated) {
        if (!item.isMinimized) {
          winActions.push({ id: 'win-min', icon: 'minimize', label: t('palette.winMinimizeBtn') });
        }
        winActions.push({ id: 'win-close', icon: 'close', label: t('palette.winCloseBtn') });
      }
      return winActions;
    }
    if ((item.kind !== 'file' && item.kind !== 'app') || !hasLocalFilePath(item)) return [];
    const ext = getFileExtLower(item.path);
    const isApp = item.kind === 'app';
    const isDir = Boolean(item.isDir);
    const actions = [
      { id: 'add-to-shelf', icon: 'shelf', label: t('palette.actAddToShelf') },
    ];
    if (isApp || (!isDir && GAME_EXTS.has(ext))) {
      actions.push({ id: 'add-to-games', icon: 'games', label: t('palette.actAddToGames') });
    }
    if (item.kind === 'file' && !isDir) {
      if (BRIDGE_IMAGE_EXTS.has(ext)) {
        actions.push({ id: 'to-image-studio', icon: 'image', label: t('palette.actToImageStudio') });
      }
      if (ext === 'pdf') {
        actions.push({ id: 'to-pdf-tools', icon: 'file', label: t('palette.actToPdfTools') });
      }
      actions.push({ id: 'to-drop-studio', icon: 'share', label: t('palette.actToDropStudio') });
    }
    actions.push({ id: 'reveal', icon: 'revealFolder', label: t('palette.revealInExplorer') });
    return actions;
  };

  const runQuickAction = async (actionId, item) => {
    closeActionMenu();
    if (!item || isExecuting) return;
    if (item.kind === 'live-window') {
      if (actionId === 'win-left') await executePlaceWindow(item, 'left');
      else if (actionId === 'win-right') await executePlaceWindow(item, 'right');
      else if (actionId === 'win-pair') await executePlaceWindow(item, 'pair');
      else if (actionId === 'win-max') await executePlaceWindow(item, 'maximize');
      else if (actionId === 'win-pocket') await executeTogglePocketPin(item);
      else if (actionId === 'win-min') await executeMinimizeWindow(item);
      else if (actionId === 'win-close') await executeCloseWindow(item);
      return;
    }
    if (actionId === 'reveal') {
      await executeRevealFile(item);
      return;
    }
    isExecuting = true;
    try {
      recordPaletteUsage(item.id);
      if (actionId === 'add-to-shelf') {
        await invoke('palette_dispatch_bridge', {
          payload: { action: 'addToShelf', path: item.path, name: item.title },
          showMain: false,
        });
      } else if (actionId === 'add-to-games') {
        await invoke('palette_dispatch_bridge', {
          payload: { action: 'addToGames', path: item.path, name: item.title },
          showMain: false,
        });
      } else if (actionId === 'to-image-studio') {
        await invoke('palette_dispatch_bridge', {
          payload: { action: 'openWithFiles', target: 'image-converter', paths: [item.path] },
          showMain: true,
        });
      } else if (actionId === 'to-pdf-tools') {
        await invoke('palette_dispatch_bridge', {
          payload: { action: 'openWithFiles', target: 'pdf-tools', paths: [item.path] },
          showMain: true,
        });
      } else if (actionId === 'to-drop-studio') {
        await invoke('palette_dispatch_bridge', {
          payload: { action: 'openWithFiles', target: 'drop-studio', paths: [item.path] },
          showMain: true,
        });
      }
    } catch (err) {
      console.error('Slate: palette quick action failed:', err);
    } finally {
      isExecuting = false;
    }
  };

  const updateActionMenuSelection = () => {
    if (!actionMenuState) return;
    const btns = actionMenuState.menuEl.querySelectorAll('.pal-action-item');
    btns.forEach((b, i) => b.classList.toggle('is-active', i === actionMenuState.idx));
  };

  const openActionMenu = (item, anchorEl) => {
    closeActionMenu();
    const actions = buildQuickActions(item);
    if (actions.length === 0) return;

    const menuEl = document.createElement('div');
    menuEl.className = 'pal-action-menu';
    menuEl.setAttribute('role', 'menu');
    actions.forEach((act, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `pal-action-item${i === 0 ? ' is-active' : ''}`;
      btn.setAttribute('role', 'menuitem');
      const lbl = document.createElement('span');
      lbl.textContent = act.label;
      btn.append(makeIcon(act.icon, 13), lbl);
      btn.addEventListener('mouseenter', () => {
        if (!actionMenuState) return;
        actionMenuState.idx = i;
        updateActionMenuSelection();
      });
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        runQuickAction(act.id, item);
      });
      menuEl.appendChild(btn);
    });

    searchViewEl.style.position = 'relative';
    searchViewEl.appendChild(menuEl);
    const parentRect = searchViewEl.getBoundingClientRect();
    const anchorRect = anchorEl.getBoundingClientRect();
    const mw = menuEl.offsetWidth || 196;
    const mh = menuEl.offsetHeight || 160;
    const left = Math.max(8, Math.min(parentRect.width - mw - 8, anchorRect.right - parentRect.left - mw));
    let top = anchorRect.bottom - parentRect.top + 4;
    if (top + mh > parentRect.height - 8) {
      top = Math.max(8, anchorRect.top - parentRect.top - mh - 4);
    }
    menuEl.style.left = `${Math.round(left)}px`;
    menuEl.style.top = `${Math.round(top)}px`;

    const onOutside = (e) => {
      if (!menuEl.contains(e.target) && !e.target.closest?.('.palette-more-btn')) {
        closeActionMenu();
      }
    };
    actionMenuState = { menuEl, item, actions, idx: 0, onOutside };
    window.addEventListener('pointerdown', onOutside, true);
  };

  searchInput.addEventListener('input', () => {
    closeActionMenu();
    userMovedSelection = true;
    selectedIdx = 0;
    scheduleQrLookup(searchInput.value);
    scheduleFileSearch(searchInput.value);
    renderList();
  });

  const handleKeyDown = (e) => {
    if (isSnippetsView) return;
    if (actionMenuState) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        actionMenuState.idx = (actionMenuState.idx + 1) % actionMenuState.actions.length;
        updateActionMenuSelection();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        actionMenuState.idx = (actionMenuState.idx - 1 + actionMenuState.actions.length) % actionMenuState.actions.length;
        updateActionMenuSelection();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const chosen = actionMenuState.actions[actionMenuState.idx];
        if (chosen) runQuickAction(chosen.id, actionMenuState.item);
      } else if (e.key === 'Tab') {
        e.preventDefault();
        closeActionMenu();
      }
      return;
    }
    if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
      const target = visibleItems[selectedIdx];
      if (target && buildQuickActions(target).length > 0) {
        e.preventDefault();
        const rowEl = listEl.querySelector(`.pal-item[data-index="${selectedIdx}"]`);
        if (rowEl) openActionMenu(target, rowEl);
      }
      return;
    }
    if (e.key === 'ArrowDown') {
      if (visibleItems.length === 0) return;
      e.preventDefault();
      userMovedSelection = true;
      selectedIdx = (selectedIdx + 1) % visibleItems.length;
      updateSelectionVisual();
    } else if (e.key === 'ArrowUp') {
      if (visibleItems.length === 0) return;
      e.preventDefault();
      userMovedSelection = true;
      selectedIdx = (selectedIdx - 1 + visibleItems.length) % visibleItems.length;
      updateSelectionVisual();
    } else if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === 'ArrowLeft') {
      const target = visibleItems[selectedIdx];
      if (target && target.kind === 'live-window') {
        e.preventDefault();
        executePlaceWindow(target, 'left');
      }
    } else if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === 'ArrowRight') {
      const target = visibleItems[selectedIdx];
      if (target && target.kind === 'live-window') {
        e.preventDefault();
        executePlaceWindow(target, 'right');
      }
    } else if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === 'ArrowUp') {
      const target = visibleItems[selectedIdx];
      if (target && target.kind === 'live-window') {
        e.preventDefault();
        executePlaceWindow(target, 'maximize');
      }
    } else if (
      (e.ctrlKey || e.metaKey) &&
      !e.altKey &&
      !e.shiftKey &&
      (e.code === 'KeyW' || e.key.toLowerCase() === 'w')
    ) {
      const target = visibleItems[selectedIdx];
      if (target && target.kind === 'live-window') {
        e.preventDefault();
        executeCloseWindow(target);
      }
    } else if (
      e.key === 'Delete' &&
      e.shiftKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.metaKey
    ) {
      const target = visibleItems[selectedIdx];
      if (target && target.kind === 'live-window') {
        e.preventDefault();
        executeCloseWindow(target);
      }
    } else if (
      (e.ctrlKey || e.metaKey) &&
      !e.altKey &&
      !e.shiftKey &&
      (e.code === 'KeyM' || e.key.toLowerCase() === 'm')
    ) {
      const target = visibleItems[selectedIdx];
      if (target && target.kind === 'live-window') {
        e.preventDefault();
        executeMinimizeWindow(target);
      }
    } else if (
      (e.ctrlKey || e.metaKey) &&
      !e.altKey &&
      !e.shiftKey &&
      (e.code === 'KeyP' || e.key.toLowerCase() === 'p')
    ) {
      e.preventDefault();
      toggleItemPin(visibleItems[selectedIdx]);
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.altKey) {
      const target = visibleItems[selectedIdx];
      if (!target || target.kind !== 'file') return;
      e.preventDefault();
      executeRevealFile(target);
    } else if (e.key === 'Enter' && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      const target = visibleItems[selectedIdx];
      if (!target) return;
      e.preventDefault();
      if (target.kind === 'live-window') {
        executeSnapSideBySide(target);
      } else if (target.kind === 'slate-item' && target.entityType === 'link') {
        executeCopyLink(target);
      } else {
        executePaletteItem(target);
      }
    } else if (e.key === 'Enter' && !e.altKey && !e.ctrlKey && !e.metaKey) {
      const target = visibleItems[selectedIdx];
      if (!target) return;
      e.preventDefault();
      executePaletteItem(target);
    }
  };

  const handleEscape = () => {
    if (actionMenuState) {
      closeActionMenu();
      return true;
    }
    if (isSnippetsView) {
      if (!snipForm.hidden) {
        closeSnippetForm();
      } else {
        closeSnippetsManager();
      }
      return true;
    }
    if (!searchInput.value) return false;
    searchInput.value = '';
    userMovedSelection = false;
    clearQrState();
    scheduleFileSearch('');
    const usage = loadPaletteUsage();
    const pinnedIds = getPinnedCommandIds();
    selectedIdx = resolvePreferredInitialWindowIndex(searchCommands(allItems, '', usage, pinnedIds));
    renderList();
    searchInput.focus();
    return true;
  };

  const focusSearch = () => {
    requestAnimationFrame(() => searchInput.focus());
  };

  const prepareOpen = () => {
    closeActionMenu();
    if (isSnippetsView) {
      isSnippetsView = false;
      editingSnippetId = null;
      snipForm.hidden = true;
      snipListEl.hidden = false;
      snipNewBtn.hidden = false;
      snippetsMgrEl.hidden = true;
      searchViewEl.hidden = false;
    }
    if (fileSearchTimer !== null) {
      clearTimeout(fileSearchTimer);
      fileSearchTimer = null;
    }
    fileSearchSeq += 1;
    activeFileResults = [];
    clearQrState();
    searchInput.value = '';
    activeScope = 'all';
    userMovedSelection = false;
    selectedIdx = 0;
    setStatus('');
    refreshSlateSearchIndex();
    applyTranslationsLocal();
    buildItems();
    renderList();
    refreshLiveWindows({ preserveSelection: false });
    refreshDynamicData(false);
    focusSearch();
  };

  const refreshLanguage = () => {
    applyTranslationsLocal();
    buildItems();
    if (isSnippetsView && snipForm.hidden) {
      renderSnippetsManagerList();
    } else {
      renderList();
    }
  };

  applyTranslationsLocal();
  buildItems();
  renderList();

  return {
    prepareOpen,
    focusSearch,
    handleEscape,
    clearQueryIfNonEmpty: handleEscape,
    handleKeyDown,
    refreshLanguage,
  };
}
