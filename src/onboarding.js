import { getLang, setLanguage, t, onLanguageChange } from './i18n.js';
import { evaluatePaletteQuery } from './palette-calc.js';
import { createWidgetIconSvg, createChromeIconSvg } from './ui-icons.js';

const TOTAL_STEPS = 7;
const TOTAL_CHALLENGES = 3;

const LANG_OPTIONS = [
  { code: 'en', label: 'English' },
  { code: 'uk', label: '\u0423\u043a\u0440\u0430\u0457\u043d\u0441\u044c\u043a\u0430' },
  { code: 'ru', label: '\u0420\u0443\u0441\u0441\u043a\u0438\u0439' },
];

const DEFAULT_HOTKEYS = {
  toggleMain: 'Ctrl + Alt + S',
  toggleIsland: 'Alt + M',
  quickCapture: 'Alt + Space',
  toggleMicMute: 'Alt + Shift + M',
  toggleAiPanel: 'Alt + Shift + A',
  screenOcr: 'Alt + Shift + T',
  screenPin: 'Alt + Shift + P',
  colorPicker: 'Alt + Shift + C',
};

const STEP_TARGETS = [
  '#dock-nav',
  '#btn-widgets-drawer',
  '#btn-widgets-drawer',
  '#music-player',
  '#clipboard-history-btn',
  null,
  '#btn-settings',
];

const WIDGET_IDS = ['notes', 'plan', 'web', 'pomo', 'monitor'];
const SHELL_NAMES = ['Slate Noir', 'Material You', 'Native Fluent', 'Soft Paper'];

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function makeKbd(label) {
  return el('kbd', 'slate-kbd', label);
}

function makeCheckSvg(size = 12) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.4');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const poly = document.createElementNS(ns, 'polyline');
  poly.setAttribute('points', '20 6 9 17 4 12');
  svg.appendChild(poly);
  return svg;
}

function invokeTauri(cmd, args) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (typeof invoke !== 'function') return Promise.resolve(null);
  return invoke(cmd, args).catch(() => null);
}

function formatHotkey(raw, fallback) {
  if (typeof raw === 'string' && raw.trim() === '') {
    return '\u2014';
  }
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

function appendFormattedText(container, text) {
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
  svg.setAttribute('width', '30');
  svg.setAttribute('height', '30');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const r1 = document.createElementNS(ns, 'rect');
  r1.setAttribute('x', '2.5');
  r1.setAttribute('y', '2.5');
  r1.setAttribute('width', '8.5');
  r1.setAttribute('height', '19');
  r1.setAttribute('rx', '2.5');
  r1.setAttribute('fill', 'var(--accent, #6366f1)');
  const r2 = document.createElementNS(ns, 'rect');
  r2.setAttribute('x', '13');
  r2.setAttribute('y', '2.5');
  r2.setAttribute('width', '8.5');
  r2.setAttribute('height', '8.5');
  r2.setAttribute('rx', '2.5');
  r2.setAttribute('fill', 'currentColor');
  r2.setAttribute('fill-opacity', '0.28');
  const r3 = document.createElementNS(ns, 'rect');
  r3.setAttribute('x', '13');
  r3.setAttribute('y', '13');
  r3.setAttribute('width', '8.5');
  r3.setAttribute('height', '8.5');
  r3.setAttribute('rx', '2.5');
  r3.setAttribute('fill', 'currentColor');
  r3.setAttribute('fill-opacity', '0.16');
  svg.append(r1, r2, r3);
  return svg;
}

function makeCardIcon(widgetType) {
  const wrap = el('span', 'tour-card-icon');
  wrap.appendChild(createWidgetIconSvg(widgetType, 17));
  return wrap;
}

function makeTipList(keys, hotkeys) {
  const list = el('ul', 'tour-tips-list');
  keys.forEach((key) => {
    const li = el('li', 'tour-tip-item');
    const dot = el('span', 'tour-tip-dot');
    dot.setAttribute('aria-hidden', 'true');
    const copy = el('span', 'tour-tip-copy');
    appendFormattedText(copy, t(key, hotkeys));
    li.append(dot, copy);
    list.appendChild(li);
  });
  return list;
}

function makeDoneBadge(visible) {
  const b = el('span', 'tour-done-badge');
  b.append(makeCheckSvg(11), document.createTextNode(t('onboarding.triedBadge')));
  b.hidden = !visible;
  return b;
}

export function isTourOverlayOpen() {
  return Boolean(document.querySelector('.slate-tour-overlay'));
}

export function openOnboarding({ isReplay = false, currentVersion = '' } = {}) {
  const existing = document.querySelector('.slate-tour-overlay');
  if (existing) existing.remove();
  document.querySelectorAll('.slate-tour-spotlight').forEach((n) => n.remove());

  let step = 0;
  let closed = false;
  let direction = 'next';
  let hotkeys = { ...DEFAULT_HOTKEYS };

  const completedChallenges = new Set();
  let activeWidgetTab = 'notes';
  let calcQueryValue = '';

  const spotlight = el('div', 'slate-tour-spotlight');
  spotlight.hidden = true;
  spotlight.setAttribute('aria-hidden', 'true');

  const overlay = el('div', 'slate-tour-overlay');
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');

  const card = el('div', 'slate-tour-card is-onboarding');
  const head = el('div', 'slate-tour-head');
  const headLeft = el('div', 'slate-tour-head-left');
  const badge = el('span', 'slate-tour-badge');
  const progressPill = el('span', 'tour-done-badge');
  headLeft.append(badge, progressPill);

  const skipBtn = el('button', 'slate-tour-skip');
  skipBtn.type = 'button';
  head.append(headLeft, skipBtn);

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

  const syncSpotlight = (selector) => {
    if (!selector || closed) {
      spotlight.hidden = true;
      return;
    }
    const target = document.querySelector(selector);
    if (!target || !target.isConnected || target.hidden) {
      spotlight.hidden = true;
      return;
    }
    const rect = target.getBoundingClientRect();
    if (rect.width <= 4 || rect.height <= 4) {
      spotlight.hidden = true;
      return;
    }
    const pad = 5;
    spotlight.style.left = `${Math.max(2, rect.left - pad)}px`;
    spotlight.style.top = `${Math.max(2, rect.top - pad)}px`;
    spotlight.style.width = `${rect.width + pad * 2}px`;
    spotlight.style.height = `${rect.height + pad * 2}px`;
    spotlight.hidden = false;
  };

  const syncHeaderProgress = () => {
    const count = completedChallenges.size;
    if (count > 0) {
      progressPill.hidden = false;
      progressPill.replaceChildren(
        makeCheckSvg(11),
        document.createTextNode(t('onboarding.headerProgress', { done: count, total: TOTAL_CHALLENGES })),
      );
    } else {
      progressPill.hidden = true;
    }
  };

  const markChallengeDone = (id, localBadge) => {
    completedChallenges.add(id);
    if (localBadge) {
      localBadge.replaceChildren(makeCheckSvg(11), document.createTextNode(t('onboarding.triedBadge')));
      localBadge.hidden = false;
    }
    syncHeaderProgress();
  };

  const persistDone = () => {
    if (isReplay) return;
    invokeTauri('mark_onboarding_completed', {
      version: currentVersion ? String(currentVersion).trim() : null,
    });
  };

  let unsubscribeLang = () => {};

  const onResize = () => syncSpotlight(STEP_TARGETS[step]);

  const close = (shouldPersist = true) => {
    if (closed) return;
    closed = true;
    unsubscribeLang();
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('resize', onResize);
    spotlight.remove();
    if (shouldPersist) persistDone();
    overlay.classList.add('is-closing');
    setTimeout(() => {
      overlay.remove();
      window.syncWebviewModalOverlay?.();
    }, 160);
  };

  // Step 1: Spaces & Surface Engine
  const buildStep1 = (slide) => {
    const visual = el('div', 'slate-tour-visual is-guide');
    const row = el('div', 'tour-mini-chips');
    row.append(makeSlateMark(), makeKbd(hotkeys.toggleMain), el('span', 'tour-mini-chip', currentVersion ? `v${currentVersion}` : 'v2.7.0'));
    const shells = el('div', 'tour-mini-dock');
    SHELL_NAMES.forEach((name, idx) => {
      shells.appendChild(el('span', `tour-mini-pill${idx === 0 ? ' is-active' : ''}`, name));
    });
    visual.append(row, shells);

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

    slide.append(
      visual,
      el('h2', 'slate-tour-title', t('onboarding.s1Title')),
      el('p', 'slate-tour-desc', t('onboarding.s1Desc')),
      langWrap,
      makeTipList(['onboarding.s1Tip1', 'onboarding.s1Tip2'], hotkeys),
    );
  };

  // Step 2: Windows Panel & Canvas Modules
  const buildStep2 = (slide) => {
    const box = el('div', 'tour-interactive-box');
    const switcher = el('div', 'tour-switcher-bar');
    const detail = el('div', 'tour-detail-card');

    const iconForTab = (id) => {
      if (id === 'notes') return 'note';
      if (id === 'plan') return 'habits';
      if (id === 'web') return 'webclip';
      if (id === 'pomo') return 'pomodoro';
      return 'monitor';
    };

    const renderDetail = () => {
      const id = activeWidgetTab;
      switcher.querySelectorAll('.tour-interactive-chip').forEach((btn) => {
        btn.classList.toggle('is-active', btn.dataset.widget === id);
      });
      const copy = el('div', 'tour-detail-copy');
      copy.append(
        el('div', 'tour-detail-title', t(`onboarding.w_${id}_title`)),
        el('div', 'tour-detail-desc', t(`onboarding.w_${id}_desc`)),
      );
      const tags = el('div', 'tour-detail-tags');
      tags.append(
        el('span', 'tour-mini-chip', t(`onboarding.w_${id}_tag1`)),
        el('span', 'tour-mini-chip', t(`onboarding.w_${id}_tag2`)),
      );
      copy.appendChild(tags);
      detail.replaceChildren(makeCardIcon(iconForTab(id)), copy);
    };

    WIDGET_IDS.forEach((id) => {
      const btn = el(
        'button',
        `tour-interactive-chip${id === activeWidgetTab ? ' is-active' : ''}`,
        t(`onboarding.w_${id}_chip`),
      );
      btn.type = 'button';
      btn.dataset.widget = id;
      btn.addEventListener('click', () => {
        activeWidgetTab = id;
        renderDetail();
      });
      switcher.appendChild(btn);
    });

    renderDetail();
    box.append(switcher, detail);

    slide.append(
      el('h2', 'slate-tour-title', t('onboarding.s2Title')),
      el('p', 'slate-tour-desc', t('onboarding.s2Desc')),
      box,
      makeTipList(['onboarding.s2Tip1', 'onboarding.s2Tip2'], hotkeys),
    );
  };

  // Step 3: Offline Toolkit & Module Bridges (Drop Studio, Image Studio, PDF Tools)
  const buildStep3 = (slide) => {
    const grid = el('div', 'tour-v22-grid');
    const tools = [
      { icon: 'drop-studio', key: 'drop' },
      { icon: 'image-converter', key: 'img' },
      { icon: 'pdf-tools', key: 'pdf' },
    ];
    tools.forEach(({ icon, key }) => {
      const tile = el('div', 'tour-v22-card');
      const headRow = el('div', 'tour-v22-head');
      headRow.append(makeCardIcon(icon), el('div', 'tour-detail-title', t(`onboarding.s3_${key}_title`)));
      tile.append(headRow, el('div', 'tour-detail-desc', t(`onboarding.s3_${key}_desc`)));
      grid.appendChild(tile);
    });

    slide.append(
      el('h2', 'slate-tour-title', t('onboarding.s3Title')),
      el('p', 'slate-tour-desc', t('onboarding.s3Desc')),
      grid,
      makeTipList(['onboarding.s3Tip1', 'onboarding.s3Tip2'], hotkeys),
    );
  };

  // Step 4: Dynamic & Static Island, Mic & Keep Awake
  const buildStep4 = (slide) => {
    const box = el('div', 'tour-interactive-box');
    const boxHead = el('div', 'tour-interactive-head');
    const doneBadge = makeDoneBadge(completedChallenges.has('island'));
    boxHead.append(el('span', 'tour-interactive-label', t('onboarding.s4LabLabel')), doneBadge);

    const stage = el('div', 'tour-action-row');
    const capsule = el('div', 'tour-mini-island');
    const eq = el('div', 'tour-eq');
    eq.append(el('span'), el('span'), el('span'));
    capsule.append(eq, el('span', '', hotkeys.toggleIsland));

    const testBtn = el('button', 'slate-btn slate-btn-sm slate-btn-primary', t('onboarding.tryIslandBtn'));
    testBtn.type = 'button';
    testBtn.addEventListener('click', () => {
      markChallengeDone('island', doneBadge);
      invokeTauri('push_test_island_notification', { longMode: true });
    });
    stage.append(capsule, testBtn);
    box.append(boxHead, stage);

    const dndNote = el('div', 'tour-tip-box');
    appendFormattedText(dndNote, t('onboarding.s4DndHint'));

    slide.append(
      el('h2', 'slate-tour-title', t('onboarding.s4Title')),
      el('p', 'slate-tour-desc', t('onboarding.s4Desc')),
      box,
      makeTipList(['onboarding.s4Tip1', 'onboarding.s4Tip2'], hotkeys),
      dndNote,
    );
  };

  // Step 5: Command Palette (Alt + Space) & QR Bridge
  const buildStep5 = (slide) => {
    const box = el('div', 'tour-interactive-box');
    const boxHead = el('div', 'tour-interactive-head');
    const doneBadge = makeDoneBadge(completedChallenges.has('palette'));
    boxHead.append(el('span', 'tour-interactive-label', t('onboarding.s5LabLabel')), doneBadge);

    const calcRow = el('div', 'tour-calc-row');
    const calcInput = el('input', 'tour-calc-input');
    calcInput.type = 'text';
    calcInput.value = calcQueryValue;
    calcInput.placeholder = t('onboarding.calcPlaceholder');
    calcInput.autocomplete = 'off';
    calcInput.spellcheck = false;

    const calcResult = el('span', 'tour-calc-result is-empty', t('onboarding.calcEmptyResult'));

    const updateCalcPreview = (countAsDone) => {
      const raw = calcInput.value;
      calcQueryValue = raw;
      const evaluated = evaluatePaletteQuery(raw, getLang());
      if (evaluated?.displayValue) {
        calcResult.classList.remove('is-empty');
        calcResult.textContent = `= ${evaluated.displayValue}`;
        if (countAsDone) markChallengeDone('palette', doneBadge);
      } else {
        calcResult.classList.add('is-empty');
        calcResult.textContent = t('onboarding.calcEmptyResult');
      }
    };

    calcInput.addEventListener('input', () => updateCalcPreview(true));
    calcRow.append(calcInput, calcResult);

    const examples = el('div', 'tour-switcher-bar');
    ['onboarding.calcEx1', 'onboarding.calcEx2', 'onboarding.calcEx3'].forEach((exKey) => {
      const expr = t(exKey);
      const chip = el('button', 'tour-interactive-chip', expr);
      chip.type = 'button';
      chip.addEventListener('click', () => {
        calcInput.value = expr;
        updateCalcPreview(true);
      });
      examples.appendChild(chip);
    });

    const actions = el('div', 'tour-action-row');
    const openBtn = el('button', 'slate-btn slate-btn-sm slate-btn-primary', t('onboarding.tryOpenPaletteBtn', hotkeys));
    openBtn.type = 'button';
    openBtn.addEventListener('click', () => {
      markChallengeDone('palette', doneBadge);
      invokeTauri('open_quick_capture', { tab: 'palette' });
    });
    actions.appendChild(openBtn);

    updateCalcPreview(false);
    box.append(boxHead, calcRow, examples, actions);

    slide.append(
      el('h2', 'slate-tour-title', t('onboarding.s5Title')),
      el('p', 'slate-tour-desc', t('onboarding.s5Desc')),
      box,
      makeTipList(['onboarding.s5Tip1', 'onboarding.s5Tip2'], hotkeys),
    );
  };

  // Step 6: Screen Utilities & Quick OCR
  const buildStep6 = (slide) => {
    const box = el('div', 'tour-interactive-box');
    const boxHead = el('div', 'tour-interactive-head');
    const doneBadge = makeDoneBadge(completedChallenges.has('ocr'));
    boxHead.append(el('span', 'tour-interactive-label', t('onboarding.s6LabLabel')), doneBadge);

    const sample = el('div', 'tour-ocr-sample', t('onboarding.ocrSampleText'));
    const actions = el('div', 'tour-action-row');
    const ocrBtn = el('button', 'slate-btn slate-btn-sm slate-btn-primary', t('onboarding.tryOcrBtn', hotkeys));
    ocrBtn.type = 'button';
    ocrBtn.addEventListener('click', () => {
      markChallengeDone('ocr', doneBadge);
      invokeTauri('start_screen_ocr');
    });
    actions.appendChild(ocrBtn);
    box.append(boxHead, sample, actions);

    slide.append(
      el('h2', 'slate-tour-title', t('onboarding.s6Title')),
      el('p', 'slate-tour-desc', t('onboarding.s6Desc')),
      box,
      makeTipList(['onboarding.s6Tip1', 'onboarding.s6Tip2', 'onboarding.s6Tip3'], hotkeys),
    );
  };

  // Step 7: Routines, AI Panel, Backup & Hotkey Cheat Sheet
  const buildStep7 = (slide) => {
    const visual = el('div', 'slate-tour-visual is-guide');
    const row = el('div', 'tour-mini-chips');
    row.append(makeSlateMark());
    if (completedChallenges.size > 0) {
      const donePill = el('span', 'tour-done-badge');
      donePill.append(
        makeCheckSvg(11),
        document.createTextNode(
          t('onboarding.challengesDone', { done: completedChallenges.size, total: TOTAL_CHALLENGES }),
        ),
      );
      row.append(donePill);
    } else {
      row.append(el('span', 'tour-mini-chip', t('onboarding.readyBadge')));
    }
    visual.appendChild(row);

    const grid = el('div', 'tour-cheatsheet-grid');
    const entries = [
      ['onboarding.csToggleMain', hotkeys.toggleMain],
      ['onboarding.csQuickCapture', hotkeys.quickCapture],
      ['onboarding.csScreenOcr', hotkeys.screenOcr],
      ['onboarding.csScreenPin', hotkeys.screenPin],
      ['onboarding.csColorPicker', hotkeys.colorPicker],
      ['onboarding.csToggleIsland', hotkeys.toggleIsland],
      ['onboarding.csMicMute', hotkeys.toggleMicMute],
      ['onboarding.csAiPanel', hotkeys.toggleAiPanel],
    ];
    entries.forEach(([labelKey, combo]) => {
      const cell = el('div', 'tour-cheatsheet-cell');
      cell.append(el('span', 'tour-cheatsheet-label', t(labelKey)), makeKbd(combo));
      grid.appendChild(cell);
    });

    slide.append(
      visual,
      el('h2', 'slate-tour-title', t('onboarding.s7Title')),
      el('p', 'slate-tour-desc', t('onboarding.s7Desc')),
      grid,
      makeTipList(['onboarding.s7Tip1', 'onboarding.s7Tip2'], hotkeys),
    );
  };

  const renderSlide = (animate = true) => {
    badge.textContent = t('onboarding.badge');
    skipBtn.textContent = t('onboarding.skipBtn');
    backBtn.textContent = t('onboarding.backBtn');
    backBtn.hidden = step === 0;
    nextBtn.textContent = step === TOTAL_STEPS - 1 ? t('onboarding.startBtn') : t('onboarding.nextBtn');
    stepMeta.textContent = t('onboarding.stepCounter', { current: step + 1, total: TOTAL_STEPS });
    syncHeaderProgress();

    const slide = el(
      'div',
      `slate-tour-slide${animate ? (direction === 'prev' ? ' is-enter-prev' : ' is-enter-next') : ''}`,
    );

    if (step === 0) buildStep1(slide);
    else if (step === 1) buildStep2(slide);
    else if (step === 2) buildStep3(slide);
    else if (step === 3) buildStep4(slide);
    else if (step === 4) buildStep5(slide);
    else if (step === 5) buildStep6(slide);
    else buildStep7(slide);

    body.replaceChildren(slide);
    body.scrollTop = 0;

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

    syncSpotlight(STEP_TARGETS[step]);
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
      return;
    }
    const target = e.target;
    const isEditable =
      target?.tagName === 'INPUT' ||
      target?.tagName === 'TEXTAREA' ||
      Boolean(target?.isContentEditable);
    if (isEditable) return;

    if (e.key === 'ArrowRight') {
      e.preventDefault();
      goNext();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      goBack();
    } else if (e.key === 'Enter' && target?.tagName !== 'BUTTON') {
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
  window.addEventListener('resize', onResize);
  unsubscribeLang = onLanguageChange(() => {
    if (!closed && overlay.isConnected) renderSlide(false);
  });

  document.body.appendChild(spotlight);
  document.body.appendChild(overlay);
  renderSlide(false);
  window.syncWebviewModalOverlay?.();

  invokeTauri('get_app_settings').then((cfg) => {
    if (closed || !overlay.isConnected || !cfg?.hotkeys) return;
    hotkeys = {
      toggleMain: formatHotkey(cfg.hotkeys.toggleMain, DEFAULT_HOTKEYS.toggleMain),
      toggleIsland: formatHotkey(cfg.hotkeys.toggleIsland, DEFAULT_HOTKEYS.toggleIsland),
      quickCapture: formatHotkey(cfg.hotkeys.quickCapture, DEFAULT_HOTKEYS.quickCapture),
      toggleMicMute: formatHotkey(cfg.hotkeys.toggleMicMute, DEFAULT_HOTKEYS.toggleMicMute),
      toggleAiPanel: formatHotkey(cfg.hotkeys.toggleAiPanel, DEFAULT_HOTKEYS.toggleAiPanel),
      screenOcr: formatHotkey(cfg.hotkeys.screenOcr, DEFAULT_HOTKEYS.screenOcr),
      screenPin: formatHotkey(cfg.hotkeys.screenPin, DEFAULT_HOTKEYS.screenPin),
      colorPicker: formatHotkey(cfg.hotkeys.colorPicker, DEFAULT_HOTKEYS.colorPicker),
    };
    renderSlide(false);
  });

  return createChromeIconSvg;
}
