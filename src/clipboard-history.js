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
}) {
  let items = [];
  let paused = false;
  let query = '';
  let filter = 'all'; // 'all' | 'pinned'
  let selectedIdx = 0;
  let statusTimer = null;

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

  root.append(toolbar, pausedBanner, listEl, statusEl);
  container.replaceChildren(root);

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
      if (q && !String(item.text || '').toLowerCase().includes(q)) return false;
      return true;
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

  const copyItem = async (item) => {
    if (!item) return;
    try {
      await invoke('copy_clipboard_item', { id: item.id, hideMain: false });
      setTempStatus(t('clipboard.copiedStatus'));
      if (typeof onCopyDone === 'function') onCopyDone();
    } catch (err) {
      setTempStatus(t('common.errorPrefix', { error: err }));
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
      const card = el(
        'div',
        `clip-card${item.pinned ? ' is-pinned' : ''}${idx === selectedIdx ? ' is-selected' : ''}`,
      );
      card.setAttribute('role', 'option');
      card.setAttribute('aria-selected', idx === selectedIdx ? 'true' : 'false');
      card.title = item.text;

      const bodyCol = el('div', 'clip-card-body');
      const preview = el('div', 'clip-card-text', item.text);
      const meta = el('div', 'clip-card-meta');
      if (item.pinned) {
        const pinTag = el('span', 'clip-pin-tag');
        pinTag.appendChild(makePinSvg(true, 11));
        meta.appendChild(pinTag);
      }
      meta.append(
        el('span', '', t('clipboard.charsCount', { count: item.charCount || item.text.length })),
        el('span', '', '·'),
        el('span', '', formatRelativeTime(item.createdAtMs)),
      );
      bodyCol.append(preview, meta);

      const actions = el('div', 'clip-card-actions');

      const pinBtn = el('button', `clip-icon-btn${item.pinned ? ' is-pinned' : ''}`);
      pinBtn.type = 'button';
      const pinTitle = item.pinned ? t('clipboard.unpinTitle') : t('clipboard.pinTitle');
      pinBtn.title = pinTitle;
      pinBtn.setAttribute('aria-label', pinTitle);
      pinBtn.appendChild(makePinSvg(item.pinned, 13));
      pinBtn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        try {
          const snap = await invoke('toggle_pin_clipboard_item', { id: item.id });
          applySnapshot(snap);
        } catch (err) {
          setTempStatus(t('common.errorPrefix', { error: err }));
        }
      });

      const toNoteBtn = el('button', 'clip-icon-btn is-note');
      toNoteBtn.type = 'button';
      const toNoteTitle = t('clipboard.sendToNoteTitle');
      toNoteBtn.title = toNoteTitle;
      toNoteBtn.setAttribute('aria-label', toNoteTitle);
      toNoteBtn.appendChild(makeSendToNoteSvg(14));
      toNoteBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (typeof onSendToNote === 'function') onSendToNote(item.text);
      });

      const delBtn = el('button', 'clip-icon-btn is-danger');
      delBtn.type = 'button';
      const delTitle = t('clipboard.deleteTitle');
      delBtn.title = delTitle;
      delBtn.setAttribute('aria-label', delTitle);
      delBtn.appendChild(makeCloseSvg(14));
      delBtn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        try {
          const snap = await invoke('delete_clipboard_item', { id: item.id });
          applySnapshot(snap);
        } catch (err) {
          setTempStatus(t('common.errorPrefix', { error: err }));
        }
      });

      actions.append(pinBtn, toNoteBtn, delBtn);
      card.append(bodyCol, actions);
      card.addEventListener('mouseenter', () => {
        if (selectedIdx === idx) return;
        selectedIdx = idx;
        syncSelectedCard();
      });
      card.addEventListener('click', () => copyItem(item));
      listEl.appendChild(card);
    });
  };

  const applySnapshot = (snap) => {
    if (!snap || typeof snap !== 'object') return;
    items = Array.isArray(snap.items) ? snap.items : [];
    paused = Boolean(snap.paused);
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
        copyItem(filtered[selectedIdx]);
        return true;
      }
    }
    return false;
  };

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
    refreshLanguage: () => renderList(),
  };
}
