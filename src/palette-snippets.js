// Reusable text snippet storage and dynamic variable expansion for Command Palette.

export const SNIPPETS_STORAGE_KEY = 'slate_snippets';
const MAX_SNIPPETS = 100;

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function getSnippets() {
  try {
    const raw = localStorage.getItem(SNIPPETS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((s) => s && typeof s.id === 'string' && typeof s.title === 'string' && typeof s.content === 'string')
      .map((s) => ({
        id: s.id.trim(),
        title: s.title.trim(),
        trigger: typeof s.trigger === 'string' ? s.trigger.trim() : '',
        content: s.content,
        updatedAt: Number(s.updatedAt) || 0,
      }))
      .filter((s) => s.id && s.title && s.content)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_SNIPPETS);
  } catch {
    return [];
  }
}

function writeSnippets(list) {
  try {
    localStorage.setItem(SNIPPETS_STORAGE_KEY, JSON.stringify(list.slice(0, MAX_SNIPPETS)));
  } catch {
    // ignore storage errors
  }
}

export function saveSnippet({ id, title, trigger = '', content }) {
  const cleanTitle = String(title || '').trim();
  const cleanContent = String(content || '');
  const cleanTrigger = String(trigger || '').trim();
  if (!cleanTitle || !cleanContent.trim()) {
    throw new Error('Snippet title and content are required');
  }

  const list = getSnippets();
  const now = Date.now();
  const cleanId = typeof id === 'string' && id.trim()
    ? id.trim()
    : `snip_${now}_${Math.random().toString(36).slice(2, 7)}`;

  const entry = {
    id: cleanId,
    title: cleanTitle.slice(0, 80),
    trigger: cleanTrigger.slice(0, 32),
    content: cleanContent,
    updatedAt: now,
  };

  const idx = list.findIndex((s) => s.id === cleanId);
  if (idx >= 0) {
    list[idx] = entry;
  } else {
    list.unshift(entry);
  }
  list.sort((a, b) => b.updatedAt - a.updatedAt);
  writeSnippets(list);
  return entry;
}

export function deleteSnippet(id) {
  const cleanId = String(id || '').trim();
  if (!cleanId) return;
  const list = getSnippets().filter((s) => s.id !== cleanId);
  writeSnippets(list);
}

export function expandSnippetContent(content, _lang = 'en') {
  const raw = String(content || '');
  if (!raw.includes('{')) return raw;
  const now = new Date();
  const dd = pad2(now.getDate());
  const mm = pad2(now.getMonth() + 1);
  const yyyy = String(now.getFullYear());
  const hh = pad2(now.getHours());
  const min = pad2(now.getMinutes());

  return raw
    .replace(/\{date\}/gi, `${dd}.${mm}.${yyyy}`)
    .replace(/\{time\}/gi, `${hh}:${min}`)
    .replace(/\{iso\}/gi, `${yyyy}-${mm}-${dd}`);
}
