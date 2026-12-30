// Converts local filesystem paths returned by Rust into Tauri asset:// URLs.
// Never persist returned asset:// / http://asset.localhost URLs to localStorage.

export function toAssetUrl(pathOrData, mtimeMs = 0) {
  if (!pathOrData || typeof pathOrData !== 'string') return '';
  const raw = pathOrData.trim();
  if (!raw) return '';
  if (
    raw.startsWith('data:') ||
    raw.startsWith('blob:') ||
    raw.startsWith('http://') ||
    raw.startsWith('https://') ||
    raw.startsWith('asset:')
  ) {
    return raw;
  }

  let clean = raw;
  if (clean.startsWith('\\\\?\\UNC\\')) {
    clean = '\\\\' + clean.slice(8);
  } else if (clean.startsWith('\\\\?\\')) {
    clean = clean.slice(4);
  }

  const convert = window.__TAURI__?.core?.convertFileSrc;
  if (typeof convert !== 'function') return '';
  let url = convert(clean);
  const ver = Number(mtimeMs) || 0;
  if (ver > 0) {
    url += (url.includes('?') ? '&' : '?') + 'v=' + encodeURIComponent(String(Math.floor(ver)));
  }
  return url;
}

export function resolveMediaRef(ref) {
  if (!ref) return '';
  if (typeof ref === 'string') return toAssetUrl(ref, 0);
  if (typeof ref !== 'object') return '';
  if (typeof ref.path === 'string' && ref.path) {
    return toAssetUrl(ref.path, ref.mtimeMs);
  }
  if (typeof ref.coverPath === 'string' && ref.coverPath) {
    return toAssetUrl(ref.coverPath, ref.mtimeMs);
  }
  if (typeof ref.dataUrl === 'string' && ref.dataUrl) {
    return ref.dataUrl;
  }
  return '';
}
