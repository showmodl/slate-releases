import assert from 'node:assert/strict';
import {
  collectSlateSearchIndex,
  searchSlateItems,
  stripHtmlToPlainText,
  buildSearchSnippet,
} from '../src/global-search.js';

const mockStorage = {
  slate_custom_spaces: JSON.stringify([{ id: 'lab', name: 'Lab' }]),
  slate_workspace_study: JSON.stringify([
    {
      id: 'w-note-1',
      type: 'note',
      data: {
        tabs: [
          {
            id: 'tab-body',
            title: 'Weekly journal',
            content:
              '<p>Long intro paragraph with lots of notes before we mention <b>rustacean</b> architecture and memory safety in detail at the end.</p>',
          },
          {
            id: 'tab-title',
            title: 'Rustacean Handbook',
            content: '<p>Quick links and chapters.</p>',
          },
          {
            id: 'tab-uk',
            title: 'Конспект з фізики',
            content: '<p>Квантова механіка та інтерференція світла</p>',
          },
          {
            id: 'tab-ru',
            title: 'План релизов',
            content: '<p>Подготовка обновления и проверка съёмки экрана</p>',
          },
        ],
      },
    },
    {
      id: 'w-dead-1',
      type: 'deadlines',
      data: {
        items: [
          { id: 'd-1', title: 'Submit diploma thesis', date: '2026-12-31', dueTime: '18:00', done: false },
          { id: 'd-2', title: 'Сдать курсовую работу', date: '2026-12-30', dueTime: '12:00', done: true },
        ],
      },
    },
    {
      id: 'w-chk-1',
      type: 'checklist',
      data: {
        items: [
          { id: 'c-1', text: 'Buy coffee beans', done: false, noteHtml: '<p>Ethiopian roast</p>' },
          { id: 'c-2', text: 'Підготувати презентацію', done: false, noteHtml: '' },
        ],
      },
    },
  ]),
  slate_workspace_lab: JSON.stringify([
    {
      id: 'w-note-lab',
      type: 'note',
      data: {
        tabs: [
          { id: 'tab-cap', title: 'Extra note 1', content: '<p>matchword alpha</p>' },
          { id: 'tab-cap2', title: 'Extra note 2', content: '<p>matchword beta</p>' },
          { id: 'tab-cap3', title: 'Extra note 3', content: '<p>matchword gamma</p>' },
          { id: 'tab-cap4', title: 'Extra note 4', content: '<p>matchword delta</p>' },
          { id: 'tab-cap5', title: 'Extra note 5', content: '<p>matchword epsilon</p>' },
          { id: 'tab-cap6', title: 'Extra note 6', content: '<p>matchword zeta</p>' },
          { id: 'tab-cap7', title: 'Extra note 7', content: '<p>matchword eta</p>' },
          { id: 'tab-cap8', title: 'Extra note 8', content: '<p>matchword theta</p>' },
          { id: 'tab-cap9', title: 'Extra note 9', content: '<p>matchword iota</p>' },
        ],
      },
    },
  ]),
  slate_links_v1: JSON.stringify({
    version: 1,
    collections: [{ id: 'col-dev', name: 'Documentation' }],
    items: [
      {
        id: 'lnk-1',
        title: 'Tauri v2 Guide',
        url: 'https://v2.tauri.app/start/',
        host: 'v2.tauri.app',
        collectionId: 'col-dev',
        note: 'Desktop framework docs',
        tags: ['rust', 'webview'],
      },
    ],
  }),
  slate_habits_v1: JSON.stringify({
    version: 2,
    items: [
      { id: 'hab-1', title: 'Morning Reading', note: '20 pages', archived: false, type: 'check' },
      { id: 'hab-2', title: 'Old Archived Reading', note: '', archived: true, type: 'check' },
    ],
  }),
};

// 1. HTML stripping and snippet generation
assert.equal(stripHtmlToPlainText('<p>Hello&nbsp;<b>world</b></p><script>bad()</script>'), 'Hello world');
const longBody = 'Beginning filler words '.repeat(5) + 'TARGET_WORD' + ' trailing filler words'.repeat(5);
const snippet = buildSearchSnippet(longBody, 'target_word', 76);
assert.ok(snippet.includes('TARGET_WORD'), 'snippet should contain matched term');
assert.ok(snippet.length <= 80, `snippet should stay concise (got ${snippet.length})`);

// 2. Empty/short query returns []
const idx = collectSlateSearchIndex(mockStorage);
assert.deepEqual(searchSlateItems('', idx), []);
assert.deepEqual(searchSlateItems('r', idx), []);
assert.deepEqual(searchSlateItems('  ж  ', idx), []);

// 3. Title match strictly outranks body match
const rustHits = searchSlateItems('rustacean', idx);
assert.equal(rustHits.length, 2);
assert.equal(rustHits[0].tabId, 'tab-title', 'title match must rank before body match');
assert.equal(rustHits[1].tabId, 'tab-body');
assert.ok(rustHits[1].subtitle.toLowerCase().includes('rustacean'), 'body hit should include snippet');

// 4. EN / UK / RU search across all 5 entity types
assert.equal(searchSlateItems('documentation', idx)[0].entityType, 'link', 'link should match collection name');
assert.equal(searchSlateItems('tauri', idx)[0].url, 'https://v2.tauri.app/start/');
assert.equal(searchSlateItems('diploma', idx, { labels: { active: 'Active', done: 'Done' } })[0].entityType, 'deadline');
assert.ok(searchSlateItems('курсовую', idx, { labels: { active: 'Активно', done: 'Выполнено' } })[0].subtitle.includes('Выполнено'));
assert.equal(searchSlateItems('coffee', idx)[0].entityType, 'checklist');
assert.equal(searchSlateItems('презентацію', idx)[0].entityType, 'checklist');
assert.equal(searchSlateItems('фізики', idx)[0].tabId, 'tab-uk');
assert.equal(searchSlateItems('съёмки', idx)[0].tabId, 'tab-ru');

// 5. Archived habits excluded
const readingHits = searchSlateItems('reading', idx);
assert.equal(readingHits.length, 1);
assert.equal(readingHits[0].entityType, 'habit');
assert.equal(readingHits[0].itemId, 'hab-1');

// 6. Cap <= 8 results
const capped = searchSlateItems('matchword', idx, { limit: 7 });
assert.equal(capped.length, 7);
const cappedHard = searchSlateItems('matchword', idx, { limit: 50 });
assert.equal(cappedHard.length, 8);

console.log(`PASS test-global-search (${idx.length} indexed entries, all assertions OK)`);
