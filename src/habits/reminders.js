import { t } from '../i18n.js';
import {
  pad2,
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
const REMINDER_INTERVAL_MS = 45_000;

let reminderTimerId = null;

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
