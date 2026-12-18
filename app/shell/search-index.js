// One in-memory derived search index for the shelf and Quick find.
// Rebuilt only when the library/organisation/metadata revision changes, never
// on each keystroke, so filtering 500+ books stays within one frame.

import * as org from '../library/organisation.js';

export function fold(value) {
  return String(value == null ? '' : value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

const FIELD_ALIASES = new Map([
  ['title', 'title'],
  ['author', 'author'],
  ['by', 'author'],
  ['tag', 'tags'],
  ['tags', 'tags'],
  ['collection', 'collections'],
  ['collections', 'collections'],
  ['series', 'series'],
  ['publisher', 'publisher'],
  ['subject', 'subjects'],
  ['subjects', 'subjects'],
  ['status', 'status'],
  ['favourite', 'favourite'],
  ['favorite', 'favourite'],
]);

const FIELD_WORDS = 'title author tag tags collection collections series publisher subject subjects status favourite reading finished not started';

let index = null;
let dirty = true;

export function invalidateSearchIndex() {
  dirty = true;
}

function buildEntry(book) {
  const title = org.effectiveTitle(book);
  const author = org.effectiveAuthor(book);
  const tags = org.tagsOf(book);
  const cols = org.collectionsOf(book).map((c) => c.name);
  const series = org.effectiveSeries(book);
  const seriesText = series ? `${series.name} ${series.index != null ? series.index : ''}` : '';
  const publisher = org.effectivePublisher(book);
  const subjects = org.effectiveSubjects(book);
  const description = org.effectiveDescription(book);
  const status = org.statusLabel(org.statusOf(book));
  const favourite = org.isFavourite(book) ? 'favourite' : '';
  const fields = {
    title: fold(`${title} ${FIELD_WORDS}`),
    author: fold(`${author} ${FIELD_WORDS}`),
    tags: fold(`${tags.join(' ')} ${FIELD_WORDS}`),
    collections: fold(`${cols.join(' ')} ${FIELD_WORDS}`),
    series: fold(`${seriesText} ${FIELD_WORDS}`),
    publisher: fold(`${publisher} ${FIELD_WORDS}`),
    subjects: fold(`${subjects.join(' ')} ${FIELD_WORDS}`),
    status: fold(`${status} ${favourite} ${FIELD_WORDS}`),
    favourite: fold(`${favourite} ${FIELD_WORDS}`),
  };
  const hay = fold(
    [
      title,
      author,
      ...tags,
      ...cols,
      seriesText,
      publisher,
      ...subjects,
      description,
      status,
      favourite,
      FIELD_WORDS,
    ].join(' ')
  );
  return {
    sha: book.sha256,
    book,
    title,
    author,
    tags,
    collections: org.collectionsOf(book),
    collectionNames: cols,
    series,
    publisher,
    subjects,
    description,
    status,
    favourite: Boolean(favourite),
    fields,
    hay,
  };
}

export function ensureSearchIndex(rowsOverride) {
  if (!dirty && index) return index;
  const rows = Array.isArray(rowsOverride)
    ? rowsOverride
    : globalThis.__gutterLibrary && Array.isArray(globalThis.__gutterLibrary.books)
      ? globalThis.__gutterLibrary.books
      : [];
  const entries = new Map();
  const tagSet = new Set();
  const collectionSet = new Map();
  for (const book of rows) {
    if (!book || !book.sha256) continue;
    const entry = buildEntry(book);
    entries.set(book.sha256, entry);
    for (const tag of entry.tags) tagSet.add(tag);
    for (const col of entry.collections) if (!collectionSet.has(col.id)) collectionSet.set(col.id, col);
  }
  const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
  index = {
    entries,
    rows,
    tags: [...tagSet].sort((a, b) => collator.compare(a, b)),
    collections: [...collectionSet.values()].sort((a, b) => collator.compare(a.name, b.name)),
  };
  dirty = false;
  return index;
}

export function indexEntryFor(sha) {
  const idx = ensureSearchIndex();
  return idx.entries.get(sha) || null;
}

export function queryTokens(foldedQuery) {
  return String(foldedQuery || '')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

export function entryMatches(entry, foldedQuery, filters) {
  if (!entry) return false;
  if (filters) {
    if (filters.status && org.statusOf(entry.book) !== filters.status) return false;
    if (filters.favourite && !entry.favourite) return false;
    if (filters.collection && !entry.collections.some((c) => c.id === filters.collection)) return false;
    if (filters.tag && !entry.tags.includes(filters.tag)) return false;
  }
  if (!foldedQuery) return true;
  const tokens = queryTokens(foldedQuery);
  if (!tokens.length) return true;
  let field = '';
  let rest = tokens;
  if (tokens.length > 1 && FIELD_ALIASES.has(tokens[0])) {
    field = FIELD_ALIASES.get(tokens[0]);
    rest = tokens.slice(1);
  }
  if (field && rest.length) {
    const fieldHay = entry.fields[field] || '';
    if (rest.every((t) => fieldHay.includes(t))) return true;
  }
  return tokens.every((t) => entry.hay.includes(t));
}

export function filterBooks(rows, foldedQuery, filters) {
  if (!foldedQuery && (!filters || (!filters.status && !filters.favourite && !filters.collection && !filters.tag))) {
    return rows.slice();
  }
  const idx = ensureSearchIndex(rows);
  const out = [];
  for (const book of rows) {
    const entry = idx.entries.get(book.sha256);
    if (entryMatches(entry, foldedQuery, filters)) out.push(book);
  }
  return out;
}

export function searchBooks(foldedQuery) {
  const idx = ensureSearchIndex();
  const out = [];
  for (const book of idx.rows) {
    const entry = idx.entries.get(book.sha256);
    if (entryMatches(entry, foldedQuery, null)) out.push(entry);
  }
  return out;
}

export function facets() {
  const idx = ensureSearchIndex();
  return { tags: idx.tags, collections: idx.collections };
}

export function highlightTokens(query) {
  const tokens = queryTokens(fold(query));
  return tokens.filter((t) => !FIELD_ALIASES.has(t) || tokens.length === 1);
}

export function appendHighlighted(parent, text, query) {
  const raw = String(text == null ? '' : text);
  const tokens = highlightTokens(query)
    .filter((t) => t.length >= 1)
    .sort((a, b) => b.length - a.length);
  if (!tokens.length) {
    parent.textContent = raw;
    return;
  }
  const lower = fold(raw);
  // Map folded indices back approximately by walking the original string; for
  // plain ASCII/Latin text folding preserves length apart from accents, so use
  // a simple case-insensitive search fallback on the raw text.
  const rawLower = raw.toLowerCase();
  const marks = [];
  for (const token of tokens) {
    let from = 0;
    while (from < rawLower.length) {
      const idx = rawLower.indexOf(token, from);
      if (idx < 0) break;
      if (fold(raw.slice(idx, idx + token.length)) === token) {
        marks.push([idx, idx + token.length]);
      }
      from = idx + Math.max(1, token.length);
    }
  }
  if (!marks.length) {
    parent.textContent = raw;
    return;
  }
  marks.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged = [];
  for (const m of marks) {
    const last = merged[merged.length - 1];
    if (last && m[0] <= last[1]) last[1] = Math.max(last[1], m[1]);
    else merged.push([m[0], m[1]]);
  }
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) parent.append(document.createTextNode(raw.slice(cursor, start)));
    const mark = document.createElement('mark');
    mark.className = 'qf-hit';
    mark.textContent = raw.slice(start, end);
    parent.append(mark);
    cursor = end;
  }
  if (cursor < raw.length) parent.append(document.createTextNode(raw.slice(cursor)));
  void lower;
}

export default {
  ensureSearchIndex,
  filterBooks,
  searchBooks,
  facets,
  invalidateSearchIndex,
  indexEntryFor,
  appendHighlighted,
  fold,
};
