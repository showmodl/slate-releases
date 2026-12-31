import { t, onLanguageChange } from './i18n.js';
import { createChromeIconSvg } from './ui-icons.js';
import { attachHorizontalScroll } from './utils/horizontal-scroll.js';
import {
  hasCustomToolDir,
  hasGlobalDefaultExportDir,
  migrateLegacyToolDir,
  onExportPathsChange,
  resetToolExportDir,
  resolveExportDir,
  setToolExportDir,
  shortenDisplayPath,
} from './utils/export-paths.js';
import { registerExternalDropTarget, unregisterExternalDropTarget } from './widgets-extra.js';
import {
  registerModuleHandler,
  unregisterModuleHandler,
  sendFilesToModule,
} from './module-bridge.js';

export function openWithFiles(paths, opts = {}) {
  return sendFilesToModule('image-converter', paths, opts);
}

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
const LIMIT_PRESETS = [
  { kb: 250, label: '250 KB' },
  { kb: 500, label: '500 KB' },
  { kb: 1024, label: '1 MB' },
  { kb: 8192, label: '8 MB' },
];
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
  } else if (name === 'chevron-down') {
    path('M6 9l6 6 6-6');
  } else if (name === 'pipette') {
    path('m18 2 4 4');
    path('m17 7 3-3');
    path('M19 9 8.7 19.3a2.4 2.4 0 0 1-3.4 0l-.6-.6a2.4 2.4 0 0 1 0-3.4L15 5');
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
  const bgModeRaw = rawData?.bgMode;
  const bgMode = bgModeRaw === 'color' || bgModeRaw === 'blur' ? bgModeRaw : 'transparent';
  const sizeLimitMode = rawData?.sizeLimitMode === 'limit' ? 'limit' : 'quality';
  const rawKb = Math.round(Number(rawData?.targetMaxKb));
  const targetMaxKb = Number.isFinite(rawKb) && rawKb > 0 ? Math.min(50000, rawKb) : null;
  const padRaw = Math.round(Number(rawData?.paddingPx) || 0);
  const radRaw = Math.round(Number(rawData?.cornerRadiusPx) || 0);
  return {
    targetFormat: fmt,
    quality: clampQuality(rawData?.quality ?? 88),
    sizeLimitMode,
    targetMaxKb,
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
    bgMode,
    bgColor: normalizeHex(rawData?.bgColor),
    paddingPx: Math.max(0, Math.min(120, padRaw)),
    cornerRadiusPx: Math.max(0, Math.min(120, radRaw)),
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
  const rawData = widget.data;
  const hadExplicitMode = Boolean(rawData && rawData.outputMode);
  widget.data = normalizeImageConverterData(widget.data);
  const data = widget.data;
  const save = () => helpers?.save?.();
  if (data.outputDir) {
    migrateLegacyToolDir('imageStudio', data.outputDir);
    data.outputDir = '';
    save();
  }
  if (!hadExplicitMode && (hasCustomToolDir('imageStudio') || hasGlobalDefaultExportDir())) {
    data.outputMode = 'folder';
  }
  const cardEl = bodyEl.closest('.widget-card, .slate-tool-modal-card');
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
    paddingPx: Math.max(0, Math.min(120, Math.round(Number(data.paddingPx) || 0))),
    cornerRadiusPx: Math.max(0, Math.min(120, Math.round(Number(data.cornerRadiusPx) || 0))),
    targetMaxKb:
      data.targetFormat === 'jpeg' && data.sizeLimitMode === 'limit' && Number(data.targetMaxKb) > 0
        ? Math.round(Number(data.targetMaxKb))
        : null,
  });

  const effectiveOutDir = () => resolveExportDir('imageStudio', defaultDir).dir;

  // --- Root DOM ---
  const root = el('div', 'ic-root');

  // Empty state
  const emptyStage = el('div', 'ic-empty-stage');
  const emptyIcon = el('div', 'ic-empty-icon');
  emptyIcon.appendChild(createChromeIconSvg('upload', 20));
  const emptyTitle = el('div', 'ic-empty-title');
  const emptyHint = el('div', 'ic-empty-hint');
  const emptyActions = el('div', 'ic-empty-actions');
  const emptyPickBtn = el('button', 'ic-btn-primary');
  emptyPickBtn.type = 'button';
  emptyPickBtn.style.flex = '0 0 auto';
  emptyPickBtn.style.padding = '0 20px';
  const emptyPasteBtn = el('button', 'ic-btn-secondary ic-btn-copy');
  emptyPasteBtn.type = 'button';
  emptyPasteBtn.append(createChromeIconSvg('copy', 13), el('span', '', ''));
  const emptyPasteLabel = emptyPasteBtn.querySelector('span');
  emptyActions.append(emptyPickBtn, emptyPasteBtn);
  const emptyFormats = el('div', 'ic-empty-formats');
  emptyStage.append(emptyIcon, emptyTitle, emptyHint, emptyActions, emptyFormats);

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
  attachHorizontalScroll(thumbStrip);

  stageCol.append(previewWrap, metaBar, thumbStrip);

  // Right: 3 non-overlapping flex layers (head / scroll / foot)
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
  const fmtHead = el('div', 'ic-field-head');
  const fmtLabel = el('span', 'ic-label');
  const moreBtn = el('button', 'ic-more-toggle');
  moreBtn.type = 'button';
  const moreBtnLabel = el('span', 'ic-more-label');
  const moreBtnChev = el('span', 'ic-more-chev');
  moreBtnChev.appendChild(makeIcon('chevron-down', 12));
  moreBtn.append(moreBtnLabel, moreBtnChev);
  moreBtn.addEventListener('click', () => {
    moreFormatsOpen = !moreFormatsOpen;
    syncControls();
  });
  fmtHead.append(fmtLabel, moreBtn);

  const primaryRow = el('div', 'ic-format-grid-4');
  const fmtBtns = {};
  PRIMARY_FORMATS.forEach((fmt) => {
    const b = el('button', 'ic-chip', fmt.toUpperCase());
    b.type = 'button';
    b.addEventListener('click', () => setFormat(fmt));
    fmtBtns[fmt] = b;
    primaryRow.appendChild(b);
  });

  const secondaryRow = el('div', 'ic-format-grid-5');
  SECONDARY_FORMATS.forEach((fmt) => {
    const b = el('button', 'ic-chip is-sm', fmt.toUpperCase());
    b.type = 'button';
    b.addEventListener('click', () => setFormat(fmt));
    fmtBtns[fmt] = b;
    secondaryRow.appendChild(b);
  });
  fmtField.append(fmtHead, primaryRow, secondaryRow);

  // Quality / Size Limit (only for JPEG)
  const qualField = el('div', 'ic-field');
  const qualModeSwitch = el('div', 'slate-pill-switch ic-seg-full');
  const qualModeBtn = el('button', 'slate-pill-btn');
  qualModeBtn.type = 'button';
  const limitModeBtn = el('button', 'slate-pill-btn');
  limitModeBtn.type = 'button';
  qualModeBtn.addEventListener('click', () => {
    data.sizeLimitMode = 'quality';
    save();
    syncControls();
    schedulePreview();
  });
  limitModeBtn.addEventListener('click', () => {
    data.sizeLimitMode = 'limit';
    if (!data.targetMaxKb || data.targetMaxKb <= 0) data.targetMaxKb = 500;
    save();
    syncControls();
    schedulePreview();
  });
  qualModeSwitch.append(qualModeBtn, limitModeBtn);

  const qualSliderBox = el('div', 'ic-field');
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
  qualSliderBox.append(qualHead, qualRange);

  const limitBox = el('div', 'ic-field');
  const limitRow = el('div', 'ic-limit-row');
  const limitBtns = {};
  LIMIT_PRESETS.forEach(({ kb, label }) => {
    const b = el('button', 'ic-chip is-sm', label);
    b.type = 'button';
    b.addEventListener('click', () => {
      data.targetMaxKb = kb;
      data.sizeLimitMode = 'limit';
      save();
      syncControls();
      schedulePreview();
    });
    limitBtns[kb] = b;
    limitRow.appendChild(b);
  });
  const limitInput = document.createElement('input');
  limitInput.type = 'number';
  limitInput.min = '5';
  limitInput.max = '50000';
  limitInput.className = 'ic-input ic-limit-input';
  limitInput.addEventListener('input', () => {
    const n = Math.round(Number(limitInput.value));
    data.targetMaxKb = Number.isFinite(n) && n > 0 ? Math.min(50000, n) : null;
    data.sizeLimitMode = 'limit';
    save();
    syncLimitChips();
    schedulePreview();
  });
  limitRow.appendChild(limitInput);
  const limitWarnEl = el('div', 'ic-limit-warn');
  limitWarnEl.hidden = true;
  limitBox.append(limitRow, limitWarnEl);

  qualField.append(qualModeSwitch, qualSliderBox, limitBox);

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
    if (!effectiveOutDir()) await pickOutputDir();
    save();
    syncControls();
  });
  saveSwitch.append(outAlongsideBtn, outFolderBtn);

  const dirBar = el('div', 'ic-dir-bar');
  const dirText = el('span', 'ic-dir-text');
  const dirChangeBtn = el('button', 'ic-btn-mini');
  dirChangeBtn.type = 'button';
  dirChangeBtn.addEventListener('click', () => pickOutputDir());
  const dirResetBtn = el('button', 'ic-btn-mini ic-dir-reset-btn');
  dirResetBtn.type = 'button';
  dirResetBtn.hidden = true;
  dirResetBtn.appendChild(createChromeIconSvg('reset', 12));
  dirResetBtn.addEventListener('click', () => {
    resetToolExportDir('imageStudio');
    syncControls();
  });
  dirBar.append(dirText, dirChangeBtn, dirResetBtn);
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

  // Canvas fill (contain always, other modes only when paddingPx > 0; Blur only in contain)
  const fillField = el('div', 'ic-field');
  const fillLabel = el('span', 'ic-label');
  const fillSwitch = el('div', 'slate-pill-switch ic-seg-full');
  const fillTransBtn = el('button', 'slate-pill-btn');
  fillTransBtn.type = 'button';
  const fillColorBtn = el('button', 'slate-pill-btn');
  fillColorBtn.type = 'button';
  const fillBlurBtn = el('button', 'slate-pill-btn');
  fillBlurBtn.type = 'button';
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
  fillBlurBtn.addEventListener('click', () => {
    data.bgMode = 'blur';
    save();
    syncControls();
    schedulePreview();
  });
  fillSwitch.append(fillTransBtn, fillColorBtn, fillBlurBtn);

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
  const edgeBtn = el('button', 'ic-edge-btn');
  edgeBtn.type = 'button';
  const edgeDot = el('span', 'ic-edge-dot');
  const edgeText = el('span', '', '');
  edgeBtn.append(edgeDot, makeIcon('pipette', 11), edgeText);
  edgeBtn.addEventListener('click', () => {
    const item = getActiveItem();
    if (!item?.edgeColor) return;
    data.bgColor = normalizeHex(item.edgeColor);
    data.bgMode = 'color';
    save();
    syncControls();
    schedulePreview();
  });
  colorRow.appendChild(edgeBtn);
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

  // Collapsible Frame & Rounding spoiler (collapsed by default)
  const frameSpoiler = document.createElement('details');
  frameSpoiler.className = 'ic-spoiler';
  const frameSummary = document.createElement('summary');
  frameSummary.className = 'ic-spoiler-summary';
  const frameTitle = el('span', '', '');
  const frameRight = el('span', 'ic-spoiler-right');
  const frameBadge = el('span', 'ic-spoiler-badge');
  frameBadge.hidden = true;
  const frameChev = el('span', 'ic-spoiler-chev');
  frameChev.appendChild(makeIcon('chevron-down', 13));
  frameRight.append(frameBadge, frameChev);
  frameSummary.append(frameTitle, frameRight);

  const frameBody = el('div', 'ic-spoiler-body');
  const padHead = el('div', 'ic-field-head');
  const padLabel = el('span', 'ic-label');
  const padVal = el('span', 'ic-value');
  padHead.append(padLabel, padVal);
  const padRange = document.createElement('input');
  padRange.type = 'range';
  padRange.className = 'ic-range';
  padRange.min = '0';
  padRange.max = '120';
  padRange.step = '1';
  padRange.addEventListener('input', () => {
    data.paddingPx = Math.max(0, Math.min(120, Math.round(Number(padRange.value) || 0)));
    padVal.textContent = `${data.paddingPx} px`;
    syncFrameBadge();
    syncFillVisibility();
    schedulePreview();
  });
  padRange.addEventListener('change', () => save());

  const radHead = el('div', 'ic-field-head');
  const radLabel = el('span', 'ic-label');
  const radVal = el('span', 'ic-value');
  radHead.append(radLabel, radVal);
  const radRange = document.createElement('input');
  radRange.type = 'range';
  radRange.className = 'ic-range';
  radRange.min = '0';
  radRange.max = '120';
  radRange.step = '1';
  radRange.addEventListener('input', () => {
    data.cornerRadiusPx = Math.max(0, Math.min(120, Math.round(Number(radRange.value) || 0)));
    radVal.textContent = `${data.cornerRadiusPx} px`;
    syncFrameBadge();
    schedulePreview();
  });
  radRange.addEventListener('change', () => save());

  frameBody.append(padHead, padRange, radHead, radRange);
  frameSpoiler.append(frameSummary, frameBody);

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
    frameSpoiler,
    filterField,
  );

  tabBody.append(tabsWrap, formatPane, resizePane);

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
  const copyBtn = el('button', 'ic-btn-secondary ic-btn-copy');
  copyBtn.type = 'button';
  copyBtn.append(createChromeIconSvg('copy', 13), el('span', 'ic-copy-label', ''));
  const copyBtnLabel = copyBtn.querySelector('span');
  copyBtn.addEventListener('click', () => runCopyToClipboard());
  const resetBtn = el('button', 'ic-btn-secondary ic-btn-reset');
  resetBtn.type = 'button';
  resetBtn.appendChild(makeIcon('reset', 14));
  resetBtn.addEventListener('click', () => resetOptions());
  footer.append(convertBtn, copyBtn, resetBtn);

  const controlsFoot = el('div', 'ic-controls-foot');
  controlsFoot.append(resultBar, errorBar, footer);
  controlsCol.append(tabBody, controlsFoot);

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

  const syncLimitChips = () => {
    LIMIT_PRESETS.forEach(({ kb }) => {
      limitBtns[kb].classList.toggle('is-active', Number(data.targetMaxKb) === kb);
    });
  };

  const syncFrameBadge = () => {
    const parts = [];
    if (data.paddingPx > 0) parts.push(`+${data.paddingPx} px`);
    if (data.cornerRadiusPx > 0) parts.push(`R${data.cornerRadiusPx}`);
    frameBadge.hidden = parts.length === 0;
    frameBadge.textContent = parts.join(' · ');
  };

  const syncFillVisibility = () => {
    const isContain = data.fitMode === 'contain';
    fillField.hidden = !(isContain || data.paddingPx > 0);
    fillBlurBtn.hidden = !isContain;
    if (!isContain && data.bgMode === 'blur') {
      data.bgMode = 'transparent';
      fillTransBtn.classList.add('is-active');
      fillBlurBtn.classList.remove('is-active');
      colorRow.hidden = true;
    }
  };

  const syncMoreBtnLabel = () => {
    moreBtnLabel.textContent = moreFormatsOpen
      ? t('imgConverter.collapseFormats')
      : t('imgConverter.moreFormatsCount', { count: SECONDARY_FORMATS.length });
    moreBtn.classList.toggle('is-open', moreFormatsOpen);
    moreBtn.setAttribute('aria-expanded', String(moreFormatsOpen));
  };

  const syncEdgeBtn = () => {
    const item = getActiveItem();
    const hex = item?.edgeColor || '';
    edgeBtn.disabled = !hex;
    edgeDot.style.background = hex || 'transparent';
    edgeBtn.title = hex
      ? `${t('imgConverter.edgeColorTooltip')} (${hex})`
      : t('imgConverter.edgeColorTooltip');
  };

  const syncLimitWarning = () => {
    const show =
      data.targetFormat === 'jpeg' &&
      data.sizeLimitMode === 'limit' &&
      Boolean(previewInfo?.targetSizeExceeded);
    limitWarnEl.hidden = !show;
    if (show) {
      limitWarnEl.textContent = t('imgConverter.limitExceededHint', {
        min: formatBytes(previewInfo.estimatedBytes),
      });
    }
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
        el(
          'span',
          '',
          `${previewInfo.outWidth} × ${previewInfo.outHeight} · ~${formatBytes(previewInfo.estimatedBytes)}${
            data.targetFormat === 'jpeg' &&
            data.sizeLimitMode === 'limit' &&
            previewInfo.chosenQuality
              ? ` · Q${previewInfo.chosenQuality}`
              : ''
          }`,
        ),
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
        syncEdgeBtn();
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
    copyBtn.disabled = busy || queue.length === 0;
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
    syncMoreBtnLabel();
    secondaryRow.hidden = !moreFormatsOpen;

    const isJpeg = data.targetFormat === 'jpeg';
    const isLimitMode = data.sizeLimitMode === 'limit';
    qualField.hidden = !isJpeg;
    qualModeBtn.classList.toggle('is-active', !isLimitMode);
    limitModeBtn.classList.toggle('is-active', isLimitMode);
    qualSliderBox.hidden = !isJpeg || isLimitMode;
    limitBox.hidden = !isJpeg || !isLimitMode;
    qualRange.value = String(data.quality);
    qualVal.textContent = `${data.quality}%`;
    if (document.activeElement !== limitInput) {
      limitInput.value = data.targetMaxKb ? String(data.targetMaxKb) : '';
    }
    syncLimitChips();
    syncLimitWarning();
    webpHint.hidden = data.targetFormat !== 'webp';
    icoField.hidden = data.targetFormat !== 'ico';
    icoAutoBtn.classList.toggle('is-active', data.icoMode !== '256');
    ico256Btn.classList.toggle('is-active', data.icoMode === '256');

    const isFolder = data.outputMode === 'folder';
    outAlongsideBtn.classList.toggle('is-active', !isFolder);
    outFolderBtn.classList.toggle('is-active', isFolder);
    dirBar.hidden = !isFolder;
    const shownDir = effectiveOutDir();
    dirText.textContent = shownDir ? shortenDisplayPath(shownDir, 34) : '—';
    dirText.title = shownDir;
    dirResetBtn.hidden = !hasCustomToolDir('imageStudio');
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
    syncFillVisibility();
    anchorField.hidden = !isCover;
    filterField.hidden = isOrig;

    if (document.activeElement !== wInput) wInput.value = data.targetW ? String(data.targetW) : '';
    if (document.activeElement !== hInput) hInput.value = data.targetH ? String(data.targetH) : '';
    linkSwapBtn.replaceChildren(makeIcon(isResize ? (data.lockAspect ? 'lock' : 'unlock') : 'swap', 13));
    linkSwapBtn.classList.toggle('is-active', isResize && data.lockAspect);
    linkSwapBtn.title = t(isResize ? 'imgConverter.lockAspectTitle' : 'imgConverter.swapDimsTitle');

    noUpscaleCheck.checked = Boolean(data.noUpscale);
    fillTransBtn.classList.toggle('is-active', data.bgMode === 'transparent');
    fillColorBtn.classList.toggle('is-active', data.bgMode === 'color');
    fillBlurBtn.classList.toggle('is-active', data.bgMode === 'blur');
    colorRow.hidden = data.bgMode !== 'color';
    syncSwatches();
    syncEdgeBtn();
    padRange.value = String(data.paddingPx);
    padVal.textContent = `${data.paddingPx} px`;
    radRange.value = String(data.cornerRadiusPx);
    radVal.textContent = `${data.cornerRadiusPx} px`;
    syncFrameBadge();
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
      syncEdgeBtn();
    } else {
      previewImg.removeAttribute('src');
      previewInfo = null;
      metaStats.replaceChildren();
      syncEdgeBtn();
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
        syncLimitWarning();
      } catch {
        // Keep last preview frame on transient error
      } finally {
        if (!disposed && seq === previewSeq) previewWrap.classList.remove('is-loading');
      }
    };
    if (immediate) run();
    else previewTimer = setTimeout(run, 180);
  };

  const addPaths = async (paths, opts = {}) => {
    if (!Array.isArray(paths) || paths.length === 0 || disposed) return;
    showError('');
    try {
      const inspected = await invoke('media_inspect_images', { paths });
      if (disposed || !Array.isArray(inspected)) return;
      const seen = new Set(queue.map((q) => q.path.toLowerCase()));
      const prevLen = queue.length;
      let added = 0;
      let firstMatchedIdx = -1;
      for (const info of inspected) {
        const key = String(info?.path || '').toLowerCase();
        if (!key) continue;
        if (seen.has(key)) {
          if (firstMatchedIdx < 0) {
            firstMatchedIdx = queue.findIndex((q) => q.path.toLowerCase() === key);
          }
          continue;
        }
        seen.add(key);
        if (firstMatchedIdx < 0) firstMatchedIdx = queue.length;
        queue.push(info);
        added += 1;
      }
      if (added === 0 && inspected.length === 0) {
        showError(t('imgConverter.noSupportedFiles'));
        return;
      }
      if (opts?.selectAdded && firstMatchedIdx >= 0) {
        activeIndex = firstMatchedIdx;
      } else if (activeIndex >= queue.length) {
        activeIndex = prevLen < queue.length ? prevLen : 0;
      }
      lastReport = null;
      syncStageVisibility();
      syncControls();
      if (added > 0 || opts?.selectAdded) schedulePreview(true);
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
        setToolExportDir('imageStudio', picked);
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
    data.paddingPx = 0;
    data.cornerRadiusPx = 0;
    data.sizeLimitMode = 'quality';
    data.targetMaxKb = null;
    data.anchor = 'center';
    data.filter = 'lanczos3';
    data.quality = 88;
    data.suffix = '';
    save();
    syncControls();
    schedulePreview(true);
  };

  let lastPasteAt = 0;
  let pasteFallbackTimer = null;

  const isTypingTarget = (node) => {
    if (!node || !(node instanceof HTMLElement)) return false;
    const tag = node.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    return node.isContentEditable;
  };

  const canHandleShortcutPaste = () => {
    if (disposed || !root.isConnected) return false;
    if (document.querySelector('.slate-tour-overlay')) return false;
    const ownOverlay = root.closest('.slate-modal-overlay');
    const activeOverlay = document.querySelector('.slate-modal-overlay');
    if (activeOverlay && activeOverlay !== ownOverlay) return false;
    return !isTypingTarget(document.activeElement);
  };

  const pasteFromNativeClipboard = async ({ silentEmpty = false } = {}) => {
    if (disposed) return false;
    showError('');
    try {
      const savedPath = await invoke('media_paste_clipboard_image');
      if (disposed) return false;
      if (!savedPath) {
        if (!silentEmpty) showError(t('imgConverter.clipboardEmptyErr'));
        return false;
      }
      await addPaths([savedPath]);
      return true;
    } catch (err) {
      if (!silentEmpty) showError(t('common.errorPrefix', { error: err }));
      return false;
    }
  };

  const onPasteEvent = async (e) => {
    if (!canHandleShortcutPaste()) return;
    const items = e.clipboardData?.items;
    if (items && items.length > 0) {
      for (const item of items) {
        if (item.type && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (!file) continue;
          e.preventDefault();
          lastPasteAt = Date.now();
          if (pasteFallbackTimer !== null) {
            clearTimeout(pasteFallbackTimer);
            pasteFallbackTimer = null;
          }
          try {
            const buf = new Uint8Array(await file.arrayBuffer());
            const tempPath = await invoke('media_save_temp_bytes', {
              bytes: Array.from(buf),
              name: file.name || 'clipboard.png',
            });
            if (tempPath && !disposed) await addPaths([tempPath]);
          } catch (err) {
            showError(t('common.errorPrefix', { error: err }));
          }
          return;
        }
      }
    }
    if (Date.now() - lastPasteAt < 120) return;
    lastPasteAt = Date.now();
    await pasteFromNativeClipboard({ silentEmpty: true });
  };

  const onKeyDownPaste = (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    if (e.code !== 'KeyV') return;
    if (!canHandleShortcutPaste()) return;
    if (pasteFallbackTimer !== null) clearTimeout(pasteFallbackTimer);
    pasteFallbackTimer = setTimeout(() => {
      pasteFallbackTimer = null;
      if (Date.now() - lastPasteAt < 120) return;
      lastPasteAt = Date.now();
      pasteFromNativeClipboard({ silentEmpty: true });
    }, 40);
  };

  const runCopyToClipboard = async () => {
    const item = getActiveItem();
    if (busy || !item) return;
    busy = true;
    showError('');
    syncConvertBtn();
    try {
      await invoke('media_copy_result_to_clipboard', {
        path: item.path,
        options: buildOptionsPayload(),
      });
    } catch (err) {
      if (!disposed) showError(t('common.errorPrefix', { error: err }));
    } finally {
      busy = false;
      if (!disposed) syncConvertBtn();
    }
  };

  const runConvert = async () => {
    if (busy || queue.length === 0) return;
    busy = true;
    showError('');
    syncConvertBtn();
    try {
      const outDir = data.outputMode === 'folder' ? (effectiveOutDir() || null) : null;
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
    if (emptyActions.contains(e.target)) return;
    pickFiles();
  });
  emptyPickBtn.addEventListener('click', () => pickFiles());
  emptyPasteBtn.addEventListener('click', () => pasteFromNativeClipboard({ silentEmpty: false }));
  window.addEventListener('paste', onPasteEvent);
  window.addEventListener('keydown', onKeyDownPaste);

  const applyTranslations = () => {
    emptyTitle.textContent = t('imgConverter.emptyTitle');
    emptyHint.textContent = t('imgConverter.emptyHint');
    emptyPickBtn.textContent = t('imgConverter.pickFilesBtn');
    emptyPasteLabel.textContent = t('imgConverter.pasteClipboardBtn');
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
    syncMoreBtnLabel();
    qualModeBtn.textContent = t('imgConverter.modeQuality');
    limitModeBtn.textContent = t('imgConverter.modeSizeLimit');
    qualLabel.textContent = t('imgConverter.qualityLabel');
    limitInput.placeholder = t('imgConverter.limitKbPlaceholder');
    webpHint.textContent = t('imgConverter.qualityWebpLosslessHint');
    icoLabel.textContent = t('imgConverter.icoSizesLabel');
    icoAutoBtn.textContent = t('imgConverter.icoSizesAuto');
    ico256Btn.textContent = t('imgConverter.icoSizes256');
    saveLabel.textContent = t('imgConverter.saveWhereLabel');
    outAlongsideBtn.textContent = t('imgConverter.outAlongside');
    outFolderBtn.textContent = t('imgConverter.outChooseFolder');
    dirChangeBtn.textContent = t('imgConverter.changeDirBtn');
    dirResetBtn.title = t('exportPaths.resetToolTooltip');
    dirResetBtn.setAttribute('aria-label', t('exportPaths.resetToolTooltip'));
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
    fillBlurBtn.textContent = t('imgConverter.fillBlur');
    edgeText.textContent = t('imgConverter.edgeColorBtn');
    frameTitle.textContent = t('imgConverter.frameSpoilerTitle');
    padLabel.textContent = t('imgConverter.paddingLabel');
    radLabel.textContent = t('imgConverter.radiusLabel');
    anchorLabel.textContent = t('imgConverter.cropAnchorLabel');
    filterLabel.textContent = t('imgConverter.filterLabel');
    filterSharpBtn.textContent = t('imgConverter.filterSharp');
    filterPixelBtn.textContent = t('imgConverter.filterPixel');
    openFolderBtn.textContent = t('imgConverter.openFolderBtn');
    copyBtnLabel.textContent = t('imgConverter.copyBtn');
    copyBtn.title = t('imgConverter.copyBtnTitle');
    copyBtn.setAttribute('aria-label', t('imgConverter.copyBtnTitle'));
    resetBtn.title = t('imgConverter.resetSettingsTitle');
    resetBtn.setAttribute('aria-label', t('imgConverter.resetSettingsTitle'));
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
  registerModuleHandler('image-converter', widget.id, {
    openWithFiles: (paths) => addPaths(paths, { selectAdded: true }),
  });

  invoke('media_default_dirs')
    .then((dirs) => {
      if (disposed || !dirs) return;
      defaultDir = dirs.imageDir || '';
      syncControls();
    })
    .catch(() => {});

  const offExportPaths = onExportPathsChange(() => {
    if (!disposed) syncControls();
  });

  const offLang = onLanguageChange(() => applyTranslations());
  applyTranslations();
  syncStageVisibility();

  controllers.set(widget.id, {
    dispose: () => {
      disposed = true;
      if (previewTimer !== null) clearTimeout(previewTimer);
      if (pasteFallbackTimer !== null) clearTimeout(pasteFallbackTimer);
      window.removeEventListener('paste', onPasteEvent);
      window.removeEventListener('keydown', onKeyDownPaste);
      unregisterExternalDropTarget(widget.id);
      unregisterModuleHandler(widget.id);
      offExportPaths?.();
      offLang?.();
      root.querySelectorAll('img[src]').forEach((img) => {
        if (img.src.startsWith('blob:')) {
          try {
            URL.revokeObjectURL(img.src);
          } catch {
            // ignore
          }
        }
        img.removeAttribute('src');
      });
      previewImg.removeAttribute('src');
      queue.length = 0;
      previewInfo = null;
      lastReport = null;
      bodyEl.replaceChildren();
    },
  });
}
