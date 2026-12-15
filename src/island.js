const AUTO_HIDE_MS = 3500;
const HIDE_ANIM_MS = 240;
const ACCORDION_MS = 280;
const POLL_MS = 850;
const RECENT_AUDIBLE_MS = 15000;
const ISLAND_WIDTH = 452;
const BASE_ISLAND_HEIGHT = 104;

document.addEventListener('DOMContentLoaded', () => {
  const capsule = document.getElementById('island-capsule');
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
  const mixerWrapEl = document.getElementById('island-mixer-wrap');
  const mixerPanelEl = document.getElementById('island-mixer-panel');
  const mixerAutoBtn = document.getElementById('island-mixer-auto');
  const mixerListEl = document.getElementById('island-mixer-list');
  const mixerQuietToggleBtn = document.getElementById('island-mixer-quiet-toggle');
  const devicesWrapEl = document.getElementById('island-devices-wrap');
  const devicesPanelEl = document.getElementById('island-devices-panel');
  const devicesListEl = document.getElementById('island-devices-list');

  let pollTimer = null;
  let hideTimer = null;
  let hidingAnimTimer = null;
  let windowShrinkTimer = null;
  let currentWindowHeight = BASE_ISLAND_HEIGHT;

  let isVisible = false;
  let isHiding = false;
  let isPointerInside = false;
  let isDraggingVol = false;
  let isDraggingMaster = false;
  let draggingMixerProc = null;
  let isMixerOpen = false;
  let isDevicesOpen = false;
  let showAllQuiet = false;
  let inFlight = false;
  let lastTrackSig = null;

  let targetMode = 'auto'; // 'auto' | 'pinned' | 'system'
  let pinnedProcess = null;
  let lastMediaState = null;
  let lastMixerState = null;
  let cachedDevices = [];

  const recentAudibleAt = new Map();
  const islandSilencedApps = new Set();
  const rowCache = new Map();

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

  const isDraggingSlider = () => Boolean(isDraggingVol || isDraggingMaster || draggingMixerProc);

  const shouldPauseAutoHide = () =>
    Boolean(isPointerInside || isDraggingSlider() || isMixerOpen || isDevicesOpen);

  const clearAutoHideTimer = () => {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  };

  const clearTimers = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    clearAutoHideTimer();
    if (hidingAnimTimer !== null) {
      clearTimeout(hidingAnimTimer);
      hidingAnimTimer = null;
    }
    if (windowShrinkTimer !== null) {
      clearTimeout(windowShrinkTimer);
      windowShrinkTimer = null;
    }
  };

  const shortenDeviceLabel = (name) => {
    const clean = String(name || '').trim();
    if (!clean) return 'Динамики';
    const base = clean.split('(')[0].trim() || clean;
    return base.length > 18 ? `${base.slice(0, 18)}…` : base;
  };

  const measureCompactHeight = () => {
    const mainH = mainEl ? mainEl.getBoundingClientRect().height : 0;
    if (mainH > 20) {
      return Math.max(72, Math.ceil(mainH + 26));
    }
    const capH = capsule ? capsule.getBoundingClientRect().height : 0;
    return capH > 20 ? Math.max(72, Math.ceil(capH)) : BASE_ISLAND_HEIGHT;
  };

  const updateAccordionLayout = () => {
    if (windowShrinkTimer !== null) {
      clearTimeout(windowShrinkTimer);
      windowShrinkTimer = null;
    }

    const compactH = measureCompactHeight();
    const activePanel = isMixerOpen ? mixerPanelEl : isDevicesOpen ? devicesPanelEl : null;
    const targetHeight = activePanel
      ? Math.min(460, Math.ceil(compactH + activePanel.scrollHeight + 12))
      : compactH;

    const applyClasses = () => {
      mixerWrapEl?.classList.toggle('is-open', isMixerOpen);
      devicesWrapEl?.classList.toggle('is-open', isDevicesOpen);
      volTargetBtn?.classList.toggle('is-expanded', isMixerOpen);
      deviceBtn?.classList.toggle('is-expanded', isDevicesOpen);
    };

    if (targetHeight >= currentWindowHeight) {
      currentWindowHeight = targetHeight;
      invoke('set_dynamic_island_height', { width: ISLAND_WIDTH, height: targetHeight }).catch(() => {});
      requestAnimationFrame(applyClasses);
    } else {
      applyClasses();
      const delay = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : ACCORDION_MS + 12;
      windowShrinkTimer = setTimeout(() => {
        windowShrinkTimer = null;
        if (isMixerOpen || isDevicesOpen) return;
        const freshCompactH = measureCompactHeight();
        currentWindowHeight = freshCompactH;
        invoke('set_dynamic_island_height', { width: ISLAND_WIDTH, height: freshCompactH }).catch(() => {});
      }, delay);
    }
  };

  const finishHideIsland = () => {
    isHiding = false;
    isVisible = false;
    isPointerInside = false;
    isDraggingVol = false;
    isDraggingMaster = false;
    draggingMixerProc = null;
    isMixerOpen = false;
    isDevicesOpen = false;
    clearTimers();
    mixerWrapEl?.classList.remove('is-open');
    devicesWrapEl?.classList.remove('is-open');
    volTargetBtn?.classList.remove('is-expanded');
    deviceBtn?.classList.remove('is-expanded');
    capsule.classList.remove('island-visible', 'is-visible', 'island-hiding');
    currentWindowHeight = BASE_ISLAND_HEIGHT;
    invoke('hide_dynamic_island').catch(() => {});
  };

  const beginAutoHide = (force = false) => {
    clearAutoHideTimer();
    if (!isVisible) return;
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
    if (!isVisible || isHiding || shouldPauseAutoHide()) {
      return;
    }
    hideTimer = setTimeout(() => {
      hideTimer = null;
      beginAutoHide(false);
    }, AUTO_HIDE_MS);
  };

  const getNonGameSessions = (mixer) => {
    const list = Array.isArray(mixer?.sessions) ? mixer.sessions : [];
    return list.filter((s) => !s.isRegisteredGame);
  };

  const resolveBottomTarget = (media, mixer) => {
    const nonGames = getNonGameSessions(mixer);
    const master = {
      isSystem: true,
      processName: null,
      label: 'Система',
      volume: Math.max(0, Math.min(100, Number(mixer?.masterVolume ?? media?.systemVolume ?? media?.volume) || 0)),
      muted: Boolean(mixer ? mixer.masterMuted : (media?.systemMuted ?? media?.muted)),
    };

    if (targetMode === 'system') return master;

    if (targetMode === 'pinned' && pinnedProcess) {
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

    // Auto mode: prioritize audible non-game app -> non-game active media -> recent audible -> silenced -> system
    const now = Date.now();
    const smtcProc = mixer?.activeMediaProcess || null;
    const picked =
      nonGames.find((s) => s.isAudible) ||
      (smtcProc ? nonGames.find((s) => s.processName === smtcProc) : null) ||
      nonGames.find((s) => now - (recentAudibleAt.get(s.processName) || 0) <= RECENT_AUDIBLE_MS) ||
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

  const updateVolumeTargetUi = (vol, targetLabel, isSystemMode) => {
    const text = `${targetLabel} · ${vol}%`;
    if (volTargetTextEl) {
      volTargetTextEl.textContent = text;
    }
    if (volTargetBtn) {
      volTargetBtn.classList.toggle('is-system', isSystemMode);
      volTargetBtn.classList.toggle('is-expanded', isMixerOpen);
      volTargetBtn.title = isMixerOpen
        ? 'Свернуть микшер приложений'
        : `Громкость ${targetLabel} (клик — микшер приложений)`;
    }
    if (volSlider) {
      volSlider.title = `Громкость (${targetLabel}): ${vol}%`;
    }
  };

  const buildMasterMixerRow = (masterVol, masterMuted) => {
    let entry = rowCache.get('__master__');
    if (!entry) {
      const row = document.createElement('div');
      row.className = 'island-mixer-row is-master';

      const mBtn = document.createElement('button');
      mBtn.type = 'button';
      mBtn.className = 'island-mixer-mute';
      mBtn.title = 'Без звука (система)';

      const pickBtn = document.createElement('button');
      pickBtn.type = 'button';
      pickBtn.className = 'island-mixer-pick';
      pickBtn.title = 'Привязать ползунок острова к системе';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'island-mixer-name';
      nameSpan.textContent = 'Система (общая)';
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
        mBtn.textContent = nextMuted ? '🔇' : '🔊';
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
        mBtn.textContent = val === 0 ? '🔇' : '🔊';
        if (val > 0) curMuted = false;
        clearAutoHideTimer();
        throttled.schedule(val);
      });

      slider.addEventListener('change', () => {
        const val = Math.max(0, Math.min(100, Number(slider.value) || 0));
        finish();
        throttled.flush(val);
        setTimeout(refreshMedia, 60);
      });

      entry = {
        row,
        update(vol, muted, isTarget) {
          curMuted = Boolean(muted);
          row.classList.toggle('is-target', isTarget);
          if (!isDraggingMaster) {
            slider.value = String(vol);
            pctEl.textContent = `${vol}%`;
            mBtn.textContent = muted || vol === 0 ? '🔇' : '🔊';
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

      const pickBtn = document.createElement('button');
      pickBtn.type = 'button';
      pickBtn.className = 'island-mixer-pick';
      pickBtn.title = 'Закрепить в нижней строке острова';

      const dot = document.createElement('span');
      dot.className = 'island-mixer-dot';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'island-mixer-name';
      pickBtn.append(dot, nameSpan);

      const slider = document.createElement('input');
      slider.type = 'range';
      slider.className = 'island-mixer-slider';
      slider.min = '0';
      slider.max = '100';

      const pctEl = document.createElement('span');
      pctEl.className = 'island-mixer-pct';

      row.append(mBtn, pickBtn, slider, pctEl);

      let curSession = session;

      const throttled = createTrailingThrottle((val) => {
        invoke('set_app_session_volume', {
          processName: curSession.processName,
          volume: val,
        }).catch(() => {});
      }, 45);

      mBtn.addEventListener('click', async () => {
        const nextMuted = !curSession.muted;
        curSession.muted = nextMuted;
        if (nextMuted) {
          islandSilencedApps.add(curSession.processName);
        } else if (curSession.volume > 0) {
          islandSilencedApps.delete(curSession.processName);
        }
        mBtn.textContent = nextMuted ? '🔇' : '🔊';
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
        mBtn.textContent = val === 0 ? '🔇' : '🔊';
        clearAutoHideTimer();
        throttled.schedule(val);
      });

      slider.addEventListener('change', () => {
        const val = Math.max(0, Math.min(100, Number(slider.value) || 0));
        finish();
        throttled.flush(val);
        setTimeout(refreshMedia, 60);
      });

      entry = {
        row,
        update(next, isTarget) {
          curSession = next;
          row.classList.toggle('is-target', isTarget);
          row.classList.toggle('is-quiet', !next.isAudible && !next.muted);
          dot.classList.toggle('is-audible', Boolean(next.isAudible));
          nameSpan.textContent = next.displayName;
          if (draggingMixerProc !== next.processName) {
            slider.value = String(next.volume);
            pctEl.textContent = `${next.volume}%`;
            mBtn.textContent = next.muted || next.volume === 0 ? '🔇' : '🔊';
          }
        },
      };
      rowCache.set(session.processName, entry);
    }

    entry.update(session, activeProc === session.processName);
    return entry.row;
  };

  const renderMixerPanel = (activeTarget) => {
    if (!isMixerOpen || !mixerListEl) return;
    mixerAutoBtn?.classList.toggle('is-active', targetMode === 'auto');

    const nonGames = getNonGameSessions(lastMixerState);
    const now = Date.now();
    const smtcProc = lastMixerState?.activeMediaProcess || null;

    const significant = [];
    let quietCount = 0;
    for (const s of nonGames) {
      const wasRecent = now - (recentAudibleAt.get(s.processName) || 0) <= RECENT_AUDIBLE_MS;
      const isSignificant =
        s.isAudible ||
        wasRecent ||
        s.processName === smtcProc ||
        s.muted ||
        islandSilencedApps.has(s.processName) ||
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
          ? 'Скрыть тихие процессы'
          : `Показать все (+${quietCount})`;
      } else {
        mixerQuietToggleBtn.hidden = true;
      }
    }

    const masterVol = Math.max(0, Math.min(100, Number(lastMixerState?.masterVolume ?? lastMediaState?.systemVolume) || 0));
    const masterMuted = Boolean(lastMixerState ? lastMixerState.masterMuted : lastMediaState?.systemMuted);

    const nodes = [buildMasterMixerRow(masterVol, masterMuted)];
    for (const s of significant) {
      nodes.push(buildAppMixerRow(s, activeTarget.isSystem ? null : activeTarget.processName));
    }
    if (significant.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'island-mixer-empty';
      empty.textContent = 'Нет активных программ со звуком';
      nodes.push(empty);
    }

    if (!draggingMixerProc && !isDraggingMaster) {
      mixerListEl.replaceChildren(...nodes);
    }
    if (isMixerOpen) {
      updateAccordionLayout();
    }
  };

  const renderCombined = () => {
    const media = lastMediaState;
    const mixer = lastMixerState;
    if (!media && !mixer) return;

    const now = Date.now();
    const nonGames = getNonGameSessions(mixer);
    const presentSet = new Set(nonGames.map((s) => s.processName));
    for (const s of nonGames) {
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

    if (media) {
      const playing = Boolean(media.isPlaying);
      dotEl.classList.toggle('is-playing', playing);
      playBtn.classList.toggle('is-playing', playing);

      if (media.hasSession && media.title) {
        titleEl.textContent = media.title;
        artistEl.textContent = media.artist || media.outputDevice || 'Windows Media';
      } else {
        titleEl.textContent = 'Ничего не играет';
        artistEl.textContent = media.outputDevice || 'Windows Media';
      }

      if (deviceLabelEl && media.outputDevice && cachedDevices.length === 0) {
        deviceLabelEl.textContent = shortenDeviceLabel(media.outputDevice);
        if (deviceBtn) deviceBtn.title = `Устройство вывода: ${media.outputDevice}`;
      }
    }

    const target = resolveBottomTarget(media, mixer);
    if (!isDraggingVol) {
      volSlider.value = String(target.volume);
      updateVolumeTargetUi(target.volume, target.label, target.isSystem);
    }
    muteBtn.classList.toggle('is-muted', Boolean(target.muted || target.volume === 0));

    renderMixerPanel(target);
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
        ? `Вывод: ${activeDev.name} (клик — выбрать)`
        : 'Выбрать устройство вывода';
    }

    if (!Array.isArray(devices) || devices.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'island-mixer-empty';
      empty.textContent = 'Нет доступных аудиоустройств';
      devicesListEl.replaceChildren(empty);
      return;
    }

    const rows = devices.map((dev) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `island-device-row${dev.isDefault ? ' is-active' : ''}`;
      btn.title = dev.name;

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
      nameSpan.textContent = dev.name;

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

  const refreshMedia = async () => {
    if (!isVisible || inFlight) return;
    inFlight = true;
    try {
      const [media, mixer] = await Promise.all([
        invoke('get_media_state'),
        invoke('get_audio_sessions'),
      ]);
      if (media) {
        const nextSig = media.hasSession && media.title ? `${media.title}::${media.artist || ''}` : '';
        if (lastTrackSig !== null && nextSig && nextSig !== lastTrackSig) {
          armAutoHideTimer();
        }
        lastTrackSig = nextSig;
        lastMediaState = media;
      }
      if (mixer) lastMixerState = mixer;
      renderCombined();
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
      cachedDevices = devices;
      renderDevicesPanel(devices);
    } catch {
      // ignore
    }
  };

  const setIslandVisible = (visible) => {
    const nextVis = Boolean(visible);
    if (!nextVis) {
      clearTimers();
      isVisible = false;
      isHiding = false;
      isPointerInside = false;
      isDraggingVol = false;
      isDraggingMaster = false;
      draggingMixerProc = null;
      isMixerOpen = false;
      isDevicesOpen = false;
      lastTrackSig = null;
      mixerWrapEl?.classList.remove('is-open');
      devicesWrapEl?.classList.remove('is-open');
      volTargetBtn?.classList.remove('is-expanded');
      deviceBtn?.classList.remove('is-expanded');
      capsule.classList.remove('island-visible', 'is-visible', 'island-hiding');
      currentWindowHeight = BASE_ISLAND_HEIGHT;
      return;
    }

    clearTimers();
    isVisible = true;
    isHiding = false;
    isPointerInside = false;
    isDraggingVol = false;
    isDraggingMaster = false;
    draggingMixerProc = null;
    isMixerOpen = false;
    isDevicesOpen = false;
    lastTrackSig = null;

    mixerWrapEl?.classList.remove('is-open');
    devicesWrapEl?.classList.remove('is-open');
    volTargetBtn?.classList.remove('is-expanded');
    deviceBtn?.classList.remove('is-expanded');
    capsule.classList.remove('island-hiding');

    const compactH = measureCompactHeight();
    currentWindowHeight = compactH;
    invoke('set_dynamic_island_height', { width: ISLAND_WIDTH, height: compactH }).catch(() => {});

    requestAnimationFrame(() => {
      if (isVisible && !isHiding) {
        capsule.classList.add('island-visible');
        if (!isMixerOpen && !isDevicesOpen) {
          const syncedH = measureCompactHeight();
          if (syncedH !== currentWindowHeight) {
            currentWindowHeight = syncedH;
            invoke('set_dynamic_island_height', { width: ISLAND_WIDTH, height: syncedH }).catch(() => {});
          }
        }
      }
    });

    refreshMedia();
    refreshOutputs();
    pollTimer = setInterval(refreshMedia, POLL_MS);
    armAutoHideTimer();
  };

  const onPointerEnterCapsule = () => {
    isPointerInside = true;
    clearAutoHideTimer();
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
      await invoke('media_control', { action });
      setTimeout(refreshMedia, 140);
    } catch {
      // ignore
    }
  };

  prevBtn.addEventListener('click', () => sendMediaAction('prev'));
  playBtn.addEventListener('click', () => sendMediaAction('play_pause'));
  nextBtn.addEventListener('click', () => sendMediaAction('next'));
  closeBtn.addEventListener('click', () => beginAutoHide(true));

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
      setTimeout(refreshMedia, 80);
    } catch {
      // ignore
    }
  });

  volTargetBtn?.addEventListener('click', () => {
    if (isMixerOpen) {
      isMixerOpen = false;
      draggingMixerProc = null;
      isDraggingMaster = false;
      updateAccordionLayout();
      armAutoHideTimer();
    } else {
      isDevicesOpen = false;
      isMixerOpen = true;
      clearAutoHideTimer();
      renderCombined();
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
      isDevicesOpen = true;
      clearAutoHideTimer();
      updateAccordionLayout();
      await refreshOutputs();
      if (isDevicesOpen) updateAccordionLayout();
    }
  });

  mixerAutoBtn?.addEventListener('click', () => {
    targetMode = 'auto';
    pinnedProcess = null;
    renderCombined();
  });

  mixerQuietToggleBtn?.addEventListener('click', () => {
    showAllQuiet = !showAllQuiet;
    renderCombined();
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
    setTimeout(refreshMedia, 60);
  });

  const listen = window.__TAURI__?.event?.listen;
  if (typeof listen === 'function') {
    listen('slate:island-visibility', (event) => {
      setIslandVisible(Boolean(event?.payload?.visible));
    });
  }

  invoke('get_dynamic_island_visible')
    .then((visible) => {
      if (visible && !isVisible) {
        setIslandVisible(true);
      }
    })
    .catch(() => {});
});
