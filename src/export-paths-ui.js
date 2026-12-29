import { t } from './i18n.js';
import { createSettingsGroup, createSettingsRow } from './settings-ui.js';
import { createChromeIconSvg } from './ui-icons.js';
import {
  EXPORT_TOOLS,
  getCustomToolKeys,
  joinExportSubfolder,
  loadExportPaths,
  onExportPathsChange,
  pathsEqual,
  resetAllToolExportDirs,
  setDefaultExportDir,
  setUseToolSubfolders,
} from './utils/export-paths.js';

export function mountExportPathsSettings({ invoke, getInternalStorageDir } = {}) {
  const grp = createSettingsGroup({ labelKey: 'settingsNav.grpDataExport' });

  // Row 1: default export folder path, warning, and Pick / Open / Reset buttons
  const pathRow = createSettingsRow({
    stacked: true,
    searchTags: 'export default folder path save drop studio image pdf экспорт папка сохранения по умолчанию експорт збереження',
  });

  const descEl = document.createElement('div');
  descEl.className = 'slate-setting-desc';

  const pathEl = document.createElement('div');
  pathEl.className = 'slate-storage-path slate-export-path';

  const warnEl = document.createElement('div');
  warnEl.className = 'slate-export-warn';
  warnEl.hidden = true;
  const warnIcon = createChromeIconSvg('shield', 13);
  const warnText = document.createElement('span');
  warnEl.append(warnIcon, warnText);

  const btnRow = document.createElement('div');
  btnRow.className = 'slate-btn-row';

  const pickBtn = document.createElement('button');
  pickBtn.type = 'button';
  pickBtn.className = 'slate-btn slate-btn-primary';

  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'slate-btn';

  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.className = 'slate-btn';

  btnRow.append(pickBtn, openBtn, resetBtn);

  const statusEl = document.createElement('div');
  statusEl.className = 'slate-modal-status slate-backup-status';
  statusEl.hidden = true;

  pathRow.rowEl.append(descEl, pathEl, warnEl, btnRow, statusEl);

  // Row 2: subfolder switch
  const subRow = createSettingsRow({
    searchTags: 'subfolders tools drop studio image pdf подпапки инструменты підпапки',
  });
  const subTitle = document.createElement('div');
  subTitle.className = 'slate-setting-title';
  const subDesc = document.createElement('div');
  subDesc.className = 'slate-setting-desc';
  const subCopy = document.createElement('div');
  subCopy.className = 'slate-setting-copy';
  subCopy.append(subTitle, subDesc);

  const swLabel = document.createElement('label');
  swLabel.className = 'slate-switch';
  const subToggle = document.createElement('input');
  subToggle.type = 'checkbox';
  const swTrack = document.createElement('span');
  swTrack.className = 'slate-switch-track';
  swLabel.append(subToggle, swTrack);
  subRow.rowEl.replaceChildren(subCopy, swLabel);

  // Row 3: per-tool custom folder overrides indicator + reset button
  const overridesRow = createSettingsRow({
    searchTags: 'custom override reset tools индивидуальные папки сбросить індивідуальні',
  });
  const ovCopy = document.createElement('div');
  ovCopy.className = 'slate-setting-copy';
  const ovTitle = document.createElement('div');
  ovTitle.className = 'slate-setting-title';
  const ovDesc = document.createElement('div');
  ovDesc.className = 'slate-setting-desc';
  ovCopy.append(ovTitle, ovDesc);

  const resetOverridesBtn = document.createElement('button');
  resetOverridesBtn.type = 'button';
  resetOverridesBtn.className = 'slate-btn';
  overridesRow.rowEl.replaceChildren(ovCopy, resetOverridesBtn);

  grp.cardEl.append(pathRow.rowEl, subRow.rowEl, overridesRow.rowEl);

  let statusKey = '';
  let statusErrorText = '';

  const renderStatus = () => {
    if (statusErrorText) {
      statusEl.textContent = statusErrorText;
      statusEl.classList.add('is-error');
      statusEl.hidden = false;
      return;
    }
    if (statusKey) {
      statusEl.textContent = t(statusKey);
      statusEl.classList.remove('is-error');
      statusEl.hidden = false;
      return;
    }
    statusEl.textContent = '';
    statusEl.classList.remove('is-error');
    statusEl.hidden = true;
  };

  const setStatus = (key) => {
    statusKey = key;
    statusErrorText = '';
    renderStatus();
  };

  const setError = (text) => {
    statusKey = '';
    statusErrorText = text;
    renderStatus();
  };

  const refreshState = () => {
    const cfg = loadExportPaths();
    const hasDefault = Boolean(cfg.defaultDir);

    pathEl.textContent = hasDefault ? cfg.defaultDir : t('exportPaths.defaultSystemFallback');
    pathEl.title = hasDefault ? cfg.defaultDir : '';
    pathEl.classList.toggle('is-default', !hasDefault);

    openBtn.hidden = !hasDefault;
    resetBtn.hidden = !hasDefault;

    const internalDir = typeof getInternalStorageDir === 'function' ? getInternalStorageDir() : '';
    const sameAsStorage = hasDefault && pathsEqual(cfg.defaultDir, internalDir);
    warnEl.hidden = !sameAsStorage;

    subToggle.checked = Boolean(cfg.useToolSubfolders);
    subDesc.textContent = hasDefault
      ? t('exportPaths.subfoldersDescWithPath', {
        example: joinExportSubfolder(cfg.defaultDir, EXPORT_TOOLS.dropStudio.subfolder),
      })
      : t('exportPaths.subfoldersDesc');

    const customKeys = getCustomToolKeys();
    overridesRow.rowEl.hidden = customKeys.length === 0;
    if (customKeys.length > 0) {
      const names = customKeys.map((k) => t(EXPORT_TOOLS[k].labelKey)).join(', ');
      ovDesc.textContent = t('exportPaths.overridesDesc', { tools: names });
    }
  };

  const refreshTexts = () => {
    if (grp.labelEl) grp.labelEl.textContent = t('settingsNav.grpDataExport');
    descEl.textContent = t('exportPaths.desc');
    pickBtn.textContent = t('exportPaths.pickBtn');
    openBtn.textContent = t('exportPaths.openBtn');
    resetBtn.textContent = t('exportPaths.resetBtn');
    warnText.textContent = t('exportPaths.sameAsStorageWarn');
    subTitle.textContent = t('exportPaths.subfoldersTitle');
    ovTitle.textContent = t('exportPaths.overridesTitle');
    resetOverridesBtn.textContent = t('exportPaths.resetOverridesBtn');
    refreshState();
    renderStatus();
  };

  pickBtn.addEventListener('click', async () => {
    if (typeof invoke !== 'function') return;
    try {
      const picked = await invoke('media_pick_output_dir');
      if (typeof picked === 'string' && picked.trim()) {
        setDefaultExportDir(picked);
        setStatus('exportPaths.savedStatus');
      }
    } catch (err) {
      setError(t('common.errorPrefix', { error: err }));
    }
  });

  openBtn.addEventListener('click', async () => {
    if (typeof invoke !== 'function') return;
    const cfg = loadExportPaths();
    if (!cfg.defaultDir) return;
    try {
      await invoke('media_open_folder', { path: cfg.defaultDir });
      setStatus('');
    } catch {
      setError(t('exportPaths.openError'));
    }
  });

  resetBtn.addEventListener('click', () => {
    setDefaultExportDir('');
    setStatus('exportPaths.resetStatus');
  });

  subToggle.addEventListener('change', () => {
    setUseToolSubfolders(subToggle.checked);
  });

  resetOverridesBtn.addEventListener('click', () => {
    resetAllToolExportDirs();
    setStatus('exportPaths.overridesResetStatus');
  });

  const offChange = onExportPathsChange(() => {
    refreshState();
  });

  refreshTexts();

  return {
    groupEl: grp.groupEl,
    refreshTexts,
    refreshState,
    dispose: () => {
      offChange?.();
    },
  };
}
