// Gutter shell: the quiet frame around Library, Notebook, Settings, Help and
// the reading page.  This module owns view switching, the shelf, the shared
// book-details sheet, collections management, onboarding and the reader glue.
// The organisation model lives in app/library/organisation.js; portable
// export/import lives in app/library/durable.js; sync account UI lives in
// app/sync/.  Every surface reads the same effective metadata resolver.

import '../read/theme-boot.js';
import { reader } from '../read/reader.js';
import { Library } from '../../packages/library/library.js';
import { readBytes, exists, remove, writeStaged, beginTransaction, commitTransaction } from '../../packages/store/opfs-store.js';
import { migrateStoredData } from '../../packages/store/schema.js';
import { sha256Hex } from '../../packages/epub/epub.js';
import * as org from '../library/organisation.js';
import * as metadata from '../library/book-metadata.js';
import * as history from '../library/reading-history.js';
import * as trash from '../library/trash.js';
import { notifyBookRemoved } from '../sync/controller.js';
import * as searchIndex from './search-index.js';
import * as insights from './insights.js';
import * as quickfind from './quickfind.js';
import { shortcuts, gestures, sections as helpSections, helpDocs } from './help-content.js';

const $ = (id) => document.getElementById(id);

// One shared transient-surface accessibility helper: worded polite
// announcements, inert/aria-hidden backgrounds and a real Tab trap.  All the
// transient surfaces (book details, collections, welcome, sync sheet, Aa panel,
// Marks list, note card/editor) use the same contract.
const A11Y = {
  _locks: new Map(),
  announce(text) {
    const node = document.getElementById('sr-announce');
    if (!node) return;
    const next = String(text == null ? '' : text);
    if (node.textContent !== next) node.textContent = next;
  },
  lockBackground(owner, elements) {
    if (A11Y._locks.has(owner)) return;
    const list = [];
    for (const el of elements || []) {
      if (!el || !el.setAttribute || list.some((item) => item.el === el)) continue;
      list.push({ el, inert: Boolean(el.inert), aria: el.getAttribute('aria-hidden') });
      el.inert = true;
      el.setAttribute('aria-hidden', 'true');
    }
    A11Y._locks.set(owner, list);
  },
  unlockBackground(owner) {
    const list = A11Y._locks.get(owner);
    if (!list) return;
    for (const item of list) {
      item.el.inert = item.inert;
      if (item.aria == null) item.el.removeAttribute('aria-hidden');
      else item.el.setAttribute('aria-hidden', item.aria);
    }
    A11Y._locks.delete(owner);
  },
  focusables(root) {
    if (!root) return [];
    const sel =
      'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]';
    return [...root.querySelectorAll(sel)].filter((el) => {
      if (el.disabled || el.tabIndex < 0) return false;
      if (el.closest('[hidden]') || el.closest('[inert]') || el.closest('[aria-hidden="true"]')) return false;
      if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      const r = el.getBoundingClientRect();
      return r.width > 2 && r.height > 2;
    });
  },
  trapTab(event, root) {
    if (!event || event.key !== 'Tab' || !root) return false;
    const items = A11Y.focusables(root);
    const active = document.activeElement;
    if (!items.length) {
      event.preventDefault();
      try {
        if (!root.hasAttribute('tabindex')) root.setAttribute('tabindex', '-1');
        if (typeof root.focus === 'function') root.focus();
      } catch {
        /* focus stays where it was */
      }
      return true;
    }
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey) {
      if (active === first || active === root || !root.contains(active)) {
        event.preventDefault();
        try {
          last.focus();
        } catch {
          /* ignore */
        }
        return true;
      }
    } else if (active === last || active === root || !root.contains(active)) {
      event.preventDefault();
      try {
        first.focus();
      } catch {
        /* ignore */
      }
      return true;
    }
    return false;
  },
};
if (typeof window !== 'undefined') window.__gutterA11y = A11Y;

function announce(text) {
  A11Y.announce(text);
}

function isVisible(el) {
  if (!el) return false;
  if (el.closest('[hidden]')) return false;
  if (el.checkVisibility) {
    try {
      return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    } catch {
      /* fall through */
    }
  }
  const r = el.getBoundingClientRect();
  return r.width > 1 && r.height > 1;
}

const el = {
  masthead: document.getElementById('site-header'),
  main: $('main'),
  skip: document.querySelector('.skip'),
  shelfView: $('shelf'),
  shelfLoading: $('shelf-loading'),
  shelfError: $('shelf-error'),
  shelfErrorText: $('shelf-error-text'),
  shelfRetry: $('shelf-retry'),
  shelfContent: $('shelf-content'),
  notebookView: $('notebook'),
  insightsView: $('insights'),
  settingsView: $('settings'),
  helpView: $('help'),
  readerView: $('reader'),
  status: $('status'),
  shelfList: $('shelf-list'),
  shelfPaging: $('shelf-paging'),
  shelfWrap: $('shelf-wrap'),
  shelfTools: $('shelf-tools'),
  shelfFilters: $('shelf-filters'),
  shelfTagFilters: $('shelf-tag-filters'),
  shelfFiltersMore: $('shelf-filters-more'),
  shelfFind: $('shelf-find'),
  shelfFindClear: $('shelf-find-clear'),
  shelfResult: $('shelf-result'),
  shelfSort: $('shelf-sort'),
  viewGrid: $('view-grid'),
  viewList: $('view-list'),
  shelfSelectToggle: $('shelf-select-toggle'),
  collectionsOpen: $('collections-open'),
  shelfBulkStatus: $('shelf-bulk-status'),
  bulkBar: $('bulk-bar'),
  bulkCount: $('bulk-count'),
  bulkTagInput: $('bulk-tag-input'),
  bulkTagAdd: $('bulk-tag-add'),
  bulkCollectionSelect: $('bulk-collection-select'),
  bulkCollectionAdd: $('bulk-collection-add'),
  bulkFavourite: $('bulk-favourite'),
  bulkUnfavourite: $('bulk-unfavourite'),
  bulkClear: $('bulk-clear'),
  bulkDone: $('bulk-done'),
  continueSection: $('continue-reading'),
  continueList: $('continue-list'),
  empty: $('empty-shelf'),
  addButton: $('add-book'),
  blankBook: $('blank-book'),
  input: $('import-input'),
  shelfFilterEmpty: $('shelf-filter-empty'),
  shelfFilterEmptyText: $('shelf-filter-empty-text'),
  shelfClearFilter: $('shelf-clear-filter'),
  shelfFilterAdd: $('shelf-filter-add'),
  notebookOpen: $('notebook-open'),
  notebookClose: $('notebook-close'),
  manageLeaf: $('manage-leaf'),
  manageLeafCover: $('manage-leaf-cover'),
  manageLeafOrgNotice: $('manage-leaf-org-notice'),
  manageLeafClose: $('manage-leaf-close'),
  manageLeafTitle: $('manage-leaf-title'),
  manageLeafAuthor: $('manage-leaf-author'),
  manageLeafProgress: $('manage-leaf-progress'),
  manageLeafOpen: $('manage-leaf-open'),
  manageStatusGroup: $('manage-leaf-status-group'),
  manageFavourite: $('manage-leaf-favourite'),
  manageCollections: $('manage-leaf-collections'),
  manageCollectionForm: $('manage-leaf-collection-form'),
  manageCollectionInput: $('manage-leaf-collection-input'),
  manageCollectionsManage: $('manage-leaf-manage-collections'),
  manageMetaView: $('manage-leaf-meta-view'),
  manageTitleValue: $('manage-leaf-title-value'),
  manageAuthorValue: $('manage-leaf-author-value'),
  manageTitleOrigin: $('manage-leaf-title-origin'),
  manageAuthorOrigin: $('manage-leaf-author-origin'),
  manageEditOpen: $('manage-leaf-edit-open'),
  manageReset: $('manage-leaf-reset'),
  manageEditForm: $('manage-leaf-edit-form'),
  manageTitleInput: $('manage-leaf-title-input'),
  manageAuthorInput: $('manage-leaf-author-input'),
  manageEditError: $('manage-leaf-edit-error'),
  manageEditSave: $('manage-leaf-edit-save'),
  manageEditCancel: $('manage-leaf-edit-cancel'),
  manageTagList: $('manage-leaf-tag-list'),
  manageTagForm: $('manage-leaf-tag-form'),
  manageTagInput: $('manage-leaf-tag-input'),
  manageLeafStatus: $('manage-leaf-status'),
  manageLeafActions: $('manage-leaf-actions'),
  manageLeafConfirm: $('manage-leaf-confirm'),
  manageLeafConfirmText: $('manage-leaf-confirm-text'),
  manageLeafRefresh: $('manage-leaf-refresh'),
  manageLeafRemoveOpen: $('manage-leaf-remove-open'),
  manageLeafCancel: $('manage-leaf-cancel'),
  manageLeafRemoveConfirm: $('manage-leaf-move'),
  manageLeafFacts: $('manage-leaf-facts'),
  manageLeafSeries: $('manage-leaf-series'),
  manageLeafCoverChange: $('manage-leaf-cover-change'),
  manageLeafCoverReset: $('manage-leaf-cover-reset'),
  manageLeafCoverNotice: $('manage-leaf-cover-notice'),
  manageMetaStatus: $('manage-leaf-meta-status'),
  manageSeriesField: $('manage-record-series-field'),
  manageSeriesValue: $('manage-leaf-series-value'),
  manageSeriesOrigin: $('manage-leaf-series-origin'),
  managePublisherField: $('manage-record-publisher-field'),
  managePublisherValue: $('manage-leaf-publisher-value'),
  managePublisherOrigin: $('manage-leaf-publisher-origin'),
  managePublishedField: $('manage-record-published-field'),
  managePublishedValue: $('manage-leaf-published-value'),
  manageDescriptionField: $('manage-record-description-field'),
  manageDescriptionOrigin: $('manage-leaf-description-origin'),
  manageDescription: $('manage-leaf-description'),
  manageDescriptionMore: $('manage-leaf-description-more'),
  manageSubjectsField: $('manage-record-subjects-field'),
  manageSubjects: $('manage-leaf-subjects'),
  manageIdentifiersField: $('manage-record-identifiers-field'),
  manageIdentifiers: $('manage-leaf-identifiers'),
  manageSeriesInput: $('manage-leaf-series-input'),
  manageSeriesNumberInput: $('manage-leaf-series-number-input'),
  managePublisherInput: $('manage-leaf-publisher-input'),
  manageDescriptionInput: $('manage-leaf-description-input'),
  manageDescriptionCount: $('manage-leaf-description-count'),
  manageTitleError: $('manage-leaf-title-error'),
  manageAuthorError: $('manage-leaf-author-error'),
  manageSeriesError: $('manage-leaf-series-error'),
  manageSeriesNumberError: $('manage-leaf-series-number-error'),
  managePublisherError: $('manage-leaf-publisher-error'),
  manageDescriptionError: $('manage-leaf-description-error'),
  coverPicker: $('cover-picker'),
  coverPickerPreview: $('cover-picker-preview'),
  coverPickerFile: $('cover-picker-file'),
  coverPickerChoose: $('cover-picker-choose'),
  coverPickerFilename: $('cover-picker-filename'),
  coverPickerError: $('cover-picker-error'),
  coverPickerApply: $('cover-picker-apply'),
  coverPickerCancel: $('cover-picker-cancel'),
  coverPickerClose: $('cover-picker-close'),
  coverPickerStatus: $('cover-picker-status'),
  collectionsSheet: $('collections-sheet'),
  collectionsClose: $('collections-close'),
  collectionsForm: $('collections-form'),
  collectionsNewInput: $('collections-new-input'),
  collectionsMessage: $('collections-message'),
  collectionsList: $('collections-list'),
  welcome: $('welcome'),
  welcomeSkip: $('welcome-skip'),
  welcomeStart: $('welcome-start'),
  showWelcome: $('show-welcome'),
  helpContent: $('help-content'),
  readerTitle: $('reader-title'),
  contentsList: $('contents-list'),
  chapter: $('chapter'),
  back: $('back-button'),
};

// -------------------------------------------------------------- shell state

let library = null;
let currentView = 'shelf';

// shelf state
let shelfQuery = '';
let shelfFilters = { status: '', favourite: false, collection: '', tag: '' };
let filtersExpanded = false;
let viewMode = 'grid';
let sortMode = 'added';
let selectMode = false;
const selected = new Set();
let bulkMessage = '';
let shelfPage = 1;
let shelfEmitPending = true;
const SHELF_PAGE_SIZE = 48;
const CONTINUE_LIMIT = 8;

// cover URL cache (keyed by source dir + content sha) and missing-custom notices
const coverUrlCache = new Map();
const coverSourceMisses = new Set();
const missingCustomShas = new Set();

// details record + cover picker state
let manageDescExpanded = false;
let manageFieldErrors = {};
let coverPickerSha = null;
let coverPickerBytes = null;
let coverPickerType = '';
let coverPickerPreviewUrl = '';
let coverPickerReturn = null;
let coverPickerBusy = false;
let manageCoverToken = 0;

// manage leaf state
let manageSha = null;
let manageConfirming = false;
let manageStatus = '';
let manageEditing = false;
let manageEditError = '';
let manageFocusReturn = null;

// collections dialog state
let collectionsReturnTarget = null;
let collectionsAfterFocusSha = '';
let collectionsEditingId = '';
let collectionsDeletingId = '';
let collectionsMessage = '';
let collectionsStatusKind = '';

// welcome state
let welcomeReturnFocus = null;
const WELCOME_KEY = 'gutter.welcome.seen';

// reader state (kept compatible with the reading page)
let current = null;
let currentEpub = null;
let chapterToken = 0;
let openSeq = 0;
let pendingOpen = null;
let pendingOpenAt = null;
let currentOpenError = null;
let requestedChapter = null;
let lastLocator = null;
let saveTimer = null;
let restoreDepth = 0;
let renderToken = 0;
let returnView = 'shelf';
let currentChapterIndex = 0;
let flowBusy = false;
let shelfAnnounceTimer = null;

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

function fold(value) {
  return String(value == null ? '' : value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function plural(count, one, many) {
  return `${count} ${count === 1 ? one : many}`;
}

function setStatus(text) {
  if (el.status) el.status.textContent = text || '';
}

function emit(name, detail) {
  try {
    window.dispatchEvent(new CustomEvent(name, { detail: detail || {} }));
  } catch {
    /* an old browser still renders in place */
  }
}

function emitShelfChanged(count) {
  emit('gutter:shelf-changed', { books: count });
}

function emitTagsChanged(sha) {
  emit('gutter:tags-changed', { sha: sha || '' });
}

// --------------------------------------------------------------- view shell

const skipTargets = {
  shelf: { href: '#shelf', label: 'Skip to library' },
  notebook: { href: '#notebook', label: 'Skip to notebook' },
  insights: { href: '#insights', label: 'Skip to insights' },
  settings: { href: '#settings', label: 'Skip to settings' },
  help: { href: '#help', label: 'Skip to help' },
  reader: { href: '#reader', label: 'Skip to reading page' },
};

function updateSkipLink(view) {
  if (!el.skip) return;
  const next = skipTargets[view] || skipTargets.shelf;
  el.skip.setAttribute('href', next.href);
  el.skip.textContent = next.label;
}

function updateNav(view) {
  for (const btn of document.querySelectorAll('.primary-nav [data-view]')) {
    if (btn.dataset.view === view) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }
}

function closeTransientForViewChange() {
  if (welcomeOpen()) closeWelcome(false);
  if (collectionsOpen()) closeCollections(false);
  if (manageSha) closeManageLeaf(false);
}

function showNamedView(view) {
  closeTransientForViewChange();
  if (el.readerView && !el.readerView.hidden) {
    savePositionNow();
    history.endSession().catch(() => {});
    reader.hide();
  }
  chapterToken += 1;
  openSeq += 1;
  pendingOpen = null;
  pendingOpenAt = null;
  currentOpenError = null;
  requestedChapter = null;
  current = null;
  currentEpub = null;
  currentChapterIndex = 0;
  flowBusy = false;
  lastLocator = null;
  el.readerView.hidden = true;
  document.body.classList.remove('view-reader');
  document.body.classList.remove('g-reading');
  document.body.dataset.view = view;
  el.shelfView.hidden = view !== 'shelf';
  el.notebookView.hidden = view !== 'notebook';
  if (el.insightsView) el.insightsView.hidden = view !== 'insights';
  el.settingsView.hidden = view !== 'settings';
  el.helpView.hidden = view !== 'help';
  currentView = view;
  updateSkipLink(view);
  updateNav(view);
  emit('gutter:view-changed', { view });
}

function focusMainHeading(view) {
  const target =
    view === 'shelf'
      ? el.shelfView
      : view === 'notebook'
        ? el.notebookView
        : view === 'insights'
          ? el.insightsView
          : view === 'settings'
            ? el.settingsView
            : view === 'help'
              ? el.helpView
              : null;
  if (!target) return;
  try {
    target.focus({ preventScroll: true });
  } catch {
    /* the heading is still reachable by Tab */
  }
}

function showShelf() {
  showNamedView('shelf');
  if (library) renderShelf();
}

function showNotebook() {
  showNamedView('notebook');
}

function showInsights() {
  showNamedView('insights');
  insights.refreshInsights().catch(() => {});
}

function showSettings() {
  showNamedView('settings');
  emit('gutter:settings-shown', {});
}

function renderHelp(targetId) {
  if (!el.helpContent) return;
  el.helpContent.textContent = '';
  const appendParagraphs = (host, paragraphs) => {
    for (const text of paragraphs || []) {
      const p = document.createElement('p');
      p.textContent = text;
      host.append(p);
    }
  };
  for (const section of helpSections) {
    const sec = document.createElement('section');
    sec.className = 'help-section';
    sec.id = `help-${section.id}`;
    sec.dataset.helpSection = section.id;
    sec.tabIndex = -1;
    const h2 = document.createElement('h2');
    h2.className = 'help-heading';
    if (section.icon) {
      const icon = document.createElement('span');
      icon.className = 'g-icon-slot';
      icon.dataset.icon = section.icon;
      icon.dataset.iconSize = 'md';
      icon.setAttribute('aria-hidden', 'true');
      h2.append(icon);
    }
    const title = document.createElement('span');
    title.textContent = section.title;
    h2.append(title);
    sec.append(h2);
    const collapsed = Boolean(section.summary) && section.id !== 'shortcuts' && section.id !== 'gestures';
    let proseHost = sec;
    if (collapsed) {
      const summary = document.createElement('p');
      summary.className = 'help-summary';
      summary.textContent = section.summary;
      sec.append(summary);
      const details = document.createElement('details');
      details.className = 'ui-disclosure help-disclosure';
      const sum = document.createElement('summary');
      sum.textContent = 'Full details';
      details.append(sum);
      const body = document.createElement('div');
      body.className = 'help-detail-body';
      details.append(body);
      sec.append(details);
      proseHost = body;
    } else if (section.summary) {
      const summary = document.createElement('p');
      summary.className = 'help-summary';
      summary.textContent = section.summary;
      sec.append(summary);
    }
    appendParagraphs(proseHost, section.paragraphs);
    if (section.id === 'shortcuts') {
      const dl = document.createElement('dl');
      dl.className = 'help-list';
      for (const item of shortcuts) {
        const row = document.createElement('div');
        row.className = 'help-row';
        const dt = document.createElement('dt');
        const kbd = document.createElement('kbd');
        kbd.textContent = item.keys;
        dt.append(kbd);
        const where = document.createElement('span');
        where.className = 'help-where';
        where.textContent = item.where;
        dt.append(where);
        const dd = document.createElement('dd');
        dd.textContent = item.action;
        row.append(dt, dd);
        dl.append(row);
      }
      sec.append(dl);
    }
    if (section.id === 'gestures') {
      const dl = document.createElement('dl');
      dl.className = 'help-list';
      for (const item of gestures) {
        const row = document.createElement('div');
        row.className = 'help-row';
        const dt = document.createElement('dt');
        dt.textContent = item.name;
        const where = document.createElement('span');
        where.className = 'help-where';
        where.textContent = item.where;
        dt.append(where);
        const dd = document.createElement('dd');
        dd.textContent = item.action;
        row.append(dt, dd);
        dl.append(row);
      }
      sec.append(dl);
    }
    if (section.id === 'troubleshooting') {
      const about = document.createElement('div');
      about.className = 'help-about';
      const h3 = document.createElement('h3');
      h3.textContent = 'About Gutter';
      about.append(h3);
      for (const text of helpDocs.about) {
        const p = document.createElement('p');
        p.textContent = text;
        about.append(p);
      }
      proseHost.append(about);
    }
    el.helpContent.append(sec);
  }
}

function showHelp(targetId) {
  if (currentView === 'help' && !el.helpView.hidden) {
    if (targetId) focusHelpSection(targetId);
    return;
  }
  showNamedView('help');
  if (targetId) focusHelpSection(targetId);
  else focusMainHeading('help');
}

function focusHelpSection(targetId) {
  const target = document.getElementById(`help-${String(targetId || '').replace(/[^a-z0-9-]/gi, '')}`);
  if (!target) {
    focusMainHeading('help');
    return;
  }
  try {
    target.scrollIntoView({ block: 'start', behavior: 'auto' });
    target.focus({ preventScroll: true });
  } catch {
    /* the section is still visible and reachable */
  }
}

// -------------------------------------------------------------------- welcome

function welcomeSeen() {
  try {
    return localStorage.getItem(WELCOME_KEY) === '1';
  } catch {
    return true;
  }
}

function markWelcomeSeen() {
  try {
    localStorage.setItem(WELCOME_KEY, '1');
  } catch {
    /* the dialog remains skippable even if storage is blocked */
  }
}

function welcomeOpen() {
  return Boolean(el.welcome && !el.welcome.hidden);
}

function showWelcome() {
  if (!el.welcome) return;
  welcomeReturnFocus = document.activeElement;
  el.welcome.hidden = false;
  A11Y.lockBackground('welcome', [el.main, el.masthead, el.skip]);
  const target = el.welcomeStart || el.welcome;
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* the buttons remain reachable */
    }
  }
}

function closeWelcome(returnFocus = true) {
  if (!welcomeOpen()) return;
  markWelcomeSeen();
  el.welcome.hidden = true;
  A11Y.unlockBackground('welcome');
  if (!returnFocus) {
    welcomeReturnFocus = null;
    return;
  }
  let target =
    welcomeReturnFocus &&
    welcomeReturnFocus !== document.body &&
    document.contains(welcomeReturnFocus) &&
    (!welcomeReturnFocus.checkVisibility || welcomeReturnFocus.checkVisibility())
      ? welcomeReturnFocus
      : null;
  if (!target) {
    target =
      currentView === 'shelf'
        ? el.shelfView
        : currentView === 'notebook'
          ? el.notebookView
          : currentView === 'insights'
            ? el.insightsView
            : currentView === 'settings'
              ? el.settingsView
              : currentView === 'help'
                ? el.helpView
                : el.shelfView;
  }
  if (target && target.hidden) target = null;
  if (!target) target = el.shelfView;
  welcomeReturnFocus = null;
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

// ------------------------------------------------------------- library boot

async function bootLibrary() {
  if (el.shelfLoading) el.shelfLoading.hidden = false;
  if (el.shelfError) el.shelfError.hidden = true;
  if (el.shelfContent) el.shelfContent.hidden = true;
  setStatus('');
  // One idempotent, single-flight migration pass over every registered saved
  // document kind before the library and owned documents load.  A failure is
  // caught so the shelf always stays usable and nothing is half-written.
  let migration = null;
  try {
    const result = await migrateStoredData();
    migration = { result, error: false };
  } catch {
    migration = { result: null, error: true };
  }
  try {
    window.__gutterBootMigration = migration;
  } catch {
    /* ignore */
  }
  const refusedKinds = new Set(((migration && migration.result && migration.result.refused) || []).map((r) => r && r.kind).filter(Boolean));
  // Keep the store manifest aligned with exact live bytes for documents the
  // migration refused (newer version) or quarantined (damaged), so the library
  // open never restores an older committed generation over them.
  if (migration && migration.result) {
    const pinnedPaths = new Set();
    for (const item of migration.result.quarantined || []) if (item && item.path) pinnedPaths.add(item.path);
    for (const item of migration.result.refused || []) if (item && item.path) pinnedPaths.add(item.path);
    if (pinnedPaths.size) {
      try {
        const tx = await beginTransaction();
        let any = false;
        for (const rel of pinnedPaths) {
          const parts = String(rel).split('/').filter(Boolean);
          if (parts.length < 2) continue;
          const name = parts.pop();
          const dirName = parts.join('/');
          const bytes = await readBytes(dirName, name);
          if (!bytes) continue;
          await tx.put(parts.concat(name).join('/'), bytes);
          any = true;
        }
        if (any) await commitTransaction(tx);
      } catch {
        /* pinning is protective; the original bytes stay where they are */
      }
    }
  }
  try {
    await org.loadOrganisation();
    library = await Library.load();
    await org.reconcileOrganisation(library.books);
    await metadata.loadMetadata().catch(() => {});
    await history.loadHistory().catch(() => {});
    await trash.reconcileOnBoot().catch(() => {});
    if (!refusedKinds.has('metadata')) {
      metadata.queueExtraction(library.books);
    }
    org.cleanupOrphanCovers().catch(() => {});
    if (!refusedKinds.has('metadata')) metadata.reconcileMetadata(library.books).catch(() => {});
    // Migration notices are rendered once by app/library/durable.js into
    // #migration-notice; this status line carries only the other boot notices.
    const notices = [];
    if (library.rebuilt) {
      notices.push('The library index did not pass its integrity check and was rebuilt from the stored book files.');
    }
    if (org.organisationNotice()) notices.push(org.organisationNotice());
    if (notices.length) setStatus(notices.join(' '));
    if (el.shelfLoading) el.shelfLoading.hidden = true;
    if (el.shelfContent) el.shelfContent.hidden = false;
    await renderShelf();
    emit('gutter:library-ready', { books: library.books.length });
    return true;
  } catch {
    library = null;
    if (el.shelfLoading) el.shelfLoading.hidden = true;
    if (el.shelfContent) el.shelfContent.hidden = true;
    if (el.shelfError) {
      el.shelfError.hidden = false;
      if (el.shelfErrorText) {
        el.shelfErrorText.textContent =
          'Your book files were not changed. Gutter could not read the local library on this device. Reload to try again.';
      }
    }
    return false;
  }
}

// ---------------------------------------------------------------- shelf data

function coverKey(source) {
  return source && source.dir && source.sha256 ? `${source.dir}:${source.sha256}` : '';
}

const coverPending = new Map();

function cachedCoverUrl(source) {
  const key = coverKey(source);
  if (!key) return null;
  const hit = coverUrlCache.get(key);
  return hit ? hit.url : null;
}

function releaseUnusedCoverUrls(keepKeys) {
  const keep = keepKeys instanceof Set ? keepKeys : new Set();
  if (manageSha) {
    const book = library && library.get(manageSha);
    if (book) {
      const cov = org.effectiveCover(book);
      if (cov.kind !== 'plate') keep.add(coverKey(cov));
      if (book.cover && book.cover.sha256) keep.add(coverKey({ dir: 'covers', sha256: book.cover.sha256 }));
    }
  }
  for (const [key, item] of [...coverUrlCache]) {
    if (keep.has(key)) continue;
    try {
      URL.revokeObjectURL(item.url);
    } catch {
      /* ignore */
    }
    coverUrlCache.delete(key);
  }
}

async function readCoverUrl(dir, sha, mediaType) {
  if (!dir || !sha) return null;
  const source = { dir, sha256: sha, media_type: mediaType };
  const key = coverKey(source);
  const hit = coverUrlCache.get(key);
  if (hit) return hit.url;
  if (coverSourceMisses.has(key)) return null;
  if (coverPending.has(key)) return coverPending.get(key);
  const promise = (async () => {
    let bytes = null;
    try {
      bytes = await readBytes(dir, sha);
    } catch {
      bytes = null;
    }
    if (!bytes || !bytes.byteLength) {
      coverSourceMisses.add(key);
      coverPending.delete(key);
      return null;
    }
    const blob = new Blob([bytes], { type: mediaType || 'image/jpeg' });
    const url = URL.createObjectURL(blob);
    coverUrlCache.set(key, { url, key });
    coverPending.delete(key);
    return url;
  })();
  coverPending.set(key, promise);
  return promise;
}

async function resolveFileCoverUrl(book) {
  if (!book || !book.cover || !book.cover.sha256) return null;
  return readCoverUrl('covers', book.cover.sha256, book.cover.media_type || 'image/jpeg');
}

async function resolveCoverForBook(book) {
  const cover = org.effectiveCover(book);
  if (!cover || cover.kind === 'plate') return { primary: null, fallback: null, missingCustom: false };
  if (cover.kind === 'custom') {
    const primary = await readCoverUrl(cover.dir, cover.sha256, cover.media_type);
    const fallback = await resolveFileCoverUrl(book);
    if (primary) {
      missingCustomShas.delete(book.sha256);
      return { primary, fallback, missingCustom: false };
    }
    missingCustomShas.add(book.sha256);
    return { primary: fallback, fallback: null, missingCustom: true };
  }
  const primary = await resolveFileCoverUrl(book);
  return { primary, fallback: null, missingCustom: false };
}

function syncCoverUrlForBook(book) {
  const cover = org.effectiveCover(book);
  if (!cover || cover.kind === 'plate') return null;
  if (cover.kind === 'custom') {
    const custom = cachedCoverUrl(cover);
    if (custom) return custom;
  }
  if (book && book.cover && book.cover.sha256) {
    return cachedCoverUrl({ dir: 'covers', sha256: book.cover.sha256 });
  }
  return null;
}

function coverTone(index) {
  const tones = ['', 'b', 'c', 'dark', 'e'];
  return tones[index % tones.length];
}

function typographicCover(book, author, index, titleText) {
  const cover = document.createElement('span');
  cover.className = 'cover';
  cover.setAttribute('data-cover-fallback', '');
  const tone = coverTone(index);
  if (tone) cover.classList.add(tone);
  const title = String(titleText || org.effectiveTitle(book) || 'Untitled');
  if (title.length > 70) cover.classList.add('xlong');
  else if (title.length > 32) cover.classList.add('long');

  const titleEl = document.createElement('span');
  titleEl.className = 'cover-title';
  titleEl.textContent = title;

  const rule = document.createElement('span');
  rule.className = 'cover-rule';
  rule.setAttribute('aria-hidden', 'true');

  const authorEl = document.createElement('span');
  authorEl.className = 'cover-author';
  authorEl.textContent = author;

  cover.append(titleEl, rule, authorEl);
  return cover;
}

function copyCoverClasses(from, to) {
  if (!from || !to) return to;
  for (const cls of from.classList) {
    if (cls === 'cover' || cls === 'has-image' || cls === 'long' || cls === 'xlong' || cls === 'b' || cls === 'c' || cls === 'dark' || cls === 'e') continue;
    to.classList.add(cls);
  }
  return to;
}

function imageCover(url, book, author, index, titleText, fallbackUrl = '') {
  const cover = document.createElement('span');
  cover.className = 'cover has-image';

  const img = document.createElement('img');
  img.alt = '';
  img.decoding = 'async';
  img.loading = 'lazy';
  img.src = url;
  img.width = 240;
  img.height = 360;
  let triedFallback = !fallbackUrl || fallbackUrl === url;
  img.addEventListener('error', () => {
    if (!cover.isConnected) return;
    if (!triedFallback) {
      triedFallback = true;
      img.src = fallbackUrl;
      return;
    }
    const fallback = typographicCover(book, author, index, titleText);
    copyCoverClasses(cover, fallback);
    cover.replaceWith(fallback);
  });
  cover.append(img);
  return cover;
}

function buildCover(url, book, author, index, titleText, fallbackUrl = '') {
  return url ? imageCover(url, book, author, index, titleText, fallbackUrl) : typographicCover(book, author, index, titleText);
}

async function hydrateCoverElements(books, token) {
  const seen = new Set();
  for (const book of books) {
    if (!book || seen.has(book.sha256)) continue;
    seen.add(book.sha256);
    const cover = org.effectiveCover(book);
    if (!cover || cover.kind === 'plate') continue;
    const targets = [...document.querySelectorAll(`[data-cover-sha="${CSS.escape(book.sha256)}"]`)];
    if (!targets.length) continue;
    let resolved;
    try {
      resolved = await resolveCoverForBook(book);
    } catch {
      continue;
    }
    if (token !== renderToken) return;
    if (resolved.missingCustom) {
      missingCustomShas.add(book.sha256);
      if (manageSha === book.sha256) renderManageCoverNotice();
    }
    if (!resolved.primary) continue;
    const author = org.effectiveAuthor(book);
    const title = org.effectiveTitle(book);
    const index = library ? Math.max(0, library.books.findIndex((b) => b.sha256 === book.sha256)) : 0;
    for (const existing of targets) {
      if (!existing.isConnected) continue;
      if (existing.dataset && existing.dataset.coverUrl === resolved.primary) continue;
      const replacement = buildCover(resolved.primary, book, author, index, title, resolved.fallback || '');
      copyCoverClasses(existing, replacement);
      replacement.dataset.coverSha = book.sha256;
      replacement.dataset.coverUrl = resolved.primary;
      existing.replaceWith(replacement);
    }
  }
}

function renderManageCoverNotice() {
  const node = el.manageLeafCoverNotice;
  if (!node) return;
  const missing = Boolean(manageSha && missingCustomShas.has(manageSha));
  node.hidden = !missing;
  node.textContent = missing
    ? 'The custom cover file for this book is missing on this device, so the file cover or typographic cover is shown instead.'
    : '';
}

function renderManageCover(book, title, author) {
  const host = el.manageLeafCover;
  if (!host) return;
  const token = ++manageCoverToken;
  host.textContent = '';
  const index = library ? Math.max(0, library.books.findIndex((b) => b.sha256 === book.sha256)) : 0;
  const cached = syncCoverUrlForBook(book);
  const node = buildCover(cached, book, author, index, title);
  node.classList.add('manage-cover');
  if (cached) node.dataset.coverUrl = cached;
  host.append(node);
  renderManageCoverNotice();
  resolveCoverForBook(book)
    .then((resolved) => {
      if (token !== manageCoverToken || manageSha !== book.sha256 || !host.isConnected) return;
      if (resolved.missingCustom) {
        missingCustomShas.add(book.sha256);
        renderManageCoverNotice();
      } else {
        missingCustomShas.delete(book.sha256);
        renderManageCoverNotice();
      }
      if (!resolved.primary || resolved.primary === cached) return;
      const replacement = buildCover(resolved.primary, book, author, index, title, resolved.fallback || '');
      replacement.classList.add('manage-cover');
      replacement.dataset.coverUrl = resolved.primary;
      host.replaceChildren(replacement);
    })
    .catch(() => {});
}

function metaTextFor(book) {
  const hasPosition = org.hasPosition(book);
  const progress = org.progressFor(book);
  const status = org.statusOf(book);
  const favourite = org.isFavourite(book);
  const parts = [];
  if (hasPosition) parts.push(progress);
  else if (status === 'not-started') parts.push('Not started');
  if (status !== 'not-started') parts.push(org.statusLabel(status));
  if (favourite) parts.push('Favourite');
  if (!parts.length) parts.push(hasPosition ? progress : 'Not started');
  return parts.join(' · ');
}

function taxonomyTextFor(book) {
  const cols = org.collectionsOf(book);
  const tags = org.tagsOf(book);
  const parts = [];
  if (cols.length) {
    const shown = cols.slice(0, 2).map((c) => `“${c.name}”`);
    parts.push(`In ${shown.join(', ')}${cols.length > 2 ? ` +${cols.length - 2}` : ''}`);
  }
  if (tags.length) {
    const shown = tags.slice(0, 2).map((t) => `#${t}`);
    parts.push(`${shown.join(' ')}${tags.length > 2 ? ` +${tags.length - 2}` : ''}`);
  }
  return parts.join(' · ');
}

function activeFilterList() {
  const list = [];
  if (shelfQuery.trim()) list.push(`search “${shelfQuery.trim()}”`);
  if (shelfFilters.favourite) list.push('Favourites');
  if (shelfFilters.status) list.push(org.statusLabel(shelfFilters.status));
  if (shelfFilters.collection) {
    const col = org.allCollections().find((c) => c.id === shelfFilters.collection);
    if (col) list.push(`collection “${col.name}”`);
  }
  if (shelfFilters.tag) list.push(`tag “${shelfFilters.tag}”`);
  return list;
}

function hasActiveFilters() {
  return Boolean(
    shelfQuery.trim() || shelfFilters.favourite || shelfFilters.status || shelfFilters.collection || shelfFilters.tag
  );
}

function matchesBook(book, query, filters) {
  const title = org.effectiveTitle(book);
  const author = org.effectiveAuthor(book);
  const tags = org.tagsOf(book);
  const cols = org.collectionsOf(book);
  if (filters.status && org.statusOf(book) !== filters.status) return false;
  if (filters.favourite && !org.isFavourite(book)) return false;
  if (filters.collection && !cols.some((c) => c.id === filters.collection)) return false;
  if (filters.tag && !tags.includes(filters.tag)) return false;
  if (!query) return true;
  const series = org.effectiveSeries(book);
  const hay = fold(
    [
      title,
      author,
      ...tags,
      ...cols.map((c) => c.name),
      series ? series.name : '',
      org.effectivePublisher(book),
      ...org.effectiveSubjects(book),
      org.effectiveDescription(book),
    ].join(' ')
  );
  const tokens = query.split(/\s+/).filter(Boolean);
  return tokens.every((t) => hay.includes(t));
}

function stripLeadingArticle(title) {
  return String(title || '').replace(/^\s*(the|a|an)\s+/i, '').trim();
}

function parseTime(value) {
  const t = Date.parse(value || '');
  return Number.isFinite(t) ? t : 0;
}

function sortBooks(books, order) {
  const indexed = books.map((book, index) => ({ book, index }));
  const statusOrder = { reading: 0, finished: 1, 'not-started': 2 };
  indexed.sort((a, b) => {
    const ba = a.book;
    const bb = b.book;
    switch (order) {
      case 'read': {
        const ra = parseTime(org.lastReadAt(ba));
        const rb = parseTime(org.lastReadAt(bb));
        if (ra !== rb) return rb - ra;
        const pa = org.hasPosition(ba) ? 1 : 0;
        const pb = org.hasPosition(bb) ? 1 : 0;
        if (pa !== pb) return pb - pa;
        return a.index - b.index;
      }
      case 'title': {
        const c = collator.compare(stripLeadingArticle(org.effectiveTitle(ba)), stripLeadingArticle(org.effectiveTitle(bb)));
        return c || collator.compare(org.effectiveAuthor(ba), org.effectiveAuthor(bb)) || a.index - b.index;
      }
      case 'author': {
        const c = collator.compare(org.effectiveAuthor(ba), org.effectiveAuthor(bb));
        return c || collator.compare(org.effectiveTitle(ba), org.effectiveTitle(bb)) || a.index - b.index;
      }
      case 'progress': {
        const pa = org.progressPercent(ba);
        const pb = org.progressPercent(bb);
        const va = pa == null ? -1 : pa;
        const vb = pb == null ? -1 : pb;
        if (va !== vb) return vb - va;
        return collator.compare(org.effectiveTitle(ba), org.effectiveTitle(bb));
      }
      case 'status': {
        const sa = statusOrder[org.statusOf(ba)] ?? 2;
        const sb = statusOrder[org.statusOf(bb)] ?? 2;
        if (sa !== sb) return sa - sb;
        return collator.compare(org.effectiveTitle(ba), org.effectiveTitle(bb));
      }
      case 'added':
      default: {
        const ta = parseTime(ba.imported_at);
        const tb = parseTime(bb.imported_at);
        if (ta !== tb) return tb - ta;
        return a.index - b.index;
      }
    }
  });
  return indexed.map((item) => item.book);
}

function shelfResultSentence(allCount, filteredCount) {
  const active = activeFilterList();
  if (!active.length) return `Showing all books: ${filteredCount}`;
  if (!filteredCount) return `No books match ${joinWords(active)}`;
  return `Showing ${filteredCount} of ${allCount} ${allCount === 1 ? 'book' : 'books'} · ${joinWords(active)}`;
}

function joinWords(list) {
  if (list.length <= 1) return list.join('');
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

function continueBooks(allBooks) {
  const withPosition = allBooks.filter((book) => org.hasPosition(book));
  const indexed = withPosition.map((book, index) => ({ book, index }));
  indexed.sort((a, b) => {
    const ra = parseTime(org.lastReadAt(a.book));
    const rb = parseTime(org.lastReadAt(b.book));
    if (ra !== rb) return rb - ra;
    if (ra === 0 && rb === 0) return a.index - b.index;
    return a.index - b.index;
  });
  return indexed.map((item) => item.book);
}

function continueProgressText(book) {
  const progress = org.progressFor(book);
  const percent = org.progressPercent(book);
  if (progress === 'Not started') return 'Not started';
  return percent == null ? progress : `${progress} · ${percent}% read`;
}

function openPicker() {
  if (!el.input) return;
  try {
    el.input.value = '';
    el.input.click();
  } catch {
    /* a browser that blocks the chooser leaves the input reachable */
  }
}

function findDetailsTrigger(sha) {
  const nodes = [...document.querySelectorAll('[data-details-sha]')];
  const matches = nodes.filter((n) => n.getAttribute('data-details-sha') === sha && isVisible(n));
  return matches[0] || null;
}

// --------------------------------------------------------------- rendering

function renderFilters() {
  if (!el.shelfTagFilters) return;
  el.shelfTagFilters.textContent = '';
  const cols = org.allCollections();
  let tags = [];
  try {
    tags = searchIndex.facets().tags;
  } catch {
    tags = [];
  }

  const makeChip = (kind, value, label, pressed, ariaLabel) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'shelf-tag-filter';
    button.dataset.filterKind = kind;
    button.dataset.filterValue = value;
    button.dataset.filterKey = `${kind}:${value}`;
    button.setAttribute('aria-pressed', pressed ? 'true' : 'false');
    if (ariaLabel) button.setAttribute('aria-label', ariaLabel);
    button.textContent = label;
    return button;
  };

  const noChips = !shelfFilters.status && !shelfFilters.favourite && !shelfFilters.collection && !shelfFilters.tag;
  el.shelfTagFilters.append(makeChip('all', '', 'All', noChips, 'Show all books'));

  const fav = makeChip('favourite', 'true', 'Favourites', shelfFilters.favourite, 'Filter by favourites');
  el.shelfTagFilters.append(fav);

  for (const status of ['reading', 'finished', 'not-started']) {
    el.shelfTagFilters.append(
      makeChip('status', status, org.statusLabel(status), shelfFilters.status === status, `Filter by ${org.statusLabel(status)}`)
    );
  }

  const extra = [];
  for (const col of cols) {
    const active = shelfFilters.collection === col.id;
    const chip = makeChip('collection', col.id, col.name, active, `Filter by collection “${col.name}”`);
    chip.classList.add('filter-collection');
    extra.push({ chip, active });
  }
  for (const tag of tags) {
    const active = shelfFilters.tag === tag;
    const chip = makeChip('tag', tag, `#${tag}`, active, `Filter by tag “${tag}”`);
    chip.classList.add('filter-tag');
    extra.push({ chip, active });
  }

  const LIMIT = 4;
  for (let i = 0; i < extra.length; i++) {
    if (i < LIMIT || filtersExpanded || extra[i].active) el.shelfTagFilters.append(extra[i].chip);
  }
  const hiddenCount = extra.filter((item, index) => index >= LIMIT && !item.active).length;
  if (el.shelfFiltersMore) {
    el.shelfFiltersMore.hidden = extra.length <= LIMIT;
    el.shelfFiltersMore.setAttribute('aria-expanded', filtersExpanded ? 'true' : 'false');
    el.shelfFiltersMore.textContent = filtersExpanded ? 'Fewer filters' : hiddenCount > 0 ? `More filters (${hiddenCount})` : 'Fewer filters';
  }
}

function renderContinue(allBooks) {
  if (!el.continueSection || !el.continueList) return;
  const books = continueBooks(allBooks).slice(0, CONTINUE_LIMIT);
  el.continueList.textContent = '';
  if (!books.length) {
    el.continueSection.hidden = true;
    return;
  }
  el.continueSection.hidden = false;
  const allIndex = new Map(allBooks.map((b, i) => [b.sha256, i]));
  for (const book of books) {
    const title = org.effectiveTitle(book);
    const author = org.effectiveAuthor(book);
    const index = allIndex.get(book.sha256) || 0;
    const li = document.createElement('li');
    li.className = 'continue-item';
    li.dataset.bookSha = book.sha256;

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'continue-main';
    button.dataset.bookOpen = book.sha256;
    button.addEventListener('click', () => openBook(book.sha256));

    const cached = syncCoverUrlForBook(book);
    const cover = buildCover(cached, book, author, index, title);
    cover.classList.add('continue-cover');
    cover.dataset.coverSha = book.sha256;
    if (cached) cover.dataset.coverUrl = cached;

    const text = document.createElement('span');
    text.className = 'continue-text';
    const titleEl = document.createElement('span');
    titleEl.className = 'continue-title';
    titleEl.textContent = title;
    const authorEl = document.createElement('span');
    authorEl.className = 'continue-author';
    authorEl.textContent = author;
    const meta = document.createElement('span');
    meta.className = 'continue-meta';
    meta.textContent = continueProgressText(book);
    text.append(titleEl, authorEl, meta);
    const action = document.createElement('span');
    action.className = 'continue-action-label';
    action.textContent = 'Continue reading';
    button.append(cover, text, action);
    li.append(button);

    const details = document.createElement('button');
    details.type = 'button';
    details.className = 'manage-book continue-details';
    details.dataset.detailsSha = book.sha256;
    details.setAttribute('aria-label', `Details for “${title}”`);
    details.textContent = 'Details';
    details.addEventListener('click', (event) => {
      event.stopPropagation();
      openManageLeaf(book.sha256, details);
    });
    li.append(details);
    el.continueList.append(li);
  }
}

function updateBulkBar() {
  if (!el.bulkBar) return;
  const validSelected = [...selected].filter((sha) => library && library.get(sha));
  if (validSelected.length !== selected.size) {
    selected.clear();
    for (const sha of validSelected) selected.add(sha);
  }
  el.bulkBar.hidden = !selectMode;
  if (el.bulkCount) {
    const n = selected.size;
    el.bulkCount.textContent = `${n} selected`;
  }
  if (el.shelfSelectToggle) {
    el.shelfSelectToggle.setAttribute('aria-pressed', selectMode ? 'true' : 'false');
    el.shelfSelectToggle.textContent = selectMode ? 'Done selecting' : 'Select';
  }
  if (el.shelfBulkStatus && bulkMessage) el.shelfBulkStatus.textContent = bulkMessage;
  if (el.bulkCollectionSelect) {
    const cols = org.allCollections();
    const previous = el.bulkCollectionSelect.value;
    el.bulkCollectionSelect.textContent = '';
    if (!cols.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No collections yet';
      el.bulkCollectionSelect.append(opt);
    } else {
      for (const col of cols) {
        const opt = document.createElement('option');
        opt.value = col.id;
        opt.textContent = col.name;
        el.bulkCollectionSelect.append(opt);
      }
      if (cols.some((c) => c.id === previous)) el.bulkCollectionSelect.value = previous;
    }
  }
}

function captureShelfFocus(sorted) {
  const active = document.activeElement;
  if (!active || active === document.body) return null;
  const inList = el.shelfList && el.shelfList.contains(active);
  const inPaging = el.shelfPaging && el.shelfPaging.contains(active);
  if (!inList && !inPaging) return null;
  const record = { inList, inPaging, sha: '', details: false, select: false, index: -1 };
  if (active.dataset) {
    if (active.dataset.bookOpen) {
      record.sha = active.dataset.bookOpen;
      record.kind = 'book';
    } else if (active.dataset.detailsSha) {
      record.sha = active.dataset.detailsSha;
      record.kind = 'details';
    } else if (active.dataset.selectSha) {
      record.sha = active.dataset.selectSha;
      record.kind = 'select';
    }
  }
  if (record.sha) {
    record.index = sorted.findIndex((b) => b.sha256 === record.sha);
  } else if (inPaging) {
    record.kind = active.id || 'paging';
  }
  return record;
}

function restoreShelfFocus(record, sorted) {
  if (!record) return;
  const active = document.activeElement;
  const lost = active === document.body || !active || !document.contains(active);
  if (!lost) return;
  const findForSha = (sha, kind) => {
    if (!el.shelfList || !sha) return null;
    if (kind === 'details') return el.shelfList.querySelector(`[data-details-sha="${CSS.escape(sha)}"]`);
    if (kind === 'select') return el.shelfList.querySelector(`[data-select-sha="${CSS.escape(sha)}"]`);
    return el.shelfList.querySelector(`[data-book-open="${CSS.escape(sha)}"]`);
  };
  let target = null;
  if (record.sha) target = findForSha(record.sha, record.kind);
  if (!target && sorted && sorted.length) {
    // Named neighbour after filtering/removal: the next book that was near the
    // old position, otherwise the previous one.
    let idx = record.index >= 0 ? record.index : 0;
    for (let i = idx; i < sorted.length; i++) {
      target = findForSha(sorted[i].sha256, 'book');
      if (target) break;
    }
    if (!target) {
      for (let i = Math.min(idx - 1, sorted.length - 1); i >= 0; i--) {
        target = findForSha(sorted[i].sha256, 'book');
        if (target) break;
      }
    }
  }
  if (!target && record.inPaging && el.shelfPaging && !el.shelfPaging.hidden) {
    target = el.shelfPaging.querySelector('button:not([disabled])');
  }
  if (!target) {
    if (sorted && sorted.length && el.shelfList) target = el.shelfList.querySelector('.book');
    else target = el.shelfFind || el.shelfView;
  }
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function renderShelfPaging(totalBooks, token) {
  const host = el.shelfPaging;
  if (!host) return;
  const totalPages = Math.max(1, Math.ceil(totalBooks / SHELF_PAGE_SIZE));
  if (shelfPage > totalPages) shelfPage = totalPages;
  if (shelfPage < 1) shelfPage = 1;
  if (totalBooks <= SHELF_PAGE_SIZE) {
    host.hidden = true;
    host.textContent = '';
    return;
  }
  host.hidden = false;
  host.textContent = '';
  const start = (shelfPage - 1) * SHELF_PAGE_SIZE + 1;
  const end = Math.min(totalBooks, shelfPage * SHELF_PAGE_SIZE);
  const prev = document.createElement('button');
  prev.type = 'button';
  prev.className = 'tool-button';
  prev.textContent = 'Previous page';
  prev.disabled = shelfPage <= 1;
  prev.addEventListener('click', async () => {
    if (shelfPage <= 1) return;
    shelfPage -= 1;
    await renderShelf();
    const first = el.shelfList ? el.shelfList.querySelector('.book') : null;
    if (first) first.focus();
    else if (el.shelfFind) el.shelfFind.focus();
  });
  const label = document.createElement('span');
  label.className = 'paging-label';
  label.textContent = `Page ${shelfPage} of ${totalPages} · showing ${start} to ${end} of ${totalBooks} ${totalBooks === 1 ? 'book' : 'books'}`;
  const next = document.createElement('button');
  next.type = 'button';
  next.className = 'tool-button';
  next.textContent = 'Next page';
  next.disabled = shelfPage >= totalPages;
  next.addEventListener('click', async () => {
    if (shelfPage >= totalPages) return;
    shelfPage += 1;
    await renderShelf();
    const first = el.shelfList ? el.shelfList.querySelector('.book') : null;
    if (first) first.focus();
    else if (el.shelfFind) el.shelfFind.focus();
  });
  host.append(prev, label, next);
  void token;
}

async function renderShelf() {
  if (!library) return;
  const token = ++renderToken;
  const prefs = org.organisationState().preferences;
  viewMode = prefs.view;
  sortMode = prefs.sort;
  if (el.shelfSort) el.shelfSort.value = sortMode;
  if (el.viewGrid) el.viewGrid.setAttribute('aria-pressed', viewMode === 'grid' ? 'true' : 'false');
  if (el.viewList) el.viewList.setAttribute('aria-pressed', viewMode === 'list' ? 'true' : 'false');
  if (el.shelfWrap) el.shelfWrap.dataset.view = viewMode;
  if (el.shelfFind && el.shelfFind.value !== shelfQuery) el.shelfFind.value = shelfQuery;
  if (el.shelfFindClear) el.shelfFindClear.hidden = !shelfQuery;

  const allBooks = library.books.slice();
  const query = fold(shelfQuery);
  let index = null;
  try {
    index = searchIndex.ensureSearchIndex(allBooks);
  } catch {
    index = null;
  }
  const filtered = index
    ? allBooks.filter((book) => searchIndex.entryMatches(index.entries.get(book.sha256), query, shelfFilters))
    : allBooks.filter((book) => matchesBook(book, query, shelfFilters));
  const sorted = sortBooks(filtered, sortMode);
  const focusRecord = captureShelfFocus(sorted);

  // Selected shas that were removed stay out; selection persists across pages.
  for (const sha of [...selected]) if (!library.get(sha)) selected.delete(sha);

  const totalPages = Math.max(1, Math.ceil(sorted.length / SHELF_PAGE_SIZE));
  if (shelfPage > totalPages) shelfPage = totalPages;
  if (shelfPage < 1) shelfPage = 1;
  const pageStart = (shelfPage - 1) * SHELF_PAGE_SIZE;
  const pageBooks = sorted.slice(pageStart, pageStart + SHELF_PAGE_SIZE);

  // --- cards (rendered synchronously; covers hydrate only for visible cards)
  const frag = document.createDocumentFragment();
  const indexBySha = new Map(allBooks.map((b, i) => [b.sha256, i]));
  const keepCoverKeys = new Set();
  for (const book of pageBooks) {
    const title = org.effectiveTitle(book);
    const author = org.effectiveAuthor(book);
    const idx = indexBySha.get(book.sha256) || 0;
    const li = document.createElement('li');
    li.className = 'shelf-item';
    if (selected.has(book.sha256)) li.classList.add('is-selected');
    li.dataset.bookSha = book.sha256;

    if (selectMode) {
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.className = 'shelf-select-checkbox';
      checkbox.checked = selected.has(book.sha256);
      checkbox.setAttribute('aria-label', `Select “${title}”`);
      checkbox.dataset.selectSha = book.sha256;
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) selected.add(book.sha256);
        else selected.delete(book.sha256);
        li.classList.toggle('is-selected', checkbox.checked);
        bulkMessage = '';
        updateBulkBar();
      });
      li.append(checkbox);
    }

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'book';
    button.id = `shelf-book-${String(book.sha256 || idx).slice(0, 16)}`;
    const metaText = metaTextFor(book);
    button.dataset.bookOpen = book.sha256;
    button.addEventListener('click', () => openBook(book.sha256));

    const cached = syncCoverUrlForBook(book);
    const coverNode = buildCover(cached, book, author, idx, title);
    coverNode.dataset.coverSha = book.sha256;
    if (cached) coverNode.dataset.coverUrl = cached;
    button.append(coverNode);

    const caption = document.createElement('span');
    caption.className = 'book-caption';
    const titleSpan = document.createElement('span');
    titleSpan.className = 'book-title';
    titleSpan.textContent = title;
    const authorSpan = document.createElement('span');
    authorSpan.className = 'book-author';
    authorSpan.textContent = author;
    const progress = document.createElement('span');
    progress.className = 'book-progress';
    progress.setAttribute('data-book-progress', '');
    progress.textContent = metaText;
    caption.append(titleSpan, authorSpan, progress);
    const taxonomyText = taxonomyTextFor(book);
    if (taxonomyText) {
      const tax = document.createElement('span');
      tax.className = 'book-tags';
      tax.setAttribute('data-book-tags', '');
      tax.textContent = taxonomyText;
      caption.append(tax);
    }
    button.append(caption);

    const details = document.createElement('button');
    details.type = 'button';
    details.className = 'manage-book';
    details.dataset.detailsSha = book.sha256;
    details.setAttribute('aria-label', `Details for “${title}”`);
    details.textContent = 'Details';
    details.addEventListener('click', (event) => {
      event.stopPropagation();
      openManageLeaf(book.sha256, details);
    });

    li.append(button, details);
    frag.append(li);
    for (const source of [
      org.effectiveCover(book),
      book.cover && book.cover.sha256 ? { dir: 'covers', sha256: book.cover.sha256 } : null,
    ]) {
      if (source && source.kind !== 'plate' && source.sha256) keepCoverKeys.add(coverKey(source));
    }
  }
  el.shelfList.textContent = '';
  el.shelfList.append(frag);

  renderContinue(allBooks);
  for (const book of continueBooks(allBooks).slice(0, CONTINUE_LIMIT)) {
    const cov = org.effectiveCover(book);
    if (cov && cov.kind !== 'plate') keepCoverKeys.add(coverKey(cov));
    if (book.cover && book.cover.sha256) keepCoverKeys.add(coverKey({ dir: 'covers', sha256: book.cover.sha256 }));
  }
  for (const k of managerOpenBookKeys()) keepCoverKeys.add(k);

  const hasBooks = allBooks.length > 0;
  if (el.empty) el.empty.hidden = hasBooks;
  if (el.shelfTools) el.shelfTools.hidden = !hasBooks;
  if (el.shelfFilters) el.shelfFilters.hidden = !hasBooks;
  if (el.continueSection && !hasBooks) el.continueSection.hidden = true;
  if (el.addButton) el.addButton.hidden = !hasBooks;

  renderFilters();
  renderShelfPaging(sorted.length, token);

  const active = activeFilterList();
  if (el.shelfResult) el.shelfResult.textContent = shelfResultSentence(allBooks.length, sorted.length);
  const noResults = hasBooks && sorted.length === 0;
  if (el.shelfFilterEmpty) {
    el.shelfFilterEmpty.hidden = !noResults;
    if (noResults && el.shelfFilterEmptyText) {
      el.shelfFilterEmptyText.textContent = active.length ? `No books match ${joinWords(active)}.` : 'No books match.';
    }
  }
  if (el.shelfSelectToggle) el.shelfSelectToggle.hidden = !hasBooks;

  updateBulkBar();
  restoreShelfFocus(focusRecord, sorted);
  releaseUnusedCoverUrls(keepCoverKeys);
  if (shelfEmitPending) {
    shelfEmitPending = false;
    emitShelfChanged(allBooks.length);
  }

  // Covers are loaded lazily, only for the visible page and continue strip.
  hydrateCoverElements([...pageBooks, ...continueBooks(allBooks).slice(0, CONTINUE_LIMIT)], token).catch(() => {});
  if (token !== renderToken) return;
}

function managerOpenBookKeys() {
  const keys = [];
  if (manageSha && library) {
    const book = library.get(manageSha);
    if (book) {
      const cov = org.effectiveCover(book);
      if (cov && cov.kind !== 'plate' && cov.sha256) keys.push(coverKey(cov));
      if (book.cover && book.cover.sha256) keys.push(coverKey({ dir: 'covers', sha256: book.cover.sha256 }));
    }
  }
  return keys;
}

function announceShelfResult() {
  if (shelfAnnounceTimer) {
    clearTimeout(shelfAnnounceTimer);
    shelfAnnounceTimer = null;
  }
  announce(el.shelfResult ? el.shelfResult.textContent : '');
}

// ----------------------------------------------------------- manage leaf

const MANAGE_DYNAMIC_FOCUS = [
  'input[data-collection-id]',
  'button[data-tag-remove]',
  '.manage-leaf-tag-input',
  '#manage-leaf-close',
  '#manage-leaf-edit-open',
  '#manage-leaf-reset',
  '#manage-leaf-remove-open',
  '#manage-leaf-cancel',
  '#manage-leaf-move',
  '#manage-leaf-open',
  '#manage-leaf-refresh',
  '#manage-leaf-manage-collections',
];

function captureLeafFocus() {
  const active = document.activeElement;
  if (!active || !el.manageLeaf || !el.manageLeaf.contains(active)) return null;
  if (active.matches && active.matches('input[data-collection-id]')) {
    return { selector: `input[data-collection-id="${CSS.escape(active.dataset.collectionId || '')}"]`, el: active };
  }
  if (active.matches && active.matches('button[data-tag-remove]')) {
    return { selector: `button[data-tag-remove="${CSS.escape(active.dataset.tagRemove || '')}"]`, el: active };
  }
  if (active.id) return { selector: `#${active.id}`, el: active };
  return null;
}

function restoreLeafFocus(record) {
  if (!record) return;
  if (record.el && record.el.isConnected && isVisible(record.el)) {
    try {
      record.el.focus({ preventScroll: true });
    } catch {
      /* focus stays where it can */
    }
    return;
  }
  const target = el.manageLeaf ? el.manageLeaf.querySelector(record.selector) : null;
  if (target && isVisible(target)) {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function languageName(code) {
  const raw = String(code || '').trim();
  if (!raw) return '';
  try {
    if (typeof Intl !== 'undefined' && Intl.DisplayNames) {
      const names = new Intl.DisplayNames(['en'], { type: 'language' });
      const named = names.of(raw);
      if (named && named.toLowerCase() !== raw.toLowerCase()) return named;
    } else if (raw.toLowerCase() === 'en') return 'English';
  } catch {
    /* fall through */
  }
  if (/^[a-z]{2,3}(-[a-z0-9]+)*$/i.test(raw)) return raw.toLowerCase() === 'en' ? 'English' : raw;
  return '';
}

function formatBytes(size) {
  const n = Number(size);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${Math.round(n)} bytes`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(value) {
  if (!value) return '';
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short', year: 'numeric' }).format(d);
  } catch {
    return '';
  }
}

function seriesSummary(series) {
  if (!series || !series.name) return '';
  let text = `Series · ${series.name}`;
  if (series.index != null) {
    const idx = Number.isInteger(Number(series.index)) ? String(Number(series.index)) : String(series.index);
    const totalNum = Number(series.total);
    const hasTotal = series.total != null && series.total !== '' && Number.isFinite(totalNum) && totalNum > 0;
    text += ` · Book ${idx}${hasTotal ? ` of ${totalNum}` : ''}`;
  }
  return text;
}

function resetRecordFieldButtons(book) {
  if (!el.manageLeaf || !el.manageLeaf.querySelectorAll) return;
  const origin = org.metadataOrigin(book);
  const map = {
    title: origin.title === 'edited',
    author: origin.author === 'edited',
    series: origin.series === 'edited',
    publisher: origin.publisher === 'edited',
    description: origin.description === 'edited',
  };
  for (const btn of el.manageLeaf.querySelectorAll('[data-record-reset]')) {
    const field = btn.dataset.recordReset;
    btn.hidden = !map[field];
  }
}

function renderManageExtractionStatus(book) {
  const host = el.manageMetaStatus;
  if (!host) return;
  host.textContent = '';
  host.hidden = true;
  host.className = 'meta-status';
  const sha = book.sha256;
  const status = metadata.statusFor(sha);
  if (status === 'pending') {
    host.hidden = false;
    host.textContent = 'Reading details from the file…';
    return;
  }
  if (status === 'error') {
    host.hidden = false;
    host.classList.add('is-error');
    host.append(document.createTextNode('Could not read additional details from this file. '));
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'quiet-action';
    retry.textContent = 'Retry';
    retry.addEventListener('click', () => {
      metadata.retryExtraction(sha);
      renderManageLeafContent();
      renderShelf();
    });
    host.append(retry);
    return;
  }
  if (metadata.isMalformed(sha)) {
    host.hidden = false;
    host.textContent = 'Some details in this file could not be read; the fields that could be read are shown.';
  }
}

function renderManageRecord(book) {
  const title = org.effectiveTitle(book);
  const author = org.effectiveAuthor(book);
  const origin = org.metadataOrigin(book);
  const series = org.effectiveSeries(book);
  const publisher = org.effectivePublisher(book);
  const description = org.effectiveDescription(book);
  const subjects = org.effectiveSubjects(book);
  const identifiers = org.effectiveIdentifiers(book);
  const published = org.effectivePublicationDate(book);
  const factsLoaded = metadata.statusFor(book.sha256) === 'ok';

  if (el.manageLeafSeries) {
    const summary = seriesSummary(series);
    el.manageLeafSeries.textContent = summary;
    el.manageLeafSeries.hidden = !summary;
  }

  if (el.manageTitleValue) el.manageTitleValue.textContent = title;
  if (el.manageAuthorValue) el.manageAuthorValue.textContent = author;
  if (el.manageTitleOrigin) el.manageTitleOrigin.textContent = origin.title === 'edited' ? 'edited' : 'from file';
  if (el.manageAuthorOrigin) el.manageAuthorOrigin.textContent = origin.author === 'edited' ? 'edited' : 'from file';

  if (el.manageSeriesField) {
    el.manageSeriesField.hidden = !series;
    if (series) {
      if (el.manageSeriesValue) el.manageSeriesValue.textContent = seriesSummary(series).replace(/^Series · /, '');
      if (el.manageSeriesOrigin) el.manageSeriesOrigin.textContent = series.edited ? 'edited' : 'from file';
    }
  }
  if (el.managePublisherField) {
    el.managePublisherField.hidden = !publisher;
    if (el.managePublisherValue) el.managePublisherValue.textContent = publisher;
    if (el.managePublisherOrigin) el.managePublisherOrigin.textContent = origin.publisher === 'edited' ? 'edited' : 'from file';
  }
  if (el.managePublishedField) {
    el.managePublishedField.hidden = !published;
    if (el.managePublishedValue) el.managePublishedValue.textContent = published;
  }
  if (el.manageDescriptionField && el.manageDescription) {
    el.manageDescriptionField.hidden = !description;
    if (description) {
      el.manageDescription.textContent = description;
      if (el.manageDescriptionOrigin) el.manageDescriptionOrigin.textContent = origin.description === 'edited' ? 'edited' : 'from file';
      const long = description.length > 280 || description.split('\n').length > 5;
      el.manageDescription.classList.toggle('is-clamped', long && !manageDescExpanded);
      if (el.manageDescriptionMore) {
        el.manageDescriptionMore.hidden = !long;
        el.manageDescriptionMore.textContent = manageDescExpanded ? 'Show less' : 'Read more';
        el.manageDescriptionMore.setAttribute('aria-expanded', manageDescExpanded ? 'true' : 'false');
      }
    }
  }
  if (el.manageSubjectsField && el.manageSubjects) {
    el.manageSubjectsField.hidden = false;
    el.manageSubjects.textContent = '';
    if (subjects.length) {
      for (const subject of subjects) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'subject-chip';
        chip.textContent = subject;
        chip.setAttribute('aria-label', `Search Library for subject “${subject}”`);
        chip.addEventListener('click', async () => {
          const targetSubject = subject;
          closeManageLeaf(false);
          shelfQuery = targetSubject;
          shelfFilters = { status: '', favourite: false, collection: '', tag: '' };
          shelfPage = 1;
          showNamedView('shelf');
          await renderShelf();
          if (el.shelfFind) {
            el.shelfFind.value = targetSubject;
            try {
              el.shelfFind.focus({ preventScroll: true });
            } catch {
              /* ignore */
            }
          }
          announceShelfResult();
        });
        el.manageSubjects.append(chip);
      }
    } else if (factsLoaded) {
      el.manageSubjects.append(document.createTextNode('This file names no subjects.'));
    } else {
      el.manageSubjects.append(document.createTextNode('Subjects from the file will appear here when details finish loading.'));
    }
  }
  if (el.manageIdentifiersField && el.manageIdentifiers) {
    el.manageIdentifiersField.hidden = !identifiers.length;
    el.manageIdentifiers.textContent = '';
    for (const ident of identifiers) {
      el.manageIdentifiers.append(document.createTextNode(`${ident.label} ${ident.value}`));
      if (ident !== identifiers[identifiers.length - 1]) el.manageIdentifiers.append(document.createTextNode(' · '));
    }
  }
  resetRecordFieldButtons(book);
}

function renderManageLeafContent() {
  if (!el.manageLeaf || !manageSha) return;
  const book = library && library.get(manageSha);
  if (!book) {
    closeManageLeaf(false);
    return;
  }
  const focusRecord = captureLeafFocus();
  const title = org.effectiveTitle(book);
  const author = org.effectiveAuthor(book);
  const status = org.statusOf(book);
  const favourite = org.isFavourite(book);
  const collections = org.collectionsOf(book);
  const origin = org.metadataOrigin(book);

  if (el.manageLeafTitle) el.manageLeafTitle.textContent = title;
  if (el.manageLeafAuthor) el.manageLeafAuthor.textContent = `by ${author}`;
  renderManageCover(book, title, author);
  if (el.manageLeafProgress) {
    el.manageLeafProgress.textContent = org.hasPosition(book) ? org.progressFor(book) : 'No saved reading position yet';
  }
  if (el.manageLeafOrgNotice) {
    const notice = org.organisationNotice();
    el.manageLeafOrgNotice.textContent = notice || '';
    el.manageLeafOrgNotice.hidden = !notice;
  }
  if (el.manageStatusGroup) {
    for (const btn of el.manageStatusGroup.querySelectorAll('button[data-status]')) {
      btn.setAttribute('aria-pressed', btn.dataset.status === status ? 'true' : 'false');
    }
  }
  if (el.manageFavourite) {
    el.manageFavourite.setAttribute('aria-pressed', favourite ? 'true' : 'false');
  }
  if (el.manageLeafCoverChange) el.manageLeafCoverChange.hidden = false;
  if (el.manageLeafCoverReset) el.manageLeafCoverReset.hidden = !org.entryFor(book).coverOverride;

  if (el.manageCollections) {
    el.manageCollections.textContent = '';
    const cols = org.allCollections();
    if (!cols.length) {
      const p = document.createElement('p');
      p.className = 'manage-empty-note';
      p.textContent = 'No collections yet. Create one below.';
      el.manageCollections.append(p);
    } else {
      for (const col of cols) {
        const label = document.createElement('label');
        label.className = 'check-row';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.dataset.collectionId = col.id;
        input.checked = collections.some((c) => c.id === col.id);
        input.addEventListener('change', async () => {
          const member = input.checked;
          const result = await org.setBookCollection(manageSha, col.id, member);
          if (!result.ok) {
            input.checked = !member;
            manageStatus = result.message;
          } else {
            manageStatus = member ? `Added to “${col.name}”.` : `Taken out of “${col.name}”.`;
            announce(manageStatus);
          }
          renderManageLeafContent();
          await renderShelf();
        });
        const text = document.createElement('span');
        text.textContent = col.name;
        label.append(input, text);
        el.manageCollections.append(label);
      }
    }
  }

  renderManageExtractionStatus(book);
  renderManageRecord(book);

  if (el.manageMetaView) el.manageMetaView.hidden = manageEditing;
  if (el.manageEditForm) el.manageEditForm.hidden = !manageEditing;
  if (el.manageEditError) el.manageEditError.textContent = manageFieldErrors.__all || '';
  const fieldErrorNodes = {
    title: el.manageTitleError,
    author: el.manageAuthorError,
    series: el.manageSeriesError,
    seriesNumber: el.manageSeriesNumberError,
    publisher: el.managePublisherError,
    description: el.manageDescriptionError,
  };
  for (const [key, node] of Object.entries(fieldErrorNodes)) {
    if (node) node.textContent = manageFieldErrors[key] || '';
  }
  if (el.manageReset) {
    el.manageReset.disabled = !origin.edited;
    el.manageReset.title = origin.edited
      ? 'Restore title, author, series, publisher and description from the stored file.'
      : 'Already showing the book record from the file.';
  }

  if (el.manageTagList) {
    el.manageTagList.textContent = '';
    const tags = org.tagsOf(book);
    if (!tags.length) {
      const empty = document.createElement('p');
      empty.className = 'manage-leaf-no-tags';
      empty.textContent = 'No tags yet.';
      el.manageTagList.append(empty);
    } else {
      const list = document.createElement('ul');
      list.className = 'manage-leaf-tags-list';
      for (const tag of tags) {
        const li = document.createElement('li');
        li.className = 'manage-leaf-tag-item';
        const name = document.createElement('span');
        name.className = 'manage-leaf-tag-name';
        name.textContent = tag;
        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'manage-leaf-tag-remove';
        removeBtn.dataset.tagRemove = tag;
        removeBtn.setAttribute('aria-label', `Remove tag ${tag}`);
        removeBtn.textContent = 'Remove';
        removeBtn.addEventListener('click', () => removeTagFromBook(book.sha256, tag));
        li.append(name, removeBtn);
        list.append(li);
      }
      el.manageTagList.append(list);
    }
  }

  if (el.manageLeafFacts) {
    const facts = [];
    const lang = languageName(org.effectiveLanguage(book));
    if (lang) facts.push(lang);
    const version = org.effectiveOpfVersion(book);
    if (version) facts.push(/^3/.test(version) ? 'EPUB 3' : /^2/.test(version) ? 'EPUB 2' : `EPUB ${version}`);
    const size = formatBytes(book.size);
    if (size) facts.push(size);
    const imported = formatDate(book.imported_at);
    if (imported) facts.push(`Added ${imported}`);
    el.manageLeafFacts.textContent = facts.length ? facts.join(' · ') : 'Kept on this device.';
  }

  if (el.manageLeafStatus) el.manageLeafStatus.textContent = manageStatus || '';
  if (el.manageLeafActions) el.manageLeafActions.hidden = manageConfirming;
  if (el.manageLeafConfirm) el.manageLeafConfirm.hidden = !manageConfirming;
  if (el.manageLeafConfirmText) {
    const syncOn = (() => {
      try {
        const wiring = window.__gutterSyncWiring;
        return Boolean(wiring && wiring.configured);
      } catch {
        return false;
      }
    })();
    el.manageLeafConfirmText.textContent = syncOn
      ? `Move “${title}” to Recently removed? It leaves this shelf and your synced shelves on the next sync. ` +
        'Its file, details, cover, marks, notes, bookmarks and place are kept on this device so you can restore it. ' +
        'Other devices move their copy to their own Recently removed on that sync.'
      : `Move “${title}” to Recently removed? It leaves this shelf. ` +
        'Its file, details, cover, marks, notes, bookmarks and place are kept on this device so you can restore it. ' +
        'Sync is off, so other devices are not affected.';
  }
  restoreLeafFocus(focusRecord);
}

function lockManageBackground() {
  A11Y.lockBackground('manage', [el.main, el.masthead, el.skip]);
}

function unlockManageBackground() {
  A11Y.unlockBackground('manage');
}

function openManageLeaf(sha, trigger) {
  if (!library || !library.get(sha)) return;
  manageSha = sha;
  manageConfirming = false;
  manageStatus = '';
  manageEditing = false;
  manageEditError = '';
  manageFieldErrors = {};
  manageDescExpanded = false;
  manageFocusReturn = trigger || null;
  const book = library.get(sha);
  if (book && metadata.statusFor(sha) === 'pending') {
    metadata.queueExtraction([book]);
  }
  renderManageLeafContent();
  if (el.manageLeaf) el.manageLeaf.hidden = false;
  lockManageBackground();
  const target = el.manageLeafClose || el.manageLeaf;
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* the leaf stays focusable through Tab */
    }
  }
}

function closeManageLeaf(returnFocus = true) {
  if (!el.manageLeaf) return;
  const sha = manageSha;
  const fallback = manageFocusReturn;
  el.manageLeaf.hidden = true;
  manageSha = null;
  manageConfirming = false;
  manageStatus = '';
  manageEditing = false;
  manageEditError = '';
  manageFieldErrors = {};
  manageDescExpanded = false;
  manageFocusReturn = null;
  closeCoverPicker(false);
  unlockManageBackground();
  if (!returnFocus) return;
  let target = fallback && document.contains(fallback) && isVisible(fallback) ? fallback : null;
  if (!target && sha) target = findDetailsTrigger(sha);
  if (!target) {
    target = el.shelfView && !el.shelfView.hidden ? el.shelfFind || el.shelfView : el.notebookView;
  }
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

async function changeStatus(sha, status) {
  const book = library && library.get(sha);
  const previous = org.statusOf(book);
  const result = await org.setStatus(sha, status);
  if (!result.ok) {
    manageStatus = result.message;
  } else {
    manageStatus = result.message || `Marked as ${org.statusLabel(status)}.`;
    if (status === 'finished' && previous !== 'finished' && book) {
      await history.recordFinish({ sha, title: org.effectiveTitle(book), author: org.effectiveAuthor(book) }).catch(() => {});
    }
    announce(manageStatus);
  }
  renderManageLeafContent();
  await renderShelf();
}

async function changeFavourite(sha, value) {
  const result = await org.setFavourite(sha, value);
  if (!result.ok) manageStatus = result.message;
  else {
    manageStatus = result.message;
    announce(manageStatus);
  }
  renderManageLeafContent();
  await renderShelf();
}

async function addTagToBook(sha, rawTag) {
  const book = library && library.get(sha);
  if (!book) return;
  const tag = org.normaliseSpace(rawTag);
  if (!tag) {
    manageStatus = 'Write a tag first.';
    renderManageLeafContent();
    return;
  }
  if (org.isInternalLabel(tag)) {
    manageStatus = 'Use a readable tag, not a file name.';
    renderManageLeafContent();
    return;
  }
  if (tag.length > 80) {
    manageStatus = 'That tag is too long. Keep it under 80 characters.';
    renderManageLeafContent();
    return;
  }
  const current = org.tagsOf(book);
  if (current.includes(tag)) {
    manageStatus = `“${tag}” is already on this book.`;
    renderManageLeafContent();
    return;
  }
  const backup = Array.isArray(book.tags) ? book.tags.slice() : [];
  book.tags = [...current, tag];
  try {
    await library.save();
  } catch {
    book.tags = backup;
    manageStatus = 'That tag could not be saved on this device, so it was not added.';
    renderManageLeafContent();
    return;
  }
  manageStatus = `Added “${tag}” to this book.`;
  if (el.manageTagInput) el.manageTagInput.value = '';
  emitTagsChanged(sha);
  renderManageLeafContent();
  await renderShelf();
}

async function removeTagFromBook(sha, tag) {
  const book = library && library.get(sha);
  if (!book) return;
  const current = org.tagsOf(book);
  if (!current.includes(tag)) return;
  const backup = Array.isArray(book.tags) ? book.tags.slice() : [];
  book.tags = current.filter((item) => item !== tag);
  try {
    await library.save();
  } catch {
    book.tags = backup;
    manageStatus = 'That tag could not be removed because the change could not be saved on this device.';
    renderManageLeafContent();
    return;
  }
  manageStatus = `Removed “${tag}” from this book.`;
  announce(manageStatus);
  emitTagsChanged(sha);
  renderManageLeafContent();
  await renderShelf();
  if (el.manageTagInput && isVisible(el.manageTagInput)) {
    try {
      el.manageTagInput.focus({ preventScroll: true });
    } catch {
      /* the next control stays reachable by Tab */
    }
  }
}

async function refreshFromFile() {
  if (!library || !manageSha) return;
  const sha = manageSha;
  const book = library.get(sha);
  if (!book) return;
  const title = org.effectiveTitle(book);
  let result;
  try {
    result = await library.refreshBook(sha);
  } catch {
    result = { ok: false, status: 'error' };
  }
  if (manageSha !== sha) return;
  if (result.status === 'missing-file') {
    manageStatus = `The stored file for “${title}” is missing from local storage, so its details could not be refreshed. Your local record was kept as it was.`;
  } else if (result.status === 'hash-mismatch') {
    manageStatus = `The stored file for “${title}” no longer matches its fingerprint, so its details could not be refreshed. Your local record was kept as it was.`;
  } else if (result.status === 'unreadable') {
    manageStatus = `The stored file for “${title}” could not be read as an EPUB, so its details could not be refreshed. Your local record was kept as it was.`;
  } else if (result.ok) {
    try {
      await metadata.reextractBook(sha);
    } catch {
      /* existing cached facts stay readable */
    }
    searchIndex.invalidateSearchIndex();
    await renderShelf();
    manageStatus = result.hasCover
      ? 'Refreshed from the stored file. The file facts and cover were re-read. Your edits and custom cover were kept.'
      : 'Refreshed from the stored file. This book has no cover image. Your edits were kept.';
    announce(manageStatus);
  } else {
    manageStatus = `The stored file for “${title}” could not be refreshed.`;
  }
  renderManageLeafContent();
}

async function confirmRemoveFromDevice() {
  if (!library || !manageSha) return;
  const sha = manageSha;
  const book = library.get(sha);
  if (!book) return;
  const title = org.effectiveTitle(book);
  manageStatus = 'Moving this book to Recently removed…';
  renderManageLeafContent();
  let result;
  try {
    result = await trash.moveToTrash(sha, { source: 'removed-here' });
  } catch {
    result = { ok: false, message: 'The book could not be moved to Recently removed.' };
  }
  if (!result || !result.ok) {
    manageStatus = result && result.message
      ? result.message
      : `“${title}” could not be moved to Recently removed. Nothing was changed.`;
    announce(manageStatus);
    renderManageLeafContent();
    return;
  }
  try {
    await notifyBookRemoved(sha);
  } catch {
    /* the removal is safe locally; the next successful sync queues it */
  }
  missingCustomShas.delete(sha);
  searchIndex.invalidateSearchIndex();
  shelfEmitPending = true;
  closeManageLeaf(false);
  const message = `“${title}” moved to Recently removed. Restore it in Settings → Library & data → Recently removed.`;
  setStatus(message);
  announce(message);
  emitTagsChanged(sha);
  await renderShelf();
  try {
    if (el.shelfList && el.shelfList.children.length) {
      const first = el.shelfList.querySelector('.book');
      if (first) first.focus({ preventScroll: true });
      else el.shelfView.focus({ preventScroll: true });
    } else if (el.blankBook && !el.empty.hidden) {
      el.blankBook.focus({ preventScroll: true });
    } else {
      el.shelfView.focus({ preventScroll: true });
    }
  } catch {
    /* the shelf is still reachable by Tab */
  }
}

function openEditMetadata() {
  if (!library || !manageSha) return;
  const book = library.get(manageSha);
  if (!book) return;
  manageEditing = true;
  manageEditError = '';
  manageFieldErrors = {};
  const series = org.effectiveSeries(book);
  if (el.manageTitleInput) el.manageTitleInput.value = org.effectiveTitle(book);
  if (el.manageAuthorInput) el.manageAuthorInput.value = org.effectiveAuthor(book);
  if (el.manageSeriesInput) el.manageSeriesInput.value = series ? series.name : '';
  if (el.manageSeriesNumberInput) el.manageSeriesNumberInput.value = series && series.index != null ? String(series.index) : '';
  if (el.managePublisherInput) el.managePublisherInput.value = org.effectivePublisher(book);
  if (el.manageDescriptionInput) el.manageDescriptionInput.value = org.effectiveDescription(book);
  if (el.manageDescriptionCount && el.manageDescriptionInput) {
    el.manageDescriptionCount.textContent = `${el.manageDescriptionInput.value.length} / 4000 characters`;
  }
  renderManageLeafContent();
  if (el.manageTitleInput) {
    try {
      el.manageTitleInput.focus({ preventScroll: true });
      el.manageTitleInput.select();
    } catch {
      /* ignore */
    }
  }
}

function cancelEditMetadata() {
  manageEditing = false;
  manageEditError = '';
  manageFieldErrors = {};
  renderManageLeafContent();
  if (el.manageEditOpen) {
    try {
      el.manageEditOpen.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

async function saveEditMetadata() {
  if (!manageSha) return;
  const payload = {
    title: el.manageTitleInput ? el.manageTitleInput.value : '',
    author: el.manageAuthorInput ? el.manageAuthorInput.value : '',
    series: el.manageSeriesInput ? el.manageSeriesInput.value : '',
    seriesNumber: el.manageSeriesNumberInput ? el.manageSeriesNumberInput.value : '',
    publisher: el.managePublisherInput ? el.managePublisherInput.value : '',
    description: el.manageDescriptionInput ? el.manageDescriptionInput.value : '',
  };
  const result = await org.editMetadata(manageSha, payload);
  if (!result.ok) {
    manageFieldErrors = result.errors ? { ...result.errors } : { __all: result.message || 'That change could not be saved.' };
    manageEditError = result.message || manageFieldErrors.__all || '';
    renderManageLeafContent();
    const target =
      result.field === 'author'
        ? el.manageAuthorInput
        : result.field === 'series'
          ? el.manageSeriesInput
          : result.field === 'seriesNumber'
            ? el.manageSeriesNumberInput
            : result.field === 'publisher'
              ? el.managePublisherInput
              : result.field === 'description'
                ? el.manageDescriptionInput
                : el.manageTitleInput;
    if (target) {
      try {
        target.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
    return;
  }
  manageEditing = false;
  manageEditError = '';
  manageFieldErrors = {};
  manageStatus = result.message;
  announce(manageStatus);
  await renderShelf();
  renderManageLeafContent();
  if (el.manageEditOpen) {
    try {
      el.manageEditOpen.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

async function resetMetadata() {
  if (!manageSha) return;
  const result = await org.resetMetadata(manageSha);
  if (!result.ok) {
    manageStatus = result.message;
    renderManageLeafContent();
    return;
  }
  manageEditing = false;
  manageEditError = '';
  manageFieldErrors = {};
  manageStatus = result.message;
  announce(manageStatus);
  await renderShelf();
  renderManageLeafContent();
  if (el.manageEditOpen) {
    try {
      el.manageEditOpen.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

async function resetMetadataField(field) {
  if (!manageSha) return;
  const result = await org.resetMetadataField(manageSha, field);
  if (!result.ok) {
    manageStatus = result.message;
    renderManageLeafContent();
    return;
  }
  manageStatus = result.message;
  announce(manageStatus);
  await renderShelf();
  renderManageLeafContent();
  if (el.manageEditOpen) {
    try {
      el.manageEditOpen.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

// ------------------------------------------------------------- cover picker

function revokeCoverPickerPreview() {
  if (coverPickerPreviewUrl) {
    try {
      URL.revokeObjectURL(coverPickerPreviewUrl);
    } catch {
      /* ignore */
    }
    coverPickerPreviewUrl = '';
  }
}

function renderCoverPickerPreview(imageUrl, altText) {
  const host = el.coverPickerPreview;
  if (!host) return;
  host.textContent = '';
  if (imageUrl) {
    const wrap = document.createElement('span');
    wrap.className = 'cover has-image cover-picker-face';
    const img = document.createElement('img');
    img.alt = '';
    img.src = imageUrl;
    wrap.append(img);
    host.append(wrap);
    if (altText) host.setAttribute('aria-label', altText);
    return;
  }
  const book = library && coverPickerSha ? library.get(coverPickerSha) : null;
  if (!book) return;
  const title = org.effectiveTitle(book);
  const author = org.effectiveAuthor(book);
  const index = library ? Math.max(0, library.books.findIndex((b) => b.sha256 === book.sha256)) : 0;
  const cached = syncCoverUrlForBook(book);
  const node = buildCover(cached, book, author, index, title);
  node.classList.add('cover-picker-face');
  node.dataset.coverSha = book.sha256;
  host.append(node);
  resolveCoverForBook(book)
    .then(({ primary, fallback }) => {
      if (!el.coverPicker || el.coverPicker.hidden || coverPickerSha !== book.sha256) return;
      if (!primary || primary === cached || coverPickerBytes) return;
      const replacement = buildCover(primary, book, author, index, title, fallback || '');
      replacement.classList.add('cover-picker-face');
      host.replaceChildren(replacement);
    })
    .catch(() => {});
}

function resetCoverPickerFields() {
  coverPickerBytes = null;
  coverPickerType = '';
  revokeCoverPickerPreview();
  if (el.coverPickerFile) el.coverPickerFile.value = '';
  if (el.coverPickerError) el.coverPickerError.textContent = '';
  if (el.coverPickerFilename) el.coverPickerFilename.textContent = '';
  if (el.coverPickerStatus) el.coverPickerStatus.textContent = '';
  if (el.coverPickerApply) el.coverPickerApply.disabled = true;
  if (el.coverPickerPreview) {
    el.coverPickerPreview.removeAttribute('aria-label');
    el.coverPickerPreview.textContent = '';
  }
}

function openCoverPicker(trigger) {
  if (!manageSha || !library || !library.get(manageSha) || !el.coverPicker) return;
  coverPickerSha = manageSha;
  coverPickerReturn = trigger || el.manageLeafCoverChange || document.activeElement;
  resetCoverPickerFields();
  renderCoverPickerPreview('');
  el.coverPicker.hidden = false;
  if (window.__gutterA11y) {
    window.__gutterA11y.lockBackground('cover-picker', [el.main, el.masthead, el.skip]);
  }
  const target = el.coverPickerChoose || el.coverPickerFile || el.coverPicker;
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function closeCoverPicker(returnFocus = true) {
  if (!el.coverPicker || el.coverPicker.hidden) return;
  el.coverPicker.hidden = true;
  if (window.__gutterA11y) window.__gutterA11y.unlockBackground('cover-picker');
  revokeCoverPickerPreview();
  coverPickerBytes = null;
  coverPickerType = '';
  const target = coverPickerReturn || el.manageLeafCoverChange;
  coverPickerReturn = null;
  coverPickerSha = null;
  if (!returnFocus) return;
  if (target && document.contains(target) && target.checkVisibility && target.checkVisibility()) {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

async function validateImageFile(file) {
  if (!file) return { ok: false, message: 'Choose an image first.' };
  const allowed = ['image/jpeg', 'image/png', 'image/webp'];
  const type = file.type || (/\.png$/i.test(file.name) ? 'image/png' : /\.webp$/i.test(file.name) ? 'image/webp' : /\.jpe?g$/i.test(file.name) ? 'image/jpeg' : '');
  if (!allowed.includes(type)) {
    return { ok: false, message: 'Choose a JPEG, PNG or WebP image. SVG and other files are not accepted.' };
  }
  if (file.size > 4 * 1024 * 1024) {
    return { ok: false, message: 'That image is larger than 4 MB. Choose a smaller image; your previous cover was kept.' };
  }
  if (!file.size) return { ok: false, message: 'That image file is empty. Your previous cover was kept.' };
  let width = 0;
  let height = 0;
  let decoded = false;
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      width = bitmap.width;
      height = bitmap.height;
      if (typeof bitmap.close === 'function') bitmap.close();
      decoded = width > 0 && height > 0;
    } catch {
      decoded = false;
    }
  }
  if (!decoded) {
    try {
      decoded = await new Promise((resolve) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => {
          width = img.naturalWidth;
          height = img.naturalHeight;
          URL.revokeObjectURL(url);
          resolve(width > 0 && height > 0);
        };
        img.onerror = () => {
          URL.revokeObjectURL(url);
          resolve(false);
        };
        img.src = url;
      });
    } catch {
      decoded = false;
    }
  }
  if (!decoded) {
    return { ok: false, message: 'That image could not be decoded; it may be damaged. Your previous cover was kept.' };
  }
  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    return { ok: false, message: 'That image could not be read. Your previous cover was kept.' };
  }
  return { ok: true, bytes, type, width, height };
}

async function onCoverFileChosen() {
  if (el.coverPickerError) el.coverPickerError.textContent = '';
  const file = el.coverPickerFile && el.coverPickerFile.files ? el.coverPickerFile.files[0] : null;
  if (!file) return;
  const result = await validateImageFile(file);
  if (!result.ok) {
    coverPickerBytes = null;
    coverPickerType = '';
    if (el.coverPickerApply) el.coverPickerApply.disabled = true;
    if (el.coverPickerFilename) el.coverPickerFilename.textContent = '';
    if (el.coverPickerError) el.coverPickerError.textContent = result.message;
    renderCoverPickerPreview('');
    announce(result.message);
    return;
  }
  revokeCoverPickerPreview();
  coverPickerBytes = result.bytes;
  coverPickerType = result.type;
  coverPickerPreviewUrl = URL.createObjectURL(new Blob([result.bytes], { type: result.type }));
  renderCoverPickerPreview(coverPickerPreviewUrl, `Preview of the chosen cover image, ${result.width} by ${result.height} pixels`);
  if (el.coverPickerFilename) {
    el.coverPickerFilename.textContent = `Chosen image: ${result.width}×${result.height}, ${formatBytes(result.bytes.byteLength)}.`;
  }
  if (el.coverPickerError) el.coverPickerError.textContent = '';
  if (el.coverPickerApply) el.coverPickerApply.disabled = false;
}

async function applyCoverPicker() {
  if (!coverPickerSha || !coverPickerBytes || coverPickerBusy) return;
  const sha = coverPickerSha;
  const bytes = coverPickerBytes;
  const type = coverPickerType;
  coverPickerBusy = true;
  if (el.coverPickerApply) el.coverPickerApply.disabled = true;
  if (el.coverPickerChoose) el.coverPickerChoose.disabled = true;
  if (el.coverPickerCancel) el.coverPickerCancel.disabled = true;
  if (el.coverPickerClose) el.coverPickerClose.disabled = true;
  if (el.coverPickerStatus) el.coverPickerStatus.textContent = 'Saving the cover on this device…';
  let wroteNew = false;
  let contentSha = '';
  try {
    contentSha = await sha256Hex(bytes);
    const already = await exists(org.COVER_DIR, contentSha);
    if (!already) {
      await writeStaged(org.COVER_DIR, contentSha, `cover-${Date.now()}.part`, bytes, contentSha);
      wroteNew = true;
    }
    const result = await org.setCoverOverride(sha, {
      sha256: contentSha,
      media_type: type,
      size: bytes.byteLength,
    });
    if (!result.ok) {
      if (wroteNew) await org.cleanupOrphanCovers().catch(() => {});
      if (el.coverPickerError) el.coverPickerError.textContent = 'The cover could not be saved on this device, so the previous cover was kept.';
      if (el.coverPickerStatus) el.coverPickerStatus.textContent = '';
      announce('The cover could not be saved. The previous cover was kept.');
      return;
    }
    missingCustomShas.delete(sha);
    await org.cleanupOrphanCovers().catch(() => {});
    searchIndex.invalidateSearchIndex();
    coverPickerBytes = null;
    coverPickerType = '';
    if (el.coverPickerStatus) el.coverPickerStatus.textContent = '';
    closeCoverPicker(true);
    manageStatus = 'Changed the cover for this book on this device.';
    announce(manageStatus);
    await renderShelf();
    if (manageSha === sha) renderManageLeafContent();
  } catch {
    if (wroteNew) await org.cleanupOrphanCovers().catch(() => {});
    if (el.coverPickerError) el.coverPickerError.textContent = 'The cover could not be saved on this device, so the previous cover was kept.';
    if (el.coverPickerStatus) el.coverPickerStatus.textContent = '';
    announce('The cover could not be saved. The previous cover was kept.');
  } finally {
    coverPickerBusy = false;
    if (el.coverPickerApply) el.coverPickerApply.disabled = !coverPickerBytes;
    if (el.coverPickerChoose) el.coverPickerChoose.disabled = false;
    if (el.coverPickerCancel) el.coverPickerCancel.disabled = false;
    if (el.coverPickerClose) el.coverPickerClose.disabled = false;
  }
}

async function resetCoverToFile() {
  if (!manageSha) return;
  const sha = manageSha;
  const result = await org.clearCoverOverride(sha);
  if (!result.ok) {
    manageStatus = result.message;
    renderManageLeafContent();
    return;
  }
  missingCustomShas.delete(sha);
  await org.cleanupOrphanCovers().catch(() => {});
  searchIndex.invalidateSearchIndex();
  manageStatus = result.message || 'Restored the cover from the file.';
  announce(manageStatus);
  await renderShelf();
  if (manageSha === sha) renderManageLeafContent();
  if (el.manageLeafCoverChange) {
    try {
      el.manageLeafCoverChange.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

// ------------------------------------------------------------- collections dialog

function collectionsOpen() {
  return Boolean(el.collectionsSheet && !el.collectionsSheet.hidden);
}

function renderCollections() {
  if (!el.collectionsList) return;
  const active = document.activeElement;
  let focusSpec = null;
  if (active && el.collectionsSheet && el.collectionsSheet.contains(active)) {
    if (active.id) focusSpec = `#${active.id}`;
    else if (active.dataset && active.dataset.focusKey) focusSpec = `[data-focus-key="${CSS.escape(active.dataset.focusKey)}"]`;
  }
  el.collectionsList.textContent = '';
  const cols = org.allCollections();
  if (!cols.length) {
    const li = document.createElement('li');
    li.className = 'collections-empty';
    li.textContent = 'No collections yet. Name one above to start a shelf.';
    el.collectionsList.append(li);
  } else {
    for (const col of cols) {
      const li = document.createElement('li');
      li.className = 'collection-row';
      li.dataset.collectionRow = col.id;
      const count = org.collectionCount(col.id);
      const countText = `${count} ${count === 1 ? 'book' : 'books'}`;

      if (collectionsEditingId === col.id) {
        const form = document.createElement('form');
        form.className = 'collection-rename-form';
        form.setAttribute('novalidate', '');
        const label = document.createElement('label');
        label.className = 'visually-hidden';
        label.setAttribute('for', `collection-rename-${col.id}`);
        label.textContent = `Rename collection ${col.name}`;
        const input = document.createElement('input');
        input.type = 'text';
        input.id = `collection-rename-${col.id}`;
        input.value = col.name;
        input.autocomplete = 'off';
        input.dataset.focusKey = `rename-input:${col.id}`;
        const save = document.createElement('button');
        save.type = 'submit';
        save.textContent = 'Save name';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.dataset.focusKey = `rename-cancel:${col.id}`;
        cancel.textContent = 'Cancel';
        cancel.addEventListener('click', () => {
          collectionsEditingId = '';
          collectionsMessage = '';
          renderCollections();
          focusCollectionRowButton(col.id, 'rename');
        });
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          const result = await org.renameCollection(col.id, input.value);
          if (!result.ok) {
            collectionsMessage = result.message;
            collectionsStatusKind = 'error';
            renderCollections();
            const target = document.getElementById(`collection-rename-${col.id}`);
            if (target) target.focus();
            return;
          }
          collectionsEditingId = '';
          collectionsMessage = result.message;
          collectionsStatusKind = 'ok';
          renderCollections();
          await renderShelf();
          focusCollectionRowButton(col.id, 'rename');
        });
        const row = document.createElement('div');
        row.className = 'collection-edit-row';
        row.append(label, input, save, cancel);
        form.append(row);
        li.append(form);
      } else if (collectionsDeletingId === col.id) {
        const text = document.createElement('span');
        text.className = 'collection-confirm-text';
        text.textContent = `Delete “${col.name}”? Books and tags stay on your shelf.`;
        const confirm = document.createElement('button');
        confirm.type = 'button';
        confirm.className = 'collection-delete-confirm';
        confirm.dataset.focusKey = `delete-confirm:${col.id}`;
        confirm.textContent = 'Delete collection';
        confirm.addEventListener('click', async () => {
          const result = await org.deleteCollection(col.id);
          collectionsDeletingId = '';
          collectionsMessage = result.message;
          collectionsStatusKind = result.ok ? 'ok' : 'error';
          renderCollections();
          if (result.ok) await renderShelf();
          focusCollectionsNew();
        });
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.dataset.focusKey = `delete-cancel:${col.id}`;
        cancel.textContent = 'Cancel';
        cancel.addEventListener('click', () => {
          collectionsDeletingId = '';
          renderCollections();
          focusCollectionRowButton(col.id, 'delete');
        });
        const row = document.createElement('div');
        row.className = 'collection-confirm-row';
        row.append(text, confirm, cancel);
        li.append(row);
      } else {
        const name = document.createElement('span');
        name.className = 'collection-name';
        name.textContent = col.name;
        const countEl = document.createElement('span');
        countEl.className = 'collection-count';
        countEl.textContent = countText;
        const actions = document.createElement('div');
        actions.className = 'collection-actions';
        const rename = document.createElement('button');
        rename.type = 'button';
        rename.className = 'quiet-action';
        rename.dataset.focusKey = `rename:${col.id}`;
        rename.setAttribute('aria-label', `Rename collection ${col.name}`);
        rename.textContent = 'Rename';
        rename.addEventListener('click', () => {
          collectionsEditingId = col.id;
          collectionsDeletingId = '';
          collectionsMessage = '';
          renderCollections();
          const input = document.getElementById(`collection-rename-${col.id}`);
          if (input) {
            input.focus();
            input.select();
          }
        });
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'quiet-action';
        del.dataset.focusKey = `delete:${col.id}`;
        del.setAttribute('aria-label', `Delete collection ${col.name}`);
        del.textContent = 'Delete';
        del.addEventListener('click', () => {
          collectionsDeletingId = col.id;
          collectionsEditingId = '';
          collectionsMessage = '';
          renderCollections();
          const confirmBtn = el.collectionsList.querySelector(`[data-focus-key="delete-confirm:${CSS.escape(col.id)}"]`);
          if (confirmBtn) confirmBtn.focus();
        });
        actions.append(rename, del);
        const main = document.createElement('div');
        main.className = 'collection-main';
        main.append(name, countEl, actions);
        li.append(main);
      }
      el.collectionsList.append(li);
    }
  }
  if (el.collectionsMessage) el.collectionsMessage.textContent = collectionsMessage || '';
  if (focusSpec && !el.collectionsSheet.contains(document.activeElement)) {
    const target = el.collectionsSheet.querySelector(focusSpec);
    if (target && isVisible(target)) {
      try {
        target.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
  }
}

function focusCollectionsNew() {
  if (el.collectionsNewInput) {
    try {
      el.collectionsNewInput.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function focusCollectionRowButton(id, kind) {
  const key = kind === 'rename' ? `rename:${id}` : `delete:${id}`;
  const target = el.collectionsList ? el.collectionsList.querySelector(`[data-focus-key="${CSS.escape(key)}"]`) : null;
  if (target) {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  } else {
    focusCollectionsNew();
  }
}

function openCollections(trigger) {
  if (!el.collectionsSheet) return;
  collectionsReturnTarget = trigger || document.activeElement;
  collectionsAfterFocusSha = collectionsAfterFocusSha || '';
  collectionsEditingId = '';
  collectionsDeletingId = '';
  collectionsMessage = '';
  collectionsStatusKind = '';
  renderCollections();
  el.collectionsSheet.hidden = false;
  A11Y.lockBackground('collections', [el.main, el.masthead, el.skip]);
  const target = el.collectionsNewInput || el.collectionsClose || el.collectionsSheet;
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function closeCollections(returnFocus = true) {
  if (!collectionsOpen()) return;
  const fallback = collectionsReturnTarget;
  const afterSha = collectionsAfterFocusSha;
  el.collectionsSheet.hidden = true;
  A11Y.unlockBackground('collections');
  collectionsReturnTarget = null;
  collectionsAfterFocusSha = '';
  if (!returnFocus) return;
  let target = null;
  if (afterSha) target = findDetailsTrigger(afterSha);
  if (!target && fallback && document.contains(fallback) && isVisible(fallback)) target = fallback;
  if (!target) target = el.collectionsOpen && isVisible(el.collectionsOpen) ? el.collectionsOpen : el.shelfView;
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

// ----------------------------------------------------------------- bulk actions

function selectedShas() {
  return [...selected].filter((sha) => library && library.get(sha));
}

async function cancelSelectMode() {
  if (!selectMode) return;
  selectMode = false;
  selected.clear();
  bulkMessage = '';
  if (el.shelfBulkStatus) el.shelfBulkStatus.textContent = '';
  await renderShelf();
  announce('Select mode cancelled.');
  const target = el.shelfSelectToggle && isVisible(el.shelfSelectToggle) ? el.shelfSelectToggle : el.shelfFind;
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* the shelf remains reachable with Tab */
    }
  }
}

async function applyBulkMessage(result) {
  if (!result) return;
  bulkMessage = result.message || '';
  if (result.ok) {
    announce(bulkMessage);
  } else {
    announce(bulkMessage);
  }
  if (el.shelfBulkStatus) el.shelfBulkStatus.textContent = bulkMessage;
  await renderShelf();
}

// ------------------------------------------------------------------- import

async function onImport(event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  setStatus('Importing your book…');
  if (el.shelfView) el.shelfView.setAttribute('aria-busy', 'true');
  try {
    const result = await library.importFile(file);
    if (result.status === 'duplicate') {
      setStatus(`“${org.effectiveTitle(result.book)}” is already in your library.`);
    } else {
      const title = org.effectiveTitle(result.book);
      setStatus(`Imported “${title}”.`);
      announce(`Imported “${title}”.`);
      if (result.book) metadata.queueExtraction([result.book]);
    }
    await org.reconcileOrganisation(library.books);
    searchIndex.invalidateSearchIndex();
    shelfEmitPending = true;
    shelfPage = 1;
    await renderShelf();
  } catch (e) {
    if (e && e.kind === 'drm') {
      setStatus('That book is encrypted (DRM-protected), and Gutter does not remove DRM, so it was not imported.');
    } else if (e && e.kind === 'invalid') {
      setStatus('That file could not be read as a valid EPUB, so it was not imported.');
    } else {
      setStatus('That book could not be imported. Nothing on your shelf was changed.');
    }
  } finally {
    if (el.shelfView) el.shelfView.removeAttribute('aria-busy');
    event.target.value = '';
  }
}

// ------------------------------------------------------------------ reader

function normaliseSpace(raw) {
  return org.normaliseSpace(raw);
}

function humanChapterLabel(raw) {
  return org.humanChapterLabel(raw);
}

function progressFor(book) {
  return org.progressFor(book);
}

function topLocator() {
  const api = typeof window !== 'undefined' ? window.__gutterAnchor : null;
  if (!api || typeof api.position !== 'function') return null;
  try {
    const p = api.position();
    return p && p.locator ? p.locator : null;
  } catch {
    return null;
  }
}

function sameLocator(a, b) {
  if (!a || !b) return false;
  return (
    a.chapter_hash === b.chapter_hash &&
    a.spine_index === b.spine_index &&
    a.char_start === b.char_start &&
    a.char_end === b.char_end
  );
}

function restoreStoredPosition(locator) {
  const api = typeof window !== 'undefined' ? window.__gutterAnchor : null;
  if (!api || !locator || typeof api.restorePosition !== 'function') return false;
  try {
    const result = api.restorePosition(locator);
    return Boolean(result && !result.fallback && (result.status === 'exact' || result.status === 'rebased'));
  } catch {
    return false;
  }
}

function savePositionNow(force = false) {
  if (!force && restoreDepth > 0) return;
  if (!library || !current || !currentEpub || pendingOpen) return;
  if (el.readerView.hidden) return;
  const locator = topLocator();
  if (!locator || !Number.isInteger(locator.spine_index)) return;
  if (sameLocator(locator, lastLocator)) return;
  lastLocator = locator;
  library.setPositionLocator(current.sha256, locator.spine_index, locator, null).catch(() => {});
}

function schedulePositionSave() {
  if (restoreDepth > 0) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    savePositionNow();
  }, 220);
}

function onReaderClick(event) {
  const target = event.target;
  if (!target || !target.closest) return;
  if (target.closest('.g-panel') || target.closest('.g-appearance')) {
    const keep = lastLocator || topLocator();
    setTimeout(() => {
      if (keep && restoreStoredPosition(keep)) lastLocator = keep;
    }, 180);
  }
}

function showReader() {
  closeTransientForViewChange();
  document.body.classList.add('view-reader');
  document.body.dataset.view = 'reader';
  updateSkipLink('reader');
  updateNav('');
  el.shelfView.hidden = true;
  el.notebookView.hidden = true;
  el.settingsView.hidden = true;
  el.helpView.hidden = true;
  el.readerView.hidden = false;
  currentView = 'reader';
  emit('gutter:view-changed', { view: 'reader' });
  reader.show({
    onShelf: () => {
      if (returnView === 'notebook') showNotebook();
      else showShelf();
    },
    onNavigate: (delta) => flowToChapter(delta),
  });
  reader.setBackLabel(returnView === 'notebook' ? 'Back to notebook' : 'Back to shelf');
}

function renderContents(book) {
  reader.renderContents(book, (index) => {
    // A Contents entry is an explicit jump to the start of that chapter.
    // Restoring a stale stored locator here (or falling back to the cover when
    // that old locator no longer matches the reflowed text) swallowed the
    // click; saved-place restoration belongs to openBook, not to navigating.
    requestedChapter = index;
    showChapter(index, { reveal: true });
  });
}

function refusal(message) {
  reader.refusal(message);
}

async function openBook(sha, opts = {}) {
  const row = library && library.get(sha);
  if (!row) return;
  if (el.readerView && !el.readerView.hidden) {
    savePositionNow();
    await history.endSession().catch(() => {});
  }
  const seq = ++openSeq;
  current = row;
  currentEpub = null;
  currentOpenError = null;
  const openAt = opts && opts.openAt && typeof opts.openAt === 'object' ? opts.openAt : null;
  returnView = opts && opts.from === 'notebook' ? 'notebook' : 'shelf';
  const chapterIndex = openAt && Number.isInteger(openAt.chapterIndex) ? openAt.chapterIndex : null;
  requestedChapter = chapterIndex;
  pendingOpenAt = openAt;
  lastLocator = null;
  showReader();
  el.readerTitle.textContent = org.effectiveTitle(row);
  renderContents(row);

  const promise = library.openForRead(sha);
  pendingOpen = promise;
  const res = await promise;
  if (seq !== openSeq) return;
  if (res.error) {
    currentOpenError = res.error;
    currentEpub = null;
    pendingOpen = null;
    pendingOpenAt = null;
    const title = org.effectiveTitle(row);
    if (res.error === 'hash-mismatch') {
      refusal(
        `The stored file for “${title}” no longer matches its fingerprint. It may be damaged or changed, so Gutter refused to open it.`
      );
    } else if (res.error === 'missing-file') {
      refusal(`The stored file for “${title}” is missing from local storage, so it cannot be opened.`);
    } else {
      refusal(`The stored file for “${title}” could not be read as an EPUB, so it cannot be opened.`);
    }
    return;
  }
  currentEpub = res.epub;
  pendingOpen = null;
  // Recency only advances once the book actually opened; a refused/broken file
  // must not change Recently read order or touch organisation data.
  org.noteRead(sha).catch(() => {});
  history
    .startSession({
      sha,
      title: org.effectiveTitle(row),
      author: org.effectiveAuthor(row),
      percent: org.progressPercent(row),
    })
    .catch(() => {});
  if (pendingOpenAt) {
    const at = pendingOpenAt;
    pendingOpenAt = null;
    let index = Number.isInteger(at.chapterIndex) ? at.chapterIndex : null;
    const loc = at.ambiguous ? null : at.locator && typeof at.locator === 'object' ? at.locator : null;
    if (index == null || index < 0 || index >= row.spine.length) {
      const hash = loc && loc.chapter_hash;
      const found = hash ? row.spine.findIndex((s) => s && s.sha256 === hash) : -1;
      index = found >= 0 ? found : 0;
    }
    requestedChapter = null;
    lastLocator = loc || null;
    await showChapter(index, { restore: loc, openAt: true, reveal: true });
    return;
  }
  if (requestedChapter === null) {
    const stored = row.position && row.position.locator;
    const index =
      stored && Number.isInteger(stored.spine_index) && stored.spine_index >= 0 && stored.spine_index < row.spine.length
        ? stored.spine_index
        : 0;
    const resume = Boolean(stored && index === stored.spine_index);
    lastLocator = stored || null;
    await showChapter(index, { restore: resume ? stored : null, reveal: resume });
  }
}

async function showChapter(index, options = {}) {
  const book = current;
  if (!book) return;
  currentChapterIndex = index;
  const token = ++chapterToken;
  const seq = openSeq;

  restoreDepth += 1;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  let released = false;
  const releaseRestore = () => {
    if (released) return;
    released = true;
    restoreDepth = Math.max(0, restoreDepth - 1);
  };

  try {
    const opening = pendingOpen;
    if (opening) {
      try {
        await opening;
      } catch {
        /* openBook paints the refusal */
      }
      if (token !== chapterToken || current !== book || seq !== openSeq) return;
      if (currentOpenError) return;
    }

    let chapter;
    try {
      chapter = await library.chapter(book, index, currentEpub);
    } catch {
      if (token !== chapterToken || current !== book || seq !== openSeq) return;
      refusal('That chapter could not be read from the stored book file.');
      return;
    }
    if (token !== chapterToken || current !== book || seq !== openSeq) return;
    const spine = Array.isArray(book.spine) ? book.spine : [];
    if (spine.length) history.noteProgress(Math.round(((index + 1) / spine.length) * 100));
    const hasNext = index + 1 < spine.length;
    const nextItem = hasNext ? spine[index + 1] : null;
    const nextLabel = nextItem ? humanChapterLabel(nextItem.label) || `Chapter ${index + 2}` : '';
    await reader.renderChapter(chapter, {
      index,
      reveal: options.reveal === true,
      landLast: options.landLast === true,
      hasPrev: index > 0,
      hasNext,
      nextLabel,
    });

    try {
      const wiring = typeof window !== 'undefined' ? window.__gutterSyncWiring : null;
      if (wiring && typeof wiring.flushBook === 'function') await wiring.flushBook(book.sha256);
    } catch {
      /* a mark that cannot be imported leaves the page readable */
    }
    try {
      const notes = typeof window !== 'undefined' ? window.__gutterNotes : null;
      if (notes && typeof notes.ready === 'function') await notes.ready();
      if (notes && typeof notes.paint === 'function') notes.paint();
    } catch {
      /* the note layer is best effort */
    }
    if (token !== chapterToken || current !== book || seq !== openSeq) return;

    let restoredOk = false;
    if (options.restore) {
      restoredOk = restoreStoredPosition(options.restore);
      if (!restoredOk && index !== 0 && !options.openAt) {
        if (token !== chapterToken || current !== book || seq !== openSeq) return;
        if (requestedChapter !== null && requestedChapter !== index) return;
        await showChapter(0, { reveal: options.reveal === true });
        return;
      }
      if (restoredOk) lastLocator = options.restore;
      else lastLocator = null;
    }
    if (!restoredOk) {
      await new Promise((resolve) => requestAnimationFrame(() => resolve()));
      if (options.reveal !== false) savePositionNow(true);
    } else if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    try {
      const notes = typeof window !== 'undefined' ? window.__gutterNotes : null;
      if (notes && typeof notes.paint === 'function') notes.paint();
    } catch {
      /* the note layer is best effort */
    }
  } finally {
    releaseRestore();
  }
}

async function flowToChapter(delta) {
  if (flowBusy) return false;
  if (!library || !current || !currentEpub) return false;
  const spine = Array.isArray(current.spine) ? current.spine : [];
  const target = currentChapterIndex + (delta < 0 ? -1 : 1);
  if (target < 0 || target >= spine.length) return false;
  flowBusy = true;
  try {
    await showChapter(target, { reveal: true, landLast: delta < 0, flow: true });
    return true;
  } catch {
    return false;
  } finally {
    flowBusy = false;
  }
}

// ------------------------------------------------------------------- events

function bindStaticHandlers() {
  for (const sheet of [el.manageLeaf, el.collectionsSheet, el.welcome]) {
    if (sheet) sheet.addEventListener('click', (event) => event.stopPropagation());
  }
  for (const toggle of document.querySelectorAll('[data-hint-toggle]')) {
    toggle.addEventListener('click', () => {
      const target = document.getElementById(toggle.getAttribute('aria-controls') || '');
      if (!target) return;
      const open = toggle.getAttribute('aria-expanded') === 'true';
      toggle.setAttribute('aria-expanded', open ? 'false' : 'true');
      target.hidden = open;
    });
  }
  for (const btn of document.querySelectorAll('.primary-nav [data-view]')) {
    btn.addEventListener('click', () => {
      const view = btn.dataset.view;
      if (view === 'shelf') showShelf();
      else if (view === 'notebook') showNotebook();
      else if (view === 'insights') showInsights();
      else if (view === 'settings') showSettings();
      else if (view === 'help') showHelp();
    });
  }
  if (el.notebookClose) el.notebookClose.addEventListener('click', showShelf);
  window.addEventListener('gutter:show-shelf', showShelf);
  window.addEventListener('gutter:show-notebook', showNotebook);
  window.addEventListener('gutter:show-insights', showInsights);
  window.addEventListener('gutter:show-settings', showSettings);
  window.addEventListener('gutter:show-help', (event) => {
    const detail = event && event.detail ? event.detail : {};
    showHelp(detail.target || '');
  });
  window.addEventListener('gutter:open-at', (event) => {
    const detail = event && event.detail ? event.detail : null;
    if (!detail || typeof detail.sha !== 'string' || !detail.sha) return;
    openBook(detail.sha, { from: 'notebook', openAt: detail });
  });
  window.addEventListener('gutter:open-details', (event) => {
    const detail = event && event.detail ? event.detail : null;
    if (!detail || typeof detail.sha !== 'string' || !detail.sha) return;
    if (!library || !library.get(detail.sha)) return;
    openManageLeaf(detail.sha, detail.trigger || null);
  });
  window.addEventListener('gutter:tags-changed', () => {
    if (!library) return;
    searchIndex.invalidateSearchIndex();
    shelfEmitPending = true;
    renderShelf();
    if (manageSha) renderManageLeafContent();
  });
  window.addEventListener('gutter:organisation-changed', () => {
    if (!library) return;
    searchIndex.invalidateSearchIndex();
    shelfEmitPending = true;
    renderShelf();
    if (manageSha) renderManageLeafContent();
  });
  let metadataRenderTimer = null;
  window.addEventListener('gutter:metadata-changed', () => {
    searchIndex.invalidateSearchIndex();
    if (metadataRenderTimer) clearTimeout(metadataRenderTimer);
    metadataRenderTimer = setTimeout(() => {
      metadataRenderTimer = null;
      if (!library) return;
      renderShelf();
      if (manageSha) renderManageLeafContent();
    }, 180);
  });
  window.addEventListener('gutter:library-ready', () => {
    if (!library) return;
    searchIndex.invalidateSearchIndex();
    metadata.queueExtraction(library.books);
  });

  if (el.input) el.input.addEventListener('change', onImport);
  if (el.addButton) el.addButton.addEventListener('click', openPicker);
  if (el.blankBook) el.blankBook.addEventListener('click', openPicker);
  if (el.shelfFilterAdd) el.shelfFilterAdd.addEventListener('click', openPicker);
  if (el.shelfRetry) el.shelfRetry.addEventListener('click', () => window.location.reload());
  if (el.back) el.back.addEventListener('click', showShelf);

  if (el.shelfFind) {
    el.shelfFind.addEventListener('input', async () => {
      shelfQuery = el.shelfFind.value || '';
      shelfPage = 1;
      if (el.shelfFindClear) el.shelfFindClear.hidden = !shelfQuery;
      await renderShelf();
    });
  }
  if (el.shelfFindClear) {
    el.shelfFindClear.addEventListener('click', async () => {
      shelfQuery = '';
      shelfPage = 1;
      if (el.shelfFind) {
        el.shelfFind.value = '';
        el.shelfFind.focus();
      }
      if (el.shelfFindClear) el.shelfFindClear.hidden = true;
      await renderShelf();
    });
  }
  if (el.shelfSort) {
    el.shelfSort.addEventListener('change', async () => {
      const value = el.shelfSort.value;
      shelfPage = 1;
      const result = await org.setPreferences({ sort: value });
      if (!result.ok) setStatus(result.message);
      await renderShelf();
    });
  }
  if (el.viewGrid) {
    el.viewGrid.addEventListener('click', async () => {
      const result = await org.setPreferences({ view: 'grid' });
      if (!result.ok) setStatus(result.message);
      await renderShelf();
    });
  }
  if (el.viewList) {
    el.viewList.addEventListener('click', async () => {
      const result = await org.setPreferences({ view: 'list' });
      if (!result.ok) setStatus(result.message);
      await renderShelf();
    });
  }
  if (el.shelfSelectToggle) {
    el.shelfSelectToggle.addEventListener('click', async () => {
      selectMode = !selectMode;
      if (!selectMode) selected.clear();
      bulkMessage = '';
      if (el.shelfBulkStatus) el.shelfBulkStatus.textContent = '';
      await renderShelf();
    });
  }
  if (el.collectionsOpen) {
    el.collectionsOpen.addEventListener('click', () => {
      collectionsAfterFocusSha = '';
      openCollections(el.collectionsOpen);
    });
  }
  if (el.shelfTagFilters) {
    el.shelfTagFilters.addEventListener('click', async (event) => {
      const chip = event.target && event.target.closest ? event.target.closest('button[data-filter-kind]') : null;
      if (!chip) return;
      const key = chip.dataset.filterKey;
      const kind = chip.dataset.filterKind;
      const value = chip.dataset.filterValue || '';
      shelfPage = 1;
      if (kind === 'all') {
        shelfFilters = { status: '', favourite: false, collection: '', tag: '' };
      } else if (kind === 'favourite') {
        shelfFilters.favourite = !shelfFilters.favourite;
      } else if (kind === 'status') {
        shelfFilters.status = shelfFilters.status === value ? '' : value;
      } else if (kind === 'collection') {
        shelfFilters.collection = shelfFilters.collection === value ? '' : value;
      } else if (kind === 'tag') {
        shelfFilters.tag = shelfFilters.tag === value ? '' : value;
      }
      await renderShelf();
      announceShelfResult();
      const target =
        (el.shelfTagFilters && el.shelfTagFilters.querySelector(`[data-filter-key="${CSS.escape(key)}"]`)) ||
        (el.shelfTagFilters && el.shelfTagFilters.querySelector('[data-filter-kind="all"]'));
      if (target) {
        try {
          target.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
    });
  }
  if (el.shelfFiltersMore) {
    el.shelfFiltersMore.addEventListener('click', async () => {
      filtersExpanded = !filtersExpanded;
      await renderShelf();
      if (el.shelfFiltersMore) el.shelfFiltersMore.focus();
    });
  }
  if (el.shelfClearFilter) {
    el.shelfClearFilter.addEventListener('click', async () => {
      shelfQuery = '';
      shelfPage = 1;
      shelfFilters = { status: '', favourite: false, collection: '', tag: '' };
      if (el.shelfFind) el.shelfFind.value = '';
      if (el.shelfFindClear) el.shelfFindClear.hidden = true;
      await renderShelf();
      announceShelfResult();
      if (el.shelfFind) {
        try {
          el.shelfFind.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
    });
  }

  // bulk actions
  if (el.bulkBar) {
    el.bulkBar.addEventListener('click', async (event) => {
      const statusBtn = event.target.closest ? event.target.closest('[data-bulk-status]') : null;
      if (statusBtn) {
        const targetStatus = statusBtn.dataset.bulkStatus;
        const shas = selectedShas();
        const finishCandidates = targetStatus === 'finished'
          ? shas
              .map((sha) => library && library.get(sha))
              .filter((b) => b && org.statusOf(b) !== 'finished')
          : [];
        const res = await org.setBulkStatus(shas, targetStatus);
        if (res && res.ok) {
          for (const b of finishCandidates) {
            await history.recordFinish({ sha: b.sha256, title: org.effectiveTitle(b), author: org.effectiveAuthor(b) }).catch(() => {});
          }
        }
        await applyBulkMessage(res);
        return;
      }
      if (event.target.closest && event.target.closest('#bulk-favourite')) {
        const res = await org.setBulkFavourite(selectedShas(), true);
        await applyBulkMessage(res);
        return;
      }
      if (event.target.closest && event.target.closest('#bulk-unfavourite')) {
        const res = await org.setBulkFavourite(selectedShas(), false);
        await applyBulkMessage(res);
        return;
      }
      if (event.target.closest && event.target.closest('#bulk-tag-add')) {
        const res = await org.setBulkTag(selectedShas(), el.bulkTagInput ? el.bulkTagInput.value : '');
        if (res.ok && el.bulkTagInput) el.bulkTagInput.value = '';
        await applyBulkMessage(res);
        return;
      }
      if (event.target.closest && event.target.closest('#bulk-collection-add')) {
        const res = await org.setBulkCollection(selectedShas(), el.bulkCollectionSelect ? el.bulkCollectionSelect.value : '');
        await applyBulkMessage(res);
        return;
      }
      if (event.target.closest && event.target.closest('#bulk-clear')) {
        selected.clear();
        bulkMessage = '';
        if (el.shelfBulkStatus) el.shelfBulkStatus.textContent = '';
        await renderShelf();
        return;
      }
      if (event.target.closest && event.target.closest('#bulk-done')) {
        selectMode = false;
        selected.clear();
        bulkMessage = '';
        if (el.shelfBulkStatus) el.shelfBulkStatus.textContent = '';
        await renderShelf();
        if (el.shelfSelectToggle) {
          try {
            el.shelfSelectToggle.focus({ preventScroll: true });
          } catch {
            /* ignore */
          }
        }
      }
    });
  }

  // manage leaf static controls
  if (el.manageLeafClose) el.manageLeafClose.addEventListener('click', () => closeManageLeaf(true));
  if (el.manageLeafOpen) {
    el.manageLeafOpen.addEventListener('click', () => {
      const sha = manageSha;
      if (!sha) return;
      closeManageLeaf(false);
      openBook(sha);
    });
  }
  if (el.manageStatusGroup) {
    el.manageStatusGroup.addEventListener('click', async (event) => {
      const btn = event.target.closest ? event.target.closest('button[data-status]') : null;
      if (!btn || !manageSha) return;
      await changeStatus(manageSha, btn.dataset.status);
    });
  }
  if (el.manageFavourite) {
    el.manageFavourite.addEventListener('click', async () => {
      if (!manageSha) return;
      await changeFavourite(manageSha, !org.isFavourite(manageSha));
    });
  }
  if (el.manageCollectionForm) {
    el.manageCollectionForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!manageSha) return;
      const res = await org.createCollection(el.manageCollectionInput ? el.manageCollectionInput.value : '', { sha: manageSha });
      if (!res.ok) {
        manageStatus = res.message;
        renderManageLeafContent();
        if (el.manageCollectionInput) el.manageCollectionInput.focus();
        return;
      }
      if (el.manageCollectionInput) el.manageCollectionInput.value = '';
      manageStatus = res.message;
      announce(manageStatus);
      await renderShelf();
      renderManageLeafContent();
      if (el.manageCollectionInput) el.manageCollectionInput.focus();
    });
  }
  if (el.manageCollectionsManage) {
    el.manageCollectionsManage.addEventListener('click', () => {
      const sha = manageSha;
      if (!sha) return;
      collectionsAfterFocusSha = sha;
      closeManageLeaf(false);
      openCollections(el.collectionsOpen);
    });
  }
  if (el.manageEditOpen) el.manageEditOpen.addEventListener('click', openEditMetadata);
  if (el.manageEditCancel) el.manageEditCancel.addEventListener('click', cancelEditMetadata);
  if (el.manageEditForm) {
    el.manageEditForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      await saveEditMetadata();
    });
  }
  if (el.manageReset) el.manageReset.addEventListener('click', resetMetadata);
  if (el.manageLeafCoverChange) el.manageLeafCoverChange.addEventListener('click', () => openCoverPicker(el.manageLeafCoverChange));
  if (el.manageLeafCoverReset) el.manageLeafCoverReset.addEventListener('click', resetCoverToFile);
  if (el.manageDescriptionMore) {
    el.manageDescriptionMore.addEventListener('click', () => {
      manageDescExpanded = !manageDescExpanded;
      if (manageSha) renderManageLeafContent();
      if (el.manageDescriptionMore) {
        try {
          el.manageDescriptionMore.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
    });
  }
  if (el.manageLeaf) {
    el.manageLeaf.addEventListener('click', (event) => {
      const resetBtn = event.target && event.target.closest ? event.target.closest('[data-record-reset]') : null;
      if (!resetBtn) return;
      resetMetadataField(resetBtn.dataset.recordReset);
    });
  }
  if (el.manageDescriptionInput) {
    el.manageDescriptionInput.addEventListener('input', () => {
      if (el.manageDescriptionCount) {
        el.manageDescriptionCount.textContent = `${el.manageDescriptionInput.value.length} / 4000 characters`;
      }
    });
  }
  const coverChoose = document.getElementById('cover-picker-choose');
  if (coverChoose) {
    coverChoose.addEventListener('click', () => {
      if (el.coverPickerFile) {
        el.coverPickerFile.value = '';
        el.coverPickerFile.click();
      }
    });
  }
  if (el.coverPickerFile) el.coverPickerFile.addEventListener('change', onCoverFileChosen);
  if (el.coverPickerApply) el.coverPickerApply.addEventListener('click', applyCoverPicker);
  if (el.coverPickerCancel) el.coverPickerCancel.addEventListener('click', () => closeCoverPicker(true));
  if (el.coverPickerClose) el.coverPickerClose.addEventListener('click', () => closeCoverPicker(true));
  if (el.manageTagForm) {
    el.manageTagForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!manageSha) return;
      await addTagToBook(manageSha, el.manageTagInput ? el.manageTagInput.value : '');
    });
  }
  if (el.manageLeafRefresh) el.manageLeafRefresh.addEventListener('click', refreshFromFile);
  if (el.manageLeafRemoveOpen) {
    el.manageLeafRemoveOpen.addEventListener('click', () => {
      manageConfirming = true;
      renderManageLeafContent();
      if (el.manageLeafCancel) {
        try {
          el.manageLeafCancel.focus();
        } catch {
          /* ignore */
        }
      }
    });
  }
  if (el.manageLeafCancel) {
    el.manageLeafCancel.addEventListener('click', () => {
      manageConfirming = false;
      renderManageLeafContent();
      if (el.manageLeafRemoveOpen) el.manageLeafRemoveOpen.focus();
    });
  }
  if (el.manageLeafRemoveConfirm) el.manageLeafRemoveConfirm.addEventListener('click', confirmRemoveFromDevice);

  // collections dialog static controls
  if (el.collectionsClose) el.collectionsClose.addEventListener('click', () => closeCollections(true));
  if (el.collectionsForm) {
    el.collectionsForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const res = await org.createCollection(el.collectionsNewInput ? el.collectionsNewInput.value : '');
      if (!res.ok) {
        collectionsMessage = res.message;
        collectionsStatusKind = 'error';
        renderCollections();
        if (el.collectionsNewInput) el.collectionsNewInput.focus();
        return;
      }
      if (el.collectionsNewInput) el.collectionsNewInput.value = '';
      collectionsMessage = res.message;
      collectionsStatusKind = 'ok';
      announce(collectionsMessage);
      renderCollections();
      await renderShelf();
      focusCollectionsNew();
    });
  }

  // welcome
  if (el.welcomeSkip) el.welcomeSkip.addEventListener('click', () => closeWelcome(true));
  if (el.welcomeStart) el.welcomeStart.addEventListener('click', () => closeWelcome(true));
  if (el.showWelcome) {
    el.showWelcome.addEventListener('click', () => {
      showWelcome();
    });
  }

  // settings shortcuts to help
  document.addEventListener('click', (event) => {
    const goto = event.target && event.target.closest ? event.target.closest('[data-goto-help]') : null;
    if (goto) {
      showHelp(goto.dataset.helpTarget || '');
      return;
    }
    const target = event.target;
    if (!target) return;
    // A click that originated inside the cover picker (Cancel, Close, Choose,
    // Apply, backdrop) must never bubble on to close the Book details sheet,
    // even when its own handler has already hidden the picker synchronously.
    if (target.closest('#cover-picker')) return;
    if (el.coverPicker && !el.coverPicker.hidden) {
      return;
    }
    if (manageSha && el.manageLeaf && !el.manageLeaf.hidden) {
      if (target.closest('.book-manage-leaf')) return;
      if (target.closest('[data-details-sha]')) return;
      closeManageLeaf(true);
      return;
    }
    if (collectionsOpen()) {
      if (target.closest('.collections-sheet')) return;
      if (target.closest('#collections-open')) return;
      closeCollections(true);
    }
  });

  document.addEventListener(
    'keydown',
    (event) => {
      if (event.defaultPrevented) return;
      // Quick find owns every key while it is open (Escape/Tab/arrows).
      const quickfindDialog = document.getElementById('quickfind-dialog');
      if (quickfindDialog && !quickfindDialog.hidden) return;
      if (el.coverPicker && !el.coverPicker.hidden) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          closeCoverPicker(true);
          return;
        }
        if (event.key === 'Tab') {
          A11Y.trapTab(event, el.coverPicker);
          return;
        }
        return;
      }
      if (welcomeOpen()) {
        if (event.key === 'Escape') {
          event.preventDefault();
          closeWelcome(true);
          return;
        }
        if (event.key === 'Tab') {
          A11Y.trapTab(event, el.welcome);
          return;
        }
        return;
      }
      if (collectionsOpen()) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          closeCollections(true);
          return;
        }
        if (event.key === 'Tab') {
          A11Y.trapTab(event, el.collectionsSheet);
          return;
        }
        return;
      }
      if (manageSha && el.manageLeaf && !el.manageLeaf.hidden) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          // Escape cancels the remove confirmation (or the sheet itself) with
          // zero writes and returns focus to the shelf/details trigger.
          manageConfirming = false;
          closeManageLeaf(true);
          return;
        }
        if (event.key === 'Tab') {
          A11Y.trapTab(event, el.manageLeaf);
          return;
        }
        return;
      }
      if (event.key === 'Escape' && selectMode && currentView === 'shelf' && el.shelfView && !el.shelfView.hidden) {
        const syncSheet = document.getElementById('shelf-sync-sheet');
        const syncSheetOpen = syncSheet && !syncSheet.hidden;
        if (!syncSheetOpen) {
          event.preventDefault();
          event.stopPropagation();
          cancelSelectMode();
          return;
        }
      }
      const target = event.target;
      const tag = target && target.tagName ? target.tagName.toLowerCase() : '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || (target && target.isContentEditable)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === '?' && (el.readerView.hidden || !el.readerView)) {
        event.preventDefault();
        showHelp();
      }
    },
    true
  );

  document.addEventListener('keyup', schedulePositionSave);
  if (el.readerView) {
    el.readerView.addEventListener('scroll', schedulePositionSave, true);
    el.readerView.addEventListener('pointerup', schedulePositionSave, true);
    el.readerView.addEventListener('click', onReaderClick, true);
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) savePositionNow();
  });
  window.addEventListener('pagehide', savePositionNow);
}

function watchChapterLinks() {
  if (!el.chapter) return;
  el.chapter.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a');
    if (a) e.preventDefault();
  });
}

async function boot() {
  renderHelp();
  bindStaticHandlers();
  watchChapterLinks();
  renderLibraryJsonPlaceholder();
  quickfind.initQuickFind({
    openBook: (sha) => openBook(sha),
    openDetails: (sha, trigger) => {
      if (library && library.get(sha)) openManageLeaf(sha, trigger || document.getElementById('quickfind-open'));
    },
    applyCollectionFilter: async (id) => {
      shelfQuery = '';
      shelfFilters = { status: '', favourite: false, collection: id, tag: '' };
      shelfPage = 1;
      if (el.shelfFind) el.shelfFind.value = '';
      showNamedView('shelf');
      await renderShelf();
      announceShelfResult();
      const chip = el.shelfTagFilters ? el.shelfTagFilters.querySelector(`[data-filter-kind="collection"][data-filter-value="${CSS.escape(id)}"]`) : null;
      const target = chip || el.shelfFind || el.shelfView;
      if (target && typeof target.focus === 'function') {
        try {
          target.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
    },
    setShelfSearch: async (queryText) => {
      shelfQuery = queryText || '';
      shelfFilters = { status: '', favourite: false, collection: '', tag: '' };
      shelfPage = 1;
      showNamedView('shelf');
      if (el.shelfFind) el.shelfFind.value = shelfQuery;
      await renderShelf();
      announceShelfResult();
      const target = (el.shelfList && el.shelfList.querySelector('.book')) || el.shelfFind || el.shelfView;
      if (target && typeof target.focus === 'function') {
        try {
          target.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
    },
    showView: (view) => {
      if (view === 'shelf') {
        showShelf();
        focusMainHeading('shelf');
      } else if (view === 'notebook') {
        showNotebook();
        focusMainHeading('notebook');
      } else if (view === 'insights') {
        showInsights();
        focusMainHeading('insights');
      } else if (view === 'settings') {
        showSettings();
        focusMainHeading('settings');
      } else if (view === 'help') {
        showHelp('');
        focusMainHeading('help');
      }
    },
    showShelf,
    showNotebook,
    showInsights,
    showSettings,
    showHelp: (target) => {
      showHelp(target || '');
      if (!target) focusMainHeading('help');
    },
    openImportPicker: () => {
      showShelf();
      focusMainHeading('shelf');
      openPicker();
    },
    openBackup: () => {
      showSettings();
      const btn = document.getElementById('export-library');
      if (btn) btn.click();
    },
    verifyLibrary: () => {
      showSettings();
      const btn = document.getElementById('verify-button');
      if (btn) {
        try {
          btn.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
        setTimeout(() => btn.click(), 0);
      }
    },
    toggleView: async () => {
      showShelf();
      const current = org.organisationState().preferences.view;
      const btn = current === 'grid' ? document.getElementById('view-list') : document.getElementById('view-grid');
      if (btn) {
        btn.click();
        try {
          btn.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
    },
    focusDailyGoal: async () => {
      showInsights();
      await insights.refreshInsights().catch(() => {});
      insights.focusGoal();
    },
    showWelcome: () => showWelcome(),
    openHelp: (section) => {
      showHelp(section || '');
      if (!section) focusMainHeading('help');
    },
  });
  insights.initInsights({
    onOpenBook: (sha) => openBook(sha),
    onOpenDetails: (sha, trigger) => {
      if (library && library.get(sha)) openManageLeaf(sha, trigger || document.getElementById('insights'));
    },
    onGoLibrary: () => showShelf(),
  });
  history.initHistoryTracking();
  const ok = await bootLibrary();
  let afterView = '';
  try {
    afterView = sessionStorage.getItem('gutter.afterReloadView') || '';
    if (afterView) sessionStorage.removeItem('gutter.afterReloadView');
  } catch {
    afterView = '';
  }
  if (ok && afterView === 'settings') {
    showSettings();
  } else if (ok && !welcomeSeen()) {
    showWelcome();
  }
  if (ok && el.shelfRetry) {
    /* focus stays on the page; the shelf is the landing surface */
  }
  if (ok && el.helpView && !el.helpView.hidden) focusMainHeading('help');
}

function renderLibraryJsonPlaceholder() {
  const node = document.querySelector('[data-library-json]');
  if (node && !node.textContent) node.textContent = JSON.stringify({ books: [] });
}

window.__gutterShelf = renderShelf;
boot();
