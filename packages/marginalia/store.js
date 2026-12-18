// The marginalia note store.
//
// Note bodies are the reader's own pencil, not annotations: they live in a
// separate OPFS document under `marginalia/`, keyed by the anchor's annotation
// id.  The anchor's `annotations/<book>.json` is never touched.  The document is
// replaced with the existing atomic text writer, so a kill leaves the previous
// note list rather than half a note.

import { readText, writeTextAtomic } from '../store/opfs-store.js';

export const DIR = 'marginalia';
export const NAME = 'notes.json';
export const FORMAT = 'gutter-notes/1';

const BASE_NOTE_FIELDS = new Set(['id', 'annotation_id', 'text', 'created', 'updated']);

/** Unknown own enumerable fields on a note survive load/save/merge/import. */
function noteExtras(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const key of Object.keys(raw)) {
    if (BASE_NOTE_FIELDS.has(key)) continue;
    const value = raw[key];
    if (value === undefined) continue;
    out[key] = value;
  }
  return out;
}

function cleanNote(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id : '';
  const annotationId = typeof raw.annotation_id === 'string' ? raw.annotation_id : '';
  const text = typeof raw.text === 'string' ? raw.text : '';
  if (!id || !annotationId) return null;
  return {
    ...noteExtras(raw),
    id,
    annotation_id: annotationId,
    text,
    created: typeof raw.created === 'string' ? raw.created : '',
    updated: typeof raw.updated === 'string' ? raw.updated : '',
  };
}

function isConflictId(id) {
  return String(id || '').startsWith('conflict:');
}

function isLiveNote(note) {
  return Boolean(note && !isConflictId(note.id) && String(note.text || '').trim());
}

function serializableNotes(notes) {
  return (Array.isArray(notes) ? notes : []).map((n) => ({
    ...noteExtras(n),
    id: n.id,
    annotation_id: n.annotation_id,
    text: n.text,
    created: n.created,
    updated: n.updated,
  }));
}

function notesPayload(notes) {
  return JSON.stringify({ format: FORMAT, schema_version: 2, notes: serializableNotes(notes) });
}

/** The live, portable note records: no conflict copies and no empty tombstones. */
export function liveNotesFrom(notes) {
  const out = [];
  const seenIds = new Set();
  const seenAnnotations = new Set();
  for (const raw of Array.isArray(notes) ? notes : []) {
    const note = cleanNote(raw);
    if (!isLiveNote(note)) continue;
    if (seenIds.has(note.id) || seenAnnotations.has(note.annotation_id)) continue;
    seenIds.add(note.id);
    seenAnnotations.add(note.annotation_id);
    out.push({
      ...noteExtras(note),
      id: note.id,
      annotation_id: note.annotation_id,
      text: note.text,
      created: note.created,
      updated: note.updated,
    });
  }
  return out;
}

/**
 * Merge incoming note records into an existing list.
 *
 * Dedupe is by note id and by annotation id: a note already present for the
 * same annotation is never duplicated.  Empty/whitespace records (the synced
 * tombstone form) and conflict copies are refused.  When an incoming record
 * names an existing annotation with different wording it is refused as a
 * conflict, so a local edit or a deleted note is never overwritten by a stale
 * archive.  Unchanged records keep their original timestamps, which makes a
 * repeat import byte-for-byte idempotent.
 */
export function mergeNoteList(existing, incoming) {
  const out = [];
  const byId = new Map();
  const byAnnotation = new Map();
  let keptConflicts = 0;
  for (const raw of Array.isArray(existing) ? existing : []) {
    const note = cleanNote(raw);
    if (!note) continue;
    if (isConflictId(note.id)) {
      out.push(note);
      keptConflicts += 1;
      continue;
    }
    if (!String(note.text || '').trim()) continue;
    if (byId.has(note.id) || byAnnotation.has(note.annotation_id)) continue;
    out.push(note);
    byId.set(note.id, note);
    byAnnotation.set(note.annotation_id, note);
  }
  let added = 0;
  let unchanged = 0;
  let skipped = 0;
  for (const raw of Array.isArray(incoming) ? incoming : []) {
    const note = cleanNote(raw);
    if (!note || isConflictId(note.id) || !String(note.text || '').trim()) {
      skipped += 1;
      continue;
    }
    const sameId = byId.get(note.id) || null;
    const sameAnnotation = byAnnotation.get(note.annotation_id) || null;
    if (sameId || sameAnnotation) {
      const at = sameId || sameAnnotation;
      if (at.text === note.text && at.annotation_id === note.annotation_id) {
        unchanged += 1;
      } else {
        skipped += 1;
      }
      continue;
    }
    out.push(note);
    byId.set(note.id, note);
    byAnnotation.set(note.annotation_id, note);
    added += 1;
  }
  return { notes: out, added, unchanged, skipped, conflicts: keptConflicts };
}

/** Read the live note records straight from the OPFS document (no mount needed). */
export async function readLiveNotes() {
  let doc = null;
  try {
    const raw = await readText(DIR, NAME);
    if (raw) doc = JSON.parse(raw);
  } catch {
    doc = null;
  }
  const list = doc && Array.isArray(doc.notes) ? doc.notes : [];
  const merged = mergeNoteList([], list);
  return liveNotesFrom(merged.notes);
}

/**
 * Merge records into the OPFS note document with one atomic replacement.
 * Nothing is written when the merge changed nothing.
 */
export async function mergeNotesDocument(incoming) {
  let existing = [];
  try {
    const raw = await readText(DIR, NAME);
    if (raw) {
      const doc = JSON.parse(raw);
      if (doc && Array.isArray(doc.notes)) existing = doc.notes;
    }
  } catch {
    existing = [];
  }
  const merged = mergeNoteList(existing, incoming);
  const changed = merged.added > 0;
  if (changed) {
    await writeTextAtomic(DIR, NAME, notesPayload(merged.notes));
  }
  return {
    added: merged.added,
    unchanged: merged.unchanged,
    skipped: merged.skipped,
    changed,
    notes: liveNotesFrom(merged.notes),
  };
}

export class NoteStore {
  constructor() {
    this.notes = [];
    this.loaded = false;
    this.loading = null;
    this.pending = Promise.resolve(true);
    this.lastError = null;
  }

  /** Load once; notes created before the read lands are merged, not dropped. */
  load() {
    if (this.loading) return this.loading;
    this.loading = (async () => {
      let doc = null;
      try {
        const raw = await readText(DIR, NAME);
        if (raw) doc = JSON.parse(raw);
      } catch {
        doc = null;
      }
      const loaded = doc && Array.isArray(doc.notes) ? doc.notes.map(cleanNote).filter(Boolean) : [];
      const known = new Set(loaded.map((n) => n.id));
      for (const note of this.notes) {
        if (!known.has(note.id)) loaded.push(note);
      }
      this.notes = loaded;
      this.loaded = true;
      return this.notes;
    })();
    return this.loading;
  }

  /** The in-flight write (if any), awaited by __gutterNotes.ready(). */
  flush() {
    return this.pending;
  }

  /**
   * Serialise the whole note document, in order after any earlier write.
   * Resolves `true` on a committed write and `false` on failure (leaving the
   * in-memory notes usable and `lastError` observable); it never swallows a
   * failure silently or rejects a queued write.
   */
  save() {
    let payload;
    try {
      payload = notesPayload(this.notes);
    } catch (err) {
      this.lastError = err;
      return Promise.resolve(false);
    }
    const run = this.pending
      .catch(() => true)
      .then(() => writeTextAtomic(DIR, NAME, payload))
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

  /**
   * Merge the sync engine's visible note leaves into this document.
   *
   * An op is `{note_id, annotation_id, text, updated, base}`. Notes merge by
   * `note_id`; `updated` is the ledger's version token and is compared as an
   * opaque string. A version whose `base` is an ancestor of the op (the local
   * record is at that base, or behind it on the same lineage) is a causal edit
   * and replaces the text. A create that replays on the device that made it
   * reconciles the local timestamp to the token. When two devices really did
   * edit from the same base, both whole texts are kept: the greater token holds
   * `note_id`, and the lesser is a flagged copy under
   * `conflict:<note_id>:<losing updated>`, sharing the annotation id. Only the
   * base note fields plus any unknown additive fields are kept, so the conflict
   * survives a reload with no sidecar field.
   *
   * `save()` is called once after a batch that changed anything; an empty batch
   * writes nothing.
   */
  async applyRemote(ops) {
    const list = Array.isArray(ops) ? ops : [];
    const applied = [];
    const conflicts = [];
    const unchanged = [];
    if (list.length === 0) return { applied, conflicts, unchanged };
    if (!this.loaded) await this.load();
    const before = JSON.stringify(this.notes);
    let changed = false;
    for (const op of list) {
      if (!op || typeof op !== 'object') continue;
      const noteId = typeof op.note_id === 'string' ? op.note_id : '';
      const annotationId = typeof op.annotation_id === 'string' ? op.annotation_id : '';
      const text = typeof op.text === 'string' ? op.text : '';
      const updated = typeof op.updated === 'string' ? op.updated : '';
      if (!noteId || !annotationId || !updated) continue;
      const base = typeof op.base === 'string' ? op.base : null;
      // An empty-text note.set is the existing-schema tombstone for a deleted
      // note. It wins over any local record and never materialises a note.
      if (text === '') {
        const conflictPrefix = 'conflict:' + noteId + ':';
        const kept = this.notes.filter((n) => n.id !== noteId && !String(n.id).startsWith(conflictPrefix));
        if (kept.length !== this.notes.length) {
          this.notes = kept;
          applied.push({ note_id: noteId, annotation_id: annotationId });
          changed = true;
        } else {
          unchanged.push({ note_id: noteId, annotation_id: annotationId });
        }
        continue;
      }
      const record = this.notes.find((n) => n.id === noteId);
      if (!record) {
        this.notes.push({ id: noteId, annotation_id: annotationId, text, created: updated, updated });
        applied.push({ note_id: noteId, annotation_id: annotationId });
        changed = true;
        continue;
      }
      if (record.updated === updated) {
        unchanged.push({ note_id: noteId, annotation_id: annotationId });
        continue;
      }
      // A losing version that is already kept beside the note needs no work.
      if (this.notes.some((n) => n.id === 'conflict:' + noteId + ':' + updated)) {
        unchanged.push({ note_id: noteId, annotation_id: annotationId });
        continue;
      }
      // Causal: the edit was made against this record, or against an ancestor
      // of it (a chain whose intermediate versions are history, not state).
      if (base !== null && (record.updated === base || record.updated < base)) {
        record.text = text;
        record.updated = updated;
        record.annotation_id = annotationId;
        applied.push({ note_id: noteId, annotation_id: annotationId });
        changed = true;
        continue;
      }
      // The same create arriving back on the device that made it: reconcile the
      // local timestamp (the mount writes an ISO string) to the ledger token.
      if (base === null && record.text === text) {
        record.updated = updated;
        record.annotation_id = annotationId;
        applied.push({ note_id: noteId, annotation_id: annotationId });
        changed = true;
        continue;
      }
      // Two devices reached the same words: no conflict, converge on the greater.
      if (record.text === text) {
        if (updated > record.updated) {
          record.updated = updated;
          record.annotation_id = annotationId;
          applied.push({ note_id: noteId, annotation_id: annotationId });
          changed = true;
        } else {
          unchanged.push({ note_id: noteId, annotation_id: annotationId });
        }
        continue;
      }
      // A genuine concurrent edit: keep both whole texts, one flagged.
      const recordWins = record.updated > updated;
      const hiText = recordWins ? record.text : text;
      const hiUpdated = recordWins ? record.updated : updated;
      const loText = recordWins ? text : record.text;
      const loUpdated = recordWins ? updated : record.updated;
      const sharedAnnotation = record.annotation_id;
      record.text = hiText;
      record.updated = hiUpdated;
      const conflictId = 'conflict:' + noteId + ':' + loUpdated;
      const existing = this.notes.find((n) => n.id === conflictId);
      if (existing) {
        existing.text = loText;
        existing.updated = loUpdated;
        existing.annotation_id = sharedAnnotation;
      } else {
        this.notes.push({
          id: conflictId,
          annotation_id: sharedAnnotation,
          text: loText,
          created: loUpdated,
          updated: loUpdated,
        });
      }
      conflicts.push({
        annotation_id: sharedAnnotation,
        note_id: noteId,
        primary_id: noteId,
        conflict_id: conflictId,
        flagged_id: conflictId,
        texts: [hiText, loText],
      });
      changed = true;
    }
    // The document is written only when the batch left it different.  A
    // conflict copy that is already kept, re-observed on a later idle pull, is
    // not a change: writing it again would turn an idle sync into a
    // pull -> apply -> save loop.
    if (JSON.stringify(this.notes) !== before) await this.save();
    return { applied, conflicts, unchanged };
  }

  /**
   * Remove the flagged copies of one note.  The mount calls this only when the
   * ledger carries the person's adjudication (`resolve`), never on an ordinary
   * merge, so the store's fork semantics are unchanged.
   */
  dropConflicts(noteId) {
    const prefix = 'conflict:' + String(noteId) + ':';
    const kept = this.notes.filter((n) => !String(n.id).startsWith(prefix));
    if (kept.length === this.notes.length) return false;
    this.notes = kept;
    return true;
  }

  /**
   * Make one flagged reading the note's current text and drop that copy.  The
   * caller still has to write the document and emit the adjudication to the
   * sync engine, so a peer converges on the person's choice.
   */
  promoteConflict(noteId, conflictId) {
    const primary = this.notes.find((n) => n.id === noteId);
    const at = this.notes.findIndex((n) => n.id === conflictId);
    if (!primary || at < 0) return null;
    const conflict = this.notes[at];
    const text = conflict.text;
    this.notes.splice(at, 1);
    primary.text = text;
    return { id: primary.id, annotationId: primary.annotation_id, text };
  }
}
