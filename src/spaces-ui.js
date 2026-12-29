import { t } from './i18n.js';
import { createChromeIconSvg, createWidgetIconSvg } from './ui-icons.js';
import {
  SPACE_ICON_LIST,
  SPACE_PRESETS,
  SPACE_WIDGET_GROUPS,
  SPACE_WIDGET_REGISTRY,
  createSpaceIconSvg,
  getSpaceDisplayName,
} from './spaces.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function buildIconPickerGrid(selectedIcon, onSelect) {
  const grid = el('div', 'space-icon-grid');
  grid.setAttribute('role', 'radiogroup');
  const buttons = new Map();

  for (const iconId of SPACE_ICON_LIST) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `space-icon-opt${iconId === selectedIcon ? ' is-selected' : ''}`;
    btn.dataset.icon = iconId;
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', iconId === selectedIcon ? 'true' : 'false');
    btn.title = t(`spaces.icon_${iconId}`);
    btn.setAttribute('aria-label', t(`spaces.icon_${iconId}`));
    btn.appendChild(createSpaceIconSvg(iconId, 16));
    btn.addEventListener('click', () => {
      for (const [id, b] of buttons.entries()) {
        const active = id === iconId;
        b.classList.toggle('is-selected', active);
        b.setAttribute('aria-checked', active ? 'true' : 'false');
      }
      onSelect(iconId);
    });
    buttons.set(iconId, btn);
    grid.appendChild(btn);
  }

  return {
    grid,
    setSelected: (iconId) => {
      for (const [id, b] of buttons.entries()) {
        const active = id === iconId;
        b.classList.toggle('is-selected', active);
        b.setAttribute('aria-checked', active ? 'true' : 'false');
      }
    },
  };
}

export function openCreateSpaceModal({ openSlateModal, getDisabledModules, onCreate }) {
  if (typeof openSlateModal !== 'function') return;
  const disabled = typeof getDisabledModules === 'function' ? getDisabledModules() : new Set();

  openSlateModal({
    title: t('spaces.createModalTitle'),
    maxWidth: '520px',
    cardClass: 'space-modal-card',
    render: (body, closeModal) => {
      let selectedIcon = 'grid';
      const selectedWidgets = new Set();

      const form = document.createElement('form');
      form.className = 'space-modal-form';

      const scrollArea = el('div', 'space-modal-scroll');

      // Name field
      const nameSec = el('div', 'slate-modal-section');
      const nameLbl = el('label', 'slate-section-label', t('spaces.fieldName'));
      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.className = 'slate-input';
      nameInput.maxLength = 24;
      nameInput.placeholder = t('spaces.namePlaceholder');
      nameSec.append(nameLbl, nameInput);

      // Quick presets
      const presetSec = el('div', 'slate-modal-section');
      const presetLbl = el('div', 'slate-section-label', t('spaces.presetsLabel'));
      const presetRow = el('div', 'space-preset-row');
      const presetEntries = [];

      // Icon picker
      const iconSec = el('div', 'slate-modal-section');
      const iconLbl = el('div', 'slate-section-label', t('spaces.fieldIcon'));
      const iconPicker = buildIconPickerGrid(selectedIcon, (iconId) => {
        selectedIcon = iconId;
      });
      iconSec.append(iconLbl, iconPicker.grid);

      // Initial widgets checklist
      const widgetsSec = el('div', 'slate-modal-section');
      const widgetsHead = el('div', 'space-widgets-sec-head');
      const widgetsLbl = el('div', 'slate-section-label', t('spaces.fieldWidgets'));
      const selectedCounter = el('span', 'space-selected-counter');
      widgetsHead.append(widgetsLbl, selectedCounter);
      const widgetsWrap = el('div', 'space-create-widgets');
      const checkMap = new Map();

      const syncSelectedCounter = () => {
        selectedCounter.textContent = t('spaces.selectedCount', { count: selectedWidgets.size });
      };

      const syncPresetHighlight = () => {
        for (const entry of presetEntries) {
          const match =
            selectedWidgets.size === entry.enabledTypes.length &&
            entry.enabledTypes.every((type) => selectedWidgets.has(type));
          entry.btn.classList.toggle('is-active', match);
        }
      };

      for (const group of SPACE_WIDGET_GROUPS) {
        const items = group.items.filter((it) => !disabled.has(it.type));
        if (items.length === 0) continue;
        const grpBox = el('div', 'space-widget-group');
        grpBox.appendChild(el('div', 'space-widget-group-title', t(group.labelKey)));
        const chips = el('div', 'space-widget-chips');
        for (const item of items) {
          const lbl = document.createElement('label');
          lbl.className = 'space-widget-chip';
          const chk = document.createElement('input');
          chk.type = 'checkbox';
          chk.value = item.type;
          const checkMark = el('span', 'space-chip-check');
          checkMark.appendChild(createChromeIconSvg('check', 11));
          chk.addEventListener('change', () => {
            if (chk.checked) selectedWidgets.add(item.type);
            else selectedWidgets.delete(item.type);
            lbl.classList.toggle('is-checked', chk.checked);
            syncSelectedCounter();
            syncPresetHighlight();
          });
          lbl.append(chk, checkMark, createWidgetIconSvg(item.type, 13), el('span', '', t(item.labelKey)));
          checkMap.set(item.type, { chk, lbl });
          chips.appendChild(lbl);
        }
        grpBox.appendChild(chips);
        widgetsWrap.appendChild(grpBox);
      }
      widgetsSec.append(widgetsHead, widgetsWrap);

      const applyPreset = (preset, enabledTypes) => {
        selectedIcon = preset.icon;
        iconPicker.setSelected(preset.icon);
        selectedWidgets.clear();
        for (const type of enabledTypes) {
          selectedWidgets.add(type);
        }
        for (const [type, { chk, lbl }] of checkMap.entries()) {
          const on = selectedWidgets.has(type);
          chk.checked = on;
          lbl.classList.toggle('is-checked', on);
        }
        syncSelectedCounter();
        syncPresetHighlight();
      };

      for (const preset of SPACE_PRESETS) {
        const enabledTypes = preset.widgets.filter((type) => !disabled.has(type));
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'space-preset-btn';
        const countBadge = el('span', 'space-preset-count', String(enabledTypes.length));
        btn.append(createSpaceIconSvg(preset.icon, 13), el('span', '', t(preset.labelKey)), countBadge);
        btn.addEventListener('click', () => applyPreset(preset, enabledTypes));
        presetEntries.push({ preset, btn, enabledTypes });
        presetRow.appendChild(btn);
      }
      presetSec.append(presetLbl, presetRow);

      syncSelectedCounter();
      syncPresetHighlight();

      const statusEl = el('div', 'slate-modal-status');
      nameInput.addEventListener('input', () => {
        if (statusEl.textContent) statusEl.textContent = '';
      });

      const footer = el('div', 'space-modal-footer');
      const cancelBtn = el('button', 'slate-btn', t('common.cancel'));
      cancelBtn.type = 'button';
      cancelBtn.addEventListener('click', () => closeModal(false));
      const submitBtn = el('button', 'slate-btn slate-btn-primary', t('spaces.createSubmitBtn'));
      submitBtn.type = 'submit';
      footer.append(statusEl, cancelBtn, submitBtn);

      scrollArea.append(nameSec, presetSec, iconSec, widgetsSec);
      form.append(scrollArea, footer);
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const name = nameInput.value.trim().slice(0, 24);
        if (!name) {
          statusEl.textContent = t('spaces.errNameRequired');
          nameInput.focus();
          return;
        }
        const orderedWidgets = [];
        for (const group of SPACE_WIDGET_GROUPS) {
          for (const item of group.items) {
            if (selectedWidgets.has(item.type)) orderedWidgets.push(item.type);
          }
        }
        closeModal(true);
        onCreate?.({ name, icon: selectedIcon, widgets: orderedWidgets });
      });

      body.appendChild(form);
      requestAnimationFrame(() => nameInput.focus());
    },
  });
}

export function openSpaceIconModal({ space, openSlateModal, onPick }) {
  if (!space || typeof openSlateModal !== 'function') return;
  openSlateModal({
    title: t('spaces.iconModalTitle', { name: getSpaceDisplayName(space) }),
    maxWidth: '420px',
    cardClass: 'space-modal-card',
    render: (body, closeModal) => {
      let current = space.icon || 'grid';
      const scrollArea = el('div', 'space-modal-scroll');
      const sec = el('div', 'slate-modal-section');
      const picker = buildIconPickerGrid(current, (iconId) => {
        current = iconId;
        onPick?.(iconId);
      });
      sec.appendChild(picker.grid);
      scrollArea.appendChild(sec);

      const footer = el('div', 'space-modal-footer');
      const doneBtn = el('button', 'slate-btn slate-btn-primary', t('common.done'));
      doneBtn.type = 'button';
      doneBtn.addEventListener('click', () => closeModal(true));
      footer.appendChild(doneBtn);

      body.append(scrollArea, footer);
    },
  });
}

export function openDeleteSpaceModal({ space, openSlateModal, onConfirm }) {
  if (!space || typeof openSlateModal !== 'function') return;
  openSlateModal({
    title: t('spaces.deleteModalTitle'),
    maxWidth: '420px',
    render: (body, closeModal) => {
      const desc = el(
        'div',
        'slate-setting-desc',
        t('spaces.deleteModalDesc', { name: getSpaceDisplayName(space) }),
      );
      const footer = el('div', 'slate-row');
      footer.style.justifyContent = 'flex-end';
      const cancelBtn = el('button', 'slate-btn', t('common.cancel'));
      cancelBtn.type = 'button';
      cancelBtn.addEventListener('click', () => closeModal(false));
      const delBtn = el('button', 'slate-btn slate-btn-danger', t('spaces.deleteConfirmBtn'));
      delBtn.type = 'button';
      delBtn.addEventListener('click', () => {
        closeModal(true);
        onConfirm?.();
      });
      footer.append(cancelBtn, delBtn);
      body.append(desc, footer);
    },
  });
}

export function openSpaceWidgetsModal({ space, openSlateModal, getDisabledModules, onChange }) {
  if (!space || typeof openSlateModal !== 'function') return;
  const disabled = typeof getDisabledModules === 'function' ? getDisabledModules() : new Set();

  openSlateModal({
    title: t('spaces.widgetsModalTitle', { name: getSpaceDisplayName(space) }),
    maxWidth: '540px',
    cardClass: 'space-modal-card',
    render: (body, closeModal) => {
      let activeOrder = [...(space.widgets || [])];

      const scrollArea = el('div', 'space-modal-scroll');

      const activeSec = el('div', 'slate-modal-section');
      const activeHeadRow = el('div', 'space-widgets-sec-head');
      const activeHead = el('div', 'slate-section-label', t('spaces.widgetsActiveSection'));
      const activeCounter = el('span', 'space-selected-counter');
      activeHeadRow.append(activeHead, activeCounter);
      const orderList = el('div', 'space-widget-order-list');
      activeSec.append(activeHeadRow, orderList);

      const availSec = el('div', 'slate-modal-section');
      const availHead = el('div', 'slate-section-label', t('spaces.widgetsCatalogSection'));
      const availList = el('div', 'space-widget-avail-list');
      availSec.append(availHead, availList);

      const switchInputs = new Map();
      let draggingType = null;

      const commit = (nextOrder) => {
        activeOrder = [...nextOrder];
        renderOrderList();
        syncSwitches();
        onChange?.([...activeOrder]);
      };

      const syncSwitches = () => {
        const set = new Set(activeOrder);
        for (const [type, { input, card }] of switchInputs.entries()) {
          const on = set.has(type);
          input.checked = on;
          card.classList.toggle('is-checked', on);
        }
      };

      const renderOrderList = () => {
        activeCounter.textContent = t('spaces.selectedCount', { count: activeOrder.length });
        orderList.replaceChildren();
        if (activeOrder.length === 0) {
          orderList.appendChild(el('div', 'space-widget-order-empty', t('spaces.widgetsActiveEmpty')));
          return;
        }

        activeOrder.forEach((type, idx) => {
          const meta = SPACE_WIDGET_REGISTRY.get(type);
          const row = el('div', 'space-widget-order-row');
          row.dataset.widgetType = type;
          row.draggable = true;

          const grip = el('span', 'space-widget-grip');
          grip.appendChild(createChromeIconSvg('grip', 13));

          const icon = el('span', 'space-widget-row-icon');
          icon.appendChild(createWidgetIconSvg(type, 14));

          const label = el('span', 'space-widget-row-label', meta ? t(meta.labelKey) : type);

          const acts = el('div', 'space-widget-row-acts');
          const upBtn = el('button', 'space-widget-mini-btn');
          upBtn.type = 'button';
          upBtn.disabled = idx === 0;
          upBtn.title = t('spaces.moveUpTitle');
          upBtn.setAttribute('aria-label', t('spaces.moveUpTitle'));
          upBtn.appendChild(createChromeIconSvg('arrow-up', 12));
          upBtn.addEventListener('click', () => {
            if (idx === 0) return;
            const next = [...activeOrder];
            [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
            commit(next);
          });

          const downBtn = el('button', 'space-widget-mini-btn');
          downBtn.type = 'button';
          downBtn.disabled = idx === activeOrder.length - 1;
          downBtn.title = t('spaces.moveDownTitle');
          downBtn.setAttribute('aria-label', t('spaces.moveDownTitle'));
          downBtn.appendChild(createChromeIconSvg('arrow-down', 12));
          downBtn.addEventListener('click', () => {
            if (idx >= activeOrder.length - 1) return;
            const next = [...activeOrder];
            [next[idx + 1], next[idx]] = [next[idx], next[idx + 1]];
            commit(next);
          });

          const rmBtn = el('button', 'space-widget-mini-btn is-danger');
          rmBtn.type = 'button';
          rmBtn.title = t('spaces.removeWidgetTitle');
          rmBtn.setAttribute('aria-label', t('spaces.removeWidgetTitle'));
          rmBtn.appendChild(createChromeIconSvg('close', 12));
          rmBtn.addEventListener('click', () => {
            commit(activeOrder.filter((w) => w !== type));
          });

          acts.append(upBtn, downBtn, rmBtn);
          row.append(grip, icon, label, acts);

          row.addEventListener('dragstart', (e) => {
            draggingType = type;
            row.classList.add('is-dragging');
            if (e.dataTransfer) {
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('text/plain', type);
            }
          });
          row.addEventListener('dragend', () => {
            draggingType = null;
            orderList.querySelectorAll('.space-widget-order-row').forEach((r) => {
              r.classList.remove('is-dragging', 'is-drop-before', 'is-drop-after');
            });
          });
          row.addEventListener('dragover', (e) => {
            if (!draggingType || draggingType === type) return;
            e.preventDefault();
            const rect = row.getBoundingClientRect();
            const before = e.clientY < rect.top + rect.height / 2;
            row.classList.toggle('is-drop-before', before);
            row.classList.toggle('is-drop-after', !before);
          });
          row.addEventListener('dragleave', () => {
            row.classList.remove('is-drop-before', 'is-drop-after');
          });
          row.addEventListener('drop', (e) => {
            e.preventDefault();
            if (!draggingType || draggingType === type) return;
            const rect = row.getBoundingClientRect();
            const before = e.clientY < rect.top + rect.height / 2;
            const fromIdx = activeOrder.indexOf(draggingType);
            const targetIdx = activeOrder.indexOf(type);
            if (fromIdx < 0 || targetIdx < 0) return;
            const next = [...activeOrder];
            const [moved] = next.splice(fromIdx, 1);
            let insertAt = next.indexOf(type);
            if (!before) insertAt += 1;
            next.splice(insertAt, 0, moved);
            draggingType = null;
            commit(next);
          });

          orderList.appendChild(row);
        });
      };

      for (const group of SPACE_WIDGET_GROUPS) {
        const items = group.items.filter((it) => !disabled.has(it.type) || activeOrder.includes(it.type));
        if (items.length === 0) continue;
        const grpEl = el('div', 'space-widget-group');
        grpEl.appendChild(el('div', 'space-widget-group-title', t(group.labelKey)));
        const gridEl = el('div', 'space-widget-toggle-grid');
        for (const item of items) {
          const isChecked = activeOrder.includes(item.type);
          const card = el('label', `space-widget-toggle-row${isChecked ? ' is-checked' : ''}`);
          const left = el('span', 'space-widget-toggle-left');
          const checkMark = el('span', 'space-chip-check');
          checkMark.appendChild(createChromeIconSvg('check', 11));
          left.append(checkMark, createWidgetIconSvg(item.type, 14), el('span', '', t(item.labelKey)));
          const sw = el('span', 'slate-switch');
          const inp = document.createElement('input');
          inp.type = 'checkbox';
          inp.checked = isChecked;
          inp.addEventListener('change', () => {
            if (inp.checked) {
              if (!activeOrder.includes(item.type)) commit([...activeOrder, item.type]);
            } else {
              commit(activeOrder.filter((w) => w !== item.type));
            }
          });
          const track = el('span', 'slate-switch-track');
          sw.append(inp, track);
          switchInputs.set(item.type, { input: inp, card });
          card.append(left, sw);
          gridEl.appendChild(card);
        }
        grpEl.appendChild(gridEl);
        availList.appendChild(grpEl);
      }

      const footer = el('div', 'space-modal-footer');
      const doneBtn = el('button', 'slate-btn slate-btn-primary', t('common.done'));
      doneBtn.type = 'button';
      doneBtn.addEventListener('click', () => closeModal(true));
      footer.appendChild(doneBtn);

      renderOrderList();
      scrollArea.append(activeSec, availSec);
      body.append(scrollArea, footer);
    },
  });
}

let activeSpaceCtxCleanup = null;

export function closeSpaceContextMenu() {
  if (typeof activeSpaceCtxCleanup === 'function') {
    activeSpaceCtxCleanup();
    activeSpaceCtxCleanup = null;
  }
}

export function showSpaceContextMenu({
  event,
  index,
  total,
  canConfigureWidgets = true,
  onRename,
  onChangeIcon,
  onConfigureWidgets,
  onMoveLeft,
  onMoveRight,
  onDelete,
}) {
  closeSpaceContextMenu();

  const menu = el('div', 'space-context-menu');
  menu.setAttribute('role', 'menu');

  const addItem = ({ iconNode, label, disabled = false, danger = false, onClick }) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `space-context-item${danger ? ' is-danger' : ''}`;
    btn.setAttribute('role', 'menuitem');
    btn.disabled = disabled;
    if (iconNode) btn.appendChild(iconNode);
    btn.appendChild(el('span', '', label));
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeSpaceContextMenu();
      if (!disabled) onClick?.();
    });
    menu.appendChild(btn);
  };

  const addSep = () => menu.appendChild(el('div', 'space-context-sep'));

  addItem({
    iconNode: createChromeIconSvg('rename', 13),
    label: t('spaces.ctxRename'),
    onClick: onRename,
  });
  addItem({
    iconNode: createSpaceIconSvg('star', 13),
    label: t('spaces.ctxChangeIcon'),
    onClick: onChangeIcon,
  });
  if (canConfigureWidgets) {
    addItem({
      iconNode: createChromeIconSvg('sliders', 13),
      label: t('spaces.ctxConfigureWidgets'),
      onClick: onConfigureWidgets,
    });
  }
  addSep();
  addItem({
    iconNode: createChromeIconSvg('chevron-left', 13),
    label: t('spaces.ctxMoveLeft'),
    disabled: index <= 0,
    onClick: onMoveLeft,
  });
  addItem({
    iconNode: createChromeIconSvg('chevron-right', 13),
    label: t('spaces.ctxMoveRight'),
    disabled: index >= total - 1,
    onClick: onMoveRight,
  });
  addSep();
  addItem({
    iconNode: createChromeIconSvg('close', 13),
    label: t('spaces.ctxDelete'),
    disabled: total <= 1,
    danger: true,
    onClick: onDelete,
  });

  document.body.appendChild(menu);

  const rect = menu.getBoundingClientRect();
  const pad = 10;
  let left = Number(event?.clientX) || 0;
  let top = (Number(event?.clientY) || 0) - rect.height - 6;
  if (top < pad) top = (Number(event?.clientY) || 0) + 6;
  if (left + rect.width > window.innerWidth - pad) {
    left = Math.max(pad, window.innerWidth - rect.width - pad);
  }
  if (left < pad) left = pad;
  if (top + rect.height > window.innerHeight - pad) {
    top = Math.max(pad, window.innerHeight - rect.height - pad);
  }
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;

  const onOutside = (e) => {
    if (!menu.contains(e.target)) closeSpaceContextMenu();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeSpaceContextMenu();
    }
  };
  const onClose = () => closeSpaceContextMenu();

  window.addEventListener('pointerdown', onOutside, true);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', onClose);
  window.addEventListener('blur', onClose);

  activeSpaceCtxCleanup = () => {
    menu.remove();
    window.removeEventListener('pointerdown', onOutside, true);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', onClose);
    window.removeEventListener('blur', onClose);
  };
}

function getVisualSiblingCenter(items, fromIdx, currentIndex, shiftDist, slotIdx) {
  let origIdx;
  let shift;
  if (slotIdx < currentIndex) {
    origIdx = slotIdx < fromIdx ? slotIdx : slotIdx + 1;
    shift = slotIdx < fromIdx ? 0 : -shiftDist;
  } else {
    origIdx = slotIdx <= fromIdx ? slotIdx - 1 : slotIdx;
    shift = slotIdx <= fromIdx ? shiftDist : 0;
  }
  return items[origIdx].left + shift + items[origIdx].width / 2;
}

export function evaluateDockTabDrag({ items, fromIdx, currentIndex, lastSwapDir = 0, gap, dx }) {
  const dragItem = items[fromIdx];
  const shiftDist = dragItem.width + gap;
  const dragLeft = dragItem.left + dx;
  const dragRight = dragItem.right + dx;
  const extraHyst = gap < 6 ? 4 : 0;

  let nextIdx = currentIndex;
  let dir = lastSwapDir;

  while (nextIdx > 0) {
    const prevCenter = getVisualSiblingCenter(items, fromIdx, nextIdx, shiftDist, nextIdx - 1);
    if (dragLeft < prevCenter - (dir === 1 ? extraHyst : 0)) {
      nextIdx -= 1;
      dir = -1;
    } else {
      break;
    }
  }

  while (nextIdx < items.length - 1) {
    const nextCenter = getVisualSiblingCenter(items, fromIdx, nextIdx, shiftDist, nextIdx + 1);
    if (dragRight > nextCenter + (dir === -1 ? extraHyst : 0)) {
      nextIdx += 1;
      dir = 1;
    } else {
      break;
    }
  }

  return { currentIndex: nextIdx, lastSwapDir: dir, changed: nextIdx !== currentIndex };
}

export function computeDockTabLandingDx(items, fromIdx, targetIdx, gap) {
  if (targetIdx === fromIdx) return 0;
  const order = items.map((_, i) => i);
  const [moved] = order.splice(fromIdx, 1);
  order.splice(targetIdx, 0, moved);
  let targetLeft = items[0].left;
  for (let s = 0; s < targetIdx; s += 1) {
    targetLeft += items[order[s]].width + gap;
  }
  return targetLeft - items[fromIdx].left;
}

export function attachDockTabDragController({ dockNav, getSpaces, onReorder, onSyncPill }) {
  if (!dockNav) return () => {};

  const DRAG_THRESHOLD = 6;
  let dragState = null;
  let settling = false;
  let settleTimer = null;
  let clickSuppressTimer = null;
  let autoScrollRaf = null;
  let lastClientX = 0;

  const stopAutoScroll = () => {
    if (autoScrollRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(autoScrollRaf);
    }
    autoScrollRaf = null;
  };

  const suppressNextClick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (clickSuppressTimer !== null) {
      clearTimeout(clickSuppressTimer);
      clickSuppressTimer = null;
    }
  };

  const scheduleClickSuppression = () => {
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

  const resetAllTabs = () => {
    dockNav.querySelectorAll('.dock-btn').forEach((b) => {
      b.style.transform = '';
      b.classList.remove('is-dragging', 'is-settling', 'is-shift-anim');
    });
    dockNav.classList.remove('is-tab-dragging');
  };

  const releaseCapture = (pointerId) => {
    try {
      if (pointerId != null && (!dockNav.hasPointerCapture || dockNav.hasPointerCapture(pointerId))) {
        dockNav.releasePointerCapture(pointerId);
      }
    } catch {
      // ignore release errors
    }
  };

  const applySiblingShifts = (state) => {
    const { items, fromIdx, currentIndex, shiftDist } = state;
    for (let i = 0; i < items.length; i += 1) {
      if (i === fromIdx) continue;
      let tx = '';
      if (currentIndex > fromIdx && i > fromIdx && i <= currentIndex) {
        tx = `translate3d(${-shiftDist}px, 0, 0)`;
      } else if (currentIndex < fromIdx && i >= currentIndex && i < fromIdx) {
        tx = `translate3d(${shiftDist}px, 0, 0)`;
      }
      items[i].el.style.transform = tx;
    }
  };

  const snapshotGeometry = (btn) => {
    const navRect = dockNav.getBoundingClientRect();
    const startScrollLeft = dockNav.scrollLeft;
    const btns = Array.from(dockNav.querySelectorAll('.dock-btn'));
    const items = btns.map((b, idx) => {
      const r = b.getBoundingClientRect();
      const left = r.left - navRect.left + startScrollLeft;
      return { el: b, idx, left, right: left + r.width, width: r.width };
    });
    let fromIdx = btns.indexOf(btn);
    if (fromIdx < 0) {
      const spaces = getSpaces();
      fromIdx = Array.isArray(spaces) ? spaces.findIndex((s) => s.id === btn.dataset.target) : -1;
    }
    if (fromIdx < 0 || !items[fromIdx]) return null;

    let gap = 6;
    if (items.length > 1) {
      let gapSum = 0;
      for (let i = 0; i < items.length - 1; i += 1) {
        gapSum += Math.max(0, items[i + 1].left - items[i].right);
      }
      gap = gapSum / (items.length - 1);
    }

    const dragItem = items[fromIdx];
    const dragW = dragItem.width;
    const shiftDist = dragW + gap;
    const minDx = items[0].left - 8 - dragItem.left;
    const maxDx = items[items.length - 1].right + 8 - dragW - dragItem.left;
    return { items, fromIdx, startScrollLeft, dragW, gap, shiftDist, minDx, maxDx };
  };

  const activateDrag = (state, e) => {
    e.preventDefault();
    try {
      dockNav.setPointerCapture(state.pointerId);
    } catch {
      // ignore capture failure
    }
    dockNav.classList.add('is-tab-dragging');
    state.btn.classList.add('is-dragging');
    for (let i = 0; i < state.items.length; i += 1) {
      if (i !== state.fromIdx) state.items[i].el.classList.add('is-shift-anim');
    }
    state.active = true;
    return true;
  };

  const onPointerDown = (e) => {
    if (e.button !== 0 || e.isPrimary === false || settling) return;
    if (e.target?.closest?.('input')) return;
    const btn = e.target?.closest?.('.dock-btn');
    if (!btn) return;
    const spaces = getSpaces();
    if (!Array.isArray(spaces) || spaces.length <= 1) return;

    const geo = snapshotGeometry(btn);
    if (!geo) return;

    dragState = {
      pointerId: e.pointerId,
      btn,
      startX: e.clientX,
      active: false,
      currentIndex: geo.fromIdx,
      lastSwapDir: 0,
      ...geo,
    };
  };

  const updateDragPosition = (clientX) => {
    if (!dragState || !dragState.active) return;
    const state = dragState;
    const rawDx = clientX - state.startX + (dockNav.scrollLeft - state.startScrollLeft);
    const clampedDx = Math.max(state.minDx, Math.min(state.maxDx, rawDx));
    state.btn.style.transform = `translate3d(${clampedDx}px, 0, 0) scale(1.04)`;

    const res = evaluateDockTabDrag({
      items: state.items,
      fromIdx: state.fromIdx,
      currentIndex: state.currentIndex,
      lastSwapDir: state.lastSwapDir,
      gap: state.gap,
      dx: clampedDx,
    });
    if (res.changed) {
      state.currentIndex = res.currentIndex;
      state.lastSwapDir = res.lastSwapDir;
      applySiblingShifts(state);
    }
  };

  const stepAutoScroll = () => {
    autoScrollRaf = null;
    if (!dragState || !dragState.active) return;
    const maxScroll = Math.max(0, dockNav.scrollWidth - dockNav.clientWidth);
    if (maxScroll <= 0) return;
    const navRect = dockNav.getBoundingClientRect();
    let delta = 0;
    if (lastClientX < navRect.left + 32) delta = -7;
    else if (lastClientX > navRect.right - 32) delta = 7;
    if (delta === 0) return;
    const nextScroll = Math.max(0, Math.min(maxScroll, dockNav.scrollLeft + delta));
    if (nextScroll === dockNav.scrollLeft) return;
    dockNav.scrollLeft = nextScroll;
    updateDragPosition(lastClientX);
    if (typeof requestAnimationFrame === 'function') {
      autoScrollRaf = requestAnimationFrame(stepAutoScroll);
    }
  };

  const onPointerMove = (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    const state = dragState;
    lastClientX = e.clientX;
    if (!state.active) {
      if (Math.abs(e.clientX - state.startX) < DRAG_THRESHOLD) return;
      if (!activateDrag(state, e)) {
        dragState = null;
        return;
      }
    }

    updateDragPosition(e.clientX);
    const maxScroll = Math.max(0, dockNav.scrollWidth - dockNav.clientWidth);
    if (maxScroll > 0) {
      const navRect = dockNav.getBoundingClientRect();
      const nearEdge = e.clientX < navRect.left + 32 || e.clientX > navRect.right - 32;
      if (nearEdge && autoScrollRaf === null && typeof requestAnimationFrame === 'function') {
        autoScrollRaf = requestAnimationFrame(stepAutoScroll);
      } else if (!nearEdge) {
        stopAutoScroll();
      }
    }
  };

  const finishDrag = (commit) => {
    stopAutoScroll();
    if (!dragState) return;
    const state = dragState;
    dragState = null;
    releaseCapture(state.pointerId);
    if (!state.active) return;

    scheduleClickSuppression();
    const { items, fromIdx, currentIndex, gap, btn } = state;
    let landingDx = 0;
    if (!commit || currentIndex === fromIdx) {
      for (let i = 0; i < items.length; i += 1) {
        if (i !== fromIdx) items[i].el.style.transform = '';
      }
    } else {
      landingDx = computeDockTabLandingDx(items, fromIdx, currentIndex, gap);
    }

    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    const settleMs = reduced ? 0 : 160;
    settling = true;
    btn.classList.remove('is-dragging');
    btn.classList.add('is-settling');
    btn.style.transform = `translate3d(${landingDx.toFixed(2)}px, 0, 0)`;

    const complete = () => {
      settleTimer = null;
      resetAllTabs();
      settling = false;
      if (commit && currentIndex !== fromIdx) {
        onReorder?.(fromIdx, currentIndex);
      } else {
        onSyncPill?.(true);
      }
    };

    if (settleMs === 0) complete();
    else settleTimer = setTimeout(complete, settleMs);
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
      e.stopPropagation();
      finishDrag(false);
    }
  };

  dockNav.addEventListener('pointerdown', onPointerDown);
  dockNav.addEventListener('pointermove', onPointerMove);
  dockNav.addEventListener('pointerup', onPointerUp);
  dockNav.addEventListener('pointercancel', onPointerCancel);
  window.addEventListener('keydown', onKeyDown, true);

  return () => {
    stopAutoScroll();
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (clickSuppressTimer !== null) {
      clearTimeout(clickSuppressTimer);
      clickSuppressTimer = null;
      window.removeEventListener('click', suppressNextClick, { capture: true });
    }
    if (dragState) {
      releaseCapture(dragState.pointerId);
      dragState = null;
    }
    settling = false;
    resetAllTabs();
    dockNav.removeEventListener('pointerdown', onPointerDown);
    dockNav.removeEventListener('pointermove', onPointerMove);
    dockNav.removeEventListener('pointerup', onPointerUp);
    dockNav.removeEventListener('pointercancel', onPointerCancel);
    window.removeEventListener('keydown', onKeyDown, true);
  };
}
