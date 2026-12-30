import { t } from './i18n.js';
import { createChromeIconSvg } from './ui-icons.js';
import { toAssetUrl } from './utils/asset-url.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const MEDIA_ID_RE = /^[a-zA-Z0-9_-]{1,74}\.(webp|png|jpg|jpeg)$/i;
const SAFE_HREF_RE = /^(https?:\/\/|mailto:)/i;
const STANDALONE_URL_RE = /^https?:\/\/[^\s<>"]+$/i;

const ALLOWED_TAGS = new Set([
  'P', 'DIV', 'BR', 'B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE',
  'H1', 'H2', 'H3', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'CODE', 'PRE',
  'HR', 'A', 'SPAN', 'IMG',
]);
const DROP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'META', 'LINK', 'NOSCRIPT',
]);

const TEXT_COLORS = [
  '#f87171',
  '#fbbf24',
  '#4ade80',
  '#60a5fa',
  '#c084fc',
  '#94a3b8',
];
const HIGHLIGHT_COLORS = [
  'rgba(248, 113, 113, 0.28)',
  'rgba(251, 191, 36, 0.28)',
  'rgba(74, 222, 128, 0.28)',
  'rgba(96, 165, 250, 0.28)',
  'rgba(192, 132, 252, 0.28)',
  'rgba(148, 163, 184, 0.26)',
];

const normalizeColorToken = (val) => String(val || '').trim().toLowerCase().replace(/\s+/g, '');

const ALLOWED_TEXT_COLOR_MAP = new Map([
  ['#f87171', '#f87171'], ['rgb(248,113,113)', '#f87171'],
  ['#fbbf24', '#fbbf24'], ['rgb(251,191,36)', '#fbbf24'],
  ['#4ade80', '#4ade80'], ['rgb(74,222,128)', '#4ade80'],
  ['#60a5fa', '#60a5fa'], ['rgb(96,165,250)', '#60a5fa'],
  ['#c084fc', '#c084fc'], ['rgb(192,132,252)', '#c084fc'],
  ['#94a3b8', '#94a3b8'], ['rgb(148,163,184)', '#94a3b8'],
]);

const ALLOWED_BG_COLOR_MAP = new Map([
  ['rgba(248,113,113,0.28)', 'rgba(248, 113, 113, 0.28)'],
  ['rgba(251,191,36,0.28)', 'rgba(251, 191, 36, 0.28)'],
  ['rgba(74,222,128,0.28)', 'rgba(74, 222, 128, 0.28)'],
  ['rgba(96,165,250,0.28)', 'rgba(96, 165, 250, 0.28)'],
  ['rgba(192,132,252,0.28)', 'rgba(192, 132, 252, 0.28)'],
  ['rgba(148,163,184,0.26)', 'rgba(148, 163, 184, 0.26)'],
]);

const mediaBlobCache = new Map();
const mediaLoadPromises = new Map();

function invokeTauri(cmd, args = {}) {
  const fn = typeof window !== 'undefined' ? window.__TAURI__?.core?.invoke : null;
  if (typeof fn !== 'function') return Promise.reject(new Error('Tauri invoke unavailable'));
  return fn(cmd, args);
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function makeSvg(children, size = 14) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of children) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.appendChild(node);
  }
  return svg;
}

const ICONS = {
  bold: () => makeSvg([['path', { d: 'M6 4h8a4 4 0 0 1 4 4 4 4 0 0 1-4 4H6z' }], ['path', { d: 'M6 12h9a4 4 0 0 1 4 4 4 4 0 0 1-4 4H6z' }]]),
  italic: () => makeSvg([['line', { x1: '19', x2: '10', y1: '4', y2: '4' }], ['line', { x1: '14', x2: '5', y1: '20', y2: '20' }], ['line', { x1: '15', x2: '9', y1: '4', y2: '20' }]]),
  underline: () => makeSvg([['path', { d: 'M6 4v6a6 6 0 0 0 12 0V4' }], ['line', { x1: '4', x2: '20', y1: '20', y2: '20' }]]),
  strike: () => makeSvg([['path', { d: 'M16 4H9a3 3 0 0 0-2.83 4' }], ['path', { d: 'M14 12a4 4 0 0 1 0 8H6' }], ['line', { x1: '4', x2: '20', y1: '12', y2: '12' }]]),
  bulletList: () => makeSvg([['line', { x1: '9', x2: '20', y1: '6', y2: '6' }], ['line', { x1: '9', x2: '20', y1: '12', y2: '12' }], ['line', { x1: '9', x2: '20', y1: '18', y2: '18' }], ['circle', { cx: '4', cy: '6', r: '1', fill: 'currentColor' }], ['circle', { cx: '4', cy: '12', r: '1', fill: 'currentColor' }], ['circle', { cx: '4', cy: '18', r: '1', fill: 'currentColor' }]]),
  orderedList: () => makeSvg([['line', { x1: '10', x2: '20', y1: '6', y2: '6' }], ['line', { x1: '10', x2: '20', y1: '12', y2: '12' }], ['line', { x1: '10', x2: '20', y1: '18', y2: '18' }], ['path', { d: 'M4 6h1v4' }], ['path', { d: 'M4 10h2' }], ['path', { d: 'M6 18H4c0-1 2-2 2-3s-1-1.5-2-1' }]]),
  quote: () => makeSvg([['path', { d: 'M3 21c3 0 7-1 7-8V5c0-1.25-.75-2-2-2H4c-1.25 0-2 .75-2 2v6c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z' }], ['path', { d: 'M15 21c3 0 7-1 7-8V5c0-1.25-.75-2-2-2h-4c-1.25 0-2 .75-2 2v6c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z' }]]),
  code: () => makeSvg([['polyline', { points: '16 18 22 12 16 6' }], ['polyline', { points: '8 6 2 12 8 18' }]]),
  color: () => makeSvg([['path', { d: 'm9 11-6 6v3h9l3-3' }], ['path', { d: 'm22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4' }]]),
  link: () => makeSvg([['path', { d: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71' }], ['path', { d: 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71' }]]),
  image: () => makeSvg([['rect', { width: '18', height: '18', x: '3', y: '3', rx: '2', ry: '2' }], ['circle', { cx: '9', cy: '9', r: '2' }], ['path', { d: 'm21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21' }]]),
};

function sanitizeNodeInto(srcNode, targetParent, doc) {
  if (srcNode.nodeType === 3) {
    targetParent.appendChild(doc.createTextNode(srcNode.nodeValue || ''));
    return;
  }
  if (srcNode.nodeType !== 1) return;

  let tag = srcNode.tagName.toUpperCase();
  if (DROP_TAGS.has(tag)) return;
  if (tag === 'DEL') tag = 'S';

  if (!ALLOWED_TAGS.has(tag)) {
    for (const child of Array.from(srcNode.childNodes)) {
      sanitizeNodeInto(child, targetParent, doc);
    }
    return;
  }

  if (tag === 'IMG') {
    const mediaId = String(srcNode.getAttribute('data-slate-img') || '').trim();
    if (!MEDIA_ID_RE.test(mediaId)) return;
    const img = doc.createElement('img');
    img.setAttribute('data-slate-img', mediaId);
    const alt = String(srcNode.getAttribute('alt') || '').trim();
    if (alt) img.setAttribute('alt', alt.slice(0, 120));
    targetParent.appendChild(img);
    return;
  }

  if (tag === 'A') {
    const href = String(srcNode.getAttribute('href') || '').trim();
    if (!SAFE_HREF_RE.test(href)) {
      for (const child of Array.from(srcNode.childNodes)) {
        sanitizeNodeInto(child, targetParent, doc);
      }
      return;
    }
    const a = doc.createElement('a');
    a.setAttribute('href', href);
    for (const child of Array.from(srcNode.childNodes)) {
      sanitizeNodeInto(child, a, doc);
    }
    targetParent.appendChild(a);
    return;
  }

  if (tag === 'SPAN') {
    const rawColor = normalizeColorToken(srcNode.style?.color);
    const rawBg = normalizeColorToken(srcNode.style?.backgroundColor);
    const safeColor = ALLOWED_TEXT_COLOR_MAP.get(rawColor);
    const safeBg = ALLOWED_BG_COLOR_MAP.get(rawBg);
    if (!safeColor && !safeBg) {
      for (const child of Array.from(srcNode.childNodes)) {
        sanitizeNodeInto(child, targetParent, doc);
      }
      return;
    }
    const span = doc.createElement('span');
    if (safeColor) span.style.color = safeColor;
    if (safeBg) span.style.backgroundColor = safeBg;
    for (const child of Array.from(srcNode.childNodes)) {
      sanitizeNodeInto(child, span, doc);
    }
    targetParent.appendChild(span);
    return;
  }

  const el = doc.createElement(tag.toLowerCase());
  if (tag === 'BR' || tag === 'HR') {
    targetParent.appendChild(el);
    return;
  }
  for (const child of Array.from(srcNode.childNodes)) {
    sanitizeNodeInto(child, el, doc);
  }
  targetParent.appendChild(el);
}

export function sanitizeRichHtml(rawHtml) {
  const input = String(rawHtml || '');
  if (!input.trim()) return '';
  if (typeof DOMParser === 'undefined') return input;

  const parser = new DOMParser();
  const parsed = parser.parseFromString(input, 'text/html');
  const outDoc = document.implementation.createHTMLDocument('');
  const wrapper = outDoc.createElement('div');

  for (const child of Array.from(parsed.body.childNodes)) {
    sanitizeNodeInto(child, wrapper, outDoc);
  }

  const text = (wrapper.textContent || '').replace(/\u200b/g, '').trim();
  const hasMedia = Boolean(wrapper.querySelector('img[data-slate-img]'));
  const hasHr = Boolean(wrapper.querySelector('hr'));
  if (!text && !hasMedia && !hasHr) return '';
  return wrapper.innerHTML;
}

function formatInlineMarkdown(escapedLine) {
  const tokenRe = /(`[^`\n]+?`|\*\*[^*\n]+?\*\*|~~[^~\n]+?~~|\*[^*\n]+?\*|https?:\/\/[^\s<>"')]+)/g;
  return escapedLine.replace(tokenRe, (tok) => {
    if (tok.startsWith('`') && tok.endsWith('`')) {
      return `<code>${tok.slice(1, -1)}</code>`;
    }
    if (tok.startsWith('**') && tok.endsWith('**')) {
      return `<strong>${tok.slice(2, -2)}</strong>`;
    }
    if (tok.startsWith('~~') && tok.endsWith('~~')) {
      return `<s>${tok.slice(2, -2)}</s>`;
    }
    if (tok.startsWith('*') && tok.endsWith('*')) {
      return `<em>${tok.slice(1, -1)}</em>`;
    }
    if (/^https?:\/\//i.test(tok)) {
      return `<a href="${tok}">${tok}</a>`;
    }
    return tok;
  });
}

export function legacyMarkdownToRichHtml(text) {
  const raw = String(text ?? '');
  if (!raw.trim()) return '';

  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let inCode = false;
  let codeLines = [];
  let listTag = null;
  let paraLines = [];

  const flushPara = () => {
    if (paraLines.length === 0) return;
    out.push(`<p>${paraLines.map((l) => formatInlineMarkdown(escapeHtml(l))).join('<br>')}</p>`);
    paraLines = [];
  };
  const closeList = () => {
    if (listTag) {
      out.push(`</${listTag}>`);
      listTag = null;
    }
  };

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      flushPara();
      closeList();
      if (!inCode) {
        inCode = true;
        codeLines = [];
      } else {
        out.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
        inCode = false;
        codeLines = [];
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    if (!line.trim()) {
      flushPara();
      closeList();
      continue;
    }
    if (/^\s*---+\s*$/.test(line)) {
      flushPara();
      closeList();
      out.push('<hr>');
      continue;
    }
    const hMatch = line.match(/^(#{1,3})\s+(.*)$/);
    if (hMatch) {
      flushPara();
      closeList();
      const lvl = hMatch[1].length;
      out.push(`<h${lvl}>${formatInlineMarkdown(escapeHtml(hMatch[2]))}</h${lvl}>`);
      continue;
    }
    const qMatch = line.match(/^>\s?(.*)$/);
    if (qMatch) {
      flushPara();
      closeList();
      out.push(`<blockquote>${formatInlineMarkdown(escapeHtml(qMatch[1]))}</blockquote>`);
      continue;
    }
    const ulMatch = line.match(/^\s*[-*]\s+(.*)$/);
    if (ulMatch) {
      flushPara();
      if (listTag !== 'ul') {
        closeList();
        out.push('<ul>');
        listTag = 'ul';
      }
      const itemBody = ulMatch[1]
        .replace(/^\[([ xX])\]\s+/, (_, ch) => (ch.toLowerCase() === 'x' ? '☑ ' : '☐ '));
      out.push(`<li>${formatInlineMarkdown(escapeHtml(itemBody))}</li>`);
      continue;
    }
    const olMatch = line.match(/^\s*\d+\.\s+(.*)$/);
    if (olMatch) {
      flushPara();
      if (listTag !== 'ol') {
        closeList();
        out.push('<ol>');
        listTag = 'ol';
      }
      out.push(`<li>${formatInlineMarkdown(escapeHtml(olMatch[1]))}</li>`);
      continue;
    }
    closeList();
    paraLines.push(line);
  }

  if (inCode) {
    out.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
  }
  flushPara();
  closeList();
  return out.join('');
}

export function appendPlainTextToRichHtml(existingHtml, plainText) {
  const clean = String(plainText ?? '').replace(/\r\n?/g, '\n').trim();
  if (!clean) return String(existingHtml || '');
  const htmlLines = clean
    .split('\n')
    .map((line) =>
      escapeHtml(line).replace(/https?:\/\/[^\s<>"')]+/gi, (url) => `<a href="${url}">${url}</a>`),
    )
    .join('<br>');
  const prev = String(existingHtml || '').trim();
  return prev ? `${prev}<p>${htmlLines}</p>` : `<p>${htmlLines}</p>`;
}

export function extractMediaIdsFromHtml(html) {
  const raw = String(html || '');
  if (!raw || !raw.includes('data-slate-img')) return [];
  const ids = new Set();
  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(raw, 'text/html');
    doc.querySelectorAll('img[data-slate-img]').forEach((img) => {
      const id = String(img.getAttribute('data-slate-img') || '').trim();
      if (MEDIA_ID_RE.test(id)) ids.add(id);
    });
  } else {
    for (const m of raw.matchAll(/data-slate-img=["']([^"']+)["']/gi)) {
      if (MEDIA_ID_RE.test(m[1])) ids.add(m[1]);
    }
  }
  return Array.from(ids);
}

function base64ToBlob(b64, mime) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime || 'image/webp' });
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      const idx = res.indexOf(';base64,');
      resolve(idx >= 0 ? res.slice(idx + 8) : res);
    };
    reader.onerror = () => reject(new Error('read_failed'));
    reader.readAsDataURL(blob);
  });
}

function loadMediaBlobUrl(id) {
  if (!MEDIA_ID_RE.test(id)) return Promise.resolve(null);
  if (mediaBlobCache.has(id)) return Promise.resolve(mediaBlobCache.get(id));
  if (mediaLoadPromises.has(id)) return mediaLoadPromises.get(id);

  const p = invokeTauri('load_note_image', { id })
    .then((payload) => {
      if (payload?.path) {
        const assetUrl = toAssetUrl(payload.path, payload.mtimeMs);
        if (assetUrl) {
          mediaBlobCache.set(id, assetUrl);
          return assetUrl;
        }
      }
      if (!payload?.dataBase64) return null;
      const blob = base64ToBlob(payload.dataBase64, payload.mime);
      const url = URL.createObjectURL(blob);
      mediaBlobCache.set(id, url);
      return url;
    })
    .catch(() => null)
    .finally(() => {
      mediaLoadPromises.delete(id);
    });
  mediaLoadPromises.set(id, p);
  return p;
}

async function compressImageBlob(inputBlob, maxSide = 1920) {
  const bitmap = await createImageBitmap(inputBlob);
  try {
    let { width, height } = bitmap;
    if (width > maxSide || height > maxSide) {
      const ratio = Math.min(maxSide / width, maxSide / height);
      width = Math.max(1, Math.round(width * ratio));
      height = Math.max(1, Math.round(height * ratio));
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, width, height);

    const toBlob = (type, quality) =>
      new Promise((resolve) => canvas.toBlob(resolve, type, quality));

    let blob = await toBlob('image/webp', 0.86);
    let ext = 'webp';
    if (!blob || blob.type !== 'image/webp') {
      blob = await toBlob('image/png');
      ext = 'png';
    }
    if (!blob) throw new Error('encode_failed');
    return { blob, ext };
  } finally {
    bitmap.close?.();
  }
}

export function openImageLightbox(src, alt = '') {
  if (!src) return;
  document.querySelector('.slate-rich-lightbox')?.remove();

  const overlay = document.createElement('div');
  overlay.className = 'slate-rich-lightbox';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');

  const img = document.createElement('img');
  img.src = src;
  img.alt = alt || '';

  const actions = document.createElement('div');
  actions.className = 're-lightbox-actions';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 're-mini-btn';
  copyBtn.textContent = t('editor.lightboxCopy');

  const ocrBtn = document.createElement('button');
  ocrBtn.type = 'button';
  ocrBtn.className = 're-mini-btn re-lightbox-ocr-btn';
  const ocrSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  ocrSvg.setAttribute('width', '13');
  ocrSvg.setAttribute('height', '13');
  ocrSvg.setAttribute('viewBox', '0 0 24 24');
  ocrSvg.setAttribute('fill', 'none');
  ocrSvg.setAttribute('stroke', 'currentColor');
  ocrSvg.setAttribute('stroke-width', '1.85');
  ocrSvg.setAttribute('stroke-linecap', 'round');
  ocrSvg.setAttribute('stroke-linejoin', 'round');
  ocrSvg.innerHTML =
    '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><line x1="7" y1="12" x2="17" y2="12"/>';
  const ocrLabel = document.createElement('span');
  ocrLabel.textContent = t('editor.extractText');
  ocrBtn.append(ocrSvg, ocrLabel);

  const ocrStatus = document.createElement('span');
  ocrStatus.className = 're-lightbox-status';
  ocrStatus.hidden = true;

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 're-mini-btn';
  closeBtn.textContent = t('common.close');

  const close = () => {
    window.removeEventListener('keydown', onKeyDown, true);
    overlay.remove();
    window.syncWebviewModalOverlay?.();
  };

  const onKeyDown = (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      close();
    }
  };

  copyBtn.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    try {
      const res = await fetch(src);
      const rawBlob = await res.blob();
      const bitmap = await createImageBitmap(rawBlob);
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext('2d').drawImage(bitmap, 0, 0);
      bitmap.close?.();
      const pngBlob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
      if (pngBlob && navigator.clipboard?.write && typeof ClipboardItem === 'function') {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
        copyBtn.textContent = t('common.copied');
        setTimeout(() => {
          if (copyBtn.isConnected) copyBtn.textContent = t('editor.lightboxCopy');
        }, 1400);
      }
    } catch {
      copyBtn.textContent = t('common.error');
    }
  });

  ocrBtn.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    if (ocrBtn.disabled) return;
    ocrBtn.disabled = true;
    ocrStatus.hidden = false;
    ocrStatus.textContent = t('ocr.scanning');
    try {
      const res = await fetch(src);
      const blob = await res.blob();
      const dataBase64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('read_failed'));
        reader.readAsDataURL(blob);
      });
      let lang = 'auto';
      try {
        lang = localStorage.getItem('slate_ocr_lang') || 'auto';
      } catch {
        lang = 'auto';
      }
      const out = await invokeTauri('ocr_image_bytes', { dataBase64, lang });
      ocrStatus.textContent = out?.text ? t('ocr.toastCopied') : t('ocr.toastEmpty');
    } catch (err) {
      const msg = String(err || '');
      ocrStatus.textContent = msg.includes('no_ocr_language_installed')
        ? t('ocr.toastNoLang')
        : t('common.error');
    } finally {
      ocrBtn.disabled = false;
      setTimeout(() => {
        if (ocrStatus.isConnected) ocrStatus.hidden = true;
      }, 2400);
    }
  });

  closeBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    close();
  });
  overlay.addEventListener('click', (ev) => {
    if (ev.target === overlay) close();
  });
  window.addEventListener('keydown', onKeyDown, true);

  actions.append(copyBtn, ocrBtn, ocrStatus, closeBtn);
  overlay.append(img, actions);
  document.body.appendChild(overlay);
  window.syncWebviewModalOverlay?.();
}

function detectPastedUrl(raw) {
  const s = String(raw || '').trim();
  if (!s || /\s/.test(s)) return '';
  if (STANDALONE_URL_RE.test(s) || /^mailto:\S+$/i.test(s)) return s;
  if (/^(www\.|[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}\/)/i.test(s)) return normalizeUserUrl(s);
  return '';
}

function normalizeUserUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (SAFE_HREF_RE.test(trimmed)) return trimmed;
  if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}([/?#].*)?$/.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return '';
}

export function createRichEditor(container, options = {}) {
  const {
    initialHtml = '',
    placeholder = t('editor.placeholder'),
    toolbarVisible: initialToolbarVisible = true,
    onChange,
    onBlur,
    onOpenExternalUrl,
    onRequestDeleteMedia,
  } = options;

  let destroyed = false;
  let toolbarVisible = Boolean(initialToolbarVisible);
  let savedRange = null;
  let editingAnchor = null;
  let hoveredAnchor = null;
  let statusTimer = null;

  const root = document.createElement('div');
  root.className = 're-root';

  const toolbar = document.createElement('div');
  toolbar.className = 're-toolbar';
  toolbar.hidden = !toolbarVisible;
  toolbar.addEventListener('mousedown', (ev) => {
    if (ev.target.closest('button')) ev.preventDefault();
  });

  const tbButtons = {};
  const addTbBtn = (key, titleKey, content, onClick) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 're-tb-btn';
    btn.title = t(titleKey);
    if (typeof content === 'string') btn.textContent = content;
    else btn.appendChild(content);
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      onClick(btn);
    });
    toolbar.appendChild(btn);
    tbButtons[key] = { btn, titleKey };
    return btn;
  };
  const addSep = () => {
    const s = document.createElement('span');
    s.className = 're-tb-sep';
    toolbar.appendChild(s);
  };

  // Color popover
  const colorPopover = document.createElement('div');
  colorPopover.className = 're-popover';
  colorPopover.hidden = true;
  const textColorRow = document.createElement('div');
  textColorRow.className = 're-popover-row';
  const textColorLbl = document.createElement('span');
  textColorLbl.className = 're-popover-label';
  const textSwatches = document.createElement('div');
  textSwatches.className = 're-swatch-group';
  TEXT_COLORS.forEach((hex) => {
    const sw = document.createElement('button');
    sw.type = 'button';
    sw.className = 're-swatch';
    sw.style.background = hex;
    sw.addEventListener('mousedown', (ev) => ev.preventDefault());
    sw.addEventListener('click', () => {
      restoreSelection();
      document.execCommand('foreColor', false, hex);
      colorPopover.hidden = true;
      emitChange();
    });
    textSwatches.appendChild(sw);
  });
  textColorRow.append(textColorLbl, textSwatches);

  const bgColorRow = document.createElement('div');
  bgColorRow.className = 're-popover-row';
  const bgColorLbl = document.createElement('span');
  bgColorLbl.className = 're-popover-label';
  const bgSwatches = document.createElement('div');
  bgSwatches.className = 're-swatch-group';
  HIGHLIGHT_COLORS.forEach((rgba) => {
    const sw = document.createElement('button');
    sw.type = 'button';
    sw.className = 're-swatch';
    sw.style.background = rgba;
    sw.addEventListener('mousedown', (ev) => ev.preventDefault());
    sw.addEventListener('click', () => {
      restoreSelection();
      document.execCommand('hiliteColor', false, rgba);
      colorPopover.hidden = true;
      emitChange();
    });
    bgSwatches.appendChild(sw);
  });
  const colorResetBtn = document.createElement('button');
  colorResetBtn.type = 'button';
  colorResetBtn.className = 're-mini-btn';
  colorResetBtn.addEventListener('mousedown', (ev) => ev.preventDefault());
  colorResetBtn.addEventListener('click', () => {
    restoreSelection();
    document.execCommand('foreColor', false, '#e5e7eb');
    document.execCommand('hiliteColor', false, 'transparent');
    colorPopover.hidden = true;
    emitChange();
  });
  bgColorRow.append(bgColorLbl, bgSwatches, colorResetBtn);
  colorPopover.append(textColorRow, bgColorRow);

  // Link popover
  const linkPopover = document.createElement('div');
  linkPopover.className = 're-popover';
  linkPopover.hidden = true;
  const linkRow = document.createElement('div');
  linkRow.className = 're-popover-row';
  const linkUrlInput = document.createElement('input');
  linkUrlInput.type = 'text';
  linkUrlInput.className = 're-link-input';
  const linkTextInput = document.createElement('input');
  linkTextInput.type = 'text';
  linkTextInput.className = 're-link-input';
  const linkApplyBtn = document.createElement('button');
  linkApplyBtn.type = 'button';
  linkApplyBtn.className = 're-mini-btn is-primary';
  const linkCancelBtn = document.createElement('button');
  linkCancelBtn.type = 'button';
  linkCancelBtn.className = 're-mini-btn';
  linkRow.append(linkUrlInput, linkTextInput, linkApplyBtn, linkCancelBtn);
  linkPopover.appendChild(linkRow);

  // Surface
  const surfaceWrap = document.createElement('div');
  surfaceWrap.className = 're-surface-wrap';

  const editorEl = document.createElement('div');
  editorEl.className = 're-content is-empty';
  editorEl.contentEditable = 'true';
  editorEl.spellcheck = true;
  editorEl.setAttribute('data-placeholder', placeholder);

  const linkBubble = document.createElement('div');
  linkBubble.className = 're-link-bubble';
  linkBubble.hidden = true;
  const bubbleUrl = document.createElement('span');
  bubbleUrl.className = 're-link-bubble-url';
  const bubbleEditBtn = document.createElement('button');
  bubbleEditBtn.type = 'button';
  bubbleEditBtn.className = 're-link-bubble-btn';
  bubbleEditBtn.replaceChildren(createChromeIconSvg('rename', 12));
  const bubbleDelBtn = document.createElement('button');
  bubbleDelBtn.type = 'button';
  bubbleDelBtn.className = 're-link-bubble-btn is-danger';
  bubbleDelBtn.replaceChildren(createChromeIconSvg('close', 12));
  linkBubble.append(bubbleUrl, bubbleEditBtn, bubbleDelBtn);

  const statusEl = document.createElement('div');
  statusEl.className = 're-status';

  surfaceWrap.append(editorEl, linkBubble);

  const setStatus = (msg, isErr = false, timeoutMs = 2000) => {
    statusEl.textContent = msg || '';
    statusEl.classList.toggle('is-error', Boolean(isErr));
    if (statusTimer !== null) clearTimeout(statusTimer);
    if (msg && timeoutMs > 0) {
      statusTimer = setTimeout(() => {
        statusTimer = null;
        statusEl.textContent = '';
        statusEl.classList.remove('is-error');
      }, timeoutMs);
    }
  };

  const saveSelection = () => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (editorEl.contains(range.commonAncestorContainer)) {
      savedRange = range.cloneRange();
    }
  };

  const restoreSelection = () => {
    editorEl.focus();
    if (!savedRange) return;
    const sel = window.getSelection();
    if (!sel) return;
    sel.removeAllRanges();
    sel.addRange(savedRange);
  };

  const execCmd = (cmd, value = null) => {
    editorEl.focus();
    document.execCommand(cmd, false, value);
    updateToolbarActiveState();
    emitChange();
  };

  const toggleHeading = (tag) => {
    editorEl.focus();
    const sel = window.getSelection();
    let curBlock = sel?.anchorNode;
    if (curBlock && curBlock.nodeType === 3) curBlock = curBlock.parentElement;
    const existing = curBlock?.closest?.('h1, h2, h3');
    if (existing && existing.tagName.toUpperCase() === tag.toUpperCase()) {
      document.execCommand('formatBlock', false, 'P');
    } else {
      document.execCommand('formatBlock', false, tag);
    }
    updateToolbarActiveState();
    emitChange();
  };

  const toggleInlineCode = () => {
    editorEl.focus();
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    const parentCode = (
      range.commonAncestorContainer.nodeType === 3
        ? range.commonAncestorContainer.parentElement
        : range.commonAncestorContainer
    )?.closest?.('code');
    if (parentCode && editorEl.contains(parentCode) && !parentCode.closest('pre')) {
      const text = document.createTextNode(parentCode.textContent || '');
      parentCode.replaceWith(text);
      const next = document.createRange();
      next.selectNodeContents(text);
      next.collapse(false);
      sel.removeAllRanges();
      sel.addRange(next);
    } else {
      const selected = range.toString();
      const codeEl = document.createElement('code');
      codeEl.textContent = selected || '\u200b';
      range.deleteContents();
      range.insertNode(codeEl);
      const next = document.createRange();
      next.selectNodeContents(codeEl);
      if (selected) next.collapse(false);
      sel.removeAllRanges();
      sel.addRange(next);
    }
    updateToolbarActiveState();
    emitChange();
  };

  const openLinkPopover = (anchorToEdit = null) => {
    colorPopover.hidden = true;
    saveSelection();
    editingAnchor = anchorToEdit;
    if (anchorToEdit) {
      linkUrlInput.value = anchorToEdit.getAttribute('href') || '';
      linkTextInput.value = anchorToEdit.textContent || '';
    } else {
      linkUrlInput.value = '';
      linkTextInput.value = window.getSelection()?.toString() || '';
    }
    linkPopover.hidden = false;
    requestAnimationFrame(() => linkUrlInput.focus());
  };

  const insertLink = (rawUrl, rawLabel) => {
    const url = normalizeUserUrl(rawUrl);
    if (!url) return false;
    const label = String(rawLabel || '').trim() || url;
    if (editingAnchor && editorEl.contains(editingAnchor)) {
      editingAnchor.setAttribute('href', url);
      editingAnchor.textContent = label;
      editingAnchor.title = t('editor.linkOpenHint');
      editingAnchor = null;
    } else {
      restoreSelection();
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        const a = document.createElement('a');
        a.setAttribute('href', url);
        a.textContent = label;
        a.title = t('editor.linkOpenHint');
        range.deleteContents();
        range.insertNode(a);
        const after = document.createTextNode('\u00a0');
        a.after(after);
        const next = document.createRange();
        next.setStartAfter(after);
        next.collapse(true);
        sel.removeAllRanges();
        sel.addRange(next);
      }
    }
    linkPopover.hidden = true;
    emitChange();
    return true;
  };

  const buildImageFigure = (id, blobUrl = null) => {
    const fig = document.createElement('figure');
    fig.className = `re-img-figure${blobUrl ? '' : ' is-loading'}`;
    fig.contentEditable = 'false';
    fig.setAttribute('data-slate-img', id);

    const img = document.createElement('img');
    img.setAttribute('data-slate-img', id);
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.title = t('editor.imageZoomHint');
    if (blobUrl) img.src = blobUrl;

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 're-img-del';
    delBtn.textContent = '×';
    delBtn.title = t('editor.imageDeleteTitle');

    fig.append(img, delBtn);

    if (!blobUrl) {
      loadMediaBlobUrl(id).then((url) => {
        if (destroyed || !fig.isConnected) return;
        fig.classList.remove('is-loading');
        if (url) img.src = url;
      });
    }
    return fig;
  };

  const insertImageFigureAtCursor = (id, blobUrl) => {
    restoreSelection();
    const fig = buildImageFigure(id, blobUrl);
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && editorEl.contains(sel.getRangeAt(0).commonAncestorContainer)) {
      const range = sel.getRangeAt(0);
      range.deleteContents();
      range.insertNode(fig);
      const p = document.createElement('p');
      p.appendChild(document.createElement('br'));
      fig.after(p);
      const next = document.createRange();
      next.setStart(p, 0);
      next.collapse(true);
      sel.removeAllRanges();
      sel.addRange(next);
    } else {
      editorEl.appendChild(fig);
      const p = document.createElement('p');
      p.appendChild(document.createElement('br'));
      editorEl.appendChild(p);
    }
    emitChange();
  };

  const insertImageFromBlob = async (blob) => {
    if (!blob) return null;
    setStatus(t('editor.imageSaving'), false, 0);
    try {
      const { blob: compressed, ext } = await compressImageBlob(blob);
      const dataBase64 = await blobToBase64(compressed);
      const id = await invokeTauri('save_note_image', { dataBase64, ext });
      const resolved = (await loadMediaBlobUrl(id)) || URL.createObjectURL(compressed);
      mediaBlobCache.set(id, resolved);
      insertImageFigureAtCursor(id, resolved);
      setStatus('');
      return id;
    } catch {
      setStatus(t('editor.imageError'), true, 2400);
      return null;
    }
  };

  // Build toolbar controls
  addTbBtn('bold', 'editor.boldTitle', ICONS.bold(), () => execCmd('bold'));
  addTbBtn('italic', 'editor.italicTitle', ICONS.italic(), () => execCmd('italic'));
  addTbBtn('underline', 'editor.underlineTitle', ICONS.underline(), () => execCmd('underline'));
  addTbBtn('strike', 'editor.strikeTitle', ICONS.strike(), () => execCmd('strikeThrough'));
  addSep();
  addTbBtn('h1', 'editor.h1Title', 'H1', () => toggleHeading('H1'));
  addTbBtn('h2', 'editor.h2Title', 'H2', () => toggleHeading('H2'));
  addSep();
  addTbBtn('ul', 'editor.bulletListTitle', ICONS.bulletList(), () => execCmd('insertUnorderedList'));
  addTbBtn('ol', 'editor.orderedListTitle', ICONS.orderedList(), () => execCmd('insertOrderedList'));
  addTbBtn('quote', 'editor.quoteTitle', ICONS.quote(), () => execCmd('formatBlock', 'BLOCKQUOTE'));
  addTbBtn('code', 'editor.codeTitle', ICONS.code(), toggleInlineCode);
  addSep();
  addTbBtn('color', 'editor.colorTitle', ICONS.color(), () => {
    linkPopover.hidden = true;
    saveSelection();
    colorPopover.hidden = !colorPopover.hidden;
  });
  addTbBtn('link', 'editor.linkTitle', ICONS.link(), () => {
    if (!linkPopover.hidden) {
      linkPopover.hidden = true;
    } else {
      openLinkPopover(null);
    }
  });
  addTbBtn('image', 'editor.imageTitle', ICONS.image(), async () => {
    saveSelection();
    try {
      const picked = await invokeTauri('pick_note_image_file');
      if (!picked?.dataBase64) return;
      const blob = base64ToBlob(picked.dataBase64, picked.mime);
      await insertImageFromBlob(blob);
    } catch {
      setStatus(t('editor.imageError'), true, 2400);
    }
  });

  const syncLocalizedLabels = () => {
    Object.values(tbButtons).forEach(({ btn, titleKey }) => {
      btn.title = t(titleKey);
    });
    textColorLbl.textContent = t('editor.colorTextLabel');
    bgColorLbl.textContent = t('editor.colorHighlightLabel');
    colorResetBtn.textContent = t('editor.colorReset');
    linkUrlInput.placeholder = t('editor.linkUrlPlaceholder');
    linkTextInput.placeholder = t('editor.linkTextPlaceholder');
    linkApplyBtn.textContent = t('editor.linkApply');
    linkCancelBtn.textContent = t('common.cancel');
    bubbleEditBtn.title = t('editor.linkEditTitle');
    bubbleDelBtn.title = t('editor.linkRemoveTitle');
    editorEl.querySelectorAll('a').forEach((a) => {
      a.title = t('editor.linkOpenHint');
    });
    editorEl.querySelectorAll('.re-img-figure img').forEach((img) => {
      img.title = t('editor.imageZoomHint');
    });
    editorEl.querySelectorAll('.re-img-del').forEach((btn) => {
      btn.title = t('editor.imageDeleteTitle');
    });
  };

  const updateToolbarActiveState = () => {
    if (destroyed) return;
    const isState = (cmd) => {
      try { return Boolean(document.queryCommandState(cmd)); } catch { return false; }
    };
    tbButtons.bold?.btn.classList.toggle('is-active', isState('bold'));
    tbButtons.italic?.btn.classList.toggle('is-active', isState('italic'));
    tbButtons.underline?.btn.classList.toggle('is-active', isState('underline'));
    tbButtons.strike?.btn.classList.toggle('is-active', isState('strikeThrough'));
    tbButtons.ul?.btn.classList.toggle('is-active', isState('insertUnorderedList'));
    tbButtons.ol?.btn.classList.toggle('is-active', isState('insertOrderedList'));

    const sel = window.getSelection();
    let el = sel?.anchorNode;
    if (el && el.nodeType === 3) el = el.parentElement;
    tbButtons.h1?.btn.classList.toggle('is-active', Boolean(el?.closest?.('h1')));
    tbButtons.h2?.btn.classList.toggle('is-active', Boolean(el?.closest?.('h2')));
    tbButtons.quote?.btn.classList.toggle('is-active', Boolean(el?.closest?.('blockquote')));
    tbButtons.code?.btn.classList.toggle('is-active', Boolean(el?.closest?.('code') && !el?.closest?.('pre')));
  };

  const syncEmptyClass = () => {
    const text = (editorEl.textContent || '').replace(/\u200b/g, '').trim();
    const hasMedia = Boolean(editorEl.querySelector('.re-img-figure, img[data-slate-img], hr'));
    editorEl.classList.toggle('is-empty', !text && !hasMedia);
  };

  const getHtml = () => {
    const clone = editorEl.cloneNode(true);
    clone.querySelectorAll('.re-img-figure').forEach((fig) => {
      const id = String(fig.getAttribute('data-slate-img') || '').trim();
      if (MEDIA_ID_RE.test(id)) {
        const bare = document.createElement('img');
        bare.setAttribute('data-slate-img', id);
        fig.replaceWith(bare);
      } else {
        fig.remove();
      }
    });
    clone.querySelectorAll('img[data-slate-img]').forEach((img) => {
      img.removeAttribute('src');
      img.removeAttribute('title');
    });
    return sanitizeRichHtml(clone.innerHTML);
  };

  const getPlainText = () =>
    (editorEl.innerText || editorEl.textContent || '').replace(/\u200b/g, '').trim();

  const getStats = () => {
    const text = getPlainText();
    const chars = text.length;
    const words = text ? text.split(/\s+/).filter(Boolean).length : 0;
    return { words, chars };
  };

  const emitChange = () => {
    syncEmptyClass();
    if (typeof onChange === 'function') onChange(getHtml(), getStats());
  };

  const hydrateImages = () => {
    editorEl.querySelectorAll('img[data-slate-img]').forEach((img) => {
      if (img.closest('.re-img-figure')) return;
      const id = String(img.getAttribute('data-slate-img') || '').trim();
      if (!MEDIA_ID_RE.test(id)) {
        img.remove();
        return;
      }
      const fig = buildImageFigure(id, mediaBlobCache.get(id) || null);
      img.replaceWith(fig);
    });
    editorEl.querySelectorAll('a').forEach((a) => {
      a.title = t('editor.linkOpenHint');
    });
  };

  const setHtml = (html) => {
    const clean = sanitizeRichHtml(html || '');
    editorEl.innerHTML = clean;
    hydrateImages();
    syncEmptyClass();
    linkBubble.hidden = true;
    hoveredAnchor = null;
  };

  const appendPlainText = (text) => {
    const next = appendPlainTextToRichHtml(getHtml(), text);
    setHtml(next);
    emitChange();
  };

  // Invisible Markdown shortcuts on Space / Enter
  const tryBlockMarkdownShortcut = (triggerKey) => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return false;
    const range = sel.getRangeAt(0);
    if (range.startContainer.nodeType !== 3) return false;
    const nodeText = range.startContainer.nodeValue || '';
    const before = nodeText.slice(0, range.startOffset);

    if (triggerKey === 'Enter' && /^---+$/.test(before.trim())) {
      const delRange = document.createRange();
      delRange.setStart(range.startContainer, 0);
      delRange.setEnd(range.startContainer, range.startOffset);
      sel.removeAllRanges();
      sel.addRange(delRange);
      document.execCommand('insertHorizontalRule');
      emitChange();
      return true;
    }

    if (triggerKey !== ' ') return false;
    const shortcuts = [
      { re: /^###$/, cmd: () => document.execCommand('formatBlock', false, 'H3') },
      { re: /^##$/, cmd: () => document.execCommand('formatBlock', false, 'H2') },
      { re: /^#$/, cmd: () => document.execCommand('formatBlock', false, 'H1') },
      { re: /^[-*]$/, cmd: () => document.execCommand('insertUnorderedList') },
      { re: /^\d+\.$/, cmd: () => document.execCommand('insertOrderedList') },
      { re: /^>$/, cmd: () => document.execCommand('formatBlock', false, 'BLOCKQUOTE') },
    ];
    for (const s of shortcuts) {
      if (s.re.test(before)) {
        const delRange = document.createRange();
        delRange.setStart(range.startContainer, 0);
        delRange.setEnd(range.startContainer, range.startOffset);
        sel.removeAllRanges();
        sel.addRange(delRange);
        document.execCommand('delete');
        s.cmd();
        updateToolbarActiveState();
        emitChange();
        return true;
      }
    }
    return false;
  };

  // Focus-scoped selectionchange listener (0% CPU when unfocused)
  const onSelectionChange = () => {
    saveSelection();
    updateToolbarActiveState();
  };
  let selectionBound = false;

  const onFocusIn = () => {
    if (!selectionBound) {
      document.addEventListener('selectionchange', onSelectionChange);
      selectionBound = true;
    }
    updateToolbarActiveState();
  };

  const onFocusOut = (ev) => {
    if (root.contains(ev.relatedTarget)) return;
    if (selectionBound) {
      document.removeEventListener('selectionchange', onSelectionChange);
      selectionBound = false;
    }
    if (typeof onBlur === 'function') onBlur(getHtml(), getStats());
  };

  root.addEventListener('focusin', onFocusIn);
  root.addEventListener('focusout', onFocusOut);

  editorEl.addEventListener('input', () => {
    emitChange();
  });

  editorEl.addEventListener('keydown', (ev) => {
    if (ev.ctrlKey && !ev.altKey && !ev.metaKey) {
      if (ev.code === 'KeyB') {
        ev.preventDefault();
        execCmd('bold');
        return;
      }
      if (ev.code === 'KeyI') {
        ev.preventDefault();
        execCmd('italic');
        return;
      }
      if (ev.code === 'KeyU') {
        ev.preventDefault();
        execCmd('underline');
        return;
      }
      if (ev.code === 'KeyK') {
        ev.preventDefault();
        openLinkPopover(null);
        return;
      }
    }
    if ((ev.key === ' ' || ev.key === 'Enter') && tryBlockMarkdownShortcut(ev.key)) {
      ev.preventDefault();
    }
  });

  editorEl.addEventListener('paste', async (ev) => {
    const dt = ev.clipboardData;
    if (!dt) return;

    const imgItem = Array.from(dt.items || []).find((it) => it.type?.startsWith('image/'));
    if (imgItem) {
      ev.preventDefault();
      const file = imgItem.getAsFile();
      if (file) await insertImageFromBlob(file);
      return;
    }

    const plain = dt.getData('text/plain') || '';
    const pastedUrl = detectPastedUrl(plain);
    if (pastedUrl) {
      ev.preventDefault();
      const url = pastedUrl;
      const selText = window.getSelection()?.toString() || '';
      saveSelection();
      editingAnchor = null;
      insertLink(url, selText || url);
      return;
    }

    const html = dt.getData('text/html');
    if (html) {
      ev.preventDefault();
      const clean = sanitizeRichHtml(html);
      if (clean) {
        document.execCommand('insertHTML', false, clean);
        hydrateImages();
        emitChange();
      }
    }
  });

  editorEl.addEventListener('dragover', (ev) => {
    if (Array.from(ev.dataTransfer?.types || []).includes('Files')) {
      ev.preventDefault();
      surfaceWrap.classList.add('is-drop-active');
    }
  });
  editorEl.addEventListener('dragleave', () => {
    surfaceWrap.classList.remove('is-drop-active');
  });
  editorEl.addEventListener('drop', async (ev) => {
    surfaceWrap.classList.remove('is-drop-active');
    const files = Array.from(ev.dataTransfer?.files || []).filter((f) => f.type?.startsWith('image/'));
    if (files.length === 0) return;
    ev.preventDefault();
    for (const file of files) {
      await insertImageFromBlob(file);
    }
  });

  editorEl.addEventListener('click', (ev) => {
    const delBtn = ev.target.closest('.re-img-del');
    if (delBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      const fig = delBtn.closest('.re-img-figure');
      const id = fig?.getAttribute('data-slate-img') || '';
      fig?.remove();
      emitChange();
      if (id && typeof onRequestDeleteMedia === 'function') onRequestDeleteMedia(id);
      return;
    }
    const img = ev.target.closest('.re-img-figure img');
    if (img && img.src) {
      ev.preventDefault();
      ev.stopPropagation();
      openImageLightbox(img.src, img.alt || '');
      return;
    }
    const anchor = ev.target.closest('a');
    if (anchor && editorEl.contains(anchor)) {
      const href = anchor.getAttribute('href') || '';
      if (SAFE_HREF_RE.test(href)) {
        ev.preventDefault();
        ev.stopPropagation();
        if (typeof onOpenExternalUrl === 'function') onOpenExternalUrl(href);
        else invokeTauri('open_local_path', { path: href }).catch(() => {});
      }
    }
  });

  const showLinkBubble = (anchor) => {
    hoveredAnchor = anchor;
    const href = anchor.getAttribute('href') || '';
    bubbleUrl.textContent = href.replace(/^https?:\/\//i, '');
    bubbleUrl.title = href;
    const wrapRect = surfaceWrap.getBoundingClientRect();
    const aRect = anchor.getBoundingClientRect();
    const top = Math.max(4, Math.min(wrapRect.height - 32, aRect.bottom - wrapRect.top + 4));
    const left = Math.max(4, Math.min(wrapRect.width - 140, aRect.left - wrapRect.left));
    linkBubble.style.top = `${Math.round(top)}px`;
    linkBubble.style.left = `${Math.round(left)}px`;
    linkBubble.hidden = false;
  };

  editorEl.addEventListener('mouseover', (ev) => {
    const a = ev.target.closest('a');
    if (a && editorEl.contains(a)) showLinkBubble(a);
  });
  surfaceWrap.addEventListener('mouseleave', () => {
    linkBubble.hidden = true;
    hoveredAnchor = null;
  });
  bubbleEditBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (hoveredAnchor) openLinkPopover(hoveredAnchor);
    linkBubble.hidden = true;
  });
  bubbleDelBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (hoveredAnchor && editorEl.contains(hoveredAnchor)) {
      const text = document.createTextNode(hoveredAnchor.textContent || '');
      hoveredAnchor.replaceWith(text);
      hoveredAnchor = null;
      emitChange();
    }
    linkBubble.hidden = true;
  });

  const submitLinkPopover = () => {
    if (insertLink(linkUrlInput.value, linkTextInput.value)) {
      linkPopover.hidden = true;
    }
  };
  linkApplyBtn.addEventListener('click', submitLinkPopover);
  linkCancelBtn.addEventListener('click', () => {
    linkPopover.hidden = true;
    editingAnchor = null;
  });
  [linkUrlInput, linkTextInput].forEach((inp) => {
    inp.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        submitLinkPopover();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        linkPopover.hidden = true;
        editingAnchor = null;
      }
    });
  });

  root.append(toolbar, colorPopover, linkPopover, surfaceWrap, statusEl);
  container.replaceChildren(root);
  syncLocalizedLabels();
  setHtml(initialHtml);

  return {
    getHtml,
    setHtml,
    appendPlainText,
    getPlainText,
    getStats,
    focus: () => editorEl.focus(),
    destroy: () => {
      destroyed = true;
      if (statusTimer !== null) clearTimeout(statusTimer);
      if (selectionBound) {
        document.removeEventListener('selectionchange', onSelectionChange);
        selectionBound = false;
      }
      root.remove();
    },
    insertLink,
    insertImageFromBlob,
    setPlaceholder: (text) => editorEl.setAttribute('data-placeholder', String(text || '')),
    setToolbarVisible: (visible) => {
      toolbarVisible = Boolean(visible);
      toolbar.hidden = !toolbarVisible;
      if (!toolbarVisible) {
        colorPopover.hidden = true;
        linkPopover.hidden = true;
      }
    },
    isToolbarVisible: () => toolbarVisible,
    refreshLanguage: () => {
      syncLocalizedLabels();
      editorEl.setAttribute('data-placeholder', t('editor.placeholder'));
    },
  };
}
