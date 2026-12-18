// Device-local Recently removed journal (`gutter-trash/1`).
//
// Moving a book to Recently removed snapshots everything the reader made for
// it (EPUB bytes, covers, library row, organisation entry, metadata record,
// marks, notes, reading history, reading-page bookmarks/reading-books and
// recent-item state) into content-addressed blobs under `trash/blobs/` plus a
// journal at `trash/state.json`.  Restore verifies every kept file before it
// writes anything; purge is explicit and only frees that entry's unreferenced
// kept bytes.  Trash files are written directly (outside the committed store
// manifest) so boot recovery and migration never rewrite or restore them, and
// so the journal stays byte-identical across reloads.

import {
  readBytes,
  readText,
  writeTextAtomic,
  writeStaged,
  remove,
  listAll,
  beginTransaction,
  commitTransaction,
} from '../../packages/store/opfs-store.js';
import { sha256Hex } from '../../packages/epub/epub.js';
import * as org from './organisation.js';
import * as metadata from './book-metadata.js';
import * as history from './reading-history.js';

export const TRASH_FORMAT = 'gutter-trash/1';
export const TRASH_SCHEMA_VERSION = 2;
export const TRASH_DIR = 'trash';
export const TRASH_JOURNAL = 'state.json';
export const TRASH_BLOBS_DIR = 'trash/blobs';
export const SOURCES = ['removed-here', 'removed-elsewhere', 'import-undo'];

const SHA_RE = /^[a-f0-9]{64}$/;
const ENC = new TextEncoder();
const DEC = new TextDecoder('utf-8');

function clone(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function nowIso() {
  return new Date().toISOString();
}

function libraryApi() {
  return typeof globalThis !== 'undefined' ? globalThis.__gutterLibrary || null : null;
}

function emptyJournal() {
  return { format: TRASH_FORMAT, schema_version: TRASH_SCHEMA_VERSION, entries: [] };
}

// --------------------------------------------------------------- raw OPFS

async function rootDir() {
  return navigator.storage.getDirectory();
}

async function readLogicalBytes(path) {
  const parts = String(path || '').split('/').filter(Boolean);
  const name = parts.pop();
  if (!name) return null;
  try {
    let d = await rootDir();
    for (const part of parts) d = await d.getDirectoryHandle(part, { create: false });
    const fh = await d.getFileHandle(name, { create: false });
    return new Uint8Array(await (await fh.getFile()).arrayBuffer());
  } catch (e) {
    if (e && (e.name === 'NotFoundError' || e.name === 'TypeMismatchError')) return null;
    return null;
  }
}

async function readLogicalText(path) {
  const bytes = await readLogicalBytes(path);
  return bytes ? DEC.decode(bytes) : null;
}

async function writeLogicalBytes(path, data) {
  const parts = String(path || '').split('/').filter(Boolean);
  const name = parts.pop();
  if (!name) throw new Error('a path is needed');
  let d = await rootDir();
  for (const part of parts) d = await d.getDirectoryHandle(part, { create: true });
  const fh = await d.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(data instanceof Uint8Array ? data : ENC.encode(String(data)));
  await w.close();
}

async function removeLogical(path) {
  const parts = String(path || '').split('/').filter(Boolean);
  const name = parts.pop();
  if (!name) return false;
  try {
    let d = await rootDir();
    for (const part of parts) d = await d.getDirectoryHandle(part, { create: false });
    await d.removeEntry(name);
    return true;
  } catch {
    return false;
  }
}

async function writeJournalFile(journal) {
  const text = JSON.stringify(journal);
  // Stage through the store's tmp/ area so a crash never leaves half a
  // journal, without committing it into the store generation manifest.
  await writeStaged(TRASH_DIR, TRASH_JOURNAL, 'trash-state.part', ENC.encode(text));
}

function blobPath(sha) {
  return `${TRASH_BLOBS_DIR}/${sha}`;
}

async function readBlob(sha) {
  if (!SHA_RE.test(String(sha || ''))) return null;
  return readLogicalBytes(blobPath(sha));
}

async function writeBlob(sha, bytes) {
  if (!SHA_RE.test(String(sha || '')) || !bytes) return;
  const existing = await readBlob(sha);
  if (existing && (await sha256Hex(existing)) === sha) return;
  await writeLogicalBytes(blobPath(sha), bytes);
}

// -------------------------------------------------------------- journal I/O

export async function readJournal() {
  let raw = null;
  try {
    raw = await readText(TRASH_DIR, TRASH_JOURNAL);
  } catch {
    raw = null;
  }
  if (raw == null) return { exists: false, doc: null, text: null };
  let doc = null;
  try {
    doc = JSON.parse(raw);
  } catch {
    doc = null;
  }
  return { exists: true, doc: doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : null, text: raw };
}

function entriesOf(journal) {
  if (!journal || typeof journal !== 'object') return [];
  const e = journal.entries;
  if (Array.isArray(e)) return e.filter((item) => item && typeof item === 'object');
  if (e && typeof e === 'object') return Object.values(e).filter((item) => item && typeof item === 'object');
  return [];
}

function setEntries(journal, entries) {
  if (journal && journal.entries && !Array.isArray(journal.entries) && typeof journal.entries === 'object') {
    const map = {};
    for (const entry of entries) {
      const key = entry && typeof entry.id === 'string' && entry.id ? entry.id : entry && entry.sha256;
      if (key) map[key] = entry;
    }
    journal.entries = map;
  } else {
    journal.entries = entries;
  }
  return journal;
}

function ensureJournalShape(journal) {
  const out = journal && typeof journal === 'object' && !Array.isArray(journal) ? { ...journal } : emptyJournal();
  if (out.format !== TRASH_FORMAT && !(out.journal && out.journal.format === TRASH_FORMAT)) out.format = TRASH_FORMAT;
  if (Number(out.schema_version) !== TRASH_SCHEMA_VERSION) out.schema_version = TRASH_SCHEMA_VERSION;
  if (!out.entries) out.entries = [];
  return out;
}

export async function getTrashEntries() {
  const { doc } = await readJournal();
  return entriesOf(doc).map(clone).sort(compareEntriesNewestFirst);
}

function compareEntriesNewestFirst(a, b) {
  const ta = Date.parse(a && a.removed_at ? a.removed_at : '') || 0;
  const tb = Date.parse(b && b.removed_at ? b.removed_at : '') || 0;
  if (ta !== tb) return tb - ta;
  const ia = String((a && a.id) || '');
  const ib = String((b && b.id) || '');
  return ia < ib ? 1 : ia > ib ? -1 : 0;
}

export function sourceLabel(source) {
  const value = String(source || '').toLowerCase();
  if (value === 'removed-here' || /removed[_ -]?here/.test(value)) return 'Removed here';
  if (value === 'removed-elsewhere' || /elsewhere|another device/.test(value)) return 'Removed on another device';
  if (value === 'import-undo' || /import[_ -]?undo|undo/.test(value)) return 'Removed by import undo';
  return 'Removed here';
}

function normaliseSource(source) {
  const value = String(source || '').toLowerCase();
  if (/elsewhere|another device/.test(value)) return 'removed-elsewhere';
  if (/import[_ -]?undo|undo/.test(value)) return 'import-undo';
  return 'removed-here';
}

export function entryTitle(entry) {
  const t =
    (entry && entry.orgEntry && entry.orgEntry.titleOverride) ||
    (entry && entry.row && entry.row.title) ||
    (entry && entry.title) ||
    '';
  const clean = org.normaliseSpace(t);
  return clean && !org.isInternalLabel(clean) ? clean : 'Untitled';
}

export function entryAuthor(entry) {
  const a =
    (entry && entry.orgEntry && entry.orgEntry.authorOverride) ||
    (entry && entry.row && entry.row.author) ||
    (entry && entry.author) ||
    '';
  const clean = org.normaliseSpace(a);
  return clean && !org.isInternalLabel(clean) ? clean : 'Anonymous';
}

function entryDisplayTitle(entry) {
  return entryTitle(entry);
}

// --------------------------------------------------------------- references

async function liveReferences(journal) {
  const refs = new Set();
  for (const entry of entriesOf(journal)) {
    if (!entry) continue;
    if (typeof entry.sha256 === 'string' && SHA_RE.test(entry.sha256)) refs.add(entry.sha256);
    if (entry.blobs && typeof entry.blobs === 'object') {
      for (const sha of Object.values(entry.blobs)) {
        if (typeof sha === 'string' && SHA_RE.test(sha)) refs.add(sha);
      }
    }
  }
  const lib = libraryApi();
  if (lib && Array.isArray(lib.books)) {
    for (const row of lib.books) {
      if (!row) continue;
      if (row.cover && typeof row.cover.sha256 === 'string' && SHA_RE.test(row.cover.sha256)) refs.add(row.cover.sha256);
    }
  }
  try {
    const orgDoc = org.organisationJSON();
    for (const entry of Object.values((orgDoc && orgDoc.entries) || {})) {
      const cov = entry && entry.coverOverride;
      if (cov && typeof cov.sha256 === 'string' && SHA_RE.test(cov.sha256)) refs.add(cov.sha256);
    }
  } catch {
    /* organisation is not loaded; entries still protect their own blobs */
  }
  return refs;
}

async function listTrashBlobs() {
  let files = [];
  try {
    files = await listAll();
  } catch {
    files = [];
  }
  return files
    .filter((f) => f.path.startsWith(`${TRASH_BLOBS_DIR}/`))
    .map((f) => ({ path: f.path, sha: f.name }));
}

async function deleteUnreferencedBlobs(journal) {
  const refs = await liveReferences(journal);
  const blobs = await listTrashBlobs();
  for (const blob of blobs) {
    if (!refs.has(blob.sha)) await removeLogical(blob.path);
  }
}

async function writeJournalAndCleanup(journal, { cleanup = true } = {}) {
  const shaped = ensureJournalShape(journal);
  if (cleanup) await deleteUnreferencedBlobs(shaped);
  await writeJournalFile(shaped);
  return shaped;
}

// ------------------------------------------------------------- verification

async function verifyEntryFiles(entry) {
  if (!entry || typeof entry !== 'object' || !entry.sha256 || !SHA_RE.test(entry.sha256)) {
    return { ok: false, reason: 'journal entry is missing its book identity' };
  }
  if (!entry.id || !entry.removed_at || !entry.source) {
    return { ok: false, reason: 'journal entry is incomplete' };
  }
  const blobs = entry.blobs && typeof entry.blobs === 'object' ? entry.blobs : { book: entry.sha256 };
  const bookSha = typeof blobs.book === 'string' && SHA_RE.test(blobs.book) ? blobs.book : entry.sha256;
  const bookBytes = await readBlob(bookSha);
  if (!bookBytes) return { ok: false, reason: 'the kept book file is missing' };
  if ((await sha256Hex(bookBytes)) !== bookSha || bookSha !== entry.sha256) {
    return { ok: false, reason: 'the kept book file failed its checksum check' };
  }
  for (const role of ['extractedCover', 'customCover']) {
    const sha = blobs[role];
    if (!sha) continue;
    if (typeof sha !== 'string' || !SHA_RE.test(sha)) return { ok: false, reason: `the kept ${role === 'customCover' ? 'custom cover' : 'cover'} reference is unreadable` };
    const bytes = await readBlob(sha);
    if (!bytes) return { ok: false, reason: `the kept ${role === 'customCover' ? 'custom cover' : 'cover'} file is missing` };
    if ((await sha256Hex(bytes)) !== sha) {
      return { ok: false, reason: `the kept ${role === 'customCover' ? 'custom cover' : 'cover'} file failed its checksum check` };
    }
  }
  const row = entry.row;
  if (!row || typeof row !== 'object' || row.sha256 !== entry.sha256 || !Array.isArray(row.spine)) {
    return { ok: false, reason: 'the kept book details are incomplete' };
  }
  return { ok: true, blobs, bookSha };
}

// --------------------------------------------------------------- snapshot / move

function annotationIdsFor(row, annotationsDoc) {
  const ids = new Set();
  for (const ann of Array.isArray(row && row.annotations) ? row.annotations : []) {
    if (ann && typeof ann.id === 'string' && ann.id) ids.add(ann.id);
  }
  const list = annotationsDoc && Array.isArray(annotationsDoc.annotations) ? annotationsDoc.annotations : [];
  for (const ann of list) {
    if (ann && typeof ann.id === 'string' && ann.id) ids.add(ann.id);
  }
  return ids;
}

export async function moveToTrash(sha, opts = {}) {
  if (!SHA_RE.test(String(sha || ''))) return { ok: false, code: 'missing-row', message: 'That book could not be found.' };
  const lib = libraryApi();
  const row = lib && typeof lib.get === 'function' ? lib.get(sha) : null;
  if (!row) return { ok: false, code: 'missing-row', message: 'That book could not be found on this shelf.' };
  const source = normaliseSource(opts.source || 'removed-here');

  let bookBytes = null;
  try {
    bookBytes = await readBytes('books', sha);
  } catch {
    bookBytes = null;
  }
  if (!bookBytes) return { ok: false, code: 'missing-bytes', message: 'The stored book file is missing, so it was not moved.' };
  if ((await sha256Hex(bookBytes)) !== sha) {
    return { ok: false, code: 'damaged-bytes', message: 'The stored book file no longer matches its fingerprint, so it was not moved.' };
  }

  await org.loadOrganisation().catch(() => {});
  await metadata.loadMetadata().catch(() => {});
  await history.loadHistory().catch(() => {});

  const orgDoc = org.organisationJSON();
  const orgEntry = orgDoc && orgDoc.entries ? clone(orgDoc.entries[sha] || null) : null;
  const orgCollections = [];
  if (orgEntry && Array.isArray(orgEntry.collections) && Array.isArray(orgDoc.collections)) {
    for (const col of orgDoc.collections) {
      if (col && orgEntry.collections.includes(col.id)) orgCollections.push(clone(col));
    }
  }

  const blobs = { book: sha };
  let extractedCoverBytes = null;
  if (row.cover && typeof row.cover.sha256 === 'string' && SHA_RE.test(row.cover.sha256)) {
    const bytes = await readBytes('covers', row.cover.sha256).catch(() => null);
    if (bytes && (await sha256Hex(bytes)) === row.cover.sha256) {
      blobs.extractedCover = row.cover.sha256;
      extractedCoverBytes = bytes;
    }
  }
  let customCoverBytes = null;
  const customCoverSha = orgEntry && orgEntry.coverOverride && typeof orgEntry.coverOverride.sha256 === 'string'
    ? orgEntry.coverOverride.sha256
    : '';
  if (customCoverSha && SHA_RE.test(customCoverSha)) {
    const bytes = await readBytes(org.COVER_DIR, customCoverSha).catch(() => null);
    if (bytes && (await sha256Hex(bytes)) === customCoverSha) {
      blobs.customCover = customCoverSha;
      customCoverBytes = bytes;
    }
  }

  // Annotations document (kept as raw JSON text so additive fields survive).
  let annotationsRaw = null;
  let annotationsDoc = null;
  try {
    annotationsRaw = await readText('annotations', `${sha}.json`);
    if (annotationsRaw != null && String(annotationsRaw).trim()) {
      try { annotationsDoc = JSON.parse(annotationsRaw); } catch { annotationsDoc = null; }
    }
  } catch {
    annotationsRaw = null;
  }

  // Notes tied to this book's annotation ids.
  let notesDoc = null;
  try {
    const raw = await readText('marginalia', 'notes.json');
    if (raw != null && String(raw).trim()) notesDoc = JSON.parse(raw);
  } catch {
    notesDoc = null;
  }
  const annIds = annotationIdsFor(row, annotationsDoc);
  const capturedNotes = [];
  if (notesDoc && Array.isArray(notesDoc.notes)) {
    for (const note of notesDoc.notes) {
      if (note && typeof note === 'object' && annIds.has(note.annotation_id)) capturedNotes.push(clone(note));
    }
  }

  // Reading-history sessions for this book.
  const histDoc = history.historyDocument();
  const capturedSessions = [];
  if (histDoc && Array.isArray(histDoc.sessions)) {
    for (const s of histDoc.sessions) {
      if (s && typeof s === 'object' && s.sha256 === sha) capturedSessions.push(clone(s));
    }
  }

  const metaDoc = metadata.metadataDocument();
  const metaRecord = metaDoc && metaDoc.records && metaDoc.records[sha] ? clone(metaDoc.records[sha]) : null;

  // Reading-page data documents (read/written as plain data, never app/read).
  let bookmarksDoc = null;
  let bookmarksPresent = false;
  let bookmarksValue = null;
  try {
    const raw = await readText('preferences', 'bookmarks.json');
    if (raw != null && String(raw).trim()) bookmarksDoc = JSON.parse(raw);
  } catch {
    bookmarksDoc = null;
  }
  if (bookmarksDoc && typeof bookmarksDoc === 'object' && !Array.isArray(bookmarksDoc) && Object.prototype.hasOwnProperty.call(bookmarksDoc, sha)) {
    bookmarksPresent = true;
    bookmarksValue = clone(bookmarksDoc[sha]);
  }
  let readingBooksDoc = null;
  let readingBooksPresent = false;
  let readingBooksValue = null;
  try {
    const raw = await readText('preferences', 'reading-books.json');
    if (raw != null && String(raw).trim()) readingBooksDoc = JSON.parse(raw);
  } catch {
    readingBooksDoc = null;
  }
  if (
    readingBooksDoc &&
    typeof readingBooksDoc === 'object' &&
    readingBooksDoc.books &&
    typeof readingBooksDoc.books === 'object' &&
    Object.prototype.hasOwnProperty.call(readingBooksDoc.books, sha)
  ) {
    readingBooksPresent = true;
    readingBooksValue = clone(readingBooksDoc.books[sha]);
  }
  let uiDoc = null;
  let uiItems = [];
  try {
    const raw = await readText('ui', 'state.json');
    if (raw != null && String(raw).trim()) uiDoc = JSON.parse(raw);
  } catch {
    uiDoc = null;
  }
  if (uiDoc && Array.isArray(uiDoc.recent)) {
    uiItems = uiDoc.recent
      .filter((r) => r && r.kind === 'book' && r.id === sha)
      .map((r) => clone(r));
  }

  const existing = await readJournal();
  const journal = ensureJournalShape(existing.doc ? clone(existing.doc) : emptyJournal());
  const previousEntries = entriesOf(journal);
  const oldSame = previousEntries.find((e) => e && e.sha256 === sha) || null;
  const knownKeys = new Set([
    'id', 'sha256', 'removed_at', 'source', 'stage', 'title', 'author', 'blobs', 'row', 'orgEntry',
    'orgCollections', 'metadataRecord', 'annotationsRaw', 'notes', 'historySessions', 'bookmarks',
    'readingBooks', 'uiRecent', 'displayTitle', 'displayAuthor',
  ]);
  const displayTitle = entryTitle({ orgEntry, row });
  const displayAuthor = entryAuthor({ orgEntry, row });
  const entry = {
    id: oldSame && oldSame.id ? oldSame.id : `trash-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    sha256: sha,
    removed_at: nowIso(),
    source,
    stage: 'removing',
    title: displayTitle,
    author: displayAuthor,
    displayTitle,
    displayAuthor,
    blobs,
    row: clone(row),
    orgEntry,
    orgCollections,
    metadataRecord: metaRecord,
    annotationsRaw,
    notes: clone(capturedNotes),
    historySessions: clone(capturedSessions),
    bookmarks: { present: bookmarksPresent, value: bookmarksValue },
    readingBooks: { present: readingBooksPresent, value: readingBooksValue },
    uiRecent: { present: Boolean(uiDoc), items: clone(uiItems) },
  };
  if (oldSame) {
    for (const key of Object.keys(oldSame)) {
      if (!knownKeys.has(key) && !(key in entry)) entry[key] = clone(oldSame[key]);
    }
  }
  const nextEntries = previousEntries.filter((e) => !(e && e.sha256 === sha));
  nextEntries.unshift(entry);
  setEntries(journal, nextEntries);
  const shaped = ensureJournalShape(journal);

  // 1. Durable snapshot: blobs first, then the journal entry.
  await writeBlob(sha, bookBytes);
  if (extractedCoverBytes && blobs.extractedCover) await writeBlob(blobs.extractedCover, extractedCoverBytes);
  if (customCoverBytes && blobs.customCover) await writeBlob(blobs.customCover, customCoverBytes);
  await writeJournalFile(shaped);

  // 2. Finish the local removal from the durable snapshot.
  await finishRemovalForEntry(entry);

  // 3. Mark the entry active (stage removed), preserving all other fields.
  await updateEntryStage(sha, 'removed');
  return { ok: true, status: 'removed', title: displayTitle, author: displayAuthor, entryId: entry.id };
}

async function updateEntryStage(sha, stage) {
  const { doc } = await readJournal();
  if (!doc) return false;
  const journal = ensureJournalShape(clone(doc));
  const entries = entriesOf(journal);
  let touched = false;
  for (const entry of entries) {
    if (entry && entry.sha256 === sha) {
      entry.stage = stage;
      touched = true;
    }
  }
  if (!touched) return false;
  setEntries(journal, entries);
  await writeJournalFile(ensureJournalShape(journal));
  return true;
}

async function finishRemovalForEntry(entry) {
  const lib = libraryApi();
  const sha = entry.sha256;
  const blobs = entry.blobs && typeof entry.blobs === 'object' ? entry.blobs : { book: sha };

  // Live docs.  Each step is idempotent and preserves additive/unknown fields.
  await org.loadOrganisation().catch(() => {});
  await metadata.loadMetadata().catch(() => {});
  await history.loadHistory().catch(() => {});

  // Notes tied to this book's annotation ids.
  try {
    const raw = await readText('marginalia', 'notes.json');
    if (raw != null && String(raw).trim()) {
      const doc = JSON.parse(raw);
      if (doc && Array.isArray(doc.notes)) {
        const ids = new Set();
        for (const n of Array.isArray(entry.notes) ? entry.notes : []) {
          if (n && typeof n.id === 'string') ids.add(n.id);
          if (n && typeof n.annotation_id === 'string') ids.add(`ann:${n.annotation_id}`);
        }
        const row = entry.row;
        let annDoc = null;
        try {
          const ar = await readText('annotations', `${sha}.json`);
          if (ar) annDoc = JSON.parse(ar);
        } catch {
          annDoc = null;
        }
        for (const id of annotationIdsFor(row, annDoc)) ids.add(`ann:${id}`);
        const kept = doc.notes.filter((n) => {
          if (!n || typeof n !== 'object') return true;
          if (typeof n.id === 'string' && ids.has(n.id)) return false;
          if (typeof n.annotation_id === 'string' && ids.has(`ann:${n.annotation_id}`)) return false;
          return true;
        });
        if (kept.length !== doc.notes.length) {
          const next = { ...doc, notes: kept };
          await writeTextAtomic('marginalia', 'notes.json', JSON.stringify(next));
        }
      }
    }
  } catch {
    /* leave the notes document untouched if it cannot be parsed */
  }

  // Reading-page data documents (plain data only).
  try {
    if (entry.bookmarks && entry.bookmarks.present) {
      const raw = await readText('preferences', 'bookmarks.json');
      if (raw != null && String(raw).trim()) {
        const doc = JSON.parse(raw);
        if (doc && typeof doc === 'object' && !Array.isArray(doc) && Object.prototype.hasOwnProperty.call(doc, sha)) {
          delete doc[sha];
          await writeTextAtomic('preferences', 'bookmarks.json', JSON.stringify(doc));
        }
      }
    }
  } catch {
    /* leave bookmarks untouched if unreadable */
  }
  try {
    if (entry.readingBooks && entry.readingBooks.present) {
      const raw = await readText('preferences', 'reading-books.json');
      if (raw != null && String(raw).trim()) {
        const doc = JSON.parse(raw);
        if (doc && doc.books && typeof doc.books === 'object' && Object.prototype.hasOwnProperty.call(doc.books, sha)) {
          delete doc.books[sha];
          await writeTextAtomic('preferences', 'reading-books.json', JSON.stringify(doc));
        }
      }
    }
  } catch {
    /* leave reading preferences untouched if unreadable */
  }
  try {
    const raw = await readText('ui', 'state.json');
    if (raw != null && String(raw).trim()) {
      const doc = JSON.parse(raw);
      if (doc && Array.isArray(doc.recent)) {
        const kept = doc.recent.filter((r) => !(r && r.kind === 'book' && r.id === sha));
        if (kept.length !== doc.recent.length) {
          const next = { ...doc, recent: kept };
          await writeTextAtomic('ui', 'state.json', JSON.stringify(next));
        }
      }
    }
  } catch {
    /* leave ui state untouched if unreadable */
  }

  // Organisation entry (collections keep their definitions).
  try {
    const currentOrg = org.organisationJSON();
    if (currentOrg && currentOrg.entries && Object.prototype.hasOwnProperty.call(currentOrg.entries, sha)) {
      const next = clone(currentOrg);
      delete next.entries[sha];
      await org.applyOrganisationDocument(next);
    }
  } catch {
    /* organisation stays readable */
  }

  // Metadata record.
  try {
    const currentMeta = metadata.metadataDocument();
    if (currentMeta && currentMeta.records && Object.prototype.hasOwnProperty.call(currentMeta.records, sha)) {
      const next = clone(currentMeta);
      delete next.records[sha];
      await metadata.applyMetadataDocument(next);
    }
  } catch {
    /* metadata cache stays readable */
  }

  // Reading history sessions for this book.
  try {
    const currentHist = history.historyDocument();
    if (currentHist && Array.isArray(currentHist.sessions)) {
      const kept = currentHist.sessions.filter((s) => !(s && s.sha256 === sha));
      if (kept.length !== currentHist.sessions.length) {
        const next = clone(currentHist);
        next.sessions = kept;
        await history.replaceHistoryDocument(next);
      }
    }
  } catch {
    /* reading history stays readable */
  }

  // Annotations document.
  try {
    const tx = await beginTransaction();
    await tx.remove(`annotations/${sha}.json`);
    await commitTransaction(tx);
  } catch {
    /* already absent */
  }

  // Live custom cover: keep it if any other live organisation entry uses it.
  try {
    const customSha = blobs.customCover;
    if (customSha && SHA_RE.test(customSha)) {
      const currentOrg = org.organisationJSON();
      const usedByOther = Object.entries((currentOrg && currentOrg.entries) || {}).some(
        ([otherSha, e]) => otherSha !== sha && e && e.coverOverride && e.coverOverride.sha256 === customSha
      );
      if (!usedByOther) await remove(org.COVER_DIR, customSha);
    }
  } catch {
    /* leave the custom cover file if it cannot be checked */
  }

  // Extracted cover: remove if no other shelf row uses it.
  try {
    const coverSha = blobs.extractedCover;
    if (coverSha && SHA_RE.test(coverSha) && lib && Array.isArray(lib.books)) {
      const shared = lib.books.some((b) => b && b.sha256 !== sha && b.cover && b.cover.sha256 === coverSha);
      if (!shared) await remove('covers', coverSha);
    }
  } catch {
    /* leave cover bytes if they cannot be checked */
  }

  // EPUB bytes and shelf row.
  try {
    await remove('books', sha);
  } catch {
    /* already absent */
  }
  if (lib && Array.isArray(lib.books)) {
    const at = lib.books.findIndex((b) => b && b.sha256 === sha);
    if (at >= 0) {
      lib.books.splice(at, 1);
      await lib.save();
    }
  }
}

// --------------------------------------------------------------- restore

async function restoreEntryInternal(entry, verification) {
  const lib = libraryApi();
  const sha = entry.sha256;
  const blobs = verification && verification.blobs ? verification.blobs : entry.blobs || { book: sha };
  const bookBytes = await readBlob(blobs.book || sha);
  if (!bookBytes) throw new Error('kept book file is missing');

  // Write book bytes through the staged store (atomic and hash-verified).
  await writeStaged('books', sha, 'book.part', bookBytes, sha);

  // Covers.
  if (blobs.extractedCover) {
    const bytes = await readBlob(blobs.extractedCover);
    if (bytes) await writeStaged('covers', blobs.extractedCover, 'cover.part', bytes, blobs.extractedCover);
  }
  if (blobs.customCover) {
    const bytes = await readBlob(blobs.customCover);
    if (bytes) await writeStaged(org.COVER_DIR, blobs.customCover, 'cover-part.part', bytes, blobs.customCover);
  }

  // Annotation document exactly as kept.
  if (entry.annotationsRaw != null) {
    await writeTextAtomic('annotations', `${sha}.json`, String(entry.annotationsRaw));
  }

  // Notes: merge by stable id, never duplicating.
  if (Array.isArray(entry.notes) && entry.notes.length) {
    let doc = null;
    try {
      const raw = await readText('marginalia', 'notes.json');
      if (raw != null && String(raw).trim()) doc = JSON.parse(raw);
    } catch {
      doc = null;
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      doc = { format: 'gutter-notes/1', schema_version: 2, notes: [] };
    }
    const notes = Array.isArray(doc.notes) ? doc.notes.slice() : [];
    const byId = new Map();
    notes.forEach((n, i) => { if (n && typeof n.id === 'string') byId.set(n.id, i); });
    for (const note of entry.notes) {
      if (!note || typeof note !== 'object') continue;
      if (typeof note.id === 'string' && byId.has(note.id)) {
        notes[byId.get(note.id)] = clone(note);
      } else {
        if (typeof note.id === 'string') byId.set(note.id, notes.length);
        notes.push(clone(note));
      }
    }
    const next = { ...doc, notes };
    await writeTextAtomic('marginalia', 'notes.json', JSON.stringify(next));
  }

  // Organisation entry + referenced collection definitions.
  if (entry.orgEntry && typeof entry.orgEntry === 'object') {
    await org.loadOrganisation().catch(() => {});
    const current = clone(org.organisationJSON());
    if (!Array.isArray(current.collections)) current.collections = [];
    for (const col of Array.isArray(entry.orgCollections) ? entry.orgCollections : []) {
      if (col && col.id && !current.collections.some((c) => c && c.id === col.id)) current.collections.push(clone(col));
    }
    if (!current.entries || typeof current.entries !== 'object') current.entries = {};
    current.entries[sha] = clone(entry.orgEntry);
    await org.applyOrganisationDocument(current);
  }

  // Metadata record.
  if (entry.metadataRecord && typeof entry.metadataRecord === 'object') {
    await metadata.loadMetadata().catch(() => {});
    const current = clone(metadata.metadataDocument());
    if (!current.records || typeof current.records !== 'object') current.records = {};
    current.records[sha] = clone(entry.metadataRecord);
    await metadata.applyMetadataDocument(current);
  }

  // Reading history sessions (merge by id, never duplicating).
  if (Array.isArray(entry.historySessions) && entry.historySessions.length) {
    await history.loadHistory().catch(() => {});
    const current = clone(history.historyDocument());
    const sessions = Array.isArray(current.sessions) ? current.sessions.slice() : [];
    const ids = new Set(sessions.map((s) => s && s.id).filter(Boolean));
    for (const session of entry.historySessions) {
      if (!session || typeof session !== 'object') continue;
      if (typeof session.id === 'string' && ids.has(session.id)) continue;
      if (typeof session.id === 'string') ids.add(session.id);
      sessions.push(clone(session));
    }
    current.sessions = sessions;
    await history.replaceHistoryDocument(current);
  }

  // Reading-page bookmarks map entry (preserve other books and unknown keys).
  if (entry.bookmarks && entry.bookmarks.present) {
    let doc = { format: 'gutter-bookmarks/1', schema_version: 2 };
    try {
      const raw = await readText('preferences', 'bookmarks.json');
      if (raw != null && String(raw).trim()) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) doc = parsed;
      }
    } catch {
      doc = { format: 'gutter-bookmarks/1', schema_version: 2 };
    }
    if (typeof doc.format !== 'string' || !doc.format) doc.format = 'gutter-bookmarks/1';
    if (!Number.isInteger(doc.schema_version) || doc.schema_version < 2) doc.schema_version = 2;
    doc[sha] = clone(entry.bookmarks.value);
    await writeTextAtomic('preferences', 'bookmarks.json', JSON.stringify(doc));
  }

  // Reading-page reading-books entry.
  if (entry.readingBooks && entry.readingBooks.present) {
    let doc = { format: 'gutter-reading-books/1', schema_version: 2, updated_at: Date.now(), books: {} };
    try {
      const raw = await readText('preferences', 'reading-books.json');
      if (raw != null && String(raw).trim()) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) doc = parsed;
      }
    } catch {
      doc = { format: 'gutter-reading-books/1', schema_version: 2, updated_at: Date.now(), books: {} };
    }
    if (typeof doc.format !== 'string' || !doc.format) doc.format = 'gutter-reading-books/1';
    if (!Number.isInteger(doc.schema_version) || doc.schema_version < 2) doc.schema_version = 2;
    if (!doc.books || typeof doc.books !== 'object' || Array.isArray(doc.books)) doc.books = {};
    doc.books[sha] = clone(entry.readingBooks.value);
    await writeTextAtomic('preferences', 'reading-books.json', JSON.stringify(doc));
  }

  // Saved recent items.
  if (entry.uiRecent && Array.isArray(entry.uiRecent.items) && entry.uiRecent.items.length) {
    let doc = null;
    try {
      const raw = await readText('ui', 'state.json');
      if (raw != null && String(raw).trim()) doc = JSON.parse(raw);
    } catch {
      doc = null;
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      doc = { format: 'gutter-ui/1', version: 1, schema_version: 2, recent: [] };
    }
    const recent = Array.isArray(doc.recent) ? doc.recent.slice() : [];
    const keyOf = (r) => `${r && r.kind}:${r && r.id}`;
    const existing = new Set(recent.map(keyOf));
    const add = entry.uiRecent.items.filter((r) => r && !existing.has(keyOf(r)));
    doc.recent = [...add.map(clone), ...recent];
    await writeTextAtomic('ui', 'state.json', JSON.stringify(doc));
  }

  // Library row (restored into the catalogue after the bytes are verified).
  if (lib && Array.isArray(lib.books)) {
    if (!lib.get(sha)) {
      const row = clone(entry.row);
      if (!row.sha256) row.sha256 = sha;
      if (!Array.isArray(row.tags)) row.tags = [];
      if (!Array.isArray(row.annotations)) row.annotations = [];
      if (!Array.isArray(row.spine)) row.spine = [];
      lib.books.push(row);
      await lib.save();
    }
  }
}

export async function restoreEntry(sha) {
  if (!SHA_RE.test(String(sha || ''))) return { ok: false, code: 'missing', message: 'That kept copy could not be found.' };
  const { doc } = await readJournal();
  if (!doc) return { ok: false, code: 'missing', message: 'There is no kept copy of that book waiting.' };
  const entries = entriesOf(doc);
  const entry = entries.find((e) => e && e.sha256 === sha);
  if (!entry) return { ok: false, code: 'missing', message: 'That kept copy is already gone.' };
  const title = entryTitle(entry);

  const verification = await verifyEntryFiles(entry);
  if (!verification.ok) {
    return {
      ok: false,
      code: 'damaged',
      title,
      message: `The kept copy of “${title}” could not be restored because ${verification.reason}. It was left unchanged in Recently removed so nothing is lost; you can still delete it permanently if you no longer need it.`,
    };
  }

  const lib = libraryApi();
  if (lib && typeof lib.get === 'function' && lib.get(sha)) {
    return {
      ok: false,
      code: 'collision',
      title,
      message: `“${title}” is already on your shelf. The existing book and the kept copy were left unchanged; restore was stopped so nothing is overwritten.`,
    };
  }

  // Mark restoring intent, then restore atomically-ordered data and clear the
  // entry only after every write succeeded.
  await updateEntryStage(sha, 'restoring');
  try {
    await restoreEntryInternal(entry, verification);
  } catch (e) {
    await updateEntryStage(sha, 'removed');
    return {
      ok: false,
      code: 'failed',
      title,
      message: `“${title}” could not be restored completely, so the kept copy was left in Recently removed and nothing was lost.`,
    };
  }
  const { doc: afterDoc } = await readJournal();
  if (afterDoc) {
    const journal = ensureJournalShape(clone(afterDoc));
    const remaining = entriesOf(journal).filter((e) => !(e && e.sha256 === sha));
    setEntries(journal, remaining);
    await writeJournalAndCleanup(journal);
  }
  return {
    ok: true,
    title,
    author: entryAuthor(entry),
    row: clone(entry.row || null),
    markers: { bookmarks: Boolean(entry.bookmarks && entry.bookmarks.present), readingBooks: Boolean(entry.readingBooks && entry.readingBooks.present) },
  };
}

// ---------------------------------------------------------------- purge

export async function purgeEntry(sha) {
  if (!SHA_RE.test(String(sha || ''))) return { ok: false, code: 'missing', message: 'That kept copy could not be found.' };
  const { doc } = await readJournal();
  if (!doc) return { ok: true, alreadyGone: true, message: 'That kept copy was already gone.' };
  const journal = ensureJournalShape(clone(doc));
  const entries = entriesOf(journal);
  const entry = entries.find((e) => e && e.sha256 === sha);
  if (!entry) return { ok: true, alreadyGone: true, message: 'That kept copy was already gone.' };
  const title = entryTitle(entry);
  const remaining = entries.filter((e) => !(e && e.sha256 === sha));
  setEntries(journal, remaining);
  await writeJournalAndCleanup(journal);
  return { ok: true, title, message: `Deleted “${title}” permanently from this device.` };
}

export async function purgeAll() {
  const { doc } = await readJournal();
  if (!doc) return { ok: true, count: 0, message: 'There was nothing in Recently removed to delete.' };
  const journal = ensureJournalShape(clone(doc));
  const entries = entriesOf(journal);
  const count = entries.length;
  if (!count) return { ok: true, count: 0, message: 'There was nothing in Recently removed to delete.' };
  setEntries(journal, []);
  await writeJournalAndCleanup(journal);
  return { ok: true, count, message: `Deleted ${count} ${count === 1 ? 'kept copy' : 'kept copies'} permanently from this device.` };
}

// ---------------------------------------------- shelf reconciliation / boot

async function clearTrashForShas(shas) {
  const set = new Set(shas);
  const { doc } = await readJournal();
  if (!doc) return 0;
  const journal = ensureJournalShape(clone(doc));
  const entries = entriesOf(journal);
  const remaining = entries.filter((e) => !(e && set.has(e.sha256)));
  if (remaining.length === entries.length) return 0;
  setEntries(journal, remaining);
  await writeJournalAndCleanup(journal);
  return entries.length - remaining.length;
}

export async function clearTrashForShelf(shas) {
  const list = Array.isArray(shas) ? shas : [shas];
  const lib = libraryApi();
  // Only clear entries whose book is actually present on the shelf.
  const present = list.filter((sha) => (lib && typeof lib.get === 'function' && lib.get(sha)) || (lib && Array.isArray(lib.books) && lib.books.some((b) => b && b.sha256 === sha)));
  if (!present.length) return 0;
  return clearTrashForShas(present);
}

export async function reconcileOnBoot() {
  const { doc } = await readJournal();
  if (!doc) return { changed: false };
  const journal = ensureJournalShape(clone(doc));
  const entries = entriesOf(journal);
  if (!entries.length) return { changed: false };
  const lib = libraryApi();
  let changed = false;
  for (const entry of entries) {
    if (!entry || !entry.sha256) continue;
    const onShelf = Boolean(lib && Array.isArray(lib.books) && lib.books.some((b) => b && b.sha256 === entry.sha256));
    if (entry.stage === 'removing') {
      await finishRemovalForEntry(entry).catch(() => {});
      await updateEntryStage(entry.sha256, 'removed');
      changed = true;
      continue;
    }
    if (entry.stage === 'restoring') {
      const verification = await verifyEntryFiles(entry);
      if (onShelf) {
        // The restore already put the book on the shelf; clear the entry only
        // when the kept snapshot is sound (otherwise keep it for inspection).
        if (verification.ok) {
          await clearTrashForShas([entry.sha256]);
          changed = true;
        }
      } else if (verification.ok) {
        try {
          await restoreEntryInternal(entry, verification);
          await clearTrashForShas([entry.sha256]);
          changed = true;
        } catch {
          /* leave the entry for an explicit restore */
        }
      }
      continue;
    }
    // A committed trash entry and a live shelf row must never both list the
    // same book.  The shelf copy is authoritative (it is either the original
    // pre-removal state from a crash before removal finished, or a completed
    // restore whose entry had not yet cleared).
    if (onShelf) {
      await clearTrashForShas([entry.sha256]);
      changed = true;
    }
  }
  return { changed };
}

// ---------------------------------------------------------------- verify

export async function verifyTrashFindings() {
  const findings = [];
  const { exists, doc } = await readJournal();
  if (!exists) return findings;
  if (!doc) {
    findings.push('Recently removed: the kept-copy journal is damaged and could not be read. Nothing was deleted or changed.');
    return findings;
  }
  const entries = entriesOf(doc);
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const title = entryTitle(entry);
    const named = `“${title}”`;
    const verification = await verifyEntryFiles(entry);
    if (!verification.ok) {
      findings.push(`Recently removed: the kept copy of ${named} is damaged. ${verification.reason.charAt(0).toUpperCase()}${verification.reason.slice(1)}. Nothing was deleted or repaired.`);
      continue;
    }
    const blobs = verification.blobs || {};
    for (const role of ['extractedCover', 'customCover']) {
      const sha = blobs[role];
      if (!sha) continue;
      const bytes = await readBlob(sha);
      const label = role === 'customCover' ? 'custom cover' : 'cover';
      if (!bytes) {
        findings.push(`Recently removed: the kept copy of ${named} is damaged. Its kept ${label} file is missing. Nothing was deleted or repaired.`);
      } else if ((await sha256Hex(bytes)) !== sha) {
        findings.push(`Recently removed: the kept copy of ${named} is damaged. Its kept ${label} file failed its checksum check. Nothing was deleted or repaired.`);
      }
    }
  }
  return findings;
}

export default {
  moveToTrash,
  restoreEntry,
  purgeEntry,
  purgeAll,
  reconcileOnBoot,
  verifyTrashFindings,
  getTrashEntries,
  clearTrashForShelf,
  sourceLabel,
  entryTitle,
  entryAuthor,
};
