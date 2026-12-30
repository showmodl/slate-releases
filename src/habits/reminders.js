import { t } from '../i18n.js';
import {
  toLocalDateKey,
  dayIndexMon1,
  getCounterValue,
  isDaySkip,
  isDayRelapse,
  isDayDone,
  computeWeekProgress,
  loadHabits,
} from './model.js';

const REMINDERS_SENT_KEY = 'slate_habit_reminders_sent';

let remindersInitialized = false;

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

function shouldRemindHabitOnDate(h, dateObj, dateKey) {
  const dow = dayIndexMon1(dateObj);
  if (h.type === 'quit') {
    return !isDayRelapse(h, dateKey);
  }
  if (h.scheduleType === 'weekly_target') {
    return (
      !computeWeekProgress(h, dateObj, dateKey).met &&
      !isDayDone(h, dateKey, dateKey) &&
      !isDaySkip(h, dateKey)
    );
  }
  return (
    h.days.includes(dow) &&
    !isDayDone(h, dateKey, dateKey) &&
    !isDaySkip(h, dateKey)
  );
}

function buildHabitSubtitle(h, dateKey) {
  if (h.note) return h.note;
  if (h.type === 'counter') {
    const curVal = getCounterValue(h, dateKey);
    return `${curVal} / ${h.target}${h.unit ? ` ${h.unit}` : ''}`;
  }
  return t('habits.reminderToastSub');
}

function parseHmTodayOrTomorrow(hm, baseDate) {
  const parts = String(hm || '').split(':');
  const hh = Number(parts[0]);
  const mm = Number(parts[1]);
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null;
  const d = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate(), hh, mm, 0, 0);
  return d;
}

export function syncHabitBackgroundAlarms() {
  const invoke = window.__TAURI__?.core?.invoke;
  if (typeof invoke !== 'function') return;

  const items = loadHabits();
  const withReminder = items.filter((h) => !h.archived && h.reminderTime);
  if (withReminder.length === 0) {
    invoke('sync_background_alarms', { kind: 'habit', alarms: [] }).catch(() => {});
    return;
  }

  const now = new Date();
  const nowMs = now.getTime();
  const todayKey = toLocalDateKey(now);
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const tomorrowKey = toLocalDateKey(tomorrow);
  const sent = readSentReminders(todayKey);
  const alarms = [];

  for (const h of withReminder) {
    const todayFire = parseHmTodayOrTomorrow(h.reminderTime, now);
    if (!todayFire) continue;
    const todayDedupe = `${h.id}:${todayKey}`;

    if (!sent[todayDedupe] && shouldRemindHabitOnDate(h, now, todayKey)) {
      const fireAt = todayFire.getTime() <= nowMs ? nowMs + 1_500 : todayFire.getTime();
      alarms.push({
        id: todayDedupe,
        kind: 'habit',
        fireAtEpochMs: Math.round(fireAt),
        title: String(h.title || '').trim() || t('habits.title'),
        body: String(buildHabitSubtitle(h, todayKey) || '').trim() || t('habits.reminderToastSub'),
        payload: { habitId: h.id, dateKey: todayKey },
      });
      continue;
    }

    const tomorrowFire = parseHmTodayOrTomorrow(h.reminderTime, tomorrow);
    if (tomorrowFire && shouldRemindHabitOnDate(h, tomorrow, tomorrowKey)) {
      alarms.push({
        id: `${h.id}:${tomorrowKey}`,
        kind: 'habit',
        fireAtEpochMs: Math.round(tomorrowFire.getTime()),
        title: String(h.title || '').trim() || t('habits.title'),
        body: String(buildHabitSubtitle(h, tomorrowKey) || '').trim() || t('habits.reminderToastSub'),
        payload: { habitId: h.id, dateKey: tomorrowKey },
      });
    }
  }

  invoke('sync_background_alarms', { kind: 'habit', alarms }).catch(() => {});
}

export function applyFiredHabitAlarms(records) {
  if (!Array.isArray(records) || records.length === 0) return;
  const todayKey = toLocalDateKey(new Date());
  const sent = readSentReminders(todayKey);
  let dirty = false;
  for (const rec of records) {
    if (!rec || rec.kind !== 'habit') continue;
    const habitId = rec.payload?.habitId;
    const dateKey = rec.payload?.dateKey;
    if (habitId && dateKey) {
      sent[`${habitId}:${dateKey}`] = true;
      dirty = true;
    }
  }
  if (dirty) writeSentReminders(sent);
  syncHabitBackgroundAlarms();
}

export function initHabitReminders() {
  if (remindersInitialized) return;
  remindersInitialized = true;

  setTimeout(syncHabitBackgroundAlarms, 2_500);
  window.addEventListener('slate:habits-updated', syncHabitBackgroundAlarms);
  window.addEventListener('slate:module-data-changed', (e) => {
    if (e.detail?.module === 'habits') syncHabitBackgroundAlarms();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') syncHabitBackgroundAlarms();
  });
  window.addEventListener('slate:sleep-changed', (e) => {
    if (!e.detail?.sleeping) syncHabitBackgroundAlarms();
  });
}
