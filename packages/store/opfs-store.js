// Origin Private File System store for Gutter.
//
// Layout (all plain files; the observed contract is a file at any depth whose
// basename is the lowercase hex SHA-256 of the EPUB and whose bytes hash to it):
//
//   books/<sha256>            immutable EPUB bytes, named by their hash
//   covers/<sha256>           immutable cover image bytes, named by their hash
//   index/library.json        the metadata index (atomically replaced)
//   tmp/                      staging files (unique names per write)
//   .store/                   additive store-owned generation metadata:
//       manifest.json         committed generation root (gen, files -> sha256/size)
//       journal.json          in-flight transaction intent (removed after commit)
//       blobs/<sha256>        retained committed bytes (previous generations)
//       tmp/                  unique blob staging files
//
// Every document/asset transaction stages and verifies new bytes, records its
// intent, writes the live paths, then publishes the manifest root last.  A
// crash at any boundary leaves either the complete previous generation or the
// complete new one; recoverStore() completes or rolls back the journal and
// restores damaged committed bytes from the retained blobs.

import { sha256Hex } from '../epub/epub.js';
import { readTrashJournal, recoverTrash } from './trash-store.js';

const ROOT = () => navigator.storage.getDirectory();
const ENC = new TextEncoder();
const DEC = new TextDecoder('utf-8');

const STORE_DIR = '.store';
const MANIFEST_PATH = '.store/manifest.json';
const JOURNAL_PATH = '.store/journal.json';
const BLOBS_DIR = '.store/blobs';
const STORE_TMP_DIR = '.store/tmp';
const MANIFEST_FORMAT = 'gutter-store-manifest/1';
const JOURNAL_FORMAT = 'gutter-store-journal/1';

export async function dir(name, create = false) {
  const root = await ROOT();
  return root.getDirectoryHandle(name, { create });
}

function normPath(path) {
  return String(path || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/+/g, '/');
}

function splitPath(path) {
  const clean = normPath(path);
  const at = clean.lastIndexOf('/');
  if (at < 0) return { parts: [], name: clean };
  return { parts: clean.slice(0, at).split('/').filter(Boolean), name: clean.slice(at + 1) };
}

async function logicalDir(parts, create = false) {
  let d = await ROOT();
  for (const part of parts) d = await d.getDirectoryHandle(part, { create });
  return d;
}

function isMissing(e) {
  return e && (e.name === 'NotFoundError' || e.name === 'TypeMismatchError');
}

async function readLogical(path) {
  try {
    const { parts, name } = splitPath(path);
    if (!name) return null;
    const d = await logicalDir(parts, false);
    const fh = await d.getFileHandle(name);
    return new Uint8Array(await (await fh.getFile()).arrayBuffer());
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
}

async function existsLogical(path) {
  try {
    const { parts, name } = splitPath(path);
    if (!name) return false;
    const d = await logicalDir(parts, false);
    await d.getFileHandle(name);
    return true;
  } catch {
    return false;
  }
}

async function writeLogicalRaw(path, data) {
  const { parts, name } = splitPath(path);
  const d = await logicalDir(parts, true);
  const fh = await d.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(data);
  await w.close();
}

async function removeLogical(path) {
  try {
    const { parts, name } = splitPath(path);
    if (!name) return false;
    const d = await logicalDir(parts, false);
    await d.removeEntry(name);
    return true;
  } catch {
    return false;
  }
}

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === 'string') return ENC.encode(value);
  if (Array.isArray(value)) return new Uint8Array(value);
  throw new TypeError('expected bytes or string');
}

function sameBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export async function ensureLayout() {
  await dir('books', true);
  await dir('covers', true);
  await dir('index', true);
  await dir('tmp', true);
}

export async function readBytes(dirName, name) {
  try {
    const d = await dir(dirName);
    const fh = await d.getFileHandle(name);
    return new Uint8Array(await (await fh.getFile()).arrayBuffer());
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
}

export async function readText(dirName, name) {
  const b = await readBytes(dirName, name);
  return b ? DEC.decode(b) : null;
}

export async function exists(dirName, name) {
  try {
    const d = await dir(dirName);
    await d.getFileHandle(name);
    return true;
  } catch {
    return false;
  }
}

export async function remove(dirName, name) {
  try {
    const d = await dir(dirName);
    await d.removeEntry(name);
    return true;
  } catch {
    return false;
  }
}

export async function fileInfo(dirName, name) {
  try {
    const d = await dir(dirName);
    const fh = await d.getFileHandle(name);
    const f = await fh.getFile();
    return { size: f.size };
  } catch {
    return null;
  }
}

let stagingSeq = 0;

function uniqueStagingName(tmpName) {
  const requested = String(tmpName || 'write.part');
  const stem = requested.replace(/\.(part|crswap|tmp)$/i, '') || 'write';
  let nonce = '';
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      nonce = globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    }
  } catch {
    nonce = '';
  }
  if (!nonce) {
    stagingSeq += 1;
    nonce = `${Date.now().toString(36)}${stagingSeq.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  }
  return `${stem}.${nonce}.part`;
}

/**
 * Write `bytes` to a unique tmp file, close it (the commit point), verify the
 * SHA-256 of what landed, then rename it into dirName as `finalName`.
 *
 * Every call gets its own temp name, so two overlapping imports never truncate
 * or move each other's staging bytes.  `move()` on an OPFS file handle refuses
 * to overwrite; when the final already exists with the same verified content
 * the write is a no-op, otherwise a stale/damaged final is removed only after
 * our staged copy verified so the replacement is complete.  A failed write
 * removes only its own temp.
 */
export async function writeStaged(dirName, finalName, tmpName, bytes, expectedSha) {
  const tmp = await dir('tmp', true);
  const tempName = uniqueStagingName(tmpName);
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const fh = await tmp.getFileHandle(tempName, { create: true });
  try {
    const writable = await fh.createWritable();
    await writable.write(data);
    await writable.close();
    if (expectedSha) {
      const got = new Uint8Array(await (await fh.getFile()).arrayBuffer());
      const digest = await sha256Hex(got);
      if (digest !== expectedSha) {
        throw new Error(`staged write failed verification (${digest} != ${expectedSha})`);
      }
    }
    const target = await dir(dirName, true);
    const settle = async () => {
      let existing = null;
      try {
        const existingFh = await target.getFileHandle(finalName);
        existing = new Uint8Array(await (await existingFh.getFile()).arrayBuffer());
      } catch (e) {
        if (!isMissing(e)) throw e;
        return false;
      }
      let same = false;
      if (expectedSha) same = (await sha256Hex(existing)) === expectedSha;
      else same = sameBytes(existing, data);
      if (same) return true;
      await target.removeEntry(finalName).catch(() => {});
      return false;
    };
    if (await settle()) {
      await tmp.removeEntry(tempName).catch(() => {});
      return;
    }
    try {
      await fh.move(target, finalName);
    } catch (moveError) {
      if (await settle()) {
        await tmp.removeEntry(tempName).catch(() => {});
        return;
      }
      throw moveError;
    }
  } catch (error) {
    await tmp.removeEntry(tempName).catch(() => {});
    throw error;
  }
}

// ----------------------------------------------------------- generation store

async function readManifestRaw() {
  const bytes = await readLogical(MANIFEST_PATH);
  if (!bytes) return null;
  let parsed;
  try {
    parsed = JSON.parse(DEC.decode(bytes));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.files || typeof parsed.files !== 'object') return null;
  return parsed;
}

export async function readManifest() {
  return readManifestRaw();
}

async function readJournalRaw() {
  const bytes = await readLogical(JOURNAL_PATH);
  if (!bytes) return null;
  try {
    const parsed = JSON.parse(DEC.decode(bytes));
    if (!parsed || typeof parsed !== 'object' || parsed.format !== JOURNAL_FORMAT) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function stageBlob(bytes, sha) {
  const blobPath = `${BLOBS_DIR}/${sha}`;
  const existing = await readLogical(blobPath);
  if (existing && (await sha256Hex(existing)) === sha) return;
  if (existing) await removeLogical(blobPath);
  const tempName = uniqueStagingName('blob.part');
  const tmpRel = `${STORE_TMP_DIR}/${tempName}`;
  await writeLogicalRaw(tmpRel, bytes);
  const got = await readLogical(tmpRel);
  const digest = got ? await sha256Hex(got) : null;
  if (digest !== sha) {
    await removeLogical(tmpRel).catch(() => {});
    throw new Error(`staged blob failed verification (${digest} != ${sha})`);
  }
  const tmpDir = await logicalDir(STORE_TMP_DIR.split('/'), true);
  const blobsDir = await logicalDir(BLOBS_DIR.split('/'), true);
  const fh = await tmpDir.getFileHandle(tempName);
  try {
    await fh.move(blobsDir, sha);
  } catch (moveError) {
    const now = await readLogical(blobPath);
    if (now && (await sha256Hex(now)) === sha) {
      await tmpDir.removeEntry(tempName).catch(() => {});
      return;
    }
    await tmpDir.removeEntry(tempName).catch(() => {});
    throw moveError;
  }
}

async function readBlob(sha) {
  const bytes = await readLogical(`${BLOBS_DIR}/${sha}`);
  if (!bytes) return null;
  const got = await sha256Hex(bytes);
  return got === sha ? bytes : null;
}

async function restoreLiveFromSha(path, sha, repaired) {
  const live = await readLogical(path);
  if (live && (await sha256Hex(live)) === sha) return true;
  const blob = await readBlob(sha);
  if (!blob) return false;
  await writeLogicalRaw(path, blob);
  if (Array.isArray(repaired) && !repaired.includes(path)) repaired.push(path);
  return true;
}

function makeTx() {
  const puts = new Map();
  const removes = new Set();
  return {
    async put(path, data) {
      const p = normPath(path);
      if (!p) throw new Error('transaction put needs a path');
      puts.set(p, data);
      removes.delete(p);
    },
    async remove(path) {
      const p = normPath(path);
      if (!p) throw new Error('transaction remove needs a path');
      removes.add(p);
      puts.delete(p);
    },
    __puts: puts,
    __removes: removes,
  };
}

export async function beginTransaction() {
  return makeTx();
}

let commitTail = Promise.resolve();

export async function commitTransaction(tx) {
  if (!tx || !(tx.__puts instanceof Map) || !(tx.__removes instanceof Set)) {
    throw new Error('commitTransaction needs a transaction from beginTransaction()');
  }
  const previous = commitTail;
  let release;
  commitTail = new Promise((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await commitTransactionLocked(tx);
  } finally {
    release();
  }
}

async function commitTransactionLocked(tx) {
  const oldManifest = await readManifestRaw();
  const oldGeneration = oldManifest && Number.isFinite(Number(oldManifest.generation))
    ? Number(oldManifest.generation)
    : 0;
  const builder = {};
  for (const [path, data] of tx.__puts) {
    const bytes = toBytes(data).slice();
    const sha = await sha256Hex(bytes);
    builder[path] = { bytes, sha256: sha, size: bytes.byteLength };
  }
  const removes = [...tx.__removes];
  if (Object.keys(builder).length === 0 && removes.length === 0) {
    const manifest = oldManifest || { format: MANIFEST_FORMAT, generation: oldGeneration, files: {} };
    return { ok: true, generation: manifest.generation, manifest };
  }
  const generation = oldGeneration + 1;

  // Stage and verify every new blob under a unique temp name first.
  for (const path of Object.keys(builder).sort()) {
    await stageBlob(builder[path].bytes, builder[path].sha256);
  }

  // Remember what each touched live path held before, so a crash before the
  // manifest publish can roll back even on a pre-manifest legacy store.
  const touches = [...new Set([...Object.keys(builder), ...removes])].sort();
  const prevLive = {};
  for (const path of touches) {
    const live = await readLogical(path);
    if (!live) {
      prevLive[path] = null;
      continue;
    }
    const sha = await sha256Hex(live);
    await stageBlob(live, sha);
    prevLive[path] = { sha256: sha, size: live.byteLength };
  }

  const files = {};
  for (const [path, entry] of Object.entries((oldManifest && oldManifest.files) || {})) {
    files[path] = { sha256: entry.sha256, size: entry.size };
  }
  for (const path of Object.keys(builder)) {
    files[path] = { sha256: builder[path].sha256, size: builder[path].size };
  }
  for (const path of removes) delete files[path];

  const journal = {
    format: JOURNAL_FORMAT,
    generation,
    previousGeneration: oldManifest ? oldManifest.generation : null,
    previousManifest: oldManifest || null,
    puts: Object.fromEntries(
      Object.keys(builder).map((p) => [p, { sha256: builder[p].sha256, size: builder[p].size }])
    ),
    removes,
    prevLive,
  };

  // Record intent, then mutate live paths, then publish the manifest root.
  await writeLogicalRaw(JOURNAL_PATH, ENC.encode(JSON.stringify(journal)));
  for (const path of Object.keys(builder).sort()) {
    await writeLogicalRaw(path, builder[path].bytes);
  }
  for (const path of removes.sort()) {
    if (await existsLogical(path)) await removeLogical(path);
  }
  const newManifest = { format: MANIFEST_FORMAT, generation, files };
  await writeLogicalRaw(MANIFEST_PATH, ENC.encode(JSON.stringify(newManifest)));
  await removeLogical(JOURNAL_PATH);
  return { ok: true, generation, manifest: newManifest };
}

/** Atomically replace a small text file through the generation protocol. */
export async function writeTextAtomic(dirName, name, text) {
  const tx = await beginTransaction();
  await tx.put(`${dirName}/${name}`, text);
  await commitTransaction(tx);
}

export async function listAll() {
  const root = await ROOT();
  const out = [];
  async function walk(handle, prefix) {
    for await (const [name, child] of handle.entries()) {
      const path = prefix ? `${prefix}/${name}` : name;
      if (child.kind === 'file') {
        const f = await child.getFile();
        out.push({ path, name, size: f.size });
      } else if (child.kind === 'directory') {
        await walk(child, path);
      }
    }
  }
  await walk(root, '');
  return out;
}

export async function hashFile(dirName, name) {
  const b = await readBytes(dirName, name);
  return b ? sha256Hex(b) : null;
}

export async function cleanupStaging() {
  try {
    const tmp = await dir('tmp', true);
    for await (const [name] of tmp.entries()) {
      if (/\.(part|crswap|tmp)$/i.test(name)) await tmp.removeEntry(name).catch(() => {});
    }
  } catch {
    /* staging cleanup is best effort */
  }
  try {
    const storeTmp = await logicalDir(STORE_TMP_DIR.split('/'), false);
    for await (const [name] of storeTmp.entries()) {
      if (/\.(part|crswap|tmp)$/i.test(name)) await storeTmp.removeEntry(name).catch(() => {});
    }
  } catch {
    /* store staging cleanup is best effort */
  }
}

// -------------------------------------------------------------------- index

export const INDEX_DIR = 'index';
export const INDEX_NAME = 'library.json';
export const INDEX_FORMAT = 'gutter-library/1';

export function indexChecksum(books) {
  return sha256Hex(new TextEncoder().encode(JSON.stringify(books)));
}

// ------------------------------------------------------------------- recovery

export async function recoverStore() {
  const repaired = [];
  const quarantined = [];
  const problems = [];
  const addProblem = (path, reason) => {
    if (!problems.some((p) => p.path === path && p.reason === reason)) problems.push({ path, reason });
  };
  await cleanupStaging();
  const manifest = await readManifestRaw();
  let journal = await readJournalRaw();
  if (journal && !journal.format) journal = null;

  if (journal) {
    const journalGen = Number(journal.generation);
    const manifestGen = manifest ? Number(manifest.generation) : null;
    if (manifest && manifestGen === journalGen) {
      // The new manifest was published: finish bringing live paths to it.
      for (const [path, entry] of Object.entries(manifest.files || {})) {
        if (!entry || typeof entry.sha256 !== 'string') continue;
        const ok = await restoreLiveFromSha(path, entry.sha256, repaired);
        if (!ok) addProblem(path, 'committed bytes unavailable for recovery');
      }
      for (const path of Array.isArray(journal.removes) ? journal.removes : []) {
        if (manifest.files && Object.prototype.hasOwnProperty.call(manifest.files, path)) continue;
        if (await existsLogical(path)) {
          await removeLogical(path);
          if (!repaired.includes(path)) repaired.push(path);
        }
      }
      await removeLogical(JOURNAL_PATH);
    } else {
      // The manifest was never published: roll back every touched live path.
      const previous = journal.previousManifest || null;
      const previousFiles = (previous && previous.files) || {};
      for (const [path, entry] of Object.entries(previousFiles)) {
        if (!entry || typeof entry.sha256 !== 'string') continue;
        const ok = await restoreLiveFromSha(path, entry.sha256, repaired);
        if (!ok) addProblem(path, 'previous generation bytes unavailable for rollback');
      }
      const touched = new Set([
        ...Object.keys(journal.puts || {}),
        ...(Array.isArray(journal.removes) ? journal.removes : []),
      ]);
      for (const path of touched) {
        if (Object.prototype.hasOwnProperty.call(previousFiles, path)) continue;
        const prev = journal.prevLive && journal.prevLive[path];
        if (prev && prev.sha256) {
          const ok = await restoreLiveFromSha(path, prev.sha256, repaired);
          if (!ok) addProblem(path, 'previous live bytes unavailable for rollback');
        } else if (await existsLogical(path)) {
          await removeLogical(path);
          if (!repaired.includes(path)) repaired.push(path);
        }
      }
      await removeLogical(JOURNAL_PATH);
    }
  } else if (manifest) {
    // Normal open of a committed store: restore any damaged/missing live bytes
    // from the retained committed generation.
    for (const [path, entry] of Object.entries(manifest.files || {})) {
      if (!entry || typeof entry.sha256 !== 'string') continue;
      const ok = await restoreLiveFromSha(path, entry.sha256, repaired);
      if (!ok) addProblem(path, 'committed bytes unavailable for recovery');
    }
  }
  // Device-local Recently removed recovery runs alongside committed store
  // recovery: repairs/quarantines trash internals, completes pending restores
  // forward, and never resets a damaged journal to empty.
  let trash = null;
  try {
    trash = await recoverTrash();
  } catch (e) {
    addProblem('trash/state.json', `trash recovery failed: ${e && e.message ? e.message : String(e)}`);
  }
  if (trash) {
    for (const p of Array.isArray(trash.problems) ? trash.problems : []) addProblem(p.path, p.reason);
    for (const r of Array.isArray(trash.repaired) ? trash.repaired : []) {
      if (!repaired.includes(r)) repaired.push(r);
    }
    for (const q of Array.isArray(trash.quarantined) ? trash.quarantined : []) quarantined.push(q);
  }
  // A pre-manifest/legacy store is left byte-for-byte untouched; verifyStore
  // reports any damaged legacy bytes honestly.
  return {
    ok: problems.length === 0,
    generation: manifest ? manifest.generation : null,
    repaired,
    quarantined,
    problems,
    trash,
  };
}

// -------------------------------------------------------------------- verify

const MANAGED_DOC_PATHS = new Set([
  'index/library.json',
  'marginalia/notes.json',
  'marginalia/sync-state.json',
  'organisation/state.json',
  'metadata/records.json',
  'reading/state.json',
  'preferences/reading.json',
  'ui/state.json',
]);

function isManagedJsonPath(path) {
  if (MANAGED_DOC_PATHS.has(path)) return true;
  return path.startsWith('annotations/') && path.endsWith('.json');
}

export async function verifyStore() {
  const problems = [];
  const addProblem = (path, reason) => {
    if (!problems.some((p) => p.path === path && p.reason === reason)) {
      problems.push({ path: String(path), reason: String(reason) });
    }
  };
  const manifest = await readManifestRaw();
  if (manifest && manifest.files && typeof manifest.files === 'object') {
    for (const [path, entry] of Object.entries(manifest.files)) {
      const live = await readLogical(path);
      if (!live) {
        addProblem(path, 'missing committed file');
        continue;
      }
      const digest = await sha256Hex(live);
      if (!entry || digest !== entry.sha256) {
        addProblem(path, 'committed file integrity mismatch (checksum differs from manifest)');
      }
      if (entry && entry.size != null && Number(entry.size) !== live.byteLength) {
        addProblem(path, 'committed file size mismatch');
      }
    }
  }
  let files = [];
  try {
    files = await listAll();
  } catch {
    files = [];
  }
  const fileSet = new Set(files.map((f) => f.path));

  // Journal validation is read-only and shares the trash store's parser.
  let journal = null;
  try {
    journal = await readTrashJournal();
  } catch (e) {
    addProblem('trash/state.json', `Recently removed journal could not be read: ${e && e.message ? e.message : String(e)}`);
    journal = { exists: false, ok: true, doc: null, text: null, problems: [] };
  }
  let journalHealthy = false;
  let journalEntryCount = 0;
  const journalRefs = new Set();
  if (journal.exists) {
    if (!journal.ok) {
      const reason = (journal.problems && journal.problems[0] && journal.problems[0].reason) ||
        'damaged Recently removed journal';
      addProblem('trash/state.json', reason);
    } else {
      journalHealthy = true;
      journalEntryCount = journal.doc.entries.length;
      for (const entry of journal.doc.entries) {
        if (!entry || typeof entry !== 'object') continue;
        if (typeof entry.sha256 === 'string' && /^[a-f0-9]{64}$/.test(entry.sha256)) {
          journalRefs.add(entry.sha256);
        }
        if (entry.blobs && typeof entry.blobs === 'object') {
          for (const value of Object.values(entry.blobs)) {
            if (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) journalRefs.add(value);
          }
        }
      }
    }
  }
  const validTrashBlobs = new Set();
  let sawTrashContent = false;

  for (const f of files) {
    const path = f.path;
    if (!path || path.startsWith('.store/') || path.startsWith('tmp/')) continue;
    if (path.startsWith('books/') || path.startsWith('covers/') || path.startsWith('custom-covers/')) {
      const base = f.name;
      if (!/^[a-f0-9]{64}$/.test(base)) {
        addProblem(path, 'stored artifact has a non-content-addressed name');
        continue;
      }
      const live = await readLogical(path);
      if (!live) {
        addProblem(path, 'missing stored artifact');
        continue;
      }
      const digest = await sha256Hex(live);
      if (digest !== base) {
        addProblem(path, 'content-addressed artifact integrity mismatch (hash differs from name)');
      }
      continue;
    }
    if (path === 'trash/state.json') continue;
    if (path.startsWith('trash/')) {
      if (path.startsWith('trash/blobs/')) {
        sawTrashContent = true;
        const remainder = path.slice('trash/blobs/'.length);
        const base = f.name;
        if (remainder.includes('/') || !/^[a-f0-9]{64}$/.test(base) || path !== `trash/blobs/${base}`) {
          addProblem(path, 'trash blob has a non-content-addressed name');
          continue;
        }
        const live = await readLogical(path);
        if (!live) {
          addProblem(path, 'missing trash blob');
          continue;
        }
        const digest = await sha256Hex(live);
        if (digest !== base) {
          addProblem(path, 'trash blob integrity mismatch (hash differs from name)');
        } else {
          validTrashBlobs.add(base);
        }
        continue;
      }
      // Device-local generation/quarantine/pending internals are expected.
      if (
        path.startsWith('trash/generations/') ||
        path.startsWith('trash/quarantine/') ||
        path.startsWith('trash/pending/')
      ) {
        continue;
      }
      addProblem(path, 'unrecognised file under trash/');
      continue;
    }
    if (isManagedJsonPath(path)) {
      const live = await readLogical(path);
      if (!live) continue;
      try {
        JSON.parse(DEC.decode(live));
      } catch {
        addProblem(path, 'document is not valid JSON');
      }
    }
  }

  if (journalHealthy) {
    for (const sha of [...journalRefs].sort()) {
      const blobPath = `trash/blobs/${sha}`;
      if (!fileSet.has(blobPath)) {
        addProblem(blobPath, `missing referenced trash blob ${sha}`);
      }
    }
    // A valid complete blob not referenced by a non-empty journal is a named
    // orphan finding (kept in place until explicit GC).
    if (journalEntryCount > 0) {
      for (const sha of [...validTrashBlobs].sort()) {
        if (!journalRefs.has(sha)) {
          addProblem(`trash/blobs/${sha}`, `orphan trash blob not referenced by journal: ${sha}`);
        }
      }
    }
  }
  if (sawTrashContent && !journal.exists) {
    addProblem('trash/state.json', 'Recently removed files exist without a journal');
  }
  return { ok: problems.length === 0, problems, checked: files.length };
}

// ------------------------------------------------------------------ record
//
// The catalogue record is an inspectable JSON document outside books/ and
// covers/.  It carries its own checksum of the books array, so any value edited
// in place (a crash half-flush, a bad disk, a hand edit) makes the document fail
// its own check.  `state` is what the loader must decide on:
//
//   absent            no record file at all (a lost index)
//   empty             the record exists but holds no bytes at all
//   unparseable       not JSON (truncated mid-write, garbage)
//   malformed         JSON without a books array
//   checksum-mismatch JSON that parses but whose recorded checksum is stale
//   schema-mismatch   a books array with rows that are not usable rows
//   ok                a complete record that passes its own checksum
//
// `books` is whatever rows could be parsed, so a damaged-but-readable record
// can still surrender reading positions by sha256 during a rebuild.

const SHA_RE = /^[a-f0-9]{64}$/;

export async function loadIndex() {
  const raw = await readText(INDEX_DIR, INDEX_NAME);
  if (raw == null || raw.trim() === '') {
    return { state: 'absent', books: [], fresh: true, integrity: raw == null ? 'absent' : 'empty' };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: 'unparseable', books: [], fresh: false, integrity: 'unparseable' };
  }
  if (!parsed || !Array.isArray(parsed.books)) {
    return { state: 'malformed', books: [], fresh: false, integrity: 'malformed' };
  }
  const want = typeof parsed.checksum === 'string' ? parsed.checksum : null;
  if (!want) {
    return { state: 'checksum-mismatch', books: parsed.books, fresh: false, integrity: 'no-checksum' };
  }
  const got = await indexChecksum(parsed.books);
  if (want !== got) {
    return { state: 'checksum-mismatch', books: parsed.books, fresh: false, integrity: 'checksum-mismatch' };
  }
  const sane = parsed.books.filter(
    (b) =>
      b &&
      typeof b.sha256 === 'string' &&
      SHA_RE.test(b.sha256) &&
      typeof b.title === 'string' &&
      Array.isArray(b.spine)
  );
  if (sane.length !== parsed.books.length) {
    return { state: 'schema-mismatch', books: sane, fresh: false, integrity: 'schema-mismatch' };
  }
  return { state: 'ok', books: sane, fresh: false, integrity: 'ok' };
}

/**
 * Replace the record with a complete document through the same generation
 * protocol as every other managed write.
 */
export async function saveIndex(books) {
  const checksum = await indexChecksum(books);
  const payload = JSON.stringify({ format: INDEX_FORMAT, schema_version: 2, checksum, books });
  const tx = await beginTransaction();
  await tx.put(`${INDEX_DIR}/${INDEX_NAME}`, payload);
  await commitTransaction(tx);
  return checksum;
}
