// Quick find: a visible quiet overlay finder (button + Ctrl/⌘K) for books,
// marks & notes, collections, destinations and real actions.  It is a global
// shell surface, disabled on the reading page and never capturing typing in a
// field.  All results are derived from the shared search index and existing
// controls; nothing here duplicates library state.

import { readText, readBytes, listAll } from '../../packages/store/opfs-store.js';
import { readLiveNotes } from '../../packages/marginalia/store.js';
import * as org from '../library/organisation.js';
import * as ui from '../library/ui-state.js';
import * as search from './search-index.js';

const $ = (id) => document.getElementById(id);

let hooks = null;
let bound = false;
let open = false;
let returnFocus = null;
let query = '';
let flat = [];
let selected = 0;
let composing = false;
let marksLoading = false;
let marksError = false;
let marks = [];
let marksToken = 0;
let resultsToken = 0;
let statusTimer = null;
let coverUrls = [];
let marksLoadedOnce = false;

const VIEWS = [
  { id: 'shelf', label: 'Library', detail: 'All books and shelf', keywords: 'shelf books library' },
  { id: 'notebook', label: 'Notebook', detail: 'Marks and notes by book', keywords: 'marks notes notebook index' },
  { id: 'insights', label: 'Insights', detail: 'Reading time and goal', keywords: 'reading stats history calendar goal insights' },
  { id: 'settings', label: 'Settings', detail: 'Library data and sync', keywords: 'settings sync preferences backup' },
  { id: 'help', label: 'Help', detail: 'Guide and shortcuts', keywords: 'help guide shortcuts documentation' },
];

const ACTIONS = [
  { id: 'import', label: 'Import a book', keywords: 'add book epub import file' },
  { id: 'backup', label: 'Back up or export library', keywords: 'export backup save download json restore' },
  { id: 'verify', label: 'Verify library', keywords: 'check verify integrity files' },
  { id: 'toggle-view', label: 'Toggle grid or list view', keywords: 'grid list view shelf layout' },
  { id: 'goal', label: 'Change daily goal', keywords: 'goal daily minutes target insights' },
  { id: 'welcome', label: 'Show welcome again', keywords: 'welcome onboarding intro steps' },
  { id: 'help', label: 'Open Help', keywords: 'help guide shortcuts' },
];

function fold(value) {
  return search.fold(value);
}

function make(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function lockBackground() {
  const a11y = window.__gutterA11y;
  if (!a11y) return;
  const main = $('main');
  const header = $('site-header');
  const skip = document.querySelector('.skip');
  a11y.lockBackground('quickfind', [main, header, skip].filter(Boolean));
}

function unlockBackground() {
  const a11y = window.__gutterA11y;
  if (a11y) a11y.unlockBackground('quickfind');
}

function revokeCovers() {
  for (const url of coverUrls) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
  }
  coverUrls = [];
}

function otherDialogOpen() {
  const candidates = ['manage-leaf', 'collections-sheet', 'welcome', 'backup-dialog', 'restore-dialog', 'cover-picker'];
  for (const id of candidates) {
    const node = $(id);
    if (node && !node.hidden) return true;
  }
  const sync = $('shelf-sync-sheet');
  if (sync && !sync.hidden) return true;
  return false;
}

// ----------------------------------------------------------- marks indexing

function isInternalLabel(raw) {
  return org.isInternalLabel(raw) || /^chapter[\s_-]*\d+\.(x?html?|xml)$/i.test(String(raw || '').trim());
}

function chapterLabel(row, index) {
  const spine = Array.isArray(row && row.spine) ? row.spine : [];
  const entry = spine[index];
  const label = org.normaliseSpace(entry && entry.label);
  if (label && !isInternalLabel(label)) return label;
  return `Chapter ${Number(index) + 1}`;
}

function spineIndexFor(row, ann) {
  const spine = Array.isArray(row && row.spine) ? row.spine : [];
  if (Number.isInteger(ann && ann.spine_index) && ann.spine_index >= 0 && ann.spine_index < spine.length) {
    return ann.spine_index;
  }
  if (ann && typeof ann.chapter_hash === 'string' && ann.chapter_hash) {
    const found = spine.findIndex((s) => s && s.sha256 === ann.chapter_hash);
    if (found >= 0) return found;
  }
  if (ann && typeof ann.href === 'string' && ann.href) {
    const found = spine.findIndex((s) => s && s.href === ann.href);
    if (found >= 0) return found;
  }
  if (ann && ann.origin && Number.isInteger(ann.origin.spine_index)) {
    const idx = ann.origin.spine_index;
    if (idx >= 0 && idx < spine.length) return idx;
  }
  return 0;
}

function fieldOf(ann, key) {
  if (ann && ann[key] !== undefined && ann[key] !== null) return ann[key];
  if (ann && ann.locator && typeof ann.locator === 'object' && ann.locator[key] !== undefined) return ann.locator[key];
  return undefined;
}

function isAmbiguous(ann) {
  if (!ann || typeof ann !== 'object') return false;
  return ann.carry_status === 'needs_review' || ann.carry_status === 'unresolved' || ann.status === 'needs_review' || ann.status === 'unresolved';
}

async function liveNotesMap() {
  const map = new Map();
  try {
    const api = window.__gutterNotes;
    if (api && typeof api.exportNotes === 'function') {
      for (const n of (await api.exportNotes()) || []) {
        if (n && n.annotation_id && !String(n.id || '').startsWith('conflict:')) map.set(n.annotation_id, String(n.text || ''));
      }
    }
  } catch {
    /* fall through */
  }
  try {
    const raw = await readLiveNotes();
    for (const n of raw || []) {
      if (!map.has(n.annotation_id)) map.set(n.annotation_id, String(n.text || ''));
    }
  } catch {
    /* an unreadable note document is simply empty here */
  }
  return map;
}

async function loadMarksIndex() {
  const token = ++marksToken;
  marksLoading = true;
  marksError = false;
  renderResults();
  try {
    const lib = globalThis.__gutterLibrary;
    const rows = lib && Array.isArray(lib.books) ? lib.books : [];
    const bySha = new Map(rows.map((r) => [r.sha256, r]));
    const notes = await liveNotesMap();
    const docs = new Map();
    try {
      const files = await listAll();
      for (const file of files) {
        if (!file.path.startsWith('annotations/') || !file.name.endsWith('.json')) continue;
        const sha = file.name.slice(0, -5);
        if (!bySha.has(sha)) continue;
        const raw = await readText('annotations', file.name).catch(() => null);
        if (!raw) continue;
        try {
          const doc = JSON.parse(raw);
          if (doc && Array.isArray(doc.annotations)) docs.set(sha, doc.annotations);
        } catch {
          /* an unreadable annotation document is skipped */
        }
      }
    } catch {
      /* no annotations directory yet */
    }
    const entries = [];
    for (const row of rows) {
      if (!row || !row.sha256) continue;
      const byId = new Map();
      for (const ann of Array.isArray(row.annotations) ? row.annotations : []) {
        if (ann && ann.id) byId.set(ann.id, ann);
      }
      for (const ann of docs.get(row.sha256) || []) {
        if (ann && ann.id) byId.set(ann.id, ann);
      }
      for (const ann of byId.values()) {
        const spineIndex = spineIndexFor(row, ann);
        const spine = Array.isArray(row.spine) ? row.spine : [];
        const chapter = chapterLabel(row, spineIndex);
        const quote = org.normaliseSpace(ann.quote);
        const note = org.normaliseSpace(notes.get(ann.id));
        const chapterHash = (typeof ann.chapter_hash === 'string' && ann.chapter_hash) || (spine[spineIndex] && spine[spineIndex].sha256) || '';
        const charStart = fieldOf(ann, 'char_start');
        const charEnd = fieldOf(ann, 'char_end');
        const prefix = fieldOf(ann, 'prefix');
        const suffix = fieldOf(ann, 'suffix');
        entries.push({
          key: `${row.sha256}:${ann.id}`,
          id: ann.id,
          sha: row.sha256,
          title: org.effectiveTitle(row),
          author: org.effectiveAuthor(row),
          chapter,
          spineIndex,
          quote,
          note,
          ambiguous: isAmbiguous(ann),
          locator: {
            spine_index: spineIndex,
            chapter_hash: chapterHash,
            char_start: Number.isFinite(charStart) ? charStart : null,
            char_end: Number.isFinite(charEnd) ? charEnd : null,
            quote: typeof ann.quote === 'string' ? ann.quote : quote,
            prefix: typeof prefix === 'string' ? prefix : '',
            suffix: typeof suffix === 'string' ? suffix : '',
          },
          hay: fold([quote, note, org.effectiveTitle(row), org.effectiveAuthor(row), chapter].join(' ')),
        });
      }
    }
    if (token !== marksToken) return;
    marks = entries;
    marksLoadedOnce = true;
    marksLoading = false;
    marksError = false;
  } catch {
    if (token !== marksToken) return;
    marks = [];
    marksLoading = false;
    marksError = true;
  }
  if (open) renderResults();
}

// ------------------------------------------------------------- result model

function optionFor(kind, data, labelText, detailText, extra) {
  return { kind, data, labelText, detailText, ...extra };
}

function buildGroups() {
  const groups = [];
  const makeGroup = (title, items, total = items.length, shown = items.length) => ({ title, items, total, shown });
  const q = fold(query);
  const tokens = search.queryTokens(q);
  const lib = globalThis.__gutterLibrary;
  if (!lib || !Array.isArray(lib.books)) {
    return { groups: [], preparing: true, error: false, total: 0 };
  }
  let idxError = false;
  try {
    search.ensureSearchIndex();
  } catch {
    idxError = true;
  }
  if (idxError) {
    return { groups: [], preparing: false, error: true, total: 0 };
  }

  if (!q) {
    // Recent items + Go to.
    const recent = ui.uiState().recent || [];
    const recentOptions = [];
    for (const item of recent) {
      if (recentOptions.length >= 5) break;
      if (item.kind === 'book') {
        const row = lib.get(item.id);
        if (!row) continue;
        const recentTitle = org.effectiveTitle(row);
        recentOptions.push(
          optionFor('book', { sha: row.sha256, title: recentTitle }, recentTitle, org.effectiveAuthor(row), { recentLabel: 'Book' })
        );
      } else if (item.kind === 'view') {
        const view = VIEWS.find((v) => v.id === item.id);
        if (view) recentOptions.push(optionFor('view', { view: view.id }, view.label, view.detail, { recentLabel: 'Go to' }));
      } else if (item.kind === 'collection') {
        const cols = org.allCollections();
        const col = cols.find((c) => c.id === item.id);
        if (col) {
          recentOptions.push(
            optionFor('collection', { id: col.id, name: col.name }, col.name, `${org.collectionCount(col.id)} ${org.collectionCount(col.id) === 1 ? 'book' : 'books'}`, { recentLabel: 'Collection' })
          );
        }
      } else if (item.kind === 'action') {
        const action = ACTIONS.find((a) => a.id === item.id);
        if (action) recentOptions.push(optionFor('action', { id: action.id }, action.label, 'Action', { recentLabel: 'Action' }));
      }
    }
    if (recentOptions.length) groups.push(makeGroup('Recent', recentOptions));
    groups.push(
      makeGroup(
        'Go to',
        VIEWS.map((v) => optionFor('view', { view: v.id }, v.label, v.detail)),
        VIEWS.length,
        VIEWS.length
      )
    );
    return { groups, preparing: false, error: false, total: groups.reduce((s, g) => s + g.total, 0) };
  }

  const bookEntries = search.searchBooks(q);
  const bookItems = [];
  for (const entry of bookEntries.slice(0, 6)) {
    const row = entry.book;
    bookItems.push(
      optionFor('book', { sha: row.sha256, title: entry.title }, entry.title, entry.author, {
        meta: [org.progressFor(row), org.statusLabel(org.statusOf(row)), org.isFavourite(row) ? 'Favourite' : '']
          .filter((x) => x && x !== 'Not started')
          .join(' · '),
        coverBook: row,
      })
    );
  }
  if (bookEntries.length > 6) {
    bookItems.push(
      optionFor(
        'show-all-books',
        { query: query.trim(), count: bookEntries.length },
        `Show all ${bookEntries.length} books`,
        `Set the shelf search to “${query.trim()}”`,
        { isMore: true }
      )
    );
  }
  const bookShown = Math.min(bookEntries.length, 6);
  if (bookItems.length) groups.push(makeGroup('Books', bookItems, bookEntries.length, bookShown));

  // Marks & notes
  const markItems = [];
  let markMatches = 0;
  for (const mark of marks) {
    if (tokens.every((t) => mark.hay.includes(t))) {
      markMatches += 1;
      if (markItems.length < 5) {
        const snippet = mark.quote || mark.note || 'Marked passage';
        markItems.push(
          optionFor(
            'mark',
            { mark },
            snippet.slice(0, 90),
            `${mark.title} · ${mark.chapter}${mark.note ? ` · ${mark.note.slice(0, 60)}` : ''}`
          )
        );
      }
    }
  }
  if (markItems.length) groups.push(makeGroup('Marks & notes', markItems, markMatches, markItems.length));

  // Collections use the same forgiving field-prefix handling as books
  // (`collection evening` strips the leading field word when matching names).
  const collectionTokens =
    tokens.length > 1 && (tokens[0] === 'collection' || tokens[0] === 'collections')
      ? tokens.slice(1)
      : tokens;
  const colItems = [];
  let colMatches = 0;
  for (const col of org.allCollections()) {
    const hay = fold(col.name);
    if (collectionTokens.every((t) => hay.includes(t))) {
      colMatches += 1;
      if (colItems.length < 5) {
        const count = org.collectionCount(col.id);
        colItems.push(optionFor('collection', { id: col.id, name: col.name }, col.name, `${count} ${count === 1 ? 'book' : 'books'}`));
      }
    }
  }
  if (colItems.length) groups.push(makeGroup('Collections', colItems, colMatches, colItems.length));

  // Go to
  const viewMatches = [];
  for (const v of VIEWS) {
    const hay = fold(`${v.label} ${v.keywords}`);
    if (tokens.every((t) => hay.includes(t))) viewMatches.push(optionFor('view', { view: v.id }, v.label, v.detail));
  }
  const viewItems = viewMatches.slice(0, 5);
  if (viewItems.length) groups.push(makeGroup('Go to', viewItems, viewMatches.length, viewItems.length));

  // Actions
  const actionMatches = [];
  for (const a of ACTIONS) {
    const hay = fold(`${a.label} ${a.keywords}`);
    if (tokens.every((t) => hay.includes(t))) actionMatches.push(optionFor('action', { id: a.id }, a.label, 'Action'));
  }
  const actionItems = actionMatches.slice(0, 8);
  if (actionItems.length) groups.push(makeGroup('Actions', actionItems, actionMatches.length, actionItems.length));

  const total = groups.reduce((s, g) => s + g.total, 0);
  if (!total) {
    const noResultItems = [
      optionFor('show-all-books', { query: query.trim(), count: 0 }, `Search the shelf for “${query.trim()}”`, 'Show any matching books on the Library shelf'),
      optionFor('clear-query', {}, 'Clear Quick find', 'Type a different title, author, tag or action'),
    ];
    groups.push(makeGroup('No results', noResultItems, 0, 0));
  }
  return { groups, preparing: false, error: false, total };
}

function selectedOption() {
  return flat[selected] || null;
}

function bookTitleForData(data) {
  if (!data || !data.sha) return '';
  if (data.title) return data.title;
  const lib = globalThis.__gutterLibrary;
  const row = lib && typeof lib.get === 'function' ? lib.get(data.sha) : null;
  if (row) return org.effectiveTitle(row);
  return data.fallbackTitle || '';
}

function updateDetailsButton() {
  const btn = $('quickfind-details');
  if (!btn) return;
  const opt = selectedOption();
  if (opt && opt.kind === 'book' && opt.data && opt.data.sha) {
    const title = bookTitleForData(opt.data);
    btn.hidden = false;
    btn.disabled = false;
    btn.textContent = title ? `Details for “${title}”` : 'Details for selected book';
  } else {
    btn.hidden = true;
    btn.disabled = true;
  }
}

function setSelected(nextIndex, { scroll = true } = {}) {
  if (!flat.length) {
    selected = 0;
    const input = $('quickfind-input');
    if (input) input.removeAttribute('aria-activedescendant');
    updateDetailsButton();
    return;
  }
  selected = Math.max(0, Math.min(flat.length - 1, nextIndex));
  flat.forEach((item, i) => {
    const isSel = i === selected;
    item.el.setAttribute('aria-selected', isSel ? 'true' : 'false');
    item.el.classList.toggle('is-selected', isSel);
  });
  const opt = flat[selected];
  const input = $('quickfind-input');
  if (input && opt) input.setAttribute('aria-activedescendant', opt.el.id);
  if (scroll && opt && opt.el.scrollIntoView) {
    try {
      opt.el.scrollIntoView({ block: 'nearest' });
    } catch {
      /* ignore */
    }
  }
  updateDetailsButton();
}

function announceCountSoon(text) {
  if (statusTimer) clearTimeout(statusTimer);
  statusTimer = setTimeout(() => {
    statusTimer = null;
    const status = $('quickfind-status');
    if (status && open) {
      const next = String(text == null ? '' : text);
      if (status.textContent !== next) status.textContent = next;
    }
  }, 240);
}

function appendCoverThumb(host, row, token) {
  const title = org.effectiveTitle(row);
  const author = org.effectiveAuthor(row);
  const plate = make('span', 'cover qf-cover');
  plate.append(make('span', 'cover-title', title));
  host.append(plate);
  const cover = org.effectiveCover(row);
  if (!cover || cover.kind === 'plate' || !cover.sha256) return;
  readBytes(cover.dir, cover.sha256)
    .then((bytes) => {
      if (token !== resultsToken || !host.isConnected || !bytes || !bytes.byteLength) return;
      const url = URL.createObjectURL(new Blob([bytes], { type: cover.media_type || 'image/jpeg' }));
      coverUrls.push(url);
      const img = document.createElement('img');
      img.alt = '';
      img.src = url;
      img.width = 32;
      img.height = 48;
      const wrap = make('span', 'cover has-image qf-cover');
      wrap.append(img);
      if (host.isConnected) host.replaceChildren(wrap);
    })
    .catch(() => {});
  void author;
}

function renderResults() {
  if (!open) return;
  const token = ++resultsToken;
  revokeCovers();
  const listbox = $('quickfind-listbox');
  const input = $('quickfind-input');
  if (!listbox) return;
  listbox.textContent = '';
  flat = [];
  selected = 0;
  if (input) input.removeAttribute('aria-activedescendant');

  const model = buildGroups();
  if (model.preparing) {
    listbox.append(make('p', 'qf-note', 'Preparing your library…'));
    announceCountSoon('Preparing your library…');
    updateDetailsButton();
    return;
  }
  if (model.error) {
    listbox.append(make('p', 'qf-note', 'The library could not be indexed for Quick find right now; the shelf still works.'));
    announceCountSoon('The library could not be indexed.');
    updateDetailsButton();
    return;
  }

  let optionIndex = 0;
  for (const group of model.groups) {
    const groupWrap = document.createElement('div');
    groupWrap.className = 'qf-group';
    groupWrap.setAttribute('role', 'group');
    const labelId = `qf-group-${optionIndex}`;
    const label = make('p', 'qf-group-label', group.title);
    label.id = labelId;
    groupWrap.setAttribute('aria-labelledby', labelId);
    label.setAttribute('role', 'presentation');
    groupWrap.append(label);
    for (const item of group.items) {
      const id = `qf-opt-${optionIndex}`;
      const option = make('div', 'qf-option');
      option.id = id;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', 'false');
      if (item.kind === 'book' && item.data && item.data.sha) {
        const row = item.coverBook || (globalThis.__gutterLibrary && globalThis.__gutterLibrary.get(item.data.sha));
        const coverWrap = make('span', 'qf-option-cover');
        coverWrap.setAttribute('aria-hidden', 'true');
        if (row) appendCoverThumb(coverWrap, row, token);
        const text = make('span', 'qf-option-text');
        const title = make('span', 'qf-option-title');
        search.appendHighlighted(title, item.labelText, query);
        const detail = make('span', 'qf-option-detail');
        if (item.meta) search.appendHighlighted(detail, item.meta && item.detailText ? `${item.detailText} · ${item.meta}` : item.detailText, query);
        else search.appendHighlighted(detail, item.detailText, query);
        text.append(title, detail);
        option.append(coverWrap, text);
      } else {
        const text = make('span', 'qf-option-text');
        const title = make('span', 'qf-option-title');
        search.appendHighlighted(title, item.labelText, query);
        const detail = make('span', 'qf-option-detail');
        search.appendHighlighted(detail, item.detailText, query);
        text.append(title, detail);
        option.append(text);
      }
      if (item.recentLabel) option.append(make('span', 'qf-option-kind', item.recentLabel));
      option.addEventListener('mouseenter', () => {
        const pos = flat.findIndex((f) => f.el === option);
        if (pos >= 0) setSelected(pos, { scroll: false });
      });
      option.addEventListener('mousedown', (event) => event.preventDefault());
      option.addEventListener('click', () => {
        const pos = flat.findIndex((f) => f.el === option);
        if (pos >= 0) {
          selected = pos;
          activateSelected();
        }
      });
      flat.push({ el: option, ...item });
      groupWrap.append(option);
      optionIndex += 1;
    }
    listbox.append(groupWrap);
  }

  // Quiet index-preparing / error rows for marks (never block books/actions).
  if (query.trim() && marksLoading && !marksLoadedOnce) {
    listbox.append(make('p', 'qf-note', 'Preparing marks and notes…'));
  } else if (query.trim() && marksLoading) {
    listbox.append(make('p', 'qf-note', 'Refreshing marks and notes…'));
  } else if (query.trim() && marksError) {
    listbox.append(make('p', 'qf-note', 'Marks and notes could not be indexed; books, collections and actions still work.'));
  }

  if (flat.length) setSelected(0, { scroll: false });
  else updateDetailsButton();

  const groupWords = {
    books: ['book', 'books'],
    'marks & notes': ['mark or note', 'marks & notes'],
    collections: ['collection', 'collections'],
    actions: ['action', 'actions'],
    'go to': ['destination', 'destinations'],
    recent: ['recent item', 'recent items'],
  };
  const counts = [];
  for (const g of model.groups) {
    if (g.title === 'No results') continue;
    const total = Number.isFinite(g.total) ? g.total : g.items.length;
    const shown = Number.isFinite(g.shown) ? g.shown : g.items.length;
    if (!total || !g.items.length) continue;
    const key = g.title.toLowerCase();
    const words = groupWords[key] || [key.replace(/s$/, ''), key];
    const label = total === 1 ? words[0] : words[1];
    if (shown < total) counts.push(`Showing ${shown} of ${total} ${label}`);
    else counts.push(`${total} ${label}`);
  }
  const statusText = query.trim()
    ? counts.length
      ? `${counts.join(' · ')} for “${query.trim()}”`
      : `No results for “${query.trim()}”`
    : 'Recent items and destinations';
  const settledStatus = query.trim() && marksLoading && !marksLoadedOnce ? `${statusText}. Preparing marks and notes…` : statusText;
  announceCountSoon(settledStatus);
}

// --------------------------------------------------------------- activating

function closeQuickFind(returnIt = true) {
  if (!open) return;
  open = false;
  marksToken += 1;
  resultsToken += 1;
  if (statusTimer) {
    clearTimeout(statusTimer);
    statusTimer = null;
  }
  revokeCovers();
  const dialog = $('quickfind-dialog');
  if (dialog) dialog.hidden = true;
  const statusEl = $('quickfind-status');
  if (statusEl) statusEl.textContent = '';
  const inputEl = $('quickfind-input');
  if (inputEl) inputEl.setAttribute('aria-expanded', 'false');
  unlockBackground();
  const input = $('quickfind-input');
  if (input) {
    input.value = '';
    input.removeAttribute('aria-activedescendant');
  }
  flat = [];
  selected = 0;
  if (!returnIt) return;
  let target = returnFocus && document.contains(returnFocus) && returnFocus.checkVisibility && returnFocus.checkVisibility() ? returnFocus : null;
  if (!target) target = $('quickfind-open');
  returnFocus = null;
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function activateOption(item) {
  if (!item) return;
  const kind = item.kind;
  if (kind === 'book') {
    const sha = item.data.sha;
    ui.rememberRecent({ kind: 'book', id: sha, label: item.labelText });
    closeQuickFind(false);
    if (hooks && hooks.openBook) hooks.openBook(sha);
    return;
  }
  if (kind === 'mark') {
    const mark = item.data.mark;
    ui.rememberRecent({ kind: 'mark', id: mark.key, label: mark.quote.slice(0, 60) });
    closeQuickFind(false);
    try {
      window.dispatchEvent(
        new CustomEvent('gutter:open-at', {
          detail: {
            sha: mark.sha,
            chapterIndex: mark.spineIndex,
            ambiguous: mark.ambiguous,
            locator: mark.ambiguous ? null : mark.locator,
          },
        })
      );
    } catch {
      /* the shell is present in the built page */
    }
    return;
  }
  if (kind === 'collection') {
    const col = item.data;
    ui.rememberRecent({ kind: 'collection', id: col.id, label: col.name });
    closeQuickFind(false);
    if (hooks && hooks.applyCollectionFilter) hooks.applyCollectionFilter(col.id);
    return;
  }
  if (kind === 'view') {
    const view = item.data.view;
    ui.rememberRecent({ kind: 'view', id: view, label: item.labelText });
    closeQuickFind(false);
    if (hooks && hooks.showView) hooks.showView(view);
    return;
  }
  if (kind === 'action') {
    const id = item.data.id;
    ui.rememberRecent({ kind: 'action', id, label: item.labelText });
    closeQuickFind(false);
    performAction(id);
    return;
  }
  if (kind === 'show-all-books') {
    closeQuickFind(false);
    if (hooks && hooks.setShelfSearch) hooks.setShelfSearch(item.data.query || query.trim());
    return;
  }
  if (kind === 'clear-query') {
    query = '';
    const input = $('quickfind-input');
    if (input) {
      input.value = '';
      input.focus();
    }
    renderResults();
  }
}

function activateSelected() {
  const opt = selectedOption();
  if (!opt) return;
  activateOption(opt);
}

function performAction(id) {
  if (!hooks) return;
  if (id === 'import' && hooks.openImportPicker) hooks.openImportPicker();
  else if (id === 'backup' && hooks.openBackup) hooks.openBackup();
  else if (id === 'verify' && hooks.verifyLibrary) hooks.verifyLibrary();
  else if (id === 'toggle-view' && hooks.toggleView) hooks.toggleView();
  else if (id === 'goal' && hooks.focusDailyGoal) hooks.focusDailyGoal();
  else if (id === 'welcome' && hooks.showWelcome) hooks.showWelcome();
  else if (id === 'help' && hooks.openHelp) hooks.openHelp('');
}

function openQuickFind(trigger) {
  if (open) return;
  const dialog = $('quickfind-dialog');
  const input = $('quickfind-input');
  if (!dialog || !input) return;
  open = true;
  returnFocus = trigger || document.activeElement || $('quickfind-open');
  query = '';
  input.value = '';
  selected = 0;
  flat = [];
  dialog.hidden = false;
  if (input) input.setAttribute('aria-expanded', 'true');
  lockBackground();
  ui.loadUiState().then(() => {
    if (open) renderResults();
  }).catch(() => {
    if (open) renderResults();
  });
  renderResults();
  try {
    input.focus({ preventScroll: true });
  } catch {
    /* ignore */
  }
  marksLoadedOnce = false;
  loadMarksIndex().catch(() => {});
}

function bind() {
  if (bound) return;
  bound = true;
  const trigger = $('quickfind-open');
  const kbd = $('quickfind-kbd');
  if (kbd) {
    try {
      const mac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || '');
      kbd.textContent = mac ? '⌘K' : 'Ctrl K';
    } catch {
      /* fallback stays */
    }
  }
  if (trigger) trigger.addEventListener('click', () => openQuickFind(trigger));
  const dialog = $('quickfind-dialog');
  const input = $('quickfind-input');
  const closeBtn = $('quickfind-close');
  if (closeBtn) closeBtn.addEventListener('click', () => closeQuickFind(true));
  if (dialog) {
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) closeQuickFind(true);
    });
  }
  if (input) {
    input.addEventListener('compositionstart', () => {
      composing = true;
    });
    input.addEventListener('compositionend', () => {
      composing = false;
      query = input.value || '';
      renderResults();
    });
    input.addEventListener('input', () => {
      if (composing || input.isComposing) return;
      query = input.value || '';
      renderResults();
    });
    input.addEventListener('keydown', (event) => {
      if (event.isComposing || composing) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setSelected(selected + 1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        setSelected(selected - 1);
      } else if (event.key === 'Home') {
        event.preventDefault();
        setSelected(0);
      } else if (event.key === 'End') {
        event.preventDefault();
        setSelected(flat.length - 1);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        activateSelected();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeQuickFind(true);
      } else if (event.key === 'Tab') {
        if (window.__gutterA11y) window.__gutterA11y.trapTab(event, dialog);
      }
    });
  }
  const detailsBtn = $('quickfind-details');
  if (detailsBtn) {
    detailsBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      const opt = selectedOption();
      if (!opt || opt.kind !== 'book' || !opt.data) return;
      const sha = opt.data.sha;
      const title = bookTitleForData(opt.data) || opt.labelText || 'this book';
      ui.rememberRecent({ kind: 'book', id: sha, label: title });
      closeQuickFind(false);
      if (hooks && hooks.openDetails) hooks.openDetails(sha, $('quickfind-open'));
    });
  }
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape' && open) {
        event.preventDefault();
        event.stopPropagation();
        closeQuickFind(true);
        return;
      }
      if (event.key === 'Tab' && open) {
        if (window.__gutterA11y) window.__gutterA11y.trapTab(event, $('quickfind-dialog'));
        return;
      }
      const isK = (event.key === 'k' || event.key === 'K') && (event.ctrlKey || event.metaKey) && !event.altKey;
      if (!isK) return;
      if (event.defaultPrevented) return;
      if (document.body && document.body.dataset.view === 'reader') return;
      const target = event.target;
      const tag = target && target.tagName ? target.tagName.toLowerCase() : '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || (target && target.isContentEditable)) return;
      if (open) {
        event.preventDefault();
        const inputEl = $('quickfind-input');
        if (inputEl) inputEl.focus();
        return;
      }
      if (otherDialogOpen()) return;
      event.preventDefault();
      event.stopPropagation();
      openQuickFind($('quickfind-open'));
    },
    true
  );
  for (const name of ['gutter:organisation-changed', 'gutter:tags-changed', 'gutter:metadata-changed', 'gutter:library-ready', 'gutter:shelf-changed']) {
    window.addEventListener(name, () => {
      if (open && name !== 'gutter:shelf-changed') renderResults();
    });
  }
}

export function initQuickFind(hooksIn) {
  hooks = hooksIn || {};
  bind();
  return { open: () => openQuickFind($('quickfind-open')), close: closeQuickFind };
}

export default { initQuickFind };
