import './games.js';
import { initAllWorkspaces, initWorkspaceGrid } from './workspace-grid.js';

const CUSTOM_SPACES_KEY = 'slate_custom_spaces';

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
  const dockNav = document.getElementById('dock-nav');
  const btnAddSpace = document.getElementById('btn-add-space');
  const workspaceArea = document.querySelector('.workspace-area');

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

  // Восстанавливаем пользовательские вкладки, созданные в прошлых сессиях
  loadCustomSpaces().forEach((space) => mountCustomSpace(space));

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
    input.placeholder = 'Название...';
    input.maxLength = 16;
    input.style.cssText =
      'width: 110px; padding: 6px 10px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.25); background: rgba(255,255,255,0.08); color: #fff; font-size: 13px; outline: none;';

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

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshTopMedia();
  });
  refreshTopMedia();
  setInterval(refreshTopMedia, 1500);
});
