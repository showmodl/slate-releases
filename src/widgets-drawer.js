import { t, onLanguageChange } from './i18n.js';
import { createWidgetIconSvg } from './ui-icons.js';
import {
  addWidgetToSpace,
  getSpaceWindowsSnapshot,
  activateSpaceWindow,
  renameSpaceWindow,
  closeSpaceWindow,
  cascadeSpaceWindows,
  minimizeAllSpaceWindows,
} from './workspace-grid.js';

const STORAGE_KEY = 'slate_widgets_drawer';
const DRAWER_WIDTH = 268;

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { pinned: false };
    const parsed = JSON.parse(raw);
    return { pinned: Boolean(parsed?.pinned) };
  } catch {
    return { pinned: false };
  }
}

function saveState(state) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage failures
  }
}

export function initWidgetsDrawer(getActiveSpaceId) {
  const drawerEl = document.getElementById('widgets-drawer');
  const edgeTriggerEl = document.getElementById('widgets-edge-trigger');
  const toggleBtn = document.getElementById('btn-widgets-drawer');
  const pinBtn = document.getElementById('widgets-btn-pin');
  const closeBtn = document.getElementById('widgets-btn-close');
  const openListEl = document.getElementById('widgets-open-list');
  const cascadeBtn = document.getElementById('widgets-btn-cascade');
  const minAllBtn = document.getElementById('widgets-btn-min-all');
  const addTiles = Array.from(document.querySelectorAll('.widgets-add-tile'));

  if (!drawerEl || !edgeTriggerEl || !openListEl) return;

  const state = loadState();
  let isOpen = false;
  let isModalOpen = false;
  let isLayoutDragging = false;
  let edgeTimer = null;
  let autoCloseTimer = null;

  const isWorkTab = () => {
    const id = typeof getActiveSpaceId === 'function' ? getActiveSpaceId() : 'games';
    return Boolean(id && id !== 'games');
  };

  const clearTimers = () => {
    if (edgeTimer !== null) {
      clearTimeout(edgeTimer);
      edgeTimer = null;
    }
    if (autoCloseTimer !== null) {
      clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
  };

  const emitDrawerState = () => {
    window.dispatchEvent(
      new CustomEvent('slate:left-drawer-changed', {
        detail: { open: isOpen, pinned: state.pinned, width: DRAWER_WIDTH },
      }),
    );
  };

  const syncUiFlags = () => {
    const workActive = isWorkTab();
    document.documentElement.style.setProperty('--widgets-drawer-width', `${DRAWER_WIDTH}px`);
    document.body.classList.toggle('widgets-drawer-pinned', workActive && isOpen && state.pinned);
    edgeTriggerEl.hidden = !workActive;
    edgeTriggerEl.classList.toggle('is-hidden', !workActive || isOpen);
    toggleBtn?.classList.toggle('is-active', workActive && isOpen);
    pinBtn?.classList.toggle('is-active', state.pinned);
  };

  const renderOpenWindows = () => {
    const spaceId = typeof getActiveSpaceId === 'function' ? getActiveSpaceId() : 'games';
    openListEl.replaceChildren();
    if (!spaceId || spaceId === 'games') return;

    const windows = getSpaceWindowsSnapshot(spaceId);
    if (windows.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'widgets-open-empty';
      empty.textContent = t('widgetsDrawer.emptyTab');
      openListEl.appendChild(empty);
      return;
    }

    for (const win of windows) {
      const item = document.createElement('div');
      item.className = 'widgets-open-item';
      if (win.focused) item.classList.add('is-focused');
      if (win.minimized) item.classList.add('is-minimized');

      const activateBtn = document.createElement('button');
      activateBtn.type = 'button';
      activateBtn.className = 'widgets-open-main';
      activateBtn.title = win.title;

      const iconEl = document.createElement('span');
      iconEl.className = 'widgets-open-icon';
      iconEl.replaceChildren(createWidgetIconSvg(win.type, 14));

      const nameEl = document.createElement('span');
      nameEl.className = 'widgets-open-name';
      nameEl.textContent = win.title;

      activateBtn.append(iconEl, nameEl);

      if (win.minimized) {
        const badge = document.createElement('span');
        badge.className = 'widgets-open-badge';
        badge.textContent = t('widgetsDrawer.minimizedBadge');
        activateBtn.appendChild(badge);
      }

      activateBtn.addEventListener('click', () => {
        activateSpaceWindow(spaceId, win.id);
        if (!state.pinned) closeDrawer();
      });

      const startInlineRename = () => {
        if (item.dataset.renaming === 'true') return;
        item.dataset.renaming = 'true';
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.className = 'widgets-open-input';
        inp.value = win.title;
        inp.maxLength = 40;
        activateBtn.style.display = 'none';
        item.insertBefore(inp, activateBtn);
        inp.focus();
        inp.select();

        let done = false;
        const commit = (save) => {
          if (done) return;
          done = true;
          delete item.dataset.renaming;
          const next = inp.value.trim();
          inp.remove();
          activateBtn.style.display = '';
          if (save && next && next !== win.title) {
            renameSpaceWindow(spaceId, win.id, next);
          }
        };
        inp.addEventListener('keydown', (ev) => {
          ev.stopPropagation();
          if (ev.key === 'Enter') {
            ev.preventDefault();
            commit(true);
          } else if (ev.key === 'Escape') {
            ev.preventDefault();
            commit(false);
          }
        });
        inp.addEventListener('blur', () => commit(true));
      };

      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'widgets-open-rename';
      renameBtn.title = t('widgetsDrawer.renameWindowTitle');
      renameBtn.textContent = '✎';
      renameBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        startInlineRename();
      });

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'widgets-open-close';
      removeBtn.title = t('widgetsDrawer.closeWindowTitle');
      removeBtn.textContent = '✕';
      removeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeSpaceWindow(spaceId, win.id);
      });

      item.append(activateBtn, renameBtn, removeBtn);
      openListEl.appendChild(item);
    }
  };

  const openDrawer = () => {
    if (!isWorkTab() || isModalOpen) return;
    clearTimers();
    renderOpenWindows();
    if (isOpen) return;

    isOpen = true;
    drawerEl.classList.add('is-open');
    syncUiFlags();
    emitDrawerState();
    if (state.pinned) {
      setTimeout(() => window.dispatchEvent(new CustomEvent('slate:layout-changed')), 250);
    }
  };

  const closeDrawer = () => {
    clearTimers();
    if (!isOpen) return;

    isOpen = false;
    drawerEl.classList.remove('is-open');
    syncUiFlags();
    setTimeout(() => {
      if (!isOpen) {
        emitDrawerState();
        window.dispatchEvent(new CustomEvent('slate:layout-changed'));
      }
    }, 250);
  };

  const toggleDrawer = () => {
    if (!isWorkTab()) return;
    if (isOpen) closeDrawer();
    else openDrawer();
  };

  edgeTriggerEl.addEventListener('mouseenter', () => {
    if (isOpen || !isWorkTab() || isModalOpen || isLayoutDragging) return;
    clearTimeout(edgeTimer);
    edgeTimer = setTimeout(() => {
      edgeTimer = null;
      openDrawer();
    }, 140);
  });

  edgeTriggerEl.addEventListener('mouseleave', () => {
    if (edgeTimer !== null) {
      clearTimeout(edgeTimer);
      edgeTimer = null;
    }
  });

  edgeTriggerEl.addEventListener('click', () => {
    clearTimeout(edgeTimer);
    edgeTimer = null;
    toggleDrawer();
  });

  toggleBtn?.addEventListener('click', toggleDrawer);
  closeBtn?.addEventListener('click', closeDrawer);

  pinBtn?.addEventListener('click', () => {
    state.pinned = !state.pinned;
    saveState(state);
    syncUiFlags();
    emitDrawerState();
    setTimeout(() => window.dispatchEvent(new CustomEvent('slate:layout-changed')), 255);
  });

  addTiles.forEach((tile) => {
    tile.addEventListener('click', () => {
      const spaceId = typeof getActiveSpaceId === 'function' ? getActiveSpaceId() : null;
      const type = tile.dataset.widgetType;
      if (!spaceId || spaceId === 'games' || !type) return;
      addWidgetToSpace(spaceId, type);
      renderOpenWindows();
      if (!state.pinned) closeDrawer();
    });
  });

  cascadeBtn?.addEventListener('click', () => {
    const spaceId = typeof getActiveSpaceId === 'function' ? getActiveSpaceId() : null;
    if (!spaceId || spaceId === 'games') return;
    cascadeSpaceWindows(spaceId);
    if (!state.pinned) closeDrawer();
  });

  minAllBtn?.addEventListener('click', () => {
    const spaceId = typeof getActiveSpaceId === 'function' ? getActiveSpaceId() : null;
    if (!spaceId || spaceId === 'games') return;
    minimizeAllSpaceWindows(spaceId);
    renderOpenWindows();
  });

  window.addEventListener('mousemove', (e) => {
    if (!isOpen || state.pinned || isModalOpen || isLayoutDragging) {
      if (autoCloseTimer !== null) {
        clearTimeout(autoCloseTimer);
        autoCloseTimer = null;
      }
      return;
    }

    if (e.clientX > DRAWER_WIDTH + 20) {
      if (autoCloseTimer === null) {
        autoCloseTimer = setTimeout(() => {
          autoCloseTimer = null;
          if (isOpen && !state.pinned && !isModalOpen && !isLayoutDragging) {
            closeDrawer();
          }
        }, 280);
      }
    } else if (autoCloseTimer !== null) {
      clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
  });

  document.addEventListener('pointerdown', (e) => {
    if (!isOpen || state.pinned || isModalOpen) return;
    if (
      drawerEl.contains(e.target) ||
      edgeTriggerEl.contains(e.target) ||
      toggleBtn?.contains(e.target)
    ) {
      return;
    }
    closeDrawer();
  });

  window.addEventListener(
    'keydown',
    (e) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyW') {
        if (!isWorkTab()) return;
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) toggleDrawer();
        return;
      }

      if (e.key === 'Escape' && isOpen && !state.pinned && !isModalOpen) {
        e.preventDefault();
        closeDrawer();
      }
    },
    true,
  );

  window.addEventListener('slate:windows-updated', renderOpenWindows);
  window.addEventListener('slate:widget-removed', renderOpenWindows);
  onLanguageChange(() => {
    if (!openListEl.querySelector('.widgets-open-input')) {
      renderOpenWindows();
    }
  });

  window.addEventListener('slate:workspace-changed', () => {
    clearTimers();
    if (!isWorkTab()) {
      isOpen = false;
      drawerEl.classList.remove('is-open');
      syncUiFlags();
      emitDrawerState();
      return;
    }

    renderOpenWindows();
    if (state.pinned) {
      isOpen = true;
      drawerEl.classList.add('is-open');
    }
    syncUiFlags();
    emitDrawerState();
    setTimeout(() => window.dispatchEvent(new CustomEvent('slate:layout-changed')), 250);
  });

  window.addEventListener('slate:modal-open', (e) => {
    isModalOpen = Boolean(e.detail?.open);
    if (isModalOpen && isOpen && !state.pinned) {
      closeDrawer();
    }
  });

  window.addEventListener('slate:layout-drag', (e) => {
    isLayoutDragging = Boolean(e.detail?.dragging);
  });

  syncUiFlags();
  renderOpenWindows();
  if (isWorkTab() && state.pinned) {
    requestAnimationFrame(() => openDrawer());
  }
}
