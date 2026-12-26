import { initI18n, t } from './i18n.js';

const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);
const OVERLAY_LABEL = 'picker-overlay';
const HISTORY_KEY = 'slate_picker_color_history';
const MAX_HISTORY = 8;
const MAG_GRID = 11;
const MAG_ZOOM = 12;
const DRAG_THRESHOLD_PX = 4;
const FORMATS = ['hex', 'rgb', 'hsl'];

const screenCanvas = document.getElementById('screen-canvas');
const overlayCanvas = document.getElementById('overlay-canvas');
const magCanvas = document.getElementById('mag-canvas');
const hintPill = document.getElementById('hint-pill');
const hudEl = document.getElementById('hud');
const hudSwatch = document.getElementById('hud-swatch');
const hudCoords = document.getElementById('hud-coords');
const valHex = document.getElementById('val-hex');
const valRgb = document.getElementById('val-rgb');
const valHsl = document.getElementById('val-hsl');
const hudHints = document.getElementById('hud-hints');
const rulerBadge = document.getElementById('ruler-badge');
const historyDock = document.getElementById('history-dock');
const historyLabel = document.getElementById('history-label');
const fmtRows = Array.from(document.querySelectorAll('.fmt-row'));

const screenCtx = screenCanvas.getContext('2d', { willReadFrequently: true });
const overlayCtx = overlayCanvas.getContext('2d');
const magCtx = magCanvas.getContext('2d');

let physWidth = 0;
let physHeight = 0;
let pixelData = null;
let formatIdx = 0;
let mode = 'picker'; // 'picker' | 'ruler'
let hoveringDock = false;
let submitting = false;

let curClientX = 0;
let curClientY = 0;
let curPx = 0;
let curPy = 0;

let pointerDown = false;
let isRulerDrag = false;
let startClientX = 0;
let startClientY = 0;
let startPx = 0;
let startPy = 0;
let shiftHeld = false;
let lastRulerMetrics = null;

function toArrayBuffer(res) {
  if (res instanceof ArrayBuffer) return res;
  if (ArrayBuffer.isView(res)) return res.buffer.slice(res.byteOffset, res.byteOffset + res.byteLength);
  if (Array.isArray(res)) return new Uint8Array(res).buffer;
  throw new Error('Unexpected binary response');
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function rgbToHex(r, g, b) {
  const to2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');
  return `#${to2(r)}${to2(g)}${to2(b)}`;
}

function rgbToHsl(r, g, b) {
  const rf = r / 255;
  const gf = g / 255;
  const bf = b / 255;
  const max = Math.max(rf, gf, bf);
  const min = Math.min(rf, gf, bf);
  const delta = max - min;
  const l = (max + min) * 0.5;
  if (delta === 0) return [0, 0, Math.round(l * 100)];
  const s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  let h = 0;
  if (max === rf) h = ((gf - bf) / delta) % 6;
  else if (max === gf) h = (bf - rf) / delta + 2;
  else h = (rf - gf) / delta + 4;
  if (h < 0) h += 6;
  const hDeg = Math.round(h * 60);
  return [hDeg >= 360 ? 0 : hDeg, Math.round(s * 100), Math.round(l * 100)];
}

function hexToRgb(hex) {
  const m = /^#([0-9A-Fa-f]{6})$/.exec(hex || '');
  if (!m) return [0, 0, 0];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function formatColor(r, g, b, fmt) {
  if (fmt === 'rgb') return `rgb(${r}, ${g}, ${b})`;
  if (fmt === 'hsl') {
    const [h, s, l] = rgbToHsl(r, g, b);
    return `hsl(${h}, ${s}%, ${l}%)`;
  }
  return rgbToHex(r, g, b);
}

function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter((x) => typeof x === 'string' && /^#[0-9A-Fa-f]{6}$/.test(x)).slice(0, MAX_HISTORY);
  } catch {
    return [];
  }
}

function saveHistory(hex) {
  const upper = hex.toUpperCase();
  const next = [upper, ...loadHistory().filter((c) => c.toUpperCase() !== upper)].slice(0, MAX_HISTORY);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors
  }
}

function renderHistory() {
  const items = loadHistory();
  historyDock.querySelectorAll('.history-swatch').forEach((el) => el.remove());
  if (items.length === 0) {
    historyDock.hidden = true;
    return;
  }
  historyLabel.textContent = t('screenTools.pickerHistoryTitle');
  for (const hex of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'history-swatch';
    btn.style.background = hex;
    btn.title = hex;
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const [r, g, b] = hexToRgb(hex);
      const formatted = formatColor(r, g, b, FORMATS[formatIdx]);
      completeCopy(formatted, hex.toUpperCase(), 'color');
    });
    historyDock.appendChild(btn);
  }
  historyDock.hidden = false;
}

function clientToPhys(cx, cy) {
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  return [
    clamp(Math.round((cx * physWidth) / vw), 0, Math.max(0, physWidth - 1)),
    clamp(Math.round((cy * physHeight) / vh), 0, Math.max(0, physHeight - 1)),
  ];
}

function physToClient(px, py) {
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  return [
    (px * vw) / Math.max(1, physWidth),
    (py * vh) / Math.max(1, physHeight),
  ];
}

function samplePixel(px, py) {
  if (!pixelData) return [0, 0, 0];
  const x = clamp(px, 0, physWidth - 1);
  const y = clamp(py, 0, physHeight - 1);
  const idx = (y * physWidth + x) * 4;
  return [pixelData[idx], pixelData[idx + 1], pixelData[idx + 2]];
}

function updateActiveFormatHighlight() {
  const active = FORMATS[formatIdx];
  for (const row of fmtRows) {
    row.classList.toggle('is-active', row.dataset.fmt === active);
  }
}

function updateHint() {
  hintPill.textContent = mode === 'ruler'
    ? t('screenTools.rulerHint')
    : t('screenTools.pickerHint');
}

function computeConstrainedEnd(x1, y1, x2, y2, constrain) {
  if (!constrain) return [x2, y2];
  if (Math.abs(x2 - x1) >= Math.abs(y2 - y1)) return [x2, y1];
  return [x1, y2];
}

function computeRuler(x1, y1, x2, y2) {
  const w = Math.abs(x2 - x1);
  const h = Math.abs(y2 - y1);
  const dist = Math.round(Math.hypot(w, h));
  const angle = w === 0 && h === 0 ? 0 : Math.round((Math.atan2(h, w) * 180) / Math.PI);
  const isStraight = w === 0 || h === 0;
  const copyText = isStraight ? `${dist} px` : `${w} \u00d7 ${h} px`;
  return { w, h, dist, angle, isStraight, copyText };
}

function drawMagnifier(px, py) {
  const half = Math.floor(MAG_GRID / 2);
  magCtx.fillStyle = '#090b10';
  magCtx.fillRect(0, 0, magCanvas.width, magCanvas.height);

  for (let dy = -half; dy <= half; dy += 1) {
    for (let dx = -half; dx <= half; dx += 1) {
      const sx = px + dx;
      const sy = py + dy;
      if (sx >= 0 && sy >= 0 && sx < physWidth && sy < physHeight) {
        const [r, g, b] = samplePixel(sx, sy);
        magCtx.fillStyle = `rgb(${r},${g},${b})`;
        magCtx.fillRect((dx + half) * MAG_ZOOM, (dy + half) * MAG_ZOOM, MAG_ZOOM, MAG_ZOOM);
      }
    }
  }

  magCtx.strokeStyle = 'rgba(255,255,255,0.12)';
  magCtx.lineWidth = 1;
  magCtx.beginPath();
  for (let i = 1; i < MAG_GRID; i += 1) {
    const pos = i * MAG_ZOOM + 0.5;
    magCtx.moveTo(pos, 0);
    magCtx.lineTo(pos, magCanvas.height);
    magCtx.moveTo(0, pos);
    magCtx.lineTo(magCanvas.width, pos);
  }
  magCtx.stroke();

  const c = half * MAG_ZOOM;
  magCtx.strokeStyle = '#ffffff';
  magCtx.lineWidth = 1.5;
  magCtx.strokeRect(c + 0.75, c + 0.75, MAG_ZOOM - 1.5, MAG_ZOOM - 1.5);
  magCtx.strokeStyle = 'rgba(0,0,0,0.65)';
  magCtx.lineWidth = 1;
  magCtx.strokeRect(c - 0.5, c - 0.5, MAG_ZOOM + 1, MAG_ZOOM + 1);
}

function renderPickerHud() {
  if (!pixelData || hoveringDock || isRulerDrag || mode === 'ruler') {
    hudEl.hidden = true;
    return;
  }
  hudEl.hidden = false;

  const [r, g, b] = samplePixel(curPx, curPy);
  const hex = rgbToHex(r, g, b);
  hudSwatch.style.background = hex;
  hudCoords.textContent = `${curPx}, ${curPy}`;
  valHex.textContent = hex;
  valRgb.textContent = formatColor(r, g, b, 'rgb');
  valHsl.textContent = formatColor(r, g, b, 'hsl');
  drawMagnifier(curPx, curPy);

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const hudW = hudEl.offsetWidth || 210;
  const hudH = hudEl.offsetHeight || 260;
  let hx = curClientX + 20;
  let hy = curClientY + 20;
  if (hx + hudW > vw - 10) hx = curClientX - hudW - 20;
  if (hy + hudH > vh - 10) hy = curClientY - hudH - 20;
  hudEl.style.left = `${clamp(hx, 8, Math.max(8, vw - hudW - 8))}px`;
  hudEl.style.top = `${clamp(hy, 8, Math.max(8, vh - hudH - 8))}px`;
}

function renderRulerOverlay() {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  overlayCtx.clearRect(0, 0, vw, vh);

  if (!isRulerDrag) {
    rulerBadge.hidden = true;
    return;
  }

  const [endPx, endPy] = computeConstrainedEnd(startPx, startPy, curPx, curPy, shiftHeld);
  const metrics = computeRuler(startPx, startPy, endPx, endPy);
  lastRulerMetrics = metrics;

  const [cx1, cy1] = physToClient(startPx, startPy);
  const [cx2, cy2] = physToClient(endPx, endPy);

  overlayCtx.fillStyle = 'rgba(6, 9, 14, 0.24)';
  overlayCtx.fillRect(0, 0, vw, vh);

  const rx = Math.min(cx1, cx2);
  const ry = Math.min(cy1, cy2);
  const rw = Math.abs(cx2 - cx1);
  const rh = Math.abs(cy2 - cy1);

  if (rw > 0 && rh > 0) {
    overlayCtx.clearRect(rx, ry, rw, rh);
    overlayCtx.strokeStyle = '#60a5fa';
    overlayCtx.lineWidth = 1.5;
    overlayCtx.strokeRect(rx + 0.5, ry + 0.5, Math.max(0, rw - 1), Math.max(0, rh - 1));
  }

  overlayCtx.save();
  overlayCtx.setLineDash([4, 4]);
  overlayCtx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
  overlayCtx.lineWidth = 1;
  overlayCtx.beginPath();
  overlayCtx.moveTo(cx1, 0);
  overlayCtx.lineTo(cx1, vh);
  overlayCtx.moveTo(0, cy1);
  overlayCtx.lineTo(vw, cy1);
  overlayCtx.stroke();
  overlayCtx.restore();

  overlayCtx.strokeStyle = '#38bdf8';
  overlayCtx.lineWidth = 2;
  overlayCtx.beginPath();
  overlayCtx.moveTo(cx1, cy1);
  overlayCtx.lineTo(cx2, cy2);
  overlayCtx.stroke();

  for (const [px, py] of [[cx1, cy1], [cx2, cy2]]) {
    overlayCtx.fillStyle = '#ffffff';
    overlayCtx.strokeStyle = '#0f172a';
    overlayCtx.lineWidth = 1.5;
    overlayCtx.beginPath();
    overlayCtx.arc(px, py, 3.5, 0, Math.PI * 2);
    overlayCtx.fill();
    overlayCtx.stroke();
  }

  rulerBadge.textContent = metrics.isStraight
    ? `${metrics.dist} px`
    : `${metrics.w} \u00d7 ${metrics.h} px  \u2197 ${metrics.dist} px \u00b7 ${metrics.angle}\u00b0`;
  rulerBadge.hidden = false;
  const bw = rulerBadge.offsetWidth || 150;
  const bh = rulerBadge.offsetHeight || 26;
  let bx = (cx1 + cx2) / 2 - bw / 2;
  let by = Math.max(cy1, cy2) + 12;
  if (by + bh > vh - 12) by = Math.max(12, Math.min(cy1, cy2) - bh - 12);
  rulerBadge.style.left = `${clamp(bx, 8, Math.max(8, vw - bw - 8))}px`;
  rulerBadge.style.top = `${by}px`;
}

function renderAll() {
  renderRulerOverlay();
  renderPickerHud();
}

function syncCanvasSize() {
  const dpr = window.devicePixelRatio || 1;
  overlayCanvas.width = Math.max(1, Math.round(window.innerWidth * dpr));
  overlayCanvas.height = Math.max(1, Math.round(window.innerHeight * dpr));
  overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  renderAll();
}

async function cancelOverlay() {
  if (submitting) return;
  submitting = true;
  try {
    await invoke('cancel_screen_overlay', { label: OVERLAY_LABEL });
  } catch {
    submitting = false;
  }
}

async function completeCopy(text, colorHex, copyMode) {
  if (submitting) return;
  submitting = true;
  try {
    if (copyMode === 'color' && colorHex) saveHistory(colorHex);
    await invoke('complete_picker_copy', {
      text,
      colorHex: colorHex || null,
      mode: copyMode,
    });
  } catch {
    submitting = false;
  }
}

function cycleFormat() {
  formatIdx = (formatIdx + 1) % FORMATS.length;
  updateActiveFormatHighlight();
  renderPickerHud();
}

historyDock.addEventListener('mouseenter', () => {
  hoveringDock = true;
  hudEl.hidden = true;
});
historyDock.addEventListener('mouseleave', () => {
  hoveringDock = false;
  renderPickerHud();
});
historyDock.addEventListener('mousedown', (ev) => ev.stopPropagation());
historyDock.addEventListener('mouseup', (ev) => ev.stopPropagation());

window.addEventListener('resize', syncCanvasSize);

window.addEventListener('contextmenu', (ev) => {
  ev.preventDefault();
  cycleFormat();
});

window.addEventListener('keydown', (ev) => {
  if (ev.key === 'Shift') {
    shiftHeld = true;
    if (isRulerDrag) renderRulerOverlay();
    return;
  }
  if (ev.key === 'Escape') {
    ev.preventDefault();
    cancelOverlay();
  } else if (ev.key === 'Tab') {
    ev.preventDefault();
    cycleFormat();
  } else if (ev.code === 'KeyR') {
    ev.preventDefault();
    mode = mode === 'ruler' ? 'picker' : 'ruler';
    updateHint();
    renderAll();
  } else if (ev.key === 'Enter' && isRulerDrag && lastRulerMetrics) {
    ev.preventDefault();
    completeCopy(lastRulerMetrics.copyText, null, 'ruler');
  }
});

window.addEventListener('keyup', (ev) => {
  if (ev.key === 'Shift') {
    shiftHeld = false;
    if (isRulerDrag) renderRulerOverlay();
  }
});

window.addEventListener('mousedown', (ev) => {
  if (ev.button !== 0 || submitting || hoveringDock) return;
  pointerDown = true;
  isRulerDrag = false;
  startClientX = ev.clientX;
  startClientY = ev.clientY;
  curClientX = ev.clientX;
  curClientY = ev.clientY;
  [startPx, startPy] = clientToPhys(ev.clientX, ev.clientY);
  curPx = startPx;
  curPy = startPy;
});

window.addEventListener('mousemove', (ev) => {
  curClientX = ev.clientX;
  curClientY = ev.clientY;
  [curPx, curPy] = clientToPhys(ev.clientX, ev.clientY);

  if (pointerDown && !isRulerDrag) {
    const moved = Math.hypot(curClientX - startClientX, curClientY - startClientY);
    if (moved >= DRAG_THRESHOLD_PX) {
      isRulerDrag = true;
    }
  }
  renderAll();
});

window.addEventListener('mouseup', (ev) => {
  if (!pointerDown || ev.button !== 0 || submitting) return;
  pointerDown = false;
  curClientX = ev.clientX;
  curClientY = ev.clientY;
  [curPx, curPy] = clientToPhys(ev.clientX, ev.clientY);

  if (isRulerDrag) {
    const [endPx, endPy] = computeConstrainedEnd(startPx, startPy, curPx, curPy, shiftHeld);
    const metrics = computeRuler(startPx, startPy, endPx, endPy);
    completeCopy(metrics.copyText, null, 'ruler');
    return;
  }

  if (mode === 'picker') {
    const [r, g, b] = samplePixel(curPx, curPy);
    const hex = rgbToHex(r, g, b);
    const formatted = formatColor(r, g, b, FORMATS[formatIdx]);
    completeCopy(formatted, hex, 'color');
  }
});

async function boot() {
  try {
    await initI18n();
  } catch {
    // Fallback dictionary
  }
  hudHints.textContent = t('screenTools.pickerHints');
  updateActiveFormatHighlight();
  renderHistory();

  try {
    const [meta, rawBmp] = await Promise.all([
      invoke('get_overlay_capture_meta'),
      invoke('get_overlay_capture_bmp'),
    ]);
    physWidth = meta.physicalWidth;
    physHeight = meta.physicalHeight;
    mode = meta.initialMode === 'ruler' ? 'ruler' : 'picker';
    updateHint();

    screenCanvas.width = physWidth;
    screenCanvas.height = physHeight;
    const blob = new Blob([toArrayBuffer(rawBmp)], { type: 'image/bmp' });
    const bitmap = await createImageBitmap(blob);
    screenCtx.drawImage(bitmap, 0, 0, physWidth, physHeight);
    bitmap.close?.();
    pixelData = screenCtx.getImageData(0, 0, physWidth, physHeight).data;
  } catch {
    await cancelOverlay();
    return;
  }

  syncCanvasSize();
}

boot();
