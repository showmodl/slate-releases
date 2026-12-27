import { t, onLanguageChange } from './i18n.js';
import { createWidgetIconSvg, createChromeIconSvg } from './ui-icons.js';

export const SCHEDULE_STORAGE_KEY = 'slate_schedule_v1';

const controllers = new Map();
const DAY_SHORT_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DAY_FULL_KEYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const SLOT_COLORS = ['indigo', 'teal', 'amber', 'rose', 'violet', 'slate'];
const URL_RE = /(https?:\/\/[^\s<>"')]+)/gi;
const REFRESH_MS = 30_000;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function todayIndexMon0() {
  return (new Date().getDay() + 6) % 7;
}

function nowMinutes() {
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
}

function pad2(n) {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0');
}

function minToTimeStr(min) {
  const clamped = Math.max(0, Math.min(1440, Math.round(Number(min) || 0)));
  if (clamped === 1440) return '23:59';
  return `${pad2(Math.floor(clamped / 60))}:${pad2(clamped % 60)}`;
}

function parseTimeStr(raw) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(raw || '').trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return null;
  }
  return hh * 60 + mm;
}

function makeSlotId() {
  return `sch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeSlot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.title || '').trim();
  const day = Number(raw.day);
  const startMin = Number(raw.startMin);
  const endMin = Number(raw.endMin);
  if (!title) return null;
  if (!Number.isInteger(day) || day < 0 || day > 6) return null;
  if (!Number.isFinite(startMin) || !Number.isFinite(endMin)) return null;
  const s = Math.max(0, Math.min(1439, Math.round(startMin)));
  const e = Math.max(1, Math.min(1440, Math.round(endMin)));
  if (e <= s) return null;
  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : makeSlotId(),
    day,
    startMin: s,
    endMin: e,
    title: title.slice(0, 120),
    note: String(raw.note || '').trim().slice(0, 260),
    color: SLOT_COLORS.includes(raw.color) ? raw.color : 'indigo',
  };
}

function loadScheduleItems() {
  try {
    const raw = localStorage.getItem(SCHEDULE_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
    return list.map(normalizeSlot).filter(Boolean);
  } catch {
    return [];
  }
}

function saveScheduleItems(items, sourceId) {
  try {
    localStorage.setItem(SCHEDULE_STORAGE_KEY, JSON.stringify({ version: 1, items }));
  } catch {
    // ignore storage failures
  }
  window.dispatchEvent(new CustomEvent('slate:schedule-updated', { detail: { sourceId } }));
}

function formatRelativeWait(mins) {
  const m = Math.max(1, Math.round(mins));
  if (m < 60) return t('schedule.inMinutes', { min: m });
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (rem === 0) return t('schedule.inHours', { hours: h });
  return t('schedule.inHoursMin', { hours: h, min: rem });
}

function appendNoteWithLinks(container, text, invoke) {
  const raw = String(text || '');
  URL_RE.lastIndex = 0;
  let lastIdx = 0;
  let match = URL_RE.exec(raw);
  while (match) {
    if (match.index > lastIdx) {
      container.appendChild(document.createTextNode(raw.slice(lastIdx, match.index)));
    }
    const url = match[1];
    const link = document.createElement('button');
    link.type = 'button';
    link.className = 'sch-slot-link';
    link.textContent = url.replace(/^https?:\/\//i, '');
    link.title = url;
    link.addEventListener('click', (e) => {
      e.stopPropagation();
      invoke?.('open_local_path', { path: url })?.catch?.(() => {});
    });
    container.appendChild(link);
    lastIdx = match.index + match[0].length;
    match = URL_RE.exec(raw);
  }
  if (lastIdx < raw.length) {
    container.appendChild(document.createTextNode(raw.slice(lastIdx)));
  }
}

export function normalizeScheduleData(rawData) {
  const mode = rawData?.mode === 'week' ? 'week' : 'today';
  const rawDay = Number(rawData?.selectedDay);
  const selectedDay = Number.isInteger(rawDay) && rawDay >= 0 && rawDay <= 6
    ? rawDay
    : todayIndexMon0();
  return { mode, selectedDay };
}

export function cleanupScheduleWidget(widgetId) {
  const ctrl = controllers.get(widgetId);
  if (ctrl) {
    ctrl.dispose();
    controllers.delete(widgetId);
  }
}

export function renderScheduleBody(bodyEl, widget, _state, helpers) {
  cleanupScheduleWidget(widget.id);
  widget.data = normalizeScheduleData(widget.data);
  const data = widget.data;
  const invoke = helpers?.invoke || ((cmd, args) => window.__TAURI__?.core?.invoke?.(cmd, args));

  let items = loadScheduleItems();
  let formOpen = false;
  let editingId = null;
  let copyPickerOpen = false;
  let selectedFormDays = new Set([todayIndexMon0()]);
  let selectedFormColor = 'indigo';
  let statusText = '';
  let statusTimer = null;
  let disposed = false;

  const root = el('div', 'sch-root');

  // Top bar: capsule mode switch + Add Event pill
  const topbar = el('div', 'sch-topbar');
  const modeSwitch = el('div', 'slate-pill-switch sch-mode-switch');
  const todayTabBtn = el('button', 'slate-pill-btn');
  todayTabBtn.type = 'button';
  const weekTabBtn = el('button', 'slate-pill-btn');
  weekTabBtn.type = 'button';
  modeSwitch.append(todayTabBtn, weekTabBtn);

  const addBtn = el('button', 'sch-add-btn');
  addBtn.type = 'button';
  const addBtnLabel = el('span');
  addBtn.append(createChromeIconSvg('plus', 13), addBtnLabel);
  topbar.append(modeSwitch, addBtn);

  // Day header (Today mode)
  const dayHead = el('div', 'sch-day-head');
  const dayHeadTitle = el('span', 'sch-day-head-title');
  const dayHeadCount = el('span', 'sch-day-head-count');
  dayHead.append(dayHeadTitle, dayHeadCount);

  // Week strip (Week mode)
  const weekStrip = el('div', 'slate-pill-switch sch-week-strip');
  const weekDayBtns = DAY_SHORT_KEYS.map((key, idx) => {
    const b = el('button', 'slate-pill-btn sch-day-btn');
    b.type = 'button';
    b.dataset.day = String(idx);
    const lbl = el('span', 'sch-day-btn-lbl');
    const dot = el('span', 'sch-day-dot');
    dot.setAttribute('aria-hidden', 'true');
    b.append(lbl, dot);
    b.addEventListener('click', () => {
      data.selectedDay = idx;
      copyPickerOpen = false;
      helpers?.save?.();
      render();
    });
    weekStrip.appendChild(b);
    return { idx, key, btn: b, lbl, dot };
  });

  // Inline create / edit form
  const form = el('form', 'sch-form');
  form.hidden = true;

  const formTitleLabel = el('div', 'sch-form-title');
  const titleInput = el('input', 'sch-input');
  titleInput.type = 'text';
  titleInput.maxLength = 120;

  const timeRow = el('div', 'sch-time-row');
  const startWrap = el('label', 'sch-field');
  const startLbl = el('span', 'sch-field-lbl');
  const startInput = document.createElement('input');
  startInput.type = 'time';
  startInput.className = 'sch-input sch-time-input';
  startInput.value = '09:00';
  startWrap.append(startLbl, startInput);

  const endWrap = el('label', 'sch-field');
  const endLbl = el('span', 'sch-field-lbl');
  const endInput = document.createElement('input');
  endInput.type = 'time';
  endInput.className = 'sch-input sch-time-input';
  endInput.value = '10:00';
  endWrap.append(endLbl, endInput);
  timeRow.append(startWrap, endWrap);

  const noteInput = el('input', 'sch-input');
  noteInput.type = 'text';
  noteInput.maxLength = 260;

  const colorsRow = el('div', 'sch-colors-row');
  const colorLbl = el('span', 'sch-field-lbl');
  const colorDotsWrap = el('div', 'sch-color-dots');
  const colorBtns = SLOT_COLORS.map((c) => {
    const b = el('button', 'sch-color-dot');
    b.type = 'button';
    b.dataset.color = c;
    b.addEventListener('click', () => {
      selectedFormColor = c;
      syncFormSelectors();
    });
    colorDotsWrap.appendChild(b);
    return { color: c, btn: b };
  });
  colorsRow.append(colorLbl, colorDotsWrap);

  const daysPickWrap = el('div', 'sch-days-field');
  const daysLbl = el('span', 'sch-field-lbl');
  const daysPick = el('div', 'slate-pill-switch sch-days-pick');
  const formDayBtns = DAY_SHORT_KEYS.map((key, idx) => {
    const b = el('button', 'slate-pill-btn sch-day-pick-btn');
    b.type = 'button';
    b.addEventListener('click', () => {
      if (editingId) {
        selectedFormDays = new Set([idx]);
      } else if (selectedFormDays.has(idx)) {
        if (selectedFormDays.size > 1) selectedFormDays.delete(idx);
      } else {
        selectedFormDays.add(idx);
      }
      syncFormSelectors();
    });
    daysPick.appendChild(b);
    return { idx, key, btn: b };
  });
  daysPickWrap.append(daysLbl, daysPick);

  const formErr = el('div', 'sch-form-error');
  formErr.hidden = true;

  const formActs = el('div', 'sch-form-actions');
  const cancelBtn = el('button', 'sch-mini-btn');
  cancelBtn.type = 'button';
  const saveBtn = el('button', 'sch-mini-btn is-primary');
  saveBtn.type = 'submit';
  formActs.append(cancelBtn, saveBtn);

  form.append(formTitleLabel, titleInput, timeRow, noteInput, colorsRow, daysPickWrap, formErr, formActs);

  // Slots list
  const listEl = el('div', 'sch-list');

  // Copy day bar (Week mode)
  const copyBar = el('div', 'sch-copy-bar');
  const copyToggleBtn = el('button', 'sch-mini-btn');
  copyToggleBtn.type = 'button';
  const copyStatusEl = el('span', 'sch-copy-status');
  const copyRowTop = el('div', 'sch-copy-top');
  copyRowTop.append(copyToggleBtn, copyStatusEl);

  const copyPicker = el('div', 'slate-pill-switch sch-copy-picker');
  copyPicker.hidden = true;
  const copyDayBtns = DAY_SHORT_KEYS.map((key, idx) => {
    const b = el('button', 'slate-pill-btn sch-day-pick-btn');
    b.type = 'button';
    b.addEventListener('click', () => copyCurrentDayTo(idx));
    copyPicker.appendChild(b);
    return { idx, key, btn: b };
  });
  copyBar.append(copyRowTop, copyPicker);

  root.append(topbar, dayHead, weekStrip, form, listEl, copyBar);
  bodyEl.replaceChildren(root);

  const showStatus = (msg) => {
    statusText = msg;
    copyStatusEl.textContent = msg;
    if (statusTimer !== null) clearTimeout(statusTimer);
    if (msg) {
      statusTimer = setTimeout(() => {
        statusTimer = null;
        if (!disposed) {
          statusText = '';
          copyStatusEl.textContent = '';
        }
      }, 2600);
    }
  };

  const syncFormSelectors = () => {
    for (const { color, btn } of colorBtns) {
      btn.classList.toggle('is-active', color === selectedFormColor);
      btn.title = t(`schedule.color_${color}`);
      btn.setAttribute('aria-label', t(`schedule.color_${color}`));
    }
    for (const { idx, key, btn } of formDayBtns) {
      btn.textContent = t(`schedule.dayShort_${key}`);
      btn.classList.toggle('is-active', selectedFormDays.has(idx));
    }
  };

  const showFormError = (msg) => {
    formErr.textContent = msg || '';
    formErr.hidden = !msg;
  };

  const openCreateForm = () => {
    editingId = null;
    formOpen = true;
    copyPickerOpen = false;
    const defaultDay = data.mode === 'week' ? data.selectedDay : todayIndexMon0();
    selectedFormDays = new Set([defaultDay]);
    selectedFormColor = 'indigo';
    titleInput.value = '';
    startInput.value = '09:00';
    endInput.value = '10:00';
    noteInput.value = '';
    showFormError('');
    render();
    requestAnimationFrame(() => titleInput.focus());
  };

  const openEditForm = (slot) => {
    editingId = slot.id;
    formOpen = true;
    copyPickerOpen = false;
    selectedFormDays = new Set([slot.day]);
    selectedFormColor = slot.color || 'indigo';
    titleInput.value = slot.title;
    startInput.value = minToTimeStr(slot.startMin);
    endInput.value = minToTimeStr(slot.endMin);
    noteInput.value = slot.note || '';
    showFormError('');
    render();
    requestAnimationFrame(() => titleInput.focus());
  };

  const closeForm = () => {
    formOpen = false;
    editingId = null;
    showFormError('');
    render();
  };

  const copyCurrentDayTo = (targetDay) => {
    const srcDay = data.selectedDay;
    if (targetDay === srcDay) return;
    const srcSlots = items.filter((s) => s.day === srcDay);
    if (srcSlots.length === 0) return;

    const existingKeys = new Set(
      items
        .filter((s) => s.day === targetDay)
        .map((s) => `${s.startMin}|${s.endMin}|${s.title.toLowerCase()}`),
    );
    let added = 0;
    for (const s of srcSlots) {
      const k = `${s.startMin}|${s.endMin}|${s.title.toLowerCase()}`;
      if (existingKeys.has(k)) continue;
      existingKeys.add(k);
      items.push({
        id: makeSlotId(),
        day: targetDay,
        startMin: s.startMin,
        endMin: s.endMin,
        title: s.title,
        note: s.note,
        color: s.color,
      });
      added += 1;
    }
    copyPickerOpen = false;
    if (added > 0) {
      saveScheduleItems(items, widget.id);
      showStatus(t('schedule.copiedDay', {
        count: added,
        day: t(`schedule.dayShort_${DAY_SHORT_KEYS[targetDay]}`),
      }));
    } else {
      showStatus(t('schedule.copyDuplicate'));
    }
    render();
  };

  const renderSlots = () => {
    listEl.replaceChildren();
    const todayIdx = todayIndexMon0();
    const viewDay = data.mode === 'today' ? todayIdx : data.selectedDay;
    const daySlots = items
      .filter((s) => s.day === viewDay)
      .sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);

    if (data.mode === 'today') {
      dayHeadTitle.textContent = t(`schedule.dayFull_${DAY_FULL_KEYS[todayIdx]}`);
      dayHeadCount.textContent = t('schedule.eventsCount', { count: daySlots.length });
    }

    copyBar.hidden = data.mode !== 'week' || daySlots.length === 0;
    copyPicker.hidden = !copyPickerOpen || copyBar.hidden;
    copyStatusEl.textContent = statusText;
    for (const { idx, key, btn } of copyDayBtns) {
      btn.textContent = t(`schedule.dayShort_${key}`);
      btn.disabled = idx === data.selectedDay;
    }

    if (daySlots.length === 0) {
      const empty = el('div', 'sch-empty');
      empty.append(
        createWidgetIconSvg('schedule', 22),
        el('div', 'sch-empty-text', data.mode === 'today' ? t('schedule.emptyToday') : t('schedule.emptyDay')),
      );
      listEl.appendChild(empty);
      return;
    }

    const isTodayView = viewDay === todayIdx;
    const nowMin = nowMinutes();
    let nextMarked = false;

    for (const slot of daySlots) {
      const isNow = isTodayView && nowMin >= slot.startMin && nowMin < slot.endMin;
      const isPast = isTodayView && nowMin >= slot.endMin;
      const isNext = isTodayView && !isNow && !isPast && !nextMarked;
      if (isNext) nextMarked = true;

      const card = el('div', 'sch-slot');
      card.dataset.color = slot.color;
      if (isNow) card.classList.add('is-now');
      if (isPast) card.classList.add('is-past');

      const bar = el('span', 'sch-slot-bar');
      bar.setAttribute('aria-hidden', 'true');

      const main = el('div', 'sch-slot-main');
      const topRow = el('div', 'sch-slot-top');
      const timeEl = el('span', 'sch-slot-time', `${minToTimeStr(slot.startMin)} – ${minToTimeStr(slot.endMin)}`);
      topRow.appendChild(timeEl);

      if (isNow) {
        topRow.appendChild(el('span', 'sch-badge is-now', t('schedule.nowBadge')));
      } else if (isNext) {
        topRow.appendChild(el('span', 'sch-badge is-next', formatRelativeWait(slot.startMin - nowMin)));
      }

      const titleEl = el('div', 'sch-slot-title', slot.title);
      main.append(topRow, titleEl);

      if (slot.note) {
        const noteEl = el('div', 'sch-slot-note');
        appendNoteWithLinks(noteEl, slot.note, invoke);
        main.appendChild(noteEl);
      }

      if (isNow) {
        const dur = Math.max(1, slot.endMin - slot.startMin);
        const pct = Math.max(0, Math.min(100, ((nowMin - slot.startMin) / dur) * 100));
        const prog = el('div', 'sch-progress');
        const fill = el('div', 'sch-progress-fill');
        fill.style.width = `${pct.toFixed(1)}%`;
        prog.appendChild(fill);
        main.appendChild(prog);
      }

      const acts = el('div', 'sch-slot-actions');
      const editBtn = el('button', 'sch-icon-btn');
      editBtn.type = 'button';
      editBtn.title = t('schedule.editTitle');
      editBtn.appendChild(createChromeIconSvg('rename', 12));
      editBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openEditForm(slot);
      });

      const delBtn = el('button', 'sch-icon-btn is-danger');
      delBtn.type = 'button';
      delBtn.title = t('schedule.deleteTitle');
      delBtn.appendChild(createChromeIconSvg('close', 12));
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        items = items.filter((it) => it.id !== slot.id);
        saveScheduleItems(items, widget.id);
        render();
      });
      acts.append(editBtn, delBtn);

      card.append(bar, main, acts);
      listEl.appendChild(card);
    }
  };

  const render = () => {
    todayTabBtn.textContent = t('schedule.tabToday');
    weekTabBtn.textContent = t('schedule.tabWeek');
    todayTabBtn.classList.toggle('is-active', data.mode === 'today');
    weekTabBtn.classList.toggle('is-active', data.mode === 'week');
    addBtnLabel.textContent = t('schedule.addEventBtn');

    dayHead.hidden = data.mode !== 'today';
    weekStrip.hidden = data.mode !== 'week';

    const todayIdx = todayIndexMon0();
    const busyDays = new Set(items.map((s) => s.day));
    for (const { idx, key, btn, lbl, dot } of weekDayBtns) {
      lbl.textContent = t(`schedule.dayShort_${key}`);
      btn.classList.toggle('is-active', data.selectedDay === idx);
      btn.classList.toggle('is-today', idx === todayIdx);
      dot.hidden = !busyDays.has(idx);
    }

    form.hidden = !formOpen;
    if (formOpen) {
      formTitleLabel.textContent = editingId ? t('schedule.formEditTitle') : t('schedule.formNewTitle');
      titleInput.placeholder = t('schedule.titlePlaceholder');
      startLbl.textContent = t('schedule.startLabel');
      endLbl.textContent = t('schedule.endLabel');
      noteInput.placeholder = t('schedule.notePlaceholder');
      colorLbl.textContent = t('schedule.colorLabel');
      daysLbl.textContent = editingId ? t('schedule.dayLabelSingle') : t('schedule.daysLabelMulti');
      cancelBtn.textContent = t('common.cancel');
      saveBtn.textContent = t('common.save');
      syncFormSelectors();
    }

    copyToggleBtn.textContent = t('schedule.copyDayBtn');
    renderSlots();
  };

  todayTabBtn.addEventListener('click', () => {
    data.mode = 'today';
    copyPickerOpen = false;
    helpers?.save?.();
    render();
  });

  weekTabBtn.addEventListener('click', () => {
    data.mode = 'week';
    helpers?.save?.();
    render();
  });

  addBtn.addEventListener('click', () => {
    if (formOpen && !editingId) closeForm();
    else openCreateForm();
  });

  cancelBtn.addEventListener('click', closeForm);

  copyToggleBtn.addEventListener('click', () => {
    copyPickerOpen = !copyPickerOpen;
    renderSlots();
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const title = titleInput.value.trim();
    if (!title) {
      showFormError(t('schedule.errTitleRequired'));
      titleInput.focus();
      return;
    }
    const startMin = parseTimeStr(startInput.value);
    const endMin = parseTimeStr(endInput.value);
    if (startMin == null || endMin == null || endMin <= startMin) {
      showFormError(t('schedule.errTimeOrder'));
      return;
    }
    const note = noteInput.value.trim();
    const days = Array.from(selectedFormDays).sort((a, b) => a - b);
    if (days.length === 0) {
      showFormError(t('schedule.errDayRequired'));
      return;
    }

    if (editingId) {
      const target = items.find((it) => it.id === editingId);
      if (target) {
        target.day = days[0];
        target.startMin = startMin;
        target.endMin = endMin;
        target.title = title;
        target.note = note;
        target.color = selectedFormColor;
      }
    } else {
      for (const day of days) {
        items.push({
          id: makeSlotId(),
          day,
          startMin,
          endMin,
          title,
          note,
          color: selectedFormColor,
        });
      }
    }

    saveScheduleItems(items, widget.id);
    closeForm();
  });

  const onExternalUpdate = (ev) => {
    if (disposed || ev?.detail?.sourceId === widget.id) return;
    items = loadScheduleItems();
    render();
  };
  window.addEventListener('slate:schedule-updated', onExternalUpdate);

  const offLang = onLanguageChange(() => {
    if (!disposed) render();
  });

  // 30s status refresh strictly cleared on widget disposal (0% CPU when closed/sleeping).
  const tickTimerId = setInterval(() => {
    if (disposed || document.body.classList.contains('slate-sleeping')) return;
    if (data.mode === 'today' || data.selectedDay === todayIndexMon0()) {
      renderSlots();
    }
  }, REFRESH_MS);

  render();

  controllers.set(widget.id, {
    dispose: () => {
      disposed = true;
      clearInterval(tickTimerId);
      if (statusTimer !== null) clearTimeout(statusTimer);
      window.removeEventListener('slate:schedule-updated', onExternalUpdate);
      offLang?.();
    },
  });
}
