// Backup/restore analysis helpers: parse, preflight, diff and dry-run planning.
//
// Pure computation over an already-read file document and a snapshot of local
// state.  Nothing here writes to storage; durable.js performs the planned
// writes in order and keeps the undo journal.  One contract serves both full
// backups (`gutter-library-export/2`, accepting legacy `/1`) and reading-data-only
// files (`gutter-reading-export/1`).

import { sha256Hex, readEpubSummary } from '../../packages/epub/epub.js';
import { EXPORT_FORMAT, EXPORT_FORMAT_V2 } from '../../packages/library/library.js';
import { normaliseOrganisation } from './organisation.js';
import { normaliseMetadataDocument, cleanFacts } from './book-metadata.js';
import { normaliseHistoryDocument, mergeHistoryDocuments } from './reading-history.js';

export const READING_EXPORT_FORMAT = 'gutter-reading-export/1';
export const UNDO_FORMAT = 'gutter-undo/1';
export const BACKUP_STATE_FORMAT = 'gutter-backup-state/1';
export const MAX_BACKUP_FILE_BYTES = 250 * 1024 * 1024;
export const MAX_BACKUP_FILE_LABEL = '250 MB';
const SHA_RE = /^[a-f0-9]{64}$/;
const COVER_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_COVER_BYTES = 4 * 1024 * 1024;

export function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < arr.length; i += chunk) {
    binary += String.fromCharCode.apply(null, arr.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(text) {
  if (typeof text !== 'string' || !text) return null;
  try {
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function plural(n, one, many) {
  const c = Number(n) || 0;
  return `${c} ${c === 1 ? one : many}`;
}

function eqJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function normalisePosition(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const loc = raw.locator && typeof raw.locator === 'object' ? raw.locator : null;
  if (!loc || !Number.isInteger(loc.spine_index) || loc.spine_index < 0) return null;
  return {
    locator: {
      spine_index: loc.spine_index,
      chapter_hash: typeof loc.chapter_hash === 'string' ? loc.chapter_hash : '',
      char_start: Number.isFinite(loc.char_start) ? Math.max(0, Math.trunc(loc.char_start)) : 0,
      char_end: Number.isFinite(loc.char_end) ? Math.max(0, Math.trunc(loc.char_end)) : 0,
      quote: typeof loc.quote === 'string' ? loc.quote.slice(0, 400) : '',
      prefix: typeof loc.prefix === 'string' ? loc.prefix.slice(0, 400) : '',
      suffix: typeof loc.suffix === 'string' ? loc.suffix.slice(0, 400) : '',
    },
    percent: Number.isFinite(raw.percent) ? raw.percent : null,
  };
}

function normaliseAnnotation(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  // Keep the annotation shape as-is (owned read-only annotations), bounded in
  // string sizes only.
  const out = JSON.parse(JSON.stringify(raw));
  out.id = id.slice(0, 200);
  return out;
}

function normaliseAnnotations(raw) {
  const out = [];
  const seen = new Set();
  for (const a of Array.isArray(raw) ? raw : []) {
    const clean = normaliseAnnotation(a);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    out.push(clean);
    if (out.length >= 5000) break;
  }
  return out;
}

function normaliseTags(raw) {
  const out = [];
  const seen = new Set();
  for (const t of Array.isArray(raw) ? raw : []) {
    const tag = String(t == null ? '' : t).replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= 200) break;
  }
  return out;
}

function cleanNotes(raw) {
  const out = [];
  const seenId = new Set();
  const seenAnn = new Set();
  let invalid = 0;
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item || typeof item !== 'object') {
      invalid += 1;
      continue;
    }
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const ann = typeof item.annotation_id === 'string' ? item.annotation_id.trim() : '';
    const text = typeof item.text === 'string' ? item.text : '';
    if (!id || !ann || !text.trim() || id.startsWith('conflict:') || seenId.has(id) || seenAnn.has(ann)) {
      invalid += 1;
      continue;
    }
    seenId.add(id);
    seenAnn.add(ann);
    out.push({
      id,
      annotation_id: ann,
      text,
      created: typeof item.created === 'string' ? item.created : '',
      updated: typeof item.updated === 'string' ? item.updated : '',
    });
    if (out.length >= 10000) break;
  }
  return { notes: out, invalid };
}

export function noteRecords(raw) {
  return cleanNotes(raw).notes;
}

/** Parse a chosen file as a Gutter backup or reading-data export. */
export function parseBackupText(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error('That file could not be read as a Gutter backup. It is not valid JSON.');
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('That file could not be read as a Gutter backup.');
  }
  let kind = '';
  let legacy = false;
  let maxVersion = 1;
  if (doc.format === EXPORT_FORMAT_V2) {
    kind = 'full';
    maxVersion = 2;
  } else if (doc.format === EXPORT_FORMAT) {
    kind = 'full';
    maxVersion = 1;
  } else if (doc.format === READING_EXPORT_FORMAT) {
    kind = 'reading';
    maxVersion = 1;
  } else if (!doc.format && Array.isArray(doc.books)) {
    kind = 'full';
    legacy = true;
    maxVersion = 1;
  } else if (doc.format) {
    throw new Error('That file is a different kind of backup, so nothing was changed.');
  } else {
    throw new Error('That file is not a Gutter backup, so nothing was changed.');
  }
  const version = doc.version == null ? 1 : Number(doc.version);
  if (!Number.isInteger(version) || version < 1) {
    throw new Error('That backup has no usable version marker, so nothing was changed.');
  }
  if (version > maxVersion) {
    throw new Error('That backup was made by a newer version of Gutter, so nothing was changed.');
  }
  if (doc.format === EXPORT_FORMAT_V2 && version !== 2) {
    throw new Error('That backup version does not match its format, so nothing was changed.');
  }
  if (kind === 'full' && !Array.isArray(doc.books)) {
    throw new Error('That full backup has no book list, so it could not be used.');
  }
  if (kind === 'reading' && !Array.isArray(doc.readings)) {
    throw new Error('That reading-data backup has no reading list, so it could not be used.');
  }
  return { doc, kind, format: doc.format || EXPORT_FORMAT, version, legacy };
}

/**
 * Validate every part of a parsed backup against the file itself.  No writes.
 */
export async function preflightBackup(parsed, ctx = {}) {
  const { doc, kind } = parsed;
  const localBooks = Array.isArray(ctx.localBooks) ? ctx.localBooks : [];
  const localBySha = new Map(localBooks.filter((b) => b && b.sha256).map((b) => [b.sha256, b]));
  const localCoverShas = ctx.localCoverShas instanceof Set ? ctx.localCoverShas : new Set();

  const analysis = {
    kind,
    format: parsed.format,
    legacy: Boolean(parsed.legacy),
    exported_at: typeof doc.exported_at === 'string' ? doc.exported_at : '',
    manifest: doc.manifest && typeof doc.manifest === 'object' ? doc.manifest : null,
    books: [],
    readings: [],
    rejected: [],
    skippedMissing: [],
    customCovers: new Map(),
    coverRejected: [],
    organisation: { doc: null, invalid: 0, present: Boolean(doc.organisation) },
    metadata: { doc: null, invalid: false, present: Boolean(doc.metadata) },
    history: { doc: null, invalid: false, present: Boolean(doc.history) },
    notes: { notes: [], invalid: 0, present: Boolean(doc.notes) },
    preferences: { doc: null, present: Boolean(doc.preferences && typeof doc.preferences === 'object' && !Array.isArray(doc.preferences)) },
    ui: { doc: null, present: Boolean(doc.ui && typeof doc.ui === 'object' && !Array.isArray(doc.ui)) },
    annotations: { docs: {}, present: Boolean(doc.annotations && typeof doc.annotations === 'object' && !Array.isArray(doc.annotations)) },
    digest: { booksVerified: 0, booksTotal: 0, coversVerified: 0 },
    missingCoverRefs: 0,
  };

  const titleFor = (entry, fallback) => {
    const t = entry && typeof entry.title === 'string' ? entry.title.trim() : '';
    if (t && !/[\\/]/.test(t) && !/^[a-f0-9]{64}$/i.test(t)) return t.slice(0, 200);
    return fallback;
  };

  if (kind === 'full') {
    const list = Array.isArray(doc.books) ? doc.books : [];
    analysis.digest.booksTotal = list.length;
    for (const entry of list) {
      if (!entry || typeof entry !== 'object' || typeof entry.sha256 !== 'string' || !SHA_RE.test(entry.sha256)) {
        analysis.rejected.push({ title: titleFor(entry, 'A damaged book entry'), reason: 'The book entry was damaged.' });
        continue;
      }
      const bytes = base64ToBytes(entry.bytes_base64 || entry.bytes);
      if (!bytes || !bytes.byteLength) {
        analysis.rejected.push({ title: titleFor(entry, 'A damaged book entry'), reason: 'The book carried no file bytes.' });
        continue;
      }
      const digest = await sha256Hex(bytes);
      if (digest !== entry.sha256) {
        analysis.rejected.push({
          title: titleFor(entry, 'A damaged book entry'),
          reason: 'The book’s bytes did not match its fingerprint.',
        });
        continue;
      }
      let summary;
      try {
        summary = await readEpubSummary(bytes);
      } catch {
        analysis.rejected.push({
          title: titleFor(entry, 'A damaged book entry'),
          reason: 'The book file could not be read as a DRM-free EPUB.',
        });
        continue;
      }
      let coverBytes = null;
      if (entry.cover_bytes_base64) {
        const cb = base64ToBytes(entry.cover_bytes_base64);
        if (cb && entry.cover && entry.cover.sha256 && (await sha256Hex(cb)) === entry.cover.sha256) {
          coverBytes = cb;
          analysis.digest.coversVerified += 1;
        }
      }
      const title = summary.title || titleFor(entry, 'Untitled');
      const author = summary.author || '';
      analysis.books.push({
        sha256: entry.sha256,
        title,
        author,
        position: normalisePosition(entry.position),
        annotations: normaliseAnnotations(entry.annotations),
        tags: normaliseTags(entry.tags),
        imported_at: typeof entry.imported_at === 'string' ? entry.imported_at : '',
        bytes,
        entry,
        coverBytes,
      });
      analysis.digest.booksVerified += 1;
    }
    if (analysis.books.length) {
      analysis.readings = analysis.books.map((b) => ({
        sha256: b.sha256,
        title: b.title,
        author: b.author,
        position: b.position,
        annotations: b.annotations,
        tags: b.tags,
        exists: localBySha.has(b.sha256),
      }));
    }
  } else {
    const list = Array.isArray(doc.readings) ? doc.readings : [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object' || typeof entry.sha256 !== 'string' || !SHA_RE.test(entry.sha256)) {
        analysis.rejected.push({ title: titleFor(entry, 'A damaged reading entry'), reason: 'The reading entry was damaged.' });
        continue;
      }
      const local = localBySha.get(entry.sha256);
      if (!local) {
        const snapshot = titleFor(entry, '');
        analysis.skippedMissing.push({
          sha256: entry.sha256,
          title: snapshot || 'A book not on this shelf',
          reason: 'This book is not on this shelf, so its reading data was skipped.',
        });
        continue;
      }
      const title = local.title || titleFor(entry, 'Untitled');
      analysis.readings.push({
        sha256: entry.sha256,
        title,
        author: local.author || '',
        position: normalisePosition(entry.position),
        annotations: normaliseAnnotations(entry.annotations),
        tags: normaliseTags(entry.tags),
        imported_at: typeof entry.imported_at === 'string' ? entry.imported_at : '',
        exists: true,
      });
    }
  }

  // --- custom covers
  const rawCovers = doc.customCovers && typeof doc.customCovers === 'object' ? doc.customCovers.covers || doc.customCovers : null;
  if (rawCovers && typeof rawCovers === 'object' && !Array.isArray(rawCovers)) {
    for (const [sha, item] of Object.entries(rawCovers)) {
      if (!SHA_RE.test(sha)) continue;
      const raw = item && typeof item === 'object' ? item : {};
      const bytes = base64ToBytes(raw.bytes_base64 || raw.bytes);
      const media = COVER_TYPES.includes(raw.media_type) ? raw.media_type : '';
      if (!bytes || !bytes.byteLength || !media) {
        analysis.coverRejected.push({ sha, reason: 'A custom cover in the backup was missing or not a supported image.' });
        continue;
      }
      if (bytes.byteLength > MAX_COVER_BYTES) {
        analysis.coverRejected.push({ sha, reason: 'A custom cover in the backup was larger than the 4 MB limit.' });
        continue;
      }
      const digest = await sha256Hex(bytes);
      if (digest !== sha || (raw.sha256 && raw.sha256 !== digest)) {
        analysis.coverRejected.push({ sha, reason: 'A custom cover in the backup did not match its fingerprint.' });
        continue;
      }
      analysis.customCovers.set(sha, { sha256: sha, bytes, media_type: media, size: bytes.byteLength });
    }
  }

  // --- organisation
  if (doc.organisation && typeof doc.organisation === 'object') {
    const raw = doc.organisation;
    if (!raw.format || raw.format === 'gutter-organisation/1') {
      const result = normaliseOrganisation(raw);
      analysis.organisation.doc = result.doc;
      analysis.organisation.invalid = result.invalid || 0;
      analysis.organisation.invalidKeys = result.invalidKeys || [];
    } else {
      analysis.organisation.invalid = 1;
      analysis.organisation.doc = null;
    }
  }

  // --- metadata cache
  if (doc.metadata && typeof doc.metadata === 'object') {
    const clean = normaliseMetadataDocument(doc.metadata);
    analysis.metadata.doc = clean;
    analysis.metadata.invalid = Boolean(
      (doc.metadata.format && doc.metadata.format !== 'gutter-metadata/1') ||
        (doc.metadata.records && typeof doc.metadata.records !== 'object')
    );
  }

  // --- reading history
  if (doc.history && typeof doc.history === 'object') {
    const suspicious =
      (doc.history.format && doc.history.format !== 'gutter-reading-history/1') ||
      !Array.isArray(doc.history.sessions);
    // Keep readable sessions from a mislabelled-but-readable history document.
    const clean = normaliseHistoryDocument(
      suspicious && Array.isArray(doc.history.sessions)
        ? { ...doc.history, format: 'gutter-reading-history/1' }
        : doc.history
    );
    analysis.history.doc = clean;
    analysis.history.invalid = Boolean(suspicious);
  }

  // --- notes
  if (doc.notes != null) {
    const cleaned = cleanNotes(doc.notes);
    analysis.notes.notes = cleaned.notes;
    analysis.notes.invalid = cleaned.invalid;
  }

  // --- preferences and UI state (keep every field, including additive/unknown)
  if (analysis.preferences.present) {
    analysis.preferences.doc = JSON.parse(JSON.stringify(doc.preferences));
  }
  if (analysis.ui.present) {
    analysis.ui.doc = JSON.parse(JSON.stringify(doc.ui));
  }
  if (analysis.annotations.present) {
    for (const [key, value] of Object.entries(doc.annotations)) {
      if (typeof key === 'string' && value && typeof value === 'object' && !Array.isArray(value)) {
        analysis.annotations.docs[key] = JSON.parse(JSON.stringify(value));
      }
    }
  }

  // Count custom cover references that are neither in the backup nor already
  // on this device.
  const availableCovers = new Set([...analysis.customCovers.keys(), ...localCoverShas]);
  for (const [sha] of Object.entries((analysis.organisation.doc && analysis.organisation.doc.entries) || {})) {
    const cov = analysis.organisation.doc.entries[sha] && analysis.organisation.doc.entries[sha].coverOverride;
    if (cov && cov.sha256 && !availableCovers.has(cov.sha256)) {
      analysis.missingCoverRefs += 1;
    }
  }

  // What this specific file actually carries, derived from its own data and
  // keys so the preview sentence never claims sections an older export lacks.
  const rawRows =
    kind === 'full'
      ? (Array.isArray(doc.books) ? doc.books : [])
      : (Array.isArray(doc.readings) ? doc.readings : []);
  const validRows = rawRows.filter((row) => row && typeof row === 'object');
  const hasPosition = validRows.some((row) => row.position && typeof row.position === 'object');
  const hasMarks = validRows.some((row) => Array.isArray(row.annotations) && row.annotations.length > 0);
  const hasTags = validRows.some((row) => Array.isArray(row.tags) && row.tags.length > 0);
  const orgDoc = analysis.organisation.doc;
  const orgEntries = orgDoc && orgDoc.entries && typeof orgDoc.entries === 'object' ? Object.values(orgDoc.entries) : [];
  const orgCollections = orgDoc && Array.isArray(orgDoc.collections) ? orgDoc.collections : [];
  const editKeys = ['titleOverride', 'authorOverride', 'seriesOverride', 'publisherOverride', 'descriptionOverride'];
  const hasBookEdits = orgEntries.some(
    (e) =>
      e &&
      (editKeys.some((key) => typeof e[key] === 'string' && e[key].trim()) ||
        (e.seriesIndexOverride != null && e.seriesIndexOverride !== ''))
  );
  const metaRecords = analysis.metadata.doc && analysis.metadata.doc.records ? Object.keys(analysis.metadata.doc.records).length : 0;
  const histDoc = analysis.history.doc;
  const hasHistory = Boolean(
    histDoc &&
      ((Array.isArray(histDoc.sessions) && histDoc.sessions.length > 0) ||
        (typeof histDoc.started_at === 'string' && histDoc.started_at) ||
        (histDoc.goal && Number(histDoc.goal.minutesPerDay) >= 1))
  );
  analysis.carries = {
    books: kind === 'full' && analysis.books.length > 0,
    positions: hasPosition,
    marks: hasMarks,
    notes: analysis.notes.notes.length > 0,
    tags: hasTags,
    organisation: Boolean(orgDoc && (orgEntries.length > 0 || orgCollections.length > 0)),
    bookEdits: hasBookEdits,
    cachedDetails: metaRecords > 0,
    customCovers: analysis.customCovers.size > 0,
    history: hasHistory,
    preferences: Boolean(analysis.preferences.doc && Object.keys(analysis.preferences.doc).length > 0),
    ui: Boolean(analysis.ui.doc && Object.keys(analysis.ui.doc).length > 0),
    annotations: Object.keys(analysis.annotations.docs).length > 0,
  };

  // All book entries invalid (and no valid reading data) is a reject-nothing-
  // changed state, not a preview.
  if (kind === 'full' && analysis.rejected.length > 0 && analysis.books.length === 0) {
    const err = new Error('No book in that backup could be verified, so nothing was changed.');
    err.preflight = analysis;
    throw err;
  }
  if (kind === 'reading' && analysis.readings.length === 0 && analysis.skippedMissing.length === 0 && analysis.rejected.length > 0) {
    const err = new Error('No reading data in that backup could be used, so nothing was changed.');
    err.preflight = analysis;
    throw err;
  }
  return analysis;
}

/**
 * What an exported backup document actually carries, derived from its own
 * data so the Back up receipt never claims a corrupt or omitted section.
 */
export function documentCarries(doc, kind = 'full') {
  const d = doc && typeof doc === 'object' ? doc : {};
  const isFull = kind === 'full';
  const rawRows = isFull ? (Array.isArray(d.books) ? d.books : []) : Array.isArray(d.readings) ? d.readings : [];
  const validRows = rawRows.filter((row) => row && typeof row === 'object');
  const hasPosition = validRows.some((row) => row.position && typeof row.position === 'object');
  const hasMarks = validRows.some((row) => Array.isArray(row.annotations) && row.annotations.length > 0);
  const hasTags = validRows.some((row) => Array.isArray(row.tags) && row.tags.length > 0);
  const orgDoc = d.organisation && typeof d.organisation === 'object' ? d.organisation : null;
  const orgEntries = orgDoc && orgDoc.entries && typeof orgDoc.entries === 'object' ? Object.values(orgDoc.entries) : [];
  const orgCollections = orgDoc && Array.isArray(orgDoc.collections) ? orgDoc.collections : [];
  const editKeys = ['titleOverride', 'authorOverride', 'seriesOverride', 'publisherOverride', 'descriptionOverride'];
  const hasBookEdits = orgEntries.some(
    (e) =>
      e &&
      (editKeys.some((key) => typeof e[key] === 'string' && e[key].trim()) ||
        (e.seriesIndexOverride != null && e.seriesIndexOverride !== ''))
  );
  const metaRecords =
    d.metadata && d.metadata.records && typeof d.metadata.records === 'object'
      ? Object.keys(d.metadata.records).length
      : 0;
  const histDoc = d.history && typeof d.history === 'object' ? d.history : null;
  const hasHistory = Boolean(
    histDoc &&
      ((Array.isArray(histDoc.sessions) && histDoc.sessions.length > 0) ||
        (typeof histDoc.started_at === 'string' && histDoc.started_at) ||
        (histDoc.goal && Number(histDoc.goal.minutesPerDay) >= 1))
  );
  const coverCount =
    d.customCovers && d.customCovers.covers && typeof d.customCovers.covers === 'object'
      ? Object.keys(d.customCovers.covers).length
      : 0;
  return {
    books: isFull && validRows.length > 0,
    positions: hasPosition,
    marks: hasMarks,
    notes: Array.isArray(d.notes) && d.notes.length > 0,
    tags: hasTags,
    organisation: Boolean(orgDoc && (orgEntries.length > 0 || orgCollections.length > 0)),
    bookEdits: hasBookEdits,
    cachedDetails: metaRecords > 0,
    customCovers: coverCount > 0,
    history: hasHistory,
    preferences: Boolean(d.preferences && typeof d.preferences === 'object' && Object.keys(d.preferences).length > 0),
    ui: Boolean(d.ui && typeof d.ui === 'object' && Object.keys(d.ui).length > 0),
    annotations: Boolean(d.annotations && typeof d.annotations === 'object' && Object.keys(d.annotations).length > 0),
  };
}

function blankOrganisationEntry() {
  return {
    status: null,
    favourite: false,
    collections: [],
    titleOverride: '',
    authorOverride: '',
    seriesOverride: '',
    seriesIndexOverride: null,
    publisherOverride: '',
    descriptionOverride: '',
    coverOverride: null,
    lastReadAt: '',
  };
}

/** Merge cached book-detail facts: fill missing local facts, keep local non-empty facts. */
function mergedMetadataFacts(localFacts, incomingFacts) {
  const local = localFacts && typeof localFacts === 'object' ? JSON.parse(JSON.stringify(localFacts)) : {};
  const inc = incomingFacts && typeof incomingFacts === 'object' ? incomingFacts : {};
  const out = JSON.parse(JSON.stringify(local));
  for (const key of ['title', 'author', 'language', 'publisher', 'dateRaw', 'dateDisplay', 'description', 'opfVersion', 'extracted_from']) {
    if ((!out[key] || String(out[key]).trim() === '') && typeof inc[key] === 'string' && inc[key].trim() !== '') {
      out[key] = inc[key];
    }
  }
  for (const key of ['authors', 'creators', 'subjects', 'identifiers']) {
    if ((!Array.isArray(out[key]) || out[key].length === 0) && Array.isArray(inc[key]) && inc[key].length > 0) {
      out[key] = JSON.parse(JSON.stringify(inc[key]));
    }
  }
  if (!out.series && inc.series) out.series = JSON.parse(JSON.stringify(inc.series));
  return cleanFacts(out);
}

export const DEFAULT_CHOICES = {
  position: 'keep-local',
  marks: 'merge',
  notes: 'merge',
  tags: 'merge',
  organisation: 'merge',
  metadata: 'merge',
  covers: 'merge',
  history: 'merge',
};

function mergedMarks(localMarks, incomingMarks, mode) {
  if (mode === 'use-backup') return incomingMarks.map((a) => JSON.parse(JSON.stringify(a)));
  const out = localMarks.map((a) => JSON.parse(JSON.stringify(a)));
  const seen = new Set(out.map((a) => a.id));
  let added = 0;
  let conflicts = 0;
  for (const a of incomingMarks) {
    if (seen.has(a.id)) {
      const local = out.find((x) => x.id === a.id);
      if (local && !eqJson(local, a)) conflicts += 1;
      continue;
    }
    out.push(JSON.parse(JSON.stringify(a)));
    seen.add(a.id);
    added += 1;
  }
  return out;
}

/** Compare the backup with local state and compute a dry-run plan. */
export function planBackup(analysis, ctx = {}, choicesInput = {}) {
  const choices = { ...DEFAULT_CHOICES, ...(choicesInput || {}) };
  const localBooks = Array.isArray(ctx.localBooks) ? ctx.localBooks : [];
  const localBySha = new Map(localBooks.filter((b) => b && b.sha256).map((b) => [b.sha256, b]));
  const localOrg = ctx.org || normaliseOrganisation({}).doc;
  const localMeta = ctx.metadata || normaliseMetadataDocument({});
  const localHistory = ctx.history || normaliseHistoryDocument({});
  const localNotes = Array.isArray(ctx.notes) ? ctx.notes : [];
  const localCoverShas = ctx.localCoverShas instanceof Set ? ctx.localCoverShas : new Set();

  const diff = {
    newBookTitles: [],
    existingBookTitles: [],
    positionAdded: 0,
    positionDiffer: 0,
    positionDiffTitles: [],
    marksNew: 0,
    marksConflict: 0,
    marksDiffTitles: [],
    notesNew: 0,
    notesConflict: 0,
    notesDiffTitles: [],
    tagsNew: 0,
    tagsDiffTitles: [],
    orgDiffTitles: [],
    statusDiff: 0,
    favouriteDiff: 0,
    collectionsDiff: 0,
    metadataDiffTitles: [],
    metadataFieldDiff: 0,
    coverDiffTitles: [],
    metadataRecordsNew: 0,
    metadataRecordsChanged: 0,
    coversNew: 0,
    historyNew: 0,
    historyOverlap: 0,
    historyExtendedEarlier: false,
    historyIncoming: analysis.history.doc ? analysis.history.doc.sessions.length : 0,
    totalIncomingNotes: analysis.notes.notes.length,
    damaged: analysis.rejected.length,
    skippedMissing: analysis.skippedMissing.length,
    preferencesDiff: 0,
    uiDiff: 0,
    annotationsDiff: 0,
  };

  const incomingBySha = new Map();
  for (const b of analysis.books) incomingBySha.set(b.sha256, b);
  for (const r of analysis.readings) if (!incomingBySha.has(r.sha256)) incomingBySha.set(r.sha256, r);

  // --- rows
  const preparedDoc = { format: EXPORT_FORMAT, version: 1, exported_at: analysis.exported_at, books: [] };
  const rowUpdates = [];
  const existingTitles = [];
  let addedMarks = 0;
  let addedTags = 0;
  let rowsChanged = 0;

  for (const incoming of incomingBySha.values()) {
    const local = localBySha.get(incoming.sha256);
    if (!local) {
      if (analysis.kind === 'full') {
        diff.newBookTitles.push(incoming.title);
        const entry = { ...incoming.entry };
        entry.position = incoming.position;
        entry.annotations = incoming.annotations;
        entry.tags = incoming.tags;
        if (!entry.bytes_base64 && incoming.bytes) entry.bytes_base64 = bytesToBase64(incoming.bytes);
        preparedDoc.books.push(entry);
      }
      continue;
    }
    existingTitles.push(local.title || incoming.title || 'Untitled');
    diff.existingBookTitles.push(local.title || incoming.title || 'Untitled');
    const localMarks = normaliseAnnotations(local.annotations);
    const localTags = normaliseTags(local.tags);
    const localPos = normalisePosition(local.position);
    const tTitle = local.title || incoming.title || 'Untitled';

    // position
    let targetPos = localPos;
    if (incoming.position && !localPos) {
      targetPos = incoming.position;
      diff.positionAdded += 1;
    } else if (incoming.position && localPos) {
      if (!eqJson(incoming.position, localPos)) {
        diff.positionDiffer += 1;
        diff.positionDiffTitles.push(tTitle);
        if (choices.position === 'use-backup') targetPos = incoming.position;
      }
    }
    // marks
    const marks = mergedMarks(localMarks, incoming.annotations, choices.marks);
    if (!eqJson(marks, localMarks)) {
      const beforeIds = new Set(localMarks.map((a) => a.id));
      const newCount = marks.filter((a) => !beforeIds.has(a.id)).length;
      addedMarks += newCount;
      diff.marksDiffTitles.push(tTitle);
    }
    const rawMarksNew = incoming.annotations.filter((a) => !localMarks.some((l) => l.id === a.id)).length;
    const rawMarksConflict = incoming.annotations.filter((a) => {
      const l = localMarks.find((x) => x.id === a.id);
      return l && !eqJson(l, a);
    }).length;
    diff.marksNew += rawMarksNew;
    diff.marksConflict += rawMarksConflict;
    // tags
    let tags = localTags;
    if (choices.tags === 'merge') {
      const set = new Set(localTags.map((t) => t.toLowerCase()));
      tags = localTags.slice();
      for (const t of incoming.tags) {
        const key = t.toLowerCase();
        if (set.has(key)) continue;
        set.add(key);
        tags.push(t);
        addedTags += 1;
      }
    }
    if (!eqJson(tags, localTags)) diff.tagsDiffTitles.push(tTitle);
    const rawTagsNew = incoming.tags.filter((t) => !localTags.some((l) => l.toLowerCase() === t.toLowerCase())).length;
    diff.tagsNew += rawTagsNew;

    const rowChanged = !eqJson(targetPos, localPos) || !eqJson(marks, localMarks) || !eqJson(tags, localTags);
    if (rowChanged) {
      rowsChanged += 1;
      if (analysis.kind === 'full') {
        const entry = { ...incoming.entry };
        entry.sha256 = incoming.sha256;
        entry.position = targetPos;
        entry.annotations = marks;
        entry.tags = tags;
        entry.imported_at = local.imported_at || incoming.imported_at || '';
        if (!entry.bytes_base64 && incoming.bytes) entry.bytes_base64 = bytesToBase64(incoming.bytes);
        preparedDoc.books.push(entry);
      } else {
        rowUpdates.push({ sha: incoming.sha256, row: local, position: targetPos, annotations: marks, tags });
      }
    }
  }

  // --- notes
  const localNoteIds = new Set(localNotes.map((n) => n.id));
  const localAnnIds = new Set(localNotes.map((n) => n.annotation_id));
  const relatedAnnotationIds = new Set();
  for (const b of incomingBySha.values()) for (const a of b.annotations || []) relatedAnnotationIds.add(a.id);
  for (const b of localBooks) for (const a of normaliseAnnotations(b && b.annotations)) relatedAnnotationIds.add(a.id);
  const acceptedNotes = [];
  for (const note of analysis.notes.notes) {
    if (relatedAnnotationIds.size && !relatedAnnotationIds.has(note.annotation_id)) continue;
    if (localNoteIds.has(note.id) || localAnnIds.has(note.annotation_id)) {
      const existing = localNotes.find((n) => n.id === note.id || n.annotation_id === note.annotation_id);
      if (existing && existing.text !== note.text) {
        diff.notesConflict += 1;
        if (!diff.notesDiffTitles.includes(note.annotation_id)) diff.notesDiffTitles.push(note.annotation_id);
      }
      continue;
    }
    diff.notesNew += 1;
    if (choices.notes === 'merge') {
      acceptedNotes.push(note);
      localNoteIds.add(note.id);
      localAnnIds.add(note.annotation_id);
    }
  }

  // --- organisation / metadata / covers (pure planning)
  const acceptedShas = new Set();
  for (const b of localBooks) if (b && b.sha256) acceptedShas.add(b.sha256);
  for (const b of preparedDoc.books) acceptedShas.add(b.sha256);
  for (const r of analysis.readings) if (localBySha.has(r.sha256)) acceptedShas.add(r.sha256);

  const nextOrg = JSON.parse(JSON.stringify(localOrg));
  nextOrg.collections = Array.isArray(nextOrg.collections) ? nextOrg.collections : [];
  nextOrg.entries = nextOrg.entries && typeof nextOrg.entries === 'object' ? nextOrg.entries : {};
  const incomingOrg = analysis.organisation.doc;
  let orgChanged = false;
  let orgEntriesChanged = 0;
  let orgCollectionsAdded = 0;
  let orgPreferencesChanged = 0;
  const availableCovers = new Set([...analysis.customCovers.keys(), ...localCoverShas]);
  const coversToWrite = new Map();
  let coverRefsUsed = new Set();

  if (incomingOrg) {
    if (nextOrg.preferences && incomingOrg.preferences) {
      if (nextOrg.preferences.view === 'grid' && nextOrg.preferences.sort === 'added') {
        if (
          incomingOrg.preferences.view !== nextOrg.preferences.view ||
          incomingOrg.preferences.sort !== nextOrg.preferences.sort
        ) {
          nextOrg.preferences = { ...incomingOrg.preferences };
          orgChanged = true;
          orgPreferencesChanged = 1;
        }
      }
    }
    const byName = new Map(nextOrg.collections.map((c) => [c.name.toLowerCase(), c]));
    const byId = new Map(nextOrg.collections.map((c) => [c.id, c]));
    const idMap = new Map();
    for (const col of incomingOrg.collections) {
      let match = byId.get(col.id) || byName.get(col.name.toLowerCase());
      if (!match) {
        match = { id: col.id, name: col.name, created_at: col.created_at || '' };
        nextOrg.collections.push(match);
        byId.set(match.id, match);
        byName.set(match.name.toLowerCase(), match);
        orgChanged = true;
        orgCollectionsAdded += 1;
        diff.collectionsDiff += 1;
      }
      idMap.set(col.id, match.id);
    }
    for (const [sha, rawEntry] of Object.entries(incomingOrg.entries || {})) {
      if (!acceptedShas.has(sha)) continue;
      const entry = JSON.parse(JSON.stringify(rawEntry));
      entry.collections = (entry.collections || [])
        .map((id) => idMap.get(id) || (byId.has(id) ? id : null))
        .filter(Boolean);
      if (entry.coverOverride && entry.coverOverride.sha256 && !availableCovers.has(entry.coverOverride.sha256)) {
        entry.coverOverride = null;
      }
      const isExistingLocalBook = localBySha.has(sha);
      if (!isExistingLocalBook) {
        // A brand-new book introduced by a full backup carries its as-exported entry.
        nextOrg.entries[sha] = entry;
        orgChanged = true;
        orgEntriesChanged += 1;
        if (entry.coverOverride) {
          const asset = analysis.customCovers.get(entry.coverOverride.sha256);
          if (asset && !localCoverShas.has(asset.sha256)) coversToWrite.set(asset.sha256, asset);
        }
        continue;
      }
      let local = nextOrg.entries[sha];
      let isBlankLocalEntry = false;
      if (!local) {
        // Existing book on this shelf with no saved organisation entry: treat it
        // as a blank/default entry so preview and apply compute identical diffs.
        local = blankOrganisationEntry();
        isBlankLocalEntry = true;
      }
      const localTitle = localTitleFor(localBySha.get(sha)) || 'Untitled';
      let changed = false;
      let orgChangedThis = false;
      // Raw per-category differences (independent of the chosen action).
      const rawStatusDiff = (local.status || null) !== (entry.status || null);
      const rawFavDiff = Boolean(local.favourite) !== Boolean(entry.favourite);
      const localColSet = new Set(local.collections || []);
      const incColSet = new Set(entry.collections || []);
      const rawColDiff = localColSet.size !== incColSet.size || [...incColSet].some((id) => !localColSet.has(id));
      if (rawStatusDiff) diff.statusDiff += 1;
      if (rawFavDiff) diff.favouriteDiff += 1;
      if (rawColDiff) diff.collectionsDiff += 1;
      const noteOrgChange = () => {
        orgChangedThis = true;
        if (!diff.orgDiffTitles.includes(localTitle)) diff.orgDiffTitles.push(localTitle);
      };
      // organisation: status / favourite / collections
      const orgMode = choices.organisation === 'use-backup' ? 'use-backup' : 'merge';
      if (orgMode === 'use-backup') {
        if (rawStatusDiff) {
          local.status = entry.status || null;
          changed = true;
          noteOrgChange();
        }
        if (rawFavDiff) {
          local.favourite = Boolean(entry.favourite);
          changed = true;
          noteOrgChange();
        }
        if (rawColDiff) {
          local.collections = entry.collections || [];
          changed = true;
          noteOrgChange();
        }
      } else {
        if (!local.status && entry.status) {
          local.status = entry.status;
          changed = true;
          noteOrgChange();
        }
        // Merge favourite OR-style so a backup favourite is never silently
        // dropped when this device has not marked the book favourite; local
        // true is kept when the backup has false.
        if (!local.favourite && entry.favourite) {
          local.favourite = true;
          changed = true;
          noteOrgChange();
        }
        const set = new Set(local.collections || []);
        let addedCol = false;
        for (const id of entry.collections || []) {
          if (!set.has(id)) {
            set.add(id);
            addedCol = true;
          }
        }
        if (addedCol) {
          local.collections = [...set];
          changed = true;
          noteOrgChange();
        }
      }
      // metadata overrides: raw differences first, then the chosen action.
      const metaMode = choices.metadata === 'use-backup' ? 'use-backup' : 'merge';
      const ovKeys = ['titleOverride', 'authorOverride', 'seriesOverride', 'publisherOverride', 'descriptionOverride'];
      let metaChanged = false;
      let metaRawDiff = 0;
      for (const key of ovKeys) {
        const inc = entry[key] || '';
        const loc = local[key] || '';
        if (inc !== loc) {
          metaRawDiff += 1;
          if (metaMode === 'use-backup') {
            local[key] = inc;
            metaChanged = true;
          } else if (!loc && inc) {
            local[key] = inc;
            metaChanged = true;
          }
        }
      }
      if (!eqJson(local.seriesIndexOverride ?? null, entry.seriesIndexOverride ?? null)) {
        metaRawDiff += 1;
        if (metaMode === 'use-backup') {
          local.seriesIndexOverride = entry.seriesIndexOverride ?? null;
          metaChanged = true;
        } else if (local.seriesIndexOverride == null && entry.seriesIndexOverride != null) {
          local.seriesIndexOverride = entry.seriesIndexOverride;
          metaChanged = true;
        }
      }
      if (metaRawDiff) {
        diff.metadataFieldDiff += metaRawDiff;
        if (!diff.metadataDiffTitles.includes(localTitle)) diff.metadataDiffTitles.push(localTitle);
      }
      if (metaChanged) changed = true;
      // cover override
      const coverMode = choices.covers === 'use-backup' ? 'use-backup' : 'merge';
      const incCov = entry.coverOverride || null;
      const locCov = local.coverOverride || null;
      if (incCov && !eqJson(locCov, incCov)) {
        if (!diff.coverDiffTitles.includes(localTitle)) diff.coverDiffTitles.push(localTitle);
      }
      if (incCov) {
        if (coverMode === 'use-backup') {
          if (!eqJson(locCov, incCov)) {
            local.coverOverride = incCov;
            changed = true;
          }
        } else if (!locCov) {
          local.coverOverride = incCov;
          changed = true;
        }
      }
      if (local.coverOverride && local.coverOverride.sha256) {
        coverRefsUsed.add(local.coverOverride.sha256);
        const asset = analysis.customCovers.get(local.coverOverride.sha256);
        if (asset && !localCoverShas.has(asset.sha256)) coversToWrite.set(asset.sha256, asset);
      }
      if (changed) {
        orgChanged = true;
        orgEntriesChanged += 1;
        if (isBlankLocalEntry) nextOrg.entries[sha] = local;
      }
    }
  }
  // Any local existing cover override references its cover asset already.
  for (const entry of Object.values(nextOrg.entries || {})) {
    if (entry && entry.coverOverride && entry.coverOverride.sha256) {
      coverRefsUsed.add(entry.coverOverride.sha256);
      const asset = analysis.customCovers.get(entry.coverOverride.sha256);
      if (asset && !localCoverShas.has(asset.sha256)) coversToWrite.set(asset.sha256, asset);
    }
  }
  for (const cov of analysis.customCovers.values()) {
    if (!localCoverShas.has(cov.sha256)) diff.coversNew += 1;
  }

  // --- metadata fact cache
  const nextMeta = JSON.parse(JSON.stringify(localMeta));
  nextMeta.records = nextMeta.records && typeof nextMeta.records === 'object' ? nextMeta.records : {};
  let metaChanged = false;
  let metadataRecordsUpdated = 0;
  if (analysis.metadata.doc) {
    const metaMode = choices.metadata === 'use-backup' ? 'use-backup' : 'merge';
    for (const [sha, rec] of Object.entries(analysis.metadata.doc.records || {})) {
      if (!acceptedShas.has(sha)) continue;
      const existing = nextMeta.records[sha];
      if (!existing) {
        nextMeta.records[sha] = rec;
        metaChanged = true;
        diff.metadataRecordsNew += 1;
      } else if (!eqJson(existing.facts, rec.facts)) {
        diff.metadataRecordsChanged += 1;
        if (metaMode === 'use-backup') {
          nextMeta.records[sha] = rec;
          metaChanged = true;
          metadataRecordsUpdated += 1;
        } else {
          const merged = mergedMetadataFacts(existing.facts, rec.facts);
          if (!eqJson(existing.facts, merged)) {
            nextMeta.records[sha] = { ...existing, facts: merged };
            metaChanged = true;
            metadataRecordsUpdated += 1;
          }
        }
      }
    }
  }

  // --- history
  const incomingHistory = analysis.history.doc;
  const rawHistoryPlan = incomingHistory
    ? mergeHistoryDocuments(localHistory, incomingHistory, { mode: 'merge' })
    : null;
  let historyPlan = incomingHistory
    ? mergeHistoryDocuments(localHistory, incomingHistory, { mode: choices.history === 'keep-local' ? 'keep-local' : 'merge' })
    : { doc: localHistory, stats: { newSessions: 0, overlapping: 0, extendedEarlier: false, incomingSessions: 0 }, changed: false };
  if (incomingHistory && choices.history !== 'keep-local') {
    const localGoalValue =
      localHistory && localHistory.goal && Number.isFinite(Number(localHistory.goal.minutesPerDay)) && Number(localHistory.goal.minutesPerDay) >= 1
        ? Number(localHistory.goal.minutesPerDay)
        : null;
    const incomingGoalValue =
      incomingHistory.goal && Number.isFinite(Number(incomingHistory.goal.minutesPerDay)) && Number(incomingHistory.goal.minutesPerDay) >= 1
        ? Number(incomingHistory.goal.minutesPerDay)
        : null;
    const baseDoc = historyPlan.doc || localHistory;
    const baseGoal =
      baseDoc && baseDoc.goal && Number.isFinite(Number(baseDoc.goal.minutesPerDay)) && Number(baseDoc.goal.minutesPerDay) >= 1
        ? Number(baseDoc.goal.minutesPerDay)
        : null;
    if (incomingGoalValue && !localGoalValue && baseGoal !== incomingGoalValue) {
      const nextDoc = JSON.parse(JSON.stringify(baseDoc));
      nextDoc.goal = { minutesPerDay: incomingGoalValue };
      historyPlan = { ...historyPlan, doc: nextDoc, changed: true };
    }
  }
  diff.historyNew = historyPlan.stats.newSessions;
  diff.historyOverlap = historyPlan.stats.overlapping;
  diff.historyExtendedEarlier = historyPlan.stats.extendedEarlier;

  // --- preferences and UI state (preserve additive/unknown fields)
  const localPrefs = ctx.preferences && typeof ctx.preferences === 'object' && !Array.isArray(ctx.preferences) ? ctx.preferences : null;
  let nextPreferences = localPrefs ? JSON.parse(JSON.stringify(localPrefs)) : null;
  let prefsChanged = false;
  if (analysis.preferences && analysis.preferences.doc) {
    const incoming = analysis.preferences.doc;
    const out = nextPreferences && typeof nextPreferences === 'object' ? JSON.parse(JSON.stringify(nextPreferences)) : {};
    for (const [k, v] of Object.entries(incoming)) {
      if (!eqJson(out[k], v)) diff.preferencesDiff += 1;
      out[k] = JSON.parse(JSON.stringify(v));
    }
    if (!(Number(out.schema_version) >= 2)) out.schema_version = 2;
    if (!eqJson(out, localPrefs)) {
      nextPreferences = out;
      prefsChanged = true;
    } else {
      nextPreferences = localPrefs;
    }
  }

  const localUi = ctx.ui && typeof ctx.ui === 'object' && !Array.isArray(ctx.ui) ? ctx.ui : null;
  let nextUi = localUi ? JSON.parse(JSON.stringify(localUi)) : null;
  let uiChanged = false;
  if (analysis.ui && analysis.ui.doc) {
    const incoming = analysis.ui.doc;
    const out = nextUi && typeof nextUi === 'object' ? JSON.parse(JSON.stringify(nextUi)) : {};
    for (const [k, v] of Object.entries(incoming)) {
      if (k === 'recent') continue;
      if (!eqJson(out[k], v)) diff.uiDiff += 1;
      out[k] = JSON.parse(JSON.stringify(v));
    }
    if (Array.isArray(incoming.recent)) {
      const localRecent = Array.isArray(out.recent) ? out.recent : [];
      const merged = localRecent.map((item) => JSON.parse(JSON.stringify(item)));
      const seen = new Set(
        merged
          .filter((item) => item && typeof item === 'object')
          .map((item) => `${String(item.kind || '')}\u0000${String(item.id || '')}`)
      );
      for (const item of incoming.recent) {
        if (!item || typeof item !== 'object') continue;
        const key = `${String(item.kind || '')}\u0000${String(item.id || '')}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(JSON.parse(JSON.stringify(item)));
        diff.uiDiff += 1;
      }
      out.recent = merged;
    }
    if (!(Number(out.schema_version) >= 2)) out.schema_version = 2;
    if (!eqJson(out, localUi)) {
      nextUi = out;
      uiChanged = true;
    } else {
      nextUi = localUi;
    }
  }

  // --- per-book annotation documents (merge by key, preserving extra fields)
  const annotationDocsToWrite = new Map();
  const localAnnotationDocs = ctx.annotationDocs && typeof ctx.annotationDocs === 'object' ? ctx.annotationDocs : {};
  if (analysis.annotations && analysis.annotations.docs) {
    for (const [key, doc] of Object.entries(analysis.annotations.docs)) {
      const existing = localAnnotationDocs[key] && localAnnotationDocs[key].json ? localAnnotationDocs[key].json : null;
      if (!eqJson(existing, doc)) {
        diff.annotationsDiff += 1;
        annotationDocsToWrite.set(key, doc);
      }
    }
  }

  const changed = Boolean(
    preparedDoc.books.length > 0 ||
      rowUpdates.length > 0 ||
      orgChanged ||
      metaChanged ||
      coversToWrite.size > 0 ||
      historyPlan.changed ||
      acceptedNotes.length > 0 ||
      prefsChanged ||
      uiChanged ||
      annotationDocsToWrite.size > 0
  );

  const hadDifferences = Boolean(
    diff.newBookTitles.length ||
      diff.positionAdded ||
      diff.positionDiffer ||
      diff.marksNew ||
      diff.marksConflict ||
      diff.notesNew ||
      diff.notesConflict ||
      diff.tagsNew ||
      diff.statusDiff ||
      diff.favouriteDiff ||
      diff.collectionsDiff ||
      diff.metadataFieldDiff ||
      diff.metadataRecordsNew ||
      diff.metadataRecordsChanged ||
      diff.coversNew ||
      diff.coverDiffTitles.length ||
      diff.preferencesDiff ||
      diff.uiDiff ||
      diff.annotationsDiff ||
      (rawHistoryPlan && rawHistoryPlan.changed)
  );
  const counts = {
    changed,
    hadDifferences,
    newBooks: diff.newBookTitles.length,
    updatedBooks: rowsChanged,
    unchangedExisting: Math.max(0, existingTitles.length - rowsChanged),
    addedMarks,
    addedTags,
    addedNotes: acceptedNotes.length,
    orgEntriesChanged,
    orgCollectionsAdded,
    orgPreferencesChanged,
    metadataRecordsAdded: diff.metadataRecordsNew,
    metadataRecordsChanged: metadataRecordsUpdated,
    coversAdded: coversToWrite.size,
    historyNewSessions: historyPlan.stats.newSessions,
    historyOtherChanged: Boolean(historyPlan.changed && !historyPlan.stats.newSessions),
    preferencesChanged: prefsChanged,
    uiChanged,
    annotationsChanged: annotationDocsToWrite.size,
    rejected: analysis.rejected.length,
    skippedMissing: analysis.skippedMissing.length,
    verifiedBooks: analysis.digest.booksVerified,
  };

  return {
    choices,
    diff,
    counts,
    changed,
    preparedDoc,
    rowUpdates,
    nextOrg,
    orgChanged,
    nextMeta,
    metaChanged,
    nextPreferences,
    prefsChanged,
    nextUi,
    uiChanged,
    annotationDocsToWrite,
    coversToWrite,
    historyPlan,
    acceptedNotes,
    acceptedShas,
  };
}

export function receiptLine(counts, analysis) {
  const parts = [];
  if (counts.newBooks) parts.push(`${plural(counts.newBooks, 'new book', 'new books')} added`);
  if (counts.updatedBooks) parts.push(`${plural(counts.updatedBooks, 'book', 'books')} updated`);
  if (counts.addedMarks) parts.push(`${plural(counts.addedMarks, 'mark', 'marks')} added`);
  if (counts.addedNotes) parts.push(`${plural(counts.addedNotes, 'note', 'notes')} added`);
  if (counts.addedTags) parts.push(`${plural(counts.addedTags, 'tag', 'tags')} added`);
  if (counts.orgEntriesChanged) parts.push(`${plural(counts.orgEntriesChanged, 'organisation entry', 'organisation entries')} changed`);
  if (counts.orgCollectionsAdded) parts.push(`${plural(counts.orgCollectionsAdded, 'collection', 'collections')} added`);
  if (counts.orgPreferencesChanged) parts.push('shelf preferences updated');
  if (counts.metadataRecordsAdded) parts.push(`${plural(counts.metadataRecordsAdded, 'book-detail record', 'book-detail records')} added`);
  if (counts.metadataRecordsChanged) parts.push(`${plural(counts.metadataRecordsChanged, 'book-detail record', 'book-detail records')} updated`);
  if (counts.coversAdded) parts.push(`${plural(counts.coversAdded, 'custom cover', 'custom covers')} added`);
  if (counts.historyNewSessions) parts.push(`${plural(counts.historyNewSessions, 'reading session', 'reading sessions')} added`);
  if (counts.historyOtherChanged) parts.push('reading history updated');
  if (counts.preferencesChanged) parts.push('reading preferences updated');
  if (counts.uiChanged) parts.push('saved view state updated');
  if (counts.annotationsChanged) parts.push(`${plural(counts.annotationsChanged, 'annotation document', 'annotation documents')} updated`);
  if (counts.rejected) parts.push(`${plural(counts.rejected, 'damaged entry', 'damaged entries')} skipped`);
  if (counts.skippedMissing) {
    parts.push(
      counts.skippedMissing === 1
        ? '1 entry skipped because the book is not on this shelf'
        : `${counts.skippedMissing} entries skipped because the books are not on this shelf`
    );
  }
  if (!parts.length) {
    if (counts && counts.changed) return 'Backup changes applied.';
    if (counts && counts.hadDifferences) {
      return 'No changes applied. The differences in that backup were kept on this device.';
    }
    return 'No changes needed. Everything in that backup already matches this device.';
  }
  return sentence(parts.join(', ')) + '.';
}

function sentence(text) {
  const s = String(text || '');
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

function localTitleFor(row) {
  return row ? String(row.title || '').trim() : '';
}

export function describePreview(analysis, plan) {
  const d = plan.diff;
  const lines = [];
  if (analysis.kind === 'full') {
    lines.push(`${plural(analysis.books.length, 'book', 'books')} verified in the file, ${plural(analysis.rejected.length, 'damaged entry', 'damaged entries')} skipped.`);
  } else {
    lines.push(
      `Reading data for ${plural(analysis.readings.length, 'matching book', 'matching books')}` +
        (analysis.skippedMissing.length ? `, ${plural(analysis.skippedMissing.length, 'book', 'books')} not on this shelf skipped` : '') +
        '.'
    );
  }
  return lines;
}

export { plural, eqJson, COVER_TYPES, MAX_COVER_BYTES };
