import { ensureGamesInitialized, mountGamesModule, detachGamesModuleFrom } from './games.js';
import { initAiDrawer } from './ai-drawer.js';
import {
  initWidgetsDrawer,
  WIDGET_MODULE_GROUPS,
  DISABLED_MODULES_KEY,
  getDisabledModules,
  setModuleEnabled,
  enableAllModules,
} from './widgets-drawer.js';
import {
  initDiagnosticsLogger,
  markStartupReady,
  getStartupMs,
  getWebView2Version,
} from './diagnostics-logger.js';
import { getLazyModulesStats } from './lazy-modules.js';
import { mountDiagnosticsSection } from './diagnostics-ui.js';
import { openBugReportModal } from './bug-report-modal.js';
import { mountIslandSoundsSettings } from './island-sounds-ui.js';
import { playIslandSound } from './island-sounds.js';
import { attachHorizontalScroll } from './utils/horizontal-scroll.js';
import {
  createSettingsShell,
  createSettingsGroup,
  createSettingsRow,
} from './settings-ui.js';
import { initHabitReminders, applyFiredHabitAlarms } from './habits/reminders.js';
const SCHEDULE_STORAGE_KEY = 'slate_schedule_v1';
const HABITS_STORAGE_KEY = 'slate_habits_v1';
const LINKS_STORAGE_KEY = 'slate_links_v1';
import { initStorageSync, flushStorageSync, applyHydratedEntries } from './storage-sync.js';
import { resolveMediaRef } from './utils/asset-url.js';
import { EXPORT_PATHS_KEY, syncDropStudioSaveDir } from './utils/export-paths.js';
import { mountExportPathsSettings } from './export-paths-ui.js';
import { createChromeIconSvg, createWidgetIconSvg } from './ui-icons.js';
import {
  formatDeadlineCountdown,
  evaluateDeadlineScheduleItem,
  loadDeadlineNotifyDefaults,
  getDeadlineTimestamp,
  applyFiredPomodoroAlarms,
} from './widgets-extra.js';
import { openOnboarding, isTourOverlayOpen } from './onboarding.js';
import {
  openChangelogTour,
  openReleaseHistory,
  hasChangelogTour,
  getLatestChangelogVersion,
} from './changelog-tour.js';
import {
  initWindowLayouts,
  openWindowLayoutsModal,
  applyWindowLayoutById,
  loadSpaceScene,
  captureSpaceSceneOneClick,
  applySpaceSceneOneClick,
  clearSpaceScene,
  describeSpaceSceneApps,
  WINDOW_LAYOUTS_KEY,
  HIDE_AFTER_LAYOUT_KEY,
  SPACE_SCENES_KEY,
} from './window-layouts.js';
import { initPowerTimerTopbar } from './power-timer.js';
import { initModuleBridge } from './module-bridge.js';
import { openQuickToolModal, isQuickToolModalType } from './tool-modal.js';
import {
  getCurrentSurfaceShell,
  initSurface,
  mountSurfaceSettingsSection,
  normalizeSurfaceShell,
  syncSurfaceForSpace,
} from './surface.js';
import {
  initI18n,
  getLang,
  t,
  setLanguage,
  applyTranslations,
  onLanguageChange,
  localizeAudioDeviceName,
} from './i18n.js';
import {
  initWorkspaceGrid,
  syncSpaceWidgets,
  disposeSpaceGrid,
  getSpaceWidgetTypes,
  triggerSpaceRoutine,
  openSpaceRoutineSettings,
  getSpaceRoutineSummary,
} from './workspace-grid.js';
import {
  SPACES_STORAGE_KEY,
  ensureSpacesMigrated,
  saveSpaces,
  getSpaceDisplayName,
  isPureGamesSpace,
  createSpaceIconSvg,
  resolveValidActiveSpaceId,
  createSpaceRecord,
  renameSpace,
  updateSpaceIcon,
  updateSpaceWidgets,
  moveSpaceByDelta,
  moveSpaceToIndex,
  deleteSpaceRecord,
  removeSpaceAppsData,
} from './spaces.js';
import {
  openCreateSpaceModal,
  openSpaceIconModal,
  openSpaceWidgetsModal,
  openDeleteSpaceModal,
  showSpaceContextMenu,
  closeSpaceContextMenu,
  attachDockTabDragController,
} from './spaces-ui.js';

const CUSTOM_SPACES_KEY = 'slate_custom_spaces';
const LAST_WORKSPACE_KEY = 'slate_last_workspace';
const SETTINGS_KEY = 'slate_settings';
const SPACE_THEMES_KEY = 'slate_space_themes';

document.addEventListener('DOMContentLoaded', async () => {
  initDiagnosticsLogger();
  const tauriInvoke = (cmd, args = {}) => {
    const fn = window.__TAURI__?.core?.invoke;
    return typeof fn === 'function' ? fn(cmd, args) : Promise.resolve(null);
  };
  let activeSpaceId = 'games';
  let currentSpaces = [];
  let suppressWidgetsSync = false;
  const storageSyncInit = await initStorageSync();
  // Capture before space migration writes default slate_spaces_v2 / slate_workspace_* keys on a fresh install.
  const hasExistingUserProfileAtBoot = (() => {
    try {
      const staticKeys = [
        LAST_WORKSPACE_KEY,
        SPACES_STORAGE_KEY,
        CUSTOM_SPACES_KEY,
        SPACE_THEMES_KEY,
        'slate_custom_games',
        HABITS_STORAGE_KEY,
        SCHEDULE_STORAGE_KEY,
        LINKS_STORAGE_KEY,
        'slate_apps_v1',
        WINDOW_LAYOUTS_KEY,
      ];
      if (staticKeys.some((k) => localStorage.getItem(k) !== null)) return true;
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k && k.startsWith('slate_workspace_')) return true;
      }
    } catch {
      // ignore storage errors
    }
    return false;
  })();

  const isFreshInstall = !storageSyncInit?.hadExistingDataFile && !hasExistingUserProfileAtBoot;

  await initI18n();
  currentSpaces = await ensureSpacesMigrated(tauriInvoke, undefined, { isFreshInstall });
  activeSpaceId = resolveValidActiveSpaceId(localStorage.getItem(LAST_WORKSPACE_KEY), currentSpaces);

  applyTranslations(document);
  if (storageSyncInit?.recoveredFromBackup) {
    setTimeout(() => {
      tauriInvoke('push_island_notification', {
        payload: {
          id: 'storage-recovered',
          kind: 'info',
          title: t('storage.recoveredToastTitle'),
          subtitle: t('storage.recoveredToastSub'),
          urgency: 'normal',
          durationMs: 6000,
          sound: 'normal',
          interactive: false,
          actions: [],
        },
      }).catch(() => {});
    }, 1200);
  }
  syncDropStudioSaveDir(tauriInvoke);
  const clockEl = document.getElementById('system-clock');
  const prevBtn = document.getElementById('btn-prev');
  const playBtn = document.getElementById('btn-play');
  const nextBtn = document.getElementById('btn-next');
  const trackTitleEl = document.getElementById('track-title');
  const trackArtistEl = document.getElementById('track-artist');
  const topSourcesEl = document.getElementById('top-audio-sources');
  const muteBtn = document.getElementById('btn-mute');
  const topVolSlider = document.getElementById('top-volume');
  const audioMixerBtn = document.getElementById('btn-audio-mixer');
  const audioMixerEl = document.getElementById('topbar-audio-mixer');
  const mixerAutoBtn = document.getElementById('mixer-mode-auto');
  const mixerSystemBtn = document.getElementById('mixer-mode-system');
  const mixerMasterMuteBtn = document.getElementById('mixer-master-mute');
  const mixerMasterSlider = document.getElementById('mixer-master-slider');
  const mixerMasterPctEl = document.getElementById('mixer-master-pct');
  const mixerAppsListEl = document.getElementById('mixer-apps-list');
  const mixerHiddenSectionEl = document.getElementById('mixer-hidden-section');
  const mixerHiddenToggleBtn = document.getElementById('mixer-hidden-toggle');
  const mixerHiddenLabelEl = document.getElementById('mixer-hidden-label');
  const mixerHiddenListEl = document.getElementById('mixer-hidden-list');
  const musicPlayerEl = document.getElementById('music-player');
  const audioDevBtn = document.getElementById('btn-audio-device');
  const audioDevLabelEl = document.getElementById('audio-device-label');
  const topMicBtn = document.getElementById('btn-mic-mute');
  let lastTopMicStatus = { available: true, muted: false, deviceName: null };
  const keepAwakeBtn = document.getElementById('btn-keep-awake');
  const keepAwakeLabelEl = document.getElementById('keep-awake-label');
  const KEEP_AWAKE_CYCLE = ['off', '30m', '1h', '2h', 'indefinite'];
  let lastKeepAwakeState = { active: false, mode: 'off', expiresAtMs: null };
  let keepAwakeTickTimer = null;
  const topbarMoreBtn = document.getElementById('topbar-more-btn');
  const topbarMoreMenuEl = document.getElementById('topbar-more-menu');
  const quickToolsBtn = document.getElementById('btn-quick-tools');
  const quickToolsMenuEl = document.getElementById('topbar-quick-tools-menu');
  const themeBtn = document.getElementById('btn-space-theme');
  const sessionsBtn = document.getElementById('btn-sessions');
  const updateReadyBtn = document.getElementById('btn-update-ready');
  const updateBannerEl = document.getElementById('update-banner-toast');
  const updateBannerTitleEl = document.getElementById('update-banner-title');
  const updateBannerNotesEl = document.getElementById('update-banner-notes');
  const updateBannerErrorEl = document.getElementById('update-banner-error');
  const updateBannerProgEl = document.getElementById('update-banner-progress');
  const updateBannerProgFillEl = document.getElementById('update-banner-progress-fill');
  const updateBannerProgTextEl = document.getElementById('update-banner-progress-text');
  const updateBannerInstallBtn = document.getElementById('update-banner-install');
  const updateBannerLaterBtn = document.getElementById('update-banner-later');
  const updateBannerCloseBtn = document.getElementById('update-banner-close');
  const settingsBtn = document.getElementById('btn-settings');
  const windowCloseBtn = document.getElementById('btn-window-close');
  const widgetsDrawerBtn = document.getElementById('btn-widgets-drawer');
  const sceneGroupEl = document.getElementById('topbar-scene-group');
  const topScenePrimaryBtn = document.getElementById('btn-topbar-scene-primary');
  const topSceneMoreBtn = document.getElementById('btn-topbar-scene-more');
  const routineGroupEl = document.getElementById('topbar-routine-group');
  const topRoutineRunBtn = document.getElementById('btn-topbar-routine-run');
  const topRoutineCfgBtn = document.getElementById('btn-topbar-routine-config');
  const windowLayoutsBtn = document.getElementById('btn-window-layouts');
  const appShell = document.querySelector('.app-shell');
  const dockNav = document.getElementById('dock-nav');
  const spacesTrack = document.getElementById('spaces-track') || dockNav;
  if (spacesTrack) {
    attachHorizontalScroll(spacesTrack, {
      skipSelector:
        'input, textarea, select, [contenteditable], [draggable="true"], [data-tauri-drag-region], .dock-btn',
    });
  }
  const aiProviderTabsEl = document.querySelector('.ai-provider-tabs');
  if (aiProviderTabsEl) attachHorizontalScroll(aiProviderTabsEl);
  const dockPillEl = document.getElementById('dock-active-pill');
  const btnAddSpace = document.getElementById('btn-add-space');
  const workspaceArea = document.querySelector('.workspace-area');

  let isMainSleeping = false;
  let clockIntervalId = null;
  let lastUpdateCheckAt = Date.now();

  // --- Индивидуальные обои и акцентный цвет (инициализируем ДО первого рендера вкладок) ---
  const ACCENT_PRESETS = [
    { key: 'theme.accentIndigo', hex: '#6366f1' },
    { key: 'theme.accentCyan', hex: '#06b6d4' },
    { key: 'theme.accentEmerald', hex: '#10b981' },
    { key: 'theme.accentAmber', hex: '#f59e0b' },
    { key: 'theme.accentRose', hex: '#f43f5e' },
    { key: 'theme.accentViolet', hex: '#a855f7' },
    { key: 'theme.accentCrimson', hex: '#ec4899' },
    { key: 'theme.accentSteel', hex: '#64748b' },
  ];

  const GRADIENT_PRESETS = [
    {
      id: 'slate',
      key: 'theme.gradSlate',
      css: 'radial-gradient(ellipse 80% 50% at 50% -10%, rgba(99, 102, 241, 0.26), transparent 65%), linear-gradient(160deg, #13192c 0%, #0b0d12 100%)',
    },
    {
      id: 'cosmos',
      key: 'theme.gradCosmos',
      css: 'radial-gradient(circle at 20% 20%, rgba(56, 189, 248, 0.22), transparent 52%), radial-gradient(circle at 82% 76%, rgba(139, 92, 246, 0.22), transparent 55%), linear-gradient(160deg, #0b1120 0%, #070910 100%)',
    },
    {
      id: 'neon-forest',
      key: 'theme.gradNeonForest',
      css: 'radial-gradient(circle at 24% 20%, rgba(16, 185, 129, 0.24), transparent 56%), linear-gradient(165deg, #0b1b16 0%, #070c0a 100%)',
    },
    {
      id: 'cyber-sunset',
      key: 'theme.gradCyberSunset',
      css: 'radial-gradient(circle at 75% 18%, rgba(244, 63, 94, 0.24), transparent 54%), radial-gradient(circle at 22% 82%, rgba(245, 158, 11, 0.18), transparent 55%), linear-gradient(160deg, #1c101a 0%, #0b0d12 100%)',
    },
    {
      id: 'graphite-ice',
      key: 'theme.gradGraphiteIce',
      css: 'radial-gradient(circle at 50% 0%, rgba(100, 116, 139, 0.28), transparent 62%), linear-gradient(180deg, #151b26 0%, #0a0c10 100%)',
    },
    {
      id: 'dark-amethyst',
      key: 'theme.gradDarkAmethyst',
      css: 'radial-gradient(circle at 72% 24%, rgba(168, 85, 247, 0.26), transparent 58%), linear-gradient(160deg, #191029 0%, #0b0a12 100%)',
    },
  ];

  const GLOBAL_WALLPAPER_ID = '__global__';
  const wallpaperLayerA = document.getElementById('workspace-wallpaper-layer');
  const wallpaperLayerB = document.getElementById('workspace-wallpaper-layer-b');
  const wallpaperDimEl = document.getElementById('workspace-wallpaper-dim');
  const wpLayers = [wallpaperLayerA, wallpaperLayerB].filter(Boolean);
  let activeWpSlot = 0;
  let currentBgKey = '';
  let wallpaperCacheRev = 0;
  const wallpaperCache = new Map();

  function setWallpaperCache(spaceKey, dataUrl) {
    wallpaperCacheRev += 1;
    wallpaperCache.set(spaceKey, { dataUrl: dataUrl || '', rev: wallpaperCacheRev });
  }

  function clearNonGlobalWallpaperCache() {
    for (const key of Array.from(wallpaperCache.keys())) {
      if (key !== GLOBAL_WALLPAPER_ID) wallpaperCache.delete(key);
    }
  }

  function loadAllSpaceThemes() {
    try {
      const raw = localStorage.getItem(SPACE_THEMES_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveAllSpaceThemes(all) {
    try {
      localStorage.setItem(SPACE_THEMES_KEY, JSON.stringify(all));
      window.__slateFlushStorage?.();
    } catch {
      // ignore storage failure
    }
  }

  function hasSpaceWallpaperOverride(raw) {
    if (raw && typeof raw.wallpaperOverride === 'boolean') return raw.wallpaperOverride;
    return Boolean(raw && (raw.bgType === 'gradient' || raw.bgType === 'image'));
  }

  function extractWallpaperFields(src) {
    const bgType =
      src?.bgType === 'gradient' || src?.bgType === 'image' ? src.bgType : 'default';
    const gradientId = GRADIENT_PRESETS.some((g) => g.id === src?.gradientId)
      ? src.gradientId
      : 'slate';
    const dim = Number.isFinite(Number(src?.dim)) ? Math.max(0, Math.min(85, Number(src.dim))) : 45;
    const blur = Number.isFinite(Number(src?.blur)) ? Math.max(0, Math.min(24, Number(src.blur))) : 4;
    return { bgType, gradientId, dim, blur, hasImage: Boolean(src?.hasImage) };
  }

  function getSpaceTheme(spaceId) {
    const all = loadAllSpaceThemes();
    const raw = all[spaceId];
    const globalRaw = all[GLOBAL_WALLPAPER_ID];
    const hex = typeof raw?.accent === 'string' && /^#[0-9a-f]{6}$/i.test(raw.accent)
      ? raw.accent
      : '#6366f1';
    const usesOverride = hasSpaceWallpaperOverride(raw);
    const bgSrc = usesOverride ? raw : (globalRaw || raw);
    const bg = extractWallpaperFields(bgSrc);
    const wallpaperSpaceId = usesOverride ? spaceId : (globalRaw ? GLOBAL_WALLPAPER_ID : spaceId);
    const surfaceShell = normalizeSurfaceShell(raw?.surfaceShell);
    return {
      accent: hex,
      ...bg,
      surfaceShell,
      wallpaperOverride: usesOverride,
      wallpaperSpaceId,
    };
  }

  initSurface({ windowKind: 'main' }).then(() => {
    syncSurfaceForSpace(getSpaceTheme(activeSpaceId).surfaceShell);
  });

  function setSpaceTheme(spaceId, nextTheme) {
    const all = loadAllSpaceThemes();
    const existing = all[spaceId] && typeof all[spaceId] === 'object' ? all[spaceId] : {};
    const copy = { ...existing, ...nextTheme };
    delete copy.wallpaperSpaceId;
    all[spaceId] = copy;
    saveAllSpaceThemes(all);
  }

  function setGlobalWallpaper(bgFields) {
    const all = loadAllSpaceThemes();
    all[GLOBAL_WALLPAPER_ID] = extractWallpaperFields(bgFields);
    const knownSpaceIds = new Set(Object.keys(all));
    ['games', 'study', 'work'].forEach((id) => knownSpaceIds.add(id));
    loadCustomSpaces().forEach((s) => {
      if (s?.id) knownSpaceIds.add(s.id);
    });
    for (const k of knownSpaceIds) {
      if (k === GLOBAL_WALLPAPER_ID) continue;
      if (all[k] && typeof all[k] === 'object') {
        all[k].wallpaperOverride = false;
        delete all[k].bgType;
        delete all[k].gradientId;
        delete all[k].dim;
        delete all[k].blur;
        delete all[k].hasImage;
      }
    }
    saveAllSpaceThemes(all);
  }

  function hexToRgbTuple(hex) {
    const clean = hex.replace('#', '');
    const r = parseInt(clean.slice(0, 2), 16) || 99;
    const g = parseInt(clean.slice(2, 4), 16) || 102;
    const b = parseInt(clean.slice(4, 6), 16) || 241;
    return `${r}, ${g}, ${b}`;
  }

  let lastEmittedIslandAccent = '';
  let wpCrossfadeGen = 0;
  let wpCrossfadeTimer = null;

  async function applySpaceTheme(spaceId) {
    const theme = getSpaceTheme(spaceId);
    const rgb = hexToRgbTuple(theme.accent);
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty('--accent', theme.accent);
    rootStyle.setProperty('--accent-rgb', rgb);
    rootStyle.setProperty('--accent-soft', `rgba(${rgb}, 0.22)`);
    rootStyle.setProperty('--accent-glow', `rgba(${rgb}, 0.45)`);
    syncSurfaceForSpace(theme.surfaceShell);
    if (theme.accent && theme.accent.toLowerCase() !== lastEmittedIslandAccent) {
      lastEmittedIslandAccent = theme.accent.toLowerCase();
      window.__TAURI__?.event
        ?.emit?.('slate://theme-accent-changed', { spaceId, accent: theme.accent })
        ?.catch?.(() => {});
    }

    if (wpLayers.length === 0 || !wallpaperDimEl) return;

    const fadeToDefault = () => {
      wpCrossfadeGen += 1;
      if (wpCrossfadeTimer !== null) {
        clearTimeout(wpCrossfadeTimer);
        wpCrossfadeTimer = null;
      }
      currentBgKey = '';
      wpLayers.forEach((layer) => {
        layer.style.opacity = '0';
      });
      wallpaperDimEl.style.background = 'rgba(8, 10, 16, 0)';
    };

    const showCrossfade = (bgImageCss, bgKey) => {
      wallpaperDimEl.style.background = `rgba(8, 10, 16, ${(theme.dim / 100).toFixed(2)})`;

      if (bgKey === currentBgKey || wpLayers.length === 1) {
        const cur = wpLayers[activeWpSlot];
        if (cur.style.backgroundImage !== bgImageCss) cur.style.backgroundImage = bgImageCss;
        cur.style.filter = `blur(${theme.blur}px)`;
        cur.style.opacity = '1';
        currentBgKey = bgKey;
        return;
      }

      const gen = ++wpCrossfadeGen;
      if (wpCrossfadeTimer !== null) {
        clearTimeout(wpCrossfadeTimer);
        wpCrossfadeTimer = null;
      }

      const prevSlot = activeWpSlot;
      const nextSlot = 1 - activeWpSlot;
      const nextLayer = wpLayers[nextSlot];
      const prevLayer = wpLayers[prevSlot];

      nextLayer.style.transition = 'none';
      nextLayer.style.opacity = '0';
      nextLayer.style.backgroundImage = bgImageCss;
      nextLayer.style.filter = `blur(${theme.blur}px)`;
      if (wallpaperDimEl?.parentElement && nextLayer.nextElementSibling !== wallpaperDimEl) {
        wallpaperDimEl.parentElement.insertBefore(nextLayer, wallpaperDimEl);
      }
      void nextLayer.offsetWidth;
      nextLayer.style.transition = '';

      // Keep prevLayer fully opaque underneath until nextLayer reaches opacity 1 (zero alpha dip).
      if (currentBgKey) prevLayer.style.opacity = '1';
      nextLayer.style.opacity = '1';

      activeWpSlot = nextSlot;
      currentBgKey = bgKey;

      wpCrossfadeTimer = setTimeout(() => {
        wpCrossfadeTimer = null;
        if (gen !== wpCrossfadeGen) return;
        prevLayer.style.transition = 'none';
        prevLayer.style.opacity = '0';
        void prevLayer.offsetWidth;
        prevLayer.style.transition = '';
      }, 400);
    };

    if (theme.bgType === 'default') {
      fadeToDefault();
      return;
    }

    if (theme.bgType === 'gradient') {
      const preset = GRADIENT_PRESETS.find((g) => g.id === theme.gradientId) || GRADIENT_PRESETS[0];
      showCrossfade(preset.css, `grad:${preset.id}`);
      return;
    }

    // Image background
    const wpId = theme.wallpaperSpaceId || spaceId;
    let cached = wallpaperCache.get(wpId);
    if (cached === undefined) {
      const loadedRaw = await tauriInvoke('load_space_wallpaper', { spaceId: wpId }).catch(() => null);
      const loaded = resolveMediaRef(loadedRaw);
      setWallpaperCache(wpId, loaded);
      cached = wallpaperCache.get(wpId);
    }

    if (spaceId !== activeSpaceId) return;

    if (!cached?.dataUrl) {
      fadeToDefault();
      return;
    }

    showCrossfade(`url("${cached.dataUrl}")`, `img:${wpId}:${cached.rev}`);
  }

  let wsTransitionTimer = null;
  const WS_TRANSITION_CLASSES = [
    'is-leaving-left',
    'is-leaving-right',
    'is-entering-from-right',
    'is-entering-from-left',
  ];

  const getSpaceById = (spaceId) => currentSpaces.find((s) => s.id === spaceId) || null;

  const syncTopRoutineTooltip = (spaceId = activeSpaceId) => {
    if (!topRoutineRunBtn) return;
    const sp = getSpaceById(spaceId);
    if (!sp || isPureGamesSpace(sp)) return;
    const { actionCount } = getSpaceRoutineSummary(spaceId);
    topRoutineRunBtn.title =
      actionCount > 0
        ? t('routines.runTooltipCount', { count: actionCount })
        : t('topbar.routineRunTitle');
  };

  let sceneFeedbackTimer = null;
  let sceneMenuEl = null;
  let sceneMenuOutsideHandler = null;

  const closeSceneMenu = (silent = false) => {
    if (!sceneMenuEl) return;
    sceneMenuEl.remove();
    sceneMenuEl = null;
    if (sceneMenuOutsideHandler) {
      window.removeEventListener('pointerdown', sceneMenuOutsideHandler, true);
      sceneMenuOutsideHandler = null;
    }
    topSceneMoreBtn?.classList.remove('is-open');
    topSceneMoreBtn?.setAttribute('aria-expanded', 'false');
    if (!silent) window.syncWebviewModalOverlay?.();
  };

  const syncTopbarScene = (spaceId = activeSpaceId) => {
    if (!sceneGroupEl || !topScenePrimaryBtn || !topSceneMoreBtn) return;
    const sp = getSpaceById(spaceId);
    const isPureGames = !sp || isPureGamesSpace(sp);
    sceneGroupEl.hidden = isPureGames;
    if (isPureGames) {
      closeSceneMenu(true);
      return;
    }
    const scene = loadSpaceScene(spaceId);
    const { actionCount } = getSpaceRoutineSummary(spaceId);
    const winCount = scene ? scene.slots.length : 0;
    const totalCount = winCount + (Number(actionCount) || 0);
    if (sceneFeedbackTimer !== null) return;
    topSceneMoreBtn.title = t('topbar.sceneMoreTitle');
    topSceneMoreBtn.setAttribute('aria-label', t('topbar.sceneMoreTitle'));
    if (totalCount > 0) {
      const apps = scene ? describeSpaceSceneApps(scene) : '';
      const tipParts = [];
      if (winCount > 0) tipParts.push(t('topbar.sceneFocusTitle', { apps: apps || String(winCount) }));
      if (actionCount > 0) tipParts.push(t('routines.runTooltipCount', { count: actionCount }));
      topScenePrimaryBtn.classList.add('has-scene');
      topScenePrimaryBtn.textContent = t('topbar.sceneUnifiedRun', { count: totalCount });
      topScenePrimaryBtn.title = tipParts.join(' · ');
    } else {
      topScenePrimaryBtn.classList.remove('has-scene');
      topScenePrimaryBtn.textContent = t('topbar.sceneUnifiedSetup');
      topScenePrimaryBtn.title = t('topbar.sceneUnifiedSetupTitle');
    }
  };

  const showSceneFeedback = (text) => {
    if (!topScenePrimaryBtn) return;
    if (sceneFeedbackTimer !== null) clearTimeout(sceneFeedbackTimer);
    topScenePrimaryBtn.classList.add('is-feedback');
    topScenePrimaryBtn.textContent = text;
    sceneFeedbackTimer = setTimeout(() => {
      sceneFeedbackTimer = null;
      topScenePrimaryBtn.classList.remove('is-feedback');
      syncTopbarScene(activeSpaceId);
    }, 1500);
  };

  const captureCurrentSpaceScene = async (spaceId = activeSpaceId) => {
    try {
      const { count } = await captureSpaceSceneOneClick(spaceId, tauriInvoke);
      if (count > 0) {
        showSceneFeedback(t('topbar.sceneSavedFeedback', { count }));
      } else {
        showSceneFeedback(t('topbar.sceneEmptyFeedback'));
      }
    } catch {
      showSceneFeedback(t('topbar.sceneEmptyFeedback'));
    }
  };

  const syncTopbarForSpace = (spaceId) => {
    const sp = getSpaceById(spaceId);
    const isPureGames = !sp || isPureGamesSpace(sp);
    if (routineGroupEl) routineGroupEl.hidden = true;
    if (widgetsDrawerBtn) widgetsDrawerBtn.hidden = isPureGames;
    if (windowLayoutsBtn) windowLayoutsBtn.hidden = true;
    syncTopbarScene(spaceId);
    syncTopRoutineTooltip(spaceId);
  };

  const syncDockOverflowState = () => {
    if (!dockNav || !spacesTrack) return;
    if (
      dockNav.classList.contains('is-tab-dragging') ||
      spacesTrack.classList.contains('is-tab-dragging')
    ) {
      return;
    }
    const maxScroll = Math.max(0, spacesTrack.scrollWidth - spacesTrack.clientWidth);
    const overflowing = maxScroll > 2;
    dockNav.classList.toggle('is-overflowing', overflowing);
    spacesTrack.classList.toggle('is-scrolled-left', overflowing && spacesTrack.scrollLeft > 2);
    spacesTrack.classList.toggle(
      'is-scrolled-right',
      overflowing && spacesTrack.scrollLeft < maxScroll - 2,
    );
  };

  const syncDockPill = (immediate = false) => {
    if (!dockPillEl || !spacesTrack) return;
    const activeBtn = spacesTrack.querySelector('.dock-btn.active');
    if (!activeBtn || activeBtn.offsetWidth <= 0) {
      dockPillEl.style.opacity = '0';
      return;
    }

    if (immediate) {
      dockPillEl.style.transition = 'none';
    }
    dockPillEl.style.width = `${activeBtn.offsetWidth}px`;
    dockPillEl.style.transform = `translateX(${activeBtn.offsetLeft}px)`;
    dockPillEl.style.opacity = '1';
    if (immediate) {
      void dockPillEl.offsetWidth;
      dockPillEl.style.transition = '';
    }
  };

  const ensureSpaceSection = (space) => {
    let section = Array.from(workspaceArea.querySelectorAll('.workspace-view')).find(
      (v) => v.dataset.space === space.id,
    );
    if (!section) {
      section = document.createElement('section');
      section.className = 'workspace-view';
      section.dataset.space = space.id;
      const gridDiv = document.createElement('div');
      gridDiv.className = 'empty-grid';
      gridDiv.id = `grid-${space.id}`;
      section.appendChild(gridDiv);
      workspaceArea.appendChild(section);
    }
    return section;
  };

  const syncSpaceViewMode = (space, { mountActiveGames = false } = {}) => {
    if (!space) return;
    ensureSpaceSection(space);
    const gridEl = document.getElementById(`grid-${space.id}`);
    if (!gridEl) return;

    if (isPureGamesSpace(space)) {
      disposeSpaceGrid(space.id);
      gridEl.className = 'empty-grid games-pure-host';
      if (mountActiveGames && !isMainSleeping) {
        mountGamesModule(gridEl);
      }
      return;
    }

    detachGamesModuleFrom(gridEl);
    initWorkspaceGrid(space.id, { initialWidgets: space.widgets, airyStarter: isFreshInstall });
  };

  const switchWorkspace = (spaceId, options = { animate: true }) => {
    const targetSpace = getSpaceById(spaceId);
    if (!targetSpace) return;
    const dockButtons = Array.from(dockNav.querySelectorAll('.dock-btn'));
    const targetBtn = dockButtons.find((b) => b.dataset.target === spaceId);
    const allViews = Array.from(workspaceArea.querySelectorAll('.workspace-view'));
    const targetView = allViews.find((v) => v.dataset.space === spaceId);
    if (!targetBtn || !targetView) return;

    const prevSpaceId = activeSpaceId;
    const prevView = allViews.find((v) => v.dataset.space === prevSpaceId);

    if (prevSpaceId === spaceId && targetView.classList.contains('active')) {
      dockButtons.forEach((btn) => btn.classList.toggle('active', btn === targetBtn));
      syncDockPill(true);
      targetBtn.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'auto' });
      syncDockOverflowState();
      syncTopbarForSpace(spaceId);
      applySpaceTheme(spaceId);
      if (isPureGamesSpace(targetSpace) && !isMainSleeping) {
        mountGamesModule(document.getElementById(`grid-${spaceId}`));
      }
      return;
    }

    const prevIndex = dockButtons.findIndex((b) => b.dataset.target === prevSpaceId);
    const nextIndex = dockButtons.findIndex((b) => b.dataset.target === spaceId);

    if (wsTransitionTimer !== null) {
      clearTimeout(wsTransitionTimer);
      wsTransitionTimer = null;
    }

    allViews.forEach((view) => {
      view.classList.remove(...WS_TRANSITION_CLASSES);
      if (view !== prevView && view !== targetView) {
        view.classList.remove('active');
      }
    });

    dockButtons.forEach((btn) => btn.classList.toggle('active', btn === targetBtn));
    const shouldAnimate = Boolean(
      options?.animate !== false &&
        prevView &&
        prevView !== targetView &&
        !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    );

    syncDockPill(!shouldAnimate);
    targetBtn.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: shouldAnimate ? 'smooth' : 'auto' });
    syncDockOverflowState();
    requestAnimationFrame(() => {
      targetBtn.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: shouldAnimate ? 'smooth' : 'auto' });
      syncDockOverflowState();
    });

    activeSpaceId = spaceId;
    localStorage.setItem(LAST_WORKSPACE_KEY, spaceId);
    syncTopbarForSpace(spaceId);
    applySpaceTheme(spaceId);
    if (isPureGamesSpace(targetSpace) && !isMainSleeping) {
      mountGamesModule(document.getElementById(`grid-${spaceId}`));
    }

    window.dispatchEvent(
      new CustomEvent('slate:workspace-changed', {
        detail: { spaceId, animated: shouldAnimate },
      }),
    );

    if (!shouldAnimate) {
      allViews.forEach((view) => {
        view.classList.toggle('active', view === targetView);
      });
      window.dispatchEvent(new CustomEvent('slate:layout-changed'));
      return;
    }

    const dir = nextIndex >= prevIndex ? 1 : -1;
    prevView.classList.remove('active');
    prevView.classList.add(dir > 0 ? 'is-leaving-left' : 'is-leaving-right');

    targetView.classList.add('active', dir > 0 ? 'is-entering-from-right' : 'is-entering-from-left');

    wsTransitionTimer = setTimeout(() => {
      wsTransitionTimer = null;
      Array.from(workspaceArea.querySelectorAll('.workspace-view')).forEach((view) => {
        view.classList.remove(...WS_TRANSITION_CLASSES);
        if (view !== targetView) view.classList.remove('active');
      });
      window.dispatchEvent(
        new CustomEvent('slate:workspace-transition-end', { detail: { spaceId } }),
      );
      window.dispatchEvent(new CustomEvent('slate:layout-changed'));
    }, 270);
  };

  const startInlineRename = (spaceId) => {
    const space = getSpaceById(spaceId);
    if (!space || !dockNav) return;
    const btn = Array.from(dockNav.querySelectorAll('.dock-btn')).find(
      (b) => b.dataset.target === spaceId,
    );
    if (!btn || btn.querySelector('.dock-space-input')) return;
    const labelSpan = btn.querySelector('.dock-space-name');
    if (!labelSpan) return;

    const currentName = getSpaceDisplayName(space);
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'dock-space-input';
    input.maxLength = 24;
    input.value = currentName;

    labelSpan.style.display = 'none';
    btn.insertBefore(input, labelSpan);
    input.focus();
    input.select();

    let finished = false;
    const finish = (commit) => {
      if (finished) return;
      finished = true;
      const nextName = input.value.trim().slice(0, 24);
      if (commit && nextName && nextName !== currentName) {
        currentSpaces = saveSpaces(renameSpace(currentSpaces, spaceId, nextName));
        labelSpan.textContent = nextName;
      }
      input.remove();
      labelSpan.style.display = '';
      syncDockPill(false);
      syncDockOverflowState();
    };

    ['click', 'dblclick', 'mousedown', 'pointerdown'].forEach((evtName) => {
      input.addEventListener(evtName, (ev) => ev.stopPropagation());
    });
    input.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') {
        ev.preventDefault();
        finish(true);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('keyup', (ev) => {
      if (ev.key === ' ') {
        ev.preventDefault();
        ev.stopPropagation();
      }
    });
    input.addEventListener('blur', () => finish(true));
  };

  const applySpaceWidgetsChange = (spaceId, nextWidgets) => {
    const prev = getSpaceById(spaceId);
    if (!prev) return;
    const wasPureGames = isPureGamesSpace(prev);
    currentSpaces = saveSpaces(updateSpaceWidgets(currentSpaces, spaceId, nextWidgets));
    const updated = getSpaceById(spaceId);
    if (!updated) return;
    const nowPureGames = isPureGamesSpace(updated);

    if (wasPureGames !== nowPureGames) {
      if (!nowPureGames) {
        try {
          localStorage.removeItem('slate_workspace_' + spaceId);
        } catch {
          // ignore
        }
      }
      syncSpaceViewMode(updated, { mountActiveGames: activeSpaceId === spaceId });
      if (activeSpaceId === spaceId) {
        syncTopbarForSpace(spaceId);
        window.dispatchEvent(
          new CustomEvent('slate:workspace-changed', {
            detail: { spaceId, animated: false },
          }),
        );
      }
      return;
    }

    if (!nowPureGames) {
      suppressWidgetsSync = true;
      try {
        syncSpaceWidgets(spaceId, updated.widgets);
      } finally {
        suppressWidgetsSync = false;
      }
    }
  };

  const deleteSpaceById = (spaceId) => {
    if (currentSpaces.length <= 1) return;
    const idx = currentSpaces.findIndex((s) => s.id === spaceId);
    if (idx < 0) return;
    const wasActive = activeSpaceId === spaceId;

    const gridEl = document.getElementById(`grid-${spaceId}`);
    if (gridEl) detachGamesModuleFrom(gridEl);

    currentSpaces = saveSpaces(deleteSpaceRecord(currentSpaces, spaceId));
    try {
      localStorage.removeItem('slate_workspace_' + spaceId);
      removeSpaceAppsData(spaceId);
      const allThemes = loadAllSpaceThemes();
      if (allThemes[spaceId]) {
        delete allThemes[spaceId];
        saveAllSpaceThemes(allThemes);
      }
      wallpaperCache.delete(spaceId);
      tauriInvoke('clear_space_wallpaper', { spaceId }).catch(() => {});
    } catch (error) {
      console.warn('Slate: failed to clean up deleted space data', error);
    }

    const viewEl = Array.from(workspaceArea.querySelectorAll('.workspace-view')).find(
      (v) => v.dataset.space === spaceId,
    );
    viewEl?.remove();
    window.dispatchEvent(new CustomEvent('slate:workspace-removed', { detail: { spaceId } }));

    renderDockTabs();
    if (wasActive) {
      const nextTarget = currentSpaces[Math.min(idx, currentSpaces.length - 1)] || currentSpaces[0];
      if (nextTarget) switchWorkspace(nextTarget.id, { animate: false });
    } else {
      syncDockPill(false);
    }
  };

  const openCreateSpaceFlow = () => {
    closeSpaceContextMenu();
    openCreateSpaceModal({
      openSlateModal,
      getDisabledModules,
      onCreate: ({ name, icon, widgets }) => {
        const record = createSpaceRecord({ name, icon, widgets });
        currentSpaces = saveSpaces([...currentSpaces, record]);
        syncSpaceViewMode(record, { mountActiveGames: false });
        renderDockTabs();
        switchWorkspace(record.id);
      },
    });
  };

  const openIconModalForSpace = (spaceId) => {
    const space = getSpaceById(spaceId);
    if (!space) return;
    openSpaceIconModal({
      space,
      openSlateModal,
      onPick: (iconId) => {
        currentSpaces = saveSpaces(updateSpaceIcon(currentSpaces, spaceId, iconId));
        renderDockTabs();
      },
    });
  };

  const openConfigureWidgetsFlow = (spaceId) => {
    const space = getSpaceById(spaceId);
    if (!space || isPureGamesSpace(space)) return;
    openSpaceWidgetsModal({
      space,
      openSlateModal,
      getDisabledModules,
      onChange: (nextWidgets) => {
        applySpaceWidgetsChange(spaceId, nextWidgets);
      },
    });
  };

  const openDeleteSpaceFlow = (spaceId) => {
    const space = getSpaceById(spaceId);
    if (!space || currentSpaces.length <= 1) return;
    openDeleteSpaceModal({
      space,
      openSlateModal,
      onConfirm: () => deleteSpaceById(spaceId),
    });
  };

  const renderDockTabs = () => {
    if (!spacesTrack) return;
    Array.from(spacesTrack.querySelectorAll('.dock-btn')).forEach((b) => b.remove());

    currentSpaces.forEach((space, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `dock-btn${space.id === activeSpaceId ? ' active' : ''}`;
      btn.dataset.target = space.id;

      const iconWrap = document.createElement('span');
      iconWrap.className = 'dock-space-icon';
      iconWrap.appendChild(createSpaceIconSvg(space.icon, 14));

      const labelSpan = document.createElement('span');
      labelSpan.className = 'dock-space-name';
      labelSpan.textContent = getSpaceDisplayName(space);

      btn.append(iconWrap, labelSpan);

      btn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const freshIndex = currentSpaces.findIndex((s) => s.id === space.id);
        const liveSpace = getSpaceById(space.id) || space;
        showSpaceContextMenu({
          event: e,
          space: liveSpace,
          index: freshIndex >= 0 ? freshIndex : idx,
          total: currentSpaces.length,
          canConfigureWidgets: !isPureGamesSpace(liveSpace),
          onRename: () => startInlineRename(space.id),
          onChangeIcon: () => openIconModalForSpace(space.id),
          onConfigureWidgets: () => openConfigureWidgetsFlow(space.id),
          onMoveLeft: () => {
            currentSpaces = saveSpaces(moveSpaceByDelta(currentSpaces, space.id, -1));
            renderDockTabs();
          },
          onMoveRight: () => {
            currentSpaces = saveSpaces(moveSpaceByDelta(currentSpaces, space.id, 1));
            renderDockTabs();
          },
          onDelete: () => openDeleteSpaceFlow(space.id),
        });
      });

      spacesTrack.appendChild(btn);
    });

    syncDockPill(true);
    syncDockOverflowState();
    requestAnimationFrame(syncDockOverflowState);
  };

  const updateClock = () => {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    clockEl.textContent = `${hh}:${mm}`;
  };

  updateClock();

  // Mount dynamic spaces from migrated/persisted spaces[]
  currentSpaces.forEach((space) => {
    syncSpaceViewMode(space, { mountActiveGames: space.id === activeSpaceId });
  });
  renderDockTabs();
  initAiDrawer(() => activeSpaceId);
  markStartupReady();

  // Activate resolved initial space
  switchWorkspace(activeSpaceId, { animate: false });

  if (spacesTrack) {
    spacesTrack.addEventListener('scroll', syncDockOverflowState, { passive: true });
  }
  window.addEventListener('resize', syncDockOverflowState);
  if (typeof ResizeObserver === 'function' && dockNav) {
    const dockRo = new ResizeObserver(() => {
      syncDockPill(false);
      syncDockOverflowState();
    });
    dockRo.observe(dockNav);
    if (spacesTrack && spacesTrack !== dockNav) dockRo.observe(spacesTrack);
  }

  initWidgetsDrawer(() => activeSpaceId);

  attachDockTabDragController({
    dockNav: spacesTrack,
    getSpaces: () => currentSpaces,
    onReorder: (fromIdx, toIdx) => {
      currentSpaces = saveSpaces(moveSpaceToIndex(currentSpaces, fromIdx, toIdx));
      renderDockTabs();
    },
    onSyncPill: (immediate) => {
      syncDockPill(immediate);
      syncDockOverflowState();
    },
  });

  topRoutineRunBtn?.addEventListener('click', () => {
    const sp = getSpaceById(activeSpaceId);
    if (sp && !isPureGamesSpace(sp)) {
      triggerSpaceRoutine(activeSpaceId, topRoutineRunBtn);
    }
  });

  const runUnifiedSpaceScene = async (spaceId = activeSpaceId) => {
    const sp = getSpaceById(spaceId);
    if (!sp || isPureGamesSpace(sp)) return;
    const scene = loadSpaceScene(spaceId);
    const { actionCount } = getSpaceRoutineSummary(spaceId);
    if (actionCount > 0) {
      await Promise.resolve(triggerSpaceRoutine(spaceId, topScenePrimaryBtn)).catch(() => {});
    }
    if (scene) {
      await applySpaceSceneOneClick(spaceId, tauriInvoke).catch(() => {});
    }
  };

  const openSceneMenu = () => {
    if (sceneMenuEl) {
      closeSceneMenu();
      return;
    }
    const sp = getSpaceById(activeSpaceId);
    if (!sp || isPureGamesSpace(sp) || !sceneGroupEl) return;
    closeMoreMenu(true);
    closeQuickToolsMenu(true);
    if (typeof isMixerOpen !== 'undefined' && isMixerOpen) {
      closeAudioMixer(true);
    }

    const scene = loadSpaceScene(activeSpaceId);
    const { actionCount } = getSpaceRoutineSummary(activeSpaceId);
    const winCount = scene ? scene.slots.length : 0;
    const hasAnything = winCount > 0 || actionCount > 0;

    const menu = document.createElement('div');
    menu.className = 'topbar-scene-menu';
    menu.setAttribute('role', 'menu');

    const addSep = () => {
      const sep = document.createElement('div');
      sep.className = 'space-context-sep';
      menu.appendChild(sep);
    };

    const addItem = (label, onClick, isDanger = false) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `topbar-scene-menu-item${isDanger ? ' is-danger' : ''}`;
      btn.textContent = label;
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeSceneMenu(false);
        onClick();
      });
      menu.appendChild(btn);
    };

    if (hasAnything) {
      addItem(t('topbar.sceneRunNowMenu'), () => {
        runUnifiedSpaceScene(activeSpaceId);
      });
      addSep();
    }

    addItem(
      scene
        ? t('topbar.sceneUpdateCountMenu', { count: winCount })
        : t('topbar.sceneCaptureWindowsMenu'),
      () => {
        captureCurrentSpaceScene(activeSpaceId);
      },
    );
    addItem(
      actionCount > 0
        ? t('topbar.sceneAutorunCountMenu', { count: actionCount })
        : t('topbar.sceneAutorunMenu'),
      () => {
        openSpaceRoutineSettings(activeSpaceId);
      },
    );
    addItem(t('topbar.sceneConfigureMenu'), () => {
      openWindowLayoutsModal();
    });
    if (scene) {
      addSep();
      addItem(
        t('topbar.sceneClearMenu'),
        () => {
          clearSpaceScene(activeSpaceId);
          syncTopbarScene(activeSpaceId);
        },
        true,
      );
    }

    const rect = sceneGroupEl.getBoundingClientRect();
    menu.style.top = `${Math.round(rect.bottom + 8)}px`;
    menu.style.right = `${Math.max(8, Math.round(window.innerWidth - rect.right))}px`;
    document.body.appendChild(menu);
    sceneMenuEl = menu;
    topSceneMoreBtn?.classList.add('is-open');
    topSceneMoreBtn?.setAttribute('aria-expanded', 'true');
    window.syncWebviewModalOverlay?.();

    sceneMenuOutsideHandler = (ev) => {
      if (!menu.contains(ev.target) && !sceneGroupEl.contains(ev.target)) {
        closeSceneMenu();
      }
    };
    window.addEventListener('pointerdown', sceneMenuOutsideHandler, true);
  };

  topScenePrimaryBtn?.addEventListener('click', async (e) => {
    const sp = getSpaceById(activeSpaceId);
    if (!sp || isPureGamesSpace(sp)) return;
    const scene = loadSpaceScene(activeSpaceId);
    const { actionCount } = getSpaceRoutineSummary(activeSpaceId);
    if (!scene && !(actionCount > 0)) {
      e.preventDefault();
      e.stopPropagation();
      openSceneMenu();
      return;
    }
    closeSceneMenu(false);
    await runUnifiedSpaceScene(activeSpaceId);
  });

  topSceneMoreBtn?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openSceneMenu();
  });

  window.addEventListener('slate:space-scene-changed', (e) => {
    if (!e.detail?.spaceId || e.detail.spaceId === activeSpaceId) {
      syncTopbarScene(activeSpaceId);
    }
  });

  window.addEventListener('storage', (e) => {
    if (e.key === SPACE_SCENES_KEY) {
      syncTopbarScene(activeSpaceId);
    }
  });

  topRoutineCfgBtn?.addEventListener('click', () => {
    const sp = getSpaceById(activeSpaceId);
    if (sp && !isPureGamesSpace(sp)) {
      openSpaceRoutineSettings(activeSpaceId);
    }
  });

  window.addEventListener('slate:routine-changed', (e) => {
    if (!e.detail?.spaceId || e.detail.spaceId === activeSpaceId) {
      syncTopRoutineTooltip(activeSpaceId);
      syncTopbarScene(activeSpaceId);
    }
  });

  window.addEventListener('slate:open-space-widgets-modal', (e) => {
    const targetId = e.detail?.spaceId || activeSpaceId;
    if (targetId) openConfigureWidgetsFlow(targetId);
  });

  window.addEventListener('slate:windows-updated', (e) => {
    if (suppressWidgetsSync) return;
    const spaceId = e.detail?.spaceId;
    if (!spaceId) return;
    const sp = getSpaceById(spaceId);
    if (!sp || isPureGamesSpace(sp)) return;
    const nextTypes = getSpaceWidgetTypes(spaceId);
    const same =
      nextTypes.length === sp.widgets.length &&
      nextTypes.every((tp, i) => tp === sp.widgets[i]);
    if (!same) {
      currentSpaces = saveSpaces(updateSpaceWidgets(currentSpaces, spaceId, nextTypes));
    }
  });

  dockNav.addEventListener('click', (e) => {
    const btn = e.target.closest('.dock-btn');
    if (btn) switchWorkspace(btn.dataset.target);
  });

  btnAddSpace?.addEventListener('click', openCreateSpaceFlow);

  // Global Ctrl+1 .. Ctrl+9 dynamic space switching according to current tab order.
  window.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    if (activeModalClose) return;
    const m = /^Digit([1-9])$/.exec(e.code || '');
    if (!m) return;
    const el = e.target;
    if (
      el &&
      (el.tagName === 'INPUT' ||
        el.tagName === 'TEXTAREA' ||
        el.tagName === 'SELECT' ||
        el.isContentEditable)
    ) {
      return;
    }
    const idx = Number(m[1]) - 1;
    const target = currentSpaces[idx];
    if (!target) return;
    e.preventDefault();
    switchWorkspace(target.id);
  });

  // --- Живой медиаплеер SMTC, системный звук и Динамический остров ----------
  let isDraggingTopVol = false;
  let audioSnapshotInFlight = false;
  let audioSnapshotQueued = false;
  let isMixerOpen = false;
  let mixerHideTimer = null;
  let isDraggingMasterMixer = false;
  let draggingMixerProc = null;
  let topAudioMode = 'auto'; // 'auto' | 'system' | 'pinned'
  let autoSelectedProcess = null;
  let pinnedAudioProcess = null;
  let lastTopMediaState = null;
  let lastMediaSessions = [];
  let lastAudioMixerState = null;
  let hiddenAudioApps = [];
  let hiddenAudioAppsSet = new Set();
  let isTopHiddenExpanded = false;
  let isPointerInTopMixer = false;
  let frozenTopMixerOrder = null;
  let topUnfreezeTimer = null;
  let activeModalClose = null;
  const mixerRowMap = new Map();
  const topDropsMap = new Map();
  const lastAudibleAt = new Map();
  const prevAudibleSet = new Set();
  const userSilencedApps = new Set();
  const userPausedApps = new Map();

  const AUDIBLE_HOLD_MS = 6000;
  const PAUSE_GRACE_MS = 1800;
  const UNFREEZE_DELAY_MS = 320;
  const MIXER_ANIM_MS = 220;
  const DROP_LEAVE_MS = 300;
  const PILL_ORDER_KEY = 'slate_audio_pill_order';
  const PILL_DRAG_THRESHOLD_PX = 5;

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

  const loadPillOrder = () => {
    try {
      const raw = localStorage.getItem(PILL_ORDER_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const seen = new Set();
      const out = [];
      for (const item of parsed) {
        const k = normalizeAudioKey(item);
        if (k && !seen.has(k)) {
          seen.add(k);
          out.push(k);
        }
      }
      return out;
    } catch {
      return [];
    }
  };

  let pillOrder = loadPillOrder();
  let pillDragState = null;
  let suppressPillClickUntil = 0;

  const savePillOrder = () => {
    try {
      localStorage.setItem(PILL_ORDER_KEY, JSON.stringify(pillOrder));
    } catch {
      // ignore storage errors
    }
  };

  const orderActiveSources = (sources) => {
    let changed = false;
    for (const s of sources) {
      const k = normalizeAudioKey(s.processName);
      if (k && !pillOrder.includes(k)) {
        pillOrder.push(k);
        changed = true;
      }
    }
    if (changed) savePillOrder();
    return [...sources].sort((a, b) => {
      const ia = pillOrder.indexOf(normalizeAudioKey(a.processName));
      const ib = pillOrder.indexOf(normalizeAudioKey(b.processName));
      return (ia === -1 ? Number.MAX_SAFE_INTEGER : ia) - (ib === -1 ? Number.MAX_SAFE_INTEGER : ib);
    });
  };

  const createEyeOffSvg = () => {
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

  const formatHiddenAppLabel = (key) => normalizeAudioKey(key) || String(key || '').trim();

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
      const msStem = stemAudioKey(m.appKey);
      return msStem === targetStem || normalizeAudioKey(m.appKey) === normalizeAudioKey(session.processName);
    }) || null;
  };

  const getVisibleSessions = (sessions) => {
    const list = Array.isArray(sessions) ? sessions : [];
    return list.filter((s) => !isAudioAppHidden(s));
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
    return {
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
    };
  };

  const createSpeakerSvg = (className, muted) => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', className);
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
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

  const setMuteIconBtnState = (btn, muted) => {
    if (!btn) return;
    btn.classList.toggle('is-muted', Boolean(muted));
    btn.dataset.muted = muted ? '1' : '0';
  };

  const shortenDeviceName = (name) => {
    const clean = localizeAudioDeviceName(String(name || '').trim());
    if (!clean) return '';
    const base = clean.split('(')[0].trim() || clean;
    return base.length > 12 ? base.slice(0, 12) + '…' : base;
  };

  const syncTopVolumeTooltips = (vol, muted, targetLabel) => {
    const label = `${targetLabel} · ${vol}%`;
    if (topVolSlider) {
      topVolSlider.title = t('audio.volumeTitle', { label });
    }
    if (muteBtn) {
      muteBtn.classList.toggle('is-muted', Boolean(muted || vol === 0));
      muteBtn.dataset.muted = muted ? '1' : '0';
      muteBtn.title = `${muted ? t('audio.unmute') : t('audio.mute')} (${label})`;
    }
  };

  const computeAutoActiveSources = (sessions) => {
    const now = Date.now();
    const list = getVisibleSessions(sessions);
    const present = new Set();
    const presentStems = new Set();

    for (const ms of lastMediaSessions) {
      if (!isAudioAppHidden(ms)) {
        presentStems.add(stemAudioKey(ms.appKey));
      }
    }

    for (const s of list) {
      present.add(s.processName);
      presentStems.add(stemAudioKey(s.processName));
      const matchedMs = findGsmtcForSession(s);
      const isPlayingNow = Boolean(s.mediaIsPlaying || matchedMs?.isPlaying);
      const pausedAt = userPausedApps.get(s.processName);
      if (pausedAt != null && isPlayingNow && now - pausedAt > PAUSE_GRACE_MS) {
        userPausedApps.delete(s.processName);
      }

      if (s.isAudible) {
        lastAudibleAt.set(s.processName, now);
        if (!prevAudibleSet.has(s.processName) && topAudioMode === 'auto' && !isDraggingTopVol) {
          autoSelectedProcess = s.processName;
        }
        prevAudibleSet.add(s.processName);
      } else {
        prevAudibleSet.delete(s.processName);
      }

      if (!s.muted && s.volume > 0 && userSilencedApps.has(s.processName)) {
        userSilencedApps.delete(s.processName);
      }
    }

    for (const proc of Array.from(userSilencedApps)) {
      if (!present.has(proc)) userSilencedApps.delete(proc);
    }
    for (const proc of Array.from(userPausedApps.keys())) {
      if (!present.has(proc) && !presentStems.has(stemAudioKey(proc))) {
        userPausedApps.delete(proc);
      }
    }
    for (const proc of Array.from(lastAudibleAt.keys())) {
      if (!present.has(proc)) lastAudibleAt.delete(proc);
    }

    const filtered = list.filter((s) => {
      if (s.isAudible) return true;
      if (s.isStateActive) return true;
      const lastTs = lastAudibleAt.get(s.processName) || 0;
      if (now - lastTs <= AUDIBLE_HOLD_MS) return true;
      if (userPausedApps.has(s.processName)) return true;
      return userSilencedApps.has(s.processName);
    });
    return orderActiveSources(filtered);
  };

  const getActiveTopTarget = () => {
    const sessions = getVisibleSessions(lastAudioMixerState?.sessions);
    if (topAudioMode === 'system') {
      const mVol = Number(lastAudioMixerState?.masterVolume ?? lastTopMediaState?.systemVolume ?? 50);
      const mMuted = Boolean(lastAudioMixerState ? lastAudioMixerState.masterMuted : lastTopMediaState?.systemMuted);
      return {
        isApp: false,
        processName: null,
        label: t('audio.system'),
        volume: mVol,
        muted: mMuted,
        peak: Number(lastAudioMixerState?.masterPeak) || 0,
      };
    }

    if (topAudioMode === 'pinned' && pinnedAudioProcess && !isHiddenAudioApp(pinnedAudioProcess)) {
      const hit = sessions.find((s) => s.processName === pinnedAudioProcess);
      if (hit) {
        return {
          isApp: true,
          processName: hit.processName,
          label: hit.displayName,
          volume: hit.volume,
          muted: hit.muted,
          peak: hit.peak || 0,
        };
      }
    }

    const activeSources = computeAutoActiveSources(sessions);
    if (activeSources.length > 0) {
      const chosen =
        activeSources.find((s) => s.processName === autoSelectedProcess) ||
        activeSources[0];
      autoSelectedProcess = chosen.processName;
      return {
        isApp: true,
        processName: chosen.processName,
        label: chosen.displayName,
        volume: chosen.volume,
        muted: chosen.muted,
        peak: chosen.peak || 0,
      };
    }

    autoSelectedProcess = null;
    const mVol = Number(lastAudioMixerState?.masterVolume ?? lastTopMediaState?.systemVolume ?? 50);
    const mMuted = Boolean(lastAudioMixerState ? lastAudioMixerState.masterMuted : lastTopMediaState?.systemMuted);
    return {
      isApp: false,
      processName: null,
      label: t('audio.system'),
      volume: mVol,
      muted: mMuted,
      peak: Number(lastAudioMixerState?.masterPeak) || 0,
    };
  };

  const commitVisiblePillOrderFromDom = () => {
    if (!topSourcesEl) return;
    const pills = Array.from(
      topSourcesEl.querySelectorAll('.top-source-slot:not(.is-more):not(.is-leaving)'),
    );
    const visibleKeys = pills.map((n) => n.dataset.normKey).filter(Boolean);
    if (visibleKeys.length === 0) return;
    for (const k of visibleKeys) {
      if (!pillOrder.includes(k)) pillOrder.push(k);
    }
    const slots = visibleKeys
      .map((k) => pillOrder.indexOf(k))
      .sort((a, b) => a - b);
    slots.forEach((slotIdx, i) => {
      pillOrder[slotIdx] = visibleKeys[i];
    });
    savePillOrder();
  };

  const animateSiblingReorder = (pills, oldLefts, draggedEl) => {
    const moved = [];
    for (const p of pills) {
      if (p === draggedEl) continue;
      const oldLeft = oldLefts.get(p);
      if (oldLeft == null) continue;
      const dx = oldLeft - p.getBoundingClientRect().left;
      if (Math.abs(dx) > 0.5) {
        p.style.transition = 'none';
        p.style.transform = `translateX(${dx}px)`;
        moved.push(p);
      }
    }
    if (moved.length > 0) {
      void topSourcesEl?.offsetWidth;
      for (const p of moved) {
        p.style.transition = '';
        p.style.transform = '';
      }
    }
  };

  const createAppDropEntry = (item) => {
    const slotEl = document.createElement('div');
    slotEl.className = `top-source-slot is-entering${item.isMore ? ' is-more' : ''}`;
    slotEl.dataset.dropKey = item.key;

    const el = document.createElement('button');
    el.type = 'button';
    el.className = `top-source-drop${item.isMore ? ' is-more' : ''}`;
    el.dataset.dropKey = item.key;

    const normKey = item.isMore ? '' : normalizeAudioKey(item.key);
    if (normKey) {
      slotEl.dataset.normKey = normKey;
      el.dataset.normKey = normKey;
    }

    slotEl.appendChild(el);

    let imgEl = null;
    let letterEl = null;
    let dotEl = null;

    const entry = {
      key: item.key,
      normKey,
      isMore: Boolean(item.isMore),
      session: item.session || null,
      slotEl,
      el,
      imgEl: null,
      letterEl: null,
      dotEl: null,
      iconUrl: null,
      removeTimer: null,
    };

    if (item.isMore) {
      el.textContent = `+${item.overflowCount}`;
      el.title = t('audio.openAllSources');
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        if (isMixerOpen) closeAudioMixer(false);
        else openAudioMixer();
      });
    } else {
      imgEl = document.createElement('img');
      imgEl.className = 'top-source-drop-icon';
      imgEl.alt = '';
      imgEl.draggable = false;

      letterEl = document.createElement('span');
      letterEl.className = 'top-source-drop-fallback';

      dotEl = document.createElement('span');
      dotEl.className = 'top-source-drop-dot';

      el.append(imgEl, letterEl, dotEl);
      entry.imgEl = imgEl;
      entry.letterEl = letterEl;
      entry.dotEl = dotEl;

      el.addEventListener('click', () => {
        if (Date.now() < suppressPillClickUntil) return;
        if (!entry.session) return;
        autoSelectedProcess = entry.session.processName;
        syncTopIslandAudioUi();
      });

      el.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || !topSourcesEl) return;
        if (pillDragState) return;
        pillDragState = {
          pointerId: e.pointerId,
          el,
          normKey: entry.normKey,
          startX: e.clientX,
          startY: e.clientY,
          dragging: false,
        };

        const onMove = (ev) => {
          if (!pillDragState || ev.pointerId !== pillDragState.pointerId) return;
          if (!pillDragState.dragging) {
            if (Math.hypot(ev.clientX - pillDragState.startX, ev.clientY - pillDragState.startY) < PILL_DRAG_THRESHOLD_PX) {
              return;
            }
            pillDragState.dragging = true;
            el.classList.add('is-dragging');
            topSourcesEl.classList.add('is-reordering');
          }

          const pills = Array.from(
            topSourcesEl.querySelectorAll('.top-source-slot:not(.is-more):not(.is-leaving)'),
          );
          if (pills.length >= 2) {
            const curIdx = pills.indexOf(slotEl);
            if (curIdx !== -1) {
              let swapTargetIdx = -1;
              if (curIdx > 0) {
                const prevRect = pills[curIdx - 1].getBoundingClientRect();
                if (ev.clientX < prevRect.left + prevRect.width / 2) {
                  swapTargetIdx = curIdx - 1;
                }
              }
              if (swapTargetIdx === -1 && curIdx < pills.length - 1) {
                const nextRect = pills[curIdx + 1].getBoundingClientRect();
                if (ev.clientX > nextRect.left + nextRect.width / 2) {
                  swapTargetIdx = curIdx + 1;
                }
              }
              if (swapTargetIdx !== -1) {
                const oldLefts = new Map(pills.map((p) => [p, p.getBoundingClientRect().left]));
                if (swapTargetIdx < curIdx) {
                  topSourcesEl.insertBefore(slotEl, pills[swapTargetIdx]);
                } else {
                  const afterRef = pills[swapTargetIdx].nextSibling;
                  topSourcesEl.insertBefore(slotEl, afterRef || null);
                }
                const updatedPills = Array.from(
                  topSourcesEl.querySelectorAll('.top-source-slot:not(.is-more):not(.is-leaving)'),
                );
                animateSiblingReorder(updatedPills, oldLefts, slotEl);
                commitVisiblePillOrderFromDom();
              }
            }
          }

          const baseRect = el.getBoundingClientRect();
          const prevTx = Number(el.dataset.dragTx || 0);
          const unshiftedCenter = baseRect.left - prevTx + baseRect.width / 2;
          const clampedOffset = Math.max(-12, Math.min(12, ev.clientX - unshiftedCenter));
          el.dataset.dragTx = String(clampedOffset);
          el.style.transform = `translateX(${clampedOffset}px) scale(1.08)`;
        };

        const onEnd = (ev) => {
          if (!pillDragState || ev.pointerId !== pillDragState.pointerId) return;
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onEnd);
          window.removeEventListener('pointercancel', onEnd);
          const wasDragging = pillDragState.dragging;
          el.classList.remove('is-dragging');
          el.style.transform = '';
          delete el.dataset.dragTx;
          topSourcesEl.classList.remove('is-reordering');
          pillDragState = null;
          if (wasDragging) {
            suppressPillClickUntil = Date.now() + 150;
            commitVisiblePillOrderFromDom();
            syncTopIslandAudioUi();
          }
        };

        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onEnd);
        window.addEventListener('pointercancel', onEnd);
      });
    }

    return entry;
  };

  const updateAppDropEntry = (entry, item, selectedTarget) => {
    if (entry.isMore) {
      entry.el.textContent = `+${item.overflowCount}`;
      return;
    }
    const s = item.session;
    entry.session = s;
    const isSelected = selectedTarget.isApp && selectedTarget.processName === s.processName;
    const isSilenced = s.muted || s.volume === 0 || userSilencedApps.has(s.processName);
    const isPaused = userPausedApps.has(s.processName) && !isSilenced;
    const isCallActive = Boolean(s.isStateActive) && !s.isAudible && !isSilenced && !isPaused;
    entry.el.classList.toggle('is-selected', isSelected);
    entry.el.classList.toggle('is-silenced', isSilenced);
    entry.el.classList.toggle('is-paused', isPaused);
    entry.el.title = `${s.displayName} · ${s.volume}%${isPaused ? t('audio.pausedTag') : isCallActive ? t('audio.callActiveTag') : ''}`;
    entry.dotEl?.classList.toggle('is-audible', Boolean(s.isAudible));
    entry.dotEl?.classList.toggle('is-state-active', isCallActive);

    const firstChar = (String(s.displayName || s.processName || '?').trim()[0] || '?').toUpperCase();
    if (entry.letterEl) entry.letterEl.textContent = firstChar;

    const nextIcon = s.iconDataUrl || '';
    if (entry.imgEl && entry.letterEl) {
      if (nextIcon) {
        if (entry.iconUrl !== nextIcon) {
          entry.iconUrl = nextIcon;
          entry.imgEl.src = nextIcon;
        }
        entry.imgEl.hidden = false;
        entry.letterEl.hidden = true;
      } else {
        entry.imgEl.hidden = true;
        entry.letterEl.hidden = false;
      }
    }
  };

  const scheduleDropRemoval = (key, entry) => {
    if (entry.removeTimer) return;
    entry.el.classList.remove('is-selected');
    entry.slotEl.classList.remove('is-entering');
    entry.slotEl.classList.add('is-leaving');
    entry.removeTimer = setTimeout(() => {
      entry.removeTimer = null;
      entry.slotEl.remove();
      topDropsMap.delete(key);
    }, DROP_LEAVE_MS);
  };

  const renderTopAutoSourceChips = (activeSources, selectedTarget) => {
    if (!topSourcesEl) return;

    if (pillDragState?.dragging) {
      for (const session of activeSources) {
        const entry = topDropsMap.get(session.processName);
        if (entry) {
          updateAppDropEntry(entry, { key: session.processName, isMore: false, session }, selectedTarget);
        }
      }
      return;
    }

    if (topAudioMode !== 'auto' || activeSources.length === 0) {
      for (const [key, entry] of topDropsMap.entries()) {
        scheduleDropRemoval(key, entry);
      }
      return;
    }

    const visibleApps = activeSources.slice(0, 3);
    const overflowCount = Math.max(0, activeSources.length - visibleApps.length);
    const desired = visibleApps.map((session) => ({
      key: session.processName,
      isMore: false,
      session,
    }));
    if (overflowCount > 0) {
      desired.push({ key: '__more__', isMore: true, overflowCount });
    }

    const desiredKeys = new Set(desired.map((d) => d.key));
    for (const [key, entry] of topDropsMap.entries()) {
      if (!desiredKeys.has(key)) {
        scheduleDropRemoval(key, entry);
      }
    }

    const enteringSlots = [];
    const activeChildren = Array.from(topSourcesEl.children).filter(
      (n) => !n.classList.contains('is-leaving'),
    );
    desired.forEach((item, idx) => {
      let entry = topDropsMap.get(item.key);
      let isNew = false;
      if (!entry) {
        entry = createAppDropEntry(item);
        topDropsMap.set(item.key, entry);
        isNew = true;
      } else if (entry.removeTimer) {
        clearTimeout(entry.removeTimer);
        entry.removeTimer = null;
        entry.slotEl.classList.remove('is-leaving');
      }

      updateAppDropEntry(entry, item, selectedTarget);

      const atSlot = activeChildren[idx];
      if (atSlot !== entry.slotEl) {
        topSourcesEl.insertBefore(entry.slotEl, atSlot || null);
        activeChildren.splice(idx, 0, entry.slotEl);
      }
      if (isNew) enteringSlots.push(entry.slotEl);
    });

    if (enteringSlots.length > 0) {
      void topSourcesEl.offsetWidth;
      requestAnimationFrame(() => {
        for (const slot of enteringSlots) {
          slot.classList.remove('is-entering');
        }
      });
    }
  };

  const resolveTopMediaBinding = (target = getActiveTopTarget()) => {
    const visibleSessions = getVisibleSessions(lastAudioMixerState?.sessions);
    if (target.isApp && target.processName) {
      const hit = visibleSessions.find((s) => s.processName === target.processName);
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

    const state = lastTopMediaState;
    const stateHidden = state?.activeMediaProcess && isAudioAppHidden(state.activeMediaProcess);
    if (state && state.hasSession && !stateHidden) {
      return {
        boundProc: state.activeMediaProcess || null,
        sessionId: null,
        appKey: state.activeMediaProcess || null,
        title: state.title || '',
        artist: state.artist || '',
        isPlaying: Boolean(state.isPlaying),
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

  const syncTopTrackDisplay = (target = getActiveTopTarget()) => {
    const binding = resolveTopMediaBinding(target);
    const outputDev = lastTopMediaState?.outputDevice
      ? localizeAudioDeviceName(lastTopMediaState.outputDevice)
      : t('audio.windowsMedia');
    playBtn?.classList.toggle('is-playing', Boolean(binding.isPlaying));
    if (binding.hasSession && binding.title) {
      trackTitleEl.textContent = binding.title;
      trackArtistEl.textContent = binding.artist || outputDev;
    } else {
      trackTitleEl.textContent = t('topbar.noActiveTrack');
      trackArtistEl.textContent = outputDev;
    }
  };

  const syncTopIslandAudioUi = () => {
    const sessions = getVisibleSessions(lastAudioMixerState?.sessions);
    const activeSources = computeAutoActiveSources(sessions);
    const target = getActiveTopTarget();
    renderTopAutoSourceChips(activeSources, target);
    syncTopTrackDisplay(target);

    const vol = Math.max(0, Math.min(100, Number(target.volume) || 0));
    if (topVolSlider && !isDraggingTopVol) {
      topVolSlider.value = String(vol);
    }
    if (!isDraggingTopVol) {
      syncTopVolumeTooltips(vol, Boolean(target.muted), target.isApp ? target.label : t('audio.system'));
    }
  };

  const applyMediaState = (state) => {
    if (!state || typeof state !== 'object') return;
    lastTopMediaState = state;

    if (audioDevBtn) {
      const localizedDev = state.outputDevice ? localizeAudioDeviceName(state.outputDevice) : '';
      const shortLabel = shortenDeviceName(state.outputDevice);
      if (audioDevLabelEl) {
        audioDevLabelEl.textContent = shortLabel;
        audioDevLabelEl.hidden = !shortLabel;
      }
      audioDevBtn.title = localizedDev
        ? t('audio.outputDeviceTitle', { name: localizedDev })
        : t('audio.outputDeviceSwitch');
    }
    syncTopIslandAudioUi();
  };

  const applyUnifiedAudioPayload = (payload) => {
    if (!payload || typeof payload !== 'object' || isMainSleeping) {
      return;
    }
    if (Array.isArray(payload.mediaSessions)) {
      lastMediaSessions = payload.mediaSessions;
    }
    if (payload.mixer) {
      lastAudioMixerState = payload.mixer;
      if (isMixerOpen) renderAudioMixer(payload.mixer);
    }
    if (payload.media) {
      let nextMedia = payload.media;
      if (topAudioMode === 'pinned' && pinnedAudioProcess && Array.isArray(payload.mixer?.sessions)) {
        const pinnedLow = String(pinnedAudioProcess).toLowerCase();
        const sess = payload.mixer.sessions.find((s) => String(s.processName || '').toLowerCase() === pinnedLow);
        if (sess) {
          nextMedia = {
            ...payload.media,
            volume: sess.volume,
            muted: sess.muted,
            volumeTarget: sess.displayName,
            isAppVolume: true,
          };
        } else {
          nextMedia = {
            ...payload.media,
            volume: payload.media.systemVolume,
            muted: payload.media.systemMuted,
            volumeTarget: t('audio.system'),
            isAppVolume: false,
          };
        }
      }
      applyMediaState(nextMedia);
    } else if (payload.mixer) {
      syncTopIslandAudioUi();
    }
  };

  const refreshTopAudioSnapshot = async ({ force = false } = {}) => {
    if (isMainSleeping) return;
    if (!force && document.visibilityState !== 'visible') return;
    if (audioSnapshotInFlight) {
      if (force) audioSnapshotQueued = true;
      return;
    }
    audioSnapshotInFlight = true;
    try {
      const targetProcess = topAudioMode === 'pinned' ? pinnedAudioProcess : null;
      const snap = await tauriInvoke('get_audio_media_snapshot', { targetProcess }).catch(() => null);
      if (snap && typeof snap === 'object') {
        applyUnifiedAudioPayload(snap);
        return;
      }
      const [media, mixer, mediaSessions] = await Promise.all([
        tauriInvoke('get_media_state', { targetProcess }).catch(() => null),
        tauriInvoke('get_audio_sessions').catch(() => null),
        tauriInvoke('get_media_sessions').catch(() => null),
      ]);
      if (media || mixer || Array.isArray(mediaSessions)) {
        applyUnifiedAudioPayload({ media, mixer, mediaSessions });
      }
    } catch {
      // ignore transient error
    } finally {
      audioSnapshotInFlight = false;
      if (audioSnapshotQueued) {
        audioSnapshotQueued = false;
        refreshTopAudioSnapshot({ force: true });
      }
    }
  };

  const refreshTopMedia = () => refreshTopAudioSnapshot({ force: true });
  const pollTopAudioSessions = () => refreshTopAudioSnapshot({ force: true });

  const markPausedToggle = (procName, wasPlaying) => {
    if (!procName) return;
    if (wasPlaying) {
      userPausedApps.set(procName, Date.now());
      lastAudibleAt.set(procName, Date.now());
    } else {
      userPausedApps.delete(procName);
    }
  };

  const triggerMedia = async (action) => {
    try {
      const binding = resolveTopMediaBinding();
      const targetAction = action === 'prev' ? 'previous' : action;
      if (action === 'play_pause' && binding.boundProc) {
        markPausedToggle(binding.boundProc, binding.isPlaying);
        syncTopIslandAudioUi();
      }
      if (binding.sessionId || binding.appKey) {
        await tauriInvoke('media_control_target', {
          sessionId: binding.sessionId,
          appKey: binding.appKey,
          action: targetAction,
        });
      } else {
        await tauriInvoke('media_control', { action });
      }
      setTimeout(() => {
        refreshTopMedia();
        pollTopAudioSessions();
      }, 140);
    } catch {
      // ignore
    }
  };

  prevBtn?.addEventListener('click', () => triggerMedia('prev'));
  playBtn?.addEventListener('click', () => triggerMedia('play_pause'));
  nextBtn?.addEventListener('click', () => triggerMedia('next'));

  const sendTopVolume = (val) => {
    const target = getActiveTopTarget();
    if (target.isApp && target.processName) {
      if (val === 0) userSilencedApps.add(target.processName);
      else userSilencedApps.delete(target.processName);
      return tauriInvoke('set_app_session_volume', {
        processName: target.processName,
        volume: val,
      });
    }
    return tauriInvoke('set_master_volume', { volume: val });
  };

  const throttledTopVolume = createTrailingThrottle((val) => {
    sendTopVolume(val).catch(() => {});
  }, 45);

  muteBtn?.addEventListener('click', async () => {
    try {
      const target = getActiveTopTarget();
      if (target.isApp && target.processName) {
        const nextMuted = !target.muted;
        if (nextMuted) userSilencedApps.add(target.processName);
        else if (target.volume > 0) userSilencedApps.delete(target.processName);
        await tauriInvoke('set_app_session_mute', {
          processName: target.processName,
          muted: nextMuted,
        });
      } else {
        await tauriInvoke('toggle_system_mute');
      }
      setTimeout(() => {
        pollTopAudioSessions();
        refreshTopMedia();
      }, 80);
    } catch {
      // ignore
    }
  });

  topVolSlider?.addEventListener('pointerdown', () => { isDraggingTopVol = true; });
  const finishTopVolDrag = () => { isDraggingTopVol = false; };
  window.addEventListener('pointerup', finishTopVolDrag);
  window.addEventListener('pointercancel', finishTopVolDrag);

  topVolSlider?.addEventListener('input', () => {
    const val = Math.max(0, Math.min(100, Number(topVolSlider.value) || 0));
    const target = getActiveTopTarget();
    syncTopVolumeTooltips(val, val === 0, target.label);
    throttledTopVolume.schedule(val);
  });

  topVolSlider?.addEventListener('change', () => {
    const val = Math.max(0, Math.min(100, Number(topVolSlider.value) || 0));
    throttledTopVolume.flush(val);
    setTimeout(() => {
      pollTopAudioSessions();
      refreshTopMedia();
    }, 60);
  });

  // Shared viewport clamp helper for popovers and context menus (zero new module exports).
  window.clampPopoverToViewport = function clampPopoverToViewport(el, margin = 12) {
    if (!el || el.hidden || getComputedStyle(el).display === 'none') return;
    const pad = Math.max(4, Number(margin) || 12);
    const vw = Math.max(320, window.innerWidth || document.documentElement.clientWidth || 800);
    const vh = Math.max(240, window.innerHeight || document.documentElement.clientHeight || 600);
    const maxW = Math.max(180, vw - pad * 2);
    const maxH = Math.max(140, vh - Math.max(pad * 2, 80));

    el.style.maxWidth = `${maxW}px`;
    el.style.maxHeight = `${maxH}px`;

    const rect = el.getBoundingClientRect();
    const w = Math.min(maxW, Math.max(rect.width, el.offsetWidth || 0));
    const h = Math.min(maxH, Math.max(rect.height, el.offsetHeight || 0));
    const curLeft = Number.isFinite(parseFloat(el.style.left)) ? parseFloat(el.style.left) : rect.left;
    const curTop = Number.isFinite(parseFloat(el.style.top)) ? parseFloat(el.style.top) : rect.top;

    el.style.right = 'auto';
    el.style.bottom = 'auto';
    el.style.left = `${Math.round(Math.min(Math.max(pad, curLeft), Math.max(pad, vw - w - pad)))}px`;
    el.style.top = `${Math.round(Math.min(Math.max(pad, curTop), Math.max(pad, vh - h - pad)))}px`;
  };

  // --- Выпадающий микшер громкости и меню утилит ⋯ -----------------------
  let isMoreMenuOpen = false;
  let isQuickToolsMenuOpen = false;

  const syncWebviewModalOverlay = () => {
    const hasShelfOverlay = Boolean(
      document.querySelector('.shelf-context-menu, .shelf-edit-popover, .slate-rich-lightbox'),
    );
    const blocked = Boolean(
      activeModalClose || isMixerOpen || isMoreMenuOpen || isQuickToolsMenuOpen || sceneMenuEl || hasShelfOverlay || isTourOverlayOpen(),
    );
    window.dispatchEvent(new CustomEvent('slate:modal-open', { detail: { open: blocked } }));
  };
  window.syncWebviewModalOverlay = syncWebviewModalOverlay;

  const syncTopbarHeightVar = () => {
    const h = Math.round(document.querySelector('.top-bar')?.getBoundingClientRect().height || 58);
    document.documentElement.style.setProperty('--topbar-height', `${h}px`);
  };
  const syncAiInsetVar = (detail) => {
    const raw =
      detail !== undefined
        ? detail.open
          ? Math.max(0, Number(detail.width) || 0)
          : 0
        : parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ai-drawer-offset')) || 0;
    document.documentElement.style.setProperty('--slate-ai-inset', `${raw}px`);
  };
  const applyWindowMaximizedAttr = (isMax) => {
    const val = Boolean(isMax);
    document.documentElement.classList.toggle('window-maximized', val);
    document.documentElement.setAttribute('data-window-maximized', val ? 'true' : 'false');
  };

  let winMaxSyncInFlight = false;
  let winMaxSyncPending = false;
  let winMaxResizeTimer = null;
  const syncWindowMaximizedState = async () => {
    if (winMaxSyncInFlight) {
      winMaxSyncPending = true;
      return;
    }
    winMaxSyncInFlight = true;
    try {
      const fromRust = await tauriInvoke('get_main_window_maximized');
      if (typeof fromRust === 'boolean') {
        applyWindowMaximizedAttr(fromRust);
        return;
      }
      const appWin = window.__TAURI__?.window?.getCurrentWindow?.();
      if (!appWin) return;
      if (await appWin.isMaximized?.()) {
        applyWindowMaximizedAttr(true);
        return;
      }
      const [outerPos, outerSize, monitor] = await Promise.all([
        appWin.outerPosition?.(),
        appWin.outerSize?.(),
        window.__TAURI__?.window?.currentMonitor?.(),
      ]);
      if (outerPos && outerSize && monitor?.position && monitor?.size) {
        const tol = 2;
        const matches = (ax, ay, aw, ah) =>
          Math.abs(outerPos.x - ax) <= tol &&
          Math.abs(outerPos.y - ay) <= tol &&
          Math.abs(outerPos.x + outerSize.width - (ax + aw)) <= tol &&
          Math.abs(outerPos.y + outerSize.height - (ay + ah)) <= tol;
        const wa = monitor.workArea;
        const expanded =
          matches(monitor.position.x, monitor.position.y, monitor.size.width, monitor.size.height) ||
          (wa?.position &&
            wa?.size &&
            matches(wa.position.x, wa.position.y, wa.size.width, wa.size.height));
        applyWindowMaximizedAttr(Boolean(expanded));
      } else {
        applyWindowMaximizedAttr(false);
      }
    } catch {
      // ignore transient window query errors
    } finally {
      winMaxSyncInFlight = false;
      if (winMaxSyncPending) {
        winMaxSyncPending = false;
        syncWindowMaximizedState();
      }
    }
  };
  const scheduleWindowMaximizedSync = () => {
    if (winMaxResizeTimer !== null) clearTimeout(winMaxResizeTimer);
    winMaxResizeTimer = setTimeout(() => {
      winMaxResizeTimer = null;
      syncWindowMaximizedState();
    }, 60);
  };

  syncTopbarHeightVar();
  syncAiInsetVar();
  syncWindowMaximizedState();
  window.addEventListener('resize', () => {
    syncTopbarHeightVar();
    scheduleWindowMaximizedSync();
  });
  window.addEventListener('slate:layout-changed', scheduleWindowMaximizedSync);
  window.__TAURI__?.window?.getCurrentWindow?.()?.onResized?.(scheduleWindowMaximizedSync)?.catch?.(() => {});
  window.__TAURI__?.event?.listen?.('slate:window-maximized-changed', (ev) => {
    applyWindowMaximizedAttr(Boolean(ev?.payload));
  });
  window.addEventListener('slate:ai-drawer-changed', (e) => syncAiInsetVar(e.detail));
  window.addEventListener('slate:layout-drag', (e) => {
    document.body.classList.toggle(
      'ai-resizing',
      Boolean(e.detail?.dragging && document.body.classList.contains('ai-drawer-resizing')),
    );
  });

  const closeMoreMenu = (silent = false) => {
    if (!isMoreMenuOpen) return;
    isMoreMenuOpen = false;
    if (topbarMoreMenuEl) topbarMoreMenuEl.hidden = true;
    topbarMoreBtn?.classList.remove('is-open');
    topbarMoreBtn?.setAttribute('aria-expanded', 'false');
    if (!silent) syncWebviewModalOverlay();
  };

  const closeQuickToolsMenu = (silent = false) => {
    if (!isQuickToolsMenuOpen) return;
    isQuickToolsMenuOpen = false;
    if (quickToolsMenuEl) quickToolsMenuEl.hidden = true;
    quickToolsBtn?.classList.remove('is-open');
    quickToolsBtn?.setAttribute('aria-expanded', 'false');
    if (!silent) syncWebviewModalOverlay();
  };

  const openQuickToolsMenu = () => {
    if (!quickToolsBtn || !quickToolsMenuEl) return;
    if (typeof isMixerOpen !== 'undefined' && isMixerOpen) {
      closeAudioMixer(true);
    }
    closeMoreMenu(true);
    closeSceneMenu(true);
    const rect = quickToolsBtn.getBoundingClientRect();
    quickToolsMenuEl.hidden = false;
    isQuickToolsMenuOpen = true;
    quickToolsBtn.classList.add('is-open');
    quickToolsBtn.setAttribute('aria-expanded', 'true');
    const menuW = quickToolsMenuEl.offsetWidth || 212;
    const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, rect.right - menuW));
    quickToolsMenuEl.style.left = `${Math.round(left)}px`;
    quickToolsMenuEl.style.top = `${Math.round(rect.bottom + 8)}px`;
    syncWebviewModalOverlay();
  };

  const openMoreMenu = () => {
    if (!topbarMoreBtn || !topbarMoreMenuEl) return;
    if (typeof isMixerOpen !== 'undefined' && isMixerOpen) {
      closeAudioMixer(true);
    }
    closeQuickToolsMenu(true);
    closeSceneMenu(true);
    const rect = topbarMoreBtn.getBoundingClientRect();
    topbarMoreMenuEl.hidden = false;
    isMoreMenuOpen = true;
    topbarMoreBtn.classList.add('is-open');
    topbarMoreBtn.setAttribute('aria-expanded', 'true');
    const menuW = topbarMoreMenuEl.offsetWidth || 212;
    const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, rect.right - menuW));
    topbarMoreMenuEl.style.left = `${Math.round(left)}px`;
    topbarMoreMenuEl.style.top = `${Math.round(rect.bottom + 8)}px`;
    syncWebviewModalOverlay();
  };

  quickToolsBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (isQuickToolsMenuOpen) closeQuickToolsMenu();
    else openQuickToolsMenu();
  });

  quickToolsMenuEl?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-quick-tool]');
    if (!btn) return;
    e.stopPropagation();
    const type = btn.dataset.quickTool;
    closeQuickToolsMenu(false);
    openQuickToolFromApp(type);
  });

  topbarMoreBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (isMoreMenuOpen) closeMoreMenu();
    else openMoreMenu();
  });

  document.addEventListener('pointerdown', (e) => {
    if (isMoreMenuOpen && !topbarMoreMenuEl?.contains(e.target) && !topbarMoreBtn?.contains(e.target)) {
      closeMoreMenu();
    }
    if (isQuickToolsMenuOpen && !quickToolsMenuEl?.contains(e.target) && !quickToolsBtn?.contains(e.target)) {
      closeQuickToolsMenu();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && (isMoreMenuOpen || isQuickToolsMenuOpen || sceneMenuEl)) {
      e.preventDefault();
      e.stopPropagation();
      closeMoreMenu();
      closeQuickToolsMenu();
      closeSceneMenu();
    }
  });

  window.addEventListener('resize', () => {
    if (isMoreMenuOpen) closeMoreMenu();
    if (isQuickToolsMenuOpen) closeQuickToolsMenu();
    if (sceneMenuEl) closeSceneMenu();
  });

  const syncMixerModeButtons = () => {
    mixerAutoBtn?.classList.toggle('is-active', topAudioMode === 'auto');
    mixerSystemBtn?.classList.toggle('is-active', topAudioMode === 'system');
  };

  const positionAudioMixer = () => {
    if (!audioMixerEl || !musicPlayerEl) return;
    const barRect = musicPlayerEl.getBoundingClientRect();
    const popWidth = Math.min(368, Math.max(220, window.innerWidth - 24));
    const desiredLeft = barRect.right - popWidth + 10;
    const top = Math.round(barRect.bottom + 8);
    audioMixerEl.style.left = `${Math.round(desiredLeft)}px`;
    audioMixerEl.style.top = `${top}px`;
    window.clampPopoverToViewport?.(audioMixerEl, 12);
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
    for (const proc of Array.from(userSilencedApps)) {
      if (isAudioAppHidden(proc)) userSilencedApps.delete(proc);
    }
    for (const proc of Array.from(lastAudibleAt.keys())) {
      if (isAudioAppHidden(proc)) lastAudibleAt.delete(proc);
    }
    for (const proc of Array.from(prevAudibleSet)) {
      if (isAudioAppHidden(proc)) prevAudibleSet.delete(proc);
    }
    if (Array.isArray(frozenTopMixerOrder)) {
      frozenTopMixerOrder = frozenTopMixerOrder.filter((p) => !isAudioAppHidden(p));
    }
    for (const [proc, entry] of Array.from(mixerRowMap.entries())) {
      if (isAudioAppHidden(proc)) {
        entry?.row?.remove?.();
        mixerRowMap.delete(proc);
      }
    }
    if (autoSelectedProcess && isAudioAppHidden(autoSelectedProcess)) {
      autoSelectedProcess = null;
    }
    if (pinnedAudioProcess && isAudioAppHidden(pinnedAudioProcess)) {
      pinnedAudioProcess = null;
      if (topAudioMode === 'pinned') topAudioMode = 'auto';
    }
    syncTopIslandAudioUi();
    if (isMixerOpen) {
      if (lastAudioMixerState) {
        renderAudioMixer(lastAudioMixerState, { forceRebuild: true });
      } else {
        renderTopHiddenSection();
      }
    }
  };

  const createMixerAppRow = (session) => {
    const row = document.createElement('div');
    row.className = 'audio-mixer-row';
    row.dataset.proc = session.processName;

    const appMuteBtn = document.createElement('button');
    appMuteBtn.type = 'button';
    appMuteBtn.className = 'audio-mixer-mute';
    appMuteBtn.append(createSpeakerSvg('icon-vol-on', false), createSpeakerSvg('icon-vol-muted', true));

    const pickBtn = document.createElement('button');
    pickBtn.type = 'button';
    pickBtn.className = 'audio-mixer-app-pick';
    pickBtn.title = t('audio.pinTopTarget');

    const dot = document.createElement('span');
    dot.className = 'audio-mixer-live-dot';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'audio-mixer-app-name';
    pickBtn.append(dot, nameSpan);

    const mediaBtn = document.createElement('button');
    mediaBtn.type = 'button';
    mediaBtn.className = 'audio-mixer-media-btn';
    mediaBtn.hidden = true;

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.className = 'audio-mixer-slider';
    slider.min = '0';
    slider.max = '100';

    const pctEl = document.createElement('span');
    pctEl.className = 'audio-mixer-pct';

    const hideBtn = document.createElement('button');
    hideBtn.type = 'button';
    hideBtn.className = 'audio-mixer-hide-btn';
    hideBtn.title = t('audio.hideFromMixer');
    hideBtn.setAttribute('aria-label', t('audio.hideFromMixer'));
    hideBtn.appendChild(createEyeOffSvg());

    row.append(appMuteBtn, pickBtn, mediaBtn, slider, pctEl, hideBtn);

    const sendAppVol = createTrailingThrottle((val) => {
      tauriInvoke('set_app_session_volume', {
        processName: session.processName,
        volume: val,
      }).catch(() => {});
    }, 45);

    let currentSession = session;

    mediaBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const ms = findGsmtcForSession(currentSession);
      if (!ms) return;
      const wasPlaying = Boolean(ms.isPlaying);
      markPausedToggle(currentSession.processName, wasPlaying);
      mediaBtn.textContent = wasPlaying ? '▶' : '⏸';
      mediaBtn.classList.toggle('is-playing', !wasPlaying);
      try {
        await tauriInvoke('media_control_target', {
          sessionId: ms.sessionId || null,
          appKey: currentSession.processName || ms.appKey || null,
          action: 'play_pause',
        });
      } catch {
        // ignore
      }
      setTimeout(() => {
        refreshTopMedia();
        pollTopAudioSessions();
      }, 140);
    });

    hideBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const proc = currentSession.processName;
      try {
        const nextList = await tauriInvoke('hide_audio_app', { appKey: proc });
        applyHiddenAudioApps(Array.isArray(nextList) ? nextList : [...hiddenAudioApps, normalizeAudioKey(proc)]);
      } catch {
        // ignore
      }
    });

    appMuteBtn.addEventListener('click', async () => {
      const nextMuted = !currentSession.muted;
      currentSession.muted = nextMuted;
      if (nextMuted) userSilencedApps.add(currentSession.processName);
      else if (currentSession.volume > 0) userSilencedApps.delete(currentSession.processName);
      setMuteIconBtnState(appMuteBtn, nextMuted);
      try {
        await tauriInvoke('set_app_session_mute', {
          processName: currentSession.processName,
          muted: nextMuted,
        });
        await pollTopAudioSessions();
        await refreshTopMedia();
      } catch {
        // ignore
      }
    });

    pickBtn.addEventListener('click', async () => {
      topAudioMode = 'pinned';
      pinnedAudioProcess = currentSession.processName;
      syncMixerModeButtons();
      syncTopIslandAudioUi();
      await pollTopAudioSessions();
      await refreshTopMedia();
    });

    slider.addEventListener('pointerdown', () => {
      draggingMixerProc = currentSession.processName;
    });
    const finishAppDrag = () => {
      if (draggingMixerProc === currentSession.processName) {
        draggingMixerProc = null;
      }
    };
    slider.addEventListener('pointerup', finishAppDrag);
    slider.addEventListener('pointercancel', finishAppDrag);

    slider.addEventListener('input', () => {
      const val = Math.max(0, Math.min(100, Number(slider.value) || 0));
      currentSession.volume = val;
      if (val === 0) {
        userSilencedApps.add(currentSession.processName);
      } else {
        currentSession.muted = false;
        userSilencedApps.delete(currentSession.processName);
      }
      pctEl.textContent = `${val}%`;
      setMuteIconBtnState(appMuteBtn, val === 0);
      sendAppVol.schedule(val);
    });

    slider.addEventListener('change', () => {
      const val = Math.max(0, Math.min(100, Number(slider.value) || 0));
      finishAppDrag();
      sendAppVol.flush(val);
      setTimeout(() => {
        pollTopAudioSessions();
        refreshTopMedia();
      }, 60);
    });

    const update = (next) => {
      currentSession = next;
      const target = getActiveTopTarget();
      const isPinnedTarget = target.isApp && target.processName === next.processName;
      const isCallActive = Boolean(next.isStateActive) && !next.isAudible && !next.muted;
      const ms = findGsmtcForSession(next);
      row.classList.toggle('is-target', Boolean(isPinnedTarget));
      row.classList.toggle('is-quiet', !next.isAudible && !next.isStateActive && !next.muted && !isPinnedTarget);
      dot.classList.toggle('is-active', Boolean(next.isActive));
      dot.classList.toggle('is-state-active', isCallActive);
      dot.classList.toggle('is-audible', Boolean(next.isAudible));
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
        setMuteIconBtnState(appMuteBtn, next.muted || next.volume === 0);
      }
    };

    update(session);
    return { row, update };
  };

  const renderTopHiddenSection = () => {
    if (!mixerHiddenSectionEl || !mixerHiddenToggleBtn || !mixerHiddenLabelEl || !mixerHiddenListEl) return;
    const count = hiddenAudioApps.length;
    if (count === 0) {
      isTopHiddenExpanded = false;
      mixerHiddenSectionEl.hidden = true;
      mixerHiddenListEl.hidden = true;
      mixerHiddenToggleBtn.setAttribute('aria-expanded', 'false');
      return;
    }

    mixerHiddenSectionEl.hidden = false;
    mixerHiddenLabelEl.textContent = t('audio.hiddenCount', { count });
    mixerHiddenToggleBtn.setAttribute('aria-expanded', isTopHiddenExpanded ? 'true' : 'false');
    mixerHiddenListEl.hidden = !isTopHiddenExpanded;
    if (!isTopHiddenExpanded) return;

    const rows = hiddenAudioApps.map((key) => {
      const row = document.createElement('div');
      row.className = 'audio-mixer-hidden-row';
      const label = document.createElement('span');
      label.className = 'audio-mixer-hidden-name';
      label.textContent = formatHiddenAppLabel(key);
      label.title = key;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'audio-mixer-unhide-btn';
      btn.textContent = t('audio.restore');
      btn.addEventListener('click', async () => {
        try {
          const nextList = await tauriInvoke('unhide_audio_app', { appKey: key });
          applyHiddenAudioApps(Array.isArray(nextList) ? nextList : hiddenAudioApps.filter((k) => k !== key));
        } catch {
          // ignore
        }
      });
      row.append(label, btn);
      return row;
    });
    mixerHiddenListEl.replaceChildren(...rows);
  };

  function renderAudioMixer(mixer, options = {}) {
    if (!mixer || typeof mixer !== 'object') return;
    const forceRebuild = Boolean(options.forceRebuild);
    syncMixerModeButtons();
    renderTopHiddenSection();

    const masterVol = Math.max(0, Math.min(100, Number(mixer.masterVolume) || 0));
    if (!isDraggingMasterMixer) {
      if (mixerMasterSlider) mixerMasterSlider.value = String(masterVol);
      if (mixerMasterPctEl) mixerMasterPctEl.textContent = `${masterVol}%`;
      if (mixerMasterMuteBtn) {
        setMuteIconBtnState(mixerMasterMuteBtn, mixer.masterMuted || masterVol === 0);
      }
    }

    if (!mixerAppsListEl) return;
    const visibleSessions = getVisibleSessions(mixer.sessions);
    const shouldFreeze = !forceRebuild && isMixerOpen && frozenTopMixerOrder !== null;

    if (shouldFreeze) {
      const byProc = new Map(visibleSessions.map((s) => [s.processName, s]));
      for (const proc of frozenTopMixerOrder) {
        const entry = mixerRowMap.get(proc);
        const s = byProc.get(proc);
        if (entry && s) {
          entry.update(s);
        }
      }
      return;
    }

    if (visibleSessions.length === 0) {
      frozenTopMixerOrder = null;
      mixerRowMap.clear();
      mixerAppsListEl.innerHTML = `<div class="audio-mixer-empty">${t('audio.noActiveApps')}</div>`;
      return;
    }

    const emptyNotice = mixerAppsListEl.querySelector('.audio-mixer-empty');
    if (emptyNotice) emptyNotice.remove();

    const nextKeys = new Set(visibleSessions.map((s) => s.processName));
    for (const [proc, entry] of mixerRowMap.entries()) {
      if (!nextKeys.has(proc) && draggingMixerProc !== proc) {
        entry.row.remove();
        mixerRowMap.delete(proc);
      }
    }

    visibleSessions.forEach((session, idx) => {
      let entry = mixerRowMap.get(session.processName);
      if (!entry) {
        entry = createMixerAppRow(session);
        mixerRowMap.set(session.processName, entry);
      } else {
        entry.update(session);
      }
      if (!draggingMixerProc) {
        const atIndex = mixerAppsListEl.children[idx];
        if (atIndex !== entry.row) {
          mixerAppsListEl.insertBefore(entry.row, atIndex || null);
        }
      }
    });

    if (isMixerOpen) {
      frozenTopMixerOrder = visibleSessions.map((s) => s.processName);
    }
  }

  const refreshAudioMixer = () => pollTopAudioSessions();

  const clearTopUnfreezeTimer = () => {
    if (topUnfreezeTimer !== null) {
      clearTimeout(topUnfreezeTimer);
      topUnfreezeTimer = null;
    }
  };

  const closeAudioMixer = (immediate = false) => {
    if (!isMixerOpen) return;
    isMixerOpen = false;
    isPointerInTopMixer = false;
    draggingMixerProc = null;
    isDraggingMasterMixer = false;
    clearTopUnfreezeTimer();
    topUnfreezeTimer = setTimeout(() => {
      topUnfreezeTimer = null;
      if (!isMixerOpen) frozenTopMixerOrder = null;
    }, UNFREEZE_DELAY_MS);
    if (mixerHideTimer !== null) {
      clearTimeout(mixerHideTimer);
      mixerHideTimer = null;
    }
    if (popoverResizeTimer !== null) {
      clearTimeout(popoverResizeTimer);
      popoverResizeTimer = null;
    }
    window.removeEventListener('pointerdown', onPopoverOutsidePointer, true);
    window.removeEventListener('keydown', onPopoverEscKey, true);
    window.removeEventListener('resize', onPopoverResize);
    audioMixerBtn?.classList.remove('is-open');
    audioMixerBtn?.setAttribute('aria-expanded', 'false');
    audioMixerEl?.classList.remove('open', 'is-open');
    if (immediate) {
      audioMixerEl?.classList.remove('closing', 'is-closing');
      if (audioMixerEl) audioMixerEl.hidden = true;
    } else {
      audioMixerEl?.classList.add('closing', 'is-closing');
      mixerHideTimer = setTimeout(() => {
        if (!isMixerOpen && audioMixerEl) {
          audioMixerEl.classList.remove('closing', 'is-closing');
          audioMixerEl.hidden = true;
        }
        mixerHideTimer = null;
      }, MIXER_ANIM_MS);
    }
    syncWebviewModalOverlay();
  };

  function onPopoverOutsidePointer(ev) {
    const t = ev.target;
    if (audioMixerEl?.contains(t) || audioMixerBtn?.contains(t)) {
      return;
    }
    if (isMixerOpen) closeAudioMixer(false);
  }

  function onPopoverEscKey(ev) {
    if (ev.key === 'Escape' && isMixerOpen) {
      ev.preventDefault();
      closeAudioMixer(false);
    }
  }

  let popoverResizeTimer = null;
  function onPopoverResize() {
    if (!isMixerOpen || document.body.classList.contains('slate-sleeping')) return;
    if (popoverResizeTimer !== null) clearTimeout(popoverResizeTimer);
    popoverResizeTimer = setTimeout(() => {
      popoverResizeTimer = null;
      if (isMixerOpen && !document.body.classList.contains('slate-sleeping')) {
        positionAudioMixer();
      }
    }, 80);
  }

  const openAudioMixer = () => {
    if (!audioMixerEl) return;
    closeMoreMenu(true);
    closeQuickToolsMenu(true);
    closeSceneMenu(true);
    clearTopUnfreezeTimer();
    if (mixerHideTimer !== null) {
      clearTimeout(mixerHideTimer);
      mixerHideTimer = null;
    }
    isMixerOpen = true;
    frozenTopMixerOrder = null;
    audioMixerEl.classList.remove('closing', 'is-closing');
    audioMixerEl.hidden = false;
    positionAudioMixer();
    audioMixerBtn?.classList.add('is-open');
    audioMixerBtn?.setAttribute('aria-expanded', 'true');
    if (lastAudioMixerState) renderAudioMixer(lastAudioMixerState, { forceRebuild: true });
    else renderTopHiddenSection();
    requestAnimationFrame(() => {
      if (isMixerOpen) {
        audioMixerEl.classList.add('open', 'is-open');
        window.clampPopoverToViewport?.(audioMixerEl, 12);
      }
    });
    syncWebviewModalOverlay();
    window.addEventListener('pointerdown', onPopoverOutsidePointer, true);
    window.addEventListener('keydown', onPopoverEscKey, true);
    window.addEventListener('resize', onPopoverResize);
    refreshAudioMixer();
  };

  audioMixerEl?.addEventListener('mouseenter', () => {
    isPointerInTopMixer = true;
    clearTopUnfreezeTimer();
  });
  audioMixerEl?.addEventListener('mouseleave', () => {
    isPointerInTopMixer = false;
    clearTopUnfreezeTimer();
    topUnfreezeTimer = setTimeout(() => {
      topUnfreezeTimer = null;
      if (!isMixerOpen && !isPointerInTopMixer && !draggingMixerProc && !isDraggingMasterMixer) {
        frozenTopMixerOrder = null;
      }
    }, UNFREEZE_DELAY_MS);
  });
  mixerHiddenToggleBtn?.addEventListener('click', () => {
    isTopHiddenExpanded = !isTopHiddenExpanded;
    renderTopHiddenSection();
    requestAnimationFrame(() => {
      if (isMixerOpen) window.clampPopoverToViewport?.(audioMixerEl, 12);
    });
  });

  tauriInvoke('get_hidden_audio_apps')
    .then((list) => {
      if (Array.isArray(list)) applyHiddenAudioApps(list);
    })
    .catch(() => {});
  window.__TAURI__?.event?.listen?.('slate://audio-blacklist-changed', (ev) => {
    if (Array.isArray(ev?.payload)) {
      applyHiddenAudioApps(ev.payload);
    }
  });

  audioMixerBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (isMixerOpen) closeAudioMixer(false);
    else openAudioMixer();
  });

  const openMixerOnContext = (e) => {
    e.preventDefault();
    if (!isMixerOpen) openAudioMixer();
  };
  muteBtn?.addEventListener('contextmenu', openMixerOnContext);
  topVolSlider?.addEventListener('contextmenu', openMixerOnContext);

  mixerAutoBtn?.addEventListener('click', async () => {
    topAudioMode = 'auto';
    pinnedAudioProcess = null;
    syncMixerModeButtons();
    await pollTopAudioSessions();
    await refreshTopMedia();
  });

  mixerSystemBtn?.addEventListener('click', async () => {
    topAudioMode = 'system';
    pinnedAudioProcess = null;
    syncMixerModeButtons();
    await pollTopAudioSessions();
    await refreshTopMedia();
  });

  const throttledMasterMixer = createTrailingThrottle((val) => {
    tauriInvoke('set_master_volume', { volume: val }).catch(() => {});
  }, 45);

  mixerMasterMuteBtn?.addEventListener('click', async () => {
    const nextMuted = mixerMasterMuteBtn.dataset.muted !== '1';
    try {
      await tauriInvoke('set_master_mute', { muted: nextMuted });
      await pollTopAudioSessions();
      await refreshTopMedia();
    } catch {
      // ignore
    }
  });

  mixerMasterSlider?.addEventListener('pointerdown', () => {
    isDraggingMasterMixer = true;
  });
  const finishMasterMixerDrag = () => {
    isDraggingMasterMixer = false;
  };
  window.addEventListener('pointerup', finishMasterMixerDrag);
  window.addEventListener('pointercancel', finishMasterMixerDrag);

  mixerMasterSlider?.addEventListener('input', () => {
    const val = Math.max(0, Math.min(100, Number(mixerMasterSlider.value) || 0));
    if (mixerMasterPctEl) mixerMasterPctEl.textContent = `${val}%`;
    if (mixerMasterMuteBtn) setMuteIconBtnState(mixerMasterMuteBtn, val === 0);
    throttledMasterMixer.schedule(val);
  });

  mixerMasterSlider?.addEventListener('change', () => {
    const val = Math.max(0, Math.min(100, Number(mixerMasterSlider.value) || 0));
    finishMasterMixerDrag();
    throttledMasterMixer.flush(val);
    setTimeout(() => {
      pollTopAudioSessions();
      refreshTopMedia();
    }, 60);
  });

  audioDevBtn?.addEventListener('click', async () => {
    try {
      const devices = await tauriInvoke('list_audio_outputs');
      if (!Array.isArray(devices) || devices.length === 0) return;
      if (devices.length === 1) {
        audioDevBtn.title = t('audio.outputDeviceSingle', {
          name: localizeAudioDeviceName(devices[0].name),
        });
        return;
      }
      const curIdx = devices.findIndex((d) => d.isDefault);
      const nextDev = devices[(curIdx + 1) % devices.length];
      await tauriInvoke('set_audio_output', { deviceId: nextDev.id });
      await refreshTopMedia();
      refreshTopMicStatus();
    } catch (err) {
      console.warn('Slate: не удалось переключить аудиовыход:', err);
    }
  });

  // --- Плавное раскрытие окна из автозапуска (без transform) ------------
  window.__TAURI__?.event?.listen?.('slate:fullscreen-reveal', () => {
    if (!appShell) return;
    appShell.classList.remove('is-fullscreen-revealing');
    void appShell.offsetWidth;
    appShell.classList.add('is-fullscreen-revealing');
    setTimeout(() => {
      appShell.classList.remove('is-fullscreen-revealing');
      window.dispatchEvent(new CustomEvent('slate:layout-changed'));
    }, 280);
  });

  let lastWindowRestoreAt = 0;
  let windowRestoreSettleTimer = null;
  const handleWindowRestore = () => {
    const now = Date.now();
    if (now - lastWindowRestoreAt >= 80) {
      lastWindowRestoreAt = now;
      window.dispatchEvent(new CustomEvent('slate:layout-changed'));
    }
    if (windowRestoreSettleTimer !== null) clearTimeout(windowRestoreSettleTimer);
    windowRestoreSettleTimer = setTimeout(() => {
      windowRestoreSettleTimer = null;
      window.dispatchEvent(new CustomEvent('slate:layout-changed'));
    }, 120);
  };
  window.__TAURI__?.event?.listen?.('slate:main-restored', handleWindowRestore);
  window.__TAURI__?.event?.listen?.('slate:window-restored', handleWindowRestore);

  // --- Синхронизация настроек (slate_settings) и модальные окна ----------
  const loadSlateSettings = () => {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  };

  const saveSlateSettings = (patch) => {
    try {
      const next = { ...loadSlateSettings(), ...patch };
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
    } catch {
      // ignore storage errors
    }
  };

  let lastCloseToTray = true;
  const syncCloseBtnTooltip = (closeToTray) => {
    lastCloseToTray = Boolean(closeToTray);
    if (!windowCloseBtn) return;
    windowCloseBtn.title = lastCloseToTray ? t('topbar.minimizeToTray') : t('topbar.closeSlate');
  };

  windowCloseBtn?.addEventListener('click', () => {
    tauriInvoke('close_main_window').catch((err) => {
      console.error('Slate: close_main_window failed:', err);
    });
  });

  windowLayoutsBtn?.addEventListener('click', () => {
    openWindowLayoutsModal();
  });

  (async () => {
    const appCfg = await tauriInvoke('get_app_settings').catch(() => null);
    window.__slateAutoSleepWebPanels = Boolean(appCfg?.auto_sleep_web_panels);
    window.dispatchEvent(
      new CustomEvent('slate:auto-sleep-panels-changed', {
        detail: { enabled: window.__slateAutoSleepWebPanels },
      }),
    );
    if (appCfg && typeof appCfg.close_to_tray === 'boolean') {
      syncCloseBtnTooltip(appCfg.close_to_tray);
    }
    if (appCfg && typeof appCfg.startup_greeting_enabled === 'boolean') {
      saveSlateSettings({ startupGreeting: appCfg.startup_greeting_enabled });
    }
  })();

  const openSlateModal = ({ title, maxWidth = '560px', cardClass = '', hideHeader = false, render }) => {
    closeAudioMixer(true);
    closeMoreMenu(true);
    closeQuickToolsMenu(true);
    closeSceneMenu(true);
    if (activeModalClose) activeModalClose(true);

    const overlay = document.createElement('div');
    overlay.className = 'slate-modal-overlay';

    const card = document.createElement('div');
    card.className = 'slate-modal-card';
    if (cardClass) {
      const tokens = String(cardClass).trim().split(/\s+/).filter(Boolean);
      if (tokens.length) card.classList.add(...tokens);
    }
    card.style.maxWidth = maxWidth;

    const head = document.createElement('div');
    head.className = 'slate-modal-head';

    const titleEl = document.createElement('h2');
    titleEl.className = 'slate-modal-title';
    titleEl.textContent = title;

    const closeBtn = document.createElement('button');
    closeBtn.className = 'slate-modal-close';
    closeBtn.replaceChildren(createChromeIconSvg('close', 14));
    closeBtn.title = t('common.close');

    const body = document.createElement('div');
    body.className = 'slate-modal-body';

    head.append(titleEl, closeBtn);
    if (!hideHeader) card.appendChild(head);
    card.appendChild(body);
    overlay.appendChild(card);

    let closed = false;
    let finished = false;
    let closeTimer = null;
    let onCloseCb = null;
    let escGuardFn = null;
    const onEsc = (e) => {
      if (e.key === 'Escape') {
        if (typeof escGuardFn === 'function' && escGuardFn(e)) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        closeModal(false);
      }
    };

    const finish = () => {
      if (finished) return;
      finished = true;
      if (closeTimer !== null) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
      if (typeof onCloseCb === 'function') {
        try {
          onCloseCb();
        } catch {
          // ignore cleanup errors
        }
      }
      overlay.remove();
      syncWebviewModalOverlay();
    };

    const closeModal = (immediate = false) => {
      if (closed) {
        if (immediate) finish();
        return;
      }
      closed = true;
      window.removeEventListener('keydown', onEsc, true);
      if (activeModalClose === closeModal) activeModalClose = null;

      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      if (immediate || reduced) {
        finish();
      } else {
        overlay.classList.add('is-closing');
        closeTimer = setTimeout(finish, 150);
      }
    };

    activeModalClose = closeModal;
    closeBtn.addEventListener('click', () => closeModal(false));
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeModal(false);
    });
    window.addEventListener('keydown', onEsc, true);

    document.body.appendChild(overlay);
    syncWebviewModalOverlay();

    try {
      const maybePromise = render(body, closeModal, {
        titleEl,
        closeBtn,
        setOnClose: (fn) => {
          onCloseCb = fn;
        },
        setEscGuard: (fn) => {
          escGuardFn = fn;
        },
      });
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch((err) => {
          console.error('Slate: modal render failed:', err);
          closeModal(true);
        });
      }
    } catch (err) {
      console.error('Slate: modal render failed:', err);
      closeModal(true);
    }
  };

  initWindowLayouts({ openSlateModal, invoke: tauriInvoke });
  initPowerTimerTopbar({ openSlateModal, invoke: tauriInvoke });
  document.getElementById('clipboard-history-btn')?.addEventListener('click', () => {
    tauriInvoke('open_quick_capture', { tab: 'clipboard' }).catch(() => {});
  });

  // --- OTA-обновления (GitHub Releases) и Настройки ------------------------
  const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
  let currentAppVersion = '';
  let pendingUpdateInfo = null;
  let notifiedUpdateVersion = null;
  let isUpdateBannerOpen = false;
  let updateBannerHideTimer = null;
  const updateState = {
    checking: false,
    installing: false,
    percent: 0,
    downloaded: 0,
    total: null,
    stage: '',
    statusText: '',
    isError: false,
  };
  const updateSubscribers = new Set();

  const notifyUpdateSubscribers = () => {
    for (const fn of Array.from(updateSubscribers)) {
      if (fn() === false) updateSubscribers.delete(fn);
    }
  };

  const syncUpdateBadges = () => {
    const hasUpdate = Boolean(pendingUpdateInfo?.available && pendingUpdateInfo?.version);
    if (updateReadyBtn) {
      updateReadyBtn.hidden = !hasUpdate;
      if (hasUpdate) {
        updateReadyBtn.textContent = updateState.installing
          ? `↑ ${updateState.percent}%`
          : `↑ v${pendingUpdateInfo.version}`;
        updateReadyBtn.title = t('topbar.updateAvailableTitle', { version: pendingUpdateInfo.version });
      }
    }
    settingsBtn?.classList.toggle('has-update', hasUpdate);
  };

  const renderUpdateBanner = () => {
    if (!updateBannerEl) return false;
    const hasUpdate = Boolean(pendingUpdateInfo?.available && pendingUpdateInfo?.version);
    if (!hasUpdate) {
      updateBannerEl.classList.remove('is-visible');
      updateBannerEl.hidden = true;
      isUpdateBannerOpen = false;
      return true;
    }

    if (updateBannerTitleEl) {
      updateBannerTitleEl.textContent = t('updates.bannerTitleVersion', {
        version: pendingUpdateInfo.version,
      });
    }

    const notesText = String(pendingUpdateInfo.notes || '').trim();
    if (updateBannerNotesEl) {
      updateBannerNotesEl.hidden = !notesText;
      updateBannerNotesEl.textContent = notesText;
    }

    if (updateBannerErrorEl) {
      const showErr = Boolean(updateState.isError && updateState.statusText);
      updateBannerErrorEl.hidden = !showErr;
      updateBannerErrorEl.textContent = showErr ? updateState.statusText : '';
    }

    if (updateBannerProgEl) {
      updateBannerProgEl.hidden = !updateState.installing;
      if (updateState.installing) {
        if (updateBannerProgFillEl) {
          updateBannerProgFillEl.style.width = `${updateState.percent}%`;
        }
        if (updateBannerProgTextEl) {
          updateBannerProgTextEl.textContent =
            updateState.stage === 'installing'
              ? t('updates.installingRestart')
              : t('updates.downloadingPercent', { percent: updateState.percent });
        }
      }
    }

    if (updateBannerInstallBtn) {
      updateBannerInstallBtn.disabled = updateState.installing;
      updateBannerInstallBtn.textContent = updateState.installing
        ? updateState.stage === 'installing'
          ? t('updates.installingShort')
          : t('updates.downloadingShort', { percent: updateState.percent })
        : t('updates.updateNow');
    }

    return true;
  };

  const showUpdateBanner = () => {
    if (!updateBannerEl || !pendingUpdateInfo?.available) return;
    if (updateBannerHideTimer) {
      clearTimeout(updateBannerHideTimer);
      updateBannerHideTimer = null;
    }
    isUpdateBannerOpen = true;
    renderUpdateBanner();
    updateBannerEl.hidden = false;
    updateBannerEl.classList.remove('is-visible');
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (isUpdateBannerOpen) updateBannerEl.classList.add('is-visible');
      });
    });
  };

  const hideUpdateBanner = (immediate = false) => {
    if (!updateBannerEl) return;
    isUpdateBannerOpen = false;
    if (updateBannerHideTimer) {
      clearTimeout(updateBannerHideTimer);
      updateBannerHideTimer = null;
    }
    updateBannerEl.classList.remove('is-visible');
    if (immediate) {
      updateBannerEl.hidden = true;
      return;
    }
    updateBannerHideTimer = setTimeout(() => {
      if (!isUpdateBannerOpen) updateBannerEl.hidden = true;
      updateBannerHideTimer = null;
    }, 240);
  };

  updateSubscribers.add(renderUpdateBanner);

  const formatBytesMb = (bytes) => {
    const n = Number(bytes) || 0;
    if (n <= 0) return `0 ${t('common.unitMb')}`;
    if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} ${t('common.unitKb')}`;
    return `${(n / (1024 * 1024)).toFixed(1)} ${t('common.unitMb')}`;
  };

  tauriInvoke('get_app_version')
    .then((ver) => {
      if (typeof ver === 'string' && ver.trim()) {
        currentAppVersion = ver.trim();
        notifyUpdateSubscribers();
      }
    })
    .catch(() => {});

  window.__TAURI__?.event
    ?.listen?.('slate:update-progress', (event) => {
      const p = event?.payload || {};
      updateState.installing = true;
      updateState.isError = false;
      updateState.downloaded = Number(p.downloaded) || 0;
      updateState.total = typeof p.total === 'number' ? p.total : null;
      updateState.stage = String(p.stage || 'downloading');
      if (typeof p.percent === 'number') {
        updateState.percent = Math.max(0, Math.min(100, Math.round(p.percent)));
      }
      updateState.statusText =
        updateState.stage === 'installing'
          ? t('updates.installerLaunching')
          : t('updates.downloadingProgress', { percent: updateState.percent });
      syncUpdateBadges();
      notifyUpdateSubscribers();
    })
    ?.catch?.(() => {});

  const runUpdateCheck = async ({ silent = false } = {}) => {
    if (updateState.checking || updateState.installing) return;
    lastUpdateCheckAt = Date.now();
    updateState.checking = true;
    if (!silent) {
      updateState.isError = false;
      updateState.statusText = t('updates.checkingGithub');
      notifyUpdateSubscribers();
    }

    try {
      const info = await tauriInvoke('check_for_update');
      if (info?.currentVersion) currentAppVersion = info.currentVersion;
      if (info?.available && info?.version) {
        const isFirstSessionNotify = info.version !== notifiedUpdateVersion;
        pendingUpdateInfo = info;
        if (isFirstSessionNotify) {
          notifiedUpdateVersion = info.version;
        }
        updateState.isError = false;
        updateState.statusText = t('updates.foundVersion', { version: info.version });
        if (silent && isFirstSessionNotify) {
          showUpdateBanner();
        }
      } else {
        pendingUpdateInfo = null;
        hideUpdateBanner();
        if (!silent) {
          updateState.isError = false;
          updateState.statusText = t('updates.upToDate', { version: currentAppVersion });
        }
      }
    } catch (err) {
      if (!silent) {
        updateState.isError = true;
        updateState.statusText = String(err || t('updates.checkFailed'));
      }
    } finally {
      updateState.checking = false;
      syncUpdateBadges();
      notifyUpdateSubscribers();
    }
  };

  const runUpdateInstall = async () => {
    if (updateState.installing || !pendingUpdateInfo?.available) return;
    updateState.installing = true;
    updateState.isError = false;
    updateState.percent = 0;
    updateState.downloaded = 0;
    updateState.total = null;
    updateState.stage = 'downloading';
    updateState.statusText = t('updates.connectingGithub');
    syncUpdateBadges();
    notifyUpdateSubscribers();

    try {
      await tauriInvoke('install_available_update');
    } catch (err) {
      updateState.installing = false;
      updateState.stage = '';
      updateState.isError = true;
      updateState.statusText = String(err || t('updates.installFailed'));
      syncUpdateBadges();
      notifyUpdateSubscribers();
    }
  };

  // --- Модальное окно «Настройки» (v2.6 двухколоночный каркас) ------------
  let activeSettingsShell = null;
  const openSettingsTab = (tabId = 'general') => {
    if (activeSettingsShell) {
      activeSettingsShell.clearSearch();
      activeSettingsShell.setActiveTab(tabId);
    } else {
      openSettingsModal({ initialTab: tabId });
    }
  };
  window.openSettingsTab = openSettingsTab;

  const openSettingsModal = ({ focusUpdates = false, focusModules = false, initialTab = null } = {}) => {
    const startTab = initialTab || (focusModules ? 'modules' : focusUpdates ? 'system' : 'general');
    openSlateModal({
      title: t('settings.title'),
      maxWidth: '860px',
      cardClass: 'slate-settings-modal',
      hideHeader: true,
      render: async (body, closeModal, modalRefs = {}) => {
        const sec = document.createElement('div');
        sec.className = 'slate-settings-sentinel';

        let diagCtrl = null;
        let islandSoundsCtrl = null;
        let refreshDataSyncTab = () => {};
        let refreshWindowsDndStatus = () => {};

        const settingsShell = createSettingsShell({
          container: body,
          initialTab: startTab,
          onClose: () => closeModal(false),
          onTabChange: (tabId) => {
            if (tabId === 'system') diagCtrl?.refreshData();
            else if (tabId === 'island') {
              islandSoundsCtrl?.refreshCustomSounds?.();
              refreshWindowsDndStatus();
            } else if (tabId === 'data') {
              refreshDataSyncTab();
            } else if (tabId === 'hotkeys') {
              refreshHotkeyStatuses();
            }
          },
          getVersionText: () => (currentAppVersion ? `Slate v${currentAppVersion}` : 'Slate'),
        });
        activeSettingsShell = settingsShell;

        const secTitle = document.createElement('div');
        secTitle.className = 'slate-section-label';
        secTitle.textContent = t('settings.systemSection');

        const langLbl = document.createElement('div');
        langLbl.className = 'slate-setting-title';
        langLbl.textContent = t('settings.languageLabel');
        const langSelect = document.createElement('select');
        langSelect.className = 'slate-select';
        [
          { value: 'en', label: 'English' },
          { value: 'uk', label: 'Українська' },
          { value: 'ru', label: 'Русский' },
        ].forEach((optItem) => {
          const opt = document.createElement('option');
          opt.value = optItem.value;
          opt.textContent = optItem.label;
          langSelect.appendChild(opt);
        });
        langSelect.value = getLang();
        const langRowObj = createSettingsRow({
          title: t('settings.languageLabel'),
          controlEl: langSelect,
          searchTags: 'language locale english ukrainian russian',
        });

        const createToggleRow = (title, desc, searchTags = '') => {
          const item = document.createElement('div');
          item.className = 'slate-setting-item settings-row';
          item.dataset.settingsItem = '1';
          if (searchTags) item.dataset.searchTags = searchTags;

          const copy = document.createElement('div');
          copy.className = 'slate-setting-copy';
          const titleEl = document.createElement('div');
          titleEl.className = 'slate-setting-title';
          titleEl.textContent = title;
          copy.appendChild(titleEl);
          let descEl = null;
          if (desc) {
            descEl = document.createElement('div');
            descEl.className = 'slate-setting-desc';
            descEl.textContent = desc;
            copy.appendChild(descEl);
          }

          const swLabel = document.createElement('label');
          swLabel.className = 'slate-switch';
          const input = document.createElement('input');
          input.type = 'checkbox';
          const track = document.createElement('span');
          track.className = 'slate-switch-track';
          swLabel.append(input, track);

          item.append(copy, swLabel);
          return { item, input, titleEl, descEl };
        };

        const launchToggle = createToggleRow(t('settings.launchAtStartup'), null, 'autostart startup windows boot');
        const startMinToggle = createToggleRow(
          t('settings.startMinimized'),
          t('settings.startMinimizedDesc'),
          'minimized tray startup',
        );
        const trayToggle = createToggleRow(
          t('settings.closeToTray'),
          t('settings.closeToTrayDesc'),
          'tray minimize close',
        );
        const gameMinToggle = createToggleRow(
          t('settings.minimizeOnGameLaunch'),
          t('settings.minimizeOnGameLaunchDesc'),
          'game fullscreen minimize',
        );

        const clipboardAutoPasteToggle = createToggleRow(
          t('settings.clipboardAutoPaste'),
          t('settings.clipboardAutoPasteDesc'),
          'clipboard paste history',
        );
        const autoSleepPanelsToggle = createToggleRow(
          t('settings.autoSleepWebPanels'),
          t('settings.autoSleepWebPanelsDesc'),
          'sleep web panels ram memory idle unload ai webclip',
        );

        const monitorLbl = document.createElement('div');
        monitorLbl.className = 'slate-setting-title';
        monitorLbl.textContent = t('settings.monitorLabel');
        const monitorSelect = document.createElement('select');
        monitorSelect.className = 'slate-select';
        const primaryOpt = document.createElement('option');
        primaryOpt.value = '';
        primaryOpt.textContent = t('settings.monitorPrimary');
        monitorSelect.appendChild(primaryOpt);
        const monitorRowObj = createSettingsRow({
          title: t('settings.monitorLabel'),
          controlEl: monitorSelect,
          searchTags: 'monitor display screen primary',
        });
        const monitorField = monitorRowObj.rowEl;

        const openAppearanceBtn = document.createElement('button');
        openAppearanceBtn.type = 'button';
        openAppearanceBtn.className = 'slate-btn slate-btn-sm';
        openAppearanceBtn.textContent = t('settingsNav.grpAppearanceBtn');
        openAppearanceBtn.addEventListener('click', () => {
          closeModal(true);
          themeBtn?.click();
        });
        const appearanceRowObj = createSettingsRow({
          title: t('settingsNav.grpAppearanceRow'),
          desc: t('settingsNav.grpAppearanceDesc'),
          controlEl: openAppearanceBtn,
          searchTags: 'theme wallpaper surface shell accent color appearance',
        });

        const notifTitle = document.createElement('div');
        notifTitle.className = 'slate-section-label';
        notifTitle.textContent = t('settings.notificationsSection');

        const islandNotifToggle = createToggleRow(
          t('settings.islandNotifications'),
          t('settings.islandNotificationsDesc'),
          'island notifications toast windows',
        );

        const dndStatusRow = document.createElement('div');
        dndStatusRow.className = 'slate-notif-hint-row settings-row';
        dndStatusRow.dataset.settingsItem = '1';
        dndStatusRow.dataset.searchTags = 'dnd do not disturb windows focus assist';
        dndStatusRow.style.justifyContent = 'flex-start';
        dndStatusRow.style.gap = '8px';
        const dndStatusDot = document.createElement('span');
        dndStatusDot.style.width = '8px';
        dndStatusDot.style.height = '8px';
        dndStatusDot.style.borderRadius = '999px';
        dndStatusDot.style.flexShrink = '0';
        const dndStatusText = document.createElement('span');
        dndStatusText.className = 'slate-notif-hint-text';
        dndStatusRow.append(dndStatusDot, dndStatusText);

        let windowsDndActive = false;
        const renderWindowsDndStatus = () => {
          if (windowsDndActive) {
            dndStatusRow.style.borderColor = 'rgba(34, 197, 94, 0.35)';
            dndStatusRow.style.background = 'rgba(34, 197, 94, 0.08)';
            dndStatusDot.style.background = '#22c55e';
            dndStatusDot.style.boxShadow = '0 0 6px rgba(34, 197, 94, 0.65)';
            dndStatusText.style.color = '#bbf7d0';
            dndStatusText.textContent = t('settings.islandDndActive');
          } else {
            dndStatusRow.style.borderColor = '';
            dndStatusRow.style.background = '';
            dndStatusDot.style.background = 'rgba(156, 163, 175, 0.55)';
            dndStatusDot.style.boxShadow = 'none';
            dndStatusText.style.color = '';
            dndStatusText.textContent = t('settings.islandDndInactiveHint');
          }
        };
        renderWindowsDndStatus();

        refreshWindowsDndStatus = async () => {
          if (!sec.isConnected) return;
          const active = await tauriInvoke('get_windows_dnd_active').catch(() => false);
          if (!sec.isConnected) return;
          windowsDndActive = Boolean(active);
          renderWindowsDndStatus();
        };

        const telegramHintRow = document.createElement('div');
        telegramHintRow.className = 'slate-notif-hint-row settings-row';
        telegramHintRow.dataset.settingsItem = '1';
        telegramHintRow.dataset.searchTags = 'telegram notifications windows settings';
        const telegramHintText = document.createElement('span');
        telegramHintText.className = 'slate-notif-hint-text';
        telegramHintText.textContent = t('settings.islandTelegramHint');
        const winNotifSettingsBtn = document.createElement('button');
        winNotifSettingsBtn.type = 'button';
        winNotifSettingsBtn.className = 'slate-btn slate-btn-sm';
        winNotifSettingsBtn.textContent = t('settings.openWindowsNotifSettings');
        winNotifSettingsBtn.addEventListener('click', () => {
          tauriInvoke('open_windows_notification_settings').catch(() => {});
        });
        telegramHintRow.append(telegramHintText, winNotifSettingsBtn);

        const sourcesBox = document.createElement('div');
        sourcesBox.className = 'slate-notif-sources-box settings-row is-stacked';
        sourcesBox.dataset.settingsItem = '1';
        sourcesBox.dataset.searchTags = 'blocked sources filter mute app';
        const sourcesLbl = document.createElement('div');
        sourcesLbl.className = 'slate-setting-title';
        sourcesLbl.textContent = t('settings.notificationSourcesLabel');
        const sourcesHint = document.createElement('div');
        sourcesHint.className = 'slate-setting-desc';
        sourcesHint.textContent = t('settings.notificationSourcesHint');
        const addSourceRow = document.createElement('div');
        addSourceRow.className = 'slate-row';
        const addSourceInput = document.createElement('input');
        addSourceInput.type = 'text';
        addSourceInput.className = 'slate-input';
        addSourceInput.placeholder = t('settings.blockSourcePlaceholder');
        const addSourceBtn = document.createElement('button');
        addSourceBtn.type = 'button';
        addSourceBtn.className = 'slate-btn slate-btn-sm';
        addSourceBtn.textContent = t('settings.blockSourceAddBtn');
        addSourceRow.append(addSourceInput, addSourceBtn);
        const sourcesChips = document.createElement('div');
        sourcesChips.className = 'slate-notif-chips';
        sourcesBox.append(sourcesLbl, sourcesHint, addSourceRow, sourcesChips);

        const testNotifRow = document.createElement('div');
        testNotifRow.className = 'slate-row';
        const testShortNotifBtn = document.createElement('button');
        testShortNotifBtn.type = 'button';
        testShortNotifBtn.className = 'slate-btn slate-btn-sm';
        testShortNotifBtn.textContent = t('settings.testIslandNotifShort');
        const testLongNotifBtn = document.createElement('button');
        testLongNotifBtn.type = 'button';
        testLongNotifBtn.className = 'slate-btn slate-btn-sm';
        testLongNotifBtn.textContent = t('settings.testIslandNotifLong');
        testNotifRow.append(testShortNotifBtn, testLongNotifBtn);
        const testNotifRowObj = createSettingsRow({
          title: t('settingsNav.grpIslandTestRow'),
          controlEl: testNotifRow,
          searchTags: 'test notification preview island toast',
        });

        const greetingToggle = createToggleRow(
          t('settings.startupGreeting'),
          t('settings.startupGreetingDesc'),
          'greeting startup welcome toast',
        );

        const statusEl = document.createElement('div');
        statusEl.className = 'slate-modal-status';

        const islandSoundsWrap = document.createElement('div');
        islandSoundsCtrl = mountIslandSoundsSettings(islandSoundsWrap, {
          onStatus: (msg, isErr) => {
            lastStatusKey = null;
            statusEl.textContent = msg || '';
            statusEl.classList.toggle('is-error', Boolean(isErr));
          },
        });

        settingsShell.statusFooterEl.appendChild(statusEl);
        settingsShell.panes.general.appendChild(sec);
        sec.hidden = true;

        const updSec = document.createElement('div');
        updSec.className = 'slate-modal-section';
        if (focusUpdates) updSec.classList.add('is-highlighted');

        const updTitle = document.createElement('div');
        updTitle.className = 'slate-section-label';
        updTitle.textContent = t('updates.sectionTitle');

        const updTopRow = document.createElement('div');
        updTopRow.className = 'slate-update-row';

        const verBadge = document.createElement('span');
        verBadge.className = 'slate-version-badge';

        const checkUpdBtn = document.createElement('button');
        checkUpdBtn.className = 'slate-btn slate-btn-sm';
        checkUpdBtn.textContent = t('updates.checkBtn');

        updTopRow.append(verBadge, checkUpdBtn);

        const updStatusEl = document.createElement('div');
        updStatusEl.className = 'slate-modal-status slate-update-status';

        const updCard = document.createElement('div');
        updCard.className = 'slate-update-card';
        updCard.hidden = true;

        const updCardHead = document.createElement('div');
        updCardHead.className = 'slate-update-card-head';

        const updNotes = document.createElement('div');
        updNotes.className = 'slate-update-notes';

        const updProgWrap = document.createElement('div');
        updProgWrap.className = 'slate-update-progress-wrap';
        updProgWrap.hidden = true;

        const updProgTrack = document.createElement('div');
        updProgTrack.className = 'slate-update-progress-track';
        const updProgFill = document.createElement('div');
        updProgFill.className = 'slate-update-progress-fill';
        updProgTrack.appendChild(updProgFill);

        const updProgMeta = document.createElement('div');
        updProgMeta.className = 'slate-update-progress-meta';
        updProgWrap.append(updProgTrack, updProgMeta);

        const installUpdBtn = document.createElement('button');
        installUpdBtn.className = 'slate-btn slate-btn-primary';

        updCard.append(updCardHead, updNotes, updProgWrap, installUpdBtn);
        updSec.append(updTitle, updTopRow, updStatusEl, updCard);

        const guideSec = document.createElement('div');
        guideSec.className = 'slate-modal-section';
        const guideTitle = document.createElement('div');
        guideTitle.className = 'slate-section-label';
        guideTitle.textContent = t('settings.guideSection');
        const guideRow = document.createElement('div');
        guideRow.className = 'slate-row';
        const replayOnboardingBtn = document.createElement('button');
        replayOnboardingBtn.type = 'button';
        replayOnboardingBtn.className = 'slate-btn';
        replayOnboardingBtn.textContent = t('settings.replayOnboarding');
        const whatsNewVersion = () =>
          hasChangelogTour(currentAppVersion) ? currentAppVersion : getLatestChangelogVersion();
        const whatsNewBtn = document.createElement('button');
        whatsNewBtn.type = 'button';
        whatsNewBtn.className = 'slate-btn';
        whatsNewBtn.textContent = t('settings.releaseHistory', { version: whatsNewVersion() });
        guideRow.append(replayOnboardingBtn, whatsNewBtn);
        guideSec.append(guideTitle, guideRow);

        replayOnboardingBtn.addEventListener('click', () => {
          closeModal(true);
          openOnboarding({ isReplay: true, currentVersion: currentAppVersion });
        });
        whatsNewBtn.addEventListener('click', () => {
          closeModal(true);
          openReleaseHistory({ initialVersion: whatsNewVersion() });
        });

        const hkSec = document.createElement('div');
        hkSec.className = 'slate-modal-section';
        const hkHead = document.createElement('div');
        hkHead.className = 'slate-hk-head';
        const hkTitle = document.createElement('div');
        hkTitle.className = 'slate-section-label';
        hkTitle.textContent = t('settings.hotkeysSection');
        const hkResetBtn = document.createElement('button');
        hkResetBtn.type = 'button';
        hkResetBtn.className = 'slate-btn slate-btn-sm';
        hkResetBtn.textContent = t('settings.hotkeysResetBtn');
        hkHead.append(hkTitle, hkResetBtn);

        const hkList = document.createElement('div');
        hkList.className = 'slate-hk-list';
        const hkActions = [
          { field: 'toggleMain', labelKey: 'settings.hotkeyToggleMain' },
          { field: 'toggleIsland', labelKey: 'settings.hotkeyToggleIsland' },
          { field: 'quickCapture', labelKey: 'settings.hotkeyQuickCapture' },
          { field: 'quickClipboard', labelKey: 'settings.hotkeyQuickClipboard', clearable: true },
          { field: 'toggleMicMute', labelKey: 'settings.hotkeyMicMute' },
          { field: 'toggleAiPanel', labelKey: 'settings.hotkeyToggleAiPanel', clearable: true },
          { field: 'screenTranslate', labelKey: 'settings.hotkeyScreenTranslate', clearable: true },
          { field: 'screenOcr', labelKey: 'settings.hotkeyScreenOcr' },
          { field: 'screenPin', labelKey: 'settings.hotkeyScreenPin', clearable: true },
          { field: 'colorPicker', labelKey: 'settings.hotkeyColorPicker', clearable: true },
          { field: 'peekWindow', labelKey: 'settings.hotkeyPeekWindow', clearable: true },
        ];
        const hkRowRefs = {};
        hkActions.forEach(({ field, labelKey, clearable }) => {
          const row = document.createElement('div');
          row.className = 'slate-hk-row settings-row';
          row.dataset.settingsItem = '1';
          row.dataset.searchTags = `hotkey shortcut ${field}`;
          const info = document.createElement('div');
          info.className = 'slate-hk-info';
          const lbl = document.createElement('span');
          lbl.className = 'slate-hk-label';
          lbl.textContent = t(labelKey);
          const conflictEl = document.createElement('span');
          conflictEl.className = 'slate-hk-conflict-hint';
          conflictEl.hidden = true;
          info.append(lbl, conflictEl);
          const recBtn = document.createElement('button');
          recBtn.type = 'button';
          recBtn.className = 'slate-hk-recorder';
          let clearBtn = null;
          if (clearable) {
            const controls = document.createElement('div');
            controls.className = 'slate-hk-controls';
            clearBtn = document.createElement('button');
            clearBtn.type = 'button';
            clearBtn.className = 'slate-hk-clear';
            clearBtn.appendChild(createChromeIconSvg('close', 11));
            controls.append(recBtn, clearBtn);
            row.append(info, controls);
          } else {
            row.append(info, recBtn);
          }
          hkList.appendChild(row);
          hkRowRefs[field] = {
            row,
            lbl,
            conflictEl,
            recBtn,
            clearBtn,
            labelKey,
            clearable: Boolean(clearable),
          };
        });

        const hkStatusEl = document.createElement('div');
        hkStatusEl.className = 'slate-modal-status slate-hk-status';
        const gameGuardToggle = createToggleRow(
          t('settings.disableHotkeysInGames'),
          t('settings.disableHotkeysInGamesDesc'),
        );
        hkSec.append(hkHead, hkList, hkStatusEl, gameGuardToggle.item);

        const backupSec = document.createElement('div');
        backupSec.className = 'slate-modal-section';
        const backupTitle = document.createElement('div');
        backupTitle.className = 'slate-section-label';
        backupTitle.textContent = t('backup.sectionTitle');
        const backupDesc = document.createElement('div');
        backupDesc.className = 'slate-backup-desc';
        backupDesc.textContent = t('backup.sectionDesc');

        const backupClipLabel = document.createElement('label');
        backupClipLabel.className = 'slate-backup-check';
        const backupClipInput = document.createElement('input');
        backupClipInput.type = 'checkbox';
        backupClipInput.checked = false;
        const backupClipSpan = document.createElement('span');
        backupClipSpan.textContent = t('backup.includeClipboard');
        backupClipLabel.append(backupClipInput, backupClipSpan);

        const backupBtnRow = document.createElement('div');
        backupBtnRow.className = 'slate-row';
        const backupExportBtn = document.createElement('button');
        backupExportBtn.type = 'button';
        backupExportBtn.className = 'slate-btn';
        backupExportBtn.textContent = t('backup.exportBtn');
        const backupImportBtn = document.createElement('button');
        backupImportBtn.type = 'button';
        backupImportBtn.className = 'slate-btn';
        backupImportBtn.textContent = t('backup.importBtn');
        backupBtnRow.append(backupExportBtn, backupImportBtn);

        const backupPreviewCard = document.createElement('div');
        backupPreviewCard.className = 'slate-backup-preview';
        backupPreviewCard.hidden = true;
        const backupPreviewTitle = document.createElement('div');
        backupPreviewTitle.className = 'slate-backup-preview-title';
        const backupPreviewMeta = document.createElement('div');
        backupPreviewMeta.className = 'slate-backup-preview-meta';
        const backupPreviewActions = document.createElement('div');
        backupPreviewActions.className = 'slate-backup-preview-actions';
        const backupRestoreBtn = document.createElement('button');
        backupRestoreBtn.type = 'button';
        backupRestoreBtn.className = 'slate-btn slate-btn-primary';
        const backupCancelBtn = document.createElement('button');
        backupCancelBtn.type = 'button';
        backupCancelBtn.className = 'slate-btn';
        backupPreviewActions.append(backupRestoreBtn, backupCancelBtn);
        backupPreviewCard.append(backupPreviewTitle, backupPreviewMeta, backupPreviewActions);

        const backupStatusEl = document.createElement('div');
        backupStatusEl.className = 'slate-modal-status slate-backup-status';

        let pendingBackupPreview = null;
        let backupStatusKey = null;
        let backupStatusIsErr = false;

        const setBackupStatus = (key, isErr = false, rawText = null) => {
          backupStatusKey = key;
          backupStatusIsErr = Boolean(isErr);
          backupStatusEl.textContent = rawText !== null ? rawText : key ? t(key) : '';
          backupStatusEl.classList.toggle('is-error', backupStatusIsErr);
        };

        const mapBackupErrKey = (err) => {
          const msg = String(err || '');
          if (msg.includes('too_large')) return 'backup.errTooLarge';
          if (msg.includes('unsupported_version')) return 'backup.errUnsupportedVersion';
          if (msg.includes('invalid_format')) return 'backup.errInvalidFormat';
          return 'backup.errReadFailed';
        };

        const collectSlateStorage = () => {
          const out = {};
          try {
            for (let i = 0; i < localStorage.length; i += 1) {
              const key = localStorage.key(i);
              if (!key || !key.startsWith('slate_')) continue;
              const val = localStorage.getItem(key);
              if (val !== null) out[key] = val;
            }
          } catch {
            // ignore storage errors
          }
          return out;
        };

        const formatBackupDate = (ms) => {
          const num = Number(ms);
          if (!Number.isFinite(num) || num <= 0) return '—';
          try {
            return new Date(num).toLocaleString();
          } catch {
            return '—';
          }
        };

        const renderBackupPreview = () => {
          if (!pendingBackupPreview) {
            backupPreviewCard.hidden = true;
            return;
          }
          backupPreviewCard.hidden = false;
          backupPreviewTitle.textContent = t('backup.previewTitle');
          backupRestoreBtn.textContent = t('backup.restoreBtn');
          backupCancelBtn.textContent = t('common.cancel');
          const ver = pendingBackupPreview.appVersion || '—';
          const clipText = pendingBackupPreview.hasClipboard
            ? t('backup.previewClipboardYes', { count: pendingBackupPreview.clipboardCount || 0 })
            : t('backup.previewClipboardNo');
          const previewLines = [
            t('backup.previewDate', { date: formatBackupDate(pendingBackupPreview.exportedAtMs) }),
            t('backup.previewVersion', { version: ver }),
            t('backup.previewKeys', { count: pendingBackupPreview.storageKeysCount || 0 }),
            t('backup.previewLayouts', { count: pendingBackupPreview.layoutsCount || 0 }),
          ];
          if ((pendingBackupPreview.mediaCount || 0) > 0) {
            previewLines.push(t('backup.previewMedia', { count: pendingBackupPreview.mediaCount }));
          }
          previewLines.push(clipText);
          backupPreviewMeta.replaceChildren(
            ...previewLines.map((text) => {
              const span = document.createElement('span');
              span.textContent = text;
              return span;
            }),
          );
        };

        backupExportBtn.addEventListener('click', async () => {
          backupExportBtn.disabled = true;
          setBackupStatus(null, false);
          try {
            const res = await tauriInvoke('export_full_backup', {
              localStorage: collectSlateStorage(),
              includeClipboard: backupClipInput.checked,
            });
            if (res?.saved) {
              setBackupStatus('backup.exportSuccess', false);
            }
          } catch (err) {
            setBackupStatus(null, true, t('common.errorPrefix', { error: err }));
          } finally {
            backupExportBtn.disabled = false;
          }
        });

        backupImportBtn.addEventListener('click', async () => {
          backupImportBtn.disabled = true;
          setBackupStatus(null, false);
          try {
            const preview = await tauriInvoke('pick_and_inspect_backup');
            if (preview) {
              pendingBackupPreview = preview;
              renderBackupPreview();
            }
          } catch (err) {
            pendingBackupPreview = null;
            renderBackupPreview();
            setBackupStatus(mapBackupErrKey(err), true);
          } finally {
            backupImportBtn.disabled = false;
          }
        });

        backupCancelBtn.addEventListener('click', () => {
          pendingBackupPreview = null;
          renderBackupPreview();
        });

        backupRestoreBtn.addEventListener('click', async () => {
          if (!pendingBackupPreview?.filePath) return;
          backupRestoreBtn.disabled = true;
          backupCancelBtn.disabled = true;
          backupExportBtn.disabled = true;
          backupImportBtn.disabled = true;
          try {
            const res = await tauriInvoke('apply_full_backup', {
              filePath: pendingBackupPreview.filePath,
              currentLocalStorage: collectSlateStorage(),
            });
            const keysToRemove = [];
            for (let i = 0; i < localStorage.length; i += 1) {
              const k = localStorage.key(i);
              if (k && k.startsWith('slate_')) keysToRemove.push(k);
            }
            keysToRemove.forEach((k) => localStorage.removeItem(k));
            if (res?.localStorage && typeof res.localStorage === 'object') {
              Object.entries(res.localStorage).forEach(([k, v]) => {
                if (k.startsWith('slate_') && typeof v === 'string') {
                  localStorage.setItem(k, v);
                }
              });
            }
            if (res?.settings?.language) {
              localStorage.setItem('slate_lang', res.settings.language);
            }
            pendingBackupPreview = null;
            renderBackupPreview();
            const hasWarn = Array.isArray(res?.hotkeyWarnings) && res.hotkeyWarnings.length > 0;
            setBackupStatus(
              hasWarn ? 'backup.restoreSuccessWithHotkeyWarn' : 'backup.restoreSuccessReloading',
              false,
            );
            await flushStorageSync();
            setTimeout(() => window.location.reload(), 500);
          } catch (err) {
            backupRestoreBtn.disabled = false;
            backupCancelBtn.disabled = false;
            backupExportBtn.disabled = false;
            backupImportBtn.disabled = false;
            setBackupStatus(mapBackupErrKey(err), true);
          }
        });

        const modSec = document.createElement('div');
        modSec.className = 'slate-modal-section';
        if (focusModules) modSec.classList.add('is-highlighted');
        const modHead = document.createElement('div');
        modHead.className = 'slate-mod-head';
        const modTitle = document.createElement('div');
        modTitle.className = 'slate-section-label';
        modTitle.textContent = t('settings.modulesSection');
        const modEnableAllBtn = document.createElement('button');
        modEnableAllBtn.type = 'button';
        modEnableAllBtn.className = 'slate-btn slate-btn-sm';
        modEnableAllBtn.textContent = t('settings.modulesEnableAllBtn');
        modHead.append(modTitle, modEnableAllBtn);

        const modDesc = document.createElement('div');
        modDesc.className = 'slate-mod-desc';
        modDesc.textContent = t('settings.modulesDesc');

        const modGroupRefs = [];
        const modInputRefs = new Map();
        const modGroupsWrap = document.createElement('div');
        modGroupsWrap.className = 'slate-mod-groups';

        const syncModulesUi = () => {
          const disabled = getDisabledModules();
          modEnableAllBtn.hidden = disabled.size === 0;
          modInputRefs.forEach(({ input }, type) => {
            input.checked = !disabled.has(type);
          });
        };

        WIDGET_MODULE_GROUPS.forEach((group) => {
          const gWrap = document.createElement('div');
          gWrap.className = 'slate-mod-group';
          const gLabel = document.createElement('div');
          gLabel.className = 'slate-mod-group-label';
          gLabel.textContent = t(group.labelKey);
          const gList = document.createElement('div');
          gList.className = 'slate-mod-list';

          group.items.forEach((item) => {
            const row = document.createElement('div');
            row.className = 'slate-mod-row settings-row';
            row.dataset.settingsItem = '1';
            row.dataset.searchTags = `module widget ${item.type}`;
            const left = document.createElement('div');
            left.className = 'slate-mod-left';
            const iconWrap = document.createElement('span');
            iconWrap.className = 'slate-mod-icon';
            iconWrap.appendChild(createWidgetIconSvg(item.type, 14));
            const nameEl = document.createElement('span');
            nameEl.className = 'slate-mod-name';
            nameEl.textContent = t(item.labelKey);
            left.append(iconWrap, nameEl);

            const swLabel = document.createElement('label');
            swLabel.className = 'slate-switch';
            const input = document.createElement('input');
            input.type = 'checkbox';
            const track = document.createElement('span');
            track.className = 'slate-switch-track';
            swLabel.append(input, track);

            input.addEventListener('change', () => {
              setModuleEnabled(item.type, input.checked);
              syncModulesUi();
            });

            row.append(left, swLabel);
            gList.appendChild(row);
            modInputRefs.set(item.type, { input, nameEl, labelKey: item.labelKey });
          });

          gWrap.append(gLabel, gList);
          modGroupsWrap.appendChild(gWrap);
          modGroupRefs.push({ el: gLabel, labelKey: group.labelKey });
        });

        modEnableAllBtn.addEventListener('click', () => {
          enableAllModules();
          syncModulesUi();
        });

        syncModulesUi();
        modSec.append(modHead, modDesc, modGroupsWrap);

        // --- Data & Sync section (v2.4) ---
        const dataSyncSec = document.createElement('div');
        dataSyncSec.className = 'slate-modal-section';
        const dsHead = document.createElement('div');
        dsHead.className = 'slate-storage-head';
        const dsTitle = document.createElement('div');
        dsTitle.className = 'slate-section-label';
        const dsBadge = document.createElement('span');
        dsBadge.className = 'slate-storage-badge';
        const dsSize = document.createElement('span');
        dsSize.className = 'slate-storage-size';
        dsHead.append(dsTitle, dsBadge, dsSize);

        const dsPathEl = document.createElement('div');
        dsPathEl.className = 'slate-storage-path';
        dsPathEl.textContent = '—';

        const dsBtnRow = document.createElement('div');
        dsBtnRow.className = 'slate-row';
        const dsOpenBtn = document.createElement('button');
        dsOpenBtn.type = 'button';
        dsOpenBtn.className = 'slate-btn';
        const dsChangeBtn = document.createElement('button');
        dsChangeBtn.type = 'button';
        dsChangeBtn.className = 'slate-btn';
        const dsResetBtn = document.createElement('button');
        dsResetBtn.type = 'button';
        dsResetBtn.className = 'slate-btn';
        dsResetBtn.hidden = true;
        dsBtnRow.append(dsOpenBtn, dsChangeBtn, dsResetBtn);

        const dsConflictCard = document.createElement('div');
        dsConflictCard.className = 'slate-storage-conflict';
        dsConflictCard.hidden = true;
        const dsConflictTitle = document.createElement('div');
        dsConflictTitle.className = 'slate-storage-conflict-title';
        const dsConflictMeta = document.createElement('div');
        dsConflictMeta.className = 'slate-storage-conflict-meta';
        const dsConflictActs = document.createElement('div');
        dsConflictActs.className = 'slate-storage-conflict-actions';
        const dsUseFolderBtn = document.createElement('button');
        dsUseFolderBtn.type = 'button';
        dsUseFolderBtn.className = 'slate-btn slate-btn-primary';
        const dsOverwriteBtn = document.createElement('button');
        dsOverwriteBtn.type = 'button';
        dsOverwriteBtn.className = 'slate-btn';
        const dsConflictCancelBtn = document.createElement('button');
        dsConflictCancelBtn.type = 'button';
        dsConflictCancelBtn.className = 'slate-btn';
        dsConflictActs.append(dsUseFolderBtn, dsOverwriteBtn, dsConflictCancelBtn);
        dsConflictCard.append(dsConflictTitle, dsConflictMeta, dsConflictActs);

        const dsHint = document.createElement('div');
        dsHint.className = 'slate-storage-hint';

        const dsBackupsToggle = document.createElement('button');
        dsBackupsToggle.type = 'button';
        dsBackupsToggle.className = 'slate-storage-toggle';
        const dsBackupsToggleLbl = document.createElement('span');
        dsBackupsToggle.append(createChromeIconSvg('chevron-right', 12), dsBackupsToggleLbl);
        const dsBackupsList = document.createElement('div');
        dsBackupsList.className = 'slate-storage-backups';
        dsBackupsList.hidden = true;

        const dsStatusEl = document.createElement('div');
        dsStatusEl.className = 'slate-modal-status slate-backup-status';

        let dsState = null;
        let dsBackups = [];
        let dsBackupsOpen = false;
        let dsPendingDir = null;
        let dsPendingInspect = null;
        let dsConfirmBackup = null;
        let dsStatusKey = null;
        let dsStatusIsErr = false;
        let exportPathsCtrl = null;

        const formatStorageBytes = (bytes) => {
          const n = Math.max(0, Number(bytes) || 0);
          if (n >= 1024 * 1024) {
            return t('storage.unitMb', { value: (n / (1024 * 1024)).toFixed(1) });
          }
          if (n >= 1024) {
            return t('storage.unitKb', { value: Math.max(1, Math.round(n / 1024)) });
          }
          return t('storage.unitBytes', { value: Math.round(n) });
        };

        const setDsStatus = (key, isErr) => {
          dsStatusKey = key;
          dsStatusIsErr = Boolean(isErr);
          dsStatusEl.textContent = key ? t(key) : '';
          dsStatusEl.classList.toggle('is-error', dsStatusIsErr);
        };

        const renderDsConflict = () => {
          if (!dsPendingDir || !dsPendingInspect) {
            dsConflictCard.hidden = true;
            return;
          }
          dsConflictCard.hidden = false;
          dsConflictTitle.textContent = t('storage.conflictTitle');
          dsConflictMeta.textContent = t('storage.conflictMeta', {
            count: dsPendingInspect.entry_count || 0,
            date: formatBackupDate(dsPendingInspect.updated_at_ms),
          });
          dsUseFolderBtn.textContent = t('storage.useFolderBtn');
          dsOverwriteBtn.textContent = t('storage.overwriteBtn');
          dsConflictCancelBtn.textContent = t('common.cancel');
        };

        const renderDsBackups = () => {
          dsBackupsToggle.classList.toggle('is-open', dsBackupsOpen);
          dsBackupsList.hidden = !dsBackupsOpen;
          dsBackupsToggleLbl.textContent = t('storage.backupsToggle');
          if (!dsBackupsOpen) return;
          if (!dsBackups.length) {
            const empty = document.createElement('div');
            empty.className = 'slate-storage-empty';
            empty.textContent = t('storage.backupsEmpty');
            dsBackupsList.replaceChildren(empty);
            return;
          }
          dsBackupsList.replaceChildren(
            ...dsBackups.map((item) => {
              const row = document.createElement('div');
              row.className = 'slate-storage-backup-row';
              const meta = document.createElement('span');
              meta.className = 'slate-storage-backup-meta';
              meta.textContent = `${item.date} · ${formatStorageBytes(item.size_bytes)}`;
              const acts = document.createElement('div');
              acts.className = 'slate-storage-backup-acts';
              if (dsConfirmBackup === item.filename) {
                const confirmBtn = document.createElement('button');
                confirmBtn.type = 'button';
                confirmBtn.className = 'slate-btn slate-btn-primary';
                confirmBtn.textContent = t('storage.confirmRestoreBtn');
                confirmBtn.addEventListener('click', async () => {
                  confirmBtn.disabled = true;
                  try {
                    const entries = await tauriInvoke('storage_restore_backup', {
                      filename: item.filename,
                    });
                    applyHydratedEntries(entries, Date.now());
                    setDsStatus('storage.reloadingStatus', false);
                    setTimeout(() => window.location.reload(), 450);
                  } catch {
                    setDsStatus('storage.errRestoreFailed', true);
                    dsConfirmBackup = null;
                    renderDsBackups();
                  }
                });
                const cancelB = document.createElement('button');
                cancelB.type = 'button';
                cancelB.className = 'slate-btn';
                cancelB.textContent = t('common.cancel');
                cancelB.addEventListener('click', () => {
                  dsConfirmBackup = null;
                  renderDsBackups();
                });
                acts.append(confirmBtn, cancelB);
              } else {
                const restBtn = document.createElement('button');
                restBtn.type = 'button';
                restBtn.className = 'slate-btn';
                restBtn.textContent = t('storage.restoreBtn');
                restBtn.addEventListener('click', () => {
                  dsConfirmBackup = item.filename;
                  renderDsBackups();
                });
                acts.append(restBtn);
              }
              row.append(meta, acts);
              return row;
            }),
          );
        };

        const renderDataSyncUI = () => {
          dsTitle.textContent = t('storage.sectionTitle');
          dsOpenBtn.textContent = t('storage.openFolderBtn');
          dsChangeBtn.textContent = t('storage.changeFolderBtn');
          dsResetBtn.textContent = t('storage.resetDefaultBtn');
          dsHint.textContent = t('storage.syncHint');
          if (dsState) {
            const isSync = Boolean(dsState.is_custom_dir);
            dsBadge.textContent = isSync ? t('storage.badgeSync') : t('storage.badgeDefault');
            dsBadge.classList.toggle('is-sync', isSync);
            dsSize.textContent = t('storage.sizeLabel', {
              size: formatStorageBytes(dsState.file_size_bytes),
            });
            dsPathEl.textContent = dsState.data_dir || '—';
            dsPathEl.title = dsState.data_dir || '';
            dsResetBtn.hidden = !isSync;
          } else {
            dsBadge.textContent = t('storage.badgeDefault');
            dsBadge.classList.remove('is-sync');
            dsSize.textContent = '';
          }
          renderDsConflict();
          renderDsBackups();
          if (dsStatusKey) dsStatusEl.textContent = t(dsStatusKey);
          exportPathsCtrl?.refreshState();
        };

        const applyDataDirSwitch = async (newDir, copyExisting) => {
          dsOpenBtn.disabled = true;
          dsChangeBtn.disabled = true;
          dsResetBtn.disabled = true;
          dsUseFolderBtn.disabled = true;
          dsOverwriteBtn.disabled = true;
          try {
            if (copyExisting) await flushStorageSync();
            const res = await tauriInvoke('storage_set_data_dir', { newDir, copyExisting });
            if (res?.exists && res.entries && typeof res.entries === 'object') {
              applyHydratedEntries(res.entries, res.updated_at_ms || 0);
            }
            dsPendingDir = null;
            dsPendingInspect = null;
            renderDsConflict();
            setDsStatus(
              newDir === null ? 'storage.folderResetStatus' : 'storage.reloadingStatus',
              false,
            );
            setTimeout(() => window.location.reload(), 450);
          } catch {
            setDsStatus('storage.errSwitchFailed', true);
            dsOpenBtn.disabled = false;
            dsChangeBtn.disabled = false;
            dsResetBtn.disabled = false;
            dsUseFolderBtn.disabled = false;
            dsOverwriteBtn.disabled = false;
          }
        };

        dsOpenBtn.addEventListener('click', () => {
          tauriInvoke('storage_open_data_dir').catch(() => setDsStatus('storage.errOpenFailed', true));
        });
        dsChangeBtn.addEventListener('click', async () => {
          setDsStatus(null, false);
          try {
            const picked = await tauriInvoke('storage_pick_data_dir');
            if (!picked) return;
            const info = await tauriInvoke('storage_inspect_dir', { path: picked });
            if (info?.has_existing_data) {
              dsPendingDir = picked;
              dsPendingInspect = info;
              renderDsConflict();
            } else {
              await applyDataDirSwitch(picked, true);
            }
          } catch {
            setDsStatus('storage.errSwitchFailed', true);
          }
        });
        dsResetBtn.addEventListener('click', () => applyDataDirSwitch(null, true));
        dsUseFolderBtn.addEventListener('click', () => {
          if (dsPendingDir) applyDataDirSwitch(dsPendingDir, false);
        });
        dsOverwriteBtn.addEventListener('click', () => {
          if (dsPendingDir) applyDataDirSwitch(dsPendingDir, true);
        });
        dsConflictCancelBtn.addEventListener('click', () => {
          dsPendingDir = null;
          dsPendingInspect = null;
          renderDsConflict();
        });
        dsBackupsToggle.addEventListener('click', async () => {
          dsBackupsOpen = !dsBackupsOpen;
          dsConfirmBackup = null;
          if (dsBackupsOpen) {
            try {
              const list = await tauriInvoke('storage_list_backups');
              dsBackups = Array.isArray(list) ? list : [];
            } catch {
              dsBackups = [];
            }
          }
          renderDsBackups();
        });

        dataSyncSec.append(
          dsHead,
          dsPathEl,
          dsBtnRow,
          dsConflictCard,
          dsHint,
          dsBackupsToggle,
          dsBackupsList,
          dsStatusEl,
        );
        renderDataSyncUI();
        tauriInvoke('storage_load')
          .then((res) => {
            dsState = res;
            renderDataSyncUI();
          })
          .catch(() => {});

        backupSec.append(backupTitle, backupDesc, backupClipLabel, backupBtnRow, backupPreviewCard, backupStatusEl);

        diagCtrl = mountDiagnosticsSection({
          invoke: tauriInvoke,
          onOpenBugReport: () => openBugReportFromApp(),
          getActiveShellLabel: () => {
            const raw = document.documentElement.getAttribute('data-surface') || 'slate-noir';
            return raw;
          },
          getModulesCounts: () => {
            const total = WIDGET_MODULE_GROUPS.reduce((sum, g) => sum + g.items.length, 0);
            const disabled = getDisabledModules();
            let hiddenCount = 0;
            WIDGET_MODULE_GROUPS.forEach((g) => {
              g.items.forEach((it) => {
                if (disabled.has(it.type)) hiddenCount += 1;
              });
            });
            return { active: Math.max(0, total - hiddenCount), total };
          },
          getLoadedLazyStats: getLazyModulesStats,
        });

        // --- Assemble all 6 logical panes (v2.6) ---
        const grpInterface = createSettingsGroup({ labelKey: 'settingsNav.grpInterface' });
        grpInterface.cardEl.append(langRowObj.rowEl, monitorRowObj.rowEl, appearanceRowObj.rowEl);

        const grpBehavior = createSettingsGroup({ labelKey: 'settingsNav.grpBehavior' });
        grpBehavior.cardEl.append(
          launchToggle.item,
          startMinToggle.item,
          trayToggle.item,
          gameMinToggle.item,
          clipboardAutoPasteToggle.item,
          autoSleepPanelsToggle.item,
          greetingToggle.item,
        );
        settingsShell.panes.general.append(grpInterface.groupEl, grpBehavior.groupEl);

        const modIntro = document.createElement('div');
        modIntro.className = 'settings-pane-intro';
        modIntro.append(modDesc, modEnableAllBtn);
        settingsShell.panes.modules.append(modIntro);
        Array.from(modGroupsWrap.children).forEach((gWrap, idx) => {
          const gMeta = WIDGET_MODULE_GROUPS[idx];
          const grp = createSettingsGroup({ labelKey: gMeta?.labelKey || '' });
          const innerList = gWrap.querySelector('.slate-mod-list');
          if (innerList) grp.cardEl.appendChild(innerList);
          settingsShell.panes.modules.appendChild(grp.groupEl);
        });

        const grpHkList = createSettingsGroup({ labelKey: 'settingsNav.grpHotkeysList', actionEl: hkResetBtn });
        grpHkList.cardEl.append(hkList, hkStatusEl);
        const grpHkGuard = createSettingsGroup({ labelKey: 'settingsNav.grpHotkeysGuard' });
        grpHkGuard.cardEl.append(gameGuardToggle.item);

        // --- Screen Translator compact settings card ---
        const grpTranslator = createSettingsGroup({ labelKey: 'translator.sectionTitle' });
        const trSourceSelect = document.createElement('select');
        trSourceSelect.className = 'slate-select';
        const TR_SOURCE_LANGS = [
          { val: 'en', label: 'English (EN)' },
          { val: 'ja', label: '日本語 (JA)' },
          { val: 'de', label: 'Deutsch (DE)' },
          { val: 'fr', label: 'Français (FR)' },
          { val: 'es', label: 'Español (ES)' },
          { val: 'ko', label: '한국어 (KO)' },
          { val: 'zh', label: '中文 (ZH)' },
          { val: 'pl', label: 'Polski (PL)' },
          { val: 'it', label: 'Italiano (IT)' },
          { val: 'pt', label: 'Português (PT)' },
          { val: 'auto', labelKey: 'ocr.langAuto' },
        ];
        const trTargetSelect = document.createElement('select');
        trTargetSelect.className = 'slate-select';
        const TR_TARGET_LANGS = [
          { val: 'auto', labelKey: 'translator.langTargetAuto' },
          { val: 'ru', label: 'Русский (RU)' },
          { val: 'uk', label: 'Українська (UK)' },
          { val: 'en', label: 'English (EN)' },
        ];
        const trEngineSelect = document.createElement('select');
        trEngineSelect.className = 'slate-select';
        const TR_ENGINES = [
          { val: 'fast', labelKey: 'translator.engineFast' },
          { val: 'gemini', labelKey: 'translator.engineGemini' },
          { val: 'lmstudio', labelKey: 'translator.engineLmStudio' },
        ];

        const populateTranslatorSelects = () => {
          const prevSrc = trSourceSelect.value;
          const prevTgt = trTargetSelect.value;
          const prevEng = trEngineSelect.value;
          trSourceSelect.replaceChildren();
          TR_SOURCE_LANGS.forEach((it) => {
            const opt = document.createElement('option');
            opt.value = it.val;
            opt.textContent = it.labelKey ? t(it.labelKey) : it.label;
            trSourceSelect.appendChild(opt);
          });
          trTargetSelect.replaceChildren();
          TR_TARGET_LANGS.forEach((it) => {
            const opt = document.createElement('option');
            opt.value = it.val;
            opt.textContent = it.labelKey ? t(it.labelKey) : it.label;
            trTargetSelect.appendChild(opt);
          });
          trEngineSelect.replaceChildren();
          TR_ENGINES.forEach((it) => {
            const opt = document.createElement('option');
            opt.value = it.val;
            opt.textContent = t(it.labelKey);
            trEngineSelect.appendChild(opt);
          });
          if (prevSrc) trSourceSelect.value = prevSrc;
          if (prevTgt) trTargetSelect.value = prevTgt;
          if (prevEng) trEngineSelect.value = prevEng;
        };
        populateTranslatorSelects();

        const trSourceRow = createSettingsRow({
          title: t('translator.sourceLang'),
          desc: t('translator.sourceLangDesc'),
          controlEl: trSourceSelect,
          searchTags: 'translator screen translate ocr source language english japanese game переводчик язык оригинала перекладач',
        });
        const trTargetRow = createSettingsRow({
          title: t('translator.targetLang'),
          controlEl: trTargetSelect,
          searchTags: 'translator target language russian ukrainian переводчик язык перевода перекладач',
        });
        const trEngineRow = createSettingsRow({
          title: t('translator.engine'),
          desc: t('translator.engineDesc'),
          controlEl: trEngineSelect,
          searchTags: 'translator engine gemini flash api lm studio local fast переводчик движок перекладач',
        });

        const trGeminiWrap = document.createElement('div');
        trGeminiWrap.className = 'slate-row';
        const trGeminiInput = document.createElement('input');
        trGeminiInput.type = 'password';
        trGeminiInput.className = 'slate-input';
        trGeminiInput.placeholder = t('translator.geminiKeyPlaceholder');
        trGeminiInput.autocomplete = 'off';
        const trGeminiSaveBtn = document.createElement('button');
        trGeminiSaveBtn.type = 'button';
        trGeminiSaveBtn.className = 'slate-btn slate-btn-sm';
        trGeminiSaveBtn.textContent = t('translator.saveBtn');
        trGeminiWrap.append(trGeminiInput, trGeminiSaveBtn);
        const trGeminiRow = createSettingsRow({
          title: t('translator.geminiKeyLabel'),
          controlEl: trGeminiWrap,
          searchTags: 'gemini api key translator ключ переводчик',
        });

        const trLmWrap = document.createElement('div');
        trLmWrap.className = 'slate-row';
        const trLmInput = document.createElement('input');
        trLmInput.type = 'text';
        trLmInput.className = 'slate-input';
        trLmInput.placeholder = 'http://127.0.0.1:1234';
        const trLmSaveBtn = document.createElement('button');
        trLmSaveBtn.type = 'button';
        trLmSaveBtn.className = 'slate-btn slate-btn-sm';
        trLmSaveBtn.textContent = t('translator.saveBtn');
        trLmWrap.append(trLmInput, trLmSaveBtn);
        const trLmRow = createSettingsRow({
          title: t('translator.lmStudioUrlLabel'),
          controlEl: trLmWrap,
          searchTags: 'lm studio local ai url translator локальный ии переводчик',
        });

        grpTranslator.cardEl.append(
          trSourceRow.rowEl,
          trTargetRow.rowEl,
          trEngineRow.rowEl,
          trGeminiRow.rowEl,
          trLmRow.rowEl,
        );

        settingsShell.panes.hotkeys.append(grpHkList.groupEl, grpHkGuard.groupEl, grpTranslator.groupEl);

        const grpIslandNotifs = createSettingsGroup({ labelKey: 'settingsNav.grpIslandNotifs' });
        grpIslandNotifs.cardEl.append(islandNotifToggle.item, dndStatusRow, telegramHintRow, testNotifRowObj.rowEl);
        const grpIslandFilter = createSettingsGroup({ labelKey: 'settingsNav.grpIslandFilter' });
        grpIslandFilter.cardEl.append(sourcesBox);
        const grpIslandSounds = createSettingsGroup({ labelKey: 'settingsNav.grpIslandSounds' });
        grpIslandSounds.groupEl.appendChild(islandSoundsWrap);
        grpIslandSounds.cardEl.remove();
        settingsShell.panes.island.append(
          grpIslandNotifs.groupEl,
          grpIslandFilter.groupEl,
          grpIslandSounds.groupEl,
        );

        const grpDataStorage = createSettingsGroup({ labelKey: 'settingsNav.grpDataStorage' });
        const dsRowMain = createSettingsRow({ stacked: true, searchTags: 'storage folder sync slate-data.json' });
        dsRowMain.rowEl.append(dsHead, dsPathEl, dsBtnRow, dsConflictCard, dsHint);
        const dsRowBackups = createSettingsRow({ stacked: true, searchTags: 'backups 7 days restore auto' });
        dsRowBackups.rowEl.append(dsBackupsToggle, dsBackupsList, dsStatusEl);
        grpDataStorage.cardEl.append(dsRowMain.rowEl, dsRowBackups.rowEl);

        const grpDataBackup = createSettingsGroup({ labelKey: 'settingsNav.grpDataManualBackup' });
        const backupRowMain = createSettingsRow({ stacked: true, searchTags: 'backup export import json clipboard' });
        backupRowMain.rowEl.append(backupDesc, backupClipLabel, backupBtnRow, backupPreviewCard, backupStatusEl);
        grpDataBackup.cardEl.append(backupRowMain.rowEl);

        const grpDataDanger = createSettingsGroup({ labelKey: 'settingsNav.grpDataDanger', danger: true });
        const dangerResetRow = createSettingsRow({
          title: t('settingsNav.grpDataResetRow'),
          desc: t('settingsNav.grpDataResetDesc'),
          controlEl: dsResetBtn,
          searchTags: 'reset default folder storage danger',
        });
        exportPathsCtrl = mountExportPathsSettings({
          invoke: tauriInvoke,
          getInternalStorageDir: () => dsState?.data_dir || '',
        });
        grpDataDanger.cardEl.append(dangerResetRow.rowEl);
        grpDataDanger.groupEl.hidden = dsResetBtn.hidden;
        settingsShell.panes.data.append(
          grpDataStorage.groupEl,
          exportPathsCtrl.groupEl,
          grpDataBackup.groupEl,
          grpDataDanger.groupEl,
        );

        const syncDangerVisibility = () => {
          grpDataDanger.groupEl.hidden = dsResetBtn.hidden;
        };
        const dsResetObserver = new MutationObserver(syncDangerVisibility);
        dsResetObserver.observe(dsResetBtn, { attributes: true, attributeFilter: ['hidden'] });
        syncDangerVisibility();

        refreshDataSyncTab = () => {
          tauriInvoke('storage_load')
            .then((res) => {
              dsState = res;
              renderDataSyncUI();
              syncDangerVisibility();
            })
            .catch(() => {});
          if (dsBackupsOpen) {
            tauriInvoke('storage_list_backups')
              .then((list) => {
                dsBackups = Array.isArray(list) ? list : [];
                renderDsBackups();
              })
              .catch(() => {});
          }
        };

        const grpSysAbout = createSettingsGroup({ labelKey: 'settingsNav.grpSystemAbout' });
        const updRowMain = createSettingsRow({ stacked: true, searchTags: 'update version release check' });
        updRowMain.rowEl.append(updTopRow, updStatusEl, updCard);
        const guideRowObj = createSettingsRow({
          title: t('settings.guideSection'),
          controlEl: guideRow,
          searchTags: 'onboarding tour guide changelog whats new history',
        });
        grpSysAbout.cardEl.append(updRowMain.rowEl, guideRowObj.rowEl);

        const grpSysDiag = createSettingsGroup({ labelKey: 'settingsNav.grpSystemDiagnostics' });
        grpSysDiag.groupEl.appendChild(diagCtrl.sectionEl);
        grpSysDiag.cardEl.remove();

        settingsShell.panes.system.append(grpSysAbout.groupEl, grpSysDiag.groupEl);

        const renderUpdateSection = () => {
          if (!updSec.isConnected && !grpSysAbout.groupEl.isConnected) return false;
          verBadge.textContent = currentAppVersion ? `Slate v${currentAppVersion}` : 'Slate';
          settingsShell.updateVersionFooter();
          checkUpdBtn.disabled = updateState.checking || updateState.installing;
          checkUpdBtn.textContent = updateState.checking ? t('updates.checkingBtn') : t('updates.checkBtn');

          updStatusEl.textContent = updateState.statusText || '';
          updStatusEl.classList.toggle('is-error', Boolean(updateState.isError));

          if (pendingUpdateInfo?.available && pendingUpdateInfo?.version) {
            updCard.hidden = false;
            updCardHead.textContent = t('updates.availableVersion', {
              version: pendingUpdateInfo.version,
            });
            const notesText = String(pendingUpdateInfo.notes || '').trim();
            updNotes.hidden = !notesText;
            updNotes.textContent = notesText;

            updProgWrap.hidden = !updateState.installing;
            if (updateState.installing) {
              updProgFill.style.width = `${updateState.percent}%`;
              const totalText = updateState.total ? ` / ${formatBytesMb(updateState.total)}` : '';
              updProgMeta.textContent =
                updateState.stage === 'installing'
                  ? t('updates.installingProgress')
                  : `${updateState.percent}% · ${formatBytesMb(updateState.downloaded)}${totalText}`;
            }

            installUpdBtn.disabled = updateState.installing;
            installUpdBtn.textContent = updateState.installing
              ? updateState.stage === 'installing'
                ? t('updates.installingShort')
                : t('updates.downloadingShort', { percent: updateState.percent })
              : t('updates.downloadInstallVersion', { version: pendingUpdateInfo.version });
          } else {
            updCard.hidden = true;
          }
          return true;
        };

        updateSubscribers.add(renderUpdateSection);
        renderUpdateSection();

        checkUpdBtn.addEventListener('click', () => {
          runUpdateCheck({ silent: false });
        });

        installUpdBtn.addEventListener('click', () => {
          runUpdateInstall();
        });

        if (focusUpdates) {
          settingsShell.setActiveTab('system', { notify: false });
        } else if (focusModules) {
          settingsShell.setActiveTab('modules', { notify: false });
        }

        const [loadedCfg, monitors, initialSeenSources] = await Promise.all([
          tauriInvoke('get_app_settings').catch(() => null),
          tauriInvoke('list_monitors').catch(() => []),
          tauriInvoke('get_seen_notification_sources').catch(() => []),
        ]);
        let seenNotifSources = Array.isArray(initialSeenSources) ? initialSeenSources : [];

        let currentCfg = {
          launch_at_startup: Boolean(loadedCfg?.launch_at_startup),
          start_minimized: Boolean(loadedCfg?.start_minimized),
          close_to_tray: typeof loadedCfg?.close_to_tray === 'boolean' ? loadedCfg.close_to_tray : true,
          target_monitor: loadedCfg?.target_monitor || null,
          toggle_hotkey: loadedCfg?.toggle_hotkey || 'Ctrl+Alt+S',
          minimize_on_game_launch:
            typeof loadedCfg?.minimize_on_game_launch === 'boolean'
              ? loadedCfg.minimize_on_game_launch
              : true,
          startup_greeting_enabled:
            typeof loadedCfg?.startup_greeting_enabled === 'boolean'
              ? loadedCfg.startup_greeting_enabled
              : true,
          notification_sound_mode:
            typeof loadedCfg?.notification_sound_mode === 'string' &&
            ['off', 'critical', 'all'].includes(loadedCfg.notification_sound_mode)
              ? loadedCfg.notification_sound_mode
              : 'critical',
          hotkeys: {
            toggleMain: loadedCfg?.hotkeys?.toggleMain || 'Control+Alt+S',
            toggleIsland: loadedCfg?.hotkeys?.toggleIsland || 'Alt+M',
            quickCapture: loadedCfg?.hotkeys?.quickCapture || 'Alt+Space',
            quickClipboard:
              typeof loadedCfg?.hotkeys?.quickClipboard === 'string'
                ? loadedCfg.hotkeys.quickClipboard
                : 'Alt+V',
            toggleMicMute: loadedCfg?.hotkeys?.toggleMicMute || 'Alt+Shift+M',
            toggleAiPanel:
              typeof loadedCfg?.hotkeys?.toggleAiPanel === 'string'
                ? loadedCfg.hotkeys.toggleAiPanel
                : 'Alt+Shift+A',
            screenTranslate:
              typeof loadedCfg?.hotkeys?.screenTranslate === 'string'
                ? loadedCfg.hotkeys.screenTranslate
                : 'Alt+T',
            screenOcr: loadedCfg?.hotkeys?.screenOcr || 'Alt+Shift+T',
            screenPin:
              typeof loadedCfg?.hotkeys?.screenPin === 'string'
                ? loadedCfg.hotkeys.screenPin
                : 'Alt+Shift+P',
            colorPicker:
              typeof loadedCfg?.hotkeys?.colorPicker === 'string'
                ? loadedCfg.hotkeys.colorPicker
                : 'Alt+Shift+C',
            peekWindow:
              typeof loadedCfg?.hotkeys?.peekWindow === 'string'
                ? loadedCfg.hotkeys.peekWindow
                : 'Alt+Q',
          },
          disable_hotkeys_in_fullscreen_games:
            typeof loadedCfg?.disable_hotkeys_in_fullscreen_games === 'boolean'
              ? loadedCfg.disable_hotkeys_in_fullscreen_games
              : true,
          translator: {
            sourceLang: loadedCfg?.translator?.sourceLang || 'en',
            targetLang: loadedCfg?.translator?.targetLang || 'auto',
            engine: loadedCfg?.translator?.engine || 'fast',
            geminiApiKey: loadedCfg?.translator?.geminiApiKey || '',
            lmstudioUrl: loadedCfg?.translator?.lmstudioUrl || 'http://127.0.0.1:1234',
          },
          clipboard_auto_paste:
            typeof loadedCfg?.clipboard_auto_paste === 'boolean'
              ? loadedCfg.clipboard_auto_paste
              : true,
          auto_sleep_web_panels: Boolean(loadedCfg?.auto_sleep_web_panels),
          island_notifications_enabled:
            typeof loadedCfg?.island_notifications_enabled === 'boolean'
              ? loadedCfg.island_notifications_enabled
              : true,
          island_suppress_native_toasts:
            typeof loadedCfg?.island_suppress_native_toasts === 'boolean'
              ? loadedCfg.island_suppress_native_toasts
              : true,
          blocked_notification_sources: Array.isArray(loadedCfg?.blocked_notification_sources)
            ? loadedCfg.blocked_notification_sources
            : [],
        };

        const formatHotkeyDisplay = (raw) =>
          String(raw || '')
            .split('+')
            .map((p) => {
              const s = p.trim();
              if (s === 'Control') return 'Ctrl';
              return s;
            })
            .filter(Boolean)
            .join(' + ');

        const codeToHotkeyKey = (code) => {
          if (!code) return null;
          if (/^Key[A-Z]$/.test(code)) return code.slice(3);
          if (/^Digit[0-9]$/.test(code)) return code.slice(5);
          if (/^F([1-9]|1[0-2])$/.test(code)) return code;
          if (
            [
              'Space',
              'Tab',
              'Enter',
              'Backspace',
              'Insert',
              'Delete',
              'Home',
              'End',
              'PageUp',
              'PageDown',
              'ArrowUp',
              'ArrowDown',
              'ArrowLeft',
              'ArrowRight',
              'Backquote',
              'Minus',
              'Equal',
              'BracketLeft',
              'BracketRight',
              'Backslash',
              'Semicolon',
              'Quote',
              'Comma',
              'Period',
              'Slash',
            ].includes(code) ||
            /^Numpad[0-9]$/.test(code)
          ) {
            return code;
          }
          return null;
        };

        let recordingField = null;
        let hkSuspended = false;
        let hkStatusKey = null;
        let hkStatusIsErr = false;

        const setHkStatus = (key, isErr = false) => {
          hkStatusKey = key;
          hkStatusIsErr = Boolean(isErr);
          hkStatusEl.textContent = key ? t(key) : '';
          hkStatusEl.classList.toggle('is-error', hkStatusIsErr);
        };

        const mapHotkeyErrorKey = (err) => {
          const msg = String(err || '');
          if (msg.includes('duplicate')) return 'settings.hotkeyErrDuplicate';
          if (msg.includes('conflict')) return 'settings.hotkeyErrConflict';
          if (msg.includes('need_mod')) return 'settings.hotkeyNeedModifier';
          return 'settings.hotkeyErrInvalid';
        };

        const DEFAULT_HOTKEYS_CFG = {
          toggleMain: 'Control+Alt+S',
          toggleIsland: 'Alt+M',
          quickCapture: 'Alt+Space',
          quickClipboard: 'Alt+V',
          toggleMicMute: 'Alt+Shift+M',
          toggleAiPanel: 'Alt+Shift+A',
          screenTranslate: 'Alt+T',
          screenOcr: 'Alt+Shift+T',
          screenPin: 'Alt+Shift+P',
          colorPicker: 'Alt+Shift+C',
          peekWindow: 'Alt+Q',
        };
        let hotkeyStatusMap = new Map();

        const renderHotkeysUI = () => {
          const hk = currentCfg.hotkeys || DEFAULT_HOTKEYS_CFG;
          hkActions.forEach(({ field, labelKey }) => {
            const ref = hkRowRefs[field];
            if (!ref) return;
            ref.lbl.textContent = t(labelKey);
            const active = recordingField === field;
            const rawVal = typeof hk[field] === 'string' ? hk[field].trim() : '';
            const st = hotkeyStatusMap.get(field);
            const hasConflict = st?.status === 'error';
            ref.row.classList.toggle('is-conflict', hasConflict);
            ref.recBtn.classList.toggle('is-recording', active);
            ref.recBtn.classList.toggle('is-unset', !active && !rawVal);
            ref.recBtn.classList.toggle('is-conflict', hasConflict);
            ref.recBtn.textContent = active
              ? t('settings.hotkeyPressCombo')
              : rawVal
                ? formatHotkeyDisplay(rawVal)
                : t('settings.hotkeyUnset');
            if (ref.conflictEl) {
              ref.conflictEl.hidden = !hasConflict;
              ref.conflictEl.textContent = hasConflict ? t('settings.hotkeyExternalConflict') : '';
            }
            if (ref.clearBtn) {
              ref.clearBtn.hidden = !rawVal;
              ref.clearBtn.title = t('settings.hotkeyClearTitle');
              ref.clearBtn.setAttribute('aria-label', t('settings.hotkeyClearTitle'));
            }
          });
        };

        const applyHotkeyStatuses = (list) => {
          hotkeyStatusMap = new Map();
          if (Array.isArray(list)) {
            list.forEach((st) => {
              if (st?.id) hotkeyStatusMap.set(st.id, st);
            });
          }
          renderHotkeysUI();
        };

        const refreshHotkeyStatuses = async () => {
          try {
            const info = await tauriInvoke('diagnostics_get_info');
            if (Array.isArray(info?.hotkeys)) applyHotkeyStatuses(info.hotkeys);
          } catch {
            // ignore outside Tauri
          }
        };

        const applyHotkeyCombo = async (targetField, combo, successKey = 'settings.hotkeySaved') => {
          const prevHk = { ...currentCfg.hotkeys };
          const normCombo = String(combo || '').trim().toLowerCase();
          if (normCombo) {
            const hasDup = hkActions.some(({ field }) => {
              if (field === targetField) return false;
              const existing = String(prevHk[field] || '').trim().toLowerCase();
              return Boolean(existing) && existing === normCombo;
            });
            if (hasDup) {
              const wasSuspended = hkSuspended;
              recordingField = null;
              window.removeEventListener('keydown', onHotkeyKeyDown, true);
              if (wasSuspended) {
                hkSuspended = false;
                tauriInvoke('set_hotkeys_suspended', { suspended: false }).catch(() => {});
              }
              setHkStatus('settings.hotkeyErrDuplicate', true);
              renderHotkeysUI();
              return;
            }
          }
          const nextHk = { ...prevHk, [targetField]: combo };
          recordingField = null;
          window.removeEventListener('keydown', onHotkeyKeyDown, true);
          renderHotkeysUI();

          try {
            const res = await tauriInvoke('update_hotkeys', { hotkeys: nextHk });
            hkSuspended = false;
            currentCfg.hotkeys = res?.hotkeys || nextHk;
            setHkStatus(successKey, false);
            if (Array.isArray(res?.statuses)) applyHotkeyStatuses(res.statuses);
            else refreshHotkeyStatuses();
          } catch (err) {
            currentCfg.hotkeys = prevHk;
            hkSuspended = false;
            tauriInvoke('set_hotkeys_suspended', { suspended: false }).catch(() => {});
            setHkStatus(mapHotkeyErrorKey(err), true);
            refreshHotkeyStatuses();
          }
          renderHotkeysUI();
        };

        const stopHotkeyRecording = (resume = true) => {
          const wasSuspended = hkSuspended;
          recordingField = null;
          window.removeEventListener('keydown', onHotkeyKeyDown, true);
          renderHotkeysUI();
          if (resume && wasSuspended) {
            hkSuspended = false;
            tauriInvoke('set_hotkeys_suspended', { suspended: false }).catch(() => {});
          }
        };

        const onHotkeyKeyDown = async (e) => {
          if (!recordingField) return;
          e.preventDefault();
          e.stopPropagation();

          if (e.key === 'Escape') {
            stopHotkeyRecording(true);
            return;
          }
          if (
            (e.key === 'Backspace' || e.key === 'Delete') &&
            !e.ctrlKey &&
            !e.altKey &&
            !e.shiftKey &&
            hkRowRefs[recordingField]?.clearable
          ) {
            await applyHotkeyCombo(recordingField, '', 'settings.hotkeyCleared');
            return;
          }
          if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) {
            return;
          }

          const keyName = codeToHotkeyKey(e.code);
          if (!keyName) {
            setHkStatus('settings.hotkeyErrInvalid', true);
            return;
          }
          const mods = [];
          if (e.ctrlKey) mods.push('Control');
          if (e.altKey) mods.push('Alt');
          if (e.shiftKey) mods.push('Shift');
          if (mods.length === 0) {
            setHkStatus('settings.hotkeyNeedModifier', true);
            return;
          }

          const combo = [...mods, keyName].join('+');
          await applyHotkeyCombo(recordingField, combo, 'settings.hotkeySaved');
        };

        const startHotkeyRecording = async (field) => {
          if (recordingField === field) {
            stopHotkeyRecording(true);
            return;
          }
          setHkStatus(null, false);
          recordingField = field;
          renderHotkeysUI();
          window.removeEventListener('keydown', onHotkeyKeyDown, true);
          window.addEventListener('keydown', onHotkeyKeyDown, true);
          if (!hkSuspended) {
            hkSuspended = true;
            await tauriInvoke('set_hotkeys_suspended', { suspended: true }).catch(() => {});
          }
        };

        hkActions.forEach(({ field }) => {
          hkRowRefs[field].recBtn.addEventListener('click', () => startHotkeyRecording(field));
          if (hkRowRefs[field].clearBtn) {
            hkRowRefs[field].clearBtn.addEventListener('click', () => {
              applyHotkeyCombo(field, '', 'settings.hotkeyCleared');
            });
          }
        });

        hkResetBtn.addEventListener('click', async () => {
          stopHotkeyRecording(false);
          try {
            const res = await tauriInvoke('reset_hotkeys');
            hkSuspended = false;
            currentCfg.hotkeys = res?.hotkeys || { ...DEFAULT_HOTKEYS_CFG };
            if (res?.errorCode) {
              setHkStatus(mapHotkeyErrorKey(res.errorCode), true);
            } else {
              setHkStatus('settings.hotkeyResetDone', false);
            }
            if (Array.isArray(res?.statuses)) applyHotkeyStatuses(res.statuses);
            else refreshHotkeyStatuses();
          } catch (err) {
            hkSuspended = false;
            setHkStatus(mapHotkeyErrorKey(err), true);
          }
          renderHotkeysUI();
        });

        modalRefs.setEscGuard?.((e) => Boolean(recordingField) || settingsShell.handleEscape(e));
        modalRefs.setOnClose?.(() => {
          if (recordingField || hkSuspended) {
            stopHotkeyRecording(true);
          }
        });

        const normalizeNotifKey = (raw) =>
          String(raw || '')
            .trim()
            .replace(/^"+|"+$/g, '')
            .replace(/\s+/g, ' ')
            .toLowerCase()
            .replace(/\.exe$/i, '')
            .trim();

        const isSourceKeyBlocked = (name) => {
          const k = normalizeNotifKey(name);
          if (!k) return false;
          const list = Array.isArray(currentCfg.blocked_notification_sources)
            ? currentCfg.blocked_notification_sources
            : [];
          return list.some((b) => {
            const bk = normalizeNotifKey(b);
            return bk && (bk === k || (bk.length >= 3 && (k.includes(bk) || bk.includes(k))));
          });
        };

        const renderNotificationSourceChips = () => {
          sourcesChips.replaceChildren();
          const map = new Map();
          for (const s of seenNotifSources) {
            const k = normalizeNotifKey(s);
            if (k && !map.has(k)) map.set(k, String(s).trim());
          }
          for (const b of currentCfg.blocked_notification_sources || []) {
            const k = normalizeNotifKey(b);
            if (k && !map.has(k)) map.set(k, String(b).trim());
          }
          if (map.size === 0) {
            const empty = document.createElement('div');
            empty.className = 'slate-notif-empty';
            empty.textContent = t('settings.noSeenSourcesYet');
            sourcesChips.appendChild(empty);
            return;
          }
          for (const [, display] of map.entries()) {
            const blocked = isSourceKeyBlocked(display);
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = `slate-notif-chip${blocked ? ' is-blocked' : ''}`;
            chip.title = blocked
              ? t('settings.unblockSourceTooltip', { source: display })
              : t('settings.blockSourceChipTooltip', { source: display });
            chip.textContent = blocked ? `${display} ×` : display;
            chip.addEventListener('click', async () => {
              try {
                const nextBlocked = await tauriInvoke(
                  blocked ? 'unblock_notification_source' : 'block_notification_source',
                  { source: display },
                );
                if (Array.isArray(nextBlocked)) {
                  currentCfg.blocked_notification_sources = nextBlocked;
                }
                const refreshed = await tauriInvoke('get_seen_notification_sources').catch(() => null);
                if (Array.isArray(refreshed)) seenNotifSources = refreshed;
                renderNotificationSourceChips();
                lastStatusKey = null;
                statusEl.textContent = t(
                  blocked ? 'settings.statusSourceUnblocked' : 'settings.statusSourceBlocked',
                  { source: display },
                );
              } catch (err) {
                statusEl.textContent = t('common.errorPrefix', { error: err });
              }
            });
            sourcesChips.appendChild(chip);
          }
        };

        const syncControls = () => {
          launchToggle.input.checked = currentCfg.launch_at_startup;
          startMinToggle.input.checked = currentCfg.start_minimized;
          startMinToggle.input.disabled = !currentCfg.launch_at_startup;
          startMinToggle.item.classList.toggle('is-disabled', !currentCfg.launch_at_startup);
          trayToggle.input.checked = currentCfg.close_to_tray;
          gameMinToggle.input.checked = currentCfg.minimize_on_game_launch;
          clipboardAutoPasteToggle.input.checked =
            typeof currentCfg.clipboard_auto_paste === 'boolean'
              ? currentCfg.clipboard_auto_paste
              : true;
          autoSleepPanelsToggle.input.checked = Boolean(currentCfg.auto_sleep_web_panels);
          const islandNotifOn = Boolean(currentCfg.island_notifications_enabled);
          islandNotifToggle.input.checked = islandNotifOn;
          renderNotificationSourceChips();
          gameGuardToggle.input.checked = Boolean(currentCfg.disable_hotkeys_in_fullscreen_games);
          renderHotkeysUI();
          const trCfg = currentCfg.translator || {};
          trSourceSelect.value = trCfg.sourceLang || 'en';
          trTargetSelect.value = trCfg.targetLang || 'auto';
          trEngineSelect.value = trCfg.engine || 'fast';
          trGeminiInput.value = trCfg.geminiApiKey || '';
          trLmInput.value = trCfg.lmstudioUrl || 'http://127.0.0.1:1234';
          trGeminiRow.rowEl.hidden = trEngineSelect.value !== 'gemini';
          trLmRow.rowEl.hidden = trEngineSelect.value !== 'lmstudio';
          greetingToggle.input.checked = currentCfg.startup_greeting_enabled;
          monitorSelect.value = currentCfg.target_monitor || '';
          syncCloseBtnTooltip(currentCfg.close_to_tray);
          saveSlateSettings({ startupGreeting: currentCfg.startup_greeting_enabled });
        };

        const formatMonitorOptionLabel = (mon, idx) => {
          const num = Number.isFinite(Number(mon?.index)) && Number(mon.index) > 0 ? Number(mon.index) : idx + 1;
          const dev = typeof mon?.device_name === 'string' && mon.device_name.trim() ? mon.device_name.trim() : '';
          const base = dev
            ? t('settings.monitorOption', { index: num, device: dev })
            : t('settings.monitorOptionSimple', { index: num });
          return `${base} — ${mon.resolution}${mon.is_primary ? t('settings.monitorPrimaryTag') : ''}`;
        };

        const renderMonitorOptions = () => {
          const curVal = currentCfg.target_monitor || '';
          monitorSelect.replaceChildren();
          const pOpt = document.createElement('option');
          pOpt.value = '';
          pOpt.textContent = t('settings.monitorPrimary');
          monitorSelect.appendChild(pOpt);
          if (Array.isArray(monitors)) {
            monitors.forEach((mon, idx) => {
              const opt = document.createElement('option');
              opt.value = mon.id;
              opt.textContent = formatMonitorOptionLabel(mon, idx);
              monitorSelect.appendChild(opt);
            });
            monitorField.hidden = monitors.length <= 1 && !currentCfg.target_monitor;
          } else {
            monitorField.hidden = true;
          }
          monitorSelect.value = curVal;
        };

        renderMonitorOptions();
        syncControls();

        let lastStatusKey = null;
        const refreshSettingsTexts = () => {
          if (!sec.isConnected) return false;
          if (modalRefs.titleEl) modalRefs.titleEl.textContent = t('settings.title');
          if (modalRefs.closeBtn) modalRefs.closeBtn.title = t('common.close');
          settingsShell.refreshTexts();
          secTitle.textContent = t('settings.systemSection');
          langLbl.textContent = t('settings.languageLabel');
          if (langRowObj.titleEl) langRowObj.titleEl.textContent = t('settings.languageLabel');
          langSelect.value = getLang();
          if (appearanceRowObj.titleEl) appearanceRowObj.titleEl.textContent = t('settingsNav.grpAppearanceRow');
          if (appearanceRowObj.descEl) appearanceRowObj.descEl.textContent = t('settingsNav.grpAppearanceDesc');
          openAppearanceBtn.textContent = t('settingsNav.grpAppearanceBtn');
          if (testNotifRowObj.titleEl) testNotifRowObj.titleEl.textContent = t('settingsNav.grpIslandTestRow');
          if (dangerResetRow.titleEl) dangerResetRow.titleEl.textContent = t('settingsNav.grpDataResetRow');
          if (dangerResetRow.descEl) dangerResetRow.descEl.textContent = t('settingsNav.grpDataResetDesc');
          if (guideRowObj.titleEl) guideRowObj.titleEl.textContent = t('settings.guideSection');
          launchToggle.titleEl.textContent = t('settings.launchAtStartup');
          startMinToggle.titleEl.textContent = t('settings.startMinimized');
          if (startMinToggle.descEl) startMinToggle.descEl.textContent = t('settings.startMinimizedDesc');
          trayToggle.titleEl.textContent = t('settings.closeToTray');
          if (trayToggle.descEl) trayToggle.descEl.textContent = t('settings.closeToTrayDesc');
          gameMinToggle.titleEl.textContent = t('settings.minimizeOnGameLaunch');
          if (gameMinToggle.descEl) gameMinToggle.descEl.textContent = t('settings.minimizeOnGameLaunchDesc');
          clipboardAutoPasteToggle.titleEl.textContent = t('settings.clipboardAutoPaste');
          if (clipboardAutoPasteToggle.descEl) {
            clipboardAutoPasteToggle.descEl.textContent = t('settings.clipboardAutoPasteDesc');
          }
          autoSleepPanelsToggle.titleEl.textContent = t('settings.autoSleepWebPanels');
          if (autoSleepPanelsToggle.descEl) {
            autoSleepPanelsToggle.descEl.textContent = t('settings.autoSleepWebPanelsDesc');
          }
          monitorLbl.textContent = t('settings.monitorLabel');
          if (monitorRowObj.titleEl) monitorRowObj.titleEl.textContent = t('settings.monitorLabel');
          renderMonitorOptions();
          notifTitle.textContent = t('settings.notificationsSection');
          islandNotifToggle.titleEl.textContent = t('settings.islandNotifications');
          if (islandNotifToggle.descEl) {
            islandNotifToggle.descEl.textContent = t('settings.islandNotificationsDesc');
          }
          renderWindowsDndStatus();
          telegramHintText.textContent = t('settings.islandTelegramHint');
          winNotifSettingsBtn.textContent = t('settings.openWindowsNotifSettings');
          sourcesLbl.textContent = t('settings.notificationSourcesLabel');
          sourcesHint.textContent = t('settings.notificationSourcesHint');
          addSourceInput.placeholder = t('settings.blockSourcePlaceholder');
          addSourceBtn.textContent = t('settings.blockSourceAddBtn');
          testShortNotifBtn.textContent = t('settings.testIslandNotifShort');
          testLongNotifBtn.textContent = t('settings.testIslandNotifLong');
          renderNotificationSourceChips();
          greetingToggle.titleEl.textContent = t('settings.startupGreeting');
          if (greetingToggle.descEl) greetingToggle.descEl.textContent = t('settings.startupGreetingDesc');
          islandSoundsCtrl.refreshTexts();
          modTitle.textContent = t('settings.modulesSection');
          modDesc.textContent = t('settings.modulesDesc');
          modEnableAllBtn.textContent = t('settings.modulesEnableAllBtn');
          modGroupRefs.forEach(({ el: gEl, labelKey }) => {
            gEl.textContent = t(labelKey);
          });
          modInputRefs.forEach(({ nameEl, labelKey }) => {
            nameEl.textContent = t(labelKey);
          });
          hkTitle.textContent = t('settings.hotkeysSection');
          hkResetBtn.textContent = t('settings.hotkeysResetBtn');
          gameGuardToggle.titleEl.textContent = t('settings.disableHotkeysInGames');
          if (gameGuardToggle.descEl) {
            gameGuardToggle.descEl.textContent = t('settings.disableHotkeysInGamesDesc');
          }
          renderHotkeysUI();
          if (hkStatusKey) hkStatusEl.textContent = t(hkStatusKey);
          populateTranslatorSelects();
          if (trSourceRow.titleEl) trSourceRow.titleEl.textContent = t('translator.sourceLang');
          if (trSourceRow.descEl) trSourceRow.descEl.textContent = t('translator.sourceLangDesc');
          if (trTargetRow.titleEl) trTargetRow.titleEl.textContent = t('translator.targetLang');
          if (trEngineRow.titleEl) trEngineRow.titleEl.textContent = t('translator.engine');
          if (trEngineRow.descEl) trEngineRow.descEl.textContent = t('translator.engineDesc');
          if (trGeminiRow.titleEl) trGeminiRow.titleEl.textContent = t('translator.geminiKeyLabel');
          if (trLmRow.titleEl) trLmRow.titleEl.textContent = t('translator.lmStudioUrlLabel');
          trGeminiInput.placeholder = t('translator.geminiKeyPlaceholder');
          trGeminiSaveBtn.textContent = t('translator.saveBtn');
          trLmSaveBtn.textContent = t('translator.saveBtn');
          syncControls();
          renderDataSyncUI();
          exportPathsCtrl?.refreshTexts();
          backupTitle.textContent = t('backup.sectionTitle');
          backupDesc.textContent = t('backup.sectionDesc');
          backupClipSpan.textContent = t('backup.includeClipboard');
          backupExportBtn.textContent = t('backup.exportBtn');
          backupImportBtn.textContent = t('backup.importBtn');
          renderBackupPreview();
          if (backupStatusKey) backupStatusEl.textContent = t(backupStatusKey);
          updTitle.textContent = t('updates.sectionTitle');
          renderUpdateSection();
          diagCtrl.refreshTexts();
          guideTitle.textContent = t('settings.guideSection');
          replayOnboardingBtn.textContent = t('settings.replayOnboarding');
          whatsNewBtn.textContent = t('settings.releaseHistory', { version: whatsNewVersion() });
          if (lastStatusKey) statusEl.textContent = t(lastStatusKey);
          return true;
        };
        onLanguageChange(refreshSettingsTexts);

        langSelect.addEventListener('change', async () => {
          const nextLang = langSelect.value;
          try {
            const saved = await setLanguage(nextLang);
            currentCfg.language = saved;
            lastStatusKey = 'settings.languageChanged';
            statusEl.textContent = t(lastStatusKey);
          } catch (err) {
            lastStatusKey = null;
            langSelect.value = getLang();
            statusEl.textContent = t('common.errorPrefix', { error: err });
          }
        });

        const persistCfg = async (patch, successKey) => {
          const prevCfg = { ...currentCfg };
          const nextCfg = { ...currentCfg, ...patch };
          const {
            surface_shell: _ss,
            surfaceShell: _ssCamel,
            material_you_seed: _mys,
            materialYouSeed: _mysCamel,
            ...safeCfg
          } = nextCfg;
          statusEl.textContent = '';
          try {
            const saved = await tauriInvoke('update_app_settings', { settings: safeCfg });
            currentCfg = saved || nextCfg;
            syncControls();
            lastStatusKey = successKey;
            statusEl.textContent = t(successKey);
          } catch (err) {
            lastStatusKey = null;
            currentCfg = prevCfg;
            syncControls();
            statusEl.textContent = t('common.errorPrefix', { error: err });
          }
        };

        launchToggle.input.addEventListener('change', () => {
          const enabled = launchToggle.input.checked;
          persistCfg(
            {
              launch_at_startup: enabled,
              start_minimized: enabled ? currentCfg.start_minimized : false,
            },
            enabled ? 'settings.statusAutostartOn' : 'settings.statusAutostartOff',
          );
        });

        startMinToggle.input.addEventListener('change', () => {
          const enabled = startMinToggle.input.checked;
          persistCfg(
            { start_minimized: enabled },
            enabled ? 'settings.statusStartMinOn' : 'settings.statusStartMinOff',
          );
        });

        trayToggle.input.addEventListener('change', () => {
          const enabled = trayToggle.input.checked;
          persistCfg(
            { close_to_tray: enabled },
            enabled ? 'settings.statusCloseToTray' : 'settings.statusCloseExits',
          );
        });

        gameMinToggle.input.addEventListener('change', () => {
          const enabled = gameMinToggle.input.checked;
          persistCfg(
            { minimize_on_game_launch: enabled },
            enabled ? 'settings.statusGameMinOn' : 'settings.statusGameMinOff',
          );
        });

        const saveTranslatorPatch = (patch) => {
          const nextTr = {
            sourceLang: currentCfg.translator?.sourceLang || 'en',
            targetLang: currentCfg.translator?.targetLang || 'auto',
            engine: currentCfg.translator?.engine || 'fast',
            geminiApiKey: currentCfg.translator?.geminiApiKey || '',
            lmstudioUrl: currentCfg.translator?.lmstudioUrl || 'http://127.0.0.1:1234',
            ...patch,
          };
          persistCfg({ translator: nextTr }, 'translator.statusSaved');
        };
        trSourceSelect.addEventListener('change', () => {
          saveTranslatorPatch({ sourceLang: trSourceSelect.value });
        });
        trTargetSelect.addEventListener('change', () => {
          saveTranslatorPatch({ targetLang: trTargetSelect.value });
        });
        trEngineSelect.addEventListener('change', () => {
          trGeminiRow.rowEl.hidden = trEngineSelect.value !== 'gemini';
          trLmRow.rowEl.hidden = trEngineSelect.value !== 'lmstudio';
          saveTranslatorPatch({ engine: trEngineSelect.value });
        });
        trGeminiSaveBtn.addEventListener('click', () => {
          saveTranslatorPatch({ geminiApiKey: trGeminiInput.value.trim() });
        });
        trGeminiInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            saveTranslatorPatch({ geminiApiKey: trGeminiInput.value.trim() });
          }
        });
        trLmSaveBtn.addEventListener('click', () => {
          saveTranslatorPatch({ lmstudioUrl: trLmInput.value.trim() || 'http://127.0.0.1:1234' });
        });
        trLmInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            saveTranslatorPatch({ lmstudioUrl: trLmInput.value.trim() || 'http://127.0.0.1:1234' });
          }
        });

        clipboardAutoPasteToggle.input.addEventListener('change', () => {
          const enabled = clipboardAutoPasteToggle.input.checked;
          persistCfg(
            { clipboard_auto_paste: enabled },
            enabled
              ? 'settings.statusClipboardAutoPasteOn'
              : 'settings.statusClipboardAutoPasteOff',
          );
        });

        autoSleepPanelsToggle.input.addEventListener('change', () => {
          const enabled = autoSleepPanelsToggle.input.checked;
          window.__slateAutoSleepWebPanels = enabled;
          window.dispatchEvent(
            new CustomEvent('slate:auto-sleep-panels-changed', {
              detail: { enabled },
            }),
          );
          persistCfg(
            { auto_sleep_web_panels: enabled },
            enabled ? 'settings.statusAutoSleepPanelsOn' : 'settings.statusAutoSleepPanelsOff',
          );
        });

        monitorSelect.addEventListener('change', () => {
          const target = monitorSelect.value || null;
          persistCfg(
            { target_monitor: target },
            target ? 'settings.statusMonitorUpdated' : 'settings.statusMonitorPrimary',
          );
        });

        greetingToggle.input.addEventListener('change', () => {
          const enabled = greetingToggle.input.checked;
          persistCfg(
            { startup_greeting_enabled: enabled },
            enabled ? 'settings.statusGreetingOn' : 'settings.statusGreetingOff',
          );
        });

        islandNotifToggle.input.addEventListener('change', () => {
          const enabled = islandNotifToggle.input.checked;
          persistCfg(
            { island_notifications_enabled: enabled },
            enabled ? 'settings.statusIslandNotifOn' : 'settings.statusIslandNotifOff',
          );
        });

        const addBlockedSourceManually = async () => {
          const raw = addSourceInput.value.trim();
          if (!raw) return;
          try {
            const nextBlocked = await tauriInvoke('block_notification_source', { source: raw });
            if (Array.isArray(nextBlocked)) currentCfg.blocked_notification_sources = nextBlocked;
            const refreshed = await tauriInvoke('get_seen_notification_sources').catch(() => null);
            if (Array.isArray(refreshed)) seenNotifSources = refreshed;
            addSourceInput.value = '';
            renderNotificationSourceChips();
            lastStatusKey = null;
            statusEl.textContent = t('settings.statusSourceBlocked', { source: raw });
          } catch (err) {
            statusEl.textContent = t('common.errorPrefix', { error: err });
          }
        };
        addSourceBtn.addEventListener('click', addBlockedSourceManually);
        addSourceInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            addBlockedSourceManually();
          }
        });

        testShortNotifBtn.addEventListener('click', () => {
          tauriInvoke('push_test_island_notification', { longMode: false }).catch(() => {});
        });
        testLongNotifBtn.addEventListener('click', () => {
          tauriInvoke('push_test_island_notification', { longMode: true }).catch(() => {});
        });

        let unlistenSources = null;
        if (typeof window.__TAURI__?.event?.listen === 'function') {
          window.__TAURI__.event
            .listen('slate://notification-sources-changed', async () => {
              if (!sec.isConnected) return;
              const [cfg, seen] = await Promise.all([
                tauriInvoke('get_app_settings').catch(() => null),
                tauriInvoke('get_seen_notification_sources').catch(() => null),
              ]);
              if (Array.isArray(cfg?.blocked_notification_sources)) {
                currentCfg.blocked_notification_sources = cfg.blocked_notification_sources;
              }
              if (Array.isArray(seen)) seenNotifSources = seen;
              renderNotificationSourceChips();
            })
            .then((fn) => {
              unlistenSources = fn;
            })
            .catch(() => {});
        }
        refreshWindowsDndStatus();
        refreshHotkeyStatuses();
        const onWindowFocusDnd = () => {
          refreshWindowsDndStatus();
        };
        window.addEventListener('focus', onWindowFocusDnd);
        const prevOnCloseModal = modalRefs.onClose;
        modalRefs.setOnClose?.(() => {
          window.removeEventListener('focus', onWindowFocusDnd);
          if (typeof unlistenSources === 'function') {
            unlistenSources();
            unlistenSources = null;
          }
          islandSoundsCtrl.cleanup();
          exportPathsCtrl?.dispose();
          dsResetObserver.disconnect();
          if (activeSettingsShell === settingsShell) activeSettingsShell = null;
          if (typeof prevOnCloseModal === 'function') prevOnCloseModal();
          if (recordingField || hkSuspended) stopHotkeyRecording(true);
        });

        gameGuardToggle.input.addEventListener('change', () => {
          const enabled = gameGuardToggle.input.checked;
          persistCfg(
            { disable_hotkeys_in_fullscreen_games: enabled },
            enabled ? 'settings.statusGameGuardOn' : 'settings.statusGameGuardOff',
          );
        });
      },
    });
  };

  settingsBtn?.addEventListener('click', () => openSettingsModal());
  window.addEventListener('slate:open-settings', (e) => {
    openSettingsModal({
      focusUpdates: Boolean(e.detail?.focusUpdates),
      focusModules: Boolean(e.detail?.focusModules),
      initialTab: e.detail?.tab || null,
    });
  });
  updateReadyBtn?.addEventListener('click', () => {
    if (pendingUpdateInfo?.available && !isUpdateBannerOpen) {
      showUpdateBanner();
    } else {
      openSettingsModal({ focusUpdates: true });
    }
  });
  updateBannerInstallBtn?.addEventListener('click', () => runUpdateInstall());
  updateBannerLaterBtn?.addEventListener('click', () => hideUpdateBanner());
  updateBannerCloseBtn?.addEventListener('click', () => hideUpdateBanner());

  // --- Модальное окно «Сессии и сохранения» ------------------------------
  const formatStamp = () => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getDate())}.${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  const isSessionStorageKey = (key) =>
    key === SPACES_STORAGE_KEY ||
    key === 'slate_custom_spaces' ||
    key === 'slate_last_workspace' ||
    key === 'slate_local_ai_port' ||
    key === 'slate_ai_drawer' ||
    key === 'slate_ai_local_history' ||
    key === 'slate_widgets_drawer' ||
    key === 'slate_space_themes' ||
    key === 'slate_island_sounds' ||
    key === 'slate_custom_games' ||
    key === EXPORT_PATHS_KEY ||
    key === WINDOW_LAYOUTS_KEY ||
    key === HIDE_AFTER_LAYOUT_KEY ||
    key === DISABLED_MODULES_KEY ||
    key === SCHEDULE_STORAGE_KEY ||
    key === HABITS_STORAGE_KEY ||
    key === LINKS_STORAGE_KEY ||
    key.startsWith('slate_workspace_') ||
    key.startsWith('slate_routine_');

  const collectSessionPayload = (name) => {
    const storage = {};
    let widgetsCount = 0;

    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !isSessionStorageKey(key)) continue;
      const val = localStorage.getItem(key);
      if (val === null) continue;
      storage[key] = val;

      if (key.startsWith('slate_workspace_')) {
        try {
          const parsed = JSON.parse(val);
          if (Array.isArray(parsed)) widgetsCount += parsed.length;
        } catch {
          // ignore non-array
        }
      }
    }

    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const savedAt = `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;

    return {
      version: '1.1.0',
      name: (name || '').trim() || t('sessions.defaultName', { stamp: formatStamp() }),
      savedAt,
      spacesCount: currentSpaces.length,
      widgetsCount,
      lastSpace: localStorage.getItem(LAST_WORKSPACE_KEY) || currentSpaces[0]?.id || 'games',
      storage,
    };
  };

  const applySessionStorage = async (rawOrObj) => {
    const parsed = typeof rawOrObj === 'string' ? JSON.parse(rawOrObj) : rawOrObj;
    if (!parsed || typeof parsed !== 'object') {
      throw new Error(t('sessions.invalidFormat'));
    }

    const rawStorage =
      parsed.storage && typeof parsed.storage === 'object' && !Array.isArray(parsed.storage)
        ? parsed.storage
        : parsed;

    await tauriInvoke('close_web_panels_except', { keepIds: [] }).catch(() => {});

    const keysToRemove = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && isSessionStorageKey(key)) keysToRemove.push(key);
    }
    keysToRemove.forEach((key) => localStorage.removeItem(key));

    Object.entries(rawStorage).forEach(([key, value]) => {
      if (!isSessionStorageKey(key) || value == null) return;
      localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
    });

    await flushStorageSync();
    window.location.reload();
  };

  sessionsBtn?.addEventListener('click', () => {
    closeMoreMenu(true);
    openSlateModal({
      title: t('sessions.title'),
      maxWidth: '580px',
      render: async (body) => {
        const statusEl = document.createElement('div');
        statusEl.className = 'slate-modal-status';

        // 1. Текущая сессия
        const curSec = document.createElement('div');
        curSec.className = 'slate-modal-section';
        const curLbl = document.createElement('div');
        curLbl.className = 'slate-section-label';
        curLbl.textContent = t('sessions.currentSection');

        const curRow = document.createElement('div');
        curRow.className = 'slate-row';
        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.className = 'slate-input';
        nameInput.maxLength = 48;
        nameInput.value = t('sessions.defaultName', { stamp: formatStamp() });
        nameInput.placeholder = t('sessions.namePlaceholder');

        const saveBtn = document.createElement('button');
        saveBtn.className = 'slate-btn slate-btn-primary';
        saveBtn.textContent = t('sessions.saveBtn');

        const exportBtn = document.createElement('button');
        exportBtn.className = 'slate-btn';
        exportBtn.textContent = t('sessions.toFileBtn');

        curRow.append(nameInput, saveBtn, exportBtn);
        curSec.append(curLbl, curRow);

        // 2. Новая чистая сессия
        const resetSec = document.createElement('div');
        resetSec.className = 'slate-modal-section';
        const resetLbl = document.createElement('div');
        resetLbl.className = 'slate-section-label';
        resetLbl.textContent = t('sessions.newCleanSection');

        const resetRow = document.createElement('div');
        resetRow.className = 'slate-check-row';
        const backupLabel = document.createElement('label');
        backupLabel.className = 'slate-check-label';
        const backupCheck = document.createElement('input');
        backupCheck.type = 'checkbox';
        backupCheck.checked = true;
        const backupText = document.createElement('span');
        backupText.textContent = t('sessions.backupBeforeReset');
        backupLabel.append(backupCheck, backupText);

        const newSessionBtn = document.createElement('button');
        newSessionBtn.className = 'slate-btn slate-btn-danger';
        newSessionBtn.textContent = t('sessions.startNewBtn');

        resetRow.append(backupLabel, newSessionBtn);
        resetSec.append(resetLbl, resetRow);

        // 3. Сохранённые сессии
        const listSec = document.createElement('div');
        listSec.className = 'slate-modal-section';
        const listLbl = document.createElement('div');
        listLbl.className = 'slate-section-label';
        listLbl.textContent = t('sessions.savedSection');

        const listBox = document.createElement('div');
        listBox.className = 'slate-sessions-list';

        const importBtn = document.createElement('button');
        importBtn.className = 'slate-btn';
        importBtn.textContent = t('sessions.importBtn');

        listSec.append(listLbl, listBox, importBtn);
        body.append(curSec, resetSec, listSec, statusEl);

        const renderSessionsList = async () => {
          listBox.innerHTML = '';
          try {
            const items = await tauriInvoke('list_sessions');
            if (!Array.isArray(items) || items.length === 0) {
              const empty = document.createElement('div');
              empty.className = 'slate-empty-note';
              empty.textContent = t('sessions.emptyList');
              listBox.appendChild(empty);
              return;
            }

            items.forEach((item) => {
              const row = document.createElement('div');
              row.className = 'slate-session-item';

              const info = document.createElement('div');
              info.className = 'slate-session-info';

              const title = document.createElement('div');
              title.className = 'slate-session-name';
              title.textContent = item.name;

              const meta = document.createElement('div');
              meta.className = 'slate-session-meta';
              meta.textContent = t('sessions.metaSummary', {
                savedAt: item.savedAt || '—',
                spaces: item.spacesCount,
                widgets: item.widgetsCount,
              });

              info.append(title, meta);

              const actions = document.createElement('div');
              actions.className = 'slate-session-actions';

              const loadBtn = document.createElement('button');
              loadBtn.className = 'slate-btn slate-btn-sm slate-btn-primary';
              loadBtn.textContent = t('sessions.loadBtn');

              const fileBtn = document.createElement('button');
              fileBtn.className = 'slate-btn slate-btn-sm';
              fileBtn.textContent = t('sessions.fileBtn');

              const delBtn = document.createElement('button');
              delBtn.className = 'slate-btn slate-btn-sm slate-btn-danger';
              delBtn.textContent = '✕';
              delBtn.title = t('sessions.deleteTitle');

              loadBtn.addEventListener('click', async () => {
                try {
                  const raw = await tauriInvoke('load_session_snapshot', { id: item.id });
                  if (raw) await applySessionStorage(raw);
                } catch (err) {
                  statusEl.textContent = t('sessions.loadError', { error: err });
                }
              });

              fileBtn.addEventListener('click', async () => {
                try {
                  const raw = await tauriInvoke('load_session_snapshot', { id: item.id });
                  if (!raw) return;
                  const savedPath = await tauriInvoke('export_session_to_file', {
                    defaultName: item.name,
                    payloadJson: raw,
                  });
                  if (savedPath) statusEl.textContent = t('sessions.exportedStatus', { path: savedPath });
                } catch (err) {
                  statusEl.textContent = t('sessions.exportError', { error: err });
                }
              });

              delBtn.addEventListener('click', async () => {
                try {
                  await tauriInvoke('delete_session_snapshot', { id: item.id });
                  await renderSessionsList();
                } catch (err) {
                  statusEl.textContent = t('sessions.deleteError', { error: err });
                }
              });

              actions.append(loadBtn, fileBtn, delBtn);
              row.append(info, actions);
              listBox.appendChild(row);
            });
          } catch (err) {
            statusEl.textContent = t('sessions.listError', { error: err });
          }
        };

        saveBtn.addEventListener('click', async () => {
          const title = nameInput.value.trim() || t('sessions.defaultName', { stamp: formatStamp() });
          try {
            const payload = collectSessionPayload(title);
            await tauriInvoke('save_session_snapshot', {
              name: title,
              payloadJson: JSON.stringify(payload),
            });
            statusEl.textContent = t('sessions.savedStatus', { name: title });
            await renderSessionsList();
          } catch (err) {
            statusEl.textContent = t('sessions.saveError', { error: err });
          }
        });

        exportBtn.addEventListener('click', async () => {
          const title = nameInput.value.trim() || t('sessions.defaultName', { stamp: formatStamp() });
          try {
            const payload = collectSessionPayload(title);
            const path = await tauriInvoke('export_session_to_file', {
              defaultName: title,
              payloadJson: JSON.stringify(payload),
            });
            if (path) statusEl.textContent = t('sessions.fileSavedStatus', { path });
          } catch (err) {
            statusEl.textContent = t('sessions.exportError', { error: err });
          }
        });

        newSessionBtn.addEventListener('click', async () => {
          try {
            if (backupCheck.checked) {
              const autoName = t('sessions.autoBackupName', { stamp: formatStamp() });
              const payload = collectSessionPayload(autoName);
              await tauriInvoke('save_session_snapshot', {
                name: autoName,
                payloadJson: JSON.stringify(payload),
              });
            }
            await applySessionStorage({ storage: {} });
          } catch (err) {
            statusEl.textContent = t('sessions.resetError', { error: err });
          }
        });

        importBtn.addEventListener('click', async () => {
          try {
            const raw = await tauriInvoke('import_session_from_file');
            if (raw) await applySessionStorage(raw);
          } catch (err) {
            statusEl.textContent = t('sessions.importError', { error: err });
          }
        });

        await renderSessionsList();
      },
    });
  });

  // --- Индивидуальные обои и акцентный цвет под каждую вкладку ---------
  themeBtn?.addEventListener('click', () => {
    closeMoreMenu(true);
    const targetSpace = activeSpaceId || 'games';
    const dockBtn = dockNav.querySelector(`.dock-btn[data-target="${targetSpace}"]`);
    const spaceLabel =
      dockBtn?.querySelector('.dock-space-name')?.textContent || dockBtn?.textContent || targetSpace;

    openSlateModal({
      title: t('theme.title', { name: spaceLabel.trim() }),
      maxWidth: '540px',
      render: (body, _closeModal, modalRefs = {}) => {
        let theme = getSpaceTheme(targetSpace);
        let wpScopeMode = theme.wallpaperOverride ? 'space' : 'all';

        const persistAccentAndShell = () => {
          const all = loadAllSpaceThemes();
          const prev = all[targetSpace] && typeof all[targetSpace] === 'object' ? all[targetSpace] : {};
          const next = { ...prev, accent: theme.accent, surfaceShell: theme.surfaceShell };
          all[targetSpace] = next;
          saveAllSpaceThemes(all);
          applySpaceTheme(targetSpace);
        };

        const persistWallpaperAndApply = () => {
          if (wpScopeMode === 'all') {
            setGlobalWallpaper(theme);
            theme.wallpaperOverride = false;
            theme.wallpaperSpaceId = GLOBAL_WALLPAPER_ID;
          } else {
            theme.wallpaperOverride = true;
            theme.wallpaperSpaceId = targetSpace;
            setSpaceTheme(targetSpace, {
              accent: theme.accent,
              surfaceShell: theme.surfaceShell,
              ...extractWallpaperFields(theme),
              wallpaperOverride: true,
            });
          }
          applySpaceTheme(targetSpace);
        };

        const emitAccentChanged = (hex) => {
          window.__TAURI__?.event
            ?.emit?.('slate://theme-accent-changed', { spaceId: targetSpace, accent: hex })
            ?.catch?.(() => {});
        };

        let pendingAccentColor = theme.accent;

        // 1. Карусель акцентного цвета
        const accentCollapse = document.createElement('div');
        accentCollapse.className = 'theme-accent-collapse';
        const accentCollapseInner = document.createElement('div');
        accentCollapseInner.className = 'theme-accent-collapse-inner';

        const accentSec = document.createElement('div');
        accentSec.className = 'slate-modal-section';
        accentCollapseInner.appendChild(accentSec);
        accentCollapse.appendChild(accentCollapseInner);

        const syncAccentSectionVisibility = (shellId, immediate = false) => {
          const hide = shellId === 'material-you';
          if (immediate) accentCollapse.style.transition = 'none';
          accentCollapse.classList.toggle('is-collapsed', hide);
          accentCollapse.setAttribute('aria-hidden', hide ? 'true' : 'false');
          accentCollapse.inert = hide;
          if (immediate) {
            void accentCollapse.offsetHeight;
            accentCollapse.style.transition = '';
          }
        };
        const accentLbl = document.createElement('div');
        accentLbl.className = 'slate-section-label';
        accentLbl.textContent = t('theme.accentLabel');

        const carouselWrap = document.createElement('div');
        carouselWrap.className = 'theme-carousel-wrap';

        const prevArrow = document.createElement('button');
        prevArrow.type = 'button';
        prevArrow.className = 'slate-btn slate-btn-sm theme-carousel-nav';
        prevArrow.textContent = '‹';

        const track = document.createElement('div');
        track.className = 'theme-accent-track';
        attachHorizontalScroll(track);

        const nextArrow = document.createElement('button');
        nextArrow.type = 'button';
        nextArrow.className = 'slate-btn slate-btn-sm theme-carousel-nav';
        nextArrow.textContent = '›';

        const colorPickerLabel = document.createElement('label');
        colorPickerLabel.className = 'theme-custom-color';
        const colorInput = document.createElement('input');
        colorInput.type = 'color';
        colorInput.value = pendingAccentColor;
        const colorText = document.createElement('span');
        colorText.textContent = t('theme.customColor');
        colorPickerLabel.append(colorInput, colorText);

        const confirmRow = document.createElement('div');
        confirmRow.className = 'theme-accent-confirm-row';
        const previewWrap = document.createElement('div');
        previewWrap.className = 'theme-accent-preview';
        const previewDot = document.createElement('span');
        previewDot.className = 'theme-accent-preview-dot';
        const previewHex = document.createElement('span');
        previewHex.className = 'theme-accent-preview-hex';
        previewWrap.append(previewDot, previewHex);
        const applyAccentBtn = document.createElement('button');
        applyAccentBtn.type = 'button';
        applyAccentBtn.className = 'slate-btn slate-btn-sm';
        applyAccentBtn.textContent = t('settings.applyThemeColor');
        confirmRow.append(previewWrap, applyAccentBtn);

        const presetBtns = [];
        const syncAccentUi = () => {
          const pendingLower = pendingAccentColor.toLowerCase();
          presetBtns.forEach(({ btn, hex }) => {
            const isSelected = hex.toLowerCase() === pendingLower;
            btn.classList.toggle('active', isSelected);
            btn.style.setProperty('--pill-accent', hex);
            btn.style.borderColor = isSelected ? hex : '';
          });
          colorInput.value = pendingAccentColor;
          previewDot.style.backgroundColor = pendingAccentColor;
          previewHex.textContent = pendingAccentColor.toUpperCase();
          const isDirty = pendingLower !== theme.accent.toLowerCase();
          applyAccentBtn.disabled = !isDirty;
          applyAccentBtn.classList.toggle('slate-btn-primary', isDirty);
        };

        ACCENT_PRESETS.forEach((p) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'theme-accent-pill';
          const dot = document.createElement('span');
          dot.className = 'theme-accent-dot';
          dot.style.background = p.hex;
          const name = document.createElement('span');
          name.textContent = t(p.key);
          b.append(dot, name);
          b.addEventListener('click', () => {
            pendingAccentColor = p.hex;
            syncAccentUi();
          });
          presetBtns.push({ btn: b, hex: p.hex });
          track.appendChild(b);
        });

        track.appendChild(colorPickerLabel);
        prevArrow.addEventListener('click', () => track.scrollBy({ left: -160, behavior: 'smooth' }));
        nextArrow.addEventListener('click', () => track.scrollBy({ left: 160, behavior: 'smooth' }));
        colorInput.addEventListener('input', () => {
          pendingAccentColor = colorInput.value;
          syncAccentUi();
        });

        applyAccentBtn.addEventListener('click', () => {
          if (pendingAccentColor.toLowerCase() === theme.accent.toLowerCase()) return;
          theme.accent = pendingAccentColor;
          persistAccentAndShell();
          emitAccentChanged(theme.accent);
          syncAccentUi();
        });

        carouselWrap.append(prevArrow, track, nextArrow);
        accentSec.append(accentLbl, carouselWrap, confirmRow);

        // 2. Background & Wallpaper scope
        const bgSec = document.createElement('div');
        bgSec.className = 'slate-modal-section';
        const bgHead = document.createElement('div');
        bgHead.className = 'surface-sec-head';
        const bgLbl = document.createElement('div');
        bgLbl.className = 'slate-section-label';
        bgLbl.textContent = t('theme.backgroundLabel');

        const wpScopeWrap = document.createElement('div');
        wpScopeWrap.className = 'surface-scope-switch';
        const wpScopeAllBtn = document.createElement('button');
        wpScopeAllBtn.type = 'button';
        wpScopeAllBtn.className = 'surface-scope-btn';
        wpScopeAllBtn.textContent = t('theme.scopeAll');
        const wpScopeSpaceBtn = document.createElement('button');
        wpScopeSpaceBtn.type = 'button';
        wpScopeSpaceBtn.className = 'surface-scope-btn';
        wpScopeSpaceBtn.textContent = t('theme.scopeSpace', { name: spaceLabel.trim() });
        wpScopeWrap.append(wpScopeAllBtn, wpScopeSpaceBtn);
        bgHead.append(bgLbl, wpScopeWrap);

        const syncWpScopeUi = () => {
          wpScopeAllBtn.classList.toggle('is-active', wpScopeMode === 'all');
          wpScopeSpaceBtn.classList.toggle('is-active', wpScopeMode === 'space');
        };

        const bgTabs = document.createElement('div');
        bgTabs.className = 'slate-pill-switch theme-bg-switch';
        bgTabs.setAttribute('role', 'tablist');
        const modeBtns = new Map();

        const gradGrid = document.createElement('div');
        gradGrid.className = 'theme-gradient-grid';

        const imageRow = document.createElement('div');
        imageRow.className = 'slate-row';
        const pickImgBtn = document.createElement('button');
        pickImgBtn.type = 'button';
        pickImgBtn.className = 'slate-btn slate-btn-primary';
        pickImgBtn.textContent = t('theme.pickImage');
        const clearImgBtn = document.createElement('button');
        clearImgBtn.type = 'button';
        clearImgBtn.className = 'slate-btn';
        clearImgBtn.textContent = t('theme.clearImage');
        imageRow.append(pickImgBtn, clearImgBtn);

        const slidersBox = document.createElement('div');
        slidersBox.className = 'theme-sliders-box';

        const makeSlider = (labelText, min, max, initial, unit, onChange) => {
          const row = document.createElement('div');
          row.className = 'theme-slider-row';
          const lbl = document.createElement('span');
          lbl.textContent = labelText;
          const inp = document.createElement('input');
          inp.type = 'range';
          inp.min = String(min);
          inp.max = String(max);
          inp.value = String(initial);
          const val = document.createElement('span');
          val.className = 'theme-slider-val';
          val.textContent = `${initial}${unit}`;
          inp.addEventListener('input', () => {
            const n = Number(inp.value);
            val.textContent = `${n}${unit}`;
            onChange(n);
          });
          row.append(lbl, inp, val);
          return { row, inp, val };
        };

        const dimCtrl = makeSlider(t('theme.dimSlider'), 0, 85, theme.dim, '%', (n) => {
          theme.dim = n;
          persistWallpaperAndApply();
        });
        const blurCtrl = makeSlider(t('theme.blurSlider'), 0, 24, theme.blur, 'px', (n) => {
          theme.blur = n;
          persistWallpaperAndApply();
        });
        slidersBox.append(dimCtrl.row, blurCtrl.row);

        const syncBgUi = () => {
          modeBtns.forEach((b, k) => {
            const active = theme.bgType === k;
            b.classList.toggle('is-active', active);
            b.setAttribute('aria-selected', String(active));
          });
          gradGrid.hidden = theme.bgType !== 'gradient';
          imageRow.hidden = theme.bgType !== 'image';
          slidersBox.hidden = theme.bgType === 'default';
        };

        [
          { id: 'default', label: t('theme.modeDefault') },
          { id: 'gradient', label: t('theme.modeGradient') },
          { id: 'image', label: t('theme.modeImage') },
        ].forEach((m) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'slate-pill-btn';
          btn.setAttribute('role', 'tab');
          btn.textContent = m.label;
          btn.addEventListener('click', () => {
            theme.bgType = m.id;
            syncBgUi();
            persistWallpaperAndApply();
          });
          modeBtns.set(m.id, btn);
          bgTabs.appendChild(btn);
        });

        const gradCards = new Map();
        const syncGradUi = () => {
          gradCards.forEach((c, id) => c.classList.toggle('active', theme.gradientId === id));
        };

        GRADIENT_PRESETS.forEach((g) => {
          const card = document.createElement('button');
          card.type = 'button';
          card.className = 'theme-gradient-card';
          card.style.backgroundImage = g.css;
          const cap = document.createElement('span');
          cap.textContent = t(g.key);
          card.appendChild(cap);
          card.addEventListener('click', () => {
            theme.bgType = 'gradient';
            theme.gradientId = g.id;
            syncBgUi();
            syncGradUi();
            persistWallpaperAndApply();
          });
          gradCards.set(g.id, card);
          gradGrid.appendChild(card);
        });

        const statusEl = document.createElement('div');
        statusEl.className = 'slate-modal-status';

        wpScopeAllBtn.addEventListener('click', async () => {
          wpScopeMode = 'all';
          if (theme.bgType === 'image' && theme.wallpaperSpaceId && theme.wallpaperSpaceId !== GLOBAL_WALLPAPER_ID) {
            const copied = resolveMediaRef(
              await tauriInvoke('copy_space_wallpaper', {
                fromSpaceId: theme.wallpaperSpaceId,
                toSpaceId: GLOBAL_WALLPAPER_ID,
              }).catch(() => null),
            );
            if (copied) {
              setWallpaperCache(GLOBAL_WALLPAPER_ID, copied);
              theme.hasImage = true;
            }
          }
          await tauriInvoke('clear_non_global_wallpapers').catch(() => {});
          clearNonGlobalWallpaperCache();
          persistWallpaperAndApply();
          syncWpScopeUi();
          statusEl.textContent = t('theme.wallpaperAppliedAll');
        });

        wpScopeSpaceBtn.addEventListener('click', async () => {
          wpScopeMode = 'space';
          if (theme.bgType === 'image' && theme.wallpaperSpaceId === GLOBAL_WALLPAPER_ID) {
            const copied = resolveMediaRef(
              await tauriInvoke('copy_space_wallpaper', {
                fromSpaceId: GLOBAL_WALLPAPER_ID,
                toSpaceId: targetSpace,
              }).catch(() => null),
            );
            if (copied) {
              setWallpaperCache(targetSpace, copied);
              theme.hasImage = true;
            }
          }
          persistWallpaperAndApply();
          syncWpScopeUi();
          statusEl.textContent = t('theme.wallpaperScopedSpace', { name: spaceLabel.trim() });
        });

        pickImgBtn.addEventListener('click', async () => {
          statusEl.textContent = '';
          try {
            const destSpaceId = wpScopeMode === 'all' ? GLOBAL_WALLPAPER_ID : targetSpace;
            const pickedRef = await tauriInvoke('pick_space_wallpaper', { spaceId: destSpaceId });
            const dataUrl = resolveMediaRef(pickedRef);
            if (!dataUrl) return;
            setWallpaperCache(destSpaceId, dataUrl);
            if (wpScopeMode === 'all') {
              await tauriInvoke('clear_non_global_wallpapers').catch(() => {});
              clearNonGlobalWallpaperCache();
            }
            theme.bgType = 'image';
            theme.hasImage = true;
            theme.wallpaperSpaceId = destSpaceId;
            syncBgUi();
            persistWallpaperAndApply();
            statusEl.textContent = wpScopeMode === 'all'
              ? t('theme.wallpaperAppliedAll')
              : t('theme.wallpaperUpdated');
          } catch (err) {
            statusEl.textContent = t('common.errorPrefix', { error: err });
          }
        });

        clearImgBtn.addEventListener('click', async () => {
          if (wpScopeMode === 'all') {
            await tauriInvoke('clear_space_wallpaper', { spaceId: GLOBAL_WALLPAPER_ID }).catch(() => {});
            await tauriInvoke('clear_non_global_wallpapers').catch(() => {});
            wallpaperCache.clear();
          } else {
            await tauriInvoke('clear_space_wallpaper', { spaceId: targetSpace }).catch(() => {});
            setWallpaperCache(targetSpace, '');
          }
          theme.hasImage = false;
          theme.bgType = 'default';
          syncBgUi();
          persistWallpaperAndApply();
          statusEl.textContent = t('theme.imageRemoved');
        });

        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'slate-btn slate-btn-danger';
        resetBtn.textContent = t('theme.resetBtn');
        resetBtn.addEventListener('click', async () => {
          if (wpScopeMode === 'all') {
            await tauriInvoke('clear_space_wallpaper', { spaceId: GLOBAL_WALLPAPER_ID }).catch(() => {});
            await tauriInvoke('clear_non_global_wallpapers').catch(() => {});
            wallpaperCache.clear();
            theme = {
              accent: '#6366f1',
              bgType: 'default',
              gradientId: 'slate',
              dim: 45,
              blur: 4,
              hasImage: false,
              surfaceShell: null,
              wallpaperOverride: false,
              wallpaperSpaceId: GLOBAL_WALLPAPER_ID,
            };
            persistAccentAndShell();
            setGlobalWallpaper(theme);
          } else {
            await tauriInvoke('clear_space_wallpaper', { spaceId: targetSpace }).catch(() => {});
            setWallpaperCache(targetSpace, '');
            theme = {
              accent: '#6366f1',
              bgType: 'default',
              gradientId: 'slate',
              dim: 45,
              blur: 4,
              hasImage: false,
              surfaceShell: null,
              wallpaperOverride: true,
              wallpaperSpaceId: targetSpace,
            };
            setSpaceTheme(targetSpace, {
              accent: theme.accent,
              surfaceShell: theme.surfaceShell,
              ...extractWallpaperFields(theme),
              wallpaperOverride: true,
            });
          }
          pendingAccentColor = '#6366f1';
          dimCtrl.inp.value = '45';
          dimCtrl.val.textContent = '45%';
          blurCtrl.inp.value = '4';
          blurCtrl.val.textContent = '4px';
          syncAccentUi();
          syncWpScopeUi();
          syncBgUi();
          syncGradUi();
          applySpaceTheme(targetSpace);
          syncAccentSectionVisibility(theme.surfaceShell || getCurrentSurfaceShell(), false);
          emitAccentChanged(theme.accent);
          statusEl.textContent = t('theme.themeReset');
        });

        const surfaceSec = document.createElement('div');
        const cleanupSurfaceSec = mountSurfaceSettingsSection(surfaceSec, {
          spaceName: spaceLabel.trim(),
          getSpaceSurfaceShell: () => theme.surfaceShell,
          setSpaceSurfaceShell: (shellId) => {
            theme.surfaceShell = shellId;
            setSpaceTheme(targetSpace, { surfaceShell: shellId });
          },
          clearAllSpaceSurfaceShells: () => {
            const all = loadAllSpaceThemes();
            Object.keys(all).forEach((k) => {
              if (k === GLOBAL_WALLPAPER_ID) return;
              if (all[k] && typeof all[k] === 'object') {
                all[k].surfaceShell = null;
              }
            });
            saveAllSpaceThemes(all);
            theme.surfaceShell = null;
          },
          onDisplayedShellChange: (shellId) => syncAccentSectionVisibility(shellId),
          onStatus: (key, isErr, rawMsg) => {
            statusEl.textContent = rawMsg || (key ? t(key) : '');
            statusEl.classList.toggle('is-error', Boolean(isErr));
          },
        });
        const prevThemeClose = modalRefs.onClose;
        modalRefs.setOnClose?.(() => {
          if (typeof cleanupSurfaceSec === 'function') cleanupSurfaceSec();
          if (typeof prevThemeClose === 'function') prevThemeClose();
        });

        bgSec.append(bgHead, bgTabs, gradGrid, imageRow, slidersBox);
        body.append(surfaceSec, accentCollapse, bgSec, resetBtn, statusEl);
        syncAccentSectionVisibility(theme.surfaceShell || getCurrentSurfaceShell(), true);

        syncAccentUi();
        syncWpScopeUi();
        syncGradUi();
        syncBgUi();
      },
    });
  });

  // --- Точный планировщик дедлайнов 2.0 (один setTimeout, 0% CPU без задач) ---
  let deadlineScheduleTimerId = null;
  const DEADLINE_MAX_TIMEOUT_MS = 600_000;
  const DEADLINE_MIN_TIMEOUT_MS = 1_000;

  const applyFiredDeadlineAlarms = (records) => {
    if (!Array.isArray(records) || records.length === 0) return;
    const targets = records.filter((r) => r && r.kind === 'deadline' && r.payload?.widgetId && r.payload?.itemId);
    if (targets.length === 0) return;

    const byKey = new Map();
    for (const r of targets) {
      byKey.set(`${r.payload.widgetId}::${r.payload.itemId}`, r);
    }

    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith('slate_workspace_')) continue;
      let widgets;
      try {
        widgets = JSON.parse(localStorage.getItem(key) || 'null');
      } catch {
        continue;
      }
      if (!Array.isArray(widgets)) continue;
      let dirty = false;
      for (const w of widgets) {
        if (!w || w.type !== 'deadlines' || !Array.isArray(w.data?.items)) continue;
        for (const item of w.data.items) {
          const rec = item ? byKey.get(`${w.id}::${item.id}`) : null;
          if (!rec) continue;
          if (rec.payload?.toastKind === 'deadline_expired') {
            item.expiredNotified = true;
            dirty = true;
            window.dispatchEvent(
              new CustomEvent('slate:deadlines-fired', {
                detail: { widgetId: w.id, itemId: item.id, expiredNotified: true },
              }),
            );
          } else {
            item.lastRemindedAt = Number(rec.firedAtEpochMs) || Date.now();
            dirty = true;
            window.dispatchEvent(
              new CustomEvent('slate:deadlines-fired', {
                detail: { widgetId: w.id, itemId: item.id, lastRemindedAt: item.lastRemindedAt },
              }),
            );
          }
        }
      }
      if (dirty) {
        try {
          localStorage.setItem(key, JSON.stringify(widgets));
        } catch {
          // ignore
        }
      }
    }
  };

  const scheduleNextDeadlineCheck = () => {
    if (deadlineScheduleTimerId !== null) {
      clearTimeout(deadlineScheduleTimerId);
      deadlineScheduleTimerId = null;
    }

    const now = Date.now();
    const bgAlarms = [];
    let nearestNextAt = null;

    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith('slate_workspace_')) continue;
      let widgets;
      try {
        widgets = JSON.parse(localStorage.getItem(key) || 'null');
      } catch {
        continue;
      }
      if (!Array.isArray(widgets)) continue;

      let storageDirty = false;
      for (const w of widgets) {
        if (!w || w.type !== 'deadlines' || !Array.isArray(w.data?.items)) continue;
        const deadlineDefaults = loadDeadlineNotifyDefaults(w.data);
        for (const item of w.data.items) {
          if (!item || item.done) continue;
          const res = evaluateDeadlineScheduleItem(item, now, deadlineDefaults);

          if (!isMainSleeping && document.visibilityState === 'visible') {
            if (res.action === 'expired') {
              item.expiredNotified = true;
              storageDirty = true;
              window.dispatchEvent(
                new CustomEvent('slate:deadlines-fired', {
                  detail: { widgetId: w.id, itemId: item.id, expiredNotified: true },
                }),
              );
              tauriInvoke('push_deadline_toast', {
                kind: 'deadline_expired',
                title: t('deadlines.expiredToastTitle'),
                subtitle: item.title,
              }).catch(() => {});
            } else if (res.action === 'remind') {
              item.lastRemindedAt = now;
              storageDirty = true;
              window.dispatchEvent(
                new CustomEvent('slate:deadlines-fired', {
                  detail: { widgetId: w.id, itemId: item.id, lastRemindedAt: now },
                }),
              );
              tauriInvoke('push_deadline_toast', {
                kind: 'deadline_reminder',
                title: item.title,
                subtitle: t('toast.deadlineRemaining', { time: formatDeadlineCountdown(res.msLeft) }),
              }).catch(() => {});
            }
          }

          if (res.nextCheckAt !== null && Number.isFinite(res.nextCheckAt)) {
            nearestNextAt =
              nearestNextAt === null ? res.nextCheckAt : Math.min(nearestNextAt, res.nextCheckAt);
            if (res.nextCheckAt > now && res.nextCheckAt - now <= 7 * 86_400_000) {
              const dueTs = getDeadlineTimestamp(item);
              const isExpireTick = Number.isFinite(dueTs) && Math.abs(res.nextCheckAt - dueTs) <= 2_000;
              const safeItemTitle = String(item.title || '').trim() || t('deadlines.expiredToastTitle');
              bgAlarms.push({
                id: `${w.id}:${item.id}:${isExpireTick ? 'exp' : 'rem'}`,
                kind: 'deadline',
                fireAtEpochMs: Math.round(res.nextCheckAt),
                title: isExpireTick ? t('deadlines.expiredToastTitle') : safeItemTitle,
                body: isExpireTick
                  ? safeItemTitle
                  : t('toast.deadlineRemaining', {
                      time: formatDeadlineCountdown(Math.max(0, (Number.isFinite(dueTs) ? dueTs : res.nextCheckAt) - res.nextCheckAt)),
                    }),
                payload: {
                  widgetId: w.id,
                  itemId: item.id,
                  toastKind: isExpireTick ? 'deadline_expired' : 'deadline_reminder',
                },
              });
            }
          }
        }
      }

      if (storageDirty) {
        try {
          localStorage.setItem(key, JSON.stringify(widgets));
        } catch {
          // ignore storage write errors
        }
      }
    }

    bgAlarms.sort((a, b) => a.fireAtEpochMs - b.fireAtEpochMs);
    tauriInvoke('sync_background_alarms', {
      kind: 'deadline',
      alarms: bgAlarms.slice(0, 32),
    }).catch(() => {});

    if (nearestNextAt !== null && !isMainSleeping && document.visibilityState === 'visible') {
      const hasTauri = typeof window.__TAURI__?.core?.invoke === 'function';
      const bgGraceMs =
        hasTauri && bgAlarms.some((a) => Math.abs(a.fireAtEpochMs - nearestNextAt) <= 1_000)
          ? 1_500
          : 0;
      const waitMs = Math.max(
        DEADLINE_MIN_TIMEOUT_MS,
        Math.min(DEADLINE_MAX_TIMEOUT_MS, nearestNextAt - Date.now() + bgGraceMs),
      );
      deadlineScheduleTimerId = setTimeout(scheduleNextDeadlineCheck, waitMs);
    }
  };

  window.addEventListener('slate:deadlines-changed', scheduleNextDeadlineCheck);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') scheduleNextDeadlineCheck();
  });
  window.addEventListener('slate:sleep-changed', (e) => {
    if (!e.detail?.sleeping) scheduleNextDeadlineCheck();
  });

  setTimeout(scheduleNextDeadlineCheck, 2500);
  initHabitReminders({ isSleeping: () => isMainSleeping });
  setTimeout(() => {
    if (!isMainSleeping) runUpdateCheck({ silent: true });
  }, 5000);
  setInterval(() => {
    if (!isMainSleeping) runUpdateCheck({ silent: true });
  }, UPDATE_CHECK_INTERVAL_MS);
  // One-shot deferred cleanup of orphaned note images (zero idle timers/CPU).
  setTimeout(() => {
    if (isMainSleeping || document.visibilityState !== 'visible' || localStorage.length === 0) return;
    const referenced = new Set();
    const imgRefRe = /data-slate-img\s*=\s*(?:\\*["'])?(img_[A-Za-z0-9_-]+\.(?:webp|png|jpe?g))/gi;
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (!key) continue;
        const val = localStorage.getItem(key);
        if (!val || !val.includes('data-slate-img')) continue;
        imgRefRe.lastIndex = 0;
        let match = imgRefRe.exec(val);
        while (match) {
          if (match[1]) referenced.add(match[1]);
          match = imgRefRe.exec(val);
        }
      }
      tauriInvoke('cleanup_orphaned_note_media', { referencedIds: Array.from(referenced) }).catch(() => {});
    } catch {
      // ignore storage scan errors
    }
  }, 6000);

  const syncCustomGamesFilterOnInit = () => {
    try {
      const customRaw = localStorage.getItem('slate_custom_games');
      const customList = customRaw ? JSON.parse(customRaw) : [];
      const exeNames = [];
      const installDirs = [];
      if (Array.isArray(customList)) {
        for (const g of customList) {
          if (g?.path) {
            exeNames.push(g.path);
            const sep = Math.max(g.path.lastIndexOf('\\'), g.path.lastIndexOf('/'));
            if (sep > 2) installDirs.push(g.path.slice(0, sep));
          }
        }
      }
      tauriInvoke('set_registered_games_filter', { exeNames, installDirs }).catch(() => {});
    } catch {
      // ignore malformed custom games
    }
  };
  syncCustomGamesFilterOnInit();
  window.addEventListener('slate:session-restored', syncCustomGamesFilterOnInit);

  const startMainActiveTimers = () => {
    if (clockIntervalId === null) {
      clockIntervalId = setInterval(updateClock, 1000);
    }
  };

  const stopMainActiveTimers = () => {
    if (clockIntervalId !== null) {
      clearInterval(clockIntervalId);
      clockIntervalId = null;
    }
  };

  let startupTourEvaluated = false;
  let startupTourTimer = null;

  const clearStartupTourTimer = () => {
    if (startupTourTimer !== null) {
      clearTimeout(startupTourTimer);
      startupTourTimer = null;
    }
  };

  const maybeRunStartupTour = async () => {
    if (
      startupTourEvaluated ||
      isMainSleeping ||
      document.visibilityState !== 'visible' ||
      activeModalClose ||
      isTourOverlayOpen()
    ) {
      return;
    }
    startupTourEvaluated = true;

    const appCfg = await tauriInvoke('get_app_settings').catch(() => null);
    if (!appCfg || typeof appCfg !== 'object') return;
    let ver = currentAppVersion;
    if (!ver) {
      const fetched = await tauriInvoke('get_app_version').catch(() => '');
      ver = String(fetched || '').trim();
      if (ver) currentAppVersion = ver;
    }

    const lastSeen = typeof appCfg.last_seen_version === 'string' ? appCfg.last_seen_version.trim() : '';

    if (!appCfg.onboarding_completed) {
      if (hasExistingUserProfileAtBoot) {
        tauriInvoke('mark_onboarding_completed', { version: null }).catch(() => {});
        if (ver && lastSeen !== ver) {
          if (hasChangelogTour(ver)) {
            openChangelogTour({ version: ver, isReplay: false });
          } else {
            tauriInvoke('mark_changelog_seen', { version: ver }).catch(() => {});
          }
        }
      } else {
        openOnboarding({ isReplay: false, currentVersion: ver });
      }
      return;
    }

    if (ver && lastSeen !== ver) {
      if (hasChangelogTour(ver)) {
        openChangelogTour({ version: ver, isReplay: false });
      } else {
        tauriInvoke('mark_changelog_seen', { version: ver }).catch(() => {});
      }
    }
  };

  const scheduleStartupTour = () => {
    if (startupTourEvaluated || isMainSleeping || document.visibilityState !== 'visible') return;
    clearStartupTourTimer();
    startupTourTimer = setTimeout(() => {
      startupTourTimer = null;
      maybeRunStartupTour();
    }, 450);
  };

  window.previewSlateOnboarding = () =>
    openOnboarding({ isReplay: true, currentVersion: currentAppVersion || getLatestChangelogVersion() });
  window.previewSlateChangelog = (version = getLatestChangelogVersion()) =>
    openChangelogTour({ version, isReplay: true });

  const setMainSleeping = (sleeping) => {
    const next = Boolean(sleeping);
    if (next === isMainSleeping) {
      if (next) {
        stopMainActiveTimers();
        clearStartupTourTimer();
      } else if (document.visibilityState === 'visible') {
        startMainActiveTimers();
        scheduleStartupTour();
      }
      return;
    }
    isMainSleeping = next;
    document.body.classList.toggle('slate-sleeping', isMainSleeping);

    if (isMainSleeping) {
      stopMainActiveTimers();
      clearStartupTourTimer();
      if (isMixerOpen) closeAudioMixer(true);
      if (isMoreMenuOpen) closeMoreMenu(true);
      window.dispatchEvent(new CustomEvent('slate:sleep-changed', { detail: { sleeping: true } }));
    } else {
      const safeWakeStep = (fn) => {
        try {
          fn();
        } catch (err) {
          console.error('Slate: wake step failed:', err);
        }
      };
      safeWakeStep(() =>
        window.dispatchEvent(new CustomEvent('slate:sleep-changed', { detail: { sleeping: false } })),
      );
      safeWakeStep(updateClock);
      safeWakeStep(scheduleNextDeadlineCheck);
      safeWakeStep(() => {
        if (isPureGamesSpace(getSpaceById(activeSpaceId))) {
          ensureGamesInitialized(document.getElementById(`grid-${activeSpaceId}`));
        }
      });
      if (document.visibilityState === 'visible') {
        safeWakeStep(startMainActiveTimers);
        safeWakeStep(scheduleStartupTour);
      }
      safeWakeStep(() => refreshTopAudioSnapshot({ force: true }));
      safeWakeStep(() => {
        if (Date.now() - lastUpdateCheckAt >= UPDATE_CHECK_INTERVAL_MS) {
          runUpdateCheck({ silent: true });
        }
      });
    }
  };

  onLanguageChange(() => {
    applyTranslations(document);
    syncCloseBtnTooltip(lastCloseToTray);
    syncUpdateBadges();
    renderUpdateBanner();
    renderTopHiddenSection();
    if (lastAudioMixerState) {
      renderAudioMixer(lastAudioMixerState, { forceRebuild: true });
    }
    if (lastTopMediaState) {
      applyMediaState(lastTopMediaState);
    } else {
      syncTopIslandAudioUi();
    }
    renderDockTabs();
    syncDockPill(false);
    syncTopbarScene(activeSpaceId);
    syncTopRoutineTooltip(activeSpaceId);
    renderKeepAwakeTopUi();
    applyTopMicStatus(lastTopMicStatus);
  });

  const applyTopMicStatus = (status) => {
    if (!status || typeof status !== 'object') return;
    lastTopMicStatus = {
      available: Boolean(status.available),
      muted: Boolean(status.muted),
      deviceName:
        typeof status.deviceName === 'string' && status.deviceName.trim()
          ? status.deviceName.trim()
          : null,
    };
    if (!topMicBtn) return;
    topMicBtn.disabled = !lastTopMicStatus.available;
    topMicBtn.classList.toggle('is-muted', lastTopMicStatus.available && lastTopMicStatus.muted);
    let label = t('mic.unavailableTooltip');
    if (lastTopMicStatus.available) {
      const base = lastTopMicStatus.muted ? t('mic.unmuteTooltip') : t('mic.muteTooltip');
      label = lastTopMicStatus.deviceName
        ? `${base} · ${localizeAudioDeviceName(lastTopMicStatus.deviceName)}`
        : base;
    }
    topMicBtn.title = label;
    topMicBtn.setAttribute('aria-label', label);
  };

  const refreshTopMicStatus = () => {
    tauriInvoke('get_mic_mute_status')
      .then((status) => applyTopMicStatus(status))
      .catch(() => {});
  };

  topMicBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (topMicBtn.disabled) return;
    tauriInvoke('toggle_mic_mute', { showToast: false })
      .then((status) => {
        applyTopMicStatus(status);
        if (status?.available) playIslandSound('mic');
      })
      .catch(() => {});
  });

  const formatKeepAwakeShort = (st) => {
    if (!st?.active) return '';
    if (!st.expiresAtMs) return t('keepAwake.indefinite');
    const mins = Math.ceil(Math.max(0, Number(st.expiresAtMs) - Date.now()) / 60000);
    if (mins <= 1) return t('keepAwake.lessThanMin');
    if (mins < 60) return t('keepAwake.minsShort', { m: mins });
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m === 0 ? t('keepAwake.hoursExact', { h }) : t('keepAwake.hoursShort', { h, m });
  };

  const stopKeepAwakeTick = () => {
    if (keepAwakeTickTimer !== null) {
      clearInterval(keepAwakeTickTimer);
      keepAwakeTickTimer = null;
    }
  };

  const syncKeepAwakeTick = () => {
    const needTick =
      lastKeepAwakeState.active &&
      typeof lastKeepAwakeState.expiresAtMs === 'number' &&
      !isMainSleeping &&
      document.visibilityState === 'visible';
    if (!needTick) {
      stopKeepAwakeTick();
      return;
    }
    if (keepAwakeTickTimer === null) {
      keepAwakeTickTimer = setInterval(() => renderKeepAwakeTopUi(), 30000);
    }
  };

  const renderKeepAwakeTopUi = (nextState) => {
    if (nextState && typeof nextState === 'object') {
      lastKeepAwakeState = {
        active: Boolean(nextState.active),
        mode: String(nextState.mode || (nextState.active ? 'indefinite' : 'off')),
        expiresAtMs: typeof nextState.expiresAtMs === 'number' ? nextState.expiresAtMs : null,
      };
    }
    const active = Boolean(lastKeepAwakeState.active);
    const rem = active ? formatKeepAwakeShort(lastKeepAwakeState) : '';
    const tip = active
      ? t('keepAwake.activeTooltip', { remaining: rem })
      : t('keepAwake.inactiveTooltip');
    if (keepAwakeBtn) {
      keepAwakeBtn.classList.toggle('is-active', active);
      keepAwakeBtn.title = tip;
      keepAwakeBtn.setAttribute('aria-label', tip);
    }
    if (keepAwakeLabelEl) {
      keepAwakeLabelEl.hidden = !active;
      keepAwakeLabelEl.textContent = rem;
    }
    syncKeepAwakeTick();
  };

  keepAwakeBtn?.addEventListener('click', () => {
    const curMode = lastKeepAwakeState.active ? lastKeepAwakeState.mode : 'off';
    const curIdx = KEEP_AWAKE_CYCLE.indexOf(curMode);
    const nextMode = KEEP_AWAKE_CYCLE[(curIdx + 1) % KEEP_AWAKE_CYCLE.length];
    tauriInvoke('keep_awake_set', { mode: nextMode })
      .then((st) => renderKeepAwakeTopUi(st))
      .catch(() => {});
  });

  // Keep all Tauri event subscriptions alive during sleep so Quick Capture,
  // audio blacklist sync, and cross-window events continue working in tray.
  window.__TAURI__?.event?.listen?.('slate://main-sleep', () => {
    setMainSleeping(true);
    stopKeepAwakeTick();
  });
  window.__TAURI__?.event?.listen?.('slate://main-wake', () => {
    setMainSleeping(false);
    refreshTopAudioSnapshot({ force: true });
    renderKeepAwakeTopUi();
    refreshTopMicStatus();
  });
  window.__TAURI__?.event?.listen?.('slate:await-resume-paint', (ev) => {
    const wakeGen = Number(ev?.payload?.wakeGen);
    if (!Number.isFinite(wakeGen)) return;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        tauriInvoke('confirm_main_resume_paint', { wakeGen }).catch(() => {});
      });
    });
  });
  window.__TAURI__?.event?.listen?.('slate:audio-media-updated', (ev) => {
    if (!isMainSleeping && ev?.payload) {
      applyUnifiedAudioPayload(ev.payload);
    }
  });
  window.__TAURI__?.event?.listen?.('slate:bg-alarm-fired', (ev) => {
    const rec = ev?.payload;
    if (!rec) return;
    if (rec.kind === 'pomodoro') applyFiredPomodoroAlarms([rec]);
    else if (rec.kind === 'habit') applyFiredHabitAlarms([rec]);
    else if (rec.kind === 'deadline') {
      applyFiredDeadlineAlarms([rec]);
      scheduleNextDeadlineCheck();
    }
  });
  window.__TAURI__?.event?.listen?.('slate:sync-state', (ev) => {
    const data = ev?.payload;
    if (!data || typeof data !== 'object') return;
    if (Array.isArray(data.firedAlarms) && data.firedAlarms.length > 0) {
      applyFiredPomodoroAlarms(data.firedAlarms);
      applyFiredHabitAlarms(data.firedAlarms);
      applyFiredDeadlineAlarms(data.firedAlarms);
      scheduleNextDeadlineCheck();
    }
    if (data.audio) {
      applyUnifiedAudioPayload(data.audio);
    } else {
      refreshTopAudioSnapshot({ force: true });
    }
    updateClock();
    window.dispatchEvent(new CustomEvent('slate:sync-state', { detail: data }));
  });
  window.__TAURI__?.event?.listen?.('slate://mic-mute-changed', (ev) => {
    if (ev?.payload) applyTopMicStatus(ev.payload);
  });
  refreshTopMicStatus();
  window.__TAURI__?.event?.listen?.('keep-awake-changed', (ev) => {
    if (ev?.payload) renderKeepAwakeTopUi(ev.payload);
  });
  tauriInvoke('keep_awake_get')
    .then((st) => renderKeepAwakeTopUi(st))
    .catch(() => {});
  const getDiagFrontendMeta = () => {
    const total = WIDGET_MODULE_GROUPS.reduce((sum, g) => sum + g.items.length, 0);
    const disabled = getDisabledModules();
    let hiddenCount = 0;
    WIDGET_MODULE_GROUPS.forEach((g) => {
      g.items.forEach((it) => {
        if (disabled.has(it.type)) hiddenCount += 1;
      });
    });
    const lazy = getLazyModulesStats();
    const startup = getStartupMs();
    return {
      webview2Version: getWebView2Version(),
      startupMs: startup != null ? Math.round(startup) : null,
      activeShell: document.documentElement.getAttribute('data-surface') || 'slate-noir',
      modulesSummary: `${Math.max(0, total - hiddenCount)}/${total} (lazy: ${lazy.loaded.length}/${lazy.total} [${lazy.loaded.join(', ')}])`,
    };
  };

  const openBugReportFromApp = () => {
    openBugReportModal({
      openSlateModal,
      invoke: tauriInvoke,
      getFrontendMeta: getDiagFrontendMeta,
    });
  };

  window.__TAURI__?.event?.listen?.('slate://open-bug-report', () => {
    if (isMainSleeping) setMainSleeping(false);
    openBugReportFromApp();
  });

  window.__TAURI__?.event?.listen?.('slate://palette-action', async (ev) => {
    const actionType = ev?.payload?.type;
    const actionId = ev?.payload?.id;
    if (!actionType) return;
    if (actionType === 'run-routine' && actionId) {
      triggerSpaceRoutine(actionId);
      return;
    }
    if (actionType === 'apply-layout' && actionId) {
      await applyWindowLayoutById(actionId, { invoke: tauriInvoke });
      return;
    }
    if (actionType === 'run-scene' && actionId) {
      await applySpaceSceneOneClick(actionId, tauriInvoke);
      return;
    }
    if (isMainSleeping) setMainSleeping(false);
    if (actionType === 'switch-space' && actionId) {
      switchWorkspace(actionId);
    } else if (actionType === 'create-space') {
      openCreateSpaceFlow();
    } else if (actionType === 'configure-space-widgets') {
      openConfigureWidgetsFlow(activeSpaceId);
    } else if (actionType === 'toggle-ai') {
      if (activeSpaceId !== 'games') {
        document.getElementById('btn-ai-drawer')?.click();
      }
    } else if (actionType === 'open-settings') {
      openSettingsModal();
    } else if (actionType === 'open-tool-modal' && actionId) {
      openQuickToolFromApp(actionId);
    }
  });

  function openQuickToolFromApp(type) {
    if (!isQuickToolModalType(type)) return false;
    if (isMainSleeping) setMainSleeping(false);
    closeQuickToolsMenu(true);
    try {
      const opened = openQuickToolModal(type, {
        openSlateModal,
        invoke: tauriInvoke,
        getActiveSpaceId: () => activeSpaceId,
      });
      if (!opened) syncWebviewModalOverlay();
      return opened;
    } catch (err) {
      console.error('Slate: failed to open quick tool modal:', type, err);
      syncWebviewModalOverlay();
      return false;
    }
  }

  initModuleBridge({
    getActiveSpaceId: () => activeSpaceId,
    switchWorkspace: (id) => switchWorkspace(id),
    wakeMain: () => {
      if (isMainSleeping) setMainSleeping(false);
    },
    openToolModal: (type) => openQuickToolFromApp(type),
    invoke: tauriInvoke,
    getDisabledModules,
    showInfoToast: (title, subtitle = '') => {
      tauriInvoke('push_island_notification', {
        payload: {
          id: `bridge-info-${Date.now()}`,
          kind: 'info',
          title,
          subtitle,
          urgency: 'calm',
          durationMs: 2800,
          sound: 'none',
          interactive: false,
          actions: [],
        },
      }).catch(() => {});
    },
  });

  document.documentElement.classList.toggle('slate-doc-hidden', document.hidden);
  document.addEventListener('visibilitychange', () => {
    document.documentElement.classList.toggle('slate-doc-hidden', document.hidden);
    if (document.visibilityState === 'hidden') {
      stopMainActiveTimers();
      clearStartupTourTimer();
    } else {
      // Окно показано: состояние сна мог выставить ранний get_main_sleep_state до setup() в Rust.
      if (isMainSleeping) setMainSleeping(false);
      updateClock();
      startMainActiveTimers();
      refreshTopAudioSnapshot({ force: true });
      scheduleStartupTour();
    }
  });

  if (document.visibilityState === 'visible') {
    startMainActiveTimers();
  }

  tauriInvoke('get_main_sleep_state')
    .then((sleeping) => {
      if (sleeping && document.visibilityState !== 'visible') {
        setMainSleeping(true);
      } else {
        if (isMainSleeping) setMainSleeping(false);
        refreshTopAudioSnapshot({ force: true });
        scheduleStartupTour();
      }
    })
    .catch(() => {
      refreshTopAudioSnapshot({ force: true });
      scheduleStartupTour();
    });
});
