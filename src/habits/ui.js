import { t, onLanguageChange } from '../i18n.js';
import { createWidgetIconSvg, createChromeIconSvg } from '../ui-icons.js';
import {
  DAY_SHORT_KEYS,
  HABIT_COLORS,
  HABIT_TYPES,
  TIMES_OF_DAY,
  GROUP_ORDER,
  ALL_DAYS,
  TIME_RE,
  clampInt,
  toLocalDateKey,
  shiftLocalDays,
  dayIndexMon1,
  makeHabitId,
  normalizeEntries,
  getCounterValue,
  isDaySkip,
  isDayRelapse,
  isDayDone,
  computeWeekProgress,
  computeHabitStreak,
  computeBestStreak,
  computePeriodStats,
  loadHabits,
  saveHabits,
  normalizeHabitsData,
} from './model.js';
import { renderHabitsStatsView } from './stats-view.js';
import {
  registerModuleHandler,
  unregisterModuleHandler,
  highlightBridgeElement,
} from '../module-bridge.js';

const controllers = new Map();

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function formatShortDate(date) {
  const month = t(`habits.monthShort_${date.getMonth()}`);
  return `${date.getDate()} ${month}`;
}

function formatStreakLabel(streakObj) {
  if (!streakObj || streakObj.unit === 'weeks') {
    return t('habits.streakWeeks', { count: streakObj ? streakObj.count : 0 });
  }
  return t('habits.streakDays', { count: streakObj.count });
}

export function cleanupHabitsWidget(widgetId) {
  const ctrl = controllers.get(widgetId);
  if (ctrl) {
    ctrl.dispose();
    controllers.delete(widgetId);
  }
}

function createMoreIconSvg(size = 14) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  for (const cx of ['5', '12', '19']) {
    const c = document.createElementNS(ns, 'circle');
    c.setAttribute('cx', cx);
    c.setAttribute('cy', '12');
    c.setAttribute('r', '1.7');
    svg.appendChild(c);
  }
  return svg;
}

export function renderHabitsBody(bodyEl, widget, _state, helpers) {
  cleanupHabitsWidget(widget.id);
  widget.data = normalizeHabitsData(widget.data);
  const data = widget.data;

  let items = loadHabits();
  let formOpen = false;
  let advOpen = false;
  let editingId = null;
  let restExpanded = false;
  let archiveExpanded = false;
  let selectedType = 'check';
  let selectedScheduleType = 'days';
  let selectedDays = new Set(ALL_DAYS);
  let selectedWeeklyTarget = 3;
  let selectedTimeOfDay = 'any';
  let selectedColor = 'indigo';
  let disposed = false;

  // Floating popover state (mounted to document.body so it never clips).
  let activePopover = null;
  let activeAnchor = null;
  let activeCard = null;
  let activeHabitId = null;

  const closePopover = () => {
    if (activePopover) {
      activePopover.remove();
      activePopover = null;
    }
    if (activeAnchor) {
      activeAnchor.classList.remove('is-open');
      activeAnchor.setAttribute('aria-expanded', 'false');
      activeAnchor = null;
    }
    if (activeCard) {
      activeCard.classList.remove('has-menu-open');
      activeCard = null;
    }
    activeHabitId = null;
  };

  const root = el('div', 'hab-root');

  // Top bar (3-tab capsule switch + Add button)
  const topbar = el('div', 'hab-topbar');
  const modeSwitch = el('div', 'slate-pill-switch hab-mode-switch');
  const todayBtn = el('button', 'slate-pill-btn');
  todayBtn.type = 'button';
  const weekBtn = el('button', 'slate-pill-btn');
  weekBtn.type = 'button';
  const statsBtn = el('button', 'slate-pill-btn');
  statsBtn.type = 'button';
  modeSwitch.append(todayBtn, weekBtn, statsBtn);

  const addBtn = el('button', 'hab-add-btn');
  addBtn.type = 'button';
  const addLabel = el('span');
  addBtn.append(createChromeIconSvg('plus', 12), addLabel);
  topbar.append(modeSwitch, addBtn);

  // Compact inline form with progressive disclosure
  const form = el('form', 'hab-form');
  form.hidden = true;
  const formTitle = el('div', 'hab-form-title');
  const titleInput = el('input', 'hab-input');
  titleInput.type = 'text';
  titleInput.maxLength = 100;

  // Type capsule switch
  const typeSwitch = el('div', 'slate-pill-switch hab-form-switch hab-form-switch-3');
  const typeBtns = new Map();
  for (const tp of HABIT_TYPES) {
    const b = el('button', 'slate-pill-btn');
    b.type = 'button';
    b.dataset.type = tp;
    b.addEventListener('click', () => {
      selectedType = tp;
      syncFormState();
    });
    typeBtns.set(tp, b);
    typeSwitch.append(b);
  }

  // Counter fields (single compact row)
  const counterFields = el('div', 'hab-counter-fields');
  const targetWrap = el('label', 'hab-mini-field');
  const targetLbl = el('span', 'hab-field-lbl');
  const targetInput = el('input', 'hab-input hab-num-input');
  targetInput.type = 'number';
  targetInput.min = '1';
  targetInput.max = '99999';
  targetInput.value = '8';
  targetWrap.append(targetLbl, targetInput);

  const unitWrap = el('label', 'hab-mini-field hab-mini-field-grow');
  const unitLbl = el('span', 'hab-field-lbl');
  const unitInput = el('input', 'hab-input');
  unitInput.type = 'text';
  unitInput.maxLength = 16;
  unitWrap.append(unitLbl, unitInput);

  const stepWrap = el('label', 'hab-mini-field');
  const stepLbl = el('span', 'hab-field-lbl');
  const stepInput = el('input', 'hab-input hab-num-input');
  stepInput.type = 'number';
  stepInput.min = '1';
  stepInput.max = '9999';
  stepInput.value = '1';
  stepWrap.append(stepLbl, stepInput);
  counterFields.append(targetWrap, unitWrap, stepWrap);

  // Schedule section (hidden for 'quit')
  const schedSection = el('div', 'hab-form-section');
  const schedHead = el('div', 'hab-sched-head');
  const schedSwitch = el('div', 'slate-pill-switch hab-form-switch hab-form-switch-2');
  const schedDaysBtn = el('button', 'slate-pill-btn');
  schedDaysBtn.type = 'button';
  const schedWeeklyBtn = el('button', 'slate-pill-btn');
  schedWeeklyBtn.type = 'button';
  schedSwitch.append(schedDaysBtn, schedWeeklyBtn);
  const everyDayBtn = el('button', 'hab-text-link');
  everyDayBtn.type = 'button';
  schedHead.append(schedSwitch, everyDayBtn);

  const daysWrap = el('div', 'hab-days-row');
  const dayBtns = ALL_DAYS.map((dayNum) => {
    const b = el('button', 'hab-day-pill');
    b.type = 'button';
    b.dataset.day = String(dayNum);
    b.addEventListener('click', () => {
      if (selectedDays.has(dayNum)) {
        if (selectedDays.size > 1) selectedDays.delete(dayNum);
      } else {
        selectedDays.add(dayNum);
      }
      syncFormState();
    });
    daysWrap.append(b);
    return b;
  });

  const weeklyWrap = el('div', 'hab-week-count-row');
  const weeklyBtns = ALL_DAYS.map((n) => {
    const b = el('button', 'hab-day-pill');
    b.type = 'button';
    b.textContent = String(n);
    b.dataset.count = String(n);
    b.addEventListener('click', () => {
      selectedWeeklyTarget = n;
      syncFormState();
    });
    weeklyWrap.append(b);
    return b;
  });
  schedSection.append(schedHead, daysWrap, weeklyWrap);

  // Color row (compact, no oversized header)
  const colorRow = el('div', 'hab-colors-row');
  const colorBtns = HABIT_COLORS.map((color) => {
    const b = el('button', 'hab-color-dot');
    b.type = 'button';
    b.dataset.color = color;
    b.addEventListener('click', () => {
      selectedColor = color;
      syncFormState();
    });
    colorRow.append(b);
    return b;
  });

  // Progressive disclosure spoiler ("More options")
  const advToggle = el('button', 'hab-adv-toggle');
  advToggle.type = 'button';
  const advToggleLbl = el('span');
  advToggle.append(createChromeIconSvg('chevron-right', 11), advToggleLbl);
  advToggle.addEventListener('click', () => {
    advOpen = !advOpen;
    syncFormState();
  });

  const advBody = el('div', 'hab-form-advanced');
  const noteInput = el('input', 'hab-input');
  noteInput.type = 'text';
  noteInput.maxLength = 160;

  const timeSwitch = el('div', 'slate-pill-switch hab-form-switch hab-form-switch-4');
  const timeBtns = new Map();
  for (const tod of TIMES_OF_DAY) {
    const b = el('button', 'slate-pill-btn');
    b.type = 'button';
    b.dataset.tod = tod;
    b.addEventListener('click', () => {
      selectedTimeOfDay = tod;
      syncFormState();
    });
    timeBtns.set(tod, b);
    timeSwitch.append(b);
  }

  const reminderRow = el('div', 'hab-reminder-row');
  const reminderLbl = el('span', 'hab-field-lbl');
  const reminderInput = el('input', 'hab-input hab-time-input');
  reminderInput.type = 'time';
  const reminderClearBtn = el('button', 'hab-icon-btn');
  reminderClearBtn.type = 'button';
  reminderClearBtn.append(createChromeIconSvg('close', 11));
  reminderClearBtn.addEventListener('click', () => {
    reminderInput.value = '';
    reminderClearBtn.hidden = true;
  });
  reminderInput.addEventListener('input', () => {
    reminderClearBtn.hidden = !reminderInput.value;
  });
  reminderRow.append(reminderLbl, reminderInput, reminderClearBtn);
  advBody.append(noteInput, timeSwitch, reminderRow);

  const errEl = el('div', 'hab-form-error');
  errEl.hidden = true;

  const formActions = el('div', 'hab-form-actions');
  const cancelBtn = el('button', 'hab-mini-btn');
  cancelBtn.type = 'button';
  const saveBtn = el('button', 'hab-mini-btn is-primary');
  saveBtn.type = 'submit';
  formActions.append(cancelBtn, saveBtn);

  form.append(
    formTitle,
    titleInput,
    typeSwitch,
    counterFields,
    schedSection,
    colorRow,
    advToggle,
    advBody,
    errEl,
    formActions,
  );

  // Borderless Today progress strip
  const progressStrip = el('div', 'hab-progress-strip');
  const progressSummary = el('span', 'hab-progress-summary');
  const progressTrack = el('div', 'hab-progress-track');
  const progressFill = el('div', 'hab-progress-fill');
  progressTrack.append(progressFill);
  progressStrip.append(progressSummary, progressTrack);

  // Main content container
  const content = el('div', 'hab-content');
  root.append(topbar, form, progressStrip, content);
  bodyEl.replaceChildren(root);

  const syncFormState = () => {
    const isQuit = selectedType === 'quit';
    const isCounter = selectedType === 'counter';
    counterFields.hidden = !isCounter;
    schedSection.hidden = isQuit;
    daysWrap.hidden = selectedScheduleType !== 'days';
    weeklyWrap.hidden = selectedScheduleType !== 'weekly_target';
    everyDayBtn.hidden = selectedScheduleType !== 'days' || selectedDays.size === 7;
    advBody.hidden = !advOpen;
    advToggle.classList.toggle('is-open', advOpen);

    for (const [tp, b] of typeBtns.entries()) {
      b.classList.toggle('is-active', selectedType === tp);
    }
    schedDaysBtn.classList.toggle('is-active', selectedScheduleType === 'days');
    schedWeeklyBtn.classList.toggle('is-active', selectedScheduleType === 'weekly_target');
    dayBtns.forEach((b, idx) => {
      b.classList.toggle('is-active', selectedDays.has(idx + 1));
    });
    weeklyBtns.forEach((b, idx) => {
      b.classList.toggle('is-active', selectedWeeklyTarget === idx + 1);
    });
    for (const [tod, b] of timeBtns.entries()) {
      b.classList.toggle('is-active', selectedTimeOfDay === tod);
    }
    colorBtns.forEach((b) => {
      b.classList.toggle('is-active', b.dataset.color === selectedColor);
    });
    reminderClearBtn.hidden = !reminderInput.value;
  };

  const applyStaticLabels = () => {
    todayBtn.textContent = t('habits.tabToday');
    weekBtn.textContent = t('habits.tabWeek');
    statsBtn.textContent = t('habits.tabStats');
    addLabel.textContent = t('habits.addBtn');
    formTitle.textContent = editingId ? t('habits.formEditTitle') : t('habits.formNewTitle');
    titleInput.placeholder = t('habits.titlePlaceholder');
    noteInput.placeholder = t('habits.notePlaceholder');
    typeBtns.get('check').textContent = t('habits.typeCheck');
    typeBtns.get('counter').textContent = t('habits.typeCounter');
    typeBtns.get('quit').textContent = t('habits.typeQuit');
    targetLbl.textContent = t('habits.targetLabel');
    unitLbl.textContent = t('habits.unitLabel');
    unitInput.placeholder = t('habits.unitPlaceholder');
    stepLbl.textContent = t('habits.stepLabel');
    schedDaysBtn.textContent = t('habits.scheduleDays');
    schedWeeklyBtn.textContent = t('habits.scheduleWeekly');
    everyDayBtn.textContent = t('habits.everyDayBtn');
    advToggleLbl.textContent = t('habits.moreOptions');
    TIMES_OF_DAY.forEach((tod) => {
      timeBtns.get(tod).textContent = t(`habits.time_${tod}`);
    });
    reminderLbl.textContent = t('habits.reminderLabel');
    reminderClearBtn.title = t('habits.reminderClearTitle');
    cancelBtn.textContent = t('common.cancel');
    saveBtn.textContent = t('common.save');
    dayBtns.forEach((b, idx) => {
      b.textContent = t(`habits.dayShort_${DAY_SHORT_KEYS[idx]}`);
    });
    colorBtns.forEach((b) => {
      b.title = t(`habits.color_${b.dataset.color}`);
    });
  };

  const openNewForm = () => {
    closePopover();
    editingId = null;
    advOpen = false;
    titleInput.value = '';
    noteInput.value = '';
    selectedType = 'check';
    selectedScheduleType = 'days';
    selectedDays = new Set(ALL_DAYS);
    selectedWeeklyTarget = 3;
    selectedTimeOfDay = 'any';
    selectedColor = 'indigo';
    targetInput.value = '8';
    unitInput.value = '';
    stepInput.value = '1';
    reminderInput.value = '';
    errEl.hidden = true;
    formOpen = true;
    form.hidden = false;
    applyStaticLabels();
    syncFormState();
    titleInput.focus();
  };

  const openEditForm = (habit) => {
    closePopover();
    editingId = habit.id;
    titleInput.value = habit.title;
    noteInput.value = habit.note;
    selectedType = habit.type;
    selectedScheduleType = habit.scheduleType;
    selectedDays = new Set(habit.days);
    selectedWeeklyTarget = habit.weeklyTarget;
    selectedTimeOfDay = habit.timeOfDay;
    selectedColor = habit.color;
    targetInput.value = String(habit.target);
    unitInput.value = habit.unit;
    stepInput.value = String(habit.step);
    reminderInput.value = habit.reminderTime || '';
    advOpen = Boolean(habit.note || habit.timeOfDay !== 'any' || habit.reminderTime);
    errEl.hidden = true;
    formOpen = true;
    form.hidden = false;
    applyStaticLabels();
    syncFormState();
    titleInput.focus();
  };

  const closeForm = () => {
    formOpen = false;
    editingId = null;
    form.hidden = true;
    errEl.hidden = true;
  };

  const persist = () => {
    closePopover();
    saveHabits(items, widget.id);
    render();
  };

  const mutateHabit = (habitId, fn) => {
    const h = items.find((item) => item.id === habitId);
    if (!h) return;
    fn(h);
    persist();
  };

  const toggleDate = (habit, dateKey) => {
    mutateHabit(habit.id, (h) => {
      if (h.type === 'quit') {
        const todayKey = toLocalDateKey(new Date());
        if (dateKey < h.createdAt || dateKey > todayKey) return;
        if (isDayRelapse(h, dateKey)) {
          delete h.entries[dateKey];
        } else {
          h.entries[dateKey] = { status: 'relapse' };
        }
        return;
      }
      if (isDayDone(h, dateKey)) {
        delete h.entries[dateKey];
      } else if (h.type === 'counter') {
        h.entries[dateKey] = { status: 'done', value: h.target };
      } else {
        h.entries[dateKey] = { status: 'done' };
      }
    });
  };

  const adjustCounter = (habit, dateKey, delta) => {
    mutateHabit(habit.id, (h) => {
      const cur = getCounterValue(h, dateKey);
      const next = Math.max(0, cur + delta);
      if (next <= 0) {
        delete h.entries[dateKey];
      } else {
        h.entries[dateKey] = {
          status: next >= h.target ? 'done' : 'progress',
          value: next,
        };
      }
    });
  };

  const toggleSkip = (habit, dateKey) => {
    if (habit.type === 'quit') return;
    mutateHabit(habit.id, (h) => {
      if (isDaySkip(h, dateKey)) {
        delete h.entries[dateKey];
      } else {
        h.entries[dateKey] = { status: 'skip' };
      }
    });
  };

  const archiveHabit = (habitId) => {
    mutateHabit(habitId, (h) => {
      h.archived = true;
      h.archivedAt = toLocalDateKey(new Date());
    });
    if (editingId === habitId) closeForm();
  };

  const restoreHabit = (habitId) => {
    mutateHabit(habitId, (h) => {
      h.archived = false;
      h.archivedAt = '';
    });
  };

  const deleteHabit = (habitId) => {
    items = items.filter((h) => h.id !== habitId);
    if (editingId === habitId) closeForm();
    if (data.statsFilter === habitId) {
      data.statsFilter = 'all';
      helpers?.save?.();
    }
    persist();
  };

  const reorderActive = (habitId, dir) => {
    const activeIndices = [];
    items.forEach((h, idx) => {
      if (!h.archived) activeIndices.push(idx);
    });
    const pos = activeIndices.findIndex((i) => items[i].id === habitId);
    if (pos < 0) return;
    const swapPos = pos + dir;
    if (swapPos < 0 || swapPos >= activeIndices.length) return;
    const a = activeIndices[pos];
    const b = activeIndices[swapPos];
    const tmp = items[a];
    items[a] = items[b];
    items[b] = tmp;
    persist();
  };

  const openPopover = (anchorBtn, cardEl, habit, todayKey, canUp, canDown) => {
    if (activeHabitId === habit.id) {
      closePopover();
      return;
    }
    closePopover();

    const menu = el('div', 'hab-popover');
    menu.setAttribute('role', 'menu');
    const surface = document.documentElement.getAttribute('data-surface');
    if (surface) menu.dataset.surface = surface;

    const addItem = (iconName, label, onClick, opts = {}) => {
      const btn = el(
        'button',
        `hab-popover-item${opts.danger ? ' is-danger' : ''}`,
      );
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      if (opts.disabled) btn.disabled = true;
      btn.append(createChromeIconSvg(iconName, 12), el('span', '', label));
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        closePopover();
        onClick();
      });
      menu.append(btn);
    };

    const addSep = () => menu.append(el('div', 'hab-popover-sep'));

    if (habit.type === 'quit') {
      const relapsed = isDayRelapse(habit, todayKey);
      addItem(
        relapsed ? 'reset' : 'close',
        relapsed ? t('habits.menuUndoRelapse') : t('habits.menuRelapse'),
        () => toggleDate(habit, todayKey),
      );
    } else {
      const skipped = isDaySkip(habit, todayKey);
      addItem(
        'snowflake',
        skipped ? t('habits.menuUnfreeze') : t('habits.menuFreeze'),
        () => toggleSkip(habit, todayKey),
      );
    }

    addSep();
    if (canUp) addItem('arrow-up', t('habits.menuMoveUp'), () => reorderActive(habit.id, -1));
    if (canDown) addItem('arrow-down', t('habits.menuMoveDown'), () => reorderActive(habit.id, 1));
    addItem('rename', t('habits.editTitle'), () => openEditForm(habit));
    addItem('archive', t('habits.archiveBtn'), () => archiveHabit(habit.id));
    addSep();
    addItem('close', t('habits.deleteTitle'), () => deleteHabit(habit.id), { danger: true });

    document.body.append(menu);
    const rect = anchorBtn.getBoundingClientRect();
    const mw = menu.offsetWidth || 172;
    const mh = menu.offsetHeight || 200;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = Math.round(rect.right - mw);
    if (left < 8) left = 8;
    if (left + mw > vw - 8) left = vw - mw - 8;
    let top = Math.round(rect.bottom + 4);
    if (top + mh > vh - 8) top = Math.max(8, Math.round(rect.top - mh - 4));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;

    activePopover = menu;
    activeAnchor = anchorBtn;
    activeCard = cardEl;
    activeHabitId = habit.id;
    anchorBtn.classList.add('is-open');
    anchorBtn.setAttribute('aria-expanded', 'true');
    cardEl.classList.add('has-menu-open');
  };

  const buildEmpty = (msg) => {
    const box = el('div', 'hab-empty');
    box.append(createWidgetIconSvg('habits', 26), el('div', 'hab-empty-text', msg));
    return box;
  };

  const buildHabitCard = (habit, today, todayKey, isRest, canUp, canDown) => {
    const skipped = isDaySkip(habit, todayKey);
    const relapsed = isDayRelapse(habit, todayKey);
    const done = isDayDone(habit, todayKey, todayKey);
    const card = el(
      'div',
      `hab-card${done && !relapsed ? ' is-done' : ''}${isRest ? ' is-rest' : ''}${skipped ? ' is-skipped' : ''}${relapsed ? ' is-relapsed' : ''}${habit.type === 'counter' ? ' is-counter' : ''}${habit.type === 'quit' ? ' is-quit' : ''}`,
    );
    card.dataset.color = habit.color;
    card.dataset.habitId = habit.id;

    // 1. Left zone (strictly 1 control/indicator)
    if (habit.type === 'quit') {
      const shieldWrap = el('div', `hab-quit-icon${relapsed ? ' is-relapsed' : ''}`);
      shieldWrap.append(createChromeIconSvg('shield', 14));
      card.append(shieldWrap);
    } else if (habit.type === 'counter') {
      if (skipped) {
        const unfreezeDot = el('button', 'hab-counter-dot is-skip');
        unfreezeDot.type = 'button';
        unfreezeDot.title = t('habits.unfreezeTitle');
        unfreezeDot.append(createChromeIconSvg('snowflake', 12));
        unfreezeDot.addEventListener('click', () => toggleSkip(habit, todayKey));
        card.append(unfreezeDot);
      } else {
        const dot = el('span', `hab-counter-dot${done ? ' is-done' : ''}`);
        dot.setAttribute('aria-hidden', 'true');
        card.append(dot);
      }
    } else {
      const checkBtn = el(
        'button',
        `hab-check-btn${done ? ' is-done' : ''}${skipped ? ' is-skip' : ''}`,
      );
      checkBtn.type = 'button';
      checkBtn.title = skipped
        ? t('habits.unfreezeTitle')
        : done
          ? t('habits.uncheckTitle')
          : t('habits.checkTitle');
      if (skipped) {
        checkBtn.append(createChromeIconSvg('snowflake', 11));
        checkBtn.addEventListener('click', () => toggleSkip(habit, todayKey));
      } else {
        if (done) checkBtn.append(createChromeIconSvg('check', 12));
        checkBtn.addEventListener('click', () => toggleDate(habit, todayKey));
      }
      card.append(checkBtn);
    }

    // 2. Center zone (title + optional quiet dot-separated meta line)
    const meta = el('div', 'hab-card-meta');
    meta.append(el('div', 'hab-card-title', habit.title));

    const subParts = [];
    if (skipped) {
      subParts.push(el('span', 'hab-sub-txt', t('habits.frozenLabel')));
    } else if (relapsed) {
      subParts.push(el('span', 'hab-sub-relapse', t('habits.quitRelapseLabel')));
      const undoLink = el('button', 'hab-inline-undo', t('habits.undoShort'));
      undoLink.type = 'button';
      undoLink.addEventListener('click', () => toggleDate(habit, todayKey));
      subParts.push(undoLink);
    }
    if (habit.type === 'counter' && habit.unit && !skipped) {
      subParts.push(el('span', 'hab-sub-txt', habit.unit));
    }
    if (habit.note) {
      subParts.push(el('span', 'hab-sub-note', habit.note));
    }
    if (habit.scheduleType === 'weekly_target') {
      const wp = computeWeekProgress(habit, today, todayKey);
      subParts.push(
        el(
          'span',
          `hab-sub-weekly${wp.met ? ' is-met' : ''}`,
          t('habits.weeklyCompact', { done: wp.done, target: wp.effectiveTarget }),
        ),
      );
    }
    if (habit.type === 'quit' && !relapsed) {
      const best = computeBestStreak(habit, today);
      subParts.push(el('span', 'hab-sub-txt', t('habits.quitBestSub', { count: best.count })));
    }
    if (habit.reminderTime) {
      subParts.push(el('span', 'hab-sub-time', habit.reminderTime));
    }

    if (subParts.length > 0) {
      const subLine = el('div', 'hab-card-sub');
      subParts.forEach((node, idx) => {
        if (idx > 0) subLine.append(el('span', 'hab-sub-sep', '·'));
        subLine.append(node);
      });
      meta.append(subLine);
    }
    card.append(meta);

    // 3. Right zone (strictly 1 compact metric/stepper + ⋯ button)
    const right = el('div', 'hab-card-right');
    if (habit.type === 'counter' && !skipped) {
      const val = getCounterValue(habit, todayKey);
      const stepper = el('div', 'hab-stepper');
      const decBtn = el('button', 'hab-step-btn');
      decBtn.type = 'button';
      decBtn.title = t('habits.stepDecTitle');
      decBtn.disabled = val <= 0;
      decBtn.append(createChromeIconSvg('minus', 10));
      decBtn.addEventListener('click', () => adjustCounter(habit, todayKey, -habit.step));

      const valLabel = el('span', 'hab-step-val', `${val}/${habit.target}`);

      const incBtn = el('button', 'hab-step-btn');
      incBtn.type = 'button';
      incBtn.title = t('habits.stepIncTitle');
      incBtn.append(createChromeIconSvg('plus', 10));
      incBtn.addEventListener('click', () => adjustCounter(habit, todayKey, habit.step));

      stepper.append(decBtn, valLabel, incBtn);
      right.append(stepper);
    } else if (habit.type === 'quit') {
      if (!relapsed) {
        const streak = computeHabitStreak(habit, today);
        const cleanLabel = el('span', 'hab-streak-quiet is-quit', formatStreakLabel(streak));
        right.append(cleanLabel);
      }
    } else if (!skipped) {
      const streak = computeHabitStreak(habit, today);
      if (streak.count > 0) {
        const st = el('span', 'hab-streak-quiet');
        st.title = t('habits.streakTitle');
        st.append(createChromeIconSvg('flame', 10), el('span', '', formatStreakLabel(streak)));
        right.append(st);
      }
    }

    const moreBtn = el('button', 'hab-more-btn');
    moreBtn.type = 'button';
    moreBtn.title = t('habits.moreActionsTitle');
    moreBtn.setAttribute('aria-haspopup', 'menu');
    moreBtn.setAttribute('aria-expanded', 'false');
    moreBtn.append(createMoreIconSvg(14));
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openPopover(moreBtn, card, habit, todayKey, canUp, canDown);
    });
    right.append(moreBtn);
    card.append(right);

    // Ultra-thin 2.5px progress bar along the bottom edge for counters
    if (habit.type === 'counter' && !skipped) {
      const val = getCounterValue(habit, todayKey);
      const pct = Math.min(100, Math.round((val / habit.target) * 100));
      const bottomBar = el('div', 'hab-card-bar-bottom');
      const bottomFill = el('div', 'hab-card-bar-fill');
      bottomFill.style.width = `${pct}%`;
      bottomBar.append(bottomFill);
      card.append(bottomBar);
    }

    return card;
  };

  const renderTodayView = () => {
    const today = new Date();
    const todayKey = toLocalDateKey(today);
    const todayDow = dayIndexMon1(today);
    const activeItems = items.filter((h) => !h.archived);

    if (activeItems.length === 0) {
      progressStrip.hidden = true;
      content.replaceChildren(buildEmpty(t('habits.emptyList')));
      return;
    }

    const orderIndex = new Map();
    activeItems.forEach((h, i) => orderIndex.set(h.id, i));

    const dueItems = [];
    const restItems = [];
    for (const h of activeItems) {
      if (h.type === 'quit' || h.scheduleType === 'weekly_target' || h.days.includes(todayDow)) {
        dueItems.push(h);
      } else {
        restItems.push(h);
      }
    }

    let progressDone = 0;
    let progressTotal = 0;
    for (const h of dueItems) {
      if (isDaySkip(h, todayKey)) continue;
      if (h.type === 'quit') {
        progressTotal += 1;
        if (!isDayRelapse(h, todayKey)) progressDone += 1;
      } else if (h.scheduleType === 'weekly_target') {
        const wp = computeWeekProgress(h, today, todayKey);
        if (isDayDone(h, todayKey, todayKey) || !wp.met) {
          progressTotal += 1;
          if (isDayDone(h, todayKey, todayKey)) progressDone += 1;
        }
      } else {
        progressTotal += 1;
        if (isDayDone(h, todayKey, todayKey)) progressDone += 1;
      }
    }

    progressStrip.hidden = false;
    progressSummary.textContent = t('habits.todaySummary', {
      done: progressDone,
      total: progressTotal,
    });
    const pct = progressTotal > 0 ? Math.round((progressDone / progressTotal) * 100) : 0;
    progressFill.style.width = `${pct}%`;

    const list = el('div', 'hab-list');
    list.addEventListener('scroll', closePopover, { passive: true });

    if (dueItems.length === 0) {
      list.append(buildEmpty(t('habits.emptyToday')));
    } else {
      const useGroups = dueItems.some((h) => h.timeOfDay !== 'any');
      const appendCard = (h) => {
        const idx = orderIndex.get(h.id);
        list.append(
          buildHabitCard(h, today, todayKey, false, idx > 0, idx < activeItems.length - 1),
        );
      };
      if (useGroups) {
        for (const groupKey of GROUP_ORDER) {
          const group = dueItems.filter((h) => h.timeOfDay === groupKey);
          if (group.length === 0) continue;
          list.append(el('div', 'hab-group-header', t(`habits.group_${groupKey}`)));
          for (const h of group) appendCard(h);
        }
      } else {
        for (const h of dueItems) appendCard(h);
      }
    }

    if (restItems.length > 0) {
      const restToggle = el('button', `hab-rest-toggle${restExpanded ? ' is-open' : ''}`);
      restToggle.type = 'button';
      restToggle.append(
        createChromeIconSvg('chevron-right', 11),
        el('span', '', t('habits.restingToday', { count: restItems.length })),
      );
      restToggle.addEventListener('click', () => {
        restExpanded = !restExpanded;
        renderTodayView();
      });
      list.append(restToggle);
      if (restExpanded) {
        for (const h of restItems) {
          const idx = orderIndex.get(h.id);
          list.append(
            buildHabitCard(h, today, todayKey, true, idx > 0, idx < activeItems.length - 1),
          );
        }
      }
    }

    content.replaceChildren(list);
  };

  const renderWeekView = () => {
    progressStrip.hidden = true;
    const activeItems = items.filter((h) => !h.archived);
    if (activeItems.length === 0) {
      content.replaceChildren(buildEmpty(t('habits.emptyList')));
      return;
    }

    const today = new Date();
    const todayKey = toLocalDateKey(today);
    const last7Dates = [];
    for (let i = 6; i >= 0; i -= 1) last7Dates.push(shiftLocalDays(today, -i));

    const wrap = el('div', 'hab-matrix-wrap');
    const head = el('div', 'hab-matrix-head');
    head.append(el('div', 'hab-matrix-name-col', t('habits.matrixHabitCol')));
    const dayHeadGrid = el('div', 'hab-matrix-days');
    last7Dates.forEach((d) => {
      const col = el('div', `hab-matrix-day-col${toLocalDateKey(d) === todayKey ? ' is-today' : ''}`);
      col.append(
        el('span', 'hab-matrix-dow', t(`habits.dayShort_${DAY_SHORT_KEYS[dayIndexMon1(d) - 1]}`)),
        el('span', 'hab-matrix-num', String(d.getDate())),
      );
      dayHeadGrid.append(col);
    });
    head.append(dayHeadGrid, el('div', 'hab-matrix-stat-col'));
    wrap.append(head);

    const list = el('div', 'hab-matrix-list');
    for (const habit of activeItems) {
      const row = el('div', 'hab-matrix-row');
      const nameEl = el('div', 'hab-matrix-name', habit.title);
      nameEl.title = habit.note ? `${habit.title} — ${habit.note}` : habit.title;
      row.append(nameEl);

      const cellsGrid = el('div', 'hab-matrix-days');
      last7Dates.forEach((d) => {
        const key = toLocalDateKey(d);
        const isToday = key === todayKey;
        const skipped = isDaySkip(habit, key);
        const relapsed = isDayRelapse(habit, key);
        const done = isDayDone(habit, key, todayKey);
        const beforeCreated = habit.type === 'quit' && key < habit.createdAt;
        const isRest =
          habit.type !== 'quit' &&
          habit.scheduleType === 'days' &&
          !habit.days.includes(dayIndexMon1(d));
        const val = habit.type === 'counter' ? getCounterValue(habit, key) : 0;
        const isPartial = habit.type === 'counter' && !skipped && val > 0 && val < habit.target;

        const cls = [
          'hab-cell',
          isToday ? 'is-today' : '',
          isRest ? 'is-rest' : '',
          skipped ? 'is-skip' : '',
          relapsed ? 'is-relapse' : '',
          done && !relapsed ? 'is-done' : '',
          isPartial ? 'is-progress' : '',
          habit.type === 'quit' && done ? 'is-quit-clean' : '',
          beforeCreated ? 'is-disabled' : '',
        ]
          .filter(Boolean)
          .join(' ');

        const cell = el('button', cls);
        cell.type = 'button';
        cell.dataset.color = habit.color;
        cell.disabled = beforeCreated;

        if (skipped) {
          cell.title = `${formatShortDate(d)} · ${t('habits.frozenLabel')}`;
          cell.append(createChromeIconSvg('snowflake', 10));
        } else if (relapsed) {
          cell.title = `${formatShortDate(d)} · ${t('habits.quitRelapseLabel')}`;
          cell.append(createChromeIconSvg('close', 10));
        } else if (habit.type === 'quit' && done) {
          cell.title = `${formatShortDate(d)} · ${t('habits.quitCleanLabel')}`;
        } else if (habit.type === 'counter' && val > 0) {
          cell.title = `${formatShortDate(d)} · ${val} / ${habit.target}${habit.unit ? ` ${habit.unit}` : ''}`;
          if (done) cell.append(createChromeIconSvg('check', 10));
        } else {
          cell.title = formatShortDate(d);
          if (done) cell.append(createChromeIconSvg('check', 10));
        }

        cell.addEventListener('click', (e) => {
          if (beforeCreated) return;
          if (e.shiftKey && habit.type !== 'quit') {
            toggleSkip(habit, key);
            return;
          }
          toggleDate(habit, key);
        });
        cell.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          if (habit.type !== 'quit') toggleSkip(habit, key);
        });

        cellsGrid.append(cell);
      });

      const streak = computeHabitStreak(habit, today);
      const statCol = el('div', 'hab-matrix-stat');
      statCol.textContent = streak.count > 0 ? formatStreakLabel(streak) : '—';
      statCol.title = `${computePeriodStats(habit, today, 7).pct}%`;
      row.append(cellsGrid, statCol);
      list.append(row);
    }

    const hint = el('div', 'hab-matrix-hint', t('habits.matrixHint'));
    wrap.append(list, hint);
    content.replaceChildren(wrap);
  };


  const renderStatsView = () => {
    renderHabitsStatsView({
      items,
      data,
      helpers,
      content,
      progressStrip,
      buildEmpty,
      el,
      formatShortDate,
      formatStreakLabel,
      getArchiveExpanded: () => archiveExpanded,
      setArchiveExpanded: (v) => { archiveExpanded = v; },
      onRestore: restoreHabit,
      onDelete: deleteHabit,
      rerender: () => renderStatsView(),
    });
  };

  const render = () => {
    if (disposed) return;
    closePopover();
    applyStaticLabels();
    todayBtn.classList.toggle('is-active', data.mode === 'today');
    weekBtn.classList.toggle('is-active', data.mode === 'week');
    statsBtn.classList.toggle('is-active', data.mode === 'stats');
    form.hidden = !formOpen;
    if (formOpen) syncFormState();
    if (data.mode === 'week') {
      renderWeekView();
    } else if (data.mode === 'stats') {
      renderStatsView();
    } else {
      renderTodayView();
    }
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
  statsBtn.addEventListener('click', () => {
    data.mode = 'stats';
    helpers?.save?.();
    render();
  });
  addBtn.addEventListener('click', () => {
    if (formOpen && !editingId) closeForm();
    else openNewForm();
  });
  schedDaysBtn.addEventListener('click', () => {
    selectedScheduleType = 'days';
    syncFormState();
  });
  schedWeeklyBtn.addEventListener('click', () => {
    selectedScheduleType = 'weekly_target';
    syncFormState();
  });
  everyDayBtn.addEventListener('click', () => {
    selectedDays = new Set(ALL_DAYS);
    syncFormState();
  });
  cancelBtn.addEventListener('click', closeForm);

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const title = titleInput.value.trim();
    if (!title) {
      errEl.textContent = t('habits.errTitleRequired');
      errEl.hidden = false;
      titleInput.focus();
      return;
    }
    const note = noteInput.value.trim();
    const isQuit = selectedType === 'quit';
    const isCounter = selectedType === 'counter';
    const target = isCounter ? clampInt(targetInput.value, 1, 99999, 1) : 1;
    const unit = isCounter ? unitInput.value.trim().slice(0, 16) : '';
    const step = isCounter ? clampInt(stepInput.value, 1, 9999, 1) : 1;
    const scheduleType = isQuit ? 'days' : selectedScheduleType;
    const days = isQuit
      ? [...ALL_DAYS]
      : Array.from(selectedDays).sort((a, b) => a - b);
    const rawRem = reminderInput.value.trim();
    const reminderTime = TIME_RE.test(rawRem) ? rawRem : '';

    if (editingId) {
      const targetItem = items.find((h) => h.id === editingId);
      if (targetItem) {
        const nextEntries = normalizeEntries(
          { entries: targetItem.entries },
          selectedType,
          target,
        );
        Object.assign(targetItem, {
          title: title.slice(0, 100),
          note: note.slice(0, 160),
          type: selectedType,
          target,
          unit,
          step,
          scheduleType,
          days: days.length > 0 ? days : [...ALL_DAYS],
          weeklyTarget: selectedWeeklyTarget,
          timeOfDay: selectedTimeOfDay,
          reminderTime,
          color: selectedColor,
          entries: nextEntries,
        });
      }
    } else {
      items.push({
        id: makeHabitId(),
        title: title.slice(0, 100),
        note: note.slice(0, 160),
        color: selectedColor,
        type: selectedType,
        target,
        unit,
        step,
        scheduleType,
        days: days.length > 0 ? days : [...ALL_DAYS],
        weeklyTarget: selectedWeeklyTarget,
        timeOfDay: selectedTimeOfDay,
        reminderTime,
        archived: false,
        archivedAt: '',
        createdAt: toLocalDateKey(new Date()),
        entries: {},
      });
    }

    closeForm();
    persist();
  });

  const onDocPointerDown = (e) => {
    if (!activePopover) return;
    if (activePopover.contains(e.target)) return;
    if (activeAnchor && activeAnchor.contains(e.target)) return;
    closePopover();
  };
  const onDocKeyDown = (e) => {
    if (e.key === 'Escape' && activePopover) {
      e.stopPropagation();
      closePopover();
    }
  };
  const onWinResize = () => closePopover();

  document.addEventListener('pointerdown', onDocPointerDown);
  document.addEventListener('keydown', onDocKeyDown, true);
  window.addEventListener('resize', onWinResize);

  const onExternal = (e) => {
    if (e.detail?.sourceId === widget.id) return;
    items = loadHabits();
    render();
  };
  window.addEventListener('slate:habits-updated', onExternal);

  const offLang = onLanguageChange(() => {
    render();
  });

  controllers.set(widget.id, {
    dispose() {
      disposed = true;
      closePopover();
      document.removeEventListener('pointerdown', onDocPointerDown);
      document.removeEventListener('keydown', onDocKeyDown, true);
      window.removeEventListener('resize', onWinResize);
      window.removeEventListener('slate:habits-updated', onExternal);
      unregisterModuleHandler(widget.id);
      if (typeof offLang === 'function') offLang();
    },
  });

  render();

  registerModuleHandler('habits', widget.id, {
    highlightItem: (habitId) => {
      if (disposed || !habitId) return;
      if (data.mode !== 'today') {
        data.mode = 'today';
        helpers?.save?.();
        render();
      }
      const safeId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(habitId) : habitId;
      requestAnimationFrame(() => {
        const target = root.querySelector(`[data-habit-id="${safeId}"]`);
        if (target) highlightBridgeElement(target);
      });
    },
  });
}

