import { getLang, setLanguage, t, onLanguageChange } from './i18n.js';
import { createChromeIconSvg, createWidgetIconSvg } from './ui-icons.js';
import { getCurrentSurfaceShell, setGlobalSurfaceShell } from './surface.js';

const TOTAL_STEPS = 5;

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
  toggleMain: 'Ctrl + Alt + S',
  quickCapture: 'Alt + Space',
  quickClipboard: 'Alt + V',
  toggleIsland: 'Alt + M',
  peekWindow: 'Alt + Q',
  toggleMicMute: 'Alt + Shift + M',
  screenOcr: 'Alt + Shift + T',
};

const STEP_SPOTLIGHTS = [
  ['#dock-nav', '#btn-add-space'],
  ['#btn-quick-tools', '#btn-widgets-drawer', '.topbar-tools-pill'],
  ['#topbar-scene-group', '.topbar-tools-pill'],
  ['#music-player'],
  null,
];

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
  return text
    .replace(/^Control\+/i, 'Ctrl+')
    .replace(/\s*\+\s*/g, ' + ');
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

function makeLiveStrip({ done, waitingKey, doneKey, tryLabel, onTry, vars }) {
  const box = el('div', 'tour-live-box');
  const status = el('div', `tour-live-status${done ? ' is-done' : ''}`);
  const statusIcon = el('span', 'tour-live-status-icon');
  statusIcon.setAttribute('aria-hidden', 'true');
  if (done) {
    statusIcon.appendChild(createChromeIconSvg('check', 13));
  }
  const statusText = el('span', '', t(done ? doneKey : waitingKey, vars));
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

function isTargetVisible(node) {
  if (!node || !node.isConnected || node.hidden) return false;
  const style = window.getComputedStyle(node);
  if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
    return false;
  }
  const r = node.getBoundingClientRect();
  return r.width > 4 && r.height > 4;
}

function findSpotlightTarget(selectors) {
  if (!Array.isArray(selectors) || selectors.length === 0) return null;
  for (const sel of selectors) {
    const node = document.querySelector(sel);
    if (isTargetVisible(node)) {
      return { node, rect: node.getBoundingClientRect() };
    }
  }
  return null;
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
  let activeToolsTab = 'widgets';
  let selectedShell = getCurrentSurfaceShell();
  let guardToastTimer = null;
  let spotlightResizeObserver = null;
  let observedSpotlightNode = null;
  let spotlightSyncRaf = null;
  const initialSpaceId = document.querySelector('#dock-nav .dock-tab.is-active')?.dataset?.space || null;

  const overlay = el('div', 'slate-tour-overlay is-onboarding-overlay');
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');

  const scrimFull = el('div', 'slate-tour-scrim-full');
  scrimFull.setAttribute('aria-hidden', 'true');

  const spotlight = el('div', 'slate-tour-spotlight');
  spotlight.hidden = true;
  spotlight.setAttribute('aria-hidden', 'true');

  const blockerTop = el('div', 'slate-tour-blocker');
  const blockerBottom = el('div', 'slate-tour-blocker');
  const blockerLeft = el('div', 'slate-tour-blocker');
  const blockerRight = el('div', 'slate-tour-blocker');
  const blockers = [blockerTop, blockerBottom, blockerLeft, blockerRight];
  for (const b of blockers) {
    b.hidden = true;
    b.setAttribute('aria-hidden', 'true');
  }

  const guardToast = el('div', 'slate-tour-guard-toast');
  guardToast.setAttribute('role', 'status');
  guardToast.setAttribute('aria-live', 'polite');

  const card = el('div', 'slate-tour-card is-onboarding is-v3-onboarding');

  const head = el('div', 'slate-tour-head');
  const headLeft = el('div', 'slate-tour-head-left');
  const badge = el('span', 'slate-tour-badge');
  const stepZoneBadge = el('span', 'tour-done-badge');
  headLeft.append(badge, stepZoneBadge);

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
  overlay.append(scrimFull, spotlight, blockerTop, blockerBottom, blockerLeft, blockerRight, card, guardToast);

  const setBlockerRect = (node, left, top, width, height) => {
    const w = Math.max(0, Math.round(width));
    const h = Math.max(0, Math.round(height));
    if (w === 0 || h === 0) {
      node.hidden = true;
      return;
    }
    node.hidden = false;
    node.style.left = `${Math.round(left)}px`;
    node.style.top = `${Math.round(top)}px`;
    node.style.width = `${w}px`;
    node.style.height = `${h}px`;
  };

  const clearSpotlightObserver = () => {
    if (spotlightResizeObserver) {
      spotlightResizeObserver.disconnect();
      spotlightResizeObserver = null;
    }
    observedSpotlightNode = null;
  };

  const showGuardHint = (message, anchorEl = null) => {
    guardToast.textContent = String(message || '');
    const anchorRect = anchorEl?.getBoundingClientRect?.();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const estHalfW = Math.min(180, (vw - 24) / 2);
    const centerX = anchorRect ? anchorRect.left + anchorRect.width / 2 : vw / 2;
    const clampedLeft = Math.max(12 + estHalfW, Math.min(vw - 12 - estHalfW, centerX));
    guardToast.style.left = `${Math.round(clampedLeft)}px`;
    guardToast.style.transform = 'translateX(-50%) translateY(0) scale(1)';
    if (anchorRect && anchorRect.top > vh * 0.55) {
      guardToast.style.top = '';
      guardToast.style.bottom = `${Math.round(Math.max(16, vh - anchorRect.top + 14))}px`;
    } else if (anchorRect) {
      guardToast.style.bottom = '';
      guardToast.style.top = `${Math.round(Math.min(vh - 64, anchorRect.bottom + 14))}px`;
    } else {
      guardToast.style.top = '';
      guardToast.style.bottom = '84px';
    }
    guardToast.classList.add('is-visible');
    if (guardToastTimer !== null) clearTimeout(guardToastTimer);
    guardToastTimer = setTimeout(() => {
      guardToastTimer = null;
      guardToast.classList.remove('is-visible');
    }, 2400);
  };

  const dismissTourOpenedPopovers = () => {
    const quickMenu = document.getElementById('topbar-quick-tools-menu');
    if (quickMenu && !quickMenu.hidden) {
      document.getElementById('btn-quick-tools')?.click();
    }
    const mixerEl = document.getElementById('topbar-audio-mixer');
    if (mixerEl && (mixerEl.classList.contains('is-open') || !mixerEl.hidden)) {
      document.getElementById('btn-audio-mixer')?.click();
    }
    if (document.querySelector('.topbar-scene-menu')) {
      document.getElementById('btn-topbar-scene-more')?.click();
    }
    if (document.querySelector('.widgets-drawer.is-open')) {
      document.getElementById('btn-widgets-drawer')?.click();
    }
  };

  const ensureNonGamesSpaceForTopbarStep = () => {
    if (step !== 1 && step !== 2) return;
    const activeTab = document.querySelector('#dock-nav .dock-tab.is-active');
    if (activeTab?.dataset?.space !== 'games') return;
    const restoreTab =
      (initialSpaceId && initialSpaceId !== 'games'
        ? document.querySelector(`#dock-nav .dock-tab[data-space="${initialSpaceId}"]`)
        : null) || document.querySelector('#dock-nav .dock-tab:not([data-space="games"])');
    if (restoreTab) {
      restoreTab.click();
      if (spotlightSyncRaf !== null) cancelAnimationFrame(spotlightSyncRaf);
      spotlightSyncRaf = requestAnimationFrame(() => {
        spotlightSyncRaf = null;
        syncSpotlight();
      });
    }
  };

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

  const syncSpotlight = () => {
    if (closed) return;
    const isShellStep = step === TOTAL_STEPS - 1;
    overlay.classList.toggle('is-shell-preview', isShellStep);
    const hit = isShellStep ? null : findSpotlightTarget(STEP_SPOTLIGHTS[step]);
    if (!hit) {
      clearSpotlightObserver();
      scrimFull.hidden = false;
      spotlight.hidden = true;
      for (const b of blockers) b.hidden = true;
      overlay.classList.remove('has-spotlight');
      return;
    }

    const { node, rect } = hit;
    if (typeof ResizeObserver === 'function' && observedSpotlightNode !== node) {
      clearSpotlightObserver();
      observedSpotlightNode = node;
      spotlightResizeObserver = new ResizeObserver(() => {
        if (closed) return;
        if (spotlightSyncRaf !== null) cancelAnimationFrame(spotlightSyncRaf);
        spotlightSyncRaf = requestAnimationFrame(() => {
          spotlightSyncRaf = null;
          syncSpotlight();
        });
      });
      spotlightResizeObserver.observe(node);
    }

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pad = 6;
    const holeLeft = Math.max(0, Math.round(rect.left - pad));
    const holeTop = Math.max(0, Math.round(rect.top - pad));
    const holeRight = Math.min(vw, Math.round(rect.right + pad));
    const holeBottom = Math.min(vh, Math.round(rect.bottom + pad));
    const holeW = Math.max(0, holeRight - holeLeft);
    const holeH = Math.max(0, holeBottom - holeTop);

    scrimFull.hidden = true;
    spotlight.hidden = false;
    spotlight.style.left = `${holeLeft}px`;
    spotlight.style.top = `${holeTop}px`;
    spotlight.style.width = `${holeW}px`;
    spotlight.style.height = `${holeH}px`;
    setBlockerRect(blockerTop, 0, 0, vw, holeTop);
    setBlockerRect(blockerBottom, 0, holeBottom, vw, vh - holeBottom);
    setBlockerRect(blockerLeft, 0, holeTop, holeLeft, holeH);
    setBlockerRect(blockerRight, holeRight, holeTop, vw - holeRight, holeH);
    overlay.classList.add('has-spotlight');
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

  // Step 1: Spaces & Bottom Dock
  const renderStepSpaces = (slide) => {
    const visual = el('div', 'slate-tour-visual is-guide');
    const dockPreview = el('div', 'tour-mini-dock');
    const activePill = el('span', 'tour-mini-pill is-active', t('spaces.work'));
    const studyPill = el('span', 'tour-mini-pill', t('spaces.study'));
    const gamesPill = el('span', 'tour-mini-pill', t('spaces.games'));
    const plusPill = el('span', 'tour-mini-pill');
    plusPill.append(createChromeIconSvg('plus', 11));
    dockPreview.append(activePill, studyPill, gamesPill, plusPill);

    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('kbd', 'slate-kbd', 'Ctrl + 1..9'),
      el('span', 'tour-mini-chip', 'Drag & Drop'),
      el('kbd', 'slate-kbd', hotkeys.toggleMain),
    );
    visual.append(dockPreview, chips);

    slide.append(
      visual,
      el('h2', 'slate-tour-title', t('onboarding.guideS1Title')),
      el('p', 'slate-tour-desc', t('onboarding.guideS1Desc')),
      makeTipList(['onboarding.guideS1Tip1', 'onboarding.guideS1Tip2'], hotkeys),
    );
  };

  // Step 2: Two-tier Canvas Widgets vs Quick Tool Modals
  const renderStepWidgetsAndTools = (slide) => {
    const tabsBox = el('div', 'tour-compare-box');
    const switchRow = el('div', 'tour-compare-tabs');
    const tabDefs = [
      {
        id: 'widgets',
        tabKey: 'onboarding.guideS2TabWidgets',
        titleKey: 'onboarding.guideS2WidgetsTitle',
        descKey: 'onboarding.guideS2WidgetsDesc',
        icons: ['note', 'shelf', 'apps', 'checklist', 'pomodoro', 'webclip'],
      },
      {
        id: 'modals',
        tabKey: 'onboarding.guideS2TabModals',
        titleKey: 'onboarding.guideS2ModalsTitle',
        descKey: 'onboarding.guideS2ModalsDesc',
        icons: ['drop-studio', 'image-converter', 'pdf-tools'],
      },
    ];

    const detailCard = el('div', 'tour-compare-card');
    const renderCompareDetail = () => {
      const cur = tabDefs.find((d) => d.id === activeToolsTab) || tabDefs[0];
      switchRow.querySelectorAll('.tour-compare-tab').forEach((b) => {
        b.classList.toggle('is-active', b.dataset.tab === cur.id);
      });
      const iconStrip = el('div', 'tour-compare-icons');
      for (const ic of cur.icons) {
        const chip = el('span', 'tour-card-icon');
        chip.appendChild(createWidgetIconSvg(ic, 15));
        iconStrip.appendChild(chip);
      }
      detailCard.replaceChildren(
        iconStrip,
        el('div', 'tour-detail-title', t(cur.titleKey)),
        el('div', 'tour-detail-desc', t(cur.descKey)),
      );
    };

    for (const def of tabDefs) {
      const b = el('button', `tour-compare-tab${activeToolsTab === def.id ? ' is-active' : ''}`, t(def.tabKey));
      b.type = 'button';
      b.dataset.tab = def.id;
      b.addEventListener('click', () => {
        activeToolsTab = def.id;
        renderCompareDetail();
      });
      switchRow.appendChild(b);
    }
    renderCompareDetail();
    tabsBox.append(switchRow, detailCard);

    slide.append(
      el('h2', 'slate-tour-title', t('onboarding.guideS2Title')),
      el('p', 'slate-tour-desc', t('onboarding.guideS2Desc')),
      tabsBox,
      makeTipList(['onboarding.guideS2Tip1', 'onboarding.guideS2Tip2'], hotkeys),
    );
  };

  // Step 3: Unified Scene & Windows in Alt + Space / Alt + Q / Alt + V
  const renderStepSceneAndWindows = (slide) => {
    const visual = el('div', 'slate-tour-visual is-compact');
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-pill is-active', `▶ ${t('topbar.sceneShortLabel')}`),
      el('kbd', 'slate-kbd', hotkeys.quickCapture),
      el('span', 'tour-mini-chip', '◧ 50% · ◨ 50% · 50/50'),
      el('kbd', 'slate-kbd', hotkeys.peekWindow),
      el('kbd', 'slate-kbd', hotkeys.quickClipboard),
    );
    visual.appendChild(chips);

    const live = makeLiveStrip({
      done: paletteTried,
      waitingKey: 'onboarding.v3Step1Waiting',
      doneKey: 'onboarding.v3Step1Done',
      vars: hotkeys,
      tryLabel: t('onboarding.v3Step1TryBtn', { hotkey: hotkeys.quickCapture }),
      onTry: () => {
        paletteTried = true;
        renderSlide(false);
        invokeTauri('open_quick_capture', { tab: 'palette' });
      },
    });

    slide.append(
      visual,
      el('h2', 'slate-tour-title', t('onboarding.guideS3Title')),
      el('p', 'slate-tour-desc', t('onboarding.guideS3Desc')),
      live,
      makeTipList(['onboarding.guideS3Tip1', 'onboarding.guideS3Tip2', 'onboarding.guideS3Tip3'], hotkeys),
    );
  };

  // Step 4: Media Bar & Dynamic Island
  const renderStepIsland = (slide) => {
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
      vars: hotkeys,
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
      makeTipList(['onboarding.guideS4Tip1', 'onboarding.v3Step2Tip2'], hotkeys),
    );
  };

  // Step 5: Live Shell Picker & Finish
  const renderStepShells = (slide) => {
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
      el('p', 'slate-tour-lang-hint', t('onboarding.guideS5Hint')),
    );
  };

  const zoneKeys = [
    'onboarding.guideZoneSpaces',
    'onboarding.guideZoneWidgets',
    'onboarding.guideZoneWindows',
    'onboarding.guideZoneIsland',
    'onboarding.guideZoneShells',
  ];

  const renderSlide = (animate = true) => {
    badge.textContent = t('onboarding.badge');
    stepZoneBadge.textContent = t(zoneKeys[step] || zoneKeys[0]);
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
    if (step === 0) renderStepSpaces(slide);
    else if (step === 1) renderStepWidgetsAndTools(slide);
    else if (step === 2) renderStepSceneAndWindows(slide);
    else if (step === 3) renderStepIsland(slide);
    else renderStepShells(slide);
    body.replaceChildren(slide);

    dotsWrap.replaceChildren();
    for (let i = 0; i < TOTAL_STEPS; i += 1) {
      const dot = el('button', `slate-tour-dot${i === step ? ' is-active' : ''}`);
      dot.type = 'button';
      dot.setAttribute('aria-label', t('onboarding.stepAria', { step: i + 1 }));
      dot.addEventListener('click', () => {
        if (i === step) return;
        dismissTourOpenedPopovers();
        direction = i < step ? 'prev' : 'next';
        step = i;
        ensureNonGamesSpaceForTopbarStep();
        renderSlide(true);
      });
      dotsWrap.appendChild(dot);
    }

    syncSpotlight();
  };

  const persistDone = () => {
    if (isReplay) return;
    invokeTauri('mark_onboarding_completed', {
      version: currentVersion ? String(currentVersion).trim() : null,
    });
  };

  const onGuardClick = (e) => {
    if (closed) return;
    const target = e.target;
    if (!(target instanceof Element)) return;
    if (card.contains(target)) return;

    const addSpaceBtn = target.closest('#btn-add-space');
    if (addSpaceBtn) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      showGuardHint(t('onboarding.tourGuardAddSpace'), addSpaceBtn);
      return;
    }

    const scenePrimary = target.closest('#btn-topbar-scene-primary');
    if (scenePrimary) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      showGuardHint(t('onboarding.tourGuardScene'), scenePrimary);
      return;
    }

    const sceneMenuItem = target.closest('.topbar-scene-menu .topbar-scene-menu-item');
    if (sceneMenuItem) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      const anchor = document.getElementById('btn-topbar-scene-more') || sceneMenuItem;
      dismissTourOpenedPopovers();
      showGuardHint(t('onboarding.tourGuardScene'), anchor);
      return;
    }

    const quickToolItem = target.closest('#topbar-quick-tools-menu [data-quick-tool]');
    if (quickToolItem) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      const anchor = document.getElementById('btn-quick-tools') || quickToolItem;
      dismissTourOpenedPopovers();
      showGuardHint(t('onboarding.tourGuardTool'), anchor);
    }
  };

  const onGuardContextMenu = (e) => {
    if (closed) return;
    const target = e.target;
    if (!(target instanceof Element)) return;
    const dockTarget = target.closest('#dock-nav .dock-tab, #dock-nav');
    if (dockTarget) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      showGuardHint(t('onboarding.tourGuardAddSpace'), dockTarget);
    }
  };

  const onResize = () => syncSpotlight();

  const close = (shouldPersist = true) => {
    if (closed) return;
    closed = true;
    dismissTourOpenedPopovers();
    clearSpotlightObserver();
    if (spotlightSyncRaf !== null) {
      cancelAnimationFrame(spotlightSyncRaf);
      spotlightSyncRaf = null;
    }
    if (guardToastTimer !== null) {
      clearTimeout(guardToastTimer);
      guardToastTimer = null;
    }
    document.body.classList.remove('slate-tour-active');
    unsubscribeLang();
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('resize', onResize);
    document.removeEventListener('click', onGuardClick, true);
    document.removeEventListener('contextmenu', onGuardContextMenu, true);
    for (const fn of unlisteners) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
    unlisteners.length = 0;
    spotlight.remove();
    if (shouldPersist) persistDone();
    overlay.classList.add('is-closing');
    window.syncWebviewModalOverlay?.();
    setTimeout(() => {
      overlay.remove();
      window.syncWebviewModalOverlay?.();
    }, 170);
  };

  const goNext = () => {
    if (step < TOTAL_STEPS - 1) {
      dismissTourOpenedPopovers();
      direction = 'next';
      step += 1;
      ensureNonGamesSpaceForTopbarStep();
      renderSlide(true);
    } else {
      close(true);
    }
  };

  const goBack = () => {
    if (step > 0) {
      dismissTourOpenedPopovers();
      direction = 'prev';
      step -= 1;
      ensureNonGamesSpaceForTopbarStep();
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
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('resize', onResize);
  document.addEventListener('click', onGuardClick, true);
  document.addEventListener('contextmenu', onGuardContextMenu, true);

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

  document.body.classList.add('slate-tour-active');
  document.body.appendChild(overlay);
  renderSlide(false);
  window.syncWebviewModalOverlay?.();

  invokeTauri('get_app_settings').then((cfg) => {
    if (closed || !overlay.isConnected || !cfg?.hotkeys) return;
    hotkeys = {
      toggleMain: formatHotkey(cfg.hotkeys.toggleMain, DEFAULT_HOTKEYS.toggleMain),
      quickCapture: formatHotkey(cfg.hotkeys.quickCapture, DEFAULT_HOTKEYS.quickCapture),
      quickClipboard: formatHotkey(cfg.hotkeys.quickClipboard, DEFAULT_HOTKEYS.quickClipboard),
      toggleIsland: formatHotkey(cfg.hotkeys.toggleIsland, DEFAULT_HOTKEYS.toggleIsland),
      peekWindow: formatHotkey(cfg.hotkeys.peekWindow, DEFAULT_HOTKEYS.peekWindow),
      toggleMicMute: formatHotkey(cfg.hotkeys.toggleMicMute, DEFAULT_HOTKEYS.toggleMicMute),
      screenOcr: formatHotkey(cfg.hotkeys.screenOcr, DEFAULT_HOTKEYS.screenOcr),
    };
    renderSlide(false);
  });
}
