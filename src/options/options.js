/**
 * Bookmark Pilot — Hardened Options / Settings Controller.
 *
 * Security & state-consistency invariants:
 * - Requests optional host permission ONLY for the single configured loopback host,
 *   directly inside the user click/submit gesture, wrapped in try/catch.
 * - On permission denial, syncs UI strictly back to the ACTUAL persisted mode/endpoint
 *   (never displays Built-in while Auto remains saved).
 * - Checks exact boolean & remaining origins on permission revoke before reporting success.
 * - Binds every in-flight model verification test to a monotonic token + {provider, endpoint, model}
 *   so switching provider/endpoint/model mid-test immediately invalidates stale results.
 */

import { flattenBookmarkTree } from '../core/bookmark-tree.js';
import { describePayloadFields, isIdentifiableRemoteModel } from '../core/local-llm.js';
import {
  PROVIDER_PRESETS,
  clearLocalLearningData,
  getGrantedLoopbackOrigins,
  getLocalLearningStats,
  hasLocalhostPermission,
  loadSettings,
  requestLocalhostPermission,
  revokeLocalhostPermission,
  saveSettings,
  validateLocalEndpoint
} from '../core/settings.js';

const el = {
  form: document.getElementById('settings-form'),
  statusBanner: document.getElementById('status-banner'),
  errorBanner: document.getElementById('error-banner'),
  modeAuto: document.getElementById('mode-auto'),
  modeLocal: document.getElementById('mode-local'),
  llmFieldset: document.getElementById('llm-fieldset'),
  permissionBadge: document.getElementById('permission-badge'),
  revokePermBtn: document.getElementById('revoke-perm-btn'),
  providerOllama: document.getElementById('provider-ollama'),
  providerOpenai: document.getElementById('provider-openai'),
  endpointInput: document.getElementById('endpoint-input'),
  endpointError: document.getElementById('endpoint-error'),
  modelInput: document.getElementById('model-input'),
  detectedModelsList: document.getElementById('detected-models-list'),
  detectModelsBtn: document.getElementById('detect-models-btn'),
  connectionResult: document.getElementById('connection-result'),
  extendedContextCheck: document.getElementById('extended-context-check'),
  payloadDisclosureText: document.getElementById('payload-disclosure-text'),
  ollamaOriginCmd: document.getElementById('ollama-origin-cmd'),
  autoSelectCheck: document.getElementById('auto-select-check'),
  cleanTitleCheck: document.getElementById('clean-title-check'),
  clusterCheck: document.getElementById('cluster-check'),
  localStatsText: document.getElementById('local-stats-text'),
  resetLearningBtn: document.getElementById('reset-learning-btn'),
  saveBtn: document.getElementById('save-settings-btn')
};

const uiState = {
  grantedOrigins: [],
  activeTestToken: 0,
  isSubmitting: false,
  initialized: false,
  modelSource: 'manual' // 'manual' | 'auto' (persisted across Save so provider switches clear auto-filled names)
};

function scrollBannerIntoView(bannerEl) {
  if (typeof bannerEl?.scrollIntoView === 'function') {
    bannerEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

function showStatus(msg) {
  el.statusBanner.textContent = msg;
  el.statusBanner.hidden = false;
  el.errorBanner.hidden = true;
  scrollBannerIntoView(el.statusBanner);
}

function showError(msg) {
  el.errorBanner.textContent = msg;
  el.errorBanner.hidden = false;
  el.statusBanner.hidden = true;
  scrollBannerIntoView(el.errorBanner);
}

function setEndpointError(msg) {
  const baseDescribedBy = 'endpoint-hint';
  if (msg) {
    el.endpointInput.setAttribute('aria-invalid', 'true');
    el.endpointInput.setAttribute('aria-describedby', `${baseDescribedBy} endpoint-error`);
    el.endpointError.textContent = msg;
    el.endpointError.hidden = false;
  } else {
    el.endpointInput.setAttribute('aria-invalid', 'false');
    el.endpointInput.setAttribute('aria-describedby', baseDescribedBy);
    el.endpointError.textContent = '';
    el.endpointError.hidden = true;
  }
}

function showConnectionBanner(kind, text) {
  el.connectionResult.className = `banner banner-${kind}`;
  el.connectionResult.textContent = text;
  el.connectionResult.hidden = false;
}

function invalidatePendingVerification() {
  uiState.activeTestToken++;
  el.detectedModelsList.textContent = '';
  el.connectionResult.hidden = true;
  el.detectModelsBtn.disabled = false;
  el.detectModelsBtn.textContent = 'Test & verify model';
}

function getSelectedEngineMode() {
  return el.modeAuto.checked ? 'auto' : 'local-only';
}

function getSelectedProvider() {
  return el.providerOpenai.checked ? 'openai-compat' : 'ollama';
}

function syncLlmFieldsetVisual() {
  const isLocalOnly = getSelectedEngineMode() === 'local-only';
  el.llmFieldset.classList.toggle('is-dimmed', isLocalOnly);
  el.payloadDisclosureText.textContent = describePayloadFields(el.extendedContextCheck.checked);
}

function hasPermissionForEndpoint(normalizedEndpoint, provider) {
  const check = validateLocalEndpoint(normalizedEndpoint, provider);
  if (!check.ok || !check.originPattern) return false;
  return uiState.grantedOrigins.includes(check.originPattern);
}

function updatePermissionUI(grantedOrigins) {
  uiState.grantedOrigins = Array.isArray(grantedOrigins) ? grantedOrigins : [];
  const hasAny = uiState.grantedOrigins.length > 0;
  el.permissionBadge.textContent = hasAny
    ? `Granted (${uiState.grantedOrigins.join(', ')})`
    : 'Not granted';
  el.permissionBadge.classList.toggle('is-granted', hasAny);
  el.revokePermBtn.hidden = !hasAny;
}

function applyPersistedFormValues(settings, effectiveMode) {
  el.modeAuto.checked = effectiveMode === 'auto';
  el.modeLocal.checked = effectiveMode !== 'auto';
  el.providerOllama.checked = settings.provider !== 'openai-compat';
  el.providerOpenai.checked = settings.provider === 'openai-compat';
  el.endpointInput.value = settings.endpoint || PROVIDER_PRESETS[settings.provider || 'ollama'].endpoint;
  el.modelInput.value = settings.model || '';
  uiState.modelSource = settings.model && settings.modelSource === 'auto' ? 'auto' : 'manual';
  el.extendedContextCheck.checked = Boolean(settings.sendExtendedContext);
  el.autoSelectCheck.checked = Boolean(settings.autoSelectHighConfidence);
  el.cleanTitleCheck.checked = Boolean(settings.suggestCleanTitle);
  el.clusterCheck.checked = Boolean(settings.suggestCluster);
  syncLlmFieldsetVisual();
}

function formatBytesGB(bytes) {
  if (!bytes || !Number.isFinite(bytes)) return '';
  return ` (${(bytes / 1e9).toFixed(1)} GB)`;
}

async function refreshLocalStats() {
  try {
    const [tree, stats] = await Promise.all([
      chrome.bookmarks.getTree(),
      getLocalLearningStats()
    ]);
    const { folders } = flattenBookmarkTree(tree);
    const writableCount = folders.filter((f) => f.writable !== false).length;
    const totalBookmarks = folders.reduce((sum, f) => sum + f.directBookmarkCount, 0);
    el.localStatsText.textContent =
      `${writableCount} writable bookmark folders (${totalBookmarks} bookmarks) indexed on demand · ` +
      `${stats.learnedDomainCount} learned domain habit${stats.learnedDomainCount === 1 ? '' : 's'} stored locally.`;
  } catch {
    el.localStatsText.textContent =
      'All extension preferences and learned habits stay strictly in local browser storage.';
  }
}

async function handleDetectModels() {
  const provider = getSelectedProvider();
  const check = validateLocalEndpoint(el.endpointInput.value, provider);
  if (!check.ok) {
    setEndpointError(check.error);
    el.endpointInput.focus();
    return;
  }
  setEndpointError('');

  const manualModel = el.modelInput.value.trim();
  if (manualModel && isIdentifiableRemoteModel(manualModel)) {
    showConnectionBanner(
      'error',
      `Model “${manualModel}” appears to be cloud-routed (:cloud) and is blocked. Choose a local model.`
    );
    return;
  }

  const testToken = ++uiState.activeTestToken;
  const startedProvider = provider;
  const startedEndpoint = check.normalized;

  // Request optional permission synchronously as the first await inside this click gesture
  if (!hasPermissionForEndpoint(check.normalized, provider)) {
    let granted = false;
    try {
      granted = await requestLocalhostPermission(check.normalized);
    } catch (err) {
      if (testToken !== uiState.activeTestToken) return;
      showConnectionBanner(
        'error',
        `Permission request failed: ${err?.message || 'Unsupported or rejected by browser.'}`
      );
      return;
    }
    updatePermissionUI(await getGrantedLoopbackOrigins());
    if (testToken !== uiState.activeTestToken) return;
    if (!granted) {
      showConnectionBanner(
        'error',
        `Permission for ${check.originPattern} was not granted. The built-in browser engine still works without it.`
      );
      return;
    }
  }

  el.detectModelsBtn.disabled = true;
  el.detectModelsBtn.textContent = 'Testing…';
  showConnectionBanner(
    'info',
    `Checking ${startedEndpoint} and verifying structured JSON with a synthetic sample…`
  );

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'TEST_AND_LIST_LOCAL_MODELS',
      settings: {
        provider: startedProvider,
        endpoint: startedEndpoint,
        model: manualModel
      }
    });

    // Discard late response if user changed provider, endpoint, or model while test ran
    if (
      testToken !== uiState.activeTestToken ||
      getSelectedProvider() !== startedProvider ||
      validateLocalEndpoint(el.endpointInput.value, startedProvider).normalized !== startedEndpoint
    ) {
      return;
    }

    el.detectedModelsList.textContent = '';

    if (!response) {
      showConnectionBanner(
        'error',
        'No response from background worker. Reload the extension and try again.'
      );
      return;
    }

    if (!response.ok) {
      if (response.needsPermission) {
        updatePermissionUI(await getGrantedLoopbackOrigins());
      }
      const msg = [response.error || 'Could not connect.', response.hint].filter(Boolean).join(' ');
      showConnectionBanner('error', msg);
      return;
    }

    const models = response.models || [];
    for (const m of models) {
      const opt = document.createElement('option');
      opt.value = m.name;
      opt.label = `${m.name}${formatBytesGB(m.size)}`;
      el.detectedModelsList.appendChild(opt);
    }

    if (models.length === 0) {
      showConnectionBanner('info', response.hint || 'Server is online, but no local chat models were found.');
      return;
    }

    if (!el.modelInput.value.trim()) {
      el.modelInput.value = models[0].name;
      uiState.modelSource = 'auto';
    }

    const remoteNote =
      response.filteredRemoteCount > 0
        ? ` (skipped ${response.filteredRemoteCount} cloud-routed model${response.filteredRemoteCount === 1 ? '' : 's'})`
        : '';

    if (response.verified) {
      const secs = ((response.probeMs || 0) / 1000).toFixed(1);
      showConnectionBanner(
        'success',
        `Verified “${response.testedModel}” in ${secs}s! Found ${models.length} local model${models.length === 1 ? '' : 's'}${remoteNote}. Click Save Settings below if you want to enable local server refinement.`
      );
    } else {
      const detail = [response.probeError, response.probeHint].filter(Boolean).join(' ');
      showConnectionBanner(
        'error',
        `Found ${models.length} model${models.length === 1 ? '' : 's'}${remoteNote}, but synthetic JSON test on “${response.testedModel}” failed: ${detail || 'Unexpected response format.'}`
      );
    }
  } catch (err) {
    if (testToken !== uiState.activeTestToken) return;
    showConnectionBanner('error', err?.message || 'Unexpected error while testing local server.');
  } finally {
    if (testToken === uiState.activeTestToken) {
      el.detectModelsBtn.disabled = false;
      el.detectModelsBtn.textContent = 'Test & verify model';
    }
  }
}

async function restorePersistedUiWithNotice(reasonPrefix) {
  invalidatePendingVerification();
  const [persisted, grantedOrigins] = await Promise.all([
    loadSettings(),
    getGrantedLoopbackOrigins()
  ]);
  updatePermissionUI(grantedOrigins);
  const stillPermitted =
    persisted.engineMode === 'auto' &&
    hasPermissionForEndpoint(persisted.endpoint, persisted.provider);
  const effectiveMode = stillPermitted ? 'auto' : 'local-only';
  if (persisted.engineMode === 'auto' && !stillPermitted) {
    await saveSettings({ engineMode: 'local-only' });
  }
  applyPersistedFormValues(persisted, effectiveMode);
  const activeDesc =
    effectiveMode === 'auto'
      ? `Kept your previous saved setting: local server refinement on ${persisted.endpoint}.`
      : 'Kept Built-in browser engine only.';
  showError(`${reasonPrefix} ${activeDesc}`);
}

async function handleSubmit(event) {
  event.preventDefault();
  if (!uiState.initialized || uiState.isSubmitting) return;
  el.errorBanner.hidden = true;
  el.statusBanner.hidden = true;

  const engineMode = getSelectedEngineMode();
  const provider = getSelectedProvider();
  const check = validateLocalEndpoint(el.endpointInput.value, provider);
  const manualModel = el.modelInput.value.trim();

  if (engineMode === 'auto') {
    if (!check.ok) {
      setEndpointError(check.error);
      el.endpointInput.focus();
      return;
    }
    if (manualModel && isIdentifiableRemoteModel(manualModel)) {
      showError(`Model “${manualModel}” appears to be cloud-routed and is blocked. Choose a local model.`);
      el.modelInput.focus();
      return;
    }
  }
  setEndpointError('');

  uiState.isSubmitting = true;
  el.saveBtn.disabled = true;

  try {
    // Request optional host permission synchronously as the first await inside the submit gesture
    if (engineMode === 'auto' && !hasPermissionForEndpoint(check.normalized, provider)) {
      let granted = false;
      try {
        granted = await requestLocalhostPermission(check.normalized);
      } catch (err) {
        await restorePersistedUiWithNotice(
          `Could not request permission for ${check.originPattern}: ${err?.message || 'Rejected by browser.'}`
        );
        return;
      }
      updatePermissionUI(await getGrantedLoopbackOrigins());
      if (!granted) {
        await restorePersistedUiWithNotice(`Permission for ${check.originPattern} was not granted.`);
        return;
      }
    }

    // Re-verify live host permission before persisting auto mode in case cached badge was stale
    if (engineMode === 'auto') {
      const livePermitted = await hasLocalhostPermission(check.normalized);
      if (!livePermitted) {
        updatePermissionUI(await getGrantedLoopbackOrigins());
        await restorePersistedUiWithNotice(
          `Loopback permission for ${check.originPattern} is not currently granted. Click Save Settings again to grant access.`
        );
        return;
      }
    }

    const endpointToSave = check.ok ? check.normalized : PROVIDER_PRESETS[provider].endpoint;
    await saveSettings({
      engineMode,
      provider,
      endpoint: endpointToSave,
      model: manualModel,
      modelSource: manualModel ? uiState.modelSource : 'manual',
      sendExtendedContext: el.extendedContextCheck.checked,
      autoSelectHighConfidence: el.autoSelectCheck.checked,
      suggestCleanTitle: el.cleanTitleCheck.checked,
      suggestCluster: el.clusterCheck.checked
    });
    el.endpointInput.value = endpointToSave;
    showStatus(
      engineMode === 'auto'
        ? `Settings saved. Local server refinement is enabled for ${endpointToSave} (non-private tabs only).`
        : 'Settings saved. Running in Built-in browser engine mode.'
    );
  } catch (err) {
    showError(`Could not save settings: ${err?.message || 'Unknown error'}`);
  } finally {
    uiState.isSubmitting = false;
    el.saveBtn.disabled = false;
  }
}

async function handleRevokePermission() {
  el.revokePermBtn.disabled = true;
  try {
    const result = await revokeLocalhostPermission();
    updatePermissionUI(result.remaining);
    invalidatePendingVerification();

    if (result.ok && result.remaining.length === 0) {
      el.modeLocal.checked = true;
      syncLlmFieldsetVisual();
      await saveSettings({ engineMode: 'local-only' });
      showStatus('Revoked loopback host permission and switched to Built-in browser engine mode.');
    } else {
      el.modeLocal.checked = true;
      syncLlmFieldsetVisual();
      await saveSettings({ engineMode: 'local-only' });
      showError(
        `Switched to Built-in browser engine mode, but the browser did not revoke: ${
          result.remaining.join(', ') || 'loopback host permission'
        }. Remove it in your browser’s extension permissions page.`
      );
    }
  } catch (err) {
    showError(`Could not revoke permission: ${err?.message || 'Unknown error'}`);
  } finally {
    el.revokePermBtn.disabled = false;
  }
}

async function handleResetLearning() {
  el.resetLearningBtn.disabled = true;
  try {
    await clearLocalLearningData();
    await refreshLocalStats();
    showStatus('Cleared all locally stored domain habits and last-used folder state.');
  } catch (err) {
    showError(`Could not clear learning data: ${err?.message || 'Unknown error'}`);
  } finally {
    el.resetLearningBtn.disabled = false;
  }
}

function bindEvents() {
  el.modeAuto.addEventListener('change', syncLlmFieldsetVisual);
  el.modeLocal.addEventListener('change', syncLlmFieldsetVisual);
  el.extendedContextCheck.addEventListener('change', syncLlmFieldsetVisual);

  const onProviderChange = () => {
    invalidatePendingVerification();
    const provider = getSelectedProvider();
    const currentUrl = el.endpointInput.value.trim().replace(/\/+$/, '');
    const ollamaDefault = PROVIDER_PRESETS.ollama.endpoint;
    const openaiDefault = PROVIDER_PRESETS['openai-compat'].endpoint;
    if (!currentUrl || currentUrl === ollamaDefault || currentUrl === openaiDefault) {
      el.endpointInput.value = PROVIDER_PRESETS[provider].endpoint;
    }
    if (uiState.modelSource === 'auto') {
      el.modelInput.value = '';
      uiState.modelSource = 'manual';
    }
    setEndpointError('');
  };

  el.providerOllama.addEventListener('change', onProviderChange);
  el.providerOpenai.addEventListener('change', onProviderChange);

  el.endpointInput.addEventListener('input', () => {
    invalidatePendingVerification();
    const check = validateLocalEndpoint(el.endpointInput.value, getSelectedProvider());
    if (check.ok) setEndpointError('');
  });

  el.endpointInput.addEventListener('blur', () => {
    if (getSelectedEngineMode() === 'auto') {
      const check = validateLocalEndpoint(el.endpointInput.value, getSelectedProvider());
      setEndpointError(check.ok ? '' : check.error);
    }
  });

  el.modelInput.addEventListener('input', () => {
    uiState.modelSource = 'manual';
    invalidatePendingVerification();
  });

  el.detectModelsBtn.addEventListener('click', handleDetectModels);
  el.revokePermBtn.addEventListener('click', handleRevokePermission);
  el.form.addEventListener('submit', handleSubmit);
  el.resetLearningBtn.addEventListener('click', handleResetLearning);

  if (globalThis.chrome?.permissions?.onAdded) {
    chrome.permissions.onAdded.addListener(async () => {
      updatePermissionUI(await getGrantedLoopbackOrigins());
    });
  }
  if (globalThis.chrome?.permissions?.onRemoved) {
    chrome.permissions.onRemoved.addListener(async () => {
      invalidatePendingVerification();
      const origins = await getGrantedLoopbackOrigins();
      updatePermissionUI(origins);
      const current = await loadSettings();
      const stillOk = await hasLocalhostPermission(current.endpoint);
      if (!stillOk && current.engineMode === 'auto') {
        await saveSettings({ engineMode: 'local-only' });
        el.modeLocal.checked = true;
        syncLlmFieldsetVisual();
      }
    });
  }
}

async function init() {
  el.saveBtn.disabled = true;
  el.detectModelsBtn.disabled = true;
  el.resetLearningBtn.disabled = true;

  const [settings, grantedOrigins] = await Promise.all([
    loadSettings(),
    getGrantedLoopbackOrigins()
  ]);
  updatePermissionUI(grantedOrigins);

  let effectiveMode = settings.engineMode;
  if (settings.engineMode === 'auto' && !hasPermissionForEndpoint(settings.endpoint, settings.provider)) {
    effectiveMode = 'local-only';
    await saveSettings({ engineMode: 'local-only' });
  }

  applyPersistedFormValues(settings, effectiveMode);

  if (el.ollamaOriginCmd && globalThis.chrome?.runtime?.id) {
    el.ollamaOriginCmd.textContent = `OLLAMA_ORIGINS="chrome-extension://${chrome.runtime.id}"`;
  }

  uiState.initialized = true;
  el.saveBtn.disabled = false;
  el.detectModelsBtn.disabled = false;
  el.resetLearningBtn.disabled = false;
  bindEvents();

  await refreshLocalStats();
}

document.addEventListener('DOMContentLoaded', init);
