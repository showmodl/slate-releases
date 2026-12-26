import { t } from './i18n.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function makeSvg(size, children, { filled = false } = {}) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', filled ? 'currentColor' : 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of children) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.appendChild(node);
  }
  return svg;
}

const makeSearchSvg = (size = 14) => makeSvg(size, [
  ['circle', { cx: '11', cy: '11', r: '7' }],
  ['path', { d: 'm20 20-3.5-3.5' }],
]);

const makePauseSvg = (size = 15) => makeSvg(size, [
  ['rect', { x: '6', y: '4', width: '4', height: '16', rx: '1' }],
  ['rect', { x: '14', y: '4', width: '4', height: '16', rx: '1' }],
]);

const makePlaySvg = (size = 15) => makeSvg(size, [
  ['polygon', { points: '6 4 20 12 6 20 6 4' }],
]);

const makeTrashSvg = (size = 15) => makeSvg(size, [
  ['path', { d: 'M3 6h18' }],
  ['path', { d: 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6' }],
  ['path', { d: 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }],
]);

const makePinSvg = (filled = false, size = 13) => makeSvg(size, [
  ['path', { d: 'M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 1 1 0 0 0 1-1V4H7v1a1 1 0 0 0 1 1 1 1 0 0 1 1 1z' }],
], { filled });

const makeSendToNoteSvg = (size = 14) => makeSvg(size, [
  ['polyline', { points: '15 14 20 9 15 4' }],
  ['path', { d: 'M4 20v-7a4 4 0 0 1 4-4h12' }],
]);

const makeCloseSvg = (size = 14) => makeSvg(size, [
  ['path', { d: 'M18 6 6 18' }],
  ['path', { d: 'm6 6 12 12' }],
]);

const makeClipboardSvg = (size = 18) => makeSvg(size, [
  ['rect', { width: '8', height: '4', x: '8', y: '2', rx: '1', ry: '1' }],
  ['path', { d: 'M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2' }],
]);

const makeImageSvg = (size = 16) => makeSvg(size, [
  ['rect', { x: '3', y: '3', width: '18', height: '18', rx: '2' }],
  ['circle', { cx: '8.5', cy: '8.5', r: '1.5' }],
  ['path', { d: 'm21 15-5-5L5 21' }],
]);

const makeScanTextSvg = (size = 13) => makeSvg(size, [
  ['path', { d: 'M3 7V5a2 2 0 0 1 2-2h2' }],
  ['path', { d: 'M17 3h2a2 2 0 0 1 2 2v2' }],
  ['path', { d: 'M21 17v2a2 2 0 0 1-2 2h-2' }],
  ['path', { d: 'M7 21H5a2 2 0 0 1-2-2v-2' }],
  ['line', { x1: '7', y1: '12', x2: '17', y2: '12' }],
]);

const makeQrSvg = (size = 13) => makeSvg(size, [
  ['rect', { x: '3', y: '3', width: '7', height: '7', rx: '1' }],
  ['rect', { x: '14', y: '3', width: '7', height: '7', rx: '1' }],
  ['rect', { x: '3', y: '14', width: '7', height: '7', rx: '1' }],
  ['rect', { x: '14', y: '14', width: '3', height: '3' }],
  ['path', { d: 'M21 14h-1v4h-3v3h4z' }],
]);

function parseSvgElement(svgString) {
  if (typeof svgString !== 'string' || !svgString.trim().startsWith('<svg')) return null;
  const doc = new DOMParser().parseFromString(svgString, 'image/svg+xml');
  const svg = doc.documentElement;
  if (!svg || svg.nodeName.toLowerCase() !== 'svg') return null;
  return document.importNode(svg, true);
}

function formatByteSize(bytes) {
  const b = Number(bytes) || 0;
  if (b >= 1024 * 1024) {
    return t('clipboard.sizeMb', { size: (b / (1024 * 1024)).toFixed(1) });
  }
  const kb = Math.max(1, Math.round(b / 1024));
  return t('clipboard.sizeKb', { size: kb });
}

function formatRelativeTime(epochMs) {
  const diffSec = Math.max(0, Math.floor((Date.now() - (Number(epochMs) || 0)) / 1000));
  if (diffSec < 60) return t('clipboard.justNow');
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return t('clipboard.minsAgo', { count: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t('clipboard.hoursAgo', { count: hours });
  return t('clipboard.daysAgo', { count: Math.floor(hours / 24) });
}

export function createClipboardTabView({
  container,
  invoke,
  onCopyDone,
  onSendToNote,
  onCountChange,
  getAutoPaste,
}) {
  let items = [];
  let paused = false;
  let query = '';
  let filter = 'all'; // 'all' | 'pinned'
  let selectedIdx = 0;
  let statusTimer = null;
  const thumbCache = new Map();
  const thumbInFlight = new Set();

  const root = el('div', 'clip-root');

  const toolbar = el('div', 'clip-toolbar');

  const searchWrap = el('div', 'clip-search-wrap');
  const searchIcon = el('span', 'clip-search-icon');
  searchIcon.appendChild(makeSearchSvg(14));
  const searchInput = el('input', 'clip-search-input');
  searchInput.type = 'search';
  searchInput.autocomplete = 'off';
  searchWrap.append(searchIcon, searchInput);

  const filterGroup = el('div', 'clip-filters');
  const allBtn = el('button', 'clip-pill is-active');
  allBtn.type = 'button';
  const pinFilterBtn = el('button', 'clip-pill');
  pinFilterBtn.type = 'button';
  filterGroup.append(allBtn, pinFilterBtn);

  const actionsGroup = el('div', 'clip-toolbar-actions');
  const pauseBtn = el('button', 'clip-tool-icon-btn clip-pause-btn');
  pauseBtn.type = 'button';
  pauseBtn.appendChild(makePauseSvg(15));
  const clearBtn = el('button', 'clip-tool-icon-btn is-danger');
  clearBtn.type = 'button';
  clearBtn.appendChild(makeTrashSvg(15));
  actionsGroup.append(pauseBtn, clearBtn);

  toolbar.append(searchWrap, filterGroup, actionsGroup);

  const pausedBanner = el('div', 'clip-paused-banner');
  pausedBanner.hidden = true;
  pausedBanner.appendChild(makePauseSvg(13));
  const pausedBannerText = el('span');
  pausedBanner.appendChild(pausedBannerText);

  const listEl = el('div', 'clip-list');
  listEl.setAttribute('role', 'listbox');
  const statusEl = el('div', 'clip-status');

  const qrOverlay = el('div', 'clip-qr-overlay');
  qrOverlay.hidden = true;
  const qrHead = el('div', 'clip-qr-head');
  const qrTitleEl = el('span', 'clip-qr-title');
  const qrBackBtn = el('button', 'clip-qr-back');
  qrBackBtn.type = 'button';
  qrHead.append(qrTitleEl, qrBackBtn);
  const qrBody = el('div', 'clip-qr-body');
  const qrPlate = el('div', 'clip-qr-plate');
  const qrMeta = el('div', 'clip-qr-meta');
  const qrPreview = el('div', 'clip-qr-preview');
  const qrCopyBtn = el('button', 'clip-qr-copy');
  qrCopyBtn.type = 'button';
  qrMeta.append(qrPreview, qrCopyBtn);
  qrBody.append(qrPlate, qrMeta);
  qrOverlay.append(qrHead, qrBody);

  let qrOpenText = '';
  let qrReqSeq = 0;

  root.append(toolbar, pausedBanner, listEl, statusEl, qrOverlay);
  container.replaceChildren(root);

  const closeQr = () => {
    qrReqSeq += 1;
    qrOpenText = '';
    qrOverlay.hidden = true;
    qrPlate.replaceChildren();
  };

  const openQrOverlay = async (item) => {
    const text = String(item?.text || '').trim();
    if (!text) return;
    qrOpenText = text;
    qrTitleEl.textContent = t('clipboard.qrOverlayTitle');
    qrBackBtn.textContent = t('clipboard.qrBackBtn');
    qrCopyBtn.textContent = t('clipboard.qrCopyText');
    qrCopyBtn.hidden = false;
    qrPreview.classList.remove('is-error');
    qrPreview.textContent = text;
    qrPlate.replaceChildren(el('span', 'clip-qr-loading', '...'));
    qrOverlay.hidden = false;

    const mySeq = ++qrReqSeq;
    if (new TextEncoder().encode(text).length > 2048) {
      qrPlate.replaceChildren();
      qrPreview.classList.add('is-error');
      qrPreview.textContent = t('clipboard.qrTooLong');
      qrCopyBtn.hidden = true;
      return;
    }
    try {
      const svg = await invoke('generate_qr_svg', { text });
      if (mySeq !== qrReqSeq) return;
      const svgNode = parseSvgElement(svg);
      if (svgNode) {
        qrPlate.replaceChildren(svgNode);
      } else {
        qrPlate.replaceChildren();
        qrPreview.classList.add('is-error');
        qrPreview.textContent = t('clipboard.qrTooLong');
      }
    } catch (err) {
      if (mySeq !== qrReqSeq) return;
      qrPlate.replaceChildren();
      qrPreview.classList.add('is-error');
      qrPreview.textContent = String(err || '');
    }
  };

  qrBackBtn.addEventListener('click', () => closeQr());
  qrCopyBtn.addEventListener('click', async () => {
    if (!qrOpenText) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(qrOpenText);
      }
      setTempStatus(t('clipboard.copied'));
    } catch {
      // ignore
    }
  });

  const setTempStatus = (msg) => {
    statusEl.textContent = msg || '';
    if (statusTimer !== null) clearTimeout(statusTimer);
    if (msg) {
      statusTimer = setTimeout(() => {
        statusTimer = null;
        statusEl.textContent = '';
      }, 1600);
    }
  };

  const getFilteredItems = () => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (filter === 'pinned' && !item.pinned) return false;
      if (!q) return true;
      if (item.kind === 'image') {
        const resA = `${item.width || 0}x${item.height || 0}`;
        const resB = `${item.width || 0} × ${item.height || 0}`;
        const haystack = `${t('clipboard.imageLabel')} ${t('clipboard.imageSearchAliases')} ${resA} ${resB}`.toLowerCase();
        return haystack.includes(q);
      }
      return String(item.text || '').toLowerCase().includes(q);
    });
  };

  const syncUiStrings = () => {
    searchInput.placeholder = t('clipboard.searchPlaceholder');
    allBtn.textContent = t('clipboard.filterAll');
    pinFilterBtn.textContent = t('clipboard.filterPinned');
    allBtn.classList.toggle('is-active', filter === 'all');
    pinFilterBtn.classList.toggle('is-active', filter === 'pinned');

    const pauseLabel = paused ? t('clipboard.resumeBtn') : t('clipboard.pauseTitle');
    pauseBtn.title = pauseLabel;
    pauseBtn.setAttribute('aria-label', pauseLabel);
    pauseBtn.classList.toggle('is-paused', paused);
    pauseBtn.replaceChildren(paused ? makePlaySvg(15) : makePauseSvg(15));

    const clearLabel = t('clipboard.clearUnpinnedTitle');
    clearBtn.title = clearLabel;
    clearBtn.setAttribute('aria-label', clearLabel);

    pausedBannerText.textContent = t('clipboard.pausedBanner');
    pausedBanner.hidden = !paused;
  };

  const syncSelectedCard = () => {
    const cards = listEl.querySelectorAll('.clip-card');
    cards.forEach((node, i) => {
      const isSelected = i === selectedIdx;
      node.classList.toggle('is-selected', isSelected);
      node.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    });
  };

  const copyItem = async (item, { forceCopyOnly = false } = {}) => {
    if (!item) return;
    const autoPaste = !forceCopyOnly && Boolean(getAutoPaste?.());
    try {
      await invoke('copy_clipboard_item', {
        id: String(item.id),
        hideMain: false,
        autoPaste,
      });
      setTempStatus(t('clipboard.copiedStatus'));
      if (typeof onCopyDone === 'function') onCopyDone({ autoPasted: autoPaste });
    } catch (err) {
      setTempStatus(t('common.errorPrefix', { error: err }));
    }
  };

  const loadThumb = async (imageId, imgWrap) => {
    if (!imageId) return;
    const cached = thumbCache.get(imageId);
    if (cached) {
      const img = el('img', 'clip-thumb');
      img.alt = t('clipboard.imageLabel');
      img.src = cached;
      imgWrap.replaceChildren(img);
      return;
    }
    if (thumbInFlight.has(imageId)) return;
    thumbInFlight.add(imageId);
    try {
      const dataUrl = await invoke('get_clipboard_image_preview', {
        imageId,
        full: false,
      });
      if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/')) {
        thumbCache.set(imageId, dataUrl);
        if (imgWrap.isConnected) {
          const img = el('img', 'clip-thumb');
          img.alt = t('clipboard.imageLabel');
          img.src = dataUrl;
          imgWrap.replaceChildren(img);
        }
      }
    } catch {
      // keep placeholder icon
    } finally {
      thumbInFlight.delete(imageId);
    }
  };

  const renderList = () => {
    syncUiStrings();
    if (typeof onCountChange === 'function') onCountChange(items.length);

    const filtered = getFilteredItems();
    if (selectedIdx >= filtered.length) selectedIdx = Math.max(0, filtered.length - 1);
    if (selectedIdx < 0) selectedIdx = 0;

    listEl.replaceChildren();
    if (filtered.length === 0) {
      const isSearch = query.trim().length > 0;
      const emptyKey = isSearch
        ? 'clipboard.emptySearch'
        : filter === 'pinned'
          ? 'clipboard.emptyPinned'
          : 'clipboard.emptyAll';
      const emptyBox = el('div', 'clip-empty');
      const iconBox = el('div', 'clip-empty-icon');
      iconBox.appendChild(
        isSearch
          ? makeSearchSvg(18)
          : filter === 'pinned'
            ? makePinSvg(false, 18)
            : makeClipboardSvg(18),
      );
      emptyBox.append(iconBox, el('div', 'clip-empty-text', t(emptyKey)));
      listEl.appendChild(emptyBox);
      return;
    }

    filtered.forEach((item, idx) => {
      const isImage = item.kind === 'image';
      const idStr = String(item.id);
      const card = el(
        'div',
        `clip-card${isImage ? ' is-image' : ''}${item.pinned ? ' is-pinned' : ''}${idx === selectedIdx ? ' is-selected' : ''}`,
      );
      card.dataset.clipId = idStr;
      card.dataset.clipIdx = String(idx);
      card.setAttribute('role', 'option');
      card.setAttribute('aria-selected', idx === selectedIdx ? 'true' : 'false');
      card.title = isImage
        ? `${t('clipboard.imageLabel')} (${item.width || 0} × ${item.height || 0})`
        : item.text;

      if (isImage) {
        const thumbWrap = el('div', 'clip-thumb-wrap');
        thumbWrap.appendChild(makeImageSvg(16));
        card.appendChild(thumbWrap);
        loadThumb(item.imageId, thumbWrap);
      }

      const bodyCol = el('div', 'clip-card-body');
      const preview = el('div', 'clip-card-text', isImage ? t('clipboard.imageLabel') : item.text);
      const meta = el('div', 'clip-card-meta');
      if (item.pinned) {
        const pinTag = el('span', 'clip-pin-tag');
        pinTag.appendChild(makePinSvg(true, 11));
        meta.appendChild(pinTag);
      }
      if (isImage) {
        meta.append(
          el('span', '', `${item.width || 0} × ${item.height || 0}`),
          el('span', '', '·'),
          el('span', '', formatByteSize(item.sizeBytes)),
          el('span', '', '·'),
          el('span', '', formatRelativeTime(item.createdAtMs)),
        );
      } else {
        meta.append(
          el('span', '', t('clipboard.charsCount', { count: item.charCount || item.text.length })),
          el('span', '', '·'),
          el('span', '', formatRelativeTime(item.createdAtMs)),
        );
      }
      bodyCol.append(preview, meta);

      const actions = el('div', 'clip-card-actions');

      const pinBtn = el('button', `clip-icon-btn${item.pinned ? ' is-pinned' : ''}`);
      pinBtn.type = 'button';
      pinBtn.dataset.clipAction = 'pin';
      pinBtn.dataset.clipId = idStr;
      const pinTitle = item.pinned ? t('clipboard.unpinTitle') : t('clipboard.pinTitle');
      pinBtn.title = pinTitle;
      pinBtn.setAttribute('aria-label', pinTitle);
      pinBtn.appendChild(makePinSvg(item.pinned, 13));

      const delBtn = el('button', 'clip-icon-btn is-danger');
      delBtn.type = 'button';
      delBtn.dataset.clipAction = 'delete';
      delBtn.dataset.clipId = idStr;
      const delTitle = t('clipboard.deleteTitle');
      delBtn.title = delTitle;
      delBtn.setAttribute('aria-label', delTitle);
      delBtn.appendChild(makeCloseSvg(14));

      if (isImage) {
        const ocrBtn = el('button', 'clip-icon-btn is-ocr');
        ocrBtn.type = 'button';
        ocrBtn.dataset.clipAction = 'ocr';
        ocrBtn.dataset.clipId = idStr;
        const ocrTitle = t('clipboard.ocrImageTooltip');
        ocrBtn.title = ocrTitle;
        ocrBtn.setAttribute('aria-label', ocrTitle);
        ocrBtn.appendChild(makeScanTextSvg(13));
        actions.append(ocrBtn, pinBtn, delBtn);
      } else {
        const qrBtn = el('button', 'clip-icon-btn is-qr');
        qrBtn.type = 'button';
        qrBtn.dataset.clipAction = 'qr';
        qrBtn.dataset.clipId = idStr;
        const qrTitle = t('clipboard.qrShowTitle');
        qrBtn.title = qrTitle;
        qrBtn.setAttribute('aria-label', qrTitle);
        qrBtn.appendChild(makeQrSvg(13));

        const toNoteBtn = el('button', 'clip-icon-btn is-note');
        toNoteBtn.type = 'button';
        toNoteBtn.dataset.clipAction = 'note';
        toNoteBtn.dataset.clipId = idStr;
        const toNoteTitle = t('clipboard.sendToNoteTitle');
        toNoteBtn.title = toNoteTitle;
        toNoteBtn.setAttribute('aria-label', toNoteTitle);
        toNoteBtn.appendChild(makeSendToNoteSvg(14));
        actions.append(qrBtn, pinBtn, toNoteBtn, delBtn);
      }

      card.append(bodyCol, actions);
      card.addEventListener('mouseenter', () => {
        if (selectedIdx === idx) return;
        selectedIdx = idx;
        syncSelectedCard();
      });
      listEl.appendChild(card);
    });
  };

  const applySnapshot = (snap) => {
    if (!snap || typeof snap !== 'object') return;
    items = Array.isArray(snap.items) ? snap.items : [];
    paused = Boolean(snap.paused);
    const liveImgIds = new Set(items.filter((i) => i.imageId).map((i) => i.imageId));
    for (const cachedId of Array.from(thumbCache.keys())) {
      if (!liveImgIds.has(cachedId)) thumbCache.delete(cachedId);
    }
    renderList();
  };

  const refresh = async () => {
    try {
      const snap = await invoke('get_clipboard_history');
      applySnapshot(snap);
    } catch {
      // ignore transient IPC error
    }
  };

  const handleKeyDown = (ev) => {
    const filtered = getFilteredItems();
    if (ev.key === 'ArrowDown') {
      if (filtered.length === 0) return false;
      ev.preventDefault();
      selectedIdx = (selectedIdx + 1) % filtered.length;
      syncSelectedCard();
      listEl.children[selectedIdx]?.scrollIntoView({ block: 'nearest' });
      return true;
    }
    if (ev.key === 'ArrowUp') {
      if (filtered.length === 0) return false;
      ev.preventDefault();
      selectedIdx = (selectedIdx - 1 + filtered.length) % filtered.length;
      syncSelectedCard();
      listEl.children[selectedIdx]?.scrollIntoView({ block: 'nearest' });
      return true;
    }
    if (ev.key === 'Enter' && ev.target?.tagName !== 'BUTTON') {
      if (filtered[selectedIdx]) {
        ev.preventDefault();
        copyItem(filtered[selectedIdx], { forceCopyOnly: ev.shiftKey });
        return true;
      }
    }
    return false;
  };

  const stopActionPointer = (ev) => {
    if (ev.target instanceof Element && ev.target.closest('[data-clip-action]')) {
      ev.stopPropagation();
    }
  };
  listEl.addEventListener('pointerdown', stopActionPointer);
  listEl.addEventListener('mousedown', stopActionPointer);
  listEl.addEventListener('click', async (ev) => {
    if (!(ev.target instanceof Element)) return;
    const actBtn = ev.target.closest('[data-clip-action]');
    if (actBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      const action = actBtn.dataset.clipAction;
      const id = String(actBtn.dataset.clipId || '');
      const item = items.find((it) => String(it.id) === id);
      if (action === 'delete') {
        if (item?.imageId) thumbCache.delete(item.imageId);
        try {
          const snap = await invoke('delete_clipboard_item', { id });
          if (snap && Array.isArray(snap.items)) {
            applySnapshot(snap);
          } else {
            items = items.filter((it) => String(it.id) !== id);
            renderList();
          }
        } catch (err) {
          setTempStatus(t('common.errorPrefix', { error: err }));
        }
        return;
      }
      if (action === 'pin') {
        try {
          const snap = await invoke('toggle_pin_clipboard_item', { id });
          applySnapshot(snap);
        } catch (err) {
          setTempStatus(t('common.errorPrefix', { error: err }));
        }
        return;
      }
      if (action === 'qr') {
        if (item && item.kind !== 'image') openQrOverlay(item);
        return;
      }
      if (action === 'note') {
        if (item && typeof onSendToNote === 'function') onSendToNote(item.text);
        return;
      }
      if (action === 'ocr' && item?.imageId) {
        if (actBtn.disabled) return;
        actBtn.disabled = true;
        actBtn.classList.add('is-loading');
        try {
          let lang = 'auto';
          try {
            lang = localStorage.getItem('slate_ocr_lang') || 'auto';
          } catch {
            lang = 'auto';
          }
          const res = await invoke('ocr_clipboard_image', {
            imageId: item.imageId,
            lang,
          });
          if (res?.text) {
            setTempStatus(t('ocr.toastCopied'));
            if (typeof onCopyDone === 'function') onCopyDone({ autoPasted: false });
          } else {
            setTempStatus(t('ocr.toastEmpty'));
          }
        } catch (err) {
          const msg = String(err || '');
          setTempStatus(
            msg.includes('no_ocr_language_installed')
              ? t('ocr.toastNoLang')
              : t('common.errorPrefix', { error: err }),
          );
        } finally {
          actBtn.disabled = false;
          actBtn.classList.remove('is-loading');
        }
      }
      return;
    }

    const cardEl = ev.target.closest('.clip-card');
    if (!cardEl) return;
    const id = String(cardEl.dataset.clipId || '');
    const item = items.find((it) => String(it.id) === id);
    if (item) copyItem(item, { forceCopyOnly: ev.shiftKey });
  });

  searchInput.addEventListener('input', () => {
    query = searchInput.value;
    selectedIdx = 0;
    renderList();
  });

  allBtn.addEventListener('click', () => {
    filter = 'all';
    selectedIdx = 0;
    renderList();
  });

  pinFilterBtn.addEventListener('click', () => {
    filter = 'pinned';
    selectedIdx = 0;
    renderList();
  });

  pauseBtn.addEventListener('click', async () => {
    try {
      const snap = await invoke('set_clipboard_paused', { paused: !paused });
      applySnapshot(snap);
    } catch (err) {
      setTempStatus(t('common.errorPrefix', { error: err }));
    }
  });

  clearBtn.addEventListener('click', async () => {
    try {
      const snap = await invoke('clear_clipboard_history');
      applySnapshot(snap);
    } catch (err) {
      setTempStatus(t('common.errorPrefix', { error: err }));
    }
  });

  renderList();

  return {
    refresh,
    focusSearch: () => requestAnimationFrame(() => searchInput.focus()),
    handleKeyDown,
    handleEscape: () => {
      if (!qrOverlay.hidden) {
        closeQr();
        return true;
      }
      return false;
    },
    closeQr,
    refreshLanguage: () => renderList(),
  };
}
