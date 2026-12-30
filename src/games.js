const { invoke } = window.__TAURI__.core;

import { t, applyTranslations, onLanguageChange } from './i18n.js';
import { createChromeIconSvg } from './ui-icons.js';
import { registerExternalDropTarget } from './widgets-extra.js';
import { toAssetUrl, resolveMediaRef } from './utils/asset-url.js';

const CUSTOM_GAMES_KEY = 'slate_custom_games';
const LOCAL_GAME_FOLDERS_KEY = 'slate_local_game_folders';
const IGNORED_LOCAL_DIRS_KEY = 'slate_ignored_local_game_dirs';
const GAME_DROP_EXTS = new Set(['exe', 'lnk', 'bat', 'cmd']);
let gamesInitialized = false;
let gamesHostEl = null;
let liveRenderCustomGames = null;
let liveScheduleAutoCovers = null;
let liveScannedGamesRef = [];
let activeGameCtxCleanup = null;

function normalizeTitleForMiss(title) {
  return String(title || '').trim().toLowerCase();
}

function flushGamesStorage() {
  try {
    window.__slateFlushStorage?.();
  } catch {
    // ignore flush errors
  }
}

function loadStringListKey(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out = [];
    const seen = new Set();
    for (const item of parsed) {
      const s = typeof item === 'string' ? item.trim() : '';
      if (!s) continue;
      const norm = normalizeGameCompareKey(s).replace(/\\+$/, '');
      if (seen.has(norm)) continue;
      seen.add(norm);
      out.push(s);
    }
    return out;
  } catch {
    return [];
  }
}

function saveStringListKey(key, list) {
  try {
    localStorage.setItem(key, JSON.stringify(Array.isArray(list) ? list : []));
  } catch {
    // ignore storage errors
  }
  flushGamesStorage();
}

function closeGameContextMenu() {
  if (typeof activeGameCtxCleanup === 'function') {
    activeGameCtxCleanup();
    activeGameCtxCleanup = null;
  }
}

function normalizeCustomGameEntry(g) {
  if (!g || typeof g !== 'object') return null;
  const id = String(g.id || '').trim();
  const path = String(g.path || '').trim();
  const title = String(g.title || '').trim();
  if (!id || !path || !title) return null;
  const hasCustomCover = Boolean(g.hasCustomCover);
  const coverPath = typeof g.coverPath === 'string' ? g.coverPath.trim() : '';
  const iconPath = typeof g.iconPath === 'string' ? g.iconPath.trim() : '';
  const rawMode = g.coverMode;
  const coverMode =
    rawMode === 'auto' || rawMode === 'custom' || rawMode === 'icon'
      ? rawMode
      : coverPath || hasCustomCover
        ? 'custom'
        : 'auto';
  return {
    id,
    title,
    path,
    folderPath: typeof g.folderPath === 'string' ? g.folderPath.trim() : '',
    args: String(g.args || ''),
    hasCustomCover,
    coverPath,
    coverMode,
    coverMissFor: typeof g.coverMissFor === 'string' ? normalizeTitleForMiss(g.coverMissFor) : '',
    coverMissAt: Number.isFinite(Number(g.coverMissAt)) ? Number(g.coverMissAt) : 0,
    iconPath,
    iconDataUrl:
      typeof g.iconDataUrl === 'string' && g.iconDataUrl.startsWith('data:image/')
        ? g.iconDataUrl
        : null,
  };
}

function normalizeGameCompareKey(raw) {
  return String(raw || '').trim().replace(/^["']|["']$/g, '').replace(/\//g, '\\').toLowerCase();
}

function readCustomGamesRaw() {
  try {
    const raw = localStorage.getItem(CUSTOM_GAMES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(normalizeCustomGameEntry).filter(Boolean);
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
      folderPath: '',
      args: String(info?.args || ''),
      hasCustomCover: false,
      coverPath: '',
      coverMode: 'auto',
      coverMissFor: '',
      coverMissAt: 0,
      iconPath: '',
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
    flushGamesStorage();
    liveRenderCustomGames?.();
    liveScheduleAutoCovers?.(added);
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
  const customIconCache = new Map();
  const inFlightCoverMatchIds = new Set();
  let scannedGames = [];
  let pendingLocalCandidates = [];
  let localScanInFlight = false;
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
      return parsed.map(normalizeCustomGameEntry).filter(Boolean);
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
    flushGamesStorage();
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
      <button type="button" id="btn-local-game-folders" data-i18n-title="games.foldersBtn" title="${escapeHtml(t('games.foldersBtn'))}">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><line x1="12" y1="11" x2="12" y2="17"/><line x1="9" y1="14" x2="15" y2="14"/></svg>
        <span data-i18n="games.foldersBtn">${escapeHtml(t('games.foldersBtn'))}</span>
      </button>
      <button type="button" id="btn-add-custom-game" data-i18n="games.addGameBtn">${escapeHtml(t('games.addGameBtn'))}</button>
      <button type="button" id="btn-refresh-games" data-i18n="games.refreshBtn">${escapeHtml(t('games.refreshBtn'))}</button>
    </div>
  `;

  const discoveryBanner = document.createElement('div');
  discoveryBanner.className = 'games-discovery-banner';
  discoveryBanner.hidden = true;
  const discoveryLeft = document.createElement('div');
  discoveryLeft.className = 'games-discovery-left';
  discoveryLeft.appendChild(createChromeIconSvg('search', 14));
  const discoveryText = document.createElement('span');
  discoveryText.className = 'games-discovery-text';
  discoveryLeft.appendChild(discoveryText);
  const discoveryActions = document.createElement('div');
  discoveryActions.className = 'games-discovery-actions';
  const discoveryReviewBtn = document.createElement('button');
  discoveryReviewBtn.type = 'button';
  discoveryReviewBtn.className = 'slate-btn slate-btn-primary slate-btn-sm';
  discoveryReviewBtn.textContent = t('games.reviewFoundBtn');
  const discoveryDismissBtn = document.createElement('button');
  discoveryDismissBtn.type = 'button';
  discoveryDismissBtn.className = 'games-discovery-dismiss';
  discoveryDismissBtn.title = t('common.close');
  discoveryDismissBtn.setAttribute('aria-label', t('common.close'));
  discoveryDismissBtn.appendChild(createChromeIconSvg('close', 13));
  discoveryActions.append(discoveryReviewBtn, discoveryDismissBtn);
  discoveryBanner.append(discoveryLeft, discoveryActions);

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

  host.append(toolbar, discoveryBanner, cards, dropOverlay);

  liveRenderCustomGames = () => renderAllGames();

  const countEl = toolbar.querySelector('#games-count');
  const localFoldersBtn = toolbar.querySelector('#btn-local-game-folders');
  const addCustomBtn = toolbar.querySelector('#btn-add-custom-game');
  const refreshBtn = toolbar.querySelector('#btn-refresh-games');
  const filterBtns = Array.from(toolbar.querySelectorAll('.games-filter-pill'));

  const syncDiscoveryBanner = () => {
    const n = pendingLocalCandidates.length;
    discoveryBanner.hidden = n === 0;
    if (n > 0) {
      discoveryText.textContent = t('games.foundBannerText', { count: n });
      discoveryReviewBtn.textContent = t('games.reviewFoundBtn');
    }
  };

  const updateLiveCardCover = (gameId, coverUrl, iconUrl, rawTitle) => {
    const cardEl = Array.from(cards.querySelectorAll('.game-card')).find(
      (el) => el.dataset.gameId === gameId,
    );
    if (!cardEl) return;
    const coverBox = cardEl.querySelector('.game-cover');
    if (!coverBox) return;
    const title = escapeHtml(rawTitle || '');
    const firstLetter = escapeHtml((rawTitle && rawTitle[0]) || '?');
    coverBox.innerHTML = buildCoverInner(coverUrl || '', iconUrl || '', title, firstLetter);
    bindCoverErrors(coverBox);
  };

  const hydrateCustomCovers = async (customGames) => {
    let loadedAny = false;
    const coverPathsToLoad = [];
    const coverPathOwners = new Map();
    const iconPathsToLoad = [];
    const iconPathOwners = new Map();
    const legacyLoad = [];

    for (const g of customGames) {
      if (g.coverMode !== 'icon') {
        if (g.coverPath && !customCoverCache.has(g.id)) {
          coverPathsToLoad.push(g.coverPath);
          const arr = coverPathOwners.get(g.coverPath) || [];
          arr.push(g.id);
          coverPathOwners.set(g.coverPath, arr);
        } else if (g.hasCustomCover && !g.coverPath && !customCoverCache.has(g.id)) {
          legacyLoad.push(g);
        }
      }
      if (!g.iconDataUrl && g.iconPath && !customIconCache.has(g.id)) {
        iconPathsToLoad.push(g.iconPath);
        const arr = iconPathOwners.get(g.iconPath) || [];
        arr.push(g.id);
        iconPathOwners.set(g.iconPath, arr);
      }
    }

    const jobs = [];
    if (coverPathsToLoad.length > 0) {
      jobs.push(
        invoke('load_local_game_covers', { paths: coverPathsToLoad })
          .then((map) => {
            if (!map || typeof map !== 'object') return;
            for (const [p, ids] of coverPathOwners.entries()) {
              const url = resolveMediaRef(map[p]);
              for (const id of ids) {
                if (url) {
                  customCoverCache.set(id, url);
                  loadedAny = true;
                }
              }
            }
          })
          .catch(() => {}),
      );
    }
    if (iconPathsToLoad.length > 0) {
      jobs.push(
        invoke('load_app_icons', { paths: iconPathsToLoad })
          .then((map) => {
            if (!map || typeof map !== 'object') return;
            for (const [p, ids] of iconPathOwners.entries()) {
              const url = resolveMediaRef(map[p]);
              for (const id of ids) {
                if (url) {
                  customIconCache.set(id, url);
                  loadedAny = true;
                }
              }
            }
          })
          .catch(() => {}),
      );
    }
    for (const g of legacyLoad) {
      jobs.push(
        invoke('load_game_cover', { gameId: g.id })
          .then((res) => {
            const url = resolveMediaRef(res);
            if (url) {
              customCoverCache.set(g.id, url);
              loadedAny = true;
            } else {
              customCoverCache.set(g.id, null);
            }
          })
          .catch(() => {
            customCoverCache.set(g.id, null);
          }),
      );
    }

    if (jobs.length > 0) await Promise.all(jobs);
    if (loadedAny) renderAllGames();
  };

  const applyAutoMatchResult = (gameId, match, forceOverwrite = false) => {
    const displayUrl = resolveMediaRef(match);
    if (!match?.coverPath || !displayUrl) return false;
    const list = loadCustomGames();
    const idx = list.findIndex((g) => g.id === gameId);
    if (idx < 0) return false;
    if (!forceOverwrite && (list[idx].coverMode === 'custom' || list[idx].coverMode === 'icon')) {
      return false;
    }
    list[idx] = {
      ...list[idx],
      coverPath: match.coverPath,
      coverMode: 'auto',
      coverMissFor: '',
      coverMissAt: 0,
      hasCustomCover: false,
    };
    saveCustomGames(list);
    customCoverCache.set(gameId, displayUrl);
    updateLiveCardCover(
      gameId,
      displayUrl,
      list[idx].iconDataUrl || customIconCache.get(gameId) || '',
      list[idx].title,
    );
    return true;
  };

  const recordCoverMiss = (gameId, titleNorm) => {
    const list = loadCustomGames();
    const idx = list.findIndex((g) => g.id === gameId);
    if (idx < 0) return;
    if (normalizeTitleForMiss(list[idx].title) !== titleNorm) return;
    if (list[idx].coverPath || list[idx].coverMode === 'custom' || list[idx].coverMode === 'icon') {
      return;
    }
    list[idx] = {
      ...list[idx],
      coverMissFor: titleNorm,
      coverMissAt: Date.now(),
    };
    saveCustomGames(list);
  };

  const scheduleAutoCoverMatches = async (entries) => {
    const queue = (Array.isArray(entries) ? entries : []).filter((g) => {
      if (!g?.id || !g?.title) return false;
      if (g.coverPath || g.hasCustomCover) return false;
      if (g.coverMode === 'icon' || g.coverMode === 'custom') return false;
      if (g.coverMissFor === normalizeTitleForMiss(g.title)) return false;
      if (inFlightCoverMatchIds.has(g.id)) return false;
      return true;
    });
    if (queue.length === 0) return;
    for (const entry of queue) inFlightCoverMatchIds.add(entry.id);

    let cursor = 0;
    const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
      while (cursor < queue.length) {
        const entry = queue[cursor];
        cursor += 1;
        const titleNorm = normalizeTitleForMiss(entry.title);
        try {
          const match = await invoke('match_local_game_cover', {
            title: entry.title,
            force: false,
          });
          if (match?.coverPath && resolveMediaRef(match)) {
            applyAutoMatchResult(entry.id, match, false);
          } else {
            recordCoverMiss(entry.id, titleNorm);
          }
        } catch {
          // Keep .exe icon fallback silently on network error
        } finally {
          inFlightCoverMatchIds.delete(entry.id);
        }
      }
    });
    await Promise.all(workers);
  };

  liveScheduleAutoCovers = (entries) => {
    scheduleAutoCoverMatches(entries);
  };

  const buildUnifiedGames = () => {
    const customList = loadCustomGames().map((g) => ({
      id: g.id,
      title: g.title,
      platform: 'pc',
      isCustom: true,
      path: g.path,
      folderPath: g.folderPath,
      args: g.args,
      coverMode: g.coverMode,
      coverPath: g.coverPath,
      launch_uri: '',
      exe_path: g.path,
      cover_url: g.coverMode === 'icon' ? '' : customCoverCache.get(g.id) || '',
      icon_url: g.iconDataUrl || customIconCache.get(g.id) || '',
    }));

    const combined = [
      ...scannedGames.map((g) => ({
        ...g,
        cover_url: toAssetUrl(g.cover_url, g.cover_mtime_ms),
        icon_url: toAssetUrl(g.icon_url),
        isCustom: false,
      })),
      ...customList,
    ];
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

  const collectKnownGamePaths = () => {
    const known = [];
    for (const g of scannedGames) {
      if (g?.exe_path) {
        known.push(g.exe_path);
        const sep = Math.max(g.exe_path.lastIndexOf('\\'), g.exe_path.lastIndexOf('/'));
        if (sep > 2) known.push(g.exe_path.slice(0, sep));
      }
    }
    for (const g of loadCustomGames()) {
      if (g?.path) known.push(g.path);
      if (g?.folderPath) known.push(g.folderPath);
    }
    return known;
  };

  const openFoundLocalGamesModal = async (candidates) => {
    if (!Array.isArray(candidates) || candidates.length === 0) return;

    const iconPaths = candidates.map((c) => c.iconPath).filter(Boolean);
    let iconMap = {};
    if (iconPaths.length > 0) {
      try {
        iconMap = (await invoke('load_app_icons', { paths: iconPaths })) || {};
      } catch {
        iconMap = {};
      }
    }

    const overlay = document.createElement('div');
    overlay.className = 'slate-modal-overlay';

    const card = document.createElement('div');
    card.className = 'slate-modal-card space-modal-card';
    card.style.maxWidth = '560px';

    const head = document.createElement('div');
    head.className = 'slate-modal-head';
    const h2 = document.createElement('h2');
    h2.className = 'slate-modal-title';
    h2.textContent = t('games.foundModalTitle');
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'slate-modal-close';
    closeBtn.replaceChildren(createChromeIconSvg('close', 14));
    head.append(h2, closeBtn);

    const body = document.createElement('div');
    body.className = 'slate-modal-body';

    const scroll = document.createElement('div');
    scroll.className = 'space-modal-scroll';

    const rowsState = candidates.map((cand) => ({
      cand,
      checked: true,
      name: cand.cleanName || cand.rawFolderName || '',
    }));

    const chkRefs = [];
    for (const rowItem of rowsState) {
      const row = document.createElement('div');
      row.className = 'games-found-row is-checked';

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = true;

      const iconWrap = document.createElement('div');
      iconWrap.className = 'games-found-icon';
      const iconUrl = rowItem.cand.iconPath ? resolveMediaRef(iconMap[rowItem.cand.iconPath]) : '';
      if (iconUrl) {
        const img = document.createElement('img');
        img.src = iconUrl;
        img.alt = '';
        img.loading = 'lazy';
        img.decoding = 'async';
        img.draggable = false;
        iconWrap.appendChild(img);
      } else {
        iconWrap.appendChild(createChromeIconSvg('app', 18));
      }

      const fields = document.createElement('div');
      fields.className = 'games-found-fields';
      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.className = 'slate-input games-found-name-input';
      nameInput.maxLength = 96;
      nameInput.value = rowItem.name;
      nameInput.addEventListener('input', () => {
        rowItem.name = nameInput.value;
      });

      const pathSub = document.createElement('div');
      pathSub.className = 'games-found-path';
      pathSub.textContent = rowItem.cand.exePath;
      pathSub.title = rowItem.cand.exePath;

      fields.append(nameInput, pathSub);
      row.append(chk, iconWrap, fields);
      scroll.appendChild(row);
      chkRefs.push({ chk, row, rowItem });
    }

    const footer = document.createElement('div');
    footer.className = 'space-modal-footer games-found-footer';
    const toggleAllBtn = document.createElement('button');
    toggleAllBtn.type = 'button';
    toggleAllBtn.className = 'slate-btn slate-btn-sm';
    const rightBtns = document.createElement('div');
    rightBtns.className = 'slate-row';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'slate-btn';
    cancelBtn.textContent = t('common.cancel');
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'slate-btn slate-btn-primary';
    rightBtns.append(cancelBtn, confirmBtn);
    footer.append(toggleAllBtn, rightBtns);

    const syncFooter = () => {
      const selectedCount = rowsState.filter((r) => r.checked).length;
      confirmBtn.textContent = t('games.foundAddSelectedBtn', { count: selectedCount });
      toggleAllBtn.textContent =
        selectedCount === rowsState.length ? t('games.foundDeselectAll') : t('games.foundSelectAll');
    };

    for (const ref of chkRefs) {
      ref.chk.addEventListener('change', () => {
        ref.rowItem.checked = ref.chk.checked;
        ref.row.classList.toggle('is-checked', ref.chk.checked);
        syncFooter();
      });
    }

    toggleAllBtn.addEventListener('click', () => {
      const allChecked = rowsState.every((r) => r.checked);
      const next = !allChecked;
      for (const ref of chkRefs) {
        ref.rowItem.checked = next;
        ref.chk.checked = next;
        ref.row.classList.toggle('is-checked', next);
      }
      syncFooter();
    });

    let closed = false;
    const onEsc = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeModal();
      }
    };
    const closeModal = () => {
      if (closed) return;
      closed = true;
      window.removeEventListener('keydown', onEsc, true);
      overlay.classList.add('is-closing');
      setTimeout(() => {
        overlay.remove();
        window.dispatchEvent(new CustomEvent('slate:modal-open', { detail: { open: false } }));
      }, 150);
    };

    closeBtn.addEventListener('click', closeModal);
    cancelBtn.addEventListener('click', closeModal);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeModal();
    });
    window.addEventListener('keydown', onEsc, true);

    confirmBtn.addEventListener('click', () => {
      const list = loadCustomGames();
      const knownExe = new Set(list.map((g) => normalizeGameCompareKey(g.path)));
      const ignored = loadStringListKey(IGNORED_LOCAL_DIRS_KEY);
      const ignoredSet = new Set(ignored.map((d) => normalizeGameCompareKey(d).replace(/\\+$/, '')));
      const addedEntries = [];

      for (const rowItem of rowsState) {
        const folderNorm = normalizeGameCompareKey(rowItem.cand.folderPath).replace(/\\+$/, '');
        if (!rowItem.checked) {
          if (folderNorm && !ignoredSet.has(folderNorm)) {
            ignoredSet.add(folderNorm);
            ignored.push(rowItem.cand.folderPath);
          }
          continue;
        }
        const exeNorm = normalizeGameCompareKey(rowItem.cand.exePath);
        if (knownExe.has(exeNorm)) continue;
        knownExe.add(exeNorm);
        const cleanTitle = (rowItem.name || rowItem.cand.cleanName || rowItem.cand.rawFolderName).trim();
        if (!cleanTitle) continue;
        const entry = {
          id: `custom_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
          title: cleanTitle.slice(0, 96),
          path: rowItem.cand.exePath,
          folderPath: rowItem.cand.folderPath,
          args: '',
          hasCustomCover: false,
          coverPath: '',
          coverMode: 'auto',
          coverMissFor: '',
          coverMissAt: 0,
          iconPath: rowItem.cand.iconPath || '',
          iconDataUrl: rowItem.cand.iconPath ? iconMap[rowItem.cand.iconPath] || null : null,
        };
        list.push(entry);
        addedEntries.push(entry);
      }

      saveStringListKey(IGNORED_LOCAL_DIRS_KEY, ignored);
      if (addedEntries.length > 0) {
        saveCustomGames(list);
        emitGamesToast(t('games.toastAddedCount', { count: addedEntries.length }));
        renderAllGames();
        scheduleAutoCoverMatches(addedEntries);
      }
      pendingLocalCandidates = [];
      syncDiscoveryBanner();
      closeModal();
    });

    syncFooter();
    body.append(scroll, footer);
    card.append(head, body);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    window.dispatchEvent(new CustomEvent('slate:modal-open', { detail: { open: true } }));
  };

  const scanLocalFolders = async ({ openImmediately = false } = {}) => {
    const folders = loadStringListKey(LOCAL_GAME_FOLDERS_KEY);
    if (folders.length === 0) {
      pendingLocalCandidates = [];
      syncDiscoveryBanner();
      return [];
    }
    if (localScanInFlight) return pendingLocalCandidates;
    localScanInFlight = true;
    try {
      const knownPaths = collectKnownGamePaths();
      const ignoredDirs = loadStringListKey(IGNORED_LOCAL_DIRS_KEY);
      const found = await invoke('scan_local_game_folders', {
        folders,
        knownPaths,
        ignoredDirs,
      });
      pendingLocalCandidates = Array.isArray(found) ? found : [];
      syncDiscoveryBanner();
      if (openImmediately) {
        if (pendingLocalCandidates.length > 0) {
          openFoundLocalGamesModal(pendingLocalCandidates);
        } else {
          emitGamesToast(t('games.scanNoneFound'));
        }
      }
      return pendingLocalCandidates;
    } catch {
      return [];
    } finally {
      localScanInFlight = false;
    }
  };

  const openLocalFoldersModal = () => {
    const overlay = document.createElement('div');
    overlay.className = 'slate-modal-overlay';

    const card = document.createElement('div');
    card.className = 'slate-modal-card space-modal-card';
    card.style.maxWidth = '520px';

    const head = document.createElement('div');
    head.className = 'slate-modal-head';
    const h2 = document.createElement('h2');
    h2.className = 'slate-modal-title';
    h2.textContent = t('games.foldersModalTitle');
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'slate-modal-close';
    closeBtn.replaceChildren(createChromeIconSvg('close', 14));
    head.append(h2, closeBtn);

    const body = document.createElement('div');
    body.className = 'slate-modal-body';
    const scroll = document.createElement('div');
    scroll.className = 'space-modal-scroll';

    const foldersSec = document.createElement('div');
    foldersSec.className = 'slate-modal-section';
    const foldersHead = document.createElement('div');
    foldersHead.className = 'space-widgets-sec-head';
    const foldersLbl = document.createElement('div');
    foldersLbl.className = 'slate-section-label';
    foldersLbl.textContent = t('games.foldersSection');
    const addFolderBtn = document.createElement('button');
    addFolderBtn.type = 'button';
    addFolderBtn.className = 'slate-btn slate-btn-sm';
    addFolderBtn.append(createChromeIconSvg('plus', 12), Object.assign(document.createElement('span'), { textContent: t('games.addFolderBtn') }));
    foldersHead.append(foldersLbl, addFolderBtn);
    const foldersListEl = document.createElement('div');
    foldersListEl.className = 'games-folders-list';
    foldersSec.append(foldersHead, foldersListEl);

    const ignoredSec = document.createElement('div');
    ignoredSec.className = 'slate-modal-section';
    const ignoredHead = document.createElement('div');
    ignoredHead.className = 'space-widgets-sec-head games-ignored-head';
    const ignoredLbl = document.createElement('div');
    ignoredLbl.className = 'slate-section-label';
    const ignoredClearBtn = document.createElement('button');
    ignoredClearBtn.type = 'button';
    ignoredClearBtn.className = 'slate-btn slate-btn-sm';
    ignoredClearBtn.textContent = t('games.ignoredClearBtn');
    ignoredHead.append(ignoredLbl, ignoredClearBtn);
    const ignoredListEl = document.createElement('div');
    ignoredListEl.className = 'games-folders-list';
    ignoredSec.append(ignoredHead, ignoredListEl);

    const footer = document.createElement('div');
    footer.className = 'space-modal-footer';
    const scanNowBtn = document.createElement('button');
    scanNowBtn.type = 'button';
    scanNowBtn.className = 'slate-btn slate-btn-primary';
    scanNowBtn.textContent = t('games.scanNowBtn');
    const doneBtn = document.createElement('button');
    doneBtn.type = 'button';
    doneBtn.className = 'slate-btn';
    doneBtn.textContent = t('common.done');
    footer.append(scanNowBtn, doneBtn);

    const renderFoldersContent = () => {
      const folders = loadStringListKey(LOCAL_GAME_FOLDERS_KEY);
      foldersListEl.replaceChildren();
      if (folders.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'space-widget-order-empty';
        empty.textContent = t('games.foldersEmpty');
        foldersListEl.appendChild(empty);
      } else {
        for (const folder of folders) {
          const row = document.createElement('div');
          row.className = 'games-folder-row';
          const icon = createChromeIconSvg('folder', 14);
          const pathEl = document.createElement('span');
          pathEl.className = 'games-folder-path';
          pathEl.textContent = folder;
          pathEl.title = folder;
          const rmBtn = document.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'space-widget-mini-btn is-danger';
          rmBtn.title = t('games.removeFolderTitle');
          rmBtn.appendChild(createChromeIconSvg('close', 12));
          rmBtn.addEventListener('click', () => {
            const next = loadStringListKey(LOCAL_GAME_FOLDERS_KEY).filter((f) => f !== folder);
            saveStringListKey(LOCAL_GAME_FOLDERS_KEY, next);
            renderFoldersContent();
          });
          row.append(icon, pathEl, rmBtn);
          foldersListEl.appendChild(row);
        }
      }
      scanNowBtn.disabled = folders.length === 0;

      const ignored = loadStringListKey(IGNORED_LOCAL_DIRS_KEY);
      ignoredLbl.textContent = t('games.ignoredSection', { count: ignored.length });
      ignoredSec.hidden = ignored.length === 0;
      ignoredListEl.replaceChildren();
      for (const dir of ignored) {
        const row = document.createElement('div');
        row.className = 'games-folder-row is-ignored';
        const pathEl = document.createElement('span');
        pathEl.className = 'games-folder-path';
        pathEl.textContent = dir;
        pathEl.title = dir;
        const restoreBtn = document.createElement('button');
        restoreBtn.type = 'button';
        restoreBtn.className = 'slate-btn slate-btn-sm';
        restoreBtn.textContent = t('games.ignoredRestoreBtn');
        restoreBtn.addEventListener('click', () => {
          const next = loadStringListKey(IGNORED_LOCAL_DIRS_KEY).filter((d) => d !== dir);
          saveStringListKey(IGNORED_LOCAL_DIRS_KEY, next);
          renderFoldersContent();
        });
        row.append(pathEl, restoreBtn);
        ignoredListEl.appendChild(row);
      }
    };

    let closed = false;
    const onEsc = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeModal();
      }
    };
    const closeModal = () => {
      if (closed) return;
      closed = true;
      window.removeEventListener('keydown', onEsc, true);
      overlay.classList.add('is-closing');
      setTimeout(() => {
        overlay.remove();
        window.dispatchEvent(new CustomEvent('slate:modal-open', { detail: { open: false } }));
      }, 150);
    };

    addFolderBtn.addEventListener('click', async () => {
      try {
        const picked = await invoke('pick_local_game_folder');
        if (!picked) return;
        const cur = loadStringListKey(LOCAL_GAME_FOLDERS_KEY);
        const norm = normalizeGameCompareKey(picked).replace(/\\+$/, '');
        if (!cur.some((f) => normalizeGameCompareKey(f).replace(/\\+$/, '') === norm)) {
          cur.push(picked);
          saveStringListKey(LOCAL_GAME_FOLDERS_KEY, cur);
          renderFoldersContent();
        }
      } catch {
        // ignore cancel
      }
    });

    ignoredClearBtn.addEventListener('click', () => {
      saveStringListKey(IGNORED_LOCAL_DIRS_KEY, []);
      renderFoldersContent();
    });

    scanNowBtn.addEventListener('click', async () => {
      scanNowBtn.disabled = true;
      scanNowBtn.textContent = t('games.scanningFoldersBtn');
      const found = await scanLocalFolders({ openImmediately: false });
      closeModal();
      if (found.length > 0) {
        setTimeout(() => openFoundLocalGamesModal(found), 165);
      } else {
        emitGamesToast(t('games.scanNoneFound'));
      }
    });

    closeBtn.addEventListener('click', closeModal);
    doneBtn.addEventListener('click', closeModal);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeModal();
    });
    window.addEventListener('keydown', onEsc, true);

    renderFoldersContent();
    scroll.append(foldersSec, ignoredSec);
    body.append(scroll, footer);
    card.append(head, body);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    window.dispatchEvent(new CustomEvent('slate:modal-open', { detail: { open: true } }));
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
      console.error('Slate: scan_games failed:', error);
    }
    renderAllGames();
    scheduleAutoCoverMatches(customList);
    if (loadStringListKey(LOCAL_GAME_FOLDERS_KEY).length > 0) {
      scanLocalFolders({ openImmediately: false });
    }
  }

  const openCustomGameModal = (existing = null) => {
    const isEdit = Boolean(existing);
    const gameId =
      existing?.id ||
      `custom_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

    let pickedPath = existing?.path || '';
    let pickedIconDataUrl = existing?.iconDataUrl || null;
    let pickedCoverPath = existing?.coverPath || '';
    let pickedCoverMode = existing?.coverMode || 'auto';
    let hasCoverFile = pickedCoverMode !== 'icon' && Boolean(existing?.hasCustomCover || pickedCoverPath);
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
        const picked = await invoke('pick_local_game_cover_file', { gameId });
        const pickedUrl = resolveMediaRef(picked);
        if (picked?.coverPath && pickedUrl) {
          pickedCoverPath = picked.coverPath;
          pickedCoverMode = 'custom';
          hasCoverFile = true;
          removeCoverOnSave = false;
          uploadedNewCoverInModal = true;
          coverPreviewUrl = pickedUrl;
          customCoverCache.set(gameId, pickedUrl);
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
      pickedCoverPath = '';
      pickedCoverMode = 'icon';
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

      const renamed = isEdit && normalizeTitleForMiss(finalTitle) !== normalizeTitleForMiss(existing.title);
      const nextMode = hasCoverFile
        ? pickedCoverMode
        : pickedCoverMode === 'icon'
          ? 'icon'
          : 'auto';
      const shouldRematch =
        nextMode === 'auto' && (!hasCoverFile || renamed);
      if (renamed && nextMode === 'auto') {
        customCoverCache.delete(gameId);
      }

      const list = loadCustomGames();
      const entry = {
        id: gameId,
        title: finalTitle,
        path: finalPath,
        folderPath: existing?.folderPath || '',
        args: finalArgs,
        hasCustomCover: nextMode === 'custom' && hasCoverFile && !pickedCoverPath,
        coverPath: nextMode === 'icon' || (renamed && nextMode === 'auto') ? '' : pickedCoverPath,
        coverMode: nextMode,
        coverMissFor: renamed && nextMode === 'auto' ? '' : existing?.coverMissFor || '',
        coverMissAt: renamed && nextMode === 'auto' ? 0 : existing?.coverMissAt || 0,
        iconPath: existing?.iconPath || '',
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
      if (shouldRematch) {
        scheduleAutoCoverMatches([entry]);
      }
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

  cards.addEventListener('contextmenu', (event) => {
    const card = event.target.closest('.game-card');
    if (!card || card.dataset.custom !== '1') return;
    const gameId = card.dataset.gameId;
    const list = loadCustomGames();
    const target = list.find((g) => g.id === gameId);
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();

    closeGameContextMenu();
    const menu = document.createElement('div');
    menu.className = 'space-context-menu';
    menu.setAttribute('role', 'menu');

    const addItem = ({ iconKind, label, disabled = false, danger = false, onClick }) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `space-context-item${danger ? ' is-danger' : ''}`;
      btn.setAttribute('role', 'menuitem');
      btn.disabled = disabled;
      btn.append(createChromeIconSvg(iconKind, 13), Object.assign(document.createElement('span'), { textContent: label }));
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeGameContextMenu();
        if (!disabled) onClick?.();
      });
      menu.appendChild(btn);
    };

    const hasActiveCover = target.coverMode !== 'icon' && Boolean(target.coverPath || target.hasCustomCover);

    addItem({
      iconKind: 'play',
      label: t('games.ctxPlay'),
      onClick: () => card.click(),
    });
    menu.appendChild(Object.assign(document.createElement('div'), { className: 'space-context-sep' }));
    addItem({
      iconKind: 'image',
      label: t('games.ctxCustomCover'),
      onClick: async () => {
        try {
          const picked = await invoke('pick_local_game_cover_file', { gameId: target.id });
          const pickedUrl = resolveMediaRef(picked);
          if (!picked?.coverPath || !pickedUrl) return;
          const nextList = loadCustomGames();
          const idx = nextList.findIndex((g) => g.id === target.id);
          if (idx < 0) return;
          nextList[idx] = {
            ...nextList[idx],
            coverPath: picked.coverPath,
            coverMode: 'custom',
            coverMissFor: '',
            coverMissAt: 0,
            hasCustomCover: false,
          };
          saveCustomGames(nextList);
          customCoverCache.set(target.id, pickedUrl);
          updateLiveCardCover(
            target.id,
            pickedUrl,
            nextList[idx].iconDataUrl || customIconCache.get(target.id) || '',
            nextList[idx].title,
          );
        } catch {
          // ignore cancel
        }
      },
    });
    addItem({
      iconKind: 'reset',
      label: t('games.ctxResetIcon'),
      disabled: !hasActiveCover,
      onClick: () => {
        const nextList = loadCustomGames();
        const idx = nextList.findIndex((g) => g.id === target.id);
        if (idx < 0) return;
        nextList[idx] = {
          ...nextList[idx],
          coverPath: '',
          coverMode: 'icon',
          coverMissFor: '',
          coverMissAt: 0,
          hasCustomCover: false,
        };
        saveCustomGames(nextList);
        customCoverCache.delete(target.id);
        invoke('delete_game_cover', { gameId: target.id }).catch(() => {});
        updateLiveCardCover(
          target.id,
          '',
          nextList[idx].iconDataUrl || customIconCache.get(target.id) || '',
          nextList[idx].title,
        );
        emitGamesToast(t('games.coverResetToast'));
      },
    });
    addItem({
      iconKind: 'search',
      label: t('games.ctxRefreshCover'),
      onClick: async () => {
        const titleNorm = normalizeTitleForMiss(target.title);
        try {
          const match = await invoke('match_local_game_cover', { title: target.title, force: true });
          if (match?.coverPath && resolveMediaRef(match)) {
            applyAutoMatchResult(target.id, match, true);
            emitGamesToast(t('games.coverMatchedToast', { name: target.title }));
          } else {
            recordCoverMiss(target.id, titleNorm);
            emitGamesToast(t('games.coverMatchNotFound', { name: target.title }));
          }
        } catch {
          emitGamesToast(t('games.coverMatchNotFound', { name: target.title }));
        }
      },
    });
    menu.appendChild(Object.assign(document.createElement('div'), { className: 'space-context-sep' }));
    addItem({
      iconKind: 'rename',
      label: t('games.editGameTitle'),
      onClick: () => openCustomGameModal(target),
    });
    addItem({
      iconKind: 'close',
      label: t('games.deleteGameTitle'),
      danger: true,
      onClick: () => {
        const nextList = loadCustomGames().filter((g) => g.id !== target.id);
        saveCustomGames(nextList);
        customCoverCache.delete(target.id);
        invoke('delete_game_cover', { gameId: target.id }).catch(() => {});
        renderAllGames();
      },
    });

    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    const pad = 10;
    const left = Math.max(pad, Math.min(event.clientX, window.innerWidth - rect.width - pad));
    const top = Math.max(pad, Math.min(event.clientY, window.innerHeight - rect.height - pad));
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;

    const onOutside = (e) => {
      if (!menu.contains(e.target)) closeGameContextMenu();
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeGameContextMenu();
      }
    };
    const onClose = () => closeGameContextMenu();
    window.addEventListener('pointerdown', onOutside, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onClose);
    window.addEventListener('blur', onClose);
    activeGameCtxCleanup = () => {
      menu.remove();
      window.removeEventListener('pointerdown', onOutside, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('blur', onClose);
    };
  });

  localFoldersBtn?.addEventListener('click', openLocalFoldersModal);
  discoveryReviewBtn.addEventListener('click', () => {
    if (pendingLocalCandidates.length > 0) openFoundLocalGamesModal(pendingLocalCandidates);
  });
  discoveryDismissBtn.addEventListener('click', () => {
    pendingLocalCandidates = [];
    syncDiscoveryBanner();
  });
  addCustomBtn?.addEventListener('click', () => openCustomGameModal(null));
  refreshBtn?.addEventListener('click', loadGames);
  window.addEventListener('slate:session-restored', () => loadGames());
  if (typeof window.__TAURI__?.event?.listen === 'function') {
    window.__TAURI__.event.listen('game-cover-updated', (ev) => {
      const { gameId, coverUrl, coverMtimeMs } = ev?.payload || {};
      if (!gameId || !coverUrl) return;
      const entry = scannedGames.find((g) => g.id === gameId);
      if (entry) {
        entry.cover_url = coverUrl;
        entry.cover_mtime_ms = Number(coverMtimeMs) || 0;
      }
      const cardEl = Array.from(cards.querySelectorAll('.game-card')).find(
        (el) => el.dataset.gameId === gameId,
      );
      if (!cardEl) return;
      const coverBox = cardEl.querySelector('.game-cover');
      if (!coverBox) return;
      const rawTitle = entry?.title || cardEl.querySelector('.game-title')?.textContent || '';
      const title = escapeHtml(rawTitle);
      const firstLetter = escapeHtml((rawTitle && rawTitle[0]) || '?');
      coverBox.innerHTML = buildCoverInner(
        toAssetUrl(coverUrl, coverMtimeMs),
        toAssetUrl(entry?.icon_url || ''),
        title,
        firstLetter,
      );
      bindCoverErrors(coverBox);
    }).catch(() => {});
  }
  onLanguageChange(() => {
    applyTranslations(toolbar);
    syncDiscoveryBanner();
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
