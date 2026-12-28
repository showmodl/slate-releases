export const ISLAND_SOUNDS_KEY = 'slate_island_sounds';

export const BUILTIN_ISLAND_SOUNDS = [
  { id: 'none', labelKey: 'islandSounds.soundNone' },
  { id: 'drop', labelKey: 'islandSounds.soundDrop' },
  { id: 'crystal', labelKey: 'islandSounds.soundCrystal' },
  { id: 'pulse', labelKey: 'islandSounds.soundPulse' },
  { id: 'bell', labelKey: 'islandSounds.soundBell' },
  { id: 'focus', labelKey: 'islandSounds.soundFocus' },
  { id: 'tick', labelKey: 'islandSounds.soundTick' },
];

export const ISLAND_SOUND_CATEGORIES = ['pomodoro', 'reminders', 'drop', 'system', 'mic'];

const BUILTIN_IDS = new Set(BUILTIN_ISLAND_SOUNDS.map((s) => s.id));
const DEBOUNCE_MS = 250;

export const DEFAULT_ISLAND_SOUNDS_CONFIG = {
  enabled: true,
  volume: 0.65,
  defaultSound: 'drop',
  categories: {
    pomodoro: 'inherit',
    reminders: 'inherit',
    drop: 'inherit',
    system: 'inherit',
    mic: 'inherit',
  },
};

let audioCtx = null;
let activeSynthStop = null;
let activeCustomAudio = null;
let lastPlayedAt = 0;
const customDataUrlCache = new Map();

function invokeTauri(cmd, args) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (typeof invoke !== 'function') return Promise.resolve(null);
  return invoke(cmd, args);
}

function isValidSoundId(raw, allowInherit = false) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (allowInherit && trimmed === 'inherit') return true;
  if (BUILTIN_IDS.has(trimmed)) return true;
  if (trimmed.startsWith('custom:')) {
    const fname = trimmed.slice(7);
    return Boolean(fname && !fname.includes('/') && !fname.includes('\\') && !fname.includes('..'));
  }
  return false;
}

export function normalizeIslandSoundsConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const enabled = typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_ISLAND_SOUNDS_CONFIG.enabled;
  const rawVol = Number(src.volume);
  const volume = Number.isFinite(rawVol)
    ? Math.max(0, Math.min(1, rawVol))
    : DEFAULT_ISLAND_SOUNDS_CONFIG.volume;
  const defaultSound = isValidSoundId(src.defaultSound, false)
    ? src.defaultSound.trim()
    : DEFAULT_ISLAND_SOUNDS_CONFIG.defaultSound;

  const srcCats = src.categories && typeof src.categories === 'object' ? src.categories : {};
  const categories = {};
  for (const cat of ISLAND_SOUND_CATEGORIES) {
    categories[cat] = isValidSoundId(srcCats[cat], true) ? srcCats[cat].trim() : 'inherit';
  }
  return { enabled, volume, defaultSound, categories };
}

export function getIslandSoundsConfig() {
  try {
    const raw = window.localStorage.getItem(ISLAND_SOUNDS_KEY);
    if (!raw) return normalizeIslandSoundsConfig(null);
    return normalizeIslandSoundsConfig(JSON.parse(raw));
  } catch {
    return normalizeIslandSoundsConfig(null);
  }
}

export function saveIslandSoundsConfig(next, { deletedFilename = null } = {}) {
  const normalized = normalizeIslandSoundsConfig(next);
  try {
    window.localStorage.setItem(ISLAND_SOUNDS_KEY, JSON.stringify(normalized));
    window.__slateFlushStorage?.();
  } catch {
    // ignore storage errors
  }
  if (deletedFilename) {
    customDataUrlCache.delete(deletedFilename);
  }
  window.__TAURI__?.event
    ?.emit?.('slate://island-sounds-changed', { deletedFilename: deletedFilename || null })
    ?.catch?.(() => {});
  return normalized;
}

export function invalidateCustomSoundCache(filename = null) {
  if (filename) customDataUrlCache.delete(filename);
  else customDataUrlCache.clear();
}

export function resolveSoundForCategory(category, cfg = getIslandSoundsConfig()) {
  const catVal = cfg?.categories?.[category];
  if (catVal && catVal !== 'inherit' && isValidSoundId(catVal, false)) {
    return catVal;
  }
  return isValidSoundId(cfg?.defaultSound, false) ? cfg.defaultSound : 'drop';
}

export function classifyIslandToastCategory(payload, isSystemNotification = false) {
  if (isSystemNotification) return 'system';
  const kind = String(payload?.kind || '').toLowerCase();
  const id = String(payload?.id || '').toLowerCase();
  if (
    kind.startsWith('pomodoro') ||
    kind === 'power_warning' ||
    kind === 'power_info' ||
    kind === 'keep_awake_done'
  ) {
    return 'pomodoro';
  }
  if (
    kind === 'deadline_reminder' ||
    kind === 'deadline_expired' ||
    kind === 'deadline' ||
    id.startsWith('habit-rem-') ||
    id.startsWith('schedule-') ||
    id.startsWith('deadline-')
  ) {
    return 'reminders';
  }
  if (
    kind === 'drop_received' ||
    id.startsWith('drop-') ||
    id.startsWith('media-tools-')
  ) {
    return 'drop';
  }
  if (
    kind === 'mic_muted' ||
    kind === 'mic_unmuted' ||
    id === 'mic-status'
  ) {
    return 'mic';
  }
  return 'system';
}

function getAudioContext() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx || audioCtx.state === 'closed') {
    audioCtx = new Ctx();
  }
  return audioCtx;
}

function stopActivePlayback() {
  if (typeof activeSynthStop === 'function') {
    try {
      activeSynthStop();
    } catch {
      // ignore stop errors
    }
    activeSynthStop = null;
  }
  if (activeCustomAudio) {
    try {
      activeCustomAudio.pause();
      activeCustomAudio.currentTime = 0;
    } catch {
      // ignore stop errors
    }
    activeCustomAudio = null;
  }
}

function scheduleTone(ctx, dest, { freq, endFreq, type = 'sine', startOffset = 0, attack = 0.012, duration = 0.22, gain = 0.22 }) {
  const osc = ctx.createOscillator();
  const env = ctx.createGain();
  osc.type = type;

  const t0 = ctx.currentTime + startOffset;
  osc.frequency.setValueAtTime(Math.max(40, freq), t0);
  if (endFreq && endFreq !== freq) {
    osc.frequency.exponentialRampToValueAtTime(Math.max(40, endFreq), t0 + duration);
  }

  env.gain.setValueAtTime(0.0001, t0);
  env.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t0 + attack);
  env.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);

  osc.connect(env);
  env.connect(dest);
  osc.start(t0);
  osc.stop(t0 + duration + 0.03);
  return osc;
}

async function playBuiltinTone(soundId, volume, { force = false } = {}) {
  const ctx = getAudioContext();
  if (!ctx) return;
  if (ctx.state === 'suspended') {
    await ctx.resume().catch(() => {});
  }
  if (ctx.state !== 'running') return;

  if (force) stopActivePlayback();

  const master = ctx.createGain();
  const safeVol = Math.max(0, Math.min(1, Number(volume) || 0));
  master.gain.setValueAtTime(safeVol * 0.55, ctx.currentTime);
  master.connect(ctx.destination);

  const oscs = [];
  if (soundId === 'crystal') {
    oscs.push(
      scheduleTone(ctx, master, { freq: 1046.5, type: 'sine', startOffset: 0.0, attack: 0.01, duration: 0.3, gain: 0.24 }),
      scheduleTone(ctx, master, { freq: 1318.5, type: 'sine', startOffset: 0.045, attack: 0.01, duration: 0.3, gain: 0.2 }),
      scheduleTone(ctx, master, { freq: 1568.0, type: 'sine', startOffset: 0.09, attack: 0.012, duration: 0.34, gain: 0.16 }),
    );
  } else if (soundId === 'pulse') {
    oscs.push(
      scheduleTone(ctx, master, { freq: 392.0, endFreq: 622.25, type: 'sine', startOffset: 0.0, attack: 0.008, duration: 0.14, gain: 0.32 }),
    );
  } else if (soundId === 'bell') {
    oscs.push(
      scheduleTone(ctx, master, { freq: 880.0, type: 'sine', startOffset: 0.0, attack: 0.008, duration: 0.42, gain: 0.26 }),
      scheduleTone(ctx, master, { freq: 1760.0, type: 'sine', startOffset: 0.0, attack: 0.008, duration: 0.28, gain: 0.11 }),
      scheduleTone(ctx, master, { freq: 2637.0, type: 'sine', startOffset: 0.0, attack: 0.008, duration: 0.16, gain: 0.05 }),
    );
  } else if (soundId === 'focus') {
    oscs.push(
      scheduleTone(ctx, master, { freq: 293.66, type: 'sine', startOffset: 0.0, attack: 0.032, duration: 0.52, gain: 0.24 }),
      scheduleTone(ctx, master, { freq: 440.0, type: 'sine', startOffset: 0.02, attack: 0.032, duration: 0.5, gain: 0.18 }),
      scheduleTone(ctx, master, { freq: 554.37, type: 'sine', startOffset: 0.045, attack: 0.032, duration: 0.46, gain: 0.12 }),
    );
  } else if (soundId === 'tick') {
    oscs.push(
      scheduleTone(ctx, master, { freq: 1200.0, endFreq: 520.0, type: 'triangle', startOffset: 0.0, attack: 0.004, duration: 0.048, gain: 0.22 }),
    );
  } else {
    // 'drop' default: soft warm double sine tone
    oscs.push(
      scheduleTone(ctx, master, { freq: 587.33, type: 'sine', startOffset: 0.0, attack: 0.012, duration: 0.16, gain: 0.26 }),
      scheduleTone(ctx, master, { freq: 880.0, type: 'sine', startOffset: 0.085, attack: 0.012, duration: 0.2, gain: 0.22 }),
    );
  }

  activeSynthStop = () => {
    const now = ctx.currentTime;
    master.gain.cancelScheduledValues(now);
    master.gain.setTargetAtTime(0.0001, now, 0.012);
    for (const o of oscs) {
      try {
        o.stop(now + 0.05);
      } catch {
        // already stopped
      }
    }
  };
}

async function playCustomSound(filename, volume, { force = false } = {}) {
  try {
    let dataUrl = customDataUrlCache.get(filename);
    if (!dataUrl) {
      dataUrl = await invokeTauri('sounds_read_data_url', { filename });
      if (!dataUrl || typeof dataUrl !== 'string') {
        throw new Error('empty');
      }
      customDataUrlCache.set(filename, dataUrl);
    }
    if (force) stopActivePlayback();
    const audio = new Audio(dataUrl);
    audio.volume = Math.max(0, Math.min(1, Number(volume) || 0));
    activeCustomAudio = audio;
    audio.addEventListener(
      'ended',
      () => {
        if (activeCustomAudio === audio) activeCustomAudio = null;
      },
      { once: true },
    );
    await audio.play();
  } catch {
    customDataUrlCache.delete(filename);
    await playBuiltinTone('drop', volume, { force });
  }
}

export async function playIslandSound(category = 'system', { previewSoundId, force = false } = {}) {
  try {
    const cfg = getIslandSoundsConfig();
    if (!force) {
      if (!cfg.enabled || cfg.volume <= 0) return;
      const now = Date.now();
      if (now - lastPlayedAt < DEBOUNCE_MS) return;
    }
    if (cfg.volume <= 0) return;

    const target = previewSoundId && isValidSoundId(previewSoundId, false)
      ? previewSoundId
      : resolveSoundForCategory(category, cfg);
    if (!target || target === 'none') return;

    if (!force) {
      lastPlayedAt = Date.now();
    } else {
      stopActivePlayback();
    }

    if (target.startsWith('custom:')) {
      await playCustomSound(target.slice(7), cfg.volume, { force });
    } else {
      await playBuiltinTone(target, cfg.volume, { force });
    }
  } catch {
    // ignore rare autoplay rejections
  }
}
