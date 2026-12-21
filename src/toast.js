import {
  initI18n,
  t,
  applyTranslations,
  onLanguageChange,
  getBaseSpaceName,
} from './i18n.js';

const GREETING_DURATION_MS = 10000;
const DEADLINE_DURATION_MS = 12000;

const invoke = (cmd, args = {}) => {
  const fn = window.__TAURI__?.core?.invoke;
  return typeof fn === 'function' ? fn(cmd, args) : Promise.resolve(null);
};

function resolveLastSpaceName() {
  const lastId = localStorage.getItem('slate_last_workspace') || 'games';
  if (lastId === 'games' || lastId === 'study' || lastId === 'work') {
    return getBaseSpaceName(lastId);
  }

  try {
    const raw = localStorage.getItem('slate_custom_spaces');
    if (raw) {
      const list = JSON.parse(raw);
      if (Array.isArray(list)) {
        const match = list.find((item) => item && item.id === lastId && item.name);
        if (match) return match.name;
      }
    }
  } catch {
    // ignore malformed custom spaces
  }

  return getBaseSpaceName('games');
}

document.addEventListener('DOMContentLoaded', () => {
  const cardEl = document.getElementById('toast-card');
  const logoSvgEl = document.getElementById('toast-logo-svg');
  const urgencyIconEl = document.getElementById('toast-urgency-icon');
  const badgeTextEl = document.getElementById('toast-badge-text');
  const titleEl = document.getElementById('toast-title');
  const contextEl = document.getElementById('toast-context');
  const progressEl = document.getElementById('toast-progress');
  const yesBtn = document.getElementById('toast-yes');
  const noBtn = document.getElementById('toast-no');
  const closeBtn = document.getElementById('toast-close');

  let currentMode = 'greeting';
  let lastDeadlinePayload = {};
  let activeDurationMs = GREETING_DURATION_MS;
  let remainingMs = GREETING_DURATION_MS;
  let lastTick = 0;
  let rafId = null;
  let isHovered = false;
  let isClosing = false;

  const stopTimer = () => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  const finishWith = (command) => {
    if (isClosing) return;
    isClosing = true;
    stopTimer();
    cardEl.classList.remove('is-visible');
    cardEl.classList.add('is-hiding');
    setTimeout(() => {
      invoke(command).catch(() => {});
    }, 220);
  };

  const tick = (now) => {
    if (isClosing) return;
    if (!lastTick) lastTick = now;
    const dt = now - lastTick;
    lastTick = now;

    if (!isHovered) {
      remainingMs = Math.max(0, remainingMs - dt);
      const ratio = remainingMs / activeDurationMs;
      progressEl.style.transform = `scaleX(${ratio.toFixed(4)})`;
      if (remainingMs <= 0) {
        finishWith('dismiss_startup_toast');
        return;
      }
    }

    rafId = requestAnimationFrame(tick);
  };

  const startCountdown = (durationMs) => {
    stopTimer();
    isClosing = false;
    isHovered = false;
    activeDurationMs = durationMs;
    remainingMs = durationMs;
    lastTick = 0;
    progressEl.style.transform = 'scaleX(1)';
    cardEl.classList.remove('is-hiding', 'is-visible');
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        cardEl.classList.add('is-visible');
        rafId = requestAnimationFrame(tick);
      });
    });
  };

  const renderGreetingContent = () => {
    if (logoSvgEl) logoSvgEl.hidden = false;
    if (urgencyIconEl) urgencyIconEl.hidden = true;
    if (badgeTextEl) badgeTextEl.textContent = 'SLATE';
    if (titleEl) titleEl.textContent = t('toast.greetingTitle');
    if (contextEl) contextEl.textContent = t('toast.lastSpace', { name: resolveLastSpaceName() });
    yesBtn.textContent = t('toast.yes');
    noBtn.textContent = t('toast.no');
  };

  const renderDeadlineContent = (payload = {}) => {
    const urgency =
      payload.urgency === 'critical' || payload.urgency === 'warn' ? payload.urgency : 'calm';
    cardEl.classList.remove('urgency-calm', 'urgency-warn', 'urgency-critical');
    cardEl.classList.add('is-deadline', `urgency-${urgency}`);

    if (logoSvgEl) logoSvgEl.hidden = true;
    if (urgencyIconEl) {
      urgencyIconEl.hidden = false;
      urgencyIconEl.textContent = urgency === 'critical' ? '🔥' : urgency === 'warn' ? '⏰' : '⏳';
    }
    if (badgeTextEl) badgeTextEl.textContent = t('toast.deadlineBadge');
    if (titleEl) titleEl.textContent = String(payload.title || t('toast.deadlineDefaultTitle'));
    if (contextEl) {
      contextEl.textContent = String(payload.subtitle || t('toast.deadlineDefaultSubtitle'));
    }
    yesBtn.textContent = t('toast.openSlate');
    noBtn.textContent = t('toast.gotIt');
  };

  const showGreetingToast = () => {
    currentMode = 'greeting';
    cardEl.classList.remove('is-deadline', 'urgency-calm', 'urgency-warn', 'urgency-critical');
    renderGreetingContent();
    startCountdown(GREETING_DURATION_MS);
  };

  const showDeadlineToast = (payload = {}) => {
    currentMode = 'deadline';
    lastDeadlinePayload = payload || {};
    renderDeadlineContent(lastDeadlinePayload);
    startCountdown(DEADLINE_DURATION_MS);
  };

  applyTranslations(document);
  renderGreetingContent();
  initI18n();
  onLanguageChange(() => {
    applyTranslations(document);
    if (currentMode === 'deadline') {
      renderDeadlineContent(lastDeadlinePayload);
    } else {
      renderGreetingContent();
    }
  });

  cardEl.addEventListener('mouseenter', () => {
    isHovered = true;
  });

  cardEl.addEventListener('mouseleave', () => {
    isHovered = false;
    lastTick = performance.now();
  });

  yesBtn.addEventListener('click', () => {
    finishWith(currentMode === 'deadline' ? 'focus_main_from_toast' : 'accept_startup_toast');
  });
  noBtn.addEventListener('click', () => finishWith('dismiss_startup_toast'));
  closeBtn.addEventListener('click', () => finishWith('dismiss_startup_toast'));

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      finishWith('dismiss_startup_toast');
    }
  });

  window.__TAURI__?.event?.listen?.('slate:toast-show', () => {
    showGreetingToast();
  });

  window.__TAURI__?.event?.listen?.('slate:deadline-toast', (event) => {
    showDeadlineToast(event?.payload || {});
  });
});
