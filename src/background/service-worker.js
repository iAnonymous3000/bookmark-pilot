/**
 * Bookmark Pilot — Manifest V3 Background Service Worker.
 *
 * Security & privacy invariants:
 * - Zero unattributed bookmark creation/move listeners.
 * - Right-click opens review UI via chrome.action.openPopup(); fails closed on Private/Tor tabs;
 *   ordinary fallback stores ONLY { tabId, windowId, expiresAt } under an opaque expiring session token
 *   and deletes the token immediately if window creation fails.
 * - Watches storage and permission changes to immediately abort in-flight inference ports and
 *   revalidates live consent + extended-context right before every content-bearing POST.
 * - Shares the exact canonical local-model resolver across Test and Inference.
 */

import { listLocalModels, testModelClassification, refineWithLocalLLM } from '../core/local-llm.js';
import {
  DEFAULT_SETTINGS,
  STORAGE_KEYS,
  hasLocalhostPermission,
  loadSettings,
  saveSettings,
  pruneRemovedFolderIds,
  validateLocalEndpoint
} from '../core/settings.js';
import { storeReviewHandle, deleteReviewHandle } from '../core/session-store.js';

const CONTEXT_MENU_ID = 'bookmark-pilot-review-save';

// Ephemeral in-memory registry of active inference & test AbortControllers so consent revocation
// or settings edits immediately cancel pending daemon requests.
const activeInferenceControllers = new Set();
let activeTestController = null;

function abortAllActiveInference() {
  for (const ctrl of activeInferenceControllers) {
    try {
      ctrl.abort();
    } catch {
      // Ignore
    }
  }
  activeInferenceControllers.clear();
  activeTestController = null;
}

export function isAuthorizedSender(sender, allowedPaths) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  const senderUrl = String(sender.url || '');
  if (!senderUrl) return false;

  for (const relPath of allowedPaths) {
    const base = chrome.runtime.getURL(relPath);
    if (senderUrl === base || senderUrl.startsWith(`${base}?`) || senderUrl.startsWith(`${base}#`)) {
      return true;
    }
  }
  return false;
}

chrome.runtime.onInstalled.addListener(async (details) => {
  try {
    if (details.reason === 'install') {
      const existing = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
      if (!existing?.[STORAGE_KEYS.SETTINGS]) {
        await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: DEFAULT_SETTINGS });
      }
    }

    await chrome.contextMenus.removeAll();
    chrome.contextMenus.create(
      {
        id: CONTEXT_MENU_ID,
        title: 'Save with Bookmark Pilot…',
        contexts: ['page']
      },
      () => {
        void chrome.runtime.lastError;
      }
    );
  } catch (err) {
    console.error('Bookmark Pilot install error:', err);
  }
});

// Prune deleted folders from previously consented local learning data only.
chrome.bookmarks.onRemoved.addListener(async (id, removeInfo) => {
  try {
    const removedIds = new Set();
    const stack = removeInfo?.node ? [removeInfo.node] : [];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || node.url) continue;
      removedIds.add(String(node.id));
      for (const child of node.children || []) {
        if (!child.url) stack.push(child);
      }
    }
    if (removedIds.size === 0 && !removeInfo?.node) {
      removedIds.add(String(id));
    }
    if (removedIds.size > 0) {
      await pruneRemovedFolderIds(removedIds);
    }
  } catch {
    // Non-fatal
  }
});

// Watch consent/settings changes: if user turns refinement off, switches endpoint, or disables
// extended context while a request is in flight, immediately abort pending inference.
if (chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes[STORAGE_KEYS.SETTINGS]) return;
    const prev = changes[STORAGE_KEYS.SETTINGS].oldValue || {};
    const next = changes[STORAGE_KEYS.SETTINGS].newValue || {};
    if (
      next.engineMode !== 'auto' ||
      next.endpoint !== prev.endpoint ||
      next.provider !== prev.provider ||
      next.model !== prev.model ||
      (prev.sendExtendedContext && !next.sendExtendedContext)
    ) {
      abortAllActiveInference();
    }
  });
}

// If optional host permission is revoked externally, abort pending inference & persist local-only.
if (chrome.permissions?.onRemoved) {
  chrome.permissions.onRemoved.addListener(async () => {
    abortAllActiveInference();
    try {
      const settings = await loadSettings();
      if (settings.engineMode === 'auto') {
        const stillPermitted = await hasLocalhostPermission(settings.endpoint);
        if (!stillPermitted) {
          await saveSettings({ engineMode: 'local-only' });
        }
      }
    } catch {
      // Non-fatal
    }
  });
}

// Right-click page menu: open toolbar review popup; fail closed on Private/Tor windows.
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_ID) return;

  try {
    if (typeof chrome.action.openPopup === 'function') {
      const hasValidWindow = typeof tab?.windowId === 'number' && tab.windowId >= 0;
      await chrome.action.openPopup(hasValidWindow ? { windowId: tab.windowId } : undefined);
      return;
    }
  } catch {
    // Fall through ONLY for ordinary non-private tabs
  }

  if (!tab || tab.incognito || typeof tab.id !== 'number') {
    return;
  }

  let token = null;
  try {
    token = await storeReviewHandle(tab);
    const popupUrl = chrome.runtime.getURL(`src/popup/popup.html?reviewToken=${encodeURIComponent(token)}`);
    await chrome.windows.create({
      url: popupUrl,
      type: 'popup',
      width: 440,
      height: 640
    });
  } catch (err) {
    // Clean up abandoned handle immediately on window creation failure
    await deleteReviewHandle(token);
    console.error('Could not open Bookmark Pilot review window:', err);
  }
});

async function isTargetTabPrivate(tabId, sender) {
  if (sender?.tab?.incognito) return true;
  if (typeof tabId !== 'number') return true;
  try {
    const liveTab = await chrome.tabs.get(tabId);
    return Boolean(!liveTab || liveTab.incognito);
  } catch {
    return true;
  }
}

// Port-based cancellable inference channel: authorized exclusively for src/popup/popup.html.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'llm-refine') return;
  if (!isAuthorizedSender(port.sender, ['src/popup/popup.html'])) {
    port.disconnect();
    return;
  }

  let activeController = null;
  let disconnected = false;

  const cleanupController = (ctrl) => {
    if (ctrl) activeInferenceControllers.delete(ctrl);
    if (activeController === ctrl) activeController = null;
  };

  port.onDisconnect.addListener(() => {
    disconnected = true;
    if (activeController) {
      activeController.abort();
      cleanupController(activeController);
    }
  });

  port.onMessage.addListener((message) => {
    if (!message || message.type !== 'REFINE_WITH_LLM') return;

    (async () => {
      if (activeController) {
        activeController.abort();
        cleanupController(activeController);
      }
      const controller = new AbortController();
      activeController = controller;
      activeInferenceControllers.add(controller);

      const safePost = (payload) => {
        if (disconnected || activeController !== controller) return;
        try {
          port.postMessage(payload);
        } catch {
          disconnected = true;
        }
      };

      try {
        const isPrivate =
          Boolean(message.incognito) || (await isTargetTabPrivate(message.tabId, port.sender));
        if (isPrivate) {
          safePost({
            ok: false,
            error: 'Local server inference is disabled in Private windows.'
          });
          return;
        }

        const settings = await loadSettings();
        if (settings.engineMode !== 'auto') {
          safePost({
            ok: false,
            disabled: true,
            error: 'Local server refinement is turned off in Settings.'
          });
          return;
        }

        const endpointCheck = validateLocalEndpoint(settings.endpoint, settings.provider);
        if (!endpointCheck.ok) {
          safePost({ ok: false, error: endpointCheck.error });
          return;
        }

        const permitted = await hasLocalhostPermission(endpointCheck.normalized);
        if (!permitted) {
          await saveSettings({ engineMode: 'local-only' });
          safePost({
            ok: false,
            needsPermission: true,
            error: 'Local server host permission is not granted.'
          });
          return;
        }

        const expectedRawModel = String(settings.model || '').trim();

        // Revalidate live consent, endpoint, provider, configured model, permission, and
        // extended-context flag immediately before EVERY content-bearing POST (including retries).
        const recheckConsent = async (resolvedEndpoint, resolvedProvider) => {
          if (disconnected || controller.signal.aborted) {
            return { ok: false, cancelled: true, error: 'Cancelled.' };
          }
          const fresh = await loadSettings();
          if (fresh.engineMode !== 'auto') {
            return { ok: false, disabled: true, error: 'Local server refinement was turned off.' };
          }
          const freshCheck = validateLocalEndpoint(fresh.endpoint, fresh.provider);
          const freshRawModel = String(fresh.model || '').trim();
          if (
            !freshCheck.ok ||
            freshCheck.normalized !== resolvedEndpoint ||
            fresh.provider !== resolvedProvider ||
            freshRawModel !== expectedRawModel
          ) {
            return { ok: false, cancelled: true, error: 'Server or model settings changed during request.' };
          }
          const stillPermitted = await hasLocalhostPermission(freshCheck.normalized);
          if (!stillPermitted) {
            await saveSettings({ engineMode: 'local-only' });
            return { ok: false, disabled: true, error: 'Local server host permission was revoked.' };
          }
          return {
            ok: true,
            sendExtendedContext: Boolean(fresh.sendExtendedContext)
          };
        };

        const result = await refineWithLocalLLM({
          page: message.page,
          folders: message.folders,
          tier1Result: message.tier1Result,
          defaultRootId: message.defaultRootId,
          settings: { ...settings, endpoint: endpointCheck.normalized },
          signal: controller.signal,
          recheckConsent
        });

        safePost(result);
      } catch (err) {
        safePost({ ok: false, error: err?.message || 'Local server error.' });
      } finally {
        cleanupController(controller);
      }
    })();
  });
});

// Request/response message handler: authorized exclusively for src/options/options.html.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return;

  if (message.type === 'TEST_AND_LIST_LOCAL_MODELS') {
    if (!isAuthorizedSender(sender, ['src/options/options.html'])) {
      sendResponse({ ok: false, models: [], error: 'Unauthorized sender.' });
      return;
    }

    (async () => {
      if (activeTestController) {
        try {
          activeTestController.abort();
        } catch {
          // Ignore
        }
        activeInferenceControllers.delete(activeTestController);
      }
      const testController = new AbortController();
      activeTestController = testController;
      activeInferenceControllers.add(testController);

      try {
        const requested = message.settings || (await loadSettings());
        const provider = requested.provider === 'openai-compat' ? 'openai-compat' : 'ollama';
        const check = validateLocalEndpoint(requested.endpoint, provider);
        if (!check.ok) {
          sendResponse({ ok: false, models: [], error: check.error });
          return;
        }

        const permitted = await hasLocalhostPermission(check.normalized);
        if (!permitted) {
          sendResponse({
            ok: false,
            needsPermission: true,
            models: [],
            error: `Host permission for ${check.originPattern} has not been granted.`
          });
          return;
        }

        const cleanSettings = {
          provider,
          endpoint: check.normalized,
          model: String(requested.model || '').trim()
        };

        const discovery = await listLocalModels(cleanSettings, testController.signal);
        if (!discovery.ok) {
          sendResponse(discovery);
          return;
        }

        if (testController.signal.aborted) {
          sendResponse({ ok: false, cancelled: true, models: [], error: 'Verification cancelled.' });
          return;
        }

        const stillPermitted = await hasLocalhostPermission(check.normalized);
        if (!stillPermitted) {
          sendResponse({
            ok: false,
            needsPermission: true,
            models: [],
            error: `Host permission for ${check.originPattern} was revoked.`
          });
          return;
        }

        const targetModel = cleanSettings.model || discovery.models[0]?.name || '';
        if (!targetModel) {
          sendResponse({ ...discovery, verified: false });
          return;
        }

        // Reuse the EXACT unified canonical model resolver + strict probe
        const probe = await testModelClassification(
          { ...cleanSettings, model: targetModel },
          testController.signal,
          30000,
          discovery
        );

        sendResponse({
          ...discovery,
          testedModel: probe.model || targetModel,
          verified: probe.ok,
          probeError: probe.ok ? '' : probe.error,
          probeHint: probe.ok ? '' : probe.hint || '',
          probeMs: probe.elapsedMs || 0
        });
      } catch (err) {
        sendResponse({ ok: false, models: [], error: err?.message || 'Discovery failed.' });
      } finally {
        activeInferenceControllers.delete(testController);
        if (activeTestController === testController) {
          activeTestController = null;
        }
      }
    })();
    return true;
  }
});
