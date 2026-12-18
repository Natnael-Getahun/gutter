// The annotation store: one JSON document per book, under `annotations/`.
//
// It sits on the existing generic OPFS file API, so the shelf's own files,
// index and formats are untouched.  Each document is replaced with
// writeTextAtomic, which commits atomically; a crash leaves the previous
// document, never half of a new one.
//
// The document shape stays `format: 'gutter-anchors/1'`, document
// `schema_version: 2`, with unknown top-level fields and unknown annotation
// fields preserved untouched.  Loading never rewrites a legacy mark.

import { readText, writeTextAtomic } from '../store/opfs-store.js';

export const DIR = 'annotations';
export const FORMAT = 'gutter-anchors/1';
export const SCHEMA_VERSION = 2;

function emptyBook(book) {
  return {
    format: FORMAT,
    schema_version: SCHEMA_VERSION,
    book: book || '',
    annotations: [],
    position: null,
    updated: null,
  };
}

export class AnnotationStore {
  constructor() {
    this.key = '';
    this.doc = emptyBook('');
    this.loaded = false;
    this.pending = Promise.resolve(true);
    this.lastError = null;
  }

  fileName(book) {
    const safe = String(book || 'unbound').replace(/[^A-Za-z0-9._-]/g, '_');
    return `${safe}.json`;
  }

  /** Load the current book's document; a missing/unreadable file is an empty notebook. */
  async open(book) {
    const key = String(book || '');
    if (this.loaded && key === this.key) return this.doc;
    this.key = key;
    this.loaded = true;
    let doc = null;
    if (key) {
      try {
        const raw = await readText(DIR, this.fileName(key));
        if (raw) doc = JSON.parse(raw);
      } catch {
        doc = null;
      }
    }
    if (!doc || !Array.isArray(doc.annotations)) doc = emptyBook(key);
    doc.format = doc.format || FORMAT;
    doc.schema_version = Number.isInteger(doc.schema_version) ? doc.schema_version : SCHEMA_VERSION;
    doc.book = key;
    doc.annotations = doc.annotations.filter((a) => a && typeof a === 'object');
    this.doc = doc;
    return doc;
  }

  close() {
    this.key = '';
    this.doc = emptyBook('');
    this.loaded = false;
  }

  get annotations() {
    return this.doc.annotations;
  }

  /**
   * Serialise the current document to OPFS, in order after any earlier write.
   * Resolves `true` on a committed write and `false` on failure (leaving the
   * in-memory notebook usable and `lastError` observable); it never swallows a
   * failure silently or rejects a queued write.
   */
  save() {
    const key = this.key;
    const doc = this.doc;
    if (!key) return this.pending;
    let payload;
    try {
      payload = JSON.stringify({
        ...doc,
        format: doc.format || FORMAT,
        schema_version: Number.isInteger(doc.schema_version) ? doc.schema_version : SCHEMA_VERSION,
        book: key,
        annotations: doc.annotations,
        position: doc.position || null,
        updated: new Date().toISOString(),
      });
    } catch (err) {
      this.lastError = err;
      return Promise.resolve(false);
    }
    const run = this.pending
      .catch(() => true)
      .then(() => writeTextAtomic(DIR, this.fileName(key), payload))
      .then(
        () => {
          this.lastError = null;
          return true;
        },
        (err) => {
          this.lastError = err;
          return false;
        }
      );
    this.pending = run;
    return run;
  }
}
