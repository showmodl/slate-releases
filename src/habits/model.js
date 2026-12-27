export const HABITS_STORAGE_KEY = 'slate_habits_v1';
const STORE_VERSION = 2;

export const DAY_SHORT_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
export const HABIT_COLORS = ['indigo', 'teal', 'amber', 'rose', 'violet', 'slate'];
export const HABIT_TYPES = ['check', 'counter', 'quit'];
export const TIMES_OF_DAY = ['any', 'morning', 'afternoon', 'evening'];
export const GROUP_ORDER = ['morning', 'afternoon', 'evening', 'any'];
export const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function pad2(n) {
  return String(Math.floor(Math.abs(n))).padStart(2, '0');
}

export function clampInt(val, min, max, fallback) {
  const n = Math.floor(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

// Local calendar date key YYYY-MM-DD (never UTC shift).
export function toLocalDateKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function parseLocalDateKey(key) {
  const parts = String(key || '').split('-').map(Number);
  return new Date(parts[0] || 2026, (parts[1] || 1) - 1, parts[2] || 1);
}

export function shiftLocalDays(base, delta) {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + delta);
}

// 1 = Mon .. 7 = Sun
export function dayIndexMon1(date) {
  return ((date.getDay() + 6) % 7) + 1;
}

export function getWeekMonday(date) {
  return shiftLocalDays(date, -(dayIndexMon1(date) - 1));
}

export function makeHabitId() {
  return `hab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function getEffectiveEndKey(habit, todayKey) {
  if (habit.archived && habit.archivedAt && habit.archivedAt < todayKey) {
    return habit.archivedAt;
  }
  return todayKey;
}

export function normalizeEntries(raw, type, target) {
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

export function loadHabits() {
  try {
    const raw = localStorage.getItem(HABITS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return migrateHabitsStore(parsed);
  } catch {
    return [];
  }
}

export function saveHabits(items, sourceId) {
  try {
    localStorage.setItem(HABITS_STORAGE_KEY, JSON.stringify({ version: STORE_VERSION, items }));
  } catch {
    // ignore storage failures
  }
  window.dispatchEvent(new CustomEvent('slate:habits-updated', { detail: { sourceId } }));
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
