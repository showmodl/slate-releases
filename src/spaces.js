import { t } from './i18n.js';

export const SPACES_STORAGE_KEY = 'slate_spaces_v2';
export const APPS_STORAGE_KEY = 'slate_apps_v1';
export const LEGACY_CUSTOM_SPACES_KEY = 'slate_custom_spaces';
export const WORKSPACE_STORAGE_PREFIX = 'slate_workspace_';

const SVG_NS = 'http://www.w3.org/2000/svg';

// 16 monochrome linear SVG icons for dynamic spaces (zero emojis).
export const SPACE_ICON_DEFS = {
  gamepad: [
    ['rect', { x: '2', y: '6', width: '20', height: '12', rx: '4' }],
    ['line', { x1: '6', y1: '12', x2: '10', y2: '12' }],
    ['line', { x1: '8', y1: '10', x2: '8', y2: '14' }],
    ['circle', { cx: '15.5', cy: '11', r: '0.8', fill: 'currentColor' }],
    ['circle', { cx: '17.5', cy: '13', r: '0.8', fill: 'currentColor' }],
  ],
  book: [
    ['path', { d: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20' }],
    ['path', { d: 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z' }],
  ],
  briefcase: [
    ['rect', { x: '2', y: '7', width: '20', height: '14', rx: '2' }],
    ['path', { d: 'M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2' }],
    ['path', { d: 'M2 12h20' }],
  ],
  code: [
    ['polyline', { points: '16 18 22 12 16 6' }],
    ['polyline', { points: '8 6 2 12 8 18' }],
  ],
  terminal: [
    ['polyline', { points: '4 17 10 11 4 5' }],
    ['line', { x1: '12', y1: '19', x2: '20', y2: '19' }],
  ],
  folder: [
    ['path', { d: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z' }],
  ],
  star: [
    ['polygon', { points: '12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2' }],
  ],
  zap: [
    ['polygon', { points: '13 2 3 14 12 14 11 22 21 10 12 10 13 2' }],
  ],
  music: [
    ['path', { d: 'M9 18V5l12-2v13' }],
    ['circle', { cx: '6', cy: '18', r: '3' }],
    ['circle', { cx: '18', cy: '16', r: '3' }],
  ],
  film: [
    ['rect', { x: '2', y: '3', width: '20', height: '18', rx: '2' }],
    ['line', { x1: '7', y1: '3', x2: '7', y2: '21' }],
    ['line', { x1: '17', y1: '3', x2: '17', y2: '21' }],
    ['line', { x1: '2', y1: '12', x2: '22', y2: '12' }],
  ],
  shield: [
    ['path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z' }],
  ],
  grid: [
    ['rect', { x: '3', y: '3', width: '7', height: '7', rx: '1.5' }],
    ['rect', { x: '14', y: '3', width: '7', height: '7', rx: '1.5' }],
    ['rect', { x: '14', y: '14', width: '7', height: '7', rx: '1.5' }],
    ['rect', { x: '3', y: '14', width: '7', height: '7', rx: '1.5' }],
  ],
  note: [
    ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }],
    ['polyline', { points: '14 2 14 8 20 8' }],
    ['line', { x1: '8', y1: '13', x2: '16', y2: '13' }],
    ['line', { x1: '8', y1: '17', x2: '13', y2: '17' }],
  ],
  wrench: [
    ['path', { d: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z' }],
  ],
  globe: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M3 12h18' }],
    ['path', { d: 'M12 3a14 14 0 0 1 0 18' }],
    ['path', { d: 'M12 3a14 14 0 0 0 0 18' }],
  ],
  rocket: [
    ['path', { d: 'M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z' }],
    ['path', { d: 'm12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z' }],
    ['path', { d: 'M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0' }],
    ['path', { d: 'M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5' }],
  ],
};

export const SPACE_ICON_LIST = Object.keys(SPACE_ICON_DEFS);

export function isValidSpaceIcon(iconId) {
  return typeof iconId === 'string' && Object.prototype.hasOwnProperty.call(SPACE_ICON_DEFS, iconId);
}

export function createSpaceIconSvg(iconId, size = 14) {
  const nodes = SPACE_ICON_DEFS[iconId] || SPACE_ICON_DEFS.grid;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.85');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of nodes) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, v);
    }
    svg.appendChild(el);
  }
  return svg;
}

export function getSpaceIconSvgMarkup(iconId) {
  const nodes = SPACE_ICON_DEFS[iconId] || SPACE_ICON_DEFS.grid;
  return nodes
    .map(([tag, attrs]) => {
      const attrStr = Object.entries(attrs)
        .map(([k, v]) => `${k}="${v}"`)
        .join(' ');
      return `<${tag} ${attrStr}/>`;
    })
    .join('');
}

// Two-tier declarative widget catalog for dynamic spaces, Windows drawer, and Settings > Modules.
export const SPACE_WIDGET_GROUPS = [
  {
    id: 'core',
    labelKey: 'drawer.groupCore',
    collapsible: false,
    items: [
      { type: 'note', labelKey: 'drawer.widgetNote' },
      { type: 'shelf', labelKey: 'drawer.widgetShelf' },
      { type: 'apps', labelKey: 'drawer.widgetApps' },
      { type: 'checklist', labelKey: 'drawer.widgetChecklist' },
      { type: 'pomodoro', labelKey: 'drawer.widgetPomodoro' },
      { type: 'webclip', labelKey: 'drawer.widgetWebclip' },
    ],
  },
  {
    id: 'extra',
    labelKey: 'drawer.groupPlanningAndTools',
    collapsible: true,
    items: [
      { type: 'habits', labelKey: 'drawer.widgetHabits' },
      { type: 'schedule', labelKey: 'drawer.widgetSchedule' },
      { type: 'deadlines', labelKey: 'drawer.widgetDeadlines' },
      { type: 'links', labelKey: 'drawer.widgetLinks' },
      { type: 'today', labelKey: 'drawer.widgetToday' },
      { type: 'drop-studio', labelKey: 'drawer.widgetDropStudio' },
      { type: 'image-converter', labelKey: 'drawer.widgetImageConverter' },
      { type: 'pdf-tools', labelKey: 'drawer.widgetPdfTools' },
      { type: 'monitor', labelKey: 'drawer.widgetMonitor' },
    ],
  },
];

export function createFreshStarterSpaces() {
  return [
    {
      id: 'work',
      name: '',
      nameKey: 'spaces.work',
      icon: 'briefcase',
      widgets: ['note', 'shelf'],
    },
    {
      id: 'study',
      name: '',
      nameKey: 'spaces.study',
      icon: 'book',
      widgets: ['note', 'checklist'],
    },
    {
      id: 'games',
      name: '',
      nameKey: 'spaces.games',
      icon: 'gamepad',
      widgets: ['games'],
    },
  ];
}

// Keep 'games' registered (selectable: false) so the legacy 'games' space migrates and runs intact.
export const SPACE_WIDGET_REGISTRY = new Map([
  ['games', { type: 'games', labelKey: 'spaces.widgetGames', group: 'library', selectable: false }],
  ...SPACE_WIDGET_GROUPS.flatMap((g) =>
    g.items.map((item) => [item.type, { ...item, group: g.id, selectable: true }]),
  ),
]);

export const SPACE_PRESETS = [
  { id: 'empty', labelKey: 'spaces.presetEmpty', icon: 'grid', widgets: [] },
  {
    id: 'focus',
    labelKey: 'spaces.presetFocus',
    icon: 'zap',
    widgets: ['today', 'note', 'checklist', 'pomodoro'],
  },
  {
    id: 'study',
    labelKey: 'spaces.presetStudy',
    icon: 'book',
    widgets: ['note', 'schedule', 'deadlines', 'links'],
  },
  {
    id: 'tools',
    labelKey: 'spaces.presetTools',
    icon: 'wrench',
    widgets: ['drop-studio', 'image-converter', 'pdf-tools', 'shelf'],
  },
  {
    id: 'software',
    labelKey: 'spaces.presetSoftware',
    icon: 'rocket',
    widgets: ['apps', 'links'],
  },
];

function getDefaultStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function normalizeWidgetTypesList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const type = typeof item === 'string' ? item.trim() : '';
    if (!type || seen.has(type)) continue;
    if (!SPACE_WIDGET_REGISTRY.has(type) && type !== 'ai') continue;
    seen.add(type);
    out.push(type);
  }
  return out;
}

export function normalizeSpace(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 24) : '';
  const nameKey = typeof raw.nameKey === 'string' && raw.nameKey.trim() && !name
    ? raw.nameKey.trim()
    : undefined;
  if (!name && !nameKey) return null;
  const icon = isValidSpaceIcon(raw.icon) ? raw.icon : 'grid';
  const widgets = normalizeWidgetTypesList(raw.widgets);
  const space = { id, name, icon, widgets };
  if (nameKey) space.nameKey = nameKey;
  return space;
}

export function normalizeSpacesList(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === 'object' && Array.isArray(raw.spaces) ? raw.spaces : []);
  const out = [];
  const seen = new Set();
  for (const entry of arr) {
    const norm = normalizeSpace(entry);
    if (!norm || seen.has(norm.id)) continue;
    seen.add(norm.id);
    out.push(norm);
  }
  return out;
}

export function getSpaceDisplayName(space, translate = t) {
  if (!space || typeof space !== 'object') return '';
  if (typeof space.name === 'string' && space.name.trim()) {
    return space.name.trim();
  }
  if (typeof space.nameKey === 'string' && space.nameKey.trim()) {
    return typeof translate === 'function' ? translate(space.nameKey) : space.nameKey;
  }
  return String(space.id || '');
}

export function isPureGamesSpace(space) {
  return Boolean(
    space &&
    Array.isArray(space.widgets) &&
    space.widgets.length === 1 &&
    space.widgets[0] === 'games',
  );
}

export function spaceHasGames(space) {
  return Boolean(space && Array.isArray(space.widgets) && space.widgets.includes('games'));
}

function extractWorkspaceWidgetTypes(spaceId, storage, fallbackTypes = []) {
  if (!storage || typeof storage.getItem !== 'function') return [...fallbackTypes];
  try {
    const raw = storage.getItem(WORKSPACE_STORAGE_PREFIX + spaceId);
    if (raw === null || raw === '') return [...fallbackTypes];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...fallbackTypes];
    const types = [];
    const seen = new Set();
    for (const item of parsed) {
      const rawType = item?.type === 'bookmarks' ? 'shelf' : item?.type;
      if (typeof rawType !== 'string' || !rawType || seen.has(rawType)) continue;
      if (!SPACE_WIDGET_REGISTRY.has(rawType) && rawType !== 'ai') continue;
      seen.add(rawType);
      types.push(rawType);
    }
    return types;
  } catch {
    return [...fallbackTypes];
  }
}

export function migrateLegacySpaces(storage = getDefaultStorage()) {
  const result = [
    {
      id: 'games',
      name: '',
      nameKey: 'spaces.games',
      icon: 'gamepad',
      widgets: ['games'],
    },
    {
      id: 'study',
      name: '',
      nameKey: 'spaces.study',
      icon: 'book',
      widgets: extractWorkspaceWidgetTypes('study', storage, ['note', 'checklist', 'pomodoro']),
    },
    {
      id: 'work',
      name: '',
      nameKey: 'spaces.work',
      icon: 'briefcase',
      widgets: extractWorkspaceWidgetTypes('work', storage, ['checklist', 'note']),
    },
  ];

  const seen = new Set(['games', 'study', 'work']);
  if (storage && typeof storage.getItem === 'function') {
    try {
      const raw = storage.getItem(LEGACY_CUSTOM_SPACES_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            const id = typeof entry?.id === 'string' ? entry.id.trim() : '';
            const name = typeof entry?.name === 'string' ? entry.name.trim().slice(0, 24) : '';
            if (!id || !name || seen.has(id)) continue;
            seen.add(id);
            result.push({
              id,
              name,
              icon: 'grid',
              widgets: extractWorkspaceWidgetTypes(id, storage, []),
            });
          }
        }
      }
    } catch {
      // ignore malformed legacy custom spaces
    }
  }

  return result;
}

export function loadSpaces(storage = getDefaultStorage()) {
  if (storage && typeof storage.getItem === 'function') {
    try {
      const raw = storage.getItem(SPACES_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        const list = normalizeSpacesList(parsed);
        if (list.length > 0) return list;
      }
    } catch {
      // fall through to legacy migration read
    }
  }
  return migrateLegacySpaces(storage);
}

export function saveSpaces(spaces, storage = getDefaultStorage()) {
  const normalized = normalizeSpacesList(spaces);
  if (normalized.length === 0) return loadSpaces(storage);
  if (storage && typeof storage.setItem === 'function') {
    try {
      storage.setItem(SPACES_STORAGE_KEY, JSON.stringify({ version: 2, spaces: normalized }));
      // Mirror custom spaces for untouched secondary readers (e.g., island.js).
      const mirror = normalized
        .filter((s) => s.id !== 'games' && s.id !== 'study' && s.id !== 'work')
        .map((s) => ({ id: s.id, name: getSpaceDisplayName(s) }));
      storage.setItem(LEGACY_CUSTOM_SPACES_KEY, JSON.stringify(mirror));
    } catch {
      // ignore storage quota errors
    }
  }
  if (typeof window !== 'undefined') {
    try {
      window.__slateFlushStorage?.();
    } catch {
      // ignore flush errors
    }
    try {
      window.dispatchEvent(new CustomEvent('slate:spaces-changed', { detail: { spaces: normalized } }));
    } catch {
      // ignore event errors
    }
  }
  return normalized;
}

export async function ensureSpacesMigrated(
  invokeFn,
  storage = getDefaultStorage(),
  { isFreshInstall = false } = {},
) {
  if (storage && typeof storage.getItem === 'function') {
    try {
      const raw = storage.getItem(SPACES_STORAGE_KEY);
      if (raw) {
        const list = normalizeSpacesList(JSON.parse(raw));
        if (list.length > 0) return list;
      }
    } catch {
      // corrupt v2 -> migrate safely below
    }
  }

  if (isFreshInstall) {
    return saveSpaces(createFreshStarterSpaces(), storage);
  }

  if (typeof invokeFn === 'function') {
    try {
      await invokeFn('storage_ensure_pre_280_backup');
    } catch {
      // never block startup if backup call fails
    }
  }

  const migrated = migrateLegacySpaces(storage);
  return saveSpaces(migrated, storage);
}

export function isPureGamesSpaceById(spaceId, storage = getDefaultStorage()) {
  if (!spaceId) return false;
  const list = loadSpaces(storage);
  const found = list.find((s) => s.id === spaceId);
  return found ? isPureGamesSpace(found) : false;
}

export function resolveValidActiveSpaceId(candidateId, spaces) {
  const list = Array.isArray(spaces) ? spaces : [];
  if (list.length === 0) return 'games';
  if (candidateId && list.some((s) => s.id === candidateId)) {
    return candidateId;
  }
  return list[0].id;
}

export function createSpaceRecord({ name, icon = 'grid', widgets = [] } = {}) {
  const cleanName = String(name || '').trim().slice(0, 24) || 'Space';
  const suffix = Math.random().toString(36).slice(2, 6);
  return {
    id: `space-${Date.now()}-${suffix}`,
    name: cleanName,
    icon: isValidSpaceIcon(icon) ? icon : 'grid',
    widgets: normalizeWidgetTypesList(widgets),
  };
}

export function renameSpace(spaces, spaceId, nextName) {
  const clean = String(nextName || '').trim().slice(0, 24);
  if (!clean) return spaces;
  return spaces.map((s) => {
    if (s.id !== spaceId) return s;
    const copy = { id: s.id, name: clean, icon: s.icon, widgets: [...s.widgets] };
    return copy;
  });
}

export function updateSpaceIcon(spaces, spaceId, iconId) {
  if (!isValidSpaceIcon(iconId)) return spaces;
  return spaces.map((s) => (s.id === spaceId ? { ...s, icon: iconId } : s));
}

export function updateSpaceWidgets(spaces, spaceId, widgets) {
  const clean = normalizeWidgetTypesList(widgets);
  return spaces.map((s) => (s.id === spaceId ? { ...s, widgets: clean } : s));
}

export function moveSpaceByDelta(spaces, spaceId, delta) {
  const idx = spaces.findIndex((s) => s.id === spaceId);
  if (idx < 0) return spaces;
  const target = idx + delta;
  if (target < 0 || target >= spaces.length) return spaces;
  return moveSpaceToIndex(spaces, idx, target);
}

export function moveSpaceToIndex(spaces, fromIndex, toIndex) {
  if (
    !Array.isArray(spaces) ||
    fromIndex < 0 ||
    fromIndex >= spaces.length ||
    toIndex < 0 ||
    toIndex >= spaces.length ||
    fromIndex === toIndex
  ) {
    return spaces;
  }
  const next = [...spaces];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

export function deleteSpaceRecord(spaces, spaceId) {
  if (!Array.isArray(spaces) || spaces.length <= 1) return spaces;
  const filtered = spaces.filter((s) => s.id !== spaceId);
  return filtered.length > 0 ? filtered : spaces;
}

export function removeSpaceAppsData(spaceId, storage = getDefaultStorage()) {
  if (!spaceId || !storage || typeof storage.getItem !== 'function') return false;
  try {
    const raw = storage.getItem(APPS_STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.appsBySpace) return false;
    if (!Object.prototype.hasOwnProperty.call(parsed.appsBySpace, spaceId)) return false;
    delete parsed.appsBySpace[spaceId];
    storage.setItem(APPS_STORAGE_KEY, JSON.stringify(parsed));
    if (typeof window !== 'undefined') {
      try {
        window.__slateFlushStorage?.();
      } catch {
        // ignore flush errors
      }
      try {
        window.dispatchEvent(new CustomEvent('slate:apps-changed', { detail: { spaceId } }));
      } catch {
        // ignore event errors
      }
    }
    return true;
  } catch {
    return false;
  }
}
