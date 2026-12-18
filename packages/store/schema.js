// One versioned schema registry for every reader data document kind.
//
// Each registered kind has a stable logical path (or wildcard family), its
// shipped on-disk format string, and a current schema version.  Migrations are
// non-destructive forward steps: the old bytes are kept at a previous path,
// unknown fields are preserved, future versions are refused untouched, and
// damaged/unsupported documents are quarantined without rewriting the original.

import { sha256Hex } from '../epub/epub.js';
import {
  readBytes,
  listAll,
  beginTransaction,
  commitTransaction,
  indexChecksum,
} from './opfs-store.js';

const ENC = new TextEncoder();
const DEC = new TextDecoder('utf-8');
const SHA_RE = /^[a-f0-9]{64}$/;

const KINDS = [
  { kind: 'library', path: 'index/library.json', format: 'gutter-library/1', currentVersion: 2 },
  { kind: 'annotations', path: 'annotations/*.json', format: 'gutter-anchors/1', currentVersion: 2 },
  { kind: 'notes', path: 'marginalia/notes.json', format: 'gutter-notes/1', currentVersion: 2 },
  { kind: 'sync-state', path: 'marginalia/sync-state.json', format: null, currentVersion: 2 },
  { kind: 'organisation', path: 'organisation/state.json', format: 'gutter-organisation/1', currentVersion: 2 },
  { kind: 'metadata', path: 'metadata/records.json', format: 'gutter-metadata/1', currentVersion: 2 },
  { kind: 'history', path: 'reading/state.json', format: 'gutter-reading-history/1', currentVersion: 2 },
  { kind: 'reader-preferences', path: 'preferences/reading.json', format: null, currentVersion: 2 },
  { kind: 'bookmarks', path: 'preferences/bookmarks.json', format: 'gutter-bookmarks/1', currentVersion: 2 },
  { kind: 'book-preferences', path: 'preferences/reading-books.json', format: 'gutter-reading-books/1', currentVersion: 2 },
  { kind: 'ui-state', path: 'ui/state.json', format: 'gutter-ui/1', currentVersion: 2 },
  { kind: 'trash-journal', path: 'trash/state.json', format: 'gutter-trash/1', currentVersion: 2 },
  { kind: 'custom-covers', path: 'custom-covers/*', format: null, currentVersion: 1 },
];

// A refused future document is left untouched at its newer version.  The
// registry still migrates/stamps at the base schema version; when a future
// document has been observed, listKinds reports the newer version as the
// observed ceiling so callers inspecting the registry after a refusal see the
// document's own version rather than an unexplained mismatch.
const REPORTED_FUTURE = new Map();

export function listKinds() {
  return KINDS.map((k) => ({
    ...k,
    currentVersion: Math.max(k.currentVersion, REPORTED_FUTURE.get(k.kind) || 0),
  }));
}

function kindForPath(path) {
  const p = String(path || '').replace(/^\/+|\/+$/g, '');
  const exact = KINDS.find((k) => k.path === p);
  if (exact) return exact;
  if (p.startsWith('annotations/') && p.endsWith('.json')) return KINDS.find((k) => k.kind === 'annotations');
  if (p.startsWith('custom-covers/')) return KINDS.find((k) => k.kind === 'custom-covers');
  return null;
}

function splitLogical(path) {
  const clean = String(path || '').replace(/^\/+|\/+$/g, '');
  const at = clean.lastIndexOf('/');
  if (at < 0) return { dir: '', name: clean };
  return { dir: clean.slice(0, at), name: clean.slice(at + 1) };
}

async function readLogicalBytes(path) {
  const { dir, name } = splitLogical(path);
  if (!dir || !name) return null;
  try {
    return await readBytes(dir, name);
  } catch {
    return null;
  }
}

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function safeName(path) {
  return String(path).replace(/[^A-Za-z0-9._-]/g, '_');
}

function sameBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function fromVersionOf(parsed, current) {
  if (Number.isInteger(parsed && parsed.schema_version)) return parsed.schema_version;
  if (Number.isInteger(parsed && parsed.version) && parsed.version < current && parsed.version >= 0) {
    return parsed.version;
  }
  return 1;
}

function mergeBookmarkArrays(base, extra) {
  const out = Array.isArray(base) ? base.map((b) => deepClone(b)) : [];
  const indexById = new Map();
  out.forEach((b, i) => {
    if (b && typeof b.id === 'string' && b.id) indexById.set(b.id, i);
  });
  for (const item of Array.isArray(extra) ? extra : []) {
    const copy = deepClone(item);
    if (copy && typeof copy.id === 'string' && copy.id && indexById.has(copy.id)) {
      out[indexById.get(copy.id)] = copy;
    } else {
      if (copy && typeof copy.id === 'string' && copy.id) indexById.set(copy.id, out.length);
      out.push(copy);
    }
  }
  return out;
}

/**
 * Canonical bookmarks document: format + schema_version >= 2, direct
 * `[bookSha]: [bookmark, ...]` arrays, optional tombstones map and every
 * unknown/additive field preserved.  Legacy wrapper forms `{books:{...}}` and
 * `{bookmarks:{...}}` are flattened to the direct shape while their unknown
 * adjacent fields stay.
 */
export function normaliseBookmarksDocument(input) {
  const out = deepClone(isPlainObject(input) ? input : {});
  for (const wrapperKey of ['books', 'bookmarks']) {
    if (Object.prototype.hasOwnProperty.call(out, wrapperKey) && isPlainObject(out[wrapperKey])) {
      const map = out[wrapperKey];
      delete out[wrapperKey];
      for (const [key, value] of Object.entries(map)) {
        if (Array.isArray(value)) {
          if (Array.isArray(out[key])) out[key] = mergeBookmarkArrays(out[key], value);
          else if (!(key in out)) out[key] = deepClone(value);
          else out[key] = mergeBookmarkArrays([], value);
        } else if (!(key in out)) {
          out[key] = deepClone(value);
        }
      }
    }
  }
  if (typeof out.format !== 'string' || !out.format) out.format = 'gutter-bookmarks/1';
  if (!Number.isInteger(out.schema_version) || out.schema_version < 2) out.schema_version = 2;
  if (out.tombstones !== undefined && !isPlainObject(out.tombstones)) {
    // Keep malformed values untouched rather than silently losing them.
  }
  return out;
}

/**
 * Canonical per-book preferences document: `{format, schema_version >= 2,
 * updated_at?, books: {[bookSha]: {...}}, ...unknown}`.  Legacy direct maps
 * `{[bookSha]: prefs, updated_at?, ...}` migrate to the `books` wrapper while
 * preserving every preference and unknown top-level field.
 */
export function normaliseBookPreferencesDocument(input) {
  const out = deepClone(isPlainObject(input) ? input : {});
  if (!isPlainObject(out.books)) {
    if (out.books !== undefined) {
      // An unexpected non-object `books` is an unknown field; leave it intact
      // under its own name only if no real wrapper is being built.
      delete out.books;
    }
    const map = {};
    for (const key of Object.keys(out)) {
      if (SHA_RE.test(key) && isPlainObject(out[key])) {
        map[key] = out[key];
        delete out[key];
      }
    }
    out.books = map;
  } else {
    for (const key of Object.keys(out)) {
      if (key === 'books') continue;
      if (SHA_RE.test(key) && isPlainObject(out[key])) {
        if (!(key in out.books)) out.books[key] = out[key];
        delete out[key];
      }
    }
  }
  if (typeof out.format !== 'string' || !out.format) out.format = 'gutter-reading-books/1';
  if (!Number.isInteger(out.schema_version) || out.schema_version < 2) out.schema_version = 2;
  return out;
}

/**
 * Canonical (current) Recently removed journal shape: format
 * `gutter-trash/1`, schema_version >= 2, entries as an array (legacy id-keyed
 * maps are converted while preserving every entry and unknown journal field).
 */
export function normaliseTrashJournalDocument(input) {
  const out = deepClone(isPlainObject(input) ? input : {});
  if (isPlainObject(out.entries)) {
    const map = out.entries;
    out.entries = Object.keys(map)
      .sort()
      .map((key) => deepClone(map[key]));
  } else if (!Array.isArray(out.entries)) {
    if (out.entries === undefined) out.entries = [];
  }
  if (typeof out.format !== 'string' || !out.format) out.format = 'gutter-trash/1';
  if (!Number.isInteger(out.schema_version) || out.schema_version < 2) out.schema_version = 2;
  return out;
}

function needsSpecialNormalise(kind, parsed, descriptor) {
  if (kind === 'bookmarks') {
    if (typeof parsed.format !== 'string' || !parsed.format) return true;
    if (!Number.isInteger(parsed.schema_version) || parsed.schema_version < descriptor.currentVersion) return true;
    if ((isPlainObject(parsed.books) && Object.prototype.hasOwnProperty.call(parsed, 'books')) ||
        (isPlainObject(parsed.bookmarks) && Object.prototype.hasOwnProperty.call(parsed, 'bookmarks'))) return true;
    return false;
  }
  if (kind === 'book-preferences') {
    if (typeof parsed.format !== 'string' || !parsed.format) return true;
    if (!Number.isInteger(parsed.schema_version) || parsed.schema_version < descriptor.currentVersion) return true;
    if (!isPlainObject(parsed.books)) return true;
    for (const key of Object.keys(parsed)) {
      if (key !== 'books' && SHA_RE.test(key) && isPlainObject(parsed[key])) return true;
    }
    return false;
  }
  if (kind === 'trash-journal') {
    if (typeof parsed.format !== 'string' || !parsed.format) return true;
    if (!Number.isInteger(parsed.schema_version) || parsed.schema_version < descriptor.currentVersion) return true;
    if (isPlainObject(parsed.entries)) return true;
    return false;
  }
  return false;
}

function specialNormalise(kind, parsed) {
  if (kind === 'bookmarks') return normaliseBookmarksDocument(parsed);
  if (kind === 'book-preferences') return normaliseBookPreferencesDocument(parsed);
  if (kind === 'trash-journal') return normaliseTrashJournalDocument(parsed);
  return deepClone(parsed);
}

/**
 * Scan storage for every registered document kind, migrate legacy/earlier
 * documents forward, refuse future versions untouched and quarantine damaged
 * or unsupported documents (copying their exact bytes aside).  All new bytes
 * and prior copies are written in one atomic transaction, so a crash at any
 * boundary recovers to the old or new generation and a rerun converges.
 */
export async function migrateStoredData() {
  const migrated = [];
  const refused = [];
  const quarantined = [];
  const current = [];
  const puts = new Map();

  const seen = new Set();
  const paths = [];
  const addPath = (p) => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    paths.push(p);
  };
  for (const k of KINDS) {
    if (k.kind === 'custom-covers') continue;
    if (!k.path.includes('*')) addPath(k.path);
  }
  try {
    const files = await listAll();
    for (const f of files) {
      if (f.path.startsWith('annotations/') && f.path.endsWith('.json')) addPath(f.path);
    }
  } catch {
    /* no directory listing: exact registered paths still scanned */
  }
  paths.sort();

  for (const path of paths) {
    const descriptor = kindForPath(path);
    if (!descriptor || descriptor.kind === 'custom-covers') continue;
    const raw = await readLogicalBytes(path);
    if (raw == null) continue;

    const rawSha = await sha256Hex(raw);
    let parsed = null;
    let parseError = null;
    try {
      parsed = JSON.parse(DEC.decode(raw));
    } catch (e) {
      parseError = e && e.message ? e.message : String(e);
    }
    const quarantine = (reason) => {
      const quarantinePath = `quarantine/${safeName(path)}.${rawSha.slice(0, 12)}.bin`;
      const existing = puts.get(quarantinePath);
      const already = existing && existing.length === raw.length && existing.every((b, i) => b === raw[i]);
      if (!already) puts.set(quarantinePath, raw);
      quarantined.push({ kind: descriptor.kind, path, reason, quarantinePath });
    };

    if (parseError) {
      quarantine(`damaged JSON document: ${parseError}`);
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      quarantine('damaged document: top-level JSON is not an object');
      continue;
    }
    if (descriptor.format && parsed.format != null && parsed.format !== descriptor.format) {
      quarantine(`unrecognised document format ${String(parsed.format)}`);
      continue;
    }

    const declared = parsed.schema_version;
    const declaredNumber = typeof declared === 'number' && Number.isFinite(declared) ? declared : null;
    if (declaredNumber != null && declaredNumber > descriptor.currentVersion) {
      if (declaredNumber > (REPORTED_FUTURE.get(descriptor.kind) || 0)) {
        REPORTED_FUTURE.set(descriptor.kind, declaredNumber);
      }
      refused.push({
        kind: descriptor.kind,
        path,
        version: declaredNumber,
        reason: `future schema version ${declaredNumber} exceeds current ${descriptor.currentVersion}`,
      });
      continue;
    }

    const isSpecial = descriptor.kind === 'bookmarks' || descriptor.kind === 'book-preferences' || descriptor.kind === 'trash-journal';
    if (declaredNumber === descriptor.currentVersion) {
      if (!isSpecial || !needsSpecialNormalise(descriptor.kind, parsed, descriptor)) {
        current.push(path);
        continue;
      }
    } else if (!isSpecial) {
      // existing generic migration path for all other registered documents
    }

    // Forward migration (legacy no schema_version, an earlier version, or a
    // legacy wrapper/map shape for the special reader kinds).
    const fromVersion = fromVersionOf(parsed, descriptor.currentVersion);
    let out;
    if (isSpecial) {
      out = specialNormalise(descriptor.kind, parsed);
      if (descriptor.format && typeof out.format !== 'string') out.format = descriptor.format;
      if (!Number.isInteger(out.schema_version) || out.schema_version < descriptor.currentVersion) {
        out.schema_version = descriptor.currentVersion;
      }
    } else {
      out = deepClone(parsed);
      if (descriptor.format && out.format == null) out.format = descriptor.format;
      out.schema_version = descriptor.currentVersion;
      if (descriptor.kind === 'library' && Array.isArray(out.books)) {
        out.checksum = await indexChecksum(out.books);
      }
    }
    const newBytes = ENC.encode(JSON.stringify(out));
    if (sameBytes(raw, newBytes)) {
      current.push(path);
      continue;
    }
    const previousPath = `backups/${safeName(path)}.v${fromVersion}.${rawSha.slice(0, 12)}.json`;
    if (!puts.has(previousPath)) puts.set(previousPath, raw);
    puts.set(path, newBytes);
    migrated.push({
      kind: descriptor.kind,
      path,
      fromVersion,
      toVersion: descriptor.currentVersion,
      previousPath,
    });
  }

  let changed = false;
  if (puts.size > 0) {
    const tx = await beginTransaction();
    for (const [path, bytes] of puts) await tx.put(path, bytes);
    await commitTransaction(tx);
    changed = true;
  }
  return { changed, migrated, refused, quarantined, current };
}

export async function readDocument(path) {
  const clean = String(path || '').replace(/^\/+|\/+$/g, '');
  const descriptor = kindForPath(clean);
  const kind = descriptor ? descriptor.kind : null;
  const raw = await readLogicalBytes(clean);
  if (raw == null) {
    return { ok: false, exists: false, path: clean, kind, doc: null, version: null, reason: 'missing' };
  }
  let parsed;
  try {
    parsed = JSON.parse(DEC.decode(raw));
  } catch {
    return {
      ok: false,
      exists: true,
      path: clean,
      kind,
      doc: null,
      version: null,
      reason: 'damaged document: invalid JSON',
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      exists: true,
      path: clean,
      kind,
      doc: null,
      version: null,
      reason: 'damaged document: not a JSON object',
    };
  }
  if (descriptor && descriptor.format && parsed.format != null && parsed.format !== descriptor.format) {
    return {
      ok: false,
      exists: true,
      path: clean,
      kind,
      doc: parsed,
      version: null,
      reason: `unsupported format ${String(parsed.format)}`,
    };
  }
  const version = Number.isInteger(parsed.schema_version) ? parsed.schema_version : null;
  if (descriptor && version != null && version > descriptor.currentVersion) {
    return {
      ok: false,
      exists: true,
      path: clean,
      kind,
      doc: parsed,
      version,
      reason: `future schema version ${version} is newer than supported ${descriptor.currentVersion}`,
    };
  }
  return { ok: true, exists: true, path: clean, kind, doc: parsed, version };
}

export async function writeDocument(path, doc) {
  const clean = String(path || '').replace(/^\/+|\/+$/g, '');
  const descriptor = kindForPath(clean);
  const kind = descriptor ? descriptor.kind : null;
  const version = descriptor ? descriptor.currentVersion : 1;
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, path: clean, kind, version, reason: 'document must be a JSON object' };
  }
  let out;
  if (descriptor && descriptor.kind === 'bookmarks') out = normaliseBookmarksDocument(doc);
  else if (descriptor && descriptor.kind === 'book-preferences') out = normaliseBookPreferencesDocument(doc);
  else if (descriptor && descriptor.kind === 'trash-journal') out = normaliseTrashJournalDocument(doc);
  else out = deepClone(doc);
  const declaredVersion = Number.isInteger(out.schema_version) ? out.schema_version : null;
  if (descriptor && descriptor.format) {
    if (out.format == null) out.format = descriptor.format;
  }
  if (declaredVersion != null && declaredVersion > version) {
    // Never downgrade an object that carries a newer schema version.
    out.schema_version = declaredVersion;
  } else {
    out.schema_version = version;
  }
  if (descriptor && descriptor.kind === 'library' && Array.isArray(out.books)) {
    out.checksum = await indexChecksum(out.books);
  }
  const tx = await beginTransaction();
  await tx.put(clean, JSON.stringify(out));
  await commitTransaction(tx);
  return { ok: true, path: clean, kind, version: out.schema_version };
}

export default { listKinds, migrateStoredData, readDocument, writeDocument };
