export const MIN_SLATE_SEARCH_QUERY = 2;
export const DEFAULT_SLATE_SEARCH_LIMIT = 7;

const WORKSPACE_PREFIX = 'slate_workspace_';
const SPACES_V2_KEY = 'slate_spaces_v2';
const CUSTOM_SPACES_KEY = 'slate_custom_spaces';
const LINKS_STORAGE_KEY = 'slate_links_v1';
const HABITS_STORAGE_KEY = 'slate_habits_v1';
const DEFAULT_SPACES = ['study', 'work'];

const HTML_ENTITIES = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
};

export function stripHtmlToPlainText(html) {
  const raw = String(html || '');
  if (!raw) return '';
  return raw
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(?:p|div|li|h[1-6]|tr|blockquote|pre)>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, code) => {
      const lower = String(code).toLowerCase();
      if (Object.prototype.hasOwnProperty.call(HTML_ENTITIES, lower)) {
        return HTML_ENTITIES[lower];
      }
      if (lower.startsWith('#x')) {
        const n = parseInt(lower.slice(2), 16);
        return Number.isFinite(n) ? String.fromCodePoint(n) : match;
      }
      if (lower.startsWith('#')) {
        const n = parseInt(lower.slice(1), 10);
        return Number.isFinite(n) ? String.fromCodePoint(n) : match;
      }
      return match;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

export function buildSearchSnippet(text, queryLower, maxLen = 76) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;

  const q = String(queryLower || '').trim().toLowerCase();
  const lower = clean.toLowerCase();
  let idx = q ? lower.indexOf(q) : -1;
  let matchLen = idx >= 0 ? q.length : 0;

  if (idx < 0 && q) {
    const tokens = q.split(/\s+/).filter((t) => t.length >= 2);
    for (const tok of tokens) {
      const ti = lower.indexOf(tok);
      if (ti >= 0) {
        idx = ti;
        matchLen = tok.length;
        break;
      }
    }
  }

  if (idx < 0) {
    const slice = clean.slice(0, maxLen - 1).replace(/\s+\S*$/, '').trim();
    return `${slice || clean.slice(0, maxLen - 1)}\u2026`;
  }

  const contextBefore = Math.max(12, Math.floor((maxLen - matchLen) / 2));
  let start = Math.max(0, idx - contextBefore);
  let end = Math.min(clean.length, start + maxLen);
  if (end === clean.length) {
    start = Math.max(0, end - maxLen);
  }

  if (start > 0) {
    const nextSpace = clean.indexOf(' ', start);
    if (nextSpace > start && nextSpace < idx) {
      start = nextSpace + 1;
    }
  }
  if (end < clean.length) {
    const lastSpace = clean.lastIndexOf(' ', end);
    if (lastSpace > idx + matchLen && lastSpace > start + 24) {
      end = lastSpace;
    }
  }

  const prefix = start > 0 ? '\u2026' : '';
  const suffix = end < clean.length ? '\u2026' : '';
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

function readAllStorageEntries(storage) {
  const map = new Map();
  if (!storage || typeof storage !== 'object') return map;

  if (typeof storage.getItem === 'function' && typeof storage.key === 'function' && typeof storage.length === 'number') {
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (!k) continue;
      const v = storage.getItem(k);
      if (typeof v === 'string') map.set(k, v);
    }
    return map;
  }

  for (const [k, v] of Object.entries(storage)) {
    if (typeof v === 'string') map.set(k, v);
  }
  return map;
}

function safeParseJson(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractWorkspaceWidgets(raw) {
  const parsed = safeParseJson(raw);
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object' && Array.isArray(parsed.items)) return parsed.items;
  if (parsed && typeof parsed === 'object' && Array.isArray(parsed.widgets)) return parsed.widgets;
  return [];
}

function normalizeDeadlineDateLabel(item) {
  const dateStr = String(item.date || '').trim();
  const timeStr = String(item.dueTime || '').trim();
  if (dateStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
    const shortDate = m ? `${m[3]}.${m[2]}` : dateStr;
    return timeStr ? `${shortDate} ${timeStr}` : shortDate;
  }
  const ts = Number(item.dueAt);
  if (Number.isFinite(ts) && ts > 0) {
    const d = new Date(ts);
    if (!Number.isNaN(d.getTime())) {
      const p = (n) => String(n).padStart(2, '0');
      return `${p(d.getDate())}.${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }
  }
  return '';
}

function isWordBoundaryMatch(text, needle) {
  const idx = text.indexOf(needle);
  if (idx < 0) return false;
  if (idx === 0) return true;
  const prev = text[idx - 1];
  return /[\s\-_.,:;()[\]{}/\\|"'«»]/.test(prev);
}

export function collectSlateSearchIndex(storage) {
  const entries = readAllStorageEntries(storage);
  const index = [];

  const spaceIds = new Set();
  const spacesV2 = safeParseJson(entries.get(SPACES_V2_KEY));
  const v2List = Array.isArray(spacesV2)
    ? spacesV2
    : (spacesV2 && typeof spacesV2 === 'object' && Array.isArray(spacesV2.spaces) ? spacesV2.spaces : null);
  if (v2List && v2List.length > 0) {
    for (const s of v2List) {
      if (s && typeof s.id === 'string' && s.id.trim()) {
        const isPureGames = Array.isArray(s.widgets) && s.widgets.length === 1 && s.widgets[0] === 'games';
        if (!isPureGames) spaceIds.add(s.id.trim());
      }
    }
  } else {
    for (const defId of DEFAULT_SPACES) spaceIds.add(defId);
    const customSpaces = safeParseJson(entries.get(CUSTOM_SPACES_KEY));
    if (Array.isArray(customSpaces)) {
      for (const s of customSpaces) {
        if (s && typeof s.id === 'string' && s.id.trim() && s.id !== 'games') {
          spaceIds.add(s.id.trim());
        }
      }
    }
  }
  for (const key of entries.keys()) {
    if (key.startsWith(WORKSPACE_PREFIX)) {
      const sid = key.slice(WORKSPACE_PREFIX.length).trim();
      if (sid && sid !== 'games') spaceIds.add(sid);
    }
  }

  for (const spaceId of spaceIds) {
    const rawWs = entries.get(`${WORKSPACE_PREFIX}${spaceId}`);
    if (!rawWs) continue;
    const widgets = extractWorkspaceWidgets(rawWs);

    for (const w of widgets) {
      if (!w || typeof w !== 'object' || !w.id || !w.type) continue;
      const data = w.data && typeof w.data === 'object' ? w.data : {};

      if (w.type === 'note') {
        if (Array.isArray(data.tabs) && data.tabs.length > 0) {
          for (const tab of data.tabs) {
            if (!tab || typeof tab !== 'object' || !tab.id) continue;
            const title = String(tab.title || '').trim();
            const bodyText = stripHtmlToPlainText(tab.content || tab.text || '');
            if (!title && !bodyText) continue;
            index.push({
              entityType: 'note',
              id: `slate:note:${spaceId}:${w.id}:${tab.id}`,
              spaceId,
              widgetId: String(w.id),
              tabId: String(tab.id),
              title: title || buildSearchSnippet(bodyText, '', 48),
              bodyText,
            });
          }
        } else if (typeof data.text === 'string' && data.text.trim()) {
          const bodyText = stripHtmlToPlainText(data.text);
          if (bodyText) {
            index.push({
              entityType: 'note',
              id: `slate:note:${spaceId}:${w.id}:legacy`,
              spaceId,
              widgetId: String(w.id),
              tabId: '',
              title: buildSearchSnippet(bodyText, '', 48),
              bodyText,
            });
          }
        }
      } else if (w.type === 'deadlines' && Array.isArray(data.items)) {
        for (const item of data.items) {
          if (!item || typeof item !== 'object' || !item.id) continue;
          const title = String(item.title || '').trim();
          if (!title) continue;
          index.push({
            entityType: 'deadline',
            id: `slate:deadline:${spaceId}:${w.id}:${item.id}`,
            spaceId,
            widgetId: String(w.id),
            itemId: String(item.id),
            title,
            date: String(item.date || ''),
            dueTime: String(item.dueTime || ''),
            dueAt: item.dueAt ?? null,
            done: Boolean(item.done),
          });
        }
      } else if (w.type === 'checklist' && Array.isArray(data.items)) {
        for (const item of data.items) {
          if (!item || typeof item !== 'object' || !item.id) continue;
          const title = String(item.text || '').trim();
          if (!title) continue;
          index.push({
            entityType: 'checklist',
            id: `slate:checklist:${spaceId}:${w.id}:${item.id}`,
            spaceId,
            widgetId: String(w.id),
            itemId: String(item.id),
            title,
            noteText: stripHtmlToPlainText(item.noteHtml || ''),
            done: Boolean(item.done),
          });
        }
      }
    }
  }

  const linksData = safeParseJson(entries.get(LINKS_STORAGE_KEY));
  if (linksData && typeof linksData === 'object') {
    const colMap = new Map();
    if (Array.isArray(linksData.collections)) {
      for (const col of linksData.collections) {
        if (col && typeof col.id === 'string' && typeof col.name === 'string') {
          colMap.set(col.id, col.name.trim());
        }
      }
    }
    const items = Array.isArray(linksData.items) ? linksData.items : [];
    for (const item of items) {
      if (!item || typeof item !== 'object' || !item.url) continue;
      const url = String(item.url).trim();
      if (!url) continue;
      const host = String(item.host || '').trim();
      const title = String(item.title || item.display || host || url).trim();
      const collectionName = colMap.get(item.collectionId) || '';
      const tags = Array.isArray(item.tags) ? item.tags.map((x) => String(x || '').trim()).filter(Boolean) : [];
      index.push({
        entityType: 'link',
        id: `slate:link:${item.id || url}`,
        itemId: String(item.id || ''),
        title,
        url,
        host,
        note: String(item.note || '').trim(),
        collectionName,
        tags,
      });
    }
  }

  const habitsData = safeParseJson(entries.get(HABITS_STORAGE_KEY));
  const rawHabits = Array.isArray(habitsData)
    ? habitsData
    : Array.isArray(habitsData?.items)
      ? habitsData.items
      : Array.isArray(habitsData?.habits)
        ? habitsData.habits
        : [];
  for (const h of rawHabits) {
    if (!h || typeof h !== 'object' || h.archived) continue;
    const title = String(h.title || h.name || '').trim();
    if (!title) continue;
    index.push({
      entityType: 'habit',
      id: `slate:habit:${h.id || title}`,
      itemId: String(h.id || ''),
      title,
      note: String(h.note || '').trim(),
      habitType: String(h.type || 'check'),
    });
  }

  return index;
}

function scoreEntryForQuery(entry, q) {
  const titleLower = String(entry.title || '').toLowerCase();
  const metaParts = [];
  if (entry.entityType === 'link') {
    if (entry.url) metaParts.push(entry.url);
    if (entry.host) metaParts.push(entry.host);
    if (entry.collectionName) metaParts.push(entry.collectionName);
    if (entry.tags?.length) metaParts.push(entry.tags.join(' '));
  }
  const metaLower = metaParts.join(' ').toLowerCase();
  const bodyLower = String(
    entry.bodyText || entry.noteText || entry.note || ''
  ).toLowerCase();

  const tokens = q.split(/\s+/).filter(Boolean);
  let score = 0;
  let matchedInTitle = false;
  let matchedInBody = false;

  if (titleLower === q) {
    score = 1000;
    matchedInTitle = true;
  } else if (titleLower.startsWith(q)) {
    score = 840;
    matchedInTitle = true;
  } else if (isWordBoundaryMatch(titleLower, q)) {
    score = 720;
    matchedInTitle = true;
  } else if (titleLower.includes(q)) {
    score = 620;
    matchedInTitle = true;
  } else if (tokens.length > 1 && tokens.every((tok) => titleLower.includes(tok))) {
    score = 540;
    matchedInTitle = true;
  } else if (metaLower && metaLower.includes(q)) {
    score = 360;
  } else if (bodyLower && bodyLower.includes(q)) {
    score = 280;
    matchedInBody = true;
  } else if (tokens.length > 1) {
    const combined = `${titleLower} ${metaLower} ${bodyLower}`;
    if (tokens.every((tok) => combined.includes(tok))) {
      score = 210;
      matchedInTitle = tokens.some((tok) => titleLower.includes(tok));
      matchedInBody = Boolean(bodyLower && tokens.some((tok) => bodyLower.includes(tok)));
    }
  }

  if (score <= 0) return null;
  if ((entry.entityType === 'deadline' || entry.entityType === 'checklist') && !entry.done) {
    score += 12;
  }

  return { score, matchedInTitle, matchedInBody, queryUsed: q };
}

function buildSubtitle(entry, match, labels) {
  const doneLabel = labels.done || 'Done';
  const activeLabel = labels.active || 'Active';

  if (entry.entityType === 'note') {
    if (!entry.bodyText) return '';
    return buildSearchSnippet(entry.bodyText, match.matchedInBody ? match.queryUsed : '', 76);
  }
  if (entry.entityType === 'link') {
    const hostOrUrl = entry.host || entry.url;
    return entry.collectionName ? `${entry.collectionName} \u00b7 ${hostOrUrl}` : hostOrUrl;
  }
  if (entry.entityType === 'deadline') {
    const dateLabel = normalizeDeadlineDateLabel(entry);
    const status = entry.done ? doneLabel : activeLabel;
    return dateLabel ? `${dateLabel} \u00b7 ${status}` : status;
  }
  if (entry.entityType === 'checklist') {
    const status = entry.done ? doneLabel : activeLabel;
    if (match.matchedInBody && entry.noteText) {
      return `${status} \u00b7 ${buildSearchSnippet(entry.noteText, match.queryUsed, 58)}`;
    }
    return status;
  }
  if (entry.entityType === 'habit') {
    return entry.note ? buildSearchSnippet(entry.note, match.matchedInBody ? match.queryUsed : '', 72) : '';
  }
  return '';
}

export function searchSlateItems(rawQuery, indexOrStorage, options = {}) {
  const trimmed = String(rawQuery || '').trim();
  if (trimmed.length < MIN_SLATE_SEARCH_QUERY) return [];

  const index = Array.isArray(indexOrStorage)
    ? indexOrStorage
    : collectSlateSearchIndex(indexOrStorage);
  if (index.length === 0) return [];

  const rawLimit = Number(options.limit);
  const limit = Math.max(1, Math.min(8, Number.isFinite(rawLimit) ? rawLimit : DEFAULT_SLATE_SEARCH_LIMIT));
  const labels = options.labels || {};

  const primaryLower = trimmed.toLowerCase();
  const seenQ = new Set([primaryLower]);
  const candidates = [{ q: primaryLower, penalty: 0 }];
  if (Array.isArray(options.altQueries)) {
    for (const alt of options.altQueries) {
      const cleanAlt = String(alt || '').trim().toLowerCase();
      if (cleanAlt.length >= MIN_SLATE_SEARCH_QUERY && !seenQ.has(cleanAlt)) {
        seenQ.add(cleanAlt);
        candidates.push({ q: cleanAlt, penalty: 30 });
      }
    }
  }

  const hits = [];
  for (const entry of index) {
    let best = null;
    for (const cand of candidates) {
      const res = scoreEntryForQuery(entry, cand.q);
      if (!res) continue;
      const adjusted = res.score - cand.penalty;
      if (!best || adjusted > best.score) {
        best = { ...res, score: adjusted };
      }
    }
    if (!best) continue;

    hits.push({
      id: entry.id,
      entityType: entry.entityType,
      title: entry.title,
      subtitle: buildSubtitle(entry, best, labels),
      score: best.score,
      matchedInTitle: best.matchedInTitle,
      spaceId: entry.spaceId || null,
      widgetId: entry.widgetId || null,
      tabId: entry.tabId || null,
      itemId: entry.itemId || null,
      url: entry.url || null,
    });
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.title.length !== b.title.length) return a.title.length - b.title.length;
    return a.title.localeCompare(b.title);
  });

  return hits.slice(0, limit);
}
