const MAX_ERRORS = 50;
const MAX_MSG_LEN = 220;

const bootStart =
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

let initialized = false;
let startupMs = null;
const errorBuffer = [];

function pad2(n) {
  return String(Math.floor(Math.abs(n))).padStart(2, '0');
}

function formatNowTime() {
  const d = new Date();
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function sanitizeMessage(err) {
  let raw = '';
  if (typeof err === 'string') {
    raw = err;
  } else if (err && typeof err.message === 'string') {
    raw = err.message;
  } else if (err != null) {
    try {
      raw = String(err);
    } catch {
      raw = 'Unknown error';
    }
  }
  const singleLine = raw.replace(/\s+/g, ' ').trim();
  return singleLine.slice(0, MAX_MSG_LEN) || 'Unknown error';
}

export function logDiagnosticError(source, err) {
  const entry = {
    ts: formatNowTime(),
    source: String(source || 'app').slice(0, 40),
    message: sanitizeMessage(err),
  };
  errorBuffer.push(entry);
  if (errorBuffer.length > MAX_ERRORS) {
    errorBuffer.splice(0, errorBuffer.length - MAX_ERRORS);
  }
}

export function getDiagnosticErrors() {
  return errorBuffer.slice().reverse();
}

export function clearDiagnosticErrors() {
  errorBuffer.length = 0;
}

export function markStartupReady() {
  if (startupMs !== null) return startupMs;
  const now =
    typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  startupMs = Math.max(1, Math.round(now - bootStart));
  return startupMs;
}

export function getStartupMs() {
  return startupMs;
}

export function getWebView2Version() {
  if (typeof navigator === 'undefined') return '—';
  const ua = String(navigator.userAgent || '');
  const m = ua.match(/Edg\/(\d[\d.]*)/);
  return m && m[1] ? m[1] : '—';
}

export function initDiagnosticsLogger() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  window.addEventListener('error', (event) => {
    const src = event?.filename ? String(event.filename).split('/').pop() : 'window';
    const msg = event?.error?.message || event?.message || 'Script error';
    logDiagnosticError(src, msg);
  });

  window.addEventListener('unhandledrejection', (event) => {
    logDiagnosticError('promise', event?.reason || 'Unhandled rejection');
  });
}
