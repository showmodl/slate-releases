import { t, onLanguageChange } from './i18n.js';
import { createWidgetIconSvg, createChromeIconSvg } from './ui-icons.js';

export const HABITS_STORAGE_KEY = 'slate_habits_v1';
const REMINDERS_SENT_KEY = 'slate_habit_reminders_sent';
const REMINDER_INTERVAL_MS = 45_000;
const STORE_VERSION = 2;

const controllers = new Map();
const DAY_SHORT_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const HABIT_COLORS = ['indigo', 'teal', 'amber', 'rose', 'violet', 'slate'];
const HABIT_TYPES = ['check', 'counter', 'quit'];
const TIMES_OF_DAY = ['any', 'morning', 'afternoon', 'evening'];
const GROUP_ORDER = ['morning', 'afternoon', 'evening', 'any'];
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

let reminderTimerId = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function pad2(n) {
  return String(Math.floor(Math.abs(n))).padStart(2, '0');
}

function clampInt(val, min, max, fallback) {
  const n = Math.floor(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

// Local calendar date key YYYY-MM-DD (never UTC shift).
export function toLocalDateKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function parseLocalDateKey(key) {
  const parts = String(key || '').split('-').map(Number);
  return new Date(parts[0] || 2026, (parts[1] || 1) - 1, parts[2] || 1);
}

function shiftLocalDays(base, delta) {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + delta);
}

// 1 = Mon .. 7 = Sun
function dayIndexMon1(date) {
  return ((date.getDay() + 6) % 7) + 1;
}

function getWeekMonday(date) {
  return shiftLocalDays(date, -(dayIndexMon1(date) - 1));
}

function makeHabitId() {
  return `hab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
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

function getEffectiveEndKey(habit, todayKey) {
  if (habit.archived && habit.archivedAt && habit.archivedAt < todayKey) {
    return habit.archivedAt;
  }
  return todayKey;
}

function normalizeEntries(raw, type, target) {
  const entries = {};

  if (Array.isArray(raw.doneDates)) {
    for (const d of raw.doneDates) {
      if (typeof d !== 'string' || !DATE_KEY_RE.test(d)) continue;
      if (type === 'quit') continue;
      entries[d] = type === 'counter' ? { status: 'done', value: target } : { status: 'done' };
    }
  }

  if (raw.entries && typeof raw.entries === 'object' && !Array.isArray(raw.entries)) {
    for (const [key, val] of Object.entries(raw.entries)) {
      if (!DATE_KEY_RE.test(key) || !val) continue;
      if (type === 'quit') {
        if (val && typeof val === 'object' && val.status === 'relapse') {
          entries[key] = { status: 'relapse' };
        }
        continue;
      }
      if (val === true) {
        entries[key] = type === 'counter' ? { status: 'done', value: target } : { status: 'done' };
        continue;
      }
      if (typeof val !== 'object') continue;
      if (val.status === 'skip') {
        entries[key] = { status: 'skip' };
        continue;
      }
      if (type === 'counter') {
        const num = Number(val.value);
        const v = Number.isFinite(num) && num > 0 ? num : val.status === 'done' ? target : 0;
        if (v > 0) {
          entries[key] = { status: v >= target ? 'done' : 'progress', value: v };
        }
      } else if (val.status === 'done') {
        entries[key] = { status: 'done' };
      }
    }
  }

  return entries;
}

// Migrates legacy Batch 4B v1 habits (days 0..6, doneDates) and v2 habits seamlessly.
export function migrateHabit(raw, storeVersion = 0, todayKey = toLocalDateKey(new Date())) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.title || '').trim();
  if (!title) return null;

  const type = HABIT_TYPES.includes(raw.type) ? raw.type : 'check';
  const target = type === 'counter' ? clampInt(raw.target, 1, 99999, 1) : 1;
  const unit = type === 'counter' ? String(raw.unit || '').trim().slice(0, 16) : '';
  const step = type === 'counter' ? clampInt(raw.step, 1, 9999, 1) : 1;

  const hasV2Fields =
    'scheduleType' in raw ||
    'type' in raw ||
    'entries' in raw ||
    'createdAt' in raw ||
    'archived' in raw;
  const rawDaysArr = Array.isArray(raw.days) ? raw.days.map(Number) : [];
  const isLegacyDays =
    (storeVersion > 0 && storeVersion < 2) ||
    rawDaysArr.some((d) => d === 0) ||
    (!hasV2Fields && (Array.isArray(raw.doneDates) || (rawDaysArr.length > 0 && !rawDaysArr.includes(7))));

  const mappedDays = rawDaysArr
    .map((d) => (isLegacyDays ? d + 1 : d))
    .filter((d) => Number.isInteger(d) && d >= 1 && d <= 7);
  const uniqueDays = Array.from(new Set(mappedDays)).sort((a, b) => a - b);
  const days = type === 'quit' ? [...ALL_DAYS] : uniqueDays.length > 0 ? uniqueDays : [...ALL_DAYS];

  const scheduleType =
    type === 'quit' ? 'days' : raw.scheduleType === 'weekly_target' ? 'weekly_target' : 'days';
  const weeklyTarget = clampInt(raw.weeklyTarget, 1, 7, 3);
  const timeOfDay = TIMES_OF_DAY.includes(raw.timeOfDay) ? raw.timeOfDay : 'any';
  const rawRem = String(raw.reminderTime || '').trim();
  const reminderTime = TIME_RE.test(rawRem) ? rawRem : '';
  const archived = Boolean(raw.archived);
  const rawArchivedAt = String(raw.archivedAt || '').trim();
  const archivedAt = archived && DATE_KEY_RE.test(rawArchivedAt) ? rawArchivedAt : '';

  const entries = normalizeEntries(raw, type, target);
  const entryKeys = Object.keys(entries).sort();
  const rawCreated = String(raw.createdAt || '').trim();
  let createdAt = DATE_KEY_RE.test(rawCreated) ? rawCreated : '';
  if (!createdAt) {
    createdAt = entryKeys.length > 0 && entryKeys[0] <= todayKey ? entryKeys[0] : todayKey;
  }

  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : makeHabitId(),
    title: title.slice(0, 100),
    note: String(raw.note || '').trim().slice(0, 160),
    color: HABIT_COLORS.includes(raw.color) ? raw.color : 'indigo',
    type,
    target,
    unit,
    step,
    scheduleType,
    days,
    weeklyTarget,
    timeOfDay,
    reminderTime,
    archived,
    archivedAt,
    createdAt,
    entries,
  };
}

export function migrateHabitsStore(parsed, todayKey = toLocalDateKey(new Date())) {
  if (!parsed) return [];
  const storeVersion = Array.isArray(parsed) ? 1 : Number(parsed.version) || 1;
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.items) ? parsed.items : [];
  return list.map((item) => migrateHabit(item, storeVersion, todayKey)).filter(Boolean);
}

export function getCounterValue(habit, dateKey) {
  const entry = habit?.entries?.[dateKey];
  if (!entry || entry.status === 'skip') return 0;
  const n = Number(entry.value);
  if (Number.isFinite(n) && n > 0) return n;
  return entry.status === 'done' ? habit.target : 0;
}

export function isDaySkip(habit, dateKey) {
  return habit?.type !== 'quit' && habit?.entries?.[dateKey]?.status === 'skip';
}

export function isDayRelapse(habit, dateKey) {
  return habit?.type === 'quit' && habit?.entries?.[dateKey]?.status === 'relapse';
}

export function isDayDone(habit, dateKey, todayKey = toLocalDateKey(new Date())) {
  if (!habit) return false;
  if (habit.type === 'quit') {
    const endKey = getEffectiveEndKey(habit, todayKey);
    return dateKey >= habit.createdAt && dateKey <= endKey && !isDayRelapse(habit, dateKey);
  }
  const entry = habit.entries?.[dateKey];
  if (!entry || entry.status === 'skip') return false;
  if (habit.type === 'counter') {
    return entry.status === 'done' || (Number(entry.value) || 0) >= habit.target;
  }
  return entry.status === 'done';
}

function getEarliestKey(habit, todayKey) {
  const keys = Object.keys(habit?.entries || {}).sort();
  let minKey = habit?.createdAt && DATE_KEY_RE.test(habit.createdAt) ? habit.createdAt : todayKey;
  if (keys.length > 0 && keys[0] < minKey) minKey = keys[0];
  return minKey;
}

export function computeWeekProgress(habit, refDate = new Date(), todayKey = toLocalDateKey(new Date())) {
  const monday = getWeekMonday(refDate);
  let done = 0;
  let skipped = 0;
  for (let i = 0; i < 7; i += 1) {
    const key = toLocalDateKey(shiftLocalDays(monday, i));
    if (isDaySkip(habit, key)) {
      skipped += 1;
    } else if (isDayDone(habit, key, todayKey)) {
      done += 1;
    }
  }
  const target = clampInt(habit?.weeklyTarget, 1, 7, 3);
  const effectiveTarget = Math.max(1, target - skipped);
  return {
    mondayKey: toLocalDateKey(monday),
    done,
    skipped,
    target,
    effectiveTarget,
    met: done >= effectiveTarget,
  };
}

// Rest days & freeze ('skip') days never break streaks.
// Returns { count, unit: 'days' | 'weeks' }.
export function computeHabitStreak(habit, today = new Date()) {
  const todayKey = toLocalDateKey(today);
  if (!habit) return { count: 0, unit: 'days' };

  if (habit.type === 'quit') {
    const endKey = getEffectiveEndKey(habit, todayKey);
    if (endKey < habit.createdAt || isDayRelapse(habit, endKey)) {
      return { count: 0, unit: 'days' };
    }
    const endDate = parseLocalDateKey(endKey);
    let streak = 0;
    for (let offset = 0; offset < 3650; offset += 1) {
      const key = toLocalDateKey(shiftLocalDays(endDate, -offset));
      if (key < habit.createdAt) break;
      if (isDayRelapse(habit, key)) break;
      streak += 1;
    }
    return { count: streak, unit: 'days' };
  }

  if (habit.scheduleType === 'weekly_target') {
    const thisMon = getWeekMonday(today);
    const earliest = getEarliestKey(habit, todayKey);
    let streak = 0;
    for (let w = 0; w < 156; w += 1) {
      const mon = shiftLocalDays(thisMon, -w * 7);
      const sunKey = toLocalDateKey(shiftLocalDays(mon, 6));
      if (w > 0 && sunKey < earliest) break;
      const wp = computeWeekProgress(habit, mon, todayKey);
      if (wp.met) {
        streak += 1;
      } else if (w === 0) {
        // Ongoing current week does not break past streak.
        continue;
      } else {
        break;
      }
    }
    return { count: streak, unit: 'weeks' };
  }

  const days = Array.isArray(habit.days) && habit.days.length > 0 ? habit.days : ALL_DAYS;
  const daySet = new Set(days);
  let streak = 0;
  for (let offset = 0; offset < 1095; offset += 1) {
    const cur = shiftLocalDays(today, -offset);
    if (!daySet.has(dayIndexMon1(cur))) continue;
    const key = toLocalDateKey(cur);
    if (isDaySkip(habit, key)) continue;
    if (isDayDone(habit, key, todayKey)) {
      streak += 1;
    } else if (offset === 0) {
      continue;
    } else {
      break;
    }
  }
  return { count: streak, unit: 'days' };
}

export function computeBestStreak(habit, today = new Date()) {
  const todayKey = toLocalDateKey(today);
  if (!habit) return { count: 0, unit: 'days' };

  if (habit.type === 'quit') {
    const endKey = getEffectiveEndKey(habit, todayKey);
    if (endKey < habit.createdAt) return { count: 0, unit: 'days' };
    const start = parseLocalDateKey(habit.createdAt);
    let best = 0;
    let run = 0;
    for (let i = 0; i < 3650; i += 1) {
      const key = toLocalDateKey(shiftLocalDays(start, i));
      if (key > endKey) break;
      if (isDayRelapse(habit, key)) {
        run = 0;
      } else {
        run += 1;
        if (run > best) best = run;
      }
    }
    return { count: best, unit: 'days' };
  }

  const earliestKey = getEarliestKey(habit, todayKey);
  if (habit.scheduleType === 'weekly_target') {
    const startMon = getWeekMonday(parseLocalDateKey(earliestKey));
    const endMonKey = toLocalDateKey(getWeekMonday(today));
    let best = 0;
    let run = 0;
    for (let w = 0; w < 260; w += 1) {
      const mon = shiftLocalDays(startMon, w * 7);
      const monKey = toLocalDateKey(mon);
      if (monKey > endMonKey) break;
      const wp = computeWeekProgress(habit, mon, todayKey);
      if (wp.met) {
        run += 1;
        if (run > best) best = run;
      } else {
        run = 0;
      }
    }
    return { count: best, unit: 'weeks' };
  }

  const days = Array.isArray(habit.days) && habit.days.length > 0 ? habit.days : ALL_DAYS;
  const daySet = new Set(days);
  const start = parseLocalDateKey(earliestKey);
  let best = 0;
  let run = 0;
  for (let i = 0; i < 1825; i += 1) {
    const cur = shiftLocalDays(start, i);
    const key = toLocalDateKey(cur);
    if (key > todayKey) break;
    if (!daySet.has(dayIndexMon1(cur)) || isDaySkip(habit, key)) continue;
    if (isDayDone(habit, key, todayKey)) {
      run += 1;
      if (run > best) best = run;
    } else {
      run = 0;
    }
  }
  return { count: best, unit: 'days' };
}

export function computePeriodStats(habit, today = new Date(), daysCount = 30) {
  const todayKey = toLocalDateKey(today);
  if (!habit) return { completed: 0, scheduled: 0, pct: 0, totalCompletions: 0 };

  let totalCompletions = 0;
  let scheduled = 0;
  let completed = 0;

  if (habit.type === 'quit') {
    const endKey = getEffectiveEndKey(habit, todayKey);
    if (endKey >= habit.createdAt) {
      const start = parseLocalDateKey(habit.createdAt);
      for (let i = 0; i < 3650; i += 1) {
        const key = toLocalDateKey(shiftLocalDays(start, i));
        if (key > endKey) break;
        if (!isDayRelapse(habit, key)) totalCompletions += 1;
      }
    }
    for (let offset = 0; offset < daysCount; offset += 1) {
      const key = toLocalDateKey(shiftLocalDays(today, -offset));
      if (key < habit.createdAt || key > endKey) continue;
      scheduled += 1;
      if (!isDayRelapse(habit, key)) completed += 1;
    }
    const pct = scheduled > 0 ? Math.round((completed / scheduled) * 100) : 0;
    return { completed, scheduled, pct, totalCompletions };
  }

  for (const key of Object.keys(habit.entries || {})) {
    if (isDayDone(habit, key, todayKey)) totalCompletions += 1;
  }

  if (habit.scheduleType === 'weekly_target') {
    let activeDays = 0;
    let skipped = 0;
    for (let offset = 0; offset < daysCount; offset += 1) {
      const key = toLocalDateKey(shiftLocalDays(today, -offset));
      if (isDaySkip(habit, key)) {
        skipped += 1;
        continue;
      }
      activeDays += 1;
      if (isDayDone(habit, key, todayKey)) completed += 1;
    }
    const target = clampInt(habit.weeklyTarget, 1, 7, 3);
    if (daysCount === 7) {
      scheduled = Math.max(1, target - skipped);
    } else {
      scheduled = activeDays > 0 ? Math.max(1, Math.round((activeDays / 7) * target)) : 0;
    }
    const pct = scheduled > 0 ? Math.min(100, Math.round((completed / scheduled) * 100)) : 0;
    return { completed, scheduled, pct, totalCompletions };
  }

  const daySet = new Set(Array.isArray(habit.days) && habit.days.length > 0 ? habit.days : ALL_DAYS);
  for (let offset = 0; offset < daysCount; offset += 1) {
    const cur = shiftLocalDays(today, -offset);
    if (!daySet.has(dayIndexMon1(cur))) continue;
    const key = toLocalDateKey(cur);
    if (isDaySkip(habit, key)) continue;
    scheduled += 1;
    if (isDayDone(habit, key, todayKey)) completed += 1;
  }
  const pct = scheduled > 0 ? Math.round((completed / scheduled) * 100) : 0;
  return { completed, scheduled, pct, totalCompletions };
}

export function buildHeatmapData(habits, filterId = 'all', today = new Date()) {
  const todayKey = toLocalDateKey(today);
  const startMon = shiftLocalDays(getWeekMonday(today), -11 * 7);
  const single = filterId !== 'all' ? habits.find((h) => h.id === filterId) || null : null;
  const columns = [];
  const monthLabels = [];
  let lastMonth = -1;

  for (let col = 0; col < 12; col += 1) {
    const colDate = shiftLocalDays(startMon, col * 7);
    const m = colDate.getMonth();
    if (m !== lastMonth) {
      monthLabels.push({ colIndex: col, monthIndex: m });
      lastMonth = m;
    }
    const cells = [];
    for (let row = 0; row < 7; row += 1) {
      const date = shiftLocalDays(colDate, row);
      const dateKey = toLocalDateKey(date);
      const future = dateKey > todayKey;
      const cell = {
        dateKey,
        date,
        future,
        level: 0,
        skip: false,
        relapse: false,
        inactive: false,
        doneCount: 0,
        dueCount: 0,
        value: 0,
        target: 1,
        unit: '',
        type: single ? single.type : 'all',
      };

      if (!future) {
        if (single) {
          if (single.type === 'quit') {
            const endKey = getEffectiveEndKey(single, todayKey);
            if (dateKey < single.createdAt || dateKey > endKey) {
              cell.inactive = true;
            } else if (isDayRelapse(single, dateKey)) {
              cell.relapse = true;
            } else {
              cell.level = 3;
              cell.doneCount = 1;
              cell.dueCount = 1;
            }
          } else if (isDaySkip(single, dateKey)) {
            cell.skip = true;
          } else if (single.type === 'counter') {
            const val = getCounterValue(single, dateKey);
            cell.value = val;
            cell.target = single.target;
            cell.unit = single.unit;
            if (val > 0) {
              const ratio = val / single.target;
              cell.level = ratio >= 1 ? 4 : ratio >= 0.75 ? 3 : ratio >= 0.4 ? 2 : 1;
              cell.doneCount = ratio >= 1 ? 1 : 0;
            }
            cell.dueCount = 1;
          } else if (isDayDone(single, dateKey, todayKey)) {
            cell.level = 4;
            cell.doneCount = 1;
            cell.dueCount = 1;
          } else if (
            single.scheduleType === 'days' &&
            !single.days.includes(dayIndexMon1(date))
          ) {
            cell.inactive = true;
          } else {
            cell.dueCount = 1;
          }
        } else {
          let skipCount = 0;
          let relapseCount = 0;
          const dow = dayIndexMon1(date);
          for (const h of habits) {
            if (h.archived) {
              const endKey = getEffectiveEndKey(h, todayKey);
              if (h.type === 'quit') {
                if (dateKey < h.createdAt || dateKey > endKey) continue;
              } else if (!h.entries?.[dateKey]) {
                continue;
              }
            }
            if (h.type === 'quit') {
              const endKey = getEffectiveEndKey(h, todayKey);
              if (dateKey < h.createdAt || dateKey > endKey) continue;
              cell.dueCount += 1;
              if (isDayRelapse(h, dateKey)) {
                relapseCount += 1;
              } else {
                cell.doneCount += 1;
              }
            } else if (isDaySkip(h, dateKey)) {
              skipCount += 1;
            } else if (h.scheduleType === 'weekly_target') {
              if (isDayDone(h, dateKey, todayKey)) {
                cell.dueCount += 1;
                cell.doneCount += 1;
              }
            } else if (h.days.includes(dow)) {
              cell.dueCount += 1;
              if (isDayDone(h, dateKey, todayKey)) cell.doneCount += 1;
            }
          }
          if (cell.dueCount === 0) {
            if (skipCount > 0) cell.skip = true;
            cell.level = 0;
          } else {
            const ratio = cell.doneCount / cell.dueCount;
            cell.level = ratio >= 1 ? 4 : ratio >= 0.67 ? 3 : ratio >= 0.34 ? 2 : ratio > 0 ? 1 : 0;
            if (relapseCount > 0 && cell.doneCount === 0) cell.relapse = true;
          }
        }
      }
      cells.push(cell);
    }
    columns.push(cells);
  }

  return { columns, monthLabels };
}

function loadHabits() {
  try {
    const raw = localStorage.getItem(HABITS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return migrateHabitsStore(parsed);
  } catch {
    return [];
  }
}

function saveHabits(items, sourceId) {
  try {
    localStorage.setItem(HABITS_STORAGE_KEY, JSON.stringify({ version: STORE_VERSION, items }));
  } catch {
    // ignore storage failures
  }
  window.dispatchEvent(new CustomEvent('slate:habits-updated', { detail: { sourceId } }));
}

function readSentReminders(todayKey) {
  try {
    const raw = localStorage.getItem(REMINDERS_SENT_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const pruned = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (k.endsWith(`:${todayKey}`) && v) pruned[k] = true;
    }
    return pruned;
  } catch {
    return {};
  }
}

function writeSentReminders(map) {
  try {
    localStorage.setItem(REMINDERS_SENT_KEY, JSON.stringify(map));
  } catch {
    // ignore storage failures
  }
}

export function initHabitReminders(options = {}) {
  if (reminderTimerId !== null) return;
  const isSleeping = typeof options.isSleeping === 'function' ? options.isSleeping : () => false;

  const check = () => {
    if (isSleeping()) return;
    const items = loadHabits();
    const withReminder = items.filter((h) => !h.archived && h.reminderTime);
    if (withReminder.length === 0) return;

    const now = new Date();
    const todayKey = toLocalDateKey(now);
    const todayDow = dayIndexMon1(now);
    const nowHm = `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
    const sent = readSentReminders(todayKey);
    let dirty = false;

    for (const h of withReminder) {
      if (nowHm < h.reminderTime) continue;
      const dedupeKey = `${h.id}:${todayKey}`;
      if (sent[dedupeKey]) continue;

      let shouldFire = false;
      if (h.type === 'quit') {
        shouldFire = !isDayRelapse(h, todayKey);
      } else if (h.scheduleType === 'weekly_target') {
        shouldFire =
          !computeWeekProgress(h, now, todayKey).met &&
          !isDayDone(h, todayKey, todayKey) &&
          !isDaySkip(h, todayKey);
      } else {
        shouldFire =
          h.days.includes(todayDow) &&
          !isDayDone(h, todayKey, todayKey) &&
          !isDaySkip(h, todayKey);
      }

      if (!shouldFire) continue;
      sent[dedupeKey] = true;
      dirty = true;

      const curVal = h.type === 'counter' ? getCounterValue(h, todayKey) : 0;
      const subtitle =
        h.note ||
        (h.type === 'counter'
          ? `${curVal} / ${h.target}${h.unit ? ` ${h.unit}` : ''}`
          : t('habits.reminderToastSub'));

      window.__TAURI__?.core
        ?.invoke?.('push_island_notification', {
          payload: {
            id: `habit-rem-${h.id}-${todayKey}`,
            kind: 'info',
            title: h.title,
            subtitle,
            urgency: 'normal',
            durationMs: 5500,
            sound: 'normal',
            interactive: false,
            actions: [],
          },
        })
        ?.catch?.(() => {});
    }

    if (dirty) writeSentReminders(sent);
  };

  setTimeout(check, 4_000);
  reminderTimerId = setInterval(check, REMINDER_INTERVAL_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') check();
  });
  window.addEventListener('slate:sleep-changed', (e) => {
    if (!e.detail?.sleeping) check();
  });
}

export function normalizeHabitsData(rawData) {
  const mode =
    rawData?.mode === 'week' || rawData?.mode === 'stats' ? rawData.mode : 'today';
  const statsFilter =
    typeof rawData?.statsFilter === 'string' && rawData.statsFilter.trim()
      ? rawData.statsFilter.trim()
      : 'all';
  return { mode, statsFilter };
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
    progressStrip.hidden = true;
    if (items.length === 0) {
      content.replaceChildren(buildEmpty(t('habits.statsEmpty')));
      return;
    }

    const today = new Date();
    const todayKey = toLocalDateKey(today);
    if (data.statsFilter !== 'all' && !items.some((h) => h.id === data.statsFilter)) {
      data.statsFilter = 'all';
      helpers?.save?.();
    }

    const selectedHabit =
      data.statsFilter !== 'all' ? items.find((h) => h.id === data.statsFilter) || null : null;
    const scopeHabits = selectedHabit ? [selectedHabit] : items;
    const archivedItems = items.filter((h) => h.archived);

    let sumCompleted = 0;
    let sumScheduled = 0;
    let sumTotal = 0;
    let bestRecord = { count: 0, unit: 'days' };

    for (const h of scopeHabits) {
      const s = computePeriodStats(h, today, 30);
      sumCompleted += s.completed;
      sumScheduled += s.scheduled;
      sumTotal += s.totalCompletions;
      const b = computeBestStreak(h, today);
      if (b.count > bestRecord.count) bestRecord = b;
    }
    const kpiRate = sumScheduled > 0 ? Math.min(100, Math.round((sumCompleted / sumScheduled) * 100)) : 0;

    const scroll = el('div', 'hab-stats-scroll');

    // 3 borderless tonal KPI tiles
    const kpiGrid = el('div', 'hab-kpi-grid');
    const makeKpi = (lbl, val) => {
      const card = el('div', 'hab-kpi-card');
      card.append(el('span', 'hab-kpi-val', val), el('span', 'hab-kpi-lbl', lbl));
      return card;
    };
    kpiGrid.append(
      makeKpi(t('habits.statsKpiRate'), `${kpiRate}%`),
      makeKpi(t('habits.statsKpiBest'), formatStreakLabel(bestRecord)),
      makeKpi(t('habits.statsKpiTotal'), String(sumTotal)),
    );
    scroll.append(kpiGrid);

    // Single-line horizontally scrollable filter strip
    const filterBar = el('div', 'hab-filter-bar');
    const allChip = el('button', `hab-filter-chip${data.statsFilter === 'all' ? ' is-active' : ''}`);
    allChip.type = 'button';
    allChip.textContent = t('habits.statsFilterAll');
    allChip.addEventListener('click', () => {
      data.statsFilter = 'all';
      helpers?.save?.();
      renderStatsView();
    });
    filterBar.append(allChip);

    for (const h of items) {
      const chip = el(
        'button',
        `hab-filter-chip${data.statsFilter === h.id ? ' is-active' : ''}${h.archived ? ' is-archived' : ''}`,
      );
      chip.type = 'button';
      chip.textContent = h.title;
      chip.addEventListener('click', () => {
        data.statsFilter = h.id;
        helpers?.save?.();
        renderStatsView();
      });
      filterBar.append(chip);
    }
    scroll.append(filterBar);

    // Calm 12-week heatmap
    const hmData = buildHeatmapData(items, data.statsFilter, today);
    const hmBox = el('div', 'hab-heatmap-box');
    if (selectedHabit) hmBox.dataset.color = selectedHabit.color;
    hmBox.append(el('div', 'hab-heatmap-title', t('habits.statsHeatmapTitle')));

    const monthRow = el('div', 'hab-hm-months');
    monthRow.append(el('span', 'hab-hm-axis-spacer'));
    for (let col = 0; col < 12; col += 1) {
      const lblObj = hmData.monthLabels.find((m) => m.colIndex === col);
      monthRow.append(
        el('span', 'hab-hm-month', lblObj ? t(`habits.monthShort_${lblObj.monthIndex}`) : ''),
      );
    }
    hmBox.append(monthRow);

    const hmGrid = el('div', 'hab-hm-grid');
    for (let row = 0; row < 7; row += 1) {
      const axisText =
        row === 0
          ? t('habits.dayShort_mon')
          : row === 2
            ? t('habits.dayShort_wed')
            : row === 4
              ? t('habits.dayShort_fri')
              : '';
      hmGrid.append(el('span', 'hab-hm-axis', axisText));

      for (let col = 0; col < 12; col += 1) {
        const c = hmData.columns[col][row];
        const cls = [
          'hab-hm-cell',
          c.future ? 'is-future' : '',
          c.skip ? 'is-skip' : '',
          c.relapse ? 'is-relapse' : '',
          c.inactive ? 'is-inactive' : '',
          c.dateKey === todayKey ? 'is-today' : '',
        ]
          .filter(Boolean)
          .join(' ');
        const sq = el('div', cls);
        sq.dataset.level = String(c.level);

        const dateLabel = formatShortDate(c.date);
        if (c.future) {
          sq.title = dateLabel;
        } else if (c.skip) {
          sq.title = `${dateLabel} · ${t('habits.frozenLabel')}`;
        } else if (c.relapse) {
          sq.title = `${dateLabel} · ${t('habits.quitRelapseLabel')}`;
        } else if (c.type === 'quit' && !c.inactive) {
          sq.title = `${dateLabel} · ${t('habits.quitCleanLabel')}`;
        } else if (c.type === 'counter' && c.value > 0) {
          sq.title = `${dateLabel} · ${c.value} / ${c.target}${c.unit ? ` ${c.unit}` : ''}`;
        } else if (c.dueCount > 0) {
          sq.title = `${dateLabel} · ${c.doneCount} / ${c.dueCount}`;
        } else {
          sq.title = dateLabel;
        }
        hmGrid.append(sq);
      }
    }
    hmBox.append(hmGrid);

    const legend = el('div', 'hab-hm-legend');
    legend.append(el('span', '', t('habits.statsLess')));
    for (let lvl = 0; lvl <= 4; lvl += 1) {
      const sw = el('span', 'hab-hm-swatch');
      sw.dataset.level = String(lvl);
      legend.append(sw);
    }
    legend.append(el('span', '', t('habits.statsMore')));
    hmBox.append(legend);
    scroll.append(hmBox);

    // Flat per-habit summary rows (hairline dividers, no nested cards)
    const statList = el('div', 'hab-stat-list');
    const visibleMetrics = selectedHabit
      ? [selectedHabit]
      : items.filter((h) => !h.archived);

    for (const h of visibleMetrics) {
      const row = el('div', 'hab-stat-row');
      row.dataset.color = h.color;

      const dot = el('span', 'hab-stat-dot');
      const left = el('div', 'hab-stat-left');
      left.append(dot, el('span', 'hab-stat-name', h.title));
      if (h.archived) left.append(el('span', 'hab-stat-arch-tag', t('habits.statsArchivedTag')));

      const cur = computeHabitStreak(h, today);
      const best = computeBestStreak(h, today);
      const s30 = computePeriodStats(h, today, 30);

      const right = el('div', 'hab-stat-right');
      right.append(
        el(
          'span',
          'hab-stat-pair',
          t('habits.statStreakPair', {
            cur: formatStreakLabel(cur),
            best: formatStreakLabel(best),
          }),
        ),
        el('span', 'hab-stat-pct', `${s30.pct}%`),
      );
      row.append(left, right);
      statList.append(row);
    }
    scroll.append(statList);

    // Quiet collapsed Archive accordion (hidden when empty)
    if (archivedItems.length > 0) {
      const archSec = el('div', 'hab-archive-section');
      const archToggle = el('button', `hab-rest-toggle${archiveExpanded ? ' is-open' : ''}`);
      archToggle.type = 'button';
      archToggle.append(
        createChromeIconSvg('chevron-right', 11),
        el('span', '', t('habits.archiveSectionTitle', { count: archivedItems.length })),
      );
      archToggle.addEventListener('click', () => {
        archiveExpanded = !archiveExpanded;
        renderStatsView();
      });
      archSec.append(archToggle);

      if (archiveExpanded) {
        const archList = el('div', 'hab-archive-list');
        for (const h of archivedItems) {
          const row = el('div', 'hab-archive-row');
          row.dataset.color = h.color;
          const dot = el('span', 'hab-stat-dot');
          const name = el('span', 'hab-archive-name', h.title);
          const acts = el('div', 'hab-archive-actions');

          const restBtn = el('button', 'hab-text-link');
          restBtn.type = 'button';
          restBtn.textContent = t('habits.restoreBtn');
          restBtn.addEventListener('click', () => restoreHabit(h.id));

          const delBtn = el('button', 'hab-icon-btn is-danger');
          delBtn.type = 'button';
          delBtn.title = t('habits.deleteForeverBtn');
          delBtn.append(createChromeIconSvg('close', 11));
          delBtn.addEventListener('click', () => deleteHabit(h.id));

          acts.append(restBtn, delBtn);
          row.append(dot, name, acts);
          archList.append(row);
        }
        archSec.append(archList);
      }
      scroll.append(archSec);
    }

    content.replaceChildren(scroll);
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
      if (typeof offLang === 'function') offLang();
    },
  });

  render();
}
