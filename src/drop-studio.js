import { t, onLanguageChange } from './i18n.js';
import { createChromeIconSvg } from './ui-icons.js';
import {
  hasCustomToolDir,
  onExportPathsChange,
  resetToolExportDir,
  resolveExportDir,
  setToolExportDir,
  shortenDisplayPath,
} from './utils/export-paths.js';
import { registerExternalDropTarget, unregisterExternalDropTarget } from './widgets-extra.js';
import {
  registerModuleHandler,
  unregisterModuleHandler,
  sendFilesToModule,
} from './module-bridge.js';

export function openWithFiles(paths, opts = {}) {
  return sendFilesToModule('drop-studio', paths, opts);
}

const controllers = new Map();
const MAX_QR_BYTES = 2048;

function getInvoke() {
  return window.__TAURI__?.core?.invoke || null;
}

function getListen() {
  return window.__TAURI__?.event?.listen || null;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatCountdown(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function parseSvgElement(svgString) {
  if (typeof svgString !== 'string' || !svgString.trim().startsWith('<svg')) return null;
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgString, 'image/svg+xml');
  const svg = doc.documentElement;
  if (!svg || svg.nodeName.toLowerCase() !== 'svg') return null;
  return document.importNode(svg, true);
}

function makeIconSvg(kind, size = 15) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const add = (tag, attrs) => {
    const n = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    svg.appendChild(n);
  };

  if (kind === 'upload') {
    add('path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' });
    add('polyline', { points: '17 8 12 3 7 8' });
    add('line', { x1: '12', y1: '3', x2: '12', y2: '15' });
  } else if (kind === 'copy') {
    add('rect', { x: '9', y: '9', width: '13', height: '13', rx: '2', ry: '2' });
    add('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' });
  } else if (kind === 'close') {
    add('line', { x1: '18', y1: '6', x2: '6', y2: '18' });
    add('line', { x1: '6', y1: '6', x2: '18', y2: '18' });
  } else if (kind === 'qr') {
    add('rect', { x: '3', y: '3', width: '7', height: '7', rx: '1' });
    add('rect', { x: '14', y: '3', width: '7', height: '7', rx: '1' });
    add('rect', { x: '3', y: '14', width: '7', height: '7', rx: '1' });
    add('rect', { x: '14', y: '14', width: '3', height: '3' });
    add('path', { d: 'M21 14h-1v4h-3v3h4z' });
  } else if (kind === 'file') {
    add('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' });
    add('polyline', { points: '14 2 14 8 20 8' });
  }
  return svg;
}

async function copyText(text) {
  const val = String(text || '');
  if (!val) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(val);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = val;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

async function readClipboardText() {
  try {
    if (navigator.clipboard?.readText) {
      const txt = await navigator.clipboard.readText();
      if (typeof txt === 'string' && txt.trim()) return txt.trim();
    }
  } catch {
    // fallback to Rust history
  }
  const invoke = getInvoke();
  if (!invoke) return '';
  try {
    const snap = await invoke('get_clipboard_history');
    const items = Array.isArray(snap?.items) ? snap.items : [];
    const textItem = items.find((it) => it?.kind === 'text' && typeof it.text === 'string' && it.text.trim());
    return textItem ? textItem.text.trim() : '';
  } catch {
    return '';
  }
}

export function normalizeDropStudioData(rawData) {
  return { activeTab: rawData?.activeTab === 'receive' ? 'receive' : 'send' };
}

export function cleanupDropStudioWidget(widgetId) {
  const ctrl = controllers.get(widgetId);
  if (!ctrl) return;
  ctrl.dispose();
  controllers.delete(widgetId);
}

export function renderDropStudioBody(bodyEl, widget, _state, helpers) {
  cleanupDropStudioWidget(widget.id);

  if (!widget.data || typeof widget.data !== 'object') {
    widget.data = { activeTab: 'send' };
  }
  let activeTab = normalizeDropStudioData(widget.data).activeTab;
  let status = {
    running: false,
    port: 0,
    token: '',
    url: '',
    lanIp: '',
    loopbackWarning: false,
    saveDir: '',
    expiresAtMs: 0,
    remainingSec: 0,
    qrSvg: '',
    sharedFiles: [],
    sharedText: '',
    receivedItems: [],
  };
  let wasRunning = false;
  let startedServerHere = false;
  let qrExpanded = true;
  let busy = false;
  let disposed = false;
  let statusTimer = null;
  let countdownInterval = null;
  let lastQrRendered = '';
  const unlisteners = [];

  const cardEl = bodyEl.closest('.widget-card, .slate-tool-modal-card');
  const root = el('div', 'ds-root');

  // --- Compact Wi-Fi session control bar ---
  const sessionBar = el('div', 'ds-session-bar');

  const topRow = el('div', 'ds-top-row');
  const toggleBtn = el('button', 'ds-primary-btn');
  toggleBtn.type = 'button';
  const badgeEl = el('div', 'ds-status-badge');
  const badgeDot = el('span', 'ds-status-dot');
  const badgeText = el('span', 'ds-status-text');
  badgeEl.append(badgeDot, badgeText);
  const qrToggleBtn = el('button', 'ds-qr-toggle-btn');
  qrToggleBtn.type = 'button';
  qrToggleBtn.hidden = true;
  qrToggleBtn.appendChild(makeIconSvg('qr', 13));
  const qrToggleLabel = el('span');
  qrToggleBtn.appendChild(qrToggleLabel);
  topRow.append(toggleBtn, badgeEl, qrToggleBtn);

  const urlRow = el('div', 'ds-url-row');
  urlRow.hidden = true;
  const urlBtn = el('button', 'ds-url-chip');
  urlBtn.type = 'button';
  const ttlEl = el('span', 'ds-ttl');
  urlRow.append(urlBtn, ttlEl);

  const warnEl = el('div', 'ds-warn');
  warnEl.hidden = true;

  const dirRow = el('div', 'ds-dir-row');
  const dirLabel = el('span', 'ds-dir-label');
  const dirPath = el('span', 'ds-dir-path');
  const openDirBtn = el('button', 'ds-mini-btn');
  openDirBtn.type = 'button';
  const changeDirBtn = el('button', 'ds-mini-btn');
  changeDirBtn.type = 'button';
  const resetDirBtn = el('button', 'ds-mini-btn ds-dir-reset-btn');
  resetDirBtn.type = 'button';
  resetDirBtn.hidden = true;
  resetDirBtn.appendChild(createChromeIconSvg('reset', 12));
  dirRow.append(dirLabel, dirPath, openDirBtn, changeDirBtn, resetDirBtn);

  const qrCard = el('div', 'ds-qr-card');
  qrCard.hidden = true;
  const qrPlate = el('div', 'ds-qr-plate');
  const qrInfo = el('div', 'ds-qr-info');
  const qrHintEl = el('div', 'ds-qr-hint');
  const copyUrlBtn = el('button', 'ds-mini-btn ds-mini-accent');
  copyUrlBtn.type = 'button';
  qrInfo.append(qrHintEl, copyUrlBtn);
  qrCard.append(qrPlate, qrInfo);

  sessionBar.append(topRow, urlRow, warnEl, dirRow, qrCard);

  const feedbackEl = el('div', 'ds-feedback');
  feedbackEl.hidden = true;

  // --- 2-section unified pill switcher: To phone / From phone ---
  const tabsBar = el('div', 'slate-pill-switch ds-tabs');
  tabsBar.setAttribute('role', 'tablist');

  const tabSendBtn = el('button', 'slate-pill-btn ds-tab-btn');
  tabSendBtn.type = 'button';
  tabSendBtn.dataset.dsTab = 'send';
  tabSendBtn.setAttribute('role', 'tab');

  const tabRxBtn = el('button', 'slate-pill-btn ds-tab-btn');
  tabRxBtn.type = 'button';
  tabRxBtn.dataset.dsTab = 'receive';
  tabRxBtn.setAttribute('role', 'tab');
  const tabRxLabel = el('span');
  const tabRxBadge = el('span', 'ds-tab-badge');
  tabRxBadge.hidden = true;
  tabRxBtn.append(tabRxLabel, tabRxBadge);

  tabsBar.append(tabSendBtn, tabRxBtn);

  // --- Section 1: To phone ---
  const sendPanel = el('section', 'ds-panel ds-send-panel');
  sendPanel.setAttribute('role', 'tabpanel');

  const dropzone = el('div', 'ds-dropzone');
  dropzone.appendChild(makeIconSvg('upload', 15));
  const dropHintEl = el('span', 'ds-drop-hint');
  dropzone.appendChild(dropHintEl);

  const sendHead = el('div', 'ds-section-head');
  const sendTitle = el('span', 'ds-section-title');
  const pickFilesBtn = el('button', 'ds-mini-btn');
  pickFilesBtn.type = 'button';
  sendHead.append(sendTitle, pickFilesBtn);

  const sharedList = el('div', 'ds-list ds-list-flex');

  const textRow = el('div', 'ds-text-row');
  const textInput = el('input', 'ds-text-input');
  textInput.type = 'text';
  const clipBtn = el('button', 'ds-mini-btn');
  clipBtn.type = 'button';
  const sendTextBtn = el('button', 'ds-mini-btn ds-mini-accent');
  sendTextBtn.type = 'button';
  textRow.append(textInput, clipBtn, sendTextBtn);

  sendPanel.append(sendHead, dropzone, sharedList, textRow);

  // --- Section 2: From phone ---
  const rxPanel = el('section', 'ds-panel ds-receive-panel');
  rxPanel.setAttribute('role', 'tabpanel');

  const rxHead = el('div', 'ds-section-head');
  const rxTitle = el('span', 'ds-section-title');
  rxHead.appendChild(rxTitle);
  const rxList = el('div', 'ds-list ds-list-flex');
  rxPanel.append(rxHead, rxList);

  root.append(sessionBar, feedbackEl, tabsBar, sendPanel, rxPanel);
  bodyEl.replaceChildren(root);

  const showFeedback = (msg, isErr = false) => {
    feedbackEl.textContent = msg || '';
    feedbackEl.classList.toggle('is-error', Boolean(isErr));
    feedbackEl.hidden = !msg;
    if (statusTimer !== null) {
      clearTimeout(statusTimer);
      statusTimer = null;
    }
    if (msg) {
      statusTimer = setTimeout(() => {
        statusTimer = null;
        feedbackEl.hidden = true;
      }, 2200);
    }
  };

  const stopCountdown = () => {
    if (countdownInterval !== null) {
      clearInterval(countdownInterval);
      countdownInterval = null;
    }
  };

  const updateCountdownUi = () => {
    if (!status.running || !status.expiresAtMs) {
      ttlEl.textContent = '';
      stopCountdown();
      return;
    }
    const remSec = Math.max(0, Math.ceil((status.expiresAtMs - Date.now()) / 1000));
    ttlEl.textContent = t('dropStudio.expiresIn', { time: formatCountdown(remSec) });
  };

  const syncCountdown = () => {
    if (status.running && status.expiresAtMs > Date.now()) {
      updateCountdownUi();
      if (countdownInterval === null) {
        countdownInterval = setInterval(updateCountdownUi, 1000);
      }
    } else {
      ttlEl.textContent = '';
      stopCountdown();
    }
  };

  const syncReceivedBadge = () => {
    const count = Array.isArray(status.receivedItems) ? status.receivedItems.length : 0;
    tabRxBadge.hidden = count <= 0;
    tabRxBadge.textContent = count > 99 ? '99+' : String(count);
  };

  const syncQrVisibility = () => {
    const canShow = Boolean(status.running && status.qrSvg);
    qrToggleBtn.hidden = !canShow;
    qrToggleBtn.classList.toggle('is-active', canShow && qrExpanded);
    qrToggleBtn.setAttribute('aria-expanded', String(canShow && qrExpanded));
    qrToggleLabel.textContent = qrExpanded ? t('dropStudio.hideQrBtn') : t('dropStudio.showQrBtn');
    qrCard.hidden = !(canShow && qrExpanded);
  };

  const syncTabUi = () => {
    const isSend = activeTab === 'send';
    tabSendBtn.classList.toggle('is-active', isSend);
    tabRxBtn.classList.toggle('is-active', !isSend);
    tabSendBtn.setAttribute('aria-selected', String(isSend));
    tabRxBtn.setAttribute('aria-selected', String(!isSend));
    sendPanel.hidden = !isSend;
    rxPanel.hidden = isSend;
  };

  const setActiveTab = (nextTab) => {
    const normalized = nextTab === 'receive' ? 'receive' : 'send';
    if (normalized === activeTab) return;
    activeTab = normalized;
    widget.data.activeTab = activeTab;
    syncTabUi();
    helpers?.scheduleSave?.();
  };

  const renderSharedList = () => {
    const files = Array.isArray(status.sharedFiles) ? status.sharedFiles : [];
    sharedList.replaceChildren();
    if (!files.length) {
      sharedList.appendChild(el('div', 'ds-empty', t('dropStudio.noSharedFiles')));
      return;
    }
    for (const f of files) {
      const row = el('div', 'ds-item-row');
      const iconWrap = el('span', 'ds-item-icon');
      iconWrap.appendChild(makeIconSvg('file', 13));
      const meta = el('div', 'ds-item-meta');
      const nameEl = el('div', 'ds-item-name', f.name);
      nameEl.title = f.path || f.name;
      const sizeEl = el('div', 'ds-item-sub', formatBytes(f.sizeBytes));
      meta.append(nameEl, sizeEl);

      const rmBtn = el('button', 'ds-icon-btn is-danger');
      rmBtn.type = 'button';
      rmBtn.title = t('dropStudio.removeFileTitle');
      rmBtn.setAttribute('aria-label', t('dropStudio.removeFileTitle'));
      rmBtn.appendChild(makeIconSvg('close', 13));
      rmBtn.addEventListener('click', async () => {
        const invoke = getInvoke();
        if (!invoke) return;
        try {
          const next = await invoke('drop_remove_shared_file', { id: f.id });
          if (next && !disposed) applyStatus(next);
        } catch (err) {
          showFeedback(t('common.errorPrefix', { error: err }), true);
        }
      });

      row.append(iconWrap, meta, rmBtn);
      sharedList.appendChild(row);
    }
  };

  const renderReceivedList = () => {
    const items = Array.isArray(status.receivedItems) ? status.receivedItems : [];
    syncReceivedBadge();
    rxList.replaceChildren();
    if (!items.length) {
      rxList.appendChild(el('div', 'ds-empty ds-empty-centered', t('dropStudio.noReceived')));
      return;
    }
    for (const it of items) {
      const isFile = it.kind === 'file';
      const row = el('div', 'ds-item-row');
      const iconWrap = el('span', 'ds-item-icon');
      iconWrap.appendChild(makeIconSvg(isFile ? 'file' : 'copy', 13));
      const meta = el('div', 'ds-item-meta');
      const nameEl = el('div', 'ds-item-name', isFile ? it.name : (it.text || it.name));
      nameEl.title = isFile ? (it.path || it.name) : (it.text || it.name);
      const subText = isFile ? formatBytes(it.sizeBytes) : '';
      meta.appendChild(nameEl);
      if (subText) meta.appendChild(el('div', 'ds-item-sub', subText));

      const acts = el('div', 'ds-item-actions');
      if (isFile) {
        const openBtn = el('button', 'ds-mini-btn');
        openBtn.type = 'button';
        openBtn.textContent = t('dropStudio.openFolderBtn');
        openBtn.addEventListener('click', async () => {
          const invoke = getInvoke();
          if (!invoke) return;
          try {
            if (it.path) await invoke('reveal_in_explorer', { path: it.path });
            else await invoke('drop_open_save_dir');
          } catch {
            await invoke('drop_open_save_dir').catch(() => {});
          }
        });
        const cpPathBtn = el('button', 'ds-mini-btn');
        cpPathBtn.type = 'button';
        cpPathBtn.textContent = t('dropStudio.copyPathBtn');
        cpPathBtn.addEventListener('click', async () => {
          if (await copyText(it.path || '')) showFeedback(t('dropStudio.copiedStatus'));
        });
        acts.append(openBtn, cpPathBtn);
      } else {
        const cpBtn = el('button', 'ds-mini-btn');
        cpBtn.type = 'button';
        cpBtn.textContent = t('dropStudio.copyBtn');
        cpBtn.addEventListener('click', async () => {
          if (await copyText(it.text || it.name || '')) showFeedback(t('dropStudio.copiedStatus'));
        });
        acts.appendChild(cpBtn);
      }

      row.append(iconWrap, meta, acts);
      rxList.appendChild(row);
    }
  };

  const syncStrings = () => {
    tabSendBtn.textContent = t('dropStudio.tabToPhone');
    tabRxLabel.textContent = t('dropStudio.tabFromPhone');
    toggleBtn.textContent = status.running ? t('dropStudio.stopBtn') : t('dropStudio.startBtn');
    toggleBtn.classList.toggle('is-running', Boolean(status.running));
    badgeEl.classList.toggle('is-online', Boolean(status.running));
    badgeText.textContent = status.running ? t('dropStudio.statusOnline') : t('dropStudio.statusOffline');
    warnEl.textContent = t('dropStudio.loopbackWarning');
    dirLabel.textContent = t('dropStudio.saveDirLabel');
    changeDirBtn.textContent = t('dropStudio.changeDirBtn');
    openDirBtn.textContent = t('dropStudio.openDirBtn');
    resetDirBtn.title = t('exportPaths.resetToolTooltip');
    resetDirBtn.setAttribute('aria-label', t('exportPaths.resetToolTooltip'));
    resetDirBtn.hidden = !hasCustomToolDir('dropStudio');
    qrHintEl.textContent = t('dropStudio.qrHint');
    copyUrlBtn.textContent = t('dropStudio.copyUrlBtn');
    sendTitle.textContent = t('dropStudio.sendTitle');
    pickFilesBtn.textContent = t('dropStudio.pickFilesBtn');
    dropHintEl.textContent = t('dropStudio.dropHint');
    textInput.placeholder = t('dropStudio.textPlaceholder');
    clipBtn.textContent = t('dropStudio.fromClipboardBtn');
    sendTextBtn.textContent = t('dropStudio.sendTextBtn');
    rxTitle.textContent = t('dropStudio.receivedTitle');
    syncQrVisibility();
  };

  const applyStatus = (next) => {
    if (!next || typeof next !== 'object') return;
    const prevRunning = wasRunning;
    status = { ...status, ...next };
    wasRunning = Boolean(status.running);
    if (!status.running) startedServerHere = false;
    if (!prevRunning && wasRunning) {
      qrExpanded = true;
    }

    const shownDir = status.saveDir || '';
    dirPath.textContent = shortenDisplayPath(shownDir, 38);
    dirPath.title = shownDir;
    urlRow.hidden = !status.running || !status.url;
    urlBtn.textContent = status.url || '';
    urlBtn.title = t('dropStudio.copyUrlBtn');
    warnEl.hidden = !(status.running && status.loopbackWarning);

    if (status.running && status.qrSvg && status.qrSvg !== lastQrRendered) {
      const svgNode = parseSvgElement(status.qrSvg);
      if (svgNode) {
        qrPlate.replaceChildren(svgNode);
        lastQrRendered = status.qrSvg;
      }
    } else if (!status.running) {
      qrPlate.replaceChildren();
      lastQrRendered = '';
    }

    if (typeof status.sharedText === 'string' && document.activeElement !== textInput) {
      textInput.value = status.sharedText;
    }
    syncStrings();
    syncCountdown();
    renderSharedList();
    renderReceivedList();
  };

  const sharePaths = async (paths) => {
    const clean = (Array.isArray(paths) ? paths : []).filter((p) => typeof p === 'string' && p.trim());
    if (!clean.length) return;
    const invoke = getInvoke();
    if (!invoke) return;
    try {
      const next = await invoke('drop_share_files', { paths: clean });
      if (next && !disposed) {
        applyStatus(next);
        setActiveTab('send');
      }
    } catch (err) {
      showFeedback(t('common.errorPrefix', { error: err }), true);
    }
  };

  const submitSharedText = async (overrideText) => {
    const invoke = getInvoke();
    if (!invoke) return;
    const val = typeof overrideText === 'string' ? overrideText : textInput.value;
    if (val.length > MAX_QR_BYTES * 8) return;
    try {
      const next = await invoke('drop_set_shared_text', { text: val });
      if (next && !disposed) applyStatus(next);
      showFeedback(t('dropStudio.textUpdated'));
    } catch (err) {
      showFeedback(t('common.errorPrefix', { error: err }), true);
    }
  };

  registerExternalDropTarget(widget.id, {
    widget,
    cardEl,
    dropzoneEl: dropzone,
    addPaths: (paths) => {
      sharePaths(paths);
    },
  });
  registerModuleHandler('drop-studio', widget.id, {
    openWithFiles: (paths) => sharePaths(paths),
  });

  tabSendBtn.addEventListener('click', () => setActiveTab('send'));
  tabRxBtn.addEventListener('click', () => setActiveTab('receive'));

  qrToggleBtn.addEventListener('click', () => {
    qrExpanded = !qrExpanded;
    syncQrVisibility();
  });

  toggleBtn.addEventListener('click', async () => {
    if (busy) return;
    const invoke = getInvoke();
    if (!invoke) return;
    busy = true;
    toggleBtn.disabled = true;
    try {
      const wasRunningBeforeClick = Boolean(status.running);
      const next = wasRunningBeforeClick
        ? await invoke('drop_server_stop')
        : await invoke('drop_server_start', { saveDir: status.saveDir || null });
      if (!wasRunningBeforeClick && next?.running) {
        startedServerHere = true;
      } else if (wasRunningBeforeClick || !next?.running) {
        startedServerHere = false;
      }
      if (next && !disposed) applyStatus(next);
    } catch (err) {
      showFeedback(t('common.errorPrefix', { error: err }), true);
    } finally {
      busy = false;
      toggleBtn.disabled = false;
    }
  });

  const handleCopyUrl = async () => {
    if (await copyText(status.url)) showFeedback(t('dropStudio.urlCopied'));
  };
  urlBtn.addEventListener('click', handleCopyUrl);
  copyUrlBtn.addEventListener('click', handleCopyUrl);

  changeDirBtn.addEventListener('click', async () => {
    const invoke = getInvoke();
    if (!invoke) return;
    try {
      const next = await invoke('drop_pick_save_dir');
      if (next && !disposed) {
        if (next.saveDir) setToolExportDir('dropStudio', next.saveDir);
        applyStatus(next);
      }
    } catch (err) {
      showFeedback(t('common.errorPrefix', { error: err }), true);
    }
  });

  resetDirBtn.addEventListener('click', () => {
    resetToolExportDir('dropStudio');
    syncStrings();
  });

  openDirBtn.addEventListener('click', async () => {
    const invoke = getInvoke();
    if (!invoke) return;
    try {
      await invoke('drop_open_save_dir');
    } catch (err) {
      showFeedback(t('common.errorPrefix', { error: err }), true);
    }
  });

  pickFilesBtn.addEventListener('click', async () => {
    const invoke = getInvoke();
    if (!invoke) return;
    try {
      const paths = await invoke('drop_pick_files');
      if (Array.isArray(paths) && paths.length > 0 && !disposed) {
        await sharePaths(paths);
      }
    } catch (err) {
      showFeedback(t('common.errorPrefix', { error: err }), true);
    }
  });

  dropzone.addEventListener('click', () => pickFilesBtn.click());

  clipBtn.addEventListener('click', async () => {
    const txt = await readClipboardText();
    if (!txt) {
      showFeedback(t('dropStudio.clipboardEmpty'), true);
      return;
    }
    textInput.value = txt;
    await submitSharedText(txt);
  });

  sendTextBtn.addEventListener('click', () => submitSharedText());
  textInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitSharedText();
    }
  });

  const listen = getListen();
  if (typeof listen === 'function') {
    listen('drop-studio-status', (ev) => {
      if (!disposed && ev?.payload) applyStatus(ev.payload);
    }).then((fn) => {
      if (disposed) fn();
      else unlisteners.push(fn);
    }).catch(() => {});

    listen('drop-studio-received', (ev) => {
      if (disposed || !ev?.payload) return;
      const incoming = ev.payload;
      const existing = Array.isArray(status.receivedItems) ? status.receivedItems : [];
      if (!existing.some((x) => x.id === incoming.id)) {
        status.receivedItems = [incoming, ...existing].slice(0, 100);
        renderReceivedList();
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisteners.push(fn);
    }).catch(() => {});
  }

  const syncSaveDirToBackend = async () => {
    const invoke = getInvoke();
    if (!invoke || disposed) return;
    const resolved = resolveExportDir('dropStudio', '');
    const saveDir = resolved.source === 'system' ? null : (resolved.dir || null);
    try {
      const snap = await invoke('drop_set_save_dir', { saveDir });
      if (snap && !disposed) applyStatus(snap);
    } catch {
      invoke('drop_server_status')
        .then((snap) => {
          if (snap && !disposed) applyStatus(snap);
        })
        .catch(() => {});
    }
  };

  const offExportPaths = onExportPathsChange(() => {
    if (disposed) return;
    syncStrings();
    syncSaveDirToBackend();
  });

  const offLang = onLanguageChange(() => {
    if (disposed) return;
    syncStrings();
    syncCountdown();
    renderSharedList();
    renderReceivedList();
  });

  syncTabUi();
  syncStrings();
  renderSharedList();
  renderReceivedList();

  syncSaveDirToBackend();

  controllers.set(widget.id, {
    dispose: () => {
      disposed = true;
      stopCountdown();
      if (statusTimer !== null) clearTimeout(statusTimer);
      unregisterExternalDropTarget(widget.id);
      unregisterModuleHandler(widget.id);
      offExportPaths?.();
      offLang?.();
      for (const fn of unlisteners) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
      if (helpers?.stopServerOnDispose && startedServerHere && status.running) {
        startedServerHere = false;
        getInvoke()?.('drop_server_stop')?.catch?.(() => {});
      }
      status.sharedFiles = [];
      status.receivedItems = [];
      bodyEl.replaceChildren();
    },
  });
}
