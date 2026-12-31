import { t, onLanguageChange } from './i18n.js';
import { createWidgetIconSvg, createChromeIconSvg } from './ui-icons.js';

// Ordered newest -> oldest. Add future releases at index 0.
export const RELEASE_HISTORY = [
  {
    version: '3.0.0',
    slides: [
      { id: 'v300-windows', keyPrefix: 'changelog.v300_s1' },
      { id: 'v300-pocket', keyPrefix: 'changelog.v300_s2' },
      { id: 'v300-scenes', keyPrefix: 'changelog.v300_s3' },
      { id: 'v300-streamline', keyPrefix: 'changelog.v300_s4' },
    ],
  },
  {
    version: '2.9.0',
    slides: [
      { id: 'v290-sleep', keyPrefix: 'changelog.v290_s1' },
      { id: 'v290-assets', keyPrefix: 'changelog.v290_s2' },
      { id: 'v290-alarms', keyPrefix: 'changelog.v290_s3' },
      { id: 'v290-winevent', keyPrefix: 'changelog.v290_s4' },
      { id: 'v290-profiler', keyPrefix: 'changelog.v290_s5' },
    ],
  },
  {
    version: '2.8.0',
    slides: [
      { id: 'v280-spaces', keyPrefix: 'changelog.v280_s1' },
      { id: 'v280-apps', keyPrefix: 'changelog.v280_s2' },
      { id: 'v280-local-games', keyPrefix: 'changelog.v280_s3' },
      { id: 'v280-island-smart', keyPrefix: 'changelog.v280_s4' },
      { id: 'v280-polish', keyPrefix: 'changelog.v280_s5' },
    ],
  },
  {
    version: '2.7.1',
    slides: [
      { id: 'v271-diag2', keyPrefix: 'changelog.v271_s1' },
      { id: 'v271-bugreport', keyPrefix: 'changelog.v271_s2' },
      { id: 'v271-micsound', keyPrefix: 'changelog.v271_s3' },
    ],
  },
  {
    version: '2.7.0',
    slides: [
      { id: 'v270-search', keyPrefix: 'changelog.v270_s1' },
      { id: 'v270-bridge', keyPrefix: 'changelog.v270_s2' },
      { id: 'v270-pinned', keyPrefix: 'changelog.v270_s3' },
      { id: 'v270-palette-apps', keyPrefix: 'changelog.v270_s4' },
      { id: 'v270-epic-diag', keyPrefix: 'changelog.v270_s5' },
    ],
  },
  {
    version: '2.6.0',
    slides: [
      { id: 'v260-studio', keyPrefix: 'changelog.v260_s1' },
      { id: 'v260-canvas', keyPrefix: 'changelog.v260_s2' },
      { id: 'v260-smart', keyPrefix: 'changelog.v260_s3' },
    ],
  },
  {
    version: '2.5.1',
    slides: [
      { id: 'v251-settings', keyPrefix: 'changelog.v251_s1' },
      { id: 'v251-hotkeys', keyPrefix: 'changelog.v251_s2' },
    ],
  },
  {
    version: '2.5.0',
    slides: [
      { id: 'v250-webblock', keyPrefix: 'changelog.v250_s1' },
      { id: 'v250-sounds', keyPrefix: 'changelog.v250_s2' },
      { id: 'v250-wallpapers', keyPrefix: 'changelog.v250_s3' },
    ],
  },
  {
    version: '2.4.0',
    slides: [
      { id: 'v240-today', keyPrefix: 'changelog.v240_s1' },
      { id: 'v240-storage', keyPrefix: 'changelog.v240_s2' },
      { id: 'v240-perf', keyPrefix: 'changelog.v240_s3' },
      { id: 'v240-softpaper', keyPrefix: 'changelog.v240_s4' },
    ],
  },
  {
    version: '2.3.0',
    slides: [
      { id: 'v230-modules', keyPrefix: 'changelog.v230_s1' },
      { id: 'v230-schedule', keyPrefix: 'changelog.v230_s2' },
      { id: 'v230-habits', keyPrefix: 'changelog.v230_s3' },
      { id: 'v230-links', keyPrefix: 'changelog.v230_s4' },
    ],
  },
  {
    version: '2.2.0',
    slides: [
      { id: 'v220-design', keyPrefix: 'changelog.v220_s1' },
      { id: 'v220-studio', keyPrefix: 'changelog.v220_s2' },
      { id: 'v220-screen', keyPrefix: 'changelog.v220_s3' },
    ],
  },
  {
    version: '2.1.0',
    slides: [
      { id: 'v210-island', keyPrefix: 'changelog.v210_s1' },
      { id: 'v210-files', keyPrefix: 'changelog.v210_s2' },
      { id: 'v210-widgets', keyPrefix: 'changelog.v210_s3' },
      { id: 'v210-polish', keyPrefix: 'changelog.v210_s4' },
    ],
  },
  {
    version: '2.0.0',
    slides: [
      { id: 'v200-palette', keyPrefix: 'changelog.v200_s1' },
      { id: 'v200-calc', keyPrefix: 'changelog.v200_s2' },
      { id: 'v200-clipboard', keyPrefix: 'changelog.v200_s3' },
      { id: 'v200-ocr', keyPrefix: 'changelog.v200_s4' },
    ],
  },
  {
    version: '1.9.0',
    slides: [
      { id: 'v190-notepad', keyPrefix: 'changelog.v190_s1' },
      { id: 'v190-media', keyPrefix: 'changelog.v190_s2' },
      { id: 'v190-checklist', keyPrefix: 'changelog.v190_s3' },
    ],
  },
  {
    version: '1.8.0',
    slides: [
      { id: 'v180-power', keyPrefix: 'changelog.v180_s1' },
      { id: 'v180-quickpanel', keyPrefix: 'changelog.v180_s2' },
      { id: 'v180-mic', keyPrefix: 'changelog.v180_s3' },
      { id: 'v180-backup', keyPrefix: 'changelog.v180_s4' },
    ],
  },
  {
    version: '1.7.0',
    slides: [
      { id: 'window-layouts', keyPrefix: 'changelog.v170_s1' },
      { id: 'routines-2', keyPrefix: 'changelog.v170_s2' },
      { id: 'hotkeys-guard', keyPrefix: 'changelog.v170_s3' },
    ],
  },
  {
    version: '1.6.1',
    slides: [
      { id: 'island-notifs', keyPrefix: 'changelog.v161_s1' },
      { id: 'native-sound', keyPrefix: 'changelog.v161_s2' },
      { id: 'tours', keyPrefix: 'changelog.v161_s3' },
    ],
  },
  {
    version: '1.6.0',
    slides: [
      { id: 'v160-i18n', keyPrefix: 'changelog.v160_s1' },
      { id: 'v160-monitor', keyPrefix: 'changelog.v160_s2' },
      { id: 'v160-shelf', keyPrefix: 'changelog.v160_s3' },
    ],
  },
  {
    version: '1.5.0',
    slides: [
      { id: 'v150-island', keyPrefix: 'changelog.v150_s1' },
      { id: 'v150-audio', keyPrefix: 'changelog.v150_s2' },
      { id: 'v150-sleep', keyPrefix: 'changelog.v150_s3' },
    ],
  },
  {
    version: '1.4.0',
    slides: [
      { id: 'v140-ai', keyPrefix: 'changelog.v140_s1' },
      { id: 'v140-capture', keyPrefix: 'changelog.v140_s2' },
      { id: 'v140-canvas', keyPrefix: 'changelog.v140_s3' },
    ],
  },
];

export const CHANGELOG_TOURS = Object.fromEntries(
  RELEASE_HISTORY.map((entry) => [entry.version, entry.slides]),
);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function makeMiniIcon(kind) {
  const ns = 'http://www.w3.org/2000/svg';
  const wrap = el('span', 'tour-card-icon');
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '17');
  svg.setAttribute('height', '17');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const path = document.createElementNS(ns, 'path');
  if (kind === 'folder') {
    path.setAttribute('d', 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z');
  } else if (kind === 'layers') {
    path.setAttribute('d', 'm12 3 9 5-9 5-9-5 9-5Zm0 10 9 5-9 5-9-5 9-5Z');
  } else if (kind === 'sparkles') {
    path.setAttribute('d', 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z');
  } else {
    path.setAttribute('d', 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.73 21a2 2 0 0 1-3.46 0');
  }
  svg.appendChild(path);
  wrap.appendChild(svg);
  return wrap;
}

export function hasChangelogTour(version) {
  const clean = String(version || '').trim();
  return Boolean(clean && Object.prototype.hasOwnProperty.call(CHANGELOG_TOURS, clean));
}

export function getLatestChangelogVersion() {
  return RELEASE_HISTORY.length ? RELEASE_HISTORY[0].version : '';
}

function buildVisual(cardId) {
  const box = el('div', 'slate-tour-visual is-compact');
  if (cardId === 'v300-windows') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('layers'),
      el('span', 'tour-mini-chip', 'Alt + Space'),
      el('span', 'tour-mini-chip', 'Shift + Enter · 50/50'),
      el('span', 'tour-mini-chip', 'Focus Sweep'),
    );
    box.append(chips);
  } else if (cardId === 'v300-pocket') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('sparkles'),
      el('span', 'tour-mini-chip', 'Alt + Q'),
      el('span', 'tour-mini-chip', 'Smart Focus'),
      el('span', 'tour-mini-chip', 'Free Drag'),
    );
    box.append(chips);
  } else if (cardId === 'v300-scenes') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('layers'),
      el('span', 'tour-mini-chip', '1-Click Scene'),
      el('span', 'tour-mini-chip', 'Auto Sweep'),
      el('span', 'tour-mini-chip', 'Z-Order Focus'),
    );
    box.append(chips);
  } else if (cardId === 'v300-streamline') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('folder'),
      el('span', 'tour-mini-chip', 'Quick Modals'),
      el('span', 'tour-mini-chip', '2-Tier Drawer'),
      el('span', 'tour-mini-chip', '25s Guide'),
    );
    box.append(chips);
  } else if (cardId === 'v290-sleep') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('layers'),
      el('span', 'tour-mini-chip', 'Deep Sleep'),
      el('span', 'tour-mini-chip', 'Web Panels'),
      el('span', 'tour-mini-chip', '~0% CPU'),
    );
    box.append(chips);
  } else if (cardId === 'v290-assets') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('folder'),
      el('span', 'tour-mini-chip', 'asset://'),
      el('span', 'tour-mini-chip', 'Cover Cache'),
      el('span', 'tour-mini-chip', 'Lazy Index'),
    );
    box.append(chips);
  } else if (cardId === 'v290-alarms') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('bell'),
      el('span', 'tour-mini-chip', 'Rust Alarms'),
      el('span', 'tour-mini-chip', 'Silent Capture'),
      el('span', 'tour-mini-chip', 'Audio Push'),
    );
    box.append(chips);
  } else if (cardId === 'v290-winevent') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('sparkles'),
      el('span', 'tour-mini-chip', 'SetWinEventHook'),
      el('span', 'tour-mini-chip', '<10ms Chat'),
      el('span', 'tour-mini-chip', 'AUMID'),
    );
    box.append(chips);
  } else if (cardId === 'v290-profiler') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('layers'),
      el('span', 'tour-mini-chip', 'RAM Profiler'),
      el('span', 'tour-mini-chip', 'Lazy i18n'),
      el('span', 'tour-mini-chip', 'Island CSS'),
    );
    box.append(chips);
  } else if (cardId === 'v280-spaces') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('layers'),
      el('span', 'tour-mini-chip', 'Spaces[]'),
      el('span', 'tour-mini-chip', 'Drag Tabs'),
      el('span', 'tour-mini-chip', 'Ctrl+1..9'),
    );
    box.append(chips);
  } else if (cardId === 'v280-apps') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('folder'),
      el('span', 'tour-mini-chip', 'App Launcher'),
      el('span', 'tour-mini-chip', 'Start Menu'),
      el('span', 'tour-mini-chip', 'Drag & Drop'),
    );
    box.append(chips);
  } else if (cardId === 'v280-local-games') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('sparkles'),
      el('span', 'tour-mini-chip', 'Local Folders'),
      el('span', 'tour-mini-chip', 'Auto Covers'),
      el('span', 'tour-mini-chip', 'Ignore List'),
    );
    box.append(chips);
  } else if (cardId === 'v280-island-smart') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('bell'),
      el('span', 'tour-mini-chip', 'Batch Skip'),
      el('span', 'tour-mini-chip', 'Active Chat'),
      el('span', 'tour-mini-chip', 'Action Center Sync'),
    );
    box.append(chips);
  } else if (cardId === 'v280-polish') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('sparkles'),
      el('span', 'tour-mini-chip', '4 Shells'),
      el('span', 'tour-mini-chip', 'Island Sync'),
      el('span', 'tour-mini-chip', 'Slate Guide'),
    );
    box.append(chips);
  } else if (cardId === 'v271-diag2') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('layers'),
      el('span', 'tour-mini-chip', 'Flight Recorder'),
      el('span', 'tour-mini-chip', 'Audio Telemetry'),
      el('span', 'tour-mini-chip', 'Bug Marker'),
    );
    box.append(chips);
  } else if (cardId === 'v271-bugreport') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('sparkles'),
      el('span', 'tour-mini-chip', 'Report Modal'),
      el('span', 'tour-mini-chip', 'Masked Logs'),
      el('span', 'tour-mini-chip', 'Proof-of-Work'),
    );
    box.append(chips);
  } else if (cardId === 'v271-micsound') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('bell'),
      el('span', 'tour-mini-chip', 'Mic Mute'),
      el('span', 'tour-mini-chip', 'Per-Category'),
      el('span', 'tour-mini-chip', 'Silent Option'),
    );
    box.append(chips);
  } else if (cardId === 'v270-search') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('sparkles'),
      el('span', 'tour-mini-chip', 'Alt + Space'),
      el('span', 'tour-mini-chip', 'Notes · Links'),
      el('span', 'tour-mini-chip', 'Tasks · Habits'),
    );
    box.append(chips);
  } else if (cardId === 'v270-bridge') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('layers'),
      el('span', 'tour-mini-chip', 'Screen Pin'),
      el('span', 'tour-mini-chip', 'OCR -> Note'),
      el('span', 'tour-mini-chip', 'Shelf Send'),
    );
    box.append(chips);
  } else if (cardId === 'v270-pinned') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('layers'),
      el('span', 'tour-mini-chip', 'Always on Top'),
      el('span', 'tour-mini-chip', 'Opacity'),
      el('span', 'tour-mini-chip', 'Live Sync'),
    );
    box.append(chips);
  } else if (cardId === 'v270-palette-apps') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('folder'),
      el('span', 'tour-mini-chip', 'Drag .lnk / .exe'),
      el('span', 'tour-mini-chip', 'Tab / RMB'),
      el('span', 'tour-mini-chip', 'Shelf · Games'),
    );
    box.append(chips);
  } else if (cardId === 'v270-epic-diag') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('sparkles'),
      el('span', 'tour-mini-chip', 'Epic .item'),
      el('span', 'tour-mini-chip', 'LauncherInstalled'),
      el('span', 'tour-mini-chip', 'Diagnostics'),
    );
    box.append(chips);
  } else if (cardId === 'v260-studio') {
    const icons = el('div', 'tour-mini-chips');
    const wrap = el('span', 'tour-card-icon');
    wrap.appendChild(createChromeIconSvg('image', 16));
    icons.appendChild(wrap);
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'PNG · JPEG · WebP'),
      el('span', 'tour-mini-chip', 'Multi-ICO'),
      el('span', 'tour-mini-chip', 'SVG · TIFF · QOI'),
    );
    box.append(icons, chips);
  } else if (cardId === 'v260-canvas') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('layers'),
      el('span', 'tour-mini-chip', 'Blur Canvas'),
      el('span', 'tour-mini-chip', '9-Point Crop'),
      el('span', 'tour-mini-chip', 'Padding & Radius'),
    );
    box.append(chips);
  } else if (cardId === 'v260-smart') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('sparkles'),
      el('span', 'tour-mini-chip', 'Size Limit'),
      el('span', 'tour-mini-chip', 'Ctrl + V'),
      el('span', 'tour-mini-chip', 'Copy Result'),
    );
    box.append(chips);
  } else if (cardId === 'v251-settings') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('layers'),
      el('span', 'tour-mini-chip', '6 Sections'),
      el('span', 'tour-mini-chip', 'Instant Search'),
      el('span', 'tour-mini-chip', '4 Shells'),
    );
    box.append(chips);
  } else if (cardId === 'v251-hotkeys') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('sparkles'),
      el('span', 'tour-mini-chip', 'Alt + Shift + M'),
      el('span', 'tour-mini-chip', 'Alt + Shift + A'),
      el('span', 'tour-mini-chip', 'Conflict Hints'),
    );
    box.append(chips);
  } else if (cardId === 'v250-webblock') {
    const icons = el('div', 'tour-mini-chips');
    const wrap = el('span', 'tour-card-icon');
    wrap.appendChild(createWidgetIconSvg('webclip', 16));
    icons.appendChild(wrap);
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'Locators 2.0'),
      el('span', 'tour-mini-chip', 'DOM Observer'),
      el('span', 'tour-mini-chip', 'Step Log'),
    );
    box.append(icons, chips);
  } else if (cardId === 'v250-sounds') {
    const cap = el('div', 'tour-mini-island');
    const eq = el('div', 'tour-eq');
    eq.append(el('span'), el('span'), el('span'));
    cap.append(eq, el('span', '', '6 Sounds \u00b7 MP3/WAV'));
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('bell'),
      el('span', 'tour-mini-chip', 'Volume'),
      el('span', 'tour-mini-chip', 'Categories'),
    );
    box.append(cap, chips);
  } else if (cardId === 'v250-wallpapers') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('layers'),
      el('span', 'tour-mini-chip', 'All Spaces'),
      el('span', 'tour-mini-chip', 'Custom Image'),
      el('span', 'tour-mini-chip', '1-Click Sync'),
    );
    box.append(chips);
  } else if (cardId === 'v240-today') {
    const icons = el('div', 'tour-mini-chips');
    ['today', 'schedule', 'habits'].forEach((type) => {
      const wrap = el('span', 'tour-card-icon');
      wrap.appendChild(createWidgetIconSvg(type, 16));
      icons.appendChild(wrap);
    });
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'Today Hub'),
      el('span', 'tour-mini-chip', '1-Click'),
      el('span', 'tour-mini-chip', 'Live Sync'),
    );
    box.append(icons, chips);
  } else if (cardId === 'v240-storage') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('folder'),
      el('span', 'tour-mini-chip', 'slate-data.json'),
      el('span', 'tour-mini-chip', '7d Backups'),
      el('span', 'tour-mini-chip', 'Drive / OneDrive'),
    );
    box.append(chips);
  } else if (cardId === 'v240-perf') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('layers'),
      el('span', 'tour-mini-chip', 'Lazy import()'),
      el('span', 'tour-mini-chip', 'Diagnostics'),
      el('span', 'tour-mini-chip', 'Hotkeys Status'),
    );
    box.append(chips);
  } else if (cardId === 'v240-softpaper') {
    const cap = el('div', 'tour-mini-island');
    const eq = el('div', 'tour-eq');
    eq.append(el('span'), el('span'), el('span'));
    cap.append(eq, el('span', '', 'Soft Paper \u00b7 Island'));
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('sparkles'),
      el('span', 'tour-mini-chip', 'Warm Parchment'),
      el('span', 'tour-mini-chip', 'Toasts & Media'),
    );
    box.append(cap, chips);
  } else if (cardId === 'v230-modules') {
    const icons = el('div', 'tour-mini-chips');
    ['schedule', 'habits', 'links'].forEach((type) => {
      const wrap = el('span', 'tour-card-icon');
      wrap.appendChild(createWidgetIconSvg(type, 16));
      icons.appendChild(wrap);
    });
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('layers'),
      el('span', 'tour-mini-chip', '3 Categories'),
      el('span', 'tour-mini-chip', 'Modules & Windows'),
      el('span', 'tour-mini-chip', 'Alt + W'),
    );
    box.append(icons, chips);
  } else if (cardId === 'v230-schedule') {
    const icons = el('div', 'tour-mini-chips');
    const wrap = el('span', 'tour-card-icon');
    wrap.appendChild(createWidgetIconSvg('schedule', 16));
    icons.appendChild(wrap);
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'Today · Week'),
      el('span', 'tour-mini-chip', 'Live Now'),
      el('span', 'tour-mini-chip', 'Copy Day'),
      el('span', 'tour-mini-chip', 'Multi-day'),
    );
    box.append(icons, chips);
  } else if (cardId === 'v230-habits') {
    const icons = el('div', 'tour-mini-chips');
    const wrap = el('span', 'tour-card-icon');
    wrap.appendChild(createWidgetIconSvg('habits', 16));
    icons.appendChild(wrap);
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'Counter'),
      el('span', 'tour-mini-chip', 'N× / wk'),
      el('span', 'tour-mini-chip', 'Quit'),
      el('span', 'tour-mini-chip', '12w Heatmap'),
    );
    box.append(icons, chips);
  } else if (cardId === 'v230-links') {
    const icons = el('div', 'tour-mini-chips');
    const wrap = el('span', 'tour-card-icon');
    wrap.appendChild(createWidgetIconSvg('links', 16));
    icons.appendChild(wrap);
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'Instant Search'),
      el('span', 'tour-mini-chip', 'Collections'),
      el('span', 'tour-mini-chip', 'Pinned'),
      el('span', 'tour-mini-chip', '1-Click URL'),
    );
    box.append(icons, chips);
  } else if (cardId === 'v220-design') {
    const dock = el('div', 'tour-mini-dock');
    dock.append(
      el('span', 'tour-mini-pill is-active', 'Slate Noir'),
      el('span', 'tour-mini-pill', 'Material You'),
      el('span', 'tour-mini-pill', 'Native Fluent'),
      el('span', 'tour-mini-pill', 'Soft Paper'),
    );
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('layers'),
      el('span', 'tour-mini-chip', 'SVG UI'),
      el('span', 'tour-mini-chip', 'Pomodoro'),
    );
    box.append(dock, chips);
  } else if (cardId === 'v220-studio') {
    const icons = el('div', 'tour-mini-chips');
    ['drop-studio', 'image-converter', 'pdf-tools'].forEach((type) => {
      const wrap = el('span', 'tour-card-icon');
      wrap.appendChild(createWidgetIconSvg(type, 16));
      icons.appendChild(wrap);
    });
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'Slate Drop'),
      el('span', 'tour-mini-chip', 'QR'),
      el('span', 'tour-mini-chip', 'WEBP / JPG / PNG'),
      el('span', 'tour-mini-chip', 'PDF'),
    );
    box.append(icons, chips);
  } else if (cardId === 'v220-screen') {
    const cap = el('div', 'tour-mini-island');
    const eq = el('div', 'tour-eq');
    eq.append(el('span'), el('span'), el('span'));
    cap.append(eq, el('span', '', 'OCR · Pin · Keep Awake'));
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'Alt + Shift + T'),
      el('span', 'tour-mini-chip', 'Alt + Shift + P'),
      el('span', 'tour-mini-chip', 'Alt + Shift + C'),
    );
    box.append(cap, chips);
  } else if (cardId === 'v210-island') {
    const cap = el('div', 'tour-mini-island');
    const eq = el('div', 'tour-eq');
    eq.append(el('span'), el('span'), el('span'));
    cap.append(eq, el('span', '', 'Telegram · Windows'));
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'Scroll > 3'),
      el('span', 'tour-mini-chip', 'Win + N · DND'),
    );
    box.append(cap, chips);
  } else if (cardId === 'v210-files') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('folder'),
      el('span', 'tour-mini-chip', 'C: · D: · G:'),
      el('span', 'tour-mini-chip', 'Ctrl + Enter'),
      el('span', 'tour-mini-chip', 'Drag & Drop'),
    );
    box.appendChild(chips);
  } else if (cardId === 'v210-widgets') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('layers'),
      el('span', 'tour-mini-chip', 'Web Block 2.0 (6)'),
      el('span', 'tour-mini-chip', 'Deadlines 2.0'),
      el('span', 'tour-mini-chip', 'Dynamic Island'),
    );
    box.appendChild(chips);
  } else if (cardId === 'v210-polish') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      makeMiniIcon('sparkles'),
      el('span', 'tour-mini-chip', 'Mic Mute'),
      el('span', 'tour-mini-chip', 'Pomodoro'),
      el('span', 'tour-mini-chip', 'Slate Guide'),
      el('span', 'tour-mini-chip', 'Dark Scroll'),
    );
    box.appendChild(chips);
  } else if (cardId === 'v200-palette') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'Alt + Space'),
      el('span', 'tour-mini-chip', 'Ctrl + P'),
      el('span', 'tour-mini-chip', t('changelog.v200_s1_tag')),
    );
    box.appendChild(chips);
  } else if (cardId === 'v200-calc') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', '12 * 45'),
      el('span', 'tour-mini-chip', '100 USD → UAH'),
      el('span', 'tour-mini-chip', t('changelog.v200_s2_tag')),
    );
    box.appendChild(chips);
  } else if (cardId === 'v200-clipboard') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'Ctrl + V'),
      el('span', 'tour-mini-chip', t('changelog.v200_s3_tag')),
    );
    box.appendChild(chips);
  } else if (cardId === 'v200-ocr') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'Alt + Shift + T'),
      el('span', 'tour-mini-chip', 'Windows OCR'),
      el('span', 'tour-mini-chip', 'Epic Games'),
    );
    box.appendChild(chips);
  } else if (cardId === 'v190-notepad') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', '# · - · >'),
      el('span', 'tour-mini-chip', 'WYSIWYG'),
    );
    box.appendChild(chips);
  } else if (cardId === 'v190-media') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'Win + Shift + S'),
      el('span', 'tour-mini-chip', 'Ctrl + V'),
      el('span', 'tour-mini-chip', 'WebP'),
    );
    box.appendChild(chips);
  } else if (cardId === 'v190-checklist') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'Checklist 2.0'),
      el('span', 'tour-mini-chip', '.slate-backup.json'),
    );
    box.appendChild(chips);
  } else if (cardId === 'v180-power') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', `⏻ ${t('changelog.v180_s1_tag')}`),
      el('span', 'tour-mini-chip', '+15m'),
    );
    box.appendChild(chips);
  } else if (cardId === 'v180-quickpanel') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'Alt + Space'),
      el('span', 'tour-mini-chip', t('changelog.v180_s2_tag')),
    );
    box.appendChild(chips);
  } else if (cardId === 'v180-mic') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'Alt + G'),
      el('span', 'tour-mini-chip', t('changelog.v180_s3_tag')),
    );
    box.appendChild(chips);
  } else if (cardId === 'v180-backup') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', '.slate-backup.json'),
      el('span', 'tour-mini-chip', t('changelog.v180_s4_tag')),
    );
    box.appendChild(chips);
  } else if (cardId === 'island-notifs' || cardId === 'v150-island') {
    const cap = el('div', 'tour-mini-island');
    const eq = el('div', 'tour-eq');
    eq.append(el('span'), el('span'), el('span'));
    const label = cardId === 'v150-island' ? 'Alt + M' : t('changelog.v161_s1_tag');
    cap.append(eq, el('span', '', label));
    box.appendChild(cap);
  } else if (cardId === 'native-sound') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', t('settings.soundOff')),
      el('span', 'tour-mini-chip', t('settings.soundCritical')),
      el('span', 'tour-mini-chip', t('settings.soundAll')),
    );
    box.appendChild(chips);
  } else if (cardId === 'window-layouts') {
    const dock = el('div', 'tour-mini-dock');
    dock.append(
      el('span', 'tour-mini-pill is-active', t('layouts.snapSplit50')),
      el('span', 'tour-mini-pill', t('layouts.snapSplit70')),
      el('span', 'tour-mini-pill', t('layouts.snapGrid2x2')),
    );
    box.appendChild(dock);
  } else if (cardId === 'routines-2') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', t('changelog.v170_s1_tag')),
      el('span', 'tour-mini-chip', 'Pomodoro'),
    );
    box.appendChild(chips);
  } else if (cardId === 'hotkeys-guard') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'Ctrl + Alt + S'),
      el('span', 'tour-mini-chip', 'Alt + M'),
    );
    box.appendChild(chips);
  } else if (cardId === 'v160-i18n') {
    const dock = el('div', 'tour-mini-dock');
    dock.append(
      el('span', 'tour-mini-pill is-active', 'EN'),
      el('span', 'tour-mini-pill', 'UK'),
      el('span', 'tour-mini-pill', 'RU'),
    );
    box.appendChild(dock);
  } else if (cardId === 'v160-monitor') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'CPU'),
      el('span', 'tour-mini-chip', 'RAM'),
      el('span', 'tour-mini-chip', 'GPU'),
      el('span', 'tour-mini-chip', 'VRAM'),
    );
    box.appendChild(chips);
  } else if (cardId === 'v160-shelf' || cardId === 'v140-canvas') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'Focus-or-Launch'),
      el('span', 'tour-mini-chip', '+ Window'),
    );
    box.appendChild(chips);
  } else if (cardId === 'v150-audio') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', t('mixer.auto')),
      el('span', 'tour-mini-chip', t('mixer.system')),
    );
    box.appendChild(chips);
  } else if (cardId === 'v150-sleep') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', '0% CPU'),
      el('span', 'tour-mini-chip', 'Condvar'),
    );
    box.appendChild(chips);
  } else if (cardId === 'v140-ai') {
    const dock = el('div', 'tour-mini-dock');
    dock.append(
      el('span', 'tour-mini-pill is-active', 'Gemini'),
      el('span', 'tour-mini-pill', 'ChatGPT'),
      el('span', 'tour-mini-pill', 'Claude'),
    );
    box.appendChild(dock);
  } else if (cardId === 'v140-capture') {
    const chips = el('div', 'tour-mini-chips');
    chips.append(
      el('span', 'tour-mini-chip', 'Alt + Space'),
      el('span', 'tour-mini-chip', t('changelog.v140_s2_tag')),
    );
    box.appendChild(chips);
  } else {
    const dock = el('div', 'tour-mini-dock');
    dock.append(
      el('span', 'tour-mini-pill is-active', t('settings.replayOnboarding')),
      el('span', 'tour-mini-pill', t('changelog.versionHistoryBtn')),
    );
    box.appendChild(dock);
  }
  return box;
}

export function openChangelogTour({ version = '', isReplay = false, showHistory } = {}) {
  const reqVer = String(version || '').trim();
  const resolvedInitialVer = hasChangelogTour(reqVer) ? reqVer : getLatestChangelogVersion();
  if (!resolvedInitialVer || !CHANGELOG_TOURS[resolvedInitialVer]?.length) return;

  const existing = document.querySelector('.slate-tour-overlay');
  if (existing) existing.remove();

  let activeVer = resolvedInitialVer;
  let historyVisible = typeof showHistory === 'boolean' ? showHistory : Boolean(isReplay);
  let step = 0;
  let closed = false;
  let direction = 'next';

  const overlay = el('div', 'slate-tour-overlay');
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');

  const card = el('div', 'slate-tour-card is-changelog');
  const head = el('div', 'slate-tour-head');
  const headLeft = el('div', 'slate-tour-head-left');
  const badge = el('span', 'slate-tour-badge');
  const historyBtn = el('button', 'slate-tour-history-link');
  historyBtn.type = 'button';
  headLeft.append(badge, historyBtn);

  const headingEl = el('div', 'slate-tour-changelog-heading');
  const subEl = el('div', 'slate-tour-changelog-sub');

  const closeBtn = el('button', 'slate-tour-close-x');
  closeBtn.type = 'button';
  closeBtn.appendChild(createChromeIconSvg('close', 14));
  head.append(headLeft, headingEl, subEl, closeBtn);

  const verStrip = el('div', 'slate-tour-ver-strip');
  verStrip.setAttribute('role', 'tablist');

  const body = el('div', 'slate-tour-body');
  const foot = el('div', 'slate-tour-foot');
  const dotsWrap = el('div', 'slate-tour-dots');
  const nav = el('div', 'slate-tour-nav');
  const stepMeta = el('span', 'slate-tour-step-meta');
  const backBtn = el('button', 'slate-btn slate-btn-sm');
  backBtn.type = 'button';
  const nextBtn = el('button', 'slate-btn slate-btn-sm slate-btn-primary');
  nextBtn.type = 'button';
  nav.append(stepMeta, backBtn, nextBtn);
  foot.append(dotsWrap, nav);

  card.append(head, verStrip, body, foot);
  overlay.appendChild(card);

  const persistSeen = () => {
    if (isReplay) return;
    const invoke = window.__TAURI__?.core?.invoke;
    if (typeof invoke === 'function') {
      invoke('mark_changelog_seen', { version: resolvedInitialVer }).catch(() => {});
    }
  };

  let unsubscribeLang = () => {};

  const close = () => {
    if (closed) return;
    closed = true;
    unsubscribeLang();
    window.removeEventListener('keydown', onKeyDown, true);
    persistSeen();
    overlay.classList.add('is-closing');
    setTimeout(() => {
      overlay.remove();
      window.syncWebviewModalOverlay?.();
    }, 160);
  };

  const renderVersionStrip = () => {
    verStrip.hidden = !historyVisible;
    verStrip.setAttribute('aria-label', t('changelog.versionsAria'));
    historyBtn.hidden = historyVisible;
    historyBtn.textContent = t('changelog.versionHistoryBtn');

    if (!historyVisible) {
      verStrip.replaceChildren();
      return;
    }

    verStrip.replaceChildren();
    RELEASE_HISTORY.forEach((entry) => {
      const pill = el(
        'button',
        `slate-tour-ver-pill${entry.version === activeVer ? ' is-active' : ''}`,
        `v${entry.version}`,
      );
      pill.type = 'button';
      pill.setAttribute('role', 'tab');
      pill.setAttribute('aria-selected', entry.version === activeVer ? 'true' : 'false');
      pill.addEventListener('click', () => {
        if (entry.version === activeVer) return;
        activeVer = entry.version;
        step = 0;
        direction = 'next';
        renderSlide(true);
      });
      verStrip.appendChild(pill);
    });
  };

  const getActiveSlides = () => CHANGELOG_TOURS[activeVer] || [];

  const renderSlide = (animate = true) => {
    const slides = getActiveSlides();
    if (slides.length === 0) return;
    if (step >= slides.length) step = 0;

    renderVersionStrip();
    badge.textContent = historyVisible
      ? `${t('changelog.historyBadge')} · v${activeVer}`
      : t('changelog.badge', { version: activeVer });
    headingEl.textContent = historyVisible
      ? t('changelog.historyHeading', { version: activeVer })
      : t('changelog.title');
    subEl.textContent = t('changelog.subtitle');
    closeBtn.title = t('changelog.closeTitle');
    stepMeta.textContent = `${step + 1} / ${slides.length}`;
    backBtn.textContent = t('changelog.backBtn');
    backBtn.hidden = step === 0;
    nextBtn.textContent = step === slides.length - 1 ? t('changelog.gotItBtn') : t('changelog.nextBtn');

    const item = slides[step];
    const slide = el(
      'div',
      `slate-tour-slide${animate ? (direction === 'prev' ? ' is-enter-prev' : ' is-enter-next') : ''}`,
    );
    slide.append(
      buildVisual(item.id),
      el('span', 'slate-tour-tag', t(`${item.keyPrefix}_tag`)),
      el('h2', 'slate-tour-title', t(`${item.keyPrefix}_title`)),
      el('p', 'slate-tour-desc', t(`${item.keyPrefix}_desc`)),
    );
    body.replaceChildren(slide);

    dotsWrap.replaceChildren();
    slides.forEach((_, idx) => {
      const dot = el('button', `slate-tour-dot${idx === step ? ' is-active' : ''}`);
      dot.type = 'button';
      dot.setAttribute('aria-label', t('changelog.stepAria', { step: idx + 1 }));
      dot.addEventListener('click', () => {
        if (idx === step) return;
        direction = idx < step ? 'prev' : 'next';
        step = idx;
        renderSlide(true);
      });
      dotsWrap.appendChild(dot);
    });
  };

  const goNext = () => {
    const slides = getActiveSlides();
    if (step < slides.length - 1) {
      direction = 'next';
      step += 1;
      renderSlide(true);
    } else {
      close();
    }
  };

  const goBack = () => {
    if (step > 0) {
      direction = 'prev';
      step -= 1;
      renderSlide(true);
    }
  };

  const onKeyDown = (e) => {
    if (closed) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      goNext();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      goBack();
    }
  };

  historyBtn.addEventListener('click', () => {
    historyVisible = true;
    renderSlide(false);
  });
  closeBtn.addEventListener('click', close);
  backBtn.addEventListener('click', goBack);
  nextBtn.addEventListener('click', goNext);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });
  window.addEventListener('keydown', onKeyDown, true);
  unsubscribeLang = onLanguageChange(() => {
    if (!closed && overlay.isConnected) renderSlide(false);
  });

  renderSlide(false);
  document.body.appendChild(overlay);
  window.syncWebviewModalOverlay?.();
}

export function openReleaseHistory({ initialVersion = '' } = {}) {
  openChangelogTour({
    version: initialVersion || getLatestChangelogVersion(),
    isReplay: true,
    showHistory: true,
  });
}
