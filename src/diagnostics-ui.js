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

function formatEndpointSummary(ep) {
  if (!ep) return { text: t('diagnostics.micUnavailable'), cls: 'is-off' };
  const vol = typeof ep.volumePct === 'number' ? `${ep.volumePct}%` : '';
  const state = ep.muted === true
    ? t('diagnostics.micMutedShort')
    : ep.muted === false
      ? t('diagnostics.micLiveShort')
      : ep.state || '';
  const meta = [state, vol].filter(Boolean).join(' · ');
  const cls = ep.error ? 'is-err' : ep.muted === true ? 'is-off' : 'is-ok';
  return {
    text: meta ? `${ep.name} (${meta})` : ep.name,
    cls,
  };
}

export function mountDiagnosticsSection({
  invoke,
  getActiveShellLabel,
  getModulesCounts,
  getLoadedLazyStats,
  onOpenBugReport,
}) {
  const sectionEl = el('div', 'slate-modal-section slate-diag-sec settings-card');
  const titleEl = el('div', 'slate-section-label');

  const gridRow = el('div', 'settings-row is-stacked');
  gridRow.dataset.settingsItem = '1';
  gridRow.dataset.searchTags = 'diagnostics webview2 startup database version shell modules windows flight recorder';
  const gridEl = el('div', 'slate-diag-grid');
  gridRow.appendChild(gridEl);

  const memRowWrap = el('div', 'settings-row is-stacked');
  memRowWrap.dataset.settingsItem = '1';
  memRowWrap.dataset.searchTags = 'memory ram processes webview2 panels profiler diagnostics';
  const memHead = el('div', 'slate-diag-mem-head');
  const memHeading = el('div', 'slate-diag-subhead');
  const memRefreshBtn = el('button', 'slate-btn slate-btn-sm');
  memRefreshBtn.type = 'button';
  memHead.append(memHeading, memRefreshBtn);
  const memGrid = el('div', 'slate-diag-grid');
  const memBlockersEl = el('div', 'slate-diag-mem-blockers');
  memBlockersEl.hidden = true;
  const memToggle = el('button', 'slate-storage-toggle');
  memToggle.type = 'button';
  const memToggleLbl = el('span');
  memToggle.append(createChromeIconSvg('chevron-right', 12), memToggleLbl);
  const memList = el('div', 'slate-diag-mem-list');
  memList.hidden = true;
  memRowWrap.append(memHead, memGrid, memBlockersEl, memToggle, memList);

  const audioRowWrap = el('div', 'settings-row is-stacked');
  audioRowWrap.dataset.settingsItem = '1';
  audioRowWrap.dataset.searchTags = 'audio microphone mic mute comms console privacy bluetooth sessions wasapi diagnostics';
  const audioHeading = el('div', 'slate-diag-subhead');
  const audioGrid = el('div', 'slate-diag-grid');
  const audioMismatchWarn = el('div', 'slate-diag-warn-pill');
  audioMismatchWarn.hidden = true;
  audioRowWrap.append(audioHeading, audioGrid, audioMismatchWarn);

  const hkRowWrap = el('div', 'settings-row is-stacked');
  hkRowWrap.dataset.settingsItem = '1';
  hkRowWrap.dataset.searchTags = 'hotkeys shortcuts status diagnostics';
  const hkHeading = el('div', 'slate-diag-subhead');
  const hkList = el('div', 'slate-diag-hk-list');
  hkRowWrap.append(hkHeading, hkList);

  const epicRowWrap = el('div', 'settings-row is-stacked');
  epicRowWrap.dataset.settingsItem = '1';
  epicRowWrap.dataset.searchTags = 'epic games launcher manifests dat scanner diagnostics';
  const epicHeading = el('div', 'slate-diag-subhead');
  const epicBody = el('div', 'slate-diag-epic-list');
  epicRowWrap.append(epicHeading, epicBody);

  const logRowWrap = el('div', 'settings-row is-stacked');
  logRowWrap.dataset.settingsItem = '1';
  logRowWrap.dataset.searchTags = 'errors log crash flight recorder marker report diagnostics';
  const logToggle = el('button', 'slate-storage-toggle');
  logToggle.type = 'button';
  const logToggleLbl = el('span');
  logToggle.append(createChromeIconSvg('chevron-right', 12), logToggleLbl);
  const logBox = el('div', 'slate-diag-log-box');
  logBox.hidden = true;
  logRowWrap.append(logToggle, logBox);

  const actionsRowWrap = el('div', 'settings-row');
  actionsRowWrap.dataset.settingsItem = '1';
  actionsRowWrap.dataset.searchTags = 'copy report save log mark bug refresh clear diagnostics';
  const actionsRow = el('div', 'slate-row slate-diag-actions');

  const markBugBtn = el('button', 'slate-btn slate-btn-sm slate-btn-primary');
  markBugBtn.type = 'button';
  const reportBugBtn = el('button', 'slate-btn slate-btn-sm');
  reportBugBtn.type = 'button';
  const copyBtn = el('button', 'slate-btn slate-btn-sm');
  copyBtn.type = 'button';
  const saveFullBtn = el('button', 'slate-btn slate-btn-sm');
  saveFullBtn.type = 'button';
  const refreshBtn = el('button', 'slate-btn slate-btn-sm');
  refreshBtn.type = 'button';
  const clearBtn = el('button', 'slate-btn slate-btn-sm');
  clearBtn.type = 'button';

  actionsRow.append(markBugBtn, reportBugBtn, copyBtn, saveFullBtn, refreshBtn, clearBtn);
  actionsRowWrap.appendChild(actionsRow);

  sectionEl.append(titleEl, gridRow, memRowWrap, audioRowWrap, hkRowWrap, epicRowWrap, logRowWrap, actionsRowWrap);

  let lastInfo = null;
  let lastMemory = null;
  let memExpanded = false;
  let memLoading = false;
  let logExpanded = false;
  let copyTimer = null;
  let copyDone = false;
  let markTimer = null;
  let markDone = false;
  let saveTimer = null;
  let saveDone = false;

  const makeKv = (k, v, statusCls = null) => {
    const cell = el('div', 'slate-diag-kv');
    const valEl = statusCls
      ? el('span', `slate-diag-v slate-diag-status ${statusCls}`)
      : el('span', 'slate-diag-v', v);
    if (statusCls) {
      valEl.append(el('span', 'slate-diag-dot'), el('span', '', v));
    }
    valEl.title = String(v || '');
    cell.append(el('span', 'slate-diag-k', k), valEl);
    return cell;
  };

  const getFrontendMeta = () => {
    const startup = getStartupMs();
    const wv2 = getWebView2Version();
    const shell = typeof getActiveShellLabel === 'function' ? getActiveShellLabel() : '—';
    const mods = typeof getModulesCounts === 'function' ? getModulesCounts() : { active: 0, total: 0 };
    const lazy = typeof getLoadedLazyStats === 'function' ? getLoadedLazyStats() : { loaded: [], total: 6 };
    return {
      webview2Version: wv2,
      startupMs: startup != null ? Math.round(startup) : null,
      activeShell: shell,
      modulesSummary: `${mods.active}/${mods.total} (lazy: ${lazy.loaded.length}/${lazy.total} [${lazy.loaded.join(', ')}])`,
    };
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
    const flightStr = lastInfo
      ? t('diagnostics.flightSummary', {
          events: Number(lastInfo.flightEventCount) || 0,
          markers: Number(lastInfo.flightMarkerCount) || 0,
        })
      : '—';
    const flightCls = lastInfo && (Number(lastInfo.flightErrorCount) || 0) > 0 ? 'is-err' : 'is-ok';

    gridEl.replaceChildren(
      makeKv(t('diagnostics.keyVersion'), verStr),
      makeKv(t('diagnostics.keyWebView'), wv2),
      makeKv(t('diagnostics.keyStartup'), startup != null ? `${startup} ms` : '—'),
      makeKv(t('diagnostics.keyDatabase'), dbStr),
      makeKv(t('diagnostics.keyShell'), shell),
      makeKv(t('diagnostics.keyModules'), modsStr),
      makeKv(t('diagnostics.flightRecorder'), flightStr, lastInfo ? flightCls : null),
    );
  };

  const fmtMb = (val) => t('storage.unitMb', { value: (Math.max(0, Number(val) || 0)).toFixed(1) });

  const renderMemory = () => {
    memHeading.textContent = t('diagnostics.memoryHeading');
    memRefreshBtn.textContent = t('diagnostics.memoryRefreshBtn');
    memRefreshBtn.disabled = memLoading;

    if (!lastMemory) {
      const placeholder = memLoading ? t('diagnostics.memoryLoading') : t('diagnostics.memoryUnavailable');
      memGrid.replaceChildren(
        makeKv(t('diagnostics.memoryTotal'), placeholder),
        makeKv(t('diagnostics.memoryRust'), '—'),
        makeKv(t('diagnostics.memoryMainWv'), '—'),
        makeKv(t('diagnostics.memoryPanelsWv'), '—'),
        makeKv(t('diagnostics.memoryGpu'), '—'),
        makeKv(t('diagnostics.memoryProcesses'), '—'),
        makeKv(t('diagnostics.memorySleepState'), '—'),
      );
      memBlockersEl.hidden = true;
      memToggleLbl.textContent = t('diagnostics.memoryProcessesToggle', { count: 0 });
      memToggle.classList.toggle('is-open', memExpanded);
      memList.hidden = !memExpanded;
      memList.replaceChildren();
      return;
    }

    const localizeSleep = (raw) => {
      if (raw === 'Suspended') return t('diagnostics.sleepStateSuspended');
      if (raw === 'Low') return t('diagnostics.sleepStateLow');
      return t('diagnostics.sleepStateActive');
    };
    const mainState = localizeSleep(lastMemory.mainSleepState);
    const qcState = localizeSleep(lastMemory.quickCaptureSleepState);
    const sleepText = t('diagnostics.memorySleepSummary', { main: mainState, qc: qcState });
    const blockers = Array.isArray(lastMemory.suspendBlockers) ? lastMemory.suspendBlockers : [];
    memBlockersEl.hidden = blockers.length === 0;
    if (blockers.length > 0) {
      memBlockersEl.textContent = t('diagnostics.memorySuspendBlockers', {
        list: blockers.join(', '),
      });
    }

    const panelsMb = Number(lastMemory.webviewPanelsTreeMb) || 0;
    const panelsText = panelsMb > 0 ? fmtMb(panelsMb) : t('diagnostics.memoryPanelsUnloaded');
    const panelsCls = panelsMb > 0 ? null : 'is-ok';
    const procs = Array.isArray(lastMemory.processes) ? lastMemory.processes : [];

    memGrid.replaceChildren(
      makeKv(t('diagnostics.memoryTotal'), fmtMb(lastMemory.totalPrivateMb)),
      makeKv(t('diagnostics.memoryRust'), fmtMb(lastMemory.rustMb)),
      makeKv(t('diagnostics.memoryMainWv'), fmtMb(lastMemory.webviewMainTreeMb)),
      makeKv(t('diagnostics.memoryPanelsWv'), panelsText, panelsCls),
      makeKv(t('diagnostics.memoryGpu'), fmtMb(lastMemory.gpuMb)),
      makeKv(t('diagnostics.memoryProcesses'), String(lastMemory.processCount ?? procs.length)),
      makeKv(t('diagnostics.memorySleepState'), sleepText),
    );

    memToggleLbl.textContent = t('diagnostics.memoryProcessesToggle', { count: procs.length });
    memToggle.classList.toggle('is-open', memExpanded);
    memList.hidden = !memExpanded;
    if (!memExpanded) return;

    const groupLabelKey = {
      rust: 'diagnostics.memoryGroupRust',
      main: 'diagnostics.memoryGroupMain',
      panels: 'diagnostics.memoryGroupPanels',
      other: 'diagnostics.memoryGroupOther',
    };

    memList.replaceChildren(
      ...procs.map((p) => {
        const row = el('div', 'slate-diag-mem-row');
        const roleWrap = el('span', 'slate-diag-mem-role');
        const badge = el(
          'span',
          `slate-diag-mem-badge is-${p.group || 'other'}`,
          t(groupLabelKey[p.group] || groupLabelKey.other),
        );
        roleWrap.append(badge, el('span', '', p.role || p.name || '—'));
        const meta = el('span', 'slate-diag-mem-meta', `${p.name || ''} · PID ${p.pid}`);
        const mb = el('span', 'slate-diag-mem-mb', fmtMb(p.privateMb));
        row.append(roleWrap, meta, mb);
        return row;
      }),
    );
  };

  const refreshMemory = async () => {
    memLoading = true;
    renderMemory();
    try {
      const mem = await invoke('get_memory_diagnostics');
      if (mem && typeof mem === 'object') lastMemory = mem;
    } catch {
      // keep previous snapshot
    } finally {
      memLoading = false;
      renderMemory();
    }
  };

  const renderAudio = () => {
    const au = lastInfo?.audio;
    if (!au || typeof au !== 'object') {
      audioGrid.replaceChildren(makeKv(t('diagnostics.micConsole'), t('diagnostics.micUnavailable'), 'is-off'));
      audioMismatchWarn.hidden = true;
      return;
    }
    const con = formatEndpointSummary(au.defaultCaptureConsole);
    const comms = formatEndpointSummary(au.defaultCaptureComms);
    const activeApps = Array.isArray(au.captureSessions)
      ? [...new Set(au.captureSessions.filter((s) => s.state === 'Active').map((s) => s.processName))]
      : [];
    const appsStr = activeApps.length > 0 ? activeApps.join(', ') : t('diagnostics.micNoActiveApps');
    const priv = au.micPrivacy;
    const privText = !priv
      ? t('diagnostics.micPrivacyUnknown')
      : priv.effectiveBlocked
        ? t('diagnostics.micPrivacyDeny')
        : t('diagnostics.micPrivacyAllow');
    const privCls = !priv ? 'is-off' : priv.effectiveBlocked ? 'is-err' : 'is-ok';

    audioGrid.replaceChildren(
      makeKv(t('diagnostics.micConsole'), con.text, con.cls),
      makeKv(t('diagnostics.micComms'), comms.text, au.captureRoleMismatch ? 'is-err' : comms.cls),
      makeKv(t('diagnostics.micActiveApps'), appsStr),
      makeKv(t('diagnostics.micPrivacy'), privText, privCls),
    );
    audioMismatchWarn.textContent = t('diagnostics.micMismatch');
    audioMismatchWarn.hidden = !au.captureRoleMismatch;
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

  const renderEpic = () => {
    const ep = lastInfo?.epicScan;
    if (!ep || typeof ep !== 'object') {
      epicBody.replaceChildren(el('div', 'slate-storage-empty', t('diagnostics.epicNoPathsFound')));
      return;
    }
    const summaryGrid = el('div', 'slate-diag-grid');
    summaryGrid.append(
      makeKv(t('diagnostics.epicGamesFound'), String(ep.gamesFound ?? 0)),
      makeKv(
        t('diagnostics.epicSourcesFound'),
        t('diagnostics.epicSourcesVal', {
          items: Number(ep.itemFilesFound) || 0,
          dat: Number(ep.datEntriesFound) || 0,
        }),
      ),
      makeKv(
        t('diagnostics.epicSkipped'),
        Array.isArray(ep.skippedReasons) && ep.skippedReasons.length > 0
          ? ep.skippedReasons.join(', ')
          : t('diagnostics.epicNoneSkipped'),
      ),
    );
    const paths = [
      ...(Array.isArray(ep.existingManifestDirs) ? ep.existingManifestDirs : []),
      ...(Array.isArray(ep.existingDatPaths) ? ep.existingDatPaths : []),
    ];
    const pathsEl = el('div', 'slate-diag-epic-paths');
    const lbl = el('div', 'slate-diag-k', t('diagnostics.epicCheckedPaths'));
    pathsEl.appendChild(lbl);
    if (paths.length === 0) {
      pathsEl.appendChild(el('div', 'slate-diag-epic-path', t('diagnostics.epicNoPathsFound')));
    } else {
      for (const p of paths) {
        pathsEl.appendChild(el('div', 'slate-diag-epic-path', p));
      }
    }
    epicBody.replaceChildren(summaryGrid, pathsEl);
  };

  const renderLog = () => {
    const flight = Array.isArray(lastInfo?.recentFlightEvents) ? lastInfo.recentFlightEvents : [];
    const jsErrs = getDiagnosticErrors();
    const totalCount = flight.length + (flight.length === 0 ? jsErrs.length : 0);
    logToggleLbl.textContent = t('diagnostics.flightLogToggle', { count: totalCount });
    logToggle.classList.toggle('is-open', logExpanded);
    logBox.hidden = !logExpanded;
    clearBtn.hidden = flight.length === 0 && jsErrs.length === 0;

    if (!logExpanded) return;
    if (flight.length === 0 && jsErrs.length === 0) {
      logBox.replaceChildren(el('div', 'slate-storage-empty', t('diagnostics.flightLogEmpty')));
      return;
    }
    const rows = [];
    if (flight.length > 0) {
      for (const ev of flight) {
        const cls =
          ev.level === 'MARKER'
            ? 'is-marker'
            : ev.level === 'ERROR'
              ? 'is-err'
              : ev.level === 'WARN'
                ? 'is-warn'
                : '';
        const shortTs = String(ev.tsUtc || '').slice(11, 19) || ev.tsUtc || '';
        rows.push(
          el(
            'div',
            `slate-diag-log-line${cls ? ` ${cls}` : ''}`,
            `[${shortTs}] [${ev.level}] [${ev.category}] ${ev.message}`,
          ),
        );
      }
    } else {
      for (const entry of jsErrs) {
        rows.push(el('div', 'slate-diag-log-line is-err', `[${entry.ts}] ${entry.source}: ${entry.message}`));
      }
    }
    logBox.replaceChildren(...rows);
  };

  const buildFallbackReportText = () => {
    const fe = getFrontendMeta();
    const errs = getDiagnosticErrors();
    return [
      'Slate Diagnostics Report (Fallback)',
      `Version: ${lastInfo ? `${lastInfo.appVersion} (${lastInfo.os}/${lastInfo.arch})` : 'unknown'}`,
      `WebView2: ${fe.webview2Version}`,
      `Startup: ${fe.startupMs != null ? `${fe.startupMs} ms` : 'n/a'}`,
      `Shell: ${fe.activeShell}`,
      `Modules: ${fe.modulesSummary}`,
      `Session errors (${errs.length}):`,
      ...(errs.length > 0 ? errs.map((e) => `  [${e.ts}] ${e.source}: ${e.message}`) : ['  (none)']),
    ].join('\n');
  };

  const refreshTexts = () => {
    titleEl.textContent = t('diagnostics.sectionTitle');
    audioHeading.textContent = t('diagnostics.audioHeading');
    hkHeading.textContent = t('diagnostics.hotkeysHeading');
    epicHeading.textContent = t('diagnostics.epicHeading');

    markBugBtn.replaceChildren();
    if (markDone) {
      markBugBtn.append(createChromeIconSvg('check', 12), document.createTextNode(` ${t('diagnostics.markedFeedback')}`));
    } else {
      markBugBtn.append(createChromeIconSvg('shield', 12), document.createTextNode(` ${t('diagnostics.markBugBtn')}`));
    }

    reportBugBtn.replaceChildren(
      createChromeIconSvg('bell', 12),
      document.createTextNode(` ${t('diagnostics.reportBugBtn')}`),
    );

    copyBtn.replaceChildren();
    if (copyDone) {
      copyBtn.append(createChromeIconSvg('check', 12), document.createTextNode(` ${t('common.copied')}`));
    } else {
      copyBtn.textContent = t('diagnostics.copyReportBtn');
    }

    saveFullBtn.replaceChildren();
    if (saveDone) {
      saveFullBtn.append(createChromeIconSvg('check', 12), document.createTextNode(` ${t('diagnostics.savedFeedback')}`));
    } else {
      saveFullBtn.textContent = t('diagnostics.saveFullLogBtn');
    }

    refreshBtn.textContent = t('diagnostics.refreshBtn');
    clearBtn.textContent = t('diagnostics.clearLogBtn');
    renderGrid();
    renderMemory();
    renderAudio();
    renderHotkeys();
    renderEpic();
    renderLog();
  };

  const refreshData = async () => {
    const infoJob = invoke('diagnostics_get_info')
      .then((info) => {
        if (info && typeof info === 'object') lastInfo = info;
      })
      .catch(() => {});
    const memJob = refreshMemory();
    await Promise.all([infoJob, memJob]);
    renderGrid();
    renderAudio();
    renderHotkeys();
    renderEpic();
    renderLog();
  };

  memToggle.addEventListener('click', () => {
    memExpanded = !memExpanded;
    renderMemory();
  });

  memRefreshBtn.addEventListener('click', () => {
    refreshMemory();
  });

  logToggle.addEventListener('click', () => {
    logExpanded = !logExpanded;
    renderLog();
  });

  markBugBtn.addEventListener('click', async () => {
    markBugBtn.disabled = true;
    try {
      await invoke('mark_bug_moment', { note: 'settings', showToast: false });
      markDone = true;
      await refreshData();
      refreshTexts();
      if (markTimer) clearTimeout(markTimer);
      markTimer = setTimeout(() => {
        markDone = false;
        refreshTexts();
      }, 2000);
    } catch {
      // ignore invoke error
    } finally {
      markBugBtn.disabled = false;
    }
  });

  reportBugBtn.addEventListener('click', () => {
    if (typeof onOpenBugReport === 'function') onOpenBugReport();
  });

  refreshBtn.addEventListener('click', () => {
    refreshData();
  });

  copyBtn.addEventListener('click', async () => {
    try {
      const report = await invoke('diagnostics_get_compact_report', {
        frontend: getFrontendMeta(),
      }).catch(() => buildFallbackReportText());
      await navigator.clipboard.writeText(report);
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

  saveFullBtn.addEventListener('click', async () => {
    saveFullBtn.disabled = true;
    try {
      const saved = await invoke('diagnostics_save_full_log', {
        frontend: getFrontendMeta(),
      });
      if (saved) {
        saveDone = true;
        refreshTexts();
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
          saveDone = false;
          refreshTexts();
        }, 2000);
      }
    } catch {
      // ignore dialog errors
    } finally {
      saveFullBtn.disabled = false;
    }
  });

  clearBtn.addEventListener('click', async () => {
    clearDiagnosticErrors();
    try {
      await invoke('diagnostics_clear_events');
    } catch {
      // ignore
    }
    await refreshData();
  });

  refreshTexts();
  refreshData();

  return { sectionEl, refreshTexts, refreshData, getFrontendMeta };
}
