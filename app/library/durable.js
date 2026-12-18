// Portable backup, verification and the Settings → Library & data surface.
//
// Export offers a complete versioned full backup (`gutter-library-export/2`)
// or a reading-data-only file (`gutter-reading-export/1`); legacy `/1` backups
// remain importable.  Choosing a file for
// restore never writes immediately: it is verified and previewed with exact
// per-category differences and conflict choices, then applied in order with an
// undo journal (`backup/undo.json`).  The pure parsing/diff/planning lives in
// `backup.js`; this module owns the DOM, ordered writes and the undo copy.
//
// Everything here is local.  Sync tokens and passphrases are never read or
// exported, and every message states plainly that backups are unencrypted and
// what each archive does and does not carry.

import { EXPORT_FORMAT, EXPORT_FORMAT_V2 } from '../../packages/library/library.js';
import { mergeNotesDocument, readLiveNotes } from '../../packages/marginalia/store.js';
import {
  readText,
  writeTextAtomic,
  readBytes,
  remove,
  listAll,
  exists,
  writeStaged,
  verifyStore,
  recoverStore,
  beginTransaction,
  commitTransaction,
} from '../../packages/store/opfs-store.js';
import { sha256Hex } from '../../packages/epub/epub.js';
import * as org from './organisation.js';
import * as metadata from './book-metadata.js';
import * as history from './reading-history.js';
import * as backup from './backup.js';
import * as trash from './trash.js';
import { notifyBookRestored } from '../sync/controller.js';

const $ = (id) => document.getElementById(id);

function library() {
  return globalThis.__gutterLibrary || null;
}

async function readJsonDoc(dirName, name) {
  try {
    const raw = await readText(dirName, name);
    if (raw == null || !String(raw).trim()) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function collectAnnotationDocs() {
  const docs = {};
  let files = [];
  try {
    files = await listAll();
  } catch {
    files = [];
  }
  for (const file of files) {
    if (!file.path.startsWith('annotations/') || !file.path.endsWith('.json')) continue;
    const dir = 'annotations';
    const doc = await readJsonDoc(dir, file.name);
    if (!doc) continue;
    docs[file.name.replace(/\.json$/, '')] = doc;
  }
  return docs;
}

async function collectCustomCoversDocument(warnings) {
  const covers = {};
  const refs = referencedCustomCoverMap();
  let files = [];
  try {
    files = await listAll();
  } catch {
    files = [];
  }
  const seen = new Set();
  for (const file of files) {
    if (!file.path.startsWith(`${org.COVER_DIR}/`)) continue;
    const sha = file.name;
    if (!/^[a-f0-9]{64}$/.test(sha)) continue;
    seen.add(sha);
    const bytes = await readBytes(org.COVER_DIR, sha);
    if (!bytes || !bytes.byteLength) continue;
    const digest = await sha256Hex(bytes);
    if (digest !== sha) {
      warnings.push('A custom cover file did not match its own check and was left out of the backup.');
      continue;
    }
    const info = refs.get(sha) || {};
    covers[sha] = {
      sha256: sha,
      media_type: info.media_type || 'application/octet-stream',
      size: bytes.byteLength,
      bytes_base64: backup.bytesToBase64(bytes),
    };
  }
  for (const [sha, info] of refs) {
    if (seen.has(sha)) continue;
    warnings.push('A custom cover referenced on this device was missing from its stored file and was left out of the backup.');
    void info;
  }
  return { format: 'gutter-custom-covers/1', version: 1, covers };
}

function sectionCountFor(name, value) {
  if (name === 'books' || name === 'notes' || name === 'readings') return Array.isArray(value) ? value.length : 0;
  if (name === 'history') return value && Array.isArray(value.sessions) ? value.sessions.length : 0;
  if (name === 'organisation') return value && value.entries && typeof value.entries === 'object' ? Object.keys(value.entries).length : 0;
  if (name === 'metadata') return value && value.records && typeof value.records === 'object' ? Object.keys(value.records).length : 0;
  if (name === 'preferences') return value && typeof value === 'object' ? Object.keys(value).length : 0;
  if (name === 'ui') return value && Array.isArray(value.recent) ? value.recent.length : 0;
  if (name === 'annotations') return value && typeof value === 'object' ? Object.keys(value).length : 0;
  if (name === 'customCovers') return value && value.covers && typeof value.covers === 'object' ? Object.keys(value.covers).length : 0;
  return 0;
}

async function buildCompleteManifest(doc, sectionNames, kind) {
  const sections = {};
  for (const name of sectionNames) {
    const value = doc[name];
    sections[name] = {
      count: sectionCountFor(name, value),
      sha256: await sha256Hex(new TextEncoder().encode(JSON.stringify(value))),
    };
  }
  return {
    app: 'Gutter',
    app_version: '0.1.0',
    kind,
    exported_at: doc.exported_at,
    unencrypted: true,
    sections,
    excluded: [
      'backup/state.json',
      'backup/undo.json',
      'device-local backup and undo journals',
      'device-local Recently removed (trash journal and kept files)',
      'sync tokens and passphrases (sealed outside the archive)',
    ],
  };
}

function migrationState() {
  try {
    return typeof window !== 'undefined' ? window.__gutterBootMigration || null : null;
  } catch {
    return null;
  }
}

function migrationDismissed() {
  try {
    return sessionStorage.getItem('gutter.migration.dismissed') === '1';
  } catch {
    return false;
  }
}

function kindWords(kind) {
  switch (kind) {
    case 'library':
      return 'saved library catalogue';
    case 'annotations':
      return 'saved marks';
    case 'notes':
      return 'saved notes';
    case 'sync-state':
      return 'saved sync state';
    case 'organisation':
      return 'saved reading status and collections';
    case 'metadata':
      return 'saved book details';
    case 'history':
      return 'saved reading history';
    case 'reader-preferences':
      return 'saved reading settings';
    case 'ui-state':
      return 'saved shelf and display state';
    case 'custom-covers':
      return 'saved custom covers';
    default:
      return 'saved data';
  }
}

function kindIsPlural(kind) {
  switch (kind) {
    case 'annotations':
    case 'notes':
    case 'organisation':
    case 'metadata':
    case 'reader-preferences':
    case 'custom-covers':
      return true;
    default:
      return false;
  }
}

function kindsVerb(kinds, singular, plural) {
  const usePlural = kinds.length > 1 || (kinds.length === 1 && kindIsPlural(kinds[0]));
  return usePlural ? plural : singular;
}

function migrationNoticeLines(state) {
  const lines = [];
  if (!state) return lines;
  if (state.error) {
    lines.push({
      tone: 'problem',
      text: 'Your saved data could not be checked before opening, so nothing was changed. Your library and files are still usable; try again after reloading.',
    });
    return lines;
  }
  const result = state.result || {};
  const migratedKinds = [...new Set((result.migrated || []).map((item) => item.kind).filter(Boolean))];
  if (migratedKinds.length) {
    lines.push({
      tone: 'quiet',
      text: `Saved data was brought up to date for this version of Gutter (${migratedKinds.map(kindWords).join(', ')}). Earlier copies were kept safely; nothing was deleted.`,
    });
  }
  const quarantinedKinds = [...new Set((result.quarantined || []).map((item) => item.kind).filter(Boolean))];
  if (quarantinedKinds.length) {
    lines.push({
      tone: 'problem',
      text: `${sentenceCase(quarantinedKinds.map(kindWords).join(', '))} ${kindsVerb(quarantinedKinds, 'was', 'were')} unreadable and ${kindsVerb(quarantinedKinds, 'was', 'were')} set aside safely. Nothing was deleted; the affected files were left exactly where they were and a safe copy was kept in quarantine.`,
    });
  }
  const refusedKinds = [...new Set((result.refused || []).map((item) => item.kind).filter(Boolean))];
  if (refusedKinds.length) {
    lines.push({
      tone: 'problem',
      text: `${sentenceCase(refusedKinds.map(kindWords).join(', '))} ${kindsVerb(refusedKinds, 'is', 'are')} from a newer version of Gutter and ${kindsVerb(refusedKinds, 'was', 'were')} left untouched. Update Gutter before editing that part; the rest of the app still works.`,
    });
  }
  return lines;
}

function renderMigrationNotices() {
  const state = migrationState();
  const lines = migrationNoticeLines(state);
  const dismissed = migrationDismissed();
  const targets = [$('durable-notice'), $('migration-notice')].filter(Boolean);
  if (!targets.length) return false;
  if (!lines.length || dismissed) {
    for (const node of targets) {
      node.textContent = '';
      if (node.id === 'migration-notice') node.hidden = true;
    }
    return false;
  }
  for (const node of targets) {
    node.textContent = '';
    node.dataset.migrationNotice = '';
    for (const line of lines) {
      const p = document.createElement('p');
      p.className = line.tone === 'problem' ? 'durable-problem' : 'durable-quiet';
      p.textContent = line.text;
      node.append(p);
    }
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'quiet-action migration-dismiss';
    dismiss.textContent = 'Dismiss';
    dismiss.addEventListener('click', () => {
      try {
        sessionStorage.setItem('gutter.migration.dismissed', '1');
      } catch {
        /* dismissing still hides it for this page */
      }
      renderMigrationNotices();
    });
    node.append(dismiss);
    node.hidden = false;
  }
  return true;
}

function nowIso() {
  return new Date().toISOString();
}

function say(text) {
  const node = $('durable-status');
  if (node) node.textContent = text || '';
}

function plural(n, one, many) {
  return backup.plural(n, one, many);
}

async function removeManagedDoc(dirName, name) {
  try {
    const tx = await beginTransaction();
    await tx.remove(`${dirName}/${name}`);
    await commitTransaction(tx);
  } catch {
    await remove(dirName, name);
  }
}

function sentenceCase(text) {
  const s = String(text || '');
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

function formatDateTime(value) {
  const d = value ? new Date(value) : null;
  if (!d || !Number.isFinite(d.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('en', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(d);
  } catch {
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }
}

function formatDateShort(value) {
  const d = value ? new Date(value) : null;
  if (!d || !Number.isFinite(d.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('en', { day: 'numeric', month: 'long', year: 'numeric' }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

function dateStamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatBytes(n) {
  const num = Number(n) || 0;
  if (num < 1024) return `${Math.max(0, Math.round(num))} bytes`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(num < 10240 ? 1 : 0)} KB`;
  return `${(num / (1024 * 1024)).toFixed(1)} MB`;
}

function announce(text) {
  try {
    if (window.__gutterA11y && typeof window.__gutterA11y.announce === 'function') {
      window.__gutterA11y.announce(text);
      return;
    }
    const node = $('sr-announce');
    if (node) node.textContent = text;
  } catch {
    /* announcements never block the action */
  }
}

function lockBackground(owner) {
  const a11y = window.__gutterA11y;
  if (!a11y) return;
  const main = $('main');
  const header = $('site-header');
  const skip = document.querySelector('.skip');
  a11y.lockBackground(owner, [main, header, skip].filter(Boolean));
}

function unlockBackground(owner) {
  const a11y = window.__gutterA11y;
  if (a11y) a11y.unlockBackground(owner);
}

// ------------------------------------------------------------------ rebuild

function explainCause(cause) {
  switch (cause) {
    case 'absent':
      return 'the catalogue record was missing';
    case 'unparseable':
      return 'the catalogue record was truncated or unreadable';
    case 'checksum-mismatch':
      return 'the catalogue record no longer matched its own checksum';
    case 'schema-mismatch':
      return 'the catalogue record held unusable rows';
    default:
      return 'the catalogue record could not be trusted';
  }
}

function refreshLibraryJson() {
  const node = document.querySelector('[data-library-json]');
  const lib = library();
  if (!node || !lib) return;
  const settings = $('settings');
  if (settings && settings.hidden) return;
  node.textContent = JSON.stringify(lib.toJSON(), null, 2);
}

function renderNotices() {
  const notice = $('durable-notice');
  if (!notice) return;
  notice.textContent = '';
  const lib = library();
  let shown = false;

  if (renderMigrationNotices()) {
    shown = true;
  }

  if (lib && lib.rebuilt && lib.rebuildInfo) {
    const info = lib.rebuildInfo;
    const n = info.recovered || 0;
    const headline = document.createElement('h3');
    headline.textContent =
      n === 0
        ? `Rebuilt the library from its stored files: ${explainCause(info.cause)}, and no book could be recovered.`
        : `Rebuilt the library from its stored files: ${explainCause(info.cause)}, and ${n} ${
            n === 1 ? 'book was' : 'books were'
          } recovered.`;
    notice.append(headline);

    const detail = document.createElement('p');
    detail.textContent =
      'Every stored book file was re-hashed against its own fingerprint before it was put back. ' +
      'Reading positions, annotations and tags were kept where the old record still named the same book.';
    notice.append(detail);

    if (Array.isArray(info.missing_files) && info.missing_files.length) {
      const p = document.createElement('p');
      p.className = 'durable-problem';
      p.textContent = `${plural(info.missing_files.length, 'book', 'books')} named by the old catalogue ${
        info.missing_files.length === 1 ? 'has its stored file' : 'have their stored files'
      } missing from this device. ${info.missing_files.length === 1 ? 'It was' : 'They were'} not invented.`;
      notice.append(p);
    }

    const rejected = Array.isArray(info.rejected) ? info.rejected : [];
    if (rejected.length) {
      const intro = document.createElement('p');
      intro.className = 'durable-problem';
      intro.textContent = `Rejected ${plural(rejected.length, 'book file', 'book files')} that failed the rebuild check:`;
      notice.append(intro);
      const list = document.createElement('ul');
      list.className = 'durable-rejected';
      for (const r of rejected) {
        const li = document.createElement('li');
        const title = r && r.title ? `“${r.title}”` : 'A stored book file';
        const why =
          r && r.reason === 'hash-mismatch'
            ? 'the stored bytes do not match the file’s own fingerprint'
            : r && r.reason === 'unreadable'
              ? 'the stored bytes could not be read as a DRM-free EPUB'
              : 'the stored file could not be verified';
        li.textContent = `${title}. ${why.charAt(0).toUpperCase()}${why.slice(1)}.`;
        list.append(li);
      }
      notice.append(list);
    }
    shown = true;
  }

  const orgNotice = org.organisationNotice();
  if (orgNotice) {
    const p = document.createElement('p');
    p.className = 'durable-problem';
    p.textContent = orgNotice;
    notice.append(p);
    shown = true;
  }

  const metaNotice = metadata.metadataNotice();
  if (metaNotice && metadata.metadataCorrupt()) {
    const p = document.createElement('p');
    p.className = 'durable-problem';
    p.textContent = metaNotice;
    notice.append(p);
    shown = true;
  }

  if (history.isHistoryCorrupt()) {
    const p = document.createElement('p');
    p.className = 'durable-problem';
    p.textContent = history.historyNotice() || 'Your saved reading history could not be read. Your books and marks are unchanged.';
    notice.append(p);
    shown = true;
  }

  const reconcile = org.reconcileInfo();
  if (reconcile && reconcile.removed > 0) {
    const p = document.createElement('p');
    p.className = 'durable-problem';
    p.textContent = `${plural(reconcile.removed, 'organisation entry', 'organisation entries')} for books no longer on this shelf ${
      reconcile.removed === 1 ? 'was' : 'were'
    } removed with them.`;
    notice.append(p);
    shown = true;
  }

  notice.hidden = !shown;
  notice.dataset.kind = shown ? 'notice' : '';
}

// -------------------------------------------------------------------- notes

async function liveNotes() {
  try {
    const api = typeof window !== 'undefined' ? window.__gutterNotes : null;
    if (api && typeof api.exportNotes === 'function') {
      const records = await api.exportNotes();
      if (Array.isArray(records)) return backup.noteRecords(records);
    }
  } catch {
    /* fall through to the stored document */
  }
  try {
    return backup.noteRecords(await readLiveNotes());
  } catch {
    return [];
  }
}

async function importLiveNotes(incoming) {
  const records = backup.noteRecords(incoming);
  if (!records.length) return { added: 0, unchanged: 0, skipped: 0, notes: [] };
  try {
    const api = typeof window !== 'undefined' ? window.__gutterNotes : null;
    if (api && typeof api.importNotes === 'function') {
      const result = await api.importNotes(records);
      if (result && Array.isArray(result.notes)) return { ...result, notes: backup.noteRecords(result.notes) };
      return { ...(result || {}), notes: await liveNotes() };
    }
  } catch {
    /* fall through to the atomic document merge */
  }
  try {
    return await mergeNotesDocument(records);
  } catch {
    return { added: 0, unchanged: 0, skipped: records.length, notes: [] };
  }
}

// ------------------------------------------------------------------ summary

let summaryToken = 0;

async function renderSummary() {
  const token = ++summaryToken;
  const lib = library();
  if (!lib) return;
  const books = Array.isArray(lib.books) ? lib.books.slice() : [];
  const marks = books.reduce((sum, book) => sum + (Array.isArray(book.annotations) ? book.annotations.length : 0), 0);
  let notesCount = 0;
  try {
    notesCount = (await liveNotes()).length;
  } catch {
    notesCount = 0;
  }
  if (token !== summaryToken) return;
  const host = $('library-summary');
  if (!host) return;
  host.textContent = '';
  const counts = org.organisationSummary(books);

  const line1 = document.createElement('p');
  line1.className = 'library-summary-line';
  line1.textContent = books.length
    ? `On this shelf: ${plural(books.length, 'book', 'books')}, ${plural(marks, 'mark', 'marks')} and ${plural(notesCount, 'note', 'notes')}.`
    : 'No books on this shelf yet.';
  host.append(line1);

  if (books.length) {
    const line2 = document.createElement('p');
    line2.className = 'library-summary-line library-summary-quiet';
    line2.textContent =
      `Collections: ${counts.collections} · Reading: ${counts.reading} · Finished: ${counts.finished} · ` +
      `Favourites: ${counts.favourites} · Edited book records: ${counts.edited} · Custom covers: ${counts.customCovers} · Tagged books: ${counts.tagged}.`;
    host.append(line2);
  }
  void counts;
}

function refreshAll() {
  renderNotices();
  refreshLibraryJson();
  renderSummary().catch(() => {});
  updateBackupInfo().catch(() => {});
  renderRecentlyRemoved().catch(() => {});
}

// --------------------------------------------------------------- backup state

async function readBackupState() {
  try {
    const raw = await readText('backup', 'state.json');
    if (!raw) return null;
    const doc = JSON.parse(raw);
    if (!doc || doc.format !== backup.BACKUP_STATE_FORMAT) return null;
    return doc;
  } catch {
    return null;
  }
}

async function writeBackupState(state) {
  try {
    await writeTextAtomic(
      'backup',
      'state.json',
      JSON.stringify({ format: backup.BACKUP_STATE_FORMAT, version: 1, ...state })
    );
  } catch {
    /* the last-backup hint is helpful, not critical */
  }
}

async function localCoverShas() {
  try {
    const files = await listAll();
    return new Set(files.filter((f) => f.path.startsWith(`${org.COVER_DIR}/`)).map((f) => f.name));
  } catch {
    return new Set();
  }
}

async function snapshotLocal() {
  await metadata.loadMetadata().catch(() => {});
  await history.loadHistory().catch(() => {});
  const lib = library();
  const preferences = await readJsonDoc('preferences', 'reading.json');
  const ui = await readJsonDoc('ui', 'state.json');
  const annotationDocs = {};
  let files = [];
  try {
    files = await listAll();
  } catch {
    files = [];
  }
  for (const file of files) {
    if (!file.path.startsWith('annotations/') || !file.path.endsWith('.json')) continue;
    const key = file.name.replace(/\.json$/, '');
    const doc = await readJsonDoc('annotations', file.name);
    annotationDocs[key] = { exists: true, json: doc, text: doc ? JSON.stringify(doc) : null };
  }
  return {
    localBooks: lib && Array.isArray(lib.books) ? lib.books.slice() : [],
    org: org.organisationJSON(),
    metadata: metadata.metadataDocument(),
    history: history.historyDocument(),
    notes: await liveNotes(),
    localCoverShas: await localCoverShas(),
    preferences,
    ui,
    annotationDocs,
  };
}

async function updateBackupInfo() {
  const last = $('backup-last');
  if (last) {
    const state = await readBackupState();
    if (state && state.last_export_at) {
      const mode = state.mode === 'full' ? 'full backup' : 'reading data only';
      last.textContent = `Last backup from this device: ${formatDateTime(state.last_export_at)} (${mode}).`;
    } else {
      last.textContent = 'No backup has been made from this device yet.';
    }
  }
  await updateUndoPanel();
}

async function readUndoJournal() {
  let raw = null;
  try {
    raw = await readText('backup', 'undo.json');
  } catch {
    raw = null;
  }
  if (!raw) return null;
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object' || doc.format !== backup.UNDO_FORMAT) return null;
  const createdMs = Date.parse(doc.created_at || '');
  const age = Number.isFinite(createdMs) ? Date.now() - createdMs : 0;
  const expired = doc.status === 'active' && Number.isFinite(createdMs) && age > 30 * 24 * 3600 * 1000;
  return { doc, expired };
}

async function updateUndoPanel() {
  const panel = $('undo-panel');
  const text = $('undo-panel-text');
  const button = $('undo-last');
  if (!panel || !text || !button) return;
  const entry = await readUndoJournal();
  if (!entry) {
    panel.hidden = true;
    return;
  }
  const { doc, expired } = entry;
  if (doc.status === 'active' && !expired) {
    panel.hidden = false;
    text.textContent = `The last import (from ${formatDateTime(doc.created_at)}) can be undone. Undo restores this device to before that import and removes books the import added.`;
    button.hidden = false;
    button.textContent = `Undo last import from ${formatDateShort(doc.created_at)}`;
  } else if (doc.status === 'active' && expired) {
    panel.hidden = false;
    text.textContent = `The undo copy from ${formatDateTime(doc.created_at)} has expired.`;
    button.hidden = true;
  } else if (doc.status === 'used') {
    panel.hidden = false;
    text.textContent = `The last import was undone${doc.used_at ? ` on ${formatDateTime(doc.used_at)}` : ''}.`;
    button.hidden = true;
  } else {
    panel.hidden = true;
  }
}

// --------------------------------------------------------------- export flow

let backupReturn = null;
let backupBusy = false;

function backupMode() {
  const checked = document.querySelector('input[name="backup-mode"]:checked');
  return checked && checked.value === 'reading' ? 'reading' : 'full';
}

function referencedCustomCoverMap() {
  const map = new Map();
  for (const entry of Object.values(org.organisationJSON().entries || {})) {
    const cov = entry && entry.coverOverride;
    if (cov && cov.sha256 && !map.has(cov.sha256)) map.set(cov.sha256, cov);
  }
  return map;
}

async function customCoversDocument(warnings) {
  const covers = {};
  const refs = referencedCustomCoverMap();
  for (const [sha, info] of refs) {
    let bytes = null;
    try {
      bytes = await readBytes(org.COVER_DIR, sha);
    } catch {
      bytes = null;
    }
    if (!bytes || !bytes.byteLength) {
      warnings.push('A custom cover file was missing on this device, so it was left out of the backup.');
      continue;
    }
    covers[sha] = {
      sha256: sha,
      media_type: info.media_type,
      size: bytes.byteLength,
      bytes_base64: backup.bytesToBase64(bytes),
    };
  }
  return { format: 'gutter-custom-covers/1', version: 1, covers };
}

async function buildBackupDoc(mode) {
  const lib = library();
  if (!lib) throw new Error('Your library is not ready yet.');
  const warnings = [];
  const omitted = [];
  await metadata.loadMetadata().catch(() => {});
  await history.loadHistory().catch(() => {});
  const orgCorrupt = Boolean(org.isOrganisationCorrupt && org.isOrganisationCorrupt());
  const historyCorrupt = Boolean(history.isHistoryCorrupt && history.isHistoryCorrupt());
  const metadataCorrupt = Boolean(metadata.metadataCorrupt && metadata.metadataCorrupt());
  if (orgCorrupt) {
    warnings.push(
      'Saved organisation details on this device could not be read, so that part of the backup is empty. Nothing on this device was changed.'
    );
    omitted.push('organisation');
  }
  if (historyCorrupt) {
    warnings.push(
      'Saved reading history on this device could not be read, so that part of the backup is empty. Nothing on this device was changed.'
    );
    omitted.push('history');
  }
  if (metadataCorrupt) {
    warnings.push(
      'Saved book details on this device could not be read, so that part of the backup is empty. Nothing on this device was changed.'
    );
    omitted.push('metadata');
  }
  const exportedAt = nowIso();
  let doc;
  if (mode === 'full') {
    doc = await lib.exportAllData();
    doc.format = EXPORT_FORMAT_V2;
    doc.version = 2;
    doc.exported_at = doc.exported_at || exportedAt;
    doc.manifest = {
      ...(doc.manifest && typeof doc.manifest === 'object' ? doc.manifest : {}),
      app: 'Gutter',
      app_version: '0.1.0',
      kind: 'full',
      unencrypted: true,
    };
    if (!Array.isArray(doc.manifest.excluded)) {
      doc.manifest.excluded = [
        'backup/state.json',
        'backup/undo.json',
        'device-local backup and undo journals',
        'sync tokens and passphrases (sealed outside the archive)',
      ];
    }
    if (!doc.manifest.excluded.some((line) => /recently removed|trash/i.test(String(line)))) {
      doc.manifest.excluded.push('device-local Recently removed (trash journal and kept files)');
    }
  } else {
    const notesDoc = await readJsonDoc('marginalia', 'notes.json');
    let notes = notesDoc && Array.isArray(notesDoc.notes) ? notesDoc.notes : null;
    if (!notes) notes = await liveNotes();
    const organisation = (await readJsonDoc('organisation', 'state.json')) || org.exportOrganisation();
    const metadataDoc = (await readJsonDoc('metadata', 'records.json')) || metadata.exportMetadata();
    const historyDoc = (await readJsonDoc('reading', 'state.json')) || history.exportHistory();
    const preferences =
      (await readJsonDoc('preferences', 'reading.json')) || {
        size: 19,
        lineHeight: 1.6,
        family: 'serif',
        schema_version: 2,
      };
    const ui =
      (await readJsonDoc('ui', 'state.json')) || {
        format: 'gutter-ui/1',
        version: 1,
        schema_version: 2,
        recent: [],
      };
    const annotations = await collectAnnotationDocs();
    const customCovers = await collectCustomCoversDocument(warnings);
    const readings = lib.books.map((row) => ({
      sha256: row.sha256,
      title: org.effectiveTitle(row),
      author: org.effectiveAuthor(row),
      position: row.position && typeof row.position === 'object' ? row.position : null,
      annotations: Array.isArray(row.annotations) ? row.annotations : [],
      tags: Array.isArray(row.tags) ? row.tags : [],
      imported_at: row.imported_at || '',
    }));
    doc = {
      format: backup.READING_EXPORT_FORMAT,
      version: 1,
      exported_at: exportedAt,
      readings,
      notes,
      organisation,
      metadata: metadataDoc,
      history: historyDoc,
      preferences,
      ui,
      annotations,
      customCovers,
    };
    doc.manifest = await buildCompleteManifest(
      doc,
      ['readings', 'notes', 'organisation', 'metadata', 'history', 'preferences', 'ui', 'annotations', 'customCovers'],
      'reading'
    );
  }
  if (warnings.length) doc.manifest.warnings = warnings.slice();
  if (omitted.length) doc.manifest.omitted = omitted.slice();
  return { doc, warnings };
}

async function updateBackupCounts() {
  const host = $('backup-counts');
  if (!host) return;
  const lib = library();
  if (!lib) {
    host.textContent = 'Your library is not ready yet.';
    return;
  }
  const mode = backupMode();
  const books = lib.books;
  const marks = books.reduce((sum, b) => sum + (Array.isArray(b && b.annotations) ? b.annotations.length : 0), 0);
  // Show a truthful live count immediately (before the asynchronous note and
  // cover file reads refine it) so the dialog never opens with an empty count.
  {
    const quickCounts = org.organisationSummary(books);
    const quickHistory = history.historyDocument();
    const quickSessions = Array.isArray(quickHistory.sessions) ? quickHistory.sessions.length : 0;
    const quickCovers = new Set(
      Object.values(org.organisationJSON().entries || {})
        .map((e) => e && e.coverOverride && e.coverOverride.sha256)
        .filter(Boolean)
    ).size;
    host.textContent =
      mode === 'full'
        ? `Full backup: ${plural(books.length, 'book', 'books')}, ${plural(marks, 'mark', 'marks')}, ${plural(quickCounts.collections, 'collection', 'collections')}, ${plural(quickCovers, 'custom cover', 'custom covers')} and ${plural(quickSessions, 'reading session', 'reading sessions')}.`
        : `Reading data only: ${plural(books.length, 'book', 'books')} with reading data, ${plural(marks, 'mark', 'marks')}, ${plural(quickCounts.collections, 'collection', 'collections')}, ${plural(quickCovers, 'custom cover', 'custom covers')} and ${plural(quickSessions, 'reading session', 'reading sessions')}. No book files.`;
  }
  let notesCount = 0;
  try {
    notesCount = (await liveNotes()).length;
  } catch {
    notesCount = 0;
  }
  const counts = org.organisationSummary(books);
  const covers = await localCoverShas();
  const historyDoc = history.historyDocument();
  const sessions = Array.isArray(historyDoc.sessions) ? historyDoc.sessions.length : 0;
  const readingBytes = new TextEncoder().encode(
    JSON.stringify({
      readings: books.map((b) => ({ s: b.sha256, p: b.position, a: b.annotations, t: b.tags })),
      o: org.organisationJSON(),
      m: metadata.metadataDocument(),
      h: historyDoc,
    })
  ).length;
  if (mode === 'full') {
    const bookBytes = books.reduce((sum, b) => sum + (Number(b.size) || 0), 0);
    let coverBytes = 0;
    for (const b of books) if (b.cover && b.cover.size) coverBytes += Number(b.cover.size) || 0;
    const approx = Math.round((bookBytes + coverBytes) * 1.38 + readingBytes * 1.1);
    host.textContent =
      `Full backup: ${plural(books.length, 'book', 'books')}, ${plural(marks, 'mark', 'marks')}, ` +
      `${plural(notesCount, 'note', 'notes')}, ${plural(counts.collections, 'collection', 'collections')}, ` +
      `${plural(counts.edited, 'edited book record', 'edited book records')}, ` +
      `${plural(covers.size, 'custom cover', 'custom covers')} and ${plural(sessions, 'reading session', 'reading sessions')}. ` +
      `Approximate size ${formatBytes(approx)}.` +
      (books.length ? '' : ' The shelf is empty, so only the small reading-data parts would be written.');
  } else {
    const approx = Math.round(readingBytes * 1.05);
    host.textContent =
      `Reading data only: ${plural(books.length, 'book', 'books')} with reading data, ${plural(marks, 'mark', 'marks')}, ` +
      `${plural(notesCount, 'note', 'notes')}, ${plural(counts.collections, 'collection', 'collections')}, ` +
      `${plural(counts.edited, 'edited book record', 'edited book records')}, ` +
      `${plural(covers.size, 'custom cover', 'custom covers')} and ${plural(sessions, 'reading session', 'reading sessions')}. ` +
      `No book files. Approximate size ${formatBytes(approx)}.`;
  }
}

function downloadOnce(text, filename) {
  // Android WebView builds expose this bridge so backup files land in the
  // phone's Downloads folder instead of an unhandled blob URL.
  try {
    if (typeof window !== 'undefined' && window.GutterAndroid && typeof window.GutterAndroid.saveTextFile === 'function') {
      window.GutterAndroid.saveTextFile(filename, text);
      return;
    }
  } catch {
    /* fall through to the browser download path */
  }
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function openBackupDialog(trigger) {
  const dialog = $('backup-dialog');
  if (!dialog) return;
  backupReturn = trigger || document.activeElement;
  const err = $('backup-error');
  const prog = $('backup-progress');
  const receipt = $('backup-receipt');
  if (err) err.textContent = '';
  if (prog) prog.textContent = '';
  if (receipt) {
    receipt.hidden = true;
    receipt.textContent = '';
  }
  const run = $('backup-run');
  if (run) run.disabled = false;
  dialog.hidden = false;
  lockBackground('backup');
  updateBackupCounts().catch(() => {});
  const first = dialog.querySelector('input[name="backup-mode"]:checked') || $('backup-run') || dialog;
  try {
    first.focus({ preventScroll: true });
  } catch {
    /* the dialog stays reachable by Tab */
  }
}

function closeBackupDialog(returnFocus = true) {
  const dialog = $('backup-dialog');
  if (!dialog || dialog.hidden) return;
  dialog.hidden = true;
  unlockBackground('backup');
  if (!returnFocus) return;
  const target = backupReturn && document.contains(backupReturn) && backupReturn.checkVisibility ? backupReturn : $('export-library');
  backupReturn = null;
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

async function runBackup() {
  if (backupBusy) return;
  const run = $('backup-run');
  const prog = $('backup-progress');
  const err = $('backup-error');
  const receipt = $('backup-receipt');
  if (err) err.textContent = '';
  if (receipt) {
    receipt.hidden = true;
    receipt.textContent = '';
  }
  backupBusy = true;
  if (run) run.disabled = true;
  for (const radio of document.querySelectorAll('input[name="backup-mode"]')) radio.disabled = true;
  if (prog) prog.textContent = 'Packing your backup into one file…';
  announce('Preparing the backup.');
  try {
    const mode = backupMode();
    const { doc, warnings } = await buildBackupDoc(mode);
    const text = JSON.stringify(doc);
    const filename = mode === 'full' ? `gutter-backup-${dateStamp()}.json` : `gutter-reading-${dateStamp()}.json`;
    const bytes = new Blob([text]).size;
    downloadOnce(text, filename);
    await writeBackupState({ last_export_at: nowIso(), mode });
    if (prog) prog.textContent = '';
    if (receipt) {
      const parts = [
        `Wrote ${filename} (${formatBytes(bytes)}).`,
        exportContainsSentence(doc, mode),
        'The file is not encrypted and includes no sync tokens or passphrases.',
      ];
      for (const w of warnings) parts.push(w);
      receipt.textContent = parts.join(' ');
      receipt.hidden = false;
    }
    announce('Backup ready.');
    await updateBackupInfo();
  } catch (e) {
    if (prog) prog.textContent = '';
    const message = e && typeof e.message === 'string' && /missing/i.test(e.message)
      ? 'The backup could not be made because a stored file was missing. Nothing on your shelf was changed.'
      : 'The backup could not be made. Nothing on your shelf was changed; try again.';
    if (err) err.textContent = message;
  } finally {
    backupBusy = false;
    if (run) run.disabled = false;
    for (const radio of document.querySelectorAll('input[name="backup-mode"]')) radio.disabled = false;
  }
}

// -------------------------------------------------------- restore preflight

let restoreReturn = null;
let restoreDialogBusy = false;
let restoreStage = 'idle';
let restoreAnalysis = null;
let restoreCtx = null;
let restorePlan = null;
let restoreRawDiffPresent = false;
let restoreText = '';
let restoreOpeningFromUndo = false;

function restoreDialog() {
  return $('restore-dialog');
}

function showRestoreStage(name) {
  restoreStage = name;
  for (const stage of ['verifying', 'error', 'preview', 'receipt', 'undo']) {
    const node = $(`restore-view-${stage}`);
    if (node) node.hidden = stage !== name;
  }
  const heading = $('restore-heading');
  if (heading) {
    heading.textContent =
      name === 'preview'
        ? 'Restore preview'
        : name === 'receipt'
          ? 'Import receipt'
          : name === 'undo'
            ? 'Undo last import'
            : 'Restore preview';
  }
}

function openRestoreDialog(trigger) {
  const dialog = restoreDialog();
  if (!dialog) return;
  restoreReturn = trigger || document.activeElement;
  dialog.hidden = false;
  lockBackground('restore');
}

function closeRestoreDialog(returnFocus = true) {
  const dialog = restoreDialog();
  if (!dialog || dialog.hidden) return;
  if (restoreDialogBusy) return;
  dialog.hidden = true;
  unlockBackground('restore');
  restoreAnalysis = null;
  restoreCtx = null;
  restorePlan = null;
  restoreRawDiffPresent = false;
  restoreText = '';
  restoreOpeningFromUndo = false;
  if (!returnFocus) return;
  let target = restoreReturn && document.contains(restoreReturn) && restoreReturn.checkVisibility && restoreReturn.checkVisibility() ? restoreReturn : null;
  if (!target) target = $('import-library-input') || $('export-library') || $('undo-last');
  restoreReturn = null;
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function setRestoreProgress(text) {
  const nodes = [$('restore-progress'), document.querySelector('#restore-view-verifying .restore-progress')];
  for (const node of nodes) if (node) node.textContent = text || '';
}

function showRestoreError(err) {
  showRestoreStage('error');
  const msg = $('restore-error');
  const list = $('restore-error-list');
  const message = err && typeof err.message === 'string' ? err.message : 'That backup could not be read, so nothing was changed.';
  if (msg) msg.textContent = message;
  if (list) {
    list.textContent = '';
    const pre = err && err.preflight ? err.preflight : null;
    if (pre && Array.isArray(pre.rejected) && pre.rejected.length) {
      const p = document.createElement('p');
      p.className = 'restore-damaged-title';
      p.textContent = 'Damaged entries in that file:';
      const ul = document.createElement('ul');
      for (const r of pre.rejected.slice(0, 30)) {
        const li = document.createElement('li');
        li.textContent = `${r.title}. ${r.reason}`;
        ul.append(li);
      }
      list.append(p, ul);
    }
  }
  announce(message);
  const btn = $('restore-error-close');
  if (btn) {
    try {
      btn.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

async function startRestoreFromText(text, trigger) {
  restoreText = text;
  openRestoreDialog(trigger);
  showRestoreStage('verifying');
  setRestoreProgress('Reading the backup file…');
  restoreDialogBusy = true;
  try {
    await new Promise((resolve) => setTimeout(resolve, 30));
    const parsed = backup.parseBackupText(text);
    setRestoreProgress('Checking book fingerprints and reading data…');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const ctx = await snapshotLocal();
    const analysis = await backup.preflightBackup(parsed, ctx);
    restoreAnalysis = analysis;
    restoreCtx = ctx;
    renderRestorePreview();
  } catch (e) {
    restoreAnalysis = null;
    restoreCtx = null;
    showRestoreError(e);
  } finally {
    restoreDialogBusy = false;
  }
}

async function onImportFile(file) {
  if (!file) return;
  const trigger = document.querySelector('.library-actions .import-control') || $('import-library-input');
  if (Number(file.size) > backup.MAX_BACKUP_FILE_BYTES) {
    openRestoreDialog(trigger);
    showRestoreError(
      new Error(
        `That backup file is too large to import. The limit is ${backup.MAX_BACKUP_FILE_LABEL}, and nothing was changed.`
      )
    );
    return;
  }
  let text;
  try {
    text = await file.text();
  } catch {
    openRestoreDialog(trigger);
    showRestoreError(new Error('That file could not be read, so nothing was changed.'));
    return;
  }
  await startRestoreFromText(text, trigger);
}

function makeEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function appendTitleDetails(host, label, titles, emptyText) {
  const group = makeEl('div', 'restore-group');
  group.append(makeEl('h3', 'restore-group-heading', label));
  const unique = [...new Set(titles.filter(Boolean))];
  if (!unique.length) {
    group.append(makeEl('p', 'restore-group-count', emptyText || 'None.'));
    return group;
  }
  group.append(makeEl('p', 'restore-group-count', `${plural(unique.length, 'book', 'books')} affected.`));
  if (unique.length <= 4) {
    const ul = makeEl('ul', 'restore-title-list');
    for (const t of unique) ul.append(makeEl('li', '', `“${t}”`));
    group.append(ul);
  } else {
    const details = document.createElement('details');
    details.className = 'restore-title-details';
    details.append(makeEl('summary', '', `Show all ${unique.length} titles`));
    const ul = makeEl('ul', 'restore-title-list');
    for (const t of unique) ul.append(makeEl('li', '', `“${t}”`));
    details.append(ul);
    group.append(details);
  }
  return group;
}

function joinPlainList(items) {
  const list = (items || []).filter(Boolean);
  if (!list.length) return '';
  if (list.length === 1) return list[0];
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list.slice(0, -1).join(', ')}, and ${list[list.length - 1]}`;
}

const CARRY_CATEGORIES = [
  ['books', 'book files'],
  ['positions', 'reading positions'],
  ['marks', 'marks'],
  ['notes', 'notes'],
  ['tags', 'tags'],
  ['organisation', 'organisation details'],
  ['bookEdits', 'book-record edits'],
  ['cachedDetails', 'cached book details'],
  ['customCovers', 'custom covers'],
  ['history', 'reading history'],
  ['preferences', 'reading preferences'],
  ['ui', 'saved view state'],
  ['annotations', 'annotation documents'],
];

function carriesSentence(analysis) {
  const c = analysis && analysis.carries ? analysis.carries : {};
  const present = CARRY_CATEGORIES.filter(([key]) => c[key]).map(([, label]) => label);
  const absent = CARRY_CATEGORIES.filter(([key]) => !c[key]).map(([, label]) => label);
  if (!present.length) {
    return absent.length ? `It does not include ${joinPlainList(absent)}.` : '';
  }
  let text = `It carries ${joinPlainList(present)}.`;
  if (absent.length) text += ` It does not include ${joinPlainList(absent)}.`;
  return text;
}

function exportContainsSentence(doc, mode) {
  const kind = mode === 'full' ? 'full' : 'reading';
  const flags = backup.documentCarries(doc, kind);
  const present = CARRY_CATEGORIES.filter(([key]) => flags[key]).map(([, label]) => label);
  if (kind === 'full') {
    const bookFiles = plural(Array.isArray(doc.books) ? doc.books.length : 0, 'book file', 'book files');
    const others = present.filter((label) => label !== 'book files');
    return `It contains ${joinPlainList([bookFiles, ...others])}.`;
  }
  const readings = plural(Array.isArray(doc.readings) ? doc.readings.length : 0, 'book', 'books');
  const others = present.filter((label) => label !== 'book files');
  return `It contains reading data for ${readings}${others.length ? `, ${joinPlainList(others)}` : ''}. No book files.`;
}

function planHasRawDifferences(plan) {
  const d = plan && plan.diff;
  if (!d) return false;
  return Boolean(
    d.newBookTitles.length ||
      d.positionAdded ||
      d.positionDiffer ||
      d.marksNew ||
      d.marksConflict ||
      d.notesNew ||
      d.notesConflict ||
      d.tagsNew ||
      d.statusDiff ||
      d.favouriteDiff ||
      d.collectionsDiff ||
      d.metadataFieldDiff ||
      d.metadataRecordsNew ||
      d.metadataRecordsChanged ||
      d.coversNew ||
      d.coverDiffTitles.length ||
      d.historyNew ||
      d.historyExtendedEarlier ||
      d.preferencesDiff ||
      d.uiDiff ||
      d.annotationsDiff
  );
}

function updateRestoreApplyState(plan) {
  restorePlan = plan;
  const zero = $('restore-zero');
  const applyBtn = $('restore-apply');
  const effective = Boolean(plan && plan.changed);
  if (zero) {
    zero.hidden = effective;
    if (!effective) {
      zero.textContent = restoreRawDiffPresent
        ? 'No changes to apply with these choices. The differences listed are kept on this device.'
        : 'No changes needed. Everything in this backup already matches this device.';
    }
  }
  if (applyBtn) {
    applyBtn.disabled = !effective;
    applyBtn.textContent = effective ? 'Apply import' : 'No changes to apply';
  }
}

function refreshRestoreApplyState() {
  if (!restoreAnalysis || !restoreCtx) return;
  const plan = backup.planBackup(restoreAnalysis, restoreCtx, collectChoices());
  updateRestoreApplyState(plan);
}

function renderRestorePreview() {
  if (!restoreAnalysis) return;
  showRestoreStage('preview');
  const analysis = restoreAnalysis;
  const ctx = restoreCtx;
  const plan = backup.planBackup(analysis, ctx, backup.DEFAULT_CHOICES);
  restorePlan = plan;
  restoreRawDiffPresent = Boolean(plan.changed || planHasRawDifferences(plan));
  const d = plan.diff;

  const summary = $('restore-summary');
  if (summary) {
    summary.textContent = '';
    const kindLabel = analysis.kind === 'full' ? 'Full backup' : 'Reading data only';
    const when = analysis.exported_at ? ` from ${formatDateTime(analysis.exported_at)}` : '';
    summary.append(makeEl('p', 'restore-source-line', `${kindLabel}${when}.`));
    if (analysis.legacy) {
      summary.append(makeEl('p', 'restore-note', 'This older backup has no version marker; it is read as a full library export.'));
    }
    const carries = carriesSentence(analysis);
    summary.append(
      makeEl(
        'p',
        'restore-note',
        analysis.kind === 'full'
          ? `Verified ${plural(analysis.digest.booksVerified, 'book', 'books')} in the file. ${carries}`
          : `${carries} It applies only to matching books already on this device.`
      )
    );
    summary.append(makeEl('p', 'restore-note', 'The file is not encrypted and carries no sync tokens or passphrases.'));
  }

  const warningsHost = $('restore-warnings');
  if (warningsHost) {
    warningsHost.textContent = '';
    const warnings = [];
    if (analysis.organisation.invalid) {
      warnings.push(
        `Some organisation details in the backup were not usable and were skipped (${analysis.organisation.invalid} ${analysis.organisation.invalid === 1 ? 'record' : 'records'}); the readable ones are included.`
      );
    }
    if (analysis.metadata.invalid) {
      warnings.push('The book-detail cache in the backup had an unexpected shape; readable details were kept.');
    }
    if (analysis.history.invalid) {
      warnings.push('The reading history in the backup had an unexpected shape; readable sessions were kept.');
    }
    if (analysis.notes.invalid) {
      warnings.push(`${plural(analysis.notes.invalid, 'damaged note entry was', 'damaged note entries were')} skipped.`);
    }
    for (const c of analysis.coverRejected) warnings.push(c.reason);
    if (analysis.missingCoverRefs) {
      warnings.push(
        `${plural(analysis.missingCoverRefs, 'custom cover reference has', 'custom cover references have')} no cover image in the file; those books will keep their current cover or fall back to the file cover.`
      );
    }
    if (d.historyExtendedEarlier) {
      warnings.push(
        `Importing sessions from before your current history start will extend the beginning of your reading history to ${formatDateShort(analysis.history.doc && analysis.history.doc.started_at)}.`
      );
    }
    for (const w of warnings) warningsHost.append(makeEl('p', 'restore-warning', w));
    warningsHost.hidden = !warnings.length;
  }

  const groupsHost = $('restore-groups');
  if (groupsHost) {
    groupsHost.textContent = '';
    const dList = (label, value) => {
      const row = makeEl('div', 'restore-total-row');
      row.append(makeEl('dt', '', label));
      row.append(makeEl('dd', '', String(value)));
      return row;
    };
    const totalsCard = makeEl('section', 'restore-totals');
    totalsCard.append(makeEl('h3', 'restore-group-heading', 'What differs'));
    const dl = document.createElement('dl');
    dl.className = 'restore-total-list';
    if (analysis.kind === 'full') {
      dl.append(dList('New books', d.newBookTitles.length));
      dl.append(dList('Books already on this device', d.existingBookTitles.length));
    } else {
      dl.append(dList('Books matching this shelf', analysis.readings.length));
      dl.append(dList('Books not on this shelf (skipped)', d.skippedMissing));
    }
    dl.append(dList('Reading places differing', d.positionDiffer));
    if (d.positionAdded) dl.append(dList('Reading places added where this device had none', d.positionAdded));
    dl.append(dList('New marks', d.marksNew));
    if (d.marksConflict) dl.append(dList('Marks with a difference', d.marksConflict));
    dl.append(dList('New notes', d.notesNew));
    if (d.notesConflict) dl.append(dList('Notes with a difference', d.notesConflict));
    dl.append(dList('New tags', d.tagsNew));
    if (d.collectionsDiff) dl.append(dList('Collection changes', d.collectionsDiff));
    if (d.statusDiff) dl.append(dList('Status differences', d.statusDiff));
    if (d.favouriteDiff) dl.append(dList('Favourite differences', d.favouriteDiff));
    if (d.metadataFieldDiff) dl.append(dList('Book-record edit differences', d.metadataFieldDiff));
    if (d.metadataRecordsNew || d.metadataRecordsChanged) {
      dl.append(dList('Book-detail records new / changed', `${d.metadataRecordsNew} / ${d.metadataRecordsChanged}`));
    }
    if (d.coversNew) dl.append(dList('New custom covers', d.coversNew));
    dl.append(dList('Reading sessions in file', d.historyIncoming));
    dl.append(dList('New reading sessions', d.historyNew));
    if (d.historyOverlap) dl.append(dList('Overlapping reading sessions (kept once)', d.historyOverlap));
    totalsCard.append(dl);
    groupsHost.append(totalsCard);

    const bookGroups = document.createDocumentFragment();
    if (analysis.kind === 'full' && d.newBookTitles.length) {
      bookGroups.append(appendTitleDetails(groupsHost, 'New books', d.newBookTitles));
    }
    if (analysis.kind === 'full' && d.existingBookTitles.length) {
      bookGroups.append(appendTitleDetails(groupsHost, 'Books already on this device', d.existingBookTitles));
    }
    if (d.positionDiffTitles.length) {
      bookGroups.append(appendTitleDetails(groupsHost, 'Reading places that differ', d.positionDiffTitles));
    }
    if (d.marksDiffTitles.length) {
      bookGroups.append(appendTitleDetails(groupsHost, 'Marks added or changed', d.marksDiffTitles));
    }
    if (d.tagsDiffTitles.length) {
      bookGroups.append(appendTitleDetails(groupsHost, 'Tags added', d.tagsDiffTitles));
    }
    if (d.orgDiffTitles.length) {
      bookGroups.append(appendTitleDetails(groupsHost, 'Organisation differences', d.orgDiffTitles));
    }
    if (d.metadataDiffTitles.length) {
      bookGroups.append(appendTitleDetails(groupsHost, 'Book-record edits', d.metadataDiffTitles));
    }
    if (d.coverDiffTitles.length) {
      bookGroups.append(appendTitleDetails(groupsHost, 'Custom cover differences', d.coverDiffTitles));
    }
    groupsHost.append(bookGroups);
  }

  const damagedHost = $('restore-damaged');
  if (damagedHost) {
    damagedHost.textContent = '';
    if (analysis.rejected.length) {
      damagedHost.append(makeEl('h3', 'restore-group-heading', `Damaged entries skipped (${analysis.rejected.length})`));
      const ul = makeEl('ul', 'restore-damaged-list');
      for (const r of analysis.rejected) ul.append(makeEl('li', '', `${r.title}. ${r.reason}`));
      damagedHost.append(ul);
      damagedHost.hidden = false;
    } else {
      damagedHost.hidden = true;
    }
  }

  const missingHost = $('restore-missing');
  if (missingHost) {
    missingHost.textContent = '';
    if (analysis.skippedMissing.length) {
      missingHost.append(makeEl('h3', 'restore-group-heading', `Books not on this shelf, reading data skipped (${analysis.skippedMissing.length})`));
      const ul = makeEl('ul', 'restore-missing-list');
      for (const s of analysis.skippedMissing) ul.append(makeEl('li', '', `${s.title}. ${s.reason}`));
      missingHost.append(ul);
      missingHost.hidden = false;
    } else {
      missingHost.hidden = true;
    }
  }

  // Conflict choices
  const conflicts = $('restore-conflicts');
  if (conflicts) {
    conflicts.textContent = '';
    let count = 0;
    const addChoice = ({ name, legend, options }) => {
      count += 1;
      const fieldset = document.createElement('fieldset');
      fieldset.className = 'restore-choice-fieldset';
      fieldset.dataset.choiceGroup = name;
      fieldset.append(makeEl('legend', 'manage-leaf-heading', legend));
      for (const opt of options) {
        const label = document.createElement('label');
        label.className = 'radio-row';
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = `restore-choice-${name}`;
        input.value = opt.value;
        input.dataset.choiceCategory = name;
        input.checked = opt.value === opt.defaultValue;
        const span = document.createElement('span');
        span.append(makeEl('strong', '', opt.label));
        if (opt.note) span.append(makeEl('span', 'radio-note', opt.note));
        label.append(input, span);
        fieldset.append(label);
      }
      conflicts.append(fieldset);
    };
    if (d.positionDiffer > 0) {
      addChoice({
        name: 'position',
        legend: `Reading place for ${plural(d.positionDiffer, 'book', 'books')} with a different place`,
        options: [
          {
            value: 'keep-local',
            defaultValue: 'keep-local',
            label: 'Keep this device’s place',
            note: 'Your current reading place is kept; the backup’s place is not used for those books.',
          },
          {
            value: 'use-backup',
            defaultValue: 'keep-local',
            label: 'Use the backup’s place',
            note: 'Replaces this device’s reading place for those books with the backup’s place.',
          },
        ],
      });
    }
    if (d.marksNew > 0 || d.marksConflict > 0) {
      addChoice({
        name: 'marks',
        legend: 'Marks and highlights on books already here',
        options: [
          {
            value: 'merge',
            defaultValue: 'merge',
            label: 'Keep local marks and add new backup marks',
            note: 'Marks with the same identity keep this device’s version; new backup marks are added.',
          },
          {
            value: 'use-backup',
            defaultValue: 'merge',
            label: 'Use the backup’s mark list',
            note: 'Replaces this device’s marks on the affected books with the backup’s list.',
          },
        ],
      });
    }
    if (d.notesNew > 0 || d.notesConflict > 0) {
      addChoice({
        name: 'notes',
        legend: 'Notes on books already here',
        options: [
          {
            value: 'merge',
            defaultValue: 'merge',
            label: 'Keep local notes and add new backup notes',
            note: 'Local words are kept when a note differs; notes not on this device are added.',
          },
          {
            value: 'keep-local',
            defaultValue: 'merge',
            label: 'Keep this device’s notes only',
            note: 'No backup notes are added.',
          },
        ],
      });
    }
    if (d.tagsNew > 0) {
      addChoice({
        name: 'tags',
        legend: 'Tags on books already here',
        options: [
          {
            value: 'merge',
            defaultValue: 'merge',
            label: 'Keep local tags and add backup tags',
            note: 'Tags are combined; existing local tags are never removed.',
          },
          {
            value: 'keep-local',
            defaultValue: 'merge',
            label: 'Keep this device’s tags only',
            note: 'No backup tags are added.',
          },
        ],
      });
    }
    if (d.statusDiff + d.favouriteDiff + d.collectionsDiff > 0) {
      addChoice({
        name: 'organisation',
        legend: 'Status, favourite and collections',
        options: [
          {
            value: 'merge',
            defaultValue: 'merge',
            label: 'Keep this device’s status and combine favourite and collections',
            note: 'Local status is kept when set and filled from the backup only when unset; a backup favourite is added when this book is not already marked favourite; collections are combined.',
          },
          {
            value: 'use-backup',
            defaultValue: 'merge',
            label: 'Use the backup’s status, favourite and collections',
            note: 'Replaces this device’s status, favourite and collection membership for the affected books.',
          },
        ],
      });
    }
    if (d.metadataFieldDiff > 0 || d.metadataRecordsChanged > 0 || d.metadataRecordsNew > 0) {
      addChoice({
        name: 'metadata',
        legend: 'Book-record edits and details',
        options: [
          {
            value: 'merge',
            defaultValue: 'merge',
            label: 'Keep this device’s edits and add missing details',
            note: 'Existing local edits are kept; missing edits and missing book-detail facts are filled in.',
          },
          {
            value: 'use-backup',
            defaultValue: 'merge',
            label: 'Use the backup’s edits and book details',
            note: 'Replaces this device’s title/author/series/publisher/description edits and cached details for the affected books.',
          },
        ],
      });
    }
    if (d.coversNew > 0 || d.coverDiffTitles.length > 0) {
      addChoice({
        name: 'covers',
        legend: 'Custom covers',
        options: [
          {
            value: 'merge',
            defaultValue: 'merge',
            label: 'Keep this device’s covers and add missing backup covers',
            note: 'Books without a custom cover on this device can take the backup’s cover; existing covers are kept.',
          },
          {
            value: 'use-backup',
            defaultValue: 'merge',
            label: 'Use the backup’s cover where it has one',
            note: 'Replaces this device’s custom cover with the backup’s cover for books that have one in the backup.',
          },
        ],
      });
    }
    if (d.historyIncoming > 0) {
      addChoice({
        name: 'history',
        legend: 'Reading history',
        options: [
          {
            value: 'merge',
            defaultValue: 'merge',
            label: 'Merge sessions without duplicates',
            note: 'Sessions are matched by their stable identity; re-importing the same file changes nothing.',
          },
          {
            value: 'keep-local',
            defaultValue: 'merge',
            label: 'Keep this device’s history only',
            note: 'No sessions from the backup are added.',
          },
        ],
      });
    }
    conflicts.hidden = count === 0;
  }

  const applyErr = $('restore-apply-error');
  if (applyErr) applyErr.textContent = '';
  const progress = $('restore-progress');
  if (progress) progress.textContent = '';
  updateRestoreApplyState(plan);
  announce(analysis.kind === 'full' ? 'Backup checked. Preview ready.' : 'Reading data checked. Preview ready.');
  const heading = $('restore-heading');
  if (heading && heading.focus) {
    try {
      heading.setAttribute('tabindex', '-1');
      heading.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function collectChoices() {
  const choices = { ...backup.DEFAULT_CHOICES };
  for (const group of document.querySelectorAll('#restore-conflicts [data-choice-group]')) {
    const name = group.dataset.choiceGroup;
    const checked = group.querySelector('input[type="radio"]:checked');
    if (checked) choices[name] = checked.value;
  }
  return choices;
}

// ------------------------------------------------------------ undo journal

async function snapshotCoversForUndo() {
  const out = {};
  let files = [];
  try {
    files = await listAll();
  } catch {
    files = [];
  }
  for (const file of files) {
    if (!file.path.startsWith(`${org.COVER_DIR}/`)) continue;
    const bytes = await readBytes(org.COVER_DIR, file.name);
    if (bytes && bytes.byteLength) out[file.name] = backup.bytesToBase64(bytes);
  }
  return out;
}

async function buildUndoJournal(plan, preShas) {
  const lib = library();
  const preBooks = lib.toJSON().books;
  const intendedAddedShas = [];
  for (const entry of plan.preparedDoc.books || []) {
    if (!preShas.has(entry.sha256)) intendedAddedShas.push(entry.sha256);
  }
  let preNotesRaw = null;
  try {
    preNotesRaw = await readText('marginalia', 'notes.json');
  } catch {
    preNotesRaw = null;
  }
  let prePreferencesRaw = null;
  try {
    prePreferencesRaw = await readText('preferences', 'reading.json');
  } catch {
    prePreferencesRaw = null;
  }
  let preUiRaw = null;
  try {
    preUiRaw = await readText('ui', 'state.json');
  } catch {
    preUiRaw = null;
  }
  const preAnnotationDocs = {};
  try {
    let files = await listAll();
    for (const file of files) {
      if (!file.path.startsWith('annotations/') || !file.path.endsWith('.json')) continue;
      const raw = await readText('annotations', file.name);
      if (raw != null) preAnnotationDocs[file.name] = raw;
    }
  } catch {
    /* no annotation documents to preserve */
  }
  const preCovers = await snapshotCoversForUndo();
  return {
    format: backup.UNDO_FORMAT,
    version: 1,
    status: 'active',
    created_at: nowIso(),
    kind: plan.acceptedShas ? 'import' : 'import',
    import_date: restoreAnalysis && restoreAnalysis.exported_at ? restoreAnalysis.exported_at : '',
    preShas: [...preShas],
    preBooks,
    intendedAddedShas,
    preOrg: org.organisationJSON(),
    preMetadata: metadata.metadataDocument(),
    preHistory: history.historyDocument(),
    preNotesRaw,
    prePreferencesRaw,
    preUiRaw,
    preAnnotationDocs,
    preCovers,
  };
}

function restoreStageFocus(id) {
  const node = $(id);
  if (node && typeof node.focus === 'function') {
    try {
      node.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function showImportReceipt({ success, counts, analysis, failedParts, appliedParts, packageRejected }) {
  showRestoreStage('receipt');
  const heading = $('restore-receipt-heading');
  const body = $('restore-receipt');
  const undoBtn = $('restore-undo');
  const retryBtn = $('restore-retry');
  if (heading) heading.textContent = success ? 'Import complete' : 'Import partially applied';
  if (body) {
    body.textContent = '';
    const lines = [];
    if (success) {
      lines.push(backup.receiptLine(counts, analysis));
      if (analysis.kind === 'full') {
        lines.push(`Verified ${plural(analysis.digest.booksVerified, 'book fingerprint', 'book fingerprints')} (SHA-256) before applying.`);
      }
      if (analysis.history.doc && counts.historyNewSessions) {
        const extended = analysis.history.doc.started_at;
        if (extended) lines.push(`Reading history now begins ${formatDateShort(extended)}.`);
      }
      lines.push('The undo copy is kept on this device until you make another import.');
    } else {
      lines.push(
        `Applied: ${appliedParts && appliedParts.length ? appliedParts.join(', ') : 'nothing'}.`
      );
      if (failedParts && failedParts.length) {
        lines.push(`Not applied: ${failedParts.join('; ')}.`);
      }
      if (packageRejected && packageRejected.length) {
        lines.push(`${plural(packageRejected.length, 'book entry', 'book entries')} could not be saved.`);
      }
      lines.push('What was already applied remains safe, and the undo copy is still available so you can undo this import.');
    }
    for (const line of lines) body.append(makeEl('p', 'restore-receipt-line', line));
  }
  if (undoBtn) {
    undoBtn.hidden = false;
    const entryJournalAvailable = true;
    undoBtn.disabled = false;
   void entryJournalAvailable;
  }
  if (retryBtn) retryBtn.hidden = success;
  announce(success ? `Import complete. ${body ? body.textContent : ''}` : 'Import partially applied.');
  restoreStageFocus('restore-receipt-heading');
}

async function applyRestore() {
  if (restoreDialogBusy || !restoreAnalysis) return;
  const dialog = restoreDialog();
  restoreDialogBusy = true;
  const applyBtn = $('restore-apply');
  const cancelBtn = $('restore-cancel');
  const errNode = $('restore-apply-error');
  if (errNode) errNode.textContent = '';
  if (applyBtn) applyBtn.disabled = true;
  if (cancelBtn) cancelBtn.disabled = true;
  for (const radio of document.querySelectorAll('#restore-conflicts input[type="radio"]')) radio.disabled = true;
  const lib = library();
  try {
    const ctx = await snapshotLocal();
    const choices = collectChoices();
    const plan = backup.planBackup(restoreAnalysis, ctx, choices);
    restorePlan = plan;
    if (!plan.changed) {
      setRestoreProgress(plan.counts && plan.counts.hadDifferences ? 'No changes to apply with these choices.' : 'No changes needed.');
      showImportReceipt({
        success: true,
        counts: plan.counts,
        analysis: restoreAnalysis,
        failedParts: [],
        appliedParts: [],
        packageRejected: [],
      });
      const undoBtn = $('restore-undo');
      if (undoBtn) undoBtn.hidden = true;
      return;
    }
    const preShas = new Set(ctx.localBooks.map((b) => b && b.sha256).filter(Boolean));
    setRestoreProgress('Preparing the undo safety copy before writing anything…');
    let journal;
    try {
      journal = await buildUndoJournal(plan, preShas);
      await writeTextAtomic('backup', 'undo.json', JSON.stringify(journal));
    } catch {
      if (errNode) errNode.textContent = 'The undo safety copy could not be prepared, so nothing was changed. Your library is safe.';
      announce('Could not prepare the undo copy. Nothing was changed.');
      return;
    }

    const appliedParts = [];
    const failedParts = [];
    let packageRejected = [];

    // 1. custom cover assets (before any override points at them)
    if (plan.coversToWrite.size) {
      setRestoreProgress('Saving custom covers…');
      const failedCoverShas = new Set();
      for (const asset of plan.coversToWrite.values()) {
        if (!asset) continue;
        try {
          const has = await exists(org.COVER_DIR, asset.sha256);
          if (!has) {
            await writeStaged(
              org.COVER_DIR,
              asset.sha256,
              `cover-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.part`,
              asset.bytes,
              asset.sha256
            );
          }
        } catch {
          failedCoverShas.add(asset.sha256);
        }
      }
      if (failedCoverShas.size) {
        for (const entry of Object.values(plan.nextOrg.entries || {})) {
          if (entry && entry.coverOverride && failedCoverShas.has(entry.coverOverride.sha256)) entry.coverOverride = null;
        }
        failedParts.push(`${plural(failedCoverShas.size, 'custom cover', 'custom covers')} could not be saved; those books keep their current cover`);
      } else {
        appliedParts.push(plural(plan.coversToWrite.size, 'custom cover', 'custom covers'));
      }
    }

    // 2. book rows / reading data
    setRestoreProgress('Applying book files and reading data…');
    let importedRows = [];
    try {
      if (restoreAnalysis.kind === 'full' && plan.preparedDoc.books.length) {
        const result = await lib.importDocument(plan.preparedDoc);
        importedRows = Array.isArray(result.imported) ? result.imported : [];
        packageRejected = Array.isArray(result.rejected) ? result.rejected : [];
        if (packageRejected.length) {
          failedParts.push(`${plural(packageRejected.length, 'book entry', 'book entries')} could not be saved`);
        }
        appliedParts.push(plural(importedRows.length, 'book file or row', 'book files and rows'));
      }
      if (plan.rowUpdates.length) {
        for (const upd of plan.rowUpdates) {
          const row = lib.get(upd.sha) || upd.row;
          if (!row) continue;
          row.position = upd.position;
          row.annotations = upd.annotations;
          row.tags = upd.tags;
        }
        await lib.save();
        appliedParts.push(plural(plan.rowUpdates.length, 'updated book row', 'updated book rows'));
      }
    } catch {
      failedParts.push('book files or reading positions could not all be saved');
    }

    // 3. organisation (including overrides + cover references)
    setRestoreProgress('Applying organisation and book records…');
    const orgChangedActually = JSON.stringify(plan.nextOrg) !== JSON.stringify(ctx.org);
    if (orgChangedActually) {
      try {
        const result = await org.applyOrganisationDocument(plan.nextOrg);
        if (result && result.ok) appliedParts.push('organisation and book-record edits');
        else failedParts.push('organisation details could not be saved');
      } catch {
        failedParts.push('organisation details could not be saved');
      }
    }
    if (plan.metaChanged && JSON.stringify(plan.nextMeta) !== JSON.stringify(ctx.metadata)) {
      try {
        const result = await metadata.applyMetadataDocument(plan.nextMeta);
        if (result && result.ok) appliedParts.push('book-detail cache');
        else failedParts.push('book-detail cache could not be saved');
      } catch {
        failedParts.push('book-detail cache could not be saved');
      }
    }
    if (plan.historyPlan.changed) {
      try {
        const result = await history.replaceHistoryDocument(plan.historyPlan.doc, { rollback: true });
        if (result && result.ok) appliedParts.push('reading history');
        else failedParts.push('reading history could not be saved');
      } catch {
        failedParts.push('reading history could not be saved');
      }
    }
    if (plan.prefsChanged && plan.nextPreferences) {
      try {
        const out = { ...plan.nextPreferences };
        if (!(Number(out.schema_version) >= 2)) out.schema_version = 2;
        await writeTextAtomic('preferences', 'reading.json', JSON.stringify(out));
        appliedParts.push('reading preferences');
      } catch {
        failedParts.push('reading preferences could not be saved');
      }
    }
    if (plan.uiChanged && plan.nextUi) {
      try {
        const out = { ...plan.nextUi };
        if (!(Number(out.schema_version) >= 2)) out.schema_version = 2;
        await writeTextAtomic('ui', 'state.json', JSON.stringify(out));
        appliedParts.push('saved view state');
      } catch {
        failedParts.push('saved view state could not be saved');
      }
    }
    if (plan.annotationDocsToWrite && plan.annotationDocsToWrite.size) {
      try {
        for (const [key, doc] of plan.annotationDocsToWrite) {
          const name = String(key).endsWith('.json') ? String(key) : `${key}.json`;
          const annotationDoc = { ...doc };
          if (!(Number(annotationDoc.schema_version) >= 2)) annotationDoc.schema_version = 2;
          await writeTextAtomic('annotations', name, JSON.stringify(annotationDoc));
        }
        appliedParts.push(plural(plan.annotationDocsToWrite.size, 'annotation document', 'annotation documents'));
      } catch {
        failedParts.push('annotation documents could not all be saved');
      }
    }
    if (plan.acceptedNotes.length) {
      setRestoreProgress('Adding notes…');
      try {
        const result = await importLiveNotes(plan.acceptedNotes);
        appliedParts.push(plural(plan.acceptedNotes.length, 'note', 'notes'));
        if (result && result.skipped) failedParts.push(`${plural(result.skipped, 'note', 'notes')} could not be added`);
      } catch {
        failedParts.push('notes could not all be added');
      }
    }

    try {
      await trash.clearTrashForShelf(lib.books.map((b) => b && b.sha256).filter(Boolean));
    } catch {
      /* stale kept-copy cleanup is best effort */
    }
    try {
      window.dispatchEvent(new CustomEvent('gutter:shelf-changed', { detail: { books: lib.books.length } }));
      window.dispatchEvent(new CustomEvent('gutter:library-ready', { detail: { books: lib.books.length } }));
    } catch {
      /* ignore */
    }
    try {
      if (typeof globalThis.__gutterShelf === 'function') await globalThis.__gutterShelf();
    } catch {
      /* the next view render shows the stored rows */
    }
    refreshAll();
    try {
      window.dispatchEvent(new CustomEvent('gutter:shelf-changed', { detail: { books: lib.books.length } }));
    } catch {
      /* the next view render shows the changed shelf */
    }
    try {
      window.dispatchEvent(new CustomEvent('gutter:library-ready', { detail: { books: lib.books.length } }));
    } catch {
      /* ignore */
    }

    const preSet = new Set(journal.preShas);
    const newAdded = importedRows.filter((r) => r && !preSet.has(r.sha256)).length;
    const existingImported = importedRows.filter((r) => r && preSet.has(r.sha256)).length;
    const counts = {
      ...plan.counts,
      newBooks: restoreAnalysis.kind === 'full' ? newAdded : 0,
      updatedBooks: existingImported + plan.rowUpdates.length,
    };
    const success = failedParts.length === 0 && packageRejected.length === 0;
    setRestoreProgress('');
    showImportReceipt({
      success,
      counts,
      analysis: restoreAnalysis,
      failedParts,
      appliedParts,
      packageRejected,
    });
  } catch {
    if (errNode) errNode.textContent = 'The import could not be completed. What was already applied remains safe; use Undo or review the file again.';
  } finally {
    restoreDialogBusy = false;
    if (applyBtn) applyBtn.disabled = false;
    if (cancelBtn) cancelBtn.disabled = false;
    for (const radio of document.querySelectorAll('#restore-conflicts input[type="radio"]')) radio.disabled = false;
    if (dialog) dialog.setAttribute('aria-busy', 'false');
  }
}

// --------------------------------------------------------------------- undo

async function startUndoConfirm() {
  const entry = await readUndoJournal();
  showRestoreStage('undo');
  const heading = $('undo-confirm-heading');
  const text = $('undo-confirm-text');
  const progress = $('undo-progress');
  const result = $('undo-result');
  const confirm = $('undo-confirm');
  const cancel = $('undo-cancel');
  const done = $('undo-done');
  if (progress) progress.textContent = '';
  if (result) {
    result.hidden = true;
    result.textContent = '';
  }
  if (done) done.hidden = true;
  if (heading) heading.textContent = 'Undo last import';
  if (!entry) {
    if (text) text.textContent = 'There is no import to undo on this device.';
    if (confirm) confirm.hidden = true;
    if (cancel) cancel.hidden = true;
    if (done) done.hidden = false;
    restoreStageFocus('undo-confirm-heading');
    return;
  }
  const { doc, expired } = entry;
  if (doc.status === 'used') {
    if (text) text.textContent = `That import was already undone${doc.used_at ? ` on ${formatDateTime(doc.used_at)}` : ''}. There is nothing left to undo for it.`;
    if (confirm) confirm.hidden = true;
    if (cancel) cancel.hidden = true;
    if (done) done.hidden = false;
    restoreStageFocus('undo-confirm-heading');
    return;
  }
  if (expired) {
    if (text) text.textContent = `The undo copy from ${formatDateTime(doc.created_at)} has expired, so it can no longer be used.`;
    if (confirm) confirm.hidden = true;
    if (cancel) cancel.hidden = true;
    if (done) done.hidden = false;
    restoreStageFocus('undo-confirm-heading');
    return;
  }
  if (text) {
    text.textContent = `Undo the last import from ${formatDateTime(doc.created_at)}? This restores this device to the state before that import and removes books that import added.`;
  }
  if (confirm) confirm.hidden = false;
  if (cancel) cancel.hidden = false;
  restoreStageFocus('undo-confirm');
}

async function performUndo() {
  if (restoreDialogBusy) return;
  const entry = await readUndoJournal();
  if (!entry || entry.doc.status !== 'active' || entry.expired) {
    await startUndoConfirm();
    return;
  }
  const journal = entry.doc;
  const lib = library();
  restoreDialogBusy = true;
  const confirmBtn = $('undo-confirm');
  const cancelBtn = $('undo-cancel');
  const progress = $('undo-progress');
  const resultHost = $('undo-result');
  const doneBtn = $('undo-done');
  if (confirmBtn) confirmBtn.disabled = true;
  if (cancelBtn) cancelBtn.disabled = true;
  const problems = [];
  try {
    if (progress) progress.textContent = 'Restoring this device to before the import…';
    const preShas = new Set(Array.isArray(journal.preShas) ? journal.preShas : []);
    const intendedAdded = new Set(Array.isArray(journal.intendedAddedShas) ? journal.intendedAddedShas : []);
    // Move books added by the import to Recently removed (recoverable, with
    // their bytes and reader data kept) instead of hard-deleting them.
    for (const sha of intendedAdded) {
      if (preShas.has(sha)) continue;
      if (!lib.get(sha)) continue;
      try {
        const moved = await trash.moveToTrash(sha, { source: 'import-undo' });
        if (!moved || !moved.ok) {
          problems.push('A book added by the import could not be moved to Recently removed.');
        }
      } catch {
        problems.push('A book added by the import could not be moved to Recently removed.');
      }
    }
    // restore pre-existing rows and keep books added after the import
    const preBooks = Array.isArray(journal.preBooks) ? journal.preBooks : [];
    const preMap = new Map(preBooks.filter((b) => b && b.sha256).map((b) => [b.sha256, b]));
    for (const b of preBooks) {
      if (!b || !b.sha256) continue;
      let verified = false;
      try {
        const bytes = await readBytes('books', b.sha256);
        verified = Boolean(bytes && (await sha256Hex(bytes)) === b.sha256);
      } catch {
        verified = false;
      }
      if (!verified) {
        problems.push(`The stored file for “${b.title || 'a book'}” could not be verified since the import; its row was restored but the file may be missing or changed.`);
      }
    }
    const currentRows = Array.isArray(lib.books) ? lib.books.slice() : [];
    const keptExtra = currentRows.filter((r) => r && !preMap.has(r.sha256) && !intendedAdded.has(r.sha256));
    lib.books = [...preBooks.map((b) => JSON.parse(JSON.stringify(b))), ...keptExtra];
    try {
      await lib.save();
    } catch {
      problems.push('The reading rows could not be saved while undoing.');
    }

    // restore custom covers
    try {
      const preCovers = journal.preCovers && typeof journal.preCovers === 'object' ? journal.preCovers : {};
      const current = await listAll();
      for (const file of current) {
        if (!file.path.startsWith(`${org.COVER_DIR}/`)) continue;
        if (Object.prototype.hasOwnProperty.call(preCovers, file.name)) continue;
        await remove(org.COVER_DIR, file.name);
      }
      for (const [sha, b64] of Object.entries(preCovers)) {
        const bytes = backup.base64ToBytes(b64);
        if (!bytes) continue;
        try {
          const has = await exists(org.COVER_DIR, sha);
          const ok = has && (await sha256Hex(await readBytes(org.COVER_DIR, sha))) === sha;
          if (!ok) {
            if (has) await remove(org.COVER_DIR, sha);
            await writeStaged(org.COVER_DIR, sha, `undo-cover-${Date.now()}.part`, bytes, sha);
          }
        } catch {
          problems.push('A custom cover could not be restored.');
        }
      }
    } catch {
      problems.push('Custom cover files could not all be restored.');
    }

    // restore docs
    try {
      const r = await org.applyOrganisationDocument(journal.preOrg || {});
      if (r && !r.ok) problems.push('Organisation details could not be fully restored.');
    } catch {
      problems.push('Organisation details could not be fully restored.');
    }
    try {
      const r = await metadata.applyMetadataDocument(journal.preMetadata || {});
      if (r && !r.ok) problems.push('Book-detail records could not be fully restored.');
    } catch {
      problems.push('Book-detail records could not be fully restored.');
    }
    try {
      const r = await history.replaceHistoryDocument(journal.preHistory || {}, { rollback: true });
      if (r && !r.ok) problems.push('Reading history could not be fully restored.');
    } catch {
      problems.push('Reading history could not be fully restored.');
    }
    let notesChanged = false;
    try {
      let currentRaw = null;
      try {
        currentRaw = await readText('marginalia', 'notes.json');
      } catch {
        currentRaw = null;
      }
      const targetRaw = journal.preNotesRaw == null ? null : String(journal.preNotesRaw);
      notesChanged = currentRaw !== targetRaw;
      if (targetRaw == null) await removeManagedDoc('marginalia', 'notes.json');
      else await writeTextAtomic('marginalia', 'notes.json', targetRaw);
    } catch {
      problems.push('Notes could not be fully restored.');
    }

    // restore reading preferences and UI state exactly
    try {
      const targetPrefs = journal.prePreferencesRaw == null ? null : String(journal.prePreferencesRaw);
      if (targetPrefs == null) await removeManagedDoc('preferences', 'reading.json');
      else await writeTextAtomic('preferences', 'reading.json', targetPrefs);
    } catch {
      problems.push('Reading preferences could not be fully restored.');
    }
    try {
      const targetUi = journal.preUiRaw == null ? null : String(journal.preUiRaw);
      if (targetUi == null) await removeManagedDoc('ui', 'state.json');
      else await writeTextAtomic('ui', 'state.json', targetUi);
    } catch {
      problems.push('Saved view state could not be fully restored.');
    }
    // restore annotation documents
    try {
      const preAnn = journal.preAnnotationDocs && typeof journal.preAnnotationDocs === 'object' ? journal.preAnnotationDocs : {};
      let files = [];
      try {
        files = await listAll();
      } catch {
        files = [];
      }
      for (const file of files) {
        if (!file.path.startsWith('annotations/') || !file.path.endsWith('.json')) continue;
        if (!Object.prototype.hasOwnProperty.call(preAnn, file.name)) {
          await removeManagedDoc('annotations', file.name);
        }
      }
      for (const [name, raw] of Object.entries(preAnn)) {
        await writeTextAtomic('annotations', name, String(raw));
      }
    } catch {
      problems.push('Annotation documents could not all be restored.');
    }

    // single-use journal
    try {
      await writeTextAtomic(
        'backup',
        'undo.json',
        JSON.stringify({
          format: backup.UNDO_FORMAT,
          version: 1,
          status: 'used',
          created_at: journal.created_at,
          used_at: nowIso(),
        })
      );
    } catch {
      /* the restored state is still the important thing */
    }

    try {
      if (typeof globalThis.__gutterShelf === 'function') await globalThis.__gutterShelf();
    } catch {
      /* next render shows the restored rows */
    }
    refreshAll();
    try {
      window.dispatchEvent(new CustomEvent('gutter:shelf-changed', { detail: { books: lib.books.length } }));
    } catch {
      /* the next view render shows the restored shelf */
    }
    try {
      window.dispatchEvent(new CustomEvent('gutter:library-ready', { detail: { books: lib.books.length } }));
    } catch {
      /* ignore */
    }

    const summary = problems.length
      ? `Undo finished with ${plural(problems.length, 'notice', 'notices')}: ${problems.join(' ')}`
      : `Undid the last import from ${formatDateTime(journal.created_at)}. This device is back to how it was before that import.`;
    if (notesChanged && typeof window !== 'undefined' && window.__gutterNotes) {
      try {
        sessionStorage.setItem('gutter.afterReloadNotice', summary);
        sessionStorage.setItem('gutter.afterReloadView', 'settings');
      } catch {
        /* no session storage: carry on without reloading */
      }
      if (progress) progress.textContent = summary;
      window.location.reload();
      return;
    }
    if (progress) progress.textContent = '';
    if (resultHost) {
      resultHost.textContent = '';
      resultHost.append(makeEl('p', 'restore-receipt-line', summary));
      resultHost.hidden = false;
    }
    if (confirmBtn) confirmBtn.hidden = true;
    if (cancelBtn) cancelBtn.hidden = true;
    if (doneBtn) doneBtn.hidden = false;
    say(summary);
    announce('Undo complete.');
    restoreStageFocus('undo-confirm-heading');
    // Return to Settings so the restored library and its status are usable
    // straight away; the summary is also in the Library & data status line.
    restoreDialogBusy = false;
    closeRestoreDialog(false);
    const back = $('undo-last') || $('settings-heading');
    if (back && typeof back.focus === 'function') {
      try {
        back.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
  } catch {
    if (progress) progress.textContent = 'Undo could not be completed. Nothing further was changed; check Settings for the current state.';
  } finally {
    restoreDialogBusy = false;
    if (confirmBtn) confirmBtn.disabled = false;
    if (cancelBtn) cancelBtn.disabled = false;
    await updateUndoPanel();
  }
}

async function openUndoFromSettings() {
  const trigger = $('undo-last');
  openRestoreDialog(trigger);
  restoreOpeningFromUndo = true;
  await startUndoConfirm();
}

// ------------------------------------------------------------------- verify

function stripRawFingerprints(text) {
  return String(text || '')
    .replace(/[a-f0-9]{64}/gi, '')
    .replace(/\b[a-f0-9]{16,}\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function ownedDocLabel(path) {
  const p = String(path || '');
  if (p === 'index/library.json') return 'library catalogue';
  if (p === 'marginalia/notes.json') return 'notes';
  if (p === 'marginalia/sync-state.json') return 'sync state';
  if (p === 'organisation/state.json') return 'organisation details';
  if (p === 'metadata/records.json') return 'book details';
  if (p === 'reading/state.json') return 'reading history';
  if (p === 'preferences/reading.json') return 'reading settings';
  if (p === 'ui/state.json') return 'shelf and display state';
  if (p.startsWith('annotations/')) return 'annotation documents';
  return 'saved data';
}

function safeTitleFor(problem, lib, sha) {
  const raw = problem && typeof problem.title === 'string' ? problem.title.trim() : '';
  if (raw && !/^[a-f0-9]{64}$/i.test(raw) && !/[\\/]/.test(raw)) return raw;
  if (lib && sha) {
    const row = typeof lib.get === 'function' ? lib.get(sha) : null;
    if (row && row.title && !/^[a-f0-9]{64}$/i.test(row.title)) return row.title;
  }
  return null;
}

async function ownedDocIsReadable(path) {
  const clean = String(path || '').replace(/^\/+|\/+$/g, '');
  const at = clean.lastIndexOf('/');
  if (at < 0) return { exists: false };
  const dir = clean.slice(0, at);
  const name = clean.slice(at + 1);
  let bytes = null;
  try {
    bytes = await readBytes(dir, name);
  } catch {
    bytes = null;
  }
  if (!bytes) return { exists: false };
  let parsed = null;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8').decode(bytes));
  } catch {
    return { exists: true, damaged: true, bytes, reason: 'unreadable JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { exists: true, damaged: true, bytes, reason: 'not a JSON object' };
  }
  if (Number.isFinite(Number(parsed.schema_version)) && Number(parsed.schema_version) > 2) {
    return { exists: true, damaged: false, future: true, bytes };
  }
  return { exists: true, damaged: false, bytes, json: parsed };
}

async function verifyLibraryReport() {
  const lib = library();
  const findings = [];
  const seen = new Set();
  const add = (key, text) => {
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(stripRawFingerprints(text));
  };

  let baseProblems = [];
  try {
    baseProblems = await lib.verify();
  } catch {
    baseProblems = [{ sha: null, title: null, reason: 'verify could not finish' }];
  }
  let storeProblems = [];
  try {
    const store = await verifyStore();
    storeProblems = Array.isArray(store.problems) ? store.problems : [];
  } catch {
    storeProblems = [];
  }

  for (const problem of baseProblems || []) {
    const reason = String((problem && problem.reason) || '');
    const sha = problem && problem.sha ? String(problem.sha) : null;
    const title = safeTitleFor(problem, lib, sha);
    const named = title ? `“${title}”` : 'A stored book';
    if (/unlisted book file/i.test(reason)) {
      add(`orphan:book:${sha || ''}`, title
        ? `${named}: an orphan (unlisted) stored book file is not in the library catalogue.`
        : 'An orphan (unlisted) stored book file is not in the library catalogue.');
    } else if (/missing book file/i.test(reason)) {
      add(`book:${sha || ''}`, `${named}: the stored book file is missing from this device.`);
    } else if (/book file/i.test(reason) || /^SHA-256 mismatch/i.test(reason)) {
      add(`book:${sha || ''}`, `${named}: the stored book file failed its checksum check and does not match its fingerprint.`);
    } else if (/cover/i.test(reason)) {
      add(`cover:${sha || reason}`, `${named}: a cover file failed its checksum or is missing.`);
    } else if (/^index/i.test(reason)) {
      add('index', 'The library index did not pass its checksum check.');
    } else if (/^document /i.test(reason)) {
      const m = reason.match(/^document\s+([^\s]+)/i);
      const path = m ? m[1] : '';
      const label = ownedDocLabel(path);
      add(`doc:${path}`, `Saved ${label} (an owned document) is damaged or does not match its saved checksum.`);
    } else if (/organisation document/i.test(reason)) {
      add('doc:organisation', 'Saved organisation details (an owned document) are damaged and could not be read.');
    } else if (title) {
      add(`${reason}:${sha || title}`, `${named}: ${reason}.`);
    } else {
      add(`${reason}`, `A stored item did not pass verification: ${reason}.`);
    }
  }

  for (const problem of storeProblems || []) {
    const path = String((problem && problem.path) || '');
    const reason = String((problem && problem.reason) || '');
    if (!path) continue;
    if (path.startsWith('trash/')) {
      // Recently removed is checked below through its own journal/payload
      // verification so it is reported plainly and never as an owned doc.
      continue;
    }
    if (path.startsWith('books/')) {
      const sha = path.slice('books/'.length);
      const title = safeTitleFor({ sha, title: null }, lib, sha);
      const named = title ? `“${title}”` : 'A stored book';
      add(`book:${sha}`, `${named}: the stored book file failed its fixity check (${reason}).`);
    } else if (path.startsWith('custom-covers/') || path.startsWith('covers/')) {
      const sha = path.slice(path.indexOf('/') + 1);
      let title = null;
      try {
        const rawOrg = await readJsonDoc('organisation', 'state.json');
        for (const [bookSha, entry] of Object.entries((rawOrg && rawOrg.entries) || {})) {
          if (entry && entry.coverOverride && entry.coverOverride.sha256 === sha) {
            title = safeTitleFor({ title: null }, lib, bookSha);
            break;
          }
        }
      } catch {
        title = null;
      }
      const named = title ? `“${title}”` : 'A stored cover';
      add(`cover:${path}`, `${named}: a cover file failed its checksum check or is missing.`);
    } else if (path === 'index/library.json') {
      add('index', 'The library index did not pass its checksum check.');
    } else if (path.startsWith('quarantine/')) {
      add(`quarantine:${path}`, `A quarantined item was set aside and kept unchanged.`);
    } else {
      const label = ownedDocLabel(path);
      add(`doc:${path}`, `Saved ${label} (an owned document) is damaged or does not match its saved checksum.`);
    }
  }

  // Quarantined items kept aside are reported plainly, never hidden.
  let quarantineCount = 0;
  try {
    const files = await listAll();
    quarantineCount = files.filter((f) => f.path.startsWith('quarantine/')).length;
  } catch {
    quarantineCount = 0;
  }
  if (quarantineCount > 0) {
    add(
      'quarantine',
      `${plural(quarantineCount, 'quarantined item', 'quarantined items')} ${quarantineCount === 1 ? 'is' : 'are'} set aside in quarantine and kept unchanged.`
    );
  }

  // Recently removed kept copies are verified separately, always read-only.
  try {
    const trashFindings = await trash.verifyTrashFindings();
    trashFindings.forEach((text, i) => add(`trash:${i}`, text));
  } catch {
    /* trash verification never blocks the rest of verify */
  }

  return { findings, quarantineCount };
}

let verifyBusy = false;

async function verifyLibrary() {
  const lib = library();
  const host = $('verify-result');
  const button = $('verify-button');
  if (!lib || !host || verifyBusy) return;
  verifyBusy = true;
  const hadFocusOnButton = Boolean(button && document.activeElement === button);
  if (hadFocusOnButton) {
    if (!host.hasAttribute('tabindex')) host.setAttribute('tabindex', '-1');
    try {
      host.focus({ preventScroll: true });
    } catch {
      /* the button remains reachable after verification */
    }
  }
  if (button) button.disabled = true;
  host.setAttribute('aria-busy', 'true');
  host.textContent = '';
  const working = document.createElement('p');
  working.className = 'verify-working';
  working.textContent = 'Checking the index, every stored book file, covers, owned documents, Recently removed kept copies and quarantine…';
  host.append(working);
  announce('Checking the library.');
  try {
    const { findings } = await verifyLibraryReport();
    host.textContent = '';
    if (!findings.length) {
      const n = lib.books.length;
      const p = document.createElement('p');
      p.className = 'verify-ok';
      p.textContent = `Library verified: ${plural(n, 'book', 'books')}, every stored book file, cover, owned document and the index are intact. No problems found. Nothing was deleted.`;
      host.append(p);
      announce(p.textContent);
      return;
    }
    const p = document.createElement('p');
    p.className = 'verify-problem';
    p.textContent = `Verification found ${plural(findings.length, 'problem', 'problems')}. Nothing was deleted; verification only reports and never repairs or rewrites stored files.`;
    const list = document.createElement('ul');
    list.className = 'verify-list';
    for (const finding of findings.slice(0, 60)) {
      const li = document.createElement('li');
      li.textContent = finding;
      list.append(li);
    }
    if (findings.length > 60) {
      const li = document.createElement('li');
      li.textContent = `…and ${plural(findings.length - 60, 'more problem', 'more problems')}.`;
      list.append(li);
    }
    host.append(p, list);
    announce(`${plural(findings.length, 'problem', 'problems')} found when verifying the library. Nothing was deleted.`);
  } catch {
    host.textContent = '';
    const p = document.createElement('p');
    p.className = 'verify-problem';
    p.textContent = 'The library could not be checked right now. Your books were not changed; try again.';
    host.append(p);
    announce(p.textContent);
  } finally {
    verifyBusy = false;
    host.removeAttribute('aria-busy');
    if (button) button.disabled = false;
    const active = document.activeElement;
    const lostToBody = !active || active === document.body || active === document.documentElement;
    if (lostToBody && hadFocusOnButton) {
      const target = host && host.isConnected ? host : button;
      if (target && typeof target.focus === 'function') {
        if (target === host && !host.hasAttribute('tabindex')) host.setAttribute('tabindex', '-1');
        try {
          target.focus({ preventScroll: true });
        } catch {
          /* the verify controls stay keyboard reachable */
        }
      }
    }
  }
}

// ---------------------------------------------------------- explicit recovery

let recoverReturn = null;
let recoverBusy = false;

function safeQuarantineName(path, sha12) {
  return `${String(path).replace(/[^A-Za-z0-9._-]/g, '_')}.${sha12}.bin`;
}

function openRecoverDialog(trigger) {
  const dialog = $('recover-dialog');
  if (!dialog) return;
  recoverReturn = trigger || document.activeElement || $('recover-button');
  const status = $('recover-status');
  if (status) status.textContent = '';
  dialog.hidden = false;
  lockBackground('recover');
  const heading = $('recover-heading');
  if (heading && typeof heading.focus === 'function') {
    try {
      if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
      heading.focus({ preventScroll: true });
    } catch {
      /* the dialog stays keyboard reachable */
    }
  }
}

function closeRecoverDialog(returnFocus = true) {
  const dialog = $('recover-dialog');
  if (!dialog || dialog.hidden) return;
  dialog.hidden = true;
  unlockBackground('recover');
  if (!returnFocus) return;
  const target = recoverReturn && document.contains(recoverReturn) ? recoverReturn : $('recover-button');
  recoverReturn = null;
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

async function performRecovery() {
  if (recoverBusy) return;
  recoverBusy = true;
  const confirm = $('recover-confirm');
  const cancel = $('recover-cancel');
  const status = $('recover-status');
  const host = $('verify-result');
  if (confirm) confirm.disabled = true;
  if (cancel) cancel.disabled = true;
  try {
    if (status) status.textContent = 'Checking damaged saved documents and keeping safe copies…';
    let journalPresent = false;
    try {
      const rawJournal = await readText('.store', 'journal.json');
      journalPresent = Boolean(rawJournal && rawJournal.trim());
    } catch {
      journalPresent = false;
    }
    if (journalPresent) {
      try {
        await recoverStore();
      } catch {
        /* recovery is best effort and never deletes anything */
      }
    }
    const managedPaths = new Set([
      'index/library.json',
      'marginalia/notes.json',
      'marginalia/sync-state.json',
      'organisation/state.json',
      'metadata/records.json',
      'reading/state.json',
      'preferences/reading.json',
      'ui/state.json',
    ]);
    try {
      const files = await listAll();
      for (const file of files) {
        if (file.path.startsWith('annotations/') && file.path.endsWith('.json')) managedPaths.add(file.path);
      }
    } catch {
      /* exact registered paths are still checked */
    }
    const copied = [];
    for (const path of [...managedPaths].sort()) {
      const info = await ownedDocIsReadable(path);
      if (!info.exists || !info.damaged || !info.bytes) continue;
      const sha = await sha256Hex(info.bytes);
      const baseName = safeQuarantineName(path, sha.slice(0, 12));
      let chosen = baseName;
      let suffix = 1;
      while (true) {
        let existing = null;
        try {
          existing = await readBytes('quarantine', chosen);
        } catch {
          existing = null;
        }
        if (!existing) break;
        if (existing.length === info.bytes.length && existing.every((b, i) => b === info.bytes[i])) {
          chosen = null;
          break;
        }
        suffix += 1;
        chosen = `${baseName.replace(/\.bin$/, '')}-${suffix}.bin`;
      }
      if (chosen) {
        await writeStaged('quarantine', chosen, `recover-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.part`, info.bytes);
      }
      copied.push({ path, label: ownedDocLabel(path) });
    }
    const labels = [...new Set(copied.map((c) => c.label))];
    const text = copied.length
      ? `Recovery finished. ${plural(copied.length, 'damaged saved document', 'damaged saved documents')} (${labels.join(', ')}) ${copied.length === 1 ? 'was' : 'were'} kept exactly as they were and a safe copy was kept in quarantine. Nothing was deleted. Stored book files, covers, unlisted files and previously quarantined bytes were left unchanged, and the library is still usable.`
      : 'Recovery finished. No damaged saved documents needed to be set aside. Stored book files, covers, unlisted files and previously quarantined bytes were left unchanged; nothing was deleted, and the library is still usable.';
    if (host) {
      host.textContent = '';
      const p = document.createElement('p');
      p.className = 'verify-ok';
      p.textContent = text;
      host.append(p);
    }
    if (status) status.textContent = text;
    say(text);
    announce(text);
    closeRecoverDialog(true);
    try {
      sessionStorage.setItem('gutter.afterReloadNotice', text);
    } catch {
      /* ignore */
    }
  } catch {
    const text = 'Recovery could not finish. Nothing was deleted; stored files and quarantined copies were left unchanged.';
    if (status) status.textContent = text;
    if (host) host.textContent = text;
    announce(text);
  } finally {
    recoverBusy = false;
    if (confirm) confirm.disabled = false;
    if (cancel) cancel.disabled = false;
  }
}

// ------------------------------------------------------- recently removed

let recentlyMessage = '';
let recentlyBusy = false;
let purgeReturn = null;
let purgeTarget = null;
let purgeBusy = false;

function announceMessage(text) {
  announce(text);
}

function lockPurgeBackground(locked) {
  try {
    const a11y = window.__gutterA11y;
    if (!a11y) return;
    const nodes = [$('main'), $('site-header'), document.querySelector('.skip')].filter(Boolean);
    if (locked) a11y.lockBackground('purge', nodes);
    else a11y.unlockBackground('purge');
  } catch {
    /* focus trap still keeps the dialog usable */
  }
}

function panelOpen() {
  const panel = $('recently-removed-panel');
  return Boolean(panel && !panel.hidden);
}

function recentPanelTitle(entry) {
  return trash.entryTitle(entry);
}

function recentPanelAuthor(entry) {
  return trash.entryAuthor(entry);
}

async function renderRecentlyRemoved() {
  const opener = $('recently-removed-open');
  const panel = $('recently-removed-panel');
  const list = $('recently-removed-list');
  const heading = $('recently-removed-heading');
  const messageNode = $('recently-removed-message');
  const deleteAll = $('recently-removed-delete-all');
  let entries = [];
  try {
    entries = await trash.getTrashEntries();
  } catch {
    entries = [];
  }
  if (opener) {
    opener.textContent = entries.length ? `Recently removed (${entries.length})` : 'Recently removed';
    opener.setAttribute('aria-expanded', panelOpen() ? 'true' : 'false');
  }
  if (!panel || panel.hidden) return entries;
  if (heading) heading.textContent = entries.length ? `Recently removed (${entries.length})` : 'Recently removed';
  if (messageNode) messageNode.textContent = recentlyMessage || '';
  if (deleteAll) {
    deleteAll.hidden = entries.length <= 1;
    deleteAll.textContent = entries.length > 1 ? `Delete all permanently…` : 'Delete all permanently…';
  }
  if (!list) return entries;
  list.textContent = '';
  if (!entries.length) {
    const empty = document.createElement('p');
    empty.className = 'recently-removed-empty';
    empty.textContent =
      'Nothing is waiting in Recently removed. Removing a book keeps a recoverable copy here so you can restore it later.';
    list.append(empty);
    return entries;
  }
  for (const entry of entries) {
    const sha = entry && typeof entry.sha256 === 'string' ? entry.sha256 : '';
    if (!sha) continue;
    const title = recentPanelTitle(entry);
    const author = recentPanelAuthor(entry);
    const row = document.createElement('article');
    row.className = 'trash-row';
    row.dataset.trashSha = sha;

    const head = document.createElement('div');
    head.className = 'trash-row-head';
    const titleNode = document.createElement('strong');
    titleNode.className = 'trash-title';
    titleNode.textContent = title;
    const authorNode = document.createElement('span');
    authorNode.className = 'trash-author';
    authorNode.textContent = author;
    head.append(titleNode, authorNode);

    const meta = document.createElement('p');
    meta.className = 'trash-meta';
    const when = formatDateTime(entry.removed_at);
    const source = document.createElement('span');
    source.className = 'trash-source';
    source.textContent = trash.sourceLabel(entry.source);
    meta.append(source);
    if (when) meta.append(document.createTextNode(` · ${when}`));

    const keeps = document.createElement('p');
    keeps.className = 'trash-keeps';
    keeps.textContent = 'Keeps: book file, details, cover, marks and notes, place, bookmarks.';

    const actions = document.createElement('div');
    actions.className = 'trash-row-actions';
    const restoreBtn = document.createElement('button');
    restoreBtn.type = 'button';
    restoreBtn.className = 'trash-restore';
    restoreBtn.textContent = 'Restore';
    restoreBtn.addEventListener('click', () => {
      restoreRecentlyRemoved(sha).catch(() => {});
    });
    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'trash-delete';
    deleteBtn.textContent = 'Delete permanently…';
    deleteBtn.addEventListener('click', () => openPurgeDialog({ mode: 'one', sha, title }, deleteBtn));
    actions.append(restoreBtn, deleteBtn);

    row.append(head, meta, keeps, actions);
    list.append(row);
  }
  return entries;
}

async function restoreRecentlyRemoved(sha) {
  if (recentlyBusy) return;
  recentlyBusy = true;
  recentlyMessage = 'Checking the kept files before restoring…';
  try {
    await renderRecentlyRemoved();
  } catch {
    /* the action still runs */
  }
  let result;
  try {
    result = await trash.restoreEntry(sha);
  } catch {
    result = { ok: false, message: 'That kept copy could not be restored. Nothing was changed.' };
  }
  if (!result || !result.ok) {
    recentlyMessage = (result && result.message) || 'That kept copy could not be restored. Nothing was changed.';
    announceMessage(recentlyMessage);
    recentlyBusy = false;
    await renderRecentlyRemoved().catch(() => {});
    focusRecentlyHeading();
    return;
  }
  try {
    await notifyBookRestored({ sha256: sha, title: result.title, author: result.author });
  } catch {
    /* the restore is safe locally; the next successful sync queues the add */
  }
  recentlyMessage = `Restored “${result.title}”.`;
  announceMessage(`Restored “${result.title}”.`);
  try {
    window.dispatchEvent(new CustomEvent('gutter:shelf-changed', { detail: { books: library() ? library().books.length : 0 } }));
    window.dispatchEvent(new CustomEvent('gutter:library-ready', { detail: { books: library() ? library().books.length : 0 } }));
  } catch {
    /* ignore */
  }
  try {
    if (typeof globalThis.__gutterShelf === 'function') await globalThis.__gutterShelf();
  } catch {
    /* next view render shows the restored book */
  }
  refreshAll();
  recentlyBusy = false;
  await renderRecentlyRemoved().catch(() => {});
  focusRecentlyHeading();
}

function focusRecentlyHeading() {
  const target = $('recently-removed-heading') || $('recently-removed-open');
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* the panel remains reachable by Tab */
    }
  }
}

function openRecentlyRemovedPanel(trigger) {
  const panel = $('recently-removed-panel');
  const opener = $('recently-removed-open');
  if (!panel) return;
  recentlyMessage = '';
  panel.hidden = false;
  if (opener) opener.setAttribute('aria-expanded', 'true');
  renderRecentlyRemoved()
    .catch(() => {})
    .then(() => focusRecentlyHeading());
  void trigger;
}

function closeRecentlyRemovedPanel(returnFocus = true) {
  const panel = $('recently-removed-panel');
  const opener = $('recently-removed-open');
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  if (opener) {
    opener.setAttribute('aria-expanded', 'false');
    if (returnFocus && typeof opener.focus === 'function') {
      try {
        opener.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
  }
}

function openPurgeDialog(target, trigger) {
  const dialog = $('purge-dialog');
  if (!dialog) return;
  purgeReturn = trigger || document.activeElement;
  purgeTarget = target;
  const heading = $('purge-heading');
  const text = $('purge-text');
  const status = $('purge-status');
  const confirm = $('purge-confirm');
  const one = target && target.mode === 'one';
  if (heading) {
    heading.textContent = one
      ? `Delete “${target.title}” permanently?`
      : `Delete all ${target && target.count ? target.count : ''} kept copies permanently?`.replace(/\s+/g, ' ');
  }
  if (text) {
    text.textContent = one
      ? 'This removes the kept copy on this device and frees its space. Backup files you made and the copy in your configured sync storage are not changed.'
      : 'This removes the kept copies on this device and frees their space. Backup files you made and the copy in your configured sync storage are not changed.';
  }
  if (status) status.textContent = '';
  if (confirm) confirm.textContent = one ? 'Delete permanently' : 'Delete all permanently';
  dialog.hidden = false;
  lockPurgeBackground(true);
  const cancel = $('purge-cancel');
  const focusTarget = cancel || heading || dialog;
  if (focusTarget && typeof focusTarget.focus === 'function') {
    try {
      focusTarget.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function closePurgeDialog(returnFocus = true) {
  const dialog = $('purge-dialog');
  if (!dialog || dialog.hidden) return;
  dialog.hidden = true;
  lockPurgeBackground(false);
  const target = purgeReturn && document.contains(purgeReturn) ? purgeReturn : $('recently-removed-heading') || $('recently-removed-open');
  purgeReturn = null;
  purgeTarget = null;
  if (!returnFocus) return;
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

async function confirmPurge() {
  if (purgeBusy || !purgeTarget) return;
  purgeBusy = true;
  const confirm = $('purge-confirm');
  const cancel = $('purge-cancel');
  const status = $('purge-status');
  if (confirm) confirm.disabled = true;
  if (cancel) cancel.disabled = true;
  if (status) status.textContent = 'Deleting the kept copy on this device…';
  const target = purgeTarget;
  let result;
  try {
    result = target.mode === 'all' ? await trash.purgeAll() : await trash.purgeEntry(target.sha);
  } catch {
    result = { ok: false, message: 'That kept copy could not be deleted. Nothing else was changed.' };
  }
  purgeBusy = false;
  if (confirm) confirm.disabled = false;
  if (cancel) cancel.disabled = false;
  if (!result || !result.ok) {
    const message = (result && result.message) || 'That kept copy could not be deleted. Nothing else was changed.';
    if (status) status.textContent = message;
    announceMessage(message);
    return;
  }
  recentlyMessage = result.message || 'Deleted the kept copy permanently from this device.';
  announceMessage(recentlyMessage);
  closePurgeDialog(false);
  refreshAll();
  await renderRecentlyRemoved().catch(() => {});
  focusRecentlyHeading();
}

// --------------------------------------------------------------------- boot

function bind() {
  const verify = $('verify-button');
  if (verify) verify.addEventListener('click', verifyLibrary);
  const recoverOpen = $('recover-button');
  if (recoverOpen) recoverOpen.addEventListener('click', () => openRecoverDialog(recoverOpen));
  const recoverConfirm = $('recover-confirm');
  if (recoverConfirm) recoverConfirm.addEventListener('click', performRecovery);
  const recoverCancel = $('recover-cancel');
  if (recoverCancel) recoverCancel.addEventListener('click', () => closeRecoverDialog(true));
  const recoverClose = $('recover-close');
  if (recoverClose) recoverClose.addEventListener('click', () => closeRecoverDialog(true));
  const removedOpen = $('recently-removed-open');
  if (removedOpen) {
    removedOpen.addEventListener('click', () => {
      if (panelOpen()) closeRecentlyRemovedPanel(true);
      else openRecentlyRemovedPanel(removedOpen);
    });
  }
  const removedClose = $('recently-removed-close');
  if (removedClose) removedClose.addEventListener('click', () => closeRecentlyRemovedPanel(true));
  const removedDeleteAll = $('recently-removed-delete-all');
  if (removedDeleteAll) {
    removedDeleteAll.addEventListener('click', async () => {
      let entries = [];
      try {
        entries = await trash.getTrashEntries();
      } catch {
        entries = [];
      }
      openPurgeDialog({ mode: 'all', count: entries.length }, removedDeleteAll);
    });
  }
  const purgeClose = $('purge-close');
  if (purgeClose) purgeClose.addEventListener('click', () => closePurgeDialog(true));
  const purgeCancel = $('purge-cancel');
  if (purgeCancel) purgeCancel.addEventListener('click', () => closePurgeDialog(true));
  const purgeConfirm = $('purge-confirm');
  if (purgeConfirm) purgeConfirm.addEventListener('click', () => confirmPurge());
  const exportBtn = $('export-library');
  if (exportBtn) exportBtn.addEventListener('click', () => openBackupDialog(exportBtn));
  const importInput = $('import-library-input');
  if (importInput) {
    importInput.addEventListener('change', async (event) => {
      const file = event.target.files && event.target.files[0];
      try {
        await onImportFile(file);
      } finally {
        event.target.value = '';
      }
    });
  }
  const importControl = document.querySelector('.library-actions .import-control');
  if (importControl) {
    importControl.addEventListener('click', () => {
      if (!importInput) return;
      try {
        importInput.click();
      } catch {
        /* the file input stays reachable in the Library & data section */
      }
    });
  }

  // backup dialog
  const backupClose = $('backup-close');
  if (backupClose) backupClose.addEventListener('click', () => closeBackupDialog(true));
  const backupCancel = $('backup-cancel');
  if (backupCancel) backupCancel.addEventListener('click', () => closeBackupDialog(true));
  const backupRun = $('backup-run');
  if (backupRun) backupRun.addEventListener('click', runBackup);
  for (const radio of document.querySelectorAll('input[name="backup-mode"]')) {
    radio.addEventListener('change', () => updateBackupCounts().catch(() => {}));
  }

  // restore dialog
  const restoreClose = $('restore-close');
  if (restoreClose) restoreClose.addEventListener('click', () => closeRestoreDialog(true));
  const restoreErrorClose = $('restore-error-close');
  if (restoreErrorClose) restoreErrorClose.addEventListener('click', () => closeRestoreDialog(true));
  const restoreCancel = $('restore-cancel');
  if (restoreCancel) restoreCancel.addEventListener('click', () => closeRestoreDialog(true));
  const restoreConflicts = $('restore-conflicts');
  if (restoreConflicts) {
    restoreConflicts.addEventListener('change', (event) => {
      const target = event.target;
      if (target && target.matches && target.matches('input[type="radio"]')) refreshRestoreApplyState();
    });
  }
  const restoreApply = $('restore-apply');
  if (restoreApply) restoreApply.addEventListener('click', applyRestore);
  const restoreDone = $('restore-done');
  if (restoreDone) restoreDone.addEventListener('click', () => closeRestoreDialog(true));
  const restoreUndo = $('restore-undo');
  if (restoreUndo) restoreUndo.addEventListener('click', () => startUndoConfirm());
  const restoreRetry = $('restore-retry');
  if (restoreRetry) {
    restoreRetry.addEventListener('click', () => {
      if (!restoreText) return;
      startRestoreFromText(restoreText, restoreReturn);
    });
  }
  const undoLast = $('undo-last');
  if (undoLast) undoLast.addEventListener('click', () => openUndoFromSettings());
  const undoConfirm = $('undo-confirm');
  if (undoConfirm) undoConfirm.addEventListener('click', performUndo);
  const undoCancel = $('undo-cancel');
  if (undoCancel) undoCancel.addEventListener('click', () => closeRestoreDialog(true));
  const undoDone = $('undo-done');
  if (undoDone) undoDone.addEventListener('click', () => closeRestoreDialog(true));

  document.addEventListener(
    'keydown',
    (event) => {
      const purgeDlg = $('purge-dialog');
      if (purgeDlg && !purgeDlg.hidden) {
        if (event.key === 'Escape' && !purgeBusy) {
          event.preventDefault();
          event.stopPropagation();
          closePurgeDialog(true);
          return;
        }
        if (event.key === 'Tab' && window.__gutterA11y) {
          window.__gutterA11y.trapTab(event, purgeDlg);
          return;
        }
        if (event.key === 'Tab') return;
        return;
      }
      const restore = restoreDialog();
      if (restore && !restore.hidden) {
        if (event.key === 'Escape') {
          if (restoreDialogBusy) return;
          event.preventDefault();
          event.stopPropagation();
          closeRestoreDialog(true);
          return;
        }
        if (event.key === 'Tab' && window.__gutterA11y) {
          window.__gutterA11y.trapTab(event, restore);
          return;
        }
        return;
      }
      const backupDlg = $('backup-dialog');
      if (backupDlg && !backupDlg.hidden) {
        if (event.key === 'Escape' && !backupBusy) {
          event.preventDefault();
          event.stopPropagation();
          closeBackupDialog(true);
          return;
        }
        if (event.key === 'Tab' && window.__gutterA11y) {
          window.__gutterA11y.trapTab(event, backupDlg);
          return;
        }
        return;
      }
      const recoverDlg = $('recover-dialog');
      if (recoverDlg && !recoverDlg.hidden) {
        if (event.key === 'Escape' && !recoverBusy) {
          event.preventDefault();
          event.stopPropagation();
          closeRecoverDialog(true);
          return;
        }
        if (event.key === 'Tab' && window.__gutterA11y) {
          window.__gutterA11y.trapTab(event, recoverDlg);
          return;
        }
      }
    },
    true
  );

  for (const name of [
    'gutter:shelf-changed',
    'gutter:organisation-changed',
    'gutter:tags-changed',
    'gutter:library-ready',
    'gutter:settings-shown',
    'gutter:metadata-changed',
    'gutter:history-changed',
  ]) {
    window.addEventListener(name, () => refreshAll());
  }
}

async function bootDurable() {
  bind();
  const deadline = Date.now() + 30000;
  while (!library() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!library()) return;
  await org.loadOrganisation().catch(() => {});
  await metadata.loadMetadata().catch(() => {});
  await history.loadHistory().catch(() => {});
  refreshAll();
  try {
    const notice = sessionStorage.getItem('gutter.afterReloadNotice');
    if (notice) {
      sessionStorage.removeItem('gutter.afterReloadNotice');
      say(notice);
    }
  } catch {
    /* ignore */
  }
}

bootDurable();
