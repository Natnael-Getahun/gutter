// The library's own organisation layer.
//
// Everything a reader decides about their library, including reading status, favourites,
// collections, title/author overrides and the chosen shelf view/sort, lives in
// ONE atomic document under OPFS (`organisation/state.json`), keyed by the
// book's content sha256.  It is deliberately separate from the immutable book
// rows (packages/library only serialises a fixed set of fields) and separate
// from `row.tags`, which stay the existing sync/notebook tag source.
//
// Canonical EPUB facts (title, author, language, cover) remain on the library
// row; overrides layer over them and never overwrite the file.  If the
// organisation document is missing we simply start with defaults; if it is
// unreadable we keep the shelf usable from the library rows and say so plainly.
// A failed save rolls the in-memory change back, so the UI never claims a
// change that was not stored.

import { readText, writeTextAtomic, listAll, remove } from '../../packages/store/opfs-store.js';
import { factsFor } from './book-metadata.js';

export const ORG_DIR = 'organisation';
export const ORG_NAME = 'state.json';
export const ORG_FORMAT = 'gutter-organisation/1';
export const COVER_DIR = 'custom-covers';
export const COVER_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

export const STATUSES = ['not-started', 'reading', 'finished'];
export const SORTS = ['added', 'read', 'title', 'author', 'progress', 'status'];
export const VIEWS = ['grid', 'list'];

const SHA_RE = /^[a-f0-9]{64}$/;

const ORG_SCHEMA_VERSION = 2;
const ORG_DOC_KEYS = new Set(['format', 'version', 'schema_version', 'updated_at', 'preferences', 'collections', 'entries']);
const ORG_ENTRY_KEYS = new Set([
  'status', 'favourite', 'collections', 'titleOverride', 'authorOverride', 'seriesOverride',
  'seriesIndexOverride', 'publisherOverride', 'descriptionOverride', 'coverOverride', 'lastReadAt',
]);

function cloneExtra(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function copyExtras(target, source, knownKeys) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return target;
  for (const key of Object.keys(source)) {
    if (knownKeys && knownKeys.has(key)) continue;
    if (Object.prototype.hasOwnProperty.call(target, key)) continue;
    target[key] = cloneExtra(source[key]);
  }
  return target;
}

function defaultState() {
  return {
    format: ORG_FORMAT,
    version: 1,
    schema_version: ORG_SCHEMA_VERSION,
    updated_at: '',
    preferences: { view: 'grid', sort: 'added' },
    collections: [],
    entries: {},
  };
}

let state = defaultState();
const localSyncHints = { fields: new Map(), prefs: new Set() };
function markFieldHint(sha, field) {
  if (!sha || !field) return;
  if (!localSyncHints.fields.has(sha)) localSyncHints.fields.set(sha, new Set());
  localSyncHints.fields.get(sha).add(field);
}
function markPrefHint(key) {
  if (key === 'view') localSyncHints.prefs.add('shelf.view');
  else if (key === 'sort') localSyncHints.prefs.add('shelf.sort');
}
export function takeLocalSyncHints() {
  const fields = {};
  for (const [sha, set] of localSyncHints.fields) if (set.size) fields[sha] = [...set];
  const prefs = [...localSyncHints.prefs];
  localSyncHints.fields.clear();
  localSyncHints.prefs.clear();
  return { fields, prefs };
}
let loaded = false;
let loadPromise = null;
let corrupt = false;
let lastNotice = '';
let futureDoc = false;
let reconcileStatus = { removed: 0, invalid: 0, invalidKeys: [] };
let saveQueue = Promise.resolve();

function nowIso() {
  return new Date().toISOString();
}

function emit(name, detail) {
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(name, { detail: detail || {} }));
    }
  } catch {
    /* an old browser still renders in place */
  }
}

export function isInternalLabel(raw) {
  const s = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (!s) return true;
  if (/[\\/]/.test(s)) return true;
  if (/^[0-9a-f]{16,}$/i.test(s)) return true;
  if (/^[^\s]+\.(x?html?|xml|opf|ncx|css|svg|js|mjs|json|txt|ttf|otf|woff2?|png|jpe?g|gif|webp|bmp|avif)$/i.test(s)) {
    return true;
  }
  return false;
}

export function normaliseSpace(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

/** A human chapter label, or '' when the spine only carries a file name. */
export function humanChapterLabel(raw) {
  const s = normaliseSpace(raw);
  return isInternalLabel(s) ? '' : s;
}

export function safeTitle(book) {
  const raw = normaliseSpace(book && book.title);
  return raw && !isInternalLabel(raw) ? raw : 'Untitled';
}

export function safeAuthor(book) {
  const raw = normaliseSpace(book && book.author);
  if (!raw || /^unknown author$/i.test(raw) || /^undefined$/i.test(raw)) return 'Anonymous';
  if (isInternalLabel(raw)) return 'Anonymous';
  return raw;
}

function cleanStatus(value) {
  return value === 'reading' || value === 'finished' ? value : 'not-started';
}

function cleanCoverOverride(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const sha = typeof raw.sha256 === 'string' && SHA_RE.test(raw.sha256) ? raw.sha256 : '';
  if (!sha) return null;
  const media = typeof raw.media_type === 'string' && COVER_TYPES.includes(raw.media_type) ? raw.media_type : '';
  if (!media) return null;
  const size = Number(raw.size);
  return {
    sha256: sha,
    media_type: media,
    size: Number.isFinite(size) && size >= 0 ? Math.round(size) : 0,
    uploaded_at: typeof raw.uploaded_at === 'string' ? raw.uploaded_at : '',
  };
}

function cleanSeriesIndexOverride(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 10000) return null;
  return Math.round(n * 1000) / 1000;
}

function cleanEntry(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const collections = Array.isArray(source.collections)
    ? [...new Set(source.collections.filter((id) => typeof id === 'string' && id))]
    : [];
  const out = {
    status: source.status === 'reading' || source.status === 'finished' ? source.status : null,
    favourite: Boolean(source.favourite),
    collections,
    titleOverride: typeof source.titleOverride === 'string' ? normaliseSpace(source.titleOverride) : '',
    authorOverride: typeof source.authorOverride === 'string' ? normaliseSpace(source.authorOverride) : '',
    seriesOverride: typeof source.seriesOverride === 'string' ? normaliseSpace(source.seriesOverride) : '',
    seriesIndexOverride: cleanSeriesIndexOverride(source.seriesIndexOverride),
    publisherOverride: typeof source.publisherOverride === 'string' ? normaliseSpace(source.publisherOverride) : '',
    descriptionOverride: typeof source.descriptionOverride === 'string' ? String(source.descriptionOverride).replace(/\r\n?/g, '\n').trim() : '',
    coverOverride: cleanCoverOverride(source.coverOverride),
    lastReadAt: typeof source.lastReadAt === 'string' ? source.lastReadAt : '',
  };
  return copyExtras(out, source, ORG_ENTRY_KEYS);
}

function cleanCollection(raw, index) {
  if (!raw || typeof raw !== 'object') return null;
  const name = normaliseSpace(raw.name);
  if (!name) return null;
  const id = typeof raw.id === 'string' && raw.id ? raw.id : `col-${index + 1}`;
  const out = { id, name, created_at: typeof raw.created_at === 'string' ? raw.created_at : '' };
  return copyExtras(out, raw, new Set(['id', 'name', 'created_at']));
}

function normaliseDocument(parsed) {
  const out = defaultState();
  if (!parsed || typeof parsed !== 'object') return { doc: out, invalid: 0, invalidKeys: [] };
  let invalid = 0;
  const invalidKeys = [];
  if (parsed.preferences && typeof parsed.preferences === 'object' && !Array.isArray(parsed.preferences)) {
    for (const [key, value] of Object.entries(parsed.preferences)) {
      if (key === 'view' || key === 'sort') continue;
      out.preferences[key] = cloneExtra(value);
    }
    out.preferences.view = VIEWS.includes(parsed.preferences.view) ? parsed.preferences.view : 'grid';
    out.preferences.sort = SORTS.includes(parsed.preferences.sort) ? parsed.preferences.sort : 'added';
  }
  if (Array.isArray(parsed.collections)) {
    const seenId = new Set();
    const seenName = new Set();
    for (let i = 0; i < parsed.collections.length; i++) {
      const c = cleanCollection(parsed.collections[i], i);
      if (!c || seenId.has(c.id) || seenName.has(c.name.toLowerCase())) {
        if (c) invalid += 1;
        continue;
      }
      seenId.add(c.id);
      seenName.add(c.name.toLowerCase());
      out.collections.push(c);
    }
  }
  if (parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)) {
    const validCols = new Set(out.collections.map((c) => c.id));
    for (const [key, value] of Object.entries(parsed.entries)) {
      if (!SHA_RE.test(key) || !value || typeof value !== 'object') {
        invalid += 1;
        if (invalidKeys.length < 8) invalidKeys.push(key);
        continue;
      }
      const entry = cleanEntry(value);
      entry.collections = entry.collections.filter((id) => validCols.has(id));
      out.entries[key] = entry;
    }
  }
  if (typeof parsed.updated_at === 'string') out.updated_at = parsed.updated_at;
  if (parsed.version !== undefined) out.version = cloneExtra(parsed.version);
  out.schema_version = ORG_SCHEMA_VERSION;
  copyExtras(out, parsed, ORG_DOC_KEYS);
  return { doc: out, invalid, invalidKeys };
}

async function readDocument() {
  let raw = null;
  try {
    raw = await readText(ORG_DIR, ORG_NAME);
  } catch {
    raw = undefined;
  }
  if (raw === null) {
    corrupt = false;
    return defaultState();
  }
  if (raw === undefined) {
    corrupt = true;
    lastNotice = 'Your saved organisation details could not be opened. The shelf is usable with plain defaults and nothing in your library was changed.';
    return defaultState();
  }
  if (!String(raw).trim()) {
    return defaultState();
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    corrupt = true;
    lastNotice = 'Your saved organisation details could not be read, so the shelf opened with plain defaults. Your books are unchanged; changing status, tags or collections will save a fresh copy.';
    return defaultState();
  }
  if (!parsed || typeof parsed !== 'object' || (parsed.format && parsed.format !== ORG_FORMAT)) {
    corrupt = true;
    lastNotice = 'Your saved organisation details had an unknown shape, so the shelf opened with plain defaults. Your books are unchanged.';
    return defaultState();
  }
  if (Number.isFinite(Number(parsed.schema_version)) && Number(parsed.schema_version) > 2) {
    futureDoc = true;
    corrupt = false;
    lastNotice = '';
    return defaultState();
  }
  const result = normaliseDocument(parsed);
  corrupt = false;
  if (result.invalid > 0) {
    reconcileStatus.invalid = result.invalid;
    reconcileStatus.invalidKeys = result.invalidKeys;
    lastNotice = `Some saved organisation details were not usable and were ignored (${result.invalid} ${result.invalid === 1 ? 'record' : 'records'}). Your books, tags and other details are unchanged.`;
  }
  return result.doc;
}

export async function loadOrganisation() {
  if (loaded) return state;
  if (!loadPromise) {
    loadPromise = (async () => {
      const doc = await readDocument();
      state = doc;
      loaded = true;
      return state;
    })();
  }
  return loadPromise;
}

export function organisationState() {
  return state;
}

export function isOrganisationCorrupt() {
  return corrupt;
}

export function organisationNotice() {
  return lastNotice;
}

export function reconcileInfo() {
  return reconcileStatus;
}

export function organisationReady() {
  return loaded;
}

async function persist(next, message) {
  if (futureDoc) return { ok: false, message: 'Saved organisation details are from a newer version of Gutter and were left untouched.' };
  const previous = state;
  state = next;
  next.updated_at = nowIso();
  try {
    const payload = JSON.stringify(next);
    saveQueue = saveQueue.catch(() => {}).then(() => writeTextAtomic(ORG_DIR, ORG_NAME, payload));
    await saveQueue;
    corrupt = false;
    lastNotice = '';
    emit('gutter:organisation-changed', { source: 'save' });
    return { ok: true, message: message || '' };
  } catch {
    state = previous;
    const text =
      'That change could not be saved on this device, so it was not kept. Your library and files were left as they were.';
    return { ok: false, message: text };
  }
}

function cloneState(doc = state) {
  return JSON.parse(JSON.stringify(doc));
}

function entryOf(doc, sha, create = false) {
  if (!sha) return null;
  if (!doc.entries[sha]) {
    if (!create) return null;
    doc.entries[sha] = cleanEntry({});
  }
  return doc.entries[sha];
}

function effectiveCollectionsFrom(doc, entry) {
  if (!entry) return [];
  const byId = new Map(doc.collections.map((c) => [c.id, c]));
  return entry.collections.map((id) => byId.get(id)).filter(Boolean);
}

// ------------------------------------------------------------- shared resolver

export function entryFor(bookOrSha) {
  const sha = typeof bookOrSha === 'string' ? bookOrSha : bookOrSha && bookOrSha.sha256;
  const entry = entryOf(state, sha, false);
  return entry ? { ...entry, collections: entry.collections.slice() } : cleanEntry({});
}

export function fileTitle(book) {
  const facts = book && factsFor(book.sha256);
  const fromFile = facts && facts.title && !isInternalLabel(facts.title) ? normaliseSpace(facts.title) : '';
  return fromFile || safeTitle(book);
}

export function fileAuthor(book) {
  const facts = book && factsFor(book.sha256);
  const fromFile = facts && facts.author && !isInternalLabel(facts.author) ? normaliseSpace(facts.author) : '';
  return fromFile || safeAuthor(book);
}

function fileFacts(book) {
  return (book && factsFor(book.sha256)) || null;
}

function positiveSeriesNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 1000) / 1000;
}

function baseSeriesFor(book) {
  const facts = fileFacts(book);
  if (!facts || !facts.series || !facts.series.name) {
    return { name: '', index: null, total: null };
  }
  return {
    name: normaliseSpace(facts.series.name),
    index: positiveSeriesNumber(facts.series.index),
    total: positiveSeriesNumber(facts.series.total),
  };
}

export function effectiveTitle(book) {
  const entry = book ? entryOf(state, book.sha256, false) : null;
  if (entry && entry.titleOverride) return entry.titleOverride;
  return fileTitle(book);
}

export function effectiveAuthor(book) {
  const entry = book ? entryOf(state, book.sha256, false) : null;
  if (entry && entry.authorOverride) return entry.authorOverride;
  return fileAuthor(book);
}

export function effectiveSeries(book) {
  const entry = book ? entryOf(state, book.sha256, false) : null;
  const base = baseSeriesFor(book);
  const name = entry && entry.seriesOverride ? entry.seriesOverride : base.name;
  if (!name) return null;
  let index = base.index;
  if (entry && entry.seriesIndexOverride != null) {
    // An index override applies to the shown series; when the series name was
    // changed away from the file's series, an unedited index has no meaning.
    if (!entry.seriesOverride || entry.seriesOverride.toLowerCase() === base.name.toLowerCase()) {
      index = entry.seriesIndexOverride;
    } else {
      index = entry.seriesIndexOverride;
    }
  } else if (entry && entry.seriesOverride && entry.seriesOverride.toLowerCase() !== base.name.toLowerCase()) {
    index = null;
  }
  const total = !entry || !entry.seriesOverride || entry.seriesOverride.toLowerCase() === base.name.toLowerCase() ? base.total : null;
  const nameOrigin = entry && entry.seriesOverride ? 'edited' : 'file';
  const indexOverride = entry && entry.seriesIndexOverride != null;
  const indexOrigin = indexOverride ? 'edited' : index != null ? 'file' : 'none';
  return {
    name,
    index,
    total,
    origin: { name: nameOrigin, index: indexOrigin },
    edited: Boolean(entry && (entry.seriesOverride || entry.seriesIndexOverride != null)),
  };
}

export function effectivePublisher(book) {
  const entry = book ? entryOf(state, book.sha256, false) : null;
  if (entry && entry.publisherOverride) return entry.publisherOverride;
  const facts = fileFacts(book);
  return (facts && facts.publisher && normaliseSpace(facts.publisher)) || '';
}

export function effectiveDescription(book) {
  const entry = book ? entryOf(state, book.sha256, false) : null;
  if (entry && entry.descriptionOverride) return entry.descriptionOverride;
  const facts = fileFacts(book);
  return (facts && facts.description) || '';
}

export function effectiveSubjects(book) {
  const facts = fileFacts(book);
  return facts && Array.isArray(facts.subjects) ? facts.subjects.slice() : [];
}

export function effectiveIdentifiers(book) {
  const facts = fileFacts(book);
  return facts && Array.isArray(facts.identifiers) ? facts.identifiers.map((i) => ({ ...i })) : [];
}

export function effectiveLanguage(book) {
  const facts = fileFacts(book);
  return (facts && facts.language) || (book && book.language) || '';
}

export function effectivePublicationDate(book) {
  const facts = fileFacts(book);
  return (facts && facts.dateDisplay) || '';
}

export function effectiveOpfVersion(book) {
  const facts = fileFacts(book);
  return (facts && facts.opfVersion) || '';
}

export function effectiveCreators(book) {
  const facts = fileFacts(book);
  if (facts && Array.isArray(facts.creators) && facts.creators.length) return facts.creators.map((c) => ({ ...c }));
  const name = fileAuthor(book);
  return name && name !== 'Anonymous' ? [{ name, role: '' }] : [];
}

export function effectiveCover(book) {
  const entry = book ? entryOf(state, book.sha256, false) : null;
  if (entry && entry.coverOverride) {
    return {
      kind: 'custom',
      sha256: entry.coverOverride.sha256,
      media_type: entry.coverOverride.media_type,
      size: entry.coverOverride.size,
      dir: COVER_DIR,
    };
  }
  if (book && book.cover && book.cover.sha256) {
    return {
      kind: 'file',
      sha256: book.cover.sha256,
      media_type: book.cover.media_type || 'image/jpeg',
      size: book.cover.size || 0,
      dir: 'covers',
    };
  }
  return { kind: 'plate', sha256: '', media_type: '', size: 0, dir: '' };
}

export function metadataOrigin(book) {
  const entry = book ? entryOf(state, book.sha256, false) : null;
  const e = entry || cleanEntry({});
  const seriesEdited = Boolean(e.seriesOverride || e.seriesIndexOverride != null);
  return {
    title: e.titleOverride ? 'edited' : 'file',
    author: e.authorOverride ? 'edited' : 'file',
    series: seriesEdited ? 'edited' : 'file',
    seriesName: e.seriesOverride ? 'edited' : 'file',
    seriesIndex: e.seriesIndexOverride != null ? 'edited' : 'file',
    publisher: e.publisherOverride ? 'edited' : 'file',
    description: e.descriptionOverride ? 'edited' : 'file',
    cover: e.coverOverride ? 'custom' : book && book.cover && book.cover.sha256 ? 'file' : 'none',
    edited: Boolean(
      e.titleOverride ||
        e.authorOverride ||
        e.seriesOverride ||
        e.seriesIndexOverride != null ||
        e.publisherOverride ||
        e.descriptionOverride
    ),
    hasAnyOverride: Boolean(
      e.titleOverride ||
        e.authorOverride ||
        e.seriesOverride ||
        e.seriesIndexOverride != null ||
        e.publisherOverride ||
        e.descriptionOverride ||
        e.coverOverride
    ),
  };
}

/** Normalised organisation document from an arbitrary object (for previews). */
export function normaliseOrganisation(raw) {
  return normaliseDocument(raw);
}

export function statusOf(book) {
  const entry = book ? entryOf(state, book.sha256, false) : null;
  return cleanStatus(entry && entry.status);
}

export function statusLabel(status) {
  if (status === 'reading') return 'Reading';
  if (status === 'finished') return 'Finished';
  return 'Not started';
}

export function isFavourite(bookOrSha) {
  const sha = typeof bookOrSha === 'string' ? bookOrSha : bookOrSha && bookOrSha.sha256;
  const entry = entryOf(state, sha, false);
  return Boolean(entry && entry.favourite);
}

export function tagsOf(book) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(book && book.tags) ? book.tags : []) {
    const tag = normaliseSpace(raw);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

export function collectionsOf(bookOrSha) {
  const sha = typeof bookOrSha === 'string' ? bookOrSha : bookOrSha && bookOrSha.sha256;
  const entry = entryOf(state, sha, false);
  return effectiveCollectionsFrom(state, entry);
}

export function allCollections() {
  return state.collections.map((c) => ({ ...c }));
}

export function collectionCount(id) {
  let count = 0;
  for (const entry of Object.values(state.entries)) {
    if (entry && entry.collections.includes(id)) count += 1;
  }
  return count;
}

export function lastReadAt(bookOrSha) {
  const sha = typeof bookOrSha === 'string' ? bookOrSha : bookOrSha && bookOrSha.sha256;
  const entry = entryOf(state, sha, false);
  return (entry && entry.lastReadAt) || '';
}

export function progressFor(book) {
  const locator = book && book.position && book.position.locator;
  if (!locator || !Number.isInteger(locator.spine_index)) return 'Not started';
  const spine = Array.isArray(book && book.spine) ? book.spine : [];
  const entry = spine[locator.spine_index];
  if (!entry) return 'Not started';
  const label = humanChapterLabel(entry.label);
  if (label) return label;
  return `Chapter ${locator.spine_index + 1}`;
}

export function progressPercent(book) {
  const position = book && book.position;
  if (!position || !position.locator || !Number.isInteger(position.locator.spine_index)) return null;
  if (Number.isFinite(position.percent)) {
    return Math.max(0, Math.min(100, Math.round(position.percent <= 1 ? position.percent * 100 : position.percent)));
  }
  const spine = Array.isArray(book && book.spine) ? book.spine : [];
  if (!spine.length) return null;
  const idx = Math.max(0, Math.min(spine.length - 1, position.locator.spine_index));
  return Math.round(((idx + 1) / spine.length) * 100);
}

export function hasPosition(book) {
  const locator = book && book.position && book.position.locator;
  return Boolean(locator && Number.isInteger(locator.spine_index));
}

// --------------------------------------------------------------- mutations

function fail(message) {
  return { ok: false, message };
}

export async function setStatus(sha, status) {
  if (!SHA_RE.test(String(sha || ''))) return fail('That book could not be found.');
  const clean = status === 'reading' || status === 'finished' ? status : null;
  const next = cloneState();
  const entry = entryOf(next, sha, true);
  entry.status = clean;
  markFieldHint(sha, 'status');
  const result = await persist(next, clean ? `Marked as ${statusLabel(clean)}.` : 'Marked as Not started.');
  return result;
}

export async function setFavourite(sha, value) {
  if (!SHA_RE.test(String(sha || ''))) return fail('That book could not be found.');
  const next = cloneState();
  const entry = entryOf(next, sha, true);
  entry.favourite = Boolean(value);
  markFieldHint(sha, 'favourite');
  return persist(next, entry.favourite ? 'Added to favourites.' : 'Removed from favourites.');
}

const DESCRIPTION_LIMIT = 4000;

function fieldError(field, message) {
  return { ok: false, field, errors: { [field]: message }, message };
}

export async function editMetadata(sha, patch) {
  if (!SHA_RE.test(String(sha || ''))) return fail('That book could not be found.');
  const book = findBook(sha);
  const facts = book ? factsFor(book.sha256) : null;
  const source = patch && typeof patch === 'object' ? patch : {};
  const has = (key) => Object.prototype.hasOwnProperty.call(source, key);
  const current = entryOf(state, sha, false) || cleanEntry({});
  const next = cloneState();
  const entry = entryOf(next, sha, true);

  const baseTitle = book ? fileTitle(book) : '';
  const baseAuthor = book ? fileAuthor(book) : '';
  const baseSeries = book ? baseSeriesFor(book) : { name: '', index: null, total: null };
  const basePublisher = (facts && facts.publisher && normaliseSpace(facts.publisher)) || '';
  const baseDescription = (facts && facts.description) || '';

  const title = has('title') ? normaliseSpace(source.title) : current.titleOverride || baseTitle;
  const author = has('author') ? normaliseSpace(source.author) : current.authorOverride || baseAuthor;
  if (!title) return fieldError('title', 'A book needs a title. Enter one, then save again.');
  if (title.length > 200) return fieldError('title', 'That title is too long. Keep it under 200 characters.');
  if (isInternalLabel(title)) return fieldError('title', 'Use a readable title, not a file name.');
  if (author.length > 160) return fieldError('author', 'That author name is too long. Keep it under 160 characters.');
  if (author && isInternalLabel(author)) return fieldError('author', 'Use a readable author name, not a file name.');

  let seriesName;
  if (has('series')) seriesName = normaliseSpace(source.series);
  else if (current.seriesOverride) seriesName = current.seriesOverride;
  else seriesName = baseSeries.name;
  if (seriesName.length > 160) return fieldError('series', 'That series name is too long. Keep it under 160 characters.');
  if (seriesName && isInternalLabel(seriesName)) return fieldError('series', 'Use a readable series name, not a file name.');

  let seriesIndex = null;
  if (has('seriesNumber')) {
    const raw = source.seriesNumber;
    if (raw == null || String(raw).trim() === '') seriesIndex = null;
    else {
      const n = Number(String(raw).trim());
      if (!Number.isFinite(n) || n <= 0 || n > 10000) {
        return fieldError('seriesNumber', 'Series number must be a positive number, or blank.');
      }
      seriesIndex = Math.round(n * 1000) / 1000;
    }
  } else if (has('seriesIndex')) {
    const raw = source.seriesIndex;
    if (raw == null || raw === '') seriesIndex = null;
    else {
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0 || n > 10000) return fieldError('seriesIndex', 'Series number must be a positive number, or blank.');
      seriesIndex = Math.round(n * 1000) / 1000;
    }
  } else {
    seriesIndex = current.seriesIndexOverride != null ? current.seriesIndexOverride : null;
  }
  if (seriesIndex != null && !seriesName) {
    return fieldError('seriesNumber', 'Enter the series name along with its number.');
  }

  const publisher = has('publisher') ? normaliseSpace(source.publisher) : current.publisherOverride || basePublisher;
  if (publisher.length > 160) return fieldError('publisher', 'That publisher name is too long. Keep it under 160 characters.');
  if (publisher && isInternalLabel(publisher)) return fieldError('publisher', 'Use a readable publisher name, not a file name.');

  let description = has('description') ? String(source.description == null ? '' : source.description) : current.descriptionOverride || baseDescription;
  description = description.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  if (description.length > DESCRIPTION_LIMIT) {
    return fieldError('description', `That description is too long. Keep it under ${DESCRIPTION_LIMIT} characters.`);
  }

  entry.titleOverride = title && title !== baseTitle ? title : '';
  entry.authorOverride = author && author !== baseAuthor ? author : '';
  entry.seriesOverride = seriesName && seriesName !== baseSeries.name ? seriesName : '';
  const baseIndex = baseSeries.index;
  if (seriesIndex == null) entry.seriesIndexOverride = null;
  else if (baseIndex != null && Math.abs(seriesIndex - baseIndex) < 0.0001 && seriesName === baseSeries.name) {
    entry.seriesIndexOverride = null;
  } else entry.seriesIndexOverride = seriesIndex;
  entry.publisherOverride = publisher && publisher !== basePublisher ? publisher : '';
  entry.descriptionOverride = description && description !== baseDescription ? description : '';
  if (has('title')) markFieldHint(sha, 'titleOverride');
  if (has('author')) markFieldHint(sha, 'authorOverride');
  if (has('series') || has('seriesNumber') || has('seriesIndex')) {
    markFieldHint(sha, 'seriesOverride');
    markFieldHint(sha, 'seriesIndexOverride');
  }
  if (has('publisher')) markFieldHint(sha, 'publisherOverride');
  if (has('description')) markFieldHint(sha, 'descriptionOverride');

  const result = await persist(next, 'Saved the book record.');
  if (!result.ok) return result;
  return { ok: true, message: result.message };
}

function clearField(entry, field) {
  if (field === 'title') entry.titleOverride = '';
  else if (field === 'author') entry.authorOverride = '';
  else if (field === 'series') {
    entry.seriesOverride = '';
    entry.seriesIndexOverride = null;
  } else if (field === 'seriesName') entry.seriesOverride = '';
  else if (field === 'seriesIndex') entry.seriesIndexOverride = null;
  else if (field === 'publisher') entry.publisherOverride = '';
  else if (field === 'description') entry.descriptionOverride = '';
}

export async function resetMetadataField(sha, field) {
  if (!SHA_RE.test(String(sha || ''))) return fail('That book could not be found.');
  const allowed = ['title', 'author', 'series', 'seriesName', 'seriesIndex', 'publisher', 'description'];
  if (!allowed.includes(field)) return fail('That field could not be reset.');
  const next = cloneState();
  const entry = entryOf(next, sha, false);
  if (!entry) return { ok: true, message: 'This field already shows the value from its file.' };
  const before = JSON.stringify(entry);
  clearField(entry, field);
  if (field === 'title') markFieldHint(sha, 'titleOverride');
  else if (field === 'author') markFieldHint(sha, 'authorOverride');
  else if (field === 'series' || field === 'seriesName' || field === 'seriesIndex') {
    markFieldHint(sha, 'seriesOverride');
    markFieldHint(sha, 'seriesIndexOverride');
  } else if (field === 'publisher') markFieldHint(sha, 'publisherOverride');
  else if (field === 'description') markFieldHint(sha, 'descriptionOverride');
  if (JSON.stringify(entry) === before) {
    return { ok: true, message: 'This field already shows the value from its file.' };
  }
  const result = await persist(next, 'Restored this field from the file.');
  return result.ok ? { ok: true, message: 'Restored this field from the file.' } : result;
}

export async function resetMetadata(sha) {
  if (!SHA_RE.test(String(sha || ''))) return fail('That book could not be found.');
  const next = cloneState();
  const entry = entryOf(next, sha, false);
  if (
    !entry ||
    (!entry.titleOverride &&
      !entry.authorOverride &&
      !entry.seriesOverride &&
      entry.seriesIndexOverride == null &&
      !entry.publisherOverride &&
      !entry.descriptionOverride)
  ) {
    return { ok: true, message: 'This book already shows the record from its file.' };
  }
  entry.titleOverride = '';
  entry.authorOverride = '';
  entry.seriesOverride = '';
  entry.seriesIndexOverride = null;
  entry.publisherOverride = '';
  entry.descriptionOverride = '';
  for (const f of ['titleOverride','authorOverride','seriesOverride','seriesIndexOverride','publisherOverride','descriptionOverride']) markFieldHint(sha, f);
  return persist(next, 'Restored the book record from the file. Tags, collections, status and cover were not changed.');
}

export async function setCoverOverride(sha, override) {
  if (!SHA_RE.test(String(sha || ''))) return fail('That book could not be found.');
  const clean = cleanCoverOverride(override);
  if (!clean) return fail('That cover could not be kept on this device.');
  const next = cloneState();
  const entry = entryOf(next, sha, true);
  entry.coverOverride = { ...clean, uploaded_at: nowIso() };
  markFieldHint(sha, 'coverOverride');
  return persist(next, 'Changed the cover for this book on this device.');
}

export async function clearCoverOverride(sha) {
  if (!SHA_RE.test(String(sha || ''))) return fail('That book could not be found.');
  const next = cloneState();
  const entry = entryOf(next, sha, false);
  if (!entry || !entry.coverOverride) return { ok: true, message: 'This book already shows the cover from its file.' };
  const previousSha = entry.coverOverride.sha256;
  entry.coverOverride = null;
  markFieldHint(sha, 'coverOverride');
  const result = await persist(next, 'Restored the cover from the file.');
  return { ...result, removedCoverSha: previousSha };
}

export function coveredCoverShas() {
  const set = new Set();
  for (const entry of Object.values(state.entries)) {
    if (entry && entry.coverOverride && entry.coverOverride.sha256) set.add(entry.coverOverride.sha256);
  }
  return set;
}

export async function cleanupOrphanCovers() {
  // If the saved organisation document could not be read, we do not know which
  // custom covers are still referenced; never delete covers in that state.
  if (corrupt) return 0;
  try {
    const referenced = coveredCoverShas();
    const files = await listAll();
    let removed = 0;
    for (const file of files) {
      if (!file.path.startsWith(`${COVER_DIR}/`)) continue;
      if (referenced.has(file.name)) continue;
      if (await remove(COVER_DIR, file.name)) removed += 1;
    }
    return removed;
  } catch {
    return 0;
  }
}

export async function createCollection(rawName, opts = {}) {
  const name = normaliseSpace(rawName);
  if (!name) return fail('Name a collection first.');
  if (name.length > 80) return fail('That collection name is too long. Keep it under 80 characters.');
  if (isInternalLabel(name)) return fail('Use a readable collection name, not a file name.');
  const lower = name.toLowerCase();
  if (state.collections.some((c) => c.name.toLowerCase() === lower)) {
    return fail(`A collection called “${name}” already exists.`);
  }
  const next = cloneState();
  const id = `col-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  next.collections.push({ id, name, created_at: nowIso() });
  if (opts.sha && SHA_RE.test(String(opts.sha))) {
    const entry = entryOf(next, opts.sha, true);
    if (!entry.collections.includes(id)) entry.collections.push(id);
  }
  const result = await persist(next, `Created collection “${name}”.`);
  return { ...result, collection: result.ok ? { id, name } : null };
}

export async function renameCollection(id, rawName) {
  const name = normaliseSpace(rawName);
  if (!name) return fail('Name the collection first.');
  if (name.length > 80) return fail('That collection name is too long. Keep it under 80 characters.');
  if (isInternalLabel(name)) return fail('Use a readable collection name, not a file name.');
  const target = state.collections.find((c) => c.id === id);
  if (!target) return fail('That collection could not be found.');
  const lower = name.toLowerCase();
  if (state.collections.some((c) => c.id !== id && c.name.toLowerCase() === lower)) {
    return fail(`A collection called “${name}” already exists.`);
  }
  if (target.name === name) return { ok: true, message: 'The collection name is unchanged.' };
  const next = cloneState();
  const nextTarget = next.collections.find((c) => c.id === id);
  nextTarget.name = name;
  return persist(next, `Renamed the collection to “${name}”.`);
}

export async function deleteCollection(id) {
  const target = state.collections.find((c) => c.id === id);
  if (!target) return fail('That collection could not be found.');
  const next = cloneState();
  next.collections = next.collections.filter((c) => c.id !== id);
  let changedBooks = 0;
  for (const entry of Object.values(next.entries)) {
    if (!entry || !Array.isArray(entry.collections)) continue;
    if (entry.collections.includes(id)) {
      entry.collections = entry.collections.filter((cid) => cid !== id);
      changedBooks += 1;
    }
  }
  const result = await persist(
    next,
    `Deleted collection “${target.name}”. Books and tags were not deleted${changedBooks ? `; ${changedBooks} ${changedBooks === 1 ? 'book was' : 'books were'} taken out of it` : ''}.`
  );
  return { ...result, removedFrom: changedBooks };
}

export async function setBookCollection(sha, collectionId, member) {
  if (!SHA_RE.test(String(sha || ''))) return fail('That book could not be found.');
  if (!state.collections.some((c) => c.id === collectionId)) return fail('That collection could not be found.');
  const next = cloneState();
  const entry = entryOf(next, sha, true);
  const has = entry.collections.includes(collectionId);
  if (member && !has) entry.collections.push(collectionId);
  if (!member && has) entry.collections = entry.collections.filter((id) => id !== collectionId);
  return persist(next, member ? 'Added the book to the collection.' : 'Took the book out of the collection.');
}

export async function setPreferences(patch) {
  const next = cloneState();
  if (patch && VIEWS.includes(patch.view)) {
    next.preferences.view = patch.view;
    markPrefHint('view');
  }
  if (patch && SORTS.includes(patch.sort)) {
    next.preferences.sort = patch.sort;
    markPrefHint('sort');
  }
  return persist(next, '');
}

export async function noteRead(sha) {
  if (!SHA_RE.test(String(sha || ''))) return;
  const next = cloneState();
  const entry = entryOf(next, sha, true);
  entry.lastReadAt = nowIso();
  try {
    await persist(next, '');
  } catch {
    /* opening a book never fails because the recency note could not be stored */
  }
}

export async function setBulkStatus(shas, status) {
  const list = (Array.isArray(shas) ? shas : []).filter((sha) => SHA_RE.test(String(sha || '')));
  if (!list.length) return fail('Select at least one book first.');
  const clean = status === 'reading' || status === 'finished' ? status : null;
  const next = cloneState();
  for (const sha of list) {
    const entry = entryOf(next, sha, true);
    entry.status = clean;
  }
  for (const sha of list) markFieldHint(sha, 'status');
  const result = await persist(next, `Marked ${list.length} ${list.length === 1 ? 'book' : 'books'} as ${statusLabel(clean)}.`);
  return { ...result, count: list.length };
}

export async function setBulkFavourite(shas, value) {
  const list = (Array.isArray(shas) ? shas : []).filter((sha) => SHA_RE.test(String(sha || '')));
  if (!list.length) return fail('Select at least one book first.');
  const next = cloneState();
  for (const sha of list) {
    entryOf(next, sha, true).favourite = Boolean(value);
    markFieldHint(sha, 'favourite');
  }
  const result = await persist(
    next,
    `${value ? 'Added' : 'Removed'} ${list.length} ${list.length === 1 ? 'book' : 'books'} ${value ? 'to' : 'from'} favourites.`
  );
  return { ...result, count: list.length };
}

export async function setBulkCollection(shas, collectionId) {
  const list = (Array.isArray(shas) ? shas : []).filter((sha) => SHA_RE.test(String(sha || '')));
  if (!list.length) return fail('Select at least one book first.');
  if (!state.collections.some((c) => c.id === collectionId)) return fail('Choose a collection first.');
  const col = state.collections.find((c) => c.id === collectionId);
  const next = cloneState();
  for (const sha of list) {
    const entry = entryOf(next, sha, true);
    if (!entry.collections.includes(collectionId)) entry.collections.push(collectionId);
  }
  const result = await persist(
    next,
    `Added ${list.length} ${list.length === 1 ? 'book' : 'books'} to “${col.name}”.`
  );
  return { ...result, count: list.length };
}

export async function setBulkTag(shas, rawTag) {
  const tag = normaliseSpace(rawTag);
  if (!tag) return fail('Write a tag first.');
  if (tag.length > 80) return fail('That tag is too long. Keep it under 80 characters.');
  if (isInternalLabel(tag)) return fail('Use a readable tag, not a file name.');
  const list = (Array.isArray(shas) ? shas : []).filter((sha) => SHA_RE.test(String(sha || '')));
  if (!list.length) return fail('Select at least one book first.');
  const lib = typeof globalThis !== 'undefined' ? globalThis.__gutterLibrary : null;
  if (!lib || !Array.isArray(lib.books)) return fail('Your library is not ready yet.');
  const backups = new Map();
  let changed = 0;
  for (const sha of list) {
    const row = lib.get(sha);
    if (!row) continue;
    const current = tagsOf(row);
    backups.set(row, Array.isArray(row.tags) ? row.tags.slice() : []);
    if (!current.includes(tag)) {
      row.tags = [...current, tag];
      changed += 1;
    }
  }
  if (!changed) return { ok: true, message: `Every selected book already has the tag “${tag}”.`, count: 0 };
  try {
    await lib.save();
  } catch {
    for (const [row, tags] of backups) row.tags = tags;
    return fail('That tag could not be saved on this device, so it was not added.');
  }
  emit('gutter:tags-changed', { sha: '' });
  return { ok: true, message: `Added the tag “${tag}” to ${changed} ${changed === 1 ? 'book' : 'books'}.`, count: changed };
}

export async function removeEntryForBook(sha) {
  if (!SHA_RE.test(String(sha || ''))) return { ok: true };
  if (!state.entries[sha]) return { ok: true };
  const next = cloneState();
  delete next.entries[sha];
  return persist(next, '');
}

function findBook(sha) {
  const lib = typeof globalThis !== 'undefined' ? globalThis.__gutterLibrary : null;
  return lib && typeof lib.get === 'function' ? lib.get(sha) : null;
}

/**
 * Align the organisation document with the rows that actually exist.  Entries
 * for books that were removed are dropped; collections stay (an empty
 * collection is a designed state).  A save only happens when something
 * changed.
 */
export async function reconcileOrganisation(books) {
  await loadOrganisation();
  const rows = Array.isArray(books) ? books : [];
  const valid = new Set(rows.map((b) => b && b.sha256).filter((sha) => SHA_RE.test(String(sha || ''))));
  const next = cloneState();
  const validCols = new Set(next.collections.map((c) => c.id));
  let removed = 0;
  for (const sha of Object.keys(next.entries)) {
    if (!valid.has(sha)) {
      delete next.entries[sha];
      removed += 1;
    } else {
      const entry = next.entries[sha];
      const kept = entry.collections.filter((id) => validCols.has(id));
      if (kept.length !== entry.collections.length) entry.collections = kept;
    }
  }
  reconcileStatus.removed = removed;
  if (!removed) return { ok: true, removed: 0 };
  const result = await persist(next, '');
  return { ...result, removed };
}

// ------------------------------------------------------------ export / import

export function exportOrganisation() {
  return {
    format: ORG_FORMAT,
    version: 1,
    schema_version: ORG_SCHEMA_VERSION,
    exported_at: nowIso(),
    preferences: { ...state.preferences },
    collections: state.collections.map((c) => ({ ...c })),
    entries: Object.fromEntries(
      Object.entries(state.entries).map(([sha, entry]) => [sha, { ...entry, collections: entry.collections.slice() }])
    ),
  };
}

export async function importOrganisation(incoming, acceptedShas, opts = {}) {
  await loadOrganisation();
  const summary = {
    collectionsAdded: 0,
    entriesRestored: 0,
    entriesMerged: 0,
    entriesReplaced: 0,
    skippedEntries: 0,
    ignored: false,
  };
  if (!incoming || typeof incoming !== 'object') {
    summary.ignored = true;
    return { ok: true, summary, message: 'That file carried no organisation details.' };
  }
  if (incoming.format && incoming.format !== ORG_FORMAT) {
    summary.ignored = true;
    return { ok: true, summary, message: 'That file carried organisation details in an unknown format, so they were skipped.' };
  }
  const accepted = new Set(
    (Array.isArray(acceptedShas) ? acceptedShas : []).filter((sha) => SHA_RE.test(String(sha || '')))
  );
  const mode = opts && opts.mode === 'use-backup' ? 'use-backup' : 'merge';
  const next = cloneState();
  const cleanIncoming = normaliseDocument(incoming);
  const byName = new Map(next.collections.map((c) => [c.name.toLowerCase(), c]));
  const byId = new Map(next.collections.map((c) => [c.id, c]));
  const idMap = new Map();
  for (const col of cleanIncoming.doc.collections) {
    let match = byId.get(col.id) || byName.get(col.name.toLowerCase());
    if (!match) {
      match = { id: col.id, name: col.name, created_at: col.created_at || nowIso() };
      next.collections.push(match);
      byId.set(match.id, match);
      byName.set(match.name.toLowerCase(), match);
      summary.collectionsAdded += 1;
    }
    idMap.set(col.id, match.id);
  }
  if (cleanIncoming.doc.preferences) {
    // Imported preferences only fill a fresh default; local choices win.
    if (next.preferences.view === 'grid' && next.preferences.sort === 'added') {
      next.preferences.view = cleanIncoming.doc.preferences.view;
      next.preferences.sort = cleanIncoming.doc.preferences.sort;
    }
  }
  for (const [sha, rawEntry] of Object.entries(cleanIncoming.doc.entries)) {
    if (!accepted.has(sha)) {
      summary.skippedEntries += 1;
      continue;
    }
    const entry = cleanEntry(rawEntry);
    entry.collections = entry.collections
      .map((id) => (idMap.get(id) || (byId.get(id) ? id : null)))
      .filter(Boolean);
    const existing = next.entries[sha];
    if (!existing) {
      next.entries[sha] = entry;
      summary.entriesRestored += 1;
      continue;
    }
    if (mode === 'use-backup') {
      const before = JSON.stringify(existing);
      existing.status = entry.status;
      existing.favourite = entry.favourite;
      existing.titleOverride = entry.titleOverride;
      existing.authorOverride = entry.authorOverride;
      existing.seriesOverride = entry.seriesOverride;
      existing.seriesIndexOverride = entry.seriesIndexOverride;
      existing.publisherOverride = entry.publisherOverride;
      existing.descriptionOverride = entry.descriptionOverride;
      if (entry.coverOverride) existing.coverOverride = entry.coverOverride;
      existing.collections = entry.collections.slice();
      if (JSON.stringify(existing) !== before) summary.entriesReplaced += 1;
      continue;
    }
    // Default: existing local judgement wins; incoming fills empty fields and
    // unions shelves.
    let merged = false;
    if (!existing.status && entry.status) {
      existing.status = entry.status;
      merged = true;
    }
    if (!existing.favourite && entry.favourite) {
      existing.favourite = true;
      merged = true;
    }
    for (const key of ['titleOverride', 'authorOverride', 'seriesOverride', 'publisherOverride', 'descriptionOverride']) {
      if (!existing[key] && entry[key]) {
        existing[key] = entry[key];
        merged = true;
      }
    }
    if (existing.seriesIndexOverride == null && entry.seriesIndexOverride != null) {
      existing.seriesIndexOverride = entry.seriesIndexOverride;
      merged = true;
    }
    if (!existing.coverOverride && entry.coverOverride) {
      existing.coverOverride = { ...entry.coverOverride };
      merged = true;
    }
    for (const id of entry.collections) {
      if (!existing.collections.includes(id)) {
        existing.collections.push(id);
        merged = true;
      }
    }
    if (merged) summary.entriesMerged += 1;
  }
  const changed =
    summary.collectionsAdded > 0 ||
    summary.entriesRestored > 0 ||
    summary.entriesMerged > 0 ||
    summary.entriesReplaced > 0 ||
    JSON.stringify(next.preferences) !== JSON.stringify(state.preferences);
  if (!changed) {
    return {
      ok: true,
      summary,
      changed: false,
      message: summary.skippedEntries
        ? `No new organisation details were applied; ${summary.skippedEntries} ${summary.skippedEntries === 1 ? 'saved detail was' : 'saved details were'} for books not in this import.`
        : 'No organisation details needed to change.',
    };
  }
  const result = await persist(next, '');
  if (!result.ok) return { ok: false, summary, message: result.message };
  const parts = [];
  if (summary.collectionsAdded) parts.push(`added ${summary.collectionsAdded} ${summary.collectionsAdded === 1 ? 'collection' : 'collections'}`);
  if (summary.entriesRestored) parts.push(`restored organisation details for ${summary.entriesRestored} ${summary.entriesRestored === 1 ? 'book' : 'books'}`);
  if (summary.entriesMerged) parts.push(`merged details for ${summary.entriesMerged} ${summary.entriesMerged === 1 ? 'book' : 'books'}`);
  if (summary.entriesReplaced) parts.push(`used backup details for ${summary.entriesReplaced} ${summary.entriesReplaced === 1 ? 'book' : 'books'}`);
  if (summary.skippedEntries) parts.push(`skipped ${summary.skippedEntries} ${summary.skippedEntries === 1 ? 'detail' : 'details'} for books not in this import`);
  return { ok: true, summary, changed: true, message: `Organisation: ${parts.join('; ')}.` };
}

export async function replaceOrganisationDocument(input) {
  await loadOrganisation();
  const clean = normaliseDocument(input).doc;
  const previous = state;
  const result = await persist(clean, '');
  if (!result.ok) {
    state = previous;
    return result;
  }
  return { ok: true };
}

export async function applyOrganisationDocument(input) {
  return replaceOrganisationDocument(input);
}

export function organisationSummary(books) {
  const rows = Array.isArray(books) ? books : [];
  let reading = 0;
  let finished = 0;
  let favourites = 0;
  let edited = 0;
  let customCovers = 0;
  for (const book of rows) {
    const status = statusOf(book);
    if (status === 'reading') reading += 1;
    else if (status === 'finished') finished += 1;
    if (isFavourite(book)) favourites += 1;
    if (metadataOrigin(book).edited) edited += 1;
    if (effectiveCover(book).kind === 'custom') customCovers += 1;
  }
  return {
    collections: state.collections.length,
    reading,
    finished,
    favourites,
    edited,
    customCovers,
    tagged: rows.filter((b) => tagsOf(b).length > 0).length,
  };
}

/** Test/automation seam: the raw document, read-only copy. */
export function organisationJSON() {
  return cloneState();
}
