import { t, onLanguageChange } from './i18n.js';
import { createChromeIconSvg } from './ui-icons.js';
import { registerExternalDropTarget, unregisterExternalDropTarget } from './widgets-extra.js';

const controllers = new Map();

const PRIMARY_FORMATS = ['png', 'jpeg', 'webp', 'ico'];
const SECONDARY_FORMATS = ['bmp', 'tiff', 'tga', 'gif', 'qoi'];
const ALL_FORMATS = new Set([...PRIMARY_FORMATS, ...SECONDARY_FORMATS]);
const FIT_MODES = ['original', 'resize', 'contain', 'cover', 'stretch'];
const SCALE_PRESETS = [25, 50, 75, 150, 200];
const SIZE_PRESETS = [
  { id: 'fhd', labelKey: 'imgConverter.presetFhd', w: 1920, h: 1080 },
  { id: 'hd', labelKey: 'imgConverter.presetHd', w: 1280, h: 720 },
  { id: 'cover', labelKey: 'imgConverter.presetCover', w: 1280, h: 640 },
  { id: 'square', labelKey: 'imgConverter.presetSquare', w: 1080, h: 1080 },
  { id: 'story', labelKey: 'imgConverter.presetStory', w: 1080, h: 1920 },
  { id: 'sticker', labelKey: 'imgConverter.presetSticker', w: 512, h: 512 },
  { id: 'icon', labelKey: 'imgConverter.presetIcon', w: 256, h: 256 },
];
const BG_SWATCHES = ['#ffffff', '#111111', '#888888', '#f2ede4'];
const ANCHORS = [
  'top-left', 'top-center', 'top-right',
  'center-left', 'center', 'center-right',
  'bottom-left', 'bottom-center', 'bottom-right',
];

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function makeIcon(name, size = 14) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.9');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const path = (d) => {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  };
  const rect = (x, y, w, h, rx = '2') => {
    const r = document.createElementNS(ns, 'rect');
    r.setAttribute('x', String(x));
    r.setAttribute('y', String(y));
    r.setAttribute('width', String(w));
    r.setAttribute('height', String(h));
    r.setAttribute('rx', String(rx));
    svg.appendChild(r);
  };

  if (name === 'rot-left') {
    path('M3 12a9 9 0 1 0 3-6.7L3 8');
    path('M3 3v5h5');
  } else if (name === 'rot-right') {
    path('M21 12a9 9 0 1 1-3-6.7L21 8');
    path('M21 3v5h-5');
  } else if (name === 'flip-h') {
    path('M12 3v18');
    path('M8 7 3 12l5 5V7Z');
    path('M16 7l5 5-5 5V7Z');
  } else if (name === 'flip-v') {
    path('M3 12h18');
    path('M7 8l5-5 5 5H7Z');
    path('M7 16l5 5 5-5H7Z');
  } else if (name === 'lock') {
    rect(5, 11, 14, 10, 2);
    path('M8 11V7a4 4 0 0 1 8 0v4');
  } else if (name === 'unlock') {
    rect(5, 11, 14, 10, 2);
    path('M8 11V7a4 4 0 0 1 7.7-1.5');
  } else if (name === 'swap') {
    path('M7 7h11l-3-3');
    path('M17 17H6l3 3');
  } else if (name === 'mode-orig') {
    rect(4, 4, 16, 16, 3);
    path('M9 9h6v6H9z');
  } else if (name === 'mode-resize') {
    rect(4, 9, 11, 11, 2);
    path('M14 4h6v6');
    path('M20 4l-7 7');
  } else if (name === 'mode-contain') {
    rect(3, 5, 18, 14, 2);
    rect(7, 8, 10, 8, 1);
  } else if (name === 'mode-cover') {
    path('M6 3v15a1 1 0 0 0 1 1h14');
    path('M3 6h14a1 1 0 0 1 1 1v14');
  } else if (name === 'mode-stretch') {
    rect(3, 6, 18, 12, 2);
    path('M8 12h8');
    path('M10 10l-2 2 2 2');
    path('M14 10l2 2-2 2');
  } else if (name === 'reset') {
    path('M3 12a9 9 0 1 0 3-6.7L3 8');
    path('M3 3v5h5');
  }
  return svg;
}

function formatBytes(bytes) {
  const b = Math.max(0, Number(bytes) || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function clampQuality(val) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return 88;
  return Math.max(1, Math.min(100, n));
}

function normalizeDim(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Math.round(Number(val));
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(16384, n);
}

function normalizeHex(raw) {
  const s = String(raw || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toLowerCase();
  return '#ffffff';
}

export function normalizeImageConverterData(rawData) {
  let fmt = typeof rawData?.targetFormat === 'string' ? rawData.targetFormat.toLowerCase() : 'png';
  if (fmt === 'jpg') fmt = 'jpeg';
  if (!ALL_FORMATS.has(fmt)) fmt = 'webp';
  const fit = FIT_MODES.includes(rawData?.fitMode) ? rawData.fitMode : 'original';
  const anchor = ANCHORS.includes(rawData?.anchor) ? rawData.anchor : 'center';
  const rotateRaw = Number(rawData?.rotate) || 0;
  const rotate = [0, 90, 180, 270].includes(rotateRaw) ? rotateRaw : 0;
  return {
    targetFormat: fmt,
    quality: clampQuality(rawData?.quality ?? 88),
    icoMode: rawData?.icoMode === '256' ? '256' : 'auto',
    outputMode: rawData?.outputMode === 'folder' ? 'folder' : 'alongside',
    outputDir: typeof rawData?.outputDir === 'string' ? rawData.outputDir : '',
    suffix: typeof rawData?.suffix === 'string' ? rawData.suffix : '',
    fitMode: fit,
    targetW: normalizeDim(rawData?.targetW),
    targetH: normalizeDim(rawData?.targetH),
    lockAspect: typeof rawData?.lockAspect === 'boolean' ? rawData.lockAspect : true,
    scalePercent: Number(rawData?.scalePercent) > 0 ? Number(rawData.scalePercent) : null,
    noUpscale: typeof rawData?.noUpscale === 'boolean' ? rawData.noUpscale : true,
    bgMode: rawData?.bgMode === 'color' ? 'color' : 'transparent',
    bgColor: normalizeHex(rawData?.bgColor),
    anchor,
    filter: rawData?.filter === 'nearest' ? 'nearest' : 'lanczos3',
    rotate,
    flipH: Boolean(rawData?.flipH),
    flipV: Boolean(rawData?.flipV),
  };
}

export function cleanupImageConverterWidget(widgetId) {
  const ctrl = controllers.get(widgetId);
  if (ctrl) {
    ctrl.dispose();
    controllers.delete(widgetId);
  }
}

export function renderImageConverterBody(bodyEl, widget, _state, helpers) {
  cleanupImageConverterWidget(widget.id);
  widget.data = normalizeImageConverterData(widget.data);
  const data = widget.data;
  const cardEl = bodyEl.closest('.widget-card');
  const invoke = helpers?.invoke || ((cmd, args) => window.__TAURI__?.core?.invoke?.(cmd, args));

  let queue = [];
  let activeIndex = 0;
  let activeTab = 'format';
  let moreFormatsOpen = SECONDARY_FORMATS.includes(data.targetFormat);
  let defaultDir = '';
  let lastReport = null;
  let previewInfo = null;
  let previewTimer = null;
  let previewSeq = 0;
  let busy = false;
  let disposed = false;

  const getActiveItem = () => queue[activeIndex] || queue[0] || null;
  const effectiveDims = (item) => {
    if (!item) return { w: 1, h: 1 };
    const swapped = data.rotate === 90 || data.rotate === 270;
    return swapped ? { w: item.height || 1, h: item.width || 1 } : { w: item.width || 1, h: item.height || 1 };
  };

  const buildOptionsPayload = () => ({
    targetFormat: data.targetFormat,
    quality: clampQuality(data.quality),
    rotate: data.rotate,
    flipH: Boolean(data.flipH),
    flipV: Boolean(data.flipV),
    fitMode: data.fitMode,
    targetW: data.fitMode === 'original' ? null : normalizeDim(data.targetW),
    targetH: data.fitMode === 'original' ? null : normalizeDim(data.targetH),
    scalePercent: data.fitMode === 'resize' && data.scalePercent > 0 ? data.scalePercent : null,
    noUpscale: Boolean(data.noUpscale),
    bgMode: data.bgMode,
    bgColor: data.bgColor,
    anchor: data.anchor,
    filter: data.filter,
    icoSizes: data.targetFormat === 'ico' ? (data.icoMode === '256' ? [256] : [16, 32, 48, 64, 256]) : null,
  });

  const save = () => helpers?.save?.();

  // --- Root DOM ---
  const root = el('div', 'ic-root');

  // Empty state
  const emptyStage = el('div', 'ic-empty-stage');
  const emptyIcon = el('div', 'ic-empty-icon');
  emptyIcon.appendChild(createChromeIconSvg('upload', 20));
  const emptyTitle = el('div', 'ic-empty-title');
  const emptyPickBtn = el('button', 'ic-btn-primary');
  emptyPickBtn.type = 'button';
  emptyPickBtn.style.flex = '0 0 auto';
  emptyPickBtn.style.padding = '0 20px';
  const emptyFormats = el('div', 'ic-empty-formats');
  emptyStage.append(emptyIcon, emptyTitle, emptyPickBtn, emptyFormats);

  // Workspace (2 columns)
  const workspace = el('div', 'ic-workspace');
  workspace.hidden = true;

  // Left: stage column
  const stageCol = el('div', 'ic-stage-col');
  const previewWrap = el('div', 'ic-preview-wrap');
  const previewImg = el('img', 'ic-preview-img');
  previewImg.alt = '';
  const previewSpinner = el('span', 'ic-preview-spinner');
  previewWrap.append(previewImg, previewSpinner);

  const metaBar = el('div', 'ic-meta-bar');
  const metaStats = el('div', 'ic-meta-stats');
  const transformBar = el('div', 'ic-transform-bar');

  const mkToolBtn = (iconNode, onClick) => {
    const b = el('button', 'ic-icon-btn');
    b.type = 'button';
    b.appendChild(iconNode);
    b.addEventListener('click', onClick);
    return b;
  };
  const rotLeftBtn = mkToolBtn(makeIcon('rot-left', 13), () => {
    data.rotate = (data.rotate + 270) % 360;
    save();
    syncTransformBtns();
    schedulePreview();
  });
  const rotRightBtn = mkToolBtn(makeIcon('rot-right', 13), () => {
    data.rotate = (data.rotate + 90) % 360;
    save();
    syncTransformBtns();
    schedulePreview();
  });
  const flipHBtn = mkToolBtn(makeIcon('flip-h', 13), () => {
    data.flipH = !data.flipH;
    save();
    syncTransformBtns();
    schedulePreview();
  });
  const flipVBtn = mkToolBtn(makeIcon('flip-v', 13), () => {
    data.flipV = !data.flipV;
    save();
    syncTransformBtns();
    schedulePreview();
  });
  const addMoreBtn = mkToolBtn(createChromeIconSvg('plus', 13), () => pickFiles());
  const clearAllBtn = mkToolBtn(createChromeIconSvg('close', 13), () => clearQueue());
  clearAllBtn.classList.add('is-danger');
  transformBar.append(rotLeftBtn, rotRightBtn, flipHBtn, flipVBtn, addMoreBtn, clearAllBtn);
  metaBar.append(metaStats, transformBar);

  const thumbStrip = el('div', 'ic-thumb-strip');
  thumbStrip.hidden = true;

  stageCol.append(previewWrap, metaBar, thumbStrip);

  // Right: controls column
  const controlsCol = el('div', 'ic-controls-col');

  const tabsWrap = el('div', 'slate-pill-switch ic-tabs');
  const tabFormatBtn = el('button', 'slate-pill-btn');
  tabFormatBtn.type = 'button';
  const tabResizeBtn = el('button', 'slate-pill-btn');
  tabResizeBtn.type = 'button';
  tabFormatBtn.addEventListener('click', () => {
    activeTab = 'format';
    syncTabs();
  });
  tabResizeBtn.addEventListener('click', () => {
    activeTab = 'resize';
    syncTabs();
  });
  tabsWrap.append(tabFormatBtn, tabResizeBtn);

  const tabBody = el('div', 'ic-tab-body');

  // --- Tab 1: Format ---
  const formatPane = el('div', 'ic-pane');

  const fmtField = el('div', 'ic-field');
  const fmtLabel = el('span', 'ic-label');
  const primaryRow = el('div', 'ic-chip-row');
  const fmtBtns = {};
  PRIMARY_FORMATS.forEach((fmt) => {
    const b = el('button', 'ic-chip', fmt.toUpperCase());
    b.type = 'button';
    b.addEventListener('click', () => setFormat(fmt));
    fmtBtns[fmt] = b;
    primaryRow.appendChild(b);
  });
  const moreBtn = el('button', 'ic-chip is-ghost');
  moreBtn.type = 'button';
  moreBtn.addEventListener('click', () => {
    moreFormatsOpen = !moreFormatsOpen;
    syncControls();
  });
  primaryRow.appendChild(moreBtn);

  const secondaryRow = el('div', 'ic-chip-row');
  SECONDARY_FORMATS.forEach((fmt) => {
    const b = el('button', 'ic-chip is-sm', fmt.toUpperCase());
    b.type = 'button';
    b.addEventListener('click', () => setFormat(fmt));
    fmtBtns[fmt] = b;
    secondaryRow.appendChild(b);
  });
  fmtField.append(fmtLabel, primaryRow, secondaryRow);

  // Quality slider (only for JPEG)
  const qualField = el('div', 'ic-field');
  const qualHead = el('div', 'ic-field-head');
  const qualLabel = el('span', 'ic-label');
  const qualVal = el('span', 'ic-value');
  qualHead.append(qualLabel, qualVal);
  const qualRange = document.createElement('input');
  qualRange.type = 'range';
  qualRange.className = 'ic-range';
  qualRange.min = '1';
  qualRange.max = '100';
  qualRange.step = '1';
  qualRange.addEventListener('input', () => {
    data.quality = clampQuality(qualRange.value);
    qualVal.textContent = `${data.quality}%`;
    schedulePreview();
  });
  qualRange.addEventListener('change', () => save());
  qualField.append(qualHead, qualRange);

  const webpHint = el('div', 'ic-hint');

  // ICO sizes (only for ICO)
  const icoField = el('div', 'ic-field');
  const icoLabel = el('span', 'ic-label');
  const icoSwitch = el('div', 'slate-pill-switch ic-seg-full');
  const icoAutoBtn = el('button', 'slate-pill-btn');
  icoAutoBtn.type = 'button';
  const ico256Btn = el('button', 'slate-pill-btn');
  ico256Btn.type = 'button';
  icoAutoBtn.addEventListener('click', () => {
    data.icoMode = 'auto';
    save();
    syncControls();
    schedulePreview();
  });
  ico256Btn.addEventListener('click', () => {
    data.icoMode = '256';
    save();
    syncControls();
    schedulePreview();
  });
  icoSwitch.append(icoAutoBtn, ico256Btn);
  icoField.append(icoLabel, icoSwitch);

  // Save destination
  const saveField = el('div', 'ic-field');
  const saveLabel = el('span', 'ic-label');
  const saveSwitch = el('div', 'slate-pill-switch ic-seg-full');
  const outAlongsideBtn = el('button', 'slate-pill-btn');
  outAlongsideBtn.type = 'button';
  const outFolderBtn = el('button', 'slate-pill-btn');
  outFolderBtn.type = 'button';
  outAlongsideBtn.addEventListener('click', () => {
    data.outputMode = 'alongside';
    save();
    syncControls();
  });
  outFolderBtn.addEventListener('click', async () => {
    data.outputMode = 'folder';
    if (!data.outputDir) await pickOutputDir();
    save();
    syncControls();
  });
  saveSwitch.append(outAlongsideBtn, outFolderBtn);

  const dirBar = el('div', 'ic-dir-bar');
  const dirText = el('span', 'ic-dir-text');
  const dirChangeBtn = el('button', 'ic-btn-mini');
  dirChangeBtn.type = 'button';
  dirChangeBtn.addEventListener('click', () => pickOutputDir());
  dirBar.append(dirText, dirChangeBtn);
  saveField.append(saveLabel, saveSwitch, dirBar);

  // Suffix
  const suffixField = el('div', 'ic-field');
  const suffixLabel = el('span', 'ic-label');
  const suffixInput = document.createElement('input');
  suffixInput.type = 'text';
  suffixInput.className = 'ic-input';
  suffixInput.maxLength = 40;
  suffixInput.value = data.suffix;
  suffixInput.addEventListener('input', () => {
    data.suffix = suffixInput.value;
    save();
  });
  suffixField.append(suffixLabel, suffixInput);

  formatPane.append(fmtField, qualField, webpHint, icoField, saveField, suffixField);

  // --- Tab 2: Size & Canvas ---
  const resizePane = el('div', 'ic-pane');

  const modesRow = el('div', 'ic-modes');
  const modeBtns = {};
  const modeMeta = [
    { id: 'original', icon: 'mode-orig', key: 'imgConverter.modeOriginal' },
    { id: 'resize', icon: 'mode-resize', key: 'imgConverter.modeResize' },
    { id: 'contain', icon: 'mode-contain', key: 'imgConverter.modeContain' },
    { id: 'cover', icon: 'mode-cover', key: 'imgConverter.modeCover' },
    { id: 'stretch', icon: 'mode-stretch', key: 'imgConverter.modeStretch' },
  ];
  modeMeta.forEach(({ id, icon, key }) => {
    const b = el('button', 'ic-mode-btn');
    b.type = 'button';
    b.append(makeIcon(icon, 14), el('span', '', ''));
    b.addEventListener('click', () => {
      data.fitMode = id;
      if (id !== 'original' && !data.targetW && !data.targetH) {
        const d = effectiveDims(getActiveItem());
        if (id === 'contain' || id === 'cover' || id === 'stretch') {
          data.targetW = d.w;
          data.targetH = d.h;
        }
      }
      if (id !== 'resize') data.scalePercent = null;
      save();
      syncControls();
      schedulePreview();
    });
    modeBtns[id] = { btn: b, labelEl: b.querySelector('span'), key };
    modesRow.appendChild(b);
  });

  // Preset select (contain / cover / stretch)
  const presetField = el('div', 'ic-field');
  const presetLabel = el('span', 'ic-label');
  const presetSelect = document.createElement('select');
  presetSelect.className = 'ic-select';
  presetSelect.addEventListener('change', () => {
    const found = SIZE_PRESETS.find((p) => p.id === presetSelect.value);
    if (!found) return;
    data.targetW = found.w;
    data.targetH = found.h;
    data.scalePercent = null;
    save();
    syncControls();
    schedulePreview();
  });
  presetField.append(presetLabel, presetSelect);

  // Dimensions row (resize / contain / cover / stretch)
  const dimsField = el('div', 'ic-field');
  const dimsRow = el('div', 'ic-dims-row');
  const wBox = el('div', 'ic-dim-box');
  const wSub = el('span', 'ic-dim-sub');
  const wInput = document.createElement('input');
  wInput.type = 'number';
  wInput.min = '1';
  wInput.max = '16384';
  wInput.className = 'ic-input';
  wBox.append(wSub, wInput);

  const linkSwapBtn = el('button', 'ic-dim-link-btn');
  linkSwapBtn.type = 'button';

  const hBox = el('div', 'ic-dim-box');
  const hSub = el('span', 'ic-dim-sub');
  const hInput = document.createElement('input');
  hInput.type = 'number';
  hInput.min = '1';
  hInput.max = '16384';
  hInput.className = 'ic-input';
  hBox.append(hSub, hInput);

  const onDimInput = (axis) => {
    const nextW = normalizeDim(wInput.value);
    const nextH = normalizeDim(hInput.value);
    data.scalePercent = null;
    if (data.fitMode === 'resize' && data.lockAspect) {
      const dims = effectiveDims(getActiveItem());
      const ratio = dims.w / Math.max(1, dims.h);
      if (axis === 'w') {
        data.targetW = nextW;
        data.targetH = nextW ? Math.max(1, Math.round(nextW / ratio)) : null;
        hInput.value = data.targetH ? String(data.targetH) : '';
      } else {
        data.targetH = nextH;
        data.targetW = nextH ? Math.max(1, Math.round(nextH * ratio)) : null;
        wInput.value = data.targetW ? String(data.targetW) : '';
      }
    } else {
      data.targetW = nextW;
      data.targetH = nextH;
    }
    save();
    syncPresetSelection();
    syncScaleChips();
    schedulePreview();
  };
  wInput.addEventListener('input', () => onDimInput('w'));
  hInput.addEventListener('input', () => onDimInput('h'));

  linkSwapBtn.addEventListener('click', () => {
    if (data.fitMode === 'resize') {
      data.lockAspect = !data.lockAspect;
      save();
      syncControls();
    } else {
      const prevW = data.targetW;
      data.targetW = data.targetH;
      data.targetH = prevW;
      save();
      syncControls();
      schedulePreview();
    }
  });

  dimsRow.append(wBox, linkSwapBtn, hBox);
  dimsField.appendChild(dimsRow);

  // Quick scale pills (only for resize)
  const scaleRow = el('div', 'ic-chip-row');
  const scaleBtns = {};
  SCALE_PRESETS.forEach((pct) => {
    const b = el('button', 'ic-chip is-sm', `${pct}%`);
    b.type = 'button';
    b.addEventListener('click', () => {
      data.scalePercent = data.scalePercent === pct ? null : pct;
      if (data.scalePercent) {
        const d = effectiveDims(getActiveItem());
        data.targetW = Math.max(1, Math.round((d.w * pct) / 100));
        data.targetH = Math.max(1, Math.round((d.h * pct) / 100));
      }
      save();
      syncControls();
      schedulePreview();
    });
    scaleBtns[pct] = b;
    scaleRow.appendChild(b);
  });

  // No upscale checkbox (resize / contain)
  const noUpscaleLabel = el('label', 'ic-check-row');
  const noUpscaleCheck = document.createElement('input');
  noUpscaleCheck.type = 'checkbox';
  const noUpscaleText = el('span');
  noUpscaleCheck.addEventListener('change', () => {
    data.noUpscale = noUpscaleCheck.checked;
    save();
    schedulePreview();
  });
  noUpscaleLabel.append(noUpscaleCheck, noUpscaleText);

  // Canvas fill (only for contain)
  const fillField = el('div', 'ic-field');
  const fillLabel = el('span', 'ic-label');
  const fillSwitch = el('div', 'slate-pill-switch ic-seg-full');
  const fillTransBtn = el('button', 'slate-pill-btn');
  fillTransBtn.type = 'button';
  const fillColorBtn = el('button', 'slate-pill-btn');
  fillColorBtn.type = 'button';
  fillTransBtn.addEventListener('click', () => {
    data.bgMode = 'transparent';
    save();
    syncControls();
    schedulePreview();
  });
  fillColorBtn.addEventListener('click', () => {
    data.bgMode = 'color';
    save();
    syncControls();
    schedulePreview();
  });
  fillSwitch.append(fillTransBtn, fillColorBtn);

  const colorRow = el('div', 'ic-color-row');
  const colorInput = document.createElement('input');
  colorInput.type = 'color';
  colorInput.className = 'ic-color-input';
  colorInput.addEventListener('input', () => {
    data.bgColor = normalizeHex(colorInput.value);
    data.bgMode = 'color';
    syncSwatches();
    schedulePreview();
  });
  colorInput.addEventListener('change', () => save());
  colorRow.appendChild(colorInput);
  const swatchBtns = BG_SWATCHES.map((hex) => {
    const s = el('button', 'ic-swatch');
    s.type = 'button';
    s.style.background = hex;
    s.addEventListener('click', () => {
      data.bgColor = hex;
      data.bgMode = 'color';
      save();
      syncControls();
      schedulePreview();
    });
    colorRow.appendChild(s);
    return { hex, btn: s };
  });
  fillField.append(fillLabel, fillSwitch, colorRow);

  // 3x3 anchor grid (only for cover)
  const anchorField = el('div', 'ic-anchor-wrap');
  const anchorLabel = el('span', 'ic-label');
  const anchorGrid = el('div', 'ic-anchor-grid');
  const anchorBtns = {};
  ANCHORS.forEach((a) => {
    const cell = el('button', 'ic-anchor-cell');
    cell.type = 'button';
    cell.title = a;
    cell.addEventListener('click', () => {
      data.anchor = a;
      save();
      syncControls();
      schedulePreview();
    });
    anchorBtns[a] = cell;
    anchorGrid.appendChild(cell);
  });
  anchorField.append(anchorLabel, anchorGrid);

  // Resampling switch (hidden in original mode)
  const filterField = el('div', 'ic-field');
  const filterLabel = el('span', 'ic-label');
  const filterSwitch = el('div', 'slate-pill-switch ic-seg-full');
  const filterSharpBtn = el('button', 'slate-pill-btn');
  filterSharpBtn.type = 'button';
  const filterPixelBtn = el('button', 'slate-pill-btn');
  filterPixelBtn.type = 'button';
  filterSharpBtn.addEventListener('click', () => {
    data.filter = 'lanczos3';
    save();
    syncControls();
    schedulePreview();
  });
  filterPixelBtn.addEventListener('click', () => {
    data.filter = 'nearest';
    save();
    syncControls();
    schedulePreview();
  });
  filterSwitch.append(filterSharpBtn, filterPixelBtn);
  filterField.append(filterLabel, filterSwitch);

  resizePane.append(
    modesRow,
    presetField,
    dimsField,
    scaleRow,
    noUpscaleLabel,
    fillField,
    anchorField,
    filterField,
  );

  tabBody.append(formatPane, resizePane);

  // Inline result & error banners
  const resultBar = el('div', 'ic-result-bar');
  resultBar.hidden = true;
  const resultText = el('div', 'ic-result-text');
  const resultTitle = el('span', 'ic-result-title');
  const resultSub = el('span', 'ic-result-sub');
  resultText.append(resultTitle, resultSub);
  const openFolderBtn = el('button', 'ic-btn-mini');
  openFolderBtn.type = 'button';
  openFolderBtn.addEventListener('click', async () => {
    const dir = lastReport?.outputDir || data.outputDir || defaultDir;
    if (!dir) return;
    try {
      await invoke('media_open_folder', { path: dir });
    } catch (err) {
      showError(t('common.errorPrefix', { error: err }));
    }
  });
  resultBar.append(resultText, openFolderBtn);

  const errorBar = el('div', 'ic-error-bar');
  errorBar.hidden = true;

  // Footer
  const footer = el('div', 'ic-footer');
  const convertBtn = el('button', 'ic-btn-primary');
  convertBtn.type = 'button';
  convertBtn.addEventListener('click', () => runConvert());
  const resetBtn = el('button', 'ic-btn-secondary');
  resetBtn.type = 'button';
  resetBtn.addEventListener('click', () => resetOptions());
  footer.append(convertBtn, resetBtn);

  controlsCol.append(tabsWrap, tabBody, resultBar, errorBar, footer);
  workspace.append(stageCol, controlsCol);
  root.append(emptyStage, workspace);
  bodyEl.replaceChildren(root);

  // --- Helpers ---
  const showError = (msg) => {
    if (!msg) {
      errorBar.hidden = true;
      errorBar.textContent = '';
      return;
    }
    errorBar.textContent = msg;
    errorBar.hidden = false;
  };

  const setFormat = (fmt) => {
    data.targetFormat = fmt;
    if (SECONDARY_FORMATS.includes(fmt)) moreFormatsOpen = true;
    save();
    syncControls();
    schedulePreview();
  };

  const syncTabs = () => {
    const isFmt = activeTab === 'format';
    tabFormatBtn.classList.toggle('is-active', isFmt);
    tabResizeBtn.classList.toggle('is-active', !isFmt);
    formatPane.hidden = !isFmt;
    resizePane.hidden = isFmt;
  };

  const syncTransformBtns = () => {
    rotLeftBtn.classList.toggle('is-active', data.rotate === 270);
    rotRightBtn.classList.toggle('is-active', data.rotate === 90);
    flipHBtn.classList.toggle('is-active', Boolean(data.flipH));
    flipVBtn.classList.toggle('is-active', Boolean(data.flipV));
  };

  const syncSwatches = () => {
    colorInput.value = data.bgColor;
    swatchBtns.forEach(({ hex, btn }) => {
      btn.classList.toggle('is-active', data.bgMode === 'color' && data.bgColor.toLowerCase() === hex);
    });
  };

  const syncScaleChips = () => {
    SCALE_PRESETS.forEach((pct) => {
      scaleBtns[pct].classList.toggle('is-active', data.scalePercent === pct);
    });
  };

  const syncPresetSelection = () => {
    const hit = SIZE_PRESETS.find((p) => p.w === data.targetW && p.h === data.targetH);
    presetSelect.value = hit ? hit.id : '';
  };

  const renderPresetOptions = () => {
    const cur = presetSelect.value;
    presetSelect.replaceChildren();
    const customOpt = document.createElement('option');
    customOpt.value = '';
    customOpt.textContent = t('imgConverter.presetCustom');
    presetSelect.appendChild(customOpt);
    SIZE_PRESETS.forEach((p) => {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = t(p.labelKey);
      presetSelect.appendChild(opt);
    });
    presetSelect.value = cur;
    syncPresetSelection();
  };

  const renderMetaBar = () => {
    metaStats.replaceChildren();
    const item = getActiveItem();
    if (!item) return;
    metaStats.append(el('span', '', `${item.width} × ${item.height} · ${formatBytes(item.sizeBytes)}`));
    if (previewInfo) {
      metaStats.append(
        el('span', 'ic-meta-arrow', '→'),
        el('span', '', `${previewInfo.outWidth} × ${previewInfo.outHeight} · ~${formatBytes(previewInfo.estimatedBytes)}`),
      );
      if (item.sizeBytes > 0 && previewInfo.estimatedBytes > 0) {
        const deltaPct = Math.round(((previewInfo.estimatedBytes - item.sizeBytes) / item.sizeBytes) * 100);
        if (deltaPct !== 0) {
          const pill = el(
            'span',
            `ic-delta-pill ${deltaPct < 0 ? 'is-saved' : 'is-larger'}`,
            `${deltaPct > 0 ? '+' : ''}${deltaPct}%`,
          );
          metaStats.appendChild(pill);
        }
      }
    }
  };

  const renderThumbs = () => {
    thumbStrip.replaceChildren();
    if (queue.length < 2) {
      thumbStrip.hidden = true;
      return;
    }
    thumbStrip.hidden = false;
    queue.forEach((item, idx) => {
      const btn = el('div', `ic-thumb-item${idx === activeIndex ? ' is-active' : ''}`);
      btn.title = item.name;
      const img = document.createElement('img');
      img.src = item.thumbDataUrl || '';
      img.alt = '';
      const rm = el('button', 'ic-thumb-rm');
      rm.type = 'button';
      rm.title = t('imgConverter.removeTitle');
      rm.appendChild(createChromeIconSvg('close', 9));
      rm.addEventListener('click', (e) => {
        e.stopPropagation();
        removeItemAt(idx);
      });
      btn.addEventListener('click', () => {
        if (activeIndex === idx) return;
        activeIndex = idx;
        previewInfo = null;
        renderThumbs();
        if (item.thumbDataUrl) previewImg.src = item.thumbDataUrl;
        renderMetaBar();
        schedulePreview(true);
      });
      btn.append(img, rm);
      thumbStrip.appendChild(btn);
    });
    const addTile = el('button', 'ic-thumb-add');
    addTile.type = 'button';
    addTile.title = t('imgConverter.addMoreTitle');
    addTile.appendChild(createChromeIconSvg('plus', 15));
    addTile.addEventListener('click', () => pickFiles());
    thumbStrip.appendChild(addTile);
  };

  const syncConvertBtn = () => {
    convertBtn.disabled = busy || queue.length === 0;
    if (busy) {
      convertBtn.textContent = t('imgConverter.converting');
    } else if (queue.length > 1) {
      convertBtn.textContent = t('imgConverter.convertBatchBtn', { count: queue.length });
    } else {
      convertBtn.textContent = t('imgConverter.convertSingleBtn');
    }
  };

  const syncResultBar = () => {
    if (!lastReport) {
      resultBar.hidden = true;
      return;
    }
    resultBar.hidden = false;
    const before = Number(lastReport.totalBeforeBytes) || 0;
    const after = Number(lastReport.totalAfterBytes) || 0;
    const pct = before > 0 ? Math.round(((after - before) / before) * 100) : 0;
    resultTitle.textContent = lastReport.failed?.length
      ? t('imgConverter.resultPartial', { ok: lastReport.convertedCount, fail: lastReport.failed.length })
      : t('imgConverter.resultDone', { count: lastReport.convertedCount });
    resultSub.textContent = `${formatBytes(before)} → ${formatBytes(after)} (${pct > 0 ? '+' : ''}${pct}%)`;
  };

  const syncControls = () => {
    // Format tab
    [...PRIMARY_FORMATS, ...SECONDARY_FORMATS].forEach((fmt) => {
      fmtBtns[fmt]?.classList.toggle('is-active', data.targetFormat === fmt);
    });
    moreBtn.classList.toggle('is-open', moreFormatsOpen);
    secondaryRow.hidden = !moreFormatsOpen;

    qualField.hidden = data.targetFormat !== 'jpeg';
    qualRange.value = String(data.quality);
    qualVal.textContent = `${data.quality}%`;
    webpHint.hidden = data.targetFormat !== 'webp';
    icoField.hidden = data.targetFormat !== 'ico';
    icoAutoBtn.classList.toggle('is-active', data.icoMode !== '256');
    ico256Btn.classList.toggle('is-active', data.icoMode === '256');

    const isFolder = data.outputMode === 'folder';
    outAlongsideBtn.classList.toggle('is-active', !isFolder);
    outFolderBtn.classList.toggle('is-active', isFolder);
    dirBar.hidden = !isFolder;
    const shownDir = data.outputDir || defaultDir || '—';
    dirText.textContent = shownDir;
    dirText.title = shownDir;
    suffixInput.value = data.suffix;

    // Resize tab
    modeMeta.forEach(({ id }) => {
      modeBtns[id].btn.classList.toggle('is-active', data.fitMode === id);
    });
    const isOrig = data.fitMode === 'original';
    const isResize = data.fitMode === 'resize';
    const isContain = data.fitMode === 'contain';
    const isCover = data.fitMode === 'cover';
    const isCanvas = isContain || isCover || data.fitMode === 'stretch';

    presetField.hidden = !isCanvas;
    dimsField.hidden = isOrig;
    scaleRow.hidden = !isResize;
    noUpscaleLabel.hidden = !(isResize || isContain);
    fillField.hidden = !isContain;
    anchorField.hidden = !isCover;
    filterField.hidden = isOrig;

    if (document.activeElement !== wInput) wInput.value = data.targetW ? String(data.targetW) : '';
    if (document.activeElement !== hInput) hInput.value = data.targetH ? String(data.targetH) : '';
    linkSwapBtn.replaceChildren(makeIcon(isResize ? (data.lockAspect ? 'lock' : 'unlock') : 'swap', 13));
    linkSwapBtn.classList.toggle('is-active', isResize && data.lockAspect);
    linkSwapBtn.title = t(isResize ? 'imgConverter.lockAspectTitle' : 'imgConverter.swapDimsTitle');

    noUpscaleCheck.checked = Boolean(data.noUpscale);
    fillTransBtn.classList.toggle('is-active', data.bgMode !== 'color');
    fillColorBtn.classList.toggle('is-active', data.bgMode === 'color');
    colorRow.hidden = data.bgMode !== 'color';
    syncSwatches();
    syncScaleChips();
    syncPresetSelection();

    ANCHORS.forEach((a) => {
      anchorBtns[a].classList.toggle('is-active', data.anchor === a);
    });

    const isNearest = data.filter === 'nearest';
    filterSharpBtn.classList.toggle('is-active', !isNearest);
    filterPixelBtn.classList.toggle('is-active', isNearest);

    syncTabs();
    syncTransformBtns();
    syncConvertBtn();
    syncResultBar();
  };

  const syncStageVisibility = () => {
    const hasFiles = queue.length > 0;
    emptyStage.hidden = hasFiles;
    workspace.hidden = !hasFiles;
    if (hasFiles) {
      const item = getActiveItem();
      if (item && !previewInfo && item.thumbDataUrl) previewImg.src = item.thumbDataUrl;
      renderThumbs();
      renderMetaBar();
    } else {
      previewImg.removeAttribute('src');
      previewInfo = null;
      metaStats.replaceChildren();
    }
    syncConvertBtn();
  };

  const schedulePreview = (immediate = false) => {
    if (previewTimer !== null) {
      clearTimeout(previewTimer);
      previewTimer = null;
    }
    const item = getActiveItem();
    if (!item || disposed) return;
    const seq = ++previewSeq;
    const run = async () => {
      previewTimer = null;
      if (disposed || seq !== previewSeq) return;
      previewWrap.classList.add('is-loading');
      try {
        const res = await invoke('media_preview_image', {
          path: item.path,
          options: buildOptionsPayload(),
        });
        if (disposed || seq !== previewSeq || !res) return;
        previewInfo = res;
        if (res.previewDataUrl) previewImg.src = res.previewDataUrl;
        renderMetaBar();
      } catch {
        // Keep last preview frame on transient error
      } finally {
        if (!disposed && seq === previewSeq) previewWrap.classList.remove('is-loading');
      }
    };
    if (immediate) run();
    else previewTimer = setTimeout(run, 180);
  };

  const addPaths = async (paths) => {
    if (!Array.isArray(paths) || paths.length === 0 || disposed) return;
    showError('');
    try {
      const inspected = await invoke('media_inspect_images', { paths });
      if (disposed || !Array.isArray(inspected)) return;
      const seen = new Set(queue.map((q) => q.path.toLowerCase()));
      let added = 0;
      for (const info of inspected) {
        const key = String(info?.path || '').toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        queue.push(info);
        added += 1;
      }
      if (added === 0 && inspected.length === 0) {
        showError(t('imgConverter.noSupportedFiles'));
        return;
      }
      if (activeIndex >= queue.length) activeIndex = 0;
      lastReport = null;
      syncStageVisibility();
      syncControls();
      if (added > 0) schedulePreview(true);
    } catch (err) {
      showError(t('common.errorPrefix', { error: err }));
    }
  };

  const removeItemAt = (idx) => {
    queue.splice(idx, 1);
    if (activeIndex >= queue.length) activeIndex = Math.max(0, queue.length - 1);
    previewInfo = null;
    syncStageVisibility();
    if (queue.length > 0) schedulePreview(true);
  };

  const clearQueue = () => {
    queue = [];
    activeIndex = 0;
    lastReport = null;
    previewInfo = null;
    showError('');
    syncStageVisibility();
    syncResultBar();
  };

  const pickFiles = async () => {
    try {
      const paths = await invoke('media_pick_images');
      if (Array.isArray(paths) && paths.length > 0) await addPaths(paths);
    } catch (err) {
      showError(t('common.errorPrefix', { error: err }));
    }
  };

  const pickOutputDir = async () => {
    try {
      const picked = await invoke('media_pick_output_dir');
      if (picked && !disposed) {
        data.outputDir = picked;
        data.outputMode = 'folder';
        save();
        syncControls();
      }
    } catch (err) {
      showError(t('common.errorPrefix', { error: err }));
    }
  };

  const resetOptions = () => {
    data.rotate = 0;
    data.flipH = false;
    data.flipV = false;
    data.fitMode = 'original';
    data.targetW = null;
    data.targetH = null;
    data.scalePercent = null;
    data.noUpscale = true;
    data.bgMode = 'transparent';
    data.bgColor = '#ffffff';
    data.anchor = 'center';
    data.filter = 'lanczos3';
    data.quality = 88;
    data.suffix = '';
    save();
    syncControls();
    schedulePreview(true);
  };

  const runConvert = async () => {
    if (busy || queue.length === 0) return;
    busy = true;
    showError('');
    syncConvertBtn();
    try {
      const outDir = data.outputMode === 'folder' ? data.outputDir || defaultDir || null : null;
      const report = await invoke('media_convert_batch', {
        paths: queue.map((q) => q.path),
        options: buildOptionsPayload(),
        outputDir: outDir,
        suffix: String(data.suffix || ''),
      });
      if (disposed) return;
      lastReport = report;
      if (report?.failed?.length && report.convertedCount === 0) {
        showError(report.failed[0]);
      }
      syncResultBar();
    } catch (err) {
      if (!disposed) showError(t('common.errorPrefix', { error: err }));
    } finally {
      busy = false;
      if (!disposed) syncConvertBtn();
    }
  };

  emptyStage.addEventListener('click', (e) => {
    if (e.target === emptyPickBtn) return;
    pickFiles();
  });
  emptyPickBtn.addEventListener('click', () => pickFiles());

  const applyTranslations = () => {
    emptyTitle.textContent = t('imgConverter.emptyTitle');
    emptyPickBtn.textContent = t('imgConverter.pickFilesBtn');
    emptyFormats.textContent = t('imgConverter.supportedFormatsLine');
    rotLeftBtn.title = t('imgConverter.rotateLeftTitle');
    rotRightBtn.title = t('imgConverter.rotateRightTitle');
    flipHBtn.title = t('imgConverter.flipHTitle');
    flipVBtn.title = t('imgConverter.flipVTitle');
    addMoreBtn.title = t('imgConverter.addMoreTitle');
    clearAllBtn.title = t('imgConverter.clearAllTitle');
    tabFormatBtn.textContent = t('imgConverter.tabFormat');
    tabResizeBtn.textContent = t('imgConverter.tabResize');
    fmtLabel.textContent = t('imgConverter.formatLabel');
    moreBtn.textContent = t('imgConverter.moreFormatsBtn');
    qualLabel.textContent = t('imgConverter.qualityLabel');
    webpHint.textContent = t('imgConverter.qualityWebpLosslessHint');
    icoLabel.textContent = t('imgConverter.icoSizesLabel');
    icoAutoBtn.textContent = t('imgConverter.icoSizesAuto');
    ico256Btn.textContent = t('imgConverter.icoSizes256');
    saveLabel.textContent = t('imgConverter.saveWhereLabel');
    outAlongsideBtn.textContent = t('imgConverter.outAlongside');
    outFolderBtn.textContent = t('imgConverter.outChooseFolder');
    dirChangeBtn.textContent = t('imgConverter.changeDirBtn');
    suffixLabel.textContent = t('imgConverter.suffixLabel');
    suffixInput.placeholder = t('imgConverter.suffixPlaceholder');
    modeMeta.forEach(({ id, key }) => {
      modeBtns[id].labelEl.textContent = t(key);
    });
    presetLabel.textContent = t('imgConverter.presetsLabel');
    wSub.textContent = t('imgConverter.widthLabel');
    hSub.textContent = t('imgConverter.heightLabel');
    noUpscaleText.textContent = t('imgConverter.noUpscaleLabel');
    fillLabel.textContent = t('imgConverter.canvasFillLabel');
    fillTransBtn.textContent = t('imgConverter.fillTransparent');
    fillColorBtn.textContent = t('imgConverter.fillColor');
    anchorLabel.textContent = t('imgConverter.cropAnchorLabel');
    filterLabel.textContent = t('imgConverter.filterLabel');
    filterSharpBtn.textContent = t('imgConverter.filterSharp');
    filterPixelBtn.textContent = t('imgConverter.filterPixel');
    openFolderBtn.textContent = t('imgConverter.openFolderBtn');
    resetBtn.textContent = t('imgConverter.resetBtn');
    renderPresetOptions();
    syncControls();
    renderThumbs();
    renderMetaBar();
  };

  registerExternalDropTarget(widget.id, {
    widget,
    cardEl,
    dropzoneEl: root,
    addPaths: (paths) => addPaths(paths),
  });

  invoke('media_default_dirs')
    .then((dirs) => {
      if (disposed || !dirs) return;
      defaultDir = dirs.imageDir || '';
      syncControls();
    })
    .catch(() => {});

  const offLang = onLanguageChange(() => applyTranslations());
  applyTranslations();
  syncStageVisibility();

  controllers.set(widget.id, {
    dispose: () => {
      disposed = true;
      if (previewTimer !== null) clearTimeout(previewTimer);
      unregisterExternalDropTarget(widget.id);
      offLang?.();
    },
  });
}
