import { t, onLanguageChange } from './i18n.js';

export const CHANGELOG_TOURS = {
  '1.6.1': [
    { id: 'island-notifs', keyPrefix: 'changelog.v161_s1' },
    { id: 'native-sound', keyPrefix: 'changelog.v161_s2' },
    { id: 'tours', keyPrefix: 'changelog.v161_s3' },
  ],
  '1.7.0': [
    { id: 'window-layouts', keyPrefix: 'changelog.v170_s1' },
    { id: 'routines-2', keyPrefix: 'changelog.v170_s2' },
    { id: 'hotkeys-guard', keyPrefix: 'changelog.v170_s3' },
  ],
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

export function hasChangelogTour(version) {
  const clean = String(version || '').trim();
  return Boolean(clean && Object.prototype.hasOwnProperty.call(CHANGELOG_TOURS, clean));
}

export function getLatestChangelogVersion() {
  const keys = Object.keys(CHANGELOG_TOURS);
  return keys.length ? keys[keys.length - 1] : '';
}

function buildVisual(cardId) {
  const box = el('div', 'slate-tour-visual is-compact');
  if (cardId === 'island-notifs') {
    const cap = el('div', 'tour-mini-island');
    const eq = el('div', 'tour-eq');
    eq.append(el('span'), el('span'), el('span'));
    cap.append(eq, el('span', '', t('changelog.v161_s1_tag')));
    box.appendChild(cap);
  } else if (cardId === 'native-sound') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', t('settings.soundOff')),
      el('span', 'tour-mini-chip', t('settings.soundCritical')),
      el('span', 'tour-mini-chip', t('settings.soundAll')),
    );
    box.appendChild(chips);
  } else if (cardId === 'window-layouts') {
    const dock = el('div', 'tour-mini-dock');
    dock.append(
      el('span', 'tour-mini-pill is-active', t('layouts.snapSplit50')),
      el('span', 'tour-mini-pill', t('layouts.snapSplit70')),
      el('span', 'tour-mini-pill', t('layouts.snapGrid2x2')),
    );
    box.appendChild(dock);
  } else if (cardId === 'routines-2') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', t('changelog.v170_s1_tag')),
      el('span', 'tour-mini-chip', 'Pomodoro'),
    );
    box.appendChild(chips);
  } else if (cardId === 'hotkeys-guard') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'Ctrl + Alt + S'),
      el('span', 'tour-mini-chip', 'Alt + M'),
    );
    box.appendChild(chips);
  } else {
    const dock = el('div', 'tour-mini-dock');
    dock.append(
      el('span', 'tour-mini-pill is-active', t('settings.replayOnboarding')),
      el('span', 'tour-mini-pill', t('changelog.title')),
    );
    box.appendChild(dock);
  }
  return box;
}

export function openChangelogTour({ version = '', isReplay = false } = {}) {
  const reqVer = String(version || '').trim();
  const resolvedVer = hasChangelogTour(reqVer) ? reqVer : getLatestChangelogVersion();
  const slides = CHANGELOG_TOURS[resolvedVer];
  if (!slides || slides.length === 0) return;

  const existing = document.querySelector('.slate-tour-overlay');
  if (existing) existing.remove();

  let step = 0;
  let closed = false;
  let direction = 'next';

  const overlay = el('div', 'slate-tour-overlay');
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');

  const card = el('div', 'slate-tour-card');
  const head = el('div', 'slate-tour-head');
  const badge = el('span', 'slate-tour-badge');
  const closeBtn = el('button', 'slate-tour-close-x', '×');
  closeBtn.type = 'button';
  head.append(badge, closeBtn);

  const body = el('div', 'slate-tour-body');
  const foot = el('div', 'slate-tour-foot');
  const dotsWrap = el('div', 'slate-tour-dots');
  const nav = el('div', 'slate-tour-nav');
  const backBtn = el('button', 'slate-btn slate-btn-sm');
  backBtn.type = 'button';
  const nextBtn = el('button', 'slate-btn slate-btn-sm slate-btn-primary');
  nextBtn.type = 'button';
  nav.append(backBtn, nextBtn);
  foot.append(dotsWrap, nav);

  card.append(head, body, foot);
  overlay.appendChild(card);

  const persistSeen = () => {
    if (isReplay) return;
    const invoke = window.__TAURI__?.core?.invoke;
    if (typeof invoke === 'function') {
      invoke('mark_changelog_seen', { version: resolvedVer }).catch(() => {});
    }
  };

  let unsubscribeLang = () => {};

  const close = () => {
    if (closed) return;
    closed = true;
    unsubscribeLang();
    window.removeEventListener('keydown', onKeyDown, true);
    persistSeen();
    overlay.classList.add('is-closing');
    setTimeout(() => {
      overlay.remove();
      window.syncWebviewModalOverlay?.();
    }, 160);
  };

  const renderSlide = (animate = true) => {
    badge.textContent = t('changelog.badge', { version: resolvedVer });
    closeBtn.title = t('changelog.closeTitle');
    backBtn.textContent = t('changelog.backBtn');
    backBtn.hidden = step === 0;
    nextBtn.textContent = step === slides.length - 1 ? t('changelog.gotItBtn') : t('changelog.nextBtn');

    const item = slides[step];
    const slide = el('div', `slate-tour-slide${animate ? (direction === 'prev' ? ' is-enter-prev' : ' is-enter-next') : ''}`);
    slide.append(
      buildVisual(item.id),
      el('span', 'slate-tour-tag', t(`${item.keyPrefix}_tag`)),
      el('h2', 'slate-tour-title', t(`${item.keyPrefix}_title`)),
      el('p', 'slate-tour-desc', t(`${item.keyPrefix}_desc`)),
    );
    body.replaceChildren(slide);

    dotsWrap.replaceChildren();
    slides.forEach((_, idx) => {
      const dot = el('button', `slate-tour-dot${idx === step ? ' is-active' : ''}`);
      dot.type = 'button';
      dot.setAttribute('aria-label', t('changelog.stepAria', { step: idx + 1 }));
      dot.addEventListener('click', () => {
        if (idx === step) return;
        direction = idx < step ? 'prev' : 'next';
        step = idx;
        renderSlide(true);
      });
      dotsWrap.appendChild(dot);
    });
  };

  const goNext = () => {
    if (step < slides.length - 1) {
      direction = 'next';
      step += 1;
      renderSlide(true);
    } else {
      close();
    }
  };

  const goBack = () => {
    if (step > 0) {
      direction = 'prev';
      step -= 1;
      renderSlide(true);
    }
  };

  const onKeyDown = (e) => {
    if (closed) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      goNext();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      goBack();
    }
  };

  closeBtn.addEventListener('click', close);
  backBtn.addEventListener('click', goBack);
  nextBtn.addEventListener('click', goNext);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });
  window.addEventListener('keydown', onKeyDown, true);
  unsubscribeLang = onLanguageChange(() => {
    if (!closed && overlay.isConnected) renderSlide(false);
  });

  renderSlide(false);
  document.body.appendChild(overlay);
  window.syncWebviewModalOverlay?.();
}
