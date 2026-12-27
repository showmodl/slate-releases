import { t } from './i18n.js';
import { createChromeIconSvg } from './ui-icons.js';
import {
  getDiagnosticErrors,
  clearDiagnosticErrors,
  getStartupMs,
  getWebView2Version,
} from './diagnostics-logger.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1024 * 1024) return t('storage.unitMb', { value: (n / (1024 * 1024)).toFixed(1) });
  if (n >= 1024) return t('storage.unitKb', { value: Math.max(1, Math.round(n / 1024)) });
  return t('storage.unitBytes', { value: Math.round(n) });
}

function formatHotkeyLabel(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return '—';
  return clean
    .split('+')
    .map((p) => {
      const part = p.trim();
      return part === 'Control' ? 'Ctrl' : part;
    })
    .filter(Boolean)
    .join(' + ');
}

function hotkeyActionName(id) {
  const map = {
    toggleMain: 'settings.hotkeyToggleMain',
    toggleIsland: 'settings.hotkeyToggleIsland',
    quickCapture: 'settings.hotkeyQuickCapture',
    toggleMicMute: 'settings.hotkeyMicMute',
    toggleAiPanel: 'settings.hotkeyToggleAiPanel',
    screenOcr: 'settings.hotkeyScreenOcr',
    screenPin: 'settings.hotkeyScreenPin',
    colorPicker: 'settings.hotkeyColorPicker',
  };
  return map[id] ? t(map[id]) : id;
}

export function mountDiagnosticsSection({
  invoke,
  getActiveShellLabel,
  getModulesCounts,
  getLoadedLazyStats,
}) {
  const sectionEl = el('div', 'slate-modal-section slate-diag-sec settings-card');
  const titleEl = el('div', 'slate-section-label');

  const gridRow = el('div', 'settings-row is-stacked');
  gridRow.dataset.settingsItem = '1';
  gridRow.dataset.searchTags = 'diagnostics webview2 startup database version shell modules';
  const gridEl = el('div', 'slate-diag-grid');
  gridRow.appendChild(gridEl);

  const hkRowWrap = el('div', 'settings-row is-stacked');
  hkRowWrap.dataset.settingsItem = '1';
  hkRowWrap.dataset.searchTags = 'hotkeys shortcuts status diagnostics';
  const hkHeading = el('div', 'slate-diag-subhead');
  const hkList = el('div', 'slate-diag-hk-list');
  hkRowWrap.append(hkHeading, hkList);

  const logRowWrap = el('div', 'settings-row is-stacked');
  logRowWrap.dataset.settingsItem = '1';
  logRowWrap.dataset.searchTags = 'errors log crash report diagnostics';
  const logToggle = el('button', 'slate-storage-toggle');
  logToggle.type = 'button';
  const logToggleLbl = el('span');
  logToggle.append(createChromeIconSvg('chevron-right', 12), logToggleLbl);
  const logBox = el('div', 'slate-diag-log-box');
  logBox.hidden = true;
  logRowWrap.append(logToggle, logBox);

  const actionsRowWrap = el('div', 'settings-row');
  actionsRowWrap.dataset.settingsItem = '1';
  actionsRowWrap.dataset.searchTags = 'copy report refresh clear diagnostics';
  const actionsRow = el('div', 'slate-row slate-diag-actions');
  const refreshBtn = el('button', 'slate-btn slate-btn-sm');
  refreshBtn.type = 'button';
  const copyBtn = el('button', 'slate-btn slate-btn-sm');
  copyBtn.type = 'button';
  const clearBtn = el('button', 'slate-btn slate-btn-sm');
  clearBtn.type = 'button';
  actionsRow.append(refreshBtn, copyBtn, clearBtn);
  actionsRowWrap.appendChild(actionsRow);

  sectionEl.append(titleEl, gridRow, hkRowWrap, logRowWrap, actionsRowWrap);

  let lastInfo = null;
  let logExpanded = false;
  let copyTimer = null;
  let copyDone = false;

  const makeKv = (k, v) => {
    const cell = el('div', 'slate-diag-kv');
    cell.append(el('span', 'slate-diag-k', k), el('span', 'slate-diag-v', v));
    return cell;
  };

  const renderGrid = () => {
    const startup = getStartupMs();
    const wv2 = getWebView2Version();
    const shell = typeof getActiveShellLabel === 'function' ? getActiveShellLabel() : '—';
    const mods = typeof getModulesCounts === 'function' ? getModulesCounts() : { active: 0, total: 0 };
    const lazy = typeof getLoadedLazyStats === 'function' ? getLoadedLazyStats() : { loaded: [], total: 6 };

    const verStr = lastInfo
      ? `v${lastInfo.appVersion} (${lastInfo.os}/${lastInfo.arch})`
      : '—';
    const dbStr = lastInfo?.storage
      ? `${formatBytes(lastInfo.storage.file_size_bytes)} · ${lastInfo.storage.backup_count} ${t('diagnostics.backupsShort')} · ${
          lastInfo.storage.is_custom_dir ? t('storage.badgeSync') : t('storage.badgeDefault')
        }`
      : '—';
    const modsStr = `${mods.active}/${mods.total} · ${t('diagnostics.lazyShort', {
      loaded: lazy.loaded.length,
      total: lazy.total,
    })}`;

    gridEl.replaceChildren(
      makeKv(t('diagnostics.keyVersion'), verStr),
      makeKv(t('diagnostics.keyWebView'), wv2),
      makeKv(t('diagnostics.keyStartup'), startup != null ? `${startup} ms` : '—'),
      makeKv(t('diagnostics.keyDatabase'), dbStr),
      makeKv(t('diagnostics.keyShell'), shell),
      makeKv(t('diagnostics.keyModules'), modsStr),
    );
  };

  const renderHotkeys = () => {
    const list = Array.isArray(lastInfo?.hotkeys) ? lastInfo.hotkeys : [];
    if (list.length === 0) {
      hkList.replaceChildren(el('div', 'slate-storage-empty', t('diagnostics.noHotkeys')));
      return;
    }
    hkList.replaceChildren(
      ...list.map((hk) => {
        const row = el('div', 'slate-diag-hk-row');
        const name = el('span', 'slate-diag-hk-name', hotkeyActionName(hk.id));
        const sc = el('span', 'slate-diag-hk-sc', formatHotkeyLabel(hk.shortcut));
        const stateCls =
          hk.status === 'ok'
            ? 'is-ok'
            : hk.status === 'error'
              ? 'is-err'
              : 'is-off';
        const stateLbl =
          hk.status === 'ok'
            ? t('diagnostics.hkOk')
            : hk.status === 'error'
              ? t('diagnostics.hkError')
              : t('diagnostics.hkDisabled');
        const statusEl = el('span', `slate-diag-status ${stateCls}`);
        statusEl.append(el('span', 'slate-diag-dot'), el('span', '', stateLbl));
        row.append(name, sc, statusEl);
        return row;
      }),
    );
  };

  const renderLog = () => {
    const errs = getDiagnosticErrors();
    logToggleLbl.textContent = t('diagnostics.errorsToggle', { count: errs.length });
    logToggle.classList.toggle('is-open', logExpanded);
    logBox.hidden = !logExpanded;
    clearBtn.hidden = errs.length === 0;

    if (!logExpanded) return;
    if (errs.length === 0) {
      logBox.replaceChildren(el('div', 'slate-storage-empty', t('diagnostics.errorsEmpty')));
      return;
    }
    logBox.replaceChildren(
      ...errs.map((entry) =>
        el('div', 'slate-diag-log-line', `[${entry.ts}] ${entry.source}: ${entry.message}`),
      ),
    );
  };

  const buildReportText = () => {
    const startup = getStartupMs();
    const wv2 = getWebView2Version();
    const shell = typeof getActiveShellLabel === 'function' ? getActiveShellLabel() : '—';
    const mods = typeof getModulesCounts === 'function' ? getModulesCounts() : { active: 0, total: 0 };
    const lazy = typeof getLoadedLazyStats === 'function' ? getLoadedLazyStats() : { loaded: [], total: 6 };
    const errs = getDiagnosticErrors();

    const lines = [
      'Slate Diagnostics Report',
      `Version: ${lastInfo ? `${lastInfo.appVersion} (${lastInfo.os}/${lastInfo.arch})` : 'unknown'}`,
      `WebView2: ${wv2}`,
      `Startup: ${startup != null ? `${startup} ms` : 'n/a'}`,
      `Uptime: ${lastInfo ? `${lastInfo.uptimeSecs} s` : 'n/a'}`,
      `Shell: ${shell}`,
      `Modules: ${mods.active}/${mods.total} (lazy loaded: ${lazy.loaded.length}/${lazy.total} [${lazy.loaded.join(', ')}])`,
      `Storage: ${
        lastInfo?.storage
          ? `${lastInfo.storage.is_custom_dir ? 'sync' : 'default'}, ${lastInfo.storage.file_size_bytes} B, backups=${lastInfo.storage.backup_count}, last=${lastInfo.storage.last_backup_date || 'none'}`
          : 'n/a'
      }`,
      '',
      'Hotkeys:',
      ...(Array.isArray(lastInfo?.hotkeys) && lastInfo.hotkeys.length > 0
        ? lastInfo.hotkeys.map((h) => `  - ${h.id}: ${h.shortcut || '(disabled)'} [${h.status}${h.error ? `:${h.error}` : ''}]`)
        : ['  (none)']),
      '',
      `Session errors (${errs.length}):`,
      ...(errs.length > 0
        ? errs.map((e) => `  [${e.ts}] ${e.source}: ${e.message}`)
        : ['  (none)']),
    ];
    return lines.join('\n');
  };

  const refreshTexts = () => {
    titleEl.textContent = t('diagnostics.sectionTitle');
    hkHeading.textContent = t('diagnostics.hotkeysHeading');
    refreshBtn.textContent = t('diagnostics.refreshBtn');
    copyBtn.replaceChildren();
    if (copyDone) {
      copyBtn.append(createChromeIconSvg('check', 12), document.createTextNode(` ${t('common.copied')}`));
    } else {
      copyBtn.textContent = t('diagnostics.copyReportBtn');
    }
    clearBtn.textContent = t('diagnostics.clearLogBtn');
    renderGrid();
    renderHotkeys();
    renderLog();
  };

  const refreshData = async () => {
    try {
      const info = await invoke('diagnostics_get_info');
      if (info && typeof info === 'object') lastInfo = info;
    } catch {
      // keep previous snapshot
    }
    renderGrid();
    renderHotkeys();
    renderLog();
  };

  logToggle.addEventListener('click', () => {
    logExpanded = !logExpanded;
    renderLog();
  });
  refreshBtn.addEventListener('click', () => {
    refreshData();
  });
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(buildReportText());
      copyDone = true;
      refreshTexts();
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyDone = false;
        refreshTexts();
      }, 1800);
    } catch {
      // ignore clipboard errors
    }
  });
  clearBtn.addEventListener('click', () => {
    clearDiagnosticErrors();
    renderLog();
  });

  refreshTexts();
  refreshData();

  return { sectionEl, refreshTexts, refreshData };
}
