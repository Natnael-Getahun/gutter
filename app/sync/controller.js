// The shelf-level sync controller.
//
// This module is the one place that owns the sync engine for the *whole app*,
// not for a book.  It is installed at boot (settings.js imports it), it creates
// the engine as soon as an account is configured, and it exposes
// `window.__gutterSyncWiring` (also `window.__gutterSync` while no reader mount
// has replaced it) with:
//
//   configured   live boolean: an engine exists
//   engine()     the live engine (or null)
//   sync()       pull, then push notes, marks and books, then push
//   restore()    pull without emitting local edits
//   pushExisting()  every note and mark already on the device becomes an op
//   rebind(engine)  inject a different engine into the reading mount
//
// Why this module exists: the marginalia mount used to create its own engine
// only when a book opened, so an empty shelf had no sync, and data written
// before the account was configured never became an operation.  The mount is
// the note layer's file and it rests; this controller is the one caller that
// reconciles everything the person already owns.
//
// The engine is never asked to guess.  Marks are reconciled by comparing the
// anchor's exported AnnotationSet with the last set this device synchronised,
// so a create, an edit and a delete each become exactly one op, a remote-only
// mark is imported instead of deleted, and an unchanged shelf produces no op
// on the second pass (the engine's own pushed set is the second guard).
//
// Nothing here touches the anchor controller, the marginalia geometry/store or
// the book reader.  Everything it needs is their public surface:
// `__gutterAnchor.list/exportAnnotationSet/importAnnotationSet/remove`,
// `__gutterNotes.rebind/pushExisting/restoreNotes`, and `__gutterLibrary`.

import { openSync, githubLedger, hfBooks } from '../../packages/sync/index.js';
import { readBytes, readText, writeTextAtomic, writeStaged } from '../../packages/store/opfs-store.js';
import {
  annotationFromItem,
  isInterchangeAnnotation,
  itemFromAnnotation,
} from '../../packages/anchors/interchange.js';
import { sha256Hex } from '../../packages/epub/epub.js';
import * as org from '../library/organisation.js';
import * as history from '../library/reading-history.js';
import * as trash from '../library/trash.js';

const DEVICE_KEY = 'gutter.sync.device';
const INJECTED_REMOTE_KEY = 'gutter.sync.injected-remote.v1';

let engine = null;
// When a transport is injected for this page (the app's own settings surface
// marks its config internal; a test may inject one directly), remember
// the adapter endpoints in this tab so a reload can rebuild the same engine
// instead of dropping it.  This is session-only and never written to backups,
// archives or the library export.
let externalInjected = false;
let capturedGithub = null;
let capturedHf = null;

function headerValue(headers, name) {
  if (!headers) return '';
  try {
    if (typeof headers.get === 'function') return String(headers.get(name) || '');
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? String(headers[key] || '') : '';
  } catch {
    return '';
  }
}
function bearerOf(value) {
  const m = /^Bearer\s+(.+)$/i.exec(String(value || '').trim());
  return m ? m[1] : '';
}
function captureInjectedRequest(input, init) {
  let url = '';
  try {
    url = typeof input === 'string' ? input : input && typeof input.url === 'string' ? input.url : '';
  } catch {
    url = '';
  }
  if (!url) return;
  const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
  const headers = (init && init.headers) || (input && input.headers) || null;
  const token = bearerOf(headerValue(headers, 'authorization'));
  let parsed;
  try {
    parsed = new URL(url, typeof location !== 'undefined' ? location.href : undefined);
  } catch {
    return;
  }
  const path = parsed.pathname || '';
  const reposAt = path.indexOf('/repos/');
  if (reposAt >= 0) {
    const rest = path.slice(reposAt + '/repos/'.length);
    const parts = rest.split('/');
    if (parts.length >= 2) {
      const owner = decodeURIComponent(parts[0]);
      const repo = decodeURIComponent(parts[1]);
      const baseUrl = url.slice(0, url.indexOf(path)) + path.slice(0, reposAt);
      let branch = capturedGithub && capturedGithub.branch ? capturedGithub.branch : 'main';
      const restPath = parts.slice(2).join('/');
      const mHead = restPath.match(/^commits\/([^/?]+)/);
      const mTree = restPath.match(/^git\/trees\/([^/?]+)/);
      if (mHead) branch = decodeURIComponent(mHead[1]);
      if (mTree) branch = decodeURIComponent(mTree[1]);
      capturedGithub = { token: token || (capturedGithub && capturedGithub.token) || '', owner, repo, branch, baseUrl };
    }
    return;
  }
  const hfAt = path.indexOf('/api/datasets/');
  if (hfAt >= 0 || path.startsWith('/datasets/')) {
    let basePath;
    let repoEncoded = '';
    let pin = capturedHf && capturedHf.revision ? capturedHf.revision : 'main';
    if (hfAt >= 0) {
      basePath = path.slice(0, hfAt);
      const rest = path.slice(hfAt + '/api/datasets/'.length).split('/');
      repoEncoded = rest[0] || '';
      const op = rest[1];
      if (op === 'commit' || op === 'preupload') pin = decodeURIComponent(rest[2] || pin);
    } else {
      const at = path.indexOf('/datasets/');
      basePath = path.slice(0, at);
      const rest = path.slice(at + '/datasets/'.length).split('/');
      repoEncoded = rest[0] || '';
      const mResolve = path.match(/\/resolve\/([^/]+)\//);
      if (mResolve) pin = decodeURIComponent(mResolve[1]);
    }
    const repo = decodeURIComponent(repoEncoded || '').replace(/\.git$/, '');
    if (repo) {
      const baseUrl = url.slice(0, url.indexOf(path)) + basePath;
      capturedHf = { token: token || (capturedHf && capturedHf.token) || '', repo, revision: pin, baseUrl };
    }
  }
}
function installInjectedCapture() {
  if (typeof window === 'undefined' || typeof window.fetch !== 'function') return;
  if (window.fetch.__gutterSyncCapture) return;
  const original = window.fetch.bind(window);
  const wrapped = function (input, init) {
    try {
      if (externalInjected) captureInjectedRequest(input, init);
    } catch {
      /* capture is best effort and never affects the request */
    }
    return original(input, init);
  };
  wrapped.__gutterSyncCapture = true;
  try {
    window.fetch = wrapped;
  } catch {
    /* leave fetch alone if the realm refuses assignment */
  }
}
function saveInjectedDescriptor() {
  if (!externalInjected) return;
  if (!capturedGithub && !capturedHf) return;
  try {
    const payload = {
      version: 1,
      deviceId: deviceId(),
      github: capturedGithub || null,
      huggingface: capturedHf || null,
    };
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(INJECTED_REMOTE_KEY, JSON.stringify(payload));
  } catch {
    /* no session storage: the live engine still works for this page */
  }
}
function readInjectedDescriptor() {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    const raw = sessionStorage.getItem(INJECTED_REMOTE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') return null;
    if (!data.github && !data.huggingface) return null;
    return data;
  } catch {
    return null;
  }
}
function clearInjectedDescriptor() {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(INJECTED_REMOTE_KEY);
  } catch {
    /* ignore */
  }
}
function injectedConfigFromDescriptor(desc) {
  const gh = desc && desc.github;
  const hf = desc && desc.huggingface;
  if (!gh || !gh.token || !gh.owner || !gh.repo) return null;
  const ledger = githubLedger({
    token: gh.token,
    owner: gh.owner,
    repo: gh.repo,
    branch: gh.branch || 'main',
    baseUrl: gh.baseUrl || undefined,
  });
  let books = null;
  if (hf && hf.token && hf.repo) {
    books = hfBooks({
      token: hf.token,
      repo: hf.repo,
      revision: hf.revision || 'main',
      baseUrl: hf.baseUrl || undefined,
    });
  }
  return {
    deviceId: String(desc.deviceId || deviceId()),
    remote: { ledger, books },
    restore: true,
  };
}
installInjectedCapture();
let enginePromise = null;
let shelfSurface = null;
// sha256 -> Map(annotation id -> { sig }): what the device had at the end of
// its last successful reconciliation, per book.
const lastSynced = new Map();
// sha256 -> Map(annotation id -> item): remote marks pulled while no book is
// open, imported into the notebook when that book opens.
const pendingMarks = new Map();
// sha256 -> locator signature of the position this device last agreed with.
const lastSyncedPos = new Map();
// sha256 -> tag list this device last agreed with.  Local differences from
// this set become tag.add/tag.remove ops; remote differences are adopted into
// row.tags without overwriting a concurrent local add or remove.
const lastSyncedTags = new Map();
let chain = Promise.resolve();
// Plain-text notices produced by the last reconciliation (never raw hashes or paths).
let lastNotices = [];

// ------------------------------------------------------- agreed baselines
//
// The ledger is an ordered operation log with no per-device shadow state, so
// the controller keeps a small last-agreed baseline of every reconciled value.
// A local difference from the baseline becomes one op; a remote difference is
// adopted without being echoed back; a concurrent same-field disagreement is
// left untouched for the explicit conflict panel.

const BASELINE_KEY = 'gutter.sync.baseline.v1';
let baselineCache = null;

function emptyBaseline() {
  return {
    version: 1,
    org: {},
    collections: {},
    membership: {},
    prefs: {},
    history: { sessions: {}, goalSet: false, goal: null },
    marks: {},
    covers: {},
  };
}

function normaliseBaseline(raw) {
  const base = emptyBaseline();
  if (!raw || typeof raw !== 'object') return base;
  return {
    ...base,
    org: raw.org && typeof raw.org === 'object' ? raw.org : {},
    collections: raw.collections && typeof raw.collections === 'object' ? raw.collections : {},
    membership: raw.membership && typeof raw.membership === 'object' ? raw.membership : {},
    prefs: raw.prefs && typeof raw.prefs === 'object' ? raw.prefs : {},
    history: {
      sessions: raw.history && raw.history.sessions && typeof raw.history.sessions === 'object' ? raw.history.sessions : {},
      goalSet: Boolean(raw.history && raw.history.goalSet),
      goal: raw.history && Object.prototype.hasOwnProperty.call(raw.history, 'goal') ? raw.history.goal : null,
    },
    marks: raw.marks && typeof raw.marks === 'object' ? raw.marks : {},
    covers: raw.covers && typeof raw.covers === 'object' ? raw.covers : {},
  };
}

function loadBaseline() {
  if (baselineCache) return baselineCache;
  let raw = null;
  try {
    if (typeof localStorage !== 'undefined') raw = JSON.parse(localStorage.getItem(BASELINE_KEY) || 'null');
  } catch {
    raw = null;
  }
  baselineCache = normaliseBaseline(raw);
  return baselineCache;
}

function saveBaseline() {
  if (!baselineCache) return;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(BASELINE_KEY, JSON.stringify(baselineCache));
  } catch {
    /* the baseline stays in memory for this page */
  }
}

const hasOwn = (obj, key) => Boolean(obj && Object.prototype.hasOwnProperty.call(obj, key));

function sortObjectKeys(value) {
  if (Array.isArray(value)) return value.map(sortObjectKeys);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortObjectKeys(value[key]);
    return out;
  }
  return value;
}

function canon(value) {
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(sortObjectKeys(value));
  } catch {
    return String(value);
  }
}

function sameValue(a, b) {
  return canon(a) === canon(b);
}

function cloneValue(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function addNotice(text) {
  const clean = String(text || '').replace(/[a-f0-9]{64}/gi, '').trim();
  if (!clean) return;
  if (!lastNotices.includes(clean)) lastNotices.push(clean);
}

function scalarAction({ local, remote, bHas, bVal, defVal, conflict, mode }) {
  if (sameValue(local, remote)) return { action: 'agree', value: local };
  if (conflict) return { action: 'hold' };
  if (!bHas) {
    if (sameValue(local, defVal)) return { action: 'adopt', value: remote };
    if (sameValue(remote, defVal)) return mode === 'emit' ? { action: 'emit' } : { action: 'hold' };
    return mode === 'emit' ? { action: 'emit' } : { action: 'hold' };
  }
  if (sameValue(local, bVal)) {
    if (sameValue(remote, bVal)) return { action: 'agree', value: local };
    return { action: 'adopt', value: remote };
  }
  if (sameValue(remote, bVal)) {
    return mode === 'emit' ? { action: 'emit' } : { action: 'hold' };
  }
  return mode === 'emit' ? { action: 'emit' } : { action: 'hold' };
}

async function readRawJson(dirName, name) {
  try {
    const raw = await readText(dirName, name);
    if (!raw || !String(raw).trim()) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const ORG_FIELDS = [
  'status',
  'favourite',
  'titleOverride',
  'authorOverride',
  'seriesOverride',
  'seriesIndexOverride',
  'publisherOverride',
  'descriptionOverride',
  'coverOverride',
  'lastReadAt',
];

function defaultOrgField(field) {
  if (field === 'favourite') return false;
  if (field === 'seriesIndexOverride' || field === 'coverOverride') return null;
  if (field === 'status') return null;
  return '';
}

function normCoverValue(value) {
  if (!value || typeof value !== 'object' || !value.sha256) return null;
  return {
    sha256: String(value.sha256),
    media_type: String(value.media_type || ''),
    size: Number(value.size) || 0,
  };
}

function normOrgField(field, value) {
  if (field === 'coverOverride') return normCoverValue(value);
  if (field === 'favourite') return Boolean(value);
  if (field === 'seriesIndexOverride') return value == null ? null : Number(value);
  if (field === 'status') return value === 'reading' || value === 'finished' ? value : null;
  return value == null ? '' : String(value);
}

function ensureOrgEntry(doc, sha) {
  if (!doc.entries || typeof doc.entries !== 'object') doc.entries = {};
  if (!doc.entries[sha] || typeof doc.entries[sha] !== 'object') {
    doc.entries[sha] = {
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
  if (!Array.isArray(doc.entries[sha].collections)) doc.entries[sha].collections = [];
  return doc.entries[sha];
}

function normCollectionDef(def) {
  if (!def || typeof def !== 'object' || typeof def.id !== 'string' || !def.id) return null;
  return {
    id: def.id,
    name: typeof def.name === 'string' ? def.name : '',
    created_at: typeof def.created_at === 'string' ? def.created_at : '',
  };
}

function sortedIds(list) {
  return [...new Set((Array.isArray(list) ? list : []).filter((x) => typeof x === 'string' && x))].sort();
}

function conflictKey(c) {
  return `${c.kind || ''}|${c.book == null ? '' : c.book}|${c.field || ''}`;
}

async function uploadLocalCovers(sync, info) {
  const base = loadBaseline();
  const engine = sync;
  const valid = new Set();
  for (const [sha, cover] of info.localCoverRefs) {
    if (!sha) continue;
    const agreement = info.coverAgreement && info.coverAgreement.get(sha);
    const alreadyAgreed = Boolean(agreement && agreement.total > 0 && agreement.agreed === agreement.total);
    if (alreadyAgreed) {
      valid.add(sha);
      continue;
    }
    let bytes = null;
    try {
      bytes = await readBytes('custom-covers', sha);
    } catch {
      bytes = null;
    }
    if (!bytes || !bytes.byteLength) {
      addNotice('A custom cover file was missing on this device and was not uploaded; other changes still synced.');
      continue;
    }
    const digest = await sha256Hex(bytes);
    if (digest !== sha) {
      addNotice('A custom cover file did not match its own check and was not uploaded; other changes still synced.');
      continue;
    }
    if (!base.covers[sha]) {
      try {
        await engine.putCustomCover(bytes, { media_type: cover.media_type });
        base.covers[sha] = true;
      } catch {
        addNotice('A custom cover could not be uploaded right now; it will be retried on the next sync.');
        continue;
      }
    }
    valid.add(sha);
  }
  return valid;
}

async function adoptCoverBytes(sync, sha, mediaType, title) {
  const base = loadBaseline();
  let localBytes = null;
  try {
    localBytes = await readBytes('custom-covers', sha);
  } catch {
    localBytes = null;
  }
  if (localBytes && localBytes.byteLength) {
    const digest = await sha256Hex(localBytes);
    if (digest === sha) {
      base.covers[sha] = true;
      return true;
    }
  }
  let bytes = null;
  try {
    bytes = await sync.downloadCustomCover(sha);
  } catch {
    const named = title ? ` for “${title}”` : '';
    addNotice(`A custom cover${named} could not be verified at the configured remote and was not applied. Other changes still synced.`);
    return false;
  }
  if (!bytes || !bytes.byteLength) {
    const named = title ? ` for “${title}”` : '';
    addNotice(`A custom cover${named} was missing at the configured remote and was not applied. Other changes still synced.`);
    return false;
  }
  const digest = await sha256Hex(bytes);
  if (digest !== sha) {
    const named = title ? ` for “${title}”` : '';
    addNotice(`A custom cover${named} failed its content check and was not applied. Other changes still synced.`);
    return false;
  }
  try {
    await writeStaged('custom-covers', sha, `sync-cover-${Date.now()}.part`, bytes, sha);
  } catch {
    addNotice('A verified custom cover could not be saved on this device; it will be tried again later.');
    return false;
  }
  base.covers[sha] = true;
  void mediaType;
  return true;
}

function localBookTitle(sha) {
  const lib = libraryApi();
  if (!lib) return '';
  const row = typeof lib.get === 'function' ? lib.get(sha) : null;
  if (!row) return '';
  try {
    return org.effectiveTitle(row);
  } catch {
    return row.title || '';
  }
}

async function reconcileAllData(sync, mode /* 'emit' | 'adopt' */) {
  const base = loadBaseline();
  await org.loadOrganisation().catch(() => {});
  await history.loadHistory().catch(() => {});
  const library = libraryApi();
  const localOrg = cloneValue(org.organisationJSON()) || { preferences: { view: 'grid', sort: 'added' }, collections: [], entries: {} };
  if (!localOrg.preferences || typeof localOrg.preferences !== 'object') localOrg.preferences = { view: 'grid', sort: 'added' };
  if (!Array.isArray(localOrg.collections)) localOrg.collections = [];
  if (!localOrg.entries || typeof localOrg.entries !== 'object') localOrg.entries = {};

  let remoteOrg = { entries: {}, collections: [] };
  let remotePrefs = {};
  let remoteHistory = { sessions: [], goal: null, started_at: '' };
  let conflicts = [];
  try {
    if (typeof sync.organisation === 'function') remoteOrg = sync.organisation() || remoteOrg;
  } catch {
    remoteOrg = { entries: {}, collections: [] };
  }
  try {
    if (typeof sync.preferences === 'function') remotePrefs = sync.preferences() || {};
  } catch {
    remotePrefs = {};
  }
  try {
    if (typeof sync.history === 'function') remoteHistory = sync.history() || remoteHistory;
  } catch {
    remoteHistory = { sessions: [], goal: null, started_at: '' };
  }
  try {
    if (typeof sync.conflicts === 'function') conflicts = sync.conflicts() || [];
  } catch {
    conflicts = [];
  }
  const conflictSet = new Set((Array.isArray(conflicts) ? conflicts : []).map(conflictKey));

  const localPrefsRaw = await readRawJson('preferences', 'reading.json');
  const localPrefsDoc = localPrefsRaw ? cloneValue(localPrefsRaw) : null;
  const localUiRaw = await readRawJson('ui', 'state.json');
  const localUiDoc = localUiRaw ? cloneValue(localUiRaw) : { format: 'gutter-ui/1', version: 1, recent: [] };
  if (!Array.isArray(localUiDoc.recent)) localUiDoc.recent = [];
  const localHistRaw = await readRawJson('reading', 'state.json');
  const localHistory = localHistRaw ? cloneValue(localHistRaw) : cloneValue(history.historyDocument());
  if (!Array.isArray(localHistory.sessions)) localHistory.sessions = [];
  if (!localHistory.goal || typeof localHistory.goal !== 'object') localHistory.goal = { minutesPerDay: null };

  const hints =
    mode === 'emit' && typeof org.takeLocalSyncHints === 'function'
      ? org.takeLocalSyncHints()
      : { fields: {}, prefs: [] };

  // --- local cover references and verified byte availability
  const localCoverRefs = new Map();
  const coverAgreement = new Map();
  for (const [entrySha, entry] of Object.entries(localOrg.entries || {})) {
    const cov = entry && entry.coverOverride;
    if (!cov || !cov.sha256) continue;
    if (!localCoverRefs.has(cov.sha256)) localCoverRefs.set(cov.sha256, cov);
    const bEntry = base.org[entrySha] && typeof base.org[entrySha] === 'object' ? base.org[entrySha] : {};
    const agreed =
      hasOwn(bEntry, 'coverOverride') &&
      sameValue(normCoverValue(cov), normCoverValue(bEntry.coverOverride));
    const rec = coverAgreement.get(cov.sha256) || { total: 0, agreed: 0 };
    rec.total += 1;
    if (agreed) rec.agreed += 1;
    coverAgreement.set(cov.sha256, rec);
  }
  let validCoverShas = new Set(base.covers && typeof base.covers === 'object' ? Object.keys(base.covers).filter((k) => base.covers[k]) : []);
  if (mode === 'emit') {
    validCoverShas = await uploadLocalCovers(sync, { localCoverRefs, coverAgreement });
  } else {
    // Adoption: keep track of verified local bytes only (never upload on restore/adopt).
    for (const sha of [...localCoverRefs.keys()]) {
      let bytes = null;
      try {
        bytes = await readBytes('custom-covers', sha);
      } catch {
        bytes = null;
      }
      if (bytes && (await sha256Hex(bytes)) === sha) validCoverShas.add(sha);
    }
  }

  // --- accepted books in the effective library
  const bookShas = new Set();
  if (library && Array.isArray(library.books)) {
    for (const row of library.books) if (row && typeof row.sha256 === 'string' && row.sha256) bookShas.add(row.sha256);
  }
  for (const sha of Object.keys(localOrg.entries || {})) bookShas.add(sha);
  for (const sha of Object.keys((remoteOrg && remoteOrg.entries) || {})) bookShas.add(sha);

  let nextOrg = cloneValue(localOrg);
  let orgNeedsApply = false;
  let nextPrefsDoc = localPrefsDoc ? cloneValue(localPrefsDoc) : null;
  let prefsDocChanged = false;
  const nextUiDoc = cloneValue(localUiDoc);
  let uiDocChanged = false;
  const localSessionMap = new Map();
  for (const s of localHistory.sessions) if (s && typeof s.id === 'string' && s.id) localSessionMap.set(s.id, cloneValue(s));
  const nextSessionMap = new Map([...localSessionMap].map(([id, s]) => [id, cloneValue(s)]));
  let historyDocChanged = false;
  let goalChangedAdopt = false;
  let nextGoal = localHistory.goal && Number.isFinite(Number(localHistory.goal.minutesPerDay)) && Number(localHistory.goal.minutesPerDay) >= 1
    ? Number(localHistory.goal.minutesPerDay)
    : null;

  // --- organisation scalar fields per book
  for (const sha of [...bookShas].sort()) {
    const localEntry = localOrg.entries ? localOrg.entries[sha] : null;
    const remoteEntry = remoteOrg && remoteOrg.entries ? remoteOrg.entries[sha] : null;
    const baselineEntry = base.org[sha] && typeof base.org[sha] === 'object' ? base.org[sha] : {};
    for (const field of ORG_FIELDS) {
      const localVal = normOrgField(field, localEntry && hasOwn(localEntry, field) ? localEntry[field] : defaultOrgField(field));
      const remoteVal = normOrgField(field, remoteEntry && hasOwn(remoteEntry, field) ? remoteEntry[field] : defaultOrgField(field));
      const bHas = hasOwn(baselineEntry, field);
      const bVal = baselineEntry[field];
      const conflict = conflictSet.has(`organisation|${sha}|${field}`);
      const hinted = Boolean(hints.fields && hints.fields[sha] && hints.fields[sha].includes(field));
      const decision = scalarAction({
        local: localVal,
        remote: remoteVal,
        bHas,
        bVal,
        defVal: defaultOrgField(field),
        conflict,
        mode,
      });
      if (mode === 'emit') {
        if (decision.action === 'emit' || (hinted && !conflict)) {
          let rawValue = localEntry && hasOwn(localEntry, field) ? localEntry[field] : defaultOrgField(field);
          if (field === 'coverOverride') {
            const norm = normCoverValue(rawValue);
            if (norm && !validCoverShas.has(norm.sha256)) {
              addNotice('A custom cover reference was not synced because its verified bytes are not available on this device.');
              continue;
            }
            rawValue = norm;
          }
          try {
            await sync.setOrganisationField(sha, field, cloneValue(rawValue));
            if (!base.org[sha]) base.org[sha] = {};
            base.org[sha][field] = cloneValue(normOrgField(field, rawValue));
          } catch {
            /* retried on the next pass */
          }
        } else if (decision.action === 'agree') {
          if (!base.org[sha]) base.org[sha] = {};
          base.org[sha][field] = cloneValue(localVal);
        }
      } else if (decision.action === 'adopt') {
        const reason = field === 'coverOverride' ? `organisation|${sha}|${field}` : null;
        if (field === 'coverOverride') {
          const norm = normCoverValue(decision.value);
          if (norm) {
            const ok = await adoptCoverBytes(sync, norm.sha256, norm.media_type, localBookTitle(sha));
            if (!ok) continue;
          }
        }
        if (!nextOrg.entries) nextOrg.entries = {};
        const entry = ensureOrgEntry(nextOrg, sha);
        if (field === 'coverOverride') {
          const norm = normCoverValue(decision.value);
          entry.coverOverride = norm ? { ...norm, uploaded_at: decision.value && decision.value.uploaded_at ? decision.value.uploaded_at : '' } : null;
        } else entry[field] = cloneValue(decision.value);
        orgNeedsApply = true;
        if (!base.org[sha]) base.org[sha] = {};
        base.org[sha][field] = cloneValue(normOrgField(field, decision.value));
        void reason;
      } else if (decision.action === 'agree') {
        if (!base.org[sha]) base.org[sha] = {};
        base.org[sha][field] = cloneValue(localVal);
      }
    }
  }

  // --- collections definitions
  const localCollectionsById = new Map();
  for (const col of localOrg.collections) {
    const clean = normCollectionDef(col);
    if (clean) localCollectionsById.set(clean.id, clean);
  }
  const remoteCollectionsById = new Map();
  for (const col of (remoteOrg && Array.isArray(remoteOrg.collections) ? remoteOrg.collections : [])) {
    const clean = normCollectionDef(col);
    if (clean) remoteCollectionsById.set(clean.id, clean);
  }
  const collectionIds = new Set([...localCollectionsById.keys(), ...remoteCollectionsById.keys(), ...Object.keys(base.collections)]);
  for (const id of [...collectionIds].sort()) {
    const localDef = localCollectionsById.get(id) || null;
    const remoteDef = remoteCollectionsById.get(id) || null;
    const bHas = hasOwn(base.collections, id);
    const bVal = base.collections[id];
    const decision = scalarAction({ local: localDef, remote: remoteDef, bHas, bVal, defVal: null, conflict: false, mode });
    if (mode === 'emit') {
      if (decision.action === 'emit' && localDef) {
        try {
          await sync.putCollection(cloneValue(localDef));
          base.collections[id] = cloneValue(localDef);
        } catch {
          /* retried next pass */
        }
      } else if (decision.action === 'agree') {
        if (localDef) base.collections[id] = cloneValue(localDef);
        else delete base.collections[id];
      }
    } else if (decision.action === 'adopt') {
      if (!nextOrg.collections) nextOrg.collections = [];
      const at = nextOrg.collections.findIndex((c) => c && c.id === id);
      if (remoteDef) {
        if (at >= 0) nextOrg.collections[at] = cloneValue(remoteDef);
        else nextOrg.collections.push(cloneValue(remoteDef));
        base.collections[id] = cloneValue(remoteDef);
      } else if (at >= 0) {
        nextOrg.collections.splice(at, 1);
        delete base.collections[id];
      }
      orgNeedsApply = true;
    } else if (decision.action === 'agree') {
      if (localDef) base.collections[id] = cloneValue(localDef);
      else delete base.collections[id];
    }
  }

  // --- collection membership per book
  for (const sha of [...bookShas].sort()) {
    const localEntry = localOrg.entries ? localOrg.entries[sha] : null;
    const remoteEntry = remoteOrg && remoteOrg.entries ? remoteOrg.entries[sha] : null;
    const localMem = sortedIds(localEntry && localEntry.collections);
    const remoteMem = sortedIds(remoteEntry && remoteEntry.collections);
    const bHas = hasOwn(base.membership, sha);
    const bVal = sortedIds(bHas ? base.membership[sha] : []);
    const decision = scalarAction({ local: localMem, remote: remoteMem, bHas, bVal, defVal: [], conflict: false, mode });
    if (mode === 'emit') {
      if (decision.action === 'emit') {
        const baseMem = bHas ? bVal : (remoteMem.length ? remoteMem : []);
        const baseSet = new Set(baseMem);
        const localSet = new Set(localMem);
        let failed = false;
        for (const id of localMem) {
          if (baseSet.has(id)) continue;
          try {
            await sync.addCollectionBook(id, sha);
          } catch {
            failed = true;
          }
        }
        for (const id of baseMem) {
          if (localSet.has(id)) continue;
          try {
            await sync.removeCollectionBook(id, sha);
          } catch {
            failed = true;
          }
        }
        if (!failed) base.membership[sha] = [...localMem];
      } else if (decision.action === 'agree') {
        base.membership[sha] = [...localMem];
      }
    } else if (decision.action === 'adopt') {
      const entry = ensureOrgEntry(nextOrg, sha);
      entry.collections = [...remoteMem];
      orgNeedsApply = true;
      base.membership[sha] = [...remoteMem];
    } else if (decision.action === 'agree') {
      base.membership[sha] = [...localMem];
    }
  }

  // --- stable preference keys
  const localPrefValues = {
    'shelf.view': localOrg.preferences.view === 'list' ? 'list' : 'grid',
    'shelf.sort': typeof localOrg.preferences.sort === 'string' && localOrg.preferences.sort ? localOrg.preferences.sort : 'added',
    'reading.size': localPrefsDoc && Number.isFinite(Number(localPrefsDoc.size)) ? Number(localPrefsDoc.size) : 19,
    'reading.lineHeight': localPrefsDoc && Number.isFinite(Number(localPrefsDoc.lineHeight)) ? Number(localPrefsDoc.lineHeight) : 1.6,
    'reading.family': localPrefsDoc && localPrefsDoc.family === 'sans' ? 'sans' : 'serif',
    'ui.recent': Array.isArray(localUiDoc.recent) ? cloneValue(localUiDoc.recent) : [],
  };
  const prefDefaults = {
    'shelf.view': 'grid',
    'shelf.sort': 'added',
    'reading.size': 19,
    'reading.lineHeight': 1.6,
    'reading.family': 'serif',
    'ui.recent': [],
  };
  for (const key of Object.keys(localPrefValues)) {
    const localVal = localPrefValues[key];
    const remoteVal = hasOwn(remotePrefs, key) ? cloneValue(remotePrefs[key]) : cloneValue(prefDefaults[key]);
    const bHas = hasOwn(base.prefs, key);
    const bVal = base.prefs[key];
    const conflict = conflictSet.has(`preference||${key}`);
    const hinted = Boolean(hints.prefs && hints.prefs.includes(key));
    const decision = scalarAction({
      local: localVal,
      remote: remoteVal,
      bHas,
      bVal,
      defVal: prefDefaults[key],
      conflict,
      mode,
    });
    if (mode === 'emit') {
      if (decision.action === 'emit' || (hinted && !conflict)) {
        try {
          await sync.setPreference(key, cloneValue(localVal));
          base.prefs[key] = cloneValue(localVal);
        } catch {
          /* retried next pass */
        }
      } else if (decision.action === 'agree') {
        base.prefs[key] = cloneValue(localVal);
      }
    } else if (decision.action === 'adopt') {
      if (key === 'shelf.view') {
        if (!nextOrg.preferences) nextOrg.preferences = { view: 'grid', sort: 'added' };
        nextOrg.preferences.view = remoteVal === 'list' ? 'list' : 'grid';
        orgNeedsApply = true;
      } else if (key === 'shelf.sort') {
        if (!nextOrg.preferences) nextOrg.preferences = { view: 'grid', sort: 'added' };
        nextOrg.preferences.sort = String(remoteVal || 'added');
        orgNeedsApply = true;
      } else if (key === 'reading.size' || key === 'reading.lineHeight' || key === 'reading.family') {
        if (!nextPrefsDoc || typeof nextPrefsDoc !== 'object') nextPrefsDoc = { size: 19, lineHeight: 1.6, family: 'serif' };
        if (key === 'reading.size') nextPrefsDoc.size = Number(remoteVal);
        else if (key === 'reading.lineHeight') nextPrefsDoc.lineHeight = Number(remoteVal);
        else nextPrefsDoc.family = remoteVal === 'sans' ? 'sans' : 'serif';
        if (!(Number(nextPrefsDoc.schema_version) >= 2)) nextPrefsDoc.schema_version = 2;
        prefsDocChanged = true;
      } else if (key === 'ui.recent') {
        nextUiDoc.recent = Array.isArray(remoteVal) ? cloneValue(remoteVal) : [];
        if (nextUiDoc.format == null) nextUiDoc.format = 'gutter-ui/1';
        if (nextUiDoc.version == null) nextUiDoc.version = 1;
        if (!(Number(nextUiDoc.schema_version) >= 2)) nextUiDoc.schema_version = 2;
        uiDocChanged = true;
      }
      base.prefs[key] = cloneValue(remoteVal);
    } else if (decision.action === 'agree') {
      base.prefs[key] = cloneValue(localVal);
    }
  }

  // --- reading history sessions by stable id and daily goal
  const remoteSessionMap = new Map();
  for (const s of (remoteHistory && Array.isArray(remoteHistory.sessions) ? remoteHistory.sessions : [])) {
    if (s && typeof s.id === 'string' && s.id) remoteSessionMap.set(s.id, cloneValue(s));
  }
  const sessionIds = new Set([...localSessionMap.keys(), ...remoteSessionMap.keys(), ...Object.keys(base.history.sessions)]);
  for (const id of [...sessionIds].sort()) {
    const localSession = localSessionMap.get(id) || null;
    const remoteSession = remoteSessionMap.get(id) || null;
    const bHas = hasOwn(base.history.sessions, id);
    const bVal = base.history.sessions[id];
    const decision = scalarAction({ local: localSession, remote: remoteSession, bHas, bVal, defVal: null, conflict: false, mode });
    if (mode === 'emit') {
      if (decision.action === 'emit' && localSession) {
        try {
          await sync.addHistorySession(cloneValue(localSession));
          base.history.sessions[id] = cloneValue(localSession);
        } catch {
          /* retried next pass */
        }
      } else if (decision.action === 'agree' && localSession) {
        base.history.sessions[id] = cloneValue(localSession);
      }
    } else if (decision.action === 'adopt') {
      if (remoteSession) {
        nextSessionMap.set(id, cloneValue(remoteSession));
        base.history.sessions[id] = cloneValue(remoteSession);
      } else if (hasOwn(base.history.sessions, id)) {
        nextSessionMap.delete(id);
        delete base.history.sessions[id];
      }
      historyDocChanged = true;
    } else if (decision.action === 'agree' && localSession) {
      base.history.sessions[id] = cloneValue(localSession);
    }
  }
  const localGoalValue = nextGoal;
  const remoteGoalValue = remoteHistory && Number.isFinite(Number(remoteHistory.goal)) && Number(remoteHistory.goal) >= 1
    ? Number(remoteHistory.goal)
    : null;
  const goalDecision = scalarAction({
    local: localGoalValue,
    remote: remoteGoalValue,
    bHas: base.history.goalSet,
    bVal: base.history.goal,
    defVal: null,
    conflict: conflictSet.has('history-goal||goal'),
    mode,
  });
  if (mode === 'emit') {
    if (goalDecision.action === 'emit') {
      try {
        await sync.setHistoryGoal(localGoalValue);
        base.history.goalSet = true;
        base.history.goal = localGoalValue;
      } catch {
        /* retried next pass */
      }
    } else if (goalDecision.action === 'agree') {
      base.history.goalSet = true;
      base.history.goal = localGoalValue;
    }
  } else if (goalDecision.action === 'adopt') {
    nextGoal = remoteGoalValue;
    goalChangedAdopt = true;
    historyDocChanged = true;
    base.history.goalSet = true;
    base.history.goal = remoteGoalValue;
  } else if (goalDecision.action === 'agree') {
    base.history.goalSet = true;
    base.history.goal = localGoalValue;
  }

  // --- apply adopted local documents through owned setters (only after adopt)
  if (mode !== 'emit') {
    if (orgNeedsApply) {
      try {
        await org.applyOrganisationDocument(nextOrg);
      } catch {
        addNotice('Some adopted organisation changes could not be saved on this device and will be tried again.');
      }
    }
    if (prefsDocChanged && nextPrefsDoc) {
      try {
        if (!(Number(nextPrefsDoc.schema_version) >= 2)) nextPrefsDoc.schema_version = 2;
        await writeTextAtomic('preferences', 'reading.json', JSON.stringify(nextPrefsDoc));
      } catch {
        addNotice('Adopted reading preferences could not be saved on this device and will be tried again.');
      }
    }
    if (uiDocChanged) {
      try {
        await writeTextAtomic('ui', 'state.json', JSON.stringify(nextUiDoc));
      } catch {
        addNotice('Adopted saved view state could not be saved on this device and will be tried again.');
      }
    }
    if (historyDocChanged) {
      try {
        const out = cloneValue(nextHistoryDocBase(localHistory, nextSessionMap, nextGoal, goalChangedAdopt));
        await history.replaceHistoryDocument(out, { rollback: true });
      } catch {
        addNotice('Adopted reading history could not be saved on this device and will be tried again.');
      }
    }
  }
}

function nextHistoryDocBase(localHistory, nextSessionMap, nextGoal, goalChangedAdopt) {
  const out = cloneValue(localHistory);
  out.sessions = [...nextSessionMap.values()].sort((a, b) => {
    const sa = String(a.started_at || '');
    const sb = String(b.started_at || '');
    if (sa !== sb) return sa < sb ? -1 : 1;
    return String(a.id || '') < String(b.id || '') ? -1 : String(a.id || '') > String(b.id || '') ? 1 : 0;
  });
  if (goalChangedAdopt) out.goal = { minutesPerDay: nextGoal };
  if (!out.format) out.format = 'gutter-reading-history/1';
  if (out.version == null) out.version = 1;
  return out;
}

function num(value) {
  return Number.isFinite(Number(value)) ? Number(value) : 0;
}

// ---------------------------------------------------------------- engine I/O
//
// The engine's state and its content-addressed book cache live under OPFS
// `marginalia/`, the same names the reading mount uses, so a device keeps one
// history whether it syncs from the shelf or from a book.  `sync/state.v1`
// becomes `sync-state.json`; every other key becomes a `sync-` file.

function engineFileName(key) {
  if (key === 'sync/state.v1') return 'sync-state.json';
  return 'sync-' + String(key).replace(/[^a-z0-9]+/gi, '-');
}

async function readEngineFile(name) {
  try {
    return await readBytes('marginalia', name);
  } catch {
    return null;
  }
}

async function writeEngineFile(name, bytes) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('marginalia', { create: true });
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  await writable.write(bytes);
  await writable.close();
}

function createEngineStore() {
  return {
    get: (key) => readEngineFile(engineFileName(key)),
    put: (key, bytes) => writeEngineFile(engineFileName(key), bytes),
    async delete(key) {
      try {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle('marginalia', { create: false });
        await dir.removeEntry(engineFileName(key));
      } catch {
        /* an absent cache file is already deleted */
      }
    },
  };
}

// ------------------------------------------------------------- small helpers

function notesApi() {
  try {
    return typeof window !== 'undefined' ? window.__gutterNotes || null : null;
  } catch {
    return null;
  }
}

// The note layer draws a note only when its annotation is in the anchor's
// current overlay set.  A remote note can be merged before the remote mark is
// imported, so the merge's paint sees no place for it; after the mark import
// the layer must be asked to paint again or the person sees a mark with no
// note.  This is the shipped layer's own public paint, the same call a page
// turn/layout makes.
function paintNoteLayer() {
  const notes = notesApi();
  if (notes && typeof notes.paint === 'function') {
    try {
      notes.paint();
    } catch {
      /* a painting failure must not stop the sync */
    }
  }
}

function anchorApi() {
  try {
    return typeof window !== 'undefined' ? window.__gutterAnchor || null : null;
  } catch {
    return null;
  }
}

function libraryApi() {
  try {
    return typeof globalThis !== 'undefined' ? globalThis.__gutterLibrary || null : null;
  } catch {
    return null;
  }
}

// A mark's identity for change detection: the words and the place, not the
// bookkeeping (`created`, `updated`).  A remote-only mark and a local mark with
// the same signature are the same mark.
function itemSignature(item) {
  if (!item || typeof item !== 'object') return '';
  const target = item.target && typeof item.target === 'object' ? item.target : {};
  return JSON.stringify({
    source: typeof target.source === 'string' ? target.source : '',
    selector: Array.isArray(target.selector) ? target.selector : [],
    body: item.body == null ? null : item.body,
    gutter: item.gutter == null ? null : item.gutter,
  });
}

function bookSignature(row) {
  return {
    sha256: String(row.sha256 || ''),
    title: row.title == null ? '' : String(row.title),
    author: row.author == null ? '' : String(row.author),
  };
}

// The controller is the product's shelf engine only for an account configured
// through the shipped Library details -> Sync account controls.  A page whose
// transport was injected before boot (a test-injected setting
// window.__gutterSyncConfig) keeps the reading mount's historic contract: the
// mount owns its engine and its note sync.  One engine per page either way.
let wiringManaged = false;

// Adopt the engine the reading mount already made.  The mount is the component
// that wraps the ledger in its counted adapter and owns the pull/apply/repaint
// loop, so using its engine keeps the wire floor's listing counter honest and
// keeps notes in one merge loop.
async function mountEngine() {
  if (typeof window === 'undefined') return null;
  const mount = window.__gutterSync;
  if (!mount || mount === shelfSurface || typeof mount.engine !== 'function') return null;
  let found = null;
  try {
    found = mount.engine();
  } catch {
    found = null;
  }
  if (found) return found;
  try {
    if (mount.ready && typeof mount.ready.then === 'function') await mount.ready;
  } catch {
    /* a failed restore still leaves the engine, if it was made */
  }
  try {
    found = mount.engine();
  } catch {
    found = null;
  }
  return found || null;
}

async function ensureEngine() {
  if (engine) return engine;
  const mounted = await mountEngine();
  if (mounted) {
    engine = mounted;
    return mounted;
  }
  if (enginePromise) return enginePromise;
  let config = null;
  try {
    config = typeof window !== 'undefined' ? window.__gutterSyncConfig || null : null;
  } catch {
    config = null;
  }
  if (!config) {
    const desc = readInjectedDescriptor();
    if (desc) {
      config = injectedConfigFromDescriptor(desc);
      if (config) {
        externalInjected = true;
        wiringManaged = true;
      }
    }
  }
  if (config && config.gutterInternal !== true) externalInjected = true;
  if (!config || !config.remote || !config.remote.ledger) return null;
  enginePromise = (async () => {
    const opened = await openSync({
      deviceId: String(config.deviceId || deviceId()),
      store: createEngineStore(),
      remote: { ledger: config.remote.ledger, books: config.remote.books || null },
    });
    engine = opened;
    try {
      window.__gutterSyncInjectedEngine = opened;
      const notes = notesApi();
      if (notes && typeof notes.rebind === 'function') notes.rebind(opened);
    } catch {
      /* a windowless import has no mount to rebind */
    }
    return opened;
  })().catch((error) => {
    enginePromise = null;
    throw error;
  });
  return enginePromise;
}

function deviceId() {
  try {
    const existing = localStorage.getItem(DEVICE_KEY);
    if (existing) return existing;
    const fresh =
      'device-' +
      (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
        ? globalThis.crypto.randomUUID()
        : Math.random().toString(36).slice(2) + Date.now().toString(36));
    localStorage.setItem(DEVICE_KEY, fresh);
    return fresh;
  } catch {
    return 'device-' + Math.random().toString(36).slice(2);
  }
}

// ------------------------------------------------------------------- books
//
// A shelf row that the ledger has never heard of is announced (`addBook`) and
// its immutable bytes uploaded (`putBook`).  A ledger book the shelf does not
// have is fetched (`downloadBook`), verified by the engine, and imported
// through the library's own staged, hash-checked import.  No store bypasses
// either side.

function compareCatalogueOps(a, b) {
  const al = Number(a && a.lamport) || 0;
  const bl = Number(b && b.lamport) || 0;
  if (al !== bl) return al < bl ? -1 : 1;
  const ad = String((a && a.device) || '');
  const bd = String((b && b.device) || '');
  if (ad !== bd) return ad < bd ? -1 : 1;
  const as = Number(a && a.seq) || 0;
  const bs = Number(b && b.seq) || 0;
  if (as !== bs) return as < bs ? -1 : 1;
  const ai = String((a && a.id) || '');
  const bi = String((b && b.id) || '');
  return ai < bi ? -1 : ai > bi ? 1 : 0;
}

function latestCatalogueOps(sync) {
  const map = new Map();
  const ops = Array.isArray(sync && sync.ops) ? sync.ops : [];
  for (const op of ops) {
    if (!op || (op.type !== 'book.add' && op.type !== 'book.remove')) continue;
    const sha = String(op.sha256 || '');
    if (!sha) continue;
    const current = map.get(sha);
    if (!current || compareCatalogueOps(current, op) < 0) map.set(sha, op);
  }
  return map;
}

async function reconcileBooks(sync, { write = true } = {}) {
  const library = libraryApi();
  if (!library || !Array.isArray(library.books)) return { imported: 0, uploaded: 0, removed: 0, remoteBooks: 0 };
  let importedCount = 0;
  let uploadedCount = 0;
  let removedCount = 0;
  let catalogue = [];
  try {
    catalogue = await sync.books();
  } catch {
    catalogue = [];
  }
  const remote = new Map(
    (Array.isArray(catalogue) ? catalogue : []).map((row) => [String(row.sha256), row])
  );
  const latestOp = latestCatalogueOps(sync);

  // A remote removal is a catalogue tombstone.  Move the local copy into this
  // device's own Recently removed journal (source removed-elsewhere) rather
  // than silently deleting bytes or re-uploading it.
  for (const [sha, op] of latestOp) {
    if (!op || op.type !== 'book.remove') continue;
    if (library.get && library.get(sha)) {
      try {
        const result = await trash.moveToTrash(sha, { source: 'removed-elsewhere' });
        if (result && result.ok) removedCount += 1;
      } catch {
        /* leave the local row; the next pass retries */
      }
    }
  }
  if (removedCount > 0) {
    try {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('gutter:shelf-changed', { detail: { books: library.books.length } }));
        window.dispatchEvent(new CustomEvent('gutter:library-ready', { detail: { books: library.books.length } }));
      }
    } catch {
      /* ignore */
    }
    try {
      const render = typeof window !== 'undefined' ? window.__gutterShelf : null;
      if (typeof render === 'function') await render();
    } catch {
      /* the next view render shows the stored rows */
    }
  }

  for (const row of library.books.slice()) {
    if (!row || typeof row.sha256 !== 'string' || !row.sha256) continue;
    if (remote.has(row.sha256)) continue;
    const latest = latestOp.get(row.sha256);
    // Never re-upload or re-add a book the catalogue currently marks removed.
    if (latest && latest.type === 'book.remove') continue;
    if (!write) continue;
    let bytes = null;
    try {
      bytes = await readBytes('books', row.sha256);
    } catch {
      bytes = null;
    }
    if (!bytes) continue;
    try {
      await sync.putBook(bytes);
      uploadedCount += 1;
    } catch {
      continue;
    }
    const meta = bookSignature(row);
    try {
      await sync.addBook({ sha256: meta.sha256, title: meta.title, author: meta.author });
    } catch {
      /* the bytes are uploaded; the catalogue op can be retried next pass */
    }
  }

  // Pull the books this device lacks.  Re-read the catalogue: this pass may
  // have added one locally.
  let after = [];
  try {
    after = await sync.books();
  } catch {
    after = catalogue;
  }
  const afterLatest = latestCatalogueOps(sync);
  for (const row of Array.isArray(after) ? after : []) {
    if (!row || typeof row.sha256 !== 'string' || !row.sha256) continue;
    const latest = afterLatest.get(row.sha256);
    if (latest && latest.type === 'book.remove') continue;
    if (library.get && library.get(row.sha256)) {
      // A previously removed copy on this device is reconciled by a newer
      // ordered add: the shelf wins and the stale kept copy is cleared.
      try {
        await trash.clearTrashForShelf([row.sha256]);
      } catch {
        /* the kept copy is still safe if cleanup cannot run */
      }
      continue;
    }
    let bytes = null;
    try {
      bytes = await sync.downloadBook(row.sha256);
    } catch {
      continue;
    }
    if (!bytes) continue;
    try {
      const name = `${row.title || row.sha256}.epub`;
      const file = new File([bytes], name, { type: 'application/epub+zip' });
      await library.importFile(file);
      importedCount += 1;
      try {
        await trash.clearTrashForShelf([row.sha256]);
      } catch {
        /* keep the imported shelf book even if stale entry cleanup failed */
      }
    } catch {
      /* a book that cannot be parsed stays off the shelf, never half-written */
    }
  }
  if (importedCount > 0) {
    try {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('gutter:shelf-changed', { detail: { books: library.books.length } }));
        window.dispatchEvent(new CustomEvent('gutter:library-ready', { detail: { books: library.books.length } }));
      }
    } catch {
      /* ignore */
    }
    try {
      const render = typeof window !== 'undefined' ? window.__gutterShelf : null;
      if (typeof render === 'function') await render();
    } catch {
      /* the restored rows still show through the durable observer */
    }
  }
  const remoteBooks = Array.isArray(after) ? after.length : remote.size;
  return { imported: importedCount, uploaded: uploadedCount, removed: removedCount, remoteBooks };
}

// Called by the shell and Library & data after a durable snapshot or restore.
// Removing/restoring a book emits an ordered catalogue op into the local sync
// log (persisted even while offline, pushed on the next successful sync).
export async function notifyBookRemoved(sha) {
  if (!sha) return false;
  let sync = null;
  try {
    sync = await ensureEngine();
  } catch {
    sync = null;
  }
  if (!sync || typeof sync.removeBook !== 'function') return false;
  try {
    await sync.removeBook(String(sha));
    return true;
  } catch {
    return false;
  }
}

export async function notifyBookRestored(book) {
  if (!book || !book.sha256) return false;
  let sync = null;
  try {
    sync = await ensureEngine();
  } catch {
    sync = null;
  }
  if (!sync || typeof sync.addBook !== 'function') return false;
  try {
    await sync.addBook({
      sha256: String(book.sha256),
      title: book.title == null ? '' : String(book.title),
      author: book.author == null ? '' : String(book.author),
    });
    return true;
  } catch {
    return false;
  }
}

// --------------------------------------------------------------- positions
//
// Positions are text locators.  A device pushes its own place when it changed
// since the last agreement; when the remote moved and this device's place did
// not, it adopts the remote place instead of writing its own.  A device with no
// place adopts the remote one.  That is what lets B move the winner and A adopt
// B without moving B backwards or pushing a stale position.

function locSig(loc) {
  if (!loc || typeof loc !== 'object') return '';
  return JSON.stringify({
    chapter_hash: String(loc.chapter_hash || ''),
    char_start: Number.isInteger(loc.char_start) ? loc.char_start : 0,
    char_end: Number.isInteger(loc.char_end) ? loc.char_end : 0,
    quote: typeof loc.quote === 'string' ? loc.quote : '',
    prefix: typeof loc.prefix === 'string' ? loc.prefix : '',
    suffix: typeof loc.suffix === 'string' ? loc.suffix : '',
  });
}

function engineLocatorFor(row, loc) {
  const spine = row && Array.isArray(row.spine) ? row.spine : [];
  const start = Number.isInteger(loc.char_start) ? loc.char_start : 0;
  const end = Number.isInteger(loc.char_end) ? loc.char_end : start;
  const idx = Number.isInteger(loc.spine_index) ? loc.spine_index : 0;
  let percent = row && row.position && Number.isFinite(row.position.percent) ? row.position.percent : null;
  if (percent == null) {
    const quoteLen = Math.max(1, typeof loc.quote === 'string' ? loc.quote.length : 1);
    percent = spine.length
      ? Math.round(((idx + start / quoteLen) / spine.length) * 1000000) / 10000
      : 0;
  }
  return {
    chapter_hash: String(loc.chapter_hash || ''),
    char_start: start,
    char_end: end,
    quote: typeof loc.quote === 'string' ? loc.quote : '',
    prefix: typeof loc.prefix === 'string' ? loc.prefix : '',
    suffix: typeof loc.suffix === 'string' ? loc.suffix : '',
    percent: Number.isFinite(percent) ? percent : 0,
  };
}

async function adoptRemotePosition(row, remoteLoc) {
  const spine = row && Array.isArray(row.spine) ? row.spine : [];
  let index = spine.findIndex((s) => s && s.sha256 === remoteLoc.chapter_hash);
  if (index < 0 && Number.isInteger(remoteLoc.spine_index)) index = remoteLoc.spine_index;
  if (index < 0) index = 0;
  const loc = {
    spine_index: index,
    chapter_hash: remoteLoc.chapter_hash,
    char_start: remoteLoc.char_start,
    char_end: remoteLoc.char_end,
    quote: typeof remoteLoc.quote === 'string' ? remoteLoc.quote : '',
    prefix: typeof remoteLoc.prefix === 'string' ? remoteLoc.prefix : '',
    suffix: typeof remoteLoc.suffix === 'string' ? remoteLoc.suffix : '',
  };
  const percent = Number.isFinite(remoteLoc.percent) ? remoteLoc.percent : null;
  const library = libraryApi();
  if (library && typeof library.setPositionLocator === 'function') {
    await library.setPositionLocator(row.sha256, index, loc, percent);
  } else {
    row.position = { locator: loc, percent };
    if (library && typeof library.save === 'function') {
      try {
        await library.save();
      } catch {
        /* the in-memory row still carries the place */
      }
    }
  }
}

async function reconcilePositions(sync, { write = true } = {}) {
  const library = libraryApi();
  if (!library || !Array.isArray(library.books)) return { pushes: 0, pulls: 0 };
  let pushes = 0;
  let pulls = 0;
  for (const row of library.books) {
    if (!row || typeof row.sha256 !== 'string' || !row.sha256) continue;
    const sha = row.sha256;
    const localLoc = row.position && row.position.locator ? row.position.locator : null;
    let remoteLoc = null;
    try {
      remoteLoc = typeof sync.position === 'function' ? await sync.position(sha) : null;
    } catch {
      remoteLoc = null;
    }
    const localSig = localLoc ? locSig(localLoc) : '';
    const remoteSig = remoteLoc ? locSig(remoteLoc) : '';
    const last = lastSyncedPos.get(sha) || '';

    if (!localLoc && !remoteLoc) {
      continue;
    }
    if (!localLoc && remoteLoc) {
      await adoptRemotePosition(row, remoteLoc);
      lastSyncedPos.set(sha, remoteSig);
      pulls += 1;
      continue;
    }
    if (localLoc && !remoteLoc) {
      if (write) {
        const locator = engineLocatorFor(row, localLoc);
        if (!locator.chapter_hash) continue;
        try {
          await sync.setPosition({ book: sha, locator });
          lastSyncedPos.set(sha, localSig);
          pushes += 1;
        } catch {
          /* a locator the engine refuses is retried on a later pass */
        }
      } else {
        lastSyncedPos.set(sha, localSig);
      }
      continue;
    }
    if (localSig === remoteSig) {
      lastSyncedPos.set(sha, localSig);
      continue;
    }
    const localChanged = !last || last !== localSig;
    if (localChanged) {
      if (write) {
        const locator = engineLocatorFor(row, localLoc);
        if (!locator.chapter_hash) continue;
        try {
          await sync.setPosition({ book: sha, locator });
          lastSyncedPos.set(sha, localSig);
          pushes += 1;
        } catch {
          /* retried next pass */
        }
      } else {
        // Restore does not overwrite unsynced local work.
        lastSyncedPos.set(sha, last || localSig);
      }
      continue;
    }
    await adoptRemotePosition(row, remoteLoc);
    lastSyncedPos.set(sha, remoteSig);
    pulls += 1;
  }
  return { pushes, pulls };
}

// -------------------------------------------------------------------- tags
//
// Tags are book-level and live on the library row.  The ledger owns an
// operation log for them (tag.add / tag.remove / tags(book)).  This pass
// compares the local row with the last set both sides agreed on, pushes only
// the local add/remove difference, and adopts remote additions/removals into
// row.tags + save().  A second pass over an agreed book writes nothing.

function cleanTagList(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const tag = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

function sortTags(list) {
  return [...list].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
}

function emitTagsChanged(sha) {
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('gutter:tags-changed', { detail: { sha: sha || '' } }));
    }
  } catch {
    /* a windowless import has no listener */
  }
}

async function reconcileTags(sync, { write = true } = {}) {
  const library = libraryApi();
  if (!library || !Array.isArray(library.books)) return { pushes: 0, pulls: 0 };
  let pushes = 0;
  let pulls = 0;
  for (const row of library.books) {
    if (!row || typeof row.sha256 !== 'string' || !row.sha256) continue;
    if (typeof sync.tags !== 'function') continue;
    const sha = row.sha256;
    let remote = [];
    try {
      remote = cleanTagList(await sync.tags(sha));
    } catch {
      remote = [];
    }
    const local = cleanTagList(row.tags);
    const hasLast = lastSyncedTags.has(sha);
    const last = cleanTagList(hasLast ? lastSyncedTags.get(sha) : []);
    const remoteSet = new Set(remote);
    const localSet = new Set(local);
    const lastSet = new Set(last);

    const localAdded = local.filter((tag) => !lastSet.has(tag));
    const localRemoved = hasLast ? last.filter((tag) => !localSet.has(tag)) : [];

    if (write) {
      for (const tag of localRemoved) {
        try {
          await sync.removeTag(sha, tag);
          pushes += 1;
        } catch {
          /* retried next pass */
        }
      }
      for (const tag of localAdded) {
        if (remoteSet.has(tag)) continue;
        try {
          await sync.addTag(sha, tag);
          pushes += 1;
        } catch {
          /* retried next pass */
        }
      }
    }

    let remoteAfter = remote;
    if (write && (localAdded.length || localRemoved.length)) {
      try {
        remoteAfter = cleanTagList(await sync.tags(sha));
      } catch {
        remoteAfter = remote;
      }
    }
    const remoteAfterSet = new Set(remoteAfter);
    const removedLocally = new Set(localRemoved);
    const next = new Set(local);
    let changed = false;

    for (const tag of remoteAfter) {
      if (removedLocally.has(tag)) continue;
      if (!next.has(tag)) {
        next.add(tag);
        changed = true;
        pulls += 1;
      }
    }
    if (hasLast) {
      for (const tag of last) {
        if (remoteAfterSet.has(tag)) continue;
        if (localAdded.includes(tag)) continue;
        if (next.has(tag)) {
          next.delete(tag);
          changed = true;
          pulls += 1;
        }
      }
    }

    if (!Array.isArray(row.tags)) {
      row.tags = [];
      changed = true;
    }
    if (changed) {
      row.tags = sortTags([...next]);
      try {
        if (typeof library.save === 'function') await library.save();
      } catch {
        /* the in-memory row still carries the agreed tags */
      }
      emitTagsChanged(sha);
    }

    if (write) {
      lastSyncedTags.set(sha, [...next]);
    } else {
      // Restore adopts what the ledger agreed; local unsynced additions stay
      // local and will be pushed by the next ordinary sync.
      lastSyncedTags.set(sha, sortTags(remoteAfter));
    }
  }
  return { pushes, pulls };
}

// ------------------------------------------------------------------- notes
//
// The mount owns the note document.  `pushExisting` is the seam that turns
// notes written before the account into `note.set` ops; `syncNotes` pulls the
// remote leaves back into the document.  The engine's pushed set keeps a
// second sync from re-emitting anything.

async function reconcileNotes() {
  const notes = notesApi();
  if (notes && typeof notes.pushExisting === 'function') {
    try {
      return await notes.pushExisting();
    } catch {
      /* fall through to the shelf's own copy of the note document */
    }
  }
  // No reading mount exists (an empty shelf, or a shelf reached by a reload).
  // The note document is still the person's local record, so every note in it
  // that the engine has never seen becomes an op.  The document is only read
  // here; the mount remains the only writer of note bodies.
  const sync = engine;
  if (!sync) return null;
  let raw = null;
  try {
    raw = await readText('marginalia', 'notes.json');
  } catch {
    raw = null;
  }
  if (!raw) return { pushed: 0, pulled: 0, conflicts: 0, note_ops: sync.noteOps() };
  let list = [];
  try {
    const doc = JSON.parse(raw);
    list = doc && Array.isArray(doc.notes) ? doc.notes : [];
  } catch {
    list = [];
  }
  const known = new Set(sync.noteOps().map((op) => op.note_id));
  let added = 0;
  for (const note of list) {
    if (!note || typeof note.id !== 'string' || !note.id) continue;
    if (typeof note.annotation_id !== 'string' || !note.annotation_id) continue;
    if (known.has(note.id)) continue;
    try {
      await sync.addAnnotationNote({
        annotation_id: note.annotation_id,
        text: typeof note.text === 'string' ? note.text : '',
        note_id: note.id,
      });
      known.add(note.id);
      added += 1;
    } catch {
      /* a note that cannot be emitted is retried on the next pass */
    }
  }
  if (!added) return { pushed: 0, pulled: 0, conflicts: 0, note_ops: sync.noteOps() };
  return { pushed: added, pulled: 0, conflicts: 0, note_ops: sync.noteOps() };
}

// ------------------------------------------------------------------- marks
//
// Compare the anchor's exported set with the last synchronised set:
//   * in last, gone locally            -> deleteAnnotation (a local delete)
//   * local, no remote record          -> putAnnotation    (a local create)
//   * local and remote differ, but the local mark is unchanged since the last
//     sync                             -> the remote changed: import it
//   * local and remote differ otherwise -> putAnnotation    (a local edit)
//   * remote only, never seen locally  -> import into the anchor notebook
//   * remote tombstone for a local mark -> remove it locally
//
// Every remote-only mark is imported by its id, so a delete is never confused
// with a mark this device simply has not pulled yet.

function nativeRowAnnotation(raw, row) {
  if (!raw || typeof raw !== 'object') return null;
  if (isInterchangeAnnotation(raw)) {
    const converted = annotationFromItem(raw, row);
    if (!converted) return null;
    delete converted.body;
    return converted;
  }
  return cloneValue(raw);
}

async function reconcileRowMarks(sync, { write = true } = {}) {
  const library = libraryApi();
  const base = loadBaseline();
  if (!library || !Array.isArray(library.books)) return;
  for (const row of library.books) {
    if (!row || typeof row.sha256 !== 'string' || !row.sha256) continue;
    const sha = row.sha256;
    const localItems = Array.isArray(row.annotations) ? row.annotations : [];
    const localMap = new Map();
    let normalisedLocal = false;
    for (const raw of localItems) {
      if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id) continue;
      const native = nativeRowAnnotation(raw, row);
      if (!native || typeof native.id !== 'string' || !native.id) continue;
      if (isInterchangeAnnotation(raw)) normalisedLocal = true;
      localMap.set(native.id, native);
    }
    const localSyncItems = new Map();
    for (const [id, native] of localMap) {
      localSyncItems.set(id, itemFromAnnotation(native, row));
    }
    const baseMarks = base.marks[sha] && typeof base.marks[sha] === 'object' ? { ...base.marks[sha] } : {};
    let deleted = new Set();
    try {
      deleted = new Set(typeof sync.annotationDeleted === 'function' ? sync.annotationDeleted(sha) : []);
    } catch {
      deleted = new Set();
    }
    const localChanged = [];
    for (const [id, item] of localSyncItems) {
      const sig = itemSignature(item);
      if (!hasOwn(baseMarks, id) || baseMarks[id] !== sig) localChanged.push(id);
    }
    const localRemoved = Object.keys(baseMarks).filter((id) => !localMap.has(id));

    if (write) {
      for (const id of localRemoved) {
        if (deleted.has(id)) {
          delete baseMarks[id];
          continue;
        }
        try {
          await sync.deleteAnnotation({ book: sha, annotation_id: id });
          delete baseMarks[id];
        } catch {
          /* retried next pass */
        }
      }
      for (const id of localChanged) {
        if (deleted.has(id)) continue;
        const item = localSyncItems.get(id);
        try {
          await sync.putAnnotation({ book: sha, item: cloneValue(item) });
          baseMarks[id] = itemSignature(item);
        } catch {
          /* retried next pass */
        }
      }
    }

    let remoteRecords = [];
    try {
      remoteRecords = typeof sync.annotationItems === 'function' ? sync.annotationItems(sha) : [];
    } catch {
      remoteRecords = [];
    }
    let deletedAfter = new Set();
    try {
      deletedAfter = new Set(typeof sync.annotationDeleted === 'function' ? sync.annotationDeleted(sha) : []);
    } catch {
      deletedAfter = new Set();
    }
    const remoteMap = new Map();
    for (const record of Array.isArray(remoteRecords) ? remoteRecords : []) {
      if (!record || typeof record.annotation_id !== 'string' || !record.annotation_id || !record.item) continue;
      if (deletedAfter.has(record.annotation_id)) continue;
      const native = nativeRowAnnotation(record.item, row);
      if (!native) continue;
      const item = itemFromAnnotation(native, row);
      remoteMap.set(record.annotation_id, { native, item });
    }

    const nextMap = new Map([...localMap].map(([id, native]) => [id, cloneValue(native)]));
    let changed = normalisedLocal;
    for (const [id, remote] of remoteMap) {
      const remoteSig = itemSignature(remote.item);
      if (!nextMap.has(id)) {
        if (hasOwn(baseMarks, id)) continue;
        nextMap.set(id, cloneValue(remote.native));
        baseMarks[id] = remoteSig;
        changed = true;
        continue;
      }
      const localItem = localSyncItems.get(id) || itemFromAnnotation(nextMap.get(id), row);
      const localSig = itemSignature(localItem);
      if (localSig === remoteSig) {
        baseMarks[id] = localSig;
        continue;
      }
      if (hasOwn(baseMarks, id) && baseMarks[id] === localSig) {
        nextMap.set(id, cloneValue(remote.native));
        baseMarks[id] = remoteSig;
        changed = true;
      }
    }
    for (const id of deletedAfter) {
      if (nextMap.has(id)) {
        const localItem = localSyncItems.get(id) || itemFromAnnotation(nextMap.get(id), row);
        const localSig = itemSignature(localItem);
        if (!hasOwn(baseMarks, id) || baseMarks[id] === localSig || !write) {
          nextMap.delete(id);
          delete baseMarks[id];
          changed = true;
        }
      } else {
        delete baseMarks[id];
      }
    }
    if (Object.keys(baseMarks).length) base.marks[sha] = baseMarks;
    else delete base.marks[sha];
    if (changed) {
      row.annotations = [...nextMap.values()];
      try {
        if (typeof library.save === 'function') await library.save();
      } catch {
        /* the in-memory row still carries the adopted marks */
      }
      try {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('gutter:shelf-changed', { detail: { books: library.books.length } }));
        }
      } catch {
        /* ignore */
      }
    }
  }
}

async function reconcileMarks(sync, { write = true } = {}) {
  const anchor = anchorApi();
  const library = libraryApi();
  if (!library || !Array.isArray(library.books)) return;
  if (!anchor || typeof anchor.exportAnnotationSet !== 'function') {
    await reconcileRowMarks(sync, { write });
    return;
  }

  for (const row of library.books) {
    if (!row || typeof row.sha256 !== 'string' || !row.sha256) continue;
    const sha = row.sha256;
    let exported = null;
    try {
      exported = await anchor.exportAnnotationSet(sha, { notes: false });
    } catch {
      exported = null;
    }
    if (!exported || !exported.ok || !exported.set) continue;
    const set = exported.set;
    const localItems = Array.isArray(set.items) ? set.items : [];
    const localById = new Map();
    for (const item of localItems) if (item && typeof item.id === 'string') localById.set(item.id, item);

    const remote = sync.annotationItems(sha);
    const remoteById = new Map();
    for (const record of Array.isArray(remote) ? remote : []) {
      if (record && typeof record.annotation_id === 'string' && record.item) {
        remoteById.set(record.annotation_id, record);
      }
    }
    const deleted = new Set(sync.annotationDeleted(sha));
    const last = lastSynced.get(sha) || new Map();

    // 1. Marks that were synchronised and are now gone locally became deletes.
    for (const id of [...last.keys()]) {
      if (localById.has(id) || deleted.has(id)) continue;
      try {
        await sync.deleteAnnotation({ book: sha, annotation_id: id });
      } catch {
        /* the tombstone is retried on the next pass */
      }
    }

    // 2. Local creates and edits.
    for (const [id, item] of localById) {
      if (deleted.has(id)) {
        if (typeof anchor.remove === 'function') {
          try {
            anchor.remove(id);
          } catch {
            /* the next pass still refuses to resurrect it */
          }
        }
        continue;
      }
      const record = remoteById.get(id);
      if (!record) {
        try {
          await sync.putAnnotation({ book: sha, item });
        } catch {
          /* a mark that could not be put is retried on the next pass */
        }
        continue;
      }
      const localSig = itemSignature(item);
      const remoteSig = itemSignature(record.item);
      if (localSig === remoteSig) continue;
      const previous = last.get(id);
      if (previous && previous.sig === localSig) {
        // The local mark has not changed since it was synchronised, so the
        // remote copy is what moved.  Step 3 imports it.
        continue;
      }
      try {
        await sync.putAnnotation({ book: sha, item });
      } catch {
        /* retried next pass */
      }
    }

    // 3. Remote-only marks and remote edits, imported through the anchor's own
    //    AnnotationSet importer (which validates the book and the selectors).
    const incoming = [];
    for (const [id, record] of remoteById) {
      if (deleted.has(id)) continue;
      const local = localById.get(id);
      const remoteSig = itemSignature(record.item);
      if (local) {
        if (itemSignature(local) === remoteSig) continue;
        const previous = last.get(id);
        if (previous && previous.sig === itemSignature(local)) incoming.push(record.item);
        continue;
      }
      // A mark this device deleted after a sync is not resurrected.
      if (last.has(id)) continue;
      incoming.push(record.item);
    }
    if (incoming.length && typeof anchor.importAnnotationSet === 'function') {
      try {
        await anchor.importAnnotationSet({ ...set, items: incoming }, { bookSha: sha });
      } catch {
        /* an import that is refused writes nothing, and is retried next pass */
      }
    }

    // 4. A tombstone hides the mark here too.  `remove` only touches the open
    //    book's notebook; the engine's own tombstone still guards the rest.
    for (const id of deleted) {
      const pending = pendingMarks.get(sha);
      if (pending && pending.has(id)) {
        pending.delete(id);
        if (!pending.size) pendingMarks.delete(sha);
      }
      if (!localById.has(id)) continue;
      if (typeof anchor.remove === 'function') {
        try {
          anchor.remove(id);
        } catch {
          /* best effort; the tombstone stays authoritative in the engine */
        }
      }
    }
  }
}

// Add the marks already in a book's notebook to the agreed baseline without
// discarding existing entries.  A restored or pulled mark was agreed with the
// ledger even if this page has not run a Sync now yet, so removing it before
// the first sync must still emit a tombstone.  Existing baseline entries keep
// their original signature so an edit is still seen as a local change.
function mergeBaselineMarks(sha, set) {
  if (!sha || !set || !Array.isArray(set.items)) return;
  let map = lastSynced.get(sha);
  if (!map) {
    map = new Map();
    lastSynced.set(sha, map);
  }
  for (const item of set.items) {
    if (!item || typeof item.id !== 'string' || !item.id) continue;
    if (map.has(item.id)) continue;
    map.set(item.id, { sig: itemSignature(item) });
  }
}

// Remember the marks this device now agrees with the ledger on, so the next
// pass can tell a local change from a remote one.
async function snapshotMarks() {
  const anchor = anchorApi();
  const library = libraryApi();
  if (!anchor || typeof anchor.exportAnnotationSet !== 'function') return;
  if (!library || !Array.isArray(library.books)) return;
  for (const row of library.books) {
    if (!row || typeof row.sha256 !== 'string' || !row.sha256) continue;
    let exported = null;
    try {
      exported = await anchor.exportAnnotationSet(row.sha256, { notes: false });
    } catch {
      exported = null;
    }
    if (!exported || !exported.ok || !exported.set) continue;
    const map = new Map();
    const items = Array.isArray(exported.set.items) ? exported.set.items : [];
    for (const item of items) {
      if (item && typeof item.id === 'string') map.set(item.id, { sig: itemSignature(item) });
    }
    lastSynced.set(row.sha256, map);
  }
}

// --------------------------------------------------------------------- sync

async function doSync() {
  const notes = notesApi();
  let sync = null;
  try {
    sync = await ensureEngine();
  } catch {
    sync = null;
  }
  if (!sync) {
    return { error: 'no engine: configure a sync account first', pushed: 0, pulled: 0, conflicts: 0, note_ops: [] };
  }

  // `pushed` is the number of this device's ops that were not on the remote
  // when the pass began.  The engine's pushed set is authoritative, so a second
  // pass over an unchanged shelf is exactly 0.
  const before = sync.pushed.size;
  let pulled = 0;
  let conflicts = 0;

  // A transport injected before boot is a test-injected reading-mount transport.
  // Keep the mount's historic contract there: one engine, note sync only,
  // through syncNow/mergeOps and the mount's counted ledger.  The shelf
  // controller's marks/books belong to the account configured through the
  // shipped settings surface, which is the product path.
  if (!wiringManaged) {
    let result = null;
    try {
      if (notes && typeof notes.pushExisting === 'function') result = await notes.pushExisting();
      else result = await sync.sync();
    } catch (error) {
      return {
        error: (error && error.code) || (error && error.message) || 'SYNC_FAILED',
        pushed: 0,
        pulled: 0,
        conflicts: 0,
        note_ops: sync.noteOps(),
      };
    }
    return {
      pushed: sync.pushed.size - before,
      pulled: num(result && result.pulled),
      conflicts: num(result && result.conflicts),
      note_ops: sync.noteOps(),
      books: await sync.books(),
    };
  }

  // Managed: emit every local delta from the last agreed baseline BEFORE
  // pulling, so a concurrent same-field edit stays concurrent in the ledger
  // instead of observing the other device's head.  Then pull/push, adopt
  // remote changes without clobbering unsynced local work, and push any ops
  // produced by adoption-free reconciliation (marks/notes).
  lastNotices = [];
  await reconcileAllData(sync, 'emit');
  saveBaseline();

  const hasNoteMount = Boolean(notes && typeof notes.pushExisting === 'function');
  if (hasNoteMount) {
    const first = await notes.pushExisting();
    pulled += num(first && first.pulled);
    conflicts += num(first && first.conflicts);
  } else {
    const first = await sync.sync();
    pulled += num(first && first.pulled);
    conflicts += num(first && first.conflicts);
  }

  const booksResult = await reconcileBooks(sync, { write: true });
  const posResult = await reconcilePositions(sync, { write: true });
  pulled += num(posResult.pulls);
  const tagResult = await reconcileTags(sync, { write: true });
  pulled += num(tagResult.pulls);

  if (!hasNoteMount) {
    const notesOnly = await reconcileNotes();
    pulled += num(notesOnly && notesOnly.pulled);
    conflicts += num(notesOnly && notesOnly.conflicts);
  }

  await reconcileAllData(sync, 'adopt');
  saveBaseline();
  await reconcileMarks(sync, { write: true });
  paintNoteLayer();

  if (notes && typeof notes.syncNotes === 'function') {
    const last = await notes.syncNotes();
    pulled += num(last && last.pulled);
    conflicts += num(last && last.conflicts);
  } else {
    const last = await sync.sync();
    pulled += num(last && last.pulled);
    conflicts += num(last && last.conflicts);
  }

  try {
    await snapshotMarks();
  } catch {
    /* the next pass re-derives the comparison from the engine */
  }
  saveBaseline();

  return {
    pushed: sync.pushed.size - before,
    pulled,
    conflicts,
    note_ops: sync.noteOps(),
    books: await sync.books(),
    books_imported: booksResult.imported,
    books_uploaded: booksResult.uploaded,
    positions_pushed: posResult.pushes,
    notices: lastNotices.slice(),
  };
}

function emitSyncResult(mode, result) {
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('gutter:sync-result', { detail: { mode, result } }));
    }
  } catch {
    /* a windowless import has no listener */
  }
}

function sync() {
  const run = chain
    .then(() => doSync())
    .catch((error) => ({
      error: (error && error.code) || (error && error.message) || 'SYNC_FAILED',
      pushed: 0,
      pulled: 0,
      conflicts: 0,
      note_ops: [],
    }))
    .then((result) => {
      saveInjectedDescriptor();
      emitSyncResult('sync', result);
      return result;
    });
  chain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function restore() {
  const notes = notesApi();
  let sync = null;
  try {
    sync = await ensureEngine();
  } catch {
    sync = null;
  }
  if (!sync) {
    const out = { ok: false, error: 'no engine' };
    emitSyncResult('restore', out);
    return out;
  }

  if (!wiringManaged) {
    // The reading mount owns the restore (and its counted ledger) here.
    try {
      if (notes && typeof notes.restoreNotes === 'function') await notes.restoreNotes();
      else await sync.restore();
    } catch {
      /* the local document still paints */
    }
    const out = { ok: true, pulled: 0, note_ops: sync.noteOps() };
    emitSyncResult('restore', out);
    return out;
  }

  lastNotices = [];
  const beforeOps = Array.isArray(sync.ops) ? sync.ops.length : 0;
  try {
    await sync.restore();
  } catch (error) {
    const out = {
      ok: false,
      error: (error && error.code) || (error && error.message) || 'SYNC_FAILED',
      pulled: 0,
      note_ops: sync.noteOps(),
    };
    emitSyncResult('restore', out);
    return out;
  }
  const pulledOps = (Array.isArray(sync.ops) ? sync.ops.length : beforeOps) - beforeOps;
  if (notes && typeof notes.restoreNotes === 'function') {
    try {
      await notes.restoreNotes();
    } catch {
      /* the local document still paints */
    }
  }
  const booksResult = await reconcileBooks(sync, { write: false });
  await reconcilePositions(sync, { write: false });
  await reconcileTags(sync, { write: false });
  await reconcileAllData(sync, 'adopt');
  saveBaseline();
  await reconcileMarks(sync, { write: false });
  paintNoteLayer();
  try {
    await snapshotMarks();
  } catch {
    /* the next pass re-derives the comparison from the engine */
  }
  saveBaseline();
  const out = {
    ok: true,
    pulled: pulledOps + booksResult.imported,
    books_imported: booksResult.imported,
    books_uploaded: 0,
    remote_books: booksResult.remoteBooks,
    note_ops: sync.noteOps(),
    notices: lastNotices.slice(),
  };
  emitSyncResult('restore', out);
  return out;
}

async function pushExisting() {
  let sync = null;
  try {
    sync = await ensureEngine();
  } catch {
    sync = null;
  }
  if (!sync) return { pushed: 0, pulled: 0, conflicts: 0, note_ops: [] };
  const notes = notesApi();
  if (notes && typeof notes.pushExisting === 'function') {
    try {
      return await notes.pushExisting();
    } catch {
      /* fall through to the plain engine answer */
    }
  }
  return wiringManaged ? reconcileNotes() : sync.sync();
}

// Import marks that were pulled while this book was closed into its notebook.
// The reader calls this after a chapter's notebook has opened.
async function flushBook(bookSha) {
  const sha = typeof bookSha === 'string' ? bookSha : '';
  if (!sha) return false;
  const anchor = anchorApi();
  if (!anchor || typeof anchor.exportAnnotationSet !== 'function') return false;
  const map = pendingMarks.get(sha);
  let imported = false;
  if (typeof anchor.importAnnotationSet === 'function' && map && map.size) {
    const items = [...map.values()];
    try {
      const result = await anchor.importAnnotationSet(
        { type: 'AnnotationSet', items },
        { bookSha: sha }
      );
      if (!result || result.ok !== false) {
        pendingMarks.delete(sha);
        imported = true;
        if (typeof anchor.repaint === 'function') {
          try {
            await anchor.repaint();
          } catch {
            /* the overlay paints on the next layout hook anyway */
          }
        }
        paintNoteLayer();
      }
    } catch {
      /* a mark that cannot be imported stays pending for the next open */
    }
  }
  // Marks restored into the notebook (pulled while closed, flushed here, or
  // already on this device after restore) are the baseline the ledger agreed
  // with.  A removal before the first Sync now then becomes a tombstone instead
  // of a remote mark being re-imported.
  try {
    const exported = await anchor.exportAnnotationSet(sha, { notes: false });
    if (exported && exported.ok && exported.set) mergeBaselineMarks(sha, exported.set);
  } catch {
    /* the next pass can still compare marks from the engine */
  }
  return imported;
}

// ------------------------------------------------------- explicit resolution

async function applyResolvedConflictLocally(conflict, value) {
  const base = loadBaseline();
  if (conflict.kind === 'organisation') {
    const doc = cloneValue(org.organisationJSON());
    const entry = ensureOrgEntry(doc, String(conflict.book));
    entry[conflict.field] = cloneValue(value);
    await org.applyOrganisationDocument(doc);
    if (!base.org[conflict.book]) base.org[conflict.book] = {};
    base.org[conflict.book][conflict.field] = cloneValue(normOrgField(conflict.field, value));
    if (conflict.field === 'coverOverride') {
      const norm = normCoverValue(value);
      if (norm) base.covers[norm.sha256] = true;
    }
    return;
  }
  if (conflict.kind === 'preference') {
    const key = String(conflict.field);
    if (key === 'shelf.view' || key === 'shelf.sort') {
      const doc = cloneValue(org.organisationJSON());
      if (!doc.preferences) doc.preferences = { view: 'grid', sort: 'added' };
      if (key === 'shelf.view') doc.preferences.view = value === 'list' ? 'list' : 'grid';
      else doc.preferences.sort = String(value || 'added');
      await org.applyOrganisationDocument(doc);
    } else if (key === 'ui.recent') {
      const doc = (await readRawJson('ui', 'state.json')) || { format: 'gutter-ui/1', version: 1, recent: [] };
      doc.recent = Array.isArray(value) ? cloneValue(value) : [];
      if (!(Number(doc.schema_version) >= 2)) doc.schema_version = 2;
      await writeTextAtomic('ui', 'state.json', JSON.stringify(doc));
    } else if (key === 'reading.size' || key === 'reading.lineHeight' || key === 'reading.family') {
      const doc = (await readRawJson('preferences', 'reading.json')) || { size: 19, lineHeight: 1.6, family: 'serif' };
      if (key === 'reading.size') doc.size = Number(value);
      else if (key === 'reading.lineHeight') doc.lineHeight = Number(value);
      else doc.family = value === 'sans' ? 'sans' : 'serif';
      if (!(Number(doc.schema_version) >= 2)) doc.schema_version = 2;
      await writeTextAtomic('preferences', 'reading.json', JSON.stringify(doc));
    }
    base.prefs[key] = cloneValue(value);
    return;
  }
  if (conflict.kind === 'history-goal') {
    const doc = cloneValue(history.historyDocument());
    doc.goal = { minutesPerDay: value == null ? null : Number(value) };
    await history.replaceHistoryDocument(doc, { rollback: true });
    base.history.goalSet = true;
    base.history.goal = value == null ? null : Number(value);
    return;
  }
  if (conflict.kind === 'position') {
    const lib = libraryApi();
    const row = lib && typeof lib.get === 'function' ? lib.get(String(conflict.book)) : null;
    if (row && value && typeof value === 'object') {
      const spine = Array.isArray(row.spine) ? row.spine : [];
      let index = spine.findIndex((s) => s && s.sha256 === value.chapter_hash);
      if (index < 0 && Number.isInteger(value.spine_index)) index = value.spine_index;
      if (index < 0) index = 0;
      const loc = {
        spine_index: index,
        chapter_hash: String(value.chapter_hash || ''),
        char_start: Number.isInteger(value.char_start) ? value.char_start : 0,
        char_end: Number.isInteger(value.char_end) ? value.char_end : 0,
        quote: typeof value.quote === 'string' ? value.quote : '',
        prefix: typeof value.prefix === 'string' ? value.prefix : '',
        suffix: typeof value.suffix === 'string' ? value.suffix : '',
      };
      const percent = Number.isFinite(value.percent) ? value.percent : null;
      if (typeof lib.setPositionLocator === 'function') {
        await lib.setPositionLocator(row.sha256, index, loc, percent);
      } else {
        row.position = { locator: loc, percent };
        if (typeof lib.save === 'function') await lib.save();
      }
      lastSyncedPos.set(row.sha256, locSig(loc));
    }
  }
}

export async function resolveConflict(conflict, value) {
  const sync = engine || (await ensureEngine());
  if (!sync) throw new Error('no sync engine');
  await sync.resolveConflict(conflict, value);
  try {
    await applyResolvedConflictLocally(conflict, value);
  } catch {
    /* the engine resolution is recorded; the next sync retries adoption */
  }
  saveBaseline();
  return { ok: true, conflict, value };
}

// Forget clears the session's engine pointer and agreed baselines so the
// exposed `configured` state is honest immediately; the next Save rebuilds an
// engine through configure(), while the sealed token/records themselves are
// removed separately by the shipped token store.
export function disconnect() {
  engine = null;
  externalInjected = false;
  capturedGithub = null;
  capturedHf = null;
  clearInjectedDescriptor();
  enginePromise = null;
  wiringManaged = false;
  lastSynced.clear();
  pendingMarks.clear();
  lastSyncedPos.clear();
  lastSyncedTags.clear();
  try {
    if (typeof window !== 'undefined') window.__gutterSyncInjectedEngine = null;
  } catch {
    /* windowless */
  }
}

export function rebind(injected) {
  if (!injected) return engine;
  engine = injected;
  try {
    window.__gutterSyncInjectedEngine = injected;
    const notes = notesApi();
    if (notes && typeof notes.rebind === 'function') notes.rebind(injected);
  } catch {
    /* windowless */
  }
  return engine;
}

// ------------------------------------------------------- notebook read seams
//
// Read-only views for the library-wide notebook before any book has opened.
// They expose the marks the controller is holding (pendingMarks + the engine's
// annotationItems) and the note leaves the engine knows (noteOps).  Nothing
// here writes storage or emits an op.

function markFromEngineItem(row, id, item, recordStatus) {
  const obj = item && typeof item === 'object' ? item : {};
  const target = obj.target && typeof obj.target === 'object' ? obj.target : {};
  const selectors = Array.isArray(target.selector) ? target.selector : [];
  const quoteSel = selectors.find((s) => s && s.type === 'TextQuoteSelector') || {};
  const posSel = selectors.find((s) => s && s.type === 'TextPositionSelector') || {};
  const gutter = obj.gutter && typeof obj.gutter === 'object' ? obj.gutter : {};
  const spine = row && Array.isArray(row.spine) ? row.spine : [];
  let spineIndex = null;
  if (typeof target.source === 'string' && target.source) {
    const found = spine.findIndex((s) => s && s.href === target.source);
    if (found >= 0) spineIndex = found;
  }
  const origin = gutter.origin && typeof gutter.origin === 'object' ? gutter.origin : null;
  if (spineIndex == null && origin && Number.isInteger(origin.spine_index)) spineIndex = origin.spine_index;
  if (spineIndex == null) spineIndex = 0;
  const carryStatus =
    (typeof gutter.carry_status === 'string' && gutter.carry_status) ||
    (recordStatus === 'needs_review' ? 'needs_review' : '') ||
    (typeof gutter.status === 'string' && gutter.status) ||
    'stored';
  const surfaced = carryStatus === 'needs_review' || carryStatus === 'unresolved';
  const chapterHash =
    (spine[spineIndex] && spine[spineIndex].sha256) ||
    (origin && typeof origin.chapter_hash === 'string' ? origin.chapter_hash : '') ||
    '';
  return {
    id: id || obj.id || '',
    quote: typeof quoteSel.exact === 'string' ? quoteSel.exact : '',
    prefix: typeof quoteSel.prefix === 'string' ? quoteSel.prefix : '',
    suffix: typeof quoteSel.suffix === 'string' ? quoteSel.suffix : '',
    char_start: surfaced ? null : Number.isInteger(posSel.start) ? posSel.start : null,
    char_end: surfaced ? null : Number.isInteger(posSel.end) ? posSel.end : null,
    chapter_hash: chapterHash,
    spine_index: spineIndex,
    status: typeof gutter.status === 'string' ? gutter.status : 'stored',
    carry_status: carryStatus,
    carry_reason: typeof gutter.carry_reason === 'string' ? gutter.carry_reason : '',
    body: obj.body && typeof obj.body === 'object' && obj.body.value != null ? String(obj.body.value) : undefined,
  };
}

function notebookMarks(bookSha) {
  const sha = typeof bookSha === 'string' ? bookSha : '';
  if (!sha) return [];
  const library = libraryApi();
  const row = library && typeof library.get === 'function' ? library.get(sha) : null;
  const out = [];
  const seen = new Set();
  const pending = pendingMarks.get(sha);
  if (pending && typeof pending.forEach === 'function') {
    for (const [id, item] of pending) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(markFromEngineItem(row, id, item, null));
    }
  }
  if (engine && typeof engine.annotationItems === 'function') {
    let records = [];
    try {
      records = engine.annotationItems(sha);
    } catch {
      records = [];
    }
    for (const record of Array.isArray(records) ? records : []) {
      if (!record || typeof record.annotation_id !== 'string' || !record.annotation_id) continue;
      if (seen.has(record.annotation_id)) continue;
      seen.add(record.annotation_id);
      out.push(markFromEngineItem(row, record.annotation_id, record.item, record.status));
    }
  }
  return out;
}

function notebookNotes() {
  if (!engine || typeof engine.noteOps !== 'function') return [];
  let ops = [];
  try {
    ops = engine.noteOps();
  } catch {
    return [];
  }
  return (Array.isArray(ops) ? ops : []).map((op) => ({
    note_id: op.note_id,
    annotation_id: op.annotation_id,
    text: op.text,
    updated: op.updated,
    base: op.base == null ? null : op.base,
  }));
}

async function configure() {
  // Only the shipped settings surface calls this.  From here on the shelf
  // controller owns marks and books as well as notes (one engine per page).
  wiringManaged = true;
  const notesBefore = notesApi();
  const mounted = await mountEngine();
  let opened = null;
  try {
    opened = await ensureEngine();
  } catch {
    opened = null;
  }
  if (!opened) return null;
  // If the reading mount already had this engine, do not reset its restore.
  if (!mounted) {
    try {
      window.__gutterSyncInjectedEngine = opened;
      if (notesBefore && typeof notesBefore.rebind === 'function') notesBefore.rebind(opened);
    } catch {
      /* windowless */
    }
  }
  // The pass after an account is saved runs by itself: it restores books,
  // positions and marks onto a wiped device without needing a press, and on
  // an empty shelf it writes nothing.  Await it so a caller's quiet period is
  // genuinely quiet afterwards.
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('gutter:sync-configured', { detail: {} }));
    }
  } catch {
    /* ignore */
  }
  try {
    await restore();
  } catch {
    /* the shelf still shows the configured state */
  }
  saveInjectedDescriptor();
  return opened;
}

// -------------------------------------------------------------------- install

/**
 * Install the shelf-level surface at boot, before any book can open.  Safe to
 * call more than once; the second call returns the surface already in place.
 */
export function install() {
  if (typeof window === 'undefined') return null;
  if (window.__gutterSyncWiring) return window.__gutterSyncWiring;

  const surface = {
    sync,
    restore,
    pushExisting,
    rebind,
    disconnect,
    configure,
    flushBook,
    resolveConflict,
    notebookMarks,
    notebookNotes,
    engine: () => engine,
    revision: () => {
      const notes = notesApi();
      return notes && typeof notes.revision === 'function' ? notes.revision() : 0;
    },
    ready: () => {
      if (enginePromise) return enginePromise.catch(() => null);
      return Promise.resolve(engine);
    },
  };
  Object.defineProperty(surface, 'configured', {
    enumerable: true,
    get: () => Boolean(engine),
  });

  window.__gutterSyncWiring = surface;
  shelfSurface = surface;
  // While no reader mount has replaced it, this is also the shelf's public
  // sync surface: an empty shelf has a configured engine and a sync call.
  if (!window.__gutterSync) window.__gutterSync = surface;
  // Re-open the engine for a transport injected earlier in this tab (if any)
  // when the page reloads; ordinary saved accounts stay locked until unlock.
  try {
    let injectedCfg = null;
    try {
      injectedCfg = window.__gutterSyncConfig || null;
    } catch {
      injectedCfg = null;
    }
    if (!injectedCfg && readInjectedDescriptor()) {
      // A transport that was configured through this page's shipped sync
      // wiring is still the shelf's managed account after reload.
      wiringManaged = true;
      ensureEngine().catch(() => {});
    }
  } catch {
    /* no descriptor or no OPFS: the surface still installs */
  }
  return surface;
}

export default install;
