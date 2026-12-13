const AUTO_HIDE_MS = 6000;
const POLL_MS = 1000;

document.addEventListener('DOMContentLoaded', () => {
  const capsule = document.getElementById('island-capsule');
  const dotEl = document.getElementById('island-dot');
  const titleEl = document.getElementById('island-title');
  const artistEl = document.getElementById('island-artist');
  const prevBtn = document.getElementById('island-prev');
  const playBtn = document.getElementById('island-play');
  const nextBtn = document.getElementById('island-next');
  const closeBtn = document.getElementById('island-close');
  const muteBtn = document.getElementById('island-mute');
  const volSlider = document.getElementById('island-vol');
  const volPctEl = document.getElementById('island-vol-pct');
  const outputSelect = document.getElementById('island-output');

  let pollTimer = null;
  let hideTimer = null;
  let leaveTimer = null;
  let isVisible = false;
  let isHovered = false;
  let isDraggingVol = false;
  let isSelectFocused = false;
  let inFlight = false;

  const invoke = (cmd, args = {}) => {
    const fn = window.__TAURI__?.core?.invoke;
    return typeof fn === 'function' ? fn(cmd, args) : Promise.resolve(null);
  };

  const clearTimers = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (leaveTimer !== null) {
      clearTimeout(leaveTimer);
      leaveTimer = null;
    }
  };

  const smoothHideIsland = () => {
    if (leaveTimer !== null) return;
    isHovered = false;
    isDraggingVol = false;
    isSelectFocused = false;
    clearTimers();
    capsule.classList.remove('is-visible');
    capsule.classList.add('is-leaving');
    const delay = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 180;
    leaveTimer = setTimeout(() => {
      leaveTimer = null;
      capsule.classList.remove('is-leaving');
      invoke('hide_dynamic_island').catch(() => {});
    }, delay);
  };

  const scheduleAutoHide = () => {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (!isVisible || isHovered || isDraggingVol || isSelectFocused) return;
    hideTimer = setTimeout(smoothHideIsland, AUTO_HIDE_MS);
  };

  const renderMediaState = (state) => {
    if (!state || typeof state !== 'object') return;
    const playing = Boolean(state.isPlaying);
    dotEl.classList.toggle('is-playing', playing);
    playBtn.textContent = playing ? '⏸' : '▶';

    if (state.hasSession && state.title) {
      titleEl.textContent = state.title;
      artistEl.textContent = state.artist || state.outputDevice || 'Windows Media';
    } else {
      titleEl.textContent = 'Ничего не играет';
      artistEl.textContent = state.outputDevice || 'Windows Media';
    }

    const vol = Math.max(0, Math.min(100, Number(state.volume) || 0));
    if (!isDraggingVol) {
      volSlider.value = String(vol);
      volPctEl.textContent = `${vol}%`;
    }
    const muted = Boolean(state.muted);
    muteBtn.textContent = muted || vol === 0 ? '🔇' : '🔊';
  };

  const refreshMedia = async () => {
    if (!isVisible || inFlight) return;
    inFlight = true;
    try {
      const state = await invoke('get_media_state');
      renderMediaState(state);
    } catch {
      // ignore transient error
    } finally {
      inFlight = false;
    }
  };

  const refreshOutputs = async () => {
    try {
      const devices = await invoke('list_audio_outputs');
      if (!Array.isArray(devices)) return;
      outputSelect.replaceChildren();
      if (devices.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'Нет устройств';
        outputSelect.appendChild(opt);
        return;
      }
      for (const dev of devices) {
        const opt = document.createElement('option');
        opt.value = dev.id;
        opt.textContent = dev.name;
        if (dev.isDefault) opt.selected = true;
        outputSelect.appendChild(opt);
      }
    } catch {
      // ignore
    }
  };

  const setIslandVisible = (visible) => {
    isVisible = Boolean(visible);
    if (!isVisible) {
      capsule.classList.remove('is-visible', 'is-leaving');
      isHovered = false;
      isDraggingVol = false;
      isSelectFocused = false;
      clearTimers();
      return;
    }

    clearTimers();
    capsule.classList.remove('is-leaving', 'is-visible');
    void capsule.offsetWidth;
    requestAnimationFrame(() => capsule.classList.add('is-visible'));
    refreshMedia();
    refreshOutputs();
    pollTimer = setInterval(refreshMedia, POLL_MS);
    scheduleAutoHide();
  };

  // Prevent button clicks from grabbing focus away from fullscreen games.
  [prevBtn, playBtn, nextBtn, closeBtn, muteBtn].forEach((btn) => {
    btn.addEventListener('mousedown', (e) => e.preventDefault());
  });

  capsule.addEventListener('mouseenter', () => {
    isHovered = true;
    scheduleAutoHide();
  });

  capsule.addEventListener('mouseleave', () => {
    isHovered = false;
    scheduleAutoHide();
  });

  const sendMediaAction = async (action) => {
    scheduleAutoHide();
    try {
      await invoke('media_control', { action });
      setTimeout(refreshMedia, 140);
    } catch {
      // ignore
    }
  };

  prevBtn.addEventListener('click', () => sendMediaAction('prev'));
  playBtn.addEventListener('click', () => sendMediaAction('play_pause'));
  nextBtn.addEventListener('click', () => sendMediaAction('next'));
  closeBtn.addEventListener('click', smoothHideIsland);

  muteBtn.addEventListener('click', async () => {
    scheduleAutoHide();
    try {
      const muted = await invoke('toggle_system_mute');
      muteBtn.textContent = muted ? '🔇' : '🔊';
      setTimeout(refreshMedia, 100);
    } catch {
      // ignore
    }
  });

  volSlider.addEventListener('pointerdown', () => {
    isDraggingVol = true;
    scheduleAutoHide();
  });

  const endVolDrag = () => {
    if (!isDraggingVol) return;
    isDraggingVol = false;
    scheduleAutoHide();
  };
  window.addEventListener('pointerup', endVolDrag);
  window.addEventListener('pointercancel', endVolDrag);

  volSlider.addEventListener('input', () => {
    const val = Math.max(0, Math.min(100, Number(volSlider.value) || 0));
    volPctEl.textContent = `${val}%`;
    muteBtn.textContent = val === 0 ? '🔇' : '🔊';
    scheduleAutoHide();
    invoke('set_system_volume', { level: val }).catch(() => {});
  });

  outputSelect.addEventListener('focus', () => {
    isSelectFocused = true;
    refreshOutputs();
    scheduleAutoHide();
  });

  outputSelect.addEventListener('blur', () => {
    isSelectFocused = false;
    scheduleAutoHide();
  });

  outputSelect.addEventListener('change', async () => {
    const deviceId = outputSelect.value;
    if (!deviceId) return;
    scheduleAutoHide();
    try {
      await invoke('set_audio_output', { deviceId });
      await refreshMedia();
    } catch {
      // ignore
    }
  });

  const listen = window.__TAURI__?.event?.listen;
  if (typeof listen === 'function') {
    listen('slate:island-visibility', (event) => {
      setIslandVisible(Boolean(event?.payload?.visible));
    });
  }
});
