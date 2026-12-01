/**
 * Bookmark Pilot — Hardened Popup Controller.
 *
 * Key guarantees:
 * 1. Exact serialized URL matching for Edit/Remove; near-matches are read-only hints.
 * 2. Merge-safe bookmark edits: snapshots initial title/parent, writes only changed fields,
 *    preserves unrelated external edits, and prompts for confirmation on same-field conflicts.
 * 3. Synchronous submit lock taken BEFORE any await (prevents overlapping duplicate saves).
 * 4. Visible `<select>` option ALWAYS matches the committed destination folder, even when filtered.
 * 5. Detects same-origin SPA drift, cross-origin/file->HTTPS hidden URLs, and closed source tabs
 *    before Save, Edit, Remove, and Organize, with in-place Refresh (no reload token loss).
 * 6. Preserves keyboard focus and freezes focused new-folder chips on late model updates.
 * 7. Cluster items start unchecked (opt-in + Select All), write a crash-safe URL-free SHA-256
 *    hashed pending journal BEFORE the first move (30-min TTL, capped), reconcile live state on
 *    reopen, and drop permanently deleted entries cleanly on Undo.
 * 8. Fallback review windows consume expiring URL-free session tokens via live chrome.tabs.get().
 */

import {
  flattenBookmarkTree,
  findExactBookmarks,
  findNearBookmarks,
  filterFolders,
  findDuplicateChildFolder,
  parseUrlMeta,
  stripFragmentDirective
} from '../core/bookmark-tree.js';
import {
  rankFoldersLocally,
  suggestLocalCleanTitle,
  detectLooseCluster,
  suggestLocalNewFolder
} from '../core/ranker.js';
import { getActivePageSignals } from '../core/page-extractor.js';
import {
  STORAGE_KEYS,
  hasLocalhostPermission,
  loadSettings,
  loadFeedbackBoosts,
  recordFeedbackBoost,
  recordLastFolder
} from '../core/settings.js';
import {
  JOURNAL_TTL_MS,
  OPERATION_LEASE_MS,
  generateOperationId,
  withDestinationLock,
  withOperationLock,
  withOperationLocks,
  isOperationAlive,
  readClusterJournalOperations,
  writeClusterOperation,
  claimClusterOperationsForUndo,
  consumeReviewHandle
} from '../core/session-store.js';

const el = {
  statePill: document.getElementById('bookmark-state-pill'),
  openSettingsBtn: document.getElementById('open-settings-btn'),
  urlHost: document.getElementById('url-host'),
  existingBar: document.getElementById('existing-bar'),
  existingLocation: document.getElementById('existing-location'),
  duplicatePickerWrap: document.getElementById('duplicate-picker-wrap'),
  duplicateSelect: document.getElementById('duplicate-select'),
  nearMatchNote: document.getElementById('near-match-note'),
  routeChangeBanner: document.getElementById('route-change-banner'),
  routeChangeText: document.getElementById('route-change-text'),
  routeRefreshBtn: document.getElementById('route-refresh-btn'),
  routeKeepBtn: document.getElementById('route-keep-btn'),
  errorBanner: document.getElementById('error-banner'),
  statusBanner: document.getElementById('status-banner'),
  form: document.getElementById('bookmark-form'),
  titleInput: document.getElementById('bookmark-title'),
  titleError: document.getElementById('title-error'),
  cleanTitleRow: document.getElementById('clean-title-row'),
  applyCleanTitleBtn: document.getElementById('apply-clean-title-btn'),
  cleanTitleText: document.getElementById('clean-title-text'),
  engineMeta: document.getElementById('engine-meta'),
  llmProgressWrap: document.getElementById('llm-progress-wrap'),
  llmProgressLabel: document.getElementById('llm-progress-label'),
  suggestionsList: document.getElementById('suggestions-list'),
  lateLlmWrap: document.getElementById('late-llm-wrap'),
  aiNewFolderWrap: document.getElementById('ai-new-folder-wrap'),
  llmNote: document.getElementById('llm-note'),
  clusterCard: document.getElementById('cluster-card'),
  clusterTitle: document.getElementById('cluster-title'),
  clusterDesc: document.getElementById('cluster-desc'),
  clusterNameRow: document.getElementById('cluster-name-row'),
  clusterNameInput: document.getElementById('cluster-name-input'),
  clusterSelectAllBtn: document.getElementById('cluster-select-all-btn'),
  clusterItemsList: document.getElementById('cluster-items-list'),
  clusterApplyBtn: document.getElementById('cluster-apply-btn'),
  clusterUndoBtn: document.getElementById('cluster-undo-btn'),
  folderFilterWrap: document.getElementById('folder-filter-wrap'),
  folderFilter: document.getElementById('folder-filter'),
  folderSelect: document.getElementById('folder-select'),
  toggleNewFolderBtn: document.getElementById('toggle-new-folder-btn'),
  cancelNewFolderBtn: document.getElementById('cancel-new-folder-btn'),
  newFolderPanel: document.getElementById('new-folder-panel'),
  newFolderName: document.getElementById('new-folder-name'),
  newFolderError: document.getElementById('new-folder-error'),
  newFolderParent: document.getElementById('new-folder-parent'),
  removeBtn: document.getElementById('remove-btn'),
  cancelBtn: document.getElementById('cancel-btn'),
  saveBtn: document.getElementById('save-btn'),
  footerPrivacyNote: document.getElementById('footer-privacy-note')
};

const state = {
  tab: null,
  reviewTabId: null,
  activeUrl: '',
  isIncognito: false,
  page: null,
  settings: null,
  folders: [],
  writableFolders: [],
  looseBookmarks: [],
  defaultRootId: '1',
  selectedFolderId: '1',
  exactMatches: [],
  existingMatch: null,
  snapshotLiveTitle: '',
  initialBookmarkTitle: '',
  initialBookmarkParentId: '',
  conflictAckKey: '',
  suggestions: [],
  lastTier1Result: null,
  cluster: null,
  suggestedCleanTitle: null,
  titleBeforeClean: '',
  cleanTitleApplied: false,
  isNewFolderOpen: false,
  userHasInteracted: false,
  deliberateFolderChoice: false,
  isSaving: false,
  closing: false,
  loadGen: 0,
  organizeDone: false,
  driftConfirmation: null, // One-use { action, url, bookmarkId } consumed synchronously before async work
  pendingDriftPrompt: null, // { action, url, bookmarkId } captured when banner opens; cleared on edits/copy switches
  llmPort: null,
  commitState: {
    createdFolderId: null,
    createdFolderName: '',
    createdFolderParentId: '',
    createdBookmarkId: null,
    recoveredOps: new Map(), // opId -> { opId, rev, folderId, expiresAt }
    movedRecords: [] // { opId, id, urlHash, originalParentId, destFolderId, status }
  }
};

/** Scrolls the dialog body just enough to show `node` (the body scrolls when content exceeds 600 px). */
function revealInDialog(node) {
  if (node && typeof node.scrollIntoView === 'function') {
    node.scrollIntoView({ block: 'nearest' });
  }
}

function showError(msg) {
  el.errorBanner.textContent = msg;
  el.errorBanner.hidden = false;
  el.statusBanner.hidden = true;
  revealInDialog(el.errorBanner);
}

function clearBanners() {
  el.errorBanner.hidden = true;
  el.statusBanner.hidden = true;
}

function showStatus(msg) {
  el.statusBanner.textContent = msg;
  el.statusBanner.hidden = false;
  el.errorBanner.hidden = true;
  revealInDialog(el.statusBanner);
}

function linkFieldDescription(inputEl, descId, shown) {
  if (!inputEl || !descId || typeof inputEl.getAttribute !== 'function') return;
  const ids = (inputEl.getAttribute('aria-describedby') || '')
    .split(/\s+/)
    .filter((id) => id && id !== descId);
  if (shown) ids.push(descId);
  if (ids.length > 0) {
    inputEl.setAttribute('aria-describedby', ids.join(' '));
  } else {
    inputEl.removeAttribute('aria-describedby');
  }
}

function setFieldError(inputEl, errorEl, message, opts = {}) {
  const isHint = Boolean(opts.isHint);
  if (message) {
    inputEl.setAttribute('aria-invalid', isHint ? 'false' : 'true');
    errorEl.classList.toggle('is-hint', isHint);
    errorEl.textContent = message;
    errorEl.hidden = false;
    linkFieldDescription(inputEl, errorEl.id, true);
  } else {
    inputEl.setAttribute('aria-invalid', 'false');
    errorEl.classList.remove('is-hint');
    errorEl.textContent = '';
    errorEl.hidden = true;
    linkFieldDescription(inputEl, errorEl.id, false);
  }
}

function clearPendingDriftPrompt() {
  state.pendingDriftPrompt = null;
  state.driftConfirmation = null;
  el.routeChangeBanner.hidden = true;
}

function resetConflictAck() {
  state.conflictAckKey = '';
  clearPendingDriftPrompt();
}

function isExistingMatchReadOnly() {
  return Boolean(
    state.existingMatch &&
      (state.existingMatch.bookmark.writable === false ||
        state.existingMatch.folder.writable === false)
  );
}

function setMutatingControlsDisabled(disabled) {
  el.saveBtn.disabled = disabled;
  el.removeBtn.disabled = disabled;
  el.duplicateSelect.disabled = disabled;
  el.titleInput.disabled = disabled;
  el.applyCleanTitleBtn.disabled = disabled;
  el.folderSelect.disabled = disabled || state.isNewFolderOpen;
  el.folderFilter.disabled = disabled || state.isNewFolderOpen;
  el.toggleNewFolderBtn.disabled = disabled;
  el.cancelNewFolderBtn.disabled = disabled;
  el.newFolderName.disabled = disabled;
  el.newFolderParent.disabled = disabled;
  el.clusterApplyBtn.disabled = disabled;
  el.clusterSelectAllBtn.disabled = disabled;
  el.clusterUndoBtn.disabled = disabled;
  el.clusterNameInput.disabled = disabled;
  el.routeRefreshBtn.disabled = disabled;
  el.routeKeepBtn.disabled = disabled;
}

function unlockMutatingControls() {
  state.isSaving = false;
  const isReadOnlyMatch = isExistingMatchReadOnly();
  el.saveBtn.disabled = isReadOnlyMatch || state.organizeDone;
  el.removeBtn.disabled = false;
  el.duplicateSelect.disabled = false;
  el.titleInput.disabled = isReadOnlyMatch;
  el.applyCleanTitleBtn.disabled = isReadOnlyMatch;
  el.folderSelect.disabled = isReadOnlyMatch || state.isNewFolderOpen;
  el.folderFilter.disabled = isReadOnlyMatch || state.isNewFolderOpen;
  el.toggleNewFolderBtn.disabled = isReadOnlyMatch;
  el.cancelNewFolderBtn.disabled = false;
  el.newFolderName.disabled = false;
  el.newFolderParent.disabled = false;
  el.clusterSelectAllBtn.disabled = false;
  el.clusterUndoBtn.disabled = false;
  el.clusterNameInput.disabled = false;
  el.routeRefreshBtn.disabled = false;
  el.routeKeepBtn.disabled = false;
  if (state.cluster) {
    updateClusterApplyLabel();
  } else {
    el.clusterApplyBtn.disabled = false;
  }
}

function disconnectLlmPort() {
  if (state.llmPort) {
    try {
      state.llmPort.disconnect();
    } catch {
      // Ignore disconnect errors
    }
    state.llmPort = null;
  }
}

/**
 * Computes a SHA-256 hex digest (32-char prefix) so raw URLs are never stored as keys or values
 * inside chrome.storage.session. Unsalted: anyone holding a candidate URL can confirm a match.
 */
async function digestUrl(url) {
  const bytes = new TextEncoder().encode(String(url || ''));
  const hashBuf = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hashBuf), (b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32);
}

/** Hash of a bookmark or folder title, so the Undo journal can tell if it was renamed (never the title itself). */
async function digestTitle(title) {
  return digestUrl(`title:${String(title ?? '')}`);
}

/**
 * What one Organize operation created, as kept in the Undo journal. Undo removes a created object
 * only while it is provably unchanged: same title (by hash), same place, and (for the folder) empty.
 */
const CREATION_FIELDS = [
  'createdFolderId',
  'createdPageBookmarkId',
  'createdFolderParentId',
  'createdFolderTitleHash',
  'createdPageTitleHash'
];

function pickCreations(source) {
  const out = {};
  for (const key of CREATION_FIELDS) out[key] = source?.[key] ?? null;
  return out;
}

function hasCreations(source) {
  return Boolean(source?.createdFolderId || source?.createdPageBookmarkId);
}

async function getLiveBookmarkSafe(id) {
  try {
    const nodes = await chrome.bookmarks.get(String(id));
    const node = nodes?.[0] || null;
    return { exists: Boolean(node), node };
  } catch {
    return { exists: false, node: null };
  }
}

function clearLateBanner(kind) {
  const existing = el.lateLlmWrap.querySelector(`[data-late-kind="${kind}"]`);
  if (existing) existing.remove();
  el.lateLlmWrap.hidden = el.lateLlmWrap.childElementCount === 0;
}

function upsertLateBanner(kind, textContent, buttonLabel, onClick) {
  clearLateBanner(kind);

  const bar = document.createElement('div');
  bar.className = 'late-llm-banner';
  bar.dataset.lateKind = kind;

  const text = document.createElement('span');
  text.className = 'late-llm-text';
  text.textContent = textContent;

  const actionBtn = document.createElement('button');
  actionBtn.type = 'button';
  actionBtn.className = 'btn btn-secondary btn-compact';
  actionBtn.textContent = buttonLabel;
  actionBtn.addEventListener('click', onClick);

  bar.appendChild(text);
  bar.appendChild(actionBtn);
  el.lateLlmWrap.appendChild(bar);
  el.lateLlmWrap.hidden = false;
}

/**
 * Populates destination `<select>` guaranteeing 1:1 parity between the visible selected option
 * and `state.selectedFolderId` — even when a filter hides the currently chosen folder.
 */
function populateDestinationSelect(foldersToShow, activeId) {
  el.folderSelect.textContent = '';

  const currentFolder = state.writableFolders.find((f) => f.id === activeId) || null;
  const activeIsVisible = Boolean(activeId && foldersToShow.some((f) => f.id === activeId));

  if (currentFolder && !activeIsVisible) {
    const keepOpt = document.createElement('option');
    keepOpt.value = currentFolder.id;
    keepOpt.textContent =
      foldersToShow.length === 0
        ? `Current: ${currentFolder.title} (no matches)`
        : `Current: ${currentFolder.title} (pick below to change)`;
    el.folderSelect.appendChild(keepOpt);
  }

  if (foldersToShow.length === 0 && !currentFolder) {
    const emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = 'No matching writable folders';
    emptyOpt.disabled = true;
    el.folderSelect.appendChild(emptyOpt);
    return;
  }

  for (const folder of foldersToShow) {
    const indent = folder.depth > 0 ? `${'  '.repeat(folder.depth)}↳ ` : '';
    const countLabel = folder.directBookmarkCount > 0 ? ` (${folder.directBookmarkCount})` : '';
    const opt = document.createElement('option');
    opt.value = folder.id;
    opt.textContent = `${indent}${folder.title}${countLabel}`;
    el.folderSelect.appendChild(opt);
  }

  if (currentFolder) {
    el.folderSelect.value = currentFolder.id;
  } else if (foldersToShow.length > 0) {
    el.folderSelect.value = foldersToShow[0].id;
    state.selectedFolderId = foldersToShow[0].id;
  }
}

function populateParentSelect(writableFolders, defaultParentId) {
  el.newFolderParent.textContent = '';
  for (const folder of writableFolders) {
    const indent = folder.depth > 0 ? `${'  '.repeat(folder.depth)}↳ ` : '';
    const parentOpt = document.createElement('option');
    parentOpt.value = folder.id;
    parentOpt.textContent = `${indent}${folder.title}`;
    el.newFolderParent.appendChild(parentOpt);
  }

  if (defaultParentId && writableFolders.some((f) => f.id === defaultParentId)) {
    el.newFolderParent.value = defaultParentId;
  } else if (writableFolders.length > 0) {
    el.newFolderParent.value = writableFolders[0].id;
  }
}

/**
 * The suggestion chips are one radio group: exactly the chip matching the destination is checked,
 * and only that chip (or the first, when none is) sits in the Tab order (roving tabindex).
 */
function syncChipPressedStates() {
  const isReadOnly = isExistingMatchReadOnly();
  const activeId = state.isNewFolderOpen || isReadOnly ? null : state.selectedFolderId;
  const chips = [...el.suggestionsList.querySelectorAll('.suggestion-chip')];
  const checkedIndex = chips.findIndex((chip) => chip.dataset.folderId === activeId);
  const tabStop = checkedIndex === -1 ? 0 : checkedIndex;
  chips.forEach((chip, index) => {
    chip.setAttribute('aria-checked', String(index === checkedIndex));
    chip.tabIndex = index === tabStop ? 0 : -1;
    chip.disabled = isReadOnly;
  });
}

/** Arrow keys / Home / End move the selection within the chip radio group, keeping focus there. */
function handleChipGroupKeydown(event) {
  const keys = ['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft', 'Home', 'End'];
  if (!keys.includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
  const chips = [...el.suggestionsList.querySelectorAll('.suggestion-chip')].filter((c) => !c.disabled);
  if (chips.length === 0) return;
  event.preventDefault();
  const current = chips.indexOf(document.activeElement);
  let next;
  if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = chips.length - 1;
  else {
    const step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1;
    next = current === -1 ? 0 : (current + step + chips.length) % chips.length;
  }
  const target = chips[next];
  selectSuggestedFolder(target.dataset.folderId);
  target.focus();
}

function renderSuggestions() {
  el.suggestionsList.textContent = '';
  const activeFolderId = state.isNewFolderOpen ? null : state.selectedFolderId;

  if (state.suggestions.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'llm-note';
    empty.textContent =
      'No strong folder match yet — pick a destination below or create a dedicated folder.';
    el.suggestionsList.appendChild(empty);
    return;
  }

  state.suggestions.forEach((item, index) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'suggestion-chip';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(activeFolderId === item.id));
    // The visible "1"–"3" badge is aria-hidden; expose the shortcut to assistive tech here.
    btn.setAttribute('aria-keyshortcuts', String(index + 1));
    btn.dataset.folderId = item.id;

    const keyBadge = document.createElement('span');
    keyBadge.className = 'chip-shortcut';
    keyBadge.setAttribute('aria-hidden', 'true');
    keyBadge.textContent = String(index + 1);

    const body = document.createElement('span');
    body.className = 'chip-body';

    const top = document.createElement('span');
    top.className = 'chip-top';

    const titleSpan = document.createElement('span');
    titleSpan.className = 'chip-title';
    titleSpan.textContent = item.title;

    const badges = document.createElement('span');
    badges.className = 'chip-badges';

    if (item.source === 'llm') {
      const llmTag = document.createElement('span');
      llmTag.className = 'chip-source';
      llmTag.textContent = 'Model';
      badges.appendChild(llmTag);
    }

    const conf = document.createElement('span');
    conf.className = 'chip-confidence';
    conf.textContent = `${Math.round(item.confidence * 100)}%`;
    badges.appendChild(conf);

    top.appendChild(titleSpan);
    top.appendChild(badges);
    body.appendChild(top);

    if (item.path && item.path !== item.title) {
      const pathSpan = document.createElement('span');
      pathSpan.className = 'chip-path';
      pathSpan.textContent = item.path;
      body.appendChild(pathSpan);
    }

    if (item.reason) {
      const reasonSpan = document.createElement('span');
      reasonSpan.className = 'chip-reason';
      reasonSpan.textContent = item.reason;
      body.appendChild(reasonSpan);
    }

    btn.appendChild(keyBadge);
    btn.appendChild(body);

    btn.addEventListener('click', () => {
      selectSuggestedFolder(item.id, { focusSave: true });
    });

    el.suggestionsList.appendChild(btn);
  });
  syncChipPressedStates();
}

function selectSuggestedFolder(folderId, opts = {}) {
  if (state.isSaving || isExistingMatchReadOnly() || state.organizeDone) return;
  state.userHasInteracted = true;
  state.deliberateFolderChoice = true;
  state.selectedFolderId = folderId;
  resetConflictAck();

  if (state.isNewFolderOpen) {
    setNewFolderOpen(false, { preserveSelection: true });
  }
  if (el.folderFilter.value) {
    el.folderFilter.value = '';
    populateDestinationSelect(state.writableFolders, folderId);
  } else {
    populateDestinationSelect(state.writableFolders, folderId);
  }

  syncChipPressedStates();
  if (opts.focusSave) {
    el.saveBtn.focus({ preventScroll: true });
  }
}

function openNewFolderWithProposal(folderName, parentId) {
  state.userHasInteracted = true;
  state.deliberateFolderChoice = true;
  resetConflictAck();
  setNewFolderOpen(true);
  el.newFolderName.value = folderName;
  if (state.writableFolders.some((f) => f.id === parentId)) {
    el.newFolderParent.value = parentId;
  }
  invalidateCreatedFolderState();
  validateNewFolderDuplicate();
  el.newFolderName.focus();
}

function renderCleanTitleSuggestion(candidate) {
  if (!state.settings?.suggestCleanTitle || !candidate) {
    el.cleanTitleRow.hidden = true;
    return;
  }
  const currentVal = el.titleInput.value.trim();
  if (candidate.trim().toLowerCase() === currentVal.toLowerCase()) {
    el.cleanTitleRow.hidden = true;
    return;
  }

  state.suggestedCleanTitle = candidate;
  state.cleanTitleApplied = false;
  el.cleanTitleText.textContent = candidate;
  el.applyCleanTitleBtn.querySelector('.clean-title-tag').textContent = 'Clean title';
  el.cleanTitleRow.hidden = false;
}

/**
 * Renders a new-folder idea chip. If the user has focused an existing new-folder chip when a late
 * Tier 2 model idea arrives, the focused chip stays completely frozen so pressing Enter never
 * activates a changed proposal; the model idea is offered separately in `#late-llm-wrap`.
 */
function renderNewFolderSuggestion(newFolder) {
  if (!newFolder) {
    if (!el.aiNewFolderWrap.contains(document.activeElement)) {
      el.aiNewFolderWrap.textContent = '';
      el.aiNewFolderWrap.hidden = true;
    }
    return;
  }

  const existingBtn = el.aiNewFolderWrap.querySelector('.ai-new-folder-chip');
  if (existingBtn && el.aiNewFolderWrap.contains(document.activeElement)) {
    const sameProposal =
      existingBtn.dataset.folderName === newFolder.name &&
      existingBtn.dataset.parentId === newFolder.parentId;
    if (!sameProposal && newFolder.source === 'llm') {
      upsertLateBanner(
        'new-folder',
        `Model idea: Create “${newFolder.name}” in ${newFolder.parentPath}`,
        'Use',
        () => {
          clearLateBanner('new-folder');
          openNewFolderWithProposal(newFolder.name, newFolder.parentId);
        }
      );
    }
    return;
  }

  el.aiNewFolderWrap.textContent = '';

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'ai-new-folder-chip';
  btn.dataset.folderName = newFolder.name;
  btn.dataset.parentId = newFolder.parentId;

  const left = document.createElement('span');
  const strong = document.createElement('strong');
  strong.textContent = `+ Create “${newFolder.name}”`;
  const sub = document.createElement('span');
  sub.className = 'chip-path chip-sub';
  sub.textContent = `Inside ${newFolder.parentPath} · ${newFolder.reason}`;
  left.appendChild(strong);
  left.appendChild(sub);

  const badge = document.createElement('span');
  badge.className = 'chip-source';
  badge.textContent = newFolder.source === 'local' ? 'Suggested' : 'Model idea';

  btn.appendChild(left);
  btn.appendChild(badge);

  btn.addEventListener('click', () => {
    openNewFolderWithProposal(
      btn.dataset.folderName || newFolder.name,
      btn.dataset.parentId || newFolder.parentId
    );
  });

  el.aiNewFolderWrap.appendChild(btn);
  el.aiNewFolderWrap.hidden = false;
}

function renderLateLlmAlternative(topItem) {
  if (!topItem || topItem.id === state.selectedFolderId) {
    clearLateBanner('folder');
    return;
  }

  upsertLateBanner(
    'folder',
    `Model suggests “${topItem.title}” (${Math.round(topItem.confidence * 100)}%)`,
    'Switch',
    () => {
      selectSuggestedFolder(topItem.id, { focusSave: true });
      clearLateBanner('folder');
    }
  );
}

/** The cluster folder name as the user left it in the editable field (whitespace-collapsed). */
function getClusterFolderName() {
  return String(el.clusterNameInput?.value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function updateClusterApplyLabel() {
  if (!state.cluster) return;
  const boxes = [...el.clusterItemsList.querySelectorAll('input[type="checkbox"]')];
  const checked = boxes.filter((b) => b.checked).length;
  const folderName = getClusterFolderName();
  // Say plainly that this also bookmarks the current page (unless this dialog already saved it),
  // and avoid "Create" because an existing folder with this name is reused.
  const savesPage = !state.commitState.createdBookmarkId;
  el.clusterApplyBtn.disabled = checked === 0 || !folderName || state.isSaving;
  el.clusterApplyBtn.textContent =
    checked === 0
      ? 'Check items to move'
      : !folderName
        ? 'Name the folder to move items'
        : savesPage
          ? `Save page & move ${checked} into “${folderName}”`
          : `Move ${checked} into “${folderName}”`;
  el.clusterSelectAllBtn.textContent =
    checked === boxes.length && boxes.length > 0 ? 'Unselect all' : 'Select all';
}

function renderClusterCard(cluster) {
  if (!state.settings?.suggestCluster || !cluster || state.existingMatch) {
    el.clusterCard.hidden = true;
    return;
  }

  state.cluster = cluster;
  const count = cluster.matchingBookmarks.length;
  el.clusterTitle.textContent = `Found ${count} related loose bookmark${count === 1 ? '' : 's'}`;
  el.clusterDesc.textContent = `Inside ${cluster.parentTitle} — check any links to group with this page:`;

  el.clusterItemsList.textContent = '';
  cluster.matchingBookmarks.forEach((bm, idx) => {
    const row = document.createElement('div');
    row.className = 'cluster-item-row';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.id = `cluster-bm-${idx}`;
    cb.value = bm.id;
    // Unchecked by default so bulk moves require explicit opt-in selection
    cb.checked = false;
    cb.addEventListener('change', () => {
      state.userHasInteracted = true;
      updateClusterApplyLabel();
    });

    const lbl = document.createElement('label');
    lbl.htmlFor = cb.id;
    lbl.textContent = bm.title;

    row.appendChild(cb);
    row.appendChild(lbl);
    el.clusterItemsList.appendChild(row);
  });

  // Prefill the generated name but let the user correct it before anything is created.
  el.clusterNameInput.value = cluster.suggestedName;
  el.clusterNameRow.hidden = false;
  el.clusterSelectAllBtn.hidden = false;
  el.clusterApplyBtn.hidden = false;
  updateClusterApplyLabel();
  el.clusterCard.hidden = false;
}

function invalidateCreatedFolderState() {
  state.commitState.createdFolderId = null;
  state.commitState.createdFolderName = '';
  state.commitState.createdFolderParentId = '';
}

function setNewFolderOpen(open, opts = {}) {
  state.isNewFolderOpen = open;
  el.newFolderPanel.hidden = !open;
  el.toggleNewFolderBtn.setAttribute('aria-expanded', String(open));
  el.toggleNewFolderBtn.textContent = open ? 'Use existing folder' : '+ New folder';
  el.folderSelect.disabled = open;
  el.folderFilter.disabled = open;
  if (!open) {
    setFieldError(el.newFolderName, el.newFolderError, '');
  }
  if (!opts.preserveSelection) {
    syncChipPressedStates();
  }
}

function validateNewFolderDuplicate() {
  if (!state.isNewFolderOpen) return null;
  const name = el.newFolderName.value.trim();
  const parentId = el.newFolderParent.value || state.defaultRootId;
  const dup = findDuplicateChildFolder(state.writableFolders, parentId, name);
  if (dup) {
    setFieldError(
      el.newFolderName,
      el.newFolderError,
      `“${dup.title}” already exists here — saving will reuse the existing folder.`,
      { isHint: true }
    );
    return dup;
  }
  setFieldError(el.newFolderName, el.newFolderError, '');
  return null;
}

function applyExistingMatchSelection(index) {
  if (state.isSaving) return;
  const match = state.exactMatches[index];
  if (!match) return;
  state.existingMatch = match;
  resetConflictAck();

  if (state.isNewFolderOpen) {
    setNewFolderOpen(false, { preserveSelection: true });
  }
  el.folderFilter.value = '';
  state.suggestedCleanTitle = null;
  state.cleanTitleApplied = false;
  state.titleBeforeClean = '';
  el.cleanTitleRow.hidden = true;
  setFieldError(el.titleInput, el.titleError, '');

  const rawExistingTitle = String(match.bookmark.title ?? '');
  state.snapshotLiveTitle = rawExistingTitle;
  state.initialBookmarkTitle = rawExistingTitle.trim();
  state.initialBookmarkParentId = String(match.folder.id);

  el.titleInput.value = rawExistingTitle || state.page.title || state.activeUrl;

  const isReadOnly = match.bookmark.writable === false || match.folder.writable === false;
  el.existingLocation.textContent = isReadOnly
    ? `Saved in managed (read-only) folder: ${match.folder.path}`
    : `Saved in ${match.folder.path}`;

  if (isReadOnly) {
    el.saveBtn.textContent = 'Save Changes';
    el.saveBtn.disabled = true;
    el.removeBtn.hidden = true;
    el.titleInput.disabled = true;
    el.applyCleanTitleBtn.disabled = true;
    el.folderSelect.textContent = '';
    const roOpt = document.createElement('option');
    roOpt.value = '';
    roOpt.textContent = `${match.folder.path} (read-only)`;
    roOpt.disabled = true;
    el.folderSelect.appendChild(roOpt);
    el.folderSelect.disabled = true;
    el.folderFilter.disabled = true;
    el.toggleNewFolderBtn.disabled = true;
    syncChipPressedStates();
    showError('This bookmark is managed by your browser policy and cannot be edited or removed.');
  } else {
    clearBanners();
    el.saveBtn.disabled = false;
    el.saveBtn.textContent = 'Save Changes';
    el.removeBtn.hidden = false;
    el.titleInput.disabled = false;
    el.applyCleanTitleBtn.disabled = false;
    el.folderSelect.disabled = false;
    el.folderFilter.disabled = false;
    el.toggleNewFolderBtn.disabled = false;
    state.selectedFolderId = match.folder.id;
    populateDestinationSelect(state.writableFolders, match.folder.id);
    syncChipPressedStates();

    if (state.settings?.suggestCleanTitle) {
      const clean = suggestLocalCleanTitle(el.titleInput.value, state.activeUrl, state.page?.siteName);
      if (clean) {
        renderCleanTitleSuggestion(clean);
      }
    }
  }
}

/**
 * Reconciles crash-safe session journal operations for this page against live bookmark state:
 * - Supports multiple concurrent or sequential operations (`opId`) for the SAME URL.
 * - Probes each operation's per-op Web Lock via `isOperationAlive()`: NEVER prunes or mutates
 *   an active in-flight operation while its owning window can still move bookmarks.
 * - Uses conditional `expectedRev` commits when updating or pruning dead/finished operations.
 */
async function restoreRecoverableUndoState(gen = state.loadGen) {
  if (state.isIncognito || !globalThis.chrome?.storage?.session || !state.activeUrl) return;
  // Cleanup finished here for an Undo that a closed dialog interrupted; the caller reloads if needed.
  const finishedCleanup = { removedAny: false, removedPage: false, folderTitles: [], keptChanged: false };
  // A Refresh can start a newer load while this one awaits storage; never let a stale load
  // install its page's Undo records or cluster card into the newer page's view.
  const isStale = () => gen !== state.loadGen;
  try {
    const pageUrlHash = await digestUrl(state.activeUrl);
    if (isStale()) return;
    const ops = await readClusterJournalOperations(pageUrlHash);
    if (isStale() || ops.length === 0) return;

    const byBookmarkId = new Map();
    const recoveredOps = new Map();

    for (const op of ops) {
      if (isStale()) return;
      if (!op?.opId || !Array.isArray(op.items) || op.items.length === 0) continue;

      // Never touch or reconcile an operation whose owner still holds its per-operation lock
      const alive = await isOperationAlive(op.opId, op);
      if (alive) continue;

      const recoverableForOp = [];
      for (const item of op.items) {
        if (!item?.id || !item?.urlHash || !item?.destFolderId || !item?.originalParentId) continue;
        const live = await getLiveBookmarkSafe(item.id);
        if (!live.exists || !live.node?.url) continue;
        const liveHash = await digestUrl(live.node.url);
        if (liveHash === item.urlHash && String(live.node.parentId) === String(item.destFolderId)) {
          const origParent = await getLiveBookmarkSafe(item.originalParentId);
          if (origParent.exists && !origParent.node?.url) {
            recoverableForOp.push({
              opId: op.opId,
              id: String(item.id),
              urlHash: item.urlHash,
              originalParentId: String(item.originalParentId),
              originalIndex: Number.isInteger(item.originalIndex) ? item.originalIndex : undefined,
              destFolderId: String(item.destFolderId),
              status: 'moved'
            });
          }
        }
      }

      if (recoverableForOp.length > 0) {
        // Clear BOTH abandoned `inFlight` AND abandoned `undoing` claims (even when 0 restores completed!)
        const needsWrite =
          Boolean(op.inFlight) ||
          Boolean(op.undoing) ||
          recoverableForOp.length !== op.items.length ||
          op.items.some((it) => it.status !== 'moved');
        let currentRev = op.rev;
        if (needsWrite) {
          const updated = await writeClusterOperation(
            op.opId,
            {
              opId: op.opId,
              pageUrlHash,
              folderId: op.folderId,
              ...pickCreations(op),
              inFlight: false,
              undoing: false,
              leaseUntil: 0,
              createdAt: op.createdAt,
              expiresAt: op.expiresAt,
              items: recoverableForOp
            },
            { expectedRev: op.rev }
          );
          if (!updated.ok) {
            // Another window concurrently modified or claimed this operation — skip stale snapshot
            continue;
          }
          if (updated.rev !== undefined) {
            currentRev = updated.rev;
          }
        }
        recoveredOps.set(op.opId, {
          opId: op.opId,
          rev: currentRev,
          folderId: op.folderId,
          pageUrlHash,
          ...pickCreations(op),
          createdAt: op.createdAt,
          expiresAt: op.expiresAt
        });
        for (const rec of recoverableForOp) {
          byBookmarkId.set(rec.id, rec);
        }
      } else if (op.undoing && hasCreations(op)) {
        // The user clicked Undo and every loose link is already back, but the dialog closed before
        // removing what this operation created. Finish that cleanup now (unchanged objects only),
        // then retire the entry. Without the `undoing` claim there is no proof the user asked for
        // Undo, so such entries are only retired, never acted on.
        const cleaned = await removeOperationCreations({
          ...pickCreations(op),
          folderId: op.folderId,
          pageUrlHash: op.pageUrlHash || pageUrlHash
        });
        await writeClusterOperation(op.opId, null, { expectedRev: op.rev });
        if (cleaned.removedPageId || cleaned.removedFolderId) {
          finishedCleanup.removedAny = true;
          if (cleaned.removedFolderTitle) finishedCleanup.folderTitles.push(cleaned.removedFolderTitle);
          if (cleaned.removedPageId) finishedCleanup.removedPage = true;
        }
        if (cleaned.keptChangedPage || cleaned.keptChangedFolder) finishedCleanup.keptChanged = true;
      } else {
        await writeClusterOperation(op.opId, null, { expectedRev: op.rev });
      }
    }

    if (isStale()) return;
    const recoverable = [...byBookmarkId.values()];
    if (recoverable.length > 0) {
      state.commitState.movedRecords = recoverable;
      state.commitState.recoveredOps = recoveredOps;
      el.clusterCard.hidden = false;
      el.clusterTitle.textContent = 'Recent cluster move';
      el.clusterDesc.textContent = `${recoverable.length} bookmark${recoverable.length === 1 ? '' : 's'} moved in this session.`;
      el.clusterItemsList.textContent = '';
      el.clusterNameRow.hidden = true;
      el.clusterSelectAllBtn.hidden = true;
      el.clusterApplyBtn.hidden = true;
      el.clusterUndoBtn.hidden = false;
    } else {
      state.commitState.movedRecords = [];
      state.commitState.recoveredOps = new Map();
    }
    return finishedCleanup;
  } catch {
    // Non-fatal
  }
}

async function runTier2Refinement(tier1Result, loadGen = state.loadGen) {
  if (state.settings.engineMode !== 'auto' || state.isIncognito) return;
  if (loadGen !== state.loadGen || state.closing || state.isSaving) return;

  clearLateBanner('retry');

  const hasPerm = await hasLocalhostPermission(state.settings.endpoint);
  if (loadGen !== state.loadGen || state.closing || state.isSaving) return;
  if (!hasPerm) {
    el.llmNote.textContent =
      'Local server refinement is paused (host permission not granted). Open Settings to review.';
    el.llmNote.hidden = false;
    return;
  }

  el.llmProgressWrap.hidden = false;
  el.llmProgressLabel.textContent =
    state.settings.provider === 'ollama'
      ? 'Refining with local Ollama…'
      : 'Refining with local server…';

  const compactFolders = state.writableFolders.map((f) => ({
    id: f.id,
    title: f.title,
    rawTitle: f.rawTitle,
    path: f.path,
    isRootContainer: f.isRootContainer,
    writable: f.writable,
    directBookmarkCount: f.directBookmarkCount,
    bookmarks: state.settings.sendExtendedContext
      ? f.bookmarks.slice(0, 4).map((b) => ({ title: b.title }))
      : []
  }));

  try {
    disconnectLlmPort();
    const port = chrome.runtime.connect({ name: 'llm-refine' });
    state.llmPort = port;
    let receivedReply = false;

    port.onMessage.addListener((response) => {
      if (state.llmPort !== port || loadGen !== state.loadGen || state.closing || state.isSaving) {
        return;
      }
      receivedReply = true;
      el.llmProgressWrap.hidden = true;
      disconnectLlmPort();

      if (!response?.ok) {
        if (response?.cancelled || response?.disabled) return;
        const noteParts = [response?.error || 'Local server unavailable.'];
        if (response?.hint) noteParts.push(response.hint);
        el.llmNote.textContent = `Kept built-in suggestions (${noteParts.join(' ')})`;
        el.llmNote.hidden = false;

        if (response?.timedOut && state.lastTier1Result) {
          const rawCapturedTitle = String(state.page?.title || state.activeUrl || 'captured page').trim();
          const shortCapturedTitle =
            rawCapturedTitle.length > 32 ? `${rawCapturedTitle.slice(0, 31)}…` : rawCapturedTitle;
          upsertLateBanner(
            'retry',
            `Timed out for “${shortCapturedTitle}”`,
            'Retry captured page',
            () => {
              el.llmNote.hidden = true;
              runTier2Refinement(state.lastTier1Result, loadGen);
            }
          );
        }
        return;
      }

      clearLateBanner('retry');
      el.llmNote.hidden = true;
      const secs = (response.elapsedMs / 1000).toFixed(1);
      el.engineMeta.textContent = `${response.model} · ${secs}s`;
      // The pill said "Built-in" even while model results were on screen.
      if (state.exactMatches.length === 0) {
        el.statePill.textContent = 'Built-in + model';
      }

      if (response.suggestions && response.suggestions.length > 0) {
        if (state.userHasInteracted) {
          renderLateLlmAlternative(response.suggestions[0]);
        } else {
          state.suggestions = response.suggestions;
          renderSuggestions();
        }
      }

      if (response.newFolder && !state.existingMatch) {
        renderNewFolderSuggestion(response.newFolder);
      }

      if (response.cleanTitle && !state.userHasInteracted && !isExistingMatchReadOnly()) {
        renderCleanTitleSuggestion(response.cleanTitle);
      }
    });

    port.onDisconnect.addListener(() => {
      if (state.llmPort !== port) return;
      el.llmProgressWrap.hidden = true;
      state.llmPort = null;
      if (!receivedReply && !state.closing && loadGen === state.loadGen) {
        el.llmNote.textContent =
          'Local server refinement disconnected — kept built-in browser suggestions.';
        el.llmNote.hidden = false;
      }
    });

    port.postMessage({
      type: 'REFINE_WITH_LLM',
      tabId: state.tab?.id,
      incognito: state.isIncognito,
      page: state.page,
      folders: compactFolders,
      tier1Result: {
        allScored: tier1Result.allScored.slice(0, 12).map((s) => ({ id: s.id, confidence: s.confidence }))
      },
      defaultRootId: state.defaultRootId
    });
  } catch {
    el.llmProgressWrap.hidden = true;
    el.llmNote.textContent = 'Kept built-in suggestions (could not reach background worker).';
    el.llmNote.hidden = false;
  }
}

/**
 * Detects same-origin SPA route changes, cross-origin/file->HTTPS navigations (where activeTab
 * hides `liveTab.url`), AND closed source tabs before any mutating bookmark action.
 *
 * Explicit confirmation (`state.driftConfirmation`) is strictly one-use and scoped to
 * `{ action, url, bookmarkId }`, consumed synchronously BEFORE any await so a failed or
 * conflicted Save can NEVER authorize a subsequent Remove or different action.
 */
async function checkForTabUrlDrift(actionKind, explicitBookmarkId = undefined) {
  const currentBookmarkId =
    explicitBookmarkId !== undefined
      ? explicitBookmarkId
      : state.existingMatch?.bookmark?.id
        ? String(state.existingMatch.bookmark.id)
        : null;
  const capturedUrl = state.activeUrl;
  const conf = state.driftConfirmation;
  state.driftConfirmation = null;

  if (
    conf &&
    conf.action === actionKind &&
    conf.url === capturedUrl &&
    conf.bookmarkId === currentBookmarkId
  ) {
    return false;
  }

  if (typeof state.tab?.id !== 'number') return false;

  let liveTab = null;
  let tabClosed = false;
  try {
    liveTab = await chrome.tabs.get(state.tab.id);
  } catch {
    tabClosed = true;
  }

  // If the dialog was refreshed or target selection changed while awaiting chrome.tabs.get,
  // abort displaying an obsolete banner.
  const latestBookmarkId = state.existingMatch?.bookmark?.id
    ? String(state.existingMatch.bookmark.id)
    : null;
  if (state.activeUrl !== capturedUrl || latestBookmarkId !== currentBookmarkId) {
    return true;
  }

  // The tab URL keeps Text Fragment directives (`#:~:text=…`) that the page's own URL drops,
  // so normalize before comparing or every highlight link would look like a navigation.
  const liveUrl = liveTab?.url ? stripFragmentDirective(liveTab.url) : '';
  const urlUnavailable = tabClosed || !liveTab || !liveUrl;
  const urlChanged = Boolean(liveUrl && liveUrl !== capturedUrl);

  if (urlUnavailable || urlChanged) {
    // Capture action, captured URL, AND bookmark ID at prompt creation so switching
    // duplicates or editing fields can never redirect a pending confirmation to another copy.
    state.pendingDriftPrompt = {
      action: actionKind,
      url: capturedUrl,
      bookmarkId: currentBookmarkId
    };
    if (tabClosed || !liveTab) {
      el.routeChangeText.textContent =
        'The original tab was closed after Bookmark Pilot opened. Confirm below if you still want to act on the originally captured URL.';
    } else if (!liveUrl) {
      el.routeChangeText.textContent =
        'This tab navigated to a different site or restricted page after Bookmark Pilot opened. Refresh for the new page, or continue using the original captured URL.';
    } else {
      el.routeChangeText.textContent =
        'This tab navigated to a new URL after Bookmark Pilot opened. Refresh for the new page, or continue using the original captured URL.';
    }
    el.routeKeepBtn.textContent =
      actionKind === 'remove'
        ? 'Remove original URL'
        : actionKind === 'cluster'
          ? 'Organize original URL'
          : 'Save original URL';
    el.routeRefreshBtn.hidden = tabClosed || !liveTab;
    el.routeChangeBanner.hidden = false;
    const focusTarget = el.routeRefreshBtn.hidden ? el.routeKeepBtn : el.routeRefreshBtn;
    if (typeof focusTarget?.focus === 'function') {
      focusTarget.focus();
    }
    return true;
  }
  state.pendingDriftPrompt = null;
  el.routeChangeBanner.hidden = true;
  return false;
}

async function handleSaveSubmit(event) {
  event.preventDefault();
  // Take submit lock and snapshot ALL transaction inputs synchronously BEFORE ANY await
  // so no overlapping UI event (e.g. switching #duplicate-select) can redirect writes to another copy.
  if (state.isSaving || !state.activeUrl) return;

  const tx = {
    activeUrl: state.activeUrl,
    title: el.titleInput.value.trim(),
    isNewFolderOpen: state.isNewFolderOpen,
    newFolderName: el.newFolderName.value.trim(),
    newFolderParentId: el.newFolderParent.value || state.defaultRootId,
    selectedFolderId: state.selectedFolderId,
    deliberateFolderChoice: state.deliberateFolderChoice,
    existingBookmarkId: state.existingMatch ? String(state.existingMatch.bookmark.id) : null,
    snapshotLiveTitle: state.snapshotLiveTitle,
    initialBookmarkTitle: state.initialBookmarkTitle,
    initialBookmarkParentId: state.initialBookmarkParentId
  };

  state.isSaving = true;
  setMutatingControlsDisabled(true);
  clearBanners();

  if (!tx.title) {
    state.driftConfirmation = null;
    unlockMutatingControls();
    setFieldError(el.titleInput, el.titleError, 'Enter a title for this bookmark.');
    el.titleInput.focus();
    return;
  }
  setFieldError(el.titleInput, el.titleError, '');

  if (tx.isNewFolderOpen) {
    if (!tx.newFolderName) {
      state.driftConfirmation = null;
      unlockMutatingControls();
      setFieldError(el.newFolderName, el.newFolderError, 'Enter a name for the new folder.');
      el.newFolderName.focus();
      return;
    }
  } else if (!tx.selectedFolderId || !state.writableFolders.some((f) => f.id === tx.selectedFolderId)) {
    state.driftConfirmation = null;
    unlockMutatingControls();
    showError('Select a writable destination folder or create a new folder.');
    el.folderSelect.focus();
    return;
  }

  const drifted = await checkForTabUrlDrift('save', tx.existingBookmarkId);
  if (drifted) {
    unlockMutatingControls();
    return;
  }

  let targetFolderId = tx.selectedFolderId;
  let effectiveSavedFolderId = targetFolderId;
  let userChangedFolder = !tx.existingBookmarkId;

  try {
    // For existing bookmarks, inspect live state BEFORE creating any new folder so we preserve
    // unrelated external edits and surface same-field conflicts without leaving orphan folders.
    let existingLiveNode = null;
    let userChangedTitle = true;

    if (tx.existingBookmarkId) {
      const bmId = tx.existingBookmarkId;
      const live = await getLiveBookmarkSafe(bmId);
      existingLiveNode = live.node;
      if (!existingLiveNode || existingLiveNode.url !== tx.activeUrl) {
        throw new Error('This bookmark changed or was deleted while the dialog was open.');
      }

      userChangedTitle = tx.title !== tx.initialBookmarkTitle;
      userChangedFolder =
        tx.isNewFolderOpen || String(targetFolderId) !== String(tx.initialBookmarkParentId);

      const liveChangedTitle =
        String(existingLiveNode.title ?? '') !== String(tx.snapshotLiveTitle ?? '');
      const liveChangedFolder =
        String(existingLiveNode.parentId) !== String(tx.initialBookmarkParentId);

      const titleConflict =
        userChangedTitle && liveChangedTitle && String(existingLiveNode.title ?? '') !== tx.title;
      const folderConflict = tx.isNewFolderOpen
        ? liveChangedFolder
        : userChangedFolder &&
          liveChangedFolder &&
          String(existingLiveNode.parentId) !== String(targetFolderId);

      if (titleConflict || folderConflict) {
        const targetSig = tx.isNewFolderOpen
          ? `new:${tx.newFolderParentId}:${tx.newFolderName}`
          : String(targetFolderId);
        const conflictKey = `${bmId}|${existingLiveNode.title}|${existingLiveNode.parentId}|${tx.title}|${targetSig}`;
        if (state.conflictAckKey !== conflictKey) {
          state.conflictAckKey = conflictKey;
          unlockMutatingControls();
          const fields = [];
          if (titleConflict) fields.push('title');
          if (folderConflict) fields.push('folder');
          showError(
            `This bookmark’s ${fields.join(' and ')} changed outside Bookmark Pilot while this dialog was open. Click Save Changes again to overwrite with your edit.`
          );
          return;
        }
      }
      resetConflictAck();
    }

    let renamedNow = false;
    let savedInsideDestLock = false;

    if (tx.isNewFolderOpen) {
      const parentId = tx.newFolderParentId;
      const folderName = tx.newFolderName;

      // Share the exact same destination lock + live child lookup as Organize so overlapping
      // manual "+ New folder" Save and Organize create only ONE folder and ONE source bookmark.
      await withDestinationLock(parentId, folderName, async () => {
        const canReuseCreated =
          state.commitState.createdFolderId &&
          state.commitState.createdFolderName === folderName &&
          state.commitState.createdFolderParentId === parentId;

        if (canReuseCreated) {
          targetFolderId = state.commitState.createdFolderId;
        } else {
          let existingSibling = null;
          if (typeof chrome.bookmarks.getChildren === 'function') {
            try {
              const liveChildren = await chrome.bookmarks.getChildren(parentId);
              const normName = folderName.trim().toLowerCase();
              existingSibling =
                (liveChildren || []).find(
                  (c) => !c.url && String(c.title || '').trim().toLowerCase() === normName
                ) || null;
            } catch {
              existingSibling = null;
            }
          }
          if (!existingSibling) {
            existingSibling = findDuplicateChildFolder(state.writableFolders, parentId, folderName);
          }

          if (existingSibling) {
            targetFolderId = String(existingSibling.id);
          } else {
            const createdFolder = await chrome.bookmarks.create({
              parentId,
              title: folderName
            });
            targetFolderId = String(createdFolder.id);
            state.commitState.createdFolderId = targetFolderId;
            state.commitState.createdFolderName = folderName;
            state.commitState.createdFolderParentId = parentId;
          }
        }

        if (!tx.existingBookmarkId && !state.commitState.createdBookmarkId) {
          let existingPageBm = null;
          if (typeof chrome.bookmarks.getChildren === 'function') {
            try {
              const destChildren = await chrome.bookmarks.getChildren(targetFolderId);
              existingPageBm =
                (destChildren || []).find((c) => c.url && c.url === tx.activeUrl) || null;
            } catch {
              existingPageBm = null;
            }
          }
          if (existingPageBm) {
            state.commitState.createdBookmarkId = String(existingPageBm.id);
            if (String(existingPageBm.title ?? '') !== tx.title) {
              await chrome.bookmarks.update(String(existingPageBm.id), { title: tx.title });
            }
          } else {
            const created = await chrome.bookmarks.create({
              parentId: targetFolderId,
              title: tx.title,
              url: tx.activeUrl
            });
            state.commitState.createdBookmarkId = String(created.id);
          }
          effectiveSavedFolderId = targetFolderId;
          savedInsideDestLock = true;
          showStatus('Bookmark saved.');
        }
      });
    }

    if (tx.existingBookmarkId && existingLiveNode) {
      // Strictly write to the exact bookmark ID captured before the first await
      const bmId = tx.existingBookmarkId;
      if (userChangedTitle && String(existingLiveNode.title ?? '') !== tx.title) {
        await chrome.bookmarks.update(bmId, { title: tx.title });
        renamedNow = true;
        // Keep edit baseline synced so if move fails below, retrying move does not see a false title conflict
        state.snapshotLiveTitle = tx.title;
        state.initialBookmarkTitle = tx.title;
      }
      if (userChangedFolder && String(existingLiveNode.parentId) !== String(targetFolderId)) {
        try {
          await chrome.bookmarks.move(bmId, { parentId: targetFolderId });
        } catch (moveErr) {
          if (renamedNow) {
            unlockMutatingControls();
            showError(
              `Title was updated to “${tx.title}”, but moving to the selected folder failed ` +
                `(${moveErr?.message || 'Unknown error'}). Choose another folder and click Save Changes to retry.`
            );
            return;
          }
          throw moveErr;
        }
      }
      effectiveSavedFolderId = userChangedFolder
        ? targetFolderId
        : String(existingLiveNode.parentId);
      showStatus('Bookmark updated.');
    } else if (!savedInsideDestLock) {
      if (state.commitState.createdBookmarkId) {
        const bmId = state.commitState.createdBookmarkId;
        await chrome.bookmarks.update(bmId, { title: tx.title });
        await chrome.bookmarks.move(bmId, { parentId: targetFolderId });
        effectiveSavedFolderId = targetFolderId;
        showStatus('Bookmark saved.');
      } else {
        const created = await chrome.bookmarks.create({
          parentId: targetFolderId,
          title: tx.title,
          url: tx.activeUrl
        });
        state.commitState.createdBookmarkId = String(created.id);
        effectiveSavedFolderId = targetFolderId;
        showStatus('Bookmark saved.');
      }
    }
  } catch (err) {
    unlockMutatingControls();
    showError(`Could not save bookmark: ${err?.message || 'Unknown error'}`);
    return;
  }

  if (!state.isIncognito) {
    try {
      if (!tx.existingBookmarkId || userChangedFolder || tx.deliberateFolderChoice) {
        await recordLastFolder(effectiveSavedFolderId, { incognito: false });
      }
      if (tx.deliberateFolderChoice || (tx.existingBookmarkId && userChangedFolder)) {
        const { hostname } = parseUrlMeta(tx.activeUrl);
        await recordFeedbackBoost(hostname, effectiveSavedFolderId, { incognito: false });
      }
    } catch {
      // Best-effort only
    }
  }

  state.closing = true;
  disconnectLlmPort();
  setTimeout(() => {
    window.close();
  }, 480);
}

async function handleRemoveBookmark() {
  if (!state.existingMatch || state.isSaving) return;
  const targetBmId = String(state.existingMatch.bookmark.id);
  const targetUrl = state.activeUrl;
  state.isSaving = true;
  setMutatingControlsDisabled(true);

  const drifted = await checkForTabUrlDrift('remove', targetBmId);
  if (drifted) {
    unlockMutatingControls();
    return;
  }

  try {
    if (!state.existingMatch || String(state.existingMatch.bookmark.id) !== targetBmId) {
      throw new Error('Selected bookmark copy changed before removal.');
    }
    const live = await getLiveBookmarkSafe(targetBmId);
    if (!live.exists || live.node.url !== targetUrl) {
      throw new Error('Bookmark no longer matches the current URL.');
    }
    await chrome.bookmarks.remove(targetBmId);
    showStatus('Bookmark removed.');
    state.closing = true;
    disconnectLlmPort();
    setTimeout(() => {
      window.close();
    }, 420);
  } catch (err) {
    unlockMutatingControls();
    showError(`Could not remove bookmark: ${err?.message || 'Unknown error'}`);
  }
}

async function handleClusterOrganize() {
  if (!state.cluster || !state.activeUrl || state.isSaving) return;
  const selectedIds = new Set(
    [...el.clusterItemsList.querySelectorAll('input[type="checkbox"]:checked')].map((cb) => cb.value)
  );
  if (selectedIds.size === 0) return;

  const capturedUrl = state.activeUrl;
  const title = el.titleInput.value.trim() || state.page.title || capturedUrl;
  state.isSaving = true;
  setMutatingControlsDisabled(true);
  clearBanners();

  const drifted = await checkForTabUrlDrift('cluster', null);
  if (drifted) {
    unlockMutatingControls();
    return;
  }

  const parentId = state.cluster.parentId || state.defaultRootId;
  const suggestedName = getClusterFolderName() || state.cluster.suggestedName;
  const canReuseClusterFolder =
    state.commitState.createdFolderId &&
    state.commitState.createdFolderName === suggestedName &&
    state.commitState.createdFolderParentId === parentId;
  let folderId = canReuseClusterFolder ? state.commitState.createdFolderId : null;
  let folderCreatedNow = false;
  let pageBookmarkCreatedNow = false;
  const pageUrlHash = await digestUrl(capturedUrl);
  const opId = generateOperationId();
  let opRev = undefined;
  const opCreatedAt = Date.now();
  let expiresAt = opCreatedAt + JOURNAL_TTL_MS;
  let opMovedItems = [];
  // What THIS operation created (IDs plus hashes of their titles, never URLs or titles), so Undo can
  // remove them again, but only while they are still exactly as created.
  let createdFolderIdForOp = null;
  let createdPageBookmarkIdForOp = null;
  let createdFolderSnapshot = null;
  let createdPageTitle = null;
  let creationsForOp = pickCreations(null);

  try {
    const alreadyMovedIds = new Set(state.commitState.movedRecords.map((r) => String(r.id)));
    const selectedBookmarks = state.cluster.matchingBookmarks.filter(
      (bm) => selectedIds.has(bm.id) && !alreadyMovedIds.has(String(bm.id))
    );

    if (selectedBookmarks.length === 0) {
      unlockMutatingControls();
      showStatus('All selected loose bookmarks have already been moved.');
      return;
    }

    // Serialize destination folder + current-page bookmark creation by (parentId, folderName)
    // so concurrent reviews of the same unbookmarked page create only ONE folder and ONE bookmark.
    await withDestinationLock(parentId, suggestedName, async () => {
      if (!folderId) {
        let existingChildFolder = null;
        if (typeof chrome.bookmarks.getChildren === 'function') {
          try {
            const liveChildren = await chrome.bookmarks.getChildren(parentId);
            const normName = suggestedName.trim().toLowerCase();
            existingChildFolder =
              (liveChildren || []).find(
                (c) => !c.url && String(c.title || '').trim().toLowerCase() === normName
              ) || null;
          } catch {
            existingChildFolder = null;
          }
        }
        if (!existingChildFolder) {
          existingChildFolder = findDuplicateChildFolder(
            state.writableFolders,
            parentId,
            suggestedName
          );
        }

        if (existingChildFolder) {
          folderId = String(existingChildFolder.id);
        } else {
          const createdFolder = await chrome.bookmarks.create({
            parentId,
            title: suggestedName
          });
          folderId = String(createdFolder.id);
          folderCreatedNow = true;
          // Record what the browser actually stored, not what we asked for.
          createdFolderSnapshot = {
            parentId: String(createdFolder.parentId ?? parentId),
            title: createdFolder.title ?? suggestedName
          };
        }
        state.commitState.createdFolderId = folderId;
        state.commitState.createdFolderName = suggestedName;
        state.commitState.createdFolderParentId = parentId;
      }

      if (!state.commitState.createdBookmarkId) {
        let existingPageBm = null;
        if (typeof chrome.bookmarks.getChildren === 'function') {
          try {
            const destChildren = await chrome.bookmarks.getChildren(folderId);
            existingPageBm =
              (destChildren || []).find((c) => c.url && c.url === capturedUrl) || null;
          } catch {
            existingPageBm = null;
          }
        }
        if (existingPageBm) {
          state.commitState.createdBookmarkId = String(existingPageBm.id);
        } else {
          const created = await chrome.bookmarks.create({
            parentId: folderId,
            title,
            url: capturedUrl
          });
          state.commitState.createdBookmarkId = String(created.id);
          pageBookmarkCreatedNow = true;
          createdPageTitle = created.title ?? title;
        }
      }
    });

    createdFolderIdForOp = folderCreatedNow ? String(folderId) : null;
    createdPageBookmarkIdForOp = pageBookmarkCreatedNow ? String(state.commitState.createdBookmarkId) : null;
    creationsForOp = {
      createdFolderId: createdFolderIdForOp,
      createdPageBookmarkId: createdPageBookmarkIdForOp,
      createdFolderParentId: createdFolderIdForOp ? createdFolderSnapshot?.parentId ?? null : null,
      createdFolderTitleHash: createdFolderIdForOp ? await digestTitle(createdFolderSnapshot?.title) : null,
      createdPageTitleHash: createdPageBookmarkIdForOp ? await digestTitle(createdPageTitle) : null
    };

    // Record each bookmark's original position in the pending journal BEFORE any move, so Undo
    // (including crash recovery) can put it back exactly where it was.
    const originalIndexById = new Map();
    if (typeof chrome.bookmarks.getChildren === 'function') {
      for (const pid of new Set(selectedBookmarks.map((bm) => String(bm.parentId)))) {
        try {
          const siblings = (await chrome.bookmarks.getChildren(pid)) || [];
          siblings.forEach((child, position) => {
            originalIndexById.set(
              String(child.id),
              Number.isInteger(child.index) ? child.index : position
            );
          });
        } catch {
          // Positions unknown for this parent: Undo falls back to appending.
        }
      }
    }
    const pendingItems = [];
    for (const bm of selectedBookmarks) {
      const originalIndex = originalIndexById.get(String(bm.id));
      pendingItems.push({
        opId,
        id: String(bm.id),
        urlHash: await digestUrl(bm.url),
        originalParentId: String(bm.parentId),
        originalIndex,
        destFolderId: String(folderId),
        status: 'pending'
      });
    }

    // Move from the highest original position down, so removing one bookmark never shifts the
    // recorded position of a bookmark that has not moved yet.
    const moveOrder = [...selectedBookmarks].sort(
      (a, b) =>
        (originalIndexById.get(String(b.id)) ?? -1) - (originalIndexById.get(String(a.id)) ?? -1)
    );

    // Insert every moved bookmark at the same slot in the destination, so they end up in their
    // original relative order (moving highest-first while inserting at one slot reverses twice).
    let destInsertAt;
    if (typeof chrome.bookmarks.getChildren === 'function') {
      try {
        destInsertAt = (await chrome.bookmarks.getChildren(String(folderId)))?.length;
      } catch {
        destInsertAt = undefined;
      }
    }

    let opItems = [...pendingItems];
    const skippedItems = [];
    let abortedOnInitialJournal = false;
    let journalConflictAborted = false;

    await withOperationLock(opId, async () => {
      if (!state.isIncognito) {
        try {
          const initRes = await writeClusterOperation(
            opId,
            {
              opId,
              pageUrlHash,
              folderId: String(folderId),
              ...creationsForOp,
              inFlight: true,
              leaseUntil: Date.now() + OPERATION_LEASE_MS,
              createdAt: opCreatedAt,
              expiresAt,
              items: opItems
            },
            { throwOnError: true, expectedRev: null }
          );
          if (!initRes.ok) {
            throw new Error('Could not initialize session Undo operation.');
          }
          opRev = initRes.rev;
        } catch (journalErr) {
          abortedOnInitialJournal = true;
          unlockMutatingControls();
          let createdSummary = 'No new folder or bookmark was created.';
          if (folderCreatedNow && pageBookmarkCreatedNow) {
            createdSummary = `New folder “${suggestedName}” and a bookmark for this page were already created.`;
          } else if (pageBookmarkCreatedNow) {
            createdSummary = `A bookmark for this page was already saved in existing folder “${suggestedName}”.`;
          } else if (folderCreatedNow) {
            createdSummary = `New folder “${suggestedName}” was already created.`;
          } else if (state.commitState.createdBookmarkId) {
            createdSummary = `This page is already saved in “${suggestedName}”.`;
          }
          showError(
            `Could not record session Undo recovery (${journalErr?.message || 'session storage failed'}), ` +
              `so no existing bookmarks were moved. ${createdSummary}`
          );
          return;
        }
      }

      const persistOpProgress = async (inFlightFlag) => {
        if (state.isIncognito) return true;
        const payload =
          opItems.length > 0
            ? {
                opId,
                pageUrlHash,
                folderId: String(folderId),
                ...creationsForOp,
                inFlight: inFlightFlag,
                leaseUntil: inFlightFlag ? Date.now() + OPERATION_LEASE_MS : 0,
                createdAt: opCreatedAt,
                expiresAt,
                items: opItems
              }
            : null;
        const res = await writeClusterOperation(opId, payload, { expectedRev: opRev });
        if (res.ok) {
          opRev = res.rev;
          return true;
        }
        if (res.conflict) {
          journalConflictAborted = true;
          return false;
        }
        return false;
      };

      for (const bm of moveOrder) {
        if (journalConflictAborted) break;
        const bmId = String(bm.id);
        const itemRef = opItems.find((entry) => entry.id === bmId && entry.status === 'pending');
        try {
          const live = await getLiveBookmarkSafe(bmId);
          if (!live.exists || live.node.url !== bm.url || String(live.node.parentId) !== String(bm.parentId)) {
            skippedItems.push(bm.title);
            opItems = opItems.filter((entry) => entry !== itemRef);
            await persistOpProgress(true);
            continue;
          }

          // Renew (or fail closed if already expired/pruned) BEFORE executing the native move
          if (!state.isIncognito && Date.now() >= expiresAt - 5_000) {
            expiresAt = Date.now() + JOURNAL_TTL_MS;
            const renewed = await persistOpProgress(true);
            if (!renewed) {
              journalConflictAborted = true;
              break;
            }
          }

          const origParentBeforeMove = String(live.node.parentId);
          if (itemRef && Number.isInteger(live.node.index)) {
            // Keep the freshest position in case the user reordered since the pending write.
            itemRef.originalIndex = live.node.index;
          }
          await chrome.bookmarks.move(
            bmId,
            Number.isInteger(destInsertAt)
              ? { parentId: folderId, index: destInsertAt }
              : { parentId: folderId }
          );
          if (itemRef) {
            itemRef.originalParentId = origParentBeforeMove;
            itemRef.destFolderId = String(folderId);
            itemRef.status = 'moved';
          }
          opMovedItems = opItems.filter((entry) => entry.status === 'moved');
          await persistOpProgress(true);
        } catch {
          const checkAfter = await getLiveBookmarkSafe(bmId);
          if (checkAfter.exists && String(checkAfter.node.parentId) === String(folderId) && itemRef) {
            itemRef.status = 'moved';
            opMovedItems = opItems.filter((entry) => entry.status === 'moved');
          } else {
            skippedItems.push(bm.title);
            opItems = opItems.filter((entry) => entry !== itemRef);
          }
          await persistOpProgress(true);
        }
      }

      opMovedItems = opItems.filter((entry) => entry.status === 'moved');
      opItems = opMovedItems;
      if (!journalConflictAborted) {
        await persistOpProgress(false);
      }
    });

    if (abortedOnInitialJournal) return;

    if (opMovedItems.length > 0) {
      const existingById = new Map(state.commitState.movedRecords.map((r) => [r.id, r]));
      for (const rec of opMovedItems) {
        existingById.set(rec.id, rec);
      }
      state.commitState.movedRecords = [...existingById.values()];
      // Private windows keep this metadata in memory only, so their Undo can also clean up.
      if (state.isIncognito || opRev !== undefined) {
        state.commitState.recoveredOps.set(opId, {
          opId,
          rev: opRev,
          folderId: String(folderId),
          pageUrlHash,
          ...creationsForOp,
          createdAt: opCreatedAt,
          expiresAt
        });
      }
    }

    if (journalConflictAborted) {
      unlockMutatingControls();
      el.clusterUndoBtn.hidden = state.commitState.movedRecords.length === 0;
      showError(
        'Stopped moving remaining bookmarks because the session Undo journal changed unexpectedly.'
      );
      return;
    }

    if (!state.isIncognito) {
      try {
        await recordLastFolder(folderId, { incognito: false });
        const { hostname } = parseUrlMeta(capturedUrl);
        await recordFeedbackBoost(hostname, folderId, { incognito: false });
      } catch {
        // Best-effort only
      }
    }

    const movedCount = state.commitState.movedRecords.length;
    if (skippedItems.length > 0) {
      const movedSet = new Set(state.commitState.movedRecords.map((r) => String(r.id)));
      for (const cb of el.clusterItemsList.querySelectorAll('input[type="checkbox"]')) {
        if (movedSet.has(String(cb.value))) {
          cb.checked = false;
          cb.disabled = true;
        }
      }
      unlockMutatingControls();
      el.clusterUndoBtn.hidden = movedCount === 0;
      if (
        state.isIncognito &&
        (movedCount > 0 || folderCreatedNow || pageBookmarkCreatedNow || state.commitState.createdBookmarkId)
      ) {
        el.cancelBtn.textContent = 'Done';
      }
      showError(
        `Saved page and moved ${movedCount} bookmark${movedCount === 1 ? '' : 's'} into “${suggestedName}”; ` +
          `skipped ${skippedItems.length} item${skippedItems.length === 1 ? '' : 's'} already moved, changed, or deleted.`
      );
      return;
    }

    // Keep the dialog open with Undo in view (it used to auto-close after 700 ms in normal
    // windows, leaving Undo reachable only by reopening Bookmark Pilot on the same page).
    const movedLabel = `${movedCount} bookmark${movedCount === 1 ? '' : 's'}`;
    const summary = pageBookmarkCreatedNow
      ? `Saved this page and moved ${movedLabel} into “${suggestedName}”.`
      : `Moved ${movedLabel} into “${suggestedName}”.`;
    state.organizeDone = true;
    unlockMutatingControls();
    el.clusterTitle.textContent = `Organized into “${suggestedName}”`;
    el.clusterDesc.textContent = state.isIncognito
      ? `${movedLabel} moved in this Private window.`
      : `${movedLabel} moved.`;
    el.clusterItemsList.textContent = '';
    el.clusterNameRow.hidden = true;
    el.clusterSelectAllBtn.hidden = true;
    el.clusterApplyBtn.hidden = true;
    el.clusterUndoBtn.hidden = movedCount === 0;
    el.saveBtn.disabled = true;
    el.cancelBtn.textContent = 'Done';
    showStatus(
      state.isIncognito
        ? `${summary} Undo is available until you click Done.`
        : `${summary} Undo is available here, or for 30 minutes when you reopen Bookmark Pilot on this page.`
    );
    // Prefer showing the actionable Undo card over the status line if both don't fit.
    revealInDialog(el.clusterCard);
    el.cancelBtn.focus({ preventScroll: true });
  } catch (err) {
    let finalRev = opRev;
    if (!state.isIncognito && opRev !== undefined) {
      const finRes = await writeClusterOperation(
        opId,
        opMovedItems.length > 0
          ? {
              opId,
              pageUrlHash,
              folderId: String(folderId || ''),
              ...creationsForOp,
              inFlight: false,
              leaseUntil: 0,
              createdAt: opCreatedAt,
              expiresAt,
              items: opMovedItems
            }
          : null,
        { expectedRev: opRev }
      );
      if (finRes?.ok && finRes.rev !== undefined) {
        finalRev = finRes.rev;
      }
    }
    if (opMovedItems.length > 0) {
      const existingById = new Map(state.commitState.movedRecords.map((r) => [r.id, r]));
      for (const rec of opMovedItems) {
        existingById.set(rec.id, rec);
      }
      state.commitState.movedRecords = [...existingById.values()];
      if (state.isIncognito || finalRev !== undefined) {
        state.commitState.recoveredOps.set(opId, {
          opId,
          rev: finalRev,
          folderId: String(folderId || ''),
          pageUrlHash,
          ...creationsForOp,
          createdAt: opCreatedAt,
          expiresAt
        });
      }
    }
    unlockMutatingControls();
    el.clusterUndoBtn.hidden = state.commitState.movedRecords.length === 0;
    showError(`Could not finish organizing cluster: ${err?.message || 'Unknown error'}`);
  }
}

/**
 * Removes the page bookmark and the folder that one Organize operation created, but only while
 * they are provably exactly as created. The user may have renamed, moved or filled them since
 * (in this dialog or any other window), and Undo must never delete their later edits:
 * - the page bookmark must still have the same URL and title (by hash), inside the operation's folder;
 * - the folder must still have the same title (by hash) and parent, and be empty.
 * Journal entries written before titles were recorded lack that evidence, so their objects are kept.
 */
async function removeOperationCreations(info) {
  const result = {
    removedPageId: null,
    removedFolderId: null,
    removedFolderTitle: '',
    keptChangedPage: false,
    keptChangedFolder: false
  };
  if (!info) return result;

  if (info.createdPageBookmarkId) {
    const page = await getLiveBookmarkSafe(info.createdPageBookmarkId);
    if (page.exists && page.node?.url) {
      const unchanged =
        Boolean(info.pageUrlHash && info.createdPageTitleHash) &&
        String(page.node.parentId) === String(info.folderId) &&
        (await digestUrl(page.node.url)) === info.pageUrlHash &&
        (await digestTitle(page.node.title)) === info.createdPageTitleHash;
      if (unchanged) {
        try {
          await chrome.bookmarks.remove(String(info.createdPageBookmarkId));
          result.removedPageId = String(info.createdPageBookmarkId);
        } catch {
          // Leave it in place; the folder check below will then keep the folder too.
        }
      } else {
        result.keptChangedPage = true;
      }
    }
  }

  if (info.createdFolderId && typeof chrome.bookmarks.getChildren === 'function') {
    const folder = await getLiveBookmarkSafe(info.createdFolderId);
    if (folder.exists && !folder.node?.url) {
      const unchanged =
        Boolean(info.createdFolderTitleHash && info.createdFolderParentId) &&
        String(folder.node.parentId) === String(info.createdFolderParentId) &&
        (await digestTitle(folder.node.title)) === info.createdFolderTitleHash;
      if (!unchanged) {
        result.keptChangedFolder = true;
      } else {
        try {
          const children = await chrome.bookmarks.getChildren(String(info.createdFolderId));
          if ((children || []).length === 0) {
            await chrome.bookmarks.remove(String(info.createdFolderId));
            result.removedFolderId = String(info.createdFolderId);
            result.removedFolderTitle = String(folder.node.title || '');
          }
        } catch {
          // Non-empty or already gone: keep it.
        }
      }
    }
  }

  return result;
}

async function reloadCurrentTarget() {
  const targetTabId =
    typeof state.reviewTabId === 'number'
      ? state.reviewTabId
      : typeof state.tab?.id === 'number'
        ? state.tab.id
        : null;
  if (targetTabId === null) return false;
  await loadPopupForTab(targetTabId, { expectedIncognito: state.isIncognito });
  return true;
}

async function handleClusterUndo() {
  if (state.commitState.movedRecords.length === 0 || state.isSaving) return;
  state.isSaving = true;
  setMutatingControlsDisabled(true);

  // Fallback only: each operation's own journal hash is preferred, so Undo can never re-key
  // another page's operation to whatever page this window happens to show now.
  const currentPageUrlHash = await digestUrl(state.activeUrl);
  let reloadAfterUndo = false;
  let finalBanner = null;
  const setBanner = (kind, text) => {
    finalBanner = { kind, text };
    if (kind === 'error') showError(text);
    else showStatus(text);
  };

  const executeUndoCore = async (recordsToUndo, claimedOpsById, staleCount) => {
    const opInfo = (opId) =>
      claimedOpsById.get(opId)?.entry || state.commitState.recoveredOps.get(opId) || null;
    const NO_INDEX = Number.MAX_SAFE_INTEGER;
    // Newest operation first; within an operation, lowest original position first. Organize moved
    // highest-position-first, so this exact reverse keeps every recorded position valid.
    const ordered = [...recordsToUndo].sort((a, b) => {
      const createdA = Number(opInfo(a.opId)?.createdAt || 0);
      const createdB = Number(opInfo(b.opId)?.createdAt || 0);
      if (createdA !== createdB) return createdB - createdA;
      const opA = String(a.opId || '');
      const opB = String(b.opId || '');
      if (opA !== opB) return opA < opB ? -1 : 1;
      const idxA = Number.isInteger(a.originalIndex) ? a.originalIndex : NO_INDEX;
      const idxB = Number.isInteger(b.originalIndex) ? b.originalIndex : NO_INDEX;
      return idxA - idxB;
    });

    let restored = 0;
    let skippedNewer = 0;
    const remainingFailed = [];

    for (const rec of ordered) {
      const live = await getLiveBookmarkSafe(rec.id);
      if (!live.exists || !live.node?.url) {
        skippedNewer++;
        continue;
      }

      const liveHash = await digestUrl(live.node.url);
      if (liveHash !== rec.urlHash || String(live.node.parentId) !== String(rec.destFolderId)) {
        skippedNewer++;
        continue;
      }

      const origParent = await getLiveBookmarkSafe(rec.originalParentId);
      if (!origParent.exists || origParent.node?.url) {
        skippedNewer++;
        continue;
      }

      // Put it back at its recorded position (clamped if the folder shrank), else append.
      const dest = { parentId: rec.originalParentId };
      if (Number.isInteger(rec.originalIndex) && typeof chrome.bookmarks.getChildren === 'function') {
        try {
          const siblings = await chrome.bookmarks.getChildren(String(rec.originalParentId));
          dest.index = Math.min(rec.originalIndex, (siblings || []).length);
        } catch {
          // Fall back to appending
        }
      }

      try {
        await chrome.bookmarks.move(rec.id, dest);
        restored++;
      } catch {
        remainingFailed.push(rec);
      }
    }

    state.commitState.movedRecords = remainingFailed;

    // Remove what each fully undone operation created (its page bookmark, then its folder if empty).
    const failedOpIds = new Set(remainingFailed.map((r) => r.opId).filter(Boolean));
    const opOrder = [...new Set(ordered.map((r) => r.opId).filter(Boolean))];
    let removedPageCount = 0;
    const removedFolderTitles = [];
    let keptChanged = false;
    for (const opId of opOrder) {
      if (failedOpIds.has(opId)) continue;
      const cleaned = await removeOperationCreations(opInfo(opId));
      if (cleaned.keptChangedPage || cleaned.keptChangedFolder) keptChanged = true;
      if (cleaned.removedPageId) {
        removedPageCount++;
        if (state.commitState.createdBookmarkId === cleaned.removedPageId) {
          state.commitState.createdBookmarkId = null;
        }
        if (state.exactMatches.some((m) => String(m.bookmark.id) === cleaned.removedPageId)) {
          reloadAfterUndo = true;
        }
      }
      if (cleaned.removedFolderId) {
        removedFolderTitles.push(cleaned.removedFolderTitle || 'new folder');
        if (state.commitState.createdFolderId === cleaned.removedFolderId) {
          invalidateCreatedFolderState();
        }
      }
    }

    let finalizeFailedCount = 0;
    if (!state.isIncognito) {
      const remainingByOp = new Map();
      for (const rec of remainingFailed) {
        if (!rec.opId) continue;
        if (!remainingByOp.has(rec.opId)) remainingByOp.set(rec.opId, []);
        remainingByOp.get(rec.opId).push(rec);
      }

      for (const [opId, claimedOp] of claimedOpsById.entries()) {
        const meta = state.commitState.recoveredOps.get(opId);
        const info = opInfo(opId);
        const left = remainingByOp.get(opId) || [];
        if (left.length > 0) {
          const res = await writeClusterOperation(
            opId,
            {
              opId,
              pageUrlHash: info?.pageUrlHash || meta?.pageUrlHash || currentPageUrlHash,
              folderId: meta?.folderId || left[0].destFolderId,
              ...pickCreations(info),
              inFlight: false,
              undoing: false,
              leaseUntil: 0,
              createdAt: meta?.createdAt || Date.now(),
              expiresAt: meta?.expiresAt || Date.now() + JOURNAL_TTL_MS,
              items: left
            },
            { expectedRev: claimedOp.rev }
          );
          if (res.ok && res.rev !== undefined && meta) {
            meta.rev = res.rev;
          } else if (!res.ok) {
            finalizeFailedCount++;
          }
        } else {
          const res = await writeClusterOperation(opId, null, { expectedRev: claimedOp.rev });
          if (res.ok) {
            state.commitState.recoveredOps.delete(opId);
          } else {
            finalizeFailedCount++;
          }
        }
      }
    }

    el.clusterUndoBtn.hidden = remainingFailed.length === 0;
    if (remainingFailed.length === 0 && el.clusterApplyBtn.hidden) {
      el.clusterCard.hidden = true;
    }
    // Undoing an Organize made in this dialog fully: reload so Save, suggestions and the
    // cluster card reflect the restored bookmarks instead of the disabled "organized" state.
    if (remainingFailed.length === 0 && state.organizeDone) {
      reloadAfterUndo = true;
    }

    const plural = restored === 1 ? '' : 's';
    if (remainingFailed.length > 0) {
      setBanner(
        'error',
        `Restored ${restored} bookmark${plural}, but ${remainingFailed.length} could not be moved back.`
      );
    } else if (finalizeFailedCount > 0) {
      setBanner(
        'error',
        `Restored ${restored} bookmark${plural}, but could not clear the session Undo record.`
      );
    } else {
      const notes = [];
      if (skippedNewer > 0) notes.push(`${skippedNewer} already moved or deleted`);
      if (staleCount > 0) notes.push('other operations already undone');
      if (keptChanged) notes.push('kept the new folder or bookmark you changed');
      const suffix = notes.length > 0 ? ` (${notes.join('; ')})` : '';
      let cleanupText = '';
      if (removedFolderTitles.length === 1) {
        cleanupText =
          ` and removed the new folder “${removedFolderTitles[0]}”` +
          (removedPageCount > 0 ? ' with this page’s bookmark' : '');
      } else if (removedFolderTitles.length > 1) {
        cleanupText = ` and removed ${removedFolderTitles.length} new folders`;
      } else if (removedPageCount > 0) {
        cleanupText = ' and removed this page’s new bookmark';
      }
      setBanner(
        'status',
        `Restored ${restored} bookmark${plural} to ${restored === 1 ? 'its' : 'their'} original position${plural}${cleanupText}${suffix}.`
      );
    }
  };

  try {
    if (state.isIncognito) {
      await executeUndoCore(state.commitState.movedRecords, new Map(), 0);
    } else {
      await runJournaledUndo(executeUndoCore, setBanner);
    }
  } catch (err) {
    setBanner(
      'error',
      `Could not start Undo (${err?.message || 'session storage error'}). Click Undo organize to retry.`
    );
  } finally {
    unlockMutatingControls();
  }

  // The page bookmark this popup was editing was removed by Undo: reload so the dialog no longer
  // offers to edit or remove a bookmark that is gone, then keep the result visible.
  if (reloadAfterUndo && !state.closing) {
    try {
      if ((await reloadCurrentTarget()) && finalBanner) {
        if (finalBanner.kind === 'error') showError(finalBanner.text);
        else showStatus(finalBanner.text);
      }
    } catch {
      // Keep the current view; the banner already describes the result.
    }
  }
}

/**
 * Claims this page's journaled operations and runs Undo while holding their per-operation Web Locks.
 */
async function runJournaledUndo(executeUndoCore, setBanner) {
  const opClaims = [];
  const opIdsToLock = [];
  const seenOpIds = new Set();
  for (const rec of state.commitState.movedRecords) {
    if (rec.opId && !seenOpIds.has(rec.opId)) {
      seenOpIds.add(rec.opId);
      opIdsToLock.push(rec.opId);
      const meta = state.commitState.recoveredOps.get(rec.opId);
      opClaims.push({ opId: rec.opId, expectedRev: meta?.rev });
    }
  }

  // Hold per-operation Web Locks across the ENTIRE Undo lifecycle — from BEFORE claim
  // through the last bookmark move and final journal deletion/update — so:
  // 1. Passive reviews opened mid-Undo see `isOperationAlive === true` and never rewrite our claim.
  // 2. If this popup closes or crashes mid-Undo (even before the 1st restore), Chromium
  //    auto-releases the lock so a fresh review cleanly clears `undoing` and recovers Undo.
  await withOperationLocks(opIdsToLock, async () => {
    let recordsToUndo = state.commitState.movedRecords;
    const claimedOpsById = new Map();
    let staleCount = 0;

    if (opClaims.length > 0) {
      const { claimed, staleOpIds } = await claimClusterOperationsForUndo(opClaims);
      for (const c of claimed) {
        claimedOpsById.set(c.opId, c);
        const meta = state.commitState.recoveredOps.get(c.opId);
        if (meta) {
          meta.rev = c.rev;
        } else {
          state.commitState.recoveredOps.set(c.opId, {
            opId: c.opId,
            rev: c.rev,
            folderId: c.entry.folderId,
            pageUrlHash: c.entry.pageUrlHash,
            createdFolderId: c.entry.createdFolderId ?? null,
            createdPageBookmarkId: c.entry.createdPageBookmarkId ?? null,
            createdAt: c.entry.createdAt,
            expiresAt: c.entry.expiresAt
          });
        }
      }
      staleCount = staleOpIds.length;
      for (const staleId of staleOpIds) {
        state.commitState.recoveredOps.delete(staleId);
      }
      recordsToUndo = state.commitState.movedRecords.filter(
        (rec) => rec.opId && claimedOpsById.has(rec.opId)
      );

      if (recordsToUndo.length === 0) {
        state.commitState.movedRecords = [];
        el.clusterUndoBtn.hidden = true;
        if (el.clusterApplyBtn.hidden) {
          el.clusterCard.hidden = true;
        }
        setBanner('status', 'This cluster move was already undone or updated in another window.');
        return;
      }
    }

    await executeUndoCore(recordsToUndo, claimedOpsById, staleCount);
  });
}

function bindEvents() {
  el.openSettingsBtn.addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });

  el.cancelBtn.addEventListener('click', () => {
    state.closing = true;
    disconnectLlmPort();
    window.close();
  });

  window.addEventListener('pagehide', () => {
    state.closing = true;
    disconnectLlmPort();
  });

  el.form.addEventListener('submit', handleSaveSubmit);
  el.removeBtn.addEventListener('click', handleRemoveBookmark);
  el.clusterApplyBtn.addEventListener('click', handleClusterOrganize);
  el.suggestionsList.addEventListener('keydown', handleChipGroupKeydown);
  el.clusterUndoBtn.addEventListener('click', handleClusterUndo);

  el.clusterSelectAllBtn.addEventListener('click', () => {
    state.userHasInteracted = true;
    const boxes = [...el.clusterItemsList.querySelectorAll('input[type="checkbox"]')].filter(
      (b) => !b.disabled
    );
    const allChecked = boxes.length > 0 && boxes.every((b) => b.checked);
    for (const cb of boxes) cb.checked = !allChecked;
    updateClusterApplyLabel();
  });

  el.clusterNameInput.addEventListener('input', () => {
    state.userHasInteracted = true;
    updateClusterApplyLabel();
  });

  // Enter in the cluster name must never trigger the main form's Save; move focus to the
  // Organize button instead so the bulk move stays a deliberate second action.
  el.clusterNameInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    if (!el.clusterApplyBtn.disabled && typeof el.clusterApplyBtn.focus === 'function') {
      el.clusterApplyBtn.focus();
    }
  });

  el.form.addEventListener('pointerdown', () => {
    state.userHasInteracted = true;
  });
  el.form.addEventListener('focusin', (e) => {
    if (e.target && e.target !== el.saveBtn) {
      state.userHasInteracted = true;
    }
  });

  el.duplicateSelect.addEventListener('change', () => {
    if (state.isSaving) return;
    state.userHasInteracted = true;
    applyExistingMatchSelection(Number(el.duplicateSelect.value));
  });

  // In-place Refresh matches the initiating privacy context and preserves the tracked tab ID
  // without reloading and losing single-use reviewTokens
  el.routeRefreshBtn.addEventListener('click', async () => {
    if (state.isSaving) return;
    const wasIncognito = state.isIncognito;
    const targetTabId =
      typeof state.reviewTabId === 'number'
        ? state.reviewTabId
        : typeof state.tab?.id === 'number'
          ? state.tab.id
          : null;
    await loadPopupForTab(targetTabId, { expectedIncognito: wasIncognito });
  });

  el.routeKeepBtn.addEventListener('click', () => {
    const pending = state.pendingDriftPrompt;
    clearPendingDriftPrompt();
    if (!pending || pending.url !== state.activeUrl) return;

    const currentBookmarkId = state.existingMatch?.bookmark?.id
      ? String(state.existingMatch.bookmark.id)
      : null;
    // Refuse to approve if the selected duplicate bookmark copy changed since the banner opened
    if (pending.bookmarkId !== currentBookmarkId) return;

    state.driftConfirmation = {
      action: pending.action,
      url: pending.url,
      bookmarkId: pending.bookmarkId
    };
    if (pending.action === 'remove') {
      handleRemoveBookmark();
    } else if (pending.action === 'cluster') {
      handleClusterOrganize();
    } else {
      el.form.requestSubmit();
    }
  });

  el.titleInput.addEventListener('input', () => {
    state.userHasInteracted = true;
    resetConflictAck();
    if (el.titleInput.value.trim()) {
      setFieldError(el.titleInput, el.titleError, '');
    }
    state.cleanTitleApplied = false;
    el.cleanTitleRow.hidden = true;
  });

  el.titleInput.addEventListener('blur', () => {
    if (!el.titleInput.value.trim()) {
      setFieldError(el.titleInput, el.titleError, 'Enter a title for this bookmark.');
    }
  });

  el.applyCleanTitleBtn.addEventListener('click', () => {
    state.userHasInteracted = true;
    resetConflictAck();
    const tag = el.applyCleanTitleBtn.querySelector('.clean-title-tag');
    if (!state.cleanTitleApplied && state.suggestedCleanTitle) {
      state.titleBeforeClean = el.titleInput.value;
      el.titleInput.value = state.suggestedCleanTitle;
      state.cleanTitleApplied = true;
      tag.textContent = 'Undo clean';
      el.cleanTitleText.textContent = state.titleBeforeClean;
    } else {
      el.titleInput.value = state.titleBeforeClean;
      state.cleanTitleApplied = false;
      tag.textContent = 'Clean title';
      el.cleanTitleText.textContent = state.suggestedCleanTitle || '';
    }
    setFieldError(el.titleInput, el.titleError, '');
  });

  el.folderFilter.addEventListener('input', () => {
    state.userHasInteracted = true;
    const filtered = filterFolders(state.writableFolders, el.folderFilter.value);
    populateDestinationSelect(filtered, state.selectedFolderId);
    syncChipPressedStates();
  });

  el.folderFilter.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      state.userHasInteracted = true;
      const filtered = filterFolders(state.writableFolders, el.folderFilter.value);
      if (filtered.length === 1) {
        state.selectedFolderId = filtered[0].id;
        state.deliberateFolderChoice = true;
        resetConflictAck();
        populateDestinationSelect(filtered, filtered[0].id);
        syncChipPressedStates();
      }
      el.folderSelect.focus();
    }
  });

  el.folderSelect.addEventListener('change', () => {
    state.userHasInteracted = true;
    state.deliberateFolderChoice = true;
    resetConflictAck();
    if (el.folderSelect.value) {
      state.selectedFolderId = el.folderSelect.value;
      if (el.folderFilter.value.trim()) {
        const filtered = filterFolders(state.writableFolders, el.folderFilter.value);
        populateDestinationSelect(filtered, state.selectedFolderId);
      }
      syncChipPressedStates();
    }
  });

  el.toggleNewFolderBtn.addEventListener('click', () => {
    state.userHasInteracted = true;
    resetConflictAck();
    const nextOpen = !state.isNewFolderOpen;
    setNewFolderOpen(nextOpen);
    if (nextOpen) {
      el.newFolderName.focus();
    }
  });

  el.cancelNewFolderBtn.addEventListener('click', () => {
    if (state.isSaving) return;
    resetConflictAck();
    setNewFolderOpen(false);
    el.toggleNewFolderBtn.focus();
  });

  el.newFolderName.addEventListener('input', () => {
    state.userHasInteracted = true;
    resetConflictAck();
    invalidateCreatedFolderState();
    if (el.newFolderName.value.trim()) {
      validateNewFolderDuplicate();
    } else {
      setFieldError(el.newFolderName, el.newFolderError, '');
    }
  });

  el.newFolderParent.addEventListener('change', () => {
    state.userHasInteracted = true;
    resetConflictAck();
    invalidateCreatedFolderState();
    if (el.newFolderName.value.trim()) {
      validateNewFolderDuplicate();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.isComposing) return;

    if (e.key === 'Escape' && state.isNewFolderOpen) {
      if (state.isSaving) return;
      e.preventDefault();
      resetConflictAck();
      setNewFolderOpen(false);
      el.toggleNewFolderBtn.focus();
      return;
    }

    const activeTag = document.activeElement?.tagName;
    const isInteractiveField = Boolean(
      document.activeElement &&
        (activeTag === 'INPUT' ||
          activeTag === 'TEXTAREA' ||
          activeTag === 'SELECT' ||
          document.activeElement.isContentEditable)
    );

    if (
      !isInteractiveField &&
      !state.isSaving &&
      !el.saveBtn.disabled &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      (e.key === '1' || e.key === '2' || e.key === '3')
    ) {
      const idx = Number(e.key) - 1;
      const pick = state.suggestions[idx];
      if (pick) {
        e.preventDefault();
        selectSuggestedFolder(pick.id, { focusSave: true });
      }
    }
  });
}

/**
 * Resolves the target tab via explicit tab ID (on in-place Refresh), an opaque expiring
 * URL-free session token (from right-click fallback), or the active tab in the current window.
 */
async function resolveTargetTab(explicitTabId = null, opts = {}) {
  if (typeof explicitTabId === 'number') {
    const expectedIncognito = Boolean(opts.expectedIncognito);
    try {
      const liveTab = await chrome.tabs.get(explicitTabId);
      // Match initiating privacy context: Private toolbar popups refresh their own Private tab,
      // while ordinary popups/fallback windows NEVER cross into Private tabs.
      if (liveTab && Boolean(liveTab.incognito) === expectedIncognito) {
        return liveTab;
      }
    } catch {
      return null;
    }
    return null;
  }

  const params = new URLSearchParams(window.location.search);
  const reviewToken = params.get('reviewToken');

  if (reviewToken && globalThis.chrome?.storage?.session) {
    const handle = await consumeReviewHandle(reviewToken);
    if (handle && !handle.incognito && typeof handle.tabId === 'number') {
      state.reviewTabId = handle.tabId;
      try {
        const liveTab = await chrome.tabs.get(handle.tabId);
        // Ordinary fallback tokens are strictly private-tab-ineligible
        if (liveTab && !liveTab.incognito) return liveTab;
      } catch {
        return null;
      }
    }
    return null;
  }

  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs?.[0] || null;
}

function resetUiForReload() {
  state.loadGen++;
  state.organizeDone = false;
  disconnectLlmPort();
  clearBanners();
  el.routeChangeBanner.hidden = true;
  el.routeRefreshBtn.hidden = false;
  el.routeRefreshBtn.disabled = false;
  el.routeKeepBtn.disabled = false;
  el.existingBar.hidden = true;
  el.duplicatePickerWrap.hidden = true;
  el.duplicateSelect.textContent = '';
  el.duplicateSelect.disabled = false;
  el.nearMatchNote.hidden = true;
  el.urlHost.textContent = 'Loading current tab…';
  el.engineMeta.textContent = 'Analyzing…';
  el.titleInput.value = '';
  el.titleInput.disabled = false;
  el.cleanTitleRow.hidden = true;
  el.applyCleanTitleBtn.disabled = false;
  el.llmProgressWrap.hidden = true;
  el.suggestionsList.textContent = '';
  el.lateLlmWrap.textContent = '';
  el.lateLlmWrap.hidden = true;
  el.aiNewFolderWrap.textContent = '';
  el.aiNewFolderWrap.hidden = true;
  el.llmNote.hidden = true;
  el.clusterCard.hidden = true;
  el.clusterItemsList.textContent = '';
  el.clusterNameRow.hidden = true;
  el.clusterNameInput.value = '';
  el.clusterNameInput.disabled = false;
  el.clusterSelectAllBtn.hidden = false;
  el.clusterSelectAllBtn.disabled = false;
  el.clusterApplyBtn.hidden = false;
  el.clusterApplyBtn.disabled = false;
  el.clusterUndoBtn.hidden = true;
  el.clusterUndoBtn.disabled = false;
  el.folderFilterWrap.hidden = true;
  el.folderFilter.value = '';
  el.folderFilter.disabled = true;
  el.folderSelect.textContent = '';
  el.folderSelect.disabled = true;
  el.toggleNewFolderBtn.disabled = true;
  el.cancelNewFolderBtn.disabled = false;
  el.newFolderName.value = '';
  el.newFolderName.disabled = false;
  el.newFolderParent.textContent = '';
  el.newFolderParent.disabled = false;
  el.removeBtn.hidden = true;
  el.removeBtn.disabled = false;
  el.cancelBtn.textContent = 'Cancel';
  el.saveBtn.textContent = 'Save Bookmark';
  el.saveBtn.disabled = false;
  state.isSaving = false;
  el.statePill.textContent = 'Built-in';
  el.statePill.classList.remove('is-bookmarked');
  setFieldError(el.titleInput, el.titleError, '');
  setFieldError(el.newFolderName, el.newFolderError, '');
  state.isNewFolderOpen = false;
  el.newFolderPanel.hidden = true;
  el.toggleNewFolderBtn.setAttribute('aria-expanded', 'false');
  el.toggleNewFolderBtn.textContent = '+ New folder';

  state.tab = null;
  state.activeUrl = '';
  state.page = null;
  state.folders = [];
  state.writableFolders = [];
  state.looseBookmarks = [];
  state.userHasInteracted = false;
  state.deliberateFolderChoice = false;
  state.driftConfirmation = null;
  state.pendingDriftPrompt = null;
  state.exactMatches = [];
  state.existingMatch = null;
  state.snapshotLiveTitle = '';
  state.initialBookmarkTitle = '';
  state.initialBookmarkParentId = '';
  state.conflictAckKey = '';
  state.suggestions = [];
  state.lastTier1Result = null;
  state.cluster = null;
  state.suggestedCleanTitle = null;
  state.titleBeforeClean = '';
  state.cleanTitleApplied = false;
  state.commitState = {
    createdFolderId: null,
    createdFolderName: '',
    createdFolderParentId: '',
    createdBookmarkId: null,
    recoveredOps: new Map(),
    movedRecords: []
  };
}

async function loadPopupForTab(explicitTabId = null, opts = {}) {
  resetUiForReload();
  const gen = state.loadGen;
  const isRefresh = typeof explicitTabId === 'number';
  const hasReviewToken = new URLSearchParams(window.location.search).has('reviewToken');

  try {
    const [tab, tree, settings, feedbackBoosts, storedLast] = await Promise.all([
      resolveTargetTab(explicitTabId, opts),
      chrome.bookmarks.getTree(),
      loadSettings(),
      loadFeedbackBoosts(),
      chrome.storage.local.get(STORAGE_KEYS.LAST_FOLDER_ID)
    ]);
    if (gen !== state.loadGen) return;

    if (!tab || !tab.url || tab.url === 'about:blank') {
      el.engineMeta.textContent = 'Unavailable';
      if (isRefresh) {
        el.urlHost.textContent = 'Tab closed or navigated away';
        showError(
          'The original tab was closed or navigated to another site where this dialog no longer has page access. Close this dialog and click the Bookmark Pilot toolbar icon on the new page.'
        );
      } else if (hasReviewToken) {
        el.urlHost.textContent = 'Review session expired';
        showError(
          'This single-use review window expired, was reloaded, or its source tab was closed. Close this window and invoke Bookmark Pilot again from the page.'
        );
      } else {
        el.urlHost.textContent = 'Internal or blank browser page';
        showError(
          'Browser internal or blank pages do not expose a webpage URL to extensions. Open a webpage to save it with Bookmark Pilot.'
        );
      }
      el.saveBtn.disabled = true;
      return;
    }

    state.tab = tab;
    state.isIncognito = Boolean(tab.incognito);
    state.settings = settings;

    const flattened = flattenBookmarkTree(tree);
    state.folders = flattened.folders;
    state.writableFolders = flattened.folders.filter((f) => f.writable !== false);
    state.looseBookmarks = flattened.looseBookmarks;
    state.defaultRootId = flattened.defaultRootId;

    if (state.writableFolders.length === 0) {
      el.engineMeta.textContent = 'Read-only';
      showError('No writable bookmark folders are available in this browser profile.');
      el.saveBtn.disabled = true;
      return;
    }

    el.folderFilterWrap.hidden = state.writableFolders.length < 8;
    el.folderFilter.disabled = false;
    el.folderSelect.disabled = false;
    el.toggleNewFolderBtn.disabled = false;

    state.page = await getActivePageSignals(tab);
    if (gen !== state.loadGen) return;
    state.activeUrl = stripFragmentDirective(state.page.capturedUrl || tab.url);

    const { hostname } = parseUrlMeta(state.activeUrl);
    el.urlHost.textContent = hostname ? `${hostname} — ${state.activeUrl}` : state.activeUrl;

    state.exactMatches = findExactBookmarks(state.folders, state.activeUrl);
    const nearMatches =
      state.exactMatches.length === 0 ? findNearBookmarks(state.folders, state.activeUrl) : [];

    if (nearMatches.length > 0) {
      const firstNear = nearMatches[0];
      el.nearMatchNote.textContent = `Note: A different URL on this page path is already saved in ${firstNear.folder.path}. Saving here creates a separate bookmark.`;
      el.nearMatchNote.hidden = false;
    }

    const initialTitle =
      state.exactMatches.length > 0
        ? state.exactMatches[0].bookmark.title || state.page.title || hostname || state.activeUrl
        : state.page.title || hostname || state.activeUrl;
    el.titleInput.value = initialTitle;

    if (state.exactMatches.length > 0) {
      el.statePill.textContent = state.isIncognito ? 'Bookmarked · Private' : 'Bookmarked';
      el.statePill.classList.add('is-bookmarked');
      el.existingBar.hidden = false;

      if (state.exactMatches.length > 1) {
        el.duplicateSelect.textContent = '';
        state.exactMatches.forEach((m, idx) => {
          const opt = document.createElement('option');
          opt.value = String(idx);
          opt.textContent = `Copy ${idx + 1} of ${state.exactMatches.length}: ${m.folder.path}`;
          el.duplicateSelect.appendChild(opt);
        });
        el.duplicatePickerWrap.hidden = false;
      }

      applyExistingMatchSelection(0);
    }

    const rawLastId = storedLast?.[STORAGE_KEYS.LAST_FOLDER_ID];
    const lastFolderId = state.writableFolders.some((f) => f.id === rawLastId)
      ? rawLastId
      : state.defaultRootId;

    const tier1 = rankFoldersLocally(state.page, state.folders, {
      lastFolderId,
      feedbackBoosts,
      autoSelectThreshold: settings.autoSelectThreshold
    });
    state.lastTier1Result = tier1;
    state.suggestions = tier1.suggestions;

    el.engineMeta.textContent = state.page.usedDomExtraction
      ? `Ranked in ${tier1.elapsedMs}ms`
      : state.page.isPdfWrapper
        ? `PDF title & URL · ${tier1.elapsedMs}ms`
        : `Title & URL · ${tier1.elapsedMs}ms`;

    if (state.exactMatches.length === 0) {
      let initialFolderId = lastFolderId;
      if (settings.autoSelectHighConfidence && tier1.shouldAutoSelect && tier1.suggestions[0]) {
        initialFolderId = tier1.suggestions[0].id;
      }
      state.selectedFolderId = initialFolderId;
      populateDestinationSelect(state.writableFolders, initialFolderId);
    }

    populateParentSelect(state.writableFolders, state.defaultRootId);
    renderSuggestions();

    if (state.exactMatches.length === 0) {
      const localNewFolder = suggestLocalNewFolder(
        state.page,
        state.folders,
        state.defaultRootId,
        tier1
      );
      if (localNewFolder) {
        renderNewFolderSuggestion(localNewFolder);
      }
    }

    if (!isExistingMatchReadOnly()) {
      const localClean = suggestLocalCleanTitle(initialTitle, state.activeUrl, state.page.siteName);
      if (localClean) {
        renderCleanTitleSuggestion(localClean);
      }
    }

    if (settings.suggestCluster && state.exactMatches.length === 0) {
      const cluster = detectLooseCluster(state.page, state.looseBookmarks, state.defaultRootId);
      if (cluster) {
        renderClusterCard(cluster);
      }
    }

    const finished = await restoreRecoverableUndoState(gen);
    if (gen !== state.loadGen) return;
    if (finished && (finished.removedAny || finished.keptChanged)) {
      const done = [];
      if (finished.folderTitles.length === 1) {
        done.push(`removed the new folder “${finished.folderTitles[0]}”`);
      } else if (finished.folderTitles.length > 1) {
        done.push(`removed ${finished.folderTitles.length} new folders`);
      }
      if (finished.removedPage) done.push('removed this page’s new bookmark');
      if (finished.keptChanged) done.push('kept the new folder or bookmark you changed');
      const message = `Finished an Undo that was interrupted: ${done.join(' and ')}.`;
      // The page's own bookmark or the folder list may have changed: reload so Save reflects it.
      if (finished.removedAny && (await reloadCurrentTarget())) {
        showStatus(message);
        return;
      }
      showStatus(message);
    }

    if (!state.userHasInteracted && !el.saveBtn.disabled) {
      el.saveBtn.focus({ preventScroll: true });
    }

    if (state.isIncognito) {
      el.statePill.textContent =
        state.exactMatches.length > 0 ? 'Bookmarked · Private' : 'Private · In-Memory';
      el.footerPrivacyNote.textContent = 'Private · no history stored';
      if (settings.engineMode === 'auto') {
        el.llmNote.textContent =
          'Private window — using in-memory ranking only (no local server calls or stored habits).';
        el.llmNote.hidden = false;
      }
    } else if (settings.engineMode === 'auto') {
      el.statePill.textContent = state.exactMatches.length > 0 ? 'Bookmarked' : 'Built-in';
      el.footerPrivacyNote.textContent = 'Built-in + local server';
      runTier2Refinement(tier1, gen);
    } else {
      el.statePill.textContent = state.exactMatches.length > 0 ? 'Bookmarked' : 'Built-in';
      el.footerPrivacyNote.textContent = 'Local browser engine';
    }
  } catch (err) {
    if (gen !== state.loadGen) return;
    el.engineMeta.textContent = 'Error';
    el.saveBtn.disabled = true;
    showError(`Failed to initialize Bookmark Pilot: ${err?.message || 'Unknown error'}`);
  }
}

async function init() {
  bindEvents();
  await loadPopupForTab(null);
}

document.addEventListener('DOMContentLoaded', init);
