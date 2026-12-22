import { getLang, setLanguage, t, onLanguageChange } from './i18n.js';

const TOTAL_STEPS = 8;
const LANG_OPTIONS = [
  { code: 'en', label: 'English' },
  { code: 'uk', label: 'Українська' },
  { code: 'ru', label: 'Русский' },
];

const DEFAULT_HOTKEYS = {
  toggleMain: 'Ctrl + Alt + S',
  toggleIsland: 'Alt + M',
  quickCapture: 'Alt + Space',
  toggleMicMute: 'Alt + G',
  screenOcr: 'Alt + Shift + T',
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function makeKbd(label) {
  return el('kbd', 'slate-kbd', label);
}

function formatHotkey(raw, fallback) {
  const clean = String(raw || '').trim();
  if (!clean) return fallback;
  return clean
    .split('+')
    .map((p) => {
      const part = p.trim();
      return part === 'Control' ? 'Ctrl' : part;
    })
    .filter(Boolean)
    .join(' + ');
}

function appendFormattedTipText(container, text) {
  const raw = String(text || '');
  const re = /\[\[([^\]]+)\]\]/g;
  let lastIdx = 0;
  let match = re.exec(raw);
  while (match) {
    if (match.index > lastIdx) {
      container.appendChild(document.createTextNode(raw.slice(lastIdx, match.index)));
    }
    container.appendChild(makeKbd(match[1]));
    lastIdx = match.index + match[0].length;
    match = re.exec(raw);
  }
  if (lastIdx < raw.length) {
    container.appendChild(document.createTextNode(raw.slice(lastIdx)));
  }
}

function makeSlateMark() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '34');
  svg.setAttribute('height', '34');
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

function buildStepVisual(stepIdx, hotkeys) {
  const box = el('div', 'slate-tour-visual is-guide');
  if (stepIdx === 0) {
    const row = el('div', 'tour-mini-chips');
    row.append(makeSlateMark(), makeKbd(hotkeys.toggleMain), el('span', 'tour-mini-chip', '0% CPU'));
    box.appendChild(row);
  } else if (stepIdx === 1) {
    const dock = el('div', 'tour-mini-dock');
    dock.append(
      el('span', 'tour-mini-pill is-active', t('onboarding.s1PillGames')),
      el('span', 'tour-mini-pill', t('onboarding.s1PillStudy')),
      el('span', 'tour-mini-pill', t('onboarding.s1PillWork')),
      el('span', 'tour-mini-pill', '+'),
    );
    box.appendChild(dock);
  } else if (stepIdx === 2) {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', t('onboarding.s3ChipFocus')),
      el('span', 'tour-mini-chip', t('onboarding.s3ChipPlus')),
    );
    box.appendChild(chips);
  } else if (stepIdx === 3) {
    const grid = el('div', 'tour-mini-grid');
    grid.append(
      el('span', 'tour-mini-grid-cell is-left'),
      el('span', 'tour-mini-grid-cell is-rt'),
      el('span', 'tour-mini-grid-cell is-rb'),
    );
    box.append(grid, el('span', 'tour-mini-chip', t('onboarding.s4ChipSnap')));
  } else if (stepIdx === 4) {
    const dock = el('div', 'tour-mini-dock');
    dock.append(
      el('span', 'tour-mini-pill is-active', t('topbar.routineRun')),
      el('span', 'tour-mini-pill', t('onboarding.s5ChipAudio')),
      el('span', 'tour-mini-pill', t('onboarding.s5ChipPomo')),
    );
    box.appendChild(dock);
  } else if (stepIdx === 5) {
    const row = el('div', 'tour-mini-chips');
    const capsule = el('div', 'tour-mini-island');
    const eq = el('div', 'tour-eq');
    eq.append(el('span'), el('span'), el('span'));
    capsule.append(eq, el('span', '', hotkeys.toggleIsland));
    row.append(
      capsule,
      makeKbd(hotkeys.toggleMicMute),
      el('span', 'tour-mini-chip', `⏻ ${t('onboarding.s6ChipPower')}`),
    );
    box.appendChild(row);
  } else if (stepIdx === 6) {
    const list = el('div', 'tour-mini-chips');
    list.append(
      el('span', 'tour-mini-chip', `${t('onboarding.s7ChipAi')} · Alt + A`),
      makeKbd(hotkeys.quickCapture),
      makeKbd(hotkeys.screenOcr),
      el('span', 'tour-mini-chip', t('onboarding.s7ChipGuard')),
    );
    box.appendChild(list);
  } else {
    const row = el('div', 'tour-mini-chips');
    row.append(
      makeSlateMark(),
      el('span', 'tour-mini-chip', t('settings.title')),
      el('span', 'tour-mini-chip', t('changelog.versionHistoryBtn')),
    );
    box.appendChild(row);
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
  let hotkeys = { ...DEFAULT_HOTKEYS };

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

    const sNum = step + 1;
    const slide = el(
      'div',
      `slate-tour-slide${animate ? (direction === 'prev' ? ' is-enter-prev' : ' is-enter-next') : ''}`,
    );
    slide.append(
      buildStepVisual(step, hotkeys),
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

    const tipsList = el('ul', 'tour-tips-list');
    for (let i = 1; i <= 3; i += 1) {
      const li = el('li', 'tour-tip-item');
      const dot = el('span', 'tour-tip-dot');
      dot.setAttribute('aria-hidden', 'true');
      const copy = el('span', 'tour-tip-copy');
      appendFormattedTipText(copy, t(`onboarding.s${sNum}Tip${i}`, hotkeys));
      li.append(dot, copy);
      tipsList.appendChild(li);
    }
    slide.appendChild(tipsList);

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

  const invoke = window.__TAURI__?.core?.invoke;
  if (typeof invoke === 'function') {
    invoke('get_app_settings')
      .then((cfg) => {
        if (closed || !overlay.isConnected || !cfg?.hotkeys) return;
        hotkeys = {
          toggleMain: formatHotkey(cfg.hotkeys.toggleMain, DEFAULT_HOTKEYS.toggleMain),
          toggleIsland: formatHotkey(cfg.hotkeys.toggleIsland, DEFAULT_HOTKEYS.toggleIsland),
          quickCapture: formatHotkey(cfg.hotkeys.quickCapture, DEFAULT_HOTKEYS.quickCapture),
          toggleMicMute: formatHotkey(cfg.hotkeys.toggleMicMute, DEFAULT_HOTKEYS.toggleMicMute),
          screenOcr: formatHotkey(cfg.hotkeys.screenOcr, DEFAULT_HOTKEYS.screenOcr),
        };
        renderSlide(false);
      })
      .catch(() => {});
  }
}
