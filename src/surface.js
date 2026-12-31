import { t, onLanguageChange } from './i18n.js';

const SHELLS = [
  { id: 'slate-noir', nameKey: 'surface.noirName', descKey: 'surface.noirDesc' },
  { id: 'material-you', nameKey: 'surface.materialName', descKey: 'surface.materialDesc' },
  { id: 'native-fluent', nameKey: 'surface.fluentName', descKey: 'surface.fluentDesc' },
  { id: 'soft-paper', nameKey: 'surface.paperName', descKey: 'surface.paperDesc' },
];

const VALID_SHELL_IDS = new Set(SHELLS.map((s) => s.id));

let currentState = null;
let globalShell = 'slate-noir';
let surfaceReady = false;
let initPromise = null;
let activeWindowKind = 'main';
let hasSpaceSync = false;
let activeSpaceOverride = null;
let pendingSpaceStatusCb = null;
const listeners = new Set();

// Coalescing serial queue so rapid clicks across shell cards never overlap IPC writes.
let queueBusy = false;
let queuedOp = null;

function invoke(cmd, args) {
  return window.__TAURI__?.core?.invoke?.(cmd, args);
}

export function normalizeSurfaceShell(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  return VALID_SHELL_IDS.has(clean) ? clean : null;
}

function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return [108, 140, 255];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHsl(r, g, b) {
  const rf = r / 255;
  const gf = g / 255;
  const bf = b / 255;
  const max = Math.max(rf, gf, bf);
  const min = Math.min(rf, gf, bf);
  const delta = max - min;
  const l = (max + min) * 0.5;
  if (delta === 0) return [0, 0, l];
  const s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  let h = 0;
  if (max === rf) h = ((gf - bf) / delta) % 6;
  else if (max === gf) h = (bf - rf) / delta + 2;
  else h = (rf - gf) / delta + 4;
  if (h < 0) h += 6;
  return [h * 60, s, l];
}

function hslToRgb(hDeg, s, l) {
  const h = (((hDeg % 360) + 360) % 360) / 360;
  const sc = Math.max(0, Math.min(1, s));
  const lc = Math.max(0, Math.min(1, l));
  if (sc === 0) {
    const v = Math.round(lc * 255);
    return [v, v, v];
  }
  const q = lc < 0.5 ? lc * (1 + sc) : lc + sc - lc * sc;
  const p = 2 * lc - q;
  const hue2rgb = (tIn) => {
    let tt = tIn;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 0.5) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return [
    Math.round(hue2rgb(h + 1 / 3) * 255),
    Math.round(hue2rgb(h) * 255),
    Math.round(hue2rgb(h - 1 / 3) * 255),
  ];
}

function rgbToHex([r, g, b]) {
  const p = (n) => Math.max(0, Math.min(255, n)).toString(16).toUpperCase().padStart(2, '0');
  return `#${p(r)}${p(g)}${p(b)}`;
}

function applyMaterial3Tokens(seedHex, fallbackTokens) {
  const root = document.documentElement.style;
  const validSeed = /^#[0-9a-f]{6}$/i.test(String(seedHex || '').trim())
    ? seedHex
    : fallbackTokens?.accent || '#6C8CFF';
  const [sr, sg, sb] = hexToRgb(validSeed);
  const [h] = rgbToHsl(sr, sg, sb);

  const bgRgb = hslToRgb(h, 0.16, 0.08);
  const lowRgb = hslToRgb(h, 0.15, 0.11);
  const surfRgb = hslToRgb(h, 0.15, 0.14);
  const highRgb = hslToRgb(h, 0.16, 0.18);
  const highestRgb = hslToRgb(h, 0.17, 0.23);
  const primaryRgb = hslToRgb(h, 0.74, 0.76);
  const onPrimaryRgb = hslToRgb(h, 0.45, 0.14);
  const primaryContainerRgb = hslToRgb(h, 0.44, 0.27);
  const onPrimaryContainerRgb = hslToRgb(h, 0.82, 0.9);
  const secondaryContainerRgb = hslToRgb(h, 0.24, 0.22);
  const onSecondaryContainerRgb = hslToRgb(h, 0.22, 0.88);
  const accentStrongRgb = hslToRgb(h, 0.68, 0.64);
  const textRgb = hslToRgb(h, 0.14, 0.93);
  const mutedRgb = hslToRgb(h, 0.11, 0.69);

  const primaryTuple = `${primaryRgb[0]}, ${primaryRgb[1]}, ${primaryRgb[2]}`;
  const bgHex = rgbToHex(bgRgb);
  const highHex = rgbToHex(highRgb);
  const highestHex = rgbToHex(highestRgb);
  const primaryHex = rgbToHex(primaryRgb);

  root.setProperty('--my-bg', bgHex);
  root.setProperty('--my-bg-rgb', `${bgRgb[0]}, ${bgRgb[1]}, ${bgRgb[2]}`);
  root.setProperty('--my-surface-low', rgbToHex(lowRgb));
  root.setProperty('--my-surface', rgbToHex(surfRgb));
  root.setProperty('--my-surface-high', highHex);
  root.setProperty('--my-surface-highest', highestHex);
  root.setProperty('--my-surface-elevated', highHex);
  root.setProperty('--my-surface-hover', highestHex);
  root.setProperty('--my-primary', primaryHex);
  root.setProperty('--my-primary-rgb', primaryTuple);
  root.setProperty('--my-on-primary', rgbToHex(onPrimaryRgb));
  root.setProperty('--my-primary-container', rgbToHex(primaryContainerRgb));
  root.setProperty('--my-on-primary-container', rgbToHex(onPrimaryContainerRgb));
  root.setProperty('--my-secondary-container', rgbToHex(secondaryContainerRgb));
  root.setProperty('--my-on-secondary-container', rgbToHex(onSecondaryContainerRgb));
  root.setProperty('--my-accent', primaryHex);
  root.setProperty('--my-accent-rgb', primaryTuple);
  root.setProperty('--my-accent-strong', rgbToHex(accentStrongRgb));
  root.setProperty('--my-accent-soft', `rgba(${primaryTuple}, 0.22)`);
  root.setProperty('--my-text', rgbToHex(textRgb));
  root.setProperty('--my-text-muted', rgbToHex(mutedRgb));
  root.setProperty('--my-border', `rgba(${textRgb[0]}, ${textRgb[1]}, ${textRgb[2]}, 0.12)`);
  root.setProperty('--my-outline-variant', `rgba(${textRgb[0]}, ${textRgb[1]}, ${textRgb[2]}, 0.14)`);
}

async function runSerializedSurfaceOp(op) {
  queuedOp = op;
  if (queueBusy) return;
  queueBusy = true;
  try {
    while (queuedOp) {
      const nextOp = queuedOp;
      queuedOp = null;
      try {
        if (nextOp.kind === 'refresh') {
          nextOp.setBusy?.(true);
          const st = await invoke('surface_refresh_wallpaper_color');
          if (st) applySurfaceState(st);
          nextOp.onStatus?.('surface.wallpaperRefreshed', false);
        } else if (nextOp.kind === 'runtime') {
          const st = await invoke('surface_apply_runtime', nextOp.args);
          if (st) applySurfaceState(st);
          nextOp.onStatus?.('surface.savedStatus', false);
        } else {
          const st = await invoke('surface_set_shell', nextOp.args);
          if (st) applySurfaceState(st);
          nextOp.onStatus?.('surface.savedStatus', false);
        }
      } catch (err) {
        nextOp.onStatus?.(null, true, t('common.errorPrefix', { error: err }));
      } finally {
        nextOp.setBusy?.(false);
      }
    }
  } finally {
    queueBusy = false;
  }
}

function notifyListeners() {
  listeners.forEach((cb) => {
    try {
      cb(currentState);
    } catch {
      // ignore listener errors
    }
  });
}

export function applySurfaceState(state, { fromEvent = false } = {}) {
  if (!state || typeof state !== 'object') return;
  const safeGlobal = normalizeSurfaceShell(state.globalShell);
  if (safeGlobal) globalShell = safeGlobal;
  const incomingShell = normalizeSurfaceShell(state.shell) || globalShell || 'slate-noir';

  if (fromEvent && activeWindowKind === 'main' && queueBusy) {
    applyMaterial3Tokens(state.resolvedSeedHex, state.tokens);
    return;
  }

  let effectiveShell = incomingShell;
  if (fromEvent && activeWindowKind === 'main' && surfaceReady && hasSpaceSync) {
    const expected = activeSpaceOverride || globalShell || 'slate-noir';
    if (incomingShell !== expected) {
      effectiveShell = expected;
    }
  }

  currentState = { ...state, shell: effectiveShell };
  document.documentElement.dataset.surface = effectiveShell;
  applyMaterial3Tokens(state.resolvedSeedHex, state.tokens);
  notifyListeners();
}

export function syncSurfaceForSpace(spaceShellOverride, { onStatus } = {}) {
  activeSpaceOverride = normalizeSurfaceShell(spaceShellOverride);
  hasSpaceSync = true;
  if (!surfaceReady) {
    if (onStatus) pendingSpaceStatusCb = onStatus;
    if (activeSpaceOverride) {
      document.documentElement.dataset.surface = activeSpaceOverride;
    }
    return;
  }
  const effective = activeSpaceOverride || globalShell || 'slate-noir';
  document.documentElement.dataset.surface = effective;
  if (currentState?.shell !== effective) {
    runSerializedSurfaceOp({
      kind: 'runtime',
      args: { shell: effective },
      onStatus,
    });
  } else {
    notifyListeners();
  }
}

export function getCurrentSurfaceShell() {
  return (
    normalizeSurfaceShell(document.documentElement.dataset.surface) ||
    normalizeSurfaceShell(currentState?.shell) ||
    globalShell ||
    'slate-noir'
  );
}

export function setGlobalSurfaceShell(shellId, { onStatus } = {}) {
  const clean = normalizeSurfaceShell(shellId);
  if (!clean) return false;
  activeSpaceOverride = null;
  hasSpaceSync = true;
  globalShell = clean;
  document.documentElement.dataset.surface = clean;
  if (currentState) {
    currentState = { ...currentState, shell: clean, globalShell: clean };
  }
  notifyListeners();
  runSerializedSurfaceOp({
    kind: 'set',
    args: { shell: clean, seed: null },
    onStatus,
  });
  return true;
}

let rangeSyncBound = false;

function syncRangeProgress(input) {
  if (!input || input.type !== 'range') return;
  const min = Number(input.min);
  const max = Number(input.max);
  const val = Number(input.value);
  const lo = Number.isFinite(min) ? min : 0;
  const hi = Number.isFinite(max) && max > lo ? max : 100;
  const pct = Math.max(0, Math.min(100, ((Number.isFinite(val) ? val : lo) - lo) / (hi - lo) * 100));
  input.style.setProperty('--slate-range-pct', `${pct.toFixed(1)}%`);
}

function initRangeProgressSync() {
  if (rangeSyncBound) return;
  rangeSyncBound = true;
  document.querySelectorAll('input[type="range"]').forEach(syncRangeProgress);
  const handler = (ev) => {
    const target = ev.target;
    if (target instanceof HTMLInputElement && target.type === 'range') {
      syncRangeProgress(target);
    }
  };
  document.addEventListener('input', handler, true);
  document.addEventListener('change', handler, true);
  document.addEventListener('pointerdown', handler, true);
  const mo = new MutationObserver(() => {
    document.querySelectorAll('input[type="range"]').forEach(syncRangeProgress);
  });
  if (document.body) {
    mo.observe(document.body, { childList: true, subtree: true });
  }
}

export function initSurface({ windowKind = 'main' } = {}) {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    activeWindowKind = windowKind;
    document.documentElement.dataset.surfaceWindow = windowKind;
    initRangeProgressSync();

    let initial = null;
    try {
      initial = await invoke('surface_get_state');
      if (initial && typeof initial === 'object') {
        const safeGlobal = normalizeSurfaceShell(initial.globalShell);
        if (safeGlobal) globalShell = safeGlobal;
        currentState = initial;
        applyMaterial3Tokens(initial.resolvedSeedHex, initial.tokens);
      }
    } catch {
      // fallback below
    }

    window.__TAURI__?.event
      ?.listen?.('surface-changed', (ev) => {
        if (ev?.payload) applySurfaceState(ev.payload, { fromEvent: true });
      })
      ?.catch?.(() => {});

    surfaceReady = true;

    if (windowKind === 'main' && hasSpaceSync) {
      const effective = activeSpaceOverride || globalShell || 'slate-noir';
      document.documentElement.dataset.surface = effective;
      if (currentState?.shell !== effective) {
        const cb = pendingSpaceStatusCb;
        pendingSpaceStatusCb = null;
        runSerializedSurfaceOp({
          kind: 'runtime',
          args: { shell: effective },
          onStatus: cb,
        });
      } else {
        pendingSpaceStatusCb = null;
        notifyListeners();
      }
    } else if (initial) {
      applySurfaceState(initial);
    } else {
      document.documentElement.dataset.surface = activeSpaceOverride || globalShell || 'slate-noir';
    }

    return currentState;
  })();
  return initPromise;
}

function sourceLabelKey(src) {
  if (src === 'wallpaper') return 'surface.sourceWallpaper';
  if (src === 'accent') return 'surface.sourceAccent';
  if (src === 'manual') return 'surface.sourceManual';
  return 'surface.sourceDefault';
}

export function mountSurfaceSettingsSection(container, options = {}) {
  if (!container) return () => {};
  const {
    spaceName = '',
    getSpaceSurfaceShell,
    setSpaceSurfaceShell,
    clearAllSpaceSurfaceShells,
    onDisplayedShellChange,
    onStatus,
  } = options;
  const hasPerSpaceScope =
    typeof getSpaceSurfaceShell === 'function'
    && typeof setSpaceSurfaceShell === 'function'
    && typeof clearAllSpaceSurfaceShells === 'function';

  let scopeMode = hasPerSpaceScope && normalizeSurfaceShell(getSpaceSurfaceShell())
    ? 'space'
    : 'all';

  container.className = 'slate-modal-section';

  const headRow = document.createElement('div');
  headRow.className = 'surface-sec-head';

  const titleEl = document.createElement('div');
  titleEl.className = 'slate-section-label';

  const scopeWrap = document.createElement('div');
  scopeWrap.className = 'surface-scope-switch';
  scopeWrap.hidden = !hasPerSpaceScope;

  const scopeAllBtn = document.createElement('button');
  scopeAllBtn.type = 'button';
  scopeAllBtn.className = 'surface-scope-btn';

  const scopeSpaceBtn = document.createElement('button');
  scopeSpaceBtn.type = 'button';
  scopeSpaceBtn.className = 'surface-scope-btn';

  scopeWrap.append(scopeAllBtn, scopeSpaceBtn);
  headRow.append(titleEl, scopeWrap);

  const gridEl = document.createElement('div');
  gridEl.className = 'surface-grid';

  const getDisplayedShell = () => {
    if (hasPerSpaceScope) {
      const ov = normalizeSurfaceShell(getSpaceSurfaceShell());
      if (ov) return ov;
      return normalizeSurfaceShell(currentState?.globalShell)
        || globalShell
        || normalizeSurfaceShell(currentState?.shell)
        || 'slate-noir';
    }
    return normalizeSurfaceShell(currentState?.shell) || globalShell || 'slate-noir';
  };

  const applyShellSelection = (shellId) => {
    if (hasPerSpaceScope && scopeMode === 'space') {
      setSpaceSurfaceShell(shellId);
      syncSurfaceForSpace(shellId, { onStatus });
      render();
      return;
    }
    if (hasPerSpaceScope) {
      clearAllSpaceSurfaceShells();
    }
    activeSpaceOverride = null;
    hasSpaceSync = true;
    globalShell = shellId;
    document.documentElement.dataset.surface = shellId;
    runSerializedSurfaceOp({
      kind: 'set',
      args: { shell: shellId, seed: null },
      onStatus,
    });
    render();
  };

  scopeAllBtn.addEventListener('click', () => {
    if (scopeMode === 'all' && !normalizeSurfaceShell(getSpaceSurfaceShell?.())) return;
    const currentEffective = getDisplayedShell();
    scopeMode = 'all';
    applyShellSelection(currentEffective);
  });

  scopeSpaceBtn.addEventListener('click', () => {
    scopeMode = 'space';
    if (hasPerSpaceScope && !normalizeSurfaceShell(getSpaceSurfaceShell())) {
      const cur = getDisplayedShell();
      setSpaceSurfaceShell(cur);
      syncSurfaceForSpace(cur, { onStatus });
    }
    render();
  });

  const cardRefs = new Map();
  for (const shell of SHELLS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'surface-card';
    btn.dataset.shell = shell.id;

    const preview = document.createElement('div');
    preview.className = `surface-preview is-${shell.id}`;
    const bar = document.createElement('span');
    bar.className = 'surface-preview-bar';
    const tile1 = document.createElement('span');
    tile1.className = 'surface-preview-tile';
    const tile2 = document.createElement('span');
    tile2.className = 'surface-preview-tile';
    preview.append(bar, tile1, tile2);

    const nameEl = document.createElement('div');
    nameEl.className = 'surface-card-name';
    const descEl = document.createElement('div');
    descEl.className = 'surface-card-desc';

    btn.append(preview, nameEl, descEl);
    btn.addEventListener('click', () => applyShellSelection(shell.id));

    gridEl.appendChild(btn);
    cardRefs.set(shell.id, { btn, nameEl, descEl, shell });
  }

  // Material You seed bar (shown only when material-you is active).
  const myBar = document.createElement('div');
  myBar.className = 'surface-my-bar';

  const swatchEl = document.createElement('span');
  swatchEl.className = 'surface-my-swatch';

  const infoWrap = document.createElement('div');
  infoWrap.className = 'surface-my-info';
  const hexEl = document.createElement('strong');
  const srcEl = document.createElement('span');
  srcEl.className = 'surface-my-source';
  infoWrap.append(hexEl, srcEl);

  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'slate-btn slate-btn-sm';
  refreshBtn.addEventListener('click', () => {
    runSerializedSurfaceOp({
      kind: 'refresh',
      setBusy: (busy) => {
        refreshBtn.disabled = busy;
      },
      onStatus,
    });
  });

  const colorInput = document.createElement('input');
  colorInput.type = 'color';
  colorInput.className = 'surface-my-color-input';
  colorInput.addEventListener('change', () => {
    const displayed = getDisplayedShell();
    const args = hasPerSpaceScope && scopeMode === 'space'
      ? { shell: globalShell, seed: colorInput.value, runtimeShell: displayed }
      : { shell: displayed, seed: colorInput.value };
    runSerializedSurfaceOp({
      kind: 'set',
      args,
      onStatus,
    });
  });

  const resetSeedBtn = document.createElement('button');
  resetSeedBtn.type = 'button';
  resetSeedBtn.className = 'slate-btn slate-btn-sm';
  resetSeedBtn.addEventListener('click', () => {
    const displayed = getDisplayedShell();
    const args = hasPerSpaceScope && scopeMode === 'space'
      ? { shell: globalShell, seed: '', runtimeShell: displayed }
      : { shell: displayed, seed: '' };
    runSerializedSurfaceOp({
      kind: 'set',
      args,
      onStatus,
    });
  });

  myBar.append(swatchEl, infoWrap, refreshBtn, colorInput, resetSeedBtn);

  const render = () => {
    const activeShell = getDisplayedShell();
    const st = currentState || {
      shell: activeShell,
      globalShell,
      resolvedSeedHex: '#6C8CFF',
      seedSource: 'default',
      materialYouSeed: null,
    };

    titleEl.textContent = t('surface.sectionTitle');
    if (hasPerSpaceScope) {
      scopeAllBtn.textContent = t('surface.scopeAll');
      scopeSpaceBtn.textContent = t('surface.scopeSpace', { name: spaceName });
      scopeAllBtn.classList.toggle('is-active', scopeMode === 'all');
      scopeSpaceBtn.classList.toggle('is-active', scopeMode === 'space');
    }

    for (const { btn, nameEl, descEl, shell } of cardRefs.values()) {
      btn.classList.toggle('is-active', activeShell === shell.id);
      nameEl.textContent = t(shell.nameKey);
      descEl.textContent = t(shell.descKey);
    }

    const isMy = activeShell === 'material-you';
    myBar.hidden = !isMy;
    if (typeof onDisplayedShellChange === 'function') {
      onDisplayedShellChange(activeShell);
    }
    if (isMy) {
      const seedHex = st.resolvedSeedHex || '#6C8CFF';
      swatchEl.style.background = seedHex;
      hexEl.textContent = seedHex;
      srcEl.textContent = t(sourceLabelKey(st.seedSource));
      refreshBtn.textContent = t('surface.refreshWallpaperBtn');
      colorInput.title = t('surface.customSeedTitle');
      colorInput.value = /^#[0-9A-Fa-f]{6}$/.test(seedHex) ? seedHex : '#6C8CFF';
      resetSeedBtn.textContent = t('surface.autoSeedBtn');
      resetSeedBtn.hidden = !st.materialYouSeed;
    }
  };

  container.append(headRow, gridEl, myBar);
  render();

  const onState = () => render();
  listeners.add(onState);
  const unsubLang = onLanguageChange(() => render());

  if (!currentState && initPromise) {
    initPromise.then(() => render());
  } else if (!currentState) {
    invoke('surface_get_state')
      .then((st) => {
        if (st) applySurfaceState(st);
      })
      .catch(() => {});
  }

  return () => {
    listeners.delete(onState);
    if (typeof unsubLang === 'function') unsubLang();
  };
}
