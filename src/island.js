import {
  initI18n,
  t,
  applyTranslations,
  onLanguageChange,
  localizeAudioDeviceName,
  getBaseSpaceName,
} from './i18n.js';
import { initSurface } from './surface.js';
import {
  playIslandSound,
  classifyIslandToastCategory,
  invalidateCustomSoundCache,
} from './island-sounds.js';
import { initDiagnosticsLogger } from './diagnostics-logger.js';

initDiagnosticsLogger({ windowLabel: 'dynamic_island' });

const AUTO_HIDE_MS = 3500;
const HIDE_ANIM_MS = 185;
const ACCORDION_MS = 280;
const RECENT_AUDIBLE_MS = 15000;
const ISLAND_WIDTH = 452;
const BASE_ISLAND_HEIGHT = 104;
const NOTIF_MAX_HEIGHT = 350;
const HEIGHT_BUFFER_PX = 4;
const LAST_WORKSPACE_KEY = 'slate_last_workspace';
const SPACE_THEMES_KEY = 'slate_space_themes';
const DEFAULT_ACCENT = '#6366f1';

function hexToRgbTuple(hex) {
  const clean = hex.slice(1);
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `${r}, ${g}, ${b}`;
}

function syncAccentFromStorage(overrideHex = null) {
  let accent = DEFAULT_ACCENT;
  if (typeof overrideHex === 'string' && /^#[0-9a-f]{6}$/i.test(overrideHex.trim())) {
    accent = overrideHex.trim();
  } else {
    try {
      const spaceId = localStorage.getItem(LAST_WORKSPACE_KEY);
      const raw = localStorage.getItem(SPACE_THEMES_KEY);
      if (spaceId && raw) {
        const parsed = JSON.parse(raw);
        const candidate = parsed?.[spaceId]?.accent;
        if (typeof candidate === 'string' && /^#[0-9a-f]{6}$/i.test(candidate)) {
          accent = candidate;
        }
      }
    } catch {
      // keep default accent
    }
  }
  const rgb = hexToRgbTuple(accent);
  const rootStyle = document.documentElement.style;
  rootStyle.setProperty('--accent', accent);
  rootStyle.setProperty('--accent-rgb', rgb);
  rootStyle.setProperty('--accent-soft', `rgba(${rgb}, 0.22)`);
  rootStyle.setProperty('--accent-glow', `rgba(${rgb}, 0.45)`);
}

document.addEventListener('DOMContentLoaded', async () => {
  const capsule = document.getElementById('island-capsule');
  const stageEl = capsule?.parentElement || document.querySelector('.island-stage');
  const mainEl = document.getElementById('island-main');
  const dotEl = document.getElementById('island-dot');
  const titleEl = document.getElementById('island-title');
  const artistEl = document.getElementById('island-artist');
  const prevBtn = document.getElementById('island-prev');
  const playBtn = document.getElementById('island-play');
  const nextBtn = document.getElementById('island-next');
  const closeBtn = document.getElementById('island-close');
  const muteBtn = document.getElementById('island-mute');
  const volSlider = document.getElementById('island-vol');
  const volTargetBtn = document.getElementById('island-vol-target');
  const volTargetTextEl = document.getElementById('island-vol-target-text');
  const deviceBtn = document.getElementById('island-device-btn');
  const deviceLabelEl = document.getElementById('island-device-label');
  const micBtn = document.getElementById('island-mic-btn');
  const awakeDotEl = document.getElementById('island-awake-dot');
  const awakeBtn = document.getElementById('island-awake-btn');
  const awakeRemEl = document.getElementById('island-awake-rem');
  const awakeWrapEl = document.getElementById('island-awake-wrap');
  const awakePanelEl = document.getElementById('island-awake-panel');
  const awakeChipBtns = Array.from(document.querySelectorAll('.island-awake-chip'));
  const mixerWrapEl = document.getElementById('island-mixer-wrap');
  const mixerPanelEl = document.getElementById('island-mixer-panel');
  const mixerAutoBtn = document.getElementById('island-mixer-auto');
  const mixerListEl = document.getElementById('island-mixer-list');
  const mixerQuietToggleBtn = document.getElementById('island-mixer-quiet-toggle');
  const hiddenSectionEl = document.getElementById('island-hidden-section');
  const hiddenToggleBtn = document.getElementById('island-hidden-toggle');
  const hiddenLabelEl = document.getElementById('island-hidden-label');
  const hiddenListEl = document.getElementById('island-hidden-list');
  const devicesWrapEl = document.getElementById('island-devices-wrap');
  const devicesPanelEl = document.getElementById('island-devices-panel');
  const devicesListEl = document.getElementById('island-devices-list');
  const toastViewEl = document.getElementById('island-toast-view');
  const toastIconEl = document.getElementById('island-toast-icon');
  const toastBadgeEl = document.getElementById('island-toast-badge');
  const toastCloseBtn = document.getElementById('island-toast-close');
  const toastTitleEl = document.getElementById('island-toast-title');
  const toastSubtitleEl = document.getElementById('island-toast-subtitle');
  const toastActionsEl = document.getElementById('island-toast-actions');
  const toastProgressEl = document.getElementById('island-toast-progress');
  const sysViewEl = document.getElementById('island-sys-view');
  const sysIconEl = document.getElementById('island-sys-icon');
  const sysSourceEl = document.getElementById('island-sys-source');
  const sysMediaBadgeEl = document.getElementById('island-sys-media-badge');
  const sysQueueBadgeEl = document.getElementById('island-sys-queue-badge');
  const sysSkipBtn = document.getElementById('island-sys-skip');
  const sysBlockBtn = document.getElementById('island-sys-block');
  const sysCloseBtn = document.getElementById('island-sys-close');
  const sysTitleEl = document.getElementById('island-sys-title');
  const sysBodyWrapEl = document.getElementById('island-sys-body-wrap');
  const sysBodyEl = document.getElementById('island-sys-body');
  const sysMediaWrapEl = document.getElementById('island-sys-media-wrap');
  const sysMediaImgEl = document.getElementById('island-sys-media-img');
  const sysVideoPlayEl = document.getElementById('island-sys-video-play');
  const sysProgressEl = document.getElementById('island-sys-progress');

  let hideTimer = null;
  let hidingAnimTimer = null;
  let pendingRustHideGen = null;
  let windowShrinkTimer = null;
  let followUpRefreshTimer = null;
  let unfreezeTimer = null;
  let revealRafId = null;
  let revealRafId2 = null;
  let revealCheckRafId = null;
  let accordionRafId = null;
  let toastRafId = null;
  let toastHeightRafId = null;
  let capsuleResizeRafId = null;
  let powerWarningTickTimer = null;
  let currentWindowHeight = BASE_ISLAND_HEIGHT;

  let activeLayer = 'none'; // 'none' | 'media' | 'toast' | 'sys-notif'
  const notificationQueue = [];
  const sysNotifQueue = [];
  let activeSysNotif = null;
  let sysNotifExpanded = false;
  let suppressedChat = null;
  let lastForegroundInfo = null;
  let suppressGraceTimer = null;
  let activeToast = null;
  let toastDurationMs = 4500;
  let toastRemainingMs = 4500;
  let toastLastTick = 0;
  let toastClosing = false;
  let returnToMediaAfterToast = false;

  let islandSleeping = true;
  let wakeSessionSeq = 0;
  let isVisible = false;
  let isHiding = false;
  let isPointerInside = false;
  let isDraggingVol = false;
  let isDraggingMaster = false;
  let draggingMixerProc = null;
  let isMixerOpen = false;
  let isDevicesOpen = false;
  let isAwakeOpen = false;
  let showAllQuiet = false;
  let showHiddenApps = false;
  let frozenMixerOrder = null;
  let inFlight = false;
  let lastTrackSig = null;
  const activeThrottles = [];

  let targetMode = 'auto'; // 'auto' | 'pinned' | 'system'
  let pinnedProcess = null;
  let lastMediaState = null;
  let lastMediaSessions = [];
  let lastMixerState = null;
  let hiddenAudioApps = [];
  let hiddenAudioAppsSet = new Set();
  let cachedDevices = [];
  let lastMicStatus = { available: true, muted: false, deviceName: null };
  let lastKeepAwakeState = { active: false, mode: 'off', expiresAtMs: null };

  const PAUSE_GRACE_MS = 1800;
  const UNFREEZE_DELAY_MS = 320;
  const recentAudibleAt = new Map();
  const islandSilencedApps = new Set();
  const userPausedApps = new Map();
  const rowCache = new Map();

  const normalizeAudioKey = (raw) => {
    const trimmed = String(raw || '').trim().replace(/^["']+|["']+$/g, '');
    if (!trimmed) return '';
    const base = trimmed.split(/[\\/]/).pop() || trimmed;
    return base.trim().toLowerCase().replace(/\.exe$/i, '').trim();
  };
  const isAudioAppHidden = (sessionOrApp, hiddenSet = hiddenAudioAppsSet) => {
    if (!sessionOrApp || !hiddenSet || hiddenSet.size === 0) return false;
    if (typeof sessionOrApp === 'string') {
      const k = normalizeAudioKey(sessionOrApp);
      return Boolean(k && hiddenSet.has(k));
    }
    const candidates = [
      sessionOrApp.processName,
      sessionOrApp.process_name,
      sessionOrApp.appKey,
      sessionOrApp.app_key,
      sessionOrApp.displayName,
      sessionOrApp.name,
      sessionOrApp.id,
    ];
    for (const c of candidates) {
      const k = normalizeAudioKey(c);
      if (k && hiddenSet.has(k)) return true;
    }
    return false;
  };
  const isHiddenAudioApp = (sessionOrApp) => isAudioAppHidden(sessionOrApp, hiddenAudioAppsSet);
  const stemAudioKey = (name) => normalizeAudioKey(name);
  const formatHiddenAppLabel = (key) => normalizeAudioKey(key) || String(key || '').trim();

  const createEyeOffSvg = () => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const p1 = document.createElementNS(ns, 'path');
    p1.setAttribute('d', 'M10.7 5.1A10.6 10.6 0 0 1 12 5c6.5 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.3');
    const p2 = document.createElementNS(ns, 'path');
    p2.setAttribute('d', 'M6.6 6.6A17.7 17.7 0 0 0 2 12s3.5 7 10 7a10.4 10.4 0 0 0 5.4-1.6');
    const p3 = document.createElementNS(ns, 'path');
    p3.setAttribute('d', 'M9.9 9.9a3 3 0 0 0 4.2 4.2');
    const ln = document.createElementNS(ns, 'line');
    ln.setAttribute('x1', '2');
    ln.setAttribute('y1', '2');
    ln.setAttribute('x2', '22');
    ln.setAttribute('y2', '22');
    svg.append(p1, p2, p3, ln);
    return svg;
  };

  const clearUnfreezeTimer = () => {
    if (unfreezeTimer !== null) {
      clearTimeout(unfreezeTimer);
      unfreezeTimer = null;
    }
  };

  const scheduleUnfreeze = () => {
    clearUnfreezeTimer();
    unfreezeTimer = setTimeout(() => {
      unfreezeTimer = null;
      if (!isMixerOpen && !isPointerInside && !isDraggingSlider()) {
        frozenMixerOrder = null;
      }
    }, UNFREEZE_DELAY_MS);
  };

  const findGsmtcForSession = (session) => {
    if (!session) return null;
    if (session.hasMediaSession && session.mediaSessionId) {
      const exact = lastMediaSessions.find((m) => m.sessionId === session.mediaSessionId);
      if (exact) return exact;
      return {
        sessionId: session.mediaSessionId,
        appKey: session.processName,
        isPlaying: Boolean(session.mediaIsPlaying),
        playbackStatus: session.mediaIsPlaying ? 'playing' : 'paused',
        title: session.mediaTitle || '',
        artist: session.mediaArtist || '',
      };
    }
    const targetStem = stemAudioKey(session.processName);
    if (!targetStem) return null;
    return lastMediaSessions.find((m) => {
      if (isAudioAppHidden(m)) return false;
      return stemAudioKey(m.appKey) === targetStem || normalizeAudioKey(m.appKey) === normalizeAudioKey(session.processName);
    }) || null;
  };

  const markPausedToggle = (procName, wasPlaying) => {
    if (!procName) return;
    if (wasPlaying) {
      userPausedApps.set(procName, Date.now());
      recentAudibleAt.set(procName, Date.now());
    } else {
      userPausedApps.delete(procName);
    }
  };

  const invoke = (cmd, args = {}) => {
    const fn = window.__TAURI__?.core?.invoke;
    return typeof fn === 'function' ? fn(cmd, args) : Promise.resolve(null);
  };

  const createTrailingThrottle = (fn, delayMs = 45) => {
    let timer = null;
    let latestArgs = null;
    const run = () => {
      timer = null;
      if (latestArgs) {
        const args = latestArgs;
        latestArgs = null;
        fn(...args);
      }
    };
    const handle = {
      schedule(...args) {
        latestArgs = args;
        if (timer === null) {
          fn(...args);
          latestArgs = null;
          timer = setTimeout(run, delayMs);
        }
      },
      flush(...args) {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        latestArgs = null;
        fn(...args);
      },
      cancel() {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        latestArgs = null;
      },
    };
    activeThrottles.push(handle);
    return handle;
  };

  const isDraggingSlider = () => Boolean(isDraggingVol || isDraggingMaster || draggingMixerProc);

  const shouldPauseAutoHide = () =>
    Boolean(isPointerInside || isDraggingSlider() || isMixerOpen || isDevicesOpen);

  const clearAutoHideTimer = () => {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  };

  const clearRafs = () => {
    if (revealRafId !== null) {
      cancelAnimationFrame(revealRafId);
      revealRafId = null;
    }
    if (revealRafId2 !== null) {
      cancelAnimationFrame(revealRafId2);
      revealRafId2 = null;
    }
    if (revealCheckRafId !== null) {
      cancelAnimationFrame(revealCheckRafId);
      revealCheckRafId = null;
    }
    if (accordionRafId !== null) {
      cancelAnimationFrame(accordionRafId);
      accordionRafId = null;
    }
    if (toastRafId !== null) {
      cancelAnimationFrame(toastRafId);
      toastRafId = null;
    }
    if (toastHeightRafId !== null) {
      cancelAnimationFrame(toastHeightRafId);
      toastHeightRafId = null;
    }
    if (capsuleResizeRafId !== null) {
      cancelAnimationFrame(capsuleResizeRafId);
      capsuleResizeRafId = null;
    }
  };

  // Commit the initial hidden transform across two rAFs so WebView2 never skips the enter transition.
  const scheduleCapsuleReveal = (cb) => {
    if (revealRafId !== null) cancelAnimationFrame(revealRafId);
    if (revealRafId2 !== null) {
      cancelAnimationFrame(revealRafId2);
      revealRafId2 = null;
    }
    void capsule.offsetHeight;
    revealRafId = requestAnimationFrame(() => {
      revealRafId = null;
      revealRafId2 = requestAnimationFrame(() => {
        revealRafId2 = null;
        cb();
      });
    });
  };

  const clearTimers = () => {
    clearAutoHideTimer();
    if (hidingAnimTimer !== null) {
      clearTimeout(hidingAnimTimer);
      hidingAnimTimer = null;
    }
    if (windowShrinkTimer !== null) {
      clearTimeout(windowShrinkTimer);
      windowShrinkTimer = null;
    }
    if (followUpRefreshTimer !== null) {
      clearTimeout(followUpRefreshTimer);
      followUpRefreshTimer = null;
    }
    clearRafs();
    for (const t of activeThrottles) {
      t.cancel();
    }
  };

  const scheduleFollowUpRefresh = (delayMs) => {
    if (islandSleeping || !isVisible) return;
    if (followUpRefreshTimer !== null) {
      clearTimeout(followUpRefreshTimer);
      followUpRefreshTimer = null;
    }
    followUpRefreshTimer = setTimeout(() => {
      followUpRefreshTimer = null;
      refreshMedia();
    }, delayMs);
  };

  const shortenDeviceLabel = (name) => {
    const clean = localizeAudioDeviceName(String(name || '').trim());
    if (!clean) return t('audio.speakers');
    const base = clean.split('(')[0].trim() || clean;
    return base.length > 18 ? `${base.slice(0, 18)}…` : base;
  };

  const measureCompactHeight = () => {
    const mainH = mainEl ? Math.max(mainEl.offsetHeight, mainEl.scrollHeight) : 0;
    if (mainH > 20) {
      return Math.max(72, Math.ceil(mainH + 26) + HEIGHT_BUFFER_PX);
    }
    const capH = capsule ? capsule.offsetHeight : 0;
    return capH > 20
      ? Math.max(72, Math.ceil(capH) + HEIGHT_BUFFER_PX)
      : BASE_ISLAND_HEIGHT + HEIGHT_BUFFER_PX;
  };

  const ensureCapsuleHeightFits = (maxCap = 460) => {
    if (!capsule || islandSleeping || !isVisible) return;
    const needed = Math.max(72, Math.min(maxCap, Math.ceil(capsule.offsetHeight) + HEIGHT_BUFFER_PX));
    if (needed > currentWindowHeight) {
      currentWindowHeight = needed;
      invoke('set_dynamic_island_height', { width: ISLAND_WIDTH, height: needed }).catch(() => {});
    }
  };

  const updateAccordionLayout = () => {
    if (islandSleeping || !isVisible) return;
    if (windowShrinkTimer !== null) {
      clearTimeout(windowShrinkTimer);
      windowShrinkTimer = null;
    }

    const compactH = measureCompactHeight();
    const activePanel = isMixerOpen
      ? mixerPanelEl
      : isDevicesOpen
        ? devicesPanelEl
        : isAwakeOpen
          ? awakePanelEl
          : null;
    const panelH = activePanel ? Math.max(activePanel.offsetHeight, activePanel.scrollHeight) : 0;
    const targetHeight = activePanel
      ? Math.min(460, Math.ceil(compactH + panelH + 12))
      : compactH;

    const applyClasses = () => {
      accordionRafId = null;
      if (islandSleeping || !isVisible) return;
      mixerWrapEl?.classList.toggle('is-open', isMixerOpen);
      devicesWrapEl?.classList.toggle('is-open', isDevicesOpen);
      awakeWrapEl?.classList.toggle('is-open', isAwakeOpen);
      volTargetBtn?.classList.toggle('is-expanded', isMixerOpen);
      deviceBtn?.classList.toggle('is-expanded', isDevicesOpen);
      awakeBtn?.classList.toggle('is-expanded', isAwakeOpen);
    };

    if (targetHeight >= currentWindowHeight) {
      currentWindowHeight = targetHeight;
      invoke('set_dynamic_island_height', { width: ISLAND_WIDTH, height: targetHeight }).catch(() => {});
      if (accordionRafId !== null) cancelAnimationFrame(accordionRafId);
      accordionRafId = requestAnimationFrame(applyClasses);
    } else {
      applyClasses();
      const delay = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : ACCORDION_MS + 12;
      windowShrinkTimer = setTimeout(() => {
        windowShrinkTimer = null;
        if (islandSleeping || !isVisible || isMixerOpen || isDevicesOpen || isAwakeOpen) return;
        const freshCompactH = measureCompactHeight();
        currentWindowHeight = freshCompactH;
        invoke('set_dynamic_island_height', { width: ISLAND_WIDTH, height: freshCompactH }).catch(() => {});
      }, delay);
    }
  };

  const measureCapsuleWindowHeight = (maxCap = NOTIF_MAX_HEIGHT, minCap = 72) => {
    if (!capsule) return BASE_ISLAND_HEIGHT + HEIGHT_BUFFER_PX;
    const rectH = Math.max(
      capsule.getBoundingClientRect().height || 0,
      capsule.offsetHeight || 0,
    );
    let stagePad = 3;
    if (stageEl) {
      const cs = getComputedStyle(stageEl);
      stagePad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    }
    if (rectH > 20) {
      return Math.max(minCap, Math.min(maxCap, Math.ceil(rectH + stagePad) + HEIGHT_BUFFER_PX));
    }
    return BASE_ISLAND_HEIGHT + HEIGHT_BUFFER_PX;
  };

  const measureToastHeight = () => {
    const capWindowH = measureCapsuleWindowHeight(NOTIF_MAX_HEIGHT, 72);
    const toastH = toastViewEl ? Math.max(toastViewEl.offsetHeight, toastViewEl.scrollHeight) : 0;
    if (toastH > 20) {
      return Math.max(
        capWindowH,
        Math.min(NOTIF_MAX_HEIGHT, Math.ceil(toastH + 29) + HEIGHT_BUFFER_PX),
      );
    }
    return capWindowH;
  };

  if (typeof ResizeObserver === 'function' && capsule) {
    const capsuleResizeObserver = new ResizeObserver(() => {
      if (
        islandSleeping
        || !isVisible
        || isHiding
        || toastClosing
        || activeLayer === 'none'
        || capsule.classList.contains('is-measuring')
      ) {
        return;
      }
      if (capsuleResizeRafId !== null) return;
      capsuleResizeRafId = requestAnimationFrame(() => {
        capsuleResizeRafId = null;
        if (
          islandSleeping
          || !isVisible
          || isHiding
          || toastClosing
          || activeLayer === 'none'
          || capsule.classList.contains('is-measuring')
        ) {
          return;
        }
        if (activeLayer === 'sys-notif') {
          updateSysScrollFade();
          const nextH = measureCapsuleWindowHeight(NOTIF_MAX_HEIGHT, 78);
          if (
            Math.abs(nextH - currentWindowHeight) >= 2
            && (nextH > currentWindowHeight || windowShrinkTimer === null)
          ) {
            currentWindowHeight = nextH;
            invoke('set_island_notification_mode', {
              active: true,
              expanded: sysNotifExpanded,
              height: nextH,
            }).catch(() => {});
          }
        } else if (activeLayer === 'toast') {
          const nextH = measureToastHeight();
          if (Math.abs(nextH - currentWindowHeight) >= 2) {
            currentWindowHeight = nextH;
            invoke('set_dynamic_island_height', { width: ISLAND_WIDTH, height: nextH }).catch(() => {});
          }
        } else if (activeLayer === 'media') {
          const nextH = measureCapsuleWindowHeight(460, 72);
          if (
            nextH - currentWindowHeight >= 2
            || (windowShrinkTimer === null
              && accordionRafId === null
              && !isMixerOpen
              && !isDevicesOpen
              && !isAwakeOpen
              && Math.abs(nextH - currentWindowHeight) >= 2)
          ) {
            currentWindowHeight = nextH;
            invoke('set_dynamic_island_height', { width: ISLAND_WIDTH, height: nextH }).catch(() => {});
          }
        }
      });
    });
    capsuleResizeObserver.observe(capsule);
  }

  const setLayerDom = (layer) => {
    activeLayer = layer;
    const isMedia = layer === 'media';
    const isToast = layer === 'toast';
    const isSys = layer === 'sys-notif';
    if (mainEl) mainEl.hidden = !isMedia;
    if (mixerWrapEl) mixerWrapEl.hidden = !isMedia;
    if (devicesWrapEl) devicesWrapEl.hidden = !isMedia;
    if (toastViewEl) toastViewEl.hidden = !isToast;
    if (sysViewEl) sysViewEl.hidden = !isSys;
    if (!isSys) {
      capsule.classList.remove('is-sys-notif', 'notif-compact', 'notif-expanded');
    }
    if (!isToast) {
      capsule.classList.remove(
        'toast-urgency-calm',
        'toast-urgency-warn',
        'toast-urgency-critical',
        'island-toast-mic-muted',
        'island-toast-mic-unmuted',
        'island-toast-ocr-ok',
        'island-toast-ocr-empty',
        'island-toast-pomodoro',
        'island-toast-deadline-reminder',
        'island-toast-deadline-expired',
      );
    }
  };

  const makeMicToastSvg = (muted) => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const nodes = muted
      ? [
          ['line', { x1: '2', x2: '22', y1: '2', y2: '22' }],
          ['path', { d: 'M18.89 13.23A7.12 7.12 0 0 0 19 12v-2' }],
          ['path', { d: 'M5 10v2a7 7 0 0 0 12 5' }],
          ['path', { d: 'M15 9.34V5a3 3 0 0 0-5.68-1.33' }],
          ['path', { d: 'M9 9v3a3 3 0 0 0 5.12 2.12' }],
          ['line', { x1: '12', x2: '12', y1: '19', y2: '22' }],
        ]
      : [
          ['path', { d: 'M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z' }],
          ['path', { d: 'M19 10v2a7 7 0 0 1-14 0v-2' }],
          ['line', { x1: '12', x2: '12', y1: '19', y2: '22' }],
        ];
    for (const [tag, attrs] of nodes) {
      const node = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      svg.appendChild(node);
    }
    return svg;
  };

  const makePomodoroToastSvg = (isFocusDone) => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '15');
    svg.setAttribute('height', '15');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const nodes = isFocusDone
      ? [
          ['circle', { cx: '12', cy: '13', r: '8' }],
          ['path', { d: 'M12 9v4l2.5 2' }],
          ['path', { d: 'M9 2h6' }],
        ]
      : [
          ['path', { d: 'M17 8h1a4 4 0 1 1 0 8h-1' }],
          ['path', { d: 'M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z' }],
          ['line', { x1: '6', x2: '6', y1: '2', y2: '4' }],
          ['line', { x1: '10', x2: '10', y1: '2', y2: '4' }],
          ['line', { x1: '14', x2: '14', y1: '2', y2: '4' }],
        ];
    for (const [tag, attrs] of nodes) {
      const node = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      svg.appendChild(node);
    }
    return svg;
  };

  const makeDeadlineToastSvg = (isExpired) => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '15');
    svg.setAttribute('height', '15');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const nodes = isExpired
      ? [
          ['circle', { cx: '12', cy: '12', r: '9' }],
          ['line', { x1: '12', x2: '12', y1: '8', y2: '12' }],
          ['line', { x1: '12', x2: '12.01', y1: '16', y2: '16' }],
        ]
      : [
          ['circle', { cx: '12', cy: '12', r: '9' }],
          ['polyline', { points: '12 7 12 12 15.5 14' }],
        ];
    for (const [tag, attrs] of nodes) {
      const node = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      svg.appendChild(node);
    }
    return svg;
  };

  const applyMicStatus = (status) => {
    if (!status || typeof status !== 'object') return;
    lastMicStatus = {
      available: Boolean(status.available),
      muted: Boolean(status.muted),
      deviceName: typeof status.deviceName === 'string' && status.deviceName.trim()
        ? status.deviceName.trim()
        : null,
    };
    if (!micBtn) return;
    micBtn.disabled = !lastMicStatus.available;
    micBtn.classList.toggle('is-muted', lastMicStatus.available && lastMicStatus.muted);
    let label = t('mic.unavailableTooltip');
    if (lastMicStatus.available) {
      const base = lastMicStatus.muted ? t('mic.unmuteTooltip') : t('mic.muteTooltip');
      label = lastMicStatus.deviceName
        ? `${base} · ${localizeAudioDeviceName(lastMicStatus.deviceName)}`
        : base;
    }
    micBtn.title = label;
    micBtn.setAttribute('aria-label', label);
  };

  const refreshMicStatus = () => {
    invoke('get_mic_mute_status')
      .then((status) => applyMicStatus(status))
      .catch(() => {});
  };

  const resolveLastSpaceName = () => {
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
  };

  const stopPowerWarningTick = () => {
    if (powerWarningTickTimer !== null) {
      clearInterval(powerWarningTickTimer);
      powerWarningTickTimer = null;
    }
  };

  const stopToastTimer = () => {
    if (toastRafId !== null) {
      cancelAnimationFrame(toastRafId);
      toastRafId = null;
    }
    stopPowerWarningTick();
  };

  const syncToastWindowHeight = () => {
    if (toastHeightRafId !== null) cancelAnimationFrame(toastHeightRafId);
    toastHeightRafId = requestAnimationFrame(() => {
      toastHeightRafId = null;
      if (activeLayer !== 'toast' || islandSleeping || !isVisible) return;
      const nextH = measureToastHeight();
      if (nextH !== currentWindowHeight) {
        currentWindowHeight = nextH;
        invoke('set_dynamic_island_height', { width: ISLAND_WIDTH, height: nextH }).catch(() => {});
      }
    });
  };

  const resolveToastActionLabel = (action, kind) => {
    if (action?.id === 'power_snooze_15') return t('power.snooze15');
    if (action?.id === 'power_cancel') return t('power.cancel');
    if (action?.id === 'ocr_to_note') return t('ocr.actionToNote');
    if (action?.id === 'ocr_to_ai') return t('ocr.actionToAi');
    if (action?.id === 'ocr_open_url') return t('ocr.actionOpenUrl');
    if (action?.label && String(action.label).trim()) return String(action.label).trim();
    if (action?.id === 'accept_greeting') return t('toast.openSlate');
    if (action?.id === 'open_main') return t('toast.openSlate');
    if (action?.id === 'dismiss') {
      return kind === 'greeting' ? t('toast.later') : t('toast.gotIt');
    }
    return String(action?.id || t('common.ok'));
  };

  const resolvePowerActionText = (actionCode) => {
    switch (actionCode) {
      case 'sleep':
        return t('power.actionSleep');
      case 'restart':
        return t('power.actionRestart');
      case 'hibernate':
        return t('power.actionHibernate');
      default:
        return t('power.actionShutdown');
    }
  };

  const formatMmSs = (totalSecs) => {
    const s = Math.max(0, Math.floor(totalSecs));
    const mm = Math.floor(s / 60);
    const ss = s % 60;
    return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  };

  const formatKeepAwakeRemaining = (st) => {
    if (!st?.active) return '';
    if (!st.expiresAtMs) return t('keepAwake.indefinite');
    const diffMs = Math.max(0, Number(st.expiresAtMs) - Date.now());
    const mins = Math.ceil(diffMs / 60000);
    if (mins <= 1) return t('keepAwake.lessThanMin');
    if (mins < 60) return t('keepAwake.minsShort', { m: mins });
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m === 0 ? t('keepAwake.hoursExact', { h }) : t('keepAwake.hoursShort', { h, m });
  };

  const applyKeepAwakeState = (st) => {
    if (st && typeof st === 'object') {
      lastKeepAwakeState = {
        active: Boolean(st.active),
        mode: String(st.mode || (st.active ? 'indefinite' : 'off')),
        expiresAtMs: typeof st.expiresAtMs === 'number' ? st.expiresAtMs : null,
      };
    }
    const active = Boolean(lastKeepAwakeState.active);
    const rem = active ? formatKeepAwakeRemaining(lastKeepAwakeState) : '';
    const tip = active
      ? t('keepAwake.activeTooltip', { remaining: rem })
      : t('keepAwake.inactiveTooltip');

    if (awakeDotEl) {
      awakeDotEl.hidden = !active;
      awakeDotEl.title = tip;
    }
    if (awakeBtn) {
      awakeBtn.classList.toggle('is-active', active);
      awakeBtn.title = tip;
      awakeBtn.setAttribute('aria-label', tip);
    }
    if (awakeRemEl) {
      awakeRemEl.hidden = !active;
      awakeRemEl.textContent = rem;
    }
    awakeChipBtns.forEach((chip) => {
      const m = chip.dataset.awakeMode || 'off';
      chip.classList.toggle('is-active', (!active && m === 'off') || (active && m === lastKeepAwakeState.mode));
    });
  };

  const refreshKeepAwake = async () => {
    try {
      const st = await invoke('keep_awake_get');
      applyKeepAwakeState(st);
    } catch {
      // ignore
    }
  };

  const renderActiveToastText = (item) => {
    if (!item || !toastViewEl) return;
    const urgency =
      item.urgency === 'critical' || item.urgency === 'warn' ? item.urgency : 'calm';
    capsule.classList.remove(
      'toast-urgency-calm',
      'toast-urgency-warn',
      'toast-urgency-critical',
      'island-toast-mic-muted',
      'island-toast-mic-unmuted',
      'island-toast-ocr-ok',
      'island-toast-ocr-empty',
      'island-toast-keep-awake',
      'island-toast-pomodoro',
      'island-toast-deadline-reminder',
      'island-toast-deadline-expired',
    );
    capsule.classList.add(`toast-urgency-${urgency}`);

    const kind = item.kind || 'info';
    const isMicToast = kind === 'mic_muted' || kind === 'mic_unmuted';
    const isOcrToast = kind === 'ocr_ok' || kind === 'ocr_empty' || kind === 'ocr_note_saved';
    const isKeepAwakeToast = kind === 'keep_awake_done';
    const isDiagMarkerToast = kind === 'diag_marker';
    const isBugReportSentToast = kind === 'bug_report_sent';
    const isPomodoroToast =
      kind === 'pomodoro_focus' ||
      kind === 'pomodoro_short' ||
      kind === 'pomodoro_long' ||
      kind === 'pomodoro';
    const isDeadlineReminder = kind === 'deadline_reminder';
    const isDeadlineExpired = kind === 'deadline_expired';
    const isScreenPinCopied = kind === 'screen_pin_copied';
    const isPickerColorCopied = kind === 'picker_color_copied';
    const isPickerRulerCopied = kind === 'picker_ruler_copied';
    const isDropReceived = kind === 'drop_received';
    const isInteractive = Boolean(item.interactive || (Array.isArray(item.actions) && item.actions.length > 0));

    let badge = t('toast.infoBadge');
    let icon = '✦';
    let title = String(item.title || '');
    let subtitle = String(item.subtitle || '');

    if (isMicToast) {
      const muted = kind === 'mic_muted';
      capsule.classList.add(muted ? 'island-toast-mic-muted' : 'island-toast-mic-unmuted');
      badge = '';
      title = muted ? t('mic.mutedTitle') : t('mic.unmutedTitle');
      subtitle = subtitle ? localizeAudioDeviceName(subtitle) : '';
    } else if (isOcrToast) {
      const ok = kind === 'ocr_ok' || kind === 'ocr_note_saved';
      capsule.classList.add(ok ? 'island-toast-ocr-ok' : 'island-toast-ocr-empty');
      if (item.id === 'translate-result') {
        badge = String(item.title || '').trim() || t('translator.toastBadge');
        title = ok
          ? t('translator.toastCopied')
          : String(item.subtitle || '').trim() || t('ocr.toastEmpty');
        if (!ok) subtitle = '';
      } else {
        badge = 'OCR';
        title =
          kind === 'ocr_note_saved'
            ? t('ocr.toastSavedToNote')
            : ok
              ? t('ocr.toastCopied')
              : t('ocr.toastEmpty');
      }
    } else if (isKeepAwakeToast) {
      capsule.classList.add('island-toast-keep-awake');
      badge = t('keepAwake.toastBadge');
      icon = '☕';
      title = t('keepAwake.finishedToast');
      subtitle = '';
    } else if (isDiagMarkerToast) {
      badge = t('diagnostics.toastBadge');
      title = t('diagnostics.toastMarkedTitle');
      subtitle = t('diagnostics.toastMarkedSub');
    } else if (isBugReportSentToast) {
      badge = t('bugReport.toastBadge');
      title = t('bugReport.toastSentTitle');
      subtitle = t('bugReport.toastSentSub');
    } else if (isPomodoroToast) {
      capsule.classList.add('island-toast-pomodoro');
      badge = 'POMODORO';
    } else if (isDeadlineReminder) {
      capsule.classList.add('island-toast-deadline-reminder');
      badge = t('deadlines.islandBadgeReminder');
    } else if (isDeadlineExpired) {
      capsule.classList.add('island-toast-deadline-expired');
      badge = t('deadlines.islandBadgeExpired');
    } else if (kind === 'greeting') {
      badge = 'SLATE';
      icon = '✦';
      title = t('toast.greetingTitle');
      subtitle = t('toast.lastSpace', { name: resolveLastSpaceName() });
    } else if (kind === 'deadline') {
      badge = t('toast.deadlineBadge');
      icon = urgency === 'critical' ? '🔥' : urgency === 'warn' ? '⏰' : '⏳';
      title = title || t('toast.deadlineDefaultTitle');
      subtitle = subtitle || t('toast.deadlineDefaultSubtitle');
    } else if (kind === 'power_warning') {
      const actionCode = String(item.title || '').replace(/^power:/, '').trim() || 'shutdown';
      const [remPart, targetPart] = String(item.subtitle || '').split(':');
      const fallbackRem = Math.max(0, Number(remPart) || 0);
      const targetEpochMs = Number(targetPart) || Date.now() + fallbackRem * 1000;
      const actionLabel = resolvePowerActionText(actionCode);

      badge = t('power.islandBadge');
      icon = '⏻';
      title = t('power.warningTitle');
      const updatePowerSub = () => {
        const leftSecs = Math.max(0, Math.ceil((targetEpochMs - Date.now()) / 1000));
        const sub = t('power.warningSubtitle', { action: actionLabel, time: formatMmSs(leftSecs) });
        if (toastSubtitleEl) {
          toastSubtitleEl.textContent = sub;
          toastSubtitleEl.hidden = false;
        }
      };
      subtitle = t('power.warningSubtitle', {
        action: actionLabel,
        time: formatMmSs(Math.max(0, Math.ceil((targetEpochMs - Date.now()) / 1000))),
      });
      stopPowerWarningTick();
      powerWarningTickTimer = setInterval(() => {
        if (activeLayer !== 'toast' || activeToast !== item || toastClosing || islandSleeping) {
          stopPowerWarningTick();
          return;
        }
        updatePowerSub();
      }, 1000);
    } else if (kind === 'power_info') {
      badge = t('power.islandBadge');
      icon = '✓';
      title = String(item.title || '').startsWith('snoozed')
        ? t('power.snoozedToast')
        : t('power.cancelledToast');
      subtitle = '';
    } else if (isScreenPinCopied) {
      badge = t('screenTools.toastPinBadge');
      icon = '✓';
      title = t('screenTools.toastPinCopied');
      subtitle = '';
    } else if (isPickerColorCopied) {
      badge = t('screenTools.toastPickerBadge');
      title = t('screenTools.toastColorCopied');
      subtitle = String(item.subtitle || '');
    } else if (isPickerRulerCopied) {
      badge = t('screenTools.toastRulerBadge');
      icon = '\u2316';
      title = t('screenTools.toastRulerCopied');
      subtitle = String(item.subtitle || '');
    } else if (isDropReceived) {
      badge = 'Slate Drop';
      icon = '\u21e9';
    } else {
      icon = urgency === 'critical' ? '!' : urgency === 'warn' ? '⏰' : '✦';
    }

    if (toastIconEl) {
      if (isMicToast) {
        toastIconEl.replaceChildren(makeMicToastSvg(kind === 'mic_muted'));
      } else if (isOcrToast) {
        toastIconEl.textContent = kind === 'ocr_ok' || kind === 'ocr_note_saved' ? '✓' : '○';
      } else if (isDiagMarkerToast || isBugReportSentToast) {
        toastIconEl.textContent = '✓';
      } else if (isPomodoroToast) {
        toastIconEl.replaceChildren(makePomodoroToastSvg(kind === 'pomodoro_focus'));
      } else if (isDeadlineReminder || isDeadlineExpired) {
        toastIconEl.replaceChildren(makeDeadlineToastSvg(isDeadlineExpired));
      } else if (isPickerColorCopied) {
        const rawColor = String(item.accentColor || item.accent_color || '').trim();
        const swatch = document.createElement('span');
        swatch.className = 'island-toast-color-swatch';
        swatch.style.background = /^#[0-9A-Fa-f]{6}$/.test(rawColor) ? rawColor : '#60a5fa';
        toastIconEl.replaceChildren(swatch);
      } else {
        toastIconEl.textContent = icon;
      }
    }
    if (toastBadgeEl) toastBadgeEl.textContent = badge;
    if (toastCloseBtn) {
      toastCloseBtn.hidden = !isInteractive;
      toastCloseBtn.title = t('toast.hideTitle');
    }
    if (toastTitleEl) toastTitleEl.textContent = title;
    if (toastSubtitleEl) {
      toastSubtitleEl.textContent = subtitle;
      toastSubtitleEl.hidden = !subtitle;
    }

    if (toastActionsEl) {
      toastActionsEl.replaceChildren();
      const rawActions = Array.isArray(item.actions) ? [...item.actions] : [];
      const detectedUrl = item.detectedUrl || item.detected_url || '';
      if (
        kind === 'ocr_ok' &&
        detectedUrl &&
        !rawActions.some((a) => a?.id === 'ocr_open_url')
      ) {
        rawActions.push({ id: 'ocr_open_url', label: t('ocr.actionOpenUrl'), primary: false });
      }
      if (isInteractive && rawActions.length > 0) {
        toastActionsEl.hidden = false;
        rawActions.forEach((act) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `island-toast-btn${act.primary ? ' is-primary' : ''}`;
          if (act.id === 'ocr_to_note') {
            const ns = 'http://www.w3.org/2000/svg';
            const svg = document.createElementNS(ns, 'svg');
            svg.setAttribute('width', '12');
            svg.setAttribute('height', '12');
            svg.setAttribute('viewBox', '0 0 24 24');
            svg.setAttribute('fill', 'none');
            svg.setAttribute('stroke', 'currentColor');
            svg.setAttribute('stroke-width', '1.9');
            svg.setAttribute('stroke-linecap', 'round');
            svg.setAttribute('stroke-linejoin', 'round');
            svg.setAttribute('aria-hidden', 'true');
            svg.innerHTML = '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/>';
            const lbl = document.createElement('span');
            lbl.textContent = resolveToastActionLabel(act, kind);
            btn.append(svg, lbl);
          } else {
            btn.textContent = resolveToastActionLabel(act, kind);
          }
          btn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            handleToastAction(act.id, item);
          });
          toastActionsEl.appendChild(btn);
        });
      } else {
        toastActionsEl.hidden = true;
      }
    }
  };

  const tickToast = (now) => {
    if (activeLayer !== 'toast' || !activeToast || toastClosing) return;
    if (!toastLastTick) toastLastTick = now;
    const dt = now - toastLastTick;
    toastLastTick = now;

    if (!(activeToast.interactive && isPointerInside)) {
      toastRemainingMs = Math.max(0, toastRemainingMs - dt);
      const ratio = toastDurationMs > 0 ? toastRemainingMs / toastDurationMs : 0;
      if (toastProgressEl) {
        toastProgressEl.style.transform = `scaleX(${ratio.toFixed(4)})`;
      }
      if (toastRemainingMs <= 0) {
        completeCurrentToast({ restoreFocus: true });
        return;
      }
    }

    toastRafId = requestAnimationFrame(tickToast);
  };

  const showToastItem = (item) => {
    clearAutoHideTimer();
    stopToastTimer();
    if (hidingAnimTimer !== null) {
      clearTimeout(hidingAnimTimer);
      hidingAnimTimer = null;
    }
    pendingRustHideGen = null;
    if (windowShrinkTimer !== null) {
      clearTimeout(windowShrinkTimer);
      windowShrinkTimer = null;
    }

    activeToast = item;
    toastClosing = false;
    islandSleeping = false;
    isVisible = true;
    isHiding = false;
    isMixerOpen = false;
    isDevicesOpen = false;
    isAwakeOpen = false;
    isPointerInside = false;

    // Measure with transitions disabled so final wrapped text height is accurate immediately.
    capsule.classList.add('is-measuring');
    mixerWrapEl?.classList.remove('is-open');
    devicesWrapEl?.classList.remove('is-open');
    awakeWrapEl?.classList.remove('is-open');
    volTargetBtn?.classList.remove('is-expanded');
    deviceBtn?.classList.remove('is-expanded');
    awakeBtn?.classList.remove('is-expanded');
    capsule.classList.remove('island-hiding');

    setLayerDom('toast');
    renderActiveToastText(item);
    if (!item._soundPlayed) {
      item._soundPlayed = true;
      if (item.sound !== 'none') {
        playIslandSound(classifyIslandToastCategory(item, false));
      }
    }

    const isInteractive = Boolean(
      item.interactive || (Array.isArray(item.actions) && item.actions.length > 0),
    );
    invoke('set_island_input_mode', { interactive: isInteractive }).catch(() => {});

    const rawDur = Number(item.durationMs) || 4500;
    toastDurationMs = Math.max(1500, rawDur);
    toastRemainingMs =
      typeof item._remainingMs === 'number'
        ? Math.min(toastDurationMs, Math.max(3500, item._remainingMs))
        : toastDurationMs;
    toastLastTick = 0;
    if (toastProgressEl) {
      const ratio = toastDurationMs > 0 ? toastRemainingMs / toastDurationMs : 1;
      toastProgressEl.style.transform = `scaleX(${ratio.toFixed(4)})`;
    }

    void capsule.offsetWidth;
    void capsule.offsetHeight;
    const initH = measureToastHeight();
    capsule.classList.remove('is-measuring', 'island-visible', 'is-visible');
    document.body.classList.remove('slate-sleeping');
    currentWindowHeight = initH;
    invoke('set_dynamic_island_height', { width: ISLAND_WIDTH, height: initH }).catch(() => {});

    scheduleCapsuleReveal(() => {
      if (activeLayer === 'toast' && !toastClosing && !isHiding) {
        capsule.classList.add('island-visible');
        syncToastWindowHeight();
        stopToastTimer();
        toastRafId = requestAnimationFrame(tickToast);
      }
    });
  };

  const makeSysFallbackIconSvg = (sourceKey) => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const key = String(sourceKey || '').toLowerCase();
    if (key.includes('telegram') || key.includes('discord')) {
      svg.innerHTML = '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>';
    } else if (key.includes('opera') || key.includes('chrome') || key.includes('edge') || key.includes('firefox')) {
      svg.innerHTML = '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18"/><path d="M12 3a14 14 0 0 0 0 18"/>';
    } else {
      svg.innerHTML = '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>';
    }
    return svg;
  };

  const formatSysMediaBadge = (mediaKind) => {
    switch (mediaKind) {
      case 'video': return `▶ ${t('island.mediaVideo')}`;
      case 'photo': return `🖼 ${t('island.mediaPhoto')}`;
      case 'audio': return `🎤 ${t('island.mediaAudio')}`;
      case 'file': return `📎 ${t('island.mediaFile')}`;
      default: return '';
    }
  };

  const normalizeNotifAppKey = (item) =>
    String(item?.sourceKey || item?.source || '').trim().toLowerCase();

  const normalizeNotifTitle = (item) => String(item?.title || '').trim();

  const normalizeNotifSenderKey = (item) => {
    const appKey = normalizeNotifAppKey(item);
    const title = normalizeNotifTitle(item).toLowerCase();
    if (!appKey || !title) return '';
    return `${appKey}::${title}`;
  };

  const SUPPRESS_GRACE_MS = 2500;

  const APP_PROCESS_ALIASES = {
    telegram: ['telegram', 'ayugram', 'kotatogram', 'unigram'],
    discord: ['discord', 'discordptb', 'discordcanary', 'vesktop', 'legcord'],
    whatsapp: ['whatsapp', 'whatsapp.root'],
    opera: ['opera', 'opera_gx', 'operagx'],
    chrome: ['chrome', 'google chrome', 'googlechrome'],
    msedge: ['msedge', 'edge', 'microsoft edge', 'microsoftedge'],
    firefox: ['firefox', 'mozilla firefox'],
    brave: ['brave', 'brave browser'],
    vivaldi: ['vivaldi'],
    yandex: ['browser', 'yandex'],
    slack: ['slack'],
    teams: ['ms-teams', 'msteams', 'teams', 'microsoft teams'],
    skype: ['skype'],
    viber: ['viber'],
    signal: ['signal'],
    steam: ['steam', 'steamwebhelper'],
  };

  const GENERIC_APP_WORDS = new Set([
    'desktop', 'app', 'windows', 'microsoft', 'client', 'browser', 'messenger',
    'beta', 'canary', 'ptb', 'web', 'edition', 'helper', 'update', 'launcher', 'store',
  ]);

  const normalizeProcessBase = (raw) =>
    String(raw || '').trim().toLowerCase().replace(/\.exe$/i, '');

  const extractAppMatchTokens = (target) => {
    const rawParts = [target?.appKey, target?.sourceKey, target?.source, target?.appName]
      .map((v) => String(v || '').trim().toLowerCase().replace(/\.exe$/i, ''))
      .filter(Boolean);
    const tokens = new Set();
    for (const part of rawParts) {
      tokens.add(part);
      for (const word of part.split(/[\s._\-/\\:]+/)) {
        if (word.length >= 3 && !GENERIC_APP_WORDS.has(word)) {
          tokens.add(word);
        }
      }
    }
    for (const aliases of Object.values(APP_PROCESS_ALIASES)) {
      const hit = aliases.some((a) =>
        tokens.has(a)
        || (a.length >= 4 && !GENERIC_APP_WORDS.has(a) && rawParts.some((p) => p.includes(a))),
      );
      if (hit) {
        for (const a of aliases) tokens.add(a);
      }
    }
    return tokens;
  };

  const matchesApp = (fgInfo, target) => {
    const procBase = normalizeProcessBase(fgInfo?.processName);
    if (!procBase || procBase === 'slate') return false;
    const tokens = extractAppMatchTokens(target);
    if (tokens.size === 0) return false;
    if (tokens.has(procBase)) return true;
    for (const tok of tokens) {
      if (tok.length >= 4 && procBase.length >= 4) {
        if (tok.startsWith(procBase) || procBase.startsWith(tok)) return true;
      }
    }
    return false;
  };

  const normalizeWindowTitleForChat = (raw) =>
    String(raw || '').toLowerCase().replace(/\s+/g, ' ').trim();

  const extractChatNameCandidates = (rawTitle) => {
    const full = normalizeWindowTitleForChat(rawTitle);
    if (!full) return [];
    const out = new Set();
    if (full.length >= 2) out.add(full);
    const stripped = full.replace(/^[@#]+/, '').trim();
    if (stripped.length >= 2) out.add(stripped);
    return Array.from(out);
  };

  const isChatInForeground = (fgInfo, notif) => {
    if (!fgInfo || !notif) return false;
    if (!matchesApp(fgInfo, notif)) return false;
    const winTitle = normalizeWindowTitleForChat(fgInfo.windowTitle);
    if (!winTitle) return false;
    const candidates = extractChatNameCandidates(notif.title);
    if (candidates.length === 0) return false;
    const isWordChar = (ch) => Boolean(ch && /[\p{L}\p{N}_]/u.test(ch));
    for (const name of candidates) {
      if (name.length < 2) continue;
      let start = 0;
      while (start <= winTitle.length - name.length) {
        const idx = winTitle.indexOf(name, start);
        if (idx < 0) break;
        const before = idx > 0 ? winTitle[idx - 1] : '';
        const after = idx + name.length < winTitle.length ? winTitle[idx + name.length] : '';
        if (!isWordChar(before) && !isWordChar(after)) return true;
        start = idx + 1;
      }
    }
    return false;
  };

  const isTestNotification = (item) =>
    String(item?.id || '').startsWith('test-');

  const purgeQueueByNotifKeys = (senderKey, appKey) => {
    let removed = false;
    for (let i = sysNotifQueue.length - 1; i >= 0; i -= 1) {
      const candidate = sysNotifQueue[i];
      const matched = senderKey
        ? normalizeNotifSenderKey(candidate) === senderKey
        : Boolean(appKey) && normalizeNotifAppKey(candidate) === appKey;
      if (matched) {
        sysNotifQueue.splice(i, 1);
        removed = true;
      }
    }
    return removed;
  };

  const isSuppressedByClick = (item) => {
    if (!suppressedChat || !item || isTestNotification(item)) return false;
    if (!suppressedChat.appFocusedOnce && Date.now() - suppressedChat.startedAt >= SUPPRESS_GRACE_MS) {
      suppressedChat = null;
      return false;
    }
    return suppressedChat.senderKey
      ? normalizeNotifSenderKey(item) === suppressedChat.senderKey
      : Boolean(suppressedChat.appKey) && normalizeNotifAppKey(item) === suppressedChat.appKey;
  };

  const clearSuppressGraceTimer = () => {
    if (suppressGraceTimer !== null) {
      clearTimeout(suppressGraceTimer);
      suppressGraceTimer = null;
    }
  };

  const armSuppressGraceTimer = () => {
    clearSuppressGraceTimer();
    suppressGraceTimer = setTimeout(() => {
      suppressGraceTimer = null;
      if (suppressedChat && !suppressedChat.appFocusedOnce) {
        suppressedChat = null;
      }
    }, SUPPRESS_GRACE_MS);
  };

  const handleForegroundWindowSnapshot = (fgInfo) => {
    if (!fgInfo || typeof fgInfo !== 'object') return;
    lastForegroundInfo = fgInfo;
    if (suppressedChat) {
      if (matchesApp(fgInfo, suppressedChat)) {
        suppressedChat.appFocusedOnce = true;
        clearSuppressGraceTimer();
      } else if (
        suppressedChat.appFocusedOnce
        || Date.now() - suppressedChat.startedAt >= SUPPRESS_GRACE_MS
      ) {
        suppressedChat = null;
        clearSuppressGraceTimer();
      }
    }

    let queueChanged = false;
    for (let i = sysNotifQueue.length - 1; i >= 0; i -= 1) {
      const queued = sysNotifQueue[i];
      if (isTestNotification(queued)) continue;
      if (isChatInForeground(fgInfo, queued) || isSuppressedByClick(queued)) {
        sysNotifQueue.splice(i, 1);
        queueChanged = true;
      }
    }

    if (
      activeLayer === 'sys-notif'
      && activeSysNotif
      && !toastClosing
      && !isTestNotification(activeSysNotif)
      && (isChatInForeground(fgInfo, activeSysNotif) || isSuppressedByClick(activeSysNotif))
    ) {
      const activeSenderKey = normalizeNotifSenderKey(activeSysNotif);
      const activeAppKey = normalizeNotifAppKey(activeSysNotif);
      purgeQueueByNotifKeys(activeSenderKey, activeAppKey);
      updateSysQueueBadge();
      completeSystemNotification({ restoreFocus: false });
      return;
    }

    if (queueChanged) {
      updateSysQueueBadge();
    }
  };

  const handleSystemNotificationsRemoved = (payload) => {
    if (!payload || typeof payload !== 'object') return;
    const removedIds = new Set(Array.isArray(payload.ids) ? payload.ids.map(String) : []);
    const removedSysIds = new Set(
      Array.isArray(payload.systemIds)
        ? payload.systemIds.map((n) => Number(n)).filter((n) => Number.isFinite(n))
        : [],
    );
    const clearAll = Boolean(payload.clearAll);
    const isRemovedMatch = (item) => {
      if (!item || isTestNotification(item)) return false;
      if (clearAll) return true;
      if (item.id && removedIds.has(String(item.id))) return true;
      if (item.systemId != null && removedSysIds.has(Number(item.systemId))) return true;
      return false;
    };

    let queueChanged = false;
    for (let i = sysNotifQueue.length - 1; i >= 0; i -= 1) {
      if (isRemovedMatch(sysNotifQueue[i])) {
        sysNotifQueue.splice(i, 1);
        queueChanged = true;
      }
    }
    if (queueChanged) updateSysQueueBadge();

    if (
      activeLayer === 'sys-notif'
      && activeSysNotif
      && !toastClosing
      && isRemovedMatch(activeSysNotif)
    ) {
      completeSystemNotification({ restoreFocus: false });
      return;
    }
  };

  const computeSysBatchSkipInfo = (current, queue) => {
    if (!current || !Array.isArray(queue) || queue.length === 0) return null;
    const appKey = normalizeNotifAppKey(current);
    if (!appKey) return null;
    const senderKey = normalizeNotifSenderKey(current);
    let sameSenderCount = 0;
    let sameAppCount = 0;
    for (const item of queue) {
      if (senderKey && normalizeNotifSenderKey(item) === senderKey) {
        sameSenderCount += 1;
      }
      if (normalizeNotifAppKey(item) === appKey) {
        sameAppCount += 1;
      }
    }
    if (sameSenderCount > 0) {
      return {
        mode: 'sender',
        key: senderKey,
        count: 1 + sameSenderCount,
        label: normalizeNotifTitle(current) || String(current.source || 'Windows'),
      };
    }
    if (sameAppCount > 0) {
      return {
        mode: 'app',
        key: appKey,
        count: 1 + sameAppCount,
        label: String(current.source || current.sourceKey || 'Windows').trim(),
      };
    }
    return null;
  };

  const updateSysSkipButton = () => {
    if (!sysSkipBtn) return;
    const info = computeSysBatchSkipInfo(activeSysNotif, sysNotifQueue);
    if (!info) {
      sysSkipBtn.hidden = true;
      sysSkipBtn.removeAttribute('title');
      return;
    }
    const tip =
      info.mode === 'sender'
        ? t('island.skipSenderTooltip', { name: info.label, count: info.count })
        : t('island.skipAppTooltip', { app: info.label, count: info.count });
    sysSkipBtn.hidden = false;
    sysSkipBtn.title = tip;
    sysSkipBtn.setAttribute('aria-label', tip);
  };

  const updateSysQueueBadge = () => {
    if (!sysQueueBadgeEl) return;
    const count = sysNotifQueue.length;
    sysQueueBadgeEl.hidden = count <= 0;
    if (count > 0) sysQueueBadgeEl.textContent = `+${count}`;
    updateSysSkipButton();
  };

  const updateSysScrollFade = () => {
    if (!sysBodyEl || !sysBodyWrapEl) return;
    const canScroll = sysBodyEl.scrollHeight > sysBodyEl.clientHeight + 2;
    const atBottom = sysBodyEl.scrollTop + sysBodyEl.clientHeight >= sysBodyEl.scrollHeight - 2;
    sysBodyWrapEl.classList.toggle('has-scroll-fade', canScroll && !atBottom);
  };

  const tickSysNotif = (now) => {
    if (activeLayer !== 'sys-notif' || !activeSysNotif || toastClosing) return;
    if (!toastLastTick) toastLastTick = now;
    const dt = now - toastLastTick;
    toastLastTick = now;

    if (!isPointerInside) {
      toastRemainingMs = Math.max(0, toastRemainingMs - dt);
      const ratio = toastDurationMs > 0 ? toastRemainingMs / toastDurationMs : 0;
      if (sysProgressEl) {
        sysProgressEl.style.transform = `scaleX(${ratio.toFixed(4)})`;
      }
      if (toastRemainingMs <= 0) {
        completeSystemNotification({ restoreFocus: true });
        return;
      }
    }

    toastRafId = requestAnimationFrame(tickSysNotif);
  };

  const showSystemNotification = (item) => {
    clearAutoHideTimer();
    stopToastTimer();
    if (hidingAnimTimer !== null) {
      clearTimeout(hidingAnimTimer);
      hidingAnimTimer = null;
    }
    pendingRustHideGen = null;
    if (windowShrinkTimer !== null) {
      clearTimeout(windowShrinkTimer);
      windowShrinkTimer = null;
    }

    activeToast = null;
    activeSysNotif = item;
    toastClosing = false;
    islandSleeping = false;
    isVisible = true;
    isHiding = false;
    isMixerOpen = false;
    isDevicesOpen = false;
    isAwakeOpen = false;
    isPointerInside = false;

    // Keep transitions disabled until width/height are measured at final target width (364/416px).
    capsule.classList.add('is-measuring');
    mixerWrapEl?.classList.remove('is-open');
    devicesWrapEl?.classList.remove('is-open');
    awakeWrapEl?.classList.remove('is-open');
    volTargetBtn?.classList.remove('is-expanded');
    deviceBtn?.classList.remove('is-expanded');
    awakeBtn?.classList.remove('is-expanded');
    capsule.classList.remove('island-hiding');

    setLayerDom('sys-notif');
    capsule.classList.add('is-sys-notif');
    if (!item._soundPlayed) {
      item._soundPlayed = true;
      playIslandSound('system');
    }

    if (sysIconEl) {
      if (item.iconDataUrl) {
        const img = document.createElement('img');
        img.src = item.iconDataUrl;
        img.alt = '';
        sysIconEl.replaceChildren(img);
      } else {
        sysIconEl.replaceChildren(makeSysFallbackIconSvg(item.sourceKey || item.source));
      }
    }
    if (sysSourceEl) sysSourceEl.textContent = String(item.source || 'Windows');
    if (sysMediaBadgeEl) {
      const badgeText = formatSysMediaBadge(item.mediaKind);
      sysMediaBadgeEl.textContent = badgeText;
      sysMediaBadgeEl.hidden = !badgeText;
    }
    updateSysQueueBadge();
    if (sysViewEl) sysViewEl.title = t('island.clickToOpenTooltip');
    if (sysBlockBtn) sysBlockBtn.title = t('island.blockSourceTooltip');
    if (sysCloseBtn) sysCloseBtn.title = t('island.dismissTooltip');
    if (sysTitleEl) {
      const ttl = String(item.title || '');
      sysTitleEl.textContent = ttl;
      sysTitleEl.hidden = !ttl;
    }
    if (sysBodyEl) {
      sysBodyEl.textContent = String(item.body || '');
      sysBodyEl.scrollTop = 0;
    }
    if (sysMediaWrapEl && sysMediaImgEl) {
      const hasMedia = Boolean(item.mediaDataUrl);
      sysMediaWrapEl.hidden = !hasMedia;
      if (hasMedia) sysMediaImgEl.src = item.mediaDataUrl;
      else sysMediaImgEl.removeAttribute('src');
      if (sysVideoPlayEl) sysVideoPlayEl.hidden = item.mediaKind !== 'video';
    }

    // Measure actual visual line count (> 3 lines => expanded scrollable mode) at exact 364px width.
    capsule.classList.remove('notif-compact', 'notif-expanded');
    capsule.classList.add('notif-compact');
    let expanded = false;
    if (sysBodyEl) {
      sysBodyEl.classList.add('is-measuring');
      void capsule.offsetWidth;
      expanded = sysBodyEl.scrollHeight > 58;
      sysBodyEl.classList.remove('is-measuring');
    }
    sysNotifExpanded = expanded;
    capsule.classList.toggle('notif-compact', !expanded);
    capsule.classList.toggle('notif-expanded', expanded);

    toastDurationMs = expanded ? 7500 : 5500;
    toastRemainingMs = toastDurationMs;
    toastLastTick = 0;
    if (sysProgressEl) sysProgressEl.style.transform = 'scaleX(1)';

    void capsule.offsetWidth;
    void capsule.offsetHeight;
    const targetH = measureCapsuleWindowHeight(NOTIF_MAX_HEIGHT, 78);
    capsule.classList.remove('is-measuring', 'island-visible', 'is-visible');
    document.body.classList.remove('slate-sleeping');
    if (targetH >= currentWindowHeight) {
      currentWindowHeight = targetH;
      invoke('set_island_notification_mode', {
        active: true,
        expanded,
        height: targetH,
      }).catch(() => {});
    } else {
      invoke('set_island_notification_mode', {
        active: true,
        expanded,
        height: currentWindowHeight,
      }).catch(() => {});
      windowShrinkTimer = setTimeout(() => {
        windowShrinkTimer = null;
        if (activeLayer === 'sys-notif' && !toastClosing) {
          const freshH = measureCapsuleWindowHeight(NOTIF_MAX_HEIGHT, 78);
          currentWindowHeight = freshH;
          invoke('set_island_notification_mode', {
            active: true,
            expanded: sysNotifExpanded,
            height: freshH,
          }).catch(() => {});
        }
      }, 265);
    }

    scheduleCapsuleReveal(() => {
      if (activeLayer === 'sys-notif' && !toastClosing && !isHiding) {
        capsule.classList.add('island-visible');
        updateSysScrollFade();
        const afterH = measureCapsuleWindowHeight(NOTIF_MAX_HEIGHT, 78);
        if (afterH > currentWindowHeight) {
          currentWindowHeight = afterH;
          invoke('set_island_notification_mode', {
            active: true,
            expanded: sysNotifExpanded,
            height: afterH,
          }).catch(() => {});
        }
        stopToastTimer();
        toastRafId = requestAnimationFrame(tickSysNotif);
      }
    });
  };

  const completeSystemNotification = ({ restoreFocus = true } = {}) => {
    if (toastClosing) return;
    toastClosing = true;
    stopToastTimer();
    activeSysNotif = null;

    if (sysNotifQueue.length > 0) {
      const next = sysNotifQueue.shift();
      showSystemNotification(next);
      return;
    }
    updateSysQueueBadge();

    invoke('set_island_notification_mode', { active: false, expanded: false, height: null }).catch(() => {});

    if (notificationQueue.length > 0) {
      const nextToast = notificationQueue.shift();
      showToastItem(nextToast);
      return;
    }

    if (returnToMediaAfterToast) {
      returnToMediaAfterToast = false;
      wakeIsland();
      return;
    }

    isHiding = true;
    capsule.classList.remove('island-visible', 'is-visible');
    capsule.classList.add('island-hiding');
    const delay = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : HIDE_ANIM_MS;
    hidingAnimTimer = setTimeout(() => {
      hidingAnimTimer = null;
      enterIslandSleep();
      invoke('hide_dynamic_island_after_toast', { restoreFocus }).catch(() => {});
    }, delay);
  };

  const enqueueSystemNotification = async (payload) => {
    if (!payload || typeof payload !== 'object') return;
    if (!isTestNotification(payload)) {
      let fgInfo = lastForegroundInfo;
      if (!fgInfo) {
        fgInfo = await invoke('get_foreground_window_info').catch(() => null);
        if (fgInfo) lastForegroundInfo = fgInfo;
      }
      if (fgInfo) {
        handleForegroundWindowSnapshot(fgInfo);
        if (isChatInForeground(fgInfo, payload)) {
          purgeQueueByNotifKeys(normalizeNotifSenderKey(payload), normalizeNotifAppKey(payload));
          updateSysQueueBadge();
          return;
        }
      }
      if (isSuppressedByClick(payload)) {
        return;
      }
    }
    if (activeLayer === 'sys-notif' && activeSysNotif && !toastClosing) {
      if (sysNotifQueue.length >= 10) sysNotifQueue.shift();
      sysNotifQueue.push(payload);
      updateSysQueueBadge();
      return;
    }
    if (activeLayer === 'toast' && activeToast && !toastClosing) {
      if (sysNotifQueue.length >= 10) sysNotifQueue.shift();
      sysNotifQueue.push(payload);
      return;
    }
    if (activeLayer === 'media' && !islandSleeping && isVisible) {
      clearAutoHideTimer();
      returnToMediaAfterToast = true;
    }
    showSystemNotification(payload);
  };

  sysBodyEl?.addEventListener('scroll', updateSysScrollFade);
  sysBodyEl?.addEventListener('wheel', () => {
    if (activeLayer === 'sys-notif') {
      isPointerInside = true;
    }
  }, { passive: true });
  sysCloseBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    completeSystemNotification({ restoreFocus: true });
  });
  sysViewEl?.addEventListener('click', (ev) => {
    if (ev.target instanceof Element && ev.target.closest('button')) return;
    const sel = window.getSelection?.();
    if (sel && sel.toString().trim().length > 0) return;
    const current = activeSysNotif;
    const id = current?.id;
    if (!id) return;
    const appKey = normalizeNotifAppKey(current);
    const senderKey = normalizeNotifSenderKey(current);
    const source = current?.source || current?.sourceKey || '';
    const title = normalizeNotifTitle(current);
    purgeQueueByNotifKeys(senderKey, appKey);
    updateSysQueueBadge();
    if (!isTestNotification(current) && appKey) {
      suppressedChat = {
        appKey,
        senderKey,
        source,
        title,
        startedAt: Date.now(),
        appFocusedOnce: false,
      };
      armSuppressGraceTimer();
    }
    invoke('activate_notification', { id }).catch(() => {});
    completeSystemNotification({ restoreFocus: false });
  });
  sysSkipBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const info = computeSysBatchSkipInfo(activeSysNotif, sysNotifQueue);
    if (info) {
      for (let i = sysNotifQueue.length - 1; i >= 0; i -= 1) {
        const candidate = sysNotifQueue[i];
        const matched =
          info.mode === 'sender'
            ? normalizeNotifSenderKey(candidate) === info.key
            : normalizeNotifAppKey(candidate) === info.key;
        if (matched) sysNotifQueue.splice(i, 1);
      }
    }
    updateSysQueueBadge();
    completeSystemNotification({ restoreFocus: true });
  });
  sysSkipBtn?.addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    sysNotifQueue.length = 0;
    updateSysQueueBadge();
    completeSystemNotification({ restoreFocus: true });
  });
  sysBlockBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const targetSource = activeSysNotif?.source || activeSysNotif?.sourceKey || '';
    const targetKey = String(activeSysNotif?.sourceKey || targetSource).toLowerCase();
    if (targetKey) {
      for (let i = sysNotifQueue.length - 1; i >= 0; i -= 1) {
        if (String(sysNotifQueue[i]?.sourceKey || '').toLowerCase() === targetKey) {
          sysNotifQueue.splice(i, 1);
        }
      }
      updateSysQueueBadge();
    }
    if (targetSource) {
      invoke('block_notification_source', { source: targetSource }).catch(() => {});
    }
    completeSystemNotification({ restoreFocus: true });
  });

  const completeCurrentToast = ({ restoreFocus = true } = {}) => {
    if (toastClosing) return;
    toastClosing = true;
    stopToastTimer();
    activeToast = null;

    if (notificationQueue.length > 0) {
      const next = notificationQueue.shift();
      showToastItem(next);
      return;
    }

    if (sysNotifQueue.length > 0) {
      const nextSys = sysNotifQueue.shift();
      showSystemNotification(nextSys);
      return;
    }

    if (returnToMediaAfterToast) {
      returnToMediaAfterToast = false;
      wakeIsland();
      return;
    }

    isHiding = true;
    capsule.classList.remove('island-visible', 'is-visible');
    capsule.classList.add('island-hiding');
    const delay = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : HIDE_ANIM_MS;
    hidingAnimTimer = setTimeout(() => {
      hidingAnimTimer = null;
      enterIslandSleep();
      invoke('hide_dynamic_island_after_toast', { restoreFocus }).catch(() => {});
    }, delay);
  };

  const handleToastAction = (actionId, item) => {
    if (toastClosing) return;
    if (actionId === 'open_main' || actionId === 'accept_greeting') {
      toastClosing = true;
      stopToastTimer();
      notificationQueue.length = 0;
      activeToast = null;
      returnToMediaAfterToast = false;
      enterIslandSleep();
      invoke('island_notification_action', {
        actionId,
        kind: item?.kind || 'info',
      }).catch(() => {});
      return;
    }
    if (actionId === 'power_snooze_15' || actionId === 'power_cancel') {
      toastClosing = true;
      stopToastTimer();
      activeToast = null;
      returnToMediaAfterToast = false;
      invoke('island_notification_action', {
        actionId,
        kind: item?.kind || 'power_warning',
      }).catch(() => {});
      return;
    }
    if (actionId === 'ocr_to_note') {
      toastClosing = true;
      stopToastTimer();
      activeToast = null;
      returnToMediaAfterToast = false;
      invoke('island_notification_action', {
        actionId,
        kind: item?.kind || 'ocr_ok',
      }).catch(() => {});
      return;
    }
    if (actionId === 'ocr_to_ai' || actionId === 'ocr_open_url') {
      toastClosing = true;
      stopToastTimer();
      notificationQueue.length = 0;
      activeToast = null;
      returnToMediaAfterToast = false;
      enterIslandSleep();
      invoke('island_notification_action', {
        actionId,
        kind: item?.kind || 'ocr_ok',
      }).catch(() => {});
      return;
    }
    completeCurrentToast({ restoreFocus: true });
  };

  const enqueueNotification = (rawPayload) => {
    if (!rawPayload || typeof rawPayload !== 'object') return;
    const item = {
      ...rawPayload,
      interactive: Boolean(
        rawPayload.interactive || (Array.isArray(rawPayload.actions) && rawPayload.actions.length > 0),
      ),
    };

    if (item.id === 'mic-status') {
      for (let i = notificationQueue.length - 1; i >= 0; i -= 1) {
        if (notificationQueue[i]?.id === 'mic-status') {
          notificationQueue.splice(i, 1);
        }
      }
      if (activeLayer === 'media' && !islandSleeping && isVisible) {
        playIslandSound('mic');
        armAutoHideTimer();
        return;
      }
      if (activeLayer === 'toast' && activeToast && !toastClosing) {
        if (activeToast.id === 'mic-status') {
          showToastItem(item);
          return;
        }
        if (activeToast.urgency !== 'critical') {
          const paused = { ...activeToast, _remainingMs: Math.max(1500, toastRemainingMs) };
          notificationQueue.unshift(paused);
          showToastItem(item);
          return;
        }
        playIslandSound('mic');
        return;
      }
      showToastItem(item);
      return;
    }

    if (item.id === 'pomodoro-event' || item.id === 'deadline-event') {
      for (let i = notificationQueue.length - 1; i >= 0; i -= 1) {
        if (notificationQueue[i]?.id === item.id) {
          notificationQueue.splice(i, 1);
        }
      }
      if (activeLayer === 'media' && !islandSleeping && isVisible) {
        clearAutoHideTimer();
        returnToMediaAfterToast = true;
        showToastItem(item);
        return;
      }
      if (activeLayer === 'toast' && activeToast && !toastClosing && activeToast.id === item.id) {
        showToastItem(item);
        return;
      }
    }

    if (activeLayer === 'media' && !islandSleeping && isVisible) {
      if (item.urgency === 'critical') {
        clearAutoHideTimer();
        returnToMediaAfterToast = true;
        showToastItem(item);
      } else {
        notificationQueue.push(item);
      }
      return;
    }

    if (activeLayer === 'toast' && activeToast && !toastClosing) {
      if (item.urgency === 'critical' && activeToast.urgency !== 'critical') {
        const paused = { ...activeToast, _remainingMs: Math.max(3500, toastRemainingMs) };
        notificationQueue.unshift(paused);
        showToastItem(item);
      } else {
        notificationQueue.push(item);
      }
      return;
    }

    showToastItem(item);
  };

  toastCloseBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    completeCurrentToast({ restoreFocus: true });
  });

  const finishHideIsland = () => {
    if (notificationQueue.length > 0) {
      const next = notificationQueue.shift();
      returnToMediaAfterToast = false;
      invoke('set_island_media_active', { active: false }).catch(() => {});
      showToastItem(next);
      return;
    }
    enterIslandSleep();
    invoke('hide_dynamic_island').catch(() => {});
  };

  const beginAutoHide = (force = false) => {
    clearAutoHideTimer();
    if (activeLayer !== 'media' || !isVisible) return;
    if (!force && shouldPauseAutoHide()) {
      return;
    }
    if (hidingAnimTimer !== null) return;
    if (force) {
      isPointerInside = false;
      isMixerOpen = false;
      isDevicesOpen = false;
      mixerWrapEl?.classList.remove('is-open');
      devicesWrapEl?.classList.remove('is-open');
      volTargetBtn?.classList.remove('is-expanded');
      deviceBtn?.classList.remove('is-expanded');
    }
    isHiding = true;
    capsule.classList.remove('island-visible', 'is-visible');
    capsule.classList.add('island-hiding');
    const delay = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : HIDE_ANIM_MS;
    hidingAnimTimer = setTimeout(() => {
      hidingAnimTimer = null;
      if (!force && (isPointerInside || shouldPauseAutoHide()) && isVisible) {
        isHiding = false;
        capsule.classList.remove('island-hiding');
        capsule.classList.add('island-visible');
        return;
      }
      finishHideIsland();
    }, delay);
  };

  const armAutoHideTimer = () => {
    clearAutoHideTimer();
    if (activeLayer !== 'media' || !isVisible || isHiding || shouldPauseAutoHide()) {
      return;
    }
    hideTimer = setTimeout(() => {
      hideTimer = null;
      beginAutoHide(false);
    }, AUTO_HIDE_MS);
  };

  const getNonGameSessions = (mixer) => {
    const list = Array.isArray(mixer?.sessions) ? mixer.sessions : [];
    return list.filter((s) => !s.isRegisteredGame && !isAudioAppHidden(s));
  };

  const resolveBottomTarget = (media, mixer) => {
    const nonGames = getNonGameSessions(mixer);
    const master = {
      isSystem: true,
      processName: null,
      label: t('audio.system'),
      volume: Math.max(0, Math.min(100, Number(mixer?.masterVolume ?? media?.systemVolume ?? media?.volume) || 0)),
      muted: Boolean(mixer ? mixer.masterMuted : (media?.systemMuted ?? media?.muted)),
    };

    if (targetMode === 'system') return master;

    if (targetMode === 'pinned' && pinnedProcess && !isHiddenAudioApp(pinnedProcess)) {
      const hit = nonGames.find((s) => s.processName === pinnedProcess);
      if (hit) {
        return {
          isSystem: false,
          processName: hit.processName,
          label: hit.displayName,
          volume: Math.max(0, Math.min(100, Number(hit.volume) || 0)),
          muted: Boolean(hit.muted),
        };
      }
      targetMode = 'auto';
      pinnedProcess = null;
    }

    // Auto mode: audible -> active call/state -> active SMTC -> recent audible -> paused -> silenced -> system
    const now = Date.now();
    const smtcProc = mixer?.activeMediaProcess || null;
    const picked =
      nonGames.find((s) => s.isAudible) ||
      nonGames.find((s) => s.isStateActive) ||
      (smtcProc ? nonGames.find((s) => s.processName === smtcProc) : null) ||
      nonGames.find((s) => now - (recentAudibleAt.get(s.processName) || 0) <= RECENT_AUDIBLE_MS) ||
      nonGames.find((s) => userPausedApps.has(s.processName)) ||
      nonGames.find((s) => islandSilencedApps.has(s.processName)) ||
      null;

    if (picked) {
      return {
        isSystem: false,
        processName: picked.processName,
        label: picked.displayName,
        volume: Math.max(0, Math.min(100, Number(picked.volume) || 0)),
        muted: Boolean(picked.muted),
      };
    }

    return master;
  };

  const resolveTrackBinding = (media, mixer, activeTarget) => {
    const nonGames = getNonGameSessions(mixer);
    if (activeTarget && !activeTarget.isSystem && activeTarget.processName) {
      const hit = nonGames.find((s) => s.processName === activeTarget.processName);
      const ms = findGsmtcForSession(hit);
      if (ms && (ms.sessionId || ms.appKey)) {
        return {
          boundProc: hit.processName,
          sessionId: ms.sessionId || null,
          appKey: hit.processName || ms.appKey || null,
          title: ms.title || hit.mediaTitle || '',
          artist: ms.artist || hit.mediaArtist || '',
          isPlaying: Boolean(ms.isPlaying),
          hasSession: true,
        };
      }
    }

    const visibleMs = lastMediaSessions.filter((m) => !isAudioAppHidden(m));
    const bestMs =
      visibleMs.find((m) => m.isPlaying) ||
      visibleMs.find((m) => Boolean(m.title)) ||
      visibleMs[0] ||
      null;
    if (bestMs) {
      return {
        boundProc: bestMs.appKey || null,
        sessionId: bestMs.sessionId || null,
        appKey: bestMs.appKey || null,
        title: bestMs.title || '',
        artist: bestMs.artist || '',
        isPlaying: Boolean(bestMs.isPlaying),
        hasSession: true,
      };
    }

    const mediaHidden = media?.activeMediaProcess && isAudioAppHidden(media.activeMediaProcess);
    if (media && media.hasSession && !mediaHidden) {
      return {
        boundProc: media.activeMediaProcess || null,
        sessionId: null,
        appKey: media.activeMediaProcess || null,
        title: media.title || '',
        artist: media.artist || '',
        isPlaying: Boolean(media.isPlaying),
        hasSession: true,
      };
    }

    return {
      boundProc: null,
      sessionId: null,
      appKey: null,
      title: '',
      artist: '',
      isPlaying: false,
      hasSession: false,
    };
  };

  const applyHiddenAudioApps = (list) => {
    const seen = new Set();
    const normalized = [];
    for (const raw of Array.isArray(list) ? list : []) {
      const k = normalizeAudioKey(raw);
      if (k && !seen.has(k)) {
        seen.add(k);
        normalized.push(k);
      }
    }
    hiddenAudioApps = normalized;
    hiddenAudioAppsSet = seen;
    for (const proc of Array.from(userPausedApps.keys())) {
      if (isAudioAppHidden(proc)) userPausedApps.delete(proc);
    }
    for (const proc of Array.from(islandSilencedApps)) {
      if (isAudioAppHidden(proc)) islandSilencedApps.delete(proc);
    }
    for (const proc of Array.from(recentAudibleAt.keys())) {
      if (isAudioAppHidden(proc)) recentAudibleAt.delete(proc);
    }
    if (Array.isArray(frozenMixerOrder)) {
      frozenMixerOrder = frozenMixerOrder.filter((p) => !isAudioAppHidden(p));
    }
    for (const [proc, entry] of Array.from(rowCache.entries())) {
      if (proc !== '__master__' && isAudioAppHidden(proc)) {
        entry?.row?.remove?.();
        rowCache.delete(proc);
      }
    }
    if (pinnedProcess && isAudioAppHidden(pinnedProcess)) {
      pinnedProcess = null;
      if (targetMode === 'pinned') targetMode = 'auto';
    }
    if (islandSleeping || !isVisible) {
      return;
    }
    if (!lastMediaState && !lastMixerState) {
      renderHiddenSection();
    } else {
      renderCombined({ forceRebuild: true });
    }
  };

  const updateVolumeTargetUi = (vol, targetLabel, isSystemMode) => {
    const text = `${targetLabel} · ${vol}%`;
    if (volTargetTextEl) {
      volTargetTextEl.textContent = text;
    }
    if (volTargetBtn) {
      volTargetBtn.classList.toggle('is-system', isSystemMode);
      volTargetBtn.classList.toggle('is-expanded', isMixerOpen);
      volTargetBtn.title = isMixerOpen
        ? t('audio.collapseMixer')
        : t('audio.volumeTargetTitle', { label: targetLabel });
    }
    if (volSlider) {
      volSlider.title = t('audio.volumeSliderTitle', { label: targetLabel, volume: vol });
    }
  };

  const createIslandSpeakerSvg = (className, muted) => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', className);
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const body = document.createElementNS(ns, 'path');
    body.setAttribute('d', 'M11 5.5 6.8 9H4a1.5 1.5 0 0 0-1.5 1.5v3A1.5 1.5 0 0 0 4 15h2.8L11 18.5V5.5Z');
    body.setAttribute('fill', 'currentColor');
    body.setAttribute('stroke', 'none');
    svg.appendChild(body);
    if (muted) {
      const l1 = document.createElementNS(ns, 'path');
      l1.setAttribute('d', 'm16 9 5 6');
      const l2 = document.createElementNS(ns, 'path');
      l2.setAttribute('d', 'm21 9-5 6');
      svg.append(l1, l2);
    } else {
      const w1 = document.createElementNS(ns, 'path');
      w1.setAttribute('d', 'M15.4 8.6a5 5 0 0 1 0 6.8');
      const w2 = document.createElementNS(ns, 'path');
      w2.setAttribute('d', 'M18.2 6a8.6 8.6 0 0 1 0 12');
      svg.append(w1, w2);
    }
    return svg;
  };

  const setIslandMuteIconState = (btn, muted) => {
    btn?.classList.toggle('is-muted', Boolean(muted));
  };

  const buildMasterMixerRow = (masterVol, masterMuted) => {
    let entry = rowCache.get('__master__');
    if (!entry) {
      const row = document.createElement('div');
      row.className = 'island-mixer-row is-master';

      const mBtn = document.createElement('button');
      mBtn.type = 'button';
      mBtn.className = 'island-mixer-mute';
      mBtn.title = t('audio.muteSystem');
      mBtn.append(createIslandSpeakerSvg('icon-vol-on', false), createIslandSpeakerSvg('icon-vol-muted', true));

      const pickBtn = document.createElement('button');
      pickBtn.type = 'button';
      pickBtn.className = 'island-mixer-pick';
      pickBtn.title = t('audio.pinSystemSlider');
      const nameSpan = document.createElement('span');
      nameSpan.className = 'island-mixer-name';
      nameSpan.textContent = t('audio.systemMaster');
      pickBtn.appendChild(nameSpan);

      const slider = document.createElement('input');
      slider.type = 'range';
      slider.className = 'island-mixer-slider';
      slider.min = '0';
      slider.max = '100';

      const pctEl = document.createElement('span');
      pctEl.className = 'island-mixer-pct';

      row.append(mBtn, pickBtn, slider, pctEl);

      const throttled = createTrailingThrottle((val) => {
        invoke('set_master_volume', { volume: val }).catch(() => {});
      }, 45);

      let curMuted = false;

      mBtn.addEventListener('click', async () => {
        const nextMuted = !curMuted;
        curMuted = nextMuted;
        setIslandMuteIconState(mBtn, nextMuted);
        await invoke('set_master_mute', { muted: nextMuted }).catch(() => {});
        refreshMedia();
      });

      pickBtn.addEventListener('click', () => {
        targetMode = 'system';
        pinnedProcess = null;
        renderCombined();
      });

      slider.addEventListener('pointerdown', () => {
        isDraggingMaster = true;
        clearAutoHideTimer();
      });
      const finish = () => {
        if (isDraggingMaster) {
          isDraggingMaster = false;
          armAutoHideTimer();
        }
      };
      slider.addEventListener('pointerup', finish);
      slider.addEventListener('pointercancel', finish);

      slider.addEventListener('input', () => {
        const val = Math.max(0, Math.min(100, Number(slider.value) || 0));
        pctEl.textContent = `${val}%`;
        setIslandMuteIconState(mBtn, val === 0);
        if (val > 0) curMuted = false;
        clearAutoHideTimer();
        throttled.schedule(val);
      });

      slider.addEventListener('change', () => {
        const val = Math.max(0, Math.min(100, Number(slider.value) || 0));
        finish();
        throttled.flush(val);
        scheduleFollowUpRefresh(60);
      });

      entry = {
        row,
        update(vol, muted, isTarget) {
          curMuted = Boolean(muted);
          row.classList.toggle('is-target', isTarget);
          if (!isDraggingMaster) {
            slider.value = String(vol);
            pctEl.textContent = `${vol}%`;
            setIslandMuteIconState(mBtn, muted || vol === 0);
          }
        },
      };
      rowCache.set('__master__', entry);
    }

    entry.update(masterVol, masterMuted, targetMode === 'system');
    return entry.row;
  };

  const buildAppMixerRow = (session, activeProc) => {
    let entry = rowCache.get(session.processName);
    if (!entry) {
      const row = document.createElement('div');
      row.className = 'island-mixer-row';
      row.dataset.proc = session.processName;

      const mBtn = document.createElement('button');
      mBtn.type = 'button';
      mBtn.className = 'island-mixer-mute';
      mBtn.append(createIslandSpeakerSvg('icon-vol-on', false), createIslandSpeakerSvg('icon-vol-muted', true));

      const pickBtn = document.createElement('button');
      pickBtn.type = 'button';
      pickBtn.className = 'island-mixer-pick';
      pickBtn.title = t('audio.pinIslandTarget');

      const dot = document.createElement('span');
      dot.className = 'island-mixer-dot';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'island-mixer-name';
      pickBtn.append(dot, nameSpan);

      const mediaBtn = document.createElement('button');
      mediaBtn.type = 'button';
      mediaBtn.className = 'island-mixer-media-btn';
      mediaBtn.hidden = true;

      const slider = document.createElement('input');
      slider.type = 'range';
      slider.className = 'island-mixer-slider';
      slider.min = '0';
      slider.max = '100';

      const pctEl = document.createElement('span');
      pctEl.className = 'island-mixer-pct';

      const hideBtn = document.createElement('button');
      hideBtn.type = 'button';
      hideBtn.className = 'island-mixer-hide-btn';
      hideBtn.title = t('audio.hideFromMixer');
      hideBtn.setAttribute('aria-label', t('audio.hideFromMixer'));
      hideBtn.appendChild(createEyeOffSvg());

      row.append(mBtn, pickBtn, mediaBtn, slider, pctEl, hideBtn);

      let curSession = session;

      const throttled = createTrailingThrottle((val) => {
        invoke('set_app_session_volume', {
          processName: curSession.processName,
          volume: val,
        }).catch(() => {});
      }, 45);

      mediaBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const ms = findGsmtcForSession(curSession);
        if (!ms) return;
        const wasPlaying = Boolean(ms.isPlaying);
        markPausedToggle(curSession.processName, wasPlaying);
        mediaBtn.textContent = wasPlaying ? '▶' : '⏸';
        mediaBtn.classList.toggle('is-playing', !wasPlaying);
        await invoke('media_control_target', {
          sessionId: ms.sessionId || null,
          appKey: curSession.processName || ms.appKey || null,
          action: 'play_pause',
        }).catch(() => {});
        scheduleFollowUpRefresh(140);
      });

      hideBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const proc = curSession.processName;
        try {
          const nextList = await invoke('hide_audio_app', { appKey: proc });
          applyHiddenAudioApps(Array.isArray(nextList) ? nextList : [...hiddenAudioApps, normalizeAudioKey(proc)]);
        } catch {
          // ignore
        }
      });

      mBtn.addEventListener('click', async () => {
        const nextMuted = !curSession.muted;
        curSession.muted = nextMuted;
        if (nextMuted) {
          islandSilencedApps.add(curSession.processName);
        } else if (curSession.volume > 0) {
          islandSilencedApps.delete(curSession.processName);
        }
        setIslandMuteIconState(mBtn, nextMuted);
        await invoke('set_app_session_mute', {
          processName: curSession.processName,
          muted: nextMuted,
        }).catch(() => {});
        refreshMedia();
      });

      pickBtn.addEventListener('click', () => {
        targetMode = 'pinned';
        pinnedProcess = curSession.processName;
        renderCombined();
      });

      slider.addEventListener('pointerdown', () => {
        draggingMixerProc = curSession.processName;
        clearAutoHideTimer();
      });
      const finish = () => {
        if (draggingMixerProc === curSession.processName) {
          draggingMixerProc = null;
          armAutoHideTimer();
        }
      };
      slider.addEventListener('pointerup', finish);
      slider.addEventListener('pointercancel', finish);

      slider.addEventListener('input', () => {
        const val = Math.max(0, Math.min(100, Number(slider.value) || 0));
        curSession.volume = val;
        if (val === 0) {
          islandSilencedApps.add(curSession.processName);
        } else {
          curSession.muted = false;
          islandSilencedApps.delete(curSession.processName);
        }
        pctEl.textContent = `${val}%`;
        setIslandMuteIconState(mBtn, val === 0);
        clearAutoHideTimer();
        throttled.schedule(val);
      });

      slider.addEventListener('change', () => {
        const val = Math.max(0, Math.min(100, Number(slider.value) || 0));
        finish();
        throttled.flush(val);
        scheduleFollowUpRefresh(60);
      });

      entry = {
        row,
        update(next, isTarget) {
          curSession = next;
          const isCallActive = Boolean(next.isStateActive) && !next.isAudible && !next.muted;
          const ms = findGsmtcForSession(next);
          row.classList.toggle('is-target', isTarget);
          row.classList.toggle('is-quiet', !next.isAudible && !next.isStateActive && !next.muted);
          dot.classList.toggle('is-audible', Boolean(next.isAudible));
          dot.classList.toggle('is-state-active', isCallActive);
          nameSpan.textContent = next.displayName;
          if (ms) {
            const playing = Boolean(ms.isPlaying);
            mediaBtn.hidden = false;
            mediaBtn.textContent = playing ? '⏸' : '▶';
            mediaBtn.classList.toggle('is-playing', playing);
            mediaBtn.title = playing ? t('audio.pause') : t('audio.play');
          } else {
            mediaBtn.hidden = true;
          }
          if (draggingMixerProc !== next.processName) {
            slider.value = String(next.volume);
            pctEl.textContent = `${next.volume}%`;
            setIslandMuteIconState(mBtn, next.muted || next.volume === 0);
          }
        },
      };
      rowCache.set(session.processName, entry);
    }

    entry.update(session, activeProc === session.processName);
    return entry.row;
  };

  const renderHiddenSection = () => {
    if (!hiddenSectionEl || !hiddenToggleBtn || !hiddenLabelEl || !hiddenListEl) return;
    const count = hiddenAudioApps.length;
    if (count === 0) {
      showHiddenApps = false;
      hiddenSectionEl.hidden = true;
      hiddenListEl.hidden = true;
      hiddenToggleBtn.setAttribute('aria-expanded', 'false');
      return;
    }

    hiddenSectionEl.hidden = false;
    hiddenLabelEl.textContent = t('audio.hiddenCount', { count });
    hiddenToggleBtn.setAttribute('aria-expanded', showHiddenApps ? 'true' : 'false');
    hiddenListEl.hidden = !showHiddenApps;
    if (!showHiddenApps) return;

    const rows = hiddenAudioApps.map((key) => {
      const row = document.createElement('div');
      row.className = 'island-hidden-row';
      const label = document.createElement('span');
      label.className = 'island-hidden-name';
      label.textContent = formatHiddenAppLabel(key);
      label.title = key;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'island-hidden-unhide-btn';
      btn.textContent = t('audio.restore');
      btn.addEventListener('click', async () => {
        try {
          const nextList = await invoke('unhide_audio_app', { appKey: key });
          applyHiddenAudioApps(Array.isArray(nextList) ? nextList : hiddenAudioApps.filter((k) => k !== key));
        } catch {
          // ignore
        }
      });
      row.append(label, btn);
      return row;
    });
    hiddenListEl.replaceChildren(...rows);
  };

  const renderMixerPanel = (activeTarget, options = {}) => {
    if (!isMixerOpen || !mixerListEl) return;
    const forceRebuild = Boolean(options.forceRebuild);
    mixerAutoBtn?.classList.toggle('is-active', targetMode === 'auto');

    const nonGames = getNonGameSessions(lastMixerState);
    const masterVol = Math.max(0, Math.min(100, Number(lastMixerState?.masterVolume ?? lastMediaState?.systemVolume) || 0));
    const masterMuted = Boolean(lastMixerState ? lastMixerState.masterMuted : lastMediaState?.systemMuted);

    const shouldFreeze = !forceRebuild && frozenMixerOrder !== null;
    if (shouldFreeze) {
      const masterEntry = rowCache.get('__master__');
      if (masterEntry) masterEntry.update(masterVol, masterMuted, targetMode === 'system');
      const byProc = new Map(nonGames.map((s) => [s.processName, s]));
      for (const proc of frozenMixerOrder) {
        const entry = rowCache.get(proc);
        const s = byProc.get(proc);
        if (entry && s) {
          entry.update(s, !activeTarget.isSystem && activeTarget.processName === proc);
        }
      }
      return;
    }

    renderHiddenSection();

    const now = Date.now();
    const smtcProc = lastMixerState?.activeMediaProcess || null;

    const significant = [];
    let quietCount = 0;
    for (const s of nonGames) {
      const wasRecent = now - (recentAudibleAt.get(s.processName) || 0) <= RECENT_AUDIBLE_MS;
      const isSignificant =
        s.isAudible ||
        s.isStateActive ||
        wasRecent ||
        s.processName === smtcProc ||
        s.muted ||
        islandSilencedApps.has(s.processName) ||
        userPausedApps.has(s.processName) ||
        activeTarget.processName === s.processName;
      if (isSignificant || showAllQuiet) {
        significant.push(s);
      } else {
        quietCount += 1;
      }
    }

    if (mixerQuietToggleBtn) {
      if (quietCount > 0 || showAllQuiet) {
        mixerQuietToggleBtn.hidden = false;
        mixerQuietToggleBtn.textContent = showAllQuiet
          ? t('audio.hideQuiet')
          : t('audio.showAllQuiet', { count: quietCount });
      } else {
        mixerQuietToggleBtn.hidden = true;
      }
    }

    const nodes = [buildMasterMixerRow(masterVol, masterMuted)];
    for (const s of significant) {
      nodes.push(buildAppMixerRow(s, activeTarget.isSystem ? null : activeTarget.processName));
    }
    if (significant.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'island-mixer-empty';
      empty.textContent = t('audio.noActiveAppsIsland');
      nodes.push(empty);
    }

    if (!draggingMixerProc && !isDraggingMaster) {
      mixerListEl.replaceChildren(...nodes);
      frozenMixerOrder = significant.length > 0 ? significant.map((s) => s.processName) : null;
    }
    if (isMixerOpen) {
      updateAccordionLayout();
    }
  };

  const renderCombined = (options = {}) => {
    if (islandSleeping || !isVisible || activeLayer !== 'media') {
      dotEl?.classList.remove('is-playing');
      playBtn?.classList.remove('is-playing');
      return;
    }
    const media = lastMediaState;
    const mixer = lastMixerState;
    if (!media && !mixer) return;

    const now = Date.now();
    const nonGames = getNonGameSessions(mixer);
    const presentSet = new Set(nonGames.map((s) => s.processName));
    const presentStems = new Set(nonGames.map((s) => stemAudioKey(s.processName)));
    for (const ms of lastMediaSessions) {
      if (!isAudioAppHidden(ms)) {
        presentStems.add(stemAudioKey(ms.appKey));
      }
    }

    for (const s of nonGames) {
      const matchedMs = findGsmtcForSession(s);
      const isPlayingNow = Boolean(s.mediaIsPlaying || matchedMs?.isPlaying);
      const pausedAt = userPausedApps.get(s.processName);
      if (pausedAt != null && isPlayingNow && now - pausedAt > PAUSE_GRACE_MS) {
        userPausedApps.delete(s.processName);
      }
      if (s.isAudible) {
        recentAudibleAt.set(s.processName, now);
      }
      if (!s.muted && s.volume > 0 && islandSilencedApps.has(s.processName)) {
        islandSilencedApps.delete(s.processName);
      }
    }
    for (const proc of Array.from(islandSilencedApps)) {
      if (!presentSet.has(proc)) islandSilencedApps.delete(proc);
    }
    for (const proc of Array.from(userPausedApps.keys())) {
      if (!presentSet.has(proc) && !presentStems.has(stemAudioKey(proc))) {
        userPausedApps.delete(proc);
      }
    }

    const target = resolveBottomTarget(media, mixer);
    const binding = resolveTrackBinding(media, mixer, target);

    const playing = Boolean(binding.isPlaying);
    dotEl.classList.toggle('is-playing', playing);
    playBtn.classList.toggle('is-playing', playing);

    const localizedOutputDev = media?.outputDevice
      ? localizeAudioDeviceName(media.outputDevice)
      : '';
    const outputDev = localizedOutputDev || t('audio.windowsMedia');
    if (binding.hasSession && binding.title) {
      titleEl.textContent = binding.title;
      artistEl.textContent = binding.artist || outputDev;
    } else {
      titleEl.textContent = t('island.nothingPlaying');
      artistEl.textContent = outputDev;
    }

    if (deviceLabelEl && media?.outputDevice && cachedDevices.length === 0) {
      deviceLabelEl.textContent = shortenDeviceLabel(media.outputDevice);
      if (deviceBtn) {
        deviceBtn.title = t('audio.outputDeviceSelect', { name: localizedOutputDev });
      }
    }

    if (!isDraggingVol) {
      volSlider.value = String(target.volume);
      updateVolumeTargetUi(target.volume, target.label, target.isSystem);
    }
    muteBtn.classList.toggle('is-muted', Boolean(target.muted || target.volume === 0));

    renderMixerPanel(target, options);
  };

  const renderDevicesPanel = (devices) => {
    if (!devicesListEl) return;
    const activeDev = devices.find((d) => d.isDefault) || devices[0];
    if (deviceLabelEl) {
      deviceLabelEl.textContent = activeDev
        ? shortenDeviceLabel(activeDev.name)
        : shortenDeviceLabel(lastMediaState?.outputDevice);
    }
    if (deviceBtn) {
      deviceBtn.title = activeDev
        ? t('audio.outputDeviceSelect', { name: localizeAudioDeviceName(activeDev.name) })
        : t('audio.outputDeviceChoose');
    }

    if (!Array.isArray(devices) || devices.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'island-mixer-empty';
      empty.textContent = t('audio.noDevices');
      devicesListEl.replaceChildren(empty);
      return;
    }

    const rows = devices.map((dev) => {
      const localizedName = localizeAudioDeviceName(dev.name);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `island-device-row${dev.isDefault ? ' is-active' : ''}`;
      btn.title = localizedName;

      const iconSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      iconSvg.setAttribute('class', 'island-device-row-icon');
      iconSvg.setAttribute('width', '13');
      iconSvg.setAttribute('height', '13');
      iconSvg.setAttribute('viewBox', '0 0 24 24');
      iconSvg.setAttribute('fill', 'none');
      iconSvg.setAttribute('stroke', 'currentColor');
      iconSvg.setAttribute('stroke-width', '2');
      iconSvg.setAttribute('stroke-linecap', 'round');
      iconSvg.setAttribute('stroke-linejoin', 'round');
      iconSvg.setAttribute('aria-hidden', 'true');
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', 'M4 13a8 8 0 0 1 16 0');
      const r1 = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      r1.setAttribute('x', '2.5'); r1.setAttribute('y', '13'); r1.setAttribute('width', '4'); r1.setAttribute('height', '7'); r1.setAttribute('rx', '1.8');
      r1.setAttribute('fill', 'currentColor'); r1.setAttribute('stroke', 'none');
      const r2 = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      r2.setAttribute('x', '17.5'); r2.setAttribute('y', '13'); r2.setAttribute('width', '4'); r2.setAttribute('height', '7'); r2.setAttribute('rx', '1.8');
      r2.setAttribute('fill', 'currentColor'); r2.setAttribute('stroke', 'none');
      iconSvg.append(p, r1, r2);

      const nameSpan = document.createElement('span');
      nameSpan.className = 'island-device-name';
      nameSpan.textContent = localizedName;

      const checkSpan = document.createElement('span');
      checkSpan.className = 'island-device-check';
      checkSpan.textContent = '✓';

      btn.append(iconSvg, nameSpan, checkSpan);
      btn.addEventListener('click', async () => {
        cachedDevices = cachedDevices.map((d) => ({ ...d, isDefault: d.id === dev.id }));
        renderDevicesPanel(cachedDevices);
        try {
          await invoke('set_audio_output', { deviceId: dev.id });
          await refreshMedia();
          refreshMicStatus();
        } catch {
          // ignore
        }
        isDevicesOpen = false;
        updateAccordionLayout();
        armAutoHideTimer();
      });
      return btn;
    });

    devicesListEl.replaceChildren(...rows);
  };

  const applyUnifiedAudioPayload = (payload) => {
    if (!payload || typeof payload !== 'object' || islandSleeping || !isVisible) return;
    if (Array.isArray(payload.mediaSessions)) {
      lastMediaSessions = payload.mediaSessions;
    }
    if (payload.media) {
      const nextSig =
        payload.media.hasSession && payload.media.title
          ? `${payload.media.title}::${payload.media.artist || ''}`
          : '';
      if (lastTrackSig !== null && nextSig && nextSig !== lastTrackSig) {
        armAutoHideTimer();
      }
      lastTrackSig = nextSig;
      lastMediaState = payload.media;
    }
    if (payload.mixer) lastMixerState = payload.mixer;
    if (lastKeepAwakeState.active) applyKeepAwakeState();
    renderCombined();
  };

  const refreshMedia = async () => {
    if (islandSleeping || !isVisible || inFlight) return;
    inFlight = true;
    const seq = wakeSessionSeq;
    try {
      const snap = await invoke('get_audio_media_snapshot').catch(() => null);
      if (islandSleeping || !isVisible || seq !== wakeSessionSeq) return;
      if (snap && typeof snap === 'object') {
        applyUnifiedAudioPayload(snap);
        return;
      }
      const [media, mixer, sessions] = await Promise.all([
        invoke('get_media_state'),
        invoke('get_audio_sessions'),
        invoke('get_media_sessions').catch(() => null),
      ]);
      if (islandSleeping || !isVisible || seq !== wakeSessionSeq) return;
      applyUnifiedAudioPayload({ media, mixer, mediaSessions: sessions });
    } catch {
      // ignore transient error
    } finally {
      inFlight = false;
    }
  };

  const refreshOutputs = async () => {
    if (islandSleeping || !isVisible) return;
    const seq = wakeSessionSeq;
    try {
      const devices = await invoke('list_audio_outputs');
      if (islandSleeping || !isVisible || seq !== wakeSessionSeq) return;
      if (!Array.isArray(devices)) return;
      cachedDevices = devices;
      renderDevicesPanel(devices);
    } catch {
      // ignore
    }
  };

  function enterIslandSleep() {
    wakeSessionSeq += 1;
    islandSleeping = true;
    isVisible = false;
    isHiding = false;
    pendingRustHideGen = null;
    isPointerInside = false;
    isDraggingVol = false;
    isDraggingMaster = false;
    draggingMixerProc = null;
    isMixerOpen = false;
    isDevicesOpen = false;
    isAwakeOpen = false;
    frozenMixerOrder = null;
    lastTrackSig = null;
    activeToast = null;
    activeSysNotif = null;
    toastClosing = false;
    returnToMediaAfterToast = false;
    stopToastTimer();
    clearTimers();
    clearUnfreezeTimer();
    setLayerDom('none');
    document.body.classList.add('slate-sleeping');
    dotEl?.classList.remove('is-playing');
    playBtn?.classList.remove('is-playing');
    mixerWrapEl?.classList.remove('is-open');
    devicesWrapEl?.classList.remove('is-open');
    awakeWrapEl?.classList.remove('is-open');
    volTargetBtn?.classList.remove('is-expanded');
    deviceBtn?.classList.remove('is-expanded');
    awakeBtn?.classList.remove('is-expanded');
    capsule.classList.remove(
      'island-visible',
      'is-visible',
      'island-hiding',
      'toast-urgency-calm',
      'toast-urgency-warn',
      'toast-urgency-critical',
      'island-toast-mic-muted',
      'island-toast-mic-unmuted',
    );
    currentWindowHeight = BASE_ISLAND_HEIGHT;
  }

  function wakeIsland() {
    syncAccentFromStorage();
    if (!islandSleeping && isVisible && activeLayer === 'media') {
      refreshMedia();
      refreshMicStatus();
      armAutoHideTimer();
      return;
    }
    if (activeLayer === 'toast' && activeToast && !toastClosing) {
      const deferred = { ...activeToast, _remainingMs: Math.max(3500, toastRemainingMs) };
      notificationQueue.unshift(deferred);
      activeToast = null;
      toastClosing = false;
      returnToMediaAfterToast = false;
      stopToastTimer();
    }
    wakeSessionSeq += 1;
    clearTimers();
    clearUnfreezeTimer();
    pendingRustHideGen = null;
    islandSleeping = false;
    isVisible = true;
    isHiding = false;
    isPointerInside = false;
    isDraggingVol = false;
    isDraggingMaster = false;
    draggingMixerProc = null;
    isMixerOpen = false;
    isDevicesOpen = false;
    isAwakeOpen = false;
    lastTrackSig = null;
    document.body.classList.remove('slate-sleeping');

    setLayerDom('media');
    invoke('set_island_input_mode', { interactive: true }).catch(() => {});

    mixerWrapEl?.classList.remove('is-open');
    devicesWrapEl?.classList.remove('is-open');
    awakeWrapEl?.classList.remove('is-open');
    volTargetBtn?.classList.remove('is-expanded');
    deviceBtn?.classList.remove('is-expanded');
    awakeBtn?.classList.remove('is-expanded');
    capsule.classList.remove('island-hiding');

    const compactH = measureCompactHeight();
    currentWindowHeight = compactH;
    invoke('set_dynamic_island_height', { width: ISLAND_WIDTH, height: compactH }).catch(() => {});

    scheduleCapsuleReveal(() => {
      if (!islandSleeping && isVisible && !isHiding && activeLayer === 'media') {
        capsule.classList.add('island-visible');
        if (!isMixerOpen && !isDevicesOpen) {
          const syncedH = measureCompactHeight();
          if (syncedH !== currentWindowHeight) {
            currentWindowHeight = syncedH;
            invoke('set_dynamic_island_height', { width: ISLAND_WIDTH, height: syncedH }).catch(() => {});
          }
          if (revealCheckRafId !== null) cancelAnimationFrame(revealCheckRafId);
          revealCheckRafId = requestAnimationFrame(() => {
            revealCheckRafId = null;
            if (!islandSleeping && isVisible && !isHiding && activeLayer === 'media' && !isMixerOpen && !isDevicesOpen) {
              ensureCapsuleHeightFits(460);
            }
          });
        }
      }
    });

    refreshMedia();
    refreshOutputs();
    refreshMicStatus();
    refreshKeepAwake();
    armAutoHideTimer();
  }

  const onPointerEnterCapsule = () => {
    if (pendingRustHideGen !== null) return;
    isPointerInside = true;
    clearAutoHideTimer();
    clearUnfreezeTimer();
    if (isHiding) {
      if (hidingAnimTimer !== null) {
        clearTimeout(hidingAnimTimer);
        hidingAnimTimer = null;
      }
      isHiding = false;
      capsule.classList.remove('island-hiding');
      if (isVisible) capsule.classList.add('island-visible');
    }
  };

  const onPointerLeaveIsland = () => {
    if (!isPointerInside) return;
    isPointerInside = false;
    if (activeLayer === 'toast' && activeToast?.interactive && !toastClosing) {
      if (activeToast.kind === 'ocr_ok') {
        toastRemainingMs = 2000;
      }
      toastLastTick = 0;
      return;
    }
    if (activeLayer === 'sys-notif' && activeSysNotif && !toastClosing) {
      toastRemainingMs = Math.max(toastRemainingMs, 2200);
      toastLastTick = 0;
      return;
    }
    scheduleUnfreeze();
    armAutoHideTimer();
  };

  capsule.addEventListener('pointerenter', onPointerEnterCapsule);
  capsule.addEventListener('mouseenter', onPointerEnterCapsule);
  capsule.addEventListener('pointerleave', onPointerLeaveIsland);
  capsule.addEventListener('mouseleave', onPointerLeaveIsland);
  document.documentElement.addEventListener('mouseleave', onPointerLeaveIsland);
  window.addEventListener('blur', onPointerLeaveIsland);

  const sendMediaAction = async (action) => {
    armAutoHideTimer();
    try {
      const target = resolveBottomTarget(lastMediaState, lastMixerState);
      const binding = resolveTrackBinding(lastMediaState, lastMixerState, target);
      const targetAction = action === 'prev' ? 'previous' : action;
      if (action === 'play_pause' && binding.boundProc) {
        markPausedToggle(binding.boundProc, binding.isPlaying);
        renderCombined();
      }
      if (binding.sessionId || binding.appKey) {
        await invoke('media_control_target', {
          sessionId: binding.sessionId,
          appKey: binding.appKey,
          action: targetAction,
        });
      } else {
        await invoke('media_control', { action });
      }
      scheduleFollowUpRefresh(140);
    } catch {
      // ignore
    }
  };

  prevBtn.addEventListener('click', () => sendMediaAction('prev'));
  playBtn.addEventListener('click', () => sendMediaAction('play_pause'));
  nextBtn.addEventListener('click', () => sendMediaAction('next'));
  closeBtn.addEventListener('click', () => beginAutoHide(true));
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !islandSleeping && isVisible) {
      e.preventDefault();
      beginAutoHide(true);
    }
  });

  const sendBottomVolume = (val) => {
    const target = resolveBottomTarget(lastMediaState, lastMixerState);
    if (!target.isSystem && target.processName) {
      if (val === 0) islandSilencedApps.add(target.processName);
      else islandSilencedApps.delete(target.processName);
      return invoke('set_app_session_volume', {
        processName: target.processName,
        volume: val,
      });
    }
    return invoke('set_master_volume', { volume: val });
  };

  const throttledBottomVol = createTrailingThrottle((val) => {
    sendBottomVolume(val).catch(() => {});
  }, 45);

  muteBtn.addEventListener('click', async () => {
    armAutoHideTimer();
    try {
      const target = resolveBottomTarget(lastMediaState, lastMixerState);
      if (!target.isSystem && target.processName) {
        const nextMuted = !target.muted;
        if (nextMuted) islandSilencedApps.add(target.processName);
        else if (target.volume > 0) islandSilencedApps.delete(target.processName);
        await invoke('set_app_session_mute', {
          processName: target.processName,
          muted: nextMuted,
        });
      } else {
        await invoke('toggle_system_mute');
      }
      scheduleFollowUpRefresh(80);
    } catch {
      // ignore
    }
  });

  volTargetBtn?.addEventListener('click', () => {
    if (isMixerOpen) {
      isMixerOpen = false;
      draggingMixerProc = null;
      isDraggingMaster = false;
      scheduleUnfreeze();
      updateAccordionLayout();
      armAutoHideTimer();
    } else {
      clearUnfreezeTimer();
      isDevicesOpen = false;
      isAwakeOpen = false;
      isMixerOpen = true;
      frozenMixerOrder = null;
      clearAutoHideTimer();
      renderCombined({ forceRebuild: true });
      updateAccordionLayout();
    }
  });

  deviceBtn?.addEventListener('click', async () => {
    if (isDevicesOpen) {
      isDevicesOpen = false;
      updateAccordionLayout();
      armAutoHideTimer();
    } else {
      isMixerOpen = false;
      isAwakeOpen = false;
      scheduleUnfreeze();
      isDevicesOpen = true;
      clearAutoHideTimer();
      updateAccordionLayout();
      await refreshOutputs();
      if (isDevicesOpen) updateAccordionLayout();
    }
  });

  awakeBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (isAwakeOpen) {
      isAwakeOpen = false;
      updateAccordionLayout();
      armAutoHideTimer();
    } else {
      isMixerOpen = false;
      isDevicesOpen = false;
      scheduleUnfreeze();
      isAwakeOpen = true;
      clearAutoHideTimer();
      applyKeepAwakeState();
      updateAccordionLayout();
    }
  });

  awakeChipBtns.forEach((chip) => {
    chip.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const mode = chip.dataset.awakeMode || 'off';
      invoke('keep_awake_set', { mode })
        .then((st) => applyKeepAwakeState(st))
        .catch(() => {})
        .finally(() => {
          isAwakeOpen = false;
          updateAccordionLayout();
          if (!islandSleeping && isVisible && activeLayer === 'media') {
            armAutoHideTimer();
          }
        });
    });
  });

  mixerAutoBtn?.addEventListener('click', () => {
    targetMode = 'auto';
    pinnedProcess = null;
    renderCombined();
  });

  mixerQuietToggleBtn?.addEventListener('click', () => {
    showAllQuiet = !showAllQuiet;
    renderCombined({ forceRebuild: true });
  });

  hiddenToggleBtn?.addEventListener('click', () => {
    showHiddenApps = !showHiddenApps;
    renderHiddenSection();
    if (isMixerOpen) updateAccordionLayout();
  });

  volSlider.addEventListener('pointerdown', () => {
    isDraggingVol = true;
    clearAutoHideTimer();
  });

  const endAllSliderDrags = () => {
    const wasDragging = isDraggingSlider();
    isDraggingVol = false;
    isDraggingMaster = false;
    draggingMixerProc = null;
    if (wasDragging) {
      armAutoHideTimer();
    }
  };
  window.addEventListener('pointerup', endAllSliderDrags);
  window.addEventListener('pointercancel', endAllSliderDrags);

  volSlider.addEventListener('input', () => {
    const val = Math.max(0, Math.min(100, Number(volSlider.value) || 0));
    const target = resolveBottomTarget(lastMediaState, lastMixerState);
    updateVolumeTargetUi(val, target.label, target.isSystem);
    muteBtn.classList.toggle('is-muted', val === 0);
    clearAutoHideTimer();
    throttledBottomVol.schedule(val);
  });

  volSlider.addEventListener('change', () => {
    const val = Math.max(0, Math.min(100, Number(volSlider.value) || 0));
    endAllSliderDrags();
    throttledBottomVol.flush(val);
    scheduleFollowUpRefresh(60);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      clearRafs();
    } else if (!islandSleeping && isVisible && activeLayer === 'media') {
      refreshMedia();
      armAutoHideTimer();
    } else if (!islandSleeping && isVisible && activeLayer === 'toast' && activeToast && !toastClosing) {
      toastLastTick = 0;
      toastRafId = requestAnimationFrame(tickToast);
    } else if (!islandSleeping && isVisible && activeLayer === 'sys-notif' && activeSysNotif && !toastClosing) {
      toastLastTick = 0;
      toastRafId = requestAnimationFrame(tickSysNotif);
    }
  });

  // Keep Tauri listeners alive permanently during sleep so wake, notify & blacklist sync work instantly.
  const listen = window.__TAURI__?.event?.listen;
  if (typeof listen === 'function') {
    listen('slate:audio-media-updated', (ev) => {
      if (!islandSleeping && isVisible && ev?.payload) {
        applyUnifiedAudioPayload(ev.payload);
      }
    });
    listen('slate://island-sleep', () => {
      if (notificationQueue.length > 0 && activeLayer === 'media') {
        const next = notificationQueue.shift();
        returnToMediaAfterToast = false;
        showToastItem(next);
      } else {
        enterIslandSleep();
      }
    });
    listen('slate://island-request-hide', (event) => {
      const genId = Number(event?.payload?.genId) || null;
      if (islandSleeping || activeLayer === 'none') {
        if (genId) invoke('hide_dynamic_island', { genId }).catch(() => {});
        return;
      }
      clearAutoHideTimer();
      stopToastTimer();
      if (hidingAnimTimer !== null) {
        clearTimeout(hidingAnimTimer);
        hidingAnimTimer = null;
      }
      if (revealRafId !== null) {
        cancelAnimationFrame(revealRafId);
        revealRafId = null;
      }
      if (revealRafId2 !== null) {
        cancelAnimationFrame(revealRafId2);
        revealRafId2 = null;
      }
      isPointerInside = false;
      isMixerOpen = false;
      isDevicesOpen = false;
      isAwakeOpen = false;
      mixerWrapEl?.classList.remove('is-open');
      devicesWrapEl?.classList.remove('is-open');
      awakeWrapEl?.classList.remove('is-open');
      volTargetBtn?.classList.remove('is-expanded');
      deviceBtn?.classList.remove('is-expanded');
      awakeBtn?.classList.remove('is-expanded');
      isHiding = true;
      pendingRustHideGen = genId;
      capsule.classList.remove('island-visible', 'is-visible');
      capsule.classList.add('island-hiding');
      const delay = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : HIDE_ANIM_MS;
      hidingAnimTimer = setTimeout(() => {
        hidingAnimTimer = null;
        const finishGen = pendingRustHideGen;
        enterIslandSleep();
        invoke('hide_dynamic_island', finishGen ? { genId: finishGen } : {}).catch(() => {});
      }, delay);
    });
    listen('slate://island-wake', () => wakeIsland());
    listen('slate://island-notify', (event) => enqueueNotification(event?.payload));
    listen('slate://island-sys-notify', (event) => enqueueSystemNotification(event?.payload));
    listen('slate:foreground-changed', (event) => {
      if (event?.payload) handleForegroundWindowSnapshot(event.payload);
    });
    listen('island-notifications-removed', (event) => handleSystemNotificationsRemoved(event?.payload));
    listen('slate://power-timer-changed', (event) => {
      const payload = event?.payload;
      if (
        activeLayer === 'toast' &&
        activeToast?.kind === 'power_warning' &&
        (!payload?.active || !payload?.warned)
      ) {
        completeCurrentToast({ restoreFocus: false });
      }
    });
    listen('slate:island-visibility', (event) => {
      if (event?.payload?.visible) wakeIsland();
      else if (activeLayer === 'media' && !isHiding) enterIslandSleep();
    });
    listen('slate://audio-blacklist-changed', (event) => {
      if (Array.isArray(event?.payload)) {
        applyHiddenAudioApps(event.payload);
      }
    });
    listen('slate://mic-mute-changed', (event) => {
      if (event?.payload) {
        applyMicStatus(event.payload);
        if (!islandSleeping && isVisible && activeLayer === 'media') {
          armAutoHideTimer();
        }
      }
    });
    listen('keep-awake-changed', (event) => {
      if (event?.payload) {
        applyKeepAwakeState(event.payload);
      }
    });
    listen('slate://island-sounds-changed', (event) => {
      invalidateCustomSoundCache(event?.payload?.deletedFilename || null);
    });
    listen('slate://theme-accent-changed', (event) => {
      syncAccentFromStorage(event?.payload?.accent || null);
    });
  }

  window.addEventListener('storage', (ev) => {
    if (ev.key === LAST_WORKSPACE_KEY || ev.key === SPACE_THEMES_KEY) {
      syncAccentFromStorage();
    }
  });

  micBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (micBtn.disabled) return;
    clearAutoHideTimer();
    invoke('toggle_mic_mute', { showToast: false })
      .then((status) => {
        applyMicStatus(status);
        if (status?.available) playIslandSound('mic');
      })
      .catch(() => {})
      .finally(() => {
        if (!islandSleeping && isVisible && activeLayer === 'media') {
          armAutoHideTimer();
        }
      });
  });

  enterIslandSleep();

  await initI18n();
  applyTranslations(document);
  syncAccentFromStorage();
  initSurface({ windowKind: 'island' });
  onLanguageChange(() => {
    applyTranslations(document);
    if (!draggingMixerProc && !isDraggingMaster) {
      rowCache.clear();
    }
    if (!islandSleeping) {
      if (activeLayer === 'toast' && activeToast) {
        renderActiveToastText(activeToast);
        syncToastWindowHeight();
      } else if (activeLayer === 'sys-notif' && activeSysNotif) {
        if (sysMediaBadgeEl) {
          const badgeText = formatSysMediaBadge(activeSysNotif.mediaKind);
          sysMediaBadgeEl.textContent = badgeText;
          sysMediaBadgeEl.hidden = !badgeText;
        }
        if (sysViewEl) sysViewEl.title = t('island.clickToOpenTooltip');
        if (sysBlockBtn) sysBlockBtn.title = t('island.blockSourceTooltip');
        if (sysCloseBtn) sysCloseBtn.title = t('island.dismissTooltip');
        updateSysSkipButton();
      } else if (activeLayer === 'media') {
        applyMicStatus(lastMicStatus);
        applyKeepAwakeState();
        renderHiddenSection();
        if (cachedDevices.length > 0) renderDevicesPanel(cachedDevices);
        if (lastMediaState || lastMixerState) {
          renderCombined({ forceRebuild: true });
        }
      }
    }
  });

  invoke('get_hidden_audio_apps')
    .then((list) => {
      if (Array.isArray(list)) applyHiddenAudioApps(list);
    })
    .catch(() => {});

  refreshKeepAwake();

  invoke('get_foreground_window_info')
    .then((fg) => {
      if (fg && typeof fg === 'object') lastForegroundInfo = fg;
    })
    .catch(() => {});

  invoke('get_dynamic_island_visible')
    .then((visible) => {
      if (visible) {
        wakeIsland();
      } else {
        enterIslandSleep();
      }
      return invoke('drain_pending_island_notifications');
    })
    .then((pending) => {
      if (Array.isArray(pending) && pending.length > 0) {
        pending.forEach((p) => enqueueNotification(p));
      }
      return invoke('drain_pending_system_notifications');
    })
    .then((pendingSys) => {
      if (Array.isArray(pendingSys) && pendingSys.length > 0) {
        pendingSys.forEach((p) => enqueueSystemNotification(p));
      }
    })
    .catch(() => {});
});
