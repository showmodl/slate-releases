import { t, onLanguageChange } from './i18n.js';
import { createWidgetIconSvg, createChromeIconSvg } from './ui-icons.js';

export const LINKS_STORAGE_KEY = 'slate_links_v1';

const controllers = new Map();

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function makeId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

// Offline-safe URL normalizer: allows only http:// and https://, auto-prepends https:// for bare domains.
export function normalizeSafeUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  if (/^(javascript|data|vbscript|file|blob):/i.test(trimmed)) return null;
  if (/\s/.test(trimmed)) return null;

  let candidate = trimmed;
  if (!/^https?:\/\//i.test(candidate)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(candidate)) return null;
    if (!candidate.includes('.') && !/^localhost(:\d+)?(\/|$)/i.test(candidate)) return null;
    candidate = `https://${candidate}`;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    const host = parsed.hostname.replace(/^www\./i, '');
    const pathPart = parsed.pathname === '/' ? '' : parsed.pathname;
    const display = `${host}${pathPart}`.slice(0, 120);
    return { url: parsed.toString(), host, display };
  } catch {
    return null;
  }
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
    ta.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

async function readClipboardText(invoke) {
  try {
    if (navigator.clipboard?.readText) {
      const txt = await navigator.clipboard.readText();
      if (typeof txt === 'string' && txt.trim()) return txt.trim();
    }
  } catch {
    // fallback below
  }
  try {
    const snap = await invoke?.('get_clipboard_history');
    const items = Array.isArray(snap?.items) ? snap.items : [];
    const hit = items.find((it) => it?.kind === 'text' && typeof it.text === 'string' && it.text.trim());
    return hit ? hit.text.trim() : '';
  } catch {
    return '';
  }
}

function loadStore() {
  try {
    const raw = localStorage.getItem(LINKS_STORAGE_KEY);
    if (!raw) return { version: 1, collections: [], items: [] };
    const parsed = JSON.parse(raw);
    const collections = Array.isArray(parsed?.collections)
      ? parsed.collections
          .filter((c) => c && typeof c.id === 'string' && typeof c.name === 'string' && c.name.trim())
          .map((c) => ({ id: c.id.trim(), name: c.name.trim().slice(0, 40) }))
      : [];
    const colIds = new Set(collections.map((c) => c.id));
    const items = Array.isArray(parsed?.items)
      ? parsed.items
          .map((it) => {
            if (!it || typeof it !== 'object') return null;
            const norm = normalizeSafeUrl(it.url);
            if (!norm) return null;
            return {
              id: typeof it.id === 'string' && it.id.trim() ? it.id.trim() : makeId('lnk'),
              url: norm.url,
              host: norm.host,
              display: norm.display,
              title: String(it.title || '').trim().slice(0, 120) || norm.host,
              note: String(it.note || '').trim().slice(0, 220),
              collectionId: typeof it.collectionId === 'string' && colIds.has(it.collectionId) ? it.collectionId : null,
              pinned: Boolean(it.pinned),
              createdAt: Number(it.createdAt) || Date.now(),
            };
          })
          .filter(Boolean)
      : [];
    return { version: 1, collections, items };
  } catch {
    return { version: 1, collections: [], items: [] };
  }
}

function saveStore(store, sourceId) {
  try {
    localStorage.setItem(LINKS_STORAGE_KEY, JSON.stringify({
      version: 1,
      collections: store.collections,
      items: store.items,
    }));
  } catch {
    // ignore storage failures
  }
  window.dispatchEvent(new CustomEvent('slate:links-updated', { detail: { sourceId } }));
}

export function normalizeLinksData(rawData) {
  return {
    activeFilter: typeof rawData?.activeFilter === 'string' && rawData.activeFilter ? rawData.activeFilter : 'all',
  };
}

export function cleanupLinksWidget(widgetId) {
  const ctrl = controllers.get(widgetId);
  if (ctrl) {
    ctrl.dispose();
    controllers.delete(widgetId);
  }
}

export function renderLinksBody(bodyEl, widget, _state, helpers) {
  cleanupLinksWidget(widget.id);
  widget.data = normalizeLinksData(widget.data);
  const data = widget.data;
  const invoke = helpers?.invoke || ((cmd, args) => window.__TAURI__?.core?.invoke?.(cmd, args));

  let store = loadStore();
  let searchQuery = '';
  let formOpen = false;
  let editingId = null;
  let newCatOpen = false;
  let copiedId = null;
  let copiedTimer = null;
  let disposed = false;

  const root = el('div', 'lnk-root');

  // Top bar: search + add button
  const topbar = el('div', 'lnk-topbar');
  const searchWrap = el('div', 'lnk-search-wrap');
  const searchIcon = el('span', 'lnk-search-icon');
  searchIcon.appendChild(createChromeIconSvg('search', 13));
  const searchInput = el('input', 'lnk-search-input');
  searchInput.type = 'text';
  searchInput.autocomplete = 'off';
  searchInput.spellcheck = false;
  const searchClear = el('button', 'lnk-search-clear');
  searchClear.type = 'button';
  searchClear.hidden = true;
  searchClear.appendChild(createChromeIconSvg('close', 11));
  searchWrap.append(searchIcon, searchInput, searchClear);

  const addBtn = el('button', 'lnk-add-btn');
  addBtn.type = 'button';
  const addLbl = el('span');
  addBtn.append(createChromeIconSvg('plus', 13), addLbl);
  topbar.append(searchWrap, addBtn);

  // Collections strip
  const catsBar = el('div', 'lnk-cats-bar');

  // Inline new collection row
  const newCatRow = el('form', 'lnk-new-cat-row');
  newCatRow.hidden = true;
  const newCatInput = el('input', 'lnk-input');
  newCatInput.type = 'text';
  newCatInput.maxLength = 40;
  const newCatSave = el('button', 'lnk-mini-btn is-primary');
  newCatSave.type = 'submit';
  const newCatCancel = el('button', 'lnk-mini-btn');
  newCatCancel.type = 'button';
  newCatRow.append(newCatInput, newCatSave, newCatCancel);

  // Add / edit link form
  const form = el('form', 'lnk-form');
  form.hidden = true;
  const formTitle = el('div', 'lnk-form-title');
  const urlRow = el('div', 'lnk-url-row');
  const urlInput = el('input', 'lnk-input');
  urlInput.type = 'text';
  urlInput.placeholder = 'https://example.com';
  const pasteBtn = el('button', 'lnk-mini-btn');
  pasteBtn.type = 'button';
  urlRow.append(urlInput, pasteBtn);

  const titleInput = el('input', 'lnk-input');
  titleInput.type = 'text';
  titleInput.maxLength = 120;

  const colRow = el('div', 'lnk-col-row');
  const colSelect = document.createElement('select');
  colSelect.className = 'lnk-input lnk-select';
  const inlineColInput = el('input', 'lnk-input');
  inlineColInput.type = 'text';
  inlineColInput.maxLength = 40;
  inlineColInput.hidden = true;
  colRow.append(colSelect, inlineColInput);

  const noteInput = el('input', 'lnk-input');
  noteInput.type = 'text';
  noteInput.maxLength = 220;

  const pinLabel = el('label', 'lnk-check-row');
  const pinCheck = document.createElement('input');
  pinCheck.type = 'checkbox';
  const pinText = el('span');
  pinLabel.append(pinCheck, pinText);

  const formErr = el('div', 'lnk-form-error');
  formErr.hidden = true;

  const formActs = el('div', 'lnk-form-actions');
  const cancelBtn = el('button', 'lnk-mini-btn');
  cancelBtn.type = 'button';
  const saveBtn = el('button', 'lnk-mini-btn is-primary');
  saveBtn.type = 'submit';
  formActs.append(cancelBtn, saveBtn);

  form.append(formTitle, urlRow, titleInput, colRow, noteInput, pinLabel, formErr, formActs);

  const listEl = el('div', 'lnk-list');

  root.append(topbar, catsBar, newCatRow, form, listEl);
  bodyEl.replaceChildren(root);

  const ensureCollection = (name) => {
    const clean = name.trim().slice(0, 40);
    if (!clean) return null;
    const existing = store.collections.find((c) => c.name.toLowerCase() === clean.toLowerCase());
    if (existing) return existing.id;
    const id = makeId('col');
    store.collections.push({ id, name: clean });
    return id;
  };

  const syncColSelect = (selectedVal = '') => {
    colSelect.replaceChildren();
    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = t('links.noCollection');
    colSelect.appendChild(noneOpt);
    for (const c of store.collections) {
      const opt = document.createElement('option');
      opt.value = c.id;
      opt.textContent = c.name;
      colSelect.appendChild(opt);
    }
    const newOpt = document.createElement('option');
    newOpt.value = '__new__';
    newOpt.textContent = t('links.newCollectionOption');
    colSelect.appendChild(newOpt);
    colSelect.value = selectedVal;
    inlineColInput.hidden = colSelect.value !== '__new__';
  };

  const openCreateForm = () => {
    editingId = null;
    formOpen = true;
    newCatOpen = false;
    urlInput.value = '';
    titleInput.value = '';
    noteInput.value = '';
    inlineColInput.value = '';
    pinCheck.checked = data.activeFilter === 'fav';
    formErr.hidden = true;
    const initCol = store.collections.some((c) => c.id === data.activeFilter) ? data.activeFilter : '';
    render();
    syncColSelect(initCol);
    requestAnimationFrame(() => urlInput.focus());
  };

  const openEditForm = (item) => {
    editingId = item.id;
    formOpen = true;
    newCatOpen = false;
    urlInput.value = item.url;
    titleInput.value = item.title;
    noteInput.value = item.note || '';
    inlineColInput.value = '';
    pinCheck.checked = Boolean(item.pinned);
    formErr.hidden = true;
    render();
    syncColSelect(item.collectionId || '');
    requestAnimationFrame(() => urlInput.focus());
  };

  const closeForm = () => {
    formOpen = false;
    editingId = null;
    formErr.hidden = true;
    render();
  };

  const renderCollections = () => {
    catsBar.replaceChildren();
    const pinnedCount = store.items.filter((i) => i.pinned).length;
    if (data.activeFilter !== 'all' && data.activeFilter !== 'fav' && !store.collections.some((c) => c.id === data.activeFilter)) {
      data.activeFilter = 'all';
    }

    const addChip = (id, label, count, removable = false) => {
      const chip = el('div', `lnk-cat-chip${data.activeFilter === id ? ' is-active' : ''}`);
      const mainBtn = el('button', 'lnk-cat-main');
      mainBtn.type = 'button';
      mainBtn.append(el('span', '', label), el('span', 'lnk-cat-count', String(count)));
      mainBtn.addEventListener('click', () => {
        data.activeFilter = id;
        helpers?.save?.();
        render();
      });
      chip.appendChild(mainBtn);
      if (removable) {
        const del = el('button', 'lnk-cat-del');
        del.type = 'button';
        del.title = t('links.deleteCollectionTitle');
        del.appendChild(createChromeIconSvg('close', 10));
        del.addEventListener('click', (e) => {
          e.stopPropagation();
          store.collections = store.collections.filter((c) => c.id !== id);
          for (const it of store.items) {
            if (it.collectionId === id) it.collectionId = null;
          }
          if (data.activeFilter === id) data.activeFilter = 'all';
          saveStore(store, widget.id);
          render();
        });
        chip.appendChild(del);
      }
      catsBar.appendChild(chip);
    };

    addChip('all', t('links.filterAll'), store.items.length);
    if (pinnedCount > 0 || data.activeFilter === 'fav') {
      addChip('fav', t('links.filterFavorites'), pinnedCount);
    }
    for (const col of store.collections) {
      const cnt = store.items.filter((i) => i.collectionId === col.id).length;
      addChip(col.id, col.name, cnt, true);
    }

    const plusChip = el('button', 'lnk-cat-add');
    plusChip.type = 'button';
    plusChip.title = t('links.addCollectionTitle');
    plusChip.appendChild(createChromeIconSvg('plus', 11));
    plusChip.addEventListener('click', () => {
      newCatOpen = !newCatOpen;
      newCatInput.value = '';
      render();
      if (newCatOpen) requestAnimationFrame(() => newCatInput.focus());
    });
    catsBar.appendChild(plusChip);
  };

  const renderLinks = () => {
    listEl.replaceChildren();
    const colMap = new Map(store.collections.map((c) => [c.id, c.name]));
    const q = searchQuery.trim().toLowerCase();

    const filtered = store.items
      .filter((it) => {
        if (data.activeFilter === 'fav' && !it.pinned) return false;
        if (data.activeFilter !== 'all' && data.activeFilter !== 'fav' && it.collectionId !== data.activeFilter) {
          return false;
        }
        if (!q) return true;
        const colName = it.collectionId ? (colMap.get(it.collectionId) || '') : '';
        return (
          it.title.toLowerCase().includes(q)
          || it.url.toLowerCase().includes(q)
          || it.host.toLowerCase().includes(q)
          || (it.note || '').toLowerCase().includes(q)
          || colName.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return (b.createdAt || 0) - (a.createdAt || 0);
      });

    if (store.items.length === 0) {
      const empty = el('div', 'lnk-empty');
      empty.append(createWidgetIconSvg('links', 22), el('div', 'lnk-empty-text', t('links.emptyLibrary')));
      listEl.appendChild(empty);
      return;
    }

    if (filtered.length === 0) {
      const empty = el('div', 'lnk-empty');
      empty.append(createChromeIconSvg('search', 20), el('div', 'lnk-empty-text', t('links.emptySearch')));
      if (q || data.activeFilter !== 'all') {
        const resetBtn = el('button', 'lnk-mini-btn', t('links.resetSearchBtn'));
        resetBtn.type = 'button';
        resetBtn.addEventListener('click', () => {
          searchQuery = '';
          searchInput.value = '';
          data.activeFilter = 'all';
          helpers?.save?.();
          render();
        });
        empty.appendChild(resetBtn);
      }
      listEl.appendChild(empty);
      return;
    }

    for (const item of filtered) {
      const card = el('div', `lnk-card${item.pinned ? ' is-pinned' : ''}`);

      const badge = el('div', 'lnk-badge');
      const letter = item.host ? item.host[0].toUpperCase() : '';
      if (letter && /[A-Z0-9]/.test(letter)) {
        badge.textContent = letter;
      } else {
        badge.appendChild(createChromeIconSvg('globe', 14));
      }

      const main = el('div', 'lnk-main');
      const titleBtn = el('button', 'lnk-title-btn', item.title);
      titleBtn.type = 'button';
      titleBtn.title = item.url;
      titleBtn.addEventListener('click', () => {
        invoke?.('open_local_path', { path: item.url })?.catch?.(() => {});
      });

      const sub = el('div', 'lnk-host', item.display || item.host);
      sub.title = item.url;
      main.append(titleBtn, sub);

      if (item.note || item.collectionId) {
        const metaRow = el('div', 'lnk-meta-row');
        if (item.collectionId && colMap.has(item.collectionId)) {
          metaRow.appendChild(el('span', 'lnk-tag', colMap.get(item.collectionId)));
        }
        if (item.note) {
          metaRow.appendChild(el('span', 'lnk-note', item.note));
        }
        main.appendChild(metaRow);
      }

      const acts = el('div', 'lnk-actions');

      const pinBtn = el('button', `lnk-icon-btn lnk-pin-btn${item.pinned ? ' is-pinned' : ''}`);
      pinBtn.type = 'button';
      pinBtn.title = item.pinned ? t('links.unpinTitle') : t('links.pinTitle');
      pinBtn.appendChild(createChromeIconSvg('star', 12));
      pinBtn.addEventListener('click', () => {
        item.pinned = !item.pinned;
        saveStore(store, widget.id);
        render();
      });

      const isCopied = copiedId === item.id;
      const copyBtn = el('button', `lnk-icon-btn${isCopied ? ' is-copied' : ''}`);
      copyBtn.type = 'button';
      copyBtn.title = t('links.copyUrlTitle');
      copyBtn.appendChild(createChromeIconSvg(isCopied ? 'check' : 'copy', 12));
      copyBtn.addEventListener('click', async () => {
        if (await copyText(item.url)) {
          copiedId = item.id;
          if (copiedTimer !== null) clearTimeout(copiedTimer);
          renderLinks();
          copiedTimer = setTimeout(() => {
            copiedTimer = null;
            if (!disposed) {
              copiedId = null;
              renderLinks();
            }
          }, 1400);
        }
      });

      const editBtn = el('button', 'lnk-icon-btn');
      editBtn.type = 'button';
      editBtn.title = t('links.editTitle');
      editBtn.appendChild(createChromeIconSvg('rename', 12));
      editBtn.addEventListener('click', () => openEditForm(item));

      const delBtn = el('button', 'lnk-icon-btn is-danger');
      delBtn.type = 'button';
      delBtn.title = t('links.deleteTitle');
      delBtn.appendChild(createChromeIconSvg('close', 12));
      delBtn.addEventListener('click', () => {
        store.items = store.items.filter((i) => i.id !== item.id);
        saveStore(store, widget.id);
        render();
      });

      acts.append(pinBtn, copyBtn, editBtn, delBtn);
      card.append(badge, main, acts);
      listEl.appendChild(card);
    }
  };

  const render = () => {
    searchInput.placeholder = t('links.searchPlaceholder');
    searchClear.hidden = !searchInput.value;
    addLbl.textContent = t('links.addBtn');

    newCatRow.hidden = !newCatOpen;
    newCatInput.placeholder = t('links.newCollectionPlaceholder');
    newCatSave.textContent = t('links.addCatBtn');
    newCatCancel.textContent = t('common.cancel');

    form.hidden = !formOpen;
    if (formOpen) {
      const curCol = colSelect.value;
      formTitle.textContent = editingId ? t('links.formEditTitle') : t('links.formNewTitle');
      pasteBtn.textContent = t('links.fromClipboardBtn');
      titleInput.placeholder = t('links.titlePlaceholder');
      inlineColInput.placeholder = t('links.newCollectionPlaceholder');
      noteInput.placeholder = t('links.notePlaceholder');
      pinText.textContent = t('links.pinLabel');
      cancelBtn.textContent = t('common.cancel');
      saveBtn.textContent = t('common.save');
      syncColSelect(curCol);
    }

    renderCollections();
    renderLinks();
  };

  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value;
    searchClear.hidden = !searchInput.value;
    renderLinks();
  });

  searchClear.addEventListener('click', () => {
    searchQuery = '';
    searchInput.value = '';
    searchClear.hidden = true;
    renderLinks();
    searchInput.focus();
  });

  addBtn.addEventListener('click', () => {
    if (formOpen && !editingId) closeForm();
    else openCreateForm();
  });

  newCatCancel.addEventListener('click', () => {
    newCatOpen = false;
    render();
  });

  newCatRow.addEventListener('submit', (e) => {
    e.preventDefault();
    const id = ensureCollection(newCatInput.value);
    if (!id) return;
    newCatOpen = false;
    data.activeFilter = id;
    saveStore(store, widget.id);
    helpers?.save?.();
    render();
  });

  colSelect.addEventListener('change', () => {
    inlineColInput.hidden = colSelect.value !== '__new__';
    if (!inlineColInput.hidden) requestAnimationFrame(() => inlineColInput.focus());
  });

  pasteBtn.addEventListener('click', async () => {
    const txt = await readClipboardText(invoke);
    if (!txt) return;
    urlInput.value = txt;
    const norm = normalizeSafeUrl(txt);
    if (norm && !titleInput.value.trim()) {
      titleInput.value = norm.host;
    }
    formErr.hidden = true;
  });

  cancelBtn.addEventListener('click', closeForm);

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const norm = normalizeSafeUrl(urlInput.value);
    if (!norm) {
      formErr.textContent = t('links.errInvalidUrl');
      formErr.hidden = false;
      urlInput.focus();
      return;
    }

    let collectionId = null;
    if (colSelect.value === '__new__') {
      collectionId = ensureCollection(inlineColInput.value);
    } else if (colSelect.value && store.collections.some((c) => c.id === colSelect.value)) {
      collectionId = colSelect.value;
    }

    const title = titleInput.value.trim().slice(0, 120) || norm.host;
    const note = noteInput.value.trim().slice(0, 220);
    const pinned = pinCheck.checked;

    if (editingId) {
      const target = store.items.find((it) => it.id === editingId);
      if (target) {
        target.url = norm.url;
        target.host = norm.host;
        target.display = norm.display;
        target.title = title;
        target.note = note;
        target.collectionId = collectionId;
        target.pinned = pinned;
      }
    } else {
      store.items.unshift({
        id: makeId('lnk'),
        url: norm.url,
        host: norm.host,
        display: norm.display,
        title,
        note,
        collectionId,
        pinned,
        createdAt: Date.now(),
      });
    }

    saveStore(store, widget.id);
    closeForm();
  });

  const onExternal = (ev) => {
    if (disposed || ev?.detail?.sourceId === widget.id) return;
    store = loadStore();
    render();
  };
  window.addEventListener('slate:links-updated', onExternal);

  const offLang = onLanguageChange(() => {
    if (!disposed) render();
  });

  render();

  controllers.set(widget.id, {
    dispose: () => {
      disposed = true;
      if (copiedTimer !== null) clearTimeout(copiedTimer);
      window.removeEventListener('slate:links-updated', onExternal);
      offLang?.();
    },
  });
}
