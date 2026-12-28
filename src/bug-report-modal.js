import { t } from './i18n.js';
import { createChromeIconSvg } from './ui-icons.js';
import { logDiagnosticError } from './diagnostics-logger.js';

const CATEGORIES = [
  { id: 'mic_audio', labelKey: 'bugReport.catMicAudio' },
  { id: 'games', labelKey: 'bugReport.catGames' },
  { id: 'ui', labelKey: 'bugReport.catUi' },
  { id: 'crash', labelKey: 'bugReport.catCrash' },
  { id: 'other', labelKey: 'bugReport.catOther' },
];

const MIN_DESC_CHARS = 15;
const MAX_DESC_CHARS = 2000;
const MIN_UNIQUE_CHARS = 5;
const MAX_CONSECUTIVE_REPEAT = 10;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function validateDescriptionClient(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { ok: false, reason: 'empty' };
  if (trimmed.length > MAX_DESC_CHARS) return { ok: false, reason: 'too_long' };

  const compact = trimmed.replace(/\s+/g, '');
  if (compact.length < MIN_DESC_CHARS) return { ok: false, reason: 'too_short' };

  const uniq = new Set([...compact.toLowerCase()]);
  if (uniq.size < MIN_UNIQUE_CHARS) return { ok: false, reason: 'too_simple' };

  let prev = '';
  let run = 0;
  for (const ch of trimmed.toLowerCase()) {
    if (ch === prev) {
      run += 1;
      if (run >= MAX_CONSECUTIVE_REPEAT) return { ok: false, reason: 'repeated' };
    } else {
      prev = ch;
      run = 1;
    }
  }
  return { ok: true, reason: null };
}

function formatWaitDuration(totalSecs) {
  const s = Math.max(0, Math.round(Number(totalSecs) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return t('bugReport.waitHoursMins', { h, m });
  if (m > 0) return t('bugReport.waitMinsSecs', { m, s: sec });
  return t('bugReport.waitSecs', { s: sec });
}

function resolveErrorMessage(code, retryAfterSecs) {
  switch (code) {
    case 'rate_limited':
      return retryAfterSecs > 0
        ? t('bugReport.errRateLimitedWait', { wait: formatWaitDuration(retryAfterSecs) })
        : t('bugReport.errRateLimited');
    case 'duplicate_report':
      return t('bugReport.errDuplicate');
    case 'reports_paused':
      return t('bugReport.errPaused');
    case 'invalid_description':
      return t('bugReport.errInvalidDesc');
    case 'invalid_category':
      return t('bugReport.errInvalidCat');
    case 'stale_timestamp':
      return t('bugReport.errStaleTimestamp');
    case 'network_error':
      return t('bugReport.errNetwork');
    default:
      return t('bugReport.errUpstream');
  }
}

export function openBugReportModal({ openSlateModal, invoke, getFrontendMeta }) {
  if (typeof openSlateModal !== 'function' || typeof invoke !== 'function') return;

  openSlateModal({
    title: t('bugReport.modalTitle'),
    maxWidth: '580px',
    cardClass: 'slate-bug-report-modal',
    render: (body, closeModal, ctx) => {
      let selectedCategory = 'mic_audio';
      let isSubmitting = false;
      let statusState = null;
      let previewOpen = false;
      let previewLoaded = false;
      let previewText = '';
      let copyDone = false;
      let copyTimer = null;

      const form = el('div', 'slate-bug-form');

      // Categories row
      const catLabel = el('div', 'slate-bug-label', t('bugReport.categoryLabel'));
      const catRow = el('div', 'slate-bug-cats');
      const catBtns = new Map();
      const syncCatActive = () => {
        for (const [id, btn] of catBtns.entries()) {
          const active = id === selectedCategory;
          btn.classList.toggle('is-active', active);
          btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        }
      };
      for (const c of CATEGORIES) {
        const btn = el('button', 'slate-bug-cat-btn', t(c.labelKey));
        btn.type = 'button';
        btn.addEventListener('click', () => {
          if (isSubmitting) return;
          selectedCategory = c.id;
          syncCatActive();
        });
        catBtns.set(c.id, btn);
        catRow.appendChild(btn);
      }
      syncCatActive();

      // Description textarea
      const descLabel = el('div', 'slate-bug-label', t('bugReport.descLabel'));
      const textarea = document.createElement('textarea');
      textarea.className = 'slate-bug-textarea';
      textarea.maxLength = MAX_DESC_CHARS;
      textarea.rows = 5;
      textarea.placeholder = t('bugReport.descPlaceholder');

      const metaRow = el('div', 'slate-bug-meta-row');
      const hintEl = el('span', 'slate-bug-hint');
      const counterEl = el('span', 'slate-bug-counter', `0 / ${MAX_DESC_CHARS}`);
      metaRow.append(hintEl, counterEl);

      // Privacy & diagnostic preview
      const privacyBox = el('div', 'slate-bug-privacy-box');
      const checkRow = el('label', 'slate-bug-check-row');
      const diagCheckbox = document.createElement('input');
      diagCheckbox.type = 'checkbox';
      diagCheckbox.checked = true;
      const checkTitle = el('span', 'slate-bug-check-title', t('bugReport.attachDiagLabel'));
      checkRow.append(diagCheckbox, checkTitle);

      const privacyNote = el('div', 'slate-bug-privacy-note', t('bugReport.privacyNote'));

      const previewToggle = el('button', 'slate-storage-toggle slate-bug-preview-toggle');
      previewToggle.type = 'button';
      previewToggle.append(
        createChromeIconSvg('chevron-right', 12),
        el('span', '', t('bugReport.previewToggle')),
      );
      const previewBox = el('pre', 'slate-bug-preview-box');
      previewBox.hidden = true;

      privacyBox.append(checkRow, privacyNote, previewToggle, previewBox);

      // Error / limit banner + manual fallback action
      const bannerEl = el('div', 'slate-bug-banner');
      bannerEl.hidden = true;
      const bannerText = el('div', 'slate-bug-banner-text');
      const bannerActions = el('div', 'slate-bug-banner-actions');
      const manualCopyBtn = el('button', 'slate-btn slate-btn-sm', t('bugReport.copyLogFallback'));
      manualCopyBtn.type = 'button';
      const manualSaveBtn = el('button', 'slate-btn slate-btn-sm', t('bugReport.saveLogFallback'));
      manualSaveBtn.type = 'button';
      bannerActions.append(manualCopyBtn, manualSaveBtn);
      bannerEl.append(bannerText, bannerActions);

      // Footer
      const footer = el('div', 'slate-bug-footer');
      const remainEl = el('span', 'slate-bug-remain');
      const footerBtns = el('div', 'slate-bug-footer-btns');
      const cancelBtn = el('button', 'slate-btn slate-btn-sm', t('common.cancel'));
      cancelBtn.type = 'button';
      const submitBtn = el('button', 'slate-btn slate-btn-sm slate-btn-primary', t('bugReport.submitBtn'));
      submitBtn.type = 'button';
      footerBtns.append(cancelBtn, submitBtn);
      footer.append(remainEl, footerBtns);

      form.append(
        catLabel,
        catRow,
        descLabel,
        textarea,
        metaRow,
        privacyBox,
        bannerEl,
        footer,
      );
      body.appendChild(form);

      const getMetaSafe = () => {
        if (typeof getFrontendMeta !== 'function') return null;
        try {
          const meta = getFrontendMeta();
          return meta && typeof meta === 'object' ? meta : null;
        } catch (err) {
          console.error('[Slate BugReport] getFrontendMeta failed:', err);
          logDiagnosticError('bug-report-meta', err);
          return null;
        }
      };

      const showBanner = (msg, kind = 'err', showManual = false) => {
        bannerEl.hidden = false;
        bannerEl.classList.toggle('is-err', kind === 'err');
        bannerEl.classList.toggle('is-warn', kind === 'warn');
        bannerText.textContent = msg;
        bannerActions.hidden = !showManual;
      };

      const hideBanner = () => {
        bannerEl.hidden = true;
      };

      const syncValidationAndSubmitState = () => {
        const len = textarea.value.length;
        counterEl.textContent = `${len} / ${MAX_DESC_CHARS}`;
        const v = validateDescriptionClient(textarea.value);
        if (v.reason === 'empty') {
          hintEl.textContent = t('bugReport.hintMinChars');
          hintEl.classList.remove('is-warn');
        } else if (v.reason === 'too_short') {
          hintEl.textContent = t('bugReport.hintTooShort');
          hintEl.classList.add('is-warn');
        } else if (v.reason === 'too_simple' || v.reason === 'repeated') {
          hintEl.textContent = t('bugReport.hintLowDiversity');
          hintEl.classList.add('is-warn');
        } else if (v.reason === 'too_long') {
          hintEl.textContent = t('bugReport.hintTooLong');
          hintEl.classList.add('is-warn');
        } else {
          hintEl.textContent = t('bugReport.hintReady');
          hintEl.classList.remove('is-warn');
        }

        const blockedByLimit = Boolean(statusState && statusState.canSend === false);
        submitBtn.disabled = isSubmitting || blockedByLimit || !v.ok;
        submitBtn.textContent = isSubmitting
          ? t('bugReport.sendingBtn')
          : t('bugReport.submitBtn');
      };

      const applyStatus = (st) => {
        statusState = st && typeof st === 'object' ? st : null;
        if (statusState) {
          remainEl.textContent = t('bugReport.remainingToday', {
            count: Number(statusState.remainingToday) || 0,
          });
          if (!statusState.canSend) {
            const wait = formatWaitDuration(statusState.cooldownRemainingSecs);
            const msg =
              statusState.limitReason === 'daily_limit'
                ? t('bugReport.limitDaily', { wait })
                : t('bugReport.limitCooldown', { wait });
            showBanner(msg, 'warn', true);
          } else if (bannerEl.classList.contains('is-warn')) {
            hideBanner();
          }
        }
        syncValidationAndSubmitState();
      };

      const loadPreview = async () => {
        if (!diagCheckbox.checked) {
          previewBox.textContent = t('bugReport.previewDisabled');
          return;
        }
        previewBox.textContent = t('bugReport.previewLoading');
        try {
          const text = await invoke('get_bug_report_preview', { frontend: getMetaSafe() });
          previewText = String(text || '');
          previewLoaded = true;
          previewBox.textContent = previewText || t('bugReport.previewEmpty');
        } catch (err) {
          console.error('[Slate BugReport] preview failed:', err);
          logDiagnosticError('bug-report-preview', err);
          previewBox.textContent = t('bugReport.previewError');
        }
      };

      previewToggle.addEventListener('click', () => {
        previewOpen = !previewOpen;
        previewToggle.classList.toggle('is-open', previewOpen);
        previewBox.hidden = !previewOpen;
        if (previewOpen && (!previewLoaded || !diagCheckbox.checked)) {
          loadPreview();
        }
      });

      diagCheckbox.addEventListener('change', () => {
        if (previewOpen) {
          if (diagCheckbox.checked) loadPreview();
          else previewBox.textContent = t('bugReport.previewDisabled');
        }
      });

      textarea.addEventListener('input', () => {
        if (bannerEl.classList.contains('is-err')) hideBanner();
        syncValidationAndSubmitState();
      });

      manualCopyBtn.addEventListener('click', async () => {
        try {
          const text =
            previewText ||
            (await invoke('diagnostics_get_compact_report', { frontend: getMetaSafe() }));
          await navigator.clipboard.writeText(String(text || ''));
          copyDone = true;
          manualCopyBtn.textContent = t('common.copied');
          if (copyTimer) clearTimeout(copyTimer);
          copyTimer = setTimeout(() => {
            copyDone = false;
            manualCopyBtn.textContent = t('bugReport.copyLogFallback');
          }, 1600);
        } catch (err) {
          console.error('[Slate BugReport] manual copy failed:', err);
        }
      });

      manualSaveBtn.addEventListener('click', async () => {
        manualSaveBtn.disabled = true;
        try {
          await invoke('diagnostics_save_full_log', { frontend: getMetaSafe() });
        } catch (err) {
          console.error('[Slate BugReport] manual save failed:', err);
        } finally {
          manualSaveBtn.disabled = false;
        }
      });

      cancelBtn.addEventListener('click', () => {
        if (!isSubmitting) closeModal(false);
      });

      submitBtn.addEventListener('click', async () => {
        if (isSubmitting) return;
        const v = validateDescriptionClient(textarea.value);
        if (!v.ok) {
          showBanner(t('bugReport.errInvalidDesc'), 'err', false);
          syncValidationAndSubmitState();
          return;
        }

        isSubmitting = true;
        hideBanner();
        syncValidationAndSubmitState();
        try {
          const res = await invoke('submit_bug_report', {
            category: selectedCategory,
            description: textarea.value.trim(),
            includeDiagnostic: Boolean(diagCheckbox.checked),
            frontend: getMetaSafe(),
          });
          if (res?.status) {
            applyStatus(res.status);
          }
          if (res?.ok) {
            textarea.value = '';
            closeModal(false);
            return;
          }
          const code = res?.errorCode || 'upstream_failed';
          showBanner(resolveErrorMessage(code, Number(res?.retryAfterSecs) || 0), 'err', true);
        } catch (err) {
          console.error('[Slate BugReport] submit invoke failed:', err);
          logDiagnosticError('bug-report-submit', err);
          showBanner(t('bugReport.errUpstream'), 'err', true);
        } finally {
          isSubmitting = false;
          syncValidationAndSubmitState();
        }
      });

      ctx?.setEscGuard?.(() => isSubmitting);
      ctx?.setOnClose?.(() => {
        if (copyTimer) clearTimeout(copyTimer);
        if (copyDone) copyDone = false;
      });

      syncValidationAndSubmitState();
      invoke('get_bug_report_status')
        .then((st) => applyStatus(st))
        .catch(() => {});
      setTimeout(() => textarea.focus(), 40);
    },
  });
}
