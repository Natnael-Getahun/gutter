// The library: a set of immutable, content-addressed EPUB files plus a
// transactional metadata index.  Nothing is trusted because it is stored:
// every open and every Verify re-hashes the bytes it is about to use.
//
// Two properties matter beyond the shelf itself:
//
//   * The index is a cache of what the immutable book files say.  If it is
//     missing, truncated, edited or otherwise damaged, the catalogue is rebuilt
//     by walking books/<sha256>, re-hashing every file and re-reading the EPUB
//     summary.  A file whose bytes do not hash to its name is *named* and left
//     off the shelf, never silently skipped.
//   * What only the record knew, including reading positions, annotations and tags, is
//     salvaged by sha256 from a damaged-but-readable record before the rebuild
//     replaces it.  A rebuild must not be a destructive regeneration.
//
// The portable export is one JSON document carrying every book's bytes plus the
// person data, and import re-verifies every hash before writing through the
// same staged store.

import {
  readEpub,
  readEpubSummary,
  plainTextDocument,
  chapterParagraphs,
  sha256Hex,
} from '../epub/epub.js';
import {
  ensureLayout,
  cleanupStaging,
  recoverStore,
  readManifest,
  beginTransaction,
  commitTransaction,
  loadIndex,
  saveIndex,
  readBytes,
  readText,
  exists,
  remove,
  writeStaged,
  writeTextAtomic,
  hashFile,
  listAll,
  indexChecksum,
  INDEX_DIR,
  INDEX_NAME,
} from '../store/opfs-store.js';
import {
  migrateStoredData,
  normaliseBookmarksDocument,
  normaliseBookPreferencesDocument,
} from '../store/schema.js';

const BOOKS = 'books';
const COVERS = 'covers';
const SHA_RE = /^[a-f0-9]{64}$/;
export const EXPORT_FORMAT = 'gutter-library-export/1';
export const EXPORT_FORMAT_V2 = 'gutter-library-export/2';
export const EXPORT_FORMAT_V3 = 'gutter-library-export/3';
const ENC = new TextEncoder();
const DEC = new TextDecoder('utf-8');

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

async function textSha256(text) {
  return sha256Hex(new TextEncoder().encode(text));
}

function isManagedDocPath(path) {
  if (
    [
      'index/library.json',
      'marginalia/notes.json',
      'marginalia/sync-state.json',
      'organisation/state.json',
      'metadata/records.json',
      'reading/state.json',
      'preferences/reading.json',
      'ui/state.json',
    ].includes(path)
  ) {
    return true;
  }
  return path.startsWith('annotations/') && path.endsWith('.json');
}

async function readPathBytes(path) {
  const clean = String(path || '').replace(/^\/+|\/+$/g, '');
  const at = clean.lastIndexOf('/');
  if (at < 0) return null;
  try {
    return await readBytes(clean.slice(0, at), clean.slice(at + 1));
  } catch {
    return null;
  }
}

async function readJsonLogical(path) {
  const bytes = await readPathBytes(path);
  if (!bytes) return null;
  try {
    return JSON.parse(DEC.decode(bytes));
  } catch {
    return null;
  }
}

function sameUint8(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function arrayOf(value) {
  return Array.isArray(value) ? value : [];
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function mergeBookmarkListForImport(existingList, archiveList) {
  const out = Array.isArray(existingList) ? existingList.map((b) => deepClone(b)) : [];
  const atById = new Map();
  out.forEach((b, i) => {
    if (b && typeof b.id === 'string' && b.id) atById.set(b.id, i);
  });
  for (const item of Array.isArray(archiveList) ? archiveList : []) {
    const copy = deepClone(item);
    if (copy && typeof copy.id === 'string' && copy.id && atById.has(copy.id)) {
      out[atById.get(copy.id)] = copy;
    } else {
      if (copy && typeof copy.id === 'string' && copy.id) atById.set(copy.id, out.length);
      out.push(copy);
    }
  }
  return out;
}

function mergeTombstoneMaps(existing, incoming) {
  const out = isPlainObject(existing) ? deepClone(existing) : {};
  if (!isPlainObject(incoming)) return out;
  for (const [bookSha, marks] of Object.entries(incoming)) {
    if (!isPlainObject(marks)) {
      if (!(bookSha in out)) out[bookSha] = deepClone(marks);
      continue;
    }
    const base = isPlainObject(out[bookSha]) ? out[bookSha] : {};
    for (const [id, record] of Object.entries(marks)) base[id] = deepClone(record);
    out[bookSha] = base;
  }
  return out;
}

function countLiveBookmarks(doc) {
  let total = 0;
  if (!doc || typeof doc !== 'object') return 0;
  for (const [key, value] of Object.entries(doc)) {
    if (SHA_RE.test(key) && Array.isArray(value)) total += value.length;
  }
  return total;
}

function serializable(book) {
  return {
    sha256: book.sha256,
    title: book.title,
    author: book.author,
    language: book.language,
    size: book.size,
    imported_at: book.imported_at,
    opf: book.opf,
    cover: book.cover
      ? {
          path: book.cover.path,
          media_type: book.cover.media_type,
          sha256: book.cover.sha256,
          size: book.cover.size,
        }
      : null,
    spine: book.spine.map((s) => ({
      id: s.id,
      href: s.href,
      media_type: s.media_type,
      label: s.label,
      opening: s.opening || '',
      sha256: s.sha256,
      size: s.size,
    })),
    position: book.position || null,
    annotations: arrayOf(book.annotations),
    tags: arrayOf(book.tags),
  };
}

function nowIso() {
  return new Date().toISOString();
}

function base64FromBytes(bytes) {
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function bytesFromBase64(text) {
  if (typeof text !== 'string' || !text) return null;
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Book files on disk: hex-named files under books/, never staging or covers. */
async function onDiskBookNames() {
  const files = await listAll();
  const names = new Set();
  for (const f of files) {
    if (!f.path.startsWith(`${BOOKS}/`)) continue;
    if (!SHA_RE.test(f.name)) continue;
    names.add(f.name);
  }
  return names;
}

/**
 * What a damaged record can still tell us, keyed by book sha256.  Only the
 * person-owned fields are kept: title/author/spine are always re-read from the
 * immutable book file, because a damaged record may have edited those.
 */
function salvageFrom(rows) {
  const map = new Map();
  for (const row of arrayOf(rows)) {
    if (!row || typeof row.sha256 !== 'string' || !SHA_RE.test(row.sha256)) continue;
    if (map.has(row.sha256)) continue;
    map.set(row.sha256, {
      position: row.position && typeof row.position === 'object' ? row.position : null,
      annotations: arrayOf(row.annotations),
      tags: arrayOf(row.tags),
      imported_at: typeof row.imported_at === 'string' ? row.imported_at : null,
    });
  }
  return map;
}

export class Library {
  constructor() {
    this.books = [];
    this.integrity = 'empty';
    this.rebuilt = false;
    this.rebuildInfo = null;
    this.notes = [];
  }

  static async load() {
    const lib = new Library();
    await ensureLayout();
    try {
      await recoverStore();
    } catch {
      /* recovery is best effort; honest problems surface in verify */
    }
    await cleanupStaging();
    // On an older store with no manifest marker yet, migrate legacy documents forward
    // through the schema registry before reading the catalogue.  A store that
    // already carries a committed generation manifest keeps its committed
    // documents byte-for-byte; migration is still available directly.
    try {
      const manifest = await readManifest();
      if (!manifest) await migrateStoredData();
    } catch {
      /* migration must not stop the library opening */
    }

    const loaded = await loadIndex();
    const recordRows = arrayOf(loaded.books);
    const recordNames = new Set(
      recordRows.filter((r) => r && typeof r.sha256 === 'string' && SHA_RE.test(r.sha256)).map((r) => r.sha256)
    );
    const files = await onDiskBookNames();
    const missingFiles = [...recordNames].filter((name) => !files.has(name));
    const orphanFiles = [...files].filter((name) => !recordNames.has(name)).sort();

    const recordTrusted = loaded.state === 'ok' && missingFiles.length === 0;

    if (recordTrusted) {
      lib.books = recordRows.map(serializable);
      lib.integrity = 'ok';
      if (orphanFiles.length > 0) await lib.adoptOrphans(orphanFiles, loaded);
      globalThis.__gutterLibrary = lib;
      return lib;
    }

    if (files.size === 0 && recordNames.size === 0) {
      // A truly empty library: nothing was stored, so nothing was lost.  Do not
      // claim a rebuild, and establish an intact (empty) record for next time.
      lib.books = [];
      lib.integrity = 'empty';
      if (loaded.state !== 'ok') await lib.save();
      globalThis.__gutterLibrary = lib;
      return lib;
    }

    // The record is absent, unreadable, edited or missing a book it names.
    // Recover the catalogue from the files themselves; salvage the person data
    // the damaged record still carries.
    lib.rebuilt = true;
    lib.integrity = loaded.integrity;
    lib.rebuildInfo = {
      cause: loaded.integrity,
      record_state: loaded.state,
      record_was_readable: recordRows.length > 0,
      missing_files: missingFiles,
      rejected: [],
      recovered: 0,
    };
    lib.notes.push(`index ${loaded.integrity}; rebuilt from book files`);
    await lib.rebuildFromFiles(salvageFrom(recordRows));
    await lib.save();
    globalThis.__gutterLibrary = lib;
    return lib;
  }

  /**
   * Adopt complete, verified book files the index does not name yet (a kill
   * between the staged book write and saving the index leaves one behind).
   * A file whose bytes do not match its name or that cannot be read is named in
   * rebuildInfo and left off the shelf, never silently ignored.
   */
  async adoptOrphans(orphans, loaded) {
    const adopted = [];
    const rejected = [];
    for (const name of orphans) {
      let bytes;
      try {
        bytes = await readBytes(BOOKS, name);
      } catch {
        bytes = null;
      }
      if (!bytes) {
        rejected.push({
          sha256: name,
          title: null,
          reason: 'unreadable-file',
          detail: 'the unlisted stored file could not be read',
        });
        continue;
      }
      let digest = null;
      try {
        digest = await sha256Hex(bytes);
      } catch {
        digest = null;
      }
      if (digest !== name) {
        let title = null;
        try {
          title = (await readEpubSummary(bytes)).title;
        } catch {
          title = null;
        }
        rejected.push({
          sha256: name,
          title,
          reason: 'hash-mismatch',
          detail: `the stored bytes hash to ${digest || 'nothing'}`,
        });
        continue;
      }
      let summary;
      try {
        summary = await readEpubSummary(bytes);
      } catch (e) {
        rejected.push({
          sha256: name,
          title: null,
          reason: 'unreadable',
          detail: e && e.message ? e.message : String(e),
        });
        continue;
      }
      if (summary.cover && summary.cover.bytes) await this.storeCover(summary.cover);
      const row = this.rowFrom(name, bytes, summary, null);
      this.books.push(row);
      adopted.push(name);
    }
    if (adopted.length) await this.save();
    this.rebuilt = adopted.length > 0 || rejected.length > 0;
    this.rebuildInfo = {
      cause: loaded.integrity,
      record_state: loaded.state,
      record_was_readable: true,
      missing_files: [],
      rejected,
      recovered: adopted.length,
      orphans_adopted: adopted,
      orphans_rejected: rejected.map((r) => r.sha256),
    };
    if (adopted.length) {
      this.notes.push(
        `${adopted.length} complete stored ${adopted.length === 1 ? 'book was' : 'books were'} adopted after an interrupted import`
      );
    }
    if (rejected.length) {
      this.notes.push(
        `${rejected.length} unlisted stored ${rejected.length === 1 ? 'file was' : 'files were'} rejected by fixity check`
      );
    }
  }

  /**
   * Walk the immutable book files.  Every file is re-hashed against its name;
   * a mismatch is recorded (so the UI can name it) and never shelved.
   */
  async rebuildFromFiles(salvage = new Map()) {
    const files = [...(await onDiskBookNames())].sort();
    const books = [];
    for (const name of files) {
      let bytes;
      try {
        bytes = await readBytes(BOOKS, name);
      } catch {
        bytes = null;
      }
      if (!bytes) continue;
      let digest;
      try {
        digest = await sha256Hex(bytes);
      } catch {
        digest = null;
      }
      if (digest !== name) {
        // Name the damaged file, and recover its title if the bytes still
        // happen to parse, so the person can tell which book was rejected.
        let title = null;
        try {
          title = (await readEpubSummary(bytes)).title;
        } catch {
          title = null;
        }
        this.rebuildInfo.rejected.push({
          sha256: name,
          title,
          reason: 'hash-mismatch',
          detail: `the stored bytes hash to ${digest || 'nothing'}`,
        });
        continue;
      }
      let summary;
      try {
        summary = await readEpubSummary(bytes);
      } catch (e) {
        this.rebuildInfo.rejected.push({
          sha256: name,
          reason: 'unreadable',
          detail: e && e.message ? e.message : String(e),
        });
        continue;
      }
      if (summary.cover && summary.cover.bytes) {
        await this.storeCover(summary.cover);
      }
      const keep = salvage.get(name) || null;
      books.push({
        sha256: name,
        title: summary.title,
        author: summary.author,
        language: summary.language,
        size: bytes.byteLength,
        imported_at: keep && keep.imported_at ? keep.imported_at : nowIso(),
        opf: summary.opf,
        cover: summary.cover
          ? {
              path: summary.cover.path,
              media_type: summary.cover.media_type,
              sha256: summary.cover.sha256,
              size: summary.cover.size,
            }
          : null,
        spine: summary.spine,
        position: keep ? keep.position : null,
        annotations: keep ? keep.annotations : [],
        tags: keep ? keep.tags : [],
      });
    }
    this.books = books;
    this.rebuildInfo.recovered = books.length;
    return books;
  }

  toJSON() {
    return { books: this.books.map(serializable) };
  }

  get(sha) {
    return this.books.find((b) => b.sha256 === sha);
  }

  async save() {
    // Serialize index writes.  A position update and an import must never
    // finish out of order and leave an older snapshot on disk.
    const snapshot = this.books.map(serializable);
    this._saveChain = (this._saveChain || Promise.resolve()).then(() => saveIndex(snapshot));
    return this._saveChain;
  }

  async storeCover(cover) {
    if (!cover || !cover.bytes) return;
    if (await exists(COVERS, cover.sha256)) return;
    await writeStaged(COVERS, cover.sha256, 'cover.part', cover.bytes, cover.sha256);
  }

  async importFile(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const sha = await sha256Hex(bytes);
    const existing = this.get(sha);
    const onDisk = await exists(BOOKS, sha);

    if (onDisk) {
      const digest = await hashFile(BOOKS, sha);
      if (digest === sha) {
        if (existing) {
          return { status: 'duplicate', book: existing };
        }
        // A complete book file orphaned by a kill: adopt it, no rewrite.
        const summary = await readEpubSummary(bytes);
        if (summary.cover && summary.cover.bytes) await this.storeCover(summary.cover);
        const row = this.rowFrom(sha, bytes, summary, null);
        this.books.push(row);
        await this.save();
        return { status: 'adopted', book: row };
      }
      // A final name that does not hash to it should be impossible (writes are
      // staged and moved), but never trust stored bytes.
      await remove(BOOKS, sha);
    }

    // Parse and validate before writing anything.  A half-written book can
    // therefore never exist, and an invalid/DRM book leaves no bytes behind.
    const epub = await readEpub(bytes);
    const coverSha = epub.cover ? await sha256Hex(epub.cover.bytes) : null;

    // Stage, close (atomic commit), verify, then rename to the hash name.
    await writeStaged(BOOKS, sha, 'book.part', bytes, sha);

    if (epub.cover && coverSha) {
      await this.storeCover({ ...epub.cover, sha256: coverSha, bytes: epub.cover.bytes });
    }

    const summary = {
      title: epub.title,
      author: epub.author,
      language: epub.language,
      opf: epub.opfName,
      cover: epub.cover
        ? {
            path: epub.cover.path,
            media_type: epub.cover.media_type,
            sha256: coverSha,
            size: epub.cover.size,
          }
        : null,
      spine: epub.spine.map((s) => ({
        id: s.id,
        href: s.href,
        media_type: s.media_type,
        label: s.label,
        opening: s.opening || '',
        sha256: s.sha256,
        size: s.size,
      })),
    };

    const row = this.rowFrom(sha, bytes, summary, existing ? existing.position : null);
    if (existing) {
      row.annotations = arrayOf(existing.annotations);
      row.tags = arrayOf(existing.tags);
      row.imported_at = existing.imported_at || row.imported_at;
    }
    const at = this.books.findIndex((b) => b.sha256 === sha);
    if (at >= 0) this.books[at] = row;
    else this.books.push(row);
    await this.save();
    return { status: 'imported', book: row };
  }

  rowFrom(sha, bytes, summary, position) {
    return {
      sha256: sha,
      title: summary.title,
      author: summary.author,
      language: summary.language,
      size: bytes.byteLength,
      imported_at: nowIso(),
      opf: summary.opf,
      cover: summary.cover
        ? {
            path: summary.cover.path,
            media_type: summary.cover.media_type,
            sha256: summary.cover.sha256,
            size: summary.cover.size,
          }
        : null,
      spine: summary.spine,
      position: position || null,
      annotations: [],
      tags: [],
    };
  }

  /** Open a book only after re-hashing the stored file against its name. */
  async openForRead(sha) {
    const row = this.get(sha);
    if (!row) return { error: 'missing-row' };
    const bytes = await readBytes(BOOKS, sha);
    if (!bytes) return { error: 'missing-file', row };
    const digest = await sha256Hex(bytes);
    if (digest !== sha) {
      return { error: 'hash-mismatch', row, digest };
    }
    try {
      // Labels are already in the index; do not inflate all 72 chapters just
      // to open one.  The requested chapter is read on demand below.
      const epub = await readEpub(bytes, { labels: false });
      return { row, epub, bytes };
    } catch (e) {
      return { error: 'parse', row, detail: e && e.message };
    }
  }

  async chapter(row, index, epub) {
    const spine = row.spine[index];
    if (!spine) throw new Error('no such chapter');
    let zip = epub && epub.zip;
    if (!zip) {
      const bytes = await readBytes(BOOKS, row.sha256);
      if (!bytes) throw new Error('the book file is missing');
      const digest = await sha256Hex(bytes);
      if (digest !== row.sha256) throw new Error('SHA-256 mismatch');
      zip = (await readEpub(bytes, { labels: false })).zip;
    }
    const doc = await zip.read(spine.href);
    const raw = new TextDecoder('utf-8').decode(doc);
    const paragraphs = chapterParagraphs(raw);
    return { spine, doc, text: paragraphs.join(' '), paragraphs };
  }

  async setPosition(sha, spineIndex, text) {
    const row = this.get(sha);
    if (!row) return;
    const spine = row.spine[spineIndex];
    if (!spine) return;
    const clean = String(text || spine.opening || spine.label || '');
    const start = 0;
    const end = Math.min(clean.length, 120);
    const quote = clean.slice(start, end);
    const prefix = clean.slice(Math.max(0, start - 32), start);
    const suffix = clean.slice(end, Math.min(clean.length, end + 32));
    const denom = Math.max(1, clean.length);
    const percent = row.spine.length
      ? Math.round(((spineIndex + start / denom) / row.spine.length) * 1000000) / 10000
      : null;
    row.position = {
      locator: {
        spine_index: spineIndex,
        chapter_hash: spine.sha256 || '',
        char_start: start,
        char_end: end,
        quote,
        prefix,
        suffix,
      },
      percent,
    };
    await this.save();
  }

  /**
   * Store the top-of-page locator the reader reports.  The locator is
   * text-relative (chapter hash + character offsets + quote/context), so it
   * survives a font-size or width change as words, not as a page index.
   */
  async setPositionLocator(sha, spineIndex, locator, percent = null) {
    const row = this.get(sha);
    if (!row) return;
    const index = Number.isInteger(spineIndex) ? spineIndex : locator && locator.spine_index;
    const spine = row.spine[index];
    if (!spine) return;
    const l = locator || {};
    const start = Number.isFinite(l.char_start) ? Math.max(0, Math.trunc(l.char_start)) : 0;
    const end = Number.isFinite(l.char_end) ? Math.max(start, Math.trunc(l.char_end)) : start;
    row.position = {
      locator: {
        spine_index: index,
        chapter_hash: l.chapter_hash || spine.sha256 || '',
        char_start: start,
        char_end: end,
        quote: typeof l.quote === 'string' ? l.quote : '',
        prefix: typeof l.prefix === 'string' ? l.prefix : '',
        suffix: typeof l.suffix === 'string' ? l.suffix : '',
      },
      percent: Number.isFinite(percent) ? percent : null,
    };
    await this.save();
  }

  /**
   * Re-read a book's details and cover from its immutable stored EPUB bytes.
   * The person's own data (place, marks, tags, imported_at) is kept; a missing
   * or mismatched stored file leaves the row untouched and is named honestly.
   */
  async refreshBook(sha) {
    const row = this.get(sha);
    if (!row) return { ok: false, status: 'missing-row' };
    const bytes = await readBytes(BOOKS, sha);
    if (!bytes) return { ok: false, status: 'missing-file' };
    const digest = await sha256Hex(bytes);
    if (digest !== sha) return { ok: false, status: 'hash-mismatch' };
    let summary;
    try {
      summary = await readEpubSummary(bytes);
    } catch {
      return { ok: false, status: 'unreadable' };
    }
    if (summary.cover && summary.cover.bytes) {
      await this.storeCover(summary.cover);
    }
    row.title = summary.title;
    row.author = summary.author;
    row.language = summary.language;
    row.size = bytes.byteLength;
    row.opf = summary.opf;
    row.spine = summary.spine;
    row.cover = summary.cover
      ? {
          path: summary.cover.path,
          media_type: summary.cover.media_type,
          sha256: summary.cover.sha256,
          size: summary.cover.size,
        }
      : null;
    await this.save();
    return { ok: true, status: 'refreshed', hasCover: Boolean(row.cover), book: row };
  }

  /**
   * Remove one book from this device only: its library row, immutable book
   * bytes, unshared cover bytes, local annotation document and local note
   * records. Sync accounts and remote copies are never touched.
   */
  async removeBook(sha) {
    const at = this.books.findIndex((b) => b.sha256 === sha);
    if (at < 0) return { ok: false, status: 'missing-row' };
    const row = this.books[at];
    const annotationIds = new Set();
    for (const ann of arrayOf(row.annotations)) {
      if (ann && typeof ann.id === 'string' && ann.id) annotationIds.add(ann.id);
    }
    const annotationName = `${sha}.json`;
    try {
      const raw = await readText('annotations', annotationName);
      if (raw) {
        const doc = JSON.parse(raw);
        for (const ann of arrayOf(doc && doc.annotations)) {
          if (ann && typeof ann.id === 'string' && ann.id) annotationIds.add(ann.id);
        }
      }
    } catch {
      /* an absent or unreadable document is simply removed below */
    }
    await remove('annotations', annotationName);
    try {
      const raw = await readText('marginalia', 'notes.json');
      if (raw) {
        const doc = JSON.parse(raw);
        const list = arrayOf(doc && doc.notes);
        const kept = list.filter(
          (note) => !(note && typeof note === 'object' && annotationIds.has(note.annotation_id))
        );
        if (kept.length !== list.length) {
          await writeTextAtomic(
            'marginalia',
            'notes.json',
            JSON.stringify({ format: (doc && doc.format) || 'gutter-notes/1', notes: kept })
          );
        }
      }
    } catch {
      /* local note records stay readable if the document cannot be rewritten */
    }
    await remove(BOOKS, sha);
    if (row.cover && row.cover.sha256) {
      const shared = this.books.some(
        (b, i) => i !== at && b.cover && b.cover.sha256 === row.cover.sha256
      );
      if (!shared) await remove(COVERS, row.cover.sha256);
    }
    this.books.splice(at, 1);
    await this.save();
    return { ok: true, status: 'removed', book: row };
  }

  /** Re-hash every book file, every referenced cover and the index checksum. */
  async verify() {
    const problems = [];
    const loaded = await loadIndex();
    if (loaded.state !== 'ok' && loaded.state !== 'absent' && loaded.state !== 'empty') {
      problems.push({ sha: null, title: 'Library index', reason: `index ${loaded.integrity}` });
    }
    const indexed = new Set();
    for (const book of this.books) {
      indexed.add(book.sha256);
      const bytes = await readBytes(BOOKS, book.sha256);
      if (!bytes) {
        problems.push({ sha: book.sha256, title: book.title, reason: 'missing book file' });
      } else {
        const digest = await sha256Hex(bytes);
        if (digest !== book.sha256) {
          problems.push({
            sha: book.sha256,
            title: book.title,
            reason: `SHA-256 mismatch (file hashes to ${digest.slice(0, 16)}…)`,
          });
        }
      }
      if (book.cover && book.cover.sha256) {
        const cover = await readBytes(COVERS, book.cover.sha256);
        if (!cover) {
          problems.push({ sha: book.sha256, title: book.title, reason: 'missing cover file' });
        } else {
          const coverDigest = await sha256Hex(cover);
          if (coverDigest !== book.cover.sha256) {
            problems.push({
              sha: book.sha256,
              title: book.title,
              reason: `cover SHA-256 mismatch (file hashes to ${coverDigest.slice(0, 16)}…)`,
            });
          }
        }
      }
    }
    // Every stored book file must be accounted for.  A valid orphan is adopted
    // by load(); anything left unlisted here is named honestly, never ignored.
    let disk = [];
    try {
      disk = [...(await onDiskBookNames())].sort();
    } catch {
      disk = [];
    }
    for (const name of disk) {
      if (indexed.has(name)) continue;
      let title = null;
      try {
        const bytes = await readBytes(BOOKS, name);
        if (bytes) {
          try {
            title = (await readEpubSummary(bytes)).title;
          } catch {
            title = null;
          }
        }
      } catch {
        title = null;
      }
      problems.push({ sha: name, title, reason: 'unlisted book file' });
    }
    // Document fixity through the committed store manifest (read-only).
    let manifest = null;
    try {
      manifest = await readManifest();
    } catch {
      manifest = null;
    }
    if (manifest && manifest.files && typeof manifest.files === 'object') {
      for (const [path, entry] of Object.entries(manifest.files)) {
        if (!isManagedDocPath(path)) continue;
        if (!entry || typeof entry.sha256 !== 'string') continue;
        const live = await readPathBytes(path);
        if (!live) {
          problems.push({
            sha: null,
            title: `Document ${path}`,
            reason: `document ${path} is missing (checksum record not satisfied)`,
          });
          continue;
        }
        const digest = await sha256Hex(live);
        if (digest !== entry.sha256) {
          problems.push({
            sha: null,
            title: `Document ${path}`,
            reason: `document ${path} integrity mismatch (checksum differs from committed manifest)`,
          });
        }
      }
    }
    // Custom covers referenced by the organisation document.
    try {
      const rawOrg = await readText('organisation', 'state.json');
      if (rawOrg != null && rawOrg.trim() !== '') {
        let orgDoc = null;
        try {
          orgDoc = JSON.parse(rawOrg);
        } catch {
          problems.push({
            sha: null,
            title: 'Organisation document',
            reason: 'organisation document is damaged: unreadable JSON',
          });
        }
        if (orgDoc && typeof orgDoc === 'object' && orgDoc.entries && typeof orgDoc.entries === 'object') {
          for (const [bookSha, entry] of Object.entries(orgDoc.entries)) {
            const cov = entry && entry.coverOverride;
            if (!cov || typeof cov.sha256 !== 'string' || !cov.sha256) continue;
            const row = this.get(bookSha);
            const title = row ? row.title : null;
            const bytes = await readBytes('custom-covers', cov.sha256);
            if (!bytes) {
              problems.push({
                sha: bookSha,
                title,
                reason: `missing custom cover file ${cov.sha256}`,
              });
            } else {
              const digest = await sha256Hex(bytes);
              if (digest !== cov.sha256) {
                problems.push({
                  sha: bookSha,
                  title,
                  reason: `custom cover SHA-256 mismatch for ${cov.sha256} (file hashes to ${digest.slice(0, 16)}…)`,
                });
              }
            }
          }
        }
      }
    } catch {
      /* reading the organisation document never throws out of verify */
    }
    return problems;
  }

  // ------------------------------------------------------------- portable copy

  /**
   * One JSON text file carrying every book's immutable bytes and everything the
   * record knew: metadata, spine, position, annotations, tags and cover bytes.
   * No container, no zip, no server.
   */
  async exportDocument() {
    const books = [];
    for (const book of this.books) {
      const bytes = await readBytes(BOOKS, book.sha256);
      if (!bytes) {
        throw new Error(`the book file for “${book.title}” is missing from local storage`);
      }
      let coverBytes = null;
      if (book.cover && book.cover.sha256) {
        coverBytes = await readBytes(COVERS, book.cover.sha256);
      }
      books.push({
        sha256: book.sha256,
        title: book.title,
        author: book.author,
        language: book.language,
        size: book.size,
        imported_at: book.imported_at,
        opf: book.opf,
        cover: book.cover || null,
        spine: book.spine,
        position: book.position || null,
        annotations: arrayOf(book.annotations),
        tags: arrayOf(book.tags),
        bytes_base64: base64FromBytes(bytes),
        cover_bytes_base64: coverBytes ? base64FromBytes(coverBytes) : null,
      });
    }
    return {
      format: EXPORT_FORMAT,
      version: 1,
      exported_at: nowIso(),
      books,
    };
  }

  /**
   * Restore a portable copy into this library.  Every book's bytes are hashed
   * before they are written, and every write goes through the staged store, so
   * an import cannot leave a corrupt file at a final name.  Books that fail
   * their hash are named in the result and never shelved.
   */
  async importDocument(doc) {
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.books)) {
      throw new Error('this file is not a Gutter library export (no books array)');
    }
    const imported = [];
    const rejected = [];
    for (const entry of doc.books) {
      if (!entry || typeof entry.sha256 !== 'string' || !SHA_RE.test(entry.sha256)) {
        rejected.push({ sha256: entry && entry.sha256, reason: 'invalid row' });
        continue;
      }
      const bytes = bytesFromBase64(entry.bytes_base64 || entry.bytes);
      if (!bytes) {
        rejected.push({ sha256: entry.sha256, reason: 'no book bytes in the archive' });
        continue;
      }
      const digest = await sha256Hex(bytes);
      if (digest !== entry.sha256) {
        rejected.push({
          sha256: entry.sha256,
          reason: 'hash-mismatch',
          detail: `the archive's bytes hash to ${digest}`,
        });
        continue;
      }
      let summary;
      try {
        summary = await readEpubSummary(bytes);
      } catch (e) {
        rejected.push({ sha256: entry.sha256, reason: 'unreadable', detail: e && e.message });
        continue;
      }
      const already = await exists(BOOKS, entry.sha256);
      const onDiskOk = already && (await hashFile(BOOKS, entry.sha256)) === entry.sha256;
      if (!onDiskOk) {
        if (already) await remove(BOOKS, entry.sha256);
        await writeStaged(BOOKS, entry.sha256, 'book.part', bytes, entry.sha256);
      }
      if (summary.cover && summary.cover.bytes) {
        await this.storeCover(summary.cover);
      } else if (entry.cover_bytes_base64) {
        const coverBytes = bytesFromBase64(entry.cover_bytes_base64);
        if (coverBytes && entry.cover && entry.cover.sha256) {
          if ((await sha256Hex(coverBytes)) === entry.cover.sha256) {
            await this.storeCover({
              bytes: coverBytes,
              sha256: entry.cover.sha256,
              media_type: entry.cover.media_type,
              size: coverBytes.byteLength,
            });
          }
        }
      }
      const row = this.rowFrom(entry.sha256, bytes, summary, null);
      row.position =
        entry.position && typeof entry.position === 'object' ? entry.position : null;
      row.annotations = arrayOf(entry.annotations);
      row.tags = arrayOf(entry.tags);
      if (typeof entry.imported_at === 'string') row.imported_at = entry.imported_at;
      const at = this.books.findIndex((b) => b.sha256 === entry.sha256);
      if (at >= 0) this.books[at] = row;
      else this.books.push(row);
      imported.push(row);
    }
    if (imported.length) await this.save();
    return { imported, rejected };
  }

  // --------------------------------------------------------- complete archive

  /**
   * One portable `gutter-library-export/2` archive carrying every reader data
   * kind plus a checksummed manifest inventory.  Device-local backup/undo
   * journals and sync secrets are never read or included.
   */
  async exportAllData() {
    const books = [];
    for (const book of this.books) {
      const bytes = await readBytes(BOOKS, book.sha256);
      if (!bytes) {
        throw new Error(`the book file for “${book.title}” is missing from local storage`);
      }
      let coverBytes = null;
      if (book.cover && book.cover.sha256) {
        coverBytes = await readBytes(COVERS, book.cover.sha256);
      }
      books.push({
        sha256: book.sha256,
        title: book.title,
        author: book.author,
        language: book.language,
        size: book.size,
        imported_at: book.imported_at,
        opf: book.opf,
        cover: book.cover || null,
        spine: book.spine,
        position: book.position || null,
        annotations: arrayOf(book.annotations),
        tags: arrayOf(book.tags),
        bytes_base64: base64FromBytes(bytes),
        cover_bytes_base64: coverBytes ? base64FromBytes(coverBytes) : null,
      });
    }

    const notesDoc = await readJsonLogical('marginalia/notes.json');
    const notes = notesDoc && Array.isArray(notesDoc.notes) ? notesDoc.notes : [];
    const organisation =
      (await readJsonLogical('organisation/state.json')) || {
        format: 'gutter-organisation/1',
        version: 1,
        schema_version: 2,
        updated_at: '',
        preferences: { view: 'grid', sort: 'added' },
        collections: [],
        entries: {},
      };
    const metadata =
      (await readJsonLogical('metadata/records.json')) || {
        format: 'gutter-metadata/1',
        version: 1,
        schema_version: 2,
        updated_at: '',
        records: {},
      };
    const history =
      (await readJsonLogical('reading/state.json')) || {
        format: 'gutter-reading-history/1',
        version: 1,
        schema_version: 2,
        started_at: '',
        goal: { minutesPerDay: null },
        sessions: [],
        updated_at: '',
      };
    const preferences =
      (await readJsonLogical('preferences/reading.json')) || {
        size: 19,
        lineHeight: 1.6,
        family: 'serif',
        schema_version: 2,
      };
    const ui =
      (await readJsonLogical('ui/state.json')) || {
        format: 'gutter-ui/1',
        version: 1,
        schema_version: 2,
        recent: [],
      };
    const bookmarksRaw = await readJsonLogical('preferences/bookmarks.json');
    const bookmarks = normaliseBookmarksDocument(
      bookmarksRaw || { format: 'gutter-bookmarks/1', schema_version: 2, tombstones: {} }
    );
    const bookPreferencesRaw = await readJsonLogical('preferences/reading-books.json');
    const bookPreferences = normaliseBookPreferencesDocument(
      bookPreferencesRaw || { format: 'gutter-reading-books/1', schema_version: 2, books: {} }
    );

    const annotations = {};
    const files = await listAll();
    for (const f of files) {
      if (!f.path.startsWith('annotations/') || !f.path.endsWith('.json')) continue;
      const doc = await readJsonLogical(f.path);
      if (!doc) continue;
      const key = f.name.replace(/\.json$/, '');
      annotations[key] = doc;
    }

    const covers = {};
    const referenced = new Map();
    if (organisation && organisation.entries && typeof organisation.entries === 'object') {
      for (const entry of Object.values(organisation.entries)) {
        const cov = entry && entry.coverOverride;
        if (cov && typeof cov.sha256 === 'string' && cov.sha256) referenced.set(cov.sha256, cov);
      }
    }
    for (const f of files) {
      if (!f.path.startsWith('custom-covers/')) continue;
      const sha = f.name;
      if (!SHA_RE.test(sha)) continue;
      const bytes = await readBytes('custom-covers', sha);
      if (!bytes) continue;
      const digest = await sha256Hex(bytes);
      if (digest !== sha) {
        throw new Error(`custom cover ${sha} failed its hash check and was not exported`);
      }
      const info = referenced.get(sha) || {};
      covers[sha] = {
        sha256: sha,
        media_type: info.media_type || 'application/octet-stream',
        size: bytes.byteLength,
        bytes_base64: base64FromBytes(bytes),
      };
    }
    for (const [sha] of referenced) {
      if (!covers[sha]) {
        throw new Error(`custom cover ${sha} referenced by the organisation document is missing`);
      }
    }
    const customCovers = { format: 'gutter-custom-covers/1', version: 1, covers };

    const archive = {
      format: EXPORT_FORMAT_V3,
      version: 3,
      exported_at: nowIso(),
      books,
      notes,
      organisation,
      metadata,
      history,
      preferences,
      ui,
      annotations,
      customCovers,
      bookmarks,
      bookPreferences,
    };
    const sectionCounts = {
      books: books.length,
      notes: notes.length,
      organisation: organisation && organisation.entries ? Object.keys(organisation.entries).length : 0,
      metadata: metadata && metadata.records ? Object.keys(metadata.records).length : 0,
      history: history && Array.isArray(history.sessions) ? history.sessions.length : 0,
      preferences: preferences && typeof preferences === 'object' ? Object.keys(preferences).length : 0,
      ui: ui && Array.isArray(ui.recent) ? ui.recent.length : 0,
      annotations: Object.keys(annotations).length,
      customCovers: Object.keys(covers).length,
      bookmarks: countLiveBookmarks(bookmarks),
      bookPreferences: bookPreferences && isPlainObject(bookPreferences.books)
        ? Object.keys(bookPreferences.books).length
        : 0,
    };
    const sections = {};
    for (const name of Object.keys(sectionCounts)) {
      sections[name] = {
        count: sectionCounts[name],
        sha256: await textSha256(JSON.stringify(archive[name])),
      };
    }
    archive.manifest = {
      sections,
      excluded: [
        'backup/state.json and backup/undo.json: device-local backup and undo journals; excluded because they are local only and never exported',
        'trash/state.json and trash/blobs/*: device-local Recently removed; excluded because it is device-local and never exported or synced',
        'sync tokens and passphrases: sealed outside the archive; excluded because tokens are never exported',
      ],
      omitted: [],
    };
    return archive;
  }

  /**
   * Restore a complete /2 archive or a legacy /1 archive carrying the shipped
   * app's extra sections.  Refuses unknown sections/future versions before any
   * storage mutation; writes all present sections in one transaction and is
   * idempotent when repeated.
   */
  async importAllData(doc) {
    const self = this && Array.isArray(this.books) ? this : await Library.load();
    const norm = await normaliseArchive(doc);
    if (!norm.ok) {
      return { ok: false, changed: false, imported: [], rejected: norm.problems || ['invalid archive'] };
    }
    const arch = norm.archive;
    const rejected = [];
    const imported = [];
    const puts = new Map();
    const putIfChanged = async (path, value) => {
      const bytes = value instanceof Uint8Array ? value : ENC.encode(String(value));
      const live = await readPathBytes(path);
      if (live && sameUint8(live, bytes)) return;
      puts.set(path, bytes);
    };
    const stamp = (value, format, version = 2) => {
      const out = deepClone(value);
      if (format && out.format == null) out.format = format;
      out.schema_version = version;
      return out;
    };

    // --- books and cover bytes
    const booksMap = new Map();
    for (const row of self.books) booksMap.set(row.sha256, serializable(row));
    for (const entry of Array.isArray(arch.books) ? arch.books : []) {
      if (!entry || typeof entry.sha256 !== 'string' || !SHA_RE.test(entry.sha256)) {
        rejected.push({ sha256: entry && entry.sha256, reason: 'invalid row' });
        continue;
      }
      const bytes = bytesFromBase64(entry.bytes_base64 || entry.bytes);
      if (!bytes) {
        rejected.push({ sha256: entry.sha256, reason: 'no book bytes in the archive' });
        continue;
      }
      const digest = await sha256Hex(bytes);
      if (digest !== entry.sha256) {
        rejected.push({
          sha256: entry.sha256,
          reason: 'hash-mismatch',
          detail: `the archive's bytes hash to ${digest}`,
        });
        continue;
      }
      let summary;
      try {
        summary = await readEpubSummary(bytes);
      } catch (e) {
        rejected.push({ sha256: entry.sha256, reason: 'unreadable', detail: e && e.message });
        continue;
      }
      await putIfChanged(`books/${entry.sha256}`, bytes);
      let coverBytes = null;
      if (entry.cover_bytes_base64) {
        coverBytes = bytesFromBase64(entry.cover_bytes_base64);
        if (coverBytes && entry.cover && entry.cover.sha256) {
          if ((await sha256Hex(coverBytes)) === entry.cover.sha256) {
            await putIfChanged(`covers/${entry.cover.sha256}`, coverBytes);
          } else {
            rejected.push({ sha256: entry.sha256, reason: 'cover-hash-mismatch' });
          }
        }
      } else if (!entry.cover && summary.cover && summary.cover.bytes) {
        const cs = summary.cover.sha256 || (await sha256Hex(summary.cover.bytes));
        if ((await sha256Hex(summary.cover.bytes)) === cs) await putIfChanged(`covers/${cs}`, summary.cover.bytes);
      }
      const row = self.rowFrom(entry.sha256, bytes, summary, null);
      if (typeof entry.title === 'string') row.title = entry.title;
      if (typeof entry.author === 'string') row.author = entry.author;
      if (typeof entry.language === 'string') row.language = entry.language;
      if (typeof entry.opf === 'string') row.opf = entry.opf;
      if (Object.prototype.hasOwnProperty.call(entry, 'cover')) {
        row.cover = entry.cover && typeof entry.cover === 'object' ? deepClone(entry.cover) : null;
      }
      if (Array.isArray(entry.spine) && entry.spine.length > 0) row.spine = deepClone(entry.spine);
      row.position = entry.position && typeof entry.position === 'object' ? deepClone(entry.position) : null;
      row.annotations = deepClone(arrayOf(entry.annotations));
      row.tags = deepClone(arrayOf(entry.tags));
      if (typeof entry.imported_at === 'string') row.imported_at = entry.imported_at;
      booksMap.set(entry.sha256, serializable(row));
      imported.push(row);
    }
    const bookList = [...booksMap.values()];
    if (imported.length > 0 || arch.books !== undefined) {
      const checksum = await indexChecksum(bookList);
      const indexDoc = {
        format: 'gutter-library/1',
        schema_version: 2,
        checksum,
        books: bookList,
      };
      await putIfChanged('index/library.json', JSON.stringify(indexDoc));
    }

    // --- notes (union by id, never duplicating)
    if (arch.notes !== undefined) {
      const existingDoc = await readJsonLogical('marginalia/notes.json');
      const existing = existingDoc && Array.isArray(existingDoc.notes) ? existingDoc.notes : [];
      const out = existing.map((n) => deepClone(n));
      const atById = new Map();
      out.forEach((n, i) => {
        if (n && typeof n.id === 'string') atById.set(n.id, i);
      });
      for (const note of Array.isArray(arch.notes) ? arch.notes : []) {
        const cloned = deepClone(note);
        if (cloned && typeof cloned.id === 'string' && atById.has(cloned.id)) {
          out[atById.get(cloned.id)] = cloned;
        } else {
          if (cloned && typeof cloned.id === 'string') atById.set(cloned.id, out.length);
          out.push(cloned);
        }
      }
      const notesDoc = {
        format: (existingDoc && existingDoc.format) || 'gutter-notes/1',
        schema_version: 2,
        notes: out,
      };
      await putIfChanged('marginalia/notes.json', JSON.stringify(notesDoc));
    }

    // --- organisation
    if (arch.organisation !== undefined && arch.organisation !== null) {
      const existing = await readJsonLogical('organisation/state.json');
      const out = deepClone(arch.organisation);
      if (existing && typeof existing === 'object') {
        for (const [k, v] of Object.entries(existing)) {
          if (!(k in out) && k !== 'schema_version') out[k] = deepClone(v);
        }
        if (Array.isArray(existing.collections) && Array.isArray(out.collections)) {
          const seen = new Set(out.collections.map((c) => c && c.id));
          for (const c of existing.collections) {
            if (c && c.id && !seen.has(c.id)) {
              out.collections.push(deepClone(c));
              seen.add(c.id);
            }
          }
        }
        if (existing.entries && typeof existing.entries === 'object') {
          if (!out.entries || typeof out.entries !== 'object') out.entries = {};
          for (const [sha, e] of Object.entries(existing.entries)) {
            if (!(sha in out.entries)) out.entries[sha] = deepClone(e);
          }
        }
      }
      await putIfChanged(
        'organisation/state.json',
        JSON.stringify(stamp(out, 'gutter-organisation/1'))
      );
    }

    // --- metadata
    if (arch.metadata !== undefined && arch.metadata !== null) {
      const existing = await readJsonLogical('metadata/records.json');
      const out = deepClone(arch.metadata);
      if (existing && typeof existing === 'object') {
        for (const [k, v] of Object.entries(existing)) {
          if (!(k in out) && k !== 'schema_version') out[k] = deepClone(v);
        }
        if (existing.records && typeof existing.records === 'object') {
          if (!out.records || typeof out.records !== 'object') out.records = {};
          for (const [sha, rec] of Object.entries(existing.records)) {
            if (!(sha in out.records)) out.records[sha] = deepClone(rec);
          }
        }
      }
      await putIfChanged('metadata/records.json', JSON.stringify(stamp(out, 'gutter-metadata/1')));
    }

    // --- history (sessions union by id with deterministic superset)
    if (arch.history !== undefined && arch.history !== null) {
      const existing = await readJsonLogical('reading/state.json');
      const out = deepClone(arch.history);
      const sessionsById = new Map();
      const orderedIds = [];
      const addSession = (session, prefer) => {
        if (!session || typeof session !== 'object' || typeof session.id !== 'string') return;
        if (!sessionsById.has(session.id)) {
          sessionsById.set(session.id, deepClone(session));
          orderedIds.push(session.id);
          return;
        }
        const cur = sessionsById.get(session.id);
        const startedValues = [cur.started_at, session.started_at].filter((v) => typeof v === 'string' && v);
        const endedValues = [cur.ended_at, session.ended_at].filter((v) => typeof v === 'string' && v);
        const merged = prefer ? deepClone(session) : deepClone(cur);
        if (startedValues.length) merged.started_at = startedValues.sort()[0];
        if (endedValues.length) merged.ended_at = endedValues.sort()[endedValues.length - 1];
        merged.active_ms = Math.max(Number(cur.active_ms) || 0, Number(session.active_ms) || 0);
        sessionsById.set(session.id, merged);
      };
      for (const s of Array.isArray(out.sessions) ? out.sessions : []) addSession(s, false);
      if (existing && Array.isArray(existing.sessions)) {
        for (const s of existing.sessions) addSession(s, false);
      }
      out.sessions = orderedIds.map((id) => sessionsById.get(id));
      if (!out.goal && existing && existing.goal) out.goal = deepClone(existing.goal);
      await putIfChanged(
        'reading/state.json',
        JSON.stringify(stamp(out, 'gutter-reading-history/1'))
      );
    }

    // --- preferences, UI state and annotation documents
    if (arch.preferences !== undefined && arch.preferences !== null) {
      const out = deepClone(arch.preferences);
      out.schema_version = 2;
      await putIfChanged('preferences/reading.json', JSON.stringify(out));
    }
    if (arch.ui !== undefined && arch.ui !== null) {
      await putIfChanged('ui/state.json', JSON.stringify(stamp(arch.ui, 'gutter-ui/1')));
    }
    if (arch.annotations && typeof arch.annotations === 'object') {
      for (const key of Object.keys(arch.annotations).sort()) {
        const doc = arch.annotations[key];
        if (!doc || typeof doc !== 'object') continue;
        const name = String(key).endsWith('.json') ? String(key) : `${key}.json`;
        await putIfChanged(`annotations/${name}`, JSON.stringify(stamp(doc, 'gutter-anchors/1')));
      }
    }

    // --- bookmarks and per-book reader preferences (/3), merged non-destructively
    if (arch.bookmarks !== undefined && arch.bookmarks !== null) {
      const existingDoc = await readJsonLogical('preferences/bookmarks.json');
      const existing = existingDoc ? normaliseBookmarksDocument(existingDoc) : null;
      const incoming = normaliseBookmarksDocument(arch.bookmarks);
      let out;
      if (!existing) {
        out = incoming;
      } else {
        out = deepClone(existing);
        for (const [key, value] of Object.entries(incoming)) {
          if (key === 'format' || key === 'schema_version') continue;
          if (SHA_RE.test(key) && Array.isArray(value)) {
            out[key] = mergeBookmarkListForImport(out[key], value);
          } else if (key === 'tombstones' && isPlainObject(value)) {
            out.tombstones = mergeTombstoneMaps(out.tombstones, value);
          } else {
            out[key] = deepClone(value);
          }
        }
        out.format = 'gutter-bookmarks/1';
        if (!Number.isInteger(out.schema_version) || out.schema_version < 2) out.schema_version = 2;
      }
      await putIfChanged('preferences/bookmarks.json', JSON.stringify(out));
    }
    if (arch.bookPreferences !== undefined && arch.bookPreferences !== null) {
      const existingDoc = await readJsonLogical('preferences/reading-books.json');
      const existing = existingDoc ? normaliseBookPreferencesDocument(existingDoc) : null;
      const incoming = normaliseBookPreferencesDocument(arch.bookPreferences);
      let out;
      if (!existing) {
        out = incoming;
      } else {
        out = deepClone(existing);
        for (const [key, value] of Object.entries(incoming)) {
          if (key === 'format' || key === 'schema_version') continue;
          if (key === 'books' && isPlainObject(value)) {
            if (!isPlainObject(out.books)) out.books = {};
            for (const [bookSha, prefs] of Object.entries(value)) {
              if (isPlainObject(prefs)) {
                const base = isPlainObject(out.books[bookSha]) ? deepClone(out.books[bookSha]) : {};
                for (const [prefKey, prefValue] of Object.entries(prefs)) {
                  base[prefKey] = deepClone(prefValue);
                }
                out.books[bookSha] = base;
              } else {
                out.books[bookSha] = deepClone(prefs);
              }
            }
          } else {
            out[key] = deepClone(value);
          }
        }
        out.format = 'gutter-reading-books/1';
        if (!Number.isInteger(out.schema_version) || out.schema_version < 2) out.schema_version = 2;
      }
      await putIfChanged('preferences/reading-books.json', JSON.stringify(out));
    }

    // --- custom cover bytes (hash-verified)
    const coverDoc = arch.customCovers && arch.customCovers.covers ? arch.customCovers.covers : {};
    for (const sha of Object.keys(coverDoc).sort()) {
      const info = coverDoc[sha];
      const bytes = info && bytesFromBase64(info.bytes_base64);
      if (!SHA_RE.test(sha) || !bytes) {
        rejected.push({ sha256: sha, reason: 'invalid custom cover' });
        continue;
      }
      const digest = await sha256Hex(bytes);
      if (digest !== sha) {
        rejected.push({ sha256: sha, reason: 'custom-cover-hash-mismatch' });
        continue;
      }
      await putIfChanged(`custom-covers/${sha}`, bytes);
    }

    let changed = false;
    if (puts.size > 0) {
      const tx = await beginTransaction();
      for (const [path, bytes] of puts) await tx.put(path, bytes);
      await commitTransaction(tx);
      changed = true;
    }
    if (imported.length > 0 || changed) {
      self.books = bookList;
      self.integrity = 'ok';
    }
    return { ok: true, changed, imported, rejected };
  }
}

const ARCHIVE_SECTIONS = new Set([
  'format',
  'version',
  'exported_at',
  'books',
  'notes',
  'organisation',
  'metadata',
  'history',
  'preferences',
  'ui',
  'annotations',
  'customCovers',
  'bookmarks',
  'bookPreferences',
  'manifest',
]);

/**
 * Validate and normalise a `/2` complete archive or a legacy `/1` archive
 * (including the shipped app's extra top-level sections and map-form custom
 * covers).  Unknown sections and future versions are refused with a named
 * problem and zero storage effects.
 */
export async function normaliseArchive(doc) {
  const problems = [];
  const fail = (format = null, version = null, archive = null) => ({
    ok: false,
    format,
    version,
    archive,
    problems,
  });
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    problems.push('archive is not an object');
    return fail();
  }
  const format = typeof doc.format === 'string' ? doc.format : null;
  const version = doc.version == null ? null : Number(doc.version);
  if (
    !format ||
    (format !== 'gutter-library-export/1' &&
      format !== 'gutter-library-export/2' &&
      format !== 'gutter-library-export/3')
  ) {
    problems.push(`unsupported archive format ${String(format)} version ${String(doc.version)}`);
    return fail(format, Number.isInteger(version) ? version : null);
  }
  const maxVersion =
    format === EXPORT_FORMAT_V3 ? 3 : format === EXPORT_FORMAT_V2 ? 2 : 1;
  const defaultVersion =
    format === EXPORT_FORMAT_V3 ? 3 : format === EXPORT_FORMAT_V2 ? 2 : 1;
  const effectiveVersion = version == null ? defaultVersion : version;
  if (!Number.isInteger(effectiveVersion) || effectiveVersion < 1) {
    problems.push(`invalid archive version ${String(doc.version)}`);
    return fail(format, Number.isInteger(effectiveVersion) ? effectiveVersion : null);
  }
  if (effectiveVersion > maxVersion) {
    problems.push(
      `future archive version ${effectiveVersion} is newer than supported version ${maxVersion} for ${format}`
    );
    return fail(format, effectiveVersion);
  }
  for (const key of Object.keys(doc)) {
    if (!ARCHIVE_SECTIONS.has(key)) problems.push(`unrecognised archive section: ${key}`);
  }
  const archive = { format, version: effectiveVersion };
  if (doc.exported_at !== undefined) archive.exported_at = doc.exported_at;
  if (doc.books !== undefined) {
    if (!Array.isArray(doc.books)) problems.push('archive books section is not an array');
    else archive.books = deepClone(doc.books);
  }
  if (doc.notes !== undefined) {
    if (!Array.isArray(doc.notes)) problems.push('archive notes section is not an array');
    else archive.notes = deepClone(doc.notes);
  }
  for (const [key, expected] of [
    ['organisation', 'object'],
    ['metadata', 'object'],
    ['history', 'object'],
    ['preferences', 'object'],
    ['ui', 'object'],
  ]) {
    if (doc[key] === undefined || doc[key] === null) continue;
    if (typeof doc[key] !== 'object' || Array.isArray(doc[key])) {
      problems.push(`archive ${key} section is not an object`);
    } else {
      archive[key] = deepClone(doc[key]);
    }
  }
  if (doc.annotations !== undefined && doc.annotations !== null) {
    if (typeof doc.annotations !== 'object' || Array.isArray(doc.annotations)) {
      problems.push('archive annotations section is not an object map');
    } else {
      archive.annotations = deepClone(doc.annotations);
    }
  }
  if (doc.customCovers !== undefined && doc.customCovers !== null) {
    const cc = doc.customCovers;
    if (typeof cc !== 'object' || Array.isArray(cc)) {
      problems.push('archive customCovers section has an unexpected shape');
    } else if (cc.covers && typeof cc.covers === 'object' && !Array.isArray(cc.covers)) {
      archive.customCovers = {
        format: cc.format || 'gutter-custom-covers/1',
        version: cc.version || 1,
        covers: deepClone(cc.covers),
      };
    } else {
      const covers = {};
      for (const [key, value] of Object.entries(cc)) {
        if (key === 'format' || key === 'version' || key === 'exported_at') continue;
        if (value && typeof value === 'object') covers[key] = deepClone(value);
      }
      archive.customCovers = { format: 'gutter-custom-covers/1', version: 1, covers };
    }
  }
  for (const key of ['bookmarks', 'bookPreferences']) {
    if (doc[key] === undefined) continue;
    if (!isPlainObject(doc[key])) {
      problems.push(`archive ${key} section is not an object`);
    } else {
      archive[key] = deepClone(doc[key]);
    }
  }
  if (doc.manifest !== undefined) archive.manifest = deepClone(doc.manifest);
  if (problems.length) return fail(format, effectiveVersion, archive);
  return { ok: true, format, version: effectiveVersion, archive, problems: [] };
}

export { INDEX_DIR, INDEX_NAME, readText, plainTextDocument };
