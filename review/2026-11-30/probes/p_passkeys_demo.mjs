// Re-runs the shipped POC scenario: seed.json bookmarks + passkeys fixture page -> cluster folder name.
import fs from 'node:fs';
const ROOT = `${import.meta.dirname}/../../..`;
const { detectLooseCluster } = await import(`${ROOT}/src/core/ranker.js`);
const { flattenBookmarkTree } = await import(`${ROOT}/src/core/bookmark-tree.js`);
const seed = JSON.parse(fs.readFileSync(`${ROOT}/poc/seed.json`, 'utf8'));
let id = 100;
const conv = (n, parentId) => {
  const nid = String(id++);
  return n.type === 'folder'
    ? { id: nid, parentId, title: n.title, children: n.children.map((c) => conv(c, nid)) }
    : { id: nid, parentId, title: n.title, url: n.url };
};
const tree = [{ id: '0', title: '', children: [
  { id: '1', parentId: '0', title: 'Bookmarks bar', folderType: 'bookmarks-bar', children: seed.bookmarksBar.map((n) => conv(n, '1')) },
  { id: '2', parentId: '0', title: 'Other bookmarks', folderType: 'other', children: seed.otherBookmarks.map((n) => conv({ ...n, type: 'bookmark' }, '2')) }
] }];
const html = fs.readFileSync(`${ROOT}/poc/fixtures/passkeys-guide.html`, 'utf8');
const text = (s) => s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const page = {
  url: 'http://127.0.0.1:41731/passkeys-guide',
  title: text(html.match(/<title>([\s\S]*?)<\/title>/)[1]),
  description: (html.match(/<meta name="description" content="([^"]*)"/) || [])[1] || '',
  headings: [...html.matchAll(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/g)].map((m) => text(m[1])).slice(0, 6),
  snippet: ''
};
const { looseBookmarks, defaultRootId } = flattenBookmarkTree(tree);
const cl = detectLooseCluster(page, looseBookmarks, defaultRootId);
console.log('page title:', page.title);
console.log('cluster folder name:', JSON.stringify(cl?.suggestedName), '| items:', cl?.matchingBookmarks.map((b) => b.title));
