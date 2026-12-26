import { initI18n, t } from './i18n.js';

const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);
const OVERLAY_LABEL = 'pin-overlay';
const MIN_SELECTION_PX = 16;

const bgCanvas = document.getElementById('bg-canvas');
const uiCanvas = document.getElementById('ui-canvas');
const hintPill = document.getElementById('hint-pill');
const sizeBadge = document.getElementById('size-badge');

const bgCtx = bgCanvas.getContext('2d');
const uiCtx = uiCanvas.getContext('2d');

let physWidth = 0;
let physHeight = 0;
let dragging = false;
let startX = 0;
let startY = 0;
let curX = 0;
let curY = 0;
let submitting = false;

function toArrayBuffer(res) {
  if (res instanceof ArrayBuffer) return res;
  if (ArrayBuffer.isView(res)) return res.buffer.slice(res.byteOffset, res.byteOffset + res.byteLength);
  if (Array.isArray(res)) return new Uint8Array(res).buffer;
  throw new Error('Unexpected binary response');
}

function getSelectionRect() {
  const x = Math.min(startX, curX);
  const y = Math.min(startY, curY);
  const w = Math.abs(curX - startX);
  const h = Math.abs(curY - startY);
  return { x, y, w, h };
}

function toPhysicalRect(cssRect) {
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  const sx = physWidth / vw;
  const sy = physHeight / vh;
  return {
    x: Math.round(cssRect.x * sx),
    y: Math.round(cssRect.y * sy),
    w: Math.round(cssRect.w * sx),
    h: Math.round(cssRect.h * sy),
  };
}

function drawUi() {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  uiCtx.clearRect(0, 0, vw, vh);
  uiCtx.fillStyle = 'rgba(6, 9, 14, 0.28)';
  uiCtx.fillRect(0, 0, vw, vh);

  if (!dragging) {
    sizeBadge.hidden = true;
    return;
  }

  const r = getSelectionRect();
  if (r.w > 0 && r.h > 0) {
    uiCtx.clearRect(r.x, r.y, r.w, r.h);
    uiCtx.strokeStyle = '#60a5fa';
    uiCtx.lineWidth = 1.5;
    uiCtx.strokeRect(r.x + 0.5, r.y + 0.5, Math.max(0, r.w - 1), Math.max(0, r.h - 1));

    const phys = toPhysicalRect(r);
    sizeBadge.textContent = `${phys.w} \u00d7 ${phys.h} px`;
    sizeBadge.hidden = false;
    const badgeW = sizeBadge.offsetWidth || 86;
    const badgeH = sizeBadge.offsetHeight || 24;
    let bx = r.x + r.w - badgeW;
    let by = r.y + r.h + 8;
    if (bx < 8) bx = r.x;
    if (by + badgeH > vh - 8) by = Math.max(8, r.y - badgeH - 8);
    sizeBadge.style.left = `${bx}px`;
    sizeBadge.style.top = `${by}px`;
  } else {
    sizeBadge.hidden = true;
  }
}

function syncCanvasSize() {
  const dpr = window.devicePixelRatio || 1;
  uiCanvas.width = Math.max(1, Math.round(window.innerWidth * dpr));
  uiCanvas.height = Math.max(1, Math.round(window.innerHeight * dpr));
  uiCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawUi();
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

async function boot() {
  try {
    await initI18n();
  } catch {
    // Fallback to default dictionary
  }
  hintPill.textContent = t('screenTools.pinOverlayHint');

  try {
    const [meta, rawBmp] = await Promise.all([
      invoke('get_overlay_capture_meta'),
      invoke('get_overlay_capture_bmp'),
    ]);
    physWidth = meta.physicalWidth;
    physHeight = meta.physicalHeight;
    bgCanvas.width = physWidth;
    bgCanvas.height = physHeight;
    const blob = new Blob([toArrayBuffer(rawBmp)], { type: 'image/bmp' });
    const bitmap = await createImageBitmap(blob);
    bgCtx.drawImage(bitmap, 0, 0, physWidth, physHeight);
    bitmap.close?.();
  } catch {
    await cancelOverlay();
    return;
  }

  syncCanvasSize();
}

window.addEventListener('resize', syncCanvasSize);

window.addEventListener('contextmenu', (ev) => {
  ev.preventDefault();
  cancelOverlay();
});

window.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    ev.preventDefault();
    cancelOverlay();
  }
});

window.addEventListener('mousedown', (ev) => {
  if (ev.button !== 0 || submitting) return;
  dragging = true;
  startX = ev.clientX;
  startY = ev.clientY;
  curX = ev.clientX;
  curY = ev.clientY;
  drawUi();
});

window.addEventListener('mousemove', (ev) => {
  if (!dragging) return;
  curX = ev.clientX;
  curY = ev.clientY;
  drawUi();
});

window.addEventListener('mouseup', async (ev) => {
  if (!dragging || ev.button !== 0 || submitting) return;
  curX = ev.clientX;
  curY = ev.clientY;
  dragging = false;
  const r = getSelectionRect();
  const phys = toPhysicalRect(r);
  if (phys.w < MIN_SELECTION_PX || phys.h < MIN_SELECTION_PX) {
    drawUi();
    return;
  }

  submitting = true;
  try {
    await invoke('create_screen_pin', {
      x: phys.x,
      y: phys.y,
      width: phys.w,
      height: phys.h,
    });
  } catch {
    submitting = false;
    drawUi();
  }
});

boot();
