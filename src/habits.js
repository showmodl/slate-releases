// Thin facade preserving 100% of public Habit Tracker exports.
export {
  HABITS_STORAGE_KEY,
  toLocalDateKey,
  migrateHabit,
  migrateHabitsStore,
  getCounterValue,
  isDaySkip,
  isDayRelapse,
  isDayDone,
  computeWeekProgress,
  computeHabitStreak,
  computeBestStreak,
  computePeriodStats,
  buildHeatmapData,
  normalizeHabitsData,
} from './habits/model.js';
export { initHabitReminders } from './habits/reminders.js';
export { cleanupHabitsWidget, renderHabitsBody } from './habits/ui.js';
