import { t, onLanguageChange } from './i18n.js';
import { createChromeIconSvg } from './ui-icons.js';

export const WINDOW_LAYOUTS_KEY = 'slate_window_layouts';
export const HIDE_AFTER_LAYOUT_KEY = 'slate_window_layouts_hide_after';
export const SPACE_SCENES_KEY = 'slate_space_scenes_v1';

export function loadAllSpaceScenes() {
  try {
    const raw = localStorage.getItem(SPACE_SCENES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

export function loadSpaceScene(spaceId) {
  if (!spaceId) return null;
  const scene = loadAllSpaceScenes()[spaceId];
  if (!scene || !Array.isArray(scene.slots) || scene.slots.length === 0) return null;
  return scene;
}

export function saveSpaceScene(spaceId, slots) {
  if (!spaceId || !Array.isArray(slots)) return null;
  const cleanSlots = slots
    .filter((s) => s && typeof s.exePath === 'string' && s.exePath.trim())
    .map((s) => ({
      ...s,
      ...normalizeSlotGeometry(s),
      launchIfMissing: s.launchIfMissing !== false,
    }));
  const all = loadAllSpaceScenes();
  if (cleanSlots.length === 0) {
    delete all[spaceId];
  } else {
    all[spaceId] = {
      spaceId,
      updatedAt: Date.now(),
      slots: cleanSlots,
    };
  }
  try {
    localStorage.setItem(SPACE_SCENES_KEY, JSON.stringify(all));
  } catch {
    // ignore storage errors
  }
  window.dispatchEvent(new CustomEvent('slate:space-scene-changed', { detail: { spaceId } }));
  return all[spaceId] || null;
}

export function clearSpaceScene(spaceId) {
  if (!spaceId) return;
  const all = loadAllSpaceScenes();
  if (!(spaceId in all)) return;
  delete all[spaceId];
  try {
    localStorage.setItem(SPACE_SCENES_KEY, JSON.stringify(all));
  } catch {
    // ignore storage errors
  }
  window.dispatchEvent(new CustomEvent('slate:space-scene-changed', { detail: { spaceId } }));
}

export function describeSpaceSceneApps(scene) {
  const slots = Array.isArray(scene?.slots) ? scene.slots : [];
  return slots
    .map((s) => cleanAppDisplayName(s.title, s.exePath, Boolean(s.isFolder)))
    .filter(Boolean)
    .slice(0, 5)
    .join(', ');
}

export async function captureSpaceSceneOneClick(spaceId, invoke) {
  const fn = invoke || ctxInvoke || window.__TAURI__?.core?.invoke;
  if (!spaceId || typeof fn !== 'function') return { count: 0, scene: null };
  const rawSlots = await fn('capture_open_windows_layout', { includeMinimized: false });
  const list = Array.isArray(rawSlots) ? rawSlots : [];
  if (list.length === 0) {
    return { count: 0, scene: null };
  }
  const scene = saveSpaceScene(spaceId, list);
  return { count: scene?.slots?.length || 0, scene };
}

export async function applySpaceSceneOneClick(spaceId, invoke) {
  const fn = invoke || ctxInvoke || window.__TAURI__?.core?.invoke;
  if (!spaceId || typeof fn !== 'function') return null;
  const scene = loadSpaceScene(spaceId);
  if (!scene || !Array.isArray(scene.slots) || scene.slots.length === 0) return null;
  const activeSlots = scene.slots.map(toRustSlot);
  return fn('apply_window_layout', {
    slots: activeSlots,
    hideMainAfter: true,
    sweepOthers: true,
  });
}

const SNAP_TEMPLATES = [
  {
    id: 'split50',
    labelKey: 'layouts.snapSplit50',
    zones: [
      { x: 0, y: 0, w: 0.5, h: 1, maximized: false },
      { x: 0.5, y: 0, w: 0.5, h: 1, maximized: false },
    ],
  },
  {
    id: 'split70',
    labelKey: 'layouts.snapSplit70',
    zones: [
      { x: 0, y: 0, w: 0.7, h: 1, maximized: false },
      { x: 0.7, y: 0, w: 0.3, h: 1, maximized: false },
    ],
  },
  {
    id: 'split3Right',
    labelKey: 'layouts.snapSplit3Right',
    zones: [
      { x: 0, y: 0, w: 0.5, h: 1, maximized: false },
      { x: 0.5, y: 0, w: 0.5, h: 0.5, maximized: false },
      { x: 0.5, y: 0.5, w: 0.5, h: 0.5, maximized: false },
    ],
  },
  {
    id: 'cols3',
    labelKey: 'layouts.snapCols3',
    zones: [
      { x: 0, y: 0, w: 0.3333, h: 1, maximized: false },
      { x: 0.3333, y: 0, w: 0.3334, h: 1, maximized: false },
      { x: 0.6667, y: 0, w: 0.3333, h: 1, maximized: false },
    ],
  },
  {
    id: 'grid2x2',
    labelKey: 'layouts.snapGrid2x2',
    zones: [
      { x: 0, y: 0, w: 0.5, h: 0.5, maximized: false },
      { x: 0.5, y: 0, w: 0.5, h: 0.5, maximized: false },
      { x: 0, y: 0.5, w: 0.5, h: 0.5, maximized: false },
      { x: 0.5, y: 0.5, w: 0.5, h: 0.5, maximized: false },
    ],
  },
  {
    id: 'full',
    labelKey: 'layouts.snapFull',
    zones: [{ x: 0, y: 0, w: 1, h: 1, maximized: true }],
  },
  {
    id: 'custom',
    labelKey: 'layouts.snapCustom',
    zones: null,
  },
];

const KNOWN_APP_NAMES = {
  code: 'VS Code',
  'code - insiders': 'VS Code',
  cursor: 'Cursor',
  opera: 'Opera',
  chrome: 'Chrome',
  msedge: 'Edge',
  firefox: 'Firefox',
  brave: 'Brave',
  vivaldi: 'Vivaldi',
  telegram: 'Telegram',
  discord: 'Discord',
  spotify: 'Spotify',
  windowsterminal: 'Terminal',
  wt: 'Terminal',
  powershell: 'PowerShell',
  pwsh: 'PowerShell',
  cmd: 'CMD',
  notepad: 'Notepad',
  'notepad++': 'Notepad++',
  obs64: 'OBS Studio',
  steam: 'Steam',
  obsidian: 'Obsidian',
  notion: 'Notion',
  figma: 'Figma',
  slack: 'Slack',
  explorer: 'Explorer',
  word: 'Word',
  winword: 'Word',
  excel: 'Excel',
  powerpnt: 'PowerPoint',
};

const OPT_NONE = '';
const OPT_CURRENT = '__current__';
const OPT_PICK_EXE = '__pick_exe__';
const OPT_PICK_DIR = '__pick_dir__';

let ctxOpenModal = null;
let ctxInvoke = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function makeId(prefix = 'layout') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function normPathKey(p) {
  return String(p || '')
    .trim()
    .replace(/\//g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase();
}

function basenameFromPath(p, stripExt = false) {
  const cleaned = String(p || '').trim().replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  const name = parts[parts.length - 1] || cleaned;
  return stripExt ? name.replace(/\.(exe|lnk)$/i, '') : name;
}

function cleanAppDisplayName(title, exePath, isFolder) {
  if (!exePath || !String(exePath).trim()) return '';
  if (isFolder) {
    if (normPathKey(exePath) === 'explorer.exe') {
      return String(title || '').trim() || 'Explorer';
    }
    const folderName = basenameFromPath(exePath, false) || String(title || '').trim() || exePath;
    return t('layouts.folderPrefix', { name: folderName });
  }
  const stem = basenameFromPath(exePath, true);
  const stemKey = stem.toLowerCase();
  if (KNOWN_APP_NAMES[stemKey]) return KNOWN_APP_NAMES[stemKey];

  const rawTitle = String(title || '').trim();
  if (rawTitle) {
    const parts = rawTitle.split(/\s+[—–-]\s+/).filter(Boolean);
    const tail = parts.length > 1 ? parts[parts.length - 1].trim() : rawTitle;
    if (tail && tail.length <= 24) return tail;
    if (rawTitle.length <= 24) return rawTitle;
  }
  if (!stem) return rawTitle;
  return stem.charAt(0).toUpperCase() + stem.slice(1);
}

function clampFrac(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function normalizeSlotGeometry(slot) {
  const w = clampFrac(slot?.w, 0.05, 1, 0.5);
  const h = clampFrac(slot?.h, 0.05, 1, 1);
  const x = clampFrac(slot?.x, 0, Math.max(0, 1 - w), 0);
  const y = clampFrac(slot?.y, 0, Math.max(0, 1 - h), 0);
  const maximized = Boolean(slot?.maximized) && w >= 0.98 && h >= 0.98;
  return { x, y, w, h, maximized };
}

function applyPercentCoords(slot, rawX, rawY, rawW, rawH) {
  const wPct = clampFrac(rawW, 10, 100, Math.round(slot.w * 100));
  const hPct = clampFrac(rawH, 10, 100, Math.round(slot.h * 100));
  const xPct = clampFrac(rawX, 0, Math.max(0, 100 - wPct), Math.round(slot.x * 100));
  const yPct = clampFrac(rawY, 0, Math.max(0, 100 - hPct), Math.round(slot.y * 100));

  slot.x = round4(xPct / 100);
  slot.y = round4(yPct / 100);
  slot.w = round4(wPct / 100);
  slot.h = round4(hPct / 100);
  if (wPct < 98 || hPct < 98) {
    slot.maximized = false;
  }
}

function detectSnapTemplate(slots) {
  if (!Array.isArray(slots) || slots.length === 0) return 'custom';
  const tol = 0.02;
  for (const tpl of SNAP_TEMPLATES) {
    if (!tpl.zones || tpl.zones.length !== slots.length) continue;
    const match = tpl.zones.every((z, i) => {
      const s = slots[i];
      if (!s) return false;
      return (
        Math.abs(s.x - z.x) <= tol &&
        Math.abs(s.y - z.y) <= tol &&
        Math.abs(s.w - z.w) <= tol &&
        Math.abs(s.h - z.h) <= tol &&
        Boolean(s.maximized) === Boolean(z.maximized)
      );
    });
    if (match) return tpl.id;
  }
  return 'custom';
}

function isActiveSlot(slot) {
  return Boolean(
    slot &&
      slot.enabled !== false &&
      typeof slot.exePath === 'string' &&
      slot.exePath.trim().length > 0,
  );
}

function toRustSlot(slot) {
  const geom = normalizeSlotGeometry(slot);
  return {
    id: slot.id || makeId('slot'),
    title: slot.title || cleanAppDisplayName(slot.title, slot.exePath, slot.isFolder),
    exePath: slot.exePath,
    isFolder: Boolean(slot.isFolder),
    monitorId: slot.monitorId || null,
    x: geom.x,
    y: geom.y,
    w: geom.w,
    h: geom.h,
    maximized: geom.maximized,
    launchIfMissing: slot.launchIfMissing !== false,
  };
}

function formatCompositionSummary(slots) {
  const names = (Array.isArray(slots) ? slots : [])
    .filter(isActiveSlot)
    .map((s) => cleanAppDisplayName(s.title, s.exePath, s.isFolder))
    .filter(Boolean);
  if (names.length === 0) return t('layouts.slotsCount', { count: 0 });
  if (names.length <= 3) return names.join(' · ');
  return `${names.slice(0, 2).join(' · ')} · +${names.length - 2}`;
}

function formatHumanMonitorLabel(mon, idx) {
  const num = Number.isFinite(Number(mon?.index)) && Number(mon.index) > 0 ? Number(mon.index) : idx + 1;
  const base = t('settings.monitorOptionSimple', { index: num });
  const res = typeof mon?.resolution === 'string' ? mon.resolution.replace(/x/gi, '×') : '';
  const primary = mon?.is_primary ? ` (${t('layouts.monitorPrimaryTag')})` : '';
  return res ? `${base} · ${res}${primary}` : `${base}${primary}`;
}

function getMonitorOptionValue(mon) {
  const dev = typeof mon?.device_name === 'string' && mon.device_name.trim() ? mon.device_name.trim() : '';
  return dev || (typeof mon?.id === 'string' ? mon.id : '');
}

function loadHideAfterSetting() {
  try {
    const raw = localStorage.getItem(HIDE_AFTER_LAYOUT_KEY);
    if (raw === null) return true;
    return raw !== '0' && raw !== 'false';
  } catch {
    return true;
  }
}

function saveHideAfterSetting(val) {
  try {
    localStorage.setItem(HIDE_AFTER_LAYOUT_KEY, val ? '1' : '0');
  } catch {
    // ignore storage errors
  }
}

export function loadWindowLayouts() {
  try {
    const raw = localStorage.getItem(WINDOW_LAYOUTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed
          .filter((item) => item && item.id && Array.isArray(item.slots))
          .map((item) => ({
            ...item,
            layoutTemplate: typeof item.layoutTemplate === 'string' ? item.layoutTemplate : undefined,
            slots: item.slots.map((slot) => ({
              ...slot,
              ...normalizeSlotGeometry(slot),
              enabled: slot?.enabled !== false,
              launchIfMissing: slot?.launchIfMissing !== false,
            })),
          }))
      : [];
  } catch {
    return [];
  }
}

export function saveWindowLayouts(list) {
  try {
    localStorage.setItem(WINDOW_LAYOUTS_KEY, JSON.stringify(Array.isArray(list) ? list : []));
  } catch {
    // ignore storage errors
  }
}

export function initWindowLayouts({ openSlateModal, invoke }) {
  ctxOpenModal = openSlateModal;
  ctxInvoke = invoke;
}

export async function applyWindowLayoutById(id, opts = {}) {
  const invoke = opts.invoke || ctxInvoke || window.__TAURI__?.core?.invoke;
  if (typeof invoke !== 'function') return null;
  const preset = loadWindowLayouts().find((p) => p.id === id);
  if (!preset) return null;
  const activeSlots = preset.slots.filter(isActiveSlot).map(toRustSlot);
  if (activeSlots.length === 0) {
    return { placed: 0, launched: 0, skippedAdmin: 0, missing: 0 };
  }
  const hideMainAfter =
    typeof opts.hideMainAfter === 'boolean' ? opts.hideMainAfter : loadHideAfterSetting();
  return invoke('apply_window_layout', { slots: activeSlots, hideMainAfter });
}

function formatApplyStatus(report) {
  const placed = Number(report?.placed) || 0;
  const launched = Number(report?.launched) || 0;
  const skipped = Number(report?.skippedAdmin) || 0;
  const missing = Number(report?.missing) || 0;
  let msg = t('layouts.statusApplied', { placed, launched });
  if (skipped > 0) msg += t('layouts.statusSkippedAdmin', { count: skipped });
  if (missing > 0) msg += t('layouts.statusMissing', { count: missing });
  return msg;
}

function buildCardMiniPreview(slots) {
  const box = el('div', 'wlayout-preview wlayout-preview-sm');
  const active = (Array.isArray(slots) ? slots : []).filter(isActiveSlot);
  active.forEach((slot, idx) => {
    const geom = normalizeSlotGeometry(slot);
    const r = el('div', `wlayout-rect wlayout-zone-c${idx % 6}`);
    const x = geom.maximized ? 0 : geom.x;
    const y = geom.maximized ? 0 : geom.y;
    const w = geom.maximized ? 1 : geom.w;
    const h = geom.maximized ? 1 : geom.h;
    r.style.left = `${(x * 100).toFixed(2)}%`;
    r.style.top = `${(y * 100).toFixed(2)}%`;
    r.style.width = `${(w * 100).toFixed(2)}%`;
    r.style.height = `${(h * 100).toFixed(2)}%`;
    box.appendChild(r);
  });
  return box;
}

function buildTemplateWireframe(tpl) {
  const box = el('span', tpl.id === 'custom' ? 'wlayout-tpl-wire is-custom' : 'wlayout-tpl-wire');
  const zones = tpl.zones || [
    { x: 0.06, y: 0.08, w: 0.5, h: 0.52 },
    { x: 0.44, y: 0.4, w: 0.5, h: 0.52 },
  ];
  zones.forEach((z) => {
    const cell = el('span', 'wlayout-tpl-cell');
    cell.style.left = `${(z.x * 100).toFixed(1)}%`;
    cell.style.top = `${(z.y * 100).toFixed(1)}%`;
    cell.style.width = `${(z.w * 100).toFixed(1)}%`;
    cell.style.height = `${(z.h * 100).toFixed(1)}%`;
    box.appendChild(cell);
  });
  return box;
}

function createLaunchSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M13 2L3 14h9l-1 8 10-12h-9l1-8z');
  svg.appendChild(path);
  return svg;
}

function makeEmptySlot(zone = { x: 0, y: 0, w: 0.5, h: 1, maximized: false }) {
  const geom = normalizeSlotGeometry(zone);
  return {
    id: makeId('slot'),
    title: '',
    exePath: '',
    isFolder: false,
    monitorId: null,
    ...geom,
    enabled: true,
    launchIfMissing: true,
  };
}

function makeSlotFromRaw(raw) {
  const geom = normalizeSlotGeometry(raw);
  return {
    id: raw?.id || makeId('slot'),
    title: raw?.title || '',
    exePath: typeof raw?.exePath === 'string' ? raw.exePath : '',
    isFolder: Boolean(raw?.isFolder),
    monitorId: raw?.monitorId || null,
    ...geom,
    enabled: raw?.enabled !== false,
    launchIfMissing: raw?.launchIfMissing !== false,
  };
}

function getOpenOptionKey(item) {
  const pathKey = normPathKey(item.exePath);
  if (pathKey === 'explorer.exe') {
    const titleKey = String(item.title || '').trim().toLowerCase();
    return `d:explorer.exe:${titleKey}`;
  }
  return `${item.isFolder ? 'd' : 'f'}:${pathKey}`;
}

export function openWindowLayoutsModal() {
  if (typeof ctxOpenModal !== 'function' || typeof ctxInvoke !== 'function') return;

  ctxOpenModal({
    title: t('layouts.modalTitle'),
    maxWidth: 'min(640px, calc(100vw - 32px))',
    render: (body, closeModal, modalRefs = {}) => {
      let screen = 'list';
      let editingPresetId = null;
      let activeTemplate = 'split50';
      let draftName = '';
      let draftSlots = [];
      let selectedSlotIdx = 0;
      let isAdvancedOpen = false;
      let openWindows = [];
      let monitors = [];
      let isCapturing = false;
      let statusText = '';
      let statusIsError = false;

      const root = el('div', 'wlayout-root');
      body.appendChild(root);

      const setStatus = (msg, isErr = false) => {
        statusText = msg || '';
        statusIsError = Boolean(isErr);
      };

      const ensureValidSelectedIdx = () => {
        if (draftSlots.length === 0) {
          selectedSlotIdx = 0;
          return;
        }
        if (selectedSlotIdx < 0 || selectedSlotIdx >= draftSlots.length) {
          selectedSlotIdx = 0;
        }
      };

      const refreshOpenAndMonitors = async () => {
        const [captured, monList] = await Promise.all([
          ctxInvoke('capture_open_windows_layout').catch(() => []),
          ctxInvoke('list_monitors').catch(() => []),
        ]);
        openWindows = Array.isArray(captured) ? captured : [];
        monitors = Array.isArray(monList) ? monList : [];
        return { openWindows, monitors };
      };

      const buildOpenOptionsMeta = () => {
        const rawCounts = new Map();
        const items = openWindows
          .filter((w) => w && typeof w.exePath === 'string' && w.exePath.trim())
          .map((w) => {
            const label = cleanAppDisplayName(w.title, w.exePath, w.isFolder);
            rawCounts.set(label, (rawCounts.get(label) || 0) + 1);
            return { ...w, shortLabel: label, key: getOpenOptionKey(w) };
          });

        const seen = new Map();
        return items.map((item) => {
          const total = rawCounts.get(item.shortLabel) || 1;
          let display = item.shortLabel;
          if (total > 1) {
            const idx = (seen.get(item.shortLabel) || 0) + 1;
            seen.set(item.shortLabel, idx);
            display = `${item.shortLabel} (${idx})`;
          }
          return { ...item, display };
        });
      };

      const applyTemplate = (tplId) => {
        const tpl = SNAP_TEMPLATES.find((x) => x.id === tplId);
        if (!tpl) return;
        activeTemplate = tpl.id;
        if (!tpl.zones) {
          render();
          return;
        }
        const prevSlots = draftSlots;
        draftSlots = tpl.zones.map((zone, idx) => {
          const old = prevSlots[idx];
          const geom = normalizeSlotGeometry(zone);
          if (!old) return makeEmptySlot(geom);
          return {
            ...old,
            ...geom,
            maximized: tpl.id === 'full' ? true : false,
          };
        });
        ensureValidSelectedIdx();
        render();
      };

      const openCreateEditor = async () => {
        setStatus('');
        editingPresetId = null;
        activeTemplate = 'split50';
        draftName = t('layouts.defaultPresetName', { count: loadWindowLayouts().length + 1 });
        draftSlots = SNAP_TEMPLATES[0].zones.map((z) => makeEmptySlot(z));
        selectedSlotIdx = 0;
        isAdvancedOpen = false;
        screen = 'editor';
        render();
        await refreshOpenAndMonitors();
        if (root.isConnected && screen === 'editor') render();
      };

      const openCaptureEditor = async () => {
        if (isCapturing) return;
        isCapturing = true;
        setStatus('');
        render();
        try {
          const { openWindows: captured } = await refreshOpenAndMonitors();
          if (!root.isConnected) return;
          if (captured.length === 0) {
            setStatus(t('layouts.noWindowsCaptured'), true);
            screen = 'list';
          } else {
            editingPresetId = null;
            activeTemplate = 'custom';
            draftName = t('layouts.defaultPresetName', { count: loadWindowLayouts().length + 1 });
            draftSlots = captured.map((w) => makeSlotFromRaw({ ...w, id: makeId('slot'), enabled: true }));
            selectedSlotIdx = 0;
            isAdvancedOpen = false;
            setStatus(t('layouts.statusCaptured', { count: draftSlots.length }));
            screen = 'editor';
          }
        } catch (err) {
          setStatus(t('common.errorPrefix', { error: err }), true);
        } finally {
          isCapturing = false;
          if (root.isConnected) render();
        }
      };

      const openEditEditor = async (preset) => {
        setStatus('');
        editingPresetId = preset.id;
        draftName = preset.name || '';
        draftSlots = (preset.slots || []).map((s) => makeSlotFromRaw(s));
        const detected = detectSnapTemplate(draftSlots);
        activeTemplate =
          preset.layoutTemplate && SNAP_TEMPLATES.some((x) => x.id === preset.layoutTemplate)
            ? preset.layoutTemplate
            : detected;
        selectedSlotIdx = 0;
        isAdvancedOpen = false;
        screen = 'editor';
        render();
        await refreshOpenAndMonitors();
        if (root.isConnected && screen === 'editor') render();
      };

      const renderListScreen = () => {
        const listHead = el('div', 'wlayout-list-head');
        const actions = el('div', 'wlayout-list-actions');

        const createBtn = el('button', 'slate-btn slate-btn-primary', t('layouts.createBtn'));
        createBtn.type = 'button';
        createBtn.addEventListener('click', openCreateEditor);

        const captureBtn = el(
          'button',
          'slate-btn',
          isCapturing ? t('layouts.capturingBtn') : t('layouts.captureBtn'),
        );
        captureBtn.type = 'button';
        captureBtn.disabled = isCapturing;
        captureBtn.addEventListener('click', openCaptureEditor);

        actions.append(createBtn, captureBtn);

        const hideRow = el('div', 'wlayout-hide-row');
        const hideLabel = el('label', 'slate-check-label wlayout-hide-label');
        const hideCheck = document.createElement('input');
        hideCheck.type = 'checkbox';
        hideCheck.checked = loadHideAfterSetting();
        hideCheck.addEventListener('change', () => saveHideAfterSetting(hideCheck.checked));
        hideLabel.append(hideCheck, el('span', '', t('layouts.hideSlateAfter')));
        hideRow.appendChild(hideLabel);

        listHead.append(actions, hideRow);
        root.appendChild(listHead);

        if (statusText) {
          const statusEl = el(
            'div',
            `slate-modal-status wlayout-status${statusIsError ? ' is-error' : ''}`,
            statusText,
          );
          root.appendChild(statusEl);
        }

        const savedSec = el('div', 'slate-modal-section wlayout-saved-sec');
        savedSec.appendChild(el('div', 'slate-section-label', t('layouts.savedSection')));
        const savedList = el('div', 'wlayout-list');
        const presets = loadWindowLayouts();

        if (presets.length === 0) {
          savedList.appendChild(el('div', 'wlayout-empty', t('layouts.emptySaved')));
        } else {
          presets.forEach((preset) => {
            const card = el('div', 'wlayout-card');
            const preview = buildCardMiniPreview(preset.slots);

            const meta = el('div', 'wlayout-card-meta');
            meta.append(
              el('div', 'wlayout-card-name', preset.name),
              el('div', 'wlayout-card-sub', formatCompositionSummary(preset.slots)),
            );

            const cardActions = el('div', 'wlayout-card-actions');
            const applyBtn = el('button', 'slate-btn slate-btn-primary slate-btn-sm', t('layouts.applyBtn'));
            applyBtn.type = 'button';
            applyBtn.addEventListener('click', async () => {
              applyBtn.disabled = true;
              applyBtn.textContent = t('layouts.applyingBtn');
              try {
                const hideMainAfter = hideCheck.checked;
                const report = await applyWindowLayoutById(preset.id, { hideMainAfter });
                setStatus(formatApplyStatus(report));
                if (hideMainAfter && (Number(report?.placed) > 0 || Number(report?.launched) > 0)) {
                  closeModal(true);
                  return;
                }
              } catch (err) {
                setStatus(t('common.errorPrefix', { error: err }), true);
              } finally {
                applyBtn.disabled = false;
                applyBtn.textContent = t('layouts.applyBtn');
              }
              render();
            });

            const editBtn = el('button', 'slate-btn slate-btn-sm wlayout-icon-btn');
            editBtn.type = 'button';
            editBtn.title = t('layouts.editTitle');
            editBtn.replaceChildren(createChromeIconSvg('rename', 13));
            editBtn.addEventListener('click', () => openEditEditor(preset));

            const delBtn = el('button', 'slate-btn slate-btn-danger slate-btn-sm wlayout-icon-btn');
            delBtn.type = 'button';
            delBtn.title = t('layouts.deleteTitle');
            delBtn.replaceChildren(createChromeIconSvg('close', 13));
            delBtn.addEventListener('click', () => {
              saveWindowLayouts(loadWindowLayouts().filter((p) => p.id !== preset.id));
              render();
            });

            cardActions.append(applyBtn, editBtn, delBtn);
            card.append(preview, meta, cardActions);
            savedList.appendChild(card);
          });
        }

        savedSec.appendChild(savedList);
        root.appendChild(savedSec);
      };

      const renderEditorScreen = () => {
        ensureValidSelectedIdx();
        const openMeta = buildOpenOptionsMeta();
        const showMonitors = monitors.length >= 2;
        const rowRefs = [];
        const zoneRefs = [];

        const edHead = el('div', 'wlayout-ed-head');
        const backBtn = el('button', 'slate-btn slate-btn-sm wlayout-back-btn', t('layouts.backBtn'));
        backBtn.type = 'button';
        backBtn.addEventListener('click', () => {
          screen = 'list';
          setStatus('');
          render();
        });

        const nameInput = el('input', 'slate-input wlayout-name-input');
        nameInput.type = 'text';
        nameInput.maxLength = 60;
        nameInput.placeholder = t('layouts.namePlaceholder');
        nameInput.value = draftName;
        nameInput.addEventListener('input', () => {
          draftName = nameInput.value;
        });

        edHead.append(backBtn, nameInput);
        root.appendChild(edHead);

        // Snap Layout template strip
        const tplStrip = el('div', 'wlayout-tpl-strip');
        SNAP_TEMPLATES.forEach((tpl) => {
          const btn = el('button', `wlayout-tpl-btn${activeTemplate === tpl.id ? ' is-active' : ''}`);
          btn.type = 'button';
          btn.title = t(tpl.labelKey);
          btn.append(buildTemplateWireframe(tpl), el('span', 'wlayout-tpl-label', t(tpl.labelKey)));
          btn.addEventListener('click', () => applyTemplate(tpl.id));
          tplStrip.appendChild(btn);
        });
        root.appendChild(tplStrip);

        // Large interactive screen preview
        const stageWrap = el('div', 'wlayout-stage-wrap');
        const stage = el('div', 'wlayout-stage');

        const highlightSelected = (idx, scrollRow = false) => {
          selectedSlotIdx = idx;
          zoneRefs.forEach((z, i) => z.classList.toggle('is-selected', i === idx));
          rowRefs.forEach((r, i) => r.classList.toggle('is-selected', i === idx));
          if (scrollRow && rowRefs[idx]) {
            rowRefs[idx].scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }
          if (isAdvancedOpen) {
            renderAdvancedBody();
          }
        };

        const syncStageZone = (idx) => {
          const zone = zoneRefs[idx];
          const slot = draftSlots[idx];
          if (!zone || !slot) return;
          const geom = normalizeSlotGeometry(slot);
          const active = isActiveSlot(slot);
          const label = cleanAppDisplayName(slot.title, slot.exePath, slot.isFolder);
          zone.style.left = `${((geom.maximized ? 0 : geom.x) * 100).toFixed(2)}%`;
          zone.style.top = `${((geom.maximized ? 0 : geom.y) * 100).toFixed(2)}%`;
          zone.style.width = `${((geom.maximized ? 1 : geom.w) * 100).toFixed(2)}%`;
          zone.style.height = `${((geom.maximized ? 1 : geom.h) * 100).toFixed(2)}%`;
          zone.classList.toggle('is-disabled', !active);
          const textEl = zone.querySelector('.wlayout-stage-name');
          if (textEl) textEl.textContent = label || t('layouts.emptyZone');
        };

        draftSlots.forEach((slot, idx) => {
          const zone = el(
            'button',
            `wlayout-stage-zone wlayout-zone-c${idx % 6}${idx === selectedSlotIdx ? ' is-selected' : ''}`,
          );
          zone.type = 'button';
          const numEl = el('span', 'wlayout-stage-num', String(idx + 1));
          const nameEl = el('span', 'wlayout-stage-name');
          zone.append(numEl, nameEl);
          zone.addEventListener('click', () => highlightSelected(idx, true));
          zoneRefs.push(zone);
          stage.appendChild(zone);
          syncStageZone(idx);
        });

        stageWrap.appendChild(stage);
        root.appendChild(stageWrap);

        if (statusText) {
          root.appendChild(
            el('div', `slate-modal-status wlayout-status${statusIsError ? ' is-error' : ''}`, statusText),
          );
        }

        // Single-line slot list
        const slotList = el('div', 'wlayout-slot-list');
        draftSlots.forEach((slot, idx) => {
          const active = isActiveSlot(slot);
          const row = el(
            'div',
            `wlayout-slot-row${active ? '' : ' is-dimmed'}${idx === selectedSlotIdx ? ' is-selected' : ''}`,
          );
          row.addEventListener('pointerdown', () => {
            if (selectedSlotIdx !== idx) highlightSelected(idx, false);
          });

          const enableCheck = document.createElement('input');
          enableCheck.type = 'checkbox';
          enableCheck.className = 'wlayout-slot-check';
          enableCheck.checked = slot.enabled !== false;
          enableCheck.title = t('layouts.enableZoneTitle');
          enableCheck.addEventListener('change', () => {
            slot.enabled = enableCheck.checked;
            render();
          });

          const badge = el('span', `wlayout-slot-num wlayout-zone-c${idx % 6}`, String(idx + 1));

          const appSelect = el('select', 'slate-select wlayout-app-select');
          const noneOpt = el('option', '', t('layouts.selectNone'));
          noneOpt.value = OPT_NONE;
          appSelect.appendChild(noneOpt);

          const curKey = slot.exePath ? getOpenOptionKey(slot) : '';
          const matchedOpen = curKey ? openMeta.find((item) => item.key === curKey) : null;

          if (slot.exePath && !matchedOpen) {
            const curLabel = cleanAppDisplayName(slot.title, slot.exePath, slot.isFolder) || slot.exePath;
            const curOpt = el('option', '', curLabel);
            curOpt.value = OPT_CURRENT;
            curOpt.title = slot.exePath;
            appSelect.appendChild(curOpt);
          }

          if (openMeta.length > 0) {
            const grpOpen = document.createElement('optgroup');
            grpOpen.label = t('layouts.groupOpenWindows');
            openMeta.forEach((item) => {
              const opt = el('option', '', item.display);
              opt.value = item.key;
              opt.title = item.exePath;
              grpOpen.appendChild(opt);
            });
            appSelect.appendChild(grpOpen);
          }

          const grpDisk = document.createElement('optgroup');
          grpDisk.label = t('layouts.groupPickDisk');
          const pickExeOpt = el('option', '', t('layouts.pickProgramOpt'));
          pickExeOpt.value = OPT_PICK_EXE;
          const pickDirOpt = el('option', '', t('layouts.pickFolderOpt'));
          pickDirOpt.value = OPT_PICK_DIR;
          grpDisk.append(pickExeOpt, pickDirOpt);
          appSelect.appendChild(grpDisk);

          if (!slot.exePath) {
            appSelect.value = OPT_NONE;
          } else if (matchedOpen) {
            appSelect.value = matchedOpen.key;
            appSelect.title = slot.exePath;
          } else {
            appSelect.value = OPT_CURRENT;
            appSelect.title = slot.exePath;
          }

          appSelect.addEventListener('change', async () => {
            const val = appSelect.value;
            if (val === OPT_NONE) {
              slot.exePath = '';
              slot.title = '';
              slot.isFolder = false;
              render();
              return;
            }
            if (val === OPT_CURRENT) {
              return;
            }
            if (val === OPT_PICK_EXE) {
              appSelect.value = slot.exePath ? (matchedOpen ? matchedOpen.key : OPT_CURRENT) : OPT_NONE;
              try {
                const picked = await ctxInvoke('pick_local_files');
                const path = Array.isArray(picked) && picked[0] ? picked[0] : '';
                if (!path) return;
                const meta = await ctxInvoke('get_path_meta', { path }).catch(() => null);
                slot.exePath = path;
                slot.isFolder = Boolean(meta?.isDir);
                slot.title = meta?.name || basenameFromPath(path, !slot.isFolder);
                slot.enabled = true;
                render();
              } catch (err) {
                setStatus(t('common.errorPrefix', { error: err }), true);
                render();
              }
              return;
            }
            if (val === OPT_PICK_DIR) {
              appSelect.value = slot.exePath ? (matchedOpen ? matchedOpen.key : OPT_CURRENT) : OPT_NONE;
              try {
                const path = await ctxInvoke('pick_local_folder');
                if (!path) return;
                const meta = await ctxInvoke('get_path_meta', { path }).catch(() => null);
                slot.exePath = path;
                slot.isFolder = true;
                slot.title = meta?.name || basenameFromPath(path, false);
                slot.enabled = true;
                render();
              } catch (err) {
                setStatus(t('common.errorPrefix', { error: err }), true);
                render();
              }
              return;
            }
            const chosen = openMeta.find((item) => item.key === val);
            if (chosen) {
              slot.exePath = chosen.exePath;
              slot.title = chosen.title;
              slot.isFolder = Boolean(chosen.isFolder);
              slot.enabled = true;
              render();
            }
          });

          row.append(enableCheck, badge, appSelect);

          if (showMonitors) {
            const monSelect = el('select', 'slate-select wlayout-mon-select');
            const autoOpt = el('option', '', t('layouts.monitorAuto'));
            autoOpt.value = '';
            monSelect.appendChild(autoOpt);
            monitors.forEach((m, mIdx) => {
              const val = getMonitorOptionValue(m);
              if (!val) return;
              const opt = el('option', '', formatHumanMonitorLabel(m, mIdx));
              opt.value = val;
              monSelect.appendChild(opt);
            });
            if (slot.monitorId && !Array.from(monSelect.options).some((o) => o.value === slot.monitorId)) {
              const extra = el('option', '', t('settings.monitorOptionSimple', { index: '?' }));
              extra.value = slot.monitorId;
              monSelect.appendChild(extra);
            }
            monSelect.value = slot.monitorId || '';
            monSelect.addEventListener('change', () => {
              slot.monitorId = monSelect.value || null;
            });
            row.appendChild(monSelect);
          }

          if (draftSlots.length >= 2) {
            const swapIdx = idx < draftSlots.length - 1 ? idx + 1 : idx - 1;
            const swapBtn = el('button', 'slate-btn slate-btn-sm wlayout-icon-btn', '⇄');
            swapBtn.type = 'button';
            swapBtn.title = t('layouts.swapZoneTitle');
            swapBtn.addEventListener('click', () => {
              const other = draftSlots[swapIdx];
              if (!other) return;
              const tmp = {
                title: slot.title,
                exePath: slot.exePath,
                isFolder: slot.isFolder,
                launchIfMissing: slot.launchIfMissing,
                enabled: slot.enabled,
              };
              slot.title = other.title;
              slot.exePath = other.exePath;
              slot.isFolder = other.isFolder;
              slot.launchIfMissing = other.launchIfMissing;
              slot.enabled = other.enabled;
              other.title = tmp.title;
              other.exePath = tmp.exePath;
              other.isFolder = tmp.isFolder;
              other.launchIfMissing = tmp.launchIfMissing;
              other.enabled = tmp.enabled;
              render();
            });
            row.appendChild(swapBtn);
          }

          const launchActive = slot.launchIfMissing !== false;
          const launchBtn = el(
            'button',
            `slate-btn slate-btn-sm wlayout-icon-btn wlayout-launch-btn${launchActive ? ' is-active' : ''}`,
          );
          launchBtn.type = 'button';
          launchBtn.title = t('layouts.launchIfMissingOpt');
          launchBtn.appendChild(createLaunchSvg());
          launchBtn.addEventListener('click', () => {
            slot.launchIfMissing = !(slot.launchIfMissing !== false);
            launchBtn.classList.toggle('is-active', slot.launchIfMissing !== false);
          });
          row.appendChild(launchBtn);

          if (activeTemplate === 'custom') {
            const delBtn = el('button', 'slate-btn slate-btn-danger slate-btn-sm wlayout-icon-btn', '×');
            delBtn.type = 'button';
            delBtn.title = t('layouts.removeSlotTitle');
            delBtn.addEventListener('click', () => {
              draftSlots.splice(idx, 1);
              ensureValidSelectedIdx();
              render();
            });
            row.appendChild(delBtn);
          }

          rowRefs.push(row);
          slotList.appendChild(row);
        });

        root.appendChild(slotList);

        if (activeTemplate === 'custom') {
          const addRow = el('div', 'wlayout-add-zone-row');
          const addZoneBtn = el('button', 'slate-btn slate-btn-sm', t('layouts.addZoneBtn'));
          addZoneBtn.type = 'button';
          addZoneBtn.addEventListener('click', () => {
            const def =
              draftSlots.length % 2 === 0
                ? { x: 0, y: 0, w: 0.5, h: 1, maximized: false }
                : { x: 0.5, y: 0, w: 0.5, h: 1, maximized: false };
            draftSlots.push(makeEmptySlot(def));
            selectedSlotIdx = draftSlots.length - 1;
            render();
          });
          addRow.appendChild(addZoneBtn);
          root.appendChild(addRow);
        }

        // Collapsed fine-tuning spoiler
        const advWrap = el('div', 'wlayout-advanced');
        const advToggle = el('button', 'wlayout-adv-toggle');
        advToggle.type = 'button';
        const advBody = el('div', 'wlayout-adv-body');

        const renderAdvancedToggleLabel = () => {
          const arrow = isAdvancedOpen ? '▾' : '▸';
          advToggle.textContent = `${t('layouts.fineTuneToggle')} ${arrow}`;
        };

        const renderAdvancedBody = () => {
          renderAdvancedToggleLabel();
          advBody.hidden = !isAdvancedOpen;
          if (!isAdvancedOpen || draftSlots.length === 0) {
            advBody.replaceChildren();
            return;
          }
          advBody.replaceChildren();
          ensureValidSelectedIdx();
          const slot = draftSlots[selectedSlotIdx];
          advBody.appendChild(
            el('span', 'wlayout-adv-zone', t('layouts.fineTuneZone', { num: selectedSlotIdx + 1 })),
          );
          const coordsRow = el('div', 'wlayout-coords-row');
          const inputs = {};
          const syncInputs = () => {
            inputs.x.value = String(Math.round(slot.x * 100));
            inputs.y.value = String(Math.round(slot.y * 100));
            inputs.w.value = String(Math.round(slot.w * 100));
            inputs.h.value = String(Math.round(slot.h * 100));
          };
          const defs = [
            { key: 'x', labelKey: 'layouts.coordX' },
            { key: 'y', labelKey: 'layouts.coordY' },
            { key: 'w', labelKey: 'layouts.coordW' },
            { key: 'h', labelKey: 'layouts.coordH' },
          ];
          defs.forEach(({ key, labelKey }) => {
            const field = el('label', 'wlayout-coord-field');
            field.appendChild(el('span', '', t(labelKey)));
            const input = el('input', 'slate-input wlayout-coord-input');
            input.type = 'number';
            input.min = '0';
            input.max = '100';
            input.step = '1';
            input.value = String(Math.round(slot[key] * 100));
            inputs[key] = input;

            const markCustom = () => {
              if (activeTemplate !== 'custom') {
                activeTemplate = 'custom';
                tplStrip.querySelectorAll('.wlayout-tpl-btn').forEach((b, i) => {
                  b.classList.toggle('is-active', SNAP_TEMPLATES[i]?.id === 'custom');
                });
              }
            };

            input.addEventListener('input', () => {
              const val = Number(input.value);
              if (!Number.isFinite(val) || input.value === '') return;
              applyPercentCoords(slot, inputs.x.value, inputs.y.value, inputs.w.value, inputs.h.value);
              markCustom();
              syncStageZone(selectedSlotIdx);
            });

            input.addEventListener('change', () => {
              applyPercentCoords(slot, inputs.x.value, inputs.y.value, inputs.w.value, inputs.h.value);
              syncInputs();
              markCustom();
              syncStageZone(selectedSlotIdx);
            });

            field.appendChild(input);
            coordsRow.appendChild(field);
          });
          advBody.appendChild(coordsRow);
        };

        advToggle.addEventListener('click', () => {
          isAdvancedOpen = !isAdvancedOpen;
          renderAdvancedBody();
        });
        renderAdvancedBody();
        advWrap.append(advToggle, advBody);
        root.appendChild(advWrap);

        // Sticky footer
        const activeCount = draftSlots.filter(isActiveSlot).length;
        const footer = el('div', 'wlayout-ed-footer');
        const cancelBtn = el('button', 'slate-btn', t('common.cancel'));
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => {
          screen = 'list';
          setStatus('');
          render();
        });

        const saveBtn = el(
          'button',
          'slate-btn slate-btn-primary',
          editingPresetId ? t('layouts.saveChangesBtn') : t('layouts.savePresetBtn'),
        );
        saveBtn.type = 'button';
        saveBtn.disabled = activeCount === 0;
        saveBtn.addEventListener('click', () => {
          const validCount = draftSlots.filter(isActiveSlot).length;
          if (validCount === 0) {
            setStatus(t('layouts.noSlotsToSave'), true);
            render();
            return;
          }
          const current = loadWindowLayouts();
          const fallbackName = t('layouts.defaultPresetName', { count: current.length + 1 });
          const name = draftName.trim() || fallbackName;
          const savedSlots =
            activeTemplate === 'custom'
              ? draftSlots.filter(isActiveSlot).map((s) => ({ ...toRustSlot(s), enabled: true }))
              : draftSlots.map((s) => ({
                  ...toRustSlot(s),
                  enabled: s.enabled !== false,
                }));

          if (editingPresetId !== null) {
            const targetId = editingPresetId;
            const next = current.map((preset) =>
              preset.id === targetId
                ? { ...preset, id: targetId, name, layoutTemplate: activeTemplate, slots: savedSlots }
                : preset,
            );
            saveWindowLayouts(next);
            setStatus(t('layouts.statusUpdated', { name }));
          } else {
            const next = [
              { id: makeId('layout'), name, layoutTemplate: activeTemplate, slots: savedSlots },
              ...current,
            ];
            saveWindowLayouts(next);
            setStatus(t('layouts.statusSaved', { name }));
          }
          editingPresetId = null;
          screen = 'list';
          render();
        });

        footer.append(cancelBtn, saveBtn);
        root.appendChild(footer);
      };

      const render = () => {
        if (!root.isConnected) return;
        root.replaceChildren();
        if (screen === 'editor') {
          renderEditorScreen();
        } else {
          renderListScreen();
        }
      };

      onLanguageChange(() => {
        if (!root.isConnected) return false;
        if (modalRefs.titleEl) modalRefs.titleEl.textContent = t('layouts.modalTitle');
        if (modalRefs.closeBtn) modalRefs.closeBtn.title = t('common.close');
        render();
        return true;
      });

      render();
    },
  });
}
