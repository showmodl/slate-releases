import { t, onLanguageChange } from './i18n.js';
import { createWidgetIconSvg, createChromeIconSvg } from './ui-icons.js';
import { SPACE_WIDGET_GROUPS, isPureGamesSpaceById } from './spaces.js';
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
export const DISABLED_MODULES_KEY = 'slate_disabled_modules';

// Single declarative catalog shared by Windows drawer and Settings > Modules.
export const WIDGET_MODULE_GROUPS = SPACE_WIDGET_GROUPS;

const KNOWN_MODULE_TYPES = new Set(
  WIDGET_MODULE_GROUPS.flatMap((group) => group.items.map((item) => item.type)),
);

export function getDisabledModules() {
  try {
    const raw = localStorage.getItem(DISABLED_MODULES_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter((id) => typeof id === 'string' && KNOWN_MODULE_TYPES.has(id)),
    );
  } catch {
    return new Set();
  }
}

function saveDisabledModules(set) {
  try {
    const arr = Array.from(set).filter((id) => KNOWN_MODULE_TYPES.has(id));
    localStorage.setItem(DISABLED_MODULES_KEY, JSON.stringify(arr));
  } catch {
    // ignore storage failures
  }
  window.dispatchEvent(new CustomEvent('slate:modules-changed'));
}

export function setModuleEnabled(type, enabled) {
  if (!KNOWN_MODULE_TYPES.has(type)) return;
  const disabled = getDisabledModules();
  if (enabled) disabled.delete(type);
  else disabled.add(type);
  // Disabling only hides the module from the Windows panel; saved data stays intact.
  saveDisabledModules(disabled);
}

export function enableAllModules() {
  saveDisabledModules(new Set());
}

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
  const addGroupsEl = document.getElementById('widgets-add-groups');
  const openListEl = document.getElementById('widgets-open-list');
  const cascadeBtn = document.getElementById('widgets-btn-cascade');
  const minAllBtn = document.getElementById('widgets-btn-min-all');

  if (!drawerEl || !edgeTriggerEl || !openListEl || !addGroupsEl) return;

  const state = loadState();
  let isOpen = false;
  let sidebarAwaitingHover = false;
  let isModalOpen = false;
  let isLayoutDragging = false;
  let extraGroupExpanded = false;
  let edgeTimer = null;
  let autoCloseTimer = null;

  const isWorkTab = () => {
    const id = typeof getActiveSpaceId === 'function' ? getActiveSpaceId() : 'games';
    return Boolean(id && !isPureGamesSpaceById(id));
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

  const renderModuleGroups = () => {
    const spaceId = typeof getActiveSpaceId === 'function' ? getActiveSpaceId() : 'games';
    const disabled = getDisabledModules();
    const openCounts = new Map();
    if (spaceId && !isPureGamesSpaceById(spaceId)) {
      for (const win of getSpaceWindowsSnapshot(spaceId)) {
        openCounts.set(win.type, (openCounts.get(win.type) || 0) + 1);
      }
    }

    addGroupsEl.replaceChildren();
    let visibleGroupCount = 0;

    for (const group of WIDGET_MODULE_GROUPS) {
      const enabledItems = group.items.filter((item) => !disabled.has(item.type));
      if (enabledItems.length === 0) continue;
      visibleGroupCount += 1;

      const groupEl = document.createElement('div');
      groupEl.className = 'widgets-drawer-section widgets-group';

      const gridEl = document.createElement('div');
      gridEl.className = 'widgets-add-grid';

      if (group.collapsible) {
        groupEl.classList.add('is-collapsible');
        const toggleHead = document.createElement('button');
        toggleHead.type = 'button';
        toggleHead.className = `widgets-group-toggle${extraGroupExpanded ? ' is-expanded' : ''}`;
        toggleHead.setAttribute('aria-expanded', String(extraGroupExpanded));

        const lbl = document.createElement('span');
        lbl.className = 'widgets-group-toggle-label';
        lbl.textContent = t(group.labelKey);

        const meta = document.createElement('span');
        meta.className = 'widgets-group-toggle-meta';
        const countEl = document.createElement('span');
        countEl.className = 'widgets-group-count';
        countEl.textContent = String(enabledItems.length);
        const chevEl = document.createElement('span');
        chevEl.className = 'widgets-group-chevron';
        chevEl.setAttribute('aria-hidden', 'true');
        chevEl.textContent = '▾';
        meta.append(countEl, chevEl);

        toggleHead.append(lbl, meta);
        gridEl.hidden = !extraGroupExpanded;
        toggleHead.addEventListener('click', () => {
          extraGroupExpanded = !extraGroupExpanded;
          toggleHead.classList.toggle('is-expanded', extraGroupExpanded);
          toggleHead.setAttribute('aria-expanded', String(extraGroupExpanded));
          gridEl.hidden = !extraGroupExpanded;
        });
        groupEl.appendChild(toggleHead);
      } else {
        const labelEl = document.createElement('div');
        labelEl.className = 'widgets-section-label';
        labelEl.textContent = t(group.labelKey);
        groupEl.appendChild(labelEl);
      }

      for (const item of enabledItems) {
        const tile = document.createElement('button');
        tile.type = 'button';
        tile.className = 'widgets-add-tile';
        tile.dataset.widgetType = item.type;

        const iconEl = document.createElement('span');
        iconEl.className = 'tile-icon';
        iconEl.replaceChildren(createWidgetIconSvg(item.type, 15));

        const lblEl = document.createElement('span');
        lblEl.className = 'tile-label';
        lblEl.textContent = t(item.labelKey);

        tile.append(iconEl, lblEl);

        if ((openCounts.get(item.type) || 0) > 0) {
          const dot = document.createElement('span');
          dot.className = 'tile-open-dot';
          dot.setAttribute('aria-hidden', 'true');
          tile.appendChild(dot);
        }

        tile.addEventListener('click', () => {
          const activeSpace = typeof getActiveSpaceId === 'function' ? getActiveSpaceId() : null;
          if (!activeSpace || activeSpace === 'games') return;
          addWidgetToSpace(activeSpace, item.type);
          renderOpenWindows();
          renderModuleGroups();
          if (!state.pinned) closeDrawer();
        });

        gridEl.appendChild(tile);
      }

      groupEl.appendChild(gridEl);
      addGroupsEl.appendChild(groupEl);
    }

    if (visibleGroupCount === 0) {
      const emptyBox = document.createElement('div');
      emptyBox.className = 'widgets-all-hidden';
      const hint = document.createElement('div');
      hint.className = 'widgets-all-hidden-text';
      hint.textContent = t('drawer.allModulesDisabled');
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'slate-btn slate-btn-sm slate-btn-primary';
      openBtn.textContent = t('drawer.openModuleSettingsBtn');
      openBtn.addEventListener('click', () => {
        if (!state.pinned) closeDrawer();
        window.dispatchEvent(new CustomEvent('slate:open-settings', { detail: { focusModules: true } }));
      });
      emptyBox.append(hint, openBtn);
      addGroupsEl.appendChild(emptyBox);
    }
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
      renameBtn.replaceChildren(createChromeIconSvg('rename', 12));
      renameBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        startInlineRename();
      });

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'widgets-open-close';
      removeBtn.title = t('widgetsDrawer.closeWindowTitle');
      removeBtn.replaceChildren(createChromeIconSvg('close', 12));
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
    renderModuleGroups();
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
    sidebarAwaitingHover = false;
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
    sidebarAwaitingHover = false;
    saveState(state);
    syncUiFlags();
    emitDrawerState();
    setTimeout(() => window.dispatchEvent(new CustomEvent('slate:layout-changed')), 255);
  });

  cascadeBtn?.addEventListener('click', () => {
    const spaceId = typeof getActiveSpaceId === 'function' ? getActiveSpaceId() : null;
    if (!spaceId || isPureGamesSpaceById(spaceId)) return;
    cascadeSpaceWindows(spaceId);
    if (!state.pinned) closeDrawer();
  });

  minAllBtn?.addEventListener('click', () => {
    const spaceId = typeof getActiveSpaceId === 'function' ? getActiveSpaceId() : null;
    if (!spaceId || isPureGamesSpaceById(spaceId)) return;
    minimizeAllSpaceWindows(spaceId);
    renderOpenWindows();
  });

  drawerEl.addEventListener('pointerenter', () => {
    if (sidebarAwaitingHover) {
      sidebarAwaitingHover = false;
      clearTimers();
    }
  });

  window.addEventListener('mousemove', (e) => {
    if (!isOpen || state.pinned || isModalOpen || isLayoutDragging || sidebarAwaitingHover) {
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
          if (isOpen && !state.pinned && !isModalOpen && !isLayoutDragging && !sidebarAwaitingHover) {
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
      toggleBtn?.contains(e.target) ||
      e.target?.closest?.('.workspace-empty-btn')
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

  const syncAll = () => {
    renderModuleGroups();
    renderOpenWindows();
  };

  window.addEventListener('slate:windows-updated', syncAll);
  window.addEventListener('slate:widget-removed', syncAll);
  window.addEventListener('slate:modules-changed', renderModuleGroups);
  onLanguageChange(() => {
    renderModuleGroups();
    if (!openListEl.querySelector('.widgets-open-input')) {
      renderOpenWindows();
    }
  });

  window.addEventListener('slate:workspace-changed', () => {
    clearTimers();
    sidebarAwaitingHover = false;
    if (!isWorkTab()) {
      isOpen = false;
      drawerEl.classList.remove('is-open');
      syncUiFlags();
      emitDrawerState();
      return;
    }

    syncAll();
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

  window.addEventListener('slate:open-widgets-drawer', () => {
    clearTimers();
    openDrawer();
    if (isOpen && !state.pinned) {
      sidebarAwaitingHover = true;
    }
  });

  syncUiFlags();
  syncAll();
  if (isWorkTab() && state.pinned) {
    requestAnimationFrame(() => openDrawer());
  }
}
