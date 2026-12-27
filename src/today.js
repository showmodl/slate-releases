import { t, getLang, onLanguageChange } from './i18n.js';
import { createWidgetIconSvg, createChromeIconSvg } from './ui-icons.js';
import { getDisabledModules } from './widgets-drawer.js';
import {
  loadHabits,
  saveHabits,
  toLocalDateKey,
  dayIndexMon1,
  isDayDone,
  isDaySkip,
  isDayRelapse,
  getCounterValue,
  computeHabitStreak,
  computeWeekProgress,
} from './habits/model.js';

const SCHEDULE_KEY = 'slate_schedule_v1';
const WORKSPACE_PREFIX = 'slate_workspace_';
const REFRESH_INTERVAL_MS = 30_000;
const controllers = new Map();

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function pad2(n) {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0');
}

function minToTimeStr(min) {
  const clamped = Math.max(0, Math.min(1440, Math.round(Number(min) || 0)));
  if (clamped === 1440) return '23:59';
  return `${pad2(Math.floor(clamped / 60))}:${pad2(clamped % 60)}`;
}

function formatWait(mins) {
  const m = Math.max(1, Math.round(mins));
  if (m < 60) return t('schedule.inMinutes', { min: m });
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (rem === 0) return t('schedule.inHours', { hours: h });
  return t('schedule.inHoursMin', { hours: h, min: rem });
}

function formatHeaderDate(now) {
  const lang = getLang();
  const locale = lang === 'uk' ? 'uk-UA' : lang === 'ru' ? 'ru-RU' : 'en-US';
  try {
    const str = new Intl.DateTimeFormat(locale, {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
    }).format(now);
    return str.charAt(0).toUpperCase() + str.slice(1);
  } catch {
    return toLocalDateKey(now);
  }
}

function loadTodaySchedule(now) {
  try {
    const raw = localStorage.getItem(SCHEDULE_KEY);
    if (!raw) return { active: null, upcoming: [] };
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
    const todayMon0 = (now.getDay() + 6) % 7;
    const nowMin = now.getHours() * 60 + now.getMinutes();

    const todaySlots = list
      .filter((s) => s && typeof s === 'object' && Number(s.day) === todayMon0 && s.title)
      .map((s) => ({
        id: String(s.id || ''),
        title: String(s.title).trim(),
        startMin: Math.max(0, Math.min(1439, Math.round(Number(s.startMin) || 0))),
        endMin: Math.max(1, Math.min(1440, Math.round(Number(s.endMin) || 60))),
        color: String(s.color || 'indigo'),
      }))
      .filter((s) => s.endMin > s.startMin)
      .sort((a, b) => a.startMin - b.startMin);

    let active = null;
    const upcoming = [];
    for (const slot of todaySlots) {
      if (slot.startMin <= nowMin && nowMin < slot.endMin) {
        active = {
          ...slot,
          pct: Math.min(100, Math.max(0, Math.round(((nowMin - slot.startMin) / (slot.endMin - slot.startMin)) * 100))),
        };
      } else if (slot.startMin > nowMin) {
        upcoming.push({ ...slot, waitMin: slot.startMin - nowMin });
      }
    }
    return { active, upcoming: upcoming.slice(0, 3), totalUpcoming: (active ? 1 : 0) + upcoming.length };
  } catch {
    return { active: null, upcoming: [], totalUpcoming: 0 };
  }
}

function parseDeadlineLocalTs(item) {
  if (!item || typeof item !== 'object') return NaN;
  if (typeof item.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.date)) {
    const [y, mo, d] = item.date.split('-').map(Number);
    const tm = /^(\d{1,2}):(\d{2})$/.exec(String(item.dueTime || '').trim());
    const hh = tm ? Math.min(23, Number(tm[1])) : 23;
    const mm = tm ? Math.min(59, Number(tm[2])) : 59;
    return new Date(y, mo - 1, d, hh, mm, 0, 0).getTime();
  }
  return Date.parse(item.targetIso || '');
}

function localDayStartMs(dateOrMs) {
  const d = dateOrMs instanceof Date ? dateOrMs : new Date(dateOrMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function loadUpcomingDeadlines(now) {
  const nowMs = now.getTime();
  const todayStart = localDayStartMs(now);
  const results = [];

  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(WORKSPACE_PREFIX)) continue;
      let widgets;
      try {
        widgets = JSON.parse(localStorage.getItem(key) || 'null');
      } catch {
        continue;
      }
      if (!Array.isArray(widgets)) continue;
      for (const w of widgets) {
        if (!w || w.type !== 'deadlines' || !Array.isArray(w.data?.items)) continue;
        for (const item of w.data.items) {
          if (!item || item.done || !String(item.title || '').trim()) continue;
          const dueTs = parseDeadlineLocalTs(item);
          if (!Number.isFinite(dueTs)) continue;
          const diffDays = Math.round((localDayStartMs(dueTs) - todayStart) / 86_400_000);
          if (dueTs < nowMs || (diffDays >= 0 && diffDays <= 7)) {
            results.push({
              title: String(item.title).trim(),
              dueTs,
              overdue: dueTs < nowMs,
              diffDays,
            });
          }
        }
      }
    }
  } catch {
    // ignore storage errors
  }

  results.sort((a, b) => a.dueTs - b.dueTs);
  return results;
}

function loadOpenChecklistTasks(currentSpaceId) {
  const keys = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith(WORKSPACE_PREFIX)) keys.push(key);
    }
  } catch {
    return [];
  }
  const curKey = WORKSPACE_PREFIX + currentSpaceId;
  keys.sort((a, b) => (a === curKey ? -1 : b === curKey ? 1 : a.localeCompare(b)));

  const tasks = [];
  for (const key of keys) {
    const spaceId = key.slice(WORKSPACE_PREFIX.length);
    let widgets;
    try {
      widgets = JSON.parse(localStorage.getItem(key) || 'null');
    } catch {
      continue;
    }
    if (!Array.isArray(widgets)) continue;
    for (const w of widgets) {
      if (!w || w.type !== 'checklist' || !Array.isArray(w.data?.items)) continue;
      for (const item of w.data.items) {
        if (!item || item.done) continue;
        const text = String(item.text || '').trim();
        if (!text) continue;
        tasks.push({
          spaceId,
          widgetId: w.id,
          itemId: item.id,
          text,
        });
      }
    }
  }
  return tasks;
}

export function normalizeTodayData(rawData) {
  return rawData && typeof rawData === 'object' ? { ...rawData } : {};
}

export function cleanupTodayWidget(widgetId) {
  const ctrl = controllers.get(widgetId);
  if (!ctrl) return;
  ctrl.dispose();
  controllers.delete(widgetId);
}

export function renderTodayBody(bodyEl, widget, _state, helpers) {
  cleanupTodayWidget(widget.id);

  let disposed = false;
  let rafId = null;
  let tickTimer = null;

  const root = el('div', 'tdy-root');
  bodyEl.replaceChildren(root);

  const openModule = (type) => {
    helpers?.openModule?.(type);
  };

  const makeSecHead = (title, metaText, targetType) => {
    const head = el('div', 'tdy-sec-head');
    const left = el('div', 'tdy-sec-title-wrap');
    left.append(el('span', 'tdy-sec-title', title));
    if (metaText) left.append(el('span', 'tdy-sec-meta', metaText));
    const btn = el('button', 'tdy-open-link');
    btn.type = 'button';
    btn.append(el('span', '', t('today.openBtn')), createChromeIconSvg('chevron-right', 11));
    btn.addEventListener('click', () => openModule(targetType));
    head.append(left, btn);
    return head;
  };

  const renderNow = () => {
    if (disposed) return;
    const now = new Date();
    const todayKey = toLocalDateKey(now);
    const todayDow = dayIndexMon1(now);
    const disabled = getDisabledModules();

    const showSchedule = !disabled.has('schedule');
    const showHabits = !disabled.has('habits');
    const showDeadlines = !disabled.has('deadlines');
    const showTasks = !disabled.has('checklist');

    const schedule = showSchedule ? loadTodaySchedule(now) : { active: null, upcoming: [], totalUpcoming: 0 };
    const allHabits = showHabits ? loadHabits() : [];
    const dueHabits = allHabits.filter(
      (h) => !h.archived && (h.type === 'quit' || h.scheduleType === 'weekly_target' || h.days.includes(todayDow)),
    );
    const deadlines = showDeadlines ? loadUpcomingDeadlines(now) : [];
    const tasks = showTasks ? loadOpenChecklistTasks(helpers?.spaceId || '') : [];

    // Compute habits progress (excluding skipped days)
    let habDone = 0;
    let habTotal = 0;
    for (const h of dueHabits) {
      if (isDaySkip(h, todayKey)) continue;
      if (h.type === 'quit') {
        habTotal += 1;
        if (!isDayRelapse(h, todayKey)) habDone += 1;
      } else if (h.scheduleType === 'weekly_target') {
        const wp = computeWeekProgress(h, now, todayKey);
        if (isDayDone(h, todayKey, todayKey) || !wp.met) {
          habTotal += 1;
          if (isDayDone(h, todayKey, todayKey)) habDone += 1;
        }
      } else {
        habTotal += 1;
        if (isDayDone(h, todayKey, todayKey)) habDone += 1;
      }
    }

    // Header
    const header = el('div', 'tdy-header');
    header.append(el('div', 'tdy-date', formatHeaderDate(now)));
    const summaryParts = [];
    if (showSchedule && schedule.totalUpcoming > 0) {
      summaryParts.push(t('today.summarySlots', { count: schedule.totalUpcoming }));
    }
    if (showHabits && habTotal > 0) {
      summaryParts.push(t('today.summaryHabits', { done: habDone, total: habTotal }));
    }
    if (showDeadlines && deadlines.length > 0) {
      summaryParts.push(t('today.summaryDeadlines', { count: deadlines.length }));
    }
    if (showTasks && tasks.length > 0) {
      summaryParts.push(t('today.summaryTasks', { count: tasks.length }));
    }
    header.append(
      el(
        'div',
        'tdy-summary',
        summaryParts.length > 0 ? summaryParts.join(' · ') : t('today.summaryFree'),
      ),
    );

    const scroll = el('div', 'tdy-scroll');
    const allEmpty =
      !schedule.active &&
      schedule.upcoming.length === 0 &&
      dueHabits.length === 0 &&
      deadlines.length === 0 &&
      tasks.length === 0;

    if (allEmpty) {
      const empty = el('div', 'tdy-empty');
      empty.append(
        createWidgetIconSvg('today', 28),
        el('div', 'tdy-empty-title', t('today.allClearTitle')),
        el('div', 'tdy-empty-sub', t('today.allClearSub')),
      );
      const quickRow = el('div', 'tdy-quick-row');
      if (showSchedule) {
        const b = el('button', 'tdy-quick-pill', t('today.quickOpenSchedule'));
        b.type = 'button';
        b.addEventListener('click', () => openModule('schedule'));
        quickRow.append(b);
      }
      if (showHabits) {
        const b = el('button', 'tdy-quick-pill', t('today.quickOpenHabits'));
        b.type = 'button';
        b.addEventListener('click', () => openModule('habits'));
        quickRow.append(b);
      }
      if (showDeadlines) {
        const b = el('button', 'tdy-quick-pill', t('today.quickOpenDeadlines'));
        b.type = 'button';
        b.addEventListener('click', () => openModule('deadlines'));
        quickRow.append(b);
      }
      if (quickRow.childNodes.length > 0) empty.append(quickRow);
      scroll.append(empty);
      root.replaceChildren(header, scroll);
      return;
    }

    // Block 1: Schedule
    if (showSchedule) {
      const sec = el('section', 'tdy-sec');
      sec.append(makeSecHead(t('today.secSchedule'), '', 'schedule'));
      if (!schedule.active && schedule.upcoming.length === 0) {
        sec.append(el('div', 'tdy-muted-line', t('today.noMoreSlots')));
      } else {
        const list = el('div', 'tdy-list');
        if (schedule.active) {
          const s = schedule.active;
          const row = el('div', 'tdy-slot is-now');
          row.dataset.color = s.color;
          const top = el('div', 'tdy-slot-top');
          top.append(
            el('span', 'tdy-slot-time', `${minToTimeStr(s.startMin)} – ${minToTimeStr(s.endMin)}`),
            el('span', 'tdy-badge-now', t('today.nowBadge')),
          );
          const title = el('div', 'tdy-slot-title', s.title);
          const track = el('div', 'tdy-prog-track');
          const fill = el('div', 'tdy-prog-fill');
          fill.style.width = `${s.pct}%`;
          track.append(fill);
          row.append(top, title, track);
          list.append(row);
        }
        for (const s of schedule.upcoming) {
          const row = el('div', 'tdy-slot');
          row.dataset.color = s.color;
          const top = el('div', 'tdy-slot-top');
          top.append(
            el('span', 'tdy-slot-time', `${minToTimeStr(s.startMin)} – ${minToTimeStr(s.endMin)}`),
            el('span', 'tdy-slot-wait', formatWait(s.waitMin)),
          );
          row.append(top, el('div', 'tdy-slot-title', s.title));
          list.append(row);
        }
        sec.append(list);
      }
      scroll.append(sec);
    }

    // Block 2: Habits
    if (showHabits && dueHabits.length > 0) {
      const sec = el('section', 'tdy-sec');
      sec.append(makeSecHead(t('today.secHabits'), habTotal > 0 ? `${habDone} / ${habTotal}` : '', 'habits'));
      if (habTotal > 0) {
        const track = el('div', 'tdy-prog-track is-sec');
        const fill = el('div', 'tdy-prog-fill');
        fill.style.width = `${Math.round((habDone / habTotal) * 100)}%`;
        track.append(fill);
        sec.append(track);
      }
      if (habTotal > 0 && habDone === habTotal) {
        sec.append(el('div', 'tdy-done-note', t('today.allHabitsDone')));
      }

      const sortedHabits = dueHabits.slice().sort((a, b) => {
        const ad = isDayDone(a, todayKey, todayKey) || isDaySkip(a, todayKey) ? 1 : 0;
        const bd = isDayDone(b, todayKey, todayKey) || isDaySkip(b, todayKey) ? 1 : 0;
        return ad - bd;
      });

      const list = el('div', 'tdy-list');
      for (const h of sortedHabits) {
        const skipped = isDaySkip(h, todayKey);
        const relapsed = isDayRelapse(h, todayKey);
        const done = isDayDone(h, todayKey, todayKey);
        const row = el(
          'div',
          `tdy-row tdy-hab-row${done && !relapsed ? ' is-done' : ''}${skipped ? ' is-skip' : ''}`,
        );
        row.dataset.color = h.color;

        if (h.type === 'check') {
          const btn = el('button', `tdy-check${done ? ' is-done' : ''}`);
          btn.type = 'button';
          if (done) btn.append(createChromeIconSvg('check', 11));
          btn.addEventListener('click', () => {
            const latest = loadHabits();
            const target = latest.find((x) => x.id === h.id);
            if (!target) return;
            if (isDaySkip(target, todayKey) || isDayDone(target, todayKey, todayKey)) {
              delete target.entries[todayKey];
            } else {
              target.entries[todayKey] = { status: 'done' };
            }
            saveHabits(latest, widget.id);
            scheduleRender();
          });
          row.append(btn, el('span', 'tdy-row-title', h.title));
          const streak = computeHabitStreak(h, now);
          if (streak.count > 0) {
            row.append(
              el(
                'span',
                'tdy-row-meta',
                streak.unit === 'weeks'
                  ? t('habits.streakWeeks', { count: streak.count })
                  : t('habits.streakDays', { count: streak.count }),
              ),
            );
          }
        } else if (h.type === 'counter') {
          const val = getCounterValue(h, todayKey);
          const dot = el('span', `tdy-hab-dot${done ? ' is-done' : ''}`);
          row.append(dot, el('span', 'tdy-row-title', h.title));
          if (!skipped) {
            const stepper = el('div', 'tdy-stepper');
            const dec = el('button', 'tdy-step-btn');
            dec.type = 'button';
            dec.disabled = val <= 0;
            dec.append(createChromeIconSvg('minus', 9));
            dec.addEventListener('click', () => {
              const latest = loadHabits();
              const target = latest.find((x) => x.id === h.id);
              if (!target) return;
              const next = Math.max(0, getCounterValue(target, todayKey) - target.step);
              if (next <= 0) delete target.entries[todayKey];
              else target.entries[todayKey] = { status: next >= target.target ? 'done' : 'progress', value: next };
              saveHabits(latest, widget.id);
              scheduleRender();
            });
            const inc = el('button', 'tdy-step-btn');
            inc.type = 'button';
            inc.append(createChromeIconSvg('plus', 9));
            inc.addEventListener('click', () => {
              const latest = loadHabits();
              const target = latest.find((x) => x.id === h.id);
              if (!target) return;
              const next = Math.max(0, getCounterValue(target, todayKey) + target.step);
              target.entries[todayKey] = { status: next >= target.target ? 'done' : 'progress', value: next };
              saveHabits(latest, widget.id);
              scheduleRender();
            });
            stepper.append(dec, el('span', 'tdy-step-val', `${val}/${h.target}`), inc);
            row.append(stepper);
          } else {
            row.append(el('span', 'tdy-row-meta', t('habits.frozenLabel')));
          }
        } else {
          const icon = el('span', `tdy-quit-dot${relapsed ? ' is-relapsed' : ''}`);
          icon.append(createChromeIconSvg('shield', 12));
          row.append(icon, el('span', 'tdy-row-title', h.title));
          const streak = computeHabitStreak(h, now);
          row.append(
            el(
              'span',
              `tdy-row-meta${relapsed ? ' is-overdue' : ' is-clean'}`,
              relapsed
                ? t('habits.quitRelapseLabel')
                : t('habits.streakDays', { count: streak.count }),
            ),
          );
        }
        list.append(row);
      }
      sec.append(list);
      scroll.append(sec);
    }

    // Block 3: Deadlines
    if (showDeadlines && deadlines.length > 0) {
      const sec = el('section', 'tdy-sec');
      sec.append(makeSecHead(t('today.secDeadlines'), String(deadlines.length), 'deadlines'));
      const list = el('div', 'tdy-list');
      const visible = deadlines.slice(0, 5);
      for (const dl of visible) {
        const row = el('div', 'tdy-row');
        row.append(el('span', 'tdy-row-title', dl.title));
        const badgeCls = dl.overdue
          ? 'tdy-dl-badge is-overdue'
          : dl.diffDays === 0
            ? 'tdy-dl-badge is-today'
            : 'tdy-dl-badge';
        const badgeTxt = dl.overdue
          ? t('today.overdueBadge')
          : dl.diffDays === 0
            ? t('today.todayBadge')
            : dl.diffDays === 1
              ? t('today.tomorrowBadge')
              : t('today.inDaysBadge', { days: dl.diffDays });
        row.append(el('span', badgeCls, badgeTxt));
        list.append(row);
      }
      if (deadlines.length > 5) {
        list.append(el('div', 'tdy-more-line', t('today.moreCount', { count: deadlines.length - 5 })));
      }
      sec.append(list);
      scroll.append(sec);
    }

    // Block 4: Checklist tasks (hidden when disabled or empty)
    if (showTasks && tasks.length > 0) {
      const sec = el('section', 'tdy-sec');
      sec.append(makeSecHead(t('today.secTasks'), String(tasks.length), 'checklist'));
      const list = el('div', 'tdy-list');
      const visible = tasks.slice(0, 5);
      for (const task of visible) {
        const row = el('div', 'tdy-row');
        const cb = el('button', 'tdy-check');
        cb.type = 'button';
        cb.title = t('today.taskToggleTitle');
        cb.addEventListener('click', () => {
          helpers?.toggleChecklistTask?.(task.spaceId, task.widgetId, task.itemId);
          scheduleRender();
        });
        row.append(cb, el('span', 'tdy-row-title', task.text));
        list.append(row);
      }
      if (tasks.length > 5) {
        list.append(el('div', 'tdy-more-line', t('today.moreCount', { count: tasks.length - 5 })));
      }
      sec.append(list);
      scroll.append(sec);
    }

    root.replaceChildren(header, scroll);
  };

  const scheduleRender = () => {
    if (disposed || rafId !== null) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      renderNow();
    });
  };

  const onDataChanged = (e) => {
    const mod = e.detail?.module;
    if (!mod || mod === 'schedule' || mod === 'habits' || mod === 'workspace' || mod === 'modules') {
      scheduleRender();
    }
  };
  const onHabitsUpdated = (e) => {
    if (e.detail?.sourceId === widget.id) return;
    scheduleRender();
  };
  const onScheduleUpdated = () => scheduleRender();
  const onModulesChanged = () => scheduleRender();
  const onWindowsUpdated = () => scheduleRender();

  window.addEventListener('slate:module-data-changed', onDataChanged);
  window.addEventListener('slate:habits-updated', onHabitsUpdated);
  window.addEventListener('slate:schedule-updated', onScheduleUpdated);
  window.addEventListener('slate:modules-changed', onModulesChanged);
  window.addEventListener('slate:windows-updated', onWindowsUpdated);
  const offLang = onLanguageChange(() => scheduleRender());

  tickTimer = setInterval(() => {
    if (document.visibilityState !== 'visible' || document.body.classList.contains('slate-sleeping')) {
      return;
    }
    scheduleRender();
  }, REFRESH_INTERVAL_MS);

  controllers.set(widget.id, {
    dispose() {
      disposed = true;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (tickTimer !== null) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
      window.removeEventListener('slate:module-data-changed', onDataChanged);
      window.removeEventListener('slate:habits-updated', onHabitsUpdated);
      window.removeEventListener('slate:schedule-updated', onScheduleUpdated);
      window.removeEventListener('slate:modules-changed', onModulesChanged);
      window.removeEventListener('slate:windows-updated', onWindowsUpdated);
      if (typeof offLang === 'function') offLang();
    },
  });

  renderNow();
}
