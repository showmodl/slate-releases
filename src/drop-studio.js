import { t, onLanguageChange } from './i18n.js';
import { registerExternalDropTarget, unregisterExternalDropTarget } from './widgets-extra.js';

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

  if (kind === 'wifi') {
    add('path', { d: 'M5 12.55a11 11 0 0 1 14.08 0' });
    add('path', { d: 'M1.42 9a16 16 0 0 1 21.16 0' });
    add('path', { d: 'M8.53 16.11a6 6 0 0 1 6.95 0' });
    add('circle', { cx: '12', cy: '20', r: '1', fill: 'currentColor' });
  } else if (kind === 'upload') {
    add('path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' });
    add('polyline', { points: '17 8 12 3 7 8' });
    add('line', { x1: '12', y1: '3', x2: '12', y2: '15' });
  } else if (kind === 'folder') {
    add('path', { d: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z' });
  } else if (kind === 'copy') {
    add('rect', { x: '9', y: '9', width: '13', height: '13', rx: '2', ry: '2' });
    add('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' });
  } else if (kind === 'close') {
    add('line', { x1: '18', y1: '6', x2: '6', y2: '18' });
    add('line', { x1: '6', y1: '6', x2: '18', y2: '18' });
  } else if (kind === 'image') {
    add('rect', { x: '3', y: '3', width: '18', height: '18', rx: '2', ry: '2' });
    add('circle', { cx: '8.5', cy: '8.5', r: '1.5' });
    add('polyline', { points: '21 15 16 10 5 21' });
  } else if (kind === 'pdf') {
    add('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' });
    add('polyline', { points: '14 2 14 8 20 8' });
    add('line', { x1: '8', y1: '13', x2: '16', y2: '13' });
    add('line', { x1: '8', y1: '17', x2: '13', y2: '17' });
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
  const tab = rawData?.activeTab;
  const activeTab = tab === 'images' || tab === 'pdf' ? tab : 'drop';
  return { activeTab };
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
    widget.data = { activeTab: 'drop' };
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
  let busy = false;
  let disposed = false;
  let statusTimer = null;
  let countdownInterval = null;
  let lastQrRendered = '';
  const unlisteners = [];

  const cardEl = bodyEl.closest('.widget-card');
  const root = el('div', 'ds-root');

  const tabsBar = el('div', 'ds-tabs');
  tabsBar.setAttribute('role', 'tablist');
  const tabDropBtn = el('button', 'ds-tab-btn');
  tabDropBtn.type = 'button';
  tabDropBtn.dataset.dsTab = 'drop';
  const tabImgBtn = el('button', 'ds-tab-btn');
  tabImgBtn.type = 'button';
  tabImgBtn.dataset.dsTab = 'images';
  const tabPdfBtn = el('button', 'ds-tab-btn');
  tabPdfBtn.type = 'button';
  tabPdfBtn.dataset.dsTab = 'pdf';
  tabsBar.append(tabDropBtn, tabImgBtn, tabPdfBtn);

  const feedbackEl = el('div', 'ds-feedback');
  feedbackEl.hidden = true;

  // --- Tab 1: Slate Drop ---
  const dropPanel = el('div', 'ds-panel ds-drop-panel');

  const topRow = el('div', 'ds-top-row');
  const toggleBtn = el('button', 'ds-primary-btn');
  toggleBtn.type = 'button';
  const badgeEl = el('div', 'ds-status-badge');
  const badgeDot = el('span', 'ds-status-dot');
  const badgeText = el('span', 'ds-status-text');
  badgeEl.append(badgeDot, badgeText);
  topRow.append(toggleBtn, badgeEl);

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
  const changeDirBtn = el('button', 'ds-mini-btn');
  changeDirBtn.type = 'button';
  const openDirBtn = el('button', 'ds-mini-btn');
  openDirBtn.type = 'button';
  dirRow.append(dirLabel, dirPath, changeDirBtn, openDirBtn);

  const qrCard = el('div', 'ds-qr-card');
  qrCard.hidden = true;
  const qrPlate = el('div', 'ds-qr-plate');
  const qrInfo = el('div', 'ds-qr-info');
  const qrHintEl = el('div', 'ds-qr-hint');
  const copyUrlBtn = el('button', 'ds-mini-btn ds-mini-accent');
  copyUrlBtn.type = 'button';
  qrInfo.append(qrHintEl, copyUrlBtn);
  qrCard.append(qrPlate, qrInfo);

  // Send to phone section
  const sendSection = el('section', 'ds-section');
  const sendHead = el('div', 'ds-section-head');
  const sendTitle = el('span', 'ds-section-title');
  const pickFilesBtn = el('button', 'ds-mini-btn');
  pickFilesBtn.type = 'button';
  sendHead.append(sendTitle, pickFilesBtn);

  const dropzone = el('div', 'ds-dropzone');
  dropzone.appendChild(makeIconSvg('upload', 15));
  const dropHintEl = el('span', 'ds-drop-hint');
  dropzone.appendChild(dropHintEl);

  const sharedList = el('div', 'ds-list');

  const textRow = el('div', 'ds-text-row');
  const textInput = el('input', 'ds-text-input');
  textInput.type = 'text';
  const clipBtn = el('button', 'ds-mini-btn');
  clipBtn.type = 'button';
  const sendTextBtn = el('button', 'ds-mini-btn ds-mini-accent');
  sendTextBtn.type = 'button';
  textRow.append(textInput, clipBtn, sendTextBtn);

  sendSection.append(sendHead, dropzone, sharedList, textRow);

  // Received from phone section
  const rxSection = el('section', 'ds-section');
  const rxHead = el('div', 'ds-section-head');
  const rxTitle = el('span', 'ds-section-title');
  rxHead.append(rxTitle);
  const rxList = el('div', 'ds-list');
  rxSection.append(rxHead, rxList);

  dropPanel.append(topRow, urlRow, warnEl, dirRow, qrCard, sendSection, rxSection);

  // --- Tab 2: Images stub ---
  const imgPanel = el('div', 'ds-panel ds-stub-panel');
  const imgIcon = el('div', 'ds-stub-icon');
  imgIcon.appendChild(makeIconSvg('image', 28));
  const imgTitle = el('div', 'ds-stub-title');
  const imgDesc = el('div', 'ds-stub-desc');
  imgPanel.append(imgIcon, imgTitle, imgDesc);

  // --- Tab 3: PDF stub ---
  const pdfPanel = el('div', 'ds-panel ds-stub-panel');
  const pdfIcon = el('div', 'ds-stub-icon');
  pdfIcon.appendChild(makeIconSvg('pdf', 28));
  const pdfTitle = el('div', 'ds-stub-title');
  const pdfDesc = el('div', 'ds-stub-desc');
  pdfPanel.append(pdfIcon, pdfTitle, pdfDesc);

  root.append(tabsBar, feedbackEl, dropPanel, imgPanel, pdfPanel);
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

  const syncTabUi = () => {
    const isDrop = activeTab === 'drop';
    const isImg = activeTab === 'images';
    const isPdf = activeTab === 'pdf';
    tabDropBtn.classList.toggle('is-active', isDrop);
    tabImgBtn.classList.toggle('is-active', isImg);
    tabPdfBtn.classList.toggle('is-active', isPdf);
    tabDropBtn.setAttribute('aria-selected', String(isDrop));
    tabImgBtn.setAttribute('aria-selected', String(isImg));
    tabPdfBtn.setAttribute('aria-selected', String(isPdf));
    dropPanel.hidden = !isDrop;
    imgPanel.hidden = !isImg;
    pdfPanel.hidden = !isPdf;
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
    rxList.replaceChildren();
    if (!items.length) {
      rxList.appendChild(el('div', 'ds-empty', t('dropStudio.noReceived')));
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
    tabDropBtn.textContent = t('dropStudio.tabDrop');
    tabImgBtn.textContent = t('dropStudio.tabImages');
    tabPdfBtn.textContent = t('dropStudio.tabPdf');
    toggleBtn.textContent = status.running ? t('dropStudio.stopBtn') : t('dropStudio.startBtn');
    toggleBtn.classList.toggle('is-running', Boolean(status.running));
    badgeEl.classList.toggle('is-online', Boolean(status.running));
    badgeText.textContent = status.running ? t('dropStudio.statusOnline') : t('dropStudio.statusOffline');
    warnEl.textContent = t('dropStudio.loopbackWarning');
    dirLabel.textContent = t('dropStudio.saveDirLabel');
    changeDirBtn.textContent = t('dropStudio.changeDirBtn');
    openDirBtn.textContent = t('dropStudio.openDirBtn');
    qrHintEl.textContent = t('dropStudio.qrHint');
    copyUrlBtn.textContent = t('dropStudio.copyUrlBtn');
    sendTitle.textContent = t('dropStudio.sendTitle');
    pickFilesBtn.textContent = t('dropStudio.pickFilesBtn');
    dropHintEl.textContent = t('dropStudio.dropHint');
    textInput.placeholder = t('dropStudio.textPlaceholder');
    clipBtn.textContent = t('dropStudio.fromClipboardBtn');
    sendTextBtn.textContent = t('dropStudio.sendTextBtn');
    rxTitle.textContent = t('dropStudio.receivedTitle');
    imgTitle.textContent = t('dropStudio.imagesTitle');
    imgDesc.textContent = t('dropStudio.imagesComingSoon');
    pdfTitle.textContent = t('dropStudio.pdfTitle');
    pdfDesc.textContent = t('dropStudio.pdfComingSoon');
  };

  const applyStatus = (next) => {
    if (!next || typeof next !== 'object') return;
    status = { ...status, ...next };
    dirPath.textContent = status.saveDir || '';
    dirPath.title = status.saveDir || '';
    urlRow.hidden = !status.running || !status.url;
    urlBtn.textContent = status.url || '';
    urlBtn.title = t('dropStudio.copyUrlBtn');
    warnEl.hidden = !(status.running && status.loopbackWarning);
    qrCard.hidden = !(status.running && status.qrSvg);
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
      if (next && !disposed) applyStatus(next);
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

  // Register drag-drop target using shared global listener from widgets-extra.js
  registerExternalDropTarget(widget.id, {
    widget,
    cardEl,
    dropzoneEl: dropzone,
    addPaths: (paths) => {
      if (activeTab === 'drop') sharePaths(paths);
    },
  });

  // Tab clicks
  for (const btn of [tabDropBtn, tabImgBtn, tabPdfBtn]) {
    btn.addEventListener('click', () => {
      const nextTab = btn.dataset.dsTab;
      if (nextTab === activeTab) return;
      activeTab = nextTab;
      widget.data.activeTab = activeTab;
      syncTabUi();
      helpers?.scheduleSave?.();
    });
  }

  toggleBtn.addEventListener('click', async () => {
    if (busy) return;
    const invoke = getInvoke();
    if (!invoke) return;
    busy = true;
    toggleBtn.disabled = true;
    try {
      const next = status.running
        ? await invoke('drop_server_stop')
        : await invoke('drop_server_start', { saveDir: status.saveDir || null });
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
      if (next && !disposed) applyStatus(next);
    } catch (err) {
      showFeedback(t('common.errorPrefix', { error: err }), true);
    }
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

  const invoke = getInvoke();
  if (invoke) {
    invoke('drop_server_status')
      .then((snap) => {
        if (snap && !disposed) applyStatus(snap);
      })
      .catch(() => {});
  }

  controllers.set(widget.id, {
    dispose: () => {
      disposed = true;
      stopCountdown();
      if (statusTimer !== null) clearTimeout(statusTimer);
      unregisterExternalDropTarget(widget.id);
      offLang?.();
      for (const fn of unlisteners) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
    },
  });
}
