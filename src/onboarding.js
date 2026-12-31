import { getLang, setLanguage, t, onLanguageChange } from './i18n.js';
import { createChromeIconSvg } from './ui-icons.js';
import { getCurrentSurfaceShell, setGlobalSurfaceShell } from './surface.js';

const TOTAL_STEPS = 3;

const LANG_OPTIONS = [
  { code: 'en', label: 'EN' },
  { code: 'uk', label: '\u0423\u041a' },
  { code: 'ru', label: 'RU' },
];

const SHELL_CARDS = [
  { id: 'slate-noir', nameKey: 'surface.noirName', descKey: 'surface.noirDesc' },
  { id: 'material-you', nameKey: 'surface.materialName', descKey: 'surface.materialDesc' },
  { id: 'native-fluent', nameKey: 'surface.fluentName', descKey: 'surface.fluentDesc' },
  { id: 'soft-paper', nameKey: 'surface.paperName', descKey: 'surface.paperDesc' },
];

const DEFAULT_HOTKEYS = {
  quickCapture: 'Alt + Space',
  toggleIsland: 'Alt + M',
  peekWindow: 'Alt + Q',
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function invokeTauri(cmd, args = {}) {
  const fn = window.__TAURI__?.core?.invoke;
  return typeof fn === 'function' ? Promise.resolve(fn(cmd, args)).catch(() => null) : Promise.resolve(null);
}

function formatHotkey(raw, fallback) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return fallback;
  return text.replace(/\s*\+\s*/g, ' + ');
}

function makeRichText(template, vars = {}) {
  const frag = document.createDocumentFragment();
  const resolved = String(template || '').replace(/\{(\w+)\}/g, (_, k) =>
    vars[k] !== undefined ? String(vars[k]) : `{${k}}`,
  );
  const parts = resolved.split(/(\[\[[^\]]+\]\])/g);
  for (const part of parts) {
    if (part.startsWith('[[') && part.endsWith(']]')) {
      frag.appendChild(el('kbd', 'slate-kbd', part.slice(2, -2)));
    } else if (part) {
      frag.appendChild(document.createTextNode(part));
    }
  }
  return frag;
}

function makeTipList(keys, vars) {
  const list = el('div', 'tour-tips-list');
  for (const key of keys) {
    const row = el('div', 'tour-tip-item');
    const dot = el('span', 'tour-tip-dot');
    dot.setAttribute('aria-hidden', 'true');
    const copy = el('span', 'tour-tip-copy');
    copy.appendChild(makeRichText(t(key), vars));
    row.append(dot, copy);
    list.appendChild(row);
  }
  return list;
}

function makeLiveStrip({ done, waitingKey, doneKey, tryLabel, onTry }) {
  const box = el('div', 'tour-live-box');
  const status = el('div', `tour-live-status${done ? ' is-done' : ''}`);
  const statusIcon = el('span', 'tour-live-status-icon');
  statusIcon.setAttribute('aria-hidden', 'true');
  if (done) {
    statusIcon.appendChild(createChromeIconSvg('check', 13));
  }
  const statusText = el('span', '', t(done ? doneKey : waitingKey));
  status.append(statusIcon, statusText);

  const actions = el('div', 'tour-live-actions');
  const tryBtn = el('button', 'slate-btn slate-btn-sm');
  tryBtn.type = 'button';
  tryBtn.textContent = tryLabel;
  tryBtn.addEventListener('click', onTry);
  actions.appendChild(tryBtn);

  box.append(status, actions);
  return box;
}

export function isTourOverlayOpen() {
  return Boolean(document.querySelector('.slate-tour-overlay:not(.is-closing)'));
}

export function openOnboarding({ isReplay = false, currentVersion = '' } = {}) {
  document.querySelectorAll('.slate-tour-overlay, .slate-tour-spotlight').forEach((n) => n.remove());

  let step = 0;
  let closed = false;
  let direction = 'next';
  let hotkeys = { ...DEFAULT_HOTKEYS };
  let paletteTried = false;
  let islandTried = false;
  let selectedShell = getCurrentSurfaceShell();

  const overlay = el('div', 'slate-tour-overlay');
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');

  const card = el('div', 'slate-tour-card is-onboarding is-v3-onboarding');

  const head = el('div', 'slate-tour-head');
  const headLeft = el('div', 'slate-tour-head-left');
  const badge = el('span', 'slate-tour-badge');
  const progressPill = el('span', 'tour-done-badge');
  headLeft.append(badge, progressPill);

  const headRight = el('div', 'tour-head-right');
  const langWrap = el('div', 'tour-header-lang');
  const skipBtn = el('button', 'slate-tour-skip');
  skipBtn.type = 'button';
  headRight.append(langWrap, skipBtn);
  head.append(headLeft, headRight);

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

  const unlisteners = [];
  const registerTauriListener = (eventName, handler) => {
    const listen = window.__TAURI__?.event?.listen;
    if (typeof listen !== 'function') return;
    listen(eventName, handler)
      .then((unlisten) => {
        if (closed) {
          try {
            unlisten();
          } catch {
            // ignore
          }
        } else {
          unlisteners.push(unlisten);
        }
      })
      .catch(() => {});
  };

  const renderLangPills = () => {
    const cur = getLang();
    langWrap.setAttribute('aria-label', t('onboarding.v3LangAria'));
    langWrap.replaceChildren();
    for (const opt of LANG_OPTIONS) {
      const btn = el('button', `tour-lang-pill${cur === opt.code ? ' is-active' : ''}`, opt.label);
      btn.type = 'button';
      btn.setAttribute('aria-pressed', cur === opt.code ? 'true' : 'false');
      btn.addEventListener('click', () => {
        if (getLang() === opt.code) return;
        setLanguage(opt.code);
      });
      langWrap.appendChild(btn);
    }
  };

  const renderStep1 = (slide) => {
    const visual = el('div', 'slate-tour-visual is-compact');
    const row = el('div', 'tour-mini-chips');
    row.append(
      el('kbd', 'slate-kbd', hotkeys.quickCapture),
      el('span', 'tour-mini-chip', 'MRU Windows'),
      el('span', 'tour-mini-chip', 'Shift + Enter · 50/50'),
      el('span', 'tour-mini-chip', hotkeys.peekWindow),
    );
    visual.appendChild(row);

    const live = makeLiveStrip({
      done: paletteTried,
      waitingKey: 'onboarding.v3Step1Waiting',
      doneKey: 'onboarding.v3Step1Done',
      tryLabel: t('onboarding.v3Step1TryBtn', { hotkey: hotkeys.quickCapture }),
      onTry: () => {
        paletteTried = true;
        renderSlide(false);
        invokeTauri('open_quick_capture', { tab: 'commands' });
      },
    });

    slide.append(
      visual,
      el('h2', 'slate-tour-title', t('onboarding.v3Step1Title')),
      el('p', 'slate-tour-desc', t('onboarding.v3Step1Desc')),
      live,
      makeTipList(['onboarding.v3Step1Tip1', 'onboarding.v3Step1Tip2'], hotkeys),
    );
  };

  const renderStep2 = (slide) => {
    const visual = el('div', 'slate-tour-visual is-compact');
    const islandPill = el('div', 'tour-mini-island');
    const eq = el('span', 'tour-eq');
    eq.setAttribute('aria-hidden', 'true');
    eq.append(el('span'), el('span'), el('span'));
    islandPill.append(eq, el('span', '', 'Dynamic Island'), el('kbd', 'slate-kbd', hotkeys.toggleIsland));
    visual.appendChild(islandPill);

    const live = makeLiveStrip({
      done: islandTried,
      waitingKey: 'onboarding.v3Step2Waiting',
      doneKey: 'onboarding.v3Step2Done',
      tryLabel: t('onboarding.v3Step2TryBtn'),
      onTry: () => {
        invokeTauri('show_dynamic_island').then(() => {
          if (closed) return;
          islandTried = true;
          renderSlide(false);
        });
      },
    });

    slide.append(
      visual,
      el('h2', 'slate-tour-title', t('onboarding.v3Step2Title')),
      el('p', 'slate-tour-desc', t('onboarding.v3Step2Desc')),
      live,
      makeTipList(['onboarding.v3Step2Tip1', 'onboarding.v3Step2Tip2'], hotkeys),
    );
  };

  const renderStep3 = (slide) => {
    const grid = el('div', 'tour-shell-grid');
    for (const sh of SHELL_CARDS) {
      const btn = el('button', `tour-shell-card${selectedShell === sh.id ? ' is-active' : ''}`);
      btn.type = 'button';
      btn.dataset.shell = sh.id;
      btn.setAttribute('aria-pressed', selectedShell === sh.id ? 'true' : 'false');

      const preview = el('div', `surface-preview is-${sh.id}`);
      const bar = el('span', 'surface-preview-bar');
      const tile1 = el('span', 'surface-preview-tile');
      const tile2 = el('span', 'surface-preview-tile');
      preview.append(bar, tile1, tile2);

      const meta = el('div', 'tour-shell-meta');
      meta.append(
        el('div', 'tour-shell-name', t(sh.nameKey)),
        el('div', 'tour-shell-desc', t(sh.descKey)),
      );

      btn.append(preview, meta);
      btn.addEventListener('click', () => {
        selectedShell = sh.id;
        setGlobalSurfaceShell(sh.id);
        grid.querySelectorAll('.tour-shell-card').forEach((cardBtn) => {
          const active = cardBtn.dataset.shell === sh.id;
          cardBtn.classList.toggle('is-active', active);
          cardBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
      });
      grid.appendChild(btn);
    }

    slide.append(
      el('h2', 'slate-tour-title', t('onboarding.v3Step3Title')),
      el('p', 'slate-tour-desc', t('onboarding.v3Step3Desc')),
      grid,
      el('p', 'slate-tour-lang-hint', t('onboarding.v3Step3Hint')),
    );
  };

  const renderSlide = (animate = true) => {
    const doneCount = (paletteTried ? 1 : 0) + (islandTried ? 1 : 0);
    badge.textContent = t('onboarding.v3Badge');
    progressPill.textContent = t('onboarding.v3Progress', { done: doneCount });
    skipBtn.textContent = t('onboarding.skipBtn');
    stepMeta.textContent = t('onboarding.stepCounter', { current: step + 1, total: TOTAL_STEPS });
    backBtn.textContent = t('onboarding.backBtn');
    backBtn.hidden = step === 0;
    nextBtn.textContent = step === TOTAL_STEPS - 1 ? t('onboarding.startBtn') : t('onboarding.nextBtn');
    renderLangPills();

    const slide = el(
      'div',
      `slate-tour-slide${animate ? (direction === 'prev' ? ' is-enter-prev' : ' is-enter-next') : ''}`,
    );
    if (step === 0) renderStep1(slide);
    else if (step === 1) renderStep2(slide);
    else renderStep3(slide);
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

  const persistDone = () => {
    if (isReplay) return;
    invokeTauri('mark_onboarding_completed', {
      version: currentVersion ? String(currentVersion).trim() : null,
    });
  };

  const close = (shouldPersist = true) => {
    if (closed) return;
    closed = true;
    unsubscribeLang();
    window.removeEventListener('keydown', onKeyDown, true);
    for (const fn of unlisteners) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
    unlisteners.length = 0;
    if (shouldPersist) persistDone();
    overlay.classList.add('is-closing');
    window.syncWebviewModalOverlay?.();
    setTimeout(() => {
      overlay.remove();
      window.syncWebviewModalOverlay?.();
    }, 160);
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
      e.stopImmediatePropagation();
      close(true);
    } else if (e.key === 'ArrowRight' && step < TOTAL_STEPS - 1) {
      e.preventDefault();
      goNext();
    } else if (e.key === 'ArrowLeft' && step > 0) {
      e.preventDefault();
      goBack();
    }
  };

  skipBtn.addEventListener('click', () => close(true));
  backBtn.addEventListener('click', goBack);
  nextBtn.addEventListener('click', goNext);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close(true);
  });
  window.addEventListener('keydown', onKeyDown, true);

  const unsubscribeLang = onLanguageChange(() => {
    if (!closed && overlay.isConnected) renderSlide(false);
  });

  registerTauriListener('slate:quick-capture-opened', () => {
    if (closed || paletteTried) return;
    paletteTried = true;
    renderSlide(false);
  });
  registerTauriListener('slate:island-visibility', (ev) => {
    if (closed || islandTried) return;
    if (ev?.payload?.visible) {
      islandTried = true;
      renderSlide(false);
    }
  });

  document.body.appendChild(overlay);
  renderSlide(false);
  window.syncWebviewModalOverlay?.();

  invokeTauri('get_app_settings').then((cfg) => {
    if (closed || !overlay.isConnected || !cfg?.hotkeys) return;
    hotkeys = {
      quickCapture: formatHotkey(cfg.hotkeys.quickCapture, DEFAULT_HOTKEYS.quickCapture),
      toggleIsland: formatHotkey(cfg.hotkeys.toggleIsland, DEFAULT_HOTKEYS.toggleIsland),
      peekWindow: formatHotkey(cfg.hotkeys.peekWindow, DEFAULT_HOTKEYS.peekWindow),
    };
    renderSlide(false);
  });
}
