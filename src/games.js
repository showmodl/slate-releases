const { invoke } = window.__TAURI__.core;

import { t, applyTranslations, onLanguageChange } from './i18n.js';
import { createChromeIconSvg } from './ui-icons.js';
import { registerExternalDropTarget } from './widgets-extra.js';

const CUSTOM_GAMES_KEY = 'slate_custom_games';
const GAME_DROP_EXTS = new Set(['exe', 'lnk', 'bat', 'cmd']);
let gamesInitialized = false;
let gamesHostEl = null;
let liveRenderCustomGames = null;
let liveScannedGamesRef = [];

function normalizeGameCompareKey(raw) {
  return String(raw || '').trim().replace(/^["']|["']$/g, '').replace(/\//g, '\\').toLowerCase();
}

function readCustomGamesRaw() {
  try {
    const raw = localStorage.getItem(CUSTOM_GAMES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((g) => {
        if (!g || typeof g !== 'object') return null;
        const id = String(g.id || '').trim();
        const path = String(g.path || '').trim();
        const title = String(g.title || '').trim();
        if (!id || !path || !title) return null;
        return {
          id,
          title,
          path,
          args: String(g.args || ''),
          hasCustomCover: Boolean(g.hasCustomCover),
          iconDataUrl:
            typeof g.iconDataUrl === 'string' && g.iconDataUrl.startsWith('data:image/')
              ? g.iconDataUrl
              : null,
        };
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function emitGamesToast(title) {
  invoke('push_island_notification', {
    payload: {
      id: `games-bridge-${Date.now()}`,
      kind: 'info',
      title,
      subtitle: '',
      urgency: 'calm',
      durationMs: 2600,
      sound: 'none',
      interactive: false,
      actions: [],
    },
  }).catch(() => {});
}

export async function addCustomGamesFromPaths(rawPaths, { showToast } = {}) {
  const paths = (Array.isArray(rawPaths) ? rawPaths : [])
    .map((p) => String(p || '').trim())
    .filter(Boolean);
  if (paths.length === 0) return { added: [], duplicates: [], unsupported: [] };

  const notify = typeof showToast === 'function' ? showToast : emitGamesToast;
  const current = readCustomGamesRaw();
  const knownPaths = new Set();
  const knownTitles = new Set();
  for (const g of current) {
    knownPaths.add(normalizeGameCompareKey(g.path));
    knownTitles.add(g.title.toLowerCase());
  }
  for (const g of liveScannedGamesRef) {
    if (g?.exe_path) knownPaths.add(normalizeGameCompareKey(g.exe_path));
    if (g?.title) knownTitles.add(String(g.title).toLowerCase());
  }

  const added = [];
  const duplicates = [];
  const unsupported = [];

  for (const p of paths) {
    const base = p.split(/[\\/]/).pop() || '';
    const dot = base.lastIndexOf('.');
    const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
    if (!GAME_DROP_EXTS.has(ext)) {
      unsupported.push(p);
      continue;
    }

    let info = null;
    try {
      info = await invoke('inspect_custom_game_path', { path: p });
    } catch {
      info = null;
    }
    const targetPath = String(info?.path || p).trim();
    const title = String(info?.suggestedName || base.replace(/\.[^.]+$/, '') || p).trim();
    const pathKey = normalizeGameCompareKey(targetPath);
    const origKey = normalizeGameCompareKey(p);
    const titleKey = title.toLowerCase();

    if (knownPaths.has(pathKey) || knownPaths.has(origKey) || knownTitles.has(titleKey)) {
      duplicates.push(title);
      continue;
    }

    knownPaths.add(pathKey);
    knownPaths.add(origKey);
    knownTitles.add(titleKey);
    const entry = {
      id: `custom_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      title,
      path: targetPath,
      args: String(info?.args || ''),
      hasCustomCover: false,
      iconDataUrl:
        typeof info?.iconDataUrl === 'string' && info.iconDataUrl.startsWith('data:image/')
          ? info.iconDataUrl
          : null,
    };
    current.push(entry);
    added.push(entry);
  }

  if (added.length > 0) {
    try {
      localStorage.setItem(CUSTOM_GAMES_KEY, JSON.stringify(current));
    } catch (err) {
      console.warn('Slate: failed to save custom games:', err);
    }
    const exeNames = [];
    const installDirs = [];
    for (const g of current) {
      if (g?.path) {
        exeNames.push(g.path);
        const sep = Math.max(g.path.lastIndexOf('\\'), g.path.lastIndexOf('/'));
        if (sep > 2) installDirs.push(g.path.slice(0, sep));
      }
    }
    invoke('set_registered_games_filter', { exeNames, installDirs }).catch(() => {});
    liveRenderCustomGames?.();
    if (added.length === 1) {
      notify(t('games.toastAdded', { name: added[0].title }));
    } else {
      notify(t('games.toastAddedCount', { count: added.length }));
    }
  } else if (duplicates.length > 0) {
    notify(t('games.toastAlreadyExists', { name: duplicates[0] }));
  } else if (unsupported.length > 0) {
    notify(t('games.toastUnsupportedDrop'));
  }

  return { added, duplicates, unsupported };
}

function buildGamesHost() {
  const host = document.createElement('div');
  host.className = 'games-module-host';

  const customCoverCache = new Map();
  let scannedGames = [];
  let activeFilter = 'all';

  const escapeHtml = (value) =>
    String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const loadCustomGames = () => {
    try {
      const raw = localStorage.getItem(CUSTOM_GAMES_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .map((g) => {
          if (!g || typeof g !== 'object') return null;
          const id = String(g.id || '').trim();
          const path = String(g.path || '').trim();
          const title = String(g.title || '').trim();
          if (!id || !path || !title) return null;
          return {
            id,
            title,
            path,
            args: String(g.args || ''),
            hasCustomCover: Boolean(g.hasCustomCover),
            iconDataUrl:
              typeof g.iconDataUrl === 'string' && g.iconDataUrl.startsWith('data:image/')
                ? g.iconDataUrl
                : null,
          };
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  };

  const saveCustomGames = (list) => {
    try {
      localStorage.setItem(CUSTOM_GAMES_KEY, JSON.stringify(list));
    } catch (err) {
      console.warn('Slate: не удалось сохранить список игр:', err);
    }
    syncRegisteredGamesFilter(list);
  };

  const syncRegisteredGamesFilter = (customList) => {
    const exeNames = [];
    const installDirs = [];

    for (const g of customList || []) {
      if (g?.path) {
        exeNames.push(g.path);
        const sep = Math.max(g.path.lastIndexOf('\\'), g.path.lastIndexOf('/'));
        if (sep > 2) installDirs.push(g.path.slice(0, sep));
      }
    }

    invoke('set_registered_games_filter', { exeNames, installDirs }).catch(() => {});
  };

  const toolbar = document.createElement('div');
  toolbar.className = 'games-toolbar';
  toolbar.innerHTML = `
    <div class="games-toolbar-left">
      <h2 class="games-toolbar-title"><span data-i18n="games.libraryTitle">${escapeHtml(t('games.libraryTitle'))}</span> <span id="games-count">0</span></h2>
      <div class="games-filter-bar" role="tablist" aria-label="${escapeHtml(t('games.filterAria'))}" data-i18n-aria="games.filterAria">
        <button type="button" class="games-filter-pill is-active" data-filter="all" data-i18n="games.filterAll">${escapeHtml(t('games.filterAll'))}</button>
        <button type="button" class="games-filter-pill" data-filter="Steam">Steam</button>
        <button type="button" class="games-filter-pill" data-filter="Epic">Epic</button>
        <button type="button" class="games-filter-pill" data-filter="pc" data-i18n="games.platformPc">${escapeHtml(t('games.platformPc'))}</button>
      </div>
    </div>
    <div class="games-toolbar-actions">
      <button type="button" id="btn-add-custom-game" data-i18n="games.addGameBtn">${escapeHtml(t('games.addGameBtn'))}</button>
      <button type="button" id="btn-refresh-games" data-i18n="games.refreshBtn">${escapeHtml(t('games.refreshBtn'))}</button>
    </div>
  `;

  const cards = document.createElement('div');
  cards.className = 'games-grid';
  cards.id = 'games-cards';

  const dropOverlay = document.createElement('div');
  dropOverlay.className = 'games-drop-overlay';
  const dropInner = document.createElement('div');
  dropInner.className = 'games-drop-overlay-inner';
  const dropText = document.createElement('span');
  dropText.dataset.i18n = 'games.dropHint';
  dropText.textContent = t('games.dropHint');
  dropInner.append(createChromeIconSvg('plus', 18), dropText);
  dropOverlay.appendChild(dropInner);

  host.append(toolbar, cards, dropOverlay);

  liveRenderCustomGames = () => renderAllGames();

  const countEl = toolbar.querySelector('#games-count');
  const addCustomBtn = toolbar.querySelector('#btn-add-custom-game');
  const refreshBtn = toolbar.querySelector('#btn-refresh-games');
  const filterBtns = Array.from(toolbar.querySelectorAll('.games-filter-pill'));

  const hydrateCustomCovers = async (customGames) => {
    let loadedAny = false;
    await Promise.all(
      customGames.map(async (g) => {
        if (!g.hasCustomCover || customCoverCache.has(g.id)) return;
        try {
          const dataUrl = await invoke('load_game_cover', { gameId: g.id });
          if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/')) {
            customCoverCache.set(g.id, dataUrl);
            loadedAny = true;
          } else {
            customCoverCache.set(g.id, null);
          }
        } catch {
          customCoverCache.set(g.id, null);
        }
      }),
    );
    if (loadedAny) renderAllGames();
  };

  const buildUnifiedGames = () => {
    const customList = loadCustomGames().map((g) => ({
      id: g.id,
      title: g.title,
      platform: 'pc',
      isCustom: true,
      path: g.path,
      args: g.args,
      launch_uri: '',
      exe_path: g.path,
      cover_url: customCoverCache.get(g.id) || '',
      icon_url: g.iconDataUrl || '',
    }));

    const combined = [...scannedGames.map((g) => ({ ...g, isCustom: false })), ...customList];
    combined.sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()));
    return combined;
  };

  const buildCoverInner = (coverUrl, iconUrl, title, firstLetter) => {
    const hasCover = Boolean(coverUrl);
    const hasIcon = Boolean(iconUrl);
    const coverHtml = hasCover
      ? `<img class="game-cover-img" src="${escapeHtml(coverUrl)}" alt="${title}" loading="lazy" decoding="async" />`
      : '';
    const iconHtml = hasIcon
      ? `<div class="game-exe-icon-wrap" style="display:${hasCover ? 'none' : 'flex'}"><img class="game-exe-icon" src="${escapeHtml(iconUrl)}" alt="${title}" loading="lazy" decoding="async" /></div>`
      : '';
    const fallbackHtml = `<div class="game-cover-fallback" style="display:${hasCover || hasIcon ? 'none' : 'flex'}">${firstLetter}</div>`;
    return `${coverHtml}${iconHtml}${fallbackHtml}`;
  };

  const buildCard = (game) => {
    const title = escapeHtml(game.title);
    const firstLetter = escapeHtml((game.title && game.title[0]) || '?');
    const coverInner = buildCoverInner(game.cover_url || '', game.icon_url || '', title, firstLetter);

    const customActions = game.isCustom
      ? `
        <div class="game-card-actions">
          <button type="button" class="game-card-action-btn" data-action="edit" title="${escapeHtml(t('games.editGameTitle'))}"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg></button>
          <button type="button" class="game-card-action-btn is-del" data-action="delete" title="${escapeHtml(t('games.deleteGameTitle'))}"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
        </div>
      `
      : '';

    return `
      <div class="game-card"
           data-game-id="${escapeHtml(game.id)}"
           data-custom="${game.isCustom ? '1' : '0'}"
           data-launch-uri="${escapeHtml(game.launch_uri || '')}"
           data-exe-path="${escapeHtml(game.exe_path || game.path || '')}"
           data-args="${escapeHtml(game.args || '')}">
        <div class="game-cover">
          ${coverInner}
        </div>
        ${customActions}
        <span class="game-badge">${escapeHtml(game.isCustom ? t('games.platformPc') : game.platform)}</span>
        <div class="game-info">
          <div class="game-title" title="${title}">${title}</div>
          <button type="button" class="game-play-btn">${escapeHtml(t('games.playBtn'))}</button>
        </div>
      </div>
    `;
  };

  const bindCoverErrors = (scope = cards) => {
    scope.querySelectorAll('.game-cover img').forEach((img) => {
      img.addEventListener('error', () => {
        const coverBox = img.closest('.game-cover');
        if (!coverBox) return;
        const iconWrap = img.closest('.game-exe-icon-wrap');
        if (iconWrap) {
          iconWrap.style.display = 'none';
          const fallback = coverBox.querySelector('.game-cover-fallback');
          if (fallback) fallback.style.display = 'flex';
          return;
        }
        img.style.display = 'none';
        const nextIconWrap = coverBox.querySelector('.game-exe-icon-wrap');
        if (nextIconWrap) {
          nextIconWrap.style.display = 'flex';
          return;
        }
        const fallback = coverBox.querySelector('.game-cover-fallback');
        if (fallback) fallback.style.display = 'flex';
      });
    });
  };

  const renderAllGames = () => {
    const all = buildUnifiedGames();
    const visible =
      activeFilter === 'all' ? all : all.filter((g) => g.platform === activeFilter);

    countEl.textContent = String(visible.length);

    if (!visible.length) {
      cards.innerHTML = `<div class="games-empty-note">${escapeHtml(
        activeFilter === 'pc' ? t('games.emptyPc') : t('games.emptyAll'),
      )}</div>`;
      return;
    }

    cards.innerHTML = visible.map(buildCard).join('');
    bindCoverErrors();
  };

  async function loadGames() {
    const customList = loadCustomGames();
    hydrateCustomCovers(customList);
    syncRegisteredGamesFilter(customList);
    try {
      const result = await invoke('scan_games');
      scannedGames = Array.isArray(result) ? result : [];
      liveScannedGamesRef = scannedGames;
    } catch (error) {
      console.error('Slate: ошибка сканирования игр:', error);
    }
    renderAllGames();
  }

  const openCustomGameModal = (existing = null) => {
    const isEdit = Boolean(existing);
    const gameId =
      existing?.id ||
      `custom_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

    let pickedPath = existing?.path || '';
    let pickedIconDataUrl = existing?.iconDataUrl || null;
    let hasCoverFile = Boolean(existing?.hasCustomCover);
    let coverPreviewUrl = hasCoverFile ? customCoverCache.get(gameId) || null : null;
    let uploadedNewCoverInModal = false;
    let removeCoverOnSave = false;

    const overlay = document.createElement('div');
    overlay.className = 'slate-modal-overlay';

    const card = document.createElement('form');
    card.className = 'slate-modal-card';
    card.style.maxWidth = '470px';

    const head = document.createElement('div');
    head.className = 'slate-modal-head';
    const h2 = document.createElement('h2');
    h2.className = 'slate-modal-title';
    h2.textContent = isEdit ? t('games.modalEditTitle') : t('games.modalAddTitle');
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'slate-modal-close';
    closeBtn.replaceChildren(createChromeIconSvg('close', 14));
    head.append(h2, closeBtn);

    const body = document.createElement('div');
    body.className = 'slate-modal-body';

    // 1. Executable path row
    const exeSec = document.createElement('div');
    exeSec.className = 'slate-modal-section';
    const exeLbl = document.createElement('div');
    exeLbl.className = 'slate-section-label';
    exeLbl.textContent = t('games.exeSection');
    const exeRow = document.createElement('div');
    exeRow.className = 'slate-row';
    const exeInput = document.createElement('input');
    exeInput.type = 'text';
    exeInput.className = 'slate-input';
    exeInput.placeholder = 'D:\\Games\\Cyberpunk\\Cyberpunk2077.exe';
    exeInput.value = pickedPath;
    const exePickBtn = document.createElement('button');
    exePickBtn.type = 'button';
    exePickBtn.className = 'slate-btn';
    exePickBtn.textContent = t('games.pickFileBtn');
    exeRow.append(exeInput, exePickBtn);
    exeSec.append(exeLbl, exeRow);

    // 2. Title + Args
    const infoSec = document.createElement('div');
    infoSec.className = 'slate-modal-section';
    const titleLbl = document.createElement('div');
    titleLbl.className = 'slate-section-label';
    titleLbl.textContent = t('games.infoSection');
    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.className = 'slate-input';
    titleInput.placeholder = t('games.titlePlaceholder');
    titleInput.value = existing?.title || '';
    titleInput.maxLength = 96;

    const argsInput = document.createElement('input');
    argsInput.type = 'text';
    argsInput.className = 'slate-input';
    argsInput.placeholder = t('games.argsPlaceholder');
    argsInput.value = existing?.args || '';
    infoSec.append(titleLbl, titleInput, argsInput);

    // 3. Cover picker + preview
    const coverSec = document.createElement('div');
    coverSec.className = 'slate-modal-section';
    const coverLbl = document.createElement('div');
    coverLbl.className = 'slate-section-label';
    coverLbl.textContent = t('games.coverSection');

    const coverRow = document.createElement('div');
    coverRow.className = 'game-cover-preview-row';

    const previewBox = document.createElement('div');
    previewBox.className = 'game-cover-preview-box';

    const coverBtns = document.createElement('div');
    coverBtns.className = 'slate-row';
    const coverPickBtn = document.createElement('button');
    coverPickBtn.type = 'button';
    coverPickBtn.className = 'slate-btn';
    coverPickBtn.textContent = t('games.pickCoverBtn');
    const coverClearBtn = document.createElement('button');
    coverClearBtn.type = 'button';
    coverClearBtn.className = 'slate-btn slate-btn-sm';
    coverClearBtn.textContent = t('games.resetCoverBtn');
    coverBtns.append(coverPickBtn, coverClearBtn);
    coverRow.append(previewBox, coverBtns);
    coverSec.append(coverLbl, coverRow);

    const statusEl = document.createElement('div');
    statusEl.className = 'slate-modal-status';

    const footer = document.createElement('div');
    footer.className = 'slate-row';
    footer.style.justifyContent = 'flex-end';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'slate-btn';
    cancelBtn.textContent = t('common.cancel');
    const saveBtn = document.createElement('button');
    saveBtn.type = 'submit';
    saveBtn.className = 'slate-btn slate-btn-primary';
    saveBtn.textContent = isEdit ? t('common.save') : t('games.addToLibraryBtn');
    footer.append(cancelBtn, saveBtn);

    body.append(exeSec, infoSec, coverSec, statusEl, footer);
    card.append(head, body);
    overlay.appendChild(card);

    const renderPreview = () => {
      previewBox.replaceChildren();
      if (hasCoverFile && coverPreviewUrl) {
        const img = document.createElement('img');
        img.src = coverPreviewUrl;
        img.className = 'game-cover-preview-img';
        previewBox.appendChild(img);
      } else if (pickedIconDataUrl) {
        const img = document.createElement('img');
        img.src = pickedIconDataUrl;
        img.className = 'game-cover-preview-icon';
        previewBox.appendChild(img);
      } else {
        previewBox.textContent = (titleInput.value.trim()[0] || '?').toUpperCase();
      }
      coverClearBtn.hidden = !hasCoverFile;
    };

    let closed = false;
    const closeModal = (saved = false) => {
      if (closed) return;
      closed = true;
      window.removeEventListener('keydown', onEsc, true);
      if (!saved && !isEdit && uploadedNewCoverInModal) {
        invoke('delete_game_cover', { gameId }).catch(() => {});
      }
      overlay.classList.add('is-closing');
      setTimeout(() => {
        overlay.remove();
        window.dispatchEvent(new CustomEvent('slate:modal-open', { detail: { open: false } }));
      }, 160);
    };

    const onEsc = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeModal(false);
      }
    };

    closeBtn.addEventListener('click', () => closeModal(false));
    cancelBtn.addEventListener('click', () => closeModal(false));
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeModal(false);
    });
    window.addEventListener('keydown', onEsc, true);

    exePickBtn.addEventListener('click', async () => {
      if (exePickBtn.disabled) return;
      exePickBtn.disabled = true;
      statusEl.textContent = '';
      try {
        const picked = await invoke('pick_custom_game_exe');
        if (picked && picked.path) {
          pickedPath = picked.path;
          exeInput.value = picked.path;
          if (!titleInput.value.trim() && picked.suggestedName) {
            titleInput.value = picked.suggestedName;
          }
          if (picked.iconDataUrl) {
            pickedIconDataUrl = picked.iconDataUrl;
          }
          renderPreview();
        }
      } catch (err) {
        statusEl.textContent = t('games.errPickFile', { error: err });
      } finally {
        exePickBtn.disabled = false;
      }
    });

    coverPickBtn.addEventListener('click', async () => {
      if (coverPickBtn.disabled) return;
      coverPickBtn.disabled = true;
      statusEl.textContent = '';
      try {
        const dataUrl = await invoke('pick_game_cover', { gameId });
        if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/')) {
          hasCoverFile = true;
          removeCoverOnSave = false;
          uploadedNewCoverInModal = true;
          coverPreviewUrl = dataUrl;
          customCoverCache.set(gameId, dataUrl);
          renderPreview();
        }
      } catch (err) {
        statusEl.textContent = t('games.errPickCover', { error: err });
      } finally {
        coverPickBtn.disabled = false;
      }
    });

    coverClearBtn.addEventListener('click', () => {
      hasCoverFile = false;
      coverPreviewUrl = null;
      removeCoverOnSave = isEdit;
      renderPreview();
    });

    titleInput.addEventListener('input', () => {
      if (!hasCoverFile && !pickedIconDataUrl) renderPreview();
    });

    card.addEventListener('submit', async (e) => {
      e.preventDefault();
      const finalPath = exeInput.value.trim().replace(/^"+|"+$/g, '');
      const finalTitle = titleInput.value.trim();
      const finalArgs = argsInput.value.trim();

      if (!finalPath) {
        statusEl.textContent = t('games.errNeedPath');
        exeInput.focus();
        return;
      }
      if (!finalTitle) {
        statusEl.textContent = t('games.errNeedTitle');
        titleInput.focus();
        return;
      }

      if (removeCoverOnSave) {
        customCoverCache.delete(gameId);
        await invoke('delete_game_cover', { gameId }).catch(() => {});
      }

      const list = loadCustomGames();
      const entry = {
        id: gameId,
        title: finalTitle,
        path: finalPath,
        args: finalArgs,
        hasCustomCover: hasCoverFile,
        iconDataUrl: pickedIconDataUrl,
      };
      const idx = list.findIndex((x) => x.id === gameId);
      if (idx >= 0) {
        list[idx] = entry;
      } else {
        list.push(entry);
      }
      saveCustomGames(list);
      renderAllGames();
      closeModal(true);
    });

    document.body.appendChild(overlay);
    onLanguageChange(() => {
      if (!overlay.isConnected) return false;
      h2.textContent = isEdit ? t('games.modalEditTitle') : t('games.modalAddTitle');
      exeLbl.textContent = t('games.exeSection');
      exePickBtn.textContent = t('games.pickFileBtn');
      titleLbl.textContent = t('games.infoSection');
      titleInput.placeholder = t('games.titlePlaceholder');
      argsInput.placeholder = t('games.argsPlaceholder');
      coverLbl.textContent = t('games.coverSection');
      coverPickBtn.textContent = t('games.pickCoverBtn');
      coverClearBtn.textContent = t('games.resetCoverBtn');
      cancelBtn.textContent = t('common.cancel');
      saveBtn.textContent = isEdit ? t('common.save') : t('games.addToLibraryBtn');
      return true;
    });
    window.dispatchEvent(new CustomEvent('slate:modal-open', { detail: { open: true } }));
    renderPreview();
    if (!isEdit) exePickBtn.focus();
  };

  cards.addEventListener('click', async (event) => {
    const actionBtn = event.target.closest('.game-card-action-btn');
    const card = event.target.closest('.game-card');
    if (!card) return;

    const isCustom = card.dataset.custom === '1';
    const gameId = card.dataset.gameId;

    if (actionBtn && isCustom) {
      event.stopPropagation();
      const action = actionBtn.dataset.action;
      const list = loadCustomGames();
      const target = list.find((g) => g.id === gameId);
      if (!target) return;

      if (action === 'edit') {
        openCustomGameModal(target);
      } else if (action === 'delete') {
        const next = list.filter((g) => g.id !== gameId);
        saveCustomGames(next);
        customCoverCache.delete(gameId);
        invoke('delete_game_cover', { gameId }).catch(() => {});
        renderAllGames();
      }
      return;
    }

    const btn = card.querySelector('.game-play-btn');
    if (!btn) return;
    btn.textContent = t('games.launchingBtn');

    try {
      if (isCustom) {
        await invoke('launch_custom_game', {
          path: card.dataset.exePath || '',
          args: card.dataset.args || null,
        });
      } else {
        const uri = card.dataset.launchUri;
        if (!uri) {
          btn.textContent = t('games.playBtn');
          return;
        }
        await invoke('launch_game', { uri, exePath: card.dataset.exePath || null });
      }
      setTimeout(() => {
        btn.textContent = t('games.playBtn');
      }, 2000);
    } catch (error) {
      console.error('Slate: ошибка запуска игры:', error);
      btn.textContent = t('common.error');
      btn.title = String(error);
      setTimeout(() => {
        btn.textContent = t('games.playBtn');
        btn.title = '';
      }, 2600);
    }
  });

  filterBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      activeFilter = btn.dataset.filter || 'all';
      filterBtns.forEach((b) => b.classList.toggle('is-active', b === btn));
      renderAllGames();
    });
  });

  addCustomBtn?.addEventListener('click', () => openCustomGameModal(null));
  refreshBtn?.addEventListener('click', loadGames);
  window.addEventListener('slate:session-restored', () => loadGames());
  if (typeof window.__TAURI__?.event?.listen === 'function') {
    window.__TAURI__.event.listen('game-cover-updated', (ev) => {
      const { gameId, coverUrl } = ev?.payload || {};
      if (!gameId || !coverUrl) return;
      const entry = scannedGames.find((g) => g.id === gameId);
      if (entry) entry.cover_url = coverUrl;
      const cardEl = Array.from(cards.querySelectorAll('.game-card')).find(
        (el) => el.dataset.gameId === gameId,
      );
      if (!cardEl) return;
      const coverBox = cardEl.querySelector('.game-cover');
      if (!coverBox) return;
      const rawTitle = entry?.title || cardEl.querySelector('.game-title')?.textContent || '';
      const title = escapeHtml(rawTitle);
      const firstLetter = escapeHtml((rawTitle && rawTitle[0]) || '?');
      coverBox.innerHTML = buildCoverInner(coverUrl, entry?.icon_url || '', title, firstLetter);
      bindCoverErrors(coverBox);
    }).catch(() => {});
  }
  onLanguageChange(() => {
    applyTranslations(toolbar);
    renderAllGames();
  });
  loadGames();
  return host;
}

export function mountGamesModule(containerEl) {
  if (!containerEl) return false;
  if (!gamesInitialized || !gamesHostEl) {
    gamesInitialized = true;
    gamesHostEl = buildGamesHost();
  }
  if (gamesHostEl.parentElement !== containerEl) {
    containerEl.replaceChildren(gamesHostEl);
  }
  registerExternalDropTarget('games-library', {
    widget: { id: 'games-library', zIndex: 1 },
    cardEl: containerEl,
    dropzoneEl: containerEl,
    addPaths: (paths) => addCustomGamesFromPaths(paths),
  });
  return true;
}

export function detachGamesModuleFrom(containerEl) {
  if (!gamesHostEl || !containerEl) return;
  if (gamesHostEl.parentElement === containerEl) {
    gamesHostEl.remove();
  }
}

export function ensureGamesInitialized(containerEl = null) {
  const target = containerEl || document.getElementById('grid-games');
  if (!target) return;
  mountGamesModule(target);
}
