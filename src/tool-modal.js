import { t, onLanguageChange } from './i18n.js';
import { createWidgetIconSvg } from './ui-icons.js';
import {
  normalizeLazyWidgetData,
  mountLazyWidget,
  cleanupLazyWidget,
} from './lazy-modules.js';

const QUICK_TOOL_MODALS = {
  'drop-studio': {
    titleKey: 'drawer.widgetDropStudio',
    maxWidth: 'min(580px, calc(100vw - 32px))',
    height: 'min(82vh, 640px)',
  },
  'image-converter': {
    titleKey: 'drawer.widgetImageConverter',
    maxWidth: 'min(880px, calc(100vw - 32px))',
    height: 'min(84vh, 660px)',
  },
  'pdf-tools': {
    titleKey: 'drawer.widgetPdfTools',
    maxWidth: 'min(640px, calc(100vw - 32px))',
    height: 'min(82vh, 640px)',
  },
};

export const QUICK_TOOL_TYPES = Object.keys(QUICK_TOOL_MODALS);

let modalSeq = 0;

export function isQuickToolModalType(type) {
  return typeof type === 'string' && Object.prototype.hasOwnProperty.call(QUICK_TOOL_MODALS, type);
}

export function openQuickToolModal(type, deps = {}) {
  if (!isQuickToolModalType(type)) return false;
  const { openSlateModal, invoke, getActiveSpaceId } = deps;
  if (typeof openSlateModal !== 'function') return false;

  const def = QUICK_TOOL_MODALS[type];
  const modalWidgetId = `__quick_modal_${type}_${++modalSeq}`;
  const invokeFn =
    typeof invoke === 'function'
      ? invoke
      : (cmd, args = {}) => {
          const fn = window.__TAURI__?.core?.invoke;
          return typeof fn === 'function' ? Promise.resolve(fn(cmd, args)) : Promise.resolve(null);
        };

  openSlateModal({
    title: t(def.titleKey),
    maxWidth: def.maxWidth,
    cardClass: `slate-tool-modal-card slate-tool-modal-${type}`,
    render: async (body, closeModal, modalRefs = {}) => {
      let offLang = null;
      const hostEl = document.createElement('div');
      hostEl.className = 'slate-tool-modal-host';

      modalRefs.setOnClose?.(() => {
        offLang?.();
        offLang = null;
        cleanupLazyWidget(modalWidgetId, type);
        hostEl.replaceChildren();
      });

      try {
        const cardEl = body.closest('.slate-modal-card');
        if (cardEl) {
          cardEl.style.setProperty('--tool-modal-height', def.height);
        }
        body.classList.add('slate-tool-modal-body');

        const titleTextEl = document.createElement('span');
        titleTextEl.className = 'slate-tool-modal-title-text';
        titleTextEl.textContent = t(def.titleKey);
        if (modalRefs.titleEl) {
          modalRefs.titleEl.classList.add('slate-tool-modal-title');
          modalRefs.titleEl.replaceChildren(createWidgetIconSvg(type, 16), titleTextEl);
        }

        body.appendChild(hostEl);

        const widget = {
          id: modalWidgetId,
          type,
          title: t(def.titleKey),
          zIndex: 100000,
          data: normalizeLazyWidgetData(type, null),
        };

        const helpers = {
          spaceId: getActiveSpaceId?.() || null,
          save: () => {},
          generateId: () => `${modalWidgetId}-${Math.random().toString(36).slice(2, 8)}`,
          openModule: (nextType) => {
            if (isQuickToolModalType(nextType)) {
              openQuickToolModal(nextType, deps);
            }
          },
          invoke: invokeFn,
          isModal: true,
          stopServerOnDispose: type === 'drop-studio',
        };

        offLang = onLanguageChange(() => {
          const nextTitle = t(def.titleKey);
          titleTextEl.textContent = nextTitle;
          widget.title = nextTitle;
        });

        const mountRes = await mountLazyWidget(type, hostEl, widget, null, helpers);
        if (!mountRes?.ok) {
          console.error(`Slate: failed to mount quick tool modal "${type}":`, mountRes?.error);
          closeModal?.(true);
        }
      } catch (err) {
        console.error(`Slate: quick tool modal "${type}" error:`, err);
        closeModal?.(true);
      }
    },
  });

  return true;
}
