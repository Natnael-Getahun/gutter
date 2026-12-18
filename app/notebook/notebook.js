// The Notebook: the library-wide, read-only back-of-book index of every mark
// and note on this device.
//
// It reads what the other modules already own: library rows, the anchor
// stores' per-book annotation documents, the marginalia notes document and the
// sync controller's read-only seams, and writes nothing.  Tags shown as
// filters are the existing book tags; tag editing lives in book details.
// Colour/style filtering appears only when at least one mark actually carries
// such a field; when the annotation model has none, no dead control is drawn
// and the index still looks finished.

import { readText } from '../../packages/store/opfs-store.js';
import * as org from '../library/organisation.js';

const AMBIGUOUS_SENTENCE =
  'This mark could not be placed after the book changed; it opens the chapter only.';
const EMPTY_TITLE = 'Nothing marked yet';
const EMPTY_BODY =
  'When you highlight words while reading, they appear here by book and chapter. Open a book, select a passage, then choose Highlight.';

const COLOUR_PALETTE = {
  yellow: { label: 'Yellow', swatch: '#d9b84a' },
  gold: { label: 'Gold', swatch: '#c9a227' },
  amber: { label: 'Amber', swatch: '#c98a2e' },
  orange: { label: 'Orange', swatch: '#c8843f' },
  red: { label: 'Red', swatch: '#b4544a' },
  pink: { label: 'Pink', swatch: '#c27a8c' },
  rose: { label: 'Rose', swatch: '#b86e86' },
  purple: { label: 'Purple', swatch: '#8a6fa8' },
  violet: { label: 'Violet', swatch: '#7f6bb0' },
  blue: { label: 'Blue', swatch: '#5b7fa3' },
  teal: { label: 'Teal', swatch: '#4f8b8b' },
  green: { label: 'Green', swatch: '#6f9b5e' },
  sage: { label: 'Sage', swatch: '#7f9972' },
  grey: { label: 'Grey', swatch: '#8a8175' },
  gray: { label: 'Grey', swatch: '#8a8175' },
  brown: { label: 'Brown', swatch: '#8b6b4a' },
};

const HEX_LABELS = {
  '#f2c94c': 'Yellow',
  '#ffd400': 'Yellow',
  '#ffeb3b': 'Yellow',
  '#d9b84a': 'Yellow',
  '#f7d04a': 'Yellow',
  '#c9a227': 'Amber',
  '#e8a33d': 'Orange',
  '#c8843f': 'Orange',
  '#6f9b5b': 'Green',
  '#5f8f5a': 'Green',
  '#4f8f6a': 'Green',
  '#5b7fa3': 'Blue',
  '#4a7fb5': 'Blue',
  '#b4544a': 'Red',
  '#d9534f': 'Red',
  '#c27a8c': 'Pink',
  '#8a6fa8': 'Purple',
  '#8a8175': 'Grey',
};

const FALLBACK_SWATCHES = ['#d9b84a', '#c98a2e', '#6f9b5e', '#5b7fa3', '#b4544a', '#c27a8c', '#8a6fa8', '#8a8175', '#4f8b8b'];

const state = {
  rows: [],
  entries: [],
  notes: new Map(),
  unreadable: [],
  loading: false,
  loaded: false,
  query: '',
  bookFilter: '',
  activeTag: '',
  activeColour: '',
  activeCollection: '',
  activeStatus: '',
  activeFavourite: false,
  tagsExpanded: false,
  loadToken: 0,
  bound: false,
  searchTimer: null,
  page: 1,
};

const NOTEBOOK_PAGE_SIZE = 48;

function rootEl() {
  return document.getElementById('notebook');
}

function isShown() {
  const root = rootEl();
  return Boolean(root && !root.hidden);
}

function library() {
  return globalThis.__gutterLibrary || null;
}

function wiring() {
  try {
    return typeof window !== 'undefined' ? window.__gutterSyncWiring || null : null;
  } catch {
    return null;
  }
}

function notesApi() {
  try {
    return typeof window !== 'undefined' ? window.__gutterNotes || null : null;
  } catch {
    return null;
  }
}

function normaliseSpace(value) {
  return String(value == null ? '' : value)
    .replace(/\u00ad/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function fold(value) {
  return String(value == null ? '' : value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function announce(text) {
  try {
    if (typeof window !== 'undefined' && window.__gutterA11y && typeof window.__gutterA11y.announce === 'function') {
      window.__gutterA11y.announce(text);
      return;
    }
    const node = typeof document !== 'undefined' ? document.getElementById('sr-announce') : null;
    if (node) node.textContent = String(text == null ? '' : text);
  } catch {
    /* an announcement never blocks the index */
  }
}

function plural(count, one, many) {
  return `${count} ${count === 1 ? one : many}`;
}

function joinWords(list) {
  if (list.length <= 1) return list.join('');
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

// ---------------------------------------------------------------- loading

function isInternalChapterLabel(raw) {
  return org.isInternalLabel(raw) || /^chapter[\s_-]*\d+\.(x?html?|xml)$/i.test(normaliseSpace(raw));
}

function chapterLabelFor(row, index) {
  const spine = Array.isArray(row && row.spine) ? row.spine : [];
  const entry = spine[index];
  const label = normaliseSpace(entry && entry.label);
  if (!isInternalChapterLabel(label) && label) return label;
  return `Chapter ${Number(index) + 1}`;
}

function isAmbiguous(ann) {
  if (!ann || typeof ann !== 'object') return false;
  for (const value of [ann.carry_status, ann.status]) {
    if (value === 'needs_review' || value === 'unresolved') return true;
  }
  return false;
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

async function readAnnotationDoc(sha) {
  if (!sha) return { annotations: [], unreadable: false };
  const name = `${String(sha).replace(/[^A-Za-z0-9._-]/g, '_')}.json`;
  let raw = null;
  try {
    raw = await readText('annotations', name);
  } catch {
    return { annotations: [], unreadable: true };
  }
  if (raw == null) return { annotations: [], unreadable: false };
  if (!String(raw).trim()) return { annotations: [], unreadable: true };
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return { annotations: [], unreadable: true };
  }
  if (!doc || !Array.isArray(doc.annotations)) return { annotations: [], unreadable: true };
  return { annotations: doc.annotations, unreadable: false };
}

async function loadNotesMap() {
  const map = new Map();
  try {
    const raw = await readText('marginalia', 'notes.json');
    if (raw) {
      const doc = JSON.parse(raw);
      for (const note of doc && Array.isArray(doc.notes) ? doc.notes : []) {
        if (!note || !note.annotation_id) continue;
        if (String(note.id || '').startsWith('conflict:')) continue;
        map.set(note.annotation_id, String(note.text == null ? '' : note.text));
      }
    }
  } catch {
    /* a missing or unreadable note document is simply empty here */
  }
  const mount = notesApi();
  if (mount && typeof mount.list === 'function') {
    try {
      for (const note of mount.list() || []) {
        if (note && note.annotationId) map.set(note.annotationId, String(note.text == null ? '' : note.text));
      }
    } catch {
      /* the note mount may still be settling */
    }
  }
  const w = wiring();
  if (w && typeof w.notebookNotes === 'function') {
    try {
      for (const note of w.notebookNotes() || []) {
        if (!note || !note.annotation_id) continue;
        if (!map.has(note.annotation_id)) {
          map.set(note.annotation_id, String(note.text == null ? '' : note.text));
        }
      }
    } catch {
      /* the controller seam is best effort before a book opens */
    }
  }
  return map;
}

// --------------------------------------------------------------- colours

function swatchFor(value) {
  try {
    if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('color', value)) return value;
  } catch {
    /* fall through */
  }
  return '';
}

function colourFromRaw(raw) {
  const text = normaliseSpace(raw);
  if (!text || org.isInternalLabel(text)) return null;
  const key = text.toLowerCase();
  if (COLOUR_PALETTE[key]) return { key, label: COLOUR_PALETTE[key].label, swatch: COLOUR_PALETTE[key].swatch };
  if (/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(key)) {
    const label = HEX_LABELS[key] || `Custom shade (${key.slice(0, 9)})`;
    return { key, label, swatch: swatchFor(key) || hashSwatch(key) };
  }
  const css = swatchFor(text);
  if (css) {
    const label = text.charAt(0).toUpperCase() + text.slice(1);
    return { key, label, swatch: css };
  }
  const label = text.charAt(0).toUpperCase() + text.slice(1);
  return { key, label, swatch: hashSwatch(key) };
}

function hashSwatch(text) {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) >>> 0;
  return FALLBACK_SWATCHES[h % FALLBACK_SWATCHES.length];
}

function colourOf(ann) {
  if (!ann || typeof ann !== 'object') return null;
  const fields = [
    'colour',
    'color',
    'highlightColour',
    'highlightColor',
    'highlight',
    'annotationColor',
    'annotation_colour',
    'highlightStyle',
    'style',
  ];
  for (const field of fields) {
    let value = ann[field];
    if (value && typeof value === 'object') {
      value = value.name || value.colour || value.color || value.value || '';
    }
    if (typeof value === 'string' && value.trim()) {
      const colour = colourFromRaw(value);
      if (colour) return colour;
    }
  }
  return null;
}

// ---------------------------------------------------------------- entries

function annotationField(ann, key) {
  if (ann && ann[key] !== undefined && ann[key] !== null) return ann[key];
  if (ann && ann.locator && typeof ann.locator === 'object' && ann.locator[key] !== undefined) return ann.locator[key];
  return undefined;
}

async function loadEntries(rows, notes) {
  const out = [];
  const unreadable = [];
  const w = wiring();
  for (const row of rows) {
    if (!row || !row.sha256) continue;
    const byId = new Map();
    if (Array.isArray(row.annotations)) {
      for (const ann of row.annotations) if (ann && ann.id) byId.set(ann.id, ann);
    }
    const docResult = await readAnnotationDoc(row.sha256);
    if (docResult.unreadable) {
      unreadable.push({ sha: row.sha256, title: org.effectiveTitle(row) });
    } else {
      for (const ann of docResult.annotations) if (ann && ann.id) byId.set(ann.id, ann);
    }
    if (w && typeof w.notebookMarks === 'function') {
      try {
        for (const ann of w.notebookMarks(row.sha256) || []) {
          if (ann && ann.id && !byId.has(ann.id)) byId.set(ann.id, ann);
        }
      } catch {
        /* a failed seam leaves the local documents */
      }
    }
    for (const ann of byId.values()) {
      const spineIndex = spineIndexFor(row, ann);
      const spine = Array.isArray(row.spine) ? row.spine : [];
      const chapter = chapterLabelFor(row, spineIndex);
      const quote = normaliseSpace(ann.quote);
      const note = normaliseSpace(notes.get(ann.id));
      const ambiguous = isAmbiguous(ann);
      const colour = colourOf(ann);
      const chapterHash =
        (typeof ann.chapter_hash === 'string' && ann.chapter_hash) ||
        (spine[spineIndex] && spine[spineIndex].sha256) ||
        '';
      const charStart = annotationField(ann, 'char_start');
      const charEnd = annotationField(ann, 'char_end');
      const prefix = annotationField(ann, 'prefix');
      const suffix = annotationField(ann, 'suffix');
      out.push({
        key: `${row.sha256}:${ann.id}`,
        id: ann.id,
        sha: row.sha256,
        row,
        bookTitle: org.effectiveTitle(row),
        author: org.effectiveAuthor(row),
        chapter,
        spineIndex,
        quote,
        note,
        ambiguous,
        colour,
        created: typeof ann.created === 'string' ? ann.created : '',
        order: out.length,
        locator: {
          spine_index: spineIndex,
          chapter_hash: chapterHash,
          char_start: Number.isFinite(charStart) ? charStart : null,
          char_end: Number.isFinite(charEnd) ? charEnd : null,
          quote: typeof ann.quote === 'string' ? ann.quote : quote,
          prefix: typeof prefix === 'string' ? prefix : '',
          suffix: typeof suffix === 'string' ? suffix : '',
        },
      });
    }
  }
  return { entries: out, unreadable };
}

// ---------------------------------------------------------------- filters

function entryBooks() {
  const seen = new Map();
  for (const entry of state.entries) {
    if (!seen.has(entry.sha)) {
      seen.set(entry.sha, { sha: entry.sha, title: entry.bookTitle, author: entry.author });
    }
  }
  return [...seen.values()].sort((a, b) => collatorCompare(a.title, b.title));
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
function collatorCompare(a, b) {
  return collator.compare(a || '', b || '');
}

function notebookTags() {
  const shasWithMarks = new Set(state.entries.map((entry) => entry.sha));
  const set = new Set();
  for (const row of state.rows) {
    if (!row || !shasWithMarks.has(row.sha256)) continue;
    for (const tag of org.tagsOf(row)) set.add(tag);
  }
  return [...set].sort(collatorCompare);
}

function notebookColours() {
  const map = new Map();
  for (const entry of state.entries) {
    if (!entry.colour) continue;
    if (!map.has(entry.colour.key)) map.set(entry.colour.key, entry.colour);
  }
  return [...map.values()].sort((a, b) => collatorCompare(a.label, b.label));
}

function markedRows() {
  const seen = new Set();
  const rows = [];
  for (const entry of state.entries) {
    if (!entry || !entry.row || seen.has(entry.sha)) continue;
    seen.add(entry.sha);
    rows.push(entry.row);
  }
  return rows;
}

function notebookCollections() {
  const map = new Map();
  for (const row of markedRows()) {
    for (const col of org.collectionsOf(row)) {
      if (!map.has(col.id)) map.set(col.id, { id: col.id, name: col.name });
    }
  }
  return [...map.values()].sort((a, b) => collatorCompare(a.name, b.name));
}

function notebookStatuses() {
  const present = new Set();
  let hasExplicit = false;
  for (const row of markedRows()) {
    const status = org.statusOf(row);
    present.add(status);
    if (status !== 'not-started') hasExplicit = true;
  }
  if (!hasExplicit) return [];
  const order = ['reading', 'finished', 'not-started'];
  return order.filter((status) => present.has(status));
}

function notebookHasFavourite() {
  return markedRows().some((row) => org.isFavourite(row));
}

function bookOrgText(row) {
  const parts = [org.statusLabel(org.statusOf(row))];
  if (org.isFavourite(row)) parts.push('Favourite');
  const cols = org.collectionsOf(row);
  if (cols.length) parts.push(`In ${cols.map((c) => `“${c.name}”`).join(', ')}`);
  return parts.join(' · ');
}

function activeFilterDescriptions() {
  const list = [];
  if (state.bookFilter) {
    const book = state.entries.find((e) => e.sha === state.bookFilter);
    if (book) list.push(`book “${org.effectiveTitle(book.row)}”`);
  }
  if (state.activeStatus) list.push(`status “${org.statusLabel(state.activeStatus)}”`);
  if (state.activeFavourite) list.push('Favourites');
  if (state.activeCollection) {
    const col = notebookCollections().find((c) => c.id === state.activeCollection);
    if (col) list.push(`collection “${col.name}”`);
  }
  if (state.activeTag) list.push(`tag “${state.activeTag}”`);
  if (state.activeColour) {
    const colour = state.entries.find((e) => e.colour && e.colour.key === state.activeColour);
    if (colour) list.push(`colour “${colour.colour.label}”`);
  }
  if (state.query.trim()) list.push(`search “${state.query.trim()}”`);
  return list;
}

function hasActiveFilters() {
  return Boolean(
    state.bookFilter ||
      state.activeTag ||
      state.activeColour ||
      state.activeCollection ||
      state.activeStatus ||
      state.activeFavourite ||
      state.query.trim()
  );
}

function filteredEntries() {
  const q = fold(state.query);
  const activeTag = state.activeTag;
  const activeColour = state.activeColour;
  const activeCollection = state.activeCollection;
  const activeStatus = state.activeStatus;
  const activeFavourite = state.activeFavourite;
  const bookFilter = state.bookFilter;
  return state.entries.filter((entry) => {
    if (bookFilter && entry.sha !== bookFilter) return false;
    if (activeStatus && org.statusOf(entry.row) !== activeStatus) return false;
    if (activeFavourite && !org.isFavourite(entry.row)) return false;
    if (activeCollection && !org.collectionsOf(entry.row).some((c) => c.id === activeCollection)) return false;
    if (activeTag && !org.tagsOf(entry.row).includes(activeTag)) return false;
    if (activeColour && (!entry.colour || entry.colour.key !== activeColour)) return false;
    if (!q) return true;
    const tags = org.tagsOf(entry.row).join(' ');
    const collections = org.collectionsOf(entry.row)
      .map((c) => c.name)
      .join(' ');
    const statusLabel = org.statusLabel(org.statusOf(entry.row));
    const favouriteWords = org.isFavourite(entry.row) ? 'favourite favourites' : '';
    const colourLabel = entry.colour ? entry.colour.label : '';
    const title = org.effectiveTitle(entry.row);
    const author = org.effectiveAuthor(entry.row);
    const hay = fold(
      [entry.quote, entry.note, title, author, entry.chapter, tags, collections, statusLabel, favouriteWords, colourLabel].join(' ')
    );
    return hay.includes(q);
  });
}

function totalBooks() {
  return new Set(state.entries.map((entry) => entry.sha)).size;
}

function resultSentence() {
  const total = state.entries.length;
  const active = activeFilterDescriptions();
  const filtered = filteredEntries();
  const visibleBooks = new Set(filtered.map((entry) => entry.sha)).size;
  if (state.loading && !state.loaded) return 'Opening your mark index…';
  if (!total) return 'No marks yet';
  if (!active.length) return `${plural(total, 'mark', 'marks')} in ${plural(totalBooks(), 'book', 'books')}`;
  if (!filtered.length) return `No marks match ${joinWords(active)}`;
  return `${filtered.length} of ${total} ${total === 1 ? 'mark' : 'marks'} match ${joinWords(active)} · ${plural(visibleBooks, 'book', 'books')}`;
}

function announceResult() {
  if (state.searchTimer) {
    clearTimeout(state.searchTimer);
    state.searchTimer = null;
  }
  announce(resultSentence());
}

function scheduleResultAnnounce() {
  if (state.searchTimer) clearTimeout(state.searchTimer);
  state.searchTimer = setTimeout(() => {
    state.searchTimer = null;
    announce(resultSentence());
  }, 230);
}

// ---------------------------------------------------------------- rendering

function appendHighlighted(parent, text, query) {
  const q = String(query || '').trim();
  if (!q) {
    parent.textContent = text;
    return;
  }
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  let from = 0;
  let found = false;
  while (from <= text.length) {
    const at = lower.indexOf(needle, from);
    if (at < 0) break;
    found = true;
    if (at > from) parent.append(document.createTextNode(text.slice(from, at)));
    const mark = document.createElement('mark');
    mark.className = 'nb-hit';
    mark.textContent = text.slice(at, at + needle.length);
    parent.append(mark);
    from = at + needle.length;
  }
  if (!found) {
    parent.textContent = text;
    return;
  }
  if (from < text.length) parent.append(document.createTextNode(text.slice(from)));
}

function openEntry(entry) {
  if (!entry) return;
  const detail = {
    sha: entry.sha,
    chapterIndex: entry.spineIndex,
    ambiguous: entry.ambiguous,
    locator: entry.ambiguous ? null : entry.locator,
  };
  try {
    window.dispatchEvent(new CustomEvent('gutter:open-at', { detail }));
  } catch {
    /* the shell is always present in the built page */
  }
}

function buildEntry(entry) {
  const li = document.createElement('li');
  li.className = 'nb-entry';
  li.setAttribute('data-entry-id', entry.id);
  li.setAttribute('data-book-sha', entry.sha);
  li.setAttribute('data-entry-key', entry.key);

  const run = document.createElement('div');
  run.className = 'nb-run';
  const chapter = document.createElement('span');
  chapter.className = 'nb-chapter';
  chapter.textContent = entry.chapter;
  run.append(chapter);
  if (entry.colour) {
    const colour = document.createElement('span');
    colour.className = 'nb-colour';
    const bar = document.createElement('span');
    bar.className = 'nb-colour-bar';
    bar.setAttribute('aria-hidden', 'true');
    bar.style.backgroundColor = entry.colour.swatch;
    const label = document.createElement('span');
    label.className = 'nb-colour-label';
    label.textContent = entry.colour.label;
    colour.append(bar, label);
    run.append(colour);
  }
  li.append(run);

  const quote = document.createElement('blockquote');
  quote.className = 'nb-quote';
  const quoteWindow = document.createElement('p');
  quoteWindow.className = 'nb-quote-text';
  const quoteText = `“${entry.quote || 'Marked passage'}”`;
  appendHighlighted(quoteWindow, quoteText, state.query);
  quote.append(quoteWindow);
  li.append(quote);

  if (entry.note) {
    const note = document.createElement('p');
    note.className = 'nb-note';
    appendHighlighted(note, entry.note, state.query);
    li.append(note);
  }

  if (entry.ambiguous) {
    const amb = document.createElement('p');
    amb.className = 'nb-ambiguous';
    amb.setAttribute('data-ambiguous', '');
    amb.textContent = AMBIGUOUS_SENTENCE;
    li.append(amb);
  }

  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'nb-open';
  open.dataset.entryKey = entry.key;
  const snippet = String(entry.quote || 'marked passage').slice(0, 40);
  open.setAttribute(
    'aria-label',
    entry.ambiguous
      ? `Open the chapter only for this mark in “${entry.bookTitle}”, ${entry.chapter}: “${snippet}”`
      : `Open at passage in “${entry.bookTitle}”, ${entry.chapter}: “${snippet}”`
  );
  open.textContent = 'Open at passage';
  open.addEventListener('click', () => openEntry(entry));
  li.append(open);
  return li;
}

function renderFilters() {
  const root = rootEl();
  if (!root) return;
  const booksHost = root.querySelector('[data-filter-group="books"]');
  const statusHost = root.querySelector('[data-filter-group="status"]');
  const favouriteHost = root.querySelector('[data-filter-group="favourite"]');
  const collectionsHost = root.querySelector('[data-filter-group="collections"]');
  const tagsHost = root.querySelector('[data-notebook-tags]');
  const coloursHost = root.querySelector('[data-filter-group="colours"]');
  const moreBtn = document.getElementById('notebook-tags-more');

  // --- Book filter (a labelled select keeps a 26-book library calm)
  if (booksHost) {
    booksHost.textContent = '';
    const books = entryBooks();
    booksHost.hidden = books.length === 0;
    if (books.length > 0) {
      const label = document.createElement('label');
      label.className = 'nb-filter-label';
      label.setAttribute('for', 'notebook-book-filter');
      label.textContent = 'Book';
      const select = document.createElement('select');
      select.id = 'notebook-book-filter';
      select.className = 'nb-filter-select';
      select.setAttribute('aria-label', 'Filter by book');
      const all = document.createElement('option');
      all.value = '';
      all.textContent = 'All books with marks';
      select.append(all);
      for (const book of books) {
        const opt = document.createElement('option');
        opt.value = book.sha;
        opt.textContent = book.title;
        select.append(opt);
      }
      select.value = state.bookFilter;
      select.addEventListener('change', () => {
        state.bookFilter = select.value || '';
        state.page = 1;
        renderAll();
        announceResult();
      });
      booksHost.append(label, select);
    }
  }

  // --- Status filter (useful when a marked book has an explicit status)
  if (statusHost) {
    statusHost.textContent = '';
    const statuses = notebookStatuses();
    statusHost.hidden = statuses.length === 0;
    if (statuses.length) {
      const label = document.createElement('span');
      label.className = 'nb-filter-label';
      label.textContent = 'Status';
      statusHost.append(label);
      for (const status of statuses) {
        const text = org.statusLabel(status);
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'nb-chip';
        chip.dataset.nbStatus = status;
        chip.setAttribute('aria-pressed', state.activeStatus === status ? 'true' : 'false');
        chip.setAttribute('aria-label', `Filter by status ${text}`);
        chip.textContent = text;
        chip.addEventListener('click', () => {
          state.activeStatus = state.activeStatus === status ? '' : status;
          state.page = 1;
          renderAll();
          announceResult();
          refocusStatus(state.activeStatus || status);
        });
        statusHost.append(chip);
      }
    }
  }

  // --- Favourite filter (only when a marked book is a favourite)
  if (favouriteHost) {
    favouriteHost.textContent = '';
    const hasFav = notebookHasFavourite();
    favouriteHost.hidden = !hasFav;
    if (hasFav) {
      const label = document.createElement('span');
      label.className = 'nb-filter-label';
      label.textContent = 'Favourite';
      favouriteHost.append(label);
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'nb-chip';
      chip.dataset.nbFavourite = 'true';
      chip.setAttribute('aria-pressed', state.activeFavourite ? 'true' : 'false');
      chip.setAttribute('aria-label', 'Filter by favourites');
      chip.textContent = 'Favourites';
      chip.addEventListener('click', () => {
        state.activeFavourite = !state.activeFavourite;
        state.page = 1;
        renderAll();
        announceResult();
        refocusFavourite();
      });
      favouriteHost.append(chip);
    }
  }

  // --- Collection filter (book collections from the shared organisation model)
  if (collectionsHost) {
    collectionsHost.textContent = '';
    const collections = notebookCollections();
    collectionsHost.hidden = collections.length === 0;
    if (collections.length) {
      const label = document.createElement('span');
      label.className = 'nb-filter-label';
      label.textContent = 'Collections';
      collectionsHost.append(label);
      for (const col of collections) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'nb-chip';
        chip.dataset.nbCollection = col.id;
        chip.setAttribute('aria-pressed', state.activeCollection === col.id ? 'true' : 'false');
        chip.setAttribute('aria-label', `Filter by collection “${col.name}”`);
        chip.textContent = col.name;
        chip.addEventListener('click', () => {
          state.activeCollection = state.activeCollection === col.id ? '' : col.id;
          state.page = 1;
          renderAll();
          announceResult();
          refocusCollection(state.activeCollection || col.id);
        });
        collectionsHost.append(chip);
      }
    }
  }

  // --- Tag filters (book tags; no destructive remove here)
  if (tagsHost) {
    tagsHost.textContent = '';
    const tags = notebookTags();
    tagsHost.hidden = tags.length === 0;
    if (tags.length) {
      const label = document.createElement('span');
      label.className = 'nb-filter-label';
      label.textContent = 'Tags';
      tagsHost.append(label);
      const LIMIT = 6;
      const shown = tags.filter((tag, index) => index < LIMIT || state.tagsExpanded || tag === state.activeTag);
      for (const tag of shown) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'nb-chip';
        chip.dataset.nbTag = tag;
        chip.setAttribute('aria-pressed', state.activeTag === tag ? 'true' : 'false');
        chip.setAttribute('aria-label', `Filter by tag “${tag}”`);
        chip.textContent = tag;
        chip.addEventListener('click', () => {
          state.activeTag = state.activeTag === tag ? '' : tag;
          state.page = 1;
          renderAll();
          announceResult();
          refocusTag(tag);
        });
        tagsHost.append(chip);
      }
      const hiddenCount = tags.filter((tag, index) => index >= LIMIT && tag !== state.activeTag).length;
      if (moreBtn) {
        moreBtn.hidden = tags.length <= LIMIT;
        moreBtn.setAttribute('aria-expanded', state.tagsExpanded ? 'true' : 'false');
        moreBtn.textContent = state.tagsExpanded
          ? 'Fewer tags'
          : hiddenCount > 0
            ? `More tags (${hiddenCount})`
            : 'Fewer tags';
      }
    } else if (moreBtn) {
      moreBtn.hidden = true;
    }
  }

  // --- Colour filters: only when the annotation model actually carries colour
  if (coloursHost) {
    coloursHost.textContent = '';
    const colours = notebookColours();
    coloursHost.hidden = colours.length === 0;
    if (colours.length) {
      const label = document.createElement('span');
      label.className = 'nb-filter-label';
      label.textContent = 'Colours';
      coloursHost.append(label);
      const all = document.createElement('button');
      all.type = 'button';
      all.className = 'nb-chip';
      all.dataset.nbColour = '';
      all.setAttribute('aria-pressed', state.activeColour === '' ? 'true' : 'false');
      all.textContent = 'All';
      all.addEventListener('click', () => {
        state.activeColour = '';
        state.page = 1;
        renderAll();
        announceResult();
        refocusColour('');
      });
      coloursHost.append(all);
      for (const colour of colours) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'nb-chip nb-colour-chip';
        chip.dataset.nbColour = colour.key;
        chip.setAttribute('aria-pressed', state.activeColour === colour.key ? 'true' : 'false');
        chip.setAttribute('aria-label', `Filter by colour ${colour.label}`);
        const sw = document.createElement('span');
        sw.className = 'nb-colour-swatch';
        sw.setAttribute('aria-hidden', 'true');
        sw.style.backgroundColor = colour.swatch;
        const text = document.createElement('span');
        text.textContent = colour.label;
        chip.append(sw, text);
        chip.addEventListener('click', () => {
          state.activeColour = state.activeColour === colour.key ? '' : colour.key;
          state.page = 1;
          renderAll();
          announceResult();
          refocusColour(colour.key);
        });
        coloursHost.append(chip);
      }
    }
  }
}

function refocusTag(tag) {
  const host = document.querySelector('[data-notebook-tags]');
  if (!host) return;
  const target =
    [...host.querySelectorAll('.nb-chip')].find((chip) => (chip.dataset.nbTag || '') === tag && chip.dataset.nbTag !== undefined) ||
    host.querySelector('.nb-chip');
  if (target) {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function refocusColour(key) {
  const host = document.querySelector('[data-filter-group="colours"]');
  if (!host) return;
  const target = [...host.querySelectorAll('.nb-chip')].find((chip) => (chip.dataset.nbColour || '') === key);
  if (target) {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function refocusStatus(status) {
  const host = document.querySelector('[data-filter-group="status"]');
  if (!host) return;
  const target =
    [...host.querySelectorAll('.nb-chip')].find((chip) => (chip.dataset.nbStatus || '') === status) ||
    host.querySelector('.nb-chip');
  if (target) {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function refocusFavourite() {
  const host = document.querySelector('[data-filter-group="favourite"]');
  const target = host ? host.querySelector('.nb-chip') : null;
  if (target) {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function refocusCollection(id) {
  const host = document.querySelector('[data-filter-group="collections"]');
  if (!host) return;
  const target =
    [...host.querySelectorAll('.nb-chip')].find((chip) => (chip.dataset.nbCollection || '') === id) ||
    host.querySelector('.nb-chip');
  if (target) {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function renderPaging(totalEntries) {
  const root = rootEl();
  const host = root ? root.querySelector('#notebook-paging') : null;
  if (!host) return;
  const totalPages = Math.max(1, Math.ceil(totalEntries / NOTEBOOK_PAGE_SIZE));
  if (state.page > totalPages) state.page = totalPages;
  if (state.page < 1) state.page = 1;
  if (totalEntries <= NOTEBOOK_PAGE_SIZE) {
    host.hidden = true;
    host.textContent = '';
    return;
  }
  host.hidden = false;
  host.textContent = '';
  const start = (state.page - 1) * NOTEBOOK_PAGE_SIZE + 1;
  const end = Math.min(totalEntries, state.page * NOTEBOOK_PAGE_SIZE);
  const prev = document.createElement('button');
  prev.type = 'button';
  prev.className = 'tool-button';
  prev.textContent = 'Previous page';
  prev.disabled = state.page <= 1;
  prev.addEventListener('click', () => {
    if (state.page <= 1) return;
    state.page -= 1;
    renderList();
    focusNotebookPageStart();
  });
  const label = document.createElement('span');
  label.className = 'paging-label';
  label.textContent = `Page ${state.page} of ${totalPages} · showing ${start} to ${end} of ${totalEntries} ${totalEntries === 1 ? 'mark' : 'marks'}`;
  const next = document.createElement('button');
  next.type = 'button';
  next.className = 'tool-button';
  next.textContent = 'Next page';
  next.disabled = state.page >= totalPages;
  next.addEventListener('click', () => {
    if (state.page >= totalPages) return;
    state.page += 1;
    renderList();
    focusNotebookPageStart();
  });
  host.append(prev, label, next);
}

function focusNotebookPageStart() {
  const root = rootEl();
  if (!root) return;
  const target = root.querySelector('#notebook-list .nb-open, #notebook-list .nb-book-details, #notebook-paging button:not([disabled])');
  if (target) {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function renderList() {
  const root = rootEl();
  if (!root) return;
  const list = root.querySelector('#notebook-list');
  const empty = root.querySelector('[data-notebook-empty]');
  const loadingNode = root.querySelector('#notebook-loading');
  const unreadableNode = root.querySelector('#notebook-unreadable');
  const resultNode = root.querySelector('#notebook-result');
  if (!list || !empty) return;

  if (resultNode) resultNode.textContent = resultSentence();

  if (unreadableNode) {
    if (state.unreadable.length) {
      const names = state.unreadable.slice(0, 4).map((item) => `“${item.title}”`);
      const more = state.unreadable.length > 4 ? ` and ${state.unreadable.length - 4} more` : '';
      unreadableNode.textContent = `Could not read the saved marks for ${joinWords(names)}${more}; those marks were skipped and the rest of the index is shown.`;
      unreadableNode.hidden = false;
    } else {
      unreadableNode.textContent = '';
      unreadableNode.hidden = true;
    }
  }

  if (state.loading && !state.loaded) {
    if (loadingNode) loadingNode.hidden = false;
    list.textContent = '';
    empty.hidden = true;
    empty.textContent = '';
    return;
  }
  if (loadingNode) loadingNode.hidden = true;

  const allFiltered = filteredEntries();
  const totalPages = Math.max(1, Math.ceil(allFiltered.length / NOTEBOOK_PAGE_SIZE));
  if (state.page > totalPages) state.page = totalPages;
  if (state.page < 1) state.page = 1;
  const pageStart = (state.page - 1) * NOTEBOOK_PAGE_SIZE;
  const entries = allFiltered.slice(pageStart, pageStart + NOTEBOOK_PAGE_SIZE);
  renderPaging(allFiltered.length);
  list.textContent = '';
  if (!state.entries.length) {
    empty.textContent = '';
    const title = document.createElement('p');
    title.className = 'nb-empty-title';
    title.textContent = EMPTY_TITLE;
    const body = document.createElement('p');
    body.className = 'nb-empty-body';
    body.textContent = EMPTY_BODY;
    const help = document.createElement('button');
    help.type = 'button';
    help.className = 'quiet-action';
    help.textContent = 'How marks and notes work';
    help.addEventListener('click', () => {
      try {
        window.dispatchEvent(new CustomEvent('gutter:show-help', { detail: { target: 'gestures' } }));
      } catch {
        /* the Help destination stays in the navigation */
      }
    });
    empty.append(title, body, help);
    empty.hidden = false;
    return;
  }

  if (!entries.length) {
    renderPaging(0);
    empty.textContent = '';
    const active = activeFilterDescriptions();
    const text = document.createElement('p');
    text.className = 'nb-empty-body';
    text.textContent = active.length ? `No marks match ${joinWords(active)}.` : 'No marks match these filters.';
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'quiet-action nb-clear-inline';
    clear.textContent = 'Clear filters';
    clear.addEventListener('click', clearAllFilters);
    empty.append(text, clear);
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  empty.textContent = '';

  const groups = new Map();
  for (const entry of entries) {
    if (!groups.has(entry.sha)) groups.set(entry.sha, []);
    groups.get(entry.sha).push(entry);
  }
  const ordered = [...groups.values()].sort((a, b) => collatorCompare(a[0].bookTitle, b[0].bookTitle));
  let index = 0;
  for (const groupEntries of ordered) {
    index += 1;
    groupEntries.sort((a, b) => {
      if (a.spineIndex !== b.spineIndex) return a.spineIndex - b.spineIndex;
      const ca = Number.isFinite(a.locator.char_start) ? a.locator.char_start : -1;
      const cb = Number.isFinite(b.locator.char_start) ? b.locator.char_start : -1;
      if (ca !== cb) return ca - cb;
      return a.order - b.order;
    });
    const first = groupEntries[0];
    const section = document.createElement('section');
    section.className = 'nb-group';
    section.setAttribute('data-book-sha', first.sha);
    const headingId = `nb-book-heading-${index}`;
    section.setAttribute('aria-labelledby', headingId);
    const headingRow = document.createElement('div');
    headingRow.className = 'nb-group-head';
    const headingWrap = document.createElement('div');
    headingWrap.className = 'nb-group-title-wrap';
    const heading = document.createElement('h2');
    heading.id = headingId;
    heading.className = 'nb-book';
    const titleSpan = document.createElement('span');
    titleSpan.className = 'nb-book-title';
    titleSpan.textContent = org.effectiveTitle(first.row);
    const authorSpan = document.createElement('span');
    authorSpan.className = 'nb-book-author';
    authorSpan.textContent = `by ${org.effectiveAuthor(first.row)}`;
    heading.append(titleSpan, document.createTextNode(' '), authorSpan);
    const orgLine = document.createElement('p');
    orgLine.className = 'nb-book-org';
    orgLine.textContent = bookOrgText(first.row);
    headingWrap.append(heading, orgLine);
    const details = document.createElement('button');
    details.type = 'button';
    details.className = 'manage-book nb-book-details';
    details.dataset.detailsSha = first.sha;
    details.setAttribute('aria-label', `Details for “${org.effectiveTitle(first.row)}”`);
    details.textContent = 'Details';
    details.addEventListener('click', () => {
      try {
        window.dispatchEvent(new CustomEvent('gutter:open-details', { detail: { sha: first.sha, trigger: details } }));
      } catch {
        /* the shelf details remain reachable from Library */
      }
    });
    headingRow.append(headingWrap, details);
    section.append(headingRow);

    const listEl = document.createElement('ol');
    listEl.className = 'nb-entries';
    listEl.setAttribute('aria-label', `Marks in ${first.bookTitle}`);
    for (const entry of groupEntries) listEl.append(buildEntry(entry));
    section.append(listEl);
    list.append(section);
  }
}

function renderActiveSummary() {
  const root = rootEl();
  if (!root) return;
  const wrap = root.querySelector('#notebook-active');
  const text = root.querySelector('#notebook-active-text');
  const clear = root.querySelector('#notebook-clear-filters');
  if (!wrap || !text) return;
  const active = activeFilterDescriptions();
  const show = active.length > 0 && state.loaded;
  wrap.hidden = !show;
  if (text) text.textContent = show ? `Filters: ${joinWords(active)}` : '';
  if (clear) clear.hidden = !show;
  const searchClear = root.querySelector('#notebook-search-clear');
  if (searchClear) searchClear.hidden = !state.query;
  const search = root.querySelector('#notebook-search');
  if (search && search.value !== state.query) search.value = state.query;
}

function renderAll() {
  const root = rootEl();
  if (!root) return;
  const active = document.activeElement;
  const focusId = active && active.id ? active.id : '';
  const focusEntryKey = active && active.dataset ? active.dataset.entryKey || '' : '';
  const focusTag = active && active.dataset && active.dataset.nbTag !== undefined ? active.dataset.nbTag : null;
  const focusColour = active && active.dataset && active.dataset.nbColour !== undefined ? active.dataset.nbColour : null;
  const focusCollection =
    active && active.dataset && active.dataset.nbCollection !== undefined ? active.dataset.nbCollection : null;
  const focusStatus = active && active.dataset && active.dataset.nbStatus !== undefined ? active.dataset.nbStatus : null;
  const focusFav = active && active.dataset && active.dataset.nbFavourite !== undefined ? true : null;

  renderFilters();
  renderActiveSummary();
  renderList();

  // Keep keyboard focus on the control the person is using across a rebuild.
  let target = null;
  if (focusId) target = document.getElementById(focusId);
  if (!target && focusEntryKey) {
    target = [...root.querySelectorAll('.nb-open')].find((b) => b.dataset.entryKey === focusEntryKey) || null;
  }
  if (!target && focusTag != null) {
    const host = root.querySelector('[data-notebook-tags]');
    target = host ? [...host.querySelectorAll('.nb-chip')].find((c) => (c.dataset.nbTag || '') === focusTag) || null : null;
  }
  if (!target && focusColour != null) {
    const host = root.querySelector('[data-filter-group="colours"]');
    target = host ? [...host.querySelectorAll('.nb-chip')].find((c) => (c.dataset.nbColour || '') === focusColour) || null : null;
  }
  if (!target && focusStatus != null) {
    const host = root.querySelector('[data-filter-group="status"]');
    target = host ? [...host.querySelectorAll('.nb-chip')].find((c) => (c.dataset.nbStatus || '') === focusStatus) || null : null;
  }
  if (!target && focusCollection != null) {
    const host = root.querySelector('[data-filter-group="collections"]');
    target = host
      ? [...host.querySelectorAll('.nb-chip')].find((c) => (c.dataset.nbCollection || '') === focusCollection) || null
      : null;
  }
  if (!target && focusFav) {
    const host = root.querySelector('[data-filter-group="favourite"]');
    target = host ? host.querySelector('.nb-chip') : null;
  }
  if (target && target !== document.activeElement && (!document.activeElement || !root.contains(document.activeElement))) {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------- actions

function clearAllFilters() {
  state.page = 1;
  state.query = '';
  state.bookFilter = '';
  state.activeTag = '';
  state.activeColour = '';
  state.activeCollection = '';
  state.activeStatus = '';
  state.activeFavourite = false;
  state.tagsExpanded = false;
  const root = rootEl();
  const search = root && root.querySelector('#notebook-search');
  if (search) search.value = '';
  renderAll();
  announceResult();
  if (search) {
    try {
      search.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

async function refresh() {
  const token = ++state.loadToken;
  const firstLoad = !state.loaded;
  if (firstLoad) {
    state.loading = true;
    renderAll();
  }
  const lib = library();
  const rows = lib && Array.isArray(lib.books) ? lib.books.slice() : state.rows;
  const notes = await loadNotesMap();
  const loaded = await loadEntries(rows, notes);
  if (token !== state.loadToken) return;
  state.rows = rows;
  state.notes = notes;
  state.entries = loaded.entries;
  state.unreadable = loaded.unreadable;
  state.loaded = true;
  state.loading = false;

  if (state.bookFilter && !state.entries.some((e) => e.sha === state.bookFilter)) state.bookFilter = '';
  const tags = notebookTags();
  if (state.activeTag && !tags.includes(state.activeTag)) state.activeTag = '';
  if (state.activeColour && !notebookColours().some((c) => c.key === state.activeColour)) state.activeColour = '';
  if (state.activeCollection && !notebookCollections().some((c) => c.id === state.activeCollection)) {
    state.activeCollection = '';
  }
  const statuses = notebookStatuses();
  if (state.activeStatus && !statuses.includes(state.activeStatus)) state.activeStatus = '';
  if (state.activeFavourite && !notebookHasFavourite()) state.activeFavourite = false;
  renderAll();
}

function bindEvents() {
  if (state.bound) return;
  const root = rootEl();
  if (!root) return;
  state.bound = true;

  const search = root.querySelector('#notebook-search');
  if (search) {
    search.addEventListener('input', () => {
      state.query = search.value || '';
      state.page = 1;
      renderActiveSummary();
      renderList();
      scheduleResultAnnounce();
    });
  }
  const searchClear = root.querySelector('#notebook-search-clear');
  if (searchClear) {
    searchClear.addEventListener('click', () => {
      state.query = '';
      if (search) {
        search.value = '';
        search.focus();
      }
      renderAll();
      announceResult();
    });
  }
  const clear = root.querySelector('#notebook-clear-filters');
  if (clear) clear.addEventListener('click', clearAllFilters);

  const moreBtn = document.getElementById('notebook-tags-more');
  if (moreBtn) {
    moreBtn.addEventListener('click', () => {
      state.tagsExpanded = !state.tagsExpanded;
      renderFilters();
      if (moreBtn && isVisible(moreBtn)) moreBtn.focus();
      else {
        const host = root.querySelector('[data-notebook-tags] .nb-chip');
        if (host) host.focus();
      }
    });
  }
}

function isVisible(node) {
  if (!node || node.hidden) return false;
  const r = node.getBoundingClientRect();
  return r.width > 1 && r.height > 1;
}

function init() {
  bindEvents();
  window.addEventListener('gutter:view-changed', (event) => {
    const view = event && event.detail ? event.detail.view : '';
    if (view === 'notebook') refresh();
  });
  window.addEventListener('gutter:show-notebook', () => refresh());
  window.addEventListener('gutter:tags-changed', () => {
    if (isShown()) refresh();
  });
  window.addEventListener('gutter:shelf-changed', () => {
    if (isShown()) refresh();
  });
  window.addEventListener('gutter:organisation-changed', () => {
    if (isShown()) refresh();
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init, { once: true });
} else {
  init();
}

export default { refresh, open: () => refresh() };
