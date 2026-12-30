import { t, onLanguageChange } from './i18n.js';
import { createChromeIconSvg } from './ui-icons.js';
import { APPS_STORAGE_KEY } from './spaces.js';
import { registerExternalDropTarget, unregisterExternalDropTarget } from './widgets-extra.js';
import { resolveMediaRef } from './utils/asset-url.js';

const ALLOWED_EXTS = new Set(['exe', 'lnk', 'bat', 'cmd', 'msc']);
const DRAG_THRESHOLD = 6;

const controllers = new Map();
const iconDataUrlCache = new Map();
const missingIconPaths = new Set();
const healedAppPaths = new Set();
let cachedCatalog = null;
let catalogScanPromise = null;
let activeCtxCleanup = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function getInvoke(helpers) {
  if (typeof helpers?.invoke === 'function') return helpers.invoke;
  const fn = window.__TAURI__?.core?.invoke;
  return typeof fn === 'function' ? (cmd, args = {}) => Promise.resolve(fn(cmd, args)) : null;
}

function normalizePathKey(p) {
  return String(p || '').trim().replace(/^"|"$/g, '').toLowerCase();
}

function getFileExt(p) {
  const clean = String(p || '').trim().replace(/^"|"$/g, '');
  const dot = clean.lastIndexOf('.');
  if (dot < 0 || dot === clean.length - 1) return '';
  return clean.slice(dot + 1).toLowerCase();
}

function generateAppId() {
  return `app-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function normalizeAppEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const path = typeof raw.path === 'string' ? raw.path.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 80) : '';
  if (!path || !name) return null;
  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : generateAppId(),
    name,
    path,
    args: typeof raw.args === 'string' ? raw.args.trim() : '',
    iconPath: typeof raw.iconPath === 'string' ? raw.iconPath.trim() : '',
    customIconPath: typeof raw.customIconPath === 'string' ? raw.customIconPath.trim() : '',
  };
}

function loadAppsStore() {
  try {
    const raw = localStorage.getItem(APPS_STORAGE_KEY);
    if (!raw) return { appsBySpace: {}, appsViewMode: 'grid' };
    const parsed = JSON.parse(raw);
    const appsBySpace = {};
    if (parsed?.appsBySpace && typeof parsed.appsBySpace === 'object') {
      for (const [spaceId, list] of Object.entries(parsed.appsBySpace)) {
        if (!Array.isArray(list)) continue;
        appsBySpace[spaceId] = list.map(normalizeAppEntry).filter(Boolean);
      }
    }
    return {
      appsBySpace,
      appsViewMode: parsed?.appsViewMode === 'compact' ? 'compact' : 'grid',
    };
  } catch {
    return { appsBySpace: {}, appsViewMode: 'grid' };
  }
}

function saveAppsStore(store, spaceId = null) {
  try {
    localStorage.setItem(APPS_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // ignore storage quota errors
  }
  try {
    window.__slateFlushStorage?.();
  } catch {
    // ignore flush errors
  }
  try {
    window.dispatchEvent(new CustomEvent('slate:apps-changed', { detail: { spaceId } }));
  } catch {
    // ignore dispatch errors
  }
}

function getEffectiveIconPath(item) {
  return item?.customIconPath || item?.iconPath || '';
}

async function ensureIconsLoaded(paths, invoke) {
  if (!invoke || !Array.isArray(paths) || paths.length === 0) return false;
  const toLoad = [];
  const seen = new Set();
  for (const raw of paths) {
    const p = String(raw || '').trim();
    if (!p || seen.has(p) || iconDataUrlCache.has(p) || missingIconPaths.has(p)) continue;
    seen.add(p);
    toLoad.push(p);
  }
  if (toLoad.length === 0) return false;

  let loadedAny = false;
  try {
    const map = await invoke('load_app_icons', { paths: toLoad });
    for (const p of toLoad) {
      const url = resolveMediaRef(map && map[p]);
      if (url) {
        iconDataUrlCache.set(p, url);
        loadedAny = true;
      } else {
        missingIconPaths.add(p);
      }
    }
  } catch {
    // keep monochrome SVG fallback
  }
  return loadedAny;
}

function createAppIconNode(iconPath, sizePx = 32) {
  const wrap = el('span', 'apps-icon-box');
  wrap.style.width = `${sizePx}px`;
  wrap.style.height = `${sizePx}px`;
  const url = iconPath ? iconDataUrlCache.get(iconPath) : '';
  if (url) {
    const img = document.createElement('img');
    img.className = 'apps-tile-img';
    img.src = url;
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.draggable = false;
    img.addEventListener(
      'error',
      () => {
        if (iconPath) {
          iconDataUrlCache.delete(iconPath);
          missingIconPaths.add(iconPath);
        }
        wrap.replaceChildren(createChromeIconSvg('app', Math.round(sizePx * 0.62)));
        wrap.classList.add('is-fallback');
      },
      { once: true },
    );
    wrap.appendChild(img);
  } else {
    wrap.classList.add('is-fallback');
    wrap.appendChild(createChromeIconSvg('app', Math.round(sizePx * 0.62)));
  }
  return wrap;
}

function closeContextMenu() {
  if (typeof activeCtxCleanup === 'function') {
    activeCtxCleanup();
    activeCtxCleanup = null;
  }
}

function showAppContextMenu({ event, onLaunch, onEdit, onOpenFolder, onRemove }) {
  closeContextMenu();

  const menu = el('div', 'space-context-menu apps-context-menu');
  menu.setAttribute('role', 'menu');

  const addItem = ({ iconKind, label, danger = false, onClick }) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `space-context-item${danger ? ' is-danger' : ''}`;
    btn.setAttribute('role', 'menuitem');
    btn.append(createChromeIconSvg(iconKind, 13), el('span', '', label));
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeContextMenu();
      onClick?.();
    });
    menu.appendChild(btn);
  };

  addItem({ iconKind: 'play', label: t('apps.ctxLaunch'), onClick: onLaunch });
  addItem({ iconKind: 'rename', label: t('apps.ctxEdit'), onClick: onEdit });
  addItem({ iconKind: 'folder', label: t('apps.ctxOpenFolder'), onClick: onOpenFolder });
  menu.appendChild(el('div', 'space-context-sep'));
  addItem({ iconKind: 'close', label: t('apps.ctxRemove'), danger: true, onClick: onRemove });

  document.body.appendChild(menu);

  const rect = menu.getBoundingClientRect();
  const pad = 10;
  let left = Number(event?.clientX) || 0;
  let top = Number(event?.clientY) || 0;
  if (left + rect.width > window.innerWidth - pad) left = window.innerWidth - rect.width - pad;
  if (top + rect.height > window.innerHeight - pad) top = window.innerHeight - rect.height - pad;
  menu.style.left = `${Math.max(pad, Math.round(left))}px`;
  menu.style.top = `${Math.max(pad, Math.round(top))}px`;

  const onOutside = (e) => {
    if (!menu.contains(e.target)) closeContextMenu();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeContextMenu();
    }
  };
  const onClose = () => closeContextMenu();

  window.addEventListener('pointerdown', onOutside, true);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', onClose);
  window.addEventListener('blur', onClose);

  activeCtxCleanup = () => {
    menu.remove();
    window.removeEventListener('pointerdown', onOutside, true);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', onClose);
    window.removeEventListener('blur', onClose);
  };
}

function openLocalModal({ title, maxWidth = '540px', cardClass = '', render }) {
  const overlay = el('div', 'slate-modal-overlay apps-modal-overlay');
  const card = el('div', `slate-modal-card space-modal-card ${cardClass}`.trim());
  card.style.maxWidth = maxWidth;
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');

  const head = el('div', 'slate-modal-head');
  const titleEl = el('h2', 'slate-modal-title', title);
  const closeBtn = el('button', 'slate-modal-close');
  closeBtn.type = 'button';
  closeBtn.title = t('common.close');
  closeBtn.setAttribute('aria-label', t('common.close'));
  closeBtn.appendChild(createChromeIconSvg('close', 14));
  head.append(titleEl, closeBtn);

  const body = el('div', 'slate-modal-body');
  card.append(head, body);
  overlay.appendChild(card);

  let closed = false;
  let onCloseCb = null;

  const onEsc = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeModal();
    }
  };

  const closeModal = (immediate = false) => {
    if (closed) return;
    closed = true;
    window.removeEventListener('keydown', onEsc, true);
    const finish = () => {
      overlay.remove();
      window.dispatchEvent(new CustomEvent('slate:modal-open', { detail: { open: false } }));
      onCloseCb?.();
    };
    if (immediate) {
      finish();
    } else {
      overlay.classList.add('is-closing');
      setTimeout(finish, 150);
    }
  };

  closeBtn.addEventListener('click', () => closeModal(false));
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeModal(false);
  });
  window.addEventListener('keydown', onEsc, true);

  document.body.appendChild(overlay);
  window.dispatchEvent(new CustomEvent('slate:modal-open', { detail: { open: true } }));

  render(body, closeModal, (fn) => {
    onCloseCb = fn;
  });

  return closeModal;
}

export function cleanupAppsWidget(widgetId) {
  const ctrl = controllers.get(widgetId);
  if (!ctrl) return;
  controllers.delete(widgetId);
  ctrl.dispose();
}

export function renderAppsBody(bodyEl, widget, state, helpers) {
  cleanupAppsWidget(widget.id);

  let disposed = false;
  let activeSpaceId = helpers?.spaceId || state?.spaceId || 'work';
  let toastTimer = null;
  let closeModalFn = null;
  let activeDragCleanup = null;
  const invoke = getInvoke(helpers);
  const cardEl = bodyEl.closest('.workspace-widget');

  const root = el('div', 'apps-root');
  bodyEl.replaceChildren(root);

  // Header
  const header = el('div', 'apps-header');
  const titleGroup = el('div', 'apps-title-group');
  const titleEl = el('span', 'apps-title', t('apps.headerTitle'));
  const countBadge = el('span', 'apps-count-badge', '0');
  titleGroup.append(titleEl, countBadge);

  const controls = el('div', 'apps-header-controls');
  const viewSwitch = el('div', 'apps-view-switch');
  const gridBtn = el('button', 'apps-view-btn');
  gridBtn.type = 'button';
  gridBtn.appendChild(createChromeIconSvg('app', 13));
  const listBtn = el('button', 'apps-view-btn');
  listBtn.type = 'button';
  listBtn.appendChild(createChromeIconSvg('list', 13));
  viewSwitch.append(gridBtn, listBtn);

  const addBtn = el('button', 'apps-add-btn');
  addBtn.type = 'button';
  const addBtnLabel = el('span', '', t('apps.addBtn'));
  addBtn.append(createChromeIconSvg('plus', 13), addBtnLabel);

  controls.append(viewSwitch, addBtn);
  header.append(titleGroup, controls);

  // Content area
  const contentWrap = el('div', 'apps-content');

  // Drop overlay
  const dropOverlay = el('div', 'apps-drop-overlay');
  const dropInner = el('div', 'apps-drop-overlay-inner');
  dropInner.append(createChromeIconSvg('upload', 15), el('span', '', t('apps.dropOverlayText')));
  dropOverlay.appendChild(dropInner);

  // Toast
  const toastEl = el('div', 'apps-toast');
  toastEl.hidden = true;

  root.append(header, contentWrap, dropOverlay, toastEl);

  const showToast = (msg, isError = false) => {
    if (disposed) return;
    if (toastTimer !== null) clearTimeout(toastTimer);
    toastEl.textContent = msg;
    toastEl.classList.toggle('is-error', isError);
    toastEl.hidden = false;
    toastTimer = setTimeout(() => {
      toastTimer = null;
      toastEl.hidden = true;
    }, 3200);
  };

  const getSpaceApps = () => {
    const store = loadAppsStore();
    return { store, list: store.appsBySpace[activeSpaceId] || [] };
  };

  const mutateSpaceApps = (updater) => {
    const store = loadAppsStore();
    const prev = store.appsBySpace[activeSpaceId] || [];
    store.appsBySpace[activeSpaceId] = updater([...prev]);
    saveAppsStore(store, activeSpaceId);
  };

  const healMissingIconsIfNeeded = (list) => {
    if (!invoke) return;
    const toHeal = list.filter(
      (item) =>
        item.iconPath &&
        missingIconPaths.has(item.iconPath) &&
        !healedAppPaths.has(normalizePathKey(item.path)),
    );
    if (toHeal.length === 0) return;

    Promise.all(
      toHeal.map(async (item) => {
        healedAppPaths.add(normalizePathKey(item.path));
        try {
          const resolved = await invoke('resolve_app_entry', { path: item.path });
          if (resolved?.iconPath) {
            missingIconPaths.delete(resolved.iconPath);
            return { id: item.id, iconPath: resolved.iconPath };
          }
        } catch {
          // ignore unresolvable deleted files
        }
        return null;
      }),
    ).then(async (updates) => {
      if (disposed) return;
      const valid = updates.filter(Boolean);
      if (valid.length === 0) return;
      const byId = new Map(valid.map((u) => [u.id, u.iconPath]));
      mutateSpaceApps((listNow) =>
        listNow.map((entry) => (byId.has(entry.id) ? { ...entry, iconPath: byId.get(entry.id) } : entry)),
      );
      await ensureIconsLoaded(
        valid.map((u) => u.iconPath),
        invoke,
      );
      if (!disposed) renderApps();
    });
  };

  const launchEntry = async (item, nodeEl) => {
    if (!invoke || !item?.path) return;
    nodeEl?.classList.add('is-launching');
    setTimeout(() => nodeEl?.classList.remove('is-launching'), 260);
    try {
      await invoke('launch_app', {
        path: item.path,
        args: item.args ? item.args : null,
      });
    } catch (err) {
      const msg = String(err || '');
      if (msg.includes('file_not_found')) {
        showToast(t('apps.errLaunchMissing', { name: item.name }), true);
      } else {
        showToast(t('apps.errLaunchGeneric', { error: msg }), true);
      }
    }
  };

  const openEditModal = (item) => {
    if (closeModalFn) closeModalFn(true);
    let tempCustomIcon = item.customIconPath || '';

    closeModalFn = openLocalModal({
      title: t('apps.editModalTitle'),
      maxWidth: '420px',
      cardClass: 'apps-edit-modal',
      render: (body, closeModal, setOnClose) => {
        setOnClose(() => {
          closeModalFn = null;
        });

        const form = el('form', 'space-modal-form');
        const scroll = el('div', 'space-modal-scroll');

        // Icon preview & controls
        const iconSec = el('div', 'slate-modal-section');
        iconSec.appendChild(el('div', 'slate-section-label', t('apps.editIconLabel')));
        const iconRow = el('div', 'apps-edit-icon-row');
        const previewHost = el('div', 'apps-edit-icon-preview');
        const iconBtns = el('div', 'apps-edit-icon-btns');
        const pickIconBtn = el('button', 'slate-btn slate-btn-sm', t('apps.editPickIconBtn'));
        pickIconBtn.type = 'button';
        const resetIconBtn = el('button', 'slate-btn slate-btn-sm', t('apps.editResetIconBtn'));
        resetIconBtn.type = 'button';
        iconBtns.append(pickIconBtn, resetIconBtn);
        iconRow.append(previewHost, iconBtns);
        iconSec.appendChild(iconRow);

        const refreshPreview = () => {
          previewHost.replaceChildren(createAppIconNode(tempCustomIcon || item.iconPath, 42));
          resetIconBtn.disabled = !tempCustomIcon;
        };
        refreshPreview();

        pickIconBtn.addEventListener('click', async () => {
          if (!invoke) return;
          try {
            const cachedPath = await invoke('pick_custom_app_icon');
            if (!cachedPath) return;
            tempCustomIcon = cachedPath;
            missingIconPaths.delete(cachedPath);
            await ensureIconsLoaded([cachedPath], invoke);
            refreshPreview();
          } catch (err) {
            showToast(t('apps.errPickFailed', { error: String(err || '') }), true);
          }
        });

        resetIconBtn.addEventListener('click', () => {
          tempCustomIcon = '';
          refreshPreview();
        });

        // Name
        const nameSec = el('div', 'slate-modal-section');
        nameSec.appendChild(el('label', 'slate-section-label', t('apps.editNameLabel')));
        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.className = 'slate-input';
        nameInput.maxLength = 80;
        nameInput.value = item.name;
        nameSec.appendChild(nameInput);

        // Args
        const argsSec = el('div', 'slate-modal-section');
        argsSec.appendChild(el('label', 'slate-section-label', t('apps.editArgsLabel')));
        const argsInput = document.createElement('input');
        argsInput.type = 'text';
        argsInput.className = 'slate-input';
        argsInput.placeholder = t('apps.editArgsPlaceholder');
        argsInput.value = item.args || '';
        argsSec.appendChild(argsInput);

        // Footer
        const statusEl = el('div', 'slate-modal-status');
        nameInput.addEventListener('input', () => {
          if (statusEl.textContent) statusEl.textContent = '';
        });
        const footer = el('div', 'space-modal-footer');
        const cancelBtn = el('button', 'slate-btn', t('common.cancel'));
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => closeModal(false));
        const saveBtn = el('button', 'slate-btn slate-btn-primary', t('common.save'));
        saveBtn.type = 'submit';
        footer.append(statusEl, cancelBtn, saveBtn);

        scroll.append(iconSec, nameSec, argsSec);
        form.append(scroll, footer);
        form.addEventListener('submit', (e) => {
          e.preventDefault();
          const nextName = nameInput.value.trim().slice(0, 80);
          if (!nextName) {
            statusEl.textContent = t('apps.errNameRequired');
            nameInput.focus();
            return;
          }
          mutateSpaceApps((list) =>
            list.map((entry) =>
              entry.id === item.id
                ? {
                    ...entry,
                    name: nextName,
                    args: argsInput.value.trim(),
                    customIconPath: tempCustomIcon,
                  }
                : entry,
            ),
          );
          closeModal(false);
        });

        body.appendChild(form);
        requestAnimationFrame(() => nameInput.focus());
      },
    });
  };

  const addPathsAsApps = async (paths) => {
    if (!invoke || !Array.isArray(paths) || paths.length === 0) return;
    const valid = [];
    let rejected = 0;
    for (const raw of paths) {
      const clean = String(raw || '').trim();
      if (!clean) continue;
      if (ALLOWED_EXTS.has(getFileExt(clean))) valid.push(clean);
      else rejected += 1;
    }
    if (valid.length === 0) {
      if (rejected > 0) showToast(t('apps.errUnsupportedDrop'), true);
      return;
    }

    const { list: currentList } = getSpaceApps();
    const existingKeys = new Set(currentList.map((e) => normalizePathKey(e.path)));
    const resolvedEntries = [];
    let dupes = 0;

    for (const filePath of valid) {
      const key = normalizePathKey(filePath);
      if (existingKeys.has(key)) {
        dupes += 1;
        continue;
      }
      try {
        const res = await invoke('resolve_app_entry', { path: filePath });
        if (res?.path && res?.name) {
          existingKeys.add(normalizePathKey(res.path));
          resolvedEntries.push(
            normalizeAppEntry({
              id: generateAppId(),
              name: res.name,
              path: res.path,
              args: '',
              iconPath: res.iconPath || '',
              customIconPath: '',
            }),
          );
        }
      } catch (err) {
        showToast(t('apps.errPickFailed', { error: String(err || '') }), true);
      }
    }

    if (resolvedEntries.length > 0) {
      const filtered = resolvedEntries.filter(Boolean);
      mutateSpaceApps((list) => [...list, ...filtered]);
      await ensureIconsLoaded(
        filtered.map((e) => e.iconPath).filter(Boolean),
        invoke,
      );
      if (!disposed) renderApps();
      showToast(t('apps.addedCountToast', { count: filtered.length }));
    } else if (dupes > 0) {
      showToast(t('apps.alreadyAddedToast'));
    } else if (rejected > 0) {
      showToast(t('apps.errUnsupportedDrop'), true);
    }
  };

  const pickExecutableManually = async () => {
    if (!invoke) return;
    try {
      const picked = await invoke('pick_app_executable');
      if (picked) await addPathsAsApps([picked]);
    } catch (err) {
      showToast(t('apps.errPickFailed', { error: String(err || '') }), true);
    }
  };

  const openAddAppModal = () => {
    if (closeModalFn) closeModalFn(true);

    closeModalFn = openLocalModal({
      title: t('apps.catalogModalTitle'),
      maxWidth: '560px',
      cardClass: 'apps-catalog-modal',
      render: (body, closeModal, setOnClose) => {
        let modalClosed = false;
        setOnClose(() => {
          modalClosed = true;
          closeModalFn = null;
        });

        const searchBar = el('div', 'apps-catalog-searchbar');
        const searchWrap = el('div', 'apps-search-field');
        searchWrap.appendChild(createChromeIconSvg('search', 14));
        const searchInput = document.createElement('input');
        searchInput.type = 'text';
        searchInput.className = 'apps-search-input';
        searchInput.placeholder = t('apps.searchPlaceholder');
        searchWrap.appendChild(searchInput);

        const refreshBtn = el('button', 'slate-btn slate-btn-sm apps-refresh-btn');
        refreshBtn.type = 'button';
        refreshBtn.title = t('apps.refreshBtn');
        refreshBtn.setAttribute('aria-label', t('apps.refreshBtn'));
        refreshBtn.append(createChromeIconSvg('reset', 13), el('span', '', t('apps.refreshBtn')));
        searchBar.append(searchWrap, refreshBtn);

        const scrollList = el('div', 'apps-catalog-scroll');

        const footer = el('div', 'space-modal-footer apps-catalog-footer');
        const pickBtn = el('button', 'slate-btn apps-pick-file-btn');
        pickBtn.type = 'button';
        pickBtn.append(createChromeIconSvg('folder', 13), el('span', '', t('apps.pickFileBtn')));
        const doneBtn = el('button', 'slate-btn slate-btn-primary', t('common.done'));
        doneBtn.type = 'button';
        footer.append(pickBtn, doneBtn);

        body.append(searchBar, scrollList, footer);

        const renderCatalogRows = () => {
          if (modalClosed) return;
          scrollList.replaceChildren();
          if (!cachedCatalog) {
            const loading = el('div', 'apps-catalog-state', t('apps.scanningText'));
            scrollList.appendChild(loading);
            return;
          }
          const query = searchInput.value.trim().toLowerCase();
          const filtered = query
            ? cachedCatalog.filter((it) => it.name.toLowerCase().includes(query))
            : cachedCatalog;

          if (cachedCatalog.length === 0) {
            scrollList.appendChild(el('div', 'apps-catalog-state', t('apps.catalogEmpty')));
            return;
          }
          if (filtered.length === 0) {
            scrollList.appendChild(el('div', 'apps-catalog-state', t('apps.catalogNoMatches')));
            return;
          }

          const { list: currentApps } = getSpaceApps();
          const addedKeys = new Set(currentApps.map((a) => normalizePathKey(a.path)));

          const frag = document.createDocumentFragment();
          for (const entry of filtered) {
            const key = normalizePathKey(entry.path);
            const isAdded = addedKeys.has(key);
            const row = el('button', `apps-catalog-row${isAdded ? ' is-added' : ''}`);
            row.type = 'button';
            row.title = entry.path;

            const iconNode = createAppIconNode(entry.iconPath || '', 28);
            const meta = el('span', 'apps-catalog-meta');
            meta.appendChild(el('span', 'apps-catalog-name', entry.name));

            const badge = el('span', 'apps-catalog-badge');
            if (isAdded) {
              badge.append(createChromeIconSvg('check', 12), el('span', '', t('apps.addedBadge')));
            } else {
              badge.appendChild(createChromeIconSvg('plus', 13));
            }

            row.append(iconNode, meta, badge);
            row.addEventListener('click', () => {
              const latest = getSpaceApps().list;
              const exists = latest.some((a) => normalizePathKey(a.path) === key);
              if (exists) {
                mutateSpaceApps((list) => list.filter((a) => normalizePathKey(a.path) !== key));
              } else {
                const rec = normalizeAppEntry({
                  id: generateAppId(),
                  name: entry.name,
                  path: entry.path,
                  args: '',
                  iconPath: entry.iconPath || '',
                  customIconPath: '',
                });
                if (rec) mutateSpaceApps((list) => [...list, rec]);
              }
              renderCatalogRows();
            });
            frag.appendChild(row);
          }
          scrollList.appendChild(frag);
        };

        const runScan = async (force = false) => {
          if (!invoke) {
            cachedCatalog = [];
            renderCatalogRows();
            return;
          }
          if (force || !cachedCatalog) {
            if (force) cachedCatalog = null;
            refreshBtn.disabled = true;
            renderCatalogRows();
            try {
              if (force || !catalogScanPromise) {
                catalogScanPromise = invoke('scan_installed_apps').finally(() => {
                  catalogScanPromise = null;
                });
              }
              const list = await catalogScanPromise;
              cachedCatalog = Array.isArray(list) ? list : [];
              await ensureIconsLoaded(
                cachedCatalog.map((e) => e.iconPath).filter(Boolean),
                invoke,
              );
            } catch {
              cachedCatalog = [];
            } finally {
              refreshBtn.disabled = false;
            }
          }
          renderCatalogRows();
        };

        searchInput.addEventListener('input', renderCatalogRows);
        refreshBtn.addEventListener('click', () => runScan(true));
        pickBtn.addEventListener('click', async () => {
          await pickExecutableManually();
          renderCatalogRows();
        });
        doneBtn.addEventListener('click', () => closeModal(false));

        runScan(false);
        requestAnimationFrame(() => searchInput.focus());
      },
    });
  };

  const attachItemDragHandlers = (containerEl, items) => {
    activeDragCleanup?.();
    activeDragCleanup = null;
    if (!containerEl || items.length <= 1) return;

    let dragState = null;
    let clickSuppressTimer = null;

    const suppressNextClick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (clickSuppressTimer !== null) {
        clearTimeout(clickSuppressTimer);
        clickSuppressTimer = null;
      }
    };

    const scheduleClickSuppress = () => {
      if (clickSuppressTimer !== null) {
        clearTimeout(clickSuppressTimer);
        window.removeEventListener('click', suppressNextClick, { capture: true });
      }
      window.addEventListener('click', suppressNextClick, { capture: true, once: true });
      clickSuppressTimer = setTimeout(() => {
        clickSuppressTimer = null;
        window.removeEventListener('click', suppressNextClick, { capture: true });
      }, 0);
    };

    const clearDragVisuals = () => {
      containerEl.querySelectorAll('.apps-item').forEach((n) => {
        n.style.transform = '';
        n.classList.remove('is-dragging', 'is-drop-target');
      });
      containerEl.classList.remove('is-reordering');
    };

    const findTargetIndex = (clientX, clientY, fromIdx) => {
      const nodes = Array.from(containerEl.querySelectorAll('.apps-item'));
      let hit = -1;
      for (let i = 0; i < nodes.length; i += 1) {
        if (i === fromIdx) continue;
        const r = nodes[i].getBoundingClientRect();
        if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) {
          hit = i;
          break;
        }
      }
      return hit;
    };

    const onPointerDown = (e) => {
      if (e.button !== 0 || e.isPrimary === false) return;
      const itemEl = e.target?.closest?.('.apps-item');
      if (!itemEl || !containerEl.contains(itemEl)) return;
      const fromIdx = Number(itemEl.dataset.index);
      if (!Number.isInteger(fromIdx) || fromIdx < 0 || fromIdx >= items.length) return;
      dragState = {
        pointerId: e.pointerId,
        itemEl,
        fromIdx,
        targetIdx: -1,
        startX: e.clientX,
        startY: e.clientY,
        active: false,
      };
    };

    const onPointerMove = (e) => {
      if (!dragState || e.pointerId !== dragState.pointerId) return;
      const dx = e.clientX - dragState.startX;
      const dy = e.clientY - dragState.startY;
      if (!dragState.active) {
        if (Math.hypot(dx, dy) <= DRAG_THRESHOLD) return;
        dragState.active = true;
        closeContextMenu();
        containerEl.classList.add('is-reordering');
        dragState.itemEl.classList.add('is-dragging');
        try {
          containerEl.setPointerCapture(dragState.pointerId);
        } catch {
          // ignore capture error
        }
      }
      dragState.itemEl.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(1.04)`;
      const nextTarget = findTargetIndex(e.clientX, e.clientY, dragState.fromIdx);
      if (nextTarget !== dragState.targetIdx) {
        containerEl.querySelectorAll('.apps-item.is-drop-target').forEach((n) => {
          n.classList.remove('is-drop-target');
        });
        dragState.targetIdx = nextTarget;
        if (nextTarget >= 0) {
          const targetEl = containerEl.querySelector(`.apps-item[data-index="${nextTarget}"]`);
          targetEl?.classList.add('is-drop-target');
        }
      }
    };

    const finishDrag = (commit) => {
      if (!dragState) return;
      const st = dragState;
      dragState = null;
      try {
        if (!containerEl.hasPointerCapture || containerEl.hasPointerCapture(st.pointerId)) {
          containerEl.releasePointerCapture(st.pointerId);
        }
      } catch {
        // ignore release error
      }
      if (!st.active) return;
      scheduleClickSuppress();
      clearDragVisuals();
      if (commit && st.targetIdx >= 0 && st.targetIdx !== st.fromIdx) {
        mutateSpaceApps((list) => {
          if (st.fromIdx >= list.length || st.targetIdx >= list.length) return list;
          const [moved] = list.splice(st.fromIdx, 1);
          list.splice(st.targetIdx, 0, moved);
          return list;
        });
      }
    };

    const onPointerUp = (e) => {
      if (!dragState || e.pointerId !== dragState.pointerId) return;
      finishDrag(true);
    };

    const onPointerCancel = (e) => {
      if (!dragState || e.pointerId !== dragState.pointerId) return;
      finishDrag(false);
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape' && dragState?.active) {
        e.preventDefault();
        finishDrag(false);
      }
    };

    containerEl.addEventListener('pointerdown', onPointerDown);
    containerEl.addEventListener('pointermove', onPointerMove);
    containerEl.addEventListener('pointerup', onPointerUp);
    containerEl.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('keydown', onKeyDown, true);

    activeDragCleanup = () => {
      if (clickSuppressTimer !== null) {
        clearTimeout(clickSuppressTimer);
        clickSuppressTimer = null;
        window.removeEventListener('click', suppressNextClick, { capture: true });
      }
      clearDragVisuals();
      containerEl.removeEventListener('pointerdown', onPointerDown);
      containerEl.removeEventListener('pointermove', onPointerMove);
      containerEl.removeEventListener('pointerup', onPointerUp);
      containerEl.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  };

  const syncStrings = () => {
    titleEl.textContent = t('apps.headerTitle');
    addBtnLabel.textContent = t('apps.addBtn');
    gridBtn.title = t('apps.viewGridTitle');
    gridBtn.setAttribute('aria-label', t('apps.viewGridTitle'));
    listBtn.title = t('apps.viewCompactTitle');
    listBtn.setAttribute('aria-label', t('apps.viewCompactTitle'));
    dropInner.lastChild.textContent = t('apps.dropOverlayText');
  };

  const renderApps = () => {
    if (disposed) return;
    activeDragCleanup?.();
    activeDragCleanup = null;

    const { store, list } = getSpaceApps();
    const viewMode = store.appsViewMode;
    countBadge.textContent = String(list.length);
    gridBtn.classList.toggle('is-active', viewMode === 'grid');
    listBtn.classList.toggle('is-active', viewMode === 'compact');

    contentWrap.replaceChildren();

    if (list.length === 0) {
      const empty = el('div', 'apps-empty');
      const icon = el('div', 'apps-empty-icon');
      icon.appendChild(createChromeIconSvg('app', 24));
      const eTitle = el('div', 'apps-empty-title', t('apps.emptyTitle'));
      const eDesc = el('div', 'apps-empty-desc', t('apps.emptyDesc'));
      const actions = el('div', 'apps-empty-actions');
      const pickCatalogBtn = el('button', 'slate-btn slate-btn-primary slate-btn-sm', t('apps.emptyPickInstalled'));
      pickCatalogBtn.type = 'button';
      pickCatalogBtn.addEventListener('click', openAddAppModal);
      const pickFileBtn = el('button', 'slate-btn slate-btn-sm', t('apps.emptyPickFile'));
      pickFileBtn.type = 'button';
      pickFileBtn.addEventListener('click', pickExecutableManually);
      actions.append(pickCatalogBtn, pickFileBtn);
      empty.append(icon, eTitle, eDesc, actions);
      contentWrap.appendChild(empty);
      return;
    }

    const listEl = el('div', viewMode === 'compact' ? 'apps-list' : 'apps-grid');
    list.forEach((item, idx) => {
      const btn = el('button', `apps-item ${viewMode === 'compact' ? 'apps-row' : 'apps-tile'}`);
      btn.type = 'button';
      btn.dataset.index = String(idx);
      btn.dataset.appId = item.id;
      btn.title = item.args ? `${item.name}\n${item.path} ${item.args}` : `${item.name}\n${item.path}`;

      const iconNode = createAppIconNode(getEffectiveIconPath(item), viewMode === 'compact' ? 22 : 36);
      const label = el('span', 'apps-item-name', item.name);
      btn.append(iconNode, label);

      btn.addEventListener('click', () => launchEntry(item, btn));
      btn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        showAppContextMenu({
          event: e,
          onLaunch: () => launchEntry(item, btn),
          onEdit: () => openEditModal(item),
          onOpenFolder: async () => {
            if (!invoke) return;
            try {
              await invoke('open_app_folder', { path: item.path });
            } catch (err) {
              showToast(t('apps.errOpenFolder', { error: String(err || '') }), true);
            }
          },
          onRemove: () => {
            mutateSpaceApps((prev) => prev.filter((a) => a.id !== item.id));
          },
        });
      });

      listEl.appendChild(btn);
    });
    contentWrap.appendChild(listEl);
    attachItemDragHandlers(listEl, list);

    // Load cached PNG icons lazily in one batched IPC call.
    const pathsToFetch = list.map((it) => getEffectiveIconPath(it)).filter(Boolean);
    ensureIconsLoaded(pathsToFetch, invoke).then((loadedAny) => {
      if (disposed) return;
      if (loadedAny) renderApps();
      healMissingIconsIfNeeded(list);
    });
  };

  gridBtn.addEventListener('click', () => {
    const store = loadAppsStore();
    if (store.appsViewMode === 'grid') return;
    store.appsViewMode = 'grid';
    saveAppsStore(store, activeSpaceId);
  });

  listBtn.addEventListener('click', () => {
    const store = loadAppsStore();
    if (store.appsViewMode === 'compact') return;
    store.appsViewMode = 'compact';
    saveAppsStore(store, activeSpaceId);
  });

  addBtn.addEventListener('click', openAddAppModal);

  registerExternalDropTarget(widget.id, {
    widget,
    cardEl,
    dropzoneEl: root,
    addPaths: (paths) => {
      addPathsAsApps(paths);
    },
  });

  const onAppsChanged = (e) => {
    const changedSpace = e?.detail?.spaceId;
    if (!changedSpace || changedSpace === activeSpaceId) {
      renderApps();
    }
  };
  const onWorkspaceChanged = (e) => {
    const nextSpaceId = e?.detail?.spaceId;
    if (helpers?.spaceId && nextSpaceId && nextSpaceId === helpers.spaceId && activeSpaceId !== nextSpaceId) {
      activeSpaceId = nextSpaceId;
      renderApps();
    }
  };
  const offLang = onLanguageChange(() => {
    if (disposed) return false;
    syncStrings();
    renderApps();
    return true;
  });

  window.addEventListener('slate:apps-changed', onAppsChanged);
  window.addEventListener('slate:workspace-changed', onWorkspaceChanged);

  syncStrings();
  renderApps();

  controllers.set(widget.id, {
    dispose: () => {
      disposed = true;
      if (toastTimer !== null) {
        clearTimeout(toastTimer);
        toastTimer = null;
      }
      activeDragCleanup?.();
      activeDragCleanup = null;
      closeContextMenu();
      if (closeModalFn) {
        closeModalFn(true);
        closeModalFn = null;
      }
      unregisterExternalDropTarget(widget.id);
      offLang?.();
      window.removeEventListener('slate:apps-changed', onAppsChanged);
      window.removeEventListener('slate:workspace-changed', onWorkspaceChanged);
    },
  });
}
