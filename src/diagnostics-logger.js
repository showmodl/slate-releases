const MAX_ERRORS = 50;
const MAX_MSG_LEN = 220;
const MAX_STACK_LEN = 260;
const THROTTLE_WINDOW_MS = 60_000;
const THROTTLE_MAX_EVENTS = 10;

const bootStart =
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

let initialized = false;
let startupMs = null;
let currentWindowLabel = 'main';
const errorBuffer = [];
const forwardTimestamps = [];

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

function sanitizeStack(err) {
  const raw = err && typeof err.stack === 'string' ? err.stack : '';
  if (!raw) return null;
  const top = raw
    .split(/\r?\n/)
    .slice(0, 3)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' | ');
  return top ? top.slice(0, MAX_STACK_LEN) : null;
}

function canForwardNow() {
  const now = Date.now();
  while (forwardTimestamps.length > 0 && now - forwardTimestamps[0] >= THROTTLE_WINDOW_MS) {
    forwardTimestamps.shift();
  }
  if (forwardTimestamps.length >= THROTTLE_MAX_EVENTS) return false;
  forwardTimestamps.push(now);
  return true;
}

function forwardErrorToRust(source, message, stack) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (typeof invoke !== 'function') return;
  if (!canForwardNow()) return;
  invoke('diagnostics_log_frontend_error', {
    windowLabel: currentWindowLabel,
    source: String(source || 'app').slice(0, 60),
    message: String(message || 'Unknown error').slice(0, MAX_MSG_LEN),
    stack: stack ? String(stack).slice(0, MAX_STACK_LEN) : null,
  }).catch(() => {});
}

export function logDiagnosticError(source, err, { forward = true } = {}) {
  const message = sanitizeMessage(err);
  const stack = sanitizeStack(err);
  const entry = {
    ts: formatNowTime(),
    source: String(source || 'app').slice(0, 40),
    message,
  };
  errorBuffer.push(entry);
  if (errorBuffer.length > MAX_ERRORS) {
    errorBuffer.splice(0, errorBuffer.length - MAX_ERRORS);
  }
  if (forward) {
    forwardErrorToRust(entry.source, message, stack);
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

export function initDiagnosticsLogger({ windowLabel = 'main' } = {}) {
  if (typeof window === 'undefined') return;
  if (windowLabel) currentWindowLabel = String(windowLabel).slice(0, 32);
  if (initialized) return;
  initialized = true;

  window.addEventListener('error', (event) => {
    const src = event?.filename ? String(event.filename).split(/[/\\]/).pop() : 'window';
    const err = event?.error || event?.message || 'Script error';
    logDiagnosticError(src, err, { forward: true });
  });

  window.addEventListener('unhandledrejection', (event) => {
    logDiagnosticError('promise', event?.reason || 'Unhandled rejection', { forward: true });
  });
}
