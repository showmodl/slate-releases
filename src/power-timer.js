import { t, onLanguageChange } from './i18n.js';

const ACTIONS = [
  {
    id: 'shutdown',
    labelKey: 'power.actionShutdown',
    svgPath: 'M12 2v10M18.4 6.6a9 9 0 1 1-12.77.04',
  },
  {
    id: 'sleep',
    labelKey: 'power.actionSleep',
    svgPath: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z',
  },
  {
    id: 'restart',
    labelKey: 'power.actionRestart',
    svgPath: 'M23 4v6h-6M20.49 15a9 9 0 1 1-2.12-9.36L23 10',
  },
  {
    id: 'hibernate',
    labelKey: 'power.actionHibernate',
    svgPath: 'M12 2v20M2 12h20M4.93 4.93l14.14 14.14M19.07 4.93L4.93 19.07',
  },
];

const DURATION_PRESETS = [
  { mins: 15, labelKey: 'power.preset15m' },
  { mins: 30, labelKey: 'power.preset30m' },
  { mins: 45, labelKey: 'power.preset45m' },
  { mins: 60, labelKey: 'power.preset1h' },
  { mins: 120, labelKey: 'power.preset2h' },
];

let ctxOpenModal = null;
let ctxInvoke = null;
let btnEl = null;
let badgeEl = null;
let tickTimer = null;
let listenersBound = false;
let modalSyncFn = null;

let currentStatus = {
  active: false,
  action: null,
  targetEpochMs: null,
  remainingSecs: 0,
  warnBeforeSecs: 180,
  warned: false,
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function makeActionSvg(d) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '18');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', d);
  svg.appendChild(p);
  return svg;
}

function resolveActionLabel(actionId) {
  const def = ACTIONS.find((a) => a.id === actionId) || ACTIONS[0];
  return t(def.labelKey);
}

function getLiveRemainingSecs() {
  if (!currentStatus.active || !currentStatus.targetEpochMs) return 0;
  return Math.max(0, Math.ceil((currentStatus.targetEpochMs - Date.now()) / 1000));
}

function formatBadgeText(secs) {
  if (secs <= 0) return '00:00';
  if (secs < 60) {
    return `00:${String(secs).padStart(2, '0')}`;
  }
  const totalMins = Math.ceil(secs / 60);
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  if (h > 0) return t('power.badgeHoursMins', { h, m });
  return t('power.badgeMins', { m });
}

function formatClockHhMmSs(totalSecs) {
  const s = Math.max(0, Math.floor(totalSecs));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return [h, m, sec].map((v) => String(v).padStart(2, '0')).join(':');
}

function formatTargetTime(epochMs) {
  const d = new Date(epochMs);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function computeSecsUntilClock(timeStr) {
  const m = String(timeStr || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return 1800;
  const hh = Math.min(23, Math.max(0, Number(m[1])));
  const mm = Math.min(59, Math.max(0, Number(m[2])));
  const now = new Date();
  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0, 0);
  if (target.getTime() <= now.getTime() + 30_000) {
    target.setDate(target.getDate() + 1);
  }
  const secs = Math.round((target.getTime() - now.getTime()) / 1000);
  return Math.max(60, Math.min(86_400, secs));
}

function defaultClockValue() {
  const d = new Date(Date.now() + 60 * 60 * 1000);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function isMainWindowSleeping() {
  return document.body.classList.contains('slate-sleeping') || document.visibilityState === 'hidden';
}

function stopTickTimer() {
  if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

function updateTopbarUi() {
  if (!btnEl || !badgeEl) return;
  const active = Boolean(currentStatus.active);
  btnEl.classList.toggle('is-active', active);
  if (active) {
    const secs = getLiveRemainingSecs();
    badgeEl.hidden = false;
    badgeEl.textContent = formatBadgeText(secs);
    btnEl.title = `${t('power.btnTitle')} — ${resolveActionLabel(currentStatus.action)} (${formatBadgeText(secs)})`;
  } else {
    badgeEl.hidden = true;
    badgeEl.textContent = '';
    btnEl.title = t('power.btnTitle');
  }
}

function syncTickTimer() {
  if (currentStatus.active && !isMainWindowSleeping()) {
    if (tickTimer === null) {
      tickTimer = setInterval(() => {
        if (!currentStatus.active || isMainWindowSleeping()) {
          stopTickTimer();
          return;
        }
        updateTopbarUi();
        if (typeof modalSyncFn === 'function') modalSyncFn();
      }, 1000);
    }
  } else {
    stopTickTimer();
  }
}

function applyStatus(next) {
  if (next && typeof next === 'object') {
    currentStatus = {
      active: Boolean(next.active),
      action: next.action || null,
      targetEpochMs: Number(next.targetEpochMs) || null,
      remainingSecs: Number(next.remainingSecs) || 0,
      warnBeforeSecs: Number(next.warnBeforeSecs) || 0,
      warned: Boolean(next.warned),
    };
  } else {
    currentStatus = {
      active: false,
      action: null,
      targetEpochMs: null,
      remainingSecs: 0,
      warnBeforeSecs: 0,
      warned: false,
    };
  }
  updateTopbarUi();
  syncTickTimer();
  if (typeof modalSyncFn === 'function') modalSyncFn();
}

async function fetchStatus() {
  if (typeof ctxInvoke !== 'function') return;
  try {
    const status = await ctxInvoke('get_power_timer_status');
    applyStatus(status);
  } catch {
    // ignore fetch failures
  }
}

export function initPowerTimerTopbar({ openSlateModal, invoke }) {
  ctxOpenModal = openSlateModal;
  ctxInvoke = invoke;
  btnEl = document.getElementById('power-timer-btn');
  badgeEl = document.getElementById('power-timer-badge');

  if (btnEl && !btnEl.dataset.bound) {
    btnEl.dataset.bound = '1';
    btnEl.addEventListener('click', () => openPowerTimerModal());
  }

  if (!listenersBound) {
    listenersBound = true;
    const listen = window.__TAURI__?.event?.listen;
    if (typeof listen === 'function') {
      listen('slate://power-timer-changed', (ev) => applyStatus(ev?.payload));
      listen('slate://main-sleep', () => stopTickTimer());
      listen('slate://main-wake', () => {
        fetchStatus();
        syncTickTimer();
      });
    }
    window.addEventListener('slate:sleep-changed', (ev) => {
      if (ev?.detail?.sleeping) {
        stopTickTimer();
      } else {
        fetchStatus();
        syncTickTimer();
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        stopTickTimer();
      } else {
        updateTopbarUi();
        syncTickTimer();
      }
    });
    onLanguageChange(() => {
      updateTopbarUi();
    });
  }

  fetchStatus();
}

export function openPowerTimerModal() {
  if (typeof ctxOpenModal !== 'function' || typeof ctxInvoke !== 'function') return;

  ctxOpenModal({
    title: t('power.modalTitle'),
    maxWidth: 'min(480px, calc(100vw - 32px))',
    render: (body, _closeModal, modalRefs = {}) => {
      let selectedAction = currentStatus.action || 'shutdown';
      let mode = 'duration'; // 'duration' | 'clock'
      let hours = 0;
      let mins = 45;
      let clockVal = defaultClockValue();
      let warnSecs = 180;
      let errText = '';
      let lastRenderedActive = currentStatus.active;

      const root = el('div', 'ptimer-root');
      body.appendChild(root);

      const getSelectedDurationSecs = () => {
        if (mode === 'clock') return computeSecsUntilClock(clockVal);
        const total = Math.max(0, Math.floor(hours) * 3600 + Math.floor(mins) * 60);
        return Math.max(60, Math.min(86_400, total || 60));
      };

      const renderActiveView = () => {
        const card = el('div', 'ptimer-active-card');
        const actionPill = el('div', 'ptimer-active-pill', resolveActionLabel(currentStatus.action));
        const dial = el('div', 'ptimer-dial', formatClockHhMmSs(getLiveRemainingSecs()));
        const sub = el(
          'div',
          'ptimer-active-sub',
          currentStatus.targetEpochMs
            ? t('power.triggersAt', { time: formatTargetTime(currentStatus.targetEpochMs) })
            : '',
        );

        card.append(actionPill, dial, sub);

        const actions = el('div', 'ptimer-active-actions');
        const snoozeBtn = el('button', 'slate-btn', t('power.snooze15'));
        snoozeBtn.type = 'button';
        snoozeBtn.addEventListener('click', async () => {
          snoozeBtn.disabled = true;
          try {
            const st = await ctxInvoke('snooze_power_timer', { extraMinutes: 15 });
            applyStatus(st);
          } catch (err) {
            errText = String(err || '');
            render();
          } finally {
            snoozeBtn.disabled = false;
          }
        });

        const cancelBtn = el('button', 'slate-btn slate-btn-danger', t('power.cancelBtn'));
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', async () => {
          cancelBtn.disabled = true;
          try {
            const st = await ctxInvoke('cancel_power_timer');
            applyStatus(st);
          } catch (err) {
            errText = String(err || '');
            render();
          } finally {
            cancelBtn.disabled = false;
          }
        });

        actions.append(snoozeBtn, cancelBtn);
        root.append(card, actions);

        if (errText) {
          root.appendChild(el('div', 'slate-modal-status is-error', errText));
        }

        modalSyncFn = () => {
          if (!root.isConnected) return;
          if (currentStatus.active !== lastRenderedActive) {
            render();
            return;
          }
          dial.textContent = formatClockHhMmSs(getLiveRemainingSecs());
          if (currentStatus.targetEpochMs) {
            sub.textContent = t('power.triggersAt', {
              time: formatTargetTime(currentStatus.targetEpochMs),
            });
          }
        };
      };

      const renderSetupView = () => {
        const actionSec = el('div', 'slate-modal-section ptimer-sec');
        actionSec.appendChild(el('div', 'slate-section-label', t('power.actionLabel')));
        const grid = el('div', 'ptimer-action-grid');
        ACTIONS.forEach((act) => {
          const tile = el(
            'button',
            `ptimer-action-tile${selectedAction === act.id ? ' is-active' : ''}`,
          );
          tile.type = 'button';
          tile.append(makeActionSvg(act.svgPath), el('span', '', t(act.labelKey)));
          tile.addEventListener('click', () => {
            selectedAction = act.id;
            render();
          });
          grid.appendChild(tile);
        });
        actionSec.appendChild(grid);

        const timeSec = el('div', 'slate-modal-section ptimer-sec');
        const modeTabs = el('div', 'ptimer-mode-tabs');
        const durTab = el(
          'button',
          `ptimer-mode-tab${mode === 'duration' ? ' is-active' : ''}`,
          t('power.modeDuration'),
        );
        durTab.type = 'button';
        const clkTab = el(
          'button',
          `ptimer-mode-tab${mode === 'clock' ? ' is-active' : ''}`,
          t('power.modeClock'),
        );
        clkTab.type = 'button';
        durTab.addEventListener('click', () => {
          mode = 'duration';
          render();
        });
        clkTab.addEventListener('click', () => {
          mode = 'clock';
          render();
        });
        modeTabs.append(durTab, clkTab);
        timeSec.appendChild(modeTabs);

        const startBtn = el('button', 'slate-btn slate-btn-primary ptimer-start-btn');
        startBtn.type = 'button';

        const updateStartLabel = () => {
          const secs = getSelectedDurationSecs();
          const targetTime = formatTargetTime(Date.now() + secs * 1000);
          startBtn.textContent = t('power.startBtnAt', { time: targetTime });
        };

        if (mode === 'duration') {
          const chips = el('div', 'ptimer-presets');
          DURATION_PRESETS.forEach((p) => {
            const active = hours * 60 + mins === p.mins;
            const chip = el('button', `ptimer-chip${active ? ' is-active' : ''}`, t(p.labelKey));
            chip.type = 'button';
            chip.addEventListener('click', () => {
              hours = Math.floor(p.mins / 60);
              mins = p.mins % 60;
              render();
            });
            chips.appendChild(chip);
          });

          const inputsRow = el('div', 'ptimer-hm-row');
          const hInput = document.createElement('input');
          hInput.type = 'number';
          hInput.min = '0';
          hInput.max = '24';
          hInput.value = String(hours);
          hInput.className = 'slate-input ptimer-num-input';

          const mInput = document.createElement('input');
          mInput.type = 'number';
          mInput.min = '0';
          mInput.max = '59';
          mInput.value = String(mins);
          mInput.className = 'slate-input ptimer-num-input';

          const syncHm = () => {
            hours = Math.max(0, Math.min(24, Number(hInput.value) || 0));
            mins = Math.max(0, Math.min(59, Number(mInput.value) || 0));
            if (hours === 0 && mins === 0) mins = 1;
            if (hours === 24) mins = 0;
            updateStartLabel();
          };
          hInput.addEventListener('input', syncHm);
          mInput.addEventListener('input', syncHm);

          inputsRow.append(
            hInput,
            el('span', 'ptimer-unit', t('power.hoursShort')),
            mInput,
            el('span', 'ptimer-unit', t('power.minsShort')),
          );
          timeSec.append(chips, inputsRow);
        } else {
          const clkRow = el('div', 'ptimer-clock-row');
          const clkInput = document.createElement('input');
          clkInput.type = 'time';
          clkInput.value = clockVal;
          clkInput.className = 'slate-input ptimer-time-input';
          const hint = el(
            'span',
            'ptimer-clock-hint',
            t('power.clockHint', { duration: formatBadgeText(computeSecsUntilClock(clockVal)) }),
          );
          clkInput.addEventListener('input', () => {
            clockVal = clkInput.value || clockVal;
            hint.textContent = t('power.clockHint', {
              duration: formatBadgeText(computeSecsUntilClock(clockVal)),
            });
            updateStartLabel();
          });
          clkRow.append(clkInput, hint);
          timeSec.appendChild(clkRow);
        }

        const warnSec = el('div', 'ptimer-warn-row');
        warnSec.appendChild(el('span', 'ptimer-warn-label', t('power.warnLabel')));
        const warnSelect = document.createElement('select');
        warnSelect.className = 'slate-select ptimer-warn-select';
        [
          { value: '60', label: t('power.warn1m') },
          { value: '180', label: t('power.warn3m') },
          { value: '300', label: t('power.warn5m') },
          { value: '0', label: t('power.warnOff') },
        ].forEach((optItem) => {
          const opt = el('option', '', optItem.label);
          opt.value = optItem.value;
          warnSelect.appendChild(opt);
        });
        warnSelect.value = String(warnSecs);
        warnSelect.addEventListener('change', () => {
          warnSecs = Number(warnSelect.value) || 0;
        });
        warnSec.appendChild(warnSelect);

        updateStartLabel();
        startBtn.addEventListener('click', async () => {
          startBtn.disabled = true;
          errText = '';
          try {
            const secs = getSelectedDurationSecs();
            const st = await ctxInvoke('start_power_timer', {
              action: selectedAction,
              durationSecs: secs,
              warnBeforeSecs: warnSecs,
            });
            applyStatus(st);
          } catch (err) {
            errText = String(err || '');
            render();
          } finally {
            startBtn.disabled = false;
          }
        });

        root.append(actionSec, timeSec, warnSec);
        if (errText) {
          root.appendChild(el('div', 'slate-modal-status is-error', errText));
        }
        root.appendChild(startBtn);

        modalSyncFn = () => {
          if (!root.isConnected) return;
          if (currentStatus.active !== lastRenderedActive) {
            render();
            return;
          }
          updateStartLabel();
        };
      };

      const render = () => {
        if (!root.isConnected) return;
        lastRenderedActive = currentStatus.active;
        root.replaceChildren();
        if (currentStatus.active) {
          renderActiveView();
        } else {
          renderSetupView();
        }
      };

      modalRefs.setOnClose?.(() => {
        modalSyncFn = null;
      });

      onLanguageChange(() => {
        if (!root.isConnected) return false;
        if (modalRefs.titleEl) modalRefs.titleEl.textContent = t('power.modalTitle');
        if (modalRefs.closeBtn) modalRefs.closeBtn.title = t('common.close');
        render();
        return true;
      });

      fetchStatus();
      render();
    },
  });
}
