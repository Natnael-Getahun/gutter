// sync-ledger: an offline-first notebook engine for Gutter.
//
// The shape is the thesis in the standard.  Each device owns one append-only
// operation log; the ledger remote is a dumb file store where every device
// writes only its own path.  Nothing is merged document-by-document: both
// devices pull every log, dedupe by the stable operation id, and rebuild the
// read model by deterministic replay.
//
// Consequences that fall out of that shape:
//   - a retried write is the same bytes at the same path, so it cannot
//     duplicate an op;
//   - two devices can never clobber each other because the paths are disjoint;
//   - pulling advances the Lamport counter, so a legitimate later op (a tag
//     re-add, a new reading position) is ordered after what the device saw;
//   - note versions form a tree and every leaf stays visible, so a concurrent
//     edit is two versions with conflict=true, never a silent last-writer;
//   - deletes are ordinary ops (tombstones), so they travel like any other op;
//   - book bytes live in a second content-addressed remote, are fetched only on
//     demand and are verified against their name before they are trusted.
//
// Storage and both transports are injected adapters.  The package imports no
// platform built-ins: it is browser ESM and Node ESM.

import { sha256Hex, bytesEqual, utf8Encode, utf8Decode } from './sha256.js';

const STATE_KEY = 'sync/state.v1';
const CACHE_PREFIX = 'sync/book/';
const COVER_CACHE_PREFIX = 'sync/cover/';
const LEDGER_PREFIX = 'ops/';
const BOOKS_PREFIX = 'books/';
const COVERS_PREFIX = 'covers/';
const KNOWN_TYPES = new Set([
  'note.add',
  'note.edit',
  'note.delete',
  'note.set',
  'annotation.put',
  'annotation.delete',
  'tag.add',
  'tag.remove',
  'pos.set',
  'book.add',
  'book.remove',
  'org.set',
  'collection.put',
  'collection.add',
  'collection.remove',
  'preference.set',
  'history.session',
  'history.goal',
  'bookmark.add',
  'bookmark.rename',
  'bookmark.delete',
  'book-preference.set',
  'reader-preference.set',
]);

export function codedError(code, message) {
  const error = new Error(message || code);
  error.name = 'SyncError';
  error.code = code;
  return error;
}

function deviceLogPath(deviceId) {
  return LEDGER_PREFIX + encodeURIComponent(deviceId) + '.log';
}

function bookRemotePath(sha256) {
  return BOOKS_PREFIX + sha256;
}

// A note version token. Its lexicographic order is (lamport, device, seq) and
// it is a fixed width for every token the engine makes, so `updated` can be
// compared as an opaque string: a child is always greater than its base.
// The device field is UTF-16 code units in hex (hex preserves code-point
// order), terminated and padded with '.', which is below '0' so a shorter name
// sorts before a longer one that starts with it.
const DEVICE_FIELD = 129;
const HEX = '0123456789abcdef';

function fixedNumber(value, width) {
  let s = String(Math.max(0, Math.floor(Number(value) || 0)));
  if (s.length > width) s = s.slice(s.length - width);
  while (s.length < width) s = '0' + s;
  return s;
}

function deviceField(device) {
  const name = String(device);
  let s = '';
  for (let i = 0; i < name.length && s.length < DEVICE_FIELD - 1; i++) {
    const code = name.charCodeAt(i);
    s +=
      HEX[(code >> 12) & 15] + HEX[(code >> 8) & 15] + HEX[(code >> 4) & 15] + HEX[code & 15];
  }
  while (s.length < DEVICE_FIELD) s += '.';
  return s;
}

function versionToken(lamport, device, seq) {
  return fixedNumber(lamport, 12) + '.' + deviceField(device) + '.' + fixedNumber(seq, 8);
}

// A collision-safe base for a device whose local state is absent or unreadable.
// The device id often persists outside the engine (localStorage), so restarting
// at seq 1/lamport 0 after losing the state file would reuse op ids and version
// tokens the device already pushed and then overwrite its own remote log.  The
// random 8-digit seq and 9-digit lamport keep new ops unique and ordered after
// the device's older remote history; both stay inside the fixed token widths.
function freshStateBase() {
  let a = Math.random();
  let b = Math.random();
  try {
    if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
      const words = new Uint32Array(2);
      globalThis.crypto.getRandomValues(words);
      a = words[0] / 4294967296;
      b = words[1] / 4294967296;
    }
  } catch {
    /* Math.random fallback */
  }
  return {
    seq: 10_000_000 + Math.floor(a * 89_000_000),
    lamport: 100_000_000 + Math.floor(b * 800_000_000),
  };
}

// The four case bodies compare reason text and candidate quotes after this
// normalization, so the engine names them the same way it stores them.
function normText(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

function selectorsOf(item) {
  const target = item && typeof item === 'object' ? item.target : null;
  return target && Array.isArray(target.selector) ? target.selector : [];
}

function selectorOf(item, type) {
  return selectorsOf(item).find((s) => s && s.type === type) || null;
}

// One annotation item as the record's portable locator: the quote with its
// context and the character range, which is all a peer needs to place it.
function locatorOf(annotationId, item, op) {
  const quote = selectorOf(item, 'TextQuoteSelector') || {};
  const position = selectorOf(item, 'TextPositionSelector') || {};
  return {
    annotation_id: annotationId,
    char_start: Number.isInteger(position.start) ? position.start : null,
    char_end: Number.isInteger(position.end) ? position.end : null,
    quote: typeof quote.exact === 'string' ? quote.exact : '',
    prefix: typeof quote.prefix === 'string' ? quote.prefix : '',
    suffix: typeof quote.suffix === 'string' ? quote.suffix : '',
    updated: op.updated,
    device: op.device,
  };
}

function describeRange(locator) {
  if (locator.char_start == null || locator.char_end == null) return 'no character range';
  return `chars ${locator.char_start}-${locator.char_end}`;
}

// Total order on ops: Lamport counter, then the device id (a stable tiebreak,
// lexicographically greatest wins), then the device-local sequence number.
function compareOps(a, b) {
  if (a.lamport !== b.lamport) return a.lamport < b.lamport ? -1 : 1;
  if (a.device !== b.device) return a.device < b.device ? -1 : 1;
  if (a.seq !== b.seq) return a.seq < b.seq ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

function greatestOp(ops) {
  let best = null;
  for (const op of ops) if (!best || compareOps(best, op) < 0) best = op;
  return best;
}

function cloneValue(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

// Causal observation: an op carries a compact vector clock (`ctx`) naming the
// greatest sequence number it had seen per device, plus optional explicit
// `supersedes` op ids for an explicit conflict resolution.  Replay can then
// distinguish a causal edit from a concurrent one without any server state.
function observes(observer, target) {
  if (!observer || !target || observer.id === target.id) return false;
  if (Array.isArray(observer.supersedes) && observer.supersedes.includes(target.id)) return true;
  const ctx = observer.ctx;
  if (!ctx || typeof ctx !== 'object') return false;
  const device = target.device;
  if (typeof device !== 'string' || !device) return false;
  const seen = Number(ctx[device]);
  const seq = Number(target.seq);
  return Number.isFinite(seen) && Number.isFinite(seq) && seen >= seq;
}

// The maximal (un-superseded) ops of one scalar register: concurrent heads.
// Deterministically sorted by the op total order.
function activeHeads(ops) {
  const sorted = ops.slice().sort(compareOps);
  return sorted.filter((op) => !sorted.some((other) => observes(other, op)));
}

function atOf(op) {
  return op && Number.isFinite(Number(op.at)) ? Number(op.at) : null;
}

function compareFurthest(a, b) {
  const pa = a.locator.percent;
  const pb = b.locator.percent;
  if (pa !== pb) return pa < pb ? -1 : 1;
  return compareOps(a, b);
}

function locatorOut(locator) {
  // Field order is part of the observed shape: the cases compare the object
  // directly.  Extra keys (a page number, a scroll offset) are dropped.
  return {
    chapter_hash: locator.chapter_hash,
    char_start: locator.char_start,
    char_end: locator.char_end,
    quote: locator.quote,
    prefix: locator.prefix,
    suffix: locator.suffix,
    percent: locator.percent,
  };
}

function normalizeLocator(locator) {
  if (!locator || typeof locator !== 'object') {
    throw codedError('INVALID_LOCATOR', 'a locator object is required');
  }
  for (const key of ['chapter_hash', 'char_start', 'char_end', 'quote', 'prefix', 'suffix', 'percent']) {
    if (!(key in locator)) throw codedError('INVALID_LOCATOR', `locator is missing ${key}`);
  }
  if (typeof locator.chapter_hash !== 'string' || locator.chapter_hash.length === 0) {
    throw codedError('INVALID_LOCATOR', 'chapter_hash must be a non-empty string');
  }
  if (!Number.isInteger(locator.char_start) || locator.char_start < 0) {
    throw codedError('INVALID_LOCATOR', 'char_start must be a non-negative integer');
  }
  if (!Number.isInteger(locator.char_end) || locator.char_end < locator.char_start) {
    throw codedError('INVALID_LOCATOR', 'char_end must be an integer at or after char_start');
  }
  if (typeof locator.quote !== 'string') throw codedError('INVALID_LOCATOR', 'quote must be a string');
  if (typeof locator.prefix !== 'string') throw codedError('INVALID_LOCATOR', 'prefix must be a string');
  if (typeof locator.suffix !== 'string') throw codedError('INVALID_LOCATOR', 'suffix must be a string');
  if (typeof locator.percent !== 'number' || !Number.isFinite(locator.percent)) {
    throw codedError('INVALID_LOCATOR', 'percent must be a finite number');
  }
  return locatorOut(locator);
}

function asUint8(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return new Uint8Array(value);
  throw codedError('INVALID_BYTES', 'expected a byte array');
}

class SyncEngine {
  constructor(config) {
    this.device = String(config.deviceId);
    this.store = config.store;
    this.ledger = (config.remote && config.remote.ledger) || null;
    this.booksRemote = (config.remote && config.remote.books) || null;
    this.clock = typeof config.now === 'function' ? config.now : () => Date.now();

    this.ops = [];
    this.known = new Set();
    this.pushed = new Set();
    // Unknown/newer-type ops are preserved raw (keyed by id) so they are not
    // dropped from a device's own log or reported as absent.
    this.unknownOps = [];
    this.unknownIds = new Set();
    this.reportedDamage = new Set();
    this.collectedTombstones = new Set();
    this.stateIssue = null;
    this._pendingDamage = [];
    this._pendingUnsupported = [];
    this.lamport = 0;
    this.nextSeq = 1;
    this.path = deviceLogPath(this.device);
  }

  // ------------------------------------------------------------- persistence

  _useFreshBase(code, message) {
    const base = freshStateBase();
    this.nextSeq = base.seq;
    this.lamport = base.lamport;
    this.stateIssue = { code, message };
  }

  async load() {
    const raw = await this.store.get(STATE_KEY);
    if (!raw) {
      this._useFreshBase(
        'missing',
        'no saved sync state was found; started a fresh local log with collision-safe operation ids'
      );
      return;
    }
    let state;
    try {
      state = JSON.parse(utf8Decode(raw));
    } catch {
      try {
        await this.store.put(STATE_KEY + '.corrupt', raw);
      } catch {
        /* keeping the unreadable bytes is best effort */
      }
      this._useFreshBase(
        'corrupt',
        'saved sync state could not be read; preserved the unreadable bytes and started a collision-safe local log'
      );
      return;
    }
    if (
      !state ||
      typeof state !== 'object' ||
      Array.isArray(state) ||
      (!Array.isArray(state.ops) && !Array.isArray(state.unknown_ops))
    ) {
      this._useFreshBase(
        'malformed',
        'saved sync state had an unknown shape; preserved it and started a collision-safe local log'
      );
      return;
    }
    for (const op of Array.isArray(state.ops) ? state.ops : []) this._remember(op);
    for (const op of Array.isArray(state.unknown_ops) ? state.unknown_ops : []) this._rememberUnknown(op);
    if (Array.isArray(state.reported_damage)) {
      for (const key of state.reported_damage) if (typeof key === 'string' && key) this.reportedDamage.add(key);
    }
    if (Array.isArray(state.pushed)) {
      for (const id of state.pushed) if (this.known.has(id)) this.pushed.add(id);
    }
    if (Array.isArray(state.collected_tombstones)) {
      for (const key of state.collected_tombstones) {
        if (typeof key === 'string' && key) this.collectedTombstones.add(key);
      }
    }
    if (Number.isFinite(state.lamport) && state.lamport > this.lamport) this.lamport = state.lamport;
    if (Number.isFinite(state.seq) && state.seq > this.nextSeq) this.nextSeq = state.seq;
  }

  async persist() {
    const state = {
      version: 1,
      schema_version: 2,
      device: this.device,
      lamport: this.lamport,
      seq: this.nextSeq,
      ops: this.ops,
      unknown_ops: this.unknownOps,
      reported_damage: [...this.reportedDamage],
      pushed: [...this.pushed],
      collected_tombstones: [...this.collectedTombstones],
    };
    await this.store.put(STATE_KEY, utf8Encode(JSON.stringify(state)));
  }

  // Remember an op read either from the local state file or from a remote log.
  // Returns false when the op id was already known, which is what makes replay
  // and retried pulls idempotent.
  _remember(op) {
    if (!op || typeof op !== 'object') return false;
    if (typeof op.id !== 'string' || !op.id) return false;
    if (!KNOWN_TYPES.has(op.type)) return false;
    if (this.known.has(op.id)) return false;
    const lamport = Number(op.lamport);
    const seq = Number(op.seq);
    if (!Number.isFinite(lamport) || !Number.isFinite(seq)) return false;
    op.lamport = lamport;
    op.seq = seq;
    this.known.add(op.id);
    this.ops.push(op);
    if (lamport > this.lamport) this.lamport = lamport;
    if (op.device === this.device && seq >= this.nextSeq) this.nextSeq = seq + 1;
    return true;
  }

  // Preserve an op of a future/unknown type raw.  It never enters a projection,
  // but it stays out of the discard path: its id is remembered so replay is
  // idempotent, and an own-device op is written back with the own log.
  _rememberUnknown(op) {
    if (!op || typeof op !== 'object') return false;
    if (typeof op.id !== 'string' || !op.id) return false;
    if (typeof op.type !== 'string' || !op.type) return false;
    if (KNOWN_TYPES.has(op.type)) return false;
    if (this.known.has(op.id) || this.unknownIds.has(op.id)) return false;
    let stored;
    try {
      stored = JSON.parse(JSON.stringify(op));
    } catch {
      stored = { ...op };
    }
    const lamport = Number(stored.lamport);
    const seq = Number(stored.seq);
    if (Number.isFinite(lamport)) {
      stored.lamport = lamport;
      if (lamport > this.lamport) this.lamport = lamport;
    }
    if (Number.isFinite(seq)) {
      stored.seq = seq;
      if (stored.device === this.device && seq >= this.nextSeq) this.nextSeq = seq + 1;
    }
    this.unknownIds.add(stored.id);
    this.known.add(stored.id);
    this.unknownOps.push(stored);
    return true;
  }

  _drainDiagnostics() {
    const damaged = this._pendingDamage;
    const unsupported = this._pendingUnsupported;
    this._pendingDamage = [];
    this._pendingUnsupported = [];
    const stateIssue = this.stateIssue ? { ...this.stateIssue } : null;
    const badState = Boolean(
      stateIssue && (stateIssue.code === 'corrupt' || stateIssue.code === 'malformed' || stateIssue.code === 'missing-recovered')
    );
    return {
      damaged_lines: damaged,
      unsupported_ops: unsupported,
      damaged_count: damaged.length,
      unsupported_count: unsupported.length,
      state_issue: stateIssue,
      ok: damaged.length === 0 && unsupported.length === 0 && !badState,
    };
  }

  _causalContext() {
    const ctx = {};
    for (const op of this.ops) {
      if (!op || typeof op.device !== 'string' || !op.device) continue;
      const seq = Number(op.seq);
      if (!Number.isFinite(seq)) continue;
      if (!(op.device in ctx) || seq > ctx[op.device]) ctx[op.device] = seq;
    }
    for (const op of this.unknownOps || []) {
      if (!op || typeof op.device !== 'string' || !op.device) continue;
      const seq = Number(op.seq);
      if (!Number.isFinite(seq)) continue;
      if (!(op.device in ctx) || seq > ctx[op.device]) ctx[op.device] = seq;
    }
    return ctx;
  }

  // Append one locally-created op.  The Lamport counter increments on every
  // local op, so ops created later always order after everything the device
  // has already seen; ctx records exactly which operations it had seen.
  _emit(type, payload) {
    const seq = this.nextSeq;
    this.nextSeq = seq + 1;
    this.lamport += 1;
    const op = Object.assign(
      {
        id: this.device + ':' + seq,
        device: this.device,
        seq,
        lamport: this.lamport,
        type,
        at: Number(this.clock()),
      },
      payload
    );
    op.ctx = this._causalContext();
    this.known.add(op.id);
    this.ops.push(op);
    return op;
  }

  // ------------------------------------------------------------------- pull

  async _pullAll() {
    if (!this.ledger) return 0;
    let paths = [];
    try {
      paths = await this.ledger.list(LEDGER_PREFIX);
    } catch (error) {
      throw error;
    }
    if (!Array.isArray(paths)) return 0;
    let pulled = 0;
    let changed = false;
    let ownRemoteFound = false;
    let ownRemoteMaxSeq = 0;
    for (const path of [...paths].sort()) {
      if (!path.startsWith(LEDGER_PREFIX)) continue;
      const bytes = await this.ledger.read(path);
      if (!bytes) continue;
      const text = utf8Decode(bytes);
      const lines = text.split('\n');
      let lastNonEmpty = -1;
      for (let i = 0; i < lines.length; i++) if (lines[i].trim()) lastNonEmpty = i;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) continue;
        const lineKey = `${path}:${i + 1}:${sha256Hex(utf8Encode(line.trim()))}`;
        let op;
        try {
          op = JSON.parse(line);
        } catch {
          if (!this.reportedDamage.has(lineKey)) {
            this.reportedDamage.add(lineKey);
            this._pendingDamage.push({
              path,
              line: i + 1,
              reason: i === lastNonEmpty ? 'partial-trailing-line' : 'malformed-line',
              preview: line.trim().slice(0, 80),
            });
            changed = true;
          }
          continue;
        }
        if (!op || typeof op !== 'object' || typeof op.id !== 'string' || !op.id || typeof op.type !== 'string' || !op.type) {
          if (!this.reportedDamage.has(lineKey)) {
            this.reportedDamage.add(lineKey);
            this._pendingDamage.push({
              path,
              line: i + 1,
              reason: 'incomplete-op',
              preview: line.trim().slice(0, 80),
            });
            changed = true;
          }
          continue;
        }
        if (op.device === this.device) {
          const ownSeq = Number(op.seq);
          if (Number.isFinite(ownSeq) && ownSeq > ownRemoteMaxSeq) ownRemoteMaxSeq = ownSeq;
        }
        if (!KNOWN_TYPES.has(op.type)) {
          if (!this.unknownIds.has(op.id)) {
            if (this._rememberUnknown(op)) changed = true;
          }
          const unsupportedKey = `${lineKey}:unsupported:${op.id}:${op.type}`;
          if (!this.reportedDamage.has(unsupportedKey)) {
            this.reportedDamage.add(unsupportedKey);
            this._pendingUnsupported.push({
              path,
              line: i + 1,
              id: op.id,
              type: op.type,
              device: typeof op.device === 'string' ? op.device : null,
            });
            changed = true;
          }
          if (op.device === this.device) {
            ownRemoteFound = true;
            if (!this.pushed.has(op.id)) {
              this.pushed.add(op.id);
              changed = true;
            }
          }
          continue;
        }
        if (!this._remember(op)) {
          if (op.device === this.device) {
            ownRemoteFound = true;
            if (!this.pushed.has(op.id)) {
              this.pushed.add(op.id);
              changed = true;
            }
          }
          continue;
        }
        pulled += 1;
        changed = true;
        // An op of ours that is already in the ledger is, by definition,
        // already pushed.  This is how a wiped device recovers its sent state
        // without re-uploading its own history.
        if (op.device === this.device) {
          ownRemoteFound = true;
          this.pushed.add(op.id);
        }
      }
    }
    if (ownRemoteFound && this.stateIssue && this.stateIssue.code === 'missing') {
      this.stateIssue = {
        code: 'missing-recovered',
        message: 'local sync state was missing; the device history was recovered from the ledger without overwriting it',
      };
    }
    // If a device lost local state, pulled its own remote history, and made an
    // offline edit before the pull, the unpushed op may have a lower sequence
    // number than the recovered history.  Renumber only the unpushed local ops
    // so the own log stays an append-only superset (the old prefix remains).
    if (ownRemoteMaxSeq > 0) {
      const unsentOwn = this.ops
        .filter((op) => op.device === this.device && !this.pushed.has(op.id) && Number(op.seq) <= ownRemoteMaxSeq)
        .sort(compareOps);
      if (unsentOwn.length) {
        const mapping = new Map();
        let cursor = Math.max(ownRemoteMaxSeq, this.nextSeq - 1);
        for (const op of unsentOwn) {
          cursor += 1;
          mapping.set(op.seq, cursor);
          this.known.delete(op.id);
          const oldId = op.id;
          op.seq = cursor;
          op.id = `${this.device}:${cursor}`;
          this.known.add(op.id);
          this.unknownIds.delete(oldId);
          changed = true;
        }
        for (const op of unsentOwn) {
          if (op.ctx && typeof op.ctx === 'object' && Number.isFinite(mapping.get(op.ctx[this.device]))) {
            op.ctx[this.device] = mapping.get(op.ctx[this.device]);
          }
          if (op.id) this.known.add(op.id);
        }
        this.nextSeq = Math.max(this.nextSeq, cursor + 1);
      }
    }
    if (changed || pulled > 0) await this.persist();
    return pulled;
  }

  // ------------------------------------------------------------------- push

  async _writeWithRetry(remote, path, bytes) {
    let conflicts = 0;
    for (let attempt = 0; ; attempt++) {
      const head = await remote.head();
      try {
        await remote.write(path, bytes, { expectHead: head });
        return conflicts;
      } catch (error) {
        const code = error && error.code;
        if (code === 'REMOTE_CONFLICT' || code === 'RESPONSE_LOST') {
          conflicts += 1;
          // A lost response may have committed already; retrying the identical
          // bytes is a no-op at that path.  A conflict means the head moved;
          // the next pass re-reads it and retries the same logical write.
          if (attempt >= 15) throw error;
          continue;
        }
        throw error;
      }
    }
  }

  async _pushOwnLog() {
    if (!this.ledger) return { pushed: 0, conflicts: 0 };
    const own = this.ops
      .filter((op) => op.device === this.device)
      .sort((a, b) => a.seq - b.seq);
    const unsent = own.filter((op) => !this.pushed.has(op.id));
    const ownUnknown = this.unknownOps.filter((op) => op.device === this.device);
    const unsentUnknown = ownUnknown.filter((op) => !this.pushed.has(op.id));
    if (unsent.length === 0 && unsentUnknown.length === 0) return { pushed: 0, conflicts: 0 };
    // Rewriting the whole own log keeps the path append-only: the bytes are the
    // same prefix followed by the newly appended ops.  Raw unknown-type own ops
    // travel in the same log so a newer device's ops are never overwritten.
    const combined = [...own, ...ownUnknown].sort((a, b) => {
      const as = Number.isFinite(Number(a.seq)) ? Number(a.seq) : 0;
      const bs = Number.isFinite(Number(b.seq)) ? Number(b.seq) : 0;
      if (as !== bs) return as - bs;
      const al = Number.isFinite(Number(a.lamport)) ? Number(a.lamport) : 0;
      const bl = Number.isFinite(Number(b.lamport)) ? Number(b.lamport) : 0;
      if (al !== bl) return al - bl;
      return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
    });
    const text = combined.map((op) => JSON.stringify(op)).join('\n') + '\n';
    const conflicts = await this._writeWithRetry(this.ledger, this.path, utf8Encode(text));
    for (const op of own) this.pushed.add(op.id);
    for (const op of ownUnknown) this.pushed.add(op.id);
    await this.persist();
    return { pushed: unsent.length + unsentUnknown.length, conflicts };
  }

  // ------------------------------------------------------------ transport API

  async sync() {
    this._pendingDamage = [];
    this._pendingUnsupported = [];
    if (!this.ledger) {
      return {
        pushed: 0,
        pulled: 0,
        conflicts: 0,
        note_ops: this.noteOps(),
        diagnostics: this._drainDiagnostics(),
      };
    }
    let pulled = await this._pullAll();
    const pushed = await this._pushOwnLog();
    pulled += await this._pullAll();
    const diagnostics = this._drainDiagnostics();
    return {
      pushed: pushed.pushed,
      pulled,
      conflicts: pushed.conflicts,
      note_ops: this.noteOps(),
      diagnostics,
    };
  }

  async restore() {
    this._pendingDamage = [];
    this._pendingUnsupported = [];
    if (this.ledger) await this._pullAll();
    await this.persist();
    const diagnostics = this._drainDiagnostics();
    return { note_ops: this.noteOps(), diagnostics };
  }

  // ------------------------------------------------------------ local edits

  async addNote({ book, body, chapter_hash, quote, prefix, suffix } = {}) {
    if (!book) throw codedError('INVALID_NOTE', 'a note needs a book');
    const seq = this.nextSeq;
    const noteId = 'note-' + this.device + '-' + seq;
    const versionId = 'version-' + this.device + '-' + seq;
    this._emit('note.add', {
      noteId,
      versionId,
      parent: null,
      book,
      body: body == null ? '' : String(body),
      chapter_hash: chapter_hash == null ? '' : String(chapter_hash),
      quote: quote == null ? '' : String(quote),
      prefix: prefix == null ? '' : String(prefix),
      suffix: suffix == null ? '' : String(suffix),
    });
    await this.persist();
    return { noteId, versionId };
  }

  async editNote(noteId, body, options = {}) {
    const book = this._bookForNote(noteId);
    if (!book) throw codedError('NOTE_NOT_FOUND', `no note ${noteId}`);
    let parent = options && options.parentVersionId != null ? String(options.parentVersionId) : null;
    if (parent == null) {
      const leaves = this._leaves(this._versionNodes(noteId));
      parent = leaves.length > 0 ? leaves[leaves.length - 1].versionId : null;
    }
    const seq = this.nextSeq;
    const versionId = 'version-' + this.device + '-' + seq;
    this._emit('note.edit', {
      noteId,
      versionId,
      parent,
      book,
      body: body == null ? '' : String(body),
    });
    await this.persist();
    return { versionId };
  }

  async deleteNote(noteId) {
    const book = this._bookForNote(noteId);
    this._emit('note.delete', { noteId, book: book || null });
    await this.persist();
  }

  // ------------------------------------------------- annotation notes (marginalia)
  //
  // A marginalia note is a record keyed by the anchor's annotation id. Its body
  // travels as `note.set` ops in the same per-device append log as everything
  // else. Versions form a tree by `base`; only the visible leaves are state,
  // a version that another version was made against is history. The ledger's
  // fixed-width token orders the versions and is the `updated` the note document
  // compares, so a causal edit is not a conflict and a real fork is.

  async addAnnotationNote({ annotation_id, text, note_id } = {}) {
    if (typeof annotation_id !== 'string' || !annotation_id) {
      throw codedError('INVALID_NOTE', 'an annotation note needs an annotation id');
    }
    const seq = this.nextSeq;
    const lamport = this.lamport + 1;
    const noteId =
      note_id == null || note_id === '' ? 'marginalia-' + this.device + '-' + seq : String(note_id);
    const updated = versionToken(lamport, this.device, seq);
    this._emit('note.set', {
      note_id: noteId,
      annotation_id,
      text: text == null ? '' : String(text),
      updated,
      base: null,
    });
    await this.persist();
    return { note_id: noteId, updated };
  }

  async editAnnotationNote(noteId, text) {
    const id = String(noteId);
    const leaves = this._noteLeaves(id);
    if (leaves.length === 0) throw codedError('NOTE_NOT_FOUND', `no annotation note ${id}`);
    const parent = leaves[leaves.length - 1];
    const seq = this.nextSeq;
    const lamport = this.lamport + 1;
    const updated = versionToken(lamport, this.device, seq);
    this._emit('note.set', {
      note_id: id,
      annotation_id: parent.annotation_id,
      text: text == null ? '' : String(text),
      updated,
      base: parent.updated,
    });
    await this.persist();
    return { note_id: id, updated };
  }

  /**
   * The reader's adjudication of a fork: make one reading the note's text on
   * top of the winning leaf, tagged so a receiver can retire the losing copies
   * instead of re-raising the same fork.  It is an ordinary `note.set` op; the
   * ledger's shape and invariants are unchanged.
   */
  async resolveAnnotationNote(noteId, text) {
    const id = String(noteId);
    const leaves = this._noteLeaves(id);
    if (leaves.length === 0) throw codedError('NOTE_NOT_FOUND', `no annotation note ${id}`);
    const parent = leaves[leaves.length - 1];
    const seq = this.nextSeq;
    const lamport = this.lamport + 1;
    const updated = versionToken(lamport, this.device, seq);
    this._emit('note.set', {
      note_id: id,
      annotation_id: parent.annotation_id,
      text: text == null ? '' : String(text),
      updated,
      base: parent.updated,
      resolve: true,
    });
    await this.persist();
    return { note_id: id, updated };
  }

  _noteVersions(noteId) {
    return this.ops.filter((op) => op.type === 'note.set' && op.note_id === noteId);
  }

  _leavesOf(nodes) {
    const histories = new Set();
    for (const node of nodes) if (node.base) histories.add(node.base);
    return nodes.filter((node) => !histories.has(node.updated)).sort(compareOps);
  }

  _noteLeaves(noteId) {
    return this._leavesOf(this._noteVersions(noteId));
  }

  /** The visible state of every annotation note, in ledger order. */
  noteOps() {
    const byNote = new Map();
    for (const op of this.ops) {
      if (op.type !== 'note.set') continue;
      const id = typeof op.note_id === 'string' ? op.note_id : '';
      if (!id) continue;
      if (!byNote.has(id)) byNote.set(id, []);
      byNote.get(id).push(op);
    }
    const out = [];
    for (const nodes of byNote.values()) out.push(...this._leavesOf(nodes));
    out.sort(compareOps);
    return out.map((op) => ({
      note_id: op.note_id,
      annotation_id: op.annotation_id,
      text: op.text,
      updated: op.updated,
      base: op.base == null ? null : op.base,
      op_id: op.id,
      device: op.device,
      at: Number.isFinite(Number(op.at)) ? Number(op.at) : null,
      resolve: Boolean(op.resolve),
    }));
  }

  // ------------------------------------------------------- annotations (marks)
  //
  // A mark is an annotation record keyed by the app's annotation id.  It rides
  // the same per-device append log as a note: one `annotation.put` op carries
  // one item, and one `annotation.delete` op is a durable tombstone.  The
  // projection rebuilds one record per id.  A tombstone is absolute: once any
  // delete exists for an id, every put for it is ignored regardless of
  // `updated`, so a reordered or replayed older create cannot resurrect it.
  //
  // Versions form a tree by `base` (the previous `updated`, null on create).
  // Leaves are the live versions.  One leaf is the stored record; several
  // leaves are a genuine concurrent edit and produce exactly one
  // `needs_review` record with both candidate locators, never a chosen one.

  _annotationPuts(book) {
    const byId = new Map();
    for (const op of this.ops) {
      if (op.type !== 'annotation.put' || op.book !== book) continue;
      const id = op.annotation_id;
      if (typeof id !== 'string' || !id) continue;
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(op);
    }
    return byId;
  }

  _annotationDeletions(book) {
    const out = new Set();
    for (const op of this.ops) {
      if (op.type !== 'annotation.delete' || op.book !== book) continue;
      if (typeof op.annotation_id === 'string' && op.annotation_id) out.add(op.annotation_id);
    }
    return out;
  }

  _annotationLeaves(puts) {
    const histories = new Set();
    for (const put of puts) if (put.base) histories.add(put.base);
    return puts.filter((put) => !histories.has(put.updated)).sort(compareOps);
  }

  _needsReviewRecord(book, annotationId, leaves) {
    const candidates = leaves.map((leaf) => locatorOf(annotationId, leaf.item, leaf));
    const greatest = leaves[leaves.length - 1];
    let item;
    try {
      item = JSON.parse(JSON.stringify(greatest.item));
    } catch {
      item = { ...greatest.item };
    }
    const quotes = candidates.map((c) => normText(c.quote));
    const gutter = item.gutter && typeof item.gutter === 'object' ? item.gutter : {};
    item.gutter = {
      ...gutter,
      status: 'needs_review',
      carry_status: 'needs_review',
      carry_reason:
        `two devices edited this mark while apart: “${quotes[0]}” (${describeRange(candidates[0])}) ` +
        `and “${quotes[1]}” (${describeRange(candidates[1])}); neither locator is chosen`,
      origin: gutter.origin == null ? null : gutter.origin,
    };
    return {
      annotation_id: annotationId,
      book,
      item,
      updated: greatest.updated,
      device: greatest.device,
      status: 'needs_review',
      candidates,
    };
  }

  async putAnnotation({ book, item } = {}) {
    if (!book) throw codedError('INVALID_ANNOTATION', 'an annotation needs a book');
    if (!item || typeof item !== 'object') {
      throw codedError('INVALID_ANNOTATION', 'an annotation needs one item');
    }
    const annotationId = typeof item.id === 'string' && item.id ? item.id : '';
    if (!annotationId) throw codedError('INVALID_ANNOTATION', 'an annotation item needs an id');
    // A create has no base; an edit chains to the greatest live version the
    // device can see, so a causal chain is one leaf and only a true fork (two
    // devices editing the same base) is a conflict.
    const existing = this._annotationPuts(book).get(annotationId) || [];
    const leaves = this._annotationLeaves(existing);
    const base = leaves.length ? leaves[leaves.length - 1].updated : null;
    const seq = this.nextSeq;
    const lamport = this.lamport + 1;
    const updated = versionToken(lamport, this.device, seq);
    let stored;
    try {
      stored = JSON.parse(JSON.stringify(item));
    } catch {
      stored = item;
    }
    this._emit('annotation.put', {
      book: String(book),
      annotation_id: annotationId,
      item: stored,
      updated,
      base,
    });
    await this.persist();
    return { annotation_id: annotationId, updated };
  }

  async deleteAnnotation({ book, annotation_id: annotationId } = {}) {
    if (!book) throw codedError('INVALID_ANNOTATION', 'an annotation delete needs a book');
    const id = typeof annotationId === 'string' ? annotationId : '';
    if (!id) throw codedError('INVALID_ANNOTATION', 'an annotation delete needs an annotation id');
    const seq = this.nextSeq;
    const lamport = this.lamport + 1;
    const updated = versionToken(lamport, this.device, seq);
    this._emit('annotation.delete', {
      book: String(book),
      annotation_id: id,
      updated,
    });
    await this.persist();
    return { annotation_id: id, updated };
  }

  /** One record per annotation id, tombstones applied, ids sorted. */
  annotationItems(book) {
    const putsById = this._annotationPuts(book);
    const deleted = this._annotationDeletions(book);
    const out = [];
    for (const [annotationId, puts] of putsById) {
      if (deleted.has(annotationId)) continue;
      const leaves = this._annotationLeaves(puts);
      if (leaves.length === 0) continue;
      if (leaves.length === 1) {
        const leaf = leaves[0];
        out.push({
          annotation_id: annotationId,
          book,
          item: leaf.item,
          updated: leaf.updated,
          device: leaf.device,
          status: 'stored',
          candidates: [],
        });
      } else {
        out.push(this._needsReviewRecord(book, annotationId, leaves));
      }
    }
    out.sort((a, b) =>
      a.annotation_id < b.annotation_id ? -1 : a.annotation_id > b.annotation_id ? 1 : 0
    );
    return out;
  }

  /** The sorted ids hidden by a durable tombstone. */
  annotationDeleted(book) {
    return [...this._annotationDeletions(book)].sort();
  }

  async addTag(book, tag) {
    if (!book) throw codedError('INVALID_TAG', 'a tag needs a book');
    this._emit('tag.add', { book, tag: String(tag) });
    await this.persist();
  }

  async removeTag(book, tag) {
    if (!book) throw codedError('INVALID_TAG', 'a tag needs a book');
    this._emit('tag.remove', { book, tag: String(tag) });
    await this.persist();
  }

  async setPosition({ book, locator } = {}) {
    if (!book) throw codedError('INVALID_LOCATOR', 'a position needs a book');
    const clean = normalizeLocator(locator);
    this._emit('pos.set', { book, locator: clean });
    await this.persist();
  }

  // --------------------------------------------------- all-data scalar edits

  async setOrganisationField(book, field, value) {
    if (!book) throw codedError('INVALID_ORGANISATION', 'an organisation field needs a book');
    if (typeof field !== 'string' || !field) {
      throw codedError('INVALID_ORGANISATION', 'an organisation field needs a field name');
    }
    this._emit('org.set', { book: String(book), field, value: cloneValue(value) });
    await this.persist();
  }

  async putCollection(collection) {
    if (!collection || typeof collection !== 'object' || typeof collection.id !== 'string' || !collection.id) {
      throw codedError('INVALID_COLLECTION', 'a collection needs an id');
    }
    if (typeof collection.name !== 'string' || !collection.name.trim()) {
      throw codedError('INVALID_COLLECTION', 'a collection needs a name');
    }
    const clean = cloneValue({
      id: collection.id,
      name: collection.name,
      created_at: typeof collection.created_at === 'string' ? collection.created_at : '',
      ...collection,
    });
    this._emit('collection.put', { collection: clean });
    await this.persist();
  }

  async addCollectionBook(collectionId, book) {
    if (typeof collectionId !== 'string' || !collectionId || !book) {
      throw codedError('INVALID_COLLECTION', 'a collection membership needs a collection id and a book');
    }
    this._emit('collection.add', { collection_id: collectionId, book: String(book) });
    await this.persist();
  }

  async removeCollectionBook(collectionId, book) {
    if (typeof collectionId !== 'string' || !collectionId || !book) {
      throw codedError('INVALID_COLLECTION', 'a collection removal needs a collection id and a book');
    }
    this._emit('collection.remove', { collection_id: collectionId, book: String(book) });
    await this.persist();
  }

  async setPreference(key, value) {
    if (typeof key !== 'string' || !key) {
      throw codedError('INVALID_PREFERENCE', 'a preference needs a key');
    }
    this._emit('preference.set', { key, value: cloneValue(value) });
    await this.persist();
  }

  // ----------------------------------------- bookmarks and reader preferences

  async addBookmark(book, bookmark) {
    if (typeof book !== 'string' || !book) {
      throw codedError('INVALID_BOOKMARK', 'a bookmark needs a book sha string');
    }
    if (!bookmark || typeof bookmark !== 'object') {
      throw codedError('INVALID_BOOKMARK', 'a bookmark needs a bookmark object');
    }
    const id = bookmark.id;
    if (typeof id !== 'string' || !id) {
      throw codedError('INVALID_BOOKMARK', 'a bookmark needs a stable non-empty string id');
    }
    const stored = cloneValue(bookmark);
    this._emit('bookmark.add', { book: String(book), bookmark: stored });
    await this.persist();
    return { id, book: String(book) };
  }

  async renameBookmark(book, bookmarkId, name) {
    if (typeof book !== 'string' || !book) {
      throw codedError('INVALID_BOOKMARK', 'a bookmark rename needs a book sha string');
    }
    if (typeof bookmarkId !== 'string' || !bookmarkId) {
      throw codedError('INVALID_BOOKMARK', 'a bookmark rename needs a bookmark id');
    }
    this._emit('bookmark.rename', {
      book: String(book),
      bookmark_id: bookmarkId,
      name: name == null ? '' : String(name),
    });
    await this.persist();
  }

  async deleteBookmark(book, bookmarkId) {
    if (typeof book !== 'string' || !book) {
      throw codedError('INVALID_BOOKMARK', 'a bookmark delete needs a book sha string');
    }
    if (typeof bookmarkId !== 'string' || !bookmarkId) {
      throw codedError('INVALID_BOOKMARK', 'a bookmark delete needs a bookmark id');
    }
    this._emit('bookmark.delete', { book: String(book), bookmark_id: bookmarkId });
    await this.persist();
  }

  async setBookPreference(book, key, value) {
    if (typeof book !== 'string' || !book) {
      throw codedError('INVALID_PREFERENCE', 'a book preference needs a book sha string');
    }
    if (typeof key !== 'string' || !key) {
      throw codedError('INVALID_PREFERENCE', 'a book preference needs a key');
    }
    this._emit('book-preference.set', {
      book: String(book),
      key,
      value: cloneValue(value),
    });
    await this.persist();
  }

  async setReaderPreference(key, value) {
    if (typeof key !== 'string' || !key) {
      throw codedError('INVALID_PREFERENCE', 'a reader preference needs a key');
    }
    this._emit('reader-preference.set', { key, value: cloneValue(value) });
    await this.persist();
  }

  async addHistorySession(session) {
    if (
      !session ||
      typeof session !== 'object' ||
      typeof session.id !== 'string' ||
      !session.id ||
      typeof session.started_at !== 'string' ||
      !session.started_at
    ) {
      throw codedError('INVALID_SESSION', 'a history session needs a stable id and started_at');
    }
    this._emit('history.session', { session: cloneValue(session) });
    await this.persist();
  }

  async setHistoryGoal(minutesPerDay) {
    const value = minutesPerDay == null ? null : Number(minutesPerDay);
    if (value != null && !Number.isFinite(value)) {
      throw codedError('INVALID_GOAL', 'a history goal must be a finite number of minutes');
    }
    this._emit('history.goal', { value });
    await this.persist();
  }

  async resolveConflict(conflict, value) {
    if (!conflict || typeof conflict !== 'object' || typeof conflict.kind !== 'string' || typeof conflict.field !== 'string') {
      throw codedError('INVALID_CONFLICT', 'resolveConflict needs a conflict record');
    }
    const supersedes = Array.isArray(conflict.candidates)
      ? conflict.candidates.map((c) => c && c.op_id).filter((id) => typeof id === 'string' && id)
      : [];
    if (conflict.kind === 'organisation') {
      this._emit('org.set', {
        book: String(conflict.book),
        field: conflict.field,
        value: cloneValue(value),
        supersedes,
      });
    } else if (conflict.kind === 'preference') {
      this._emit('preference.set', {
        key: String(conflict.field),
        value: cloneValue(value),
        supersedes,
      });
    } else if (conflict.kind === 'history-goal') {
      const goal = value == null ? null : Number(value);
      this._emit('history.goal', { value: goal, supersedes });
    } else if (conflict.kind === 'position') {
      const clean = normalizeLocator(value && value.locator ? value.locator : value);
      this._emit('pos.set', {
        book: String(conflict.book),
        locator: clean,
        supersedes,
      });
    } else if (conflict.kind === 'bookmark') {
      this._emit('bookmark.rename', {
        book: String(conflict.book),
        bookmark_id: String(conflict.field),
        name: value == null ? '' : String(value),
        supersedes,
      });
    } else if (conflict.kind === 'book-preference') {
      this._emit('book-preference.set', {
        book: String(conflict.book),
        key: String(conflict.field),
        value: cloneValue(value),
        supersedes,
      });
    } else if (conflict.kind === 'reader-preference') {
      this._emit('reader-preference.set', {
        key: String(conflict.field),
        value: cloneValue(value),
        supersedes,
      });
    } else {
      throw codedError('INVALID_CONFLICT', `unknown conflict kind ${conflict.kind}`);
    }
    await this.persist();
  }

  // ------------------------------------------------------- new projections

  _scalarHeads(predicate, valueOf) {
    const ops = this.ops.filter(predicate);
    const heads = activeHeads(ops);
    return { ops, heads, winner: heads.length ? heads[heads.length - 1] : null, valueOf };
  }

  _conflictFrom(kind, book, field, heads, valueOf) {
    if (heads.length < 2) return null;
    const candidates = heads.map((op) => ({
      value: cloneValue(valueOf(op)),
      op_id: op.id,
      device: op.device,
      at: atOf(op),
    }));
    const greatest = heads[heads.length - 1];
    return {
      kind,
      book: book == null ? null : String(book),
      field: String(field),
      candidates,
      winner: {
        value: cloneValue(valueOf(greatest)),
        op_id: greatest.id,
        device: greatest.device,
        at: atOf(greatest),
      },
    };
  }

  _membershipFor(book) {
    const adds = this.ops.filter((op) => op.type === 'collection.add' && op.book === book);
    const removes = this.ops.filter((op) => op.type === 'collection.remove' && op.book === book);
    const active = adds.filter(
      (add) => !removes.some((rem) => rem.collection_id === add.collection_id && observes(rem, add))
    );
    const ids = new Set();
    for (const add of active) if (typeof add.collection_id === 'string' && add.collection_id) ids.add(add.collection_id);
    return [...ids].sort();
  }

  organisation() {
    const fieldsByBook = new Map();
    const books = new Set();
    for (const op of this.ops) {
      if (op.type === 'org.set' && typeof op.book === 'string' && op.book && typeof op.field === 'string' && op.field) {
        books.add(op.book);
        if (!fieldsByBook.has(op.book)) fieldsByBook.set(op.book, new Map());
        const byField = fieldsByBook.get(op.book);
        if (!byField.has(op.field)) byField.set(op.field, []);
        byField.get(op.field).push(op);
      }
    }
    const membershipBooks = new Set([
      ...this.ops.filter((op) => op.type === 'collection.add').map((op) => op.book),
      ...this.ops.filter((op) => op.type === 'collection.remove').map((op) => op.book),
    ]);
    for (const b of membershipBooks) if (typeof b === 'string' && b) books.add(b);
    const entries = {};
    for (const book of [...books].sort()) {
      const entry = {
        status: null,
        favourite: false,
        collections: this._membershipFor(book),
        titleOverride: '',
        authorOverride: '',
        seriesOverride: '',
        seriesIndexOverride: null,
        publisherOverride: '',
        descriptionOverride: '',
        coverOverride: null,
        lastReadAt: '',
      };
      const byField = fieldsByBook.get(book);
      if (byField) {
        for (const field of [...byField.keys()].sort()) {
          const heads = activeHeads(byField.get(field));
          if (heads.length) {
            const winner = heads[heads.length - 1];
            entry[field] = cloneValue(winner.value);
          }
        }
      }
      entry.favourite = Boolean(entry.favourite);
      entries[book] = entry;
    }
    const collectionsById = new Map();
    for (const op of this.ops) {
      if (op.type !== 'collection.put' || !op.collection || typeof op.collection.id !== 'string') continue;
      const id = op.collection.id;
      const current = collectionsById.get(id);
      if (!current || compareOps(current, op) < 0) collectionsById.set(id, op);
    }
    const collections = [...collectionsById.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([, op]) => cloneValue(op.collection));
    return { entries, collections };
  }

  preferences() {
    const byKey = new Map();
    for (const op of this.ops) {
      if (op.type !== 'preference.set' || typeof op.key !== 'string' || !op.key) continue;
      if (!byKey.has(op.key)) byKey.set(op.key, []);
      byKey.get(op.key).push(op);
    }
    const out = {};
    for (const key of [...byKey.keys()].sort()) {
      const heads = activeHeads(byKey.get(key));
      if (!heads.length) continue;
      out[key] = cloneValue(heads[heads.length - 1].value);
    }
    return out;
  }

  _bookmarkRenameGroups(book) {
    const byId = new Map();
    for (const op of this.ops) {
      if (op.type !== 'bookmark.rename' || op.book !== book) continue;
      const id = typeof op.bookmark_id === 'string' ? op.bookmark_id : '';
      if (!id) continue;
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(op);
    }
    return byId;
  }

  _bookmarkDeletedIds(book) {
    const deleted = new Set();
    for (const op of this.ops) {
      if (op.type !== 'bookmark.delete' || op.book !== book) continue;
      if (typeof op.bookmark_id === 'string' && op.bookmark_id) deleted.add(op.bookmark_id);
    }
    return deleted;
  }

  bookmarks(book) {
    const b = String(book);
    const addsById = new Map();
    for (const op of this.ops) {
      if (op.type !== 'bookmark.add' || op.book !== b) continue;
      const id = op.bookmark && typeof op.bookmark.id === 'string' ? op.bookmark.id : '';
      if (!id) continue;
      if (!addsById.has(id)) addsById.set(id, []);
      addsById.get(id).push(op);
    }
    const deleted = this._bookmarkDeletedIds(b);
    const renames = this._bookmarkRenameGroups(b);
    const out = [];
    for (const [id, adds] of addsById) {
      if (deleted.has(id)) continue;
      const sortedAdds = adds.slice().sort(compareOps);
      const baseOp = sortedAdds[sortedAdds.length - 1];
      const record = cloneValue(baseOp.bookmark) || {};
      record.id = id;
      const renameOps = renames.get(id) || [];
      if (renameOps.length) {
        const heads = activeHeads(renameOps);
        if (heads.length) record.name = heads[heads.length - 1].name;
      }
      out.push(record);
    }
    out.sort((a, b2) => (a.id < b2.id ? -1 : a.id > b2.id ? 1 : 0));
    return out;
  }

  _bookmarkTombstoneOps() {
    const byKey = new Map();
    for (const op of this.ops) {
      if (op.type !== 'bookmark.delete') continue;
      if (typeof op.book !== 'string' || !op.book) continue;
      if (typeof op.bookmark_id !== 'string' || !op.bookmark_id) continue;
      const key = `${op.book}\u0000${op.bookmark_id}`;
      if (!byKey.has(key)) byKey.set(key, { book: op.book, id: op.bookmark_id, ops: [] });
      byKey.get(key).ops.push(op);
    }
    const list = [];
    for (const [key, group] of byKey) {
      if (this.collectedTombstones.has(key)) continue;
      const ops = group.ops.slice().sort(compareOps);
      const op = ops[0];
      list.push({
        key,
        book: group.book,
        id: group.id,
        op,
        record: {
          book: group.book,
          id: group.id,
          deleted_at:
            op.deleted_at != null
              ? op.deleted_at
              : Number.isFinite(Number(op.at))
                ? Number(op.at)
                : null,
          op_id: op.id,
          device: op.device,
        },
      });
    }
    list.sort((a, b) => {
      if (a.book !== b.book) return a.book < b.book ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return list;
  }

  bookmarkTombstones() {
    return this._bookmarkTombstoneOps().map((t) => ({ ...t.record }));
  }

  async collectTombstones() {
    const tombstones = this._bookmarkTombstoneOps();
    const knownDevices = new Set();
    for (const op of this.ops) {
      if (op && typeof op.device === 'string' && op.device) knownDevices.add(op.device);
    }
    for (const op of this.unknownOps || []) {
      if (op && typeof op.device === 'string' && op.device) knownDevices.add(op.device);
    }
    const allOps = [...this.ops, ...(this.unknownOps || [])];
    const kept = [];
    const removed = [];
    let changed = false;
    for (const tombstone of tombstones) {
      const del = tombstone.op;
      let observed = true;
      for (const device of knownDevices) {
        if (device === del.device) continue;
        const covered = allOps.some((op) => {
          if (!op || op.device !== device) return false;
          if (Array.isArray(op.supersedes) && op.supersedes.includes(del.id)) return true;
          if (!op.ctx || typeof op.ctx !== 'object') return false;
          const seen = Number(op.ctx[del.device]);
          return Number.isFinite(seen) && Number.isFinite(Number(del.seq)) && seen >= Number(del.seq);
        });
        if (!covered) {
          observed = false;
          break;
        }
      }
      if (observed) {
        this.collectedTombstones.add(tombstone.key);
        removed.push({ book: tombstone.book, id: tombstone.id });
        changed = true;
      } else {
        kept.push({ book: tombstone.book, id: tombstone.id });
      }
    }
    if (changed) await this.persist();
    return { kept, removed };
  }

  bookPreferences(book) {
    const b = String(book);
    const byKey = new Map();
    for (const op of this.ops) {
      if (op.type !== 'book-preference.set' || op.book !== b) continue;
      if (typeof op.key !== 'string' || !op.key) continue;
      if (!byKey.has(op.key)) byKey.set(op.key, []);
      byKey.get(op.key).push(op);
    }
    const out = {};
    for (const key of [...byKey.keys()].sort()) {
      const heads = activeHeads(byKey.get(key));
      if (!heads.length) continue;
      out[key] = cloneValue(heads[heads.length - 1].value);
    }
    return out;
  }

  readerPreferences() {
    const byKey = new Map();
    for (const op of this.ops) {
      if (op.type !== 'reader-preference.set' || typeof op.key !== 'string' || !op.key) continue;
      if (!byKey.has(op.key)) byKey.set(op.key, []);
      byKey.get(op.key).push(op);
    }
    const out = {};
    for (const key of [...byKey.keys()].sort()) {
      const heads = activeHeads(byKey.get(key));
      if (!heads.length) continue;
      out[key] = cloneValue(heads[heads.length - 1].value);
    }
    return out;
  }

  history() {
    const sessionsById = new Map();
    for (const op of this.ops) {
      if (op.type !== 'history.session' || !op.session || typeof op.session !== 'object') continue;
      const session = op.session;
      if (typeof session.id !== 'string' || !session.id) continue;
      if (!sessionsById.has(session.id)) sessionsById.set(session.id, []);
      sessionsById.get(session.id).push(op);
    }
    const sessions = [];
    for (const ops of sessionsById.values()) {
      const sorted = ops.slice().sort(compareOps);
      const base = sorted[sorted.length - 1].session;
      const merged = cloneValue(base);
      const starts = sorted.map((op) => op.session.started_at).filter((v) => typeof v === 'string' && v);
      const ends = sorted.map((op) => op.session.ended_at).filter((v) => typeof v === 'string' && v);
      if (starts.length) merged.started_at = starts.slice().sort()[0];
      if (ends.length) merged.ended_at = ends.slice().sort()[ends.length - 1];
      else if (merged.ended_at == null && merged.started_at != null) merged.ended_at = merged.started_at;
      const actives = sorted.map((op) => Number(op.session.active_ms)).filter(Number.isFinite);
      if (actives.length) merged.active_ms = Math.max(...actives);
      sessions.push(merged);
    }
    sessions.sort((a, b) => {
      const sa = String(a.started_at || '');
      const sb = String(b.started_at || '');
      if (sa !== sb) return sa < sb ? -1 : 1;
      return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
    });
    const starts = sessions
      .map((s) => s.started_at)
      .filter((v) => typeof v === 'string' && v)
      .slice()
      .sort();
    const goalOps = this.ops.filter((op) => op.type === 'history.goal');
    const goalHeads = activeHeads(goalOps);
    const goal = goalHeads.length ? cloneValue(goalHeads[goalHeads.length - 1].value) : null;
    return { sessions, goal, started_at: starts.length ? starts[0] : '' };
  }

  conflicts() {
    const out = [];
    // organisation scalar fields
    const orgByBookField = new Map();
    for (const op of this.ops) {
      if (op.type !== 'org.set' || typeof op.book !== 'string' || typeof op.field !== 'string') continue;
      const key = `${op.book}\u0000${op.field}`;
      if (!orgByBookField.has(key)) orgByBookField.set(key, { book: op.book, field: op.field, ops: [] });
      orgByBookField.get(key).ops.push(op);
    }
    for (const { book, field, ops } of orgByBookField.values()) {
      const heads = activeHeads(ops);
      const rec = this._conflictFrom('organisation', book, field, heads, (op) => op.value);
      if (rec) out.push(rec);
    }
    // preference keys
    const prefByKey = new Map();
    for (const op of this.ops) {
      if (op.type !== 'preference.set' || typeof op.key !== 'string') continue;
      if (!prefByKey.has(op.key)) prefByKey.set(op.key, []);
      prefByKey.get(op.key).push(op);
    }
    for (const [key, ops] of prefByKey) {
      const heads = activeHeads(ops);
      const rec = this._conflictFrom('preference', null, key, heads, (op) => op.value);
      if (rec) out.push(rec);
    }
    // history goal
    const goalOps = this.ops.filter((op) => op.type === 'history.goal');
    if (goalOps.length) {
      const heads = activeHeads(goalOps);
      const rec = this._conflictFrom('history-goal', null, 'goal', heads, (op) => op.value);
      if (rec) out.push(rec);
    }
    // concurrent positions
    const positionsByBook = new Map();
    for (const op of this.ops) {
      if (op.type !== 'pos.set' || typeof op.book !== 'string' || !op.locator) continue;
      if (!positionsByBook.has(op.book)) positionsByBook.set(op.book, []);
      positionsByBook.get(op.book).push(op);
    }
    for (const [book, ops] of positionsByBook) {
      const heads = activeHeads(ops);
      const rec = this._conflictFrom('position', book, 'position', heads, (op) => locatorOut(op.locator));
      if (rec) out.push(rec);
    }
    // concurrent bookmark renames (deleted bookmark ids produce no conflict)
    const renamesByBook = new Map();
    const deletedKeys = new Set();
    for (const op of this.ops) {
      if (op.type === 'bookmark.delete' && typeof op.book === 'string' && typeof op.bookmark_id === 'string') {
        deletedKeys.add(`${op.book}\u0000${op.bookmark_id}`);
      }
      if (op.type !== 'bookmark.rename' || typeof op.book !== 'string' || typeof op.bookmark_id !== 'string') continue;
      if (!op.book || !op.bookmark_id) continue;
      if (!renamesByBook.has(op.book)) renamesByBook.set(op.book, new Map());
      const byId = renamesByBook.get(op.book);
      if (!byId.has(op.bookmark_id)) byId.set(op.bookmark_id, []);
      byId.get(op.bookmark_id).push(op);
    }
    for (const [book, byId] of renamesByBook) {
      for (const [id, ops] of byId) {
        if (deletedKeys.has(`${book}\u0000${id}`)) continue;
        const heads = activeHeads(ops);
        const rec = this._conflictFrom('bookmark', book, id, heads, (op) => op.name);
        if (rec) out.push(rec);
      }
    }
    // concurrent per-book preferences
    const bpByBook = new Map();
    for (const op of this.ops) {
      if (op.type !== 'book-preference.set' || typeof op.book !== 'string' || typeof op.key !== 'string') continue;
      if (!op.book || !op.key) continue;
      if (!bpByBook.has(op.book)) bpByBook.set(op.book, new Map());
      const byKey = bpByBook.get(op.book);
      if (!byKey.has(op.key)) byKey.set(op.key, []);
      byKey.get(op.key).push(op);
    }
    for (const [book, byKey] of bpByBook) {
      for (const [key, ops] of byKey) {
        const heads = activeHeads(ops);
        const rec = this._conflictFrom('book-preference', book, key, heads, (op) => op.value);
        if (rec) out.push(rec);
      }
    }
    // concurrent global reader preferences
    const rpByKey = new Map();
    for (const op of this.ops) {
      if (op.type !== 'reader-preference.set' || typeof op.key !== 'string' || !op.key) continue;
      if (!rpByKey.has(op.key)) rpByKey.set(op.key, []);
      rpByKey.get(op.key).push(op);
    }
    for (const [key, ops] of rpByKey) {
      const heads = activeHeads(ops);
      const rec = this._conflictFrom('reader-preference', null, key, heads, (op) => op.value);
      if (rec) out.push(rec);
    }
    const sortKey = (c) => `${c.kind}|${c.book == null ? '' : c.book}|${c.field}`;
    out.sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0));
    return out;
  }

  async addBook({ sha256, title, author } = {}) {
    if (!sha256) throw codedError('INVALID_BOOK', 'a book needs a sha256');
    this._emit('book.add', {
      sha256: String(sha256),
      title: title == null ? '' : String(title),
      author: author == null ? '' : String(author),
    });
    await this.persist();
  }

  async removeBook(sha256) {
    if (!sha256) throw codedError('INVALID_BOOK', 'a book needs a sha256');
    this._emit('book.remove', { sha256: String(sha256) });
    await this.persist();
  }

  // --------------------------------------------------------------- books

  async putBook(bytes) {
    const data = asUint8(bytes);
    const sha256 = sha256Hex(data);
    if (this.booksRemote) {
      // Identical bytes at a content-addressed path are a no-op, so a repeat
      // upload (or a retry after a lost response) creates no second object.
      await this._writeWithRetry(this.booksRemote, bookRemotePath(sha256), data);
    }
    await this.store.put(CACHE_PREFIX + sha256, data);
    return { sha256 };
  }

  async downloadBook(sha256) {
    const id = String(sha256);
    if (!this._catalogueHas(id)) throw codedError('NOT_IN_LIBRARY', `book ${id} is not in the library`);
    const cached = await this.store.get(CACHE_PREFIX + id);
    if (cached) {
      if (sha256Hex(cached) === id) return cached;
      await this.store.delete(CACHE_PREFIX + id);
    }
    if (!this.booksRemote) throw codedError('NOT_FOUND', `book ${id} is not available remotely`);
    const bytes = await this.booksRemote.read(bookRemotePath(id));
    if (!bytes) throw codedError('NOT_FOUND', `book ${id} has no bytes in the book remote`);
    if (sha256Hex(bytes) !== id) {
      // Never trust a byte that does not hash to its name; do not cache it.
      throw codedError('HASH_MISMATCH', `book ${id} bytes do not hash to their name`);
    }
    await this.store.put(CACHE_PREFIX + id, bytes);
    return bytes;
  }

  async hasBook(sha256) {
    const id = String(sha256);
    const cached = await this.store.get(CACHE_PREFIX + id);
    if (!cached) return false;
    if (sha256Hex(cached) !== id) {
      await this.store.delete(CACHE_PREFIX + id);
      return false;
    }
    return true;
  }

  // ------------------------------------------------------- custom covers

  async putCustomCover(bytes, { media_type } = {}) {
    const data = asUint8(bytes);
    const sha256 = sha256Hex(data);
    if (this.booksRemote) {
      await this._writeWithRetry(this.booksRemote, COVERS_PREFIX + sha256, data);
    }
    await this.store.put(COVER_CACHE_PREFIX + sha256, data);
    void media_type;
    return { sha256 };
  }

  async downloadCustomCover(sha256) {
    const id = String(sha256);
    const cached = await this.store.get(COVER_CACHE_PREFIX + id);
    if (cached) {
      if (sha256Hex(cached) === id) return cached;
      await this.store.delete(COVER_CACHE_PREFIX + id);
    }
    if (!this.booksRemote) throw codedError('NOT_FOUND', `custom cover ${id} is not available remotely`);
    let bytes;
    try {
      bytes = await this.booksRemote.read(COVERS_PREFIX + id);
    } catch (error) {
      if (error && error.code === 'HASH_MISMATCH') throw error;
      throw error;
    }
    if (!bytes) throw codedError('NOT_FOUND', `custom cover ${id} has no bytes in the book remote`);
    if (sha256Hex(bytes) !== id) {
      throw codedError('HASH_MISMATCH', `custom cover ${id} bytes do not hash to their name`);
    }
    await this.store.put(COVER_CACHE_PREFIX + id, bytes);
    return bytes;
  }

  async hasCustomCover(sha256) {
    const id = String(sha256);
    const cached = await this.store.get(COVER_CACHE_PREFIX + id);
    if (!cached) return false;
    if (sha256Hex(cached) !== id) {
      await this.store.delete(COVER_CACHE_PREFIX + id);
      return false;
    }
    return true;
  }

  // ------------------------------------------------------------ read model

  _bookForNote(noteId) {
    for (let i = this.ops.length - 1; i >= 0; i--) {
      const op = this.ops[i];
      if (op.noteId === noteId && op.book) return op.book;
    }
    return null;
  }

  _versionNodes(noteId) {
    return this.ops.filter(
      (op) => op.noteId === noteId && (op.type === 'note.add' || op.type === 'note.edit')
    );
  }

  _leaves(nodes) {
    const ids = new Set(nodes.map((node) => node.versionId));
    const parents = new Set();
    for (const node of nodes) {
      if (node.parent && ids.has(node.parent)) parents.add(node.parent);
    }
    return nodes.filter((node) => !parents.has(node.versionId)).sort(compareOps);
  }

  async notes(book) {
    const nodesByNote = new Map();
    const deleted = new Set();
    for (const op of this.ops) {
      if (op.type === 'note.delete') deleted.add(op.noteId);
      if (op.book !== book) continue;
      if (op.type === 'note.add' || op.type === 'note.edit') {
        if (!nodesByNote.has(op.noteId)) nodesByNote.set(op.noteId, []);
        nodesByNote.get(op.noteId).push(op);
      }
    }
    const out = [];
    for (const [noteId, nodes] of nodesByNote) {
      if (deleted.has(noteId)) continue;
      const leaves = this._leaves(nodes);
      out.push({
        noteId,
        book,
        deleted: false,
        conflict: leaves.length > 1,
        versions: leaves.map((leaf) => ({
          versionId: leaf.versionId,
          body: leaf.body,
          device: leaf.device,
        })),
      });
    }
    out.sort((a, b) => (a.noteId < b.noteId ? -1 : a.noteId > b.noteId ? 1 : 0));
    return out;
  }

  async tags(book) {
    const winners = new Map();
    for (const op of this.ops) {
      if (op.book !== book) continue;
      if (op.type !== 'tag.add' && op.type !== 'tag.remove') continue;
      const tag = String(op.tag);
      const current = winners.get(tag);
      if (!current || compareOps(current, op) < 0) winners.set(tag, op);
    }
    const out = [];
    for (const [tag, op] of winners) if (op.type === 'tag.add') out.push(tag);
    out.sort();
    return out;
  }

  _positionOps(book) {
    return this.ops.filter((op) => op.type === 'pos.set' && op.book === book && op.locator);
  }

  async position(book) {
    const heads = activeHeads(this._positionOps(book));
    const best = heads.length ? heads[heads.length - 1] : null;
    return best ? locatorOut(best.locator) : null;
  }

  async furthest(book) {
    let best = null;
    for (const op of this._positionOps(book)) {
      if (!best || compareFurthest(best, op) < 0) best = op;
    }
    return best ? locatorOut(best.locator) : null;
  }

  _catalogue() {
    const winners = new Map();
    for (const op of this.ops) {
      if (op.type !== 'book.add' && op.type !== 'book.remove') continue;
      const sha = String(op.sha256);
      const current = winners.get(sha);
      if (!current || compareOps(current, op) < 0) winners.set(sha, op);
    }
    return winners;
  }

  _catalogueHas(sha256) {
    const winner = this._catalogue().get(sha256);
    return Boolean(winner && winner.type === 'book.add');
  }

  async books() {
    const out = [];
    for (const [sha256, op] of this._catalogue()) {
      if (op.type !== 'book.add') continue;
      out.push({ sha256, title: op.title == null ? '' : op.title, author: op.author == null ? '' : op.author });
    }
    out.sort((a, b) => (a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0));
    return out;
  }
}

export async function openSync(config) {
  if (!config || !config.store) throw codedError('INVALID_CONFIG', 'openSync needs a store adapter');
  if (!config.deviceId) throw codedError('INVALID_CONFIG', 'openSync needs a deviceId');
  const engine = new SyncEngine(config);
  await engine.load();
  return engine;
}

export default openSync;

// The transport adapters the app injects behind `remote.ledger` / `remote.books`.
// They are separate modules so the engine itself never learns HTTP.
export { githubLedger } from './github-ledger.js';
export { hfBooks } from './hf-books.js';
