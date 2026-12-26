import { t, onLanguageChange } from './i18n.js';
import { createChromeIconSvg } from './ui-icons.js';
import { registerExternalDropTarget, unregisterExternalDropTarget } from './widgets-extra.js';

const controllers = new Map();
const VALID_FORMATS = new Set(['webp', 'jpg', 'png']);
const VALID_MAX_DIMS = [null, 1920, 1280, 800];

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function clampQuality(val) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return 85;
  return Math.max(40, Math.min(100, n));
}

function normalizeMaxDim(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return null;
  return VALID_MAX_DIMS.includes(n) ? n : null;
}

export function normalizeImageConverterData(rawData) {
  const fmtRaw = typeof rawData?.targetFormat === 'string' ? rawData.targetFormat.toLowerCase() : 'webp';
  return {
    targetFormat: VALID_FORMATS.has(fmtRaw) ? fmtRaw : 'webp',
    quality: clampQuality(rawData?.quality ?? 85),
    maxDimension: normalizeMaxDim(rawData?.maxDimension),
    stripExif: typeof rawData?.stripExif === 'boolean' ? rawData.stripExif : true,
    outputMode: rawData?.outputMode === 'alongside' ? 'alongside' : 'folder',
    outputDir: typeof rawData?.outputDir === 'string' ? rawData.outputDir : '',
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
  let defaultDir = '';
  let lastReport = null;
  let busy = false;
  let disposed = false;

  const root = el('div', 'mt-root');

  const panel = el('div', 'mt-panel');
  const head = el('div', 'mt-section-head');
  const titleEl = el('div', 'mt-section-title');
  const headActions = el('div', 'mt-head-actions');
  const pickBtn = el('button', 'mt-mini-btn');
  pickBtn.type = 'button';
  const clearBtn = el('button', 'mt-mini-btn');
  clearBtn.type = 'button';
  headActions.append(pickBtn, clearBtn);
  head.append(titleEl, headActions);

  const dropzone = el('div', 'mt-dropzone');
  dropzone.appendChild(createChromeIconSvg('upload', 15));
  const dropHint = el('span');
  dropzone.appendChild(dropHint);

  const listEl = el('div', 'mt-list');
  panel.append(head, dropzone, listEl);

  const controls = el('div', 'mt-controls-box');

  // Target format pill switcher
  const fmtRow = el('div', 'mt-param-row');
  const fmtLabel = el('span', 'mt-param-label');
  const fmtSwitch = el('div', 'slate-pill-switch mt-seg-row');
  const fmtBtns = ['webp', 'jpg', 'png'].map((fmt) => {
    const b = el('button', 'slate-pill-btn', fmt.toUpperCase());
    b.type = 'button';
    b.dataset.fmt = fmt;
    b.addEventListener('click', () => {
      data.targetFormat = fmt;
      helpers?.save?.();
      syncControls();
    });
    fmtSwitch.appendChild(b);
    return b;
  });
  fmtRow.append(fmtLabel, fmtSwitch);

  // Quality slider
  const qualRow = el('div', 'mt-param-row');
  const qualHead = el('div', 'mt-param-head');
  const qualLabel = el('span', 'mt-param-label');
  const qualVal = el('span', 'mt-slider-val');
  qualHead.append(qualLabel, qualVal);
  const qualInput = document.createElement('input');
  qualInput.type = 'range';
  qualInput.min = '40';
  qualInput.max = '100';
  qualInput.step = '1';
  qualInput.value = String(data.quality);
  const qualHint = el('span', 'mt-slider-hint');
  qualInput.addEventListener('input', () => {
    data.quality = clampQuality(qualInput.value);
    syncQualitySlider();
  });
  qualInput.addEventListener('change', () => {
    data.quality = clampQuality(qualInput.value);
    helpers?.save?.();
  });
  qualRow.append(qualHead, qualInput, qualHint);

  // Max dimension pill switcher
  const dimRow = el('div', 'mt-param-row');
  const dimLabel = el('span', 'mt-param-label');
  const dimSwitch = el('div', 'slate-pill-switch mt-seg-row');
  const dimBtns = VALID_MAX_DIMS.map((dim) => {
    const b = el('button', 'slate-pill-btn');
    b.type = 'button';
    b.dataset.dim = dim == null ? 'orig' : String(dim);
    b.addEventListener('click', () => {
      data.maxDimension = dim;
      helpers?.save?.();
      syncControls();
    });
    dimSwitch.appendChild(b);
    return { dim, btn: b };
  });
  dimRow.append(dimLabel, dimSwitch);

  // EXIF checkbox
  const exifLabel = el('label', 'mt-check-row');
  const exifCheck = document.createElement('input');
  exifCheck.type = 'checkbox';
  exifCheck.checked = Boolean(data.stripExif);
  const exifText = el('span');
  exifCheck.addEventListener('change', () => {
    data.stripExif = exifCheck.checked;
    helpers?.save?.();
  });
  exifLabel.append(exifCheck, exifText);

  // Output mode pill switcher
  const outSwitch = el('div', 'slate-pill-switch mt-seg-row');
  const outAlongsideBtn = el('button', 'slate-pill-btn');
  outAlongsideBtn.type = 'button';
  const outFolderBtn = el('button', 'slate-pill-btn');
  outFolderBtn.type = 'button';
  outAlongsideBtn.addEventListener('click', () => {
    data.outputMode = 'alongside';
    helpers?.save?.();
    syncControls();
  });
  outFolderBtn.addEventListener('click', () => {
    data.outputMode = 'folder';
    helpers?.save?.();
    syncControls();
  });
  outSwitch.append(outAlongsideBtn, outFolderBtn);

  const dirRow = el('div', 'mt-dir-row');
  const dirLabel = el('span', 'mt-dir-label');
  const dirPath = el('span', 'mt-dir-path');
  const changeDirBtn = el('button', 'mt-mini-btn');
  changeDirBtn.type = 'button';
  dirRow.append(dirLabel, dirPath, changeDirBtn);

  controls.append(fmtRow, qualRow, dimRow, exifLabel, outSwitch, dirRow);

  const errorEl = el('div', 'mt-feedback');
  errorEl.hidden = true;

  const resultCard = el('div', 'mt-result-card');
  resultCard.hidden = true;
  const resultInfo = el('div', 'mt-result-info');
  const resultTitle = el('div', 'mt-result-title');
  const resultSub = el('div', 'mt-result-sub');
  resultInfo.append(resultTitle, resultSub);
  const openOutBtn = el('button', 'mt-mini-btn');
  openOutBtn.type = 'button';
  resultCard.append(resultInfo, openOutBtn);

  const convertBtn = el('button', 'mt-primary-btn');
  convertBtn.type = 'button';

  root.append(panel, controls, errorEl, resultCard, convertBtn);
  bodyEl.replaceChildren(root);

  const showError = (msg) => {
    if (!msg) {
      errorEl.hidden = true;
      errorEl.textContent = '';
      return;
    }
    errorEl.textContent = msg;
    errorEl.hidden = false;
  };

  const syncQualitySlider = () => {
    qualInput.value = String(data.quality);
    const pct = ((data.quality - 40) / 60) * 100;
    qualInput.style.setProperty('--slate-range-pct', `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`);
    qualVal.textContent = `${data.quality}%`;
  };

  const effectiveOutDir = () => data.outputDir || defaultDir || '';

  const renderQueue = () => {
    listEl.replaceChildren();
    clearBtn.hidden = queue.length === 0;
    convertBtn.disabled = busy || queue.length === 0;
    convertBtn.textContent = busy
      ? t('imgConverter.converting')
      : queue.length > 0
        ? t('imgConverter.convertBtn', { count: queue.length })
        : t('imgConverter.convertBtnEmpty');

    if (queue.length === 0) {
      listEl.appendChild(el('div', 'mt-empty', t('imgConverter.emptyQueue')));
      return;
    }

    for (const item of queue) {
      const row = el('div', 'mt-item-row');
      const icon = el('span', 'mt-item-icon');
      icon.appendChild(createChromeIconSvg('image', 14));
      const meta = el('div', 'mt-item-meta');
      meta.append(
        el('div', 'mt-item-name', item.name),
        el('div', 'mt-item-sub', `${item.format} · ${item.width}×${item.height} · ${formatBytes(item.sizeBytes)}`),
      );
      meta.title = item.path;
      const acts = el('div', 'mt-item-actions');
      const rmBtn = el('button', 'mt-icon-btn is-danger');
      rmBtn.type = 'button';
      rmBtn.title = t('imgConverter.removeTitle');
      rmBtn.appendChild(createChromeIconSvg('close', 12));
      rmBtn.addEventListener('click', () => {
        queue = queue.filter((q) => q.path !== item.path);
        renderQueue();
      });
      acts.appendChild(rmBtn);
      row.append(icon, meta, acts);
      listEl.appendChild(row);
    }
  };

  const renderResult = () => {
    if (!lastReport) {
      resultCard.hidden = true;
      return;
    }
    resultCard.hidden = false;
    const before = Number(lastReport.totalBeforeBytes) || 0;
    const after = Number(lastReport.totalAfterBytes) || 0;
    const deltaPct = before > 0 ? Math.round(((after - before) / before) * 100) : 0;
    const sign = deltaPct > 0 ? '+' : '';
    resultTitle.textContent = lastReport.failed?.length
      ? t('imgConverter.resultPartial', { ok: lastReport.convertedCount, fail: lastReport.failed.length })
      : t('imgConverter.resultDone', { count: lastReport.convertedCount });
    resultSub.textContent = `${formatBytes(before)} → ${formatBytes(after)} (${sign}${deltaPct}%)`;
  };

  const syncControls = () => {
    for (const b of fmtBtns) {
      b.classList.toggle('is-active', b.dataset.fmt === data.targetFormat);
    }
    const isPng = data.targetFormat === 'png';
    const isWebp = data.targetFormat === 'webp';
    qualRow.classList.toggle('is-dimmed', isPng || isWebp);
    qualHint.textContent = isPng
      ? t('imgConverter.qualityPngHint')
      : isWebp
        ? t('imgConverter.qualityWebpLosslessHint')
        : '';
    qualHint.hidden = !qualHint.textContent;
    syncQualitySlider();

    for (const { dim, btn } of dimBtns) {
      btn.classList.toggle('is-active', data.maxDimension === dim);
      btn.textContent = dim == null ? t('imgConverter.dimOriginal') : `${dim}px`;
    }

    exifCheck.checked = Boolean(data.stripExif);
    const isFolder = data.outputMode !== 'alongside';
    outAlongsideBtn.classList.toggle('is-active', !isFolder);
    outFolderBtn.classList.toggle('is-active', isFolder);
    dirRow.hidden = !isFolder;
    const shownDir = effectiveOutDir();
    dirPath.textContent = shownDir || '—';
    dirPath.title = shownDir;
  };

  const applyTranslations = () => {
    titleEl.textContent = t('imgConverter.queueTitle');
    pickBtn.textContent = t('imgConverter.pickBtn');
    clearBtn.textContent = t('imgConverter.clearBtn');
    dropHint.textContent = t('imgConverter.dropHint');
    fmtLabel.textContent = t('imgConverter.formatLabel');
    qualLabel.textContent = t('imgConverter.qualityLabel');
    dimLabel.textContent = t('imgConverter.maxSizeLabel');
    exifText.textContent = t('imgConverter.stripExifLabel');
    outAlongsideBtn.textContent = t('imgConverter.outAlongside');
    outFolderBtn.textContent = t('imgConverter.outFolder');
    dirLabel.textContent = t('imgConverter.outDirLabel');
    changeDirBtn.textContent = t('imgConverter.changeDirBtn');
    openOutBtn.textContent = t('imgConverter.openFolderBtn');
    syncControls();
    renderQueue();
    renderResult();
  };

  const addPaths = async (paths) => {
    if (!Array.isArray(paths) || paths.length === 0 || disposed) return;
    showError('');
    try {
      const inspected = await invoke('img_inspect_files', { paths });
      if (disposed || !Array.isArray(inspected)) return;
      const existing = new Set(queue.map((q) => q.path.toLowerCase()));
      let added = 0;
      for (const info of inspected) {
        const key = String(info.path || '').toLowerCase();
        if (!key || existing.has(key)) continue;
        existing.add(key);
        queue.push(info);
        added += 1;
      }
      if (added === 0 && inspected.length === 0) {
        showError(t('imgConverter.noSupportedFiles'));
      }
      renderQueue();
    } catch (err) {
      showError(t('common.errorPrefix', { error: err }));
    }
  };

  pickBtn.addEventListener('click', async () => {
    try {
      const paths = await invoke('media_pick_images');
      if (Array.isArray(paths) && paths.length > 0) await addPaths(paths);
    } catch (err) {
      showError(t('common.errorPrefix', { error: err }));
    }
  });

  dropzone.addEventListener('click', () => pickBtn.click());

  clearBtn.addEventListener('click', () => {
    queue = [];
    lastReport = null;
    showError('');
    renderQueue();
    renderResult();
  });

  changeDirBtn.addEventListener('click', async () => {
    try {
      const picked = await invoke('media_pick_output_dir');
      if (picked && !disposed) {
        data.outputDir = picked;
        data.outputMode = 'folder';
        helpers?.save?.();
        syncControls();
      }
    } catch (err) {
      showError(t('common.errorPrefix', { error: err }));
    }
  });

  openOutBtn.addEventListener('click', async () => {
    const dir = lastReport?.outputDir || effectiveOutDir();
    if (!dir) return;
    try {
      await invoke('media_open_folder', { path: dir });
    } catch (err) {
      showError(t('common.errorPrefix', { error: err }));
    }
  });

  convertBtn.addEventListener('click', async () => {
    if (busy || queue.length === 0) return;
    busy = true;
    showError('');
    renderQueue();
    try {
      const report = await invoke('img_convert_batch', {
        req: {
          paths: queue.map((q) => q.path),
          targetFormat: data.targetFormat,
          quality: data.quality,
          maxDimension: data.maxDimension,
          stripExif: Boolean(data.stripExif),
          outputMode: data.outputMode,
          outputDir: data.outputMode === 'folder' ? effectiveOutDir() || null : null,
        },
      });
      if (disposed) return;
      lastReport = report;
      if (report?.failed?.length && report.convertedCount === 0) {
        showError(report.failed[0]);
      }
      renderResult();
    } catch (err) {
      if (!disposed) showError(t('common.errorPrefix', { error: err }));
    } finally {
      busy = false;
      if (!disposed) renderQueue();
    }
  });

  registerExternalDropTarget(widget.id, {
    widget,
    cardEl,
    dropzoneEl: dropzone,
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

  controllers.set(widget.id, {
    dispose: () => {
      disposed = true;
      unregisterExternalDropTarget(widget.id);
      offLang?.();
    },
  });
}
