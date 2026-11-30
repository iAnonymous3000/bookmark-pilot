const R = `${import.meta.dirname}/../../../src/core/`;
const { flattenBookmarkTree, findExactBookmarks, findNearBookmarks } = await import(R + 'bookmark-tree.js');
const { rankFoldersLocally, detectLooseCluster, suggestLocalNewFolder } = await import(R + 'ranker.js');
const words = 'rust tokio axum python django recipe espresso travel kyoto finance taxes budget design figma react node docker kubernetes hiking camera lens guitar chess history physics'.split(' ');
let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const pick = () => words[Math.floor(rnd() * words.length)];
function build(nFolders, nBm, nLoose) {
  let id = 10; const bar = { id: '1', parentId: '0', title: 'Bookmarks bar', folderType: 'bookmarks-bar', children: [] };
  const folders = [];
  for (let f = 0; f < nFolders; f++) { const fo = { id: String(id++), parentId: '1', title: `${pick()} ${pick()}`, children: [] }; folders.push(fo); bar.children.push(fo); }
  for (let b = 0; b < nBm; b++) { const fo = folders[Math.floor(rnd() * folders.length)]; fo.children.push({ id: String(id++), parentId: fo.id, title: `${pick()} ${pick()} ${pick()} guide ${b}`, url: `https://${pick()}.example${b % 50}.com/${pick()}/${b}` }); }
  for (let l = 0; l < nLoose; l++) bar.children.push({ id: String(id++), parentId: '1', title: `${pick()} ${pick()} notes ${l}`, url: `https://loose${l}.test/${pick()}` });
  return [{ id: '0', title: '', children: [bar, { id: '2', parentId: '0', title: 'Other bookmarks', folderType: 'other', children: [] }] }];
}
const page = { title: 'Tokio and Axum: building async Rust web services', url: 'https://docs.rs/axum/latest/axum/', description: 'Async rust web framework built on tokio', headings: ['Axum', 'Routing', 'Middleware with tower'], snippet: 'Axum is a web application framework that focuses on ergonomics and modularity. '.repeat(10), keywords: 'rust,axum' };
for (const [nF, nB, nL] of [[100, 2000, 200], [500, 10000, 2000], [2000, 30000, 5000]]) {
  const t = build(nF, nB, nL);
  const t0 = performance.now();
  const flat = flattenBookmarkTree(t);
  const t1 = performance.now();
  findExactBookmarks(flat.folders, page.url); findNearBookmarks(flat.folders, page.url);
  const tier1 = rankFoldersLocally(page, flat.folders, {});
  const t2 = performance.now();
  suggestLocalNewFolder(page, flat.folders, flat.defaultRootId, tier1);
  detectLooseCluster(page, flat.looseBookmarks, flat.defaultRootId);
  const t3 = performance.now();
  console.log(`${nF} folders / ${nB} bm / ${nL} loose: flatten ${(t1-t0).toFixed(1)}ms, rank ${(t2-t1).toFixed(1)}ms, newfolder+cluster ${(t3-t2).toFixed(1)}ms, total ${(t3-t0).toFixed(1)}ms`);
}
