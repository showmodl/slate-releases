import { t } from '../i18n.js';
import { createChromeIconSvg } from '../ui-icons.js';
import { attachHorizontalScroll } from '../utils/horizontal-scroll.js';
import {
  toLocalDateKey,
  computeHabitStreak,
  computeBestStreak,
  computePeriodStats,
  buildHeatmapData,
} from './model.js';

export function renderHabitsStatsView(ctx) {
  const {
    items,
    data,
    helpers,
    content,
    progressStrip,
    buildEmpty,
    el,
    formatShortDate,
    formatStreakLabel,
    getArchiveExpanded,
    setArchiveExpanded,
    onRestore,
    onDelete,
    rerender,
  } = ctx;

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
  attachHorizontalScroll(filterBar);
  const allChip = el('button', `hab-filter-chip${data.statsFilter === 'all' ? ' is-active' : ''}`);
  allChip.type = 'button';
  allChip.textContent = t('habits.statsFilterAll');
  allChip.addEventListener('click', () => {
    data.statsFilter = 'all';
    helpers?.save?.();
    rerender();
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
      rerender();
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
    const isExpanded = getArchiveExpanded();
    const archToggle = el('button', `hab-rest-toggle${isExpanded ? ' is-open' : ''}`);
    archToggle.type = 'button';
    archToggle.append(
      createChromeIconSvg('chevron-right', 11),
      el('span', '', t('habits.archiveSectionTitle', { count: archivedItems.length })),
    );
    archToggle.addEventListener('click', () => {
      setArchiveExpanded(!isExpanded);
      rerender();
    });
    archSec.append(archToggle);

    if (isExpanded) {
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
        restBtn.addEventListener('click', () => onRestore(h.id));

        const delBtn = el('button', 'hab-icon-btn is-danger');
        delBtn.type = 'button';
        delBtn.title = t('habits.deleteForeverBtn');
        delBtn.append(createChromeIconSvg('close', 11));
        delBtn.addEventListener('click', () => onDelete(h.id));

        acts.append(restBtn, delBtn);
        row.append(dot, name, acts);
        archList.append(row);
      }
      archSec.append(archList);
    }
    scroll.append(archSec);
  }

  content.replaceChildren(scroll);
}
