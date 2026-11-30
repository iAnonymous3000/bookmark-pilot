/**
 * Behaviour tests for the background service worker. These replace earlier assertions that only
 * regex-matched the worker's source text: here the real module runs, its events are driven, and
 * the observable effects (windows opened, storage written, requests aborted, ports refused) are
 * checked.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EXTENSION_ID, extensionUrl, jsonResponse, loadServiceWorker, makePort, waitFor } from './helpers/sw-harness.mjs';

const MENU_ID = 'bookmark-pilot-review-save';
const LOCAL_MODEL_SETTINGS = {
  engineMode: 'auto',
  provider: 'ollama',
  endpoint: 'http://localhost:11434',
  model: 'llama3.2:3b',
  sendExtendedContext: false
};
const REFINE_MESSAGE = {
  type: 'REFINE_WITH_LLM',
  tabId: 7,
  incognito: false,
  page: { url: 'https://docs.test/rust', title: 'Async Rust with Tokio', description: '', headings: [] },
  folders: [{ id: '10', title: 'Rust', path: 'Bookmarks Bar / Rust', writable: true, isRootContainer: false, directBookmarkCount: 1, bookmarks: [] }],
  tier1Result: { allScored: [{ id: '10', confidence: 0.5 }] },
  defaultRootId: '10'
};
const TAGS = { models: [{ name: 'llama3.2:3b', size: 2e9 }, { name: 'qwen2.5:3b', size: 1.9e9 }] };

test('Worker: only the popup may open the inference port; only Settings may run model tests', async () => {
  const sw = await loadServiceWorker({ settings: LOCAL_MODEL_SETTINGS, granted: false });
  try {
    const connect = (port) => {
      for (const fn of sw.listeners['runtime.onConnect']) fn(port);
      return port.disconnected;
    };
    assert.equal(connect(makePort({ url: extensionUrl('src/popup/popup.html') })), false, 'toolbar popup');
    assert.equal(connect(makePort({ url: extensionUrl('src/popup/popup.html?reviewToken=abc') })), false, 'fallback review window');
    assert.equal(connect(makePort({ url: extensionUrl('src/options/options.html') })), true, 'Settings may not refine');
    assert.equal(connect(makePort({ url: 'https://evil.test/src/popup/popup.html' })), true, 'web page');
    assert.equal(connect(makePort({ url: extensionUrl('src/popup/popup.html'), id: 'otherextensionid' })), true, 'other extension');

    const testMsg = { type: 'TEST_AND_LIST_LOCAL_MODELS', settings: { provider: 'ollama', endpoint: 'http://localhost:11434', model: '' } };
    // A Settings tab carries sender.tab and must still be accepted (it then reports missing permission).
    const fromOptions = await sw.sendMessage(testMsg, { id: EXTENSION_ID, url: extensionUrl('src/options/options.html'), tab: { id: 3 } });
    assert.notEqual(fromOptions.error, 'Unauthorized sender.');
    assert.equal(fromOptions.needsPermission, true);
    for (const sender of [
      { id: EXTENSION_ID, url: extensionUrl('src/popup/popup.html') },
      { id: EXTENSION_ID, url: 'https://evil.test/options.html', tab: { id: 4 } },
      { id: 'otherextensionid', url: extensionUrl('src/options/options.html') }
    ]) {
      assert.equal((await sw.sendMessage(testMsg, sender)).error, 'Unauthorized sender.', sender.url);
    }
  } finally {
    sw.restore();
  }
});

test('Worker: right-click fallback window carries only an opaque token; Private tabs fail closed', async () => {
  const sensitiveTab = {
    id: 5,
    windowId: 2,
    incognito: false,
    url: 'https://bank.test/statement?account=SECRET_ACCT',
    title: 'Private statement for Jane'
  };

  // Normal tab: one popup window, URL contains only a random review token.
  let sw = await loadServiceWorker();
  try {
    await sw.emit('contextMenus.onClicked', { menuItemId: MENU_ID }, sensitiveTab);
    assert.equal(sw.windowsCreated.length, 1);
    const url = sw.windowsCreated[0].url;
    assert.match(url, new RegExp(`^chrome-extension://${EXTENSION_ID}/src/popup/popup\\.html\\?reviewToken=[0-9a-f-]{36}$`));
    const handles = Object.values(sw.stores.session.bp_review_handles_v1 || {});
    assert.equal(handles.length, 1);
    assert.deepEqual(Object.keys(handles[0]).sort(), ['expiresAt', 'incognito', 'tabId', 'windowId']);
    assert.equal(handles[0].tabId, 5);
    assert.doesNotMatch(JSON.stringify(sw.stores.session) + url, /bank\.test|SECRET_ACCT|Jane/);
  } finally {
    sw.restore();
  }

  // Private tab: nothing opened, nothing stored.
  sw = await loadServiceWorker();
  try {
    await sw.emit('contextMenus.onClicked', { menuItemId: MENU_ID }, { ...sensitiveTab, incognito: true });
    assert.equal(sw.windowsCreated.length, 0);
    assert.deepEqual(sw.stores.session, {});
  } finally {
    sw.restore();
  }

  // Window creation fails: the handle it stored is removed again.
  sw = await loadServiceWorker({ createWindow: async () => { throw new Error('No windows allowed'); } });
  const prevError = console.error;
  console.error = () => {};
  try {
    await sw.emit('contextMenus.onClicked', { menuItemId: MENU_ID }, sensitiveTab);
    assert.equal(sw.windowsCreated.length, 1);
    assert.deepEqual(sw.stores.session.bp_review_handles_v1 || {}, {});
  } finally {
    console.error = prevError;
    sw.restore();
  }

  // openPopup works: no fallback window at all.
  sw = await loadServiceWorker({ openPopup: async () => {} });
  try {
    await sw.emit('contextMenus.onClicked', { menuItemId: MENU_ID }, sensitiveTab);
    assert.equal(sw.windowsCreated.length, 0);
  } finally {
    sw.restore();
  }
});

test('Worker: turning refinement off mid-request aborts the in-flight model call', async () => {
  let chatSignal = null;
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/api/tags')) return jsonResponse(TAGS);
    chatSignal = init.signal;
    return new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    });
  };
  const sw = await loadServiceWorker({ settings: LOCAL_MODEL_SETTINGS, tabs: { 7: { id: 7, incognito: false } }, fetchImpl });
  try {
    const port = makePort({ url: extensionUrl('src/popup/popup.html') });
    for (const fn of sw.listeners['runtime.onConnect']) fn(port);
    port.send(REFINE_MESSAGE);
    await waitFor(() => chatSignal !== null, { label: 'model request started' });

    // An unrelated settings change must not cancel anything.
    await sw.emit('storage.onChanged', {
      bp_settings_v1: { oldValue: LOCAL_MODEL_SETTINGS, newValue: { ...LOCAL_MODEL_SETTINGS, suggestCleanTitle: false } }
    }, 'local');
    assert.equal(chatSignal.aborted, false);

    await sw.emit('storage.onChanged', {
      bp_settings_v1: { oldValue: LOCAL_MODEL_SETTINGS, newValue: { ...LOCAL_MODEL_SETTINGS, engineMode: 'local-only' } }
    }, 'local');
    await waitFor(() => port.received.length > 0, { label: 'popup told about cancellation' });
    assert.equal(chatSignal.aborted, true);
    assert.equal(port.received[0].ok, false);
    assert.equal(port.received[0].cancelled, true);
  } finally {
    sw.restore();
  }
});

test('Worker: changing the model or revoking permission before the POST sends nothing to the server', async () => {
  for (const scenario of ['model-changed', 'permission-revoked']) {
    let chatCalls = 0;
    let sw;
    const fetchImpl = async (url) => {
      if (String(url).endsWith('/api/tags')) {
        // The user edits Settings while model discovery is still running.
        if (scenario === 'model-changed') sw.stores.local.bp_settings_v1 = { ...LOCAL_MODEL_SETTINGS, model: 'qwen2.5:3b' };
        else sw.permissionState.granted = false;
        return jsonResponse(TAGS);
      }
      chatCalls++;
      return jsonResponse({ message: { content: '{}' }, done_reason: 'stop' });
    };
    sw = await loadServiceWorker({ settings: LOCAL_MODEL_SETTINGS, tabs: { 7: { id: 7, incognito: false } }, fetchImpl });
    try {
      const port = makePort({ url: extensionUrl('src/popup/popup.html') });
      for (const fn of sw.listeners['runtime.onConnect']) fn(port);
      port.send(REFINE_MESSAGE);
      await waitFor(() => port.received.length > 0, { label: `${scenario} result` });
      assert.equal(chatCalls, 0, `${scenario}: no content POST`);
      assert.equal(port.received[0].ok, false);
      if (scenario === 'model-changed') {
        assert.match(port.received[0].error, /settings changed/i);
      } else {
        assert.equal(port.received[0].disabled, true);
        assert.equal(sw.stores.local.bp_settings_v1.engineMode, 'local-only', 'falls back to built-in only');
      }
    } finally {
      sw.restore();
    }
  }
});

test('Worker: Private tabs never reach the model server', async () => {
  let fetchCalls = 0;
  const sw = await loadServiceWorker({
    settings: LOCAL_MODEL_SETTINGS,
    tabs: { 7: { id: 7, incognito: true } },
    fetchImpl: async () => { fetchCalls++; return jsonResponse(TAGS); }
  });
  try {
    const port = makePort({ url: extensionUrl('src/popup/popup.html') });
    for (const fn of sw.listeners['runtime.onConnect']) fn(port);
    port.send({ ...REFINE_MESSAGE, incognito: false }); // even if the popup claims otherwise
    await waitFor(() => port.received.length > 0, { label: 'private refusal' });
    assert.equal(port.received[0].ok, false);
    assert.equal(fetchCalls, 0);
  } finally {
    sw.restore();
  }
});
