import { getLang, setLanguage, t, onLanguageChange } from './i18n.js';

const TOTAL_STEPS = 5;
const LANG_OPTIONS = [
  { code: 'en', label: 'English' },
  { code: 'uk', label: 'Українська' },
  { code: 'ru', label: 'Русский' },
];

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function makeKbd(label) {
  return el('kbd', 'slate-kbd', label);
}

function makeSlateMark() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '40');
  svg.setAttribute('height', '40');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const r1 = document.createElementNS(ns, 'rect');
  r1.setAttribute('x', '2.5'); r1.setAttribute('y', '2.5'); r1.setAttribute('width', '8.5'); r1.setAttribute('height', '19'); r1.setAttribute('rx', '2.5');
  r1.setAttribute('fill', 'var(--accent, #6366f1)');
  const r2 = document.createElementNS(ns, 'rect');
  r2.setAttribute('x', '13'); r2.setAttribute('y', '2.5'); r2.setAttribute('width', '8.5'); r2.setAttribute('height', '8.5'); r2.setAttribute('rx', '2.5');
  r2.setAttribute('fill', 'rgba(255,255,255,0.22)');
  const r3 = document.createElementNS(ns, 'rect');
  r3.setAttribute('x', '13'); r3.setAttribute('y', '13'); r3.setAttribute('width', '8.5'); r3.setAttribute('height', '8.5'); r3.setAttribute('rx', '2.5');
  r3.setAttribute('fill', 'rgba(255,255,255,0.12)');
  svg.append(r1, r2, r3);
  return svg;
}

function buildStepVisual(stepIdx) {
  const box = el('div', 'slate-tour-visual');
  if (stepIdx === 0) {
    box.appendChild(makeSlateMark());
    const dock = el('div', 'tour-mini-dock');
    dock.append(
      el('span', 'tour-mini-pill is-active', t('onboarding.s1PillGames')),
      el('span', 'tour-mini-pill', t('onboarding.s1PillStudy')),
      el('span', 'tour-mini-pill', t('onboarding.s1PillWork')),
    );
    box.appendChild(dock);
  } else if (stepIdx === 1) {
    const canvas = el('div', 'tour-mini-canvas');
    const w1 = el('div', 'tour-mini-win is-accent');
    w1.append(el('div', 'tour-mini-bar'), el('div', 'tour-mini-line'), el('div', 'tour-mini-line'));
    const w2 = el('div', 'tour-mini-win');
    w2.append(el('div', 'tour-mini-bar'), el('div', 'tour-mini-line'));
    canvas.append(w1, w2);
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', t('onboarding.s2ChipFocus')),
      el('span', 'tour-mini-chip', t('onboarding.s2ChipThemes')),
    );
    box.append(canvas, chips);
  } else if (stepIdx === 2) {
    const capsule = el('div', 'tour-mini-island');
    const eq = el('div', 'tour-eq');
    eq.append(el('span'), el('span'), el('span'));
    capsule.append(eq, el('span', '', t('onboarding.s3Hint')));
    box.appendChild(capsule);
  } else if (stepIdx === 3) {
    const list = el('div', 'tour-shortcut-list');
    [
      [t('onboarding.s4AiLabel'), 'Alt + A'],
      [t('onboarding.s4CaptureLabel'), 'Alt + Space'],
      [t('onboarding.s4ToggleLabel'), 'Ctrl + Alt + S'],
    ].forEach(([label, combo]) => {
      const row = el('div', 'tour-shortcut-row');
      row.append(el('span', '', label), makeKbd(combo));
      list.appendChild(row);
    });
    box.appendChild(list);
  } else {
    box.append(makeSlateMark(), el('div', 'tour-tip-box', t('onboarding.s5Tip')));
  }
  return box;
}

export function isTourOverlayOpen() {
  return Boolean(document.querySelector('.slate-tour-overlay'));
}

export function openOnboarding({ isReplay = false, currentVersion = '' } = {}) {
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
  const skipBtn = el('button', 'slate-tour-skip');
  skipBtn.type = 'button';
  head.append(badge, skipBtn);

  const body = el('div', 'slate-tour-body');
  const foot = el('div', 'slate-tour-foot');
  const dotsWrap = el('div', 'slate-tour-dots');
  const nav = el('div', 'slate-tour-nav');
  const stepMeta = el('span', 'slate-tour-step-meta');
  const backBtn = el('button', 'slate-btn slate-btn-sm');
  backBtn.type = 'button';
  const nextBtn = el('button', 'slate-btn slate-btn-sm slate-btn-primary');
  nextBtn.type = 'button';
  nav.append(stepMeta, backBtn, nextBtn);
  foot.append(dotsWrap, nav);

  card.append(head, body, foot);
  overlay.appendChild(card);

  const persistDone = () => {
    if (isReplay) return;
    const invoke = window.__TAURI__?.core?.invoke;
    if (typeof invoke === 'function') {
      invoke('mark_onboarding_completed', {
        version: currentVersion ? String(currentVersion).trim() : null,
      }).catch(() => {});
    }
  };

  let unsubscribeLang = () => {};

  const close = (shouldPersist = true) => {
    if (closed) return;
    closed = true;
    unsubscribeLang();
    window.removeEventListener('keydown', onKeyDown, true);
    if (shouldPersist) persistDone();
    overlay.classList.add('is-closing');
    setTimeout(() => {
      overlay.remove();
      window.syncWebviewModalOverlay?.();
    }, 160);
  };

  const renderSlide = (animate = true) => {
    badge.textContent = t('onboarding.badge');
    skipBtn.textContent = t('onboarding.skipBtn');
    backBtn.textContent = t('onboarding.backBtn');
    backBtn.hidden = step === 0;
    nextBtn.textContent = step === TOTAL_STEPS - 1 ? t('onboarding.startBtn') : t('onboarding.nextBtn');
    stepMeta.textContent = t('onboarding.stepCounter', { current: step + 1, total: TOTAL_STEPS });

    const slide = el('div', `slate-tour-slide${animate ? (direction === 'prev' ? ' is-enter-prev' : ' is-enter-next') : ''}`);
    const sNum = step + 1;
    slide.append(
      buildStepVisual(step),
      el('h2', 'slate-tour-title', t(`onboarding.s${sNum}Title`)),
      el('p', 'slate-tour-desc', t(`onboarding.s${sNum}Desc`)),
    );

    if (step === 0) {
      const langWrap = el('div', 'slate-tour-lang-wrap');
      langWrap.appendChild(el('span', 'slate-tour-lang-hint', t('onboarding.langHint')));
      const bar = el('div', 'slate-tour-lang-bar');
      const curLang = getLang();
      LANG_OPTIONS.forEach(({ code, label }) => {
        const b = el('button', `slate-tour-lang-btn${code === curLang ? ' is-active' : ''}`, label);
        b.type = 'button';
        b.addEventListener('click', () => {
          setLanguage(code).catch(() => {});
        });
        bar.appendChild(b);
      });
      langWrap.appendChild(bar);
      slide.appendChild(langWrap);
    }

    body.replaceChildren(slide);
    dotsWrap.replaceChildren();
    for (let i = 0; i < TOTAL_STEPS; i += 1) {
      const dot = el('button', `slate-tour-dot${i === step ? ' is-active' : ''}`);
      dot.type = 'button';
      dot.setAttribute('aria-label', t('onboarding.stepAria', { step: i + 1 }));
      dot.addEventListener('click', () => {
        if (i === step) return;
        direction = i < step ? 'prev' : 'next';
        step = i;
        renderSlide(true);
      });
      dotsWrap.appendChild(dot);
    }
  };

  const goNext = () => {
    if (step < TOTAL_STEPS - 1) {
      direction = 'next';
      step += 1;
      renderSlide(true);
    } else {
      close(true);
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
      close(true);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      goNext();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      goBack();
    } else if (e.key === 'Enter' && e.target?.tagName !== 'BUTTON') {
      e.preventDefault();
      goNext();
    }
  };

  skipBtn.addEventListener('click', () => close(true));
  backBtn.addEventListener('click', goBack);
  nextBtn.addEventListener('click', goNext);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close(true);
  });
  window.addEventListener('keydown', onKeyDown, true);
  unsubscribeLang = onLanguageChange(() => {
    if (!closed && overlay.isConnected) renderSlide(false);
  });

  renderSlide(false);
  document.body.appendChild(overlay);
  window.syncWebviewModalOverlay?.();
}
