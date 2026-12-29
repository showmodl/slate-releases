const boundElements = new WeakMap();

const INTERACTIVE_SKIP_SELECTOR =
  'input, textarea, select, [contenteditable], [draggable="true"], [data-tauri-drag-region]';

function hasHorizontalOverflow(el) {
  return Boolean(el && el.scrollWidth > el.clientWidth + 1);
}

function normalizeWheelDelta(event, el) {
  const mode = event.deltaMode || 0;
  let scale = 1;
  if (mode === 1) {
    scale = 18;
  } else if (mode === 2) {
    scale = Math.max(120, (el.clientWidth || 300) * 0.85);
  }
  const dx = (Number(event.deltaX) || 0) * scale;
  const dy = (Number(event.deltaY) || 0) * scale;
  return Math.abs(dx) >= Math.abs(dy) ? dx : dy;
}

/**
 * Attach smooth rAF wheel scrolling and 5px-deadzone mouse grab-and-pan
 * scrolling to a horizontal scroll container.
 * Safe to call multiple times on the same element.
 */
export function attachHorizontalScroll(el, options = {}) {
  if (!el || typeof el.addEventListener !== 'function') return () => {};
  const existing = boundElements.get(el);
  if (existing) return existing;

  const ease = Math.max(0.08, Math.min(0.6, Number(options.ease) || 0.25));
  const deadzone = Math.max(1, Number(options.deadzone) || 5);
  const skipSelector = options.skipSelector || INTERACTIVE_SKIP_SELECTOR;

  let rafId = null;
  let targetScroll = 0;

  let tracking = false;
  let dragging = false;
  let activePointerId = null;
  let startX = 0;
  let startScrollLeft = 0;
  let savedScrollBehavior = '';
  let clickSuppressTimer = null;

  const cancelWheelAnim = () => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
  };

  const stepWheelAnim = () => {
    if (!hasHorizontalOverflow(el)) {
      cancelWheelAnim();
      return;
    }
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    if (targetScroll < 0) targetScroll = 0;
    else if (targetScroll > maxScroll) targetScroll = maxScroll;

    const current = el.scrollLeft;
    const diff = targetScroll - current;
    if (Math.abs(diff) < 0.5) {
      el.scrollLeft = targetScroll;
      rafId = null;
      return;
    }
    el.scrollLeft = current + diff * ease;
    rafId = requestAnimationFrame(stepWheelAnim);
  };

  const onWheel = (e) => {
    if (e.ctrlKey || e.metaKey) return;
    if (!hasHorizontalOverflow(el)) return;
    const delta = normalizeWheelDelta(e, el);
    if (!delta) return;

    e.preventDefault();
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    const base = rafId !== null ? targetScroll : el.scrollLeft;
    targetScroll = Math.max(0, Math.min(maxScroll, base + delta));

    if (rafId === null && typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(stepWheelAnim);
    } else if (typeof requestAnimationFrame !== 'function') {
      el.scrollLeft = targetScroll;
    }
  };

  const suppressNextClick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (clickSuppressTimer !== null) {
      clearTimeout(clickSuppressTimer);
      clickSuppressTimer = null;
    }
  };

  const scheduleClickSuppression = () => {
    if (typeof window === 'undefined') return;
    if (clickSuppressTimer !== null) {
      clearTimeout(clickSuppressTimer);
      window.removeEventListener('click', suppressNextClick, { capture: true });
    }
    window.addEventListener('click', suppressNextClick, { capture: true, once: true });
    clickSuppressTimer = setTimeout(() => {
      clickSuppressTimer = null;
      window.removeEventListener('click', suppressNextClick, { capture: true });
    }, 0);
  };

  const endPointer = (e) => {
    if (!tracking || (activePointerId !== null && e.pointerId !== activePointerId)) return;
    const wasDragging = dragging;
    tracking = false;
    dragging = false;
    if (wasDragging) {
      el.classList?.remove('is-hscroll-dragging');
      if (el.style) el.style.scrollBehavior = savedScrollBehavior;
      if (activePointerId !== null && typeof el.releasePointerCapture === 'function') {
        try {
          if (!el.hasPointerCapture || el.hasPointerCapture(activePointerId)) {
            el.releasePointerCapture(activePointerId);
          }
        } catch {
          // ignore release errors
        }
      }
      scheduleClickSuppression();
    }
    activePointerId = null;
  };

  const onPointerDown = (e) => {
    if (e.button !== 0 || e.pointerType !== 'mouse') return;
    if (el.dataset?.hscrollPaused === '1') return;
    if (!hasHorizontalOverflow(el)) return;
    if (e.target && typeof e.target.closest === 'function' && e.target.closest(skipSelector)) {
      return;
    }
    tracking = true;
    dragging = false;
    activePointerId = e.pointerId;
    startX = e.clientX;
    startScrollLeft = el.scrollLeft;
  };

  const onPointerMove = (e) => {
    if (!tracking || e.pointerId !== activePointerId) return;
    const dx = e.clientX - startX;
    if (!dragging) {
      if (Math.abs(dx) < deadzone) return;
      dragging = true;
      cancelWheelAnim();
      savedScrollBehavior = el.style ? el.style.scrollBehavior : '';
      if (el.style) el.style.scrollBehavior = 'auto';
      el.classList?.add('is-hscroll-dragging');
      if (typeof el.setPointerCapture === 'function') {
        try {
          el.setPointerCapture(e.pointerId);
        } catch {
          // ignore capture errors
        }
      }
    }
    e.preventDefault();
    el.scrollLeft = startScrollLeft - dx;
  };

  el.addEventListener('wheel', onWheel, { passive: false });
  el.addEventListener('pointerdown', onPointerDown);
  el.addEventListener('pointermove', onPointerMove);
  el.addEventListener('pointerup', endPointer);
  el.addEventListener('pointercancel', endPointer);
  if (el.dataset) el.dataset.hscrollBound = '1';

  const detach = () => {
    cancelWheelAnim();
    if (clickSuppressTimer !== null) {
      clearTimeout(clickSuppressTimer);
      clickSuppressTimer = null;
      if (typeof window !== 'undefined') {
        window.removeEventListener('click', suppressNextClick, { capture: true });
      }
    }
    el.removeEventListener('wheel', onWheel);
    el.removeEventListener('pointerdown', onPointerDown);
    el.removeEventListener('pointermove', onPointerMove);
    el.removeEventListener('pointerup', endPointer);
    el.removeEventListener('pointercancel', endPointer);
    if (dragging) {
      el.classList?.remove('is-hscroll-dragging');
      if (el.style) el.style.scrollBehavior = savedScrollBehavior;
    }
    if (el.dataset) delete el.dataset.hscrollBound;
    boundElements.delete(el);
  };

  boundElements.set(el, detach);
  return detach;
}

export function initHorizontalScrollers(root = document, selector = '[data-hscroll]', options = {}) {
  if (!root || typeof root.querySelectorAll !== 'function') return [];
  const detachFns = [];
  root.querySelectorAll(selector).forEach((el) => {
    detachFns.push(attachHorizontalScroll(el, options));
  });
  return detachFns;
}
