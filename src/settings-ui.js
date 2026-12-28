import { t } from './i18n.js';
import { attachHorizontalScroll } from './utils/horizontal-scroll.js';

function makeSvg(paths, size = 16) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.85');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of paths) {
    const node = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.appendChild(node);
  }
  return svg;
}

export const SETTINGS_TABS = [
  {
    id: 'general',
    labelKey: 'settingsNav.tabGeneral',
    subKey: 'settingsNav.tabGeneralSub',
    icon: [
      ['line', { x1: '4', y1: '6', x2: '20', y2: '6' }],
      ['circle', { cx: '9', cy: '6', r: '2' }],
      ['line', { x1: '4', y1: '12', x2: '20', y2: '12' }],
      ['circle', { cx: '15', cy: '12', r: '2' }],
      ['line', { x1: '4', y1: '18', x2: '20', y2: '18' }],
      ['circle', { cx: '11', cy: '18', r: '2' }],
    ],
  },
  {
    id: 'modules',
    labelKey: 'settingsNav.tabModules',
    subKey: 'settingsNav.tabModulesSub',
    icon: [
      ['rect', { x: '3', y: '3', width: '7', height: '7', rx: '1.5' }],
      ['rect', { x: '14', y: '3', width: '7', height: '7', rx: '1.5' }],
      ['rect', { x: '3', y: '14', width: '7', height: '7', rx: '1.5' }],
      ['rect', { x: '14', y: '14', width: '7', height: '7', rx: '1.5' }],
    ],
  },
  {
    id: 'hotkeys',
    labelKey: 'settingsNav.tabHotkeys',
    subKey: 'settingsNav.tabHotkeysSub',
    icon: [
      ['rect', { x: '2', y: '5', width: '20', height: '14', rx: '2' }],
      ['line', { x1: '6', y1: '9', x2: '6.01', y2: '9' }],
      ['line', { x1: '10', y1: '9', x2: '10.01', y2: '9' }],
      ['line', { x1: '14', y1: '9', x2: '14.01', y2: '9' }],
      ['line', { x1: '18', y1: '9', x2: '18.01', y2: '9' }],
      ['line', { x1: '7', y1: '14', x2: '17', y2: '14' }],
    ],
  },
  {
    id: 'island',
    labelKey: 'settingsNav.tabIsland',
    subKey: 'settingsNav.tabIslandSub',
    icon: [
      ['path', { d: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9' }],
      ['path', { d: 'M13.73 21a2 2 0 0 1-3.46 0' }],
    ],
  },
  {
    id: 'data',
    labelKey: 'settingsNav.tabData',
    subKey: 'settingsNav.tabDataSub',
    icon: [
      ['ellipse', { cx: '12', cy: '5', rx: '8', ry: '3' }],
      ['path', { d: 'M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5' }],
      ['path', { d: 'M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3' }],
    ],
  },
  {
    id: 'system',
    labelKey: 'settingsNav.tabSystem',
    subKey: 'settingsNav.tabSystemSub',
    icon: [
      ['polyline', { points: '4 12 8 12 10.5 6 13.5 18 16 12 20 12' }],
    ],
  },
];

const SEARCH_ICON = [
  ['circle', { cx: '11', cy: '11', r: '7' }],
  ['line', { x1: '20', y1: '20', x2: '16.2', y2: '16.2' }],
];

const CLOSE_ICON = [
  ['line', { x1: '18', y1: '6', x2: '6', y2: '18' }],
  ['line', { x1: '6', y1: '6', x2: '18', y2: '18' }],
];

export function createSettingsGroup({ labelKey = '', labelText = '', actionEl = null, cardClass = '', danger = false } = {}) {
  const groupEl = document.createElement('section');
  groupEl.className = 'settings-group';
  if (labelKey) groupEl.dataset.labelKey = labelKey;

  let labelEl = null;
  if (labelKey || labelText || actionEl) {
    const head = document.createElement('div');
    head.className = 'settings-group-head';
    labelEl = document.createElement('div');
    labelEl.className = 'settings-group-label';
    labelEl.textContent = labelKey ? t(labelKey) : labelText;
    head.appendChild(labelEl);
    if (actionEl) head.appendChild(actionEl);
    groupEl.appendChild(head);
  }

  const cardEl = document.createElement('div');
  cardEl.className = `settings-card${danger ? ' is-danger' : ''}${cardClass ? ` ${cardClass}` : ''}`;
  groupEl.appendChild(cardEl);

  return {
    groupEl,
    labelEl,
    cardEl,
    setLabel: (text) => {
      if (labelEl) labelEl.textContent = text;
    },
  };
}

export function createSettingsRow({
  title = '',
  desc = '',
  controlEl = null,
  searchTags = '',
  stacked = false,
  className = '',
} = {}) {
  const rowEl = document.createElement('div');
  rowEl.className = `settings-row${stacked ? ' is-stacked' : ''}${className ? ` ${className}` : ''}`;
  rowEl.dataset.settingsItem = '1';
  if (searchTags) rowEl.dataset.searchTags = searchTags;

  let titleEl = null;
  let descEl = null;
  if (title || desc) {
    const copy = document.createElement('div');
    copy.className = 'settings-row-copy';
    if (title) {
      titleEl = document.createElement('div');
      titleEl.className = 'settings-row-title';
      titleEl.textContent = title;
      copy.appendChild(titleEl);
    }
    if (desc) {
      descEl = document.createElement('div');
      descEl.className = 'settings-row-desc';
      descEl.textContent = desc;
      copy.appendChild(descEl);
    }
    rowEl.appendChild(copy);
  }

  if (controlEl) {
    const ctrl = document.createElement('div');
    ctrl.className = stacked ? 'settings-row-body' : 'settings-row-control';
    ctrl.appendChild(controlEl);
    rowEl.appendChild(ctrl);
  }

  return { rowEl, titleEl, descEl };
}

function collectSearchText(el) {
  let txt = `${el.textContent || ''} ${el.dataset?.searchTags || ''}`;
  if (el.querySelectorAll) {
    el.querySelectorAll('select').forEach((sel) => {
      const opt = sel.selectedOptions?.[0];
      if (opt) txt += ` ${opt.textContent || ''}`;
    });
    el.querySelectorAll('input[placeholder]').forEach((inp) => {
      txt += ` ${inp.placeholder || ''}`;
    });
  }
  return txt.toLowerCase();
}

export function createSettingsShell({
  container,
  initialTab = 'general',
  onClose,
  onTabChange,
  getVersionText,
} = {}) {
  const tabIds = new Set(SETTINGS_TABS.map((tab) => tab.id));
  let activeTab = tabIds.has(initialTab) ? initialTab : 'general';
  let currentQuery = '';

  const shellEl = document.createElement('div');
  shellEl.className = 'settings-shell';

  // Sidebar
  const sidebar = document.createElement('aside');
  sidebar.className = 'settings-sidebar';

  const sidebarTop = document.createElement('div');
  sidebarTop.className = 'settings-sidebar-top';

  const sidebarTitle = document.createElement('div');
  sidebarTitle.className = 'settings-sidebar-title';

  const searchWrap = document.createElement('div');
  searchWrap.className = 'settings-search-wrap';
  const searchIcon = document.createElement('span');
  searchIcon.className = 'settings-search-icon';
  searchIcon.appendChild(makeSvg(SEARCH_ICON, 14));
  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.className = 'settings-search-input';
  searchInput.autocomplete = 'off';
  searchInput.spellcheck = false;
  const searchClearBtn = document.createElement('button');
  searchClearBtn.type = 'button';
  searchClearBtn.className = 'settings-search-clear';
  searchClearBtn.hidden = true;
  searchClearBtn.appendChild(makeSvg(CLOSE_ICON, 12));
  searchWrap.append(searchIcon, searchInput, searchClearBtn);
  sidebarTop.append(sidebarTitle, searchWrap);

  const nav = document.createElement('nav');
  nav.className = 'settings-nav';
  nav.setAttribute('role', 'tablist');
  attachHorizontalScroll(nav);

  const navBtnMap = new Map();
  const paneMap = new Map();
  const paneBodyMap = new Map();
  const paneBadgeMap = new Map();

  for (const tab of SETTINGS_TABS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'settings-nav-btn';
    btn.dataset.tab = tab.id;
    btn.setAttribute('role', 'tab');
    const iconWrap = document.createElement('span');
    iconWrap.className = 'settings-nav-icon';
    iconWrap.appendChild(makeSvg(tab.icon, 16));
    const lbl = document.createElement('span');
    lbl.className = 'settings-nav-label';
    btn.append(iconWrap, lbl);
    btn.addEventListener('click', () => {
      if (currentQuery) clearSearch();
      setActiveTab(tab.id);
    });
    nav.appendChild(btn);
    navBtnMap.set(tab.id, { btn, lbl, tab });
  }

  const sidebarFooter = document.createElement('div');
  sidebarFooter.className = 'settings-sidebar-footer';
  const versionFoot = document.createElement('span');
  versionFoot.className = 'settings-version-foot';
  sidebarFooter.appendChild(versionFoot);

  sidebar.append(sidebarTop, nav, sidebarFooter);

  // Content area
  const content = document.createElement('div');
  content.className = 'settings-content';

  const head = document.createElement('header');
  head.className = 'settings-content-head';
  const headCopy = document.createElement('div');
  headCopy.className = 'settings-content-head-copy';
  const headTitle = document.createElement('h2');
  headTitle.className = 'settings-content-title';
  const headSub = document.createElement('p');
  headSub.className = 'settings-content-sub';
  headCopy.append(headTitle, headSub);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'slate-modal-close settings-close-btn';
  closeBtn.appendChild(makeSvg(CLOSE_ICON, 14));
  closeBtn.addEventListener('click', () => onClose?.());
  head.append(headCopy, closeBtn);

  const scrollBody = document.createElement('div');
  scrollBody.className = 'settings-content-scroll';

  for (const tab of SETTINGS_TABS) {
    const pane = document.createElement('div');
    pane.className = 'settings-pane';
    pane.dataset.settingsTab = tab.id;
    pane.setAttribute('role', 'tabpanel');

    const badge = document.createElement('div');
    badge.className = 'settings-search-section-badge';
    badge.hidden = true;
    const badgeIcon = document.createElement('span');
    badgeIcon.appendChild(makeSvg(tab.icon, 13));
    const badgeText = document.createElement('span');
    badge.append(badgeIcon, badgeText);

    const paneBody = document.createElement('div');
    paneBody.className = 'settings-pane-body';

    pane.append(badge, paneBody);
    scrollBody.appendChild(pane);
    paneMap.set(tab.id, pane);
    paneBodyMap.set(tab.id, paneBody);
    paneBadgeMap.set(tab.id, { badge, badgeText, tab });
  }

  const emptyEl = document.createElement('div');
  emptyEl.className = 'settings-search-empty';
  emptyEl.hidden = true;
  const emptyIcon = document.createElement('span');
  emptyIcon.className = 'settings-search-empty-icon';
  emptyIcon.appendChild(makeSvg(SEARCH_ICON, 28));
  const emptyText = document.createElement('div');
  emptyText.className = 'settings-search-empty-text';
  const emptyResetBtn = document.createElement('button');
  emptyResetBtn.type = 'button';
  emptyResetBtn.className = 'slate-btn slate-btn-sm';
  emptyResetBtn.addEventListener('click', () => {
    clearSearch();
    searchInput.focus();
  });
  emptyEl.append(emptyIcon, emptyText, emptyResetBtn);
  scrollBody.appendChild(emptyEl);

  const statusFooterEl = document.createElement('div');
  statusFooterEl.className = 'settings-status-footer';

  content.append(head, scrollBody, statusFooterEl);
  shellEl.append(sidebar, content);
  container.replaceChildren(shellEl);

  const syncHeader = () => {
    if (currentQuery) return;
    const meta = SETTINGS_TABS.find((item) => item.id === activeTab) || SETTINGS_TABS[0];
    headTitle.textContent = t(meta.labelKey);
    headSub.textContent = t(meta.subKey);
  };

  const setActiveTab = (tabId, { notify = true } = {}) => {
    if (!tabIds.has(tabId)) return;
    activeTab = tabId;
    for (const [id, { btn }] of navBtnMap.entries()) {
      const isAct = id === activeTab;
      btn.classList.toggle('is-active', isAct);
      btn.setAttribute('aria-selected', String(isAct));
    }
    for (const [id, pane] of paneMap.entries()) {
      pane.classList.toggle('is-active', id === activeTab);
    }
    syncHeader();
    if (!currentQuery) {
      scrollBody.scrollTop = 0;
    }
    if (notify && typeof onTabChange === 'function') {
      onTabChange(activeTab);
    }
  };

  const applySearch = (rawQuery) => {
    const clean = String(rawQuery || '').trim().toLowerCase();
    currentQuery = clean;
    searchClearBtn.hidden = !String(rawQuery || '').length;

    if (!clean) {
      shellEl.classList.remove('is-searching');
      emptyEl.hidden = true;
      for (const pane of paneMap.values()) {
        pane.classList.remove('is-search-hidden');
        pane.querySelectorAll('.is-search-hidden').forEach((n) => n.classList.remove('is-search-hidden'));
      }
      for (const { badge } of paneBadgeMap.values()) badge.hidden = true;
      syncHeader();
      return;
    }

    const tokens = clean.split(/\s+/).filter(Boolean);
    shellEl.classList.add('is-searching');
    let totalMatches = 0;

    for (const tab of SETTINGS_TABS) {
      const pane = paneMap.get(tab.id);
      const { badge } = paneBadgeMap.get(tab.id);
      const tabLabel = t(tab.labelKey).toLowerCase();
      const groups = Array.from(pane.querySelectorAll('.settings-group'));
      let paneHasMatch = false;

      for (const group of groups) {
        if (group.hidden) continue;
        const grpLabel = (group.querySelector('.settings-group-label')?.textContent || '').toLowerCase();
        const items = Array.from(group.querySelectorAll('[data-settings-item="1"]'));

        if (items.length === 0) {
          const hay = `${tabLabel} ${grpLabel} ${collectSearchText(group)}`;
          const matched = tokens.every((tk) => hay.includes(tk));
          group.classList.toggle('is-search-hidden', !matched);
          if (matched) {
            paneHasMatch = true;
            totalMatches += 1;
          }
          continue;
        }

        let groupHasMatch = false;
        const grpMatchesAll = tokens.every((tk) => `${tabLabel} ${grpLabel}`.includes(tk));
        for (const item of items) {
          const itemHay = `${tabLabel} ${grpLabel} ${collectSearchText(item)}`;
          const matched = grpMatchesAll || tokens.every((tk) => itemHay.includes(tk));
          item.classList.toggle('is-search-hidden', !matched);
          if (matched) {
            groupHasMatch = true;
            totalMatches += 1;
          }
        }
        group.classList.toggle('is-search-hidden', !groupHasMatch);
        if (groupHasMatch) paneHasMatch = true;
      }

      pane.classList.toggle('is-search-hidden', !paneHasMatch);
      badge.hidden = !paneHasMatch;
    }

    emptyEl.hidden = totalMatches > 0;
    headTitle.textContent = t('settingsNav.searchResultsTitle');
    headSub.textContent = t('settingsNav.searchResultsSub', { count: totalMatches });
  };

  const clearSearch = () => {
    searchInput.value = '';
    applySearch('');
  };

  searchInput.addEventListener('input', () => applySearch(searchInput.value));
  searchClearBtn.addEventListener('click', () => {
    clearSearch();
    searchInput.focus();
  });

  const handleEscape = (e) => {
    if (searchInput.value.trim().length > 0 || (document.activeElement === searchInput && searchInput.value.length > 0)) {
      e.preventDefault();
      clearSearch();
      return true;
    }
    return false;
  };

  const updateVersionFooter = () => {
    if (typeof getVersionText === 'function') {
      versionFoot.textContent = getVersionText() || '';
    }
  };

  const refreshTexts = () => {
    sidebarTitle.textContent = t('settings.title');
    searchInput.placeholder = t('settingsNav.searchPlaceholder');
    searchInput.setAttribute('aria-label', t('settingsNav.searchPlaceholder'));
    searchClearBtn.title = t('settingsNav.resetSearch');
    searchClearBtn.setAttribute('aria-label', t('settingsNav.resetSearch'));
    closeBtn.title = t('common.close');
    closeBtn.setAttribute('aria-label', t('common.close'));
    emptyText.textContent = t('settingsNav.searchEmpty');
    emptyResetBtn.textContent = t('settingsNav.resetSearch');
    for (const { lbl, tab } of navBtnMap.values()) {
      lbl.textContent = t(tab.labelKey);
    }
    for (const { badgeText, tab } of paneBadgeMap.values()) {
      badgeText.textContent = t(tab.labelKey);
    }
    shellEl.querySelectorAll('.settings-group[data-label-key]').forEach((grp) => {
      const lbl = grp.querySelector('.settings-group-label');
      if (lbl && grp.dataset.labelKey) lbl.textContent = t(grp.dataset.labelKey);
    });
    updateVersionFooter();
    if (currentQuery) applySearch(searchInput.value);
    else syncHeader();
  };

  refreshTexts();
  setActiveTab(activeTab, { notify: false });

  return {
    shellEl,
    panes: {
      general: paneBodyMap.get('general'),
      modules: paneBodyMap.get('modules'),
      hotkeys: paneBodyMap.get('hotkeys'),
      island: paneBodyMap.get('island'),
      data: paneBodyMap.get('data'),
      system: paneBodyMap.get('system'),
    },
    statusFooterEl,
    setActiveTab,
    getActiveTab: () => activeTab,
    clearSearch,
    updateVersionFooter,
    refreshTexts,
    handleEscape,
  };
}
