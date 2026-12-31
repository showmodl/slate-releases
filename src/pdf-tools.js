import { t, onLanguageChange } from './i18n.js';
import { createChromeIconSvg } from './ui-icons.js';
import {
  hasCustomToolDir,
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
  return sendFilesToModule('pdf-tools', paths, opts);
}

const controllers = new Map();
const VALID_TABS = new Set(['images', 'merge', 'extract']);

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
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

export function normalizePdfToolsData(rawData) {
  const tab = typeof rawData?.activeTab === 'string' && VALID_TABS.has(rawData.activeTab)
    ? rawData.activeTab
    : 'images';
  return {
    activeTab: tab,
    pageMode: rawData?.pageMode === 'original' ? 'original' : 'a4',
    splitIndividual: Boolean(rawData?.splitIndividual),
    outputDir: typeof rawData?.outputDir === 'string' ? rawData.outputDir : '',
  };
}

export function cleanupPdfToolsWidget(widgetId) {
  const ctrl = controllers.get(widgetId);
  if (ctrl) {
    ctrl.dispose();
    controllers.delete(widgetId);
  }
}

export function renderPdfToolsBody(bodyEl, widget, _state, helpers) {
  cleanupPdfToolsWidget(widget.id);
  widget.data = normalizePdfToolsData(widget.data);
  const data = widget.data;
  if (data.outputDir) {
    migrateLegacyToolDir('pdfTools', data.outputDir);
    data.outputDir = '';
    helpers?.save?.();
  }
  const cardEl = bodyEl.closest('.widget-card, .slate-tool-modal-card');
  const invoke = helpers?.invoke || ((cmd, args) => window.__TAURI__?.core?.invoke?.(cmd, args));

  let imageQueue = [];
  let pdfQueue = [];
  let extractDoc = null;
  let defaultDir = '';
  let lastResult = null;
  let busy = false;
  let disposed = false;

  const root = el('div', 'mt-root');

  // 3-mode unified capsule switcher
  const tabsBar = el('div', 'slate-pill-switch mt-tabs-3');
  const tabImagesBtn = el('button', 'slate-pill-btn');
  tabImagesBtn.type = 'button';
  const tabMergeBtn = el('button', 'slate-pill-btn');
  tabMergeBtn.type = 'button';
  const tabExtractBtn = el('button', 'slate-pill-btn');
  tabExtractBtn.type = 'button';
  tabsBar.append(tabImagesBtn, tabMergeBtn, tabExtractBtn);

  // --- Tab 1: Images to PDF ---
  const imgPanel = el('div', 'mt-panel');
  const imgHead = el('div', 'mt-section-head');
  const imgTitle = el('div', 'mt-section-title');
  const imgActs = el('div', 'mt-head-actions');
  const imgPickBtn = el('button', 'mt-mini-btn');
  imgPickBtn.type = 'button';
  const imgClearBtn = el('button', 'mt-mini-btn');
  imgClearBtn.type = 'button';
  imgActs.append(imgPickBtn, imgClearBtn);
  imgHead.append(imgTitle, imgActs);

  const imgDrop = el('div', 'mt-dropzone');
  imgDrop.appendChild(createChromeIconSvg('upload', 15));
  const imgDropHint = el('span');
  imgDrop.appendChild(imgDropHint);

  const imgList = el('div', 'mt-list');

  const pageModeSwitch = el('div', 'slate-pill-switch mt-seg-row');
  const modeA4Btn = el('button', 'slate-pill-btn');
  modeA4Btn.type = 'button';
  const modeOrigBtn = el('button', 'slate-pill-btn');
  modeOrigBtn.type = 'button';
  pageModeSwitch.append(modeA4Btn, modeOrigBtn);

  const imgNameInput = el('input', 'mt-text-input');
  imgNameInput.type = 'text';
  imgNameInput.maxLength = 100;

  const imgRunBtn = el('button', 'mt-primary-btn');
  imgRunBtn.type = 'button';

  imgPanel.append(imgHead, imgDrop, imgList, pageModeSwitch, imgNameInput, imgRunBtn);

  // --- Tab 2: Merge PDFs ---
  const mergePanel = el('div', 'mt-panel');
  const mergeHead = el('div', 'mt-section-head');
  const mergeTitle = el('div', 'mt-section-title');
  const mergeActs = el('div', 'mt-head-actions');
  const mergePickBtn = el('button', 'mt-mini-btn');
  mergePickBtn.type = 'button';
  const mergeClearBtn = el('button', 'mt-mini-btn');
  mergeClearBtn.type = 'button';
  mergeActs.append(mergePickBtn, mergeClearBtn);
  mergeHead.append(mergeTitle, mergeActs);

  const mergeDrop = el('div', 'mt-dropzone');
  mergeDrop.appendChild(createChromeIconSvg('upload', 15));
  const mergeDropHint = el('span');
  mergeDrop.appendChild(mergeDropHint);

  const mergeList = el('div', 'mt-list');

  const mergeNameInput = el('input', 'mt-text-input');
  mergeNameInput.type = 'text';
  mergeNameInput.maxLength = 100;

  const mergeRunBtn = el('button', 'mt-primary-btn');
  mergeRunBtn.type = 'button';

  mergePanel.append(mergeHead, mergeDrop, mergeList, mergeNameInput, mergeRunBtn);

  // --- Tab 3: Extract pages ---
  const extractPanel = el('div', 'mt-panel');
  const extHead = el('div', 'mt-section-head');
  const extTitle = el('div', 'mt-section-title');
  const extPickBtn = el('button', 'mt-mini-btn');
  extPickBtn.type = 'button';
  extHead.append(extTitle, extPickBtn);

  const extDrop = el('div', 'mt-dropzone');
  extDrop.appendChild(createChromeIconSvg('upload', 15));
  const extDropHint = el('span');
  extDrop.appendChild(extDropHint);

  const docCard = el('div', 'mt-doc-card');
  docCard.hidden = true;
  const docIcon = el('span', 'mt-item-icon');
  docIcon.appendChild(createChromeIconSvg('file', 15));
  const docMeta = el('div', 'mt-item-meta');
  const docName = el('div', 'mt-item-name');
  const docSub = el('div', 'mt-item-sub');
  docMeta.append(docName, docSub);
  const docClearBtn = el('button', 'mt-icon-btn is-danger');
  docClearBtn.type = 'button';
  docClearBtn.appendChild(createChromeIconSvg('close', 12));
  docCard.append(docIcon, docMeta, docClearBtn);

  const rangeLabel = el('span', 'mt-param-label');
  const rangeInput = el('input', 'mt-text-input');
  rangeInput.type = 'text';
  rangeInput.placeholder = '1-3, 5, 8-10';

  const splitLabel = el('label', 'mt-check-row');
  const splitCheck = document.createElement('input');
  splitCheck.type = 'checkbox';
  splitCheck.checked = Boolean(data.splitIndividual);
  const splitText = el('span');
  splitLabel.append(splitCheck, splitText);

  const extSpacer = el('div');
  extSpacer.style.flex = '1';

  const extRunBtn = el('button', 'mt-primary-btn');
  extRunBtn.type = 'button';

  extractPanel.append(extHead, extDrop, docCard, rangeLabel, rangeInput, splitLabel, extSpacer, extRunBtn);

  // --- Shared output row & result ---
  const dirRow = el('div', 'mt-dir-row');
  const dirLabel = el('span', 'mt-dir-label');
  const dirPath = el('span', 'mt-dir-path');
  const changeDirBtn = el('button', 'mt-mini-btn');
  changeDirBtn.type = 'button';
  const resetDirBtn = el('button', 'mt-mini-btn mt-dir-reset-btn');
  resetDirBtn.type = 'button';
  resetDirBtn.hidden = true;
  resetDirBtn.appendChild(createChromeIconSvg('reset', 12));
  const openDirBtn = el('button', 'mt-mini-btn');
  openDirBtn.type = 'button';
  dirRow.append(dirLabel, dirPath, changeDirBtn, resetDirBtn, openDirBtn);

  const errorEl = el('div', 'mt-feedback');
  errorEl.hidden = true;

  const resultCard = el('div', 'mt-result-card');
  resultCard.hidden = true;
  const resultInfo = el('div', 'mt-result-info');
  const resultTitle = el('div', 'mt-result-title');
  const resultSub = el('div', 'mt-result-sub');
  resultInfo.append(resultTitle, resultSub);
  const resultOpenBtn = el('button', 'mt-mini-btn');
  resultOpenBtn.type = 'button';
  resultCard.append(resultInfo, resultOpenBtn);

  root.append(tabsBar, imgPanel, mergePanel, extractPanel, errorEl, resultCard, dirRow);
  bodyEl.replaceChildren(root);

  const effectiveOutDir = () => resolveExportDir('pdfTools', defaultDir).dir;

  const showError = (msg) => {
    if (!msg) {
      errorEl.hidden = true;
      errorEl.textContent = '';
      return;
    }
    errorEl.textContent = msg;
    errorEl.hidden = false;
  };

  const makeReorderActions = (arr, index, rerender) => {
    const acts = el('div', 'mt-item-actions');
    const upBtn = el('button', 'mt-icon-btn');
    upBtn.type = 'button';
    upBtn.title = t('pdfTools.moveUpTitle');
    upBtn.disabled = index === 0;
    upBtn.appendChild(createChromeIconSvg('arrow-up', 12));
    upBtn.addEventListener('click', () => {
      if (index === 0) return;
      [arr[index - 1], arr[index]] = [arr[index], arr[index - 1]];
      rerender();
    });

    const dnBtn = el('button', 'mt-icon-btn');
    dnBtn.type = 'button';
    dnBtn.title = t('pdfTools.moveDownTitle');
    dnBtn.disabled = index === arr.length - 1;
    dnBtn.appendChild(createChromeIconSvg('arrow-down', 12));
    dnBtn.addEventListener('click', () => {
      if (index >= arr.length - 1) return;
      [arr[index], arr[index + 1]] = [arr[index + 1], arr[index]];
      rerender();
    });

    const rmBtn = el('button', 'mt-icon-btn is-danger');
    rmBtn.type = 'button';
    rmBtn.title = t('pdfTools.removeTitle');
    rmBtn.appendChild(createChromeIconSvg('close', 12));
    rmBtn.addEventListener('click', () => {
      arr.splice(index, 1);
      rerender();
    });

    acts.append(upBtn, dnBtn, rmBtn);
    return acts;
  };

  const renderImageQueue = () => {
    imgList.replaceChildren();
    imgClearBtn.hidden = imageQueue.length === 0;
    imgRunBtn.disabled = busy || imageQueue.length === 0;
    imgRunBtn.textContent = busy ? t('pdfTools.working') : t('pdfTools.createPdfBtn');
    if (imageQueue.length === 0) {
      imgList.appendChild(el('div', 'mt-empty', t('pdfTools.emptyImages')));
      return;
    }
    imageQueue.forEach((item, idx) => {
      const row = el('div', 'mt-item-row');
      const icon = el('span', 'mt-item-icon');
      icon.appendChild(createChromeIconSvg('image', 14));
      const meta = el('div', 'mt-item-meta');
      meta.append(
        el('div', 'mt-item-name', item.name),
        el('div', 'mt-item-sub', `${item.width}×${item.height} · ${formatBytes(item.sizeBytes)}`),
      );
      meta.title = item.path;
      row.append(icon, meta, makeReorderActions(imageQueue, idx, renderImageQueue));
      imgList.appendChild(row);
    });
  };

  const renderMergeQueue = () => {
    mergeList.replaceChildren();
    mergeClearBtn.hidden = pdfQueue.length === 0;
    mergeRunBtn.disabled = busy || pdfQueue.length < 2;
    mergeRunBtn.textContent = busy ? t('pdfTools.working') : t('pdfTools.mergeBtn');
    if (pdfQueue.length === 0) {
      mergeList.appendChild(el('div', 'mt-empty', t('pdfTools.emptyMerge')));
      return;
    }
    pdfQueue.forEach((item, idx) => {
      const row = el('div', 'mt-item-row');
      const icon = el('span', 'mt-item-icon');
      icon.appendChild(createChromeIconSvg('file', 14));
      const meta = el('div', 'mt-item-meta');
      meta.append(
        el('div', 'mt-item-name', item.name),
        el('div', 'mt-item-sub', `${t('pdfTools.pagesCount', { count: item.pageCount })} · ${formatBytes(item.sizeBytes)}`),
      );
      meta.title = item.path;
      row.append(icon, meta, makeReorderActions(pdfQueue, idx, renderMergeQueue));
      mergeList.appendChild(row);
    });
  };

  const renderExtract = () => {
    docCard.hidden = !extractDoc;
    if (extractDoc) {
      docName.textContent = extractDoc.name;
      docName.title = extractDoc.path;
      docSub.textContent = `${t('pdfTools.totalPages', { count: extractDoc.pageCount })} · ${formatBytes(extractDoc.sizeBytes)}`;
    }
    splitCheck.checked = Boolean(data.splitIndividual);
    extRunBtn.disabled = busy || !extractDoc || (!data.splitIndividual && !rangeInput.value.trim());
    extRunBtn.textContent = busy ? t('pdfTools.working') : t('pdfTools.extractBtn');
  };

  const renderResult = () => {
    if (!lastResult) {
      resultCard.hidden = true;
      return;
    }
    resultCard.hidden = false;
    resultTitle.textContent = lastResult.files?.length > 1
      ? t('pdfTools.resultMulti', { files: lastResult.files.length, pages: lastResult.pageCount })
      : t('pdfTools.resultSingle', { pages: lastResult.pageCount });
    resultSub.textContent = formatBytes(lastResult.totalBytes);
  };

  const dropEntry = {
    widget,
    cardEl,
    dropzoneEl: imgDrop,
    addPaths: (paths) => handleDroppedPaths(paths),
  };

  const syncTabs = () => {
    const active = data.activeTab;
    tabImagesBtn.classList.toggle('is-active', active === 'images');
    tabMergeBtn.classList.toggle('is-active', active === 'merge');
    tabExtractBtn.classList.toggle('is-active', active === 'extract');
    imgPanel.hidden = active !== 'images';
    mergePanel.hidden = active !== 'merge';
    extractPanel.hidden = active !== 'extract';
    dropEntry.dropzoneEl = active === 'images' ? imgDrop : active === 'merge' ? mergeDrop : extDrop;
    registerExternalDropTarget(widget.id, dropEntry);
  };

  const syncControls = () => {
    modeA4Btn.classList.toggle('is-active', data.pageMode !== 'original');
    modeOrigBtn.classList.toggle('is-active', data.pageMode === 'original');
    const shownDir = effectiveOutDir();
    dirPath.textContent = shownDir ? shortenDisplayPath(shownDir, 38) : '—';
    dirPath.title = shownDir;
    resetDirBtn.hidden = !hasCustomToolDir('pdfTools');
    syncTabs();
  };

  const applyTranslations = () => {
    tabImagesBtn.textContent = t('pdfTools.tabImages');
    tabMergeBtn.textContent = t('pdfTools.tabMerge');
    tabExtractBtn.textContent = t('pdfTools.tabExtract');

    imgTitle.textContent = t('pdfTools.imagesTitle');
    imgPickBtn.textContent = t('pdfTools.pickImagesBtn');
    imgClearBtn.textContent = t('pdfTools.clearBtn');
    imgDropHint.textContent = t('pdfTools.dropImagesHint');
    modeA4Btn.textContent = t('pdfTools.modeA4');
    modeOrigBtn.textContent = t('pdfTools.modeOriginal');
    imgNameInput.placeholder = t('pdfTools.outputNamePlaceholder');

    mergeTitle.textContent = t('pdfTools.mergeTitle');
    mergePickBtn.textContent = t('pdfTools.pickPdfsBtn');
    mergeClearBtn.textContent = t('pdfTools.clearBtn');
    mergeDropHint.textContent = t('pdfTools.dropPdfsHint');
    mergeNameInput.placeholder = t('pdfTools.outputNamePlaceholder');

    extTitle.textContent = t('pdfTools.extractTitle');
    extPickBtn.textContent = t('pdfTools.pickOnePdfBtn');
    extDropHint.textContent = t('pdfTools.dropOnePdfHint');
    docClearBtn.title = t('pdfTools.removeTitle');
    rangeLabel.textContent = t('pdfTools.rangeLabel');
    splitText.textContent = t('pdfTools.splitIndividualLabel');

    dirLabel.textContent = t('pdfTools.outDirLabel');
    changeDirBtn.textContent = t('pdfTools.changeDirBtn');
    resetDirBtn.title = t('exportPaths.resetToolTooltip');
    resetDirBtn.setAttribute('aria-label', t('exportPaths.resetToolTooltip'));
    openDirBtn.textContent = t('pdfTools.openBtn');
    resultOpenBtn.textContent = t('pdfTools.openFolderBtn');

    syncControls();
    renderImageQueue();
    renderMergeQueue();
    renderExtract();
    renderResult();
  };

  const addImages = async (paths) => {
    if (!Array.isArray(paths) || paths.length === 0 || disposed) return;
    showError('');
    try {
      const inspected = await invoke('img_inspect_files', { paths });
      if (disposed || !Array.isArray(inspected)) return;
      const seen = new Set(imageQueue.map((q) => q.path.toLowerCase()));
      for (const info of inspected) {
        const key = String(info.path || '').toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        imageQueue.push(info);
      }
      if (inspected.length === 0) showError(t('pdfTools.noSupportedImages'));
      renderImageQueue();
    } catch (err) {
      showError(t('common.errorPrefix', { error: err }));
    }
  };

  const addPdfsToMerge = async (paths) => {
    if (!Array.isArray(paths) || paths.length === 0 || disposed) return;
    showError('');
    try {
      const inspected = await invoke('pdf_inspect_files', { paths });
      if (disposed || !Array.isArray(inspected)) return;
      const seen = new Set(pdfQueue.map((q) => q.path.toLowerCase()));
      for (const info of inspected) {
        const key = String(info.path || '').toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        pdfQueue.push(info);
      }
      if (inspected.length === 0) showError(t('pdfTools.noValidPdfs'));
      renderMergeQueue();
    } catch (err) {
      showError(t('common.errorPrefix', { error: err }));
    }
  };

  const setExtractPdf = async (paths) => {
    if (!Array.isArray(paths) || paths.length === 0 || disposed) return;
    showError('');
    try {
      const inspected = await invoke('pdf_inspect_files', { paths: [paths[0]] });
      if (disposed || !Array.isArray(inspected)) return;
      if (inspected.length === 0) {
        showError(t('pdfTools.noValidPdfs'));
        return;
      }
      extractDoc = inspected[0];
      renderExtract();
    } catch (err) {
      showError(t('common.errorPrefix', { error: err }));
    }
  };

  const handleDroppedPaths = (paths) => {
    if (data.activeTab === 'images') addImages(paths);
    else if (data.activeTab === 'merge') addPdfsToMerge(paths);
    else setExtractPdf(paths);
  };

  const openBridgePaths = (paths) => {
    const clean = (Array.isArray(paths) ? paths : []).filter((p) => typeof p === 'string' && p.trim());
    if (clean.length === 0) return;
    const pdfPaths = clean.filter((p) => /\.pdf$/i.test(p.trim()));
    if (pdfPaths.length > 0) {
      if (data.activeTab === 'extract') {
        setExtractPdf(pdfPaths);
      } else {
        switchTab('merge');
        addPdfsToMerge(pdfPaths);
      }
      return;
    }
    switchTab('images');
    addImages(clean);
  };

  const switchTab = (tab) => {
    data.activeTab = tab;
    showError('');
    helpers?.save?.();
    syncTabs();
  };

  tabImagesBtn.addEventListener('click', () => switchTab('images'));
  tabMergeBtn.addEventListener('click', () => switchTab('merge'));
  tabExtractBtn.addEventListener('click', () => switchTab('extract'));

  modeA4Btn.addEventListener('click', () => {
    data.pageMode = 'a4';
    helpers?.save?.();
    syncControls();
  });
  modeOrigBtn.addEventListener('click', () => {
    data.pageMode = 'original';
    helpers?.save?.();
    syncControls();
  });

  splitCheck.addEventListener('change', () => {
    data.splitIndividual = splitCheck.checked;
    helpers?.save?.();
    renderExtract();
  });
  rangeInput.addEventListener('input', () => renderExtract());

  imgPickBtn.addEventListener('click', async () => {
    const paths = await invoke('media_pick_images').catch(() => []);
    if (Array.isArray(paths) && paths.length > 0) await addImages(paths);
  });
  imgDrop.addEventListener('click', () => imgPickBtn.click());
  imgClearBtn.addEventListener('click', () => {
    imageQueue = [];
    renderImageQueue();
  });

  mergePickBtn.addEventListener('click', async () => {
    const paths = await invoke('media_pick_pdfs', { single: false }).catch(() => []);
    if (Array.isArray(paths) && paths.length > 0) await addPdfsToMerge(paths);
  });
  mergeDrop.addEventListener('click', () => mergePickBtn.click());
  mergeClearBtn.addEventListener('click', () => {
    pdfQueue = [];
    renderMergeQueue();
  });

  extPickBtn.addEventListener('click', async () => {
    const paths = await invoke('media_pick_pdfs', { single: true }).catch(() => []);
    if (Array.isArray(paths) && paths.length > 0) await setExtractPdf(paths);
  });
  extDrop.addEventListener('click', () => extPickBtn.click());
  docClearBtn.addEventListener('click', () => {
    extractDoc = null;
    renderExtract();
  });

  changeDirBtn.addEventListener('click', async () => {
    try {
      const picked = await invoke('media_pick_output_dir');
      if (picked && !disposed) {
        setToolExportDir('pdfTools', picked);
        syncControls();
      }
    } catch (err) {
      showError(t('common.errorPrefix', { error: err }));
    }
  });

  resetDirBtn.addEventListener('click', () => {
    resetToolExportDir('pdfTools');
    syncControls();
  });

  const openDir = async (dir) => {
    if (!dir) return;
    try {
      await invoke('media_open_folder', { path: dir });
    } catch (err) {
      showError(t('common.errorPrefix', { error: err }));
    }
  };
  openDirBtn.addEventListener('click', () => openDir(effectiveOutDir()));
  resultOpenBtn.addEventListener('click', () => openDir(lastResult?.outputDir || effectiveOutDir()));

  const runAction = async (fn) => {
    if (busy) return;
    busy = true;
    showError('');
    renderImageQueue();
    renderMergeQueue();
    renderExtract();
    try {
      const res = await fn();
      if (disposed) return;
      lastResult = res;
      renderResult();
    } catch (err) {
      if (!disposed) showError(t('common.errorPrefix', { error: err }));
    } finally {
      busy = false;
      if (!disposed) {
        renderImageQueue();
        renderMergeQueue();
        renderExtract();
      }
    }
  };

  imgRunBtn.addEventListener('click', () => {
    if (imageQueue.length === 0) return;
    runAction(() => invoke('pdf_images_to_pdf', {
      req: {
        paths: imageQueue.map((q) => q.path),
        pageMode: data.pageMode,
        outputDir: effectiveOutDir() || null,
        outputName: imgNameInput.value.trim() || null,
      },
    }));
  });

  mergeRunBtn.addEventListener('click', () => {
    if (pdfQueue.length < 2) return;
    runAction(() => invoke('pdf_merge', {
      paths: pdfQueue.map((q) => q.path),
      outputDir: effectiveOutDir() || null,
      outputName: mergeNameInput.value.trim() || null,
    }));
  });

  extRunBtn.addEventListener('click', () => {
    if (!extractDoc) return;
    runAction(() => invoke('pdf_extract_pages', {
      path: extractDoc.path,
      rangeExpr: rangeInput.value.trim(),
      splitIndividual: Boolean(data.splitIndividual),
      outputDir: effectiveOutDir() || null,
    }));
  });

  invoke('media_default_dirs')
    .then((dirs) => {
      if (disposed || !dirs) return;
      defaultDir = dirs.pdfDir || '';
      syncControls();
    })
    .catch(() => {});

  const offExportPaths = onExportPathsChange(() => {
    if (!disposed) syncControls();
  });

  const offLang = onLanguageChange(() => applyTranslations());
  applyTranslations();
  registerModuleHandler('pdf-tools', widget.id, {
    openWithFiles: (paths) => openBridgePaths(paths),
  });

  controllers.set(widget.id, {
    dispose: () => {
      disposed = true;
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
      imageQueue.length = 0;
      pdfQueue.length = 0;
      extractDoc = null;
      lastResult = null;
      bodyEl.replaceChildren();
    },
  });
}
