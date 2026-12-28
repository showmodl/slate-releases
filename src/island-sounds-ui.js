import { t } from './i18n.js';
import {
  BUILTIN_ISLAND_SOUNDS,
  ISLAND_SOUND_CATEGORIES,
  getIslandSoundsConfig,
  saveIslandSoundsConfig,
  resolveSoundForCategory,
  playIslandSound,
} from './island-sounds.js';

const CATEGORY_LABEL_KEYS = {
  pomodoro: 'islandSounds.catPomodoro',
  reminders: 'islandSounds.catReminders',
  drop: 'islandSounds.catDrop',
  system: 'islandSounds.catSystem',
  mic: 'islandSounds.catMic',
};

function makeSvg(paths, size = 14) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of paths) {
    const node = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.appendChild(node);
  }
  return svg;
}

const makePlaySvg = (size = 12) =>
  makeSvg([['polygon', { points: '7 5 19 12 7 19 7 5', fill: 'currentColor', stroke: 'none' }]], size);

const makeUploadSvg = (size = 13) =>
  makeSvg([
    ['path', { d: 'M12 15V4' }],
    ['path', { d: 'm7 9 5-5 5 5' }],
    ['path', { d: 'M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2' }],
  ], size);

const makeCloseSvg = (size = 12) =>
  makeSvg([
    ['line', { x1: '18', y1: '6', x2: '6', y2: '18' }],
    ['line', { x1: '6', y1: '6', x2: '18', y2: '18' }],
  ], size);

const makeSpeakerSvg = (muted, size = 14) =>
  muted
    ? makeSvg([
        ['polygon', { points: '11 5 6 9 2 9 2 15 6 15 11 19 11 5' }],
        ['line', { x1: '22', y1: '9', x2: '16', y2: '15' }],
        ['line', { x1: '16', y1: '9', x2: '22', y2: '15' }],
      ], size)
    : makeSvg([
        ['polygon', { points: '11 5 6 9 2 9 2 15 6 15 11 19 11 5' }],
        ['path', { d: 'M15.5 8.5a5 5 0 0 1 0 7' }],
        ['path', { d: 'M18.8 5.5a9.5 9.5 0 0 1 0 13' }],
      ], size);

const makeChevronSvg = (size = 13) =>
  makeSvg([['polyline', { points: '6 9 12 15 18 9' }]], size);

function invokeTauri(cmd, args) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (typeof invoke !== 'function') return Promise.resolve(null);
  return invoke(cmd, args);
}

function formatKb(bytes) {
  const kb = Math.max(1, Math.round((Number(bytes) || 0) / 1024));
  return kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} KB`;
}

export function mountIslandSoundsSettings(container, { onStatus } = {}) {
  if (!container) return { refreshTexts: () => {}, cleanup: () => {} };

  let disposed = false;
  let cfg = getIslandSoundsConfig();
  let customSounds = [];
  let volSaveTimer = null;

  const card = document.createElement('div');
  card.className = 'island-sounds-card settings-card';

  // Header row: title + enable switch
  const headRow = document.createElement('div');
  headRow.className = 'island-sounds-head settings-row';
  headRow.dataset.settingsItem = '1';
  const titleEl = document.createElement('div');
  titleEl.className = 'slate-setting-title';

  const switchLabel = document.createElement('label');
  switchLabel.className = 'slate-switch';
  const enableInput = document.createElement('input');
  enableInput.type = 'checkbox';
  enableInput.checked = cfg.enabled;
  const switchTrack = document.createElement('span');
  switchTrack.className = 'slate-switch-track';
  switchLabel.append(enableInput, switchTrack);
  headRow.append(titleEl, switchLabel);

  // Body container dimmed when sounds disabled
  const controlsBody = document.createElement('div');
  controlsBody.className = 'island-sounds-body';

  // Volume row
  const volRow = document.createElement('div');
  volRow.className = 'island-sounds-vol settings-row';
  volRow.dataset.settingsItem = '1';
  const volIcon = document.createElement('span');
  volIcon.className = 'island-sounds-vol-icon';
  const volSlider = document.createElement('input');
  volSlider.type = 'range';
  volSlider.min = '0';
  volSlider.max = '100';
  volSlider.value = String(Math.round(cfg.volume * 100));
  const volVal = document.createElement('span');
  volVal.className = 'island-sounds-vol-val';
  volVal.textContent = `${Math.round(cfg.volume * 100)}%`;
  volRow.append(volIcon, volSlider, volVal);

  // Default sound row
  const defField = document.createElement('div');
  defField.className = 'island-sounds-field settings-row is-stacked';
  defField.dataset.settingsItem = '1';
  const defLabel = document.createElement('div');
  defLabel.className = 'island-sounds-sublabel';
  const defRow = document.createElement('div');
  defRow.className = 'island-sounds-row';
  const defSelect = document.createElement('select');
  defSelect.className = 'slate-select';
  const defPlayBtn = document.createElement('button');
  defPlayBtn.type = 'button';
  defPlayBtn.className = 'island-sounds-icon-btn';
  defPlayBtn.appendChild(makePlaySvg(12));
  defRow.append(defSelect, defPlayBtn);
  defField.append(defLabel, defRow);

  // Custom upload row + list
  const uploadSection = document.createElement('div');
  uploadSection.className = 'settings-row is-stacked';
  uploadSection.dataset.settingsItem = '1';
  const uploadRow = document.createElement('div');
  uploadRow.className = 'island-sounds-upload-row';
  const uploadBtn = document.createElement('button');
  uploadBtn.type = 'button';
  uploadBtn.className = 'slate-btn slate-btn-sm island-sounds-upload-btn';
  const uploadIcon = makeUploadSvg(13);
  const uploadLabel = document.createElement('span');
  uploadBtn.append(uploadIcon, uploadLabel);
  const uploadHint = document.createElement('span');
  uploadHint.className = 'island-sounds-hint';
  uploadRow.append(uploadBtn, uploadHint);

  const customListEl = document.createElement('div');
  customListEl.className = 'island-sounds-custom-list';
  customListEl.hidden = true;
  uploadSection.append(uploadRow, customListEl);

  // Collapsible categories spoiler (collapsed by default)
  const catsRow = document.createElement('div');
  catsRow.className = 'settings-row is-stacked';
  catsRow.dataset.settingsItem = '1';
  const catsDetails = document.createElement('details');
  catsDetails.className = 'island-sounds-cats';
  const catsSummary = document.createElement('summary');
  const catsChevron = makeChevronSvg(13);
  catsChevron.classList.add('island-sounds-chevron');
  const catsSummaryText = document.createElement('span');
  catsSummary.append(catsChevron, catsSummaryText);
  const catsBody = document.createElement('div');
  catsBody.className = 'island-sounds-cats-body';

  const catRefs = new Map();
  for (const cat of ISLAND_SOUND_CATEGORIES) {
    const row = document.createElement('div');
    row.className = 'island-sounds-cat-row';
    const lbl = document.createElement('span');
    lbl.className = 'island-sounds-cat-label';
    const sel = document.createElement('select');
    sel.className = 'slate-select island-sounds-cat-select';
    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'island-sounds-icon-btn';
    playBtn.appendChild(makePlaySvg(11));

    sel.addEventListener('change', () => {
      cfg.categories[cat] = sel.value || 'inherit';
      cfg = saveIslandSoundsConfig(cfg);
      const resolved = resolveSoundForCategory(cat, cfg);
      if (resolved !== 'none') {
        playIslandSound(cat, { previewSoundId: resolved, force: true });
      }
      onStatus?.(t('islandSounds.statusSaved'), false);
    });
    playBtn.addEventListener('click', () => {
      const resolved = resolveSoundForCategory(cat, cfg);
      if (resolved !== 'none') {
        playIslandSound(cat, { previewSoundId: resolved, force: true });
      }
    });

    row.append(lbl, sel, playBtn);
    catsBody.appendChild(row);
    catRefs.set(cat, { lbl, sel, playBtn });
  }
  catsDetails.append(catsSummary, catsBody);
  catsRow.appendChild(catsDetails);

  controlsBody.append(volRow, defField, uploadSection, catsRow);
  card.append(headRow, controlsBody);
  container.replaceChildren(card);

  const syncVolIcon = () => {
    const muted = !cfg.enabled || cfg.volume <= 0;
    volIcon.replaceChildren(makeSpeakerSvg(muted, 14));
  };

  const syncRangeFill = () => {
    const pct = Math.round(cfg.volume * 100);
    volSlider.style.setProperty('--slate-range-pct', `${pct}%`);
  };

  const fillSoundSelect = (sel, selectedId, includeInherit) => {
    sel.replaceChildren();
    if (includeInherit) {
      const opt = document.createElement('option');
      opt.value = 'inherit';
      opt.textContent = t('islandSounds.inheritDefault');
      sel.appendChild(opt);
    }
    for (const item of BUILTIN_ISLAND_SOUNDS) {
      const opt = document.createElement('option');
      opt.value = item.id;
      opt.textContent = t(item.labelKey);
      sel.appendChild(opt);
    }
    for (const cs of customSounds) {
      const opt = document.createElement('option');
      opt.value = cs.id;
      opt.textContent = cs.displayName;
      sel.appendChild(opt);
    }
    const valid = Array.from(sel.options).some((o) => o.value === selectedId);
    sel.value = valid ? selectedId : (includeInherit ? 'inherit' : 'drop');
  };

  const renderCustomList = () => {
    customListEl.replaceChildren();
    customListEl.hidden = customSounds.length === 0;
    for (const cs of customSounds) {
      const row = document.createElement('div');
      row.className = 'island-sounds-custom-item';
      const name = document.createElement('span');
      name.className = 'island-sounds-custom-name';
      name.textContent = cs.displayName;
      name.title = cs.filename;
      const size = document.createElement('span');
      size.className = 'island-sounds-custom-size';
      size.textContent = formatKb(cs.sizeBytes);
      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.className = 'island-sounds-icon-btn';
      playBtn.title = t('islandSounds.preview');
      playBtn.setAttribute('aria-label', t('islandSounds.preview'));
      playBtn.appendChild(makePlaySvg(11));
      playBtn.addEventListener('click', () => {
        playIslandSound('system', { previewSoundId: cs.id, force: true });
      });
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'island-sounds-icon-btn is-danger';
      delBtn.title = t('islandSounds.deleteBtn');
      delBtn.setAttribute('aria-label', t('islandSounds.deleteBtn'));
      delBtn.appendChild(makeCloseSvg(12));
      delBtn.addEventListener('click', async () => {
        try {
          await invokeTauri('sounds_delete_custom', { filename: cs.filename });
          if (disposed) return;
          customSounds = customSounds.filter((x) => x.filename !== cs.filename);
          if (cfg.defaultSound === cs.id) cfg.defaultSound = 'drop';
          for (const cat of ISLAND_SOUND_CATEGORIES) {
            if (cfg.categories[cat] === cs.id) cfg.categories[cat] = 'inherit';
          }
          cfg = saveIslandSoundsConfig(cfg, { deletedFilename: cs.filename });
          renderAllOptions();
          renderCustomList();
          onStatus?.(t('islandSounds.statusDeleted'), false);
        } catch (err) {
          onStatus?.(String(err || ''), true);
        }
      });
      row.append(name, size, playBtn, delBtn);
      customListEl.appendChild(row);
    }
  };

  const renderAllOptions = () => {
    fillSoundSelect(defSelect, cfg.defaultSound, false);
    for (const [cat, refs] of catRefs.entries()) {
      fillSoundSelect(refs.sel, cfg.categories[cat] || 'inherit', true);
    }
  };

  const syncEnabledVisual = () => {
    controlsBody.classList.toggle('is-muted', !cfg.enabled);
    syncVolIcon();
  };

  const refreshTexts = () => {
    if (disposed) return;
    titleEl.textContent = t('islandSounds.title');
    switchLabel.title = t('islandSounds.enableToggle');
    volSlider.title = t('islandSounds.volumeLabel');
    volSlider.setAttribute('aria-label', t('islandSounds.volumeLabel'));
    defLabel.textContent = t('islandSounds.defaultSound');
    defPlayBtn.title = t('islandSounds.preview');
    defPlayBtn.setAttribute('aria-label', t('islandSounds.preview'));
    uploadLabel.textContent = t('islandSounds.uploadBtn');
    uploadHint.textContent = t('islandSounds.uploadHint');
    catsSummaryText.textContent = t('islandSounds.categoriesSummary');
    for (const [cat, refs] of catRefs.entries()) {
      refs.lbl.textContent = t(CATEGORY_LABEL_KEYS[cat]);
      refs.playBtn.title = t('islandSounds.preview');
      refs.playBtn.setAttribute('aria-label', t('islandSounds.preview'));
    }
    renderAllOptions();
    renderCustomList();
  };

  enableInput.addEventListener('change', () => {
    cfg.enabled = enableInput.checked;
    cfg = saveIslandSoundsConfig(cfg);
    syncEnabledVisual();
    onStatus?.(t('islandSounds.statusSaved'), false);
  });

  volSlider.addEventListener('input', () => {
    const pct = Math.max(0, Math.min(100, Number(volSlider.value) || 0));
    cfg.volume = pct / 100;
    volVal.textContent = `${pct}%`;
    syncRangeFill();
    syncVolIcon();
    if (volSaveTimer !== null) clearTimeout(volSaveTimer);
    volSaveTimer = setTimeout(() => {
      volSaveTimer = null;
      cfg = saveIslandSoundsConfig(cfg);
    }, 150);
  });

  volSlider.addEventListener('change', () => {
    if (volSaveTimer !== null) {
      clearTimeout(volSaveTimer);
      volSaveTimer = null;
    }
    cfg = saveIslandSoundsConfig(cfg);
  });

  defSelect.addEventListener('change', () => {
    cfg.defaultSound = defSelect.value || 'drop';
    cfg = saveIslandSoundsConfig(cfg);
    if (cfg.defaultSound !== 'none') {
      playIslandSound('system', { previewSoundId: cfg.defaultSound, force: true });
    }
    onStatus?.(t('islandSounds.statusSaved'), false);
  });

  defPlayBtn.addEventListener('click', () => {
    if (cfg.defaultSound !== 'none') {
      playIslandSound('system', { previewSoundId: cfg.defaultSound, force: true });
    }
  });

  uploadBtn.addEventListener('click', async () => {
    uploadBtn.disabled = true;
    try {
      const info = await invokeTauri('sounds_pick_and_import');
      if (disposed || !info) return;
      const list = await invokeTauri('sounds_list_custom').catch(() => null);
      if (disposed) return;
      customSounds = Array.isArray(list) ? list : [...customSounds.filter((x) => x.filename !== info.filename), info];
      cfg.defaultSound = info.id;
      cfg = saveIslandSoundsConfig(cfg);
      renderAllOptions();
      renderCustomList();
      playIslandSound('system', { previewSoundId: info.id, force: true });
      onStatus?.(t('islandSounds.statusImported', { name: info.displayName }), false);
    } catch (err) {
      if (!disposed) onStatus?.(String(err || ''), true);
    } finally {
      if (!disposed) uploadBtn.disabled = false;
    }
  });

  const refreshCustomSounds = async () => {
    try {
      const list = await invokeTauri('sounds_list_custom');
      if (disposed || !Array.isArray(list)) return;
      customSounds = list;
      renderAllOptions();
      renderCustomList();
    } catch {
      // ignore list errors
    }
  };

  refreshTexts();
  syncRangeFill();
  syncEnabledVisual();
  refreshCustomSounds();

  return {
    refreshTexts,
    refreshCustomSounds,
    cleanup: () => {
      disposed = true;
      if (volSaveTimer !== null) {
        clearTimeout(volSaveTimer);
        volSaveTimer = null;
      }
    },
  };
}
