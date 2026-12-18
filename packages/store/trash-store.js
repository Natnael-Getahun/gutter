// Transactional, content-addressed device-local Recently removed store.
//
// Layout (all plain files, deliberately outside the committed store manifest):
//
//   trash/state.json               committed journal (gutter-trash/1, entries[])
//   trash/blobs/<sha256>           content-addressed kept bytes
//   trash/generations/<gen>.json   retained prior committed journals
//   trash/quarantine/...           preserved damaged/misnamed bytes
//   trash/tmp/...                  unique staged temp files (recovery cleans)
//   trash/pending/...              committed restore/forward-recovery intents
//
// Every mutation that can leave a user-visible change stages complete bytes
// first and settles with an atomic move; recovery completes or restores from
// retained generations without ever silently resetting a damaged journal.

import { sha256Hex } from '../epub/epub.js';

const ENC = new TextEncoder();
const DEC = new TextDecoder('utf-8');
const SHA_RE = /^[a-f0-9]{64}$/;

const JOURNAL_PATH = 'trash/state.json';
const BLOBS_DIR = 'trash/blobs';
const TMP_DIR = 'trash/tmp';
const GEN_DIR = 'trash/generations';
const QUAR_DIR = 'trash/quarantine';
const PEND_DIR = 'trash/pending';
const JOURNAL_FORMAT = 'gutter-trash/1';
const JOURNAL_VERSION = 2;
const RESTORE_MARKER_FORMAT = 'gutter-trash-restore/1';

let stageSeq = 0;

function rootDir() {
  return navigator.storage.getDirectory();
}

function splitPath(path) {
  const parts = String(path || '').split('/').filter(Boolean);
  const name = parts.pop();
  return { parts, name };
}

function isMissing(e) {
  return Boolean(e && (e.name === 'NotFoundError' || e.name === 'TypeMismatchError'));
}

async function dirAt(parts, create = false) {
  let d = await rootDir();
  for (const part of Array.isArray(parts) ? parts : splitPath(parts).parts) {
    d = await d.getDirectoryHandle(part, { create });
  }
  return d;
}

function toUint8(value) {
  if (value instanceof Uint8Array) return value.slice();
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  if (typeof value === 'string') return ENC.encode(value);
  if (Array.isArray(value)) return new Uint8Array(value);
  throw new TypeError('expected bytes or string');
}

function sameBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function clone(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stagingName(stem) {
  let nonce = '';
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      nonce = globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    }
  } catch {
    nonce = '';
  }
  if (!nonce) {
    stageSeq += 1;
    nonce = `${Date.now().toString(36)}${stageSeq.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  }
  return `${stem}.${nonce}.part`;
}

async function readLogicalBytes(path) {
  const { parts, name } = splitPath(path);
  if (!name) return null;
  try {
    const d = await dirAt(parts, false);
    const fh = await d.getFileHandle(name, { create: false });
    return new Uint8Array(await (await fh.getFile()).arrayBuffer());
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
}

async function readLogicalText(path) {
  const bytes = await readLogicalBytes(path);
  return bytes ? DEC.decode(bytes) : null;
}

async function logicalExists(path) {
  const { parts, name } = splitPath(path);
  if (!name) return false;
  try {
    const d = await dirAt(parts, false);
    await d.getFileHandle(name, { create: false });
    return true;
  } catch (e) {
    if (isMissing(e)) return false;
    throw e;
  }
}

async function writeLogicalBytes(path, value) {
  const { parts, name } = splitPath(path);
  if (!name) throw new Error('a logical path is required');
  const d = await dirAt(parts, true);
  const fh = await d.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(toUint8(value));
  await w.close();
}

async function removeLogical(path) {
  const { parts, name } = splitPath(path);
  if (!name) return false;
  try {
    const d = await dirAt(parts, false);
    await d.removeEntry(name);
    return true;
  } catch (e) {
    if (isMissing(e)) return false;
    throw e;
  }
}

async function listLogical() {
  const out = [];
  const root = await rootDir();
  async function walk(handle, prefix) {
    for await (const [name, child] of handle.entries()) {
      const path = prefix ? `${prefix}/${name}` : name;
      if (child.kind === 'file') {
        out.push({ path, name });
      } else if (child.kind === 'directory') {
        await walk(child, path);
      }
    }
  }
  await walk(root, '');
  return out;
}

async function moveStagedInto(tmpName, targetPath) {
  const { parts, name } = splitPath(targetPath);
  const tmpDir = await dirAt(TMP_DIR.split('/'), false);
  const targetDir = await dirAt(parts, true);
  const fh = await tmpDir.getFileHandle(tmpName, { create: false });
  await fh.move(targetDir, name);
}

/**
 * Write `bytes` to a unique trash temp, close it, verify the staged bytes,
 * then atomically settle it at `targetPath` (removing a prior target only
 * after the verified staged copy exists).
 */
async function replaceFileBytes(targetPath, bytes) {
  const data = toUint8(bytes);
  const tmpName = stagingName('file');
  const tmpPath = `${TMP_DIR}/${tmpName}`;
  await writeLogicalBytes(tmpPath, data);
  const staged = await readLogicalBytes(tmpPath);
  if (!staged || !sameBytes(staged, data)) {
    throw new Error('staged trash file failed verification');
  }
  if (await logicalExists(targetPath)) await removeLogical(targetPath);
  await moveStagedInto(tmpName, targetPath);
}

// --------------------------------------------------------------- journal read

function parseJournalBytes(bytes) {
  const text = DEC.decode(bytes);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, doc: null, text, reason: 'Recently removed journal is not valid JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, doc: null, text, reason: 'damaged journal: not a JSON object' };
  }
  if (parsed.format !== JOURNAL_FORMAT) {
    return {
      ok: false,
      doc: null,
      text,
      reason: `unsupported journal format ${String(parsed.format)} (expected ${JOURNAL_FORMAT})`,
    };
  }
  if (Number.isInteger(parsed.schema_version) && parsed.schema_version > JOURNAL_VERSION) {
    return {
      ok: false,
      doc: null,
      text,
      reason: `future journal schema version ${parsed.schema_version} exceeds supported ${JOURNAL_VERSION}`,
    };
  }
  let entries;
  if (Array.isArray(parsed.entries)) {
    if (parsed.entries.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry))) {
      return { ok: false, doc: null, text, reason: 'damaged journal: malformed entries' };
    }
    entries = parsed.entries;
  } else if (isPlainObject(parsed.entries)) {
    const keys = Object.keys(parsed.entries).sort();
    const values = keys.map((key) => parsed.entries[key]);
    if (values.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry))) {
      return { ok: false, doc: null, text, reason: 'damaged journal: malformed entries map' };
    }
    entries = values;
  } else {
    return { ok: false, doc: null, text, reason: 'damaged journal: entries is not an array or map' };
  }
  const doc = { ...parsed, entries };
  if (doc.schema_version == null) doc.schema_version = JOURNAL_VERSION;
  return { ok: true, doc, text, reason: null };
}

export async function readTrashJournal() {
  const bytes = await readLogicalBytes(JOURNAL_PATH);
  if (!bytes) return { exists: false, ok: true, doc: null, text: null, problems: [] };
  const parsed = parseJournalBytes(bytes);
  if (!parsed.ok) {
    return {
      exists: true,
      ok: false,
      doc: null,
      text: parsed.text,
      problems: [{ path: JOURNAL_PATH, reason: parsed.reason }],
    };
  }
  return { exists: true, ok: true, doc: parsed.doc, text: parsed.text, problems: [] };
}

function entryReferencedShas(entry) {
  const out = [];
  if (!entry || typeof entry !== 'object') return out;
  if (typeof entry.sha256 === 'string' && SHA_RE.test(entry.sha256)) out.push(entry.sha256);
  if (entry.blobs && typeof entry.blobs === 'object') {
    for (const value of Object.values(entry.blobs)) {
      if (typeof value === 'string' && SHA_RE.test(value)) out.push(value);
    }
  }
  return out;
}

function journalReferencedShas(doc) {
  const refs = new Set();
  if (!doc || !Array.isArray(doc.entries)) return refs;
  for (const entry of doc.entries) {
    for (const sha of entryReferencedShas(entry)) refs.add(sha);
  }
  return refs;
}

function normaliseEntryInput(entries) {
  let list;
  if (Array.isArray(entries)) list = entries;
  else if (isPlainObject(entries)) {
    list = Object.keys(entries).sort().map((key) => entries[key]);
  } else {
    list = [];
  }
  return list.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return clone(entry);
    return clone(entry);
  });
}

// ------------------------------------------------------------------- blobs

export async function getTrashBlob(sha) {
  if (typeof sha !== 'string' || !SHA_RE.test(sha)) return null;
  const bytes = await readLogicalBytes(`${BLOBS_DIR}/${sha}`);
  if (!bytes) return null;
  const digest = await sha256Hex(bytes);
  if (digest !== sha) return null;
  return bytes;
}

export async function putTrashBlob(bytes) {
  const data = toUint8(bytes);
  const sha = await sha256Hex(data);
  const finalPath = `${BLOBS_DIR}/${sha}`;
  const existing = await readLogicalBytes(finalPath);
  if (existing && (await sha256Hex(existing)) === sha) {
    return { ok: true, sha256: sha, size: data.byteLength, created: false, reused: true };
  }
  const tmpName = stagingName('blob');
  const tmpPath = `${TMP_DIR}/${tmpName}`;
  await writeLogicalBytes(tmpPath, data);
  const staged = await readLogicalBytes(tmpPath);
  const digest = staged ? await sha256Hex(staged) : null;
  if (digest !== sha) {
    await removeLogical(tmpPath).catch(() => {});
    throw new Error(`staged trash blob failed verification (${digest} != ${sha})`);
  }
  // A corrupt existing final is removed only after the verified staged copy
  // exists, then the verified copy settles in one atomic move.
  if (existing) await removeLogical(finalPath);
  try {
    await moveStagedInto(tmpName, finalPath);
  } catch (error) {
    const now = await readLogicalBytes(finalPath).catch(() => null);
    if (now && (await sha256Hex(now)) === sha) {
      await removeLogical(tmpPath).catch(() => {});
      return { ok: true, sha256: sha, size: data.byteLength, created: false, reused: true };
    }
    await removeLogical(tmpPath).catch(() => {});
    throw error;
  }
  return { ok: true, sha256: sha, size: data.byteLength, created: true, reused: false };
}

// ------------------------------------------------------------------ journal

async function ensureGenerationFile(generation, bytes) {
  const target = `${GEN_DIR}/${generation}.json`;
  const existing = await readLogicalBytes(target);
  if (existing && sameBytes(existing, bytes)) return;
  await replaceFileBytes(target, bytes);
}

export async function commitTrashJournal(entries, options = {}) {
  void options;
  const journal = await readTrashJournal();
  if (journal.exists && !journal.ok) {
    return {
      ok: false,
      code: 'damaged-journal',
      reason: journal.problems && journal.problems[0] ? journal.problems[0].reason : 'damaged journal',
    };
  }
  const priorBytes = journal.exists ? await readLogicalBytes(JOURNAL_PATH) : null;
  const priorDoc = journal.exists ? journal.doc : null;
  const priorGeneration =
    priorDoc && Number.isFinite(Number(priorDoc.generation)) ? Math.trunc(Number(priorDoc.generation)) : 0;
  const generation = priorGeneration + 1;
  const nextEntries = normaliseEntryInput(entries);
  const doc = priorDoc ? clone(priorDoc) : { format: JOURNAL_FORMAT, schema_version: JOURNAL_VERSION };
  doc.format = JOURNAL_FORMAT;
  doc.schema_version = JOURNAL_VERSION;
  doc.generation = generation;
  doc.entries = nextEntries;
  const text = JSON.stringify(doc);
  const bytes = ENC.encode(text);

  // Retain exact prior committed bytes before replacing the root journal.
  if (journal.exists && priorBytes) await ensureGenerationFile(priorGeneration, priorBytes);

  // A writable close commits the complete new journal body atomically, so a
  // crash at every mutation boundary leaves the complete old journal or the
  // complete new journal (never missing or torn).
  await writeLogicalBytes(JOURNAL_PATH, bytes);

  return {
    ok: true,
    generation,
    entries: clone(nextEntries),
    doc,
    retainedGeneration: journal.exists ? priorGeneration : null,
  };
}

// ------------------------------------------------------------------ recovery

async function findLatestValidGeneration() {
  let files = [];
  try {
    files = await listLogical();
  } catch {
    files = [];
  }
  const candidates = [];
  for (const f of files) {
    if (!f.path.startsWith(`${GEN_DIR}/`) || !f.path.endsWith('.json')) continue;
    const remainder = f.path.slice(`${GEN_DIR}/`.length);
    if (remainder.includes('/')) continue;
    const bytes = await readLogicalBytes(f.path);
    if (!bytes) continue;
    const parsed = parseJournalBytes(bytes);
    if (!parsed.ok) continue;
    const docGen = Number.isFinite(Number(parsed.doc.generation))
      ? Math.trunc(Number(parsed.doc.generation))
      : Number.parseInt(remainder, 10);
    candidates.push({
      path: f.path,
      bytes,
      doc: parsed.doc,
      generation: Number.isFinite(docGen) ? docGen : 0,
      nameGen: Number.parseInt(remainder, 10) || 0,
    });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    if (a.generation !== b.generation) return a.generation - b.generation;
    return a.nameGen - b.nameGen;
  });
  return candidates[candidates.length - 1];
}

async function quarantineLogical(logicalPath, reason, { remove = true } = {}) {
  const bytes = await readLogicalBytes(logicalPath);
  if (!bytes) {
    if (remove) await removeLogical(logicalPath).catch(() => {});
    return null;
  }
  const sha = await sha256Hex(bytes);
  const safeBase = logicalPath
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(-90);
  let quarantinePath = `${QUAR_DIR}/${safeBase}.${sha.slice(0, 12)}.bin`;
  let existing = await readLogicalBytes(quarantinePath);
  if (existing && !sameBytes(existing, bytes)) {
    stageSeq += 1;
    quarantinePath = `${QUAR_DIR}/${safeBase}.${sha.slice(0, 12)}.${stageSeq}.bin`;
    existing = await readLogicalBytes(quarantinePath);
  }
  if (!existing) await writeLogicalBytes(quarantinePath, bytes);
  if (remove) await removeLogical(logicalPath).catch(() => {});
  return {
    path: logicalPath,
    reason,
    quarantinePath,
    bytes: bytes.byteLength,
  };
}

async function liveReferencedShas() {
  const refs = new Set();
  let files = [];
  try {
    files = await listLogical();
  } catch {
    files = [];
  }
  for (const f of files) {
    if (
      f.path.startsWith('books/') ||
      f.path.startsWith('covers/') ||
      f.path.startsWith('custom-covers/')
    ) {
      const remainder = f.path.slice(f.path.indexOf('/') + 1);
      if (!remainder.includes('/') && SHA_RE.test(remainder)) refs.add(remainder);
    }
  }
  try {
    const raw = await readLogicalText('organisation/state.json');
    if (raw) {
      const doc = JSON.parse(raw);
      if (doc && doc.entries && typeof doc.entries === 'object') {
        for (const entry of Object.values(doc.entries)) {
          const cov = entry && entry.coverOverride;
          if (cov && typeof cov.sha256 === 'string' && SHA_RE.test(cov.sha256)) refs.add(cov.sha256);
        }
      }
    }
  } catch {
    /* a damaged/absent organisation document contributes no live cover refs */
  }
  return refs;
}

async function validTrashBlobFiles() {
  let files = [];
  try {
    files = await listLogical();
  } catch {
    files = [];
  }
  const valid = new Map();
  for (const f of files) {
    if (!f.path.startsWith(`${BLOBS_DIR}/`)) continue;
    const remainder = f.path.slice(`${BLOBS_DIR}/`.length);
    if (remainder.includes('/') || !SHA_RE.test(remainder)) continue;
    const bytes = await readLogicalBytes(f.path);
    if (!bytes) continue;
    const digest = await sha256Hex(bytes);
    if (digest === remainder) {
      valid.set(remainder, { path: f.path, size: bytes.byteLength, bytes });
    }
  }
  return valid;
}

function validateRestoreMarker(marker) {
  if (!isPlainObject(marker)) return false;
  if (marker.format !== RESTORE_MARKER_FORMAT) return false;
  if (typeof marker.sha256 !== 'string' || !SHA_RE.test(marker.sha256)) return false;
  if (typeof marker.blob_sha !== 'string' || !SHA_RE.test(marker.blob_sha)) return false;
  if (typeof marker.entry_id !== 'string' || !marker.entry_id) return false;
  if (!isPlainObject(marker.documents)) return false;
  if (marker.covers != null && !isPlainObject(marker.covers)) return false;
  return true;
}

async function writeRestorePlan(marker) {
  const docs = marker.documents || {};
  for (const path of Object.keys(docs).sort()) {
    const value = docs[path];
    if (typeof value === 'string') {
      await writeLogicalBytes(path, ENC.encode(value));
    } else {
      await writeLogicalBytes(path, ENC.encode(JSON.stringify(value)));
    }
  }
  if (marker.covers && typeof marker.covers === 'object') {
    for (const [role, dirName] of [
      ['extractedCover', 'covers'],
      ['customCover', 'custom-covers'],
    ]) {
      const sha = marker.covers[role];
      if (typeof sha !== 'string' || !SHA_RE.test(sha)) continue;
      const bytes = await readLogicalBytes(`${BLOBS_DIR}/${sha}`);
      if (!bytes) continue;
      if ((await sha256Hex(bytes)) !== sha) continue;
      await writeLogicalBytes(`${dirName}/${sha}`, bytes);
    }
  }
  const bookBytes = await readLogicalBytes(`${BLOBS_DIR}/${marker.blob_sha}`);
  if (!bookBytes) throw new Error(`restore book blob missing: ${marker.blob_sha}`);
  if ((await sha256Hex(bookBytes)) !== marker.sha256) {
    throw new Error(`restore book blob failed verification: ${marker.blob_sha}`);
  }
  await writeLogicalBytes(`books/${marker.sha256}`, bookBytes);
}

async function removeEntryFromJournalForRestore(marker) {
  const journal = await readTrashJournal();
  if (!journal.exists || !journal.ok) return { changed: false };
  const entries = journal.doc.entries;
  const remaining = entries.filter((entry) => {
    if (!entry || typeof entry !== 'object') return true;
    if (marker.entry_id && entry.id === marker.entry_id) return false;
    if (entry.sha256 === marker.sha256) return false;
    return true;
  });
  if (remaining.length === entries.length) return { changed: false };
  const res = await commitTrashJournal(remaining);
  if (!res.ok) throw new Error(res.reason || 'could not commit restored journal');
  return { changed: true, generation: res.generation };
}

async function completePendingMarker(markerPath, marker) {
  await writeRestorePlan(marker);
  await removeEntryFromJournalForRestore(marker);
  await removeLogical(markerPath).catch(() => {});
}

export async function recoverTrash() {
  const repaired = [];
  const quarantined = [];
  const orphans = [];
  const problems = [];
  const addProblem = (path, reason) => {
    if (!problems.some((p) => p.path === path && p.reason === reason)) {
      problems.push({ path, reason });
    }
  };

  // 1. Root journal health, missing-root restore from a retained generation,
  //    and damaged-journal quarantine/repair (never reset to empty).
  let journal = await readTrashJournal();
  if (journal.exists && !journal.ok) {
    const reason = journal.problems[0] ? journal.problems[0].reason : 'damaged journal';
    const q = await quarantineLogical(JOURNAL_PATH, reason, { remove: false });
    if (q) quarantined.push(q);
    const latest = await findLatestValidGeneration();
    if (latest && Array.isArray(latest.doc.entries) && latest.doc.entries.length > 0) {
      await replaceFileBytes(JOURNAL_PATH, latest.bytes);
      repaired.push(JOURNAL_PATH);
      journal = await readTrashJournal();
    } else {
      addProblem(JOURNAL_PATH, reason);
    }
  } else if (!journal.exists) {
    const latest = await findLatestValidGeneration();
    if (latest) {
      await replaceFileBytes(JOURNAL_PATH, latest.bytes);
      repaired.push(JOURNAL_PATH);
      journal = await readTrashJournal();
    }
  }

  // 2. Torn/stale temp files under trash/tmp are quarantined (bytes kept) and
  //    removed so no stale temp remains after a successful recovery.
  let files = await listLogical();
  for (const f of files.filter((x) => x.path.startsWith(`${TMP_DIR}/`)).sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const q = await quarantineLogical(f.path, 'stale/torn trash temp file', { remove: true });
    if (q) quarantined.push(q);
  }

  // 3. Committed pending restore markers are completed forward.
  files = await listLogical();
  const pending = files
    .filter((f) => f.path.startsWith(`${PEND_DIR}/`))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  for (const f of pending) {
    const bytes = await readLogicalBytes(f.path);
    let marker = null;
    if (bytes) {
      try {
        marker = JSON.parse(DEC.decode(bytes));
      } catch {
        marker = null;
      }
    }
    if (!bytes || !validateRestoreMarker(marker)) {
      const q = await quarantineLogical(f.path, 'damaged restore marker', { remove: true });
      if (q) quarantined.push(q);
      continue;
    }
    try {
      await completePendingMarker(f.path, marker);
      if (!repaired.includes(f.path)) repaired.push(f.path);
    } catch (error) {
      addProblem(f.path, `pending restore could not complete: ${error && error.message ? error.message : String(error)}`);
    }
  }
  journal = await readTrashJournal();

  // 4. Scan trash/blobs: quarantine misnamed/corrupt blobs, report valid
  //    unreferenced orphans without deleting/attaching them, and report
  //    journal references whose verified bytes are missing.
  let journalRefs = new Set();
  const journalHealthy = journal.exists && journal.ok;
  if (journalHealthy) journalRefs = journalReferencedShas(journal.doc);
  files = await listLogical();
  const blobPaths = files
    .filter((f) => f.path.startsWith(`${BLOBS_DIR}/`))
    .map((f) => f.path)
    .sort();
  for (const path of blobPaths) {
    const remainder = path.slice(`${BLOBS_DIR}/`.length);
    const name = remainder;
    if (remainder.includes('/') || !SHA_RE.test(name)) {
      const q = await quarantineLogical(path, 'misnamed trash blob (non-content-addressed name)', { remove: true });
      if (q) quarantined.push(q);
      continue;
    }
    const bytes = await readLogicalBytes(path);
    if (!bytes) continue;
    const digest = await sha256Hex(bytes);
    if (digest !== name) {
      const q = await quarantineLogical(path, 'corrupt trash blob (hash mismatch)', { remove: true });
      if (q) quarantined.push(q);
      continue;
    }
    if (journalHealthy) {
      if (!journalRefs.has(name)) {
        orphans.push({
          path,
          sha256: name,
          reason: 'complete orphan trash blob not referenced by journal',
        });
      }
    }
  }
  if (journalHealthy) {
    for (const sha of [...journalRefs].sort()) {
      const bytes = await readLogicalBytes(`${BLOBS_DIR}/${sha}`);
      if (!bytes) {
        addProblem(`${BLOBS_DIR}/${sha}`, `referenced trash blob missing: ${sha}`);
      } else if ((await sha256Hex(bytes)) !== sha) {
        addProblem(`${BLOBS_DIR}/${sha}`, `referenced trash blob damaged (hash mismatch): ${sha}`);
      }
    }
  }

  journal = await readTrashJournal();
  const generation =
    journal.exists && journal.ok && Number.isFinite(Number(journal.doc.generation))
      ? Number(journal.doc.generation)
      : null;
  return {
    ok: problems.length === 0,
    generation,
    repaired,
    quarantined,
    orphans,
    problems,
  };
}

// ---------------------------------------------------------------------- gc

export async function planTrashGc() {
  const journal = await readTrashJournal();
  const referenced = new Set();
  let journalHealthy = journal.exists && journal.ok;
  if (journalHealthy) {
    for (const sha of journalReferencedShas(journal.doc)) referenced.add(sha);
  } else if (journal.exists && !journal.ok) {
    return {
      ok: false,
      code: 'damaged-journal',
      planId: null,
      generation: null,
      referenced: [],
      unreachable: [],
      bytes: 0,
      reason: journal.problems[0] ? journal.problems[0].reason : 'damaged journal',
    };
  }
  for (const sha of await liveReferencedShas()) referenced.add(sha);
  const validBlobs = await validTrashBlobFiles();
  const unreachable = [];
  let bytes = 0;
  for (const [sha, info] of validBlobs) {
    if (!referenced.has(sha)) {
      unreachable.push(sha);
      bytes += info.size;
    }
  }
  unreachable.sort();
  const referencedList = [...referenced].sort();
  const generation =
    journalHealthy && Number.isFinite(Number(journal.doc.generation))
      ? Number(journal.doc.generation)
      : 0;
  const planId = await sha256Hex(
    ENC.encode(JSON.stringify({ generation, referenced: referencedList, unreachable }))
  );
  return {
    ok: true,
    planId,
    generation,
    referenced: referencedList,
    unreachable,
    bytes,
  };
}

export async function applyTrashGc(plan, options = {}) {
  const dryRun = Boolean(options && options.dryRun);
  if (!plan || typeof plan !== 'object') {
    return { ok: false, code: 'invalid-plan', reason: 'a GC plan is required' };
  }
  const current = await planTrashGc();
  if (!current.ok) {
    return { ok: false, code: current.code || 'damaged-journal', reason: current.reason, deleted: [], deletedBlobs: [], reclaimedBytes: 0 };
  }
  const plannedUnreachable = Array.isArray(plan.unreachable) ? plan.unreachable : [];
  const currentUnreachable = new Set(current.unreachable);
  const currentReferenced = new Set(current.referenced);
  const staleByGeneration =
    plan.generation != null &&
    Number.isFinite(Number(plan.generation)) &&
    Number(plan.generation) !== Number(current.generation);
  const newlyReferenced = plannedUnreachable.filter(
    (sha) => !currentUnreachable.has(sha) && (currentReferenced.has(sha) || !currentUnreachable.has(sha))
  );
  if (staleByGeneration || newlyReferenced.length > 0) {
    return {
      ok: false,
      code: 'stale-plan',
      reason: 'plan is stale: journal generation or live reachability changed',
      dryRun: dryRun ? true : undefined,
      deleted: [],
      deletedBlobs: [],
      reclaimedBytes: 0,
    };
  }
  // Only blobs that are provably still unreachable right now are eligible.
  const candidates = plannedUnreachable.filter((sha) => currentUnreachable.has(sha));
  const validBlobs = await validTrashBlobFiles();
  let reclaimedBytes = 0;
  const sizes = new Map();
  for (const sha of candidates) {
    const info = validBlobs.get(sha);
    if (!info) continue;
    sizes.set(sha, info.size);
    reclaimedBytes += info.size;
  }
  const deleteList = candidates.filter((sha) => sizes.has(sha)).sort();
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      deleted: [],
      deletedBlobs: [],
      wouldDelete: deleteList.map((sha) => `${BLOBS_DIR}/${sha}`),
      wouldDeleteBlobs: deleteList,
      reclaimedBytes,
      retained: [...current.referenced].sort(),
    };
  }
  const deleted = [];
  const deletedBlobs = [];
  for (const sha of deleteList) {
    const ok = await removeLogical(`${BLOBS_DIR}/${sha}`).catch(() => false);
    if (ok) {
      deleted.push(`${BLOBS_DIR}/${sha}`);
      deletedBlobs.push(sha);
    }
  }
  return {
    ok: true,
    dryRun: false,
    deleted,
    deletedBlobs,
    reclaimedBytes: deleteList.reduce((sum, sha) => sum + (sizes.get(sha) || 0), 0),
    retained: [...current.referenced].sort(),
  };
}

// ------------------------------------------------------------------- purge

function entryMatches(entry, idOrSha) {
  if (!entry || typeof entry !== 'object') return false;
  const key = String(idOrSha);
  if (entry.id != null && String(entry.id) === key) return true;
  if (entry.sha256 != null && String(entry.sha256) === key) return true;
  if (entry.blobs && entry.blobs.book != null && String(entry.blobs.book) === key) return true;
  return false;
}

async function retainedGenerationReferencedShas() {
  const refs = new Set();
  let files = [];
  try {
    files = await listLogical();
  } catch {
    files = [];
  }
  for (const f of files) {
    if (!f.path.startsWith(`${GEN_DIR}/`) || !f.path.endsWith('.json')) continue;
    const bytes = await readLogicalBytes(f.path);
    if (!bytes) continue;
    const parsed = parseJournalBytes(bytes);
    if (!parsed.ok) continue;
    for (const sha of journalReferencedShas(parsed.doc)) refs.add(sha);
  }
  return refs;
}

async function cleanupLeftoverGenerationBlobs() {
  const journal = await readTrashJournal();
  if (!journal.exists || !journal.ok) return { deleted: [], deletedBlobs: [], reclaimedBytes: 0 };
  const currentRefs = journalReferencedShas(journal.doc);
  const liveRefs = await liveReferencedShas();
  const retainedRefs = await retainedGenerationReferencedShas();
  const validBlobs = await validTrashBlobFiles();
  const chosen = [];
  let reclaimedBytes = 0;
  for (const [sha, info] of validBlobs) {
    if (currentRefs.has(sha) || liveRefs.has(sha)) continue;
    if (!retainedRefs.has(sha)) continue;
    chosen.push(sha);
    reclaimedBytes += info.size;
  }
  chosen.sort();
  const deleted = [];
  const deletedBlobs = [];
  for (const sha of chosen) {
    const ok = await removeLogical(`${BLOBS_DIR}/${sha}`).catch(() => false);
    if (ok) {
      deleted.push(`${BLOBS_DIR}/${sha}`);
      deletedBlobs.push(sha);
    }
  }
  return { deleted, deletedBlobs, reclaimedBytes };
}

export async function purgeTrashEntry(idOrSha, options = {}) {
  const dryRun = Boolean(options && options.dryRun);
  const journal = await readTrashJournal();
  if (journal.exists && !journal.ok) {
    return {
      ok: false,
      code: 'damaged-journal',
      reason: journal.problems[0] ? journal.problems[0].reason : 'damaged journal',
    };
  }
  if (!journal.exists) {
    return { ok: true, alreadyAbsent: true, changed: false, removed: false, dryRun, deleted: [], deletedBlobs: [], reclaimedBytes: 0 };
  }
  const entries = journal.doc.entries;
  const target = entries.find((entry) => entryMatches(entry, idOrSha));
  if (!target) {
    if (dryRun) {
      return { ok: true, alreadyAbsent: true, changed: false, removed: false, dryRun: true, deleted: [], deletedBlobs: [], reclaimedBytes: 0 };
    }
    const leftovers = await cleanupLeftoverGenerationBlobs();
    return {
      ok: true,
      alreadyAbsent: true,
      changed: leftovers.deletedBlobs.length > 0,
      removed: false,
      generation:
        Number.isFinite(Number(journal.doc.generation)) ? Number(journal.doc.generation) : null,
      deleted: leftovers.deleted,
      deletedBlobs: leftovers.deletedBlobs,
      reclaimedBytes: leftovers.reclaimedBytes,
    };
  }
  const remaining = entries.filter((entry) => !entryMatches(entry, idOrSha));
  const oldEntryShas = entryReferencedShas(target);
  const newRefs = new Set();
  for (const entry of remaining) for (const sha of entryReferencedShas(entry)) newRefs.add(sha);
  const liveRefs = await liveReferencedShas();
  const validBlobs = await validTrashBlobFiles();
  const candidates = [];
  let reclaimableBytes = 0;
  for (const sha of [...new Set(oldEntryShas)].sort()) {
    if (newRefs.has(sha) || liveRefs.has(sha)) continue;
    if (!validBlobs.has(sha)) continue;
    candidates.push(sha);
    reclaimableBytes += validBlobs.get(sha).size;
  }
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      removed: false,
      wouldDelete: candidates.map((sha) => `${BLOBS_DIR}/${sha}`),
      wouldDeleteBlobs: candidates,
      reclaimable: candidates.slice(),
      reclaimedBytes: reclaimableBytes,
    };
  }
  // Commit the new journal generation first; only then delete now-unreachable
  // blobs that the removed entry referenced.
  const committed = await commitTrashJournal(remaining);
  if (!committed.ok) {
    return { ok: false, code: committed.code || 'commit-failed', reason: committed.reason };
  }
  const deleted = [];
  const deletedBlobs = [];
  let reclaimedBytes = 0;
  for (const sha of candidates) {
    const ok = await removeLogical(`${BLOBS_DIR}/${sha}`).catch(() => false);
    if (ok) {
      deleted.push(`${BLOBS_DIR}/${sha}`);
      deletedBlobs.push(sha);
      reclaimedBytes += validBlobs.get(sha).size;
    }
  }
  return {
    ok: true,
    removed: true,
    changed: true,
    generation: committed.generation,
    deleted,
    deletedBlobs,
    reclaimedBytes,
  };
}

export async function purgeAllTrash(options = {}) {
  const dryRun = Boolean(options && options.dryRun);
  const journal = await readTrashJournal();
  if (journal.exists && !journal.ok) {
    return {
      ok: false,
      code: 'damaged-journal',
      reason: journal.problems[0] ? journal.problems[0].reason : 'damaged journal',
    };
  }
  const entries = journal.exists ? journal.doc.entries : [];
  const liveRefs = await liveReferencedShas();
  const validBlobs = await validTrashBlobFiles();
  const unreachable = [];
  let reclaimableBytes = 0;
  for (const [sha, info] of validBlobs) {
    if (!liveRefs.has(sha)) {
      unreachable.push(sha);
      reclaimableBytes += info.size;
    }
  }
  unreachable.sort();
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      wouldDelete: unreachable.map((sha) => `${BLOBS_DIR}/${sha}`),
      wouldDeleteBlobs: unreachable,
      reclaimable: unreachable.slice(),
      reclaimedBytes: reclaimableBytes,
      entries: entries.length,
    };
  }
  let generation =
    journal.exists && journal.ok && Number.isFinite(Number(journal.doc.generation))
      ? Number(journal.doc.generation)
      : null;
  let committed = null;
  if (!journal.exists || entries.length > 0) {
    committed = await commitTrashJournal([]);
    if (!committed.ok) {
      return { ok: false, code: committed.code || 'commit-failed', reason: committed.reason };
    }
    generation = committed.generation;
  }
  const currentValid = await validTrashBlobFiles();
  const remainingUnreachable = [];
  for (const [sha, info] of currentValid) {
    if (!liveRefs.has(sha)) remainingUnreachable.push([sha, info]);
  }
  remainingUnreachable.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const deleted = [];
  const deletedBlobs = [];
  let reclaimedBytes = 0;
  for (const [sha, info] of remainingUnreachable) {
    const ok = await removeLogical(`${BLOBS_DIR}/${sha}`).catch(() => false);
    if (ok) {
      deleted.push(`${BLOBS_DIR}/${sha}`);
      deletedBlobs.push(sha);
      reclaimedBytes += info.size;
    }
  }
  return {
    ok: true,
    changed: Boolean(committed) || deletedBlobs.length > 0,
    alreadyAbsent: !committed && deletedBlobs.length === 0,
    generation,
    removedEntries: entries.length,
    deleted,
    deletedBlobs,
    reclaimedBytes,
  };
}

// ----------------------------------------------------------------- restore

export async function restoreTrashEntry(idOrSha, options = {}) {
  const journal = await readTrashJournal();
  if (journal.exists && !journal.ok) {
    return {
      ok: false,
      code: 'damaged-journal',
      reason: journal.problems[0] ? journal.problems[0].reason : 'damaged journal',
    };
  }
  if (!journal.exists) {
    return { ok: false, code: 'missing', reason: 'no Recently removed journal exists', first: true };
  }
  const entry = journal.doc.entries.find((item) => entryMatches(item, idOrSha));
  if (!entry) {
    // A previous interrupted restore may already have committed removal and
    // left only its pending marker; finish it forward idempotently.
    let files = [];
    try {
      files = await listLogical();
    } catch {
      files = [];
    }
    for (const f of files.filter((x) => x.path.startsWith(`${PEND_DIR}/`))) {
      const bytes = await readLogicalBytes(f.path);
      if (!bytes) continue;
      let marker = null;
      try {
        marker = JSON.parse(DEC.decode(bytes));
      } catch {
        marker = null;
      }
      if (!validateRestoreMarker(marker)) continue;
      if (String(marker.entry_id) === String(idOrSha) || String(marker.sha256) === String(idOrSha)) {
        if (typeof options.isTombstoned === 'function' && options.isTombstoned(marker.sha256)) {
          return {
            ok: false,
            code: 'tombstoned',
            reason: 'the book is tombstoned by a synced removal; refusing to resurrect it',
          };
        }
        await completePendingMarker(f.path, marker);
        return {
          ok: true,
          restored: true,
          changed: true,
          alreadyRestored: false,
          documents: Object.keys(marker.documents || {}).sort(),
          generation:
            (await readTrashJournal()).exists && Number.isFinite(Number((await readTrashJournal()).doc?.generation))
              ? Number((await readTrashJournal()).doc.generation)
              : null,
        };
      }
    }
    return { ok: true, restored: false, changed: false, alreadyRestored: true };
  }
  const bookSha = typeof entry.sha256 === 'string' ? entry.sha256 : '';
  if (!SHA_RE.test(bookSha)) {
    return { ok: false, code: 'invalid-entry', reason: 'journal entry has no valid book sha256' };
  }
  if (typeof options.isTombstoned === 'function' && options.isTombstoned(bookSha)) {
    return {
      ok: false,
      code: 'tombstoned',
      reason: 'the book is tombstoned by a synced removal; refusing to resurrect it',
    };
  }
  const blobs = entry.blobs && typeof entry.blobs === 'object' ? entry.blobs : { book: bookSha };
  const blobSha = typeof blobs.book === 'string' && SHA_RE.test(blobs.book) ? blobs.book : bookSha;
  // Verify the kept book bytes and any cover blob before any mutation.
  const bookBytes = await readLogicalBytes(`${BLOBS_DIR}/${blobSha}`);
  if (!bookBytes) {
    return {
      ok: false,
      code: 'missing-blob',
      reason: `kept book blob ${blobSha} is missing`,
    };
  }
  if ((await sha256Hex(bookBytes)) !== bookSha || blobSha !== bookSha && (await sha256Hex(bookBytes)) !== blobSha) {
    return {
      ok: false,
      code: 'corrupt-blob',
      reason: `kept book blob ${blobSha} failed its hash check`,
    };
  }
  const covers = {};
  for (const role of ['extractedCover', 'customCover']) {
    const sha = blobs[role];
    if (typeof sha !== 'string' || !SHA_RE.test(sha)) continue;
    const bytes = await readLogicalBytes(`${BLOBS_DIR}/${sha}`);
    if (!bytes) continue;
    if ((await sha256Hex(bytes)) !== sha) continue;
    covers[role] = sha;
  }
  const documents = isPlainObject(entry.documents) ? clone(entry.documents) : {};
  const marker = {
    format: RESTORE_MARKER_FORMAT,
    entry_id: typeof entry.id === 'string' && entry.id ? entry.id : String(idOrSha),
    sha256: bookSha,
    blob_sha: blobSha,
    documents,
    covers,
  };
  const safeId = marker.entry_id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'entry';
  const markerPath = `${PEND_DIR}/restore.${safeId}.${bookSha.slice(0, 12)}.json`;
  // 1. Commit restore intent completely before touching live documents/book.
  await writeLogicalBytes(markerPath, ENC.encode(JSON.stringify(marker)));
  // 2. Write all documents, covers and the verified book bytes.
  await writeRestorePlan(marker);
  // 3. Commit the journal entry removal, then clear the intent marker.
  const committed = await removeEntryFromJournalForRestore(marker);
  await removeLogical(markerPath).catch(() => {});
  const after = await readTrashJournal();
  const generation =
    after.exists && after.ok && Number.isFinite(Number(after.doc.generation))
      ? Number(after.doc.generation)
      : committed.generation || null;
  return {
    ok: true,
    restored: true,
    changed: true,
    alreadyRestored: false,
    generation,
    documents: Object.keys(documents).sort(),
  };
}
