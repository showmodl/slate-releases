import { logDiagnosticError } from './diagnostics-logger.js';

const LAZY_REGISTRY = {
  'drop-studio': {
    modulePath: './drop-studio.js',
    cssPath: 'drop-studio.css',
    renderExport: 'renderDropStudioBody',
    cleanupExport: 'cleanupDropStudioWidget',
  },
  'image-converter': {
    modulePath: './image-converter.js',
    cssPath: 'image-converter.css',
    renderExport: 'renderImageConverterBody',
    cleanupExport: 'cleanupImageConverterWidget',
  },
  'pdf-tools': {
    modulePath: './pdf-tools.js',
    cssPath: 'media-tools.css',
    renderExport: 'renderPdfToolsBody',
    cleanupExport: 'cleanupPdfToolsWidget',
  },
  schedule: {
    modulePath: './schedule.js',
    cssPath: 'schedule.css',
    renderExport: 'renderScheduleBody',
    cleanupExport: 'cleanupScheduleWidget',
  },
  habits: {
    modulePath: './habits.js',
    cssPath: 'habits.css',
    renderExport: 'renderHabitsBody',
    cleanupExport: 'cleanupHabitsWidget',
  },
  links: {
    modulePath: './links.js',
    cssPath: 'links.css',
    renderExport: 'renderLinksBody',
    cleanupExport: 'cleanupLinksWidget',
  },
  today: {
    modulePath: './today.js',
    cssPath: 'today.css',
    renderExport: 'renderTodayBody',
    cleanupExport: 'cleanupTodayWidget',
  },
  apps: {
    modulePath: './apps.js',
    cssPath: 'apps.css',
    renderExport: 'renderAppsBody',
    cleanupExport: 'cleanupAppsWidget',
  },
};

const cssPromises = new Map();
const modulePromises = new Map();
const loadedModules = new Map();
const mountTokens = new Map();

function ensureStylesheet(href) {
  if (!href) return Promise.resolve();
  const cached = cssPromises.get(href);
  if (cached) return cached;

  const existing = document.querySelector(`link[rel="stylesheet"][href="${href}"]`);
  if (existing) {
    const done = Promise.resolve();
    cssPromises.set(href, done);
    return done;
  }

  const p = new Promise((resolve) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.dataset.lazyCss = href;
    link.addEventListener('load', () => resolve(), { once: true });
    link.addEventListener('error', () => {
      logDiagnosticError('lazy-css', `Failed to load ${href}`);
      resolve();
    }, { once: true });

    // Always insert BEFORE surfaces.css so shell overrides keep highest cascade order.
    const surfacesLink = document.querySelector('link[rel="stylesheet"][href$="surfaces.css"]');
    if (surfacesLink && surfacesLink.parentNode === document.head) {
      document.head.insertBefore(link, surfacesLink);
    } else {
      document.head.appendChild(link);
    }
  });

  cssPromises.set(href, p);
  return p;
}

function loadLazyWidgetModule(type) {
  const def = LAZY_REGISTRY[type];
  if (!def) return Promise.reject(new Error(`Unknown lazy widget: ${type}`));
  const cached = loadedModules.get(type);
  if (cached) return Promise.resolve(cached);

  const inFlight = modulePromises.get(type);
  if (inFlight) return inFlight;

  const promise = Promise.all([ensureStylesheet(def.cssPath), import(def.modulePath)])
    .then(([, mod]) => {
      loadedModules.set(type, mod);
      modulePromises.delete(type);
      return mod;
    })
    .catch((err) => {
      modulePromises.delete(type);
      logDiagnosticError(`lazy:${type}`, err);
      throw err;
    });

  modulePromises.set(type, promise);
  return promise;
}

function buildSkeleton() {
  const wrap = document.createElement('div');
  wrap.className = 'slate-lazy-skeleton';
  wrap.setAttribute('aria-hidden', 'true');
  for (const w of ['62%', '100%', '84%']) {
    const bar = document.createElement('div');
    bar.className = 'slate-lazy-bar';
    bar.style.width = w;
    wrap.appendChild(bar);
  }
  return wrap;
}

export function isLazyWidgetType(type) {
  return Object.prototype.hasOwnProperty.call(LAZY_REGISTRY, type);
}

export function normalizeLazyWidgetData(_type, rawData) {
  if (rawData && typeof rawData === 'object' && !Array.isArray(rawData)) {
    return { ...rawData };
  }
  return {};
}

export function mountLazyWidget(type, bodyEl, widget, state, helpers) {
  const def = LAZY_REGISTRY[type];
  if (!def || !bodyEl || !widget) {
    return Promise.resolve({ ok: false, error: new Error(`Unknown lazy widget: ${type}`) });
  }

  const nextToken = (mountTokens.get(widget.id) || 0) + 1;
  mountTokens.set(widget.id, nextToken);

  const readyMod = loadedModules.get(type);
  if (readyMod) {
    try {
      const renderFn = readyMod[def.renderExport];
      if (typeof renderFn !== 'function') {
        throw new Error(`Missing render export ${def.renderExport} for ${type}`);
      }
      renderFn(bodyEl, widget, state, helpers);
      return Promise.resolve({ ok: true });
    } catch (err) {
      logDiagnosticError(`lazy:${type}`, err);
      return Promise.resolve({ ok: false, error: err });
    }
  }

  bodyEl.replaceChildren(buildSkeleton());

  return loadLazyWidgetModule(type)
    .then((mod) => {
      if (mountTokens.get(widget.id) !== nextToken || !bodyEl.isConnected) {
        return { ok: true, aborted: true };
      }
      const renderFn = mod[def.renderExport];
      if (typeof renderFn !== 'function') {
        throw new Error(`Missing render export ${def.renderExport} for ${type}`);
      }
      renderFn(bodyEl, widget, state, helpers);
      return { ok: true };
    })
    .catch((err) => {
      logDiagnosticError(`lazy:${type}`, err);
      if (mountTokens.get(widget.id) === nextToken && bodyEl.isConnected) {
        bodyEl.replaceChildren();
      }
      return { ok: false, error: err };
    });
}

export function cleanupLazyWidget(widgetId, type) {
  if (!widgetId) return;
  mountTokens.delete(widgetId);

  if (type && LAZY_REGISTRY[type]) {
    const mod = loadedModules.get(type);
    const fn = mod?.[LAZY_REGISTRY[type].cleanupExport];
    if (typeof fn === 'function') fn(widgetId);
    return;
  }

  for (const [k, def] of Object.entries(LAZY_REGISTRY)) {
    const mod = loadedModules.get(k);
    const fn = mod?.[def.cleanupExport];
    if (typeof fn === 'function') fn(widgetId);
  }
}

export function getLazyModulesStats() {
  return {
    total: Object.keys(LAZY_REGISTRY).length,
    loaded: Array.from(loadedModules.keys()),
  };
}
