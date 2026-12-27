import { t, onLanguageChange } from './i18n.js';
import { createWidgetIconSvg, createChromeIconSvg } from './ui-icons.js';

export const HABITS_STORAGE_KEY = 'slate_habits_v1';

const controllers = new Map();
const DAY_SHORT_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const HABIT_COLORS = ['indigo', 'teal', 'amber', 'rose', 'violet', 'slate'];
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function pad2(n) {
  return String(Math.floor(Math.abs(n))).padStart(2, '0');
}

// Local calendar date key YYYY-MM-DD (never UTC shift).
export function toLocalDateKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function shiftLocalDays(base, delta) {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + delta);
}

function dayIndexMon0(date) {
  return (date.getDay() + 6) % 7;
}

function makeHabitId() {
  return `hab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeHabit(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.title || '').trim();
  if (!title) return null;
  const rawDays = Array.isArray(raw.days)
    ? Array.from(new Set(raw.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))).sort((a, b) => a - b)
    : [];
  const days = rawDays.length > 0 ? rawDays : [...ALL_DAYS];
  const doneDates = Array.isArray(raw.doneDates)
    ? Array.from(new Set(raw.doneDates.filter((s) => typeof s === 'string' && DATE_KEY_RE.test(s)))).sort()
    : [];
  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : makeHabitId(),
    title: title.slice(0, 100),
    note: String(raw.note || '').trim().slice(0, 160),
    days,
    color: HABIT_COLORS.includes(raw.color) ? raw.color : 'indigo',
    doneDates,
  };
}

// Rest days never break the streak; unchecked today keeps previous scheduled streak intact.
export function computeHabitStreak(habit, today = new Date()) {
  const days = Array.isArray(habit?.days) && habit.days.length > 0 ? habit.days : ALL_DAYS;
  const daySet = new Set(days);
  const doneSet = new Set(Array.isArray(habit?.doneDates) ? habit.doneDates : []);
  let streak = 0;

  for (let offset = 0; offset < 730; offset += 1) {
    const cur = shiftLocalDays(today, -offset);
    if (!daySet.has(dayIndexMon0(cur))) continue;
    const key = toLocalDateKey(cur);
    if (doneSet.has(key)) {
      streak += 1;
    } else if (offset === 0) {
      // Today is not finished yet — keep checking previous scheduled days.
      continue;
    } else {
      break;
    }
  }
  return streak;
}

function computeLast7Stats(habit, last7Dates) {
  const daySet = new Set(Array.isArray(habit?.days) && habit.days.length > 0 ? habit.days : ALL_DAYS);
  const doneSet = new Set(Array.isArray(habit?.doneDates) ? habit.doneDates : []);
  let scheduled = 0;
  let completed = 0;
  for (const d of last7Dates) {
    if (!daySet.has(dayIndexMon0(d))) continue;
    scheduled += 1;
    if (doneSet.has(toLocalDateKey(d))) completed += 1;
  }
  const pct = scheduled > 0 ? Math.round((completed / scheduled) * 100) : 0;
  return { scheduled, completed, pct };
}

function loadHabits() {
  try {
    const raw = localStorage.getItem(HABITS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
    return list.map(normalizeHabit).filter(Boolean);
  } catch {
    return [];
  }
}

function saveHabits(items, sourceId) {
  try {
    localStorage.setItem(HABITS_STORAGE_KEY, JSON.stringify({ version: 1, items }));
  } catch {
    // ignore storage failures
  }
  window.dispatchEvent(new CustomEvent('slate:habits-updated', { detail: { sourceId } }));
}

export function normalizeHabitsData(rawData) {
  return {
    mode: rawData?.mode === 'week' ? 'week' : 'today',
  };
}

export function cleanupHabitsWidget(widgetId) {
  const ctrl = controllers.get(widgetId);
  if (ctrl) {
    ctrl.dispose();
    controllers.delete(widgetId);
  }
}

export function renderHabitsBody(bodyEl, widget, _state, helpers) {
  cleanupHabitsWidget(widget.id);
  widget.data = normalizeHabitsData(widget.data);
  const data = widget.data;

  let items = loadHabits();
  let formOpen = false;
  let editingId = null;
  let restExpanded = false;
  let selectedDays = new Set(ALL_DAYS);
  let selectedColor = 'indigo';
  let disposed = false;

  const root = el('div', 'hab-root');

  // Top bar
  const topbar = el('div', 'hab-topbar');
  const modeSwitch = el('div', 'slate-pill-switch hab-mode-switch');
  const todayBtn = el('button', 'slate-pill-btn');
  todayBtn.type = 'button';
  const weekBtn = el('button', 'slate-pill-btn');
  weekBtn.type = 'button';
  modeSwitch.append(todayBtn, weekBtn);

  const addBtn = el('button', 'hab-add-btn');
  addBtn.type = 'button';
  const addLbl = el('span');
  addBtn.append(createChromeIconSvg('plus', 13), addLbl);
  topbar.append(modeSwitch, addBtn);

  // Today progress summary
  const progBox = el('div', 'hab-progress-box');
  const progHead = el('div', 'hab-progress-head');
  const progLabel = el('span', 'hab-progress-label');
  const progVal = el('span', 'hab-progress-val');
  progHead.append(progLabel, progVal);
  const progTrack = el('div', 'hab-progress-track');
  const progFill = el('div', 'hab-progress-fill');
  progTrack.appendChild(progFill);
  progBox.append(progHead, progTrack);

  // Inline create / edit form
  const form = el('form', 'hab-form');
  form.hidden = true;
  const formTitle = el('div', 'hab-form-title');
  const titleInput = el('input', 'hab-input');
  titleInput.type = 'text';
  titleInput.maxLength = 100;
  const noteInput = el('input', 'hab-input');
  noteInput.type = 'text';
  noteInput.maxLength = 160;

  const repeatHead = el('div', 'hab-repeat-head');
  const repeatLbl = el('span', 'hab-field-lbl');
  const everyDayBtn = el('button', 'hab-mini-btn');
  everyDayBtn.type = 'button';
  repeatHead.append(repeatLbl, everyDayBtn);

  const daysPick = el('div', 'slate-pill-switch hab-days-pick');
  const dayBtns = DAY_SHORT_KEYS.map((key, idx) => {
    const b = el('button', 'slate-pill-btn hab-day-pick-btn');
    b.type = 'button';
    b.addEventListener('click', () => {
      if (selectedDays.has(idx)) {
        if (selectedDays.size > 1) selectedDays.delete(idx);
      } else {
        selectedDays.add(idx);
      }
      syncFormSelectors();
    });
    daysPick.appendChild(b);
    return { idx, key, btn: b };
  });

  const colorsRow = el('div', 'hab-colors-row');
  const colorLbl = el('span', 'hab-field-lbl');
  const colorWrap = el('div', 'hab-color-dots');
  const colorBtns = HABIT_COLORS.map((color) => {
    const b = el('button', 'hab-color-dot');
    b.type = 'button';
    b.dataset.color = color;
    b.addEventListener('click', () => {
      selectedColor = color;
      syncFormSelectors();
    });
    colorWrap.appendChild(b);
    return { color, btn: b };
  });
  colorsRow.append(colorLbl, colorWrap);

  const formErr = el('div', 'hab-form-error');
  formErr.hidden = true;

  const formActs = el('div', 'hab-form-actions');
  const cancelBtn = el('button', 'hab-mini-btn');
  cancelBtn.type = 'button';
  const saveBtn = el('button', 'hab-mini-btn is-primary');
  saveBtn.type = 'submit';
  formActs.append(cancelBtn, saveBtn);

  form.append(formTitle, titleInput, noteInput, repeatHead, daysPick, colorsRow, formErr, formActs);

  const contentEl = el('div', 'hab-list');

  root.append(topbar, progBox, form, contentEl);
  bodyEl.replaceChildren(root);

  const syncFormSelectors = () => {
    for (const { idx, key, btn } of dayBtns) {
      btn.textContent = t(`habits.dayShort_${key}`);
      btn.classList.toggle('is-active', selectedDays.has(idx));
    }
    everyDayBtn.classList.toggle('is-active', selectedDays.size === 7);
    for (const { color, btn } of colorBtns) {
      btn.classList.toggle('is-active', color === selectedColor);
      btn.title = t(`habits.color_${color}`);
      btn.setAttribute('aria-label', t(`habits.color_${color}`));
    }
  };

  const toggleDate = (habit, dateKey) => {
    const set = new Set(habit.doneDates);
    if (set.has(dateKey)) set.delete(dateKey);
    else set.add(dateKey);
    habit.doneDates = Array.from(set).sort();
    saveHabits(items, widget.id);
    render();
  };

  const openCreateForm = () => {
    editingId = null;
    formOpen = true;
    selectedDays = new Set(ALL_DAYS);
    selectedColor = 'indigo';
    titleInput.value = '';
    noteInput.value = '';
    formErr.hidden = true;
    render();
    requestAnimationFrame(() => titleInput.focus());
  };

  const openEditForm = (habit) => {
    editingId = habit.id;
    formOpen = true;
    selectedDays = new Set(habit.days);
    selectedColor = habit.color || 'indigo';
    titleInput.value = habit.title;
    noteInput.value = habit.note || '';
    formErr.hidden = true;
    render();
    requestAnimationFrame(() => titleInput.focus());
  };

  const closeForm = () => {
    formOpen = false;
    editingId = null;
    formErr.hidden = true;
    render();
  };

  const buildHabitCard = (habit, todayKey, isRest = false) => {
    const isDone = habit.doneDates.includes(todayKey);
    const streak = computeHabitStreak(habit);
    const card = el('div', 'hab-card');
    card.dataset.color = habit.color;
    if (isDone) card.classList.add('is-done');
    if (isRest) card.classList.add('is-rest');

    const bar = el('span', 'hab-card-bar');
    bar.setAttribute('aria-hidden', 'true');

    const checkBtn = el('button', 'hab-check-btn');
    checkBtn.type = 'button';
    checkBtn.classList.toggle('is-done', isDone);
    checkBtn.setAttribute('aria-pressed', isDone ? 'true' : 'false');
    checkBtn.title = isDone ? t('habits.uncheckTitle') : t('habits.checkTitle');
    if (isDone) checkBtn.appendChild(createChromeIconSvg('check', 13));
    checkBtn.addEventListener('click', () => toggleDate(habit, todayKey));

    const meta = el('div', 'hab-card-meta');
    const titleEl = el('div', 'hab-card-title', habit.title);
    meta.appendChild(titleEl);
    if (habit.note) {
      meta.appendChild(el('div', 'hab-card-note', habit.note));
    }

    const right = el('div', 'hab-card-right');
    const streakPill = el('span', 'hab-streak');
    if (streak > 0) streakPill.classList.add('is-hot');
    streakPill.append(createChromeIconSvg('flame', 11), el('span', '', t('habits.streakDays', { count: streak })));
    streakPill.title = t('habits.streakTitle');

    const acts = el('div', 'hab-actions');
    const editBtn = el('button', 'hab-icon-btn');
    editBtn.type = 'button';
    editBtn.title = t('habits.editTitle');
    editBtn.appendChild(createChromeIconSvg('rename', 12));
    editBtn.addEventListener('click', () => openEditForm(habit));

    const delBtn = el('button', 'hab-icon-btn is-danger');
    delBtn.type = 'button';
    delBtn.title = t('habits.deleteTitle');
    delBtn.appendChild(createChromeIconSvg('close', 12));
    delBtn.addEventListener('click', () => {
      items = items.filter((h) => h.id !== habit.id);
      saveHabits(items, widget.id);
      render();
    });
    acts.append(editBtn, delBtn);

    right.append(streakPill, acts);
    card.append(bar, checkBtn, meta, right);
    return card;
  };

  const renderTodayView = () => {
    const now = new Date();
    const todayIdx = dayIndexMon0(now);
    const todayKey = toLocalDateKey(now);
    const scheduled = items.filter((h) => h.days.includes(todayIdx));
    const resting = items.filter((h) => !h.days.includes(todayIdx));
    const doneCount = scheduled.filter((h) => h.doneDates.includes(todayKey)).length;

    progBox.hidden = scheduled.length === 0;
    progLabel.textContent = t('habits.todayProgressLabel');
    progVal.textContent = t('habits.todayProgressVal', { done: doneCount, total: scheduled.length });
    const pct = scheduled.length > 0 ? Math.round((doneCount / scheduled.length) * 100) : 0;
    progFill.style.width = `${pct}%`;

    contentEl.replaceChildren();
    if (items.length === 0) {
      const empty = el('div', 'hab-empty');
      empty.append(createWidgetIconSvg('habits', 22), el('div', 'hab-empty-text', t('habits.emptyList')));
      contentEl.appendChild(empty);
      return;
    }

    if (scheduled.length === 0) {
      const empty = el('div', 'hab-empty');
      empty.append(createWidgetIconSvg('habits', 20), el('div', 'hab-empty-text', t('habits.emptyToday')));
      contentEl.appendChild(empty);
    } else {
      for (const h of scheduled) {
        contentEl.appendChild(buildHabitCard(h, todayKey, false));
      }
    }

    if (resting.length > 0) {
      const toggle = el('button', 'hab-rest-toggle');
      toggle.type = 'button';
      toggle.textContent = t('habits.restingToday', { count: resting.length });
      toggle.classList.toggle('is-open', restExpanded);
      toggle.addEventListener('click', () => {
        restExpanded = !restExpanded;
        render();
      });
      contentEl.appendChild(toggle);
      if (restExpanded) {
        for (const h of resting) {
          contentEl.appendChild(buildHabitCard(h, todayKey, true));
        }
      }
    }
  };

  const renderWeekView = () => {
    progBox.hidden = true;
    contentEl.replaceChildren();
    if (items.length === 0) {
      const empty = el('div', 'hab-empty');
      empty.append(createWidgetIconSvg('habits', 22), el('div', 'hab-empty-text', t('habits.emptyList')));
      contentEl.appendChild(empty);
      return;
    }

    const now = new Date();
    const last7Dates = [];
    for (let i = -6; i <= 0; i += 1) {
      last7Dates.push(shiftLocalDays(now, i));
    }
    const todayKey = toLocalDateKey(now);

    const matrix = el('div', 'hab-matrix');
    const head = el('div', 'hab-matrix-head');
    head.appendChild(el('span', 'hab-matrix-name-col', t('habits.matrixHabitCol')));
    const daysHead = el('div', 'hab-matrix-days');
    for (const d of last7Dates) {
      const key = toLocalDateKey(d);
      const col = el('div', `hab-matrix-day-col${key === todayKey ? ' is-today' : ''}`);
      col.append(
        el('span', 'hab-matrix-wd', t(`habits.dayShort_${DAY_SHORT_KEYS[dayIndexMon0(d)]}`)),
        el('span', 'hab-matrix-num', String(d.getDate())),
      );
      daysHead.appendChild(col);
    }
    head.append(daysHead, el('span', 'hab-matrix-stat-col', '%'));
    matrix.appendChild(head);

    for (const habit of items) {
      const row = el('div', 'hab-matrix-row');
      row.dataset.color = habit.color;
      const nameCell = el('div', 'hab-matrix-name', habit.title);
      nameCell.title = habit.title;

      const cellsWrap = el('div', 'hab-matrix-days');
      const daySet = new Set(habit.days);
      const doneSet = new Set(habit.doneDates);

      for (const d of last7Dates) {
        const key = toLocalDateKey(d);
        const scheduled = daySet.has(dayIndexMon0(d));
        const done = doneSet.has(key);
        const cell = el('button', 'hab-cell');
        cell.type = 'button';
        cell.dataset.color = habit.color;
        if (key === todayKey) cell.classList.add('is-today');
        if (done) cell.classList.add('is-done');
        else if (!scheduled) cell.classList.add('is-rest');
        cell.title = `${habit.title} · ${key}`;
        if (done) cell.appendChild(createChromeIconSvg('check', 10));
        cell.addEventListener('click', () => toggleDate(habit, key));
        cellsWrap.appendChild(cell);
      }

      const { pct } = computeLast7Stats(habit, last7Dates);
      const streak = computeHabitStreak(habit, now);
      const statCell = el('div', 'hab-matrix-stat');
      statCell.append(
        el('span', 'hab-matrix-pct', `${pct}%`),
        el('span', 'hab-matrix-streak', t('habits.streakDays', { count: streak })),
      );

      row.append(nameCell, cellsWrap, statCell);
      matrix.appendChild(row);
    }

    contentEl.appendChild(matrix);
  };

  const render = () => {
    todayBtn.textContent = t('habits.tabToday');
    weekBtn.textContent = t('habits.tabWeek');
    todayBtn.classList.toggle('is-active', data.mode === 'today');
    weekBtn.classList.toggle('is-active', data.mode === 'week');
    addLbl.textContent = t('habits.addBtn');

    form.hidden = !formOpen;
    if (formOpen) {
      formTitle.textContent = editingId ? t('habits.formEditTitle') : t('habits.formNewTitle');
      titleInput.placeholder = t('habits.titlePlaceholder');
      noteInput.placeholder = t('habits.notePlaceholder');
      repeatLbl.textContent = t('habits.repeatLabel');
      everyDayBtn.textContent = t('habits.everyDayBtn');
      colorLbl.textContent = t('habits.colorLabel');
      cancelBtn.textContent = t('common.cancel');
      saveBtn.textContent = t('common.save');
      syncFormSelectors();
    }

    if (data.mode === 'week') renderWeekView();
    else renderTodayView();
  };

  todayBtn.addEventListener('click', () => {
    data.mode = 'today';
    helpers?.save?.();
    render();
  });

  weekBtn.addEventListener('click', () => {
    data.mode = 'week';
    helpers?.save?.();
    render();
  });

  addBtn.addEventListener('click', () => {
    if (formOpen && !editingId) closeForm();
    else openCreateForm();
  });

  everyDayBtn.addEventListener('click', () => {
    selectedDays = new Set(ALL_DAYS);
    syncFormSelectors();
  });

  cancelBtn.addEventListener('click', closeForm);

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const title = titleInput.value.trim();
    if (!title) {
      formErr.textContent = t('habits.errTitleRequired');
      formErr.hidden = false;
      titleInput.focus();
      return;
    }
    const note = noteInput.value.trim();
    const days = Array.from(selectedDays).sort((a, b) => a - b);

    if (editingId) {
      const target = items.find((h) => h.id === editingId);
      if (target) {
        target.title = title;
        target.note = note;
        target.days = days.length > 0 ? days : [...ALL_DAYS];
        target.color = selectedColor;
      }
    } else {
      items.push({
        id: makeHabitId(),
        title,
        note,
        days: days.length > 0 ? days : [...ALL_DAYS],
        color: selectedColor,
        doneDates: [],
      });
    }

    saveHabits(items, widget.id);
    closeForm();
  });

  const onExternal = (ev) => {
    if (disposed || ev?.detail?.sourceId === widget.id) return;
    items = loadHabits();
    render();
  };
  window.addEventListener('slate:habits-updated', onExternal);

  const offLang = onLanguageChange(() => {
    if (!disposed) render();
  });

  render();

  controllers.set(widget.id, {
    dispose: () => {
      disposed = true;
      window.removeEventListener('slate:habits-updated', onExternal);
      offLang?.();
    },
  });
}
