/**
 * Regression tests for the 2026-11-30 adversarial review (review/2026-11-30/REVIEW.md):
 *   1. Cluster / new-folder names and match reasons use real words, not stems or camelCase pieces.
 *   2. Text Fragment links (`#:~:text=`) save directly instead of tripping the drift banner.
 *   3. Undo restores exact original positions and removes the folder/page bookmark Organize created.
 *   4. A stale load can never paint the previous page's Undo state onto a refreshed page.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { flattenBookmarkTree, stripFragmentDirective } from '../src/core/bookmark-tree.js';
import { detectLooseCluster, rankFoldersLocally, suggestLocalNewFolder } from '../src/core/ranker.js';
import { getActivePageSignals } from '../src/core/page-extractor.js';
import { STORAGE_KEYS } from '../src/core/settings.js';
import { createBookmarkModel, openPopup, waitFor } from './helpers/popup-harness.mjs';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');

function looseBarTree(titles) {
  let id = 100;
  return [{
    id: '0',
    title: '',
    children: [{
      id: '1',
      parentId: '0',
      title: 'Bookmarks bar',
      folderType: 'bookmarks-bar',
      children: titles.map((title) => ({ id: String(id++), parentId: '1', title, url: `https://loose.test/${id}` }))
    }]
  }];
}

function clusterNameFor(pageTitle, looseTitles) {
  const { looseBookmarks, defaultRootId } = flattenBookmarkTree(looseBarTree(looseTitles));
  return detectLooseCluster({ title: pageTitle, url: 'https://page.test/x', headings: [] }, looseBookmarks, defaultRootId)
    ?.suggestedName;
}

async function sha32(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

// ---------------------------------------------------------------------------------------------
// Finding 1: readable names
// ---------------------------------------------------------------------------------------------
test('Review #1: cluster folder names use the original words, never stems or camelCase pieces', () => {
  const cases = [
    ['Hiking trails', ['Hiking trails near me', 'Hiking trails map'], 'Hiking Trails'],
    ['Baking bread', ['Baking bread basics', 'Baking bread at home'], 'Baking Bread'],
    ['Horror movies', ['Horror movies list', 'Best horror movies'], 'Horror Movies'],
    ['Kubernetes networking', ['Kubernetes networking deep dive', 'Kubernetes networking basics'], 'Kubernetes Networking'],
    ['TV series reviews', ['TV series to watch', 'Best TV series'], 'TV Series']
  ];
  for (const [page, loose, expected] of cases) {
    assert.equal(clusterNameFor(page, loose), expected, `cluster name for "${page}"`);
  }

  // The shipped Brave demo scenario (poc/seed.json + passkeys fixture) used to create "Passkey Authn".
  const seed = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'poc/seed.json'), 'utf8'));
  let id = 300;
  const convert = (node, parentId) => {
    const nodeId = String(id++);
    return node.type === 'folder'
      ? { id: nodeId, parentId, title: node.title, children: node.children.map((c) => convert(c, nodeId)) }
      : { id: nodeId, parentId, title: node.title, url: node.url };
  };
  const tree = [{ id: '0', title: '', children: [
    { id: '1', parentId: '0', title: 'Bookmarks bar', folderType: 'bookmarks-bar', children: seed.bookmarksBar.map((n) => convert(n, '1')) },
    { id: '2', parentId: '0', title: 'Other bookmarks', folderType: 'other', children: seed.otherBookmarks.map((n) => convert({ ...n, type: 'bookmark' }, '2')) }
  ] }];
  const { looseBookmarks, defaultRootId, folders } = flattenBookmarkTree(tree);
  // Page signals approximated from the real fixture (title, meta description, h1/h2 headings).
  const html = fs.readFileSync(path.join(PROJECT_ROOT, 'poc/fixtures/passkeys-guide.html'), 'utf8');
  const text = (s) => s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  const passkeysPage = {
    title: text(html.match(/<title>([\s\S]*?)<\/title>/)[1]),
    url: 'http://127.0.0.1:41731/passkeys-guide',
    description: (html.match(/<meta name="description" content="([^"]*)"/) || [])[1] || '',
    headings: [...html.matchAll(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/g)].map((m) => text(m[1])).slice(0, 6)
  };
  assert.equal(passkeysPage.title, 'WebAuthn Passkeys Architecture & FIDO2 Deployment');
  const demoName = detectLooseCluster(passkeysPage, looseBookmarks, defaultRootId)?.suggestedName || '';
  assert.match(demoName, /\bWebAuthn\b/);
  assert.match(demoName, /\bPasskeys\b/);
  assert.doesNotMatch(demoName, /\bAuthn\b|\bPasskey\b/);

  // The offline new-folder idea must not offer a camelCase fragment either ("+ Create “Authn”").
  const tier1 = rankFoldersLocally(passkeysPage, folders, {});
  const idea = suggestLocalNewFolder(passkeysPage, folders, defaultRootId, tier1);
  assert.notEqual(idea?.name, 'Authn');
  assert.equal(idea?.name, 'WebAuthn');
});

test('Review #1: match reasons show page words, not internal stems', () => {
  const tree = [{ id: '0', title: '', children: [{
    id: '1', parentId: '0', title: 'Bar', folderType: 'bookmarks-bar',
    children: [{ id: '50', parentId: '1', title: 'Hiking', children: [{ id: '51', parentId: '50', title: 'Hiking trails', url: 'https://x.test/a' }] }]
  }] }];
  const { folders } = flattenBookmarkTree(tree);
  const ranked = rankFoldersLocally({ title: 'Hiking in the Alps', url: 'https://y.test/z', headings: [] }, folders, {});
  assert.match(ranked.suggestions[0].reason, /“Hiking”/);
  assert.doesNotMatch(ranked.suggestions[0].reason, /“hik”/);
});

// ---------------------------------------------------------------------------------------------
// Finding 2: Text Fragment links
// ---------------------------------------------------------------------------------------------
test('Review #2: stripFragmentDirective removes only the :~: directive', () => {
  assert.equal(stripFragmentDirective('https://a.test/p#:~:text=hello'), 'https://a.test/p');
  assert.equal(stripFragmentDirective('https://a.test/p#intro:~:text=hello'), 'https://a.test/p#intro');
  assert.equal(stripFragmentDirective('https://a.test/p#intro'), 'https://a.test/p#intro');
  assert.equal(stripFragmentDirective('https://a.test/p?q=1'), 'https://a.test/p?q=1');
  assert.equal(stripFragmentDirective('https://a.test/p#'), 'https://a.test/p#');
  assert.equal(stripFragmentDirective(''), '');
});

test('Review #2: page signals normalize Text Fragment URLs on both the DOM and fallback paths', async () => {
  const prevChrome = globalThis.chrome;
  const tab = { id: 3, url: 'https://news.test/story#:~:text=quoted', title: 'Story' };
  try {
    globalThis.chrome = { scripting: { async executeScript() { return [{ result: { capturedUrl: 'https://news.test/story', title: 'Story', headings: [], description: 'd', snippet: '' } }]; } } };
    assert.equal((await getActivePageSignals(tab)).capturedUrl, 'https://news.test/story');

    globalThis.chrome = { scripting: { async executeScript() { throw new Error('restricted'); } } };
    assert.equal((await getActivePageSignals(tab)).capturedUrl, 'https://news.test/story');
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('Review #2: Save on a highlight link saves directly; a real navigation still shows the banner', async () => {
  const model = createBookmarkModel([{ id: '20', title: 'News', children: [] }]);
  const tabState = {
    current: { id: 7, url: 'https://news.test/story#:~:text=quoted%20line', domUrl: 'https://news.test/story', title: 'Story', incognito: false }
  };
  const popup = await openPopup({ model, session: {}, tabState });
  try {
    await popup.loaded;
    await popup.el('bookmark-form').requestSubmit();
    await waitFor(() => model.findByUrl('https://news.test/story'), { label: 'bookmark created' });
    assert.equal(popup.el('route-change-banner').hidden, true, 'highlight link must not look like a navigation');
    assert.equal(model.findByUrl('https://news.test/story#:~:text=quoted%20line'), null);
  } finally {
    popup.restoreGlobals();
  }

  // Genuine navigation to another path must still be caught.
  const model2 = createBookmarkModel([{ id: '20', title: 'News', children: [] }]);
  const tabState2 = { current: { id: 8, url: 'https://news.test/a', title: 'A', incognito: false } };
  const popup2 = await openPopup({ model: model2, session: {}, tabState: tabState2 });
  try {
    await popup2.loaded;
    tabState2.current = { id: 8, url: 'https://news.test/b', title: 'B', incognito: false };
    await popup2.el('bookmark-form').requestSubmit();
    assert.equal(popup2.el('route-change-banner').hidden, false);
    assert.equal(model2.log.filter((e) => e.op === 'create').length, 0);
  } finally {
    popup2.restoreGlobals();
  }
});

// ---------------------------------------------------------------------------------------------
// Finding 3: Undo fidelity
// ---------------------------------------------------------------------------------------------
const ESPRESSO_PAGE = {
  url: 'https://coffee.test/df64',
  title: 'DF64 Espresso Grinder Review'
};
const ESPRESSO_SIGNALS = { headings: ['Espresso Grinder'], description: 'Espresso grinder review' };
const ORIGINAL_BAR = [
  'Niche Zero Espresso Grinder Review',
  'Weather Radar',
  'Best Burr Grinders for Espresso',
  'Bank Login',
  'Espresso Grinder Buying Guide',
  'Train Timetable'
];

function espressoModel() {
  return createBookmarkModel(
    ORIGINAL_BAR.map((title, i) => ({ id: String(601 + i), title, url: `https://bar.test/${i}` }))
  );
}

test('Review #3: Organize keeps original order; Undo restores exact positions and removes what it created', async () => {
  const model = espressoModel();
  const session = {};
  const tabState = { current: { id: 11, url: ESPRESSO_PAGE.url, title: ESPRESSO_PAGE.title, incognito: false } };

  // Popup 1: organize all three related bookmarks, with an edited folder name.
  const first = await openPopup({ model, session, tabState, domSignals: ESPRESSO_SIGNALS });
  try {
    await first.loaded;
    assert.equal(first.el('cluster-card').hidden, false, 'cluster must be detected for this fixture');
    assert.equal(first.el('cluster-name-row').hidden, false, 'cluster name must be editable');
    const nameInput = first.el('cluster-name-input');
    assert.ok(nameInput.value.length > 0);

    // Enter in the name field must not submit the main Save form.
    const enter = await nameInput.dispatch({ type: 'keydown', key: 'Enter', isComposing: false });
    assert.equal(enter.defaultPrevented, true);

    nameInput.value = 'Coffee Gear';
    await nameInput.dispatch({ type: 'input' });
    await first.el('cluster-select-all-btn').click();
    // Finding 10: the label says the current page is saved too, and no longer claims "Create".
    assert.equal(first.el('cluster-apply-btn').textContent, 'Save page & move 3 into “Coffee Gear”');
    await first.el('cluster-apply-btn').click();
    await waitFor(
      () => /Saved this page and moved 3 bookmarks into “Coffee Gear”/.test(first.el('status-banner').textContent),
      { label: 'organize done' }
    );
    // Finding 10: the dialog stays open with Undo in view instead of auto-closing.
    assert.equal(first.el('cluster-undo-btn').hidden, false);
    assert.equal(first.el('cancel-btn').textContent, 'Done');
    assert.match(first.el('status-banner').textContent, /Undo is available here, or for 30 minutes/);
  } finally {
    first.restoreGlobals();
  }

  const folder = model.findByTitle('Coffee Gear');
  assert.ok(folder, 'folder uses the edited name');
  assert.deepEqual(model.childTitles(folder.id), [
    ESPRESSO_PAGE.title,
    'Niche Zero Espresso Grinder Review',
    'Best Burr Grinders for Espresso',
    'Espresso Grinder Buying Guide'
  ], 'moved bookmarks keep their original relative order');
  assert.deepEqual(model.childTitles('1'), ['Weather Radar', 'Bank Login', 'Train Timetable', 'Coffee Gear']);

  // Journal records original positions and what was created (IDs only, never URLs).
  const ops = Object.values(session[STORAGE_KEYS.CLUSTER_UNDO] || {});
  assert.equal(ops.length, 1);
  assert.deepEqual(ops[0].items.map((i) => i.originalIndex).sort(), [0, 2, 4]);
  assert.equal(ops[0].createdFolderId, folder.id);
  assert.equal(ops[0].pageUrlHash, await sha32(ESPRESSO_PAGE.url), 'journal keys the page by its SHA-256 hash');
  for (const item of ops[0].items) assert.match(item.urlHash, /^[0-9a-f]{32}$/);
  assert.ok(ops[0].createdPageBookmarkId);
  assert.doesNotMatch(JSON.stringify(session), /https?:\/\//, 'session journal must not contain raw URLs');

  // Popup 2 (reopened later on the same page): Undo.
  const second = await openPopup({ model, session, tabState, domSignals: ESPRESSO_SIGNALS });
  try {
    await second.loaded;
    assert.equal(second.el('cluster-undo-btn').hidden, false, 'reopened popup offers Undo');
    assert.equal(second.el('bookmark-state-pill').textContent, 'Bookmarked');
    await second.el('cluster-undo-btn').click();
    await waitFor(() => /original positions/.test(second.el('status-banner').textContent), { label: 'undo done' });

    assert.deepEqual(model.childTitles('1'), ORIGINAL_BAR, 'Bookmarks Bar order is exactly restored');
    assert.equal(model.findByTitle('Coffee Gear'), null, 'created folder removed');
    assert.equal(model.findByUrl(ESPRESSO_PAGE.url), null, 'page bookmark created by Organize removed');
    assert.match(second.el('status-banner').textContent, /removed the new folder “Coffee Gear” with this page’s bookmark/);
    assert.equal(Object.keys(session[STORAGE_KEYS.CLUSTER_UNDO] || {}).length, 0, 'journal entry deleted');
    // The dialog reloaded, so it no longer offers to edit a bookmark that no longer exists.
    assert.equal(second.el('bookmark-state-pill').textContent, 'Built-in');
  } finally {
    second.restoreGlobals();
  }
});

test('Review #3: Private-window Undo also restores positions and removes the created folder', async () => {
  const model = espressoModel();
  const session = {};
  const tabState = { current: { id: 12, url: ESPRESSO_PAGE.url, title: ESPRESSO_PAGE.title, incognito: true } };
  const popup = await openPopup({ model, session, tabState, domSignals: ESPRESSO_SIGNALS });
  try {
    await popup.loaded;
    const folderName = popup.el('cluster-name-input').value;
    await popup.el('cluster-select-all-btn').click();
    await popup.el('cluster-apply-btn').click();
    await waitFor(() => popup.el('cluster-undo-btn').hidden === false, { label: 'private organize done' });
    assert.ok(model.findByTitle(folderName));

    await popup.el('cluster-undo-btn').click();
    await waitFor(() => /original positions/.test(popup.el('status-banner').textContent), { label: 'private undo done' });
    assert.deepEqual(model.childTitles('1'), ORIGINAL_BAR);
    assert.equal(model.findByTitle(folderName), null);
    assert.equal(Object.keys(session).length, 0, 'Private windows still write nothing to session storage');
    // The dialog reloads after a full Undo, so Save is usable again.
    await waitFor(() => popup.el('save-btn').disabled === false, { label: 'save re-enabled' });
    assert.equal(popup.el('cancel-btn').textContent, 'Cancel');
  } finally {
    popup.restoreGlobals();
  }
});

test('Review #10: Undo right after Organize in a normal window works in the same dialog', async () => {
  const model = espressoModel();
  const session = {};
  const tabState = { current: { id: 14, url: ESPRESSO_PAGE.url, title: ESPRESSO_PAGE.title, incognito: false } };
  const popup = await openPopup({ model, session, tabState, domSignals: ESPRESSO_SIGNALS });
  try {
    await popup.loaded;
    const folderName = popup.el('cluster-name-input').value;
    await popup.el('cluster-select-all-btn').click();
    await popup.el('cluster-apply-btn').click();
    await waitFor(() => popup.el('cluster-undo-btn').hidden === false, { label: 'organize done' });
    assert.equal(popup.el('save-btn').disabled, true, 'Save is locked while the organized state is shown');

    await popup.el('cluster-undo-btn').click();
    await waitFor(() => /original positions/.test(popup.el('status-banner').textContent), { label: 'undo done' });
    assert.deepEqual(model.childTitles('1'), ORIGINAL_BAR);
    assert.equal(model.findByTitle(folderName), null);
    assert.equal(Object.keys(session[STORAGE_KEYS.CLUSTER_UNDO] || {}).length, 0);
    await waitFor(() => popup.el('save-btn').disabled === false, { label: 'dialog reloaded' });
    assert.equal(popup.el('cluster-apply-btn').hidden, false, 'cluster can be organized again after Undo');
  } finally {
    popup.restoreGlobals();
  }
});

// ---------------------------------------------------------------------------------------------
// Findings 11 and 13
// ---------------------------------------------------------------------------------------------
test('Review #11: the 500-site habit cap evicts the least recently used site', async () => {
  const { recordFeedbackBoost, loadFeedbackBoosts } = await import('../src/core/settings.js');
  const prevChrome = globalThis.chrome;
  const store = {};
  globalThis.chrome = {
    storage: {
      local: {
        async get(key) {
          const keys = [].concat(key);
          return Object.fromEntries(keys.map((k) => [k, store[k] === undefined ? undefined : structuredClone(store[k])]));
        },
        async set(obj) { for (const [k, v] of Object.entries(obj)) store[k] = structuredClone(v); }
      }
    }
  };
  try {
    for (let i = 0; i < 500; i++) await recordFeedbackBoost(`site${i}.test`, '10');
    await recordFeedbackBoost('site0.test', '10'); // site0 used again: now most recent
    await recordFeedbackBoost('site500.test', '10'); // 501st site forces one eviction
    const boosts = await loadFeedbackBoosts();
    assert.equal(Object.keys(boosts).length, 500);
    assert.ok(boosts['site0.test'], 'recently used site must survive');
    assert.equal(boosts['site0.test']['10'], 2);
    assert.equal(boosts['site1.test'], undefined, 'least recently used site is evicted');
    assert.ok(boosts['site500.test']);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('Review #13: header pill says "Built-in + model" once local-model results are shown', async () => {
  const model = createBookmarkModel([{ id: '20', title: 'Rust', children: [{ id: '21', title: 'Tokio guide', url: 'https://tokio.test/' }] }]);
  const tabState = { current: { id: 15, url: 'https://docs.test/axum', title: 'Axum Rust web framework', incognito: false } };
  const popup = await openPopup({
    model,
    session: {},
    tabState,
    localStore: { [STORAGE_KEYS.SETTINGS]: { engineMode: 'auto', provider: 'ollama', endpoint: 'http://localhost:11434' } },
    permissionsGranted: true,
    llmResponse: {
      ok: true,
      model: 'llama3.2:3b',
      elapsedMs: 900,
      suggestions: [{ id: '20', title: 'Rust', path: 'Bookmarks bar / Rust', confidence: 0.9, reason: 'Rust docs', source: 'llm' }],
      newFolder: null,
      cleanTitle: null
    }
  });
  try {
    await popup.loaded;
    await waitFor(() => popup.el('engine-meta').textContent.startsWith('llama3.2:3b'), { label: 'model reply' });
    assert.equal(popup.el('bookmark-state-pill').textContent, 'Built-in + model');
  } finally {
    popup.restoreGlobals();
  }
});

test('Review #3: journal entries from before this fix (no positions) still Undo by appending', async () => {
  const model = createBookmarkModel([
    { id: '701', title: 'Weather Radar', url: 'https://bar.test/w' },
    { id: '60', title: 'Old Folder', children: [{ id: '702', title: 'Legacy Item', url: 'https://bar.test/legacy' }] }
  ]);
  const pageUrl = 'https://legacy.test/page';
  const now = Date.now();
  const session = {
    [STORAGE_KEYS.CLUSTER_UNDO]: {
      'op-legacy': {
        opId: 'op-legacy', pageUrlHash: await sha32(pageUrl), folderId: '60', inFlight: false, rev: 1,
        createdAt: now, expiresAt: now + 600_000,
        items: [{ opId: 'op-legacy', id: '702', urlHash: await sha32('https://bar.test/legacy'), originalParentId: '1', destFolderId: '60', status: 'moved' }]
      }
    }
  };
  const tabState = { current: { id: 13, url: pageUrl, title: 'Legacy page', incognito: false } };
  const popup = await openPopup({ model, session, tabState });
  try {
    await popup.loaded;
    await popup.el('cluster-undo-btn').click();
    await waitFor(() => /Restored 1 bookmark/.test(popup.el('status-banner').textContent), { label: 'legacy undo' });
    assert.deepEqual(model.childTitles('1'), ['Weather Radar', 'Old Folder', 'Legacy Item']);
    assert.ok(model.findByTitle('Old Folder'), 'folders the op did not create are never removed');
  } finally {
    popup.restoreGlobals();
  }
});

// ---------------------------------------------------------------------------------------------
// Finding 4: stale load
// ---------------------------------------------------------------------------------------------
test('Review #4: a stale load never paints the previous page’s Undo card onto the refreshed page', async () => {
  const pageOne = 'https://one.test/page';
  const pageTwo = 'https://two.test/page';
  const movedUrl = 'https://loose.test/x';
  const model = createBookmarkModel([
    { id: '60', title: 'Cluster', children: [{ id: '201', title: 'Loose X', url: movedUrl }] }
  ]);
  const now = Date.now();
  const session = {
    [STORAGE_KEYS.CLUSTER_UNDO]: {
      op1: {
        opId: 'op1', pageUrlHash: await sha32(pageOne), folderId: '60', inFlight: false, rev: 1,
        createdAt: now, expiresAt: now + 600_000,
        items: [{ opId: 'op1', id: '201', urlHash: await sha32(movedUrl), originalParentId: '1', destFolderId: '60', status: 'moved' }]
      }
    }
  };
  const tabState = { current: { id: 7, url: pageOne, title: 'Page one', incognito: false } };
  const popup = await openPopup({ model, session, tabState, sessionDelayMs: 150 });
  try {
    await waitFor(() => popup.el('url-host').textContent.includes(pageOne), { label: 'load #1 rendering' });
    // Load #1 is now waiting on the slow journal read. The tab navigates and Refresh starts
    // load #2 (the click handler is invoked directly; in the UI it sits behind the drift banner).
    tabState.current = { id: 7, url: pageTwo, title: 'Page two', incognito: false };
    await popup.el('route-refresh-btn').click();
    await popup.loaded;
    await waitFor(() => popup.el('url-host').textContent.includes(pageTwo), { label: 'load #2 rendering' });
    await new Promise((r) => setTimeout(r, 400));

    assert.equal(popup.el('cluster-card').hidden, true, 'page two must not show page one’s Undo card');
    assert.equal(popup.el('cluster-undo-btn').hidden, true);
  } finally {
    popup.restoreGlobals();
  }
});

// ---------------------------------------------------------------------------------------------
// Finding 12: suggestion chips are a single-choice radio group
// ---------------------------------------------------------------------------------------------
test('Review #12: suggestion chips form a keyboard radio group with declared shortcuts', async () => {
  const model = createBookmarkModel([
    { id: '30', title: 'Rust', children: [
      { id: '31', title: 'Tokio runtime guide', url: 'https://tokio.test/guide' },
      { id: '32', title: 'Async Rust book', url: 'https://rust.test/async' }
    ] },
    { id: '40', title: 'Backend', children: [
      { id: '41', title: 'HTTP server patterns', url: 'https://backend.test/http' },
      { id: '42', title: 'REST API design', url: 'https://backend.test/rest' }
    ] },
    { id: '50', title: 'Recipes', children: [{ id: '51', title: 'Sourdough guide', url: 'https://food.test/bread' }] }
  ]);
  const tabState = { current: { id: 20, url: 'https://docs.test/tokio-http', title: 'Tokio HTTP server guide', incognito: false } };
  const popup = await openPopup({ model, session: {}, tabState });
  try {
    await popup.loaded;
    const list = popup.el('suggestions-list');
    const chips = () => list.querySelectorAll('.suggestion-chip');
    assert.ok(chips().length >= 2, 'fixture must produce at least two suggestions');
    chips().forEach((chip, i) => {
      assert.equal(chip.getAttribute('role'), 'radio');
      assert.equal(chip.getAttribute('aria-keyshortcuts'), String(i + 1));
      assert.equal(chip.getAttribute('aria-pressed'), null, 'toggle semantics removed');
    });
    assert.equal(chips().filter((c) => c.tabIndex === 0).length, 1, 'exactly one chip is a Tab stop');

    const expectSelected = (index) => {
      chips().forEach((chip, i) => {
        assert.equal(chip.getAttribute('aria-checked'), String(i === index), `chip ${i} aria-checked`);
        assert.equal(chip.tabIndex, i === index ? 0 : -1, `chip ${i} tabIndex`);
      });
      assert.equal(popup.el('folder-select').value, chips()[index].dataset.folderId, 'destination follows the radio');
      assert.equal(globalThis.document.activeElement, chips()[index], 'focus stays in the group');
    };

    chips()[0].focus();
    await list.dispatch({ type: 'keydown', key: 'ArrowDown' });
    expectSelected(1);
    await list.dispatch({ type: 'keydown', key: 'Home' });
    expectSelected(0);
    await list.dispatch({ type: 'keydown', key: 'ArrowUp' });
    expectSelected(chips().length - 1);
    await list.dispatch({ type: 'keydown', key: 'End' });
    expectSelected(chips().length - 1);
  } finally {
    popup.restoreGlobals();
  }
});

// ---------------------------------------------------------------------------------------------
// Finding 8: schemeless links and email addresses never reach the local model
// ---------------------------------------------------------------------------------------------
test('Review #8: redaction removes schemeless link paths and email addresses, keeps ordinary prose', async () => {
  const { redactTextForLlm, buildClassificationPrompt, normalizeLlmSuggestion } = await import('../src/core/local-llm.js');

  const leaks = [
    ['Reset link: example.com/reset?token=SECRET_A1', 'Reset link: example.com'],
    ['See docs.google.com/document/d/SECRET_A2/edit', 'See docs.google.com'],
    ['Mirror at cdn.example.net:8443/assets?key=SECRET_A3 (fallback)', 'Mirror at cdn.example.net (fallback)'],
    ['Open app.example.io#/settings/SECRET_A4', 'Open app.example.io'],
    ['Contact jane.doe@corp.example for access', 'Contact [redacted-email] for access'],
    ['Email: first.last+tag@mail.example.co.uk.', 'Email: [redacted-email].']
  ];
  for (const [input, expected] of leaks) {
    assert.equal(redactTextForLlm(input, 220), expected, input);
  }

  const keep = [
    'UI/UX Design in Bookmarks Bar / Dev / Rust',
    'Docs live at docs.rs and crates.io today',
    'Python 3.12/3.13 release notes',
    'tokio-rs/axum — Ergonomic Rust web framework',
    'Hello @user on X',
    'std::vec Guide'
  ];
  for (const text of keep) {
    assert.equal(redactTextForLlm(text, 220), text, `must stay intact: ${text}`);
  }

  // End to end: nothing secret survives into the serialized prompt, in either context mode.
  const folders = [{ id: '10', title: 'Rust', path: 'Bookmarks Bar / Rust', writable: true, isRootContainer: false, directBookmarkCount: 1,
    bookmarks: [{ title: 'Owner bob@corp.example notes' }] }];
  for (const sendExtendedContext of [false, true]) {
    const { messages } = buildClassificationPrompt({
      page: {
        url: 'https://news.example/story',
        title: 'Invite: example.com/join?code=SECRET_B1',
        description: 'Questions? ask alice@corp.example',
        headings: ['Mirror cdn.example.net/x?sig=SECRET_B2'],
        snippet: 'Token page portal.example/reset#SECRET_B3 here'
      },
      folders,
      tier1Result: { allScored: [{ id: '10' }] },
      defaultRootId: '10',
      sendExtendedContext
    });
    const body = JSON.stringify(messages);
    assert.doesNotMatch(body, /SECRET_B|alice@|bob@/, `prompt leaked (extended=${sendExtendedContext})`);
  }

  // Model output carrying a bare link or an email is not offered as a folder name or clean title.
  const keyToFolder = new Map([['f0', folders[0]]]);
  const normalized = normalizeLlmSuggestion({
    rankedFolders: [{ key: 'f0', confidence: 0.9, reason: 'Rust' }],
    newFolder: { shouldCreate: true, name: 'example.com/admin', parentKey: 'f0', reason: 'x' },
    cleanTitle: 'Contact jane@corp.example'
  }, keyToFolder, 'f0', folders);
  assert.equal(normalized.newFolder, null);
  assert.equal(normalized.cleanTitle, null);
});

// ---------------------------------------------------------------------------------------------
// Finding 14: behaviour tests replacing popup source-text assertions
// ---------------------------------------------------------------------------------------------
test('Review #14: a right-click review window refreshes in place after its single-use token is spent', async () => {
  const model = createBookmarkModel([{ id: '20', title: 'News', children: [] }]);
  const session = {
    [STORAGE_KEYS.REVIEW_HANDLES]: { tok123: { tabId: 7, windowId: 1, incognito: false, expiresAt: Date.now() + 30_000 } }
  };
  const tabState = { current: { id: 7, url: 'https://news.test/a', title: 'Story A', incognito: false } };
  const popup = await openPopup({ model, session, tabState, search: '?reviewToken=tok123' });
  try {
    await popup.loaded;
    assert.match(popup.el('url-host').textContent, /news\.test\/a/);
    assert.deepEqual(session[STORAGE_KEYS.REVIEW_HANDLES], {}, 'token is consumed on first use');

    // The tab moves on; Refresh must reload in place (the token is gone, so a page reload would fail).
    tabState.current = { id: 7, url: 'https://news.test/b', title: 'Story B', incognito: false };
    await popup.el('route-refresh-btn').click();
    await waitFor(() => popup.el('url-host').textContent.includes('news.test/b'), { label: 'refreshed view' });
    assert.equal(popup.el('error-banner').hidden, true, 'no "review session expired" error');
  } finally {
    popup.restoreGlobals();
  }
});

test('Review #14: the drift guard also protects file:// pages whose URL becomes unreadable', async () => {
  const model = createBookmarkModel([{ id: '20', title: 'Notes', children: [] }]);
  const tabState = { current: { id: 9, url: 'file:///Users/me/notes/plan.html', title: 'Plan', incognito: false } };
  const popup = await openPopup({ model, session: {}, tabState });
  try {
    await popup.loaded;
    // The tab navigates somewhere the extension cannot read: tabs.get now has no URL.
    tabState.current = { id: 9, url: '', title: '', incognito: false };
    await popup.el('bookmark-form').requestSubmit();
    assert.equal(popup.el('route-change-banner').hidden, false, 'Save must stop and ask');
    assert.equal(model.log.filter((e) => e.op === 'create').length, 0);
  } finally {
    popup.restoreGlobals();
  }
});
