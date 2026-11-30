const R = `${import.meta.dirname}/../../../src/core/`;
const { detectLooseCluster } = await import(R + 'ranker.js');
const { flattenBookmarkTree } = await import(R + 'bookmark-tree.js');
function tree(loose) {
  let id = 100;
  return [{ id: '0', title: '', children: [
    { id: '1', parentId: '0', title: 'Bookmarks bar', folderType: 'bookmarks-bar', children: loose.map(([t, u]) => ({ id: String(id++), parentId: '1', title: t, url: u })) },
  ]}];
}
const cases = [
  ['Hiking trails', [['Hiking trails near me', 'https://a.test/1'], ['Hiking trails map', 'https://b.test/2']]],
  ['Baking bread', [['Baking bread basics', 'https://a.test/1'], ['Baking bread at home', 'https://b.test/2']]],
  ['Horror movies', [['Horror movies list', 'https://a.test/1'], ['Best horror movies', 'https://b.test/2']]],
  ['Kubernetes networking', [['Kubernetes networking deep dive', 'https://a.test/1'], ['Kubernetes networking basics', 'https://b.test/2']]],
  ['Shared expenses tracker', [['Shared expenses app', 'https://a.test/1'], ['Shared expenses spreadsheet', 'https://b.test/2']]],
  ['TV series reviews', [['TV series to watch', 'https://a.test/1'], ['Best TV series', 'https://b.test/2']]],
];
for (const [page, loose] of cases) {
  const { looseBookmarks, defaultRootId } = flattenBookmarkTree(tree(loose));
  const cl = detectLooseCluster({ title: page, url: 'https://page.test/x', headings: [] }, looseBookmarks, defaultRootId);
  console.log(JSON.stringify(page).padEnd(28), '=> suggested new folder:', cl ? JSON.stringify(cl.suggestedName) : null);
}
