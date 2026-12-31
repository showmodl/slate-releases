import { t } from './i18n.js';
import { loadSpaces, isPureGamesSpace, isPureGamesSpaceById } from './spaces.js';
import {
  focusOrOpenSpaceWidget,
  activateSpaceWindow,
  moveWidgetToSpace,
  findSpaceWithWidget,
  getWidgetCardElement,
  selectNoteTab,
  createNoteFromText,
  addPathToSpaceShelf,
} from './workspace-grid.js';
import { addCustomGamesFromPaths } from './games.js';

const PENDING_TTL_MS = 15000;
const MODULE_LABEL_KEYS = {
  'image-converter': 'drawer.widgetImageConverter',
  'drop-studio': 'drawer.widgetDropStudio',
  'pdf-tools': 'drawer.widgetPdfTools',
  note: 'drawer.widgetNote',
  checklist: 'drawer.widgetChecklist',
  deadlines: 'drawer.widgetDeadlines',
  habits: 'drawer.widgetHabits',
};

const widgetHandlers = new Map();
const pendingByWidgetId = new Map();
let bridgeDeps = null;
let bridgeListenersBound = false;

export function highlightBridgeElement(el, durationMs = 1550) {
  if (!el || !el.isConnected) return;
  try {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  } catch {
    el.scrollIntoView?.();
  }
  el.classList.remove('is-bridge-highlight');
  void el.offsetWidth;
  el.classList.add('is-bridge-highlight');
  if (el._slateBridgeTimer) clearTimeout(el._slateBridgeTimer);
  el._slateBridgeTimer = setTimeout(() => {
    el.classList.remove('is-bridge-highlight');
    el._slateBridgeTimer = null;
  }, durationMs);
}

function executeDelivery(api, delivery) {
  if (!api || !delivery) return;
  if (delivery.kind === 'openWithFiles' && typeof api.openWithFiles === 'function') {
    api.openWithFiles(delivery.paths);
  } else if (delivery.kind === 'highlightItem' && typeof api.highlightItem === 'function') {
    api.highlightItem(delivery.itemId);
  }
}

export function registerModuleHandler(type, widgetId, api) {
  if (!type || !widgetId || !api) return;
  widgetHandlers.set(widgetId, { type, api });

  const queued = pendingByWidgetId.get(widgetId);
  if (!queued || queued.length === 0) return;
  pendingByWidgetId.delete(widgetId);

  const now = Date.now();
  for (const item of queued) {
    if (item.expiresAt >= now) {
      executeDelivery(api, item);
    }
  }
}

export function unregisterModuleHandler(widgetId) {
  if (!widgetId) return;
  widgetHandlers.delete(widgetId);
  pendingByWidgetId.delete(widgetId);
}

function resolveTargetSpaceId(fallbackSpaceId, targetType) {
  const activeSpace = bridgeDeps?.getActiveSpaceId?.();
  if (activeSpace && !isPureGamesSpaceById(activeSpace)) {
    return { spaceId: activeSpace, shouldSwitch: false };
  }
  if (fallbackSpaceId && !isPureGamesSpaceById(fallbackSpaceId)) {
    return { spaceId: fallbackSpaceId, shouldSwitch: true };
  }
  const existingSpace = findSpaceWithWidget(targetType);
  if (existingSpace && !isPureGamesSpaceById(existingSpace)) {
    return { spaceId: existingSpace, shouldSwitch: true };
  }
  const allSpaces = loadSpaces();
  const firstModular = allSpaces.find((s) => !isPureGamesSpace(s));
  return { spaceId: firstModular?.id || allSpaces[0]?.id || 'study', shouldSwitch: true };
}

function notifyIfModuleDisabled(targetType) {
  const disabled = bridgeDeps?.getDisabledModules?.();
  if (!disabled || !disabled.has(targetType)) return;
  const labelKey = MODULE_LABEL_KEYS[targetType];
  const moduleLabel = labelKey ? t(labelKey) : targetType;
  bridgeDeps?.showInfoToast?.(t('bridge.openedDisabledModule', { module: moduleLabel }));
}

function deliverToWidget(widget, delivery) {
  if (!widget?.id) return;
  const entry = widgetHandlers.get(widget.id);
  if (entry) {
    executeDelivery(entry.api, delivery);
    return;
  }
  const list = pendingByWidgetId.get(widget.id) || [];
  list.push({ ...delivery, expiresAt: Date.now() + PENDING_TTL_MS });
  pendingByWidgetId.set(widget.id, list);
}

function focusExactOrOpenWidget(spaceId, sourceSpaceId, preferredWidgetId, type) {
  if (preferredWidgetId) {
    const card = getWidgetCardElement(spaceId, preferredWidgetId);
    if (card) {
      activateSpaceWindow(spaceId, preferredWidgetId);
      return { id: preferredWidgetId, type };
    }
    if (sourceSpaceId && sourceSpaceId !== 'games' && sourceSpaceId !== spaceId) {
      const moved = moveWidgetToSpace(sourceSpaceId, spaceId, preferredWidgetId);
      if (moved) return moved;
    }
  }
  return focusOrOpenSpaceWidget(spaceId, type);
}

function findAndHighlightInCard(spaceId, widgetId, selector, attemptsLeft = 4) {
  const card = getWidgetCardElement(spaceId, widgetId);
  const target = card?.querySelector(selector);
  if (target) {
    highlightBridgeElement(target);
    return;
  }
  if (attemptsLeft > 0) {
    requestAnimationFrame(() => findAndHighlightInCard(spaceId, widgetId, selector, attemptsLeft - 1));
  }
}

export function sendFilesToModule(targetType, paths, opts = {}) {
  const cleanPaths = (Array.isArray(paths) ? paths : []).filter(
    (p) => typeof p === 'string' && p.trim(),
  );
  if (!targetType || cleanPaths.length === 0) return false;

  notifyIfModuleDisabled(targetType);
  const { spaceId, shouldSwitch } = resolveTargetSpaceId(opts.spaceId, targetType);
  if (shouldSwitch) {
    bridgeDeps?.switchWorkspace?.(spaceId);
  }
  const widget = focusOrOpenSpaceWidget(spaceId, targetType);
  if (!widget) return false;
  deliverToWidget(widget, { kind: 'openWithFiles', paths: cleanPaths });
  return true;
}

export function navigateToSlateItem(item) {
  if (!item || typeof item !== 'object') return false;
  const entityType = item.entityType;

  if (entityType === 'link') {
    if (!item.url) return false;
    bridgeDeps?.invoke?.('open_local_path', { path: item.url })?.catch?.(() => {});
    return true;
  }

  if (entityType === 'note') {
    notifyIfModuleDisabled('note');
    const { spaceId, shouldSwitch } = resolveTargetSpaceId(item.spaceId, 'note');
    if (shouldSwitch) {
      bridgeDeps?.switchWorkspace?.(spaceId);
    }
    const widget = focusExactOrOpenWidget(spaceId, item.spaceId, item.widgetId, 'note');
    if (!widget) return false;
    requestAnimationFrame(() => {
      selectNoteTab(spaceId, widget.id, item.tabId);
    });
    return true;
  }

  if (entityType === 'deadline') {
    notifyIfModuleDisabled('deadlines');
    const { spaceId, shouldSwitch } = resolveTargetSpaceId(item.spaceId, 'deadlines');
    if (shouldSwitch) {
      bridgeDeps?.switchWorkspace?.(spaceId);
    }
    const widget = focusExactOrOpenWidget(spaceId, item.spaceId, item.widgetId, 'deadlines');
    if (!widget || !item.itemId) return Boolean(widget);
    const safeId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(item.itemId) : item.itemId;
    requestAnimationFrame(() => {
      findAndHighlightInCard(spaceId, widget.id, `[data-deadline-id="${safeId}"]`);
    });
    return true;
  }

  if (entityType === 'checklist') {
    notifyIfModuleDisabled('checklist');
    const { spaceId, shouldSwitch } = resolveTargetSpaceId(item.spaceId, 'checklist');
    if (shouldSwitch) {
      bridgeDeps?.switchWorkspace?.(spaceId);
    }
    const widget = focusExactOrOpenWidget(spaceId, item.spaceId, item.widgetId, 'checklist');
    if (!widget || !item.itemId) return Boolean(widget);
    const safeId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(item.itemId) : item.itemId;
    requestAnimationFrame(() => {
      findAndHighlightInCard(spaceId, widget.id, `[data-item-id="${safeId}"]`);
    });
    return true;
  }

  if (entityType === 'habit') {
    notifyIfModuleDisabled('habits');
    const { spaceId, shouldSwitch } = resolveTargetSpaceId(null, 'habits');
    if (shouldSwitch) {
      bridgeDeps?.switchWorkspace?.(spaceId);
    }
    const widget = focusOrOpenSpaceWidget(spaceId, 'habits');
    if (!widget) return false;
    if (item.itemId) {
      deliverToWidget(widget, { kind: 'highlightItem', itemId: item.itemId });
    }
    return true;
  }

  return false;
}

export function initModuleBridge(deps) {
  bridgeDeps = deps || null;
  if (bridgeListenersBound) return;
  const listen = window.__TAURI__?.event?.listen;
  if (typeof listen !== 'function') return;
  bridgeListenersBound = true;

  listen('slate:module-bridge', (ev) => {
    const payload = ev?.payload;
    if (!payload || typeof payload !== 'object') return;
    const confirmSilent = () => {
      Promise.resolve(window.__slateFlushStorage?.()).finally(() => {
        bridgeDeps?.invoke?.('confirm_silent_dispatch')?.catch?.(() => {});
      });
    };
    if (payload.action === 'createNoteFromText') {
      if (payload.focusMain) {
        bridgeDeps?.wakeMain?.();
      }
      const activeSpace = bridgeDeps?.getActiveSpaceId?.();
      const targetSpaceId =
        activeSpace && activeSpace !== 'games'
          ? activeSpace
          : payload.spaceId;
      createNoteFromText({
        title: payload.title,
        content: payload.content,
        source: payload.source,
        spaceId: targetSpaceId,
        focusMain: Boolean(payload.focusMain),
      });
      if (!payload.focusMain) confirmSilent();
      return;
    }
    if (payload.action === 'addToShelf' && payload.path) {
      const activeSpace = bridgeDeps?.getActiveSpaceId?.();
      addPathToSpaceShelf({
        path: payload.path,
        name: payload.name,
        spaceId: activeSpace,
        invoke: bridgeDeps?.invoke,
      }).then((res) => {
        const label = String(payload.name || payload.path.split(/[\\/]/).pop() || payload.path);
        if (res?.added > 0) {
          bridgeDeps?.showInfoToast?.(t('bridge.addedToShelfToast', { name: label }));
        } else if (res?.duplicate) {
          bridgeDeps?.showInfoToast?.(t('bridge.alreadyOnShelfToast', { name: label }));
        }
      }).catch((err) => {
        console.error('Slate: addToShelf failed:', err);
      }).finally(confirmSilent);
      return;
    }
    if (payload.action === 'addToGames' && payload.path) {
      addCustomGamesFromPaths([payload.path], {
        showToast: bridgeDeps?.showInfoToast,
      }).catch((err) => {
        console.error('Slate: addToGames failed:', err);
      }).finally(confirmSilent);
      return;
    }
    if (payload.action === 'openWithFiles' && payload.target) {
      bridgeDeps?.wakeMain?.();
      sendFilesToModule(payload.target, payload.paths);
      return;
    }
    if (payload.action === 'openToolModal' && payload.target) {
      bridgeDeps?.wakeMain?.();
      bridgeDeps?.openToolModal?.(payload.target);
    }
  });

  listen('slate:navigate-item', (ev) => {
    if (!ev?.payload) return;
    bridgeDeps?.wakeMain?.();
    navigateToSlateItem(ev.payload);
  });
}
