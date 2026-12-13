const DURATION_MS = 10000;
const BASE_SPACES = {
  games: 'Игры',
  study: 'Учёба',
  work: 'Работа',
};

const invoke = (cmd, args = {}) => {
  const fn = window.__TAURI__?.core?.invoke;
  return typeof fn === 'function' ? fn(cmd, args) : Promise.resolve(null);
};

function resolveLastSpaceName() {
  const lastId = localStorage.getItem('slate_last_workspace') || 'games';
  if (BASE_SPACES[lastId]) return BASE_SPACES[lastId];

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

  return 'Игры';
}

document.addEventListener('DOMContentLoaded', () => {
  const cardEl = document.getElementById('toast-card');
  const contextEl = document.getElementById('toast-context');
  const progressEl = document.getElementById('toast-progress');
  const yesBtn = document.getElementById('toast-yes');
  const noBtn = document.getElementById('toast-no');
  const closeBtn = document.getElementById('toast-close');

  let remainingMs = DURATION_MS;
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
      const ratio = remainingMs / DURATION_MS;
      progressEl.style.transform = `scaleX(${ratio.toFixed(4)})`;
      if (remainingMs <= 0) {
        finishWith('dismiss_startup_toast');
        return;
      }
    }

    rafId = requestAnimationFrame(tick);
  };

  const startToast = () => {
    stopTimer();
    isClosing = false;
    isHovered = false;
    remainingMs = DURATION_MS;
    lastTick = 0;
    contextEl.textContent = `Последнее пространство: ${resolveLastSpaceName()}`;
    progressEl.style.transform = 'scaleX(1)';
    cardEl.classList.remove('is-hiding', 'is-visible');
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        cardEl.classList.add('is-visible');
        rafId = requestAnimationFrame(tick);
      });
    });
  };

  cardEl.addEventListener('mouseenter', () => {
    isHovered = true;
  });

  cardEl.addEventListener('mouseleave', () => {
    isHovered = false;
    lastTick = performance.now();
  });

  yesBtn.addEventListener('click', () => finishWith('accept_startup_toast'));
  noBtn.addEventListener('click', () => finishWith('dismiss_startup_toast'));
  closeBtn.addEventListener('click', () => finishWith('dismiss_startup_toast'));

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      finishWith('dismiss_startup_toast');
    }
  });

  window.__TAURI__?.event?.listen?.('slate:toast-show', () => {
    startToast();
  });

  // Fallback when opened before listener is attached
  if (document.visibilityState === 'visible') {
    startToast();
  }
});
