import { createRichEditor } from './rich-editor.js';
import { t, onLanguageChange } from './i18n.js';

const SAVE_DEBOUNCE_MS = 250;
const ANIM_MS = 230;

let dom = null;
let current = null; // { ctx, editor, saveTimer, dirty }
let closeTimer = null;
let unsubLang = null;

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function closeSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  for (const d of ['M18 6 6 18', 'm6 6 12 12']) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

export function isChecklistDrawerOpen() {
  return Boolean(dom);
}

export function isChecklistDrawerOpenFor(widgetId, itemId) {
  return Boolean(current && current.ctx.widgetId === widgetId && current.ctx.itemId === itemId);
}

export function isChecklistDrawerOpenForWidget(widgetId) {
  return Boolean(current && current.ctx.widgetId === widgetId);
}

function setStatus(key) {
  if (dom) dom.statusEl.textContent = key ? t(key) : '';
}

function flush() {
  if (!current) return;
  if (current.saveTimer !== null) {
    clearTimeout(current.saveTimer);
    current.saveTimer = null;
  }
  if (current.dirty) {
    current.dirty = false;
    current.ctx.persist?.();
    setStatus('checklist.drawer.saved');
  }
}

function markDirty() {
  if (!current) return;
  current.dirty = true;
  setStatus('checklist.drawer.saving');
  if (current.saveTimer !== null) clearTimeout(current.saveTimer);
  current.saveTimer = setTimeout(() => {
    if (current) current.saveTimer = null;
    flush();
  }, SAVE_DEBOUNCE_MS);
}

function commitCurrent() {
  if (!current) return;
  if (current.editor) {
    current.ctx.onNoteChange?.(current.editor.getHtml());
    current.dirty = true;
  }
  flush();
}

function detachCurrent() {
  if (!current) return;
  const { ctx, editor } = current;
  current = null;
  editor?.destroy();
  ctx.setActive?.(false);
}

function refreshTexts() {
  if (!dom) return;
  dom.titleInput.placeholder = t('checklist.drawer.titlePlaceholder');
  dom.closeBtn.title = t('common.close');
  dom.closeBtn.setAttribute('aria-label', t('common.close'));
  dom.checkbox.setAttribute('aria-label', t('checklist.drawer.doneAria'));
  dom.hintEl.textContent = t('checklist.drawer.hint');
  current?.editor?.setPlaceholder(t('checklist.drawer.placeholder'));
  current?.editor?.refreshLanguage();
  current?.editor?.setPlaceholder(t('checklist.drawer.placeholder'));
}

function onKeyDown(ev) {
  if (ev.defaultPrevented || ev.key !== 'Escape' || !dom) return;
  if (document.querySelector('.slate-rich-lightbox')) return;
  const popover = dom.body.querySelector('.re-popover:not([hidden])');
  if (popover) {
    ev.preventDefault();
    ev.stopPropagation();
    popover.hidden = true;
    return;
  }
  ev.preventDefault();
  ev.stopPropagation();
  closeChecklistItemDrawer();
}

function buildDom() {
  const backdrop = el('div', 'checklist-drawer-backdrop');
  const panel = el('aside', 'checklist-drawer');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');

  const head = el('div', 'checklist-drawer-head');
  const checkbox = el('input', 'checklist-drawer-check');
  checkbox.type = 'checkbox';
  const titleInput = el('input', 'checklist-drawer-title');
  titleInput.type = 'text';
  titleInput.maxLength = 240;
  const closeBtn = el('button', 'checklist-drawer-close');
  closeBtn.type = 'button';
  closeBtn.appendChild(closeSvg());
  head.append(checkbox, titleInput, closeBtn);

  const body = el('div', 'checklist-drawer-body');
  const foot = el('div', 'checklist-drawer-foot');
  const statusEl = el('span', 'checklist-drawer-status');
  const hintEl = el('span', 'checklist-drawer-hint');
  foot.append(statusEl, hintEl);

  panel.append(head, body, foot);
  document.body.append(backdrop, panel);

  let backdropPointerDown = false;
  backdrop.addEventListener('pointerdown', (ev) => {
    backdropPointerDown = ev.target === backdrop;
  });
  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop && backdropPointerDown) closeChecklistItemDrawer();
    backdropPointerDown = false;
  });
  closeBtn.addEventListener('click', () => closeChecklistItemDrawer());
  checkbox.addEventListener('change', () => {
    current?.ctx.onDone?.(checkbox.checked);
    markDirty();
  });
  titleInput.addEventListener('input', () => {
    const text = titleInput.value.trim();
    if (text && current) {
      current.ctx.onTitle?.(text);
      markDirty();
    }
  });
  titleInput.addEventListener('blur', () => {
    if (current && !titleInput.value.trim()) titleInput.value = current.ctx.item.text;
    flush();
  });
  titleInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      current?.editor?.focus();
    }
  });

  dom = { backdrop, panel, head, checkbox, titleInput, closeBtn, body, statusEl, hintEl };
  window.addEventListener('keydown', onKeyDown, true);
  unsubLang = onLanguageChange(refreshTexts);
  requestAnimationFrame(() => {
    backdrop.classList.add('is-open');
    panel.classList.add('is-open');
  });
}

function mountItem(ctx) {
  const entry = { ctx, editor: null, saveTimer: null, dirty: false };
  current = entry;
  ctx.setActive?.(true);
  dom.checkbox.checked = Boolean(ctx.item.done);
  dom.titleInput.value = ctx.item.text;
  dom.statusEl.textContent = '';
  entry.editor = createRichEditor(dom.body, {
    initialHtml: ctx.item.noteHtml || '',
    placeholder: t('checklist.drawer.placeholder'),
    toolbarVisible: true,
    onChange: (html) => {
      ctx.onNoteChange?.(html);
      markDirty();
    },
    onBlur: (html) => {
      ctx.onNoteChange?.(html);
      entry.dirty = true;
      flush();
    },
    onRequestDeleteMedia: (id) => {
      flush();
      ctx.onRequestDeleteMedia?.(id);
    },
  });
  refreshTexts();
}

function finalizeClose() {
  if (closeTimer !== null) {
    clearTimeout(closeTimer);
    closeTimer = null;
  }
  if (!dom) return;
  window.removeEventListener('keydown', onKeyDown, true);
  unsubLang?.();
  unsubLang = null;
  dom.backdrop.remove();
  dom.panel.remove();
  dom = null;
}

export function openChecklistItemDrawer(ctx) {
  if (!ctx?.item) return;
  if (current && isChecklistDrawerOpenFor(ctx.widgetId, ctx.itemId)) {
    current.editor?.focus();
    return;
  }
  if (dom && !dom.panel.classList.contains('is-open')) finalizeClose();
  commitCurrent();
  const prevCtx = current?.ctx;
  detachCurrent();
  void prevCtx;
  if (!dom) buildDom();
  mountItem(ctx);
}

export function closeChecklistItemDrawer({ immediate = false } = {}) {
  if (!dom) return;
  commitCurrent();
  const ctx = current?.ctx;
  detachCurrent();
  ctx?.onClosed?.();
  if (immediate || reducedMotion()) {
    finalizeClose();
    return;
  }
  dom.backdrop.classList.remove('is-open');
  dom.panel.classList.remove('is-open');
  closeTimer = setTimeout(finalizeClose, ANIM_MS);
}

window.addEventListener('slate:sleep-changed', (e) => {
  if (e.detail?.sleeping) closeChecklistItemDrawer({ immediate: true });
});
