export const EXPORT_PATHS_KEY = 'slate_export_paths';
export const EXPORT_PATHS_EVENT = 'slate:export-paths-changed';

export const EXPORT_TOOLS = {
  dropStudio: {
    key: 'dropStudio',
    subfolder: 'Drop Studio',
    labelKey: 'exportPaths.toolDropStudio',
  },
  imageStudio: {
    key: 'imageStudio',
    subfolder: 'Image Studio',
    labelKey: 'exportPaths.toolImageStudio',
  },
  pdfTools: {
    key: 'pdfTools',
    subfolder: 'PDF Tools',
    labelKey: 'exportPaths.toolPdfTools',
  },
};

const TOOL_KEYS = Object.keys(EXPORT_TOOLS);

function getStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function cleanDirString(val) {
  return typeof val === 'string' ? val.trim() : '';
}

export function normalizeExportPaths(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const perRaw = src.perTool && typeof src.perTool === 'object' ? src.perTool : {};
  const migRaw = src.legacyMigrated && typeof src.legacyMigrated === 'object' ? src.legacyMigrated : {};
  return {
    defaultDir: cleanDirString(src.defaultDir),
    useToolSubfolders: typeof src.useToolSubfolders === 'boolean' ? src.useToolSubfolders : true,
    perTool: {
      dropStudio: cleanDirString(perRaw.dropStudio),
      imageStudio: cleanDirString(perRaw.imageStudio),
      pdfTools: cleanDirString(perRaw.pdfTools),
    },
    legacyMigrated: {
      imageStudio: Boolean(migRaw.imageStudio),
      pdfTools: Boolean(migRaw.pdfTools),
    },
  };
}

export function joinExportSubfolder(baseDir, subfolder) {
  const base = cleanDirString(baseDir);
  const sub = cleanDirString(subfolder).replace(/^[\\/]+|[\\/]+$/g, '');
  if (!base) return '';
  if (!sub) return base;
  const sep = base.includes('\\') || /^[A-Za-z]:/.test(base) ? '\\' : '/';
  const trimmedBase = base.replace(/[\\/]+$/g, '');
  if (/^[A-Za-z]:$/.test(trimmedBase)) {
    return `${trimmedBase}${sep}${sub}`;
  }
  return `${trimmedBase}${sep}${sub}`;
}

export function resolveExportDirFromConfig(cfg, toolKey, systemFallback = '') {
  const normalized = normalizeExportPaths(cfg);
  const toolMeta = EXPORT_TOOLS[toolKey];
  const toolOverride = toolMeta ? normalized.perTool[toolKey] : '';
  if (toolOverride) {
    return { dir: toolOverride, source: 'tool', isCustomTool: true };
  }
  if (normalized.defaultDir) {
    const dir = normalized.useToolSubfolders && toolMeta
      ? joinExportSubfolder(normalized.defaultDir, toolMeta.subfolder)
      : normalized.defaultDir;
    return { dir, source: 'default', isCustomTool: false };
  }
  return { dir: cleanDirString(systemFallback), source: 'system', isCustomTool: false };
}

export function loadExportPaths() {
  const storage = getStorage();
  if (!storage) return normalizeExportPaths(null);
  try {
    const raw = storage.getItem(EXPORT_PATHS_KEY);
    if (!raw) return normalizeExportPaths(null);
    return normalizeExportPaths(JSON.parse(raw));
  } catch {
    return normalizeExportPaths(null);
  }
}

export function syncDropStudioSaveDir(invokeFn) {
  const invoke = typeof invokeFn === 'function'
    ? invokeFn
    : (typeof window !== 'undefined' ? window.__TAURI__?.core?.invoke : null);
  if (typeof invoke !== 'function') return Promise.resolve(null);
  const resolved = resolveExportDir('dropStudio', '');
  const saveDir = resolved.source === 'system' ? null : (resolved.dir || null);
  return invoke('drop_set_save_dir', { saveDir }).catch(() => null);
}

export function saveExportPaths(nextCfg) {
  const normalized = normalizeExportPaths(nextCfg);
  const storage = getStorage();
  if (storage) {
    try {
      storage.setItem(EXPORT_PATHS_KEY, JSON.stringify(normalized));
    } catch {
      // ignore storage quota errors
    }
  }
  if (typeof window !== 'undefined') {
    try {
      window.__slateFlushStorage?.();
    } catch {
      // ignore flush errors
    }
    try {
      window.dispatchEvent(new CustomEvent(EXPORT_PATHS_EVENT, { detail: normalized }));
    } catch {
      // ignore event errors
    }
    syncDropStudioSaveDir();
  }
  return normalized;
}

export function resolveExportDir(toolKey, systemFallback = '') {
  return resolveExportDirFromConfig(loadExportPaths(), toolKey, systemFallback);
}

export function setDefaultExportDir(dir) {
  const cfg = loadExportPaths();
  cfg.defaultDir = cleanDirString(dir);
  return saveExportPaths(cfg);
}

export function setUseToolSubfolders(enabled) {
  const cfg = loadExportPaths();
  cfg.useToolSubfolders = Boolean(enabled);
  return saveExportPaths(cfg);
}

export function setToolExportDir(toolKey, dir) {
  if (!EXPORT_TOOLS[toolKey]) return loadExportPaths();
  const cfg = loadExportPaths();
  cfg.perTool[toolKey] = cleanDirString(dir);
  if (toolKey === 'imageStudio' || toolKey === 'pdfTools') {
    cfg.legacyMigrated[toolKey] = true;
  }
  return saveExportPaths(cfg);
}

export function resetToolExportDir(toolKey) {
  if (!EXPORT_TOOLS[toolKey]) return loadExportPaths();
  const cfg = loadExportPaths();
  cfg.perTool[toolKey] = '';
  if (toolKey === 'imageStudio' || toolKey === 'pdfTools') {
    cfg.legacyMigrated[toolKey] = true;
  }
  return saveExportPaths(cfg);
}

export function resetAllToolExportDirs() {
  const cfg = loadExportPaths();
  TOOL_KEYS.forEach((k) => {
    cfg.perTool[k] = '';
  });
  cfg.legacyMigrated.imageStudio = true;
  cfg.legacyMigrated.pdfTools = true;
  return saveExportPaths(cfg);
}

export function migrateLegacyToolDir(toolKey, legacyDir) {
  if (toolKey !== 'imageStudio' && toolKey !== 'pdfTools') return false;
  const trimmed = cleanDirString(legacyDir);
  if (!trimmed) return false;
  const cfg = loadExportPaths();
  if (cfg.legacyMigrated[toolKey] || cfg.perTool[toolKey]) return false;
  cfg.perTool[toolKey] = trimmed;
  cfg.legacyMigrated[toolKey] = true;
  saveExportPaths(cfg);
  return true;
}

export function hasCustomToolDir(toolKey) {
  if (!EXPORT_TOOLS[toolKey]) return false;
  return Boolean(loadExportPaths().perTool[toolKey]);
}

export function getCustomToolKeys() {
  const cfg = loadExportPaths();
  return TOOL_KEYS.filter((k) => Boolean(cfg.perTool[k]));
}

export function hasGlobalDefaultExportDir() {
  return Boolean(loadExportPaths().defaultDir);
}

export function normalizePathForCompare(path) {
  const cleaned = cleanDirString(path).replace(/\//g, '\\');
  if (!cleaned) return '';
  const lower = cleaned.toLowerCase();
  if (/^[a-z]:\\+$/.test(lower)) return `${lower.slice(0, 2)}\\`;
  return lower.replace(/\\+$/, '');
}

export function pathsEqual(a, b) {
  const na = normalizePathForCompare(a);
  const nb = normalizePathForCompare(b);
  return Boolean(na && nb && na === nb);
}

export function shortenDisplayPath(path, maxLen = 42) {
  const raw = cleanDirString(path);
  if (!raw || raw.length <= maxLen) return raw;
  const sep = raw.includes('\\') ? '\\' : '/';
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) {
    const keep = Math.max(8, maxLen - 3);
    return `...${raw.slice(-keep)}`;
  }
  const tailTwo = `${parts[parts.length - 2]}${sep}${parts[parts.length - 1]}`;
  const head = /^[A-Za-z]:$/.test(parts[0]) ? `${parts[0]}${sep}` : (raw.startsWith('/') ? `/${parts[0]}` : parts[0]);
  const candidate = `${head}...${sep}${tailTwo}`;
  if (candidate.length <= maxLen) return candidate;
  const tailOne = `${head}...${sep}${parts[parts.length - 1]}`;
  if (tailOne.length <= maxLen) return tailOne;
  return `...${sep}${parts[parts.length - 1]}`;
}

export function onExportPathsChange(handler) {
  if (typeof window === 'undefined' || typeof handler !== 'function') {
    return () => {};
  }
  const listener = (ev) => handler(ev?.detail || loadExportPaths());
  window.addEventListener(EXPORT_PATHS_EVENT, listener);
  return () => window.removeEventListener(EXPORT_PATHS_EVENT, listener);
}
