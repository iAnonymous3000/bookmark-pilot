import { makeEnv } from './harness.mjs';
const tabUrl = 'https://news.example/story#:~:text=quoted%20line';
const pageHref = 'https://news.example/story'; // what location.href reports (directive stripped)
const tree = [{ id: '0', title: '', children: [{ id: '1', parentId: '0', title: 'Bookmarks bar', folderType: 'bookmarks-bar', children: [{ id: '20', parentId: '1', title: 'News', children: [] }] }] }];
const env = makeEnv({ tabs: { current: { id: 7, url: tabUrl, title: 'Story', incognito: false } }, executeScriptUrl: () => pageHref, tree });
await import(`${import.meta.dirname}/../../../src/popup/popup.js?t=${Date.now()}`);
for (const fn of env.docListeners) await fn();
const b = env.byId;
for (let attempt = 1; attempt <= 2; attempt++) {
  await b.get('save-btn').click(); await b.get('bookmark-form').requestSubmit(); await env.sleep(30);
  console.log(`Save attempt ${attempt}: bookmarks created=${env.created.length}, drift banner shown=${!b.get('route-change-banner').hidden}, text="${b.get('route-change-text').textContent.slice(0, 60)}…"`);
  if (attempt === 1) { await b.get('route-refresh-btn').click(); await env.sleep(30); console.log('  clicked Refresh -> banner hidden again:', b.get('route-change-banner').hidden); }
}
await b.get('route-keep-btn').click(); await env.sleep(30);
console.log(`After "Save original URL": created=${env.created.length}, saved url=${env.created[0]?.url}`);
process.exit(0);
