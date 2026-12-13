import './games.js';
import { initAiDrawer } from './ai-drawer.js';
import { initWidgetsDrawer } from './widgets-drawer.js';
import {
  initAllWorkspaces,
  initWorkspaceGrid,
  triggerSpaceRoutine,
  openSpaceRoutineSettings,
} from './workspace-grid.js';

const CUSTOM_SPACES_KEY = 'slate_custom_spaces';
const LAST_WORKSPACE_KEY = 'slate_last_workspace';
const SETTINGS_KEY = 'slate_settings';

document.addEventListener('DOMContentLoaded', () => {
  const clockEl = document.getElementById('system-clock');
  const prevBtn = document.getElementById('btn-prev');
  const playBtn = document.getElementById('btn-play');
  const nextBtn = document.getElementById('btn-next');
  const coverEl = document.getElementById('track-cover');
  const trackTitleEl = document.getElementById('track-title');
  const trackArtistEl = document.getElementById('track-artist');
  const muteBtn = document.getElementById('btn-mute');
  const topVolSlider = document.getElementById('top-volume');
  const audioDevBtn = document.getElementById('btn-audio-device');
  const islandBtn = document.getElementById('btn-island');
  const sessionsBtn = document.getElementById('btn-sessions');
  const settingsBtn = document.getElementById('btn-settings');
  const widgetsDrawerBtn = document.getElementById('btn-widgets-drawer');
  const routineGroupEl = document.getElementById('topbar-routine-group');
  const topRoutineRunBtn = document.getElementById('btn-topbar-routine-run');
  const topRoutineCfgBtn = document.getElementById('btn-topbar-routine-config');
  const appShell = document.querySelector('.app-shell');
  const dockNav = document.getElementById('dock-nav');
  const btnAddSpace = document.getElementById('btn-add-space');
  const workspaceArea = document.querySelector('.workspace-area');

  let activeSpaceId = 'games';

  const syncTopbarForSpace = (spaceId) => {
    const isGames = !spaceId || spaceId === 'games';
    if (routineGroupEl) routineGroupEl.hidden = isGames;
    if (widgetsDrawerBtn) widgetsDrawerBtn.hidden = isGames;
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

  const switchWorkspace = (spaceId) => {
    document.querySelectorAll('.dock-btn').forEach((btn) => btn.classList.remove('active'));
    document.querySelectorAll('.workspace-view').forEach((view) => view.classList.remove('active'));

    const targetBtn = dockNav.querySelector(`.dock-btn[data-target="${spaceId}"]`);
    if (targetBtn) targetBtn.classList.add('active');

    const targetView = workspaceArea.querySelector(`.workspace-view[data-space="${spaceId}"]`);
    if (targetView) targetView.classList.add('active');

    if (targetBtn && targetView) {
      activeSpaceId = spaceId;
      localStorage.setItem(LAST_WORKSPACE_KEY, spaceId);
      syncTopbarForSpace(spaceId);
    }

    window.dispatchEvent(new CustomEvent('slate:workspace-changed', { detail: { spaceId } }));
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
      };

      ['click', 'dblclick', 'mousedown', 'pointerdown'].forEach((evtName) => {
        input.addEventListener(evtName, (ev) => ev.stopPropagation());
      });

      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'F11' || ev.code === 'F11') return;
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
      } catch (error) {
        console.warn('Slate: не удалось удалить сохранённые виджеты вкладки', error);
      }

      newBtn.remove();
      newSection.remove();

      window.dispatchEvent(new CustomEvent('slate:workspace-removed', { detail: { spaceId: space.id } }));

      if (wasActive) switchWorkspace('games');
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
    switchWorkspace(lastSpace);
  } else {
    syncTopbarForSpace(activeSpaceId);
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

  // F11 — переключение полноэкранного режима (Tauri).
  // Capture phase + stopPropagation ensures Slate handles F11 even when focus
  // is inside an embedded webview/child window, and never leaks to the AI site.
  window.addEventListener('keydown', async (e) => {
    if (e.code === 'F11' || e.key === 'F11') {
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      try {
        await window.__TAURI__?.core?.invoke('toggle_fullscreen');
      } catch (error) {
        console.error('Slate: F11 fullscreen failed', error);
      }
    }
  }, true);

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
  const tauriInvoke = (cmd, args = {}) => {
    const fn = window.__TAURI__?.core?.invoke;
    return typeof fn === 'function' ? fn(cmd, args) : Promise.resolve(null);
  };

  let isDraggingTopVol = false;
  let mediaPollInFlight = false;

  const shortenDeviceName = (name) => {
    const clean = String(name || '').trim();
    if (!clean) return '🎧';
    const base = clean.split('(')[0].trim() || clean;
    return `🎧 ${base.length > 12 ? base.slice(0, 12) + '…' : base}`;
  };

  const applyMediaState = (state) => {
    if (!state || typeof state !== 'object') return;
    const playing = Boolean(state.isPlaying);
    playBtn.textContent = playing ? '⏸' : '▶';
    coverEl?.classList.toggle('is-playing', playing);

    if (state.hasSession && state.title) {
      trackTitleEl.textContent = state.title;
      trackArtistEl.textContent = state.artist || state.outputDevice || 'Windows Media';
    } else {
      trackTitleEl.textContent = 'Нет активного трека';
      trackArtistEl.textContent = state.outputDevice || 'Windows Media';
    }

    const vol = Math.max(0, Math.min(100, Number(state.volume) || 0));
    if (topVolSlider && !isDraggingTopVol) {
      topVolSlider.value = String(vol);
      topVolSlider.title = `Системная громкость: ${vol}%`;
    }
    if (muteBtn) {
      muteBtn.textContent = state.muted || vol === 0 ? '🔇' : '🔊';
    }
    if (audioDevBtn) {
      audioDevBtn.textContent = shortenDeviceName(state.outputDevice);
      audioDevBtn.title = state.outputDevice
        ? `Вывод: ${state.outputDevice} (клик — переключить)`
        : 'Переключить устройство вывода';
    }
  };

  const refreshTopMedia = async () => {
    if (document.visibilityState !== 'visible' || mediaPollInFlight) return;
    mediaPollInFlight = true;
    try {
      const state = await tauriInvoke('get_media_state');
      applyMediaState(state);
    } catch {
      // ignore transient error
    } finally {
      mediaPollInFlight = false;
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

  muteBtn?.addEventListener('click', async () => {
    try {
      const muted = await tauriInvoke('toggle_system_mute');
      muteBtn.textContent = muted ? '🔇' : '🔊';
      setTimeout(refreshTopMedia, 100);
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
    topVolSlider.title = `Системная громкость: ${val}%`;
    if (muteBtn) muteBtn.textContent = val === 0 ? '🔇' : '🔊';
    tauriInvoke('set_system_volume', { level: val }).catch(() => {});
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

  window.__TAURI__?.event?.listen?.('slate:main-restored', () => {
    window.dispatchEvent(new CustomEvent('slate:layout-changed'));
    setTimeout(() => {
      window.dispatchEvent(new CustomEvent('slate:layout-changed'));
    }, 120);
  });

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

    const minimizeToTray =
      typeof settings.minimizeToTray === 'boolean' ? settings.minimizeToTray : true;
    if (settings.minimizeToTray === undefined) {
      saveSlateSettings({ minimizeToTray: true });
    }
    await tauriInvoke('set_minimize_to_tray', { enabled: minimizeToTray }).catch(() => {});
  })();

  let activeModalClose = null;

  const openSlateModal = ({ title, maxWidth = '560px', render }) => {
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
        window.dispatchEvent(new CustomEvent('slate:modal-open', { detail: { open: false } }));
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
    window.dispatchEvent(new CustomEvent('slate:modal-open', { detail: { open: true } }));

    render(body, closeModal);
  };

  // --- Модальное окно «Настройки» ----------------------------------------
  settingsBtn?.addEventListener('click', () => {
    openSlateModal({
      title: 'Настройки Slate',
      maxWidth: '470px',
      render: async (body) => {
        const sec = document.createElement('div');
        sec.className = 'slate-modal-section';

        const secTitle = document.createElement('div');
        secTitle.className = 'slate-section-label';
        secTitle.textContent = 'Система';

        const autoRow = document.createElement('div');
        autoRow.className = 'slate-check-row';
        const autoLabel = document.createElement('label');
        autoLabel.className = 'slate-check-label';
        const autoCheck = document.createElement('input');
        autoCheck.type = 'checkbox';
        const autoText = document.createElement('span');
        autoText.textContent = 'Запускать Slate вместе с Windows';
        autoLabel.append(autoCheck, autoText);
        autoRow.appendChild(autoLabel);

        const greetRow = document.createElement('div');
        greetRow.className = 'slate-check-row';
        const greetLabel = document.createElement('label');
        greetLabel.className = 'slate-check-label';
        const greetCheck = document.createElement('input');
        greetCheck.type = 'checkbox';
        const greetText = document.createElement('span');
        greetText.textContent = 'Показывать приветствие при запуске Windows';
        greetLabel.append(greetCheck, greetText);

        const testToastBtn = document.createElement('button');
        testToastBtn.className = 'slate-btn slate-btn-sm';
        testToastBtn.textContent = 'Тест';
        testToastBtn.title = 'Показать окно приветствия сейчас';

        greetRow.append(greetLabel, testToastBtn);

        const trayRow = document.createElement('div');
        trayRow.className = 'slate-check-row';
        const trayLabel = document.createElement('label');
        trayLabel.className = 'slate-check-label';
        const trayCheck = document.createElement('input');
        trayCheck.type = 'checkbox';
        const trayText = document.createElement('span');
        trayText.textContent = 'Сворачивать в системный трей при закрытии';
        trayLabel.append(trayCheck, trayText);
        trayRow.appendChild(trayLabel);

        const statusEl = document.createElement('div');
        statusEl.className = 'slate-modal-status';

        sec.append(secTitle, autoRow, greetRow, trayRow);
        body.append(sec, statusEl);

        const [autoEnabled, greetEnabled, trayEnabled] = await Promise.all([
          tauriInvoke('get_autostart_enabled').catch(() => false),
          tauriInvoke('get_startup_greeting_enabled').catch(() => true),
          tauriInvoke('get_minimize_to_tray').catch(() => true),
        ]);
        autoCheck.checked = Boolean(autoEnabled);
        greetCheck.checked = Boolean(greetEnabled);
        trayCheck.checked = Boolean(trayEnabled);

        trayCheck.addEventListener('change', async () => {
          statusEl.textContent = '';
          try {
            const next = await tauriInvoke('set_minimize_to_tray', { enabled: trayCheck.checked });
            trayCheck.checked = Boolean(next);
            saveSlateSettings({ minimizeToTray: Boolean(next) });
            statusEl.textContent = next
              ? 'Закрытие сворачивает Slate в трей'
              : 'Закрытие полностью завершает Slate';
          } catch (err) {
            trayCheck.checked = !trayCheck.checked;
            statusEl.textContent = `Ошибка: ${err}`;
          }
        });

        autoCheck.addEventListener('change', async () => {
          statusEl.textContent = '';
          try {
            const next = await tauriInvoke('set_autostart_enabled', { enabled: autoCheck.checked });
            autoCheck.checked = Boolean(next);
            statusEl.textContent = next
              ? 'Автозапуск с Windows включён'
              : 'Автозапуск с Windows отключён';
          } catch (err) {
            autoCheck.checked = !autoCheck.checked;
            statusEl.textContent = `Ошибка: ${err}`;
          }
        });

        greetCheck.addEventListener('change', async () => {
          statusEl.textContent = '';
          try {
            await tauriInvoke('set_startup_greeting_enabled', { enabled: greetCheck.checked });
            saveSlateSettings({ startupGreeting: greetCheck.checked });
            statusEl.textContent = greetCheck.checked
              ? 'Приветствие при автозапуске включено'
              : 'Приветствие при автозапуске отключено';
          } catch (err) {
            greetCheck.checked = !greetCheck.checked;
            statusEl.textContent = `Ошибка: ${err}`;
          }
        });

        testToastBtn.addEventListener('click', () => {
          tauriInvoke('show_startup_toast').catch((err) => {
            statusEl.textContent = `Ошибка показа: ${err}`;
          });
        });
      },
    });
  });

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

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshTopMedia();
  });
  refreshTopMedia();
  setInterval(refreshTopMedia, 1500);
});
