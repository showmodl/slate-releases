import { initI18n, t } from './i18n.js';

const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);
const params = new URLSearchParams(window.location.search);
const pinId = params.get('id') || '';

const pinRoot = document.getElementById('pin-root');
const pinImg = document.getElementById('pin-img');
const toolbar = document.getElementById('pin-toolbar');
const badge = document.getElementById('pin-badge');
const btnCopy = document.getElementById('btn-copy');
const btnToImageStudio = document.getElementById('btn-to-image-studio');
const btnToDropStudio = document.getElementById('btn-to-drop-studio');
const btnReset = document.getElementById('btn-reset');
const btnOpacity = document.getElementById('btn-opacity');
const btnClose = document.getElementById('btn-close');

let objectUrl = '';
let currentScale = 1.0;
let currentOpacity = 1.0;
let badgeTimer = null;
let lastDownTs = 0;
let lastDownX = 0;
let lastDownY = 0;
let resizeBusy = false;
let pendingScale = null;
let bridgeBusy = false;

function toArrayBuffer(res) {
  if (res instanceof ArrayBuffer) return res;
  if (ArrayBuffer.isView(res)) return res.buffer.slice(res.byteOffset, res.byteOffset + res.byteLength);
  if (Array.isArray(res)) return new Uint8Array(res).buffer;
  throw new Error('Unexpected binary response');
}

function flashBadge(text) {
  badge.textContent = text;
  badge.classList.add('is-visible');
  if (badgeTimer) clearTimeout(badgeTimer);
  badgeTimer = setTimeout(() => {
    badge.classList.remove('is-visible');
    badgeTimer = null;
  }, 800);
}

function closePin() {
  if (!pinId) return;
  invoke('close_pin_window', { pinId }).catch(() => {});
}

function copyPin() {
  if (!pinId) return;
  invoke('copy_pin_to_clipboard', { pinId }).catch(() => {});
}

async function sendPinToModule(target) {
  if (!pinId || bridgeBusy) return;
  bridgeBusy = true;
  try {
    await invoke('send_pin_to_module', { pinId, target });
    flashBadge(t('bridge.pinSentBadge'));
  } catch {
    // Ignore transient export error
  } finally {
    bridgeBusy = false;
  }
}

function setOpacity(next) {
  currentOpacity = Math.max(0.25, Math.min(1.0, Math.round(next * 100) / 100));
  pinRoot.style.opacity = String(currentOpacity);
  flashBadge(`${Math.round(currentOpacity * 100)}%`);
}

async function applyScale(nextScale) {
  const clamped = Math.max(0.4, Math.min(3.0, Math.round(nextScale * 100) / 100));
  if (resizeBusy) {
    pendingScale = clamped;
    return;
  }
  resizeBusy = true;
  try {
    const res = await invoke('resize_pin_window', { pinId, scale: clamped });
    if (res && typeof res.scale === 'number') {
      currentScale = res.scale;
    } else {
      currentScale = clamped;
    }
    flashBadge(`${Math.round(currentScale * 100)}%`);
  } catch {
    // Ignore transient resize errors
  } finally {
    resizeBusy = false;
    if (pendingScale !== null) {
      const queued = pendingScale;
      pendingScale = null;
      if (Math.abs(queued - currentScale) > 0.005) {
        applyScale(queued);
      }
    }
  }
}

toolbar.addEventListener('mousedown', (ev) => ev.stopPropagation());
toolbar.addEventListener('dblclick', (ev) => ev.stopPropagation());

btnCopy.addEventListener('click', (ev) => {
  ev.stopPropagation();
  copyPin();
});
btnToImageStudio?.addEventListener('click', (ev) => {
  ev.stopPropagation();
  sendPinToModule('image-converter');
});
btnToDropStudio?.addEventListener('click', (ev) => {
  ev.stopPropagation();
  sendPinToModule('drop-studio');
});
btnReset.addEventListener('click', (ev) => {
  ev.stopPropagation();
  applyScale(1.0);
});
btnOpacity.addEventListener('click', (ev) => {
  ev.stopPropagation();
  setOpacity(currentOpacity > 0.75 ? 0.5 : 1.0);
});
btnClose.addEventListener('click', (ev) => {
  ev.stopPropagation();
  closePin();
});

pinRoot.addEventListener('mousedown', (ev) => {
  if (ev.button !== 0) return;
  const now = performance.now();
  const moved = Math.hypot(ev.clientX - lastDownX, ev.clientY - lastDownY);
  if (now - lastDownTs < 280 && moved < 5) {
    lastDownTs = 0;
    closePin();
    return;
  }
  lastDownTs = now;
  lastDownX = ev.clientX;
  lastDownY = ev.clientY;
  try {
    window.__TAURI__?.window?.getCurrentWindow?.()?.startDragging?.();
  } catch {
    // Ignore if unavailable
  }
});

window.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  const dir = ev.deltaY < 0 ? 1 : -1;
  if (ev.ctrlKey || ev.altKey) {
    setOpacity(currentOpacity + dir * 0.05);
  } else {
    applyScale(currentScale + dir * 0.1);
  }
}, { passive: false });

window.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    ev.preventDefault();
    closePin();
  } else if ((ev.ctrlKey || ev.metaKey) && ev.code === 'KeyC') {
    ev.preventDefault();
    copyPin();
  }
});

window.addEventListener('beforeunload', () => {
  if (objectUrl) {
    URL.revokeObjectURL(objectUrl);
    objectUrl = '';
  }
});

async function boot() {
  try {
    await initI18n();
  } catch {
    // Fallback dictionary
  }
  btnCopy.title = t('screenTools.pinCopy');
  if (btnToImageStudio) {
    btnToImageStudio.title = t('screenTools.pinOpenImageStudio');
    btnToImageStudio.setAttribute('aria-label', t('screenTools.pinOpenImageStudio'));
  }
  if (btnToDropStudio) {
    btnToDropStudio.title = t('screenTools.pinSendDropStudio');
    btnToDropStudio.setAttribute('aria-label', t('screenTools.pinSendDropStudio'));
  }
  btnReset.title = t('screenTools.pinResetZoom');
  btnOpacity.title = t('screenTools.pinToggleOpacity');
  btnClose.title = t('screenTools.pinClose');

  if (!pinId) return;
  try {
    const [meta, rawBmp] = await Promise.all([
      invoke('get_pin_meta', { pinId }),
      invoke('get_pin_image_bmp', { pinId }),
    ]);
    if (meta && typeof meta.scale === 'number') {
      currentScale = meta.scale;
    }
    const blob = new Blob([toArrayBuffer(rawBmp)], { type: 'image/bmp' });
    objectUrl = URL.createObjectURL(blob);
    pinImg.src = objectUrl;
  } catch {
    closePin();
  }
}

boot();
