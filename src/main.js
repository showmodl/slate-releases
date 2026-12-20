import './games.js';
import { initAiDrawer } from './ai-drawer.js';
import { initWidgetsDrawer } from './widgets-drawer.js';
import { formatDeadlineCountdown } from './widgets-extra.js';
import {
  initAllWorkspaces,
  initWorkspaceGrid,
  triggerSpaceRoutine,
  openSpaceRoutineSettings,
} from './workspace-grid.js';

const CUSTOM_SPACES_KEY = 'slate_custom_spaces';
const LAST_WORKSPACE_KEY = 'slate_last_workspace';
const SETTINGS_KEY = 'slate_settings';
const SPACE_THEMES_KEY = 'slate_space_themes';

document.addEventListener('DOMContentLoaded', () => {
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
  const musicPlayerEl = document.getElementById('music-player');
  const audioDevBtn = document.getElementById('btn-audio-device');
  const islandBtn = document.getElementById('btn-island');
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
  const routineGroupEl = document.getElementById('topbar-routine-group');
  const topRoutineRunBtn = document.getElementById('btn-topbar-routine-run');
  const topRoutineCfgBtn = document.getElementById('btn-topbar-routine-config');
  const appShell = document.querySelector('.app-shell');
  const dockNav = document.getElementById('dock-nav');
  const dockPillEl = document.getElementById('dock-active-pill');
  const btnAddSpace = document.getElementById('btn-add-space');
  const workspaceArea = document.querySelector('.workspace-area');

  const tauriInvoke = (cmd, args = {}) => {
    const fn = window.__TAURI__?.core?.invoke;
    return typeof fn === 'function' ? fn(cmd, args) : Promise.resolve(null);
  };

  // --- Индивидуальные обои и акцентный цвет (инициализируем ДО первого рендера вкладок) ---
  const ACCENT_PRESETS = [
    { name: 'Индиго', hex: '#6366f1' },
    { name: 'Кибер-циан', hex: '#06b6d4' },
    { name: 'Изумруд', hex: '#10b981' },
    { name: 'Янтарь', hex: '#f59e0b' },
    { name: 'Роза', hex: '#f43f5e' },
    { name: 'Фиолет', hex: '#a855f7' },
    { name: 'Малина', hex: '#ec4899' },
    { name: 'Сталь', hex: '#64748b' },
  ];

  const GRADIENT_PRESETS = [
    {
      id: 'slate',
      name: 'Ночной сланец',
      css: 'radial-gradient(ellipse 80% 50% at 50% -10%, rgba(99, 102, 241, 0.26), transparent 65%), linear-gradient(160deg, #13192c 0%, #0b0d12 100%)',
    },
    {
      id: 'cosmos',
      name: 'Глубокий космос',
      css: 'radial-gradient(circle at 20% 20%, rgba(56, 189, 248, 0.22), transparent 52%), radial-gradient(circle at 82% 76%, rgba(139, 92, 246, 0.22), transparent 55%), linear-gradient(160deg, #0b1120 0%, #070910 100%)',
    },
    {
      id: 'neon-forest',
      name: 'Неон-лес',
      css: 'radial-gradient(circle at 24% 20%, rgba(16, 185, 129, 0.24), transparent 56%), linear-gradient(165deg, #0b1b16 0%, #070c0a 100%)',
    },
    {
      id: 'cyber-sunset',
      name: 'Кибер-закат',
      css: 'radial-gradient(circle at 75% 18%, rgba(244, 63, 94, 0.24), transparent 54%), radial-gradient(circle at 22% 82%, rgba(245, 158, 11, 0.18), transparent 55%), linear-gradient(160deg, #1c101a 0%, #0b0d12 100%)',
    },
    {
      id: 'graphite-ice',
      name: 'Графитовый лёд',
      css: 'radial-gradient(circle at 50% 0%, rgba(100, 116, 139, 0.28), transparent 62%), linear-gradient(180deg, #151b26 0%, #0a0c10 100%)',
    },
    {
      id: 'dark-amethyst',
      name: 'Тёмный аметист',
      css: 'radial-gradient(circle at 72% 24%, rgba(168, 85, 247, 0.26), transparent 58%), linear-gradient(160deg, #191029 0%, #0b0a12 100%)',
    },
  ];

  const wallpaperLayerA = document.getElementById('workspace-wallpaper-layer');
  const wallpaperLayerB = document.getElementById('workspace-wallpaper-layer-b');
  const wallpaperDimEl = document.getElementById('workspace-wallpaper-dim');
  const wpLayers = [wallpaperLayerA, wallpaperLayerB].filter(Boolean);
  let activeWpSlot = 0;
  let currentBgKey = '';
  const wallpaperCache = new Map();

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
    } catch {
      // ignore storage failure
    }
  }

  function getSpaceTheme(spaceId) {
    const all = loadAllSpaceThemes();
    const raw = all[spaceId];
    const hex = typeof raw?.accent === 'string' && /^#[0-9a-f]{6}$/i.test(raw.accent)
      ? raw.accent
      : '#6366f1';
    const bgType =
      raw?.bgType === 'gradient' || raw?.bgType === 'image' ? raw.bgType : 'default';
    const gradientId = GRADIENT_PRESETS.some((g) => g.id === raw?.gradientId)
      ? raw.gradientId
      : 'slate';
    const dim = Number.isFinite(Number(raw?.dim)) ? Math.max(0, Math.min(85, Number(raw.dim))) : 45;
    const blur = Number.isFinite(Number(raw?.blur)) ? Math.max(0, Math.min(24, Number(raw.blur))) : 4;
    return { accent: hex, bgType, gradientId, dim, blur, hasImage: Boolean(raw?.hasImage) };
  }

  function setSpaceTheme(spaceId, nextTheme) {
    const all = loadAllSpaceThemes();
    all[spaceId] = nextTheme;
    saveAllSpaceThemes(all);
  }

  function hexToRgbTuple(hex) {
    const clean = hex.replace('#', '');
    const r = parseInt(clean.slice(0, 2), 16) || 99;
    const g = parseInt(clean.slice(2, 4), 16) || 102;
    const b = parseInt(clean.slice(4, 6), 16) || 241;
    return `${r}, ${g}, ${b}`;
  }

  async function applySpaceTheme(spaceId) {
    const theme = getSpaceTheme(spaceId);
    const rgb = hexToRgbTuple(theme.accent);
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty('--accent', theme.accent);
    rootStyle.setProperty('--accent-rgb', rgb);
    rootStyle.setProperty('--accent-soft', `rgba(${rgb}, 0.22)`);
    rootStyle.setProperty('--accent-glow', `rgba(${rgb}, 0.45)`);

    if (wpLayers.length === 0 || !wallpaperDimEl) return;

    const fadeToDefault = () => {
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

      const prevSlot = activeWpSlot;
      const nextSlot = 1 - activeWpSlot;
      const nextLayer = wpLayers[nextSlot];
      const prevLayer = wpLayers[prevSlot];

      nextLayer.style.transition = 'none';
      nextLayer.style.opacity = '0';
      nextLayer.style.backgroundImage = bgImageCss;
      nextLayer.style.filter = `blur(${theme.blur}px)`;
      void nextLayer.offsetWidth;
      nextLayer.style.transition = '';

      nextLayer.style.opacity = '1';
      prevLayer.style.opacity = '0';

      activeWpSlot = nextSlot;
      currentBgKey = bgKey;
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
    let dataUrl = wallpaperCache.get(spaceId);
    if (dataUrl === undefined) {
      dataUrl = (await tauriInvoke('load_space_wallpaper', { spaceId }).catch(() => null)) || '';
      wallpaperCache.set(spaceId, dataUrl);
    }

    if (spaceId !== activeSpaceId) return;

    if (!dataUrl) {
      fadeToDefault();
      return;
    }

    showCrossfade(`url("${dataUrl}")`, `img:${spaceId}:${dataUrl.length}`);
  }

  let activeSpaceId = 'games';
  let wsTransitionTimer = null;
  const WS_TRANSITION_CLASSES = [
    'is-leaving-left',
    'is-leaving-right',
    'is-entering-from-right',
    'is-entering-from-left',
  ];

  const syncTopbarForSpace = (spaceId) => {
    const isGames = !spaceId || spaceId === 'games';
    if (routineGroupEl) routineGroupEl.hidden = isGames;
    if (widgetsDrawerBtn) widgetsDrawerBtn.hidden = isGames;
  };

  const syncDockPill = (immediate = false) => {
    if (!dockPillEl || !dockNav) return;
    const activeBtn = dockNav.querySelector('.dock-btn.active');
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

  // --- Хранение пользовательских вкладок (localStorage) -------------------
  const loadCustomSpaces = () => {
    try {
      const raw = localStorage.getItem(CUSTOM_SPACES_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((space) => space && typeof space === 'object' && space.id && space.name);
    } catch (error) {
      console.warn('Slate: не удалось прочитать пользовательские вкладки из localStorage', error);
      return [];
    }
  };

  const saveCustomSpaces = (spaces) => {
    try {
      localStorage.setItem(CUSTOM_SPACES_KEY, JSON.stringify(spaces));
    } catch (error) {
      console.warn('Slate: не удалось сохранить пользовательские вкладки в localStorage', error);
    }
  };

  const removeSpaceInput = () => {
    const input = document.getElementById('new-space-input');
    if (input) input.remove();
  };

  const switchWorkspace = (spaceId, options = { animate: true }) => {
    const targetBtn = dockNav.querySelector(`.dock-btn[data-target="${spaceId}"]`);
    const targetView = workspaceArea.querySelector(`.workspace-view[data-space="${spaceId}"]`);
    if (!targetBtn || !targetView) return;

    const prevSpaceId = activeSpaceId;
    const prevView = workspaceArea.querySelector(`.workspace-view[data-space="${prevSpaceId}"]`);

    if (prevSpaceId === spaceId && targetView.classList.contains('active')) {
      document.querySelectorAll('.dock-btn').forEach((btn) => btn.classList.toggle('active', btn === targetBtn));
      syncDockPill(true);
      syncTopbarForSpace(spaceId);
      applySpaceTheme(spaceId);
      return;
    }

    const dockButtons = Array.from(dockNav.querySelectorAll('.dock-btn'));
    const prevIndex = dockButtons.findIndex((b) => b.dataset.target === prevSpaceId);
    const nextIndex = dockButtons.findIndex((b) => b.dataset.target === spaceId);

    if (wsTransitionTimer !== null) {
      clearTimeout(wsTransitionTimer);
      wsTransitionTimer = null;
    }

    document.querySelectorAll('.workspace-view').forEach((view) => {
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

    activeSpaceId = spaceId;
    localStorage.setItem(LAST_WORKSPACE_KEY, spaceId);
    syncTopbarForSpace(spaceId);
    applySpaceTheme(spaceId);

    window.dispatchEvent(
      new CustomEvent('slate:workspace-changed', {
        detail: { spaceId, animated: shouldAnimate },
      }),
    );

    if (!shouldAnimate) {
      document.querySelectorAll('.workspace-view').forEach((view) => {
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
      document.querySelectorAll('.workspace-view').forEach((view) => {
        view.classList.remove(...WS_TRANSITION_CLASSES);
        if (view !== targetView) view.classList.remove('active');
      });
      window.dispatchEvent(
        new CustomEvent('slate:workspace-transition-end', { detail: { spaceId } }),
      );
      window.dispatchEvent(new CustomEvent('slate:layout-changed'));
    }, 270);
  };

  // Создаёт DOM вкладки (кнопка в доке + секция пространства) и активирует сетку
  const mountCustomSpace = (space) => {
    const newBtn = document.createElement('button');
    newBtn.className = 'dock-btn';
    newBtn.dataset.target = space.id;

    const labelSpan = document.createElement('span');
    labelSpan.className = 'dock-space-name';
    labelSpan.textContent = space.name;
    labelSpan.title = 'Двойной клик — переименовать';
    newBtn.appendChild(labelSpan);

    labelSpan.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (newBtn.querySelector('.dock-space-input')) return;

      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'dock-space-input';
      input.maxLength = 16;
      input.value = space.name;

      labelSpan.style.display = 'none';
      newBtn.insertBefore(input, labelSpan);
      input.focus();
      input.select();

      let finished = false;
      const finish = (save) => {
        if (finished) return;
        finished = true;
        const nextName = input.value.trim().slice(0, 16);
        if (save && nextName && nextName !== space.name) {
          space.name = nextName;
          labelSpan.textContent = nextName;
          const spaces = loadCustomSpaces().map((s) =>
            s.id === space.id ? { ...s, name: nextName } : s
          );
          saveCustomSpaces(spaces);
        }
        input.remove();
        labelSpan.style.display = '';
        syncDockPill(false);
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
    });

    const closeSpan = document.createElement('span');
    closeSpan.className = 'dock-space-close';
    closeSpan.title = 'Удалить вкладку';
    closeSpan.textContent = '×';
    newBtn.appendChild(closeSpan);

    dockNav.insertBefore(newBtn, btnAddSpace);

    const newSection = document.createElement('section');
    newSection.className = 'workspace-view';
    newSection.dataset.space = space.id;

    const gridDiv = document.createElement('div');
    gridDiv.className = 'empty-grid';
    gridDiv.id = 'grid-' + space.id;
    gridDiv.textContent = `Пространство «${space.name}» — пустая сетка`;

    newSection.appendChild(gridDiv);
    workspaceArea.appendChild(newSection);

    closeSpan.addEventListener('click', (e) => {
      e.stopPropagation();

      const wasActive = newBtn.classList.contains('active');

      const spaces = loadCustomSpaces().filter((s) => s.id !== space.id);
      saveCustomSpaces(spaces);

      try {
        localStorage.removeItem('slate_workspace_' + space.id);
        const allThemes = loadAllSpaceThemes();
        if (allThemes[space.id]) {
          delete allThemes[space.id];
          saveAllSpaceThemes(allThemes);
        }
        wallpaperCache.delete(space.id);
        tauriInvoke('clear_space_wallpaper', { spaceId: space.id }).catch(() => {});
      } catch (error) {
        console.warn('Slate: не удалось удалить сохранённые виджеты вкладки', error);
      }

      newBtn.remove();
      newSection.remove();

      window.dispatchEvent(new CustomEvent('slate:workspace-removed', { detail: { spaceId: space.id } }));

      if (wasActive) switchWorkspace('games');
      else syncDockPill(false);
    });

    initWorkspaceGrid(space.id);
  };

  const updateClock = () => {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    clockEl.textContent = `${hh}:${mm}`;
  };

  updateClock();
  setInterval(updateClock, 1000);

  // Активируем модульную сетку для «Учёбы» и «Работы»
  initAllWorkspaces();
  initAiDrawer();

  // Восстанавливаем пользовательские вкладки, созданные в прошлых сессиях
  loadCustomSpaces().forEach((space) => mountCustomSpace(space));

  // Открываем последнюю активную вкладку
  const lastSpace = localStorage.getItem(LAST_WORKSPACE_KEY);
  if (
    lastSpace &&
    Array.from(workspaceArea.querySelectorAll('.workspace-view')).some(
      (v) => v.dataset.space === lastSpace,
    )
  ) {
    switchWorkspace(lastSpace, { animate: false });
  } else {
    syncTopbarForSpace(activeSpaceId);
    applySpaceTheme(activeSpaceId);
    syncDockPill(true);
  }

  if (typeof ResizeObserver === 'function' && dockNav) {
    new ResizeObserver(() => syncDockPill(false)).observe(dockNav);
  }

  initWidgetsDrawer(() => activeSpaceId);

  topRoutineRunBtn?.addEventListener('click', () => {
    if (activeSpaceId && activeSpaceId !== 'games') {
      triggerSpaceRoutine(activeSpaceId, topRoutineRunBtn);
    }
  });

  topRoutineCfgBtn?.addEventListener('click', () => {
    if (activeSpaceId && activeSpaceId !== 'games') {
      openSpaceRoutineSettings(activeSpaceId);
    }
  });

  dockNav.addEventListener('click', (e) => {
    const btn = e.target.closest('.dock-btn');
    if (btn) switchWorkspace(btn.dataset.target);
  });

  const createSpaceInput = () => {
    const existing = document.getElementById('new-space-input');
    if (existing) {
      existing.focus();
      return;
    }

    const input = document.createElement('input');
    input.type = 'text';
    input.id = 'new-space-input';
    input.className = 'dock-new-space-input';
    input.placeholder = 'Название...';
    input.maxLength = 16;

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const name = input.value.trim();
        if (!name) return;

        const space = { id: 'space-' + Date.now(), name };
        const spaces = loadCustomSpaces();
        spaces.push(space);
        saveCustomSpaces(spaces);

        mountCustomSpace(space);

        removeSpaceInput();
        switchWorkspace(space.id);
      } else if (e.key === 'Escape') {
        removeSpaceInput();
      }
    });

    input.addEventListener('blur', () => {
      removeSpaceInput();
    });

    dockNav.insertBefore(input, btnAddSpace);
    input.focus();
  };

  btnAddSpace.addEventListener('click', createSpaceInput);

  // --- Живой медиаплеер SMTC, системный звук и Динамический остров ----------
  let isDraggingTopVol = false;
  let mediaPollInFlight = false;
  let audioSessionsPollInFlight = false;
  let isMixerOpen = false;
  let mixerHideTimer = null;
  let isDraggingMasterMixer = false;
  let draggingMixerProc = null;
  let topAudioMode = 'auto'; // 'auto' | 'system' | 'pinned'
  let autoSelectedProcess = null;
  let pinnedAudioProcess = null;
  let lastTopMediaState = null;
  let lastAudioMixerState = null;
  let activeModalClose = null;
  const mixerRowMap = new Map();
  const topDropsMap = new Map();
  const lastAudibleAt = new Map();
  const prevAudibleSet = new Set();
  const userSilencedApps = new Set();

  const AUDIBLE_HOLD_MS = 6000;
  const MIXER_ANIM_MS = 220;
  const DROP_LEAVE_MS = 260;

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

  const shortenDeviceName = (name) => {
    const clean = String(name || '').trim();
    if (!clean) return '🎧';
    const base = clean.split('(')[0].trim() || clean;
    return `🎧 ${base.length > 12 ? base.slice(0, 12) + '…' : base}`;
  };

  const syncTopVolumeTooltips = (vol, muted, targetLabel) => {
    const label = `${targetLabel} · ${vol}%`;
    if (topVolSlider) {
      topVolSlider.title = `Громкость: ${label} (ПКМ — микшер)`;
    }
    if (muteBtn) {
      muteBtn.classList.toggle('is-muted', Boolean(muted || vol === 0));
      muteBtn.dataset.muted = muted ? '1' : '0';
      muteBtn.title = `${muted ? 'Включить звук' : 'Без звука'} (${label})`;
    }
  };

  const computeAutoActiveSources = (sessions) => {
    const now = Date.now();
    const list = Array.isArray(sessions) ? sessions : [];
    const present = new Set();

    for (const s of list) {
      present.add(s.processName);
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
    for (const proc of Array.from(lastAudibleAt.keys())) {
      if (!present.has(proc)) lastAudibleAt.delete(proc);
    }

    return list.filter((s) => {
      if (s.isAudible) return true;
      const lastTs = lastAudibleAt.get(s.processName) || 0;
      if (now - lastTs <= AUDIBLE_HOLD_MS) return true;
      return userSilencedApps.has(s.processName);
    });
  };

  const getActiveTopTarget = () => {
    const sessions = Array.isArray(lastAudioMixerState?.sessions) ? lastAudioMixerState.sessions : [];
    if (topAudioMode === 'system') {
      const mVol = Number(lastAudioMixerState?.masterVolume ?? lastTopMediaState?.systemVolume ?? 50);
      const mMuted = Boolean(lastAudioMixerState ? lastAudioMixerState.masterMuted : lastTopMediaState?.systemMuted);
      return {
        isApp: false,
        processName: null,
        label: 'Система',
        volume: mVol,
        muted: mMuted,
        peak: Number(lastAudioMixerState?.masterPeak) || 0,
      };
    }

    if (topAudioMode === 'pinned' && pinnedAudioProcess) {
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
      label: 'Система',
      volume: mVol,
      muted: mMuted,
      peak: Number(lastAudioMixerState?.masterPeak) || 0,
    };
  };

  const createAppDropEntry = (item) => {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = `top-source-drop is-entering${item.isMore ? ' is-more' : ''}`;
    el.dataset.dropKey = item.key;

    let imgEl = null;
    let letterEl = null;
    let dotEl = null;

    if (item.isMore) {
      el.textContent = `+${item.overflowCount}`;
      el.title = 'Открыть все источники звука';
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

      el.addEventListener('click', () => {
        autoSelectedProcess = item.session.processName;
        syncTopIslandAudioUi();
      });
    }

    const entry = {
      key: item.key,
      isMore: Boolean(item.isMore),
      el,
      imgEl,
      letterEl,
      dotEl,
      iconUrl: null,
      removeTimer: null,
    };
    return entry;
  };

  const updateAppDropEntry = (entry, item, selectedTarget) => {
    if (entry.isMore) {
      entry.el.textContent = `+${item.overflowCount}`;
      return;
    }
    const s = item.session;
    const isSelected = selectedTarget.isApp && selectedTarget.processName === s.processName;
    const isSilenced = s.muted || s.volume === 0 || userSilencedApps.has(s.processName);
    entry.el.classList.toggle('is-selected', isSelected);
    entry.el.classList.toggle('is-silenced', isSilenced);
    entry.el.title = `${s.displayName} · ${s.volume}%`;
    entry.dotEl?.classList.toggle('is-audible', Boolean(s.isAudible));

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
    entry.el.classList.remove('is-selected', 'is-entering');
    entry.el.classList.add('is-leaving');
    entry.removeTimer = setTimeout(() => {
      entry.removeTimer = null;
      entry.el.remove();
      topDropsMap.delete(key);
      if (topDropsMap.size === 0 && topSourcesEl) {
        topSourcesEl.hidden = true;
      }
    }, DROP_LEAVE_MS);
  };

  const renderTopAutoSourceChips = (activeSources, selectedTarget) => {
    if (!topSourcesEl) return;
    if (topAudioMode !== 'auto' || activeSources.length === 0) {
      for (const [key, entry] of topDropsMap.entries()) {
        scheduleDropRemoval(key, entry);
      }
      if (topDropsMap.size === 0) topSourcesEl.hidden = true;
      return;
    }

    topSourcesEl.hidden = false;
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

    const enteringNodes = [];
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
        entry.el.classList.remove('is-leaving');
      }

      updateAppDropEntry(entry, item, selectedTarget);

      const atSlot = topSourcesEl.children[idx];
      if (atSlot !== entry.el) {
        topSourcesEl.insertBefore(entry.el, atSlot || null);
      }
      if (isNew) enteringNodes.push(entry.el);
    });

    if (enteringNodes.length > 0) {
      requestAnimationFrame(() => {
        for (const node of enteringNodes) {
          node.classList.remove('is-entering');
        }
      });
    }
  };

  const syncTopIslandAudioUi = () => {
    const sessions = Array.isArray(lastAudioMixerState?.sessions) ? lastAudioMixerState.sessions : [];
    const activeSources = computeAutoActiveSources(sessions);
    const target = getActiveTopTarget();
    renderTopAutoSourceChips(activeSources, target);

    const vol = Math.max(0, Math.min(100, Number(target.volume) || 0));
    if (topVolSlider && !isDraggingTopVol) {
      topVolSlider.value = String(vol);
    }
    if (!isDraggingTopVol) {
      syncTopVolumeTooltips(vol, Boolean(target.muted), target.label);
    }
  };

  const applyMediaState = (state) => {
    if (!state || typeof state !== 'object') return;
    lastTopMediaState = state;
    const playing = Boolean(state.isPlaying);
    playBtn?.classList.toggle('is-playing', playing);

    if (state.hasSession && state.title) {
      trackTitleEl.textContent = state.title;
      trackArtistEl.textContent = state.artist || state.outputDevice || 'Windows Media';
    } else {
      trackTitleEl.textContent = 'Нет активного трека';
      trackArtistEl.textContent = state.outputDevice || 'Windows Media';
    }

    if (audioDevBtn) {
      audioDevBtn.textContent = shortenDeviceName(state.outputDevice);
      audioDevBtn.title = state.outputDevice
        ? `Вывод: ${state.outputDevice} (клик — переключить)`
        : 'Переключить устройство вывода';
    }
    syncTopIslandAudioUi();
  };

  const refreshTopMedia = async () => {
    if (document.visibilityState !== 'visible' || mediaPollInFlight) return;
    mediaPollInFlight = true;
    try {
      const targetProcess = topAudioMode === 'pinned' ? pinnedAudioProcess : null;
      const state = await tauriInvoke('get_media_state', { targetProcess });
      applyMediaState(state);
    } catch {
      // ignore transient error
    } finally {
      mediaPollInFlight = false;
    }
  };

  const pollTopAudioSessions = async () => {
    if (document.visibilityState !== 'visible' || audioSessionsPollInFlight) return;
    audioSessionsPollInFlight = true;
    try {
      const mixer = await tauriInvoke('get_audio_sessions');
      if (mixer) {
        lastAudioMixerState = mixer;
        syncTopIslandAudioUi();
        if (isMixerOpen) renderAudioMixer(mixer);
      }
    } catch {
      // ignore transient error
    } finally {
      audioSessionsPollInFlight = false;
    }
  };

  const triggerMedia = async (action) => {
    try {
      await tauriInvoke('media_control', { action });
      setTimeout(refreshTopMedia, 140);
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

  // --- Выпадающий микшер громкости -----------------------------------------
  const syncWebviewModalOverlay = () => {
    const blocked = Boolean(activeModalClose || isMixerOpen);
    window.dispatchEvent(new CustomEvent('slate:modal-open', { detail: { open: blocked } }));
  };

  const syncMixerModeButtons = () => {
    mixerAutoBtn?.classList.toggle('is-active', topAudioMode === 'auto');
    mixerSystemBtn?.classList.toggle('is-active', topAudioMode === 'system');
  };

  const positionAudioMixer = () => {
    if (!audioMixerEl || !musicPlayerEl) return;
    const barRect = musicPlayerEl.getBoundingClientRect();
    const popWidth = 332;
    const desiredLeft = barRect.right - popWidth + 10;
    const left = Math.max(12, Math.min(desiredLeft, window.innerWidth - popWidth - 12));
    const top = Math.round(barRect.bottom + 8);
    audioMixerEl.style.left = `${Math.round(left)}px`;
    audioMixerEl.style.top = `${top}px`;
  };

  const createMixerAppRow = (session) => {
    const row = document.createElement('div');
    row.className = 'audio-mixer-row';
    row.dataset.proc = session.processName;

    const appMuteBtn = document.createElement('button');
    appMuteBtn.type = 'button';
    appMuteBtn.className = 'audio-mixer-mute';

    const pickBtn = document.createElement('button');
    pickBtn.type = 'button';
    pickBtn.className = 'audio-mixer-app-pick';
    pickBtn.title = 'Привязать к главному ползунку на панели';

    const dot = document.createElement('span');
    dot.className = 'audio-mixer-live-dot';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'audio-mixer-app-name';
    pickBtn.append(dot, nameSpan);

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.className = 'audio-mixer-slider';
    slider.min = '0';
    slider.max = '100';

    const pctEl = document.createElement('span');
    pctEl.className = 'audio-mixer-pct';

    row.append(appMuteBtn, pickBtn, slider, pctEl);

    const sendAppVol = createTrailingThrottle((val) => {
      tauriInvoke('set_app_session_volume', {
        processName: session.processName,
        volume: val,
      }).catch(() => {});
    }, 45);

    let currentSession = session;

    appMuteBtn.addEventListener('click', async () => {
      const nextMuted = !currentSession.muted;
      currentSession.muted = nextMuted;
      if (nextMuted) userSilencedApps.add(currentSession.processName);
      else if (currentSession.volume > 0) userSilencedApps.delete(currentSession.processName);
      appMuteBtn.textContent = nextMuted ? '🔇' : '🔊';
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
      appMuteBtn.textContent = val === 0 ? '🔇' : '🔊';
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
      row.classList.toggle('is-target', Boolean(isPinnedTarget));
      row.classList.toggle('is-quiet', !next.isAudible && !next.muted && !isPinnedTarget);
      dot.classList.toggle('is-active', Boolean(next.isActive));
      dot.classList.toggle('is-audible', Boolean(next.isAudible));
      nameSpan.textContent = next.displayName;
      if (draggingMixerProc !== next.processName) {
        slider.value = String(next.volume);
        pctEl.textContent = `${next.volume}%`;
        appMuteBtn.textContent = next.muted || next.volume === 0 ? '🔇' : '🔊';
      }
    };

    update(session);
    return { row, update };
  };

  function renderAudioMixer(mixer) {
    if (!mixer || typeof mixer !== 'object') return;
    syncMixerModeButtons();

    const masterVol = Math.max(0, Math.min(100, Number(mixer.masterVolume) || 0));
    if (!isDraggingMasterMixer) {
      if (mixerMasterSlider) mixerMasterSlider.value = String(masterVol);
      if (mixerMasterPctEl) mixerMasterPctEl.textContent = `${masterVol}%`;
      if (mixerMasterMuteBtn) {
        mixerMasterMuteBtn.textContent = mixer.masterMuted || masterVol === 0 ? '🔇' : '🔊';
        mixerMasterMuteBtn.dataset.muted = mixer.masterMuted ? '1' : '0';
      }
    }

    if (!mixerAppsListEl) return;
    const sessions = Array.isArray(mixer.sessions) ? mixer.sessions : [];
    if (sessions.length === 0) {
      mixerRowMap.clear();
      mixerAppsListEl.innerHTML = '<div class="audio-mixer-empty">Нет активных аудио-приложений</div>';
      return;
    }

    const emptyNotice = mixerAppsListEl.querySelector('.audio-mixer-empty');
    if (emptyNotice) emptyNotice.remove();

    const nextKeys = new Set(sessions.map((s) => s.processName));
    for (const [proc, entry] of mixerRowMap.entries()) {
      if (!nextKeys.has(proc) && draggingMixerProc !== proc) {
        entry.row.remove();
        mixerRowMap.delete(proc);
      }
    }

    sessions.forEach((session, idx) => {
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
  }

  const refreshAudioMixer = () => pollTopAudioSessions();

  const closeAudioMixer = (immediate = false) => {
    if (!isMixerOpen) return;
    isMixerOpen = false;
    draggingMixerProc = null;
    isDraggingMasterMixer = false;
    if (mixerHideTimer !== null) {
      clearTimeout(mixerHideTimer);
      mixerHideTimer = null;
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

  function onPopoverResize() {
    if (isMixerOpen) positionAudioMixer();
  }

  const openAudioMixer = () => {
    if (!audioMixerEl) return;
    if (mixerHideTimer !== null) {
      clearTimeout(mixerHideTimer);
      mixerHideTimer = null;
    }
    isMixerOpen = true;
    positionAudioMixer();
    audioMixerEl.classList.remove('closing', 'is-closing');
    audioMixerEl.hidden = false;
    audioMixerBtn?.classList.add('is-open');
    audioMixerBtn?.setAttribute('aria-expanded', 'true');
    if (lastAudioMixerState) renderAudioMixer(lastAudioMixerState);
    requestAnimationFrame(() => {
      if (isMixerOpen) audioMixerEl.classList.add('open', 'is-open');
    });
    syncWebviewModalOverlay();
    window.addEventListener('pointerdown', onPopoverOutsidePointer, true);
    window.addEventListener('keydown', onPopoverEscKey, true);
    window.addEventListener('resize', onPopoverResize);
    refreshAudioMixer();
  };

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
    if (mixerMasterMuteBtn) mixerMasterMuteBtn.textContent = val === 0 ? '🔇' : '🔊';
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
        audioDevBtn.title = `Единственный выход: ${devices[0].name}`;
        return;
      }
      const curIdx = devices.findIndex((d) => d.isDefault);
      const nextDev = devices[(curIdx + 1) % devices.length];
      await tauriInvoke('set_audio_output', { deviceId: nextDev.id });
      await refreshTopMedia();
    } catch (err) {
      console.warn('Slate: не удалось переключить аудиовыход:', err);
    }
  });

  islandBtn?.addEventListener('click', () => {
    tauriInvoke('toggle_dynamic_island').catch(() => {});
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

  const handleWindowRestore = () => {
    window.dispatchEvent(new CustomEvent('slate:layout-changed'));
    setTimeout(() => {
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

  const syncCloseBtnTooltip = (closeToTray) => {
    if (!windowCloseBtn) return;
    windowCloseBtn.title = closeToTray ? 'Свернуть в трей' : 'Закрыть Slate';
  };

  windowCloseBtn?.addEventListener('click', () => {
    tauriInvoke('close_main_window').catch(() => {});
  });

  (async () => {
    const settings = loadSlateSettings();
    if (typeof settings.startupGreeting === 'boolean') {
      await tauriInvoke('set_startup_greeting_enabled', {
        enabled: settings.startupGreeting,
      }).catch(() => {});
    } else {
      const enabled = await tauriInvoke('get_startup_greeting_enabled').catch(() => true);
      saveSlateSettings({ startupGreeting: Boolean(enabled) });
    }

    const appCfg = await tauriInvoke('get_app_settings').catch(() => null);
    if (appCfg && typeof appCfg.close_to_tray === 'boolean') {
      syncCloseBtnTooltip(appCfg.close_to_tray);
    }
  })();

  const openSlateModal = ({ title, maxWidth = '560px', render }) => {
    closeAudioMixer(true);
    if (activeModalClose) activeModalClose(true);

    const overlay = document.createElement('div');
    overlay.className = 'slate-modal-overlay';

    const card = document.createElement('div');
    card.className = 'slate-modal-card';
    card.style.maxWidth = maxWidth;

    const head = document.createElement('div');
    head.className = 'slate-modal-head';

    const titleEl = document.createElement('h2');
    titleEl.className = 'slate-modal-title';
    titleEl.textContent = title;

    const closeBtn = document.createElement('button');
    closeBtn.className = 'slate-modal-close';
    closeBtn.textContent = '✕';
    closeBtn.title = 'Закрыть';

    const body = document.createElement('div');
    body.className = 'slate-modal-body';

    head.append(titleEl, closeBtn);
    card.append(head, body);
    overlay.appendChild(card);

    let closed = false;
    const onEsc = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeModal(false);
      }
    };

    const closeModal = (immediate = false) => {
      if (closed) return;
      closed = true;
      window.removeEventListener('keydown', onEsc, true);
      if (activeModalClose === closeModal) activeModalClose = null;

      const finish = () => {
        overlay.remove();
        syncWebviewModalOverlay();
      };

      if (immediate) {
        finish();
      } else {
        overlay.classList.add('is-closing');
        setTimeout(finish, 160);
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

    render(body, closeModal);
  };

  // --- OTA-обновления (GitHub Releases) и Настройки ------------------------
  const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
  let currentAppVersion = '1.4.0';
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
        updateReadyBtn.title = `Доступно обновление Slate v${pendingUpdateInfo.version}`;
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
      updateBannerTitleEl.textContent = `Доступно обновление Slate v${pendingUpdateInfo.version}`;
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
              ? 'Установка и перезапуск...'
              : `Загрузка... ${updateState.percent}%`;
        }
      }
    }

    if (updateBannerInstallBtn) {
      updateBannerInstallBtn.disabled = updateState.installing;
      updateBannerInstallBtn.textContent = updateState.installing
        ? updateState.stage === 'installing'
          ? 'Установка...'
          : `Загрузка ${updateState.percent}%`
        : 'Обновить сейчас';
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
    if (n <= 0) return '0 МБ';
    if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} КБ`;
    return `${(n / (1024 * 1024)).toFixed(1)} МБ`;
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
          ? 'Запуск установщика... Slate перезапустится автоматически.'
          : `Загрузка обновления: ${updateState.percent}%`;
      syncUpdateBadges();
      notifyUpdateSubscribers();
    })
    ?.catch?.(() => {});

  const runUpdateCheck = async ({ silent = false } = {}) => {
    if (updateState.checking || updateState.installing) return;
    updateState.checking = true;
    if (!silent) {
      updateState.isError = false;
      updateState.statusText = 'Проверка обновлений на GitHub...';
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
        updateState.statusText = `Найдена новая версия v${info.version}`;
        if (silent && isFirstSessionNotify) {
          showUpdateBanner();
        }
      } else {
        pendingUpdateInfo = null;
        hideUpdateBanner();
        if (!silent) {
          updateState.isError = false;
          updateState.statusText = `У вас актуальная версия Slate (v${currentAppVersion}).`;
        }
      }
    } catch (err) {
      if (!silent) {
        updateState.isError = true;
        updateState.statusText = String(err || 'Не удалось проверить обновления.');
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
    updateState.statusText = 'Подключение к GitHub Releases...';
    syncUpdateBadges();
    notifyUpdateSubscribers();

    try {
      await tauriInvoke('install_available_update');
    } catch (err) {
      updateState.installing = false;
      updateState.stage = '';
      updateState.isError = true;
      updateState.statusText = String(err || 'Не удалось установить обновление.');
      syncUpdateBadges();
      notifyUpdateSubscribers();
    }
  };

  // --- Модальное окно «Настройки» ----------------------------------------
  const openSettingsModal = ({ focusUpdates = false } = {}) => {
    openSlateModal({
      title: 'Настройки Slate',
      maxWidth: '490px',
      render: async (body) => {
        const sec = document.createElement('div');
        sec.className = 'slate-modal-section';

        const secTitle = document.createElement('div');
        secTitle.className = 'slate-section-label';
        secTitle.textContent = 'Система и запуск';

        const createToggleRow = (title, desc) => {
          const item = document.createElement('div');
          item.className = 'slate-setting-item';

          const copy = document.createElement('div');
          copy.className = 'slate-setting-copy';
          const titleEl = document.createElement('div');
          titleEl.className = 'slate-setting-title';
          titleEl.textContent = title;
          copy.appendChild(titleEl);
          if (desc) {
            const descEl = document.createElement('div');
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
          return { item, input };
        };

        const launchToggle = createToggleRow(
          'Автоматически открывать Slate при запуске компьютера',
          null,
        );
        const startMinToggle = createToggleRow(
          'Запускать Slate в свёрнутом виде',
          'Запускайте Slate в фоновом режиме в трее, чтобы окно не мешало.',
        );
        const trayToggle = createToggleRow(
          'Сворачивать Slate в трей',
          'Кнопка «×» сворачивает Slate в трей, не закрывая программу.',
        );
        const gameMinToggle = createToggleRow(
          'Сворачивать Slate в трей при запуске игры',
          'Игры открываются сразу поверх экрана без Alt+Tab.',
        );

        const monitorField = document.createElement('div');
        monitorField.className = 'slate-monitor-field';
        const monitorLbl = document.createElement('div');
        monitorLbl.className = 'slate-setting-title';
        monitorLbl.textContent = 'Монитор отображения';
        const monitorSelect = document.createElement('select');
        monitorSelect.className = 'slate-select';
        const primaryOpt = document.createElement('option');
        primaryOpt.value = '';
        primaryOpt.textContent = 'Основной монитор';
        monitorSelect.appendChild(primaryOpt);
        monitorField.append(monitorLbl, monitorSelect);

        const statusEl = document.createElement('div');
        statusEl.className = 'slate-modal-status';

        sec.append(
          secTitle,
          launchToggle.item,
          startMinToggle.item,
          trayToggle.item,
          gameMinToggle.item,
          monitorField,
        );

        const updSec = document.createElement('div');
        updSec.className = 'slate-modal-section';
        if (focusUpdates) updSec.classList.add('is-highlighted');

        const updTitle = document.createElement('div');
        updTitle.className = 'slate-section-label';
        updTitle.textContent = 'Обновления';

        const updTopRow = document.createElement('div');
        updTopRow.className = 'slate-update-row';

        const verBadge = document.createElement('span');
        verBadge.className = 'slate-version-badge';

        const checkUpdBtn = document.createElement('button');
        checkUpdBtn.className = 'slate-btn slate-btn-sm';
        checkUpdBtn.textContent = 'Проверить обновления';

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

        body.append(sec, statusEl, updSec);

        const renderUpdateSection = () => {
          if (!updSec.isConnected) return false;
          verBadge.textContent = `Slate v${currentAppVersion}`;
          checkUpdBtn.disabled = updateState.checking || updateState.installing;
          checkUpdBtn.textContent = updateState.checking ? 'Проверка...' : 'Проверить обновления';

          updStatusEl.textContent = updateState.statusText || '';
          updStatusEl.classList.toggle('is-error', Boolean(updateState.isError));

          if (pendingUpdateInfo?.available && pendingUpdateInfo?.version) {
            updCard.hidden = false;
            updCardHead.textContent = `Доступна версия v${pendingUpdateInfo.version}`;
            const notesText = String(pendingUpdateInfo.notes || '').trim();
            updNotes.hidden = !notesText;
            updNotes.textContent = notesText;

            updProgWrap.hidden = !updateState.installing;
            if (updateState.installing) {
              updProgFill.style.width = `${updateState.percent}%`;
              const totalText = updateState.total ? ` / ${formatBytesMb(updateState.total)}` : '';
              updProgMeta.textContent =
                updateState.stage === 'installing'
                  ? 'Установка обновления...'
                  : `${updateState.percent}% · ${formatBytesMb(updateState.downloaded)}${totalText}`;
            }

            installUpdBtn.disabled = updateState.installing;
            installUpdBtn.textContent = updateState.installing
              ? updateState.stage === 'installing'
                ? 'Установка...'
                : `Загрузка ${updateState.percent}%`
              : `Скачать и установить v${pendingUpdateInfo.version}`;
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
          requestAnimationFrame(() => updSec.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
        }

        const [loadedCfg, monitors] = await Promise.all([
          tauriInvoke('get_app_settings').catch(() => null),
          tauriInvoke('list_monitors').catch(() => []),
        ]);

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
        };

        const syncControls = () => {
          launchToggle.input.checked = currentCfg.launch_at_startup;
          startMinToggle.input.checked = currentCfg.start_minimized;
          startMinToggle.input.disabled = !currentCfg.launch_at_startup;
          startMinToggle.item.classList.toggle('is-disabled', !currentCfg.launch_at_startup);
          trayToggle.input.checked = currentCfg.close_to_tray;
          gameMinToggle.input.checked = currentCfg.minimize_on_game_launch;
          monitorSelect.value = currentCfg.target_monitor || '';
          syncCloseBtnTooltip(currentCfg.close_to_tray);
        };

        if (Array.isArray(monitors)) {
          for (const mon of monitors) {
            const opt = document.createElement('option');
            opt.value = mon.id;
            opt.textContent = `${mon.name} — ${mon.resolution}${mon.is_primary ? ' (основной)' : ''}`;
            monitorSelect.appendChild(opt);
          }
          monitorField.hidden = monitors.length <= 1 && !currentCfg.target_monitor;
        } else {
          monitorField.hidden = true;
        }

        syncControls();

        const persistCfg = async (patch, successMessage) => {
          const prevCfg = { ...currentCfg };
          const nextCfg = { ...currentCfg, ...patch };
          statusEl.textContent = '';
          try {
            const saved = await tauriInvoke('update_app_settings', { settings: nextCfg });
            currentCfg = saved || nextCfg;
            syncControls();
            statusEl.textContent = successMessage;
          } catch (err) {
            currentCfg = prevCfg;
            syncControls();
            statusEl.textContent = `Ошибка: ${err}`;
          }
        };

        launchToggle.input.addEventListener('change', () => {
          const enabled = launchToggle.input.checked;
          persistCfg(
            {
              launch_at_startup: enabled,
              start_minimized: enabled ? currentCfg.start_minimized : false,
            },
            enabled ? 'Автозапуск Slate включён' : 'Автозапуск Slate выключен',
          );
        });

        startMinToggle.input.addEventListener('change', () => {
          const enabled = startMinToggle.input.checked;
          persistCfg(
            { start_minimized: enabled },
            enabled ? 'Запуск в свёрнутом виде включён' : 'Slate будет открываться сразу на экране',
          );
        });

        trayToggle.input.addEventListener('change', () => {
          const enabled = trayToggle.input.checked;
          persistCfg(
            { close_to_tray: enabled },
            enabled
              ? 'Кнопка «×» сворачивает Slate в трей'
              : 'Кнопка «×» полностью закрывает Slate',
          );
        });

        gameMinToggle.input.addEventListener('change', () => {
          const enabled = gameMinToggle.input.checked;
          persistCfg(
            { minimize_on_game_launch: enabled },
            enabled
              ? 'Slate сворачивается в трей при запуске игры'
              : 'Slate остаётся открытым при запуске игры',
          );
        });

        monitorSelect.addEventListener('change', () => {
          const target = monitorSelect.value || null;
          persistCfg(
            { target_monitor: target },
            target ? 'Монитор отображения обновлён' : 'Выбран основной монитор',
          );
        });
      },
    });
  };

  settingsBtn?.addEventListener('click', () => openSettingsModal());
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
    key === 'slate_custom_spaces' ||
    key === 'slate_last_workspace' ||
    key === 'slate_local_ai_port' ||
    key === 'slate_ai_drawer' ||
    key === 'slate_ai_local_history' ||
    key === 'slate_widgets_drawer' ||
    key === 'slate_space_themes' ||
    key === 'slate_custom_games' ||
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

    const customSpaces = loadCustomSpaces();
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const savedAt = `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;

    return {
      version: '1.1.0',
      name: (name || '').trim() || `Сессия ${formatStamp()}`,
      savedAt,
      spacesCount: 3 + customSpaces.length,
      widgetsCount,
      lastSpace: localStorage.getItem(LAST_WORKSPACE_KEY) || 'games',
      storage,
    };
  };

  const applySessionStorage = async (rawOrObj) => {
    const parsed = typeof rawOrObj === 'string' ? JSON.parse(rawOrObj) : rawOrObj;
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('Некорректный формат сессии');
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

    window.location.reload();
  };

  sessionsBtn?.addEventListener('click', () => {
    openSlateModal({
      title: 'Сессии и сохранения',
      maxWidth: '580px',
      render: async (body) => {
        const statusEl = document.createElement('div');
        statusEl.className = 'slate-modal-status';

        // 1. Текущая сессия
        const curSec = document.createElement('div');
        curSec.className = 'slate-modal-section';
        const curLbl = document.createElement('div');
        curLbl.className = 'slate-section-label';
        curLbl.textContent = 'Текущая сессия';

        const curRow = document.createElement('div');
        curRow.className = 'slate-row';
        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.className = 'slate-input';
        nameInput.maxLength = 48;
        nameInput.value = `Сессия ${formatStamp()}`;
        nameInput.placeholder = 'Название сохранения...';

        const saveBtn = document.createElement('button');
        saveBtn.className = 'slate-btn slate-btn-primary';
        saveBtn.textContent = 'Сохранить';

        const exportBtn = document.createElement('button');
        exportBtn.className = 'slate-btn';
        exportBtn.textContent = 'В файл...';

        curRow.append(nameInput, saveBtn, exportBtn);
        curSec.append(curLbl, curRow);

        // 2. Новая чистая сессия
        const resetSec = document.createElement('div');
        resetSec.className = 'slate-modal-section';
        const resetLbl = document.createElement('div');
        resetLbl.className = 'slate-section-label';
        resetLbl.textContent = 'Новая чистая сессия';

        const resetRow = document.createElement('div');
        resetRow.className = 'slate-check-row';
        const backupLabel = document.createElement('label');
        backupLabel.className = 'slate-check-label';
        const backupCheck = document.createElement('input');
        backupCheck.type = 'checkbox';
        backupCheck.checked = true;
        const backupText = document.createElement('span');
        backupText.textContent = 'Сохранить текущую перед сбросом';
        backupLabel.append(backupCheck, backupText);

        const newSessionBtn = document.createElement('button');
        newSessionBtn.className = 'slate-btn slate-btn-danger';
        newSessionBtn.textContent = 'Начать новую сессию';

        resetRow.append(backupLabel, newSessionBtn);
        resetSec.append(resetLbl, resetRow);

        // 3. Сохранённые сессии
        const listSec = document.createElement('div');
        listSec.className = 'slate-modal-section';
        const listLbl = document.createElement('div');
        listLbl.className = 'slate-section-label';
        listLbl.textContent = 'Сохранённые сессии';

        const listBox = document.createElement('div');
        listBox.className = 'slate-sessions-list';

        const importBtn = document.createElement('button');
        importBtn.className = 'slate-btn';
        importBtn.textContent = 'Загрузить из файла (.slate / .json)';

        listSec.append(listLbl, listBox, importBtn);
        body.append(curSec, resetSec, listSec, statusEl);

        const renderSessionsList = async () => {
          listBox.innerHTML = '';
          try {
            const items = await tauriInvoke('list_sessions');
            if (!Array.isArray(items) || items.length === 0) {
              const empty = document.createElement('div');
              empty.className = 'slate-empty-note';
              empty.textContent = 'Пока нет сохранённых сессий';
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
              meta.textContent = `${item.savedAt || '—'} • ${item.spacesCount} простр. • ${item.widgetsCount} видж.`;

              info.append(title, meta);

              const actions = document.createElement('div');
              actions.className = 'slate-session-actions';

              const loadBtn = document.createElement('button');
              loadBtn.className = 'slate-btn slate-btn-sm slate-btn-primary';
              loadBtn.textContent = 'Загрузить';

              const fileBtn = document.createElement('button');
              fileBtn.className = 'slate-btn slate-btn-sm';
              fileBtn.textContent = 'Файл';

              const delBtn = document.createElement('button');
              delBtn.className = 'slate-btn slate-btn-sm slate-btn-danger';
              delBtn.textContent = '✕';
              delBtn.title = 'Удалить сохранение';

              loadBtn.addEventListener('click', async () => {
                try {
                  const raw = await tauriInvoke('load_session_snapshot', { id: item.id });
                  if (raw) await applySessionStorage(raw);
                } catch (err) {
                  statusEl.textContent = `Ошибка загрузки: ${err}`;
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
                  if (savedPath) statusEl.textContent = `Экспортировано: ${savedPath}`;
                } catch (err) {
                  statusEl.textContent = `Ошибка экспорта: ${err}`;
                }
              });

              delBtn.addEventListener('click', async () => {
                try {
                  await tauriInvoke('delete_session_snapshot', { id: item.id });
                  await renderSessionsList();
                } catch (err) {
                  statusEl.textContent = `Ошибка удаления: ${err}`;
                }
              });

              actions.append(loadBtn, fileBtn, delBtn);
              row.append(info, actions);
              listBox.appendChild(row);
            });
          } catch (err) {
            statusEl.textContent = `Не удалось загрузить список: ${err}`;
          }
        };

        saveBtn.addEventListener('click', async () => {
          const title = nameInput.value.trim() || `Сессия ${formatStamp()}`;
          try {
            const payload = collectSessionPayload(title);
            await tauriInvoke('save_session_snapshot', {
              name: title,
              payloadJson: JSON.stringify(payload),
            });
            statusEl.textContent = `Сохранено: «${title}»`;
            await renderSessionsList();
          } catch (err) {
            statusEl.textContent = `Ошибка сохранения: ${err}`;
          }
        });

        exportBtn.addEventListener('click', async () => {
          const title = nameInput.value.trim() || `Сессия ${formatStamp()}`;
          try {
            const payload = collectSessionPayload(title);
            const path = await tauriInvoke('export_session_to_file', {
              defaultName: title,
              payloadJson: JSON.stringify(payload),
            });
            if (path) statusEl.textContent = `Файл сохранён: ${path}`;
          } catch (err) {
            statusEl.textContent = `Ошибка экспорта: ${err}`;
          }
        });

        newSessionBtn.addEventListener('click', async () => {
          try {
            if (backupCheck.checked) {
              const autoName = `Автосохранение ${formatStamp()}`;
              const payload = collectSessionPayload(autoName);
              await tauriInvoke('save_session_snapshot', {
                name: autoName,
                payloadJson: JSON.stringify(payload),
              });
            }
            await applySessionStorage({ storage: {} });
          } catch (err) {
            statusEl.textContent = `Ошибка сброса: ${err}`;
          }
        });

        importBtn.addEventListener('click', async () => {
          try {
            const raw = await tauriInvoke('import_session_from_file');
            if (raw) await applySessionStorage(raw);
          } catch (err) {
            statusEl.textContent = `Ошибка импорта: ${err}`;
          }
        });

        await renderSessionsList();
      },
    });
  });

  // --- Индивидуальные обои и акцентный цвет под каждую вкладку ---------
  themeBtn?.addEventListener('click', () => {
    const targetSpace = activeSpaceId || 'games';
    const dockBtn = dockNav.querySelector(`.dock-btn[data-target="${targetSpace}"]`);
    const spaceLabel =
      dockBtn?.querySelector('.dock-space-name')?.textContent || dockBtn?.textContent || targetSpace;

    openSlateModal({
      title: `Оформление: «${spaceLabel.trim()}»`,
      maxWidth: '540px',
      render: (body) => {
        let theme = getSpaceTheme(targetSpace);

        const persistAndApply = () => {
          setSpaceTheme(targetSpace, theme);
          applySpaceTheme(targetSpace);
        };

        // 1. Карусель акцентного цвета
        const accentSec = document.createElement('div');
        accentSec.className = 'slate-modal-section';
        const accentLbl = document.createElement('div');
        accentLbl.className = 'slate-section-label';
        accentLbl.textContent = 'Акцентный цвет';

        const carouselWrap = document.createElement('div');
        carouselWrap.className = 'theme-carousel-wrap';

        const prevArrow = document.createElement('button');
        prevArrow.type = 'button';
        prevArrow.className = 'slate-btn slate-btn-sm theme-carousel-nav';
        prevArrow.textContent = '‹';

        const track = document.createElement('div');
        track.className = 'theme-accent-track';

        const nextArrow = document.createElement('button');
        nextArrow.type = 'button';
        nextArrow.className = 'slate-btn slate-btn-sm theme-carousel-nav';
        nextArrow.textContent = '›';

        const colorPickerLabel = document.createElement('label');
        colorPickerLabel.className = 'theme-custom-color';
        const colorInput = document.createElement('input');
        colorInput.type = 'color';
        colorInput.value = theme.accent;
        const colorText = document.createElement('span');
        colorText.textContent = 'Свой';
        colorPickerLabel.append(colorInput, colorText);

        const presetBtns = [];
        const syncAccentUi = () => {
          presetBtns.forEach(({ btn, hex }) => {
            btn.classList.toggle('active', hex.toLowerCase() === theme.accent.toLowerCase());
          });
          colorInput.value = theme.accent;
        };

        ACCENT_PRESETS.forEach((p) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'theme-accent-pill';
          const dot = document.createElement('span');
          dot.className = 'theme-accent-dot';
          dot.style.background = p.hex;
          const name = document.createElement('span');
          name.textContent = p.name;
          b.append(dot, name);
          b.addEventListener('click', () => {
            theme.accent = p.hex;
            syncAccentUi();
            persistAndApply();
          });
          presetBtns.push({ btn: b, hex: p.hex });
          track.appendChild(b);
        });

        track.appendChild(colorPickerLabel);
        prevArrow.addEventListener('click', () => track.scrollBy({ left: -160, behavior: 'smooth' }));
        nextArrow.addEventListener('click', () => track.scrollBy({ left: 160, behavior: 'smooth' }));
        colorInput.addEventListener('input', () => {
          theme.accent = colorInput.value;
          syncAccentUi();
          persistAndApply();
        });

        carouselWrap.append(prevArrow, track, nextArrow);
        accentSec.append(accentLbl, carouselWrap);

        // 2. Фон вкладки
        const bgSec = document.createElement('div');
        bgSec.className = 'slate-modal-section';
        const bgLbl = document.createElement('div');
        bgLbl.className = 'slate-section-label';
        bgLbl.textContent = 'Фон вкладки';

        const bgTabs = document.createElement('div');
        bgTabs.className = 'slate-row';
        const modeBtns = new Map();

        const gradGrid = document.createElement('div');
        gradGrid.className = 'theme-gradient-grid';

        const imageRow = document.createElement('div');
        imageRow.className = 'slate-row';
        const pickImgBtn = document.createElement('button');
        pickImgBtn.type = 'button';
        pickImgBtn.className = 'slate-btn slate-btn-primary';
        pickImgBtn.textContent = 'Выбрать картинку...';
        const clearImgBtn = document.createElement('button');
        clearImgBtn.type = 'button';
        clearImgBtn.className = 'slate-btn';
        clearImgBtn.textContent = 'Убрать картинку';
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

        const dimCtrl = makeSlider('Затемнение', 0, 85, theme.dim, '%', (n) => {
          theme.dim = n;
          persistAndApply();
        });
        const blurCtrl = makeSlider('Размытие', 0, 24, theme.blur, 'px', (n) => {
          theme.blur = n;
          persistAndApply();
        });
        slidersBox.append(dimCtrl.row, blurCtrl.row);

        const syncBgUi = () => {
          modeBtns.forEach((b, k) => {
            b.classList.toggle('slate-btn-primary', theme.bgType === k);
          });
          gradGrid.hidden = theme.bgType !== 'gradient';
          imageRow.hidden = theme.bgType !== 'image';
          slidersBox.hidden = theme.bgType === 'default';
        };

        [
          { id: 'default', label: 'По умолчанию' },
          { id: 'gradient', label: 'Градиент' },
          { id: 'image', label: 'Картинка' },
        ].forEach((m) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'slate-btn slate-btn-sm';
          btn.textContent = m.label;
          btn.addEventListener('click', () => {
            theme.bgType = m.id;
            syncBgUi();
            persistAndApply();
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
          cap.textContent = g.name;
          card.appendChild(cap);
          card.addEventListener('click', () => {
            theme.bgType = 'gradient';
            theme.gradientId = g.id;
            syncBgUi();
            syncGradUi();
            persistAndApply();
          });
          gradCards.set(g.id, card);
          gradGrid.appendChild(card);
        });

        const statusEl = document.createElement('div');
        statusEl.className = 'slate-modal-status';

        pickImgBtn.addEventListener('click', async () => {
          statusEl.textContent = '';
          try {
            const dataUrl = await tauriInvoke('pick_space_wallpaper', { spaceId: targetSpace });
            if (!dataUrl) return;
            wallpaperCache.set(targetSpace, dataUrl);
            theme.bgType = 'image';
            theme.hasImage = true;
            syncBgUi();
            persistAndApply();
            statusEl.textContent = 'Обои вкладки обновлены';
          } catch (err) {
            statusEl.textContent = `Ошибка: ${err}`;
          }
        });

        clearImgBtn.addEventListener('click', async () => {
          await tauriInvoke('clear_space_wallpaper', { spaceId: targetSpace }).catch(() => {});
          wallpaperCache.set(targetSpace, '');
          theme.hasImage = false;
          theme.bgType = 'default';
          syncBgUi();
          persistAndApply();
          statusEl.textContent = 'Картинка удалена';
        });

        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'slate-btn slate-btn-danger';
        resetBtn.textContent = 'Сбросить тему вкладки';
        resetBtn.addEventListener('click', async () => {
          await tauriInvoke('clear_space_wallpaper', { spaceId: targetSpace }).catch(() => {});
          wallpaperCache.set(targetSpace, '');
          theme = { accent: '#6366f1', bgType: 'default', gradientId: 'slate', dim: 45, blur: 4, hasImage: false };
          dimCtrl.inp.value = '45';
          dimCtrl.val.textContent = '45%';
          blurCtrl.inp.value = '4';
          blurCtrl.val.textContent = '4px';
          syncAccentUi();
          syncBgUi();
          syncGradUi();
          persistAndApply();
          statusEl.textContent = 'Тема сброшена';
        });

        bgSec.append(bgLbl, bgTabs, gradGrid, imageRow, slidersBox);
        body.append(accentSec, bgSec, resetBtn, statusEl);

        syncAccentUi();
        syncGradUi();
        syncBgUi();
      },
    });
  });

  // --- Глобальный фоновый проверщик дедлайнов (работает и в трее) --------
  const checkAllWorkspaceDeadlines = () => {
    const now = Date.now();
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
        for (const item of w.data.items) {
          if (!item || item.done || item.notifyEnabled === false) continue;
          const targetMs = Date.parse(item.targetIso || '');
          if (!Number.isFinite(targetMs)) continue;
          const msLeft = targetMs - now;
          if (msLeft <= 0) continue;

          const minsLeft = msLeft / 60000;
          const thresholds = Array.isArray(item.thresholds) ? item.thresholds : [];
          const firedSet = new Set(Array.isArray(item.fired) ? item.fired : []);
          const crossed = thresholds.filter((t) => minsLeft <= t && !firedSet.has(t));
          if (crossed.length === 0) continue;

          const smallestCrossed = Math.min(...crossed);
          thresholds.forEach((t) => {
            if (t >= smallestCrossed) firedSet.add(t);
          });
          item.fired = Array.from(firedSet);
          storageDirty = true;

          const urgency = minsLeft <= 720 ? 'critical' : minsLeft < 4320 ? 'warn' : 'calm';
          window.dispatchEvent(
            new CustomEvent('slate:deadlines-fired', {
              detail: { widgetId: w.id, itemId: item.id, fired: item.fired },
            }),
          );
          tauriInvoke('show_deadline_toast', {
            title: item.title,
            subtitle: `Осталось: ${formatDeadlineCountdown(msLeft)}`,
            urgency,
          }).catch(() => {});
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
  };

  setTimeout(checkAllWorkspaceDeadlines, 3500);
  setInterval(checkAllWorkspaceDeadlines, 20000);
  setTimeout(() => runUpdateCheck({ silent: true }), 5000);
  setInterval(() => runUpdateCheck({ silent: true }), UPDATE_CHECK_INTERVAL_MS);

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

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      refreshTopMedia();
      pollTopAudioSessions();
    }
  });
  refreshTopMedia();
  pollTopAudioSessions();
  setInterval(refreshTopMedia, 1500);
  setInterval(pollTopAudioSessions, 700);
});
