import { makeEnv, sha32 } from './harness.mjs';
const url1 = 'https://a.example/page-one';
const url2 = 'https://b.example/page-two';
const movedUrl = 'https://loose.example/x';
const tree = [{ id: '0', title: '', children: [{ id: '1', parentId: '0', title: 'Bookmarks bar', folderType: 'bookmarks-bar', children: [
  { id: '60', parentId: '1', title: 'Cluster', children: [{ id: '201', parentId: '60', title: 'Loose X', url: movedUrl }] }
] }] }];
const now = Date.now();
const sessionBacking = { bp_cluster_undo_v1: { op1: { opId: 'op1', pageUrlHash: sha32(url1), folderId: '60', inFlight: false, rev: 1, createdAt: now, expiresAt: now + 600000,
  items: [{ opId: 'op1', id: '201', urlHash: sha32(movedUrl), originalParentId: '1', destFolderId: '60', status: 'moved' }] } } };
const tabs = { current: { id: 7, url: url1, title: 'Page one', incognito: false } };
const env = makeEnv({ tabs, executeScriptUrl: () => tabs.current.url, tree, sessionBacking, sessionDelayMs: 250 });
await import(`${import.meta.dirname}/../../../src/popup/popup.js?t=${Date.now()}`);
const load1 = Promise.all(env.docListeners.map((fn) => fn()));
await env.sleep(60);                       // load #1 is now inside restoreRecoverableUndoState (slow session read)
tabs.current = { id: 7, url: url2, title: 'Page two', incognito: false };   // tab navigates
await env.byId.get('route-refresh-btn').click();                             // user clicks Refresh -> load #2
await load1; await env.sleep(800);
const b = env.byId;
console.log('popup now shows URL:', b.get('url-host').textContent);
console.log('cluster card visible:', !b.get('cluster-card').hidden, '| title:', JSON.stringify(b.get('cluster-title').textContent), '| undo visible:', !b.get('cluster-undo-btn').hidden);
process.exit(0);
