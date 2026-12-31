import { logDiagnosticError } from './diagnostics-logger.js';

const SYNC_TS_KEY = 'slate__sync_ts';
const DEBOUNCE_MS = 800;

const EXCLUDED_KEYS = new Set([
  SYNC_TS_KEY,
  'slate_habit_reminders_sent',
]);

let installed = false;
let suppressSync = false;
let debounceTimerId = null;
let flushInFlight = false;
let pendingFlush = false;
let lastMeta = {
  ready: false,
  dataDir: '',
  isCustomDir: false,
  fileSizeBytes: 0,
  backupCount: 0,
  lastBackupDate: null,
  updatedAtMs: 0,
  recoveredFromBackup: false,
  hadExistingDataFile: false,
};

function invokeTauri(cmd, args) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (typeof invoke !== 'function') return Promise.resolve(null);
  return invoke(cmd, args);
}

export function isSyncedSlateKey(key) {
  if (typeof key !== 'string' || !key.startsWith('slate_')) return false;
  return !EXCLUDED_KEYS.has(key);
}

export function collectSyncedStorage() {
  const out = {};
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (!isSyncedSlateKey(key)) continue;
      const val = window.localStorage.getItem(key);
      if (val !== null) out[key] = val;
    }
  } catch (err) {
    logDiagnosticError('storage-sync', err);
    console.error('[storage-sync] collect failed:', err);
  }
  return out;
}

export function applyHydratedEntries(entries, updatedAtMs = 0) {
  suppressSync = true;
  try {
    const safeEntries = entries && typeof entries === 'object' ? entries : {};
    const toRemove = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (isSyncedSlateKey(key) && !(key in safeEntries)) {
        toRemove.push(key);
      }
    }
    for (const key of toRemove) {
      window.localStorage.removeItem(key);
    }
    for (const [key, val] of Object.entries(safeEntries)) {
      if (isSyncedSlateKey(key) && typeof val === 'string') {
        window.localStorage.setItem(key, val);
      }
    }
    if (updatedAtMs > 0) {
      window.localStorage.setItem(SYNC_TS_KEY, String(updatedAtMs));
    }
  } catch (err) {
    logDiagnosticError('storage-sync', err);
    console.error('[storage-sync] hydrate failed:', err);
  } finally {
    suppressSync = false;
  }
}

export async function flushStorageSync() {
  if (debounceTimerId !== null) {
    clearTimeout(debounceTimerId);
    debounceTimerId = null;
  }
  if (flushInFlight) {
    pendingFlush = true;
    return null;
  }
  if (typeof window.__TAURI__?.core?.invoke !== 'function') return null;

  flushInFlight = true;
  const nowMs = Date.now();
  const entries = collectSyncedStorage();
  try {
    const stats = await invokeTauri('storage_save', {
      entries,
      updatedAtMs: nowMs,
    });
    if (stats && typeof stats === 'object') {
      lastMeta.fileSizeBytes = Number(stats.file_size_bytes) || 0;
      lastMeta.backupCount = Number(stats.backup_count) || 0;
      lastMeta.lastBackupDate = stats.last_backup_date || null;
      lastMeta.updatedAtMs = Number(stats.updated_at_ms) || nowMs;
      suppressSync = true;
      try {
        window.localStorage.setItem(SYNC_TS_KEY, String(lastMeta.updatedAtMs));
      } finally {
        suppressSync = false;
      }
    }
    return stats;
  } catch (err) {
    logDiagnosticError('storage-sync', err);
    console.error('[storage-sync] save failed:', err);
    return null;
  } finally {
    flushInFlight = false;
    if (pendingFlush) {
      pendingFlush = false;
      await flushStorageSync();
    }
  }
}

function scheduleSave() {
  if (suppressSync) return;
  if (debounceTimerId !== null) {
    clearTimeout(debounceTimerId);
  }
  debounceTimerId = setTimeout(() => {
    debounceTimerId = null;
    flushStorageSync();
  }, DEBOUNCE_MS);
}

function emitModuleDataChanged(key) {
  let mod = null;
  if (key === 'slate_schedule_v1') mod = 'schedule';
  else if (key === 'slate_habits_v1') mod = 'habits';
  else if (key === 'slate_links_v1') mod = 'links';
  else if (key === 'slate_apps_v1') mod = 'apps';
  else if (key === 'slate_disabled_modules') mod = 'modules';
  else if (key.startsWith('slate_workspace_')) mod = 'workspace';
  if (!mod) return;
  window.dispatchEvent(new CustomEvent('slate:module-data-changed', { detail: { module: mod, key } }));
}

function installStorageHooks() {
  if (installed) return;
  installed = true;

  const origSetItem = Storage.prototype.setItem;
  const origRemoveItem = Storage.prototype.removeItem;
  const origClear = Storage.prototype.clear;

  Storage.prototype.setItem = function setItemPatched(key, value) {
    origSetItem.call(this, key, value);
    if (this === window.localStorage && !suppressSync && isSyncedSlateKey(String(key))) {
      emitModuleDataChanged(String(key));
      scheduleSave();
    }
  };

  Storage.prototype.removeItem = function removeItemPatched(key) {
    origRemoveItem.call(this, key);
    if (this === window.localStorage && !suppressSync && isSyncedSlateKey(String(key))) {
      emitModuleDataChanged(String(key));
      scheduleSave();
    }
  };

  Storage.prototype.clear = function clearPatched() {
    origClear.call(this);
    if (this === window.localStorage && !suppressSync) {
      scheduleSave();
    }
  };

  window.__slateFlushStorage = flushStorageSync;

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && debounceTimerId !== null) {
      flushStorageSync();
    }
  });
  window.addEventListener('pagehide', () => {
    if (debounceTimerId !== null) flushStorageSync();
  });
  window.addEventListener('beforeunload', () => {
    if (debounceTimerId !== null) flushStorageSync();
  });

  window.__TAURI__?.event?.listen?.('slate:before-suspend', async (ev) => {
    const token = Number(ev?.payload?.token) || 0;
    try {
      await flushStorageSync();
    } finally {
      if (token > 0) {
        invokeTauri('confirm_before_suspend_flushed', { token }).catch(() => {});
      }
    }
  });
}

export function hasPendingStorageSync() {
  return debounceTimerId !== null || flushInFlight || pendingFlush;
}

export function getStorageSyncMeta() {
  return { ...lastMeta };
}

export async function initStorageSync() {
  installStorageHooks();
  if (typeof window.__TAURI__?.core?.invoke !== 'function') {
    return { ...lastMeta };
  }

  try {
    const res = await invokeTauri('storage_load');
    if (res && typeof res === 'object') {
      const entries = res.entries && typeof res.entries === 'object' ? res.entries : {};
      const entryCount = Object.keys(entries).length;

      lastMeta = {
        ready: true,
        dataDir: String(res.data_dir || ''),
        isCustomDir: Boolean(res.is_custom_dir),
        fileSizeBytes: Number(res.file_size_bytes) || 0,
        backupCount: Number(res.backup_count) || 0,
        lastBackupDate: res.last_backup_date || null,
        updatedAtMs: Number(res.updated_at_ms) || 0,
        recoveredFromBackup: Boolean(res.recovered_from_backup),
        hadExistingDataFile: Boolean(res.exists),
      };

      if (res.exists && entryCount > 0) {
        applyHydratedEntries(entries, lastMeta.updatedAtMs);
      } else {
        // Seamless auto-migration on first boot after upgrading to v2.4.
        const current = collectSyncedStorage();
        const stats = await invokeTauri('storage_save', {
          entries: current,
          updatedAtMs: Date.now(),
        });
        if (stats && typeof stats === 'object') {
          lastMeta.fileSizeBytes = Number(stats.file_size_bytes) || 0;
          lastMeta.backupCount = Number(stats.backup_count) || 0;
          lastMeta.lastBackupDate = stats.last_backup_date || null;
          lastMeta.updatedAtMs = Number(stats.updated_at_ms) || 0;
        }
      }
    }
  } catch (err) {
    logDiagnosticError('storage-sync', err);
    console.error('[storage-sync] init failed:', err);
  }

  return { ...lastMeta };
}
