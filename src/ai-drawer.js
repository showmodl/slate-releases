import { t, onLanguageChange } from './i18n.js';

const DRAWER_STATE_KEY = 'slate_ai_drawer';
const LOCAL_HISTORY_KEY = 'slate_ai_local_history';
const PORT_KEY = 'slate_local_ai_port';
const DEFAULT_PORT = '1234';
const MIN_WIDTH = 380;
const MAX_WIDTH = 760;
const DEFAULT_WIDTH = 440;
const WIDE_WIDTH = 640;

const PROVIDERS = {
  gemini: { id: 'ai-drawer-gemini', label: 'Gemini', url: 'https://gemini.google.com/app' },
  chatgpt: { id: 'ai-drawer-chatgpt', label: 'ChatGPT', url: 'https://chatgpt.com/' },
  claude: { id: 'ai-drawer-claude', label: 'Claude', url: 'https://claude.ai/' },
  local: { id: null, label: 'LM Studio', url: null },
};

const CLOUD_IDS = ['ai-drawer-gemini', 'ai-drawer-chatgpt', 'ai-drawer-claude'];

const clamp = (val, min, max) => Math.max(min, Math.min(max, val));

function loadDrawerState() {
  try {
    const raw = localStorage.getItem(DRAWER_STATE_KEY);
    if (!raw) return { provider: 'gemini', width: DEFAULT_WIDTH, pinned: false };
    const parsed = JSON.parse(raw);
    const provider = PROVIDERS[parsed?.provider] ? parsed.provider : 'gemini';
    const width = clamp(Number(parsed?.width) || DEFAULT_WIDTH, MIN_WIDTH, MAX_WIDTH);
    const pinned = Boolean(parsed?.pinned);
    return { provider, width, pinned };
  } catch {
    return { provider: 'gemini', width: DEFAULT_WIDTH, pinned: false };
  }
}

function saveDrawerState(state) {
  try {
    localStorage.setItem(DRAWER_STATE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage errors
  }
}

function getAiPort() {
  const saved = localStorage.getItem(PORT_KEY);
  const clean = saved ? saved.replace(/\D/g, '') : '';
  return clean || DEFAULT_PORT;
}

function setAiPort(port) {
  const clean = String(port || '').replace(/\D/g, '') || DEFAULT_PORT;
  localStorage.setItem(PORT_KEY, clean);
  return clean;
}

function loadLocalHistory() {
  try {
    const raw = localStorage.getItem(LOCAL_HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .slice(-60);
  } catch {
    return [];
  }
}

function saveLocalHistory(messages) {
  try {
    localStorage.setItem(LOCAL_HISTORY_KEY, JSON.stringify(messages.slice(-60)));
  } catch {
    // ignore storage errors
  }
}

function appendFormattedInline(parent, text) {
  const tokenRe = /(\*\*[^*\n]+?\*\*|`[^`\n]+?`)/g;
  let lastIdx = 0;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parent.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      const strong = document.createElement('strong');
      strong.textContent = token.slice(2, -2);
      parent.appendChild(strong);
    } else if (token.startsWith('`') && token.endsWith('`')) {
      const code = document.createElement('code');
      code.className = 'ai-inline-code';
      code.textContent = token.slice(1, -1);
      parent.appendChild(code);
    }
    lastIdx = match.index + token.length;
  }
  if (lastIdx < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIdx)));
  }
}

function renderMessageContent(container, text) {
  const fenceRe = /```([a-zA-Z0-9_-]*)\r?\n?([\s\S]*?)```/g;
  let lastIdx = 0;
  let match;

  const appendTextSegment = (segment) => {
    const lines = segment.split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (idx > 0) container.appendChild(document.createElement('br'));
      if (line) appendFormattedInline(container, line);
    });
  };

  while ((match = fenceRe.exec(text)) !== null) {
    const before = text.slice(lastIdx, match.index);
    if (before.trim() || before) appendTextSegment(before.replace(/^\n+|\n+$/g, ''));

    const lang = (match[1] || '').trim() || 'code';
    const codeText = match[2].replace(/\n$/, '');

    const block = document.createElement('div');
    block.className = 'ai-code-block';

    const head = document.createElement('div');
    head.className = 'ai-code-header';

    const langEl = document.createElement('span');
    langEl.className = 'ai-code-lang';
    langEl.textContent = lang;

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'ai-code-copy';
    copyBtn.textContent = t('common.copy');
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(codeText);
        copyBtn.dataset.state = 'copied';
        copyBtn.textContent = t('common.copied');
        setTimeout(() => {
          delete copyBtn.dataset.state;
          copyBtn.textContent = t('common.copy');
        }, 1400);
      } catch {
        copyBtn.dataset.state = 'error';
        copyBtn.textContent = t('common.error');
      }
    });

    const pre = document.createElement('pre');
    const codeEl = document.createElement('code');
    codeEl.textContent = codeText;
    pre.appendChild(codeEl);

    head.append(langEl, copyBtn);
    block.append(head, pre);
    container.appendChild(block);

    lastIdx = match.index + match[0].length;
  }

  const tail = text.slice(lastIdx);
  if (tail) appendTextSegment(tail.replace(/^\n+/, ''));
}

export function initAiDrawer(getActiveSpaceId) {
  const drawerEl = document.getElementById('ai-drawer');
  const edgeTriggerEl = document.getElementById('ai-edge-trigger');
  const toggleBtn = document.getElementById('btn-ai-drawer');
  const resizerEl = document.getElementById('ai-drawer-resizer');
  const webHostEl = document.getElementById('ai-drawer-webhost');
  const skeletonTitleEl = document.getElementById('ai-skeleton-title');
  const skeletonSubEl = document.getElementById('ai-skeleton-sub');
  const localEl = document.getElementById('ai-drawer-local');
  const pinBtn = document.getElementById('ai-btn-pin');
  const wideBtn = document.getElementById('ai-btn-wide');
  const sleepBtn = document.getElementById('ai-btn-sleep');
  const reloadBtn = document.getElementById('ai-btn-reload');
  const closeBtn = document.getElementById('ai-btn-close');
  const skeletonEl = document.getElementById('ai-webhost-skeleton');
  const sleepOverlayEl = document.getElementById('ai-webhost-sleep');
  const wakeBtn = document.getElementById('ai-btn-wake');
  const providerTabs = Array.from(document.querySelectorAll('.ai-provider-tab'));

  const localDotEl = document.getElementById('ai-local-dot');
  const localStatusEl = document.getElementById('ai-local-status-text');
  const portToggleBtn = document.getElementById('ai-local-port-toggle');
  const portPopoverEl = document.getElementById('ai-local-port-popover');
  const portInputEl = document.getElementById('ai-local-port-input');
  const portSaveBtn = document.getElementById('ai-local-port-save');
  const clearBtn = document.getElementById('ai-local-clear');
  const messagesEl = document.getElementById('ai-local-messages');
  const localFormEl = document.getElementById('ai-local-form');
  const localInputEl = document.getElementById('ai-local-input');
  const localSendBtn = document.getElementById('ai-local-send');
  const ocrHintEl = document.getElementById('ai-ocr-hint');
  let ocrHintTimer = null;

  if (!drawerEl || !edgeTriggerEl || !webHostEl || !localEl) return;

  const state = loadDrawerState();
  const createdIds = new Set();
  const loadedAiIds = new Set();
  const sleptProviders = new Set();
  const providerHiddenSince = new Map();
  let autoSleepEnabled = Boolean(window.__slateAutoSleepWebPanels);
  let autoSleepTimer = null;
  const AUTO_SLEEP_MS = 30 * 60 * 1000;
  let localHistory = loadLocalHistory();
  let activeModelId = 'local-model';
  let isOpen = false;
  let restorePinnedAfterGames = false;

  const isAiDisabled = (spaceId) => {
    const id = spaceId ?? (typeof getActiveSpaceId === 'function' ? getActiveSpaceId() : null);
    return id === 'games';
  };
  let aiPanelHoldOpen = false;
  let holdOpenAt = 0;
  let ocrInjectTimer = null;
  let isResizing = false;
  let isModalOpen = false;
  let isGridDragging = false;
  let isSendingLocal = false;
  let lmStatusState = { kind: 'unchecked', port: getAiPort(), model: '' };
  let edgeOpenTimer = null;
  let autoCloseTimer = null;
  let syncOpenTimer = null;
  let transitionEndCleanup = null;
  let ipcChain = Promise.resolve();

  const queueAiInvoke = (cmd, args = {}) => {
    const fn = window.__TAURI__?.core?.invoke;
    if (typeof fn !== 'function') return Promise.resolve(null);
    ipcChain = ipcChain
      .then(() => fn(cmd, args))
      .catch((err) => {
        console.warn(`Slate AI Drawer [${cmd}]:`, err);
      });
    return ipcChain;
  };

  // Clear any previously open drawer webview if the main frontend reloaded
  for (const id of CLOUD_IDS) {
    queueAiInvoke('set_web_panel_visible', { id, visible: false });
  }

  const getMaxAllowedWidth = () => {
    const leftOffset = document.body.classList.contains('widgets-drawer-pinned') ? 268 : 0;
    return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, window.innerWidth - 300 - leftOffset));
  };

  const syncCssWidth = () => {
    state.width = clamp(state.width, MIN_WIDTH, getMaxAllowedWidth());
    document.documentElement.style.setProperty('--ai-drawer-width', `${state.width}px`);
    document.documentElement.style.setProperty('--ai-drawer-offset', isOpen ? `${state.width}px` : '0px');
    document.body.classList.toggle('ai-drawer-open', isOpen);
    document.body.classList.toggle('ai-drawer-pinned', isOpen && state.pinned);
    pinBtn?.classList.toggle('is-active', state.pinned);
    wideBtn?.classList.toggle('is-active', state.width >= 540);
  };

  const emitDrawerState = () => {
    window.dispatchEvent(
      new CustomEvent('slate:ai-drawer-changed', {
        detail: { open: isOpen, pinned: state.pinned, width: state.width },
      }),
    );
  };

  const providerKeyById = (id) =>
    Object.keys(PROVIDERS).find((k) => PROVIDERS[k]?.id === id) || null;

  const syncSleepPlaceholderUi = () => {
    const isLocal = state.provider === 'local';
    if (sleepBtn) sleepBtn.hidden = isLocal;
    if (isLocal) {
      if (sleepOverlayEl) sleepOverlayEl.hidden = true;
      if (skeletonEl) skeletonEl.hidden = true;
      return;
    }
    const prov = PROVIDERS[state.provider];
    const sleeping = sleptProviders.has(state.provider);
    const loaded = Boolean(prov?.id && createdIds.has(prov.id) && loadedAiIds.has(prov.id));
    if (sleepOverlayEl) sleepOverlayEl.hidden = !sleeping;
    if (skeletonEl) skeletonEl.hidden = !isOpen || sleeping || loaded;
    sleepBtn?.classList.toggle('is-active', sleeping);
  };

  const syncAutoSleepTimer = () => {
    if (!autoSleepEnabled || createdIds.size === 0) {
      if (autoSleepTimer !== null) {
        clearInterval(autoSleepTimer);
        autoSleepTimer = null;
      }
      return;
    }
    if (autoSleepTimer !== null) return;
    autoSleepTimer = setInterval(() => {
      if (!autoSleepEnabled || createdIds.size === 0) {
        syncAutoSleepTimer();
        return;
      }
      const now = Date.now();
      for (const [id, since] of Array.from(providerHiddenSince.entries())) {
        if (!createdIds.has(id)) {
          providerHiddenSince.delete(id);
          continue;
        }
        if (now - since >= AUTO_SLEEP_MS) {
          const pKey = providerKeyById(id);
          if (pKey) unloadCloudProvider(pKey);
        }
      }
      syncSleepPlaceholderUi();
      syncAutoSleepTimer();
    }, 60_000);
  };

  const unloadCloudProvider = (providerKey) => {
    const prov = PROVIDERS[providerKey];
    if (!prov?.id) return;
    if (createdIds.has(prov.id)) {
      queueAiInvoke('remove_web_panel', { id: prov.id });
      createdIds.delete(prov.id);
    }
    loadedAiIds.delete(prov.id);
    providerHiddenSince.delete(prov.id);
    sleptProviders.add(providerKey);
    syncAutoSleepTimer();
  };

  const sleepAllAiCloudPanels = () => {
    for (const id of Array.from(createdIds)) {
      queueAiInvoke('remove_web_panel', { id });
      const pKey = providerKeyById(id);
      if (pKey) sleptProviders.add(pKey);
    }
    createdIds.clear();
    loadedAiIds.clear();
    providerHiddenSince.clear();
    if (state.provider !== 'local') sleptProviders.add(state.provider);
    syncSleepPlaceholderUi();
    syncAutoSleepTimer();
  };

  const wakeCurrentProvider = () => {
    if (state.provider === 'local') return;
    sleptProviders.delete(state.provider);
    syncSleepPlaceholderUi();
    if (isOpen) syncDrawerWebView();
  };

  const hideCloudWebViewsExcept = (keepId = null) => {
    const now = Date.now();
    for (const id of CLOUD_IDS) {
      if (id === keepId) continue;
      if (createdIds.has(id)) {
        queueAiInvoke('set_web_panel_visible', { id, visible: false });
        if (!providerHiddenSince.has(id)) providerHiddenSince.set(id, now);
      }
    }
  };

  const hideAllCloudWebViews = () => hideCloudWebViewsExcept(null);

  const syncDrawerWebView = () => {
    if (
      isAiDisabled() ||
      !isOpen ||
      isModalOpen ||
      isResizing ||
      document.visibilityState !== 'visible' ||
      document.body.classList.contains('slate-sleeping') ||
      state.provider === 'local' ||
      sleptProviders.has(state.provider)
    ) {
      hideAllCloudWebViews();
      syncSleepPlaceholderUi();
      return;
    }

    const prov = PROVIDERS[state.provider];
    if (!prov || !prov.id || !prov.url) {
      hideAllCloudWebViews();
      return;
    }

    hideCloudWebViewsExcept(prov.id);

    const rect = webHostEl.getBoundingClientRect();
    if (rect.width <= 40 || rect.height <= 40) return;

    createdIds.add(prov.id);
    providerHiddenSince.delete(prov.id);
    syncAutoSleepTimer();
    queueAiInvoke('upsert_web_panel', {
      id: prov.id,
      url: prov.url,
      panelType: 'ai',
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      visible: true,
    });
  };

  const clearAutoCloseTimer = () => {
    if (autoCloseTimer !== null) {
      clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
  };

  const clearOpenSync = () => {
    if (syncOpenTimer !== null) {
      clearTimeout(syncOpenTimer);
      syncOpenTimer = null;
    }
    if (transitionEndCleanup) {
      transitionEndCleanup();
      transitionEndCleanup = null;
    }
  };

  const applyProviderUi = () => {
    const prov = PROVIDERS[state.provider] || PROVIDERS.gemini;
    const isLocal = state.provider === 'local';

    providerTabs.forEach((tab) => {
      tab.classList.toggle('active', tab.dataset.provider === state.provider);
    });

    if (skeletonTitleEl) skeletonTitleEl.textContent = prov.label;
    if (skeletonSubEl) {
      skeletonSubEl.textContent = t('ai.connectingProvider', { provider: prov.label });
    }

    webHostEl.hidden = isLocal;
    localEl.hidden = !isLocal;
    if (!isLocal && portPopoverEl) portPopoverEl.hidden = true;
    syncSleepPlaceholderUi();
  };

  const renderLmStatus = () => {
    if (!localStatusEl) return;
    if (lmStatusState.kind === 'checking') {
      localStatusEl.textContent = t('ai.lmChecking', { port: lmStatusState.port });
    } else if (lmStatusState.kind === 'online_model') {
      localStatusEl.textContent = t('ai.lmConnectedModel', { model: lmStatusState.model });
    } else if (lmStatusState.kind === 'online') {
      localStatusEl.textContent = t('ai.lmOnlinePort', { port: lmStatusState.port });
    } else if (lmStatusState.kind === 'offline') {
      localStatusEl.textContent = t('ai.lmOfflinePort', { port: lmStatusState.port });
    } else {
      localStatusEl.textContent = t('ai.lmStudioNotChecked');
    }
  };

  const checkLocalLmStudio = async () => {
    const port = getAiPort();
    if (portToggleBtn) portToggleBtn.textContent = `:${port}`;
    if (portInputEl && document.activeElement !== portInputEl) portInputEl.value = port;
    if (localDotEl) {
      localDotEl.classList.remove('is-online', 'is-offline');
    }
    lmStatusState = { kind: 'checking', port, model: '' };
    renderLmStatus();

    try {
      const controller = new AbortController();
      const tid = setTimeout(() => controller.abort(), 2500);
      const res = await fetch(`http://localhost:${port}/v1/models`, { signal: controller.signal });
      clearTimeout(tid);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const models = Array.isArray(data?.data) ? data.data : [];
      const firstId = models[0]?.id;
      activeModelId = typeof firstId === 'string' && firstId.trim() ? firstId.trim() : 'local-model';
      if (localDotEl) {
        localDotEl.classList.remove('is-offline');
        localDotEl.classList.add('is-online');
      }
      lmStatusState = firstId
        ? { kind: 'online_model', port, model: firstId }
        : { kind: 'online', port, model: '' };
      renderLmStatus();
    } catch {
      activeModelId = 'local-model';
      if (localDotEl) {
        localDotEl.classList.remove('is-online');
        localDotEl.classList.add('is-offline');
      }
      lmStatusState = { kind: 'offline', port, model: '' };
      renderLmStatus();
    }
  };

  const setHoldOpen = (active) => {
    aiPanelHoldOpen = Boolean(active);
    if (aiPanelHoldOpen) {
      holdOpenAt = Date.now();
      clearAutoCloseTimer();
    }
    drawerEl.classList.toggle('ai-panel--hold-open', aiPanelHoldOpen);
  };

  const openDrawer = ({ holdOpen = false } = {}) => {
    if (isAiDisabled() || isModalOpen) return;
    clearTimeout(edgeOpenTimer);
    edgeOpenTimer = null;
    clearAutoCloseTimer();

    if (holdOpen) {
      setHoldOpen(true);
    }

    if (isOpen) {
      syncDrawerWebView();
      return;
    }

    isOpen = true;
    drawerEl.classList.add('is-open');
    syncSleepPlaceholderUi();
    edgeTriggerEl.classList.add('is-hidden');
    toggleBtn?.classList.add('is-active');
    syncCssWidth();
    emitDrawerState();

    clearOpenSync();
    const finishOpenSync = () => {
      clearOpenSync();
      if (!isOpen) return;
      if (state.provider === 'local') {
        checkLocalLmStudio();
      } else {
        syncDrawerWebView();
      }
      window.dispatchEvent(new CustomEvent('slate:layout-changed'));
    };

    const onEnd = (e) => {
      if (e.target === drawerEl && e.propertyName === 'transform') {
        finishOpenSync();
      }
    };
    drawerEl.addEventListener('transitionend', onEnd);
    transitionEndCleanup = () => drawerEl.removeEventListener('transitionend', onEnd);
    syncOpenTimer = setTimeout(finishOpenSync, 265);
  };

  const closeDrawer = () => {
    if (!isOpen) return;
    clearTimeout(edgeOpenTimer);
    edgeOpenTimer = null;
    clearAutoCloseTimer();
    clearOpenSync();
    if (ocrInjectTimer !== null) {
      clearTimeout(ocrInjectTimer);
      ocrInjectTimer = null;
    }
    setHoldOpen(false);

    // Hide child WebView2 first so it never remains floating while drawer slides out
    hideAllCloudWebViews();

    isOpen = false;
    drawerEl.classList.remove('is-open');
    syncSleepPlaceholderUi();
    edgeTriggerEl.classList.remove('is-hidden');
    toggleBtn?.classList.remove('is-active');
    syncCssWidth();
    emitDrawerState();

    setTimeout(() => {
      if (!isOpen) {
        emitDrawerState();
        window.dispatchEvent(new CustomEvent('slate:layout-changed'));
      }
    }, 250);
  };

  const toggleDrawer = () => {
    if (isAiDisabled()) return;
    if (isOpen) closeDrawer();
    else openDrawer();
  };

  const syncSpaceAvailability = (spaceId) => {
    const disabled = isAiDisabled(spaceId);

    if (disabled) {
      if (isOpen && state.pinned) {
        restorePinnedAfterGames = true;
      }
      clearTimeout(edgeOpenTimer);
      edgeOpenTimer = null;
      clearAutoCloseTimer();
      clearOpenSync();
      if (ocrInjectTimer !== null) {
        clearTimeout(ocrInjectTimer);
        ocrInjectTimer = null;
      }
      if (ocrHintTimer !== null) {
        clearTimeout(ocrHintTimer);
        ocrHintTimer = null;
      }
      if (ocrHintEl) ocrHintEl.hidden = true;
      setHoldOpen(false);
      hideAllCloudWebViews();

      const wasOpen = isOpen;
      isOpen = false;
      drawerEl.classList.remove('is-open');
      syncSleepPlaceholderUi();
      edgeTriggerEl.classList.add('is-hidden');
      toggleBtn?.classList.remove('is-active');

      if (toggleBtn) toggleBtn.hidden = true;
      edgeTriggerEl.hidden = true;
      drawerEl.hidden = true;

      syncCssWidth();
      emitDrawerState();
      if (wasOpen) {
        window.dispatchEvent(new CustomEvent('slate:layout-changed'));
      }
      return;
    }

    if (toggleBtn) toggleBtn.hidden = false;
    edgeTriggerEl.hidden = false;
    drawerEl.hidden = false;
    edgeTriggerEl.classList.toggle('is-hidden', isOpen);

    if (restorePinnedAfterGames) {
      restorePinnedAfterGames = false;
      if (state.pinned && !isOpen) {
        requestAnimationFrame(() => {
          if (!isAiDisabled() && state.pinned && !isOpen) {
            openDrawer();
          }
        });
      }
    }
  };

  const setProvider = (nextProvider) => {
    if (!PROVIDERS[nextProvider]) return;
    if (state.provider === nextProvider) {
      if (isOpen && nextProvider === 'local') checkLocalLmStudio();
      return;
    }

    state.provider = nextProvider;
    saveDrawerState(state);
    applyProviderUi();

    if (isOpen) {
      if (nextProvider === 'local') {
        hideAllCloudWebViews();
        checkLocalLmStudio();
        setTimeout(() => localInputEl?.focus(), 40);
      } else {
        syncDrawerWebView();
      }
    }
  };

  // --- Edge Hover Trigger, Button & Shortcut ------------------------------
  edgeTriggerEl.addEventListener('mouseenter', () => {
    if (isAiDisabled() || isOpen || isModalOpen || isGridDragging || isResizing) return;
    clearTimeout(edgeOpenTimer);
    edgeOpenTimer = setTimeout(() => {
      edgeOpenTimer = null;
      openDrawer();
    }, 140);
  });

  edgeTriggerEl.addEventListener('mouseleave', () => {
    if (edgeOpenTimer !== null) {
      clearTimeout(edgeOpenTimer);
      edgeOpenTimer = null;
    }
  });

  edgeTriggerEl.addEventListener('click', () => {
    clearTimeout(edgeOpenTimer);
    edgeOpenTimer = null;
    toggleDrawer();
  });

  toggleBtn?.addEventListener('click', toggleDrawer);
  closeBtn?.addEventListener('click', closeDrawer);

  // Unpinned auto-hide via pointer distance on parent window (safe for WebView2 hover)
  window.addEventListener('mousemove', (e) => {
    if (!isOpen || state.pinned || aiPanelHoldOpen || isResizing || isModalOpen) {
      clearAutoCloseTimer();
      return;
    }

    const thresholdX = window.innerWidth - state.width - 20;
    if (e.clientX < thresholdX) {
      if (autoCloseTimer === null) {
        autoCloseTimer = setTimeout(() => {
          autoCloseTimer = null;
          if (isOpen && !state.pinned && !aiPanelHoldOpen && !isResizing && !isModalOpen) {
            closeDrawer();
          }
        }, 320);
      }
    } else {
      clearAutoCloseTimer();
    }
  });

  drawerEl.addEventListener('pointerenter', clearAutoCloseTimer);
  window.addEventListener('blur', clearAutoCloseTimer);

  document.addEventListener('pointerdown', (e) => {
    if (!isOpen || isResizing || isModalOpen) return;
    if (state.pinned && !aiPanelHoldOpen) return;
    if (aiPanelHoldOpen && Date.now() - holdOpenAt < 250) return;
    if (
      drawerEl.contains(e.target) ||
      edgeTriggerEl.contains(e.target) ||
      toggleBtn?.contains(e.target)
    ) {
      return;
    }
    if (state.pinned) {
      setHoldOpen(false);
    } else {
      closeDrawer();
    }
  });

  window.addEventListener(
    'keydown',
    (e) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyA') {
        if (isAiDisabled()) return;
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) toggleDrawer();
        return;
      }

      if (e.key === 'Escape' && isOpen && (!state.pinned || aiPanelHoldOpen) && !isModalOpen) {
        e.preventDefault();
        closeDrawer();
      }
    },
    true,
  );

  // --- Provider Tabs & Drawer Toolbar Actions -----------------------------
  providerTabs.forEach((tab) => {
    tab.addEventListener('click', () => setProvider(tab.dataset.provider));
  });

  pinBtn?.addEventListener('click', () => {
    state.pinned = !state.pinned;
    saveDrawerState(state);
    if (isOpen && state.provider !== 'local') {
      hideAllCloudWebViews();
    }
    syncCssWidth();
    emitDrawerState();
    setTimeout(() => {
      if (isOpen) syncDrawerWebView();
      window.dispatchEvent(new CustomEvent('slate:layout-changed'));
    }, 255);
  });

  wideBtn?.addEventListener('click', () => {
    state.width = state.width >= 540 ? DEFAULT_WIDTH : Math.min(WIDE_WIDTH, getMaxAllowedWidth());
    saveDrawerState(state);
    if (isOpen && state.provider !== 'local') {
      hideAllCloudWebViews();
    }
    syncCssWidth();
    emitDrawerState();
    setTimeout(() => {
      if (isOpen) syncDrawerWebView();
      window.dispatchEvent(new CustomEvent('slate:layout-changed'));
    }, 255);
  });

  sleepBtn?.addEventListener('click', () => {
    if (state.provider === 'local') return;
    if (sleptProviders.has(state.provider) && !createdIds.size) {
      wakeCurrentProvider();
    } else {
      sleepAllAiCloudPanels();
    }
  });

  wakeBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    wakeCurrentProvider();
  });

  sleepOverlayEl?.addEventListener('click', () => {
    wakeCurrentProvider();
  });

  reloadBtn?.addEventListener('click', () => {
    if (state.provider === 'local') {
      checkLocalLmStudio();
      return;
    }
    if (sleptProviders.has(state.provider)) {
      wakeCurrentProvider();
      return;
    }
    const prov = PROVIDERS[state.provider];
    if (prov?.id && createdIds.has(prov.id)) {
      loadedAiIds.delete(prov.id);
      syncSleepPlaceholderUi();
      queueAiInvoke('reload_web_panel', { id: prov.id });
    } else if (isOpen) {
      syncDrawerWebView();
    }
  });

  // --- Left Edge Resizer --------------------------------------------------
  resizerEl?.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !isOpen) return;
    e.preventDefault();
    isResizing = true;
    clearAutoCloseTimer();
    document.body.classList.add('ai-drawer-resizing');
    hideAllCloudWebViews();
    window.dispatchEvent(new CustomEvent('slate:layout-drag', { detail: { dragging: true } }));

    let resizeEmitRaf = null;
    const onMove = (moveEvt) => {
      if (!isResizing) return;
      state.width = clamp(
        Math.round(window.innerWidth - moveEvt.clientX),
        MIN_WIDTH,
        getMaxAllowedWidth(),
      );
      syncCssWidth();
      if (resizeEmitRaf === null) {
        resizeEmitRaf = requestAnimationFrame(() => {
          resizeEmitRaf = null;
          if (isResizing) emitDrawerState();
        });
      }
    };

    const finishResize = () => {
      if (!isResizing) return;
      isResizing = false;
      if (resizeEmitRaf !== null) {
        cancelAnimationFrame(resizeEmitRaf);
        resizeEmitRaf = null;
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finishResize);
      window.removeEventListener('pointercancel', finishResize);
      document.body.classList.remove('ai-drawer-resizing');
      saveDrawerState(state);
      emitDrawerState();
      window.dispatchEvent(new CustomEvent('slate:layout-drag', { detail: { dragging: false } }));
      if (isOpen) syncDrawerWebView();
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finishResize);
    window.addEventListener('pointercancel', finishResize);
  });

  // --- Global App Event Coordination -------------------------------------
  window.addEventListener('slate:modal-open', (e) => {
    isModalOpen = Boolean(e.detail?.open);
    clearAutoCloseTimer();
    if (isModalOpen) {
      hideAllCloudWebViews();
    } else if (isOpen) {
      syncDrawerWebView();
    }
  });

  window.addEventListener('slate:layout-drag', (e) => {
    if (isResizing) return;
    isGridDragging = Boolean(e.detail?.dragging);
  });

  window.addEventListener('slate:layout-changed', () => {
    if (isOpen && !isResizing && !isModalOpen) {
      syncDrawerWebView();
    }
  });

  window.addEventListener('slate:left-drawer-changed', () => {
    syncCssWidth();
    if (isOpen && !isResizing && !isModalOpen) {
      setTimeout(() => isOpen && syncDrawerWebView(), 260);
    }
  });

  window.addEventListener('resize', () => {
    syncCssWidth();
    if (isOpen) {
      syncDrawerWebView();
      setTimeout(() => isOpen && syncDrawerWebView(), 160);
      setTimeout(() => isOpen && syncDrawerWebView(), 330);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') {
      hideAllCloudWebViews();
    } else if (isOpen && !document.body.classList.contains('slate-sleeping')) {
      syncDrawerWebView();
    }
  });

  window.addEventListener('slate:sleep-changed', (e) => {
    if (e.detail?.sleeping) {
      hideAllCloudWebViews();
    } else if (isOpen) {
      syncDrawerWebView();
    }
  });

  window.addEventListener('slate:workspace-changed', (e) => {
    syncSpaceAvailability(e.detail?.spaceId);
  });

  window.addEventListener('slate:auto-sleep-panels-changed', (e) => {
    autoSleepEnabled = Boolean(e.detail?.enabled);
    syncAutoSleepTimer();
  });

  // --- Local LM Studio Chat ----------------------------------------------
  const scrollMessagesToBottom = () => {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  };

  const appendBubbleEl = (role, content) => {
    const empty = messagesEl.querySelector('.ai-local-empty');
    if (empty) empty.remove();

    const row = document.createElement('div');
    row.className = `ai-msg ai-msg-${role}`;
    if (role === 'assistant') {
      renderMessageContent(row, content);
    } else {
      row.textContent = content;
    }
    messagesEl.appendChild(row);
    scrollMessagesToBottom();
    return row;
  };

  const renderLocalHistory = () => {
    messagesEl.replaceChildren();
    if (localHistory.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ai-local-empty';
      empty.textContent = t('ai.localEmptyReady');
      messagesEl.appendChild(empty);
      return;
    }
    localHistory.forEach((msg) => appendBubbleEl(msg.role, msg.content));
  };

  const autoResizeInput = () => {
    if (!localInputEl) return;
    localInputEl.style.height = 'auto';
    localInputEl.style.height = `${Math.min(localInputEl.scrollHeight, 130)}px`;
  };

  portToggleBtn?.addEventListener('click', () => {
    if (!portPopoverEl) return;
    portPopoverEl.hidden = !portPopoverEl.hidden;
    if (!portPopoverEl.hidden && portInputEl) {
      portInputEl.value = getAiPort();
      portInputEl.focus();
      portInputEl.select();
    }
  });

  const applyPort = () => {
    if (!portInputEl) return;
    const clean = setAiPort(portInputEl.value);
    portInputEl.value = clean;
    if (portToggleBtn) portToggleBtn.textContent = `:${clean}`;
    if (portPopoverEl) portPopoverEl.hidden = true;
    checkLocalLmStudio();
  };

  portSaveBtn?.addEventListener('click', applyPort);
  portInputEl?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      applyPort();
    } else if (e.key === 'Escape' && portPopoverEl) {
      portPopoverEl.hidden = true;
    }
  });

  clearBtn?.addEventListener('click', () => {
    localHistory = [];
    saveLocalHistory(localHistory);
    renderLocalHistory();
  });

  localInputEl?.addEventListener('input', autoResizeInput);
  localInputEl?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      localFormEl?.requestSubmit();
    }
  });

  localFormEl?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (isSendingLocal || state.provider !== 'local') return;

    const text = (localInputEl?.value || '').trim();
    if (!text) return;

    const port = getAiPort();
    localHistory.push({ role: 'user', content: text });
    saveLocalHistory(localHistory);
    appendBubbleEl('user', text);

    if (localInputEl) {
      localInputEl.value = '';
      autoResizeInput();
    }

    const payloadMessages = localHistory.slice(-24).map((m) => ({
      role: m.role,
      content: m.content,
    }));

    isSendingLocal = true;
    localSendBtn?.classList.add('is-loading');
    if (localSendBtn) localSendBtn.disabled = true;
    const thinkingEl = appendBubbleEl('system', t('ai.modelTyping'));

    try {
      const res = await fetch(`http://localhost:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: activeModelId || 'local-model',
          messages: payloadMessages,
          temperature: 0.7,
        }),
      });

      const data = await res.json().catch(() => null);
      const reply = data?.choices?.[0]?.message?.content;
      if (!res.ok || typeof reply !== 'string' || !reply.trim()) {
        const msg = data?.error?.message || (!res.ok ? t('ai.httpError', { status: res.status }) : t('ai.emptyReply'));
        appendBubbleEl('system', msg);
        return;
      }

      localHistory.push({ role: 'assistant', content: reply });
      saveLocalHistory(localHistory);
      appendBubbleEl('assistant', reply);
    } catch {
      appendBubbleEl('system', t('ai.connectError', { port }));
    } finally {
      thinkingEl.remove();
      isSendingLocal = false;
      localSendBtn?.classList.remove('is-loading');
      if (localSendBtn) localSendBtn.disabled = false;
    }
  });

  // Initial setup — keep AI WebView2 strictly lazy until user explicitly opens the drawer.
  applyProviderUi();
  syncCssWidth();
  syncSpaceAvailability();
  renderLmStatus();
  renderLocalHistory();
  onLanguageChange(() => {
    const prov = PROVIDERS[state.provider] || PROVIDERS.gemini;
    if (skeletonSubEl) {
      skeletonSubEl.textContent = t('ai.connectingProvider', { provider: prov.label });
    }
    renderLmStatus();
    const emptyEl = messagesEl.querySelector('.ai-local-empty');
    if (emptyEl) emptyEl.textContent = t('ai.localEmptyReady');
    if (ocrHintEl && !ocrHintEl.hidden) {
      ocrHintEl.textContent = t('ocr.aiPasteHint');
    }
    messagesEl.querySelectorAll('.ai-code-copy').forEach((btn) => {
      if (btn.dataset.state === 'copied') btn.textContent = t('common.copied');
      else if (btn.dataset.state === 'error') btn.textContent = t('common.error');
      else btn.textContent = t('common.copy');
    });
  });

  window.__TAURI__?.event?.listen?.('slate:webpanel-status', (ev) => {
    const payload = ev?.payload;
    const panelId = String(payload?.panelId || '');
    if (!CLOUD_IDS.includes(panelId)) return;
    if (payload.status === 'loaded') {
      loadedAiIds.add(panelId);
    } else if (payload.status === 'loading') {
      loadedAiIds.delete(panelId);
    }
    syncSleepPlaceholderUi();
  });

  window.__TAURI__?.event?.listen?.('slate:open-ai-with-text', (ev) => {
    if (isAiDisabled()) return;
    const incomingText = typeof ev?.payload?.text === 'string' ? ev.payload.text.trim() : '';
    openDrawer({ holdOpen: true });
    if (state.provider === 'local' && localInputEl && incomingText) {
      const existing = localInputEl.value.trim();
      localInputEl.value = existing ? `${existing}\n${incomingText}` : incomingText;
      autoResizeInput();
      setTimeout(() => localInputEl.focus(), 60);
      return;
    }
    const prov = PROVIDERS[state.provider];
    if (incomingText && prov?.id) {
      if (ocrInjectTimer !== null) clearTimeout(ocrInjectTimer);
      ocrInjectTimer = setTimeout(async () => {
        ocrInjectTimer = null;
        if (!isOpen || state.provider !== Object.keys(PROVIDERS).find((k) => PROVIDERS[k]?.id === prov.id)) {
          return;
        }
        const ok = await queueAiInvoke('ai_panel_inject_text', {
          panelId: prov.id,
          text: incomingText,
        });
        if (!ok) {
          ocrInjectTimer = setTimeout(() => {
            ocrInjectTimer = null;
            if (isOpen) {
              queueAiInvoke('ai_panel_inject_text', {
                panelId: prov.id,
                text: incomingText,
              });
            }
          }, 350);
        }
      }, 220);
    }
    if (ocrHintEl) {
      ocrHintEl.textContent = t('ocr.aiPasteHint');
      ocrHintEl.hidden = false;
      if (ocrHintTimer !== null) clearTimeout(ocrHintTimer);
      ocrHintTimer = setTimeout(() => {
        ocrHintTimer = null;
        if (ocrHintEl) ocrHintEl.hidden = true;
      }, 3500);
    }
  });

  window.__TAURI__?.event?.listen?.('slate://toggle-ai-panel', (ev) => {
    if (isAiDisabled()) return;
    const wasHidden = Boolean(ev?.payload?.wasHidden);
    if (wasHidden) {
      openDrawer({ holdOpen: true });
    } else if (isOpen) {
      closeDrawer();
    } else {
      openDrawer({ holdOpen: true });
    }
  });

  if (portToggleBtn) portToggleBtn.textContent = `:${getAiPort()}`;
}
