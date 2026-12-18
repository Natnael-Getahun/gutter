// Sync account surface for Settings → Sync & accounts.
//
// The token still flows through the shipped token-store (Save seals it with
// the passphrase, Unlock restores the session, Forget removes the sealed
// record) and the existing sync wiring/adapters.  What changed here is where
// it lives and how it speaks: always reachable from Settings, grouped by
// task, plain-language states and mapped errors, with raw technical codes
// kept only inside a secondary diagnostics disclosure.

import { githubLedger, hfBooks } from '../../packages/sync/index.js';
import { install as installWiring } from './controller.js';
import {
  saveToken,
  unlockToken,
  forgetToken,
  hasToken,
  tokenRecord as readTokenRecord,
} from '../../packages/sync/token-store.js';
import {
  PROVIDERS,
  providerLabel,
  mapSyncError,
  anySealed,
  sealedLabel,
  markSealed,
  unmarkSealed,
  markUnlocked,
  markLocked,
  refreshSealedState,
  emitUi,
} from './status.js';

const DEVICE_KEY = 'gutter.sync.device';
const REMEMBER_KEY = 'gutter.sync.remember.v1';
const REMEMBER_CHOICE_KEY = 'gutter.sync.remember-choice.v1';

function readRememberChoice() {
  try {
    if (typeof localStorage === 'undefined') return null;
    const value = localStorage.getItem(REMEMBER_CHOICE_KEY);
    if (value === '0') return false;
    if (value === '1') return true;
    return null;
  } catch {
    return null;
  }
}

function setRememberChoice(on) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(REMEMBER_CHOICE_KEY, on ? '1' : '0');
  } catch {
    /* the in-memory checkbox still reflects the choice */
  }
}

function readRememberedPassphrase() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(REMEMBER_KEY) || '' : '';
  } catch {
    return '';
  }
}

function setRememberedPassphrase(passphrase) {
  try {
    if (typeof localStorage !== 'undefined' && passphrase) localStorage.setItem(REMEMBER_KEY, String(passphrase));
  } catch {
    /* the sealed tokens still work for this visit */
  }
}

function clearRememberedPassphrase() {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(REMEMBER_KEY);
  } catch {
    /* nothing stored */
  }
}

function appLikeDisplay() {
  try {
    if (typeof window !== 'undefined' && window.GutterAndroid) return true;
    if (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) return true;
  } catch {
    /* fall through */
  }
  return false;
}

function coded(code, message) {
  const error = new Error(message || code);
  error.name = 'SyncError';
  error.code = code;
  return error;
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

function splitGitHubRepo(value) {
  const text = String(value || '').trim().replace(/^\/+|\/+$/g, '');
  const slash = text.indexOf('/');
  if (slash < 0) return { owner: '', repo: text };
  return { owner: text.slice(0, slash), repo: text.slice(slash + 1) };
}

const holders = new Map();
let rememberBox = null;
let config = null;
let bound = false;
let lastOutcome = null;
let diagnosticRef = '';
let lastNotices = [];
let conflictDialog = null;
let conflictBody = null;
let conflictOpener = null;
let conflictReturn = null;
let conflictOpen = false;
let lastConflictAnnounced = 0;
let conflictResolving = false;

function holder(provider) {
  const entry = holders.get(provider);
  if (!entry || !entry.token) throw coded('NO_TOKEN', `no unlocked ${provider} token`);
  return entry;
}

function ledgerAdapter() {
  let client = null;
  let token = null;
  const ensure = () => {
    const entry = holder('github');
    if (!client || token !== entry.token) {
      const { owner, repo } = splitGitHubRepo(entry.repo);
      client = githubLedger({
        token: entry.token,
        owner,
        repo,
        branch: entry.branch || 'main',
        baseUrl: entry.base || undefined,
      });
      token = entry.token;
    }
    return client;
  };
  return {
    head: () => ensure().head(),
    list: (prefix) => ensure().list(prefix),
    read: (path) => ensure().read(path),
    write: (path, bytes, options) => ensure().write(path, bytes, options),
  };
}

function booksAdapter() {
  let client = null;
  let token = null;
  const ensure = () => {
    const entry = holder('huggingface');
    if (!client || token !== entry.token) {
      client = hfBooks({
        token: entry.token,
        repo: entry.repo,
        revision: entry.branch || 'main',
        baseUrl: entry.base || undefined,
      });
      token = entry.token;
    }
    return client;
  };
  return {
    head: () => ensure().head(),
    read: (path) => ensure().read(path),
    write: (path, bytes, options) => ensure().write(path, bytes, options),
  };
}

function buildConfig() {
  if (!config) {
    config = {
      deviceId: deviceId(),
      remote: { ledger: ledgerAdapter(), books: booksAdapter() },
      restore: true,
      gutterInternal: true,
    };
  }
  return config;
}

async function installConfig() {
  try {
    window.__gutterSyncConfig = buildConfig();
    const wiring = window.__gutterSyncWiring;
    if (wiring && typeof wiring.configure === 'function') {
      await wiring.configure();
    }
  } catch {
    /* a windowless import simply has no mount to configure */
  }
}

function wiring() {
  try {
    return typeof window !== 'undefined' ? window.__gutterSyncWiring || null : null;
  } catch {
    return null;
  }
}

function unlockedHere() {
  return holders.size > 0;
}

function persistRememberChoice(passphrase) {
  if (rememberBox && rememberBox.checked) setRememberedPassphrase(passphrase);
  else clearRememberedPassphrase();
}

function syncEngine() {
  const w = wiring();
  if (!w || typeof w.engine !== 'function') return null;
  try {
    return w.engine();
  } catch {
    return null;
  }
}

function currentConflicts() {
  const eng = syncEngine();
  if (!eng || typeof eng.conflicts !== 'function') return [];
  try {
    const list = eng.conflicts();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function announceLive(text) {
  try {
    if (window.__gutterA11y && typeof window.__gutterA11y.announce === 'function') {
      window.__gutterA11y.announce(text);
      return;
    }
    const node = document.getElementById('sr-announce');
    if (node) node.textContent = text;
  } catch {
    /* announcements never block UI */
  }
}

const FIELD_LABELS = {
  status: 'Status',
  favourite: 'Favourite',
  titleOverride: 'Title',
  authorOverride: 'Author',
  seriesOverride: 'Series',
  seriesIndexOverride: 'Series number',
  publisherOverride: 'Publisher',
  descriptionOverride: 'Description',
  coverOverride: 'Cover',
  lastReadAt: 'Last read',
  'shelf.view': 'Shelf view',
  'shelf.sort': 'Shelf sort',
  'reading.size': 'Reading size',
  'reading.lineHeight': 'Reading line height',
  'reading.family': 'Reading family',
  'ui.recent': 'Recent items',
  goal: 'Reading goal',
  position: 'Reading place',
};

function fieldLabel(c) {
  return FIELD_LABELS[c && c.field] || (c && c.kind === 'history-goal' ? 'Reading goal' : 'Field');
}

function conflictTitle(c) {
  if (c.kind === 'history-goal') return 'Reading goal';
  if (c.kind === 'preference') return 'Preferences';
  const lib = typeof globalThis !== 'undefined' ? globalThis.__gutterLibrary : null;
  if (lib && typeof lib.get === 'function' && c.book) {
    const row = lib.get(String(c.book));
    if (row && row.title && !/[a-f0-9]{64}/i.test(row.title)) return row.title;
  }
  return 'A book';
}

function formatConflictValue(c, value) {
  if (c.kind === 'organisation') {
    if (c.field === 'status') {
      if (value === 'finished') return 'Finished';
      if (value === 'reading') return 'Reading';
      return 'Not started';
    }
    if (c.field === 'favourite') return value ? 'Favourite' : 'Not favourite';
    if (c.field === 'coverOverride') return value && value.sha256 ? 'Custom cover' : 'File cover';
    if (c.field === 'seriesIndexOverride') return value == null ? 'No series number' : String(value);
  }
  if (c.kind === 'history-goal') return value == null ? 'No goal' : `${value} minutes`;
  if (c.kind === 'preference') {
    if (c.field === 'shelf.view') return value === 'list' ? 'List' : 'Grid';
    if (c.field === 'shelf.sort') {
      return (
        { added: 'Recently added', read: 'Recently read', title: 'Title', author: 'Author', progress: 'Progress', status: 'Status' }[
          value
        ] || String(value)
      );
    }
    if (c.field === 'reading.size') return String(value);
    if (c.field === 'reading.lineHeight') return String(value);
    if (c.field === 'reading.family') return value === 'sans' ? 'Sans' : 'Serif';
    if (c.field === 'ui.recent') return Array.isArray(value) ? `${value.length} recent items` : String(value);
  }
  if (c.kind === 'position' && value && typeof value === 'object') {
    const quote = value.quote ? `“${String(value.quote).slice(0, 80)}”` : '';
    const pct = Number.isFinite(Number(value.percent)) ? `${Math.round(Number(value.percent))}%` : '';
    return [quote, pct].filter(Boolean).join(' · ') || 'Reading place';
  }
  if (value == null) return 'Blank';
  if (typeof value === 'string') return value.trim() ? value : 'Blank';
  return String(value);
}

function ensureConflictDialog() {
  if (conflictDialog && document.body.contains(conflictDialog)) return conflictDialog;
  const host =
    document.querySelector('[data-conflict-host]') ||
    document.querySelector('[data-sync-conflicts]') ||
    document.querySelector('#settings-sync');
  if (!host) return null;
  const region = document.createElement('section');
  region.id = 'conflict-panel';
  region.className = 'conflict-panel';
  region.setAttribute('role', 'region');
  region.setAttribute('aria-labelledby', 'conflict-heading');
  region.setAttribute('data-conflict-panel', '');
  region.tabIndex = -1;
  region.hidden = true;

  const heading = document.createElement('h2');
  heading.id = 'conflict-heading';
  heading.tabIndex = -1;
  heading.textContent = 'Sync conflicts';

  const body = document.createElement('div');
  body.id = 'conflict-body';
  body.className = 'conflict-body';

  region.append(heading, body);
  host.append(region);
  conflictDialog = region;
  conflictBody = body;
  document.addEventListener(
    'keydown',
    (event) => {
      if (!conflictDialog || conflictDialog.hidden) return;
      if (event.key === 'Escape' && conflictDialog.contains(document.activeElement)) {
        event.preventDefault();
        event.stopPropagation();
        closeConflictDialog(true);
      }
    },
    true
  );
  return region;
}

function renderConflictDialog(conflicts) {
  ensureConflictDialog();
  if (!conflictBody) return;
  const heading = document.getElementById('conflict-heading');
  const list = Array.isArray(conflicts) ? conflicts : [];
  if (heading) heading.textContent = list.length ? `Sync conflicts (${list.length})` : 'Sync conflicts';
  conflictBody.textContent = '';
  if (!list.length) {
    const p = document.createElement('p');
    p.className = 'conflict-intro';
    p.textContent = optsNoConflictText();
    conflictBody.append(p);
    if (conflictDialog) conflictDialog.hidden = true;
    return;
  }
  if (conflictDialog) conflictDialog.hidden = false;
  const intro = document.createElement('p');
  intro.className = 'conflict-intro';
  intro.textContent = 'Two devices changed the same field while apart. Both values are kept; choose the value to keep. Your choice applies on this device and is pushed on the next sync.';
  conflictBody.append(intro);
  const ul = document.createElement('ul');
  ul.className = 'conflict-list';
  ul.setAttribute('role', 'list');
  const eng = syncEngine();
  const device = eng && eng.device ? String(eng.device) : '';
  for (const c of list) {
    const li = document.createElement('li');
    li.className = 'conflict-card';
    li.setAttribute('data-conflict', `${c.kind || ''}|${c.field || ''}`);
    const title = conflictTitle(c);
    const label = fieldLabel(c);
    const h3 = document.createElement('h3');
    h3.textContent = `${title} · ${label}`;
    const fieldNote = document.createElement('p');
    fieldNote.className = 'conflict-field';
    fieldNote.textContent = `Choose the ${label.toLowerCase()} to keep for ${title}.`;
    const candidates = document.createElement('div');
    candidates.className = 'conflict-candidates';
    const listCandidates = Array.isArray(c.candidates) ? c.candidates : [];
    for (const cand of listCandidates) {
      const value = cand && Object.prototype.hasOwnProperty.call(cand, 'value') ? cand.value : null;
      const valueText = formatConflictValue(c, value);
      const fromThis = Boolean(device && cand && cand.device === device);
      const deviceText = cand && cand.device ? (fromThis ? 'This device' : 'Other device') : '';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'conflict-candidate';
      btn.setAttribute('aria-label', `${title} · ${label}. Use ${valueText}${deviceText ? ` from ${deviceText.toLowerCase()}` : ''}`);
      const strong = document.createElement('strong');
      strong.textContent = valueText;
      btn.append(strong);
      if (deviceText) {
        const span = document.createElement('span');
        span.className = 'conflict-candidate-device';
        span.textContent = deviceText;
        btn.append(span);
      }
      btn.addEventListener('click', () => resolveConflictChoice(c, value));
      candidates.append(btn);
    }
    li.append(h3, fieldNote, candidates);
    ul.append(li);
  }
  conflictBody.append(ul);
}

function optsNoConflictText() {
  return 'No sync conflicts right now. If two devices change the same field while apart, both values will appear here for you to choose.';
}

async function resolveConflictChoice(conflict, value) {
  if (conflictResolving) return;
  const w = wiring();
  if (!w || typeof w.resolveConflict !== 'function') {
    announceLive('That conflict could not be resolved right now.');
    return;
  }
  conflictResolving = true;
  try {
    const title = conflictTitle(conflict);
    const label = fieldLabel(conflict);
    const valueText = formatConflictValue(conflict, value);
    await w.resolveConflict(conflict, value);
    announceLive(`Resolved ${label} for ${title}: ${valueText}.`);
    const remaining = currentConflicts();
    refreshState();
    if (remaining.length) {
      const heading = document.getElementById('conflict-heading');
      if (heading && typeof heading.focus === 'function') {
        try {
          heading.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
    } else {
      conflictOpen = false;
      const target = conflictOpener;
      if (target && document.contains(target) && !target.hidden && typeof target.focus === 'function') {
        try {
          target.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    announceLive('That conflict could not be resolved right now. Try again.');
  } finally {
    conflictResolving = false;
  }
}

function openConflictDialog(trigger) {
  ensureConflictDialog();
  if (!conflictDialog) return;
  conflictReturn = trigger || document.activeElement || conflictOpener;
  conflictOpener = trigger || conflictOpener;
  conflictOpen = true;
  renderConflictDialog(currentConflicts());
  conflictDialog.hidden = false;
  try {
    if (typeof conflictDialog.scrollIntoView === 'function') conflictDialog.scrollIntoView({ block: 'nearest' });
  } catch {
    /* the panel is in view already */
  }
  const heading = document.getElementById('conflict-heading');
  const target = heading || conflictDialog;
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* panel remains reachable by Tab */
    }
  }
}

function closeConflictDialog(focusBack = true) {
  if (!conflictDialog) return;
  conflictOpen = false;
  if (!focusBack) return;
  const target = conflictReturn || conflictOpener;
  conflictReturn = null;
  if (target && document.contains(target) && !target.hidden && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function updateConflictUi() {
  const conflicts = currentConflicts();
  const n = conflicts.length;
  const countNode = document.querySelector('[data-sync-conflict-count]');
  const openBtn = document.querySelector('[data-sync-conflicts-open]');
  if (countNode) {
    countNode.textContent = n
      ? `${n} ${n === 1 ? 'conflict needs' : 'conflicts need'} your choice.`
      : 'No sync conflicts right now.';
  }
  if (openBtn) {
    openBtn.hidden = n === 0;
    openBtn.textContent = `Review conflicts (${n})`;
  }
  if (n > lastConflictAnnounced) {
    announceLive(`${n} ${n === 1 ? 'conflict needs' : 'conflicts need'} your choice.`);
  }
  lastConflictAnnounced = n;
  if (conflictDialog) {
    if (n > 0) {
      if (!conflictResolving) renderConflictDialog(conflicts);
      else conflictDialog.hidden = false;
    } else if (!conflictResolving) {
      renderConflictDialog(conflicts);
      conflictDialog.hidden = true;
    }
  } else if (n > 0) {
    ensureConflictDialog();
    renderConflictDialog(conflicts);
  }
  return n;
}

function outcomeSentence() {
  if (lastOutcome) {
    switch (lastOutcome.kind) {
      case 'working':
        return 'Syncing with your own repositories…';
      case 'offline':
        return 'Offline. Your library is safe on this device and will sync when the connection returns.';
      case 'locked':
        return 'Unlock this account for this visit first.';
      case 'decrypt':
        return 'That passphrase did not unlock the stored token. Nothing was changed.';
      case 'error':
        return 'Sync could not finish. Your library is safe on this device.';
      case 'restored':
        return 'Restored. Your library is on both devices.';
      case 'synced':
        return 'Synced. Your library is on both devices.';
      case 'nothing':
        return 'Nothing new. Your library is on both devices.';
      case 'saved':
        return rememberBox && rememberBox.checked
          ? `Saved encrypted ${lastOutcome.provider || 'sync'} account. Kept unlocked on this device.`
          : `Saved encrypted ${lastOutcome.provider || 'sync'} account. Unlocked for this session.`;
      case 'unlocked':
        return rememberBox && rememberBox.checked
          ? `Unlocked ${lastOutcome.provider || 'sync'}. Sync will stay unlocked on this device.`
          : `Unlocked ${lastOutcome.provider || 'sync'} for this session.`;
      default:
        break;
    }
  }
  if (!unlockedHere()) {
    if (anySealed()) {
      if (rememberBox && rememberBox.checked) {
        return `A sync account (${sealedLabel()}) is saved on this device. Enter its passphrase above and choose Unlock once; future sessions will stay unlocked on this device.`;
      }
      return `A sync account (${sealedLabel()}) is saved on this device, locked until you unlock it for this visit. Enter its passphrase above and choose Unlock.`;
    }
    return 'No sync account is set up on this device. Your books, organisation details, covers and reading history stay in this browser and in your library export until you set one up.';
  }
  if (readRememberedPassphrase()) {
    return 'Sync is unlocked on this device. Use Sync now in the header when you want to sync.';
  }
  return 'Sync account is unlocked for this visit. Use Sync now in the header when you want to sync.';
}

function errorKind(error) {
  const code = String((error && (error.code || error.message)) || 'ERROR');
  if (code === 'DECRYPT') return 'decrypt';
  if (code === 'NO_TOKEN') return 'locked';
  if (/NETWORK|network|fetch|Failed to fetch|timed?\s*out|abort|offline/i.test(code)) return 'offline';
  return 'error';
}

function handleOutcome(mode, result) {
  const res = result && typeof result === 'object' ? result : {};
  lastNotices = Array.isArray(res.notices) ? res.notices.filter((x) => typeof x === 'string' && x.trim()) : [];
  if (res.error) {
    const code = String(res.error);
    const kind = code === 'NO_TOKEN' ? 'locked' : code === 'DECRYPT' ? 'decrypt' : /NETWORK|network|fetch|Failed to fetch|abort|offline/i.test(code) ? 'offline' : 'error';
    lastOutcome = { kind };
    diagnosticRef = code;
    refreshState();
    return;
  }
  diagnosticRef = '';
  if (mode === 'restore') {
    if (res.ok === false) {
      lastOutcome = { kind: 'error' };
      refreshState();
      return;
    }
    if (Number(res.pulled) > 0 || Number(res.books_imported) > 0) {
      lastOutcome = { kind: 'restored' };
      refreshState();
      return;
    }
    const uploaded = Number(res.books_uploaded) || 0;
    const remoteBooks = Number(res.remote_books) || 0;
    if (uploaded > 0) {
      lastOutcome = { kind: 'synced' };
      refreshState();
      return;
    }
    if (remoteBooks > 0) {
      lastOutcome = { kind: 'nothing' };
      refreshState();
      return;
    }
    lastOutcome = null;
    refreshState();
    return;
  }
  const pushed = Number(res.pushed) || 0;
  const pulled = Number(res.pulled) || 0;
  if (pushed > 0 || pulled > 0 || Number(res.books_imported) > 0) {
    lastOutcome = { kind: 'synced' };
  } else {
    lastOutcome = { kind: 'nothing' };
  }
  refreshState();
}

function refreshState() {
  const conflicts = currentConflicts();
  const stateNode = document.querySelector('[data-sync-state]');
  if (stateNode) {
    const base = outcomeSentence();
    const n = conflicts.length;
    stateNode.textContent = n
      ? `${base} ${n} ${n === 1 ? 'conflict needs' : 'conflicts need'} your choice.`
      : base;
  }
  const noticesNode = document.querySelector('[data-sync-notices]');
  if (noticesNode) {
    noticesNode.textContent = lastNotices.join(' ');
    noticesNode.hidden = lastNotices.length === 0;
  }
  updateConflictUi();
  const diagWrap = document.querySelector('[data-sync-diagnostic-wrap]');
  const diagNode = document.querySelector('[data-sync-diagnostic]');
  if (diagNode) {
    diagNode.textContent = diagnosticRef ? `Technical reference: ${diagnosticRef}` : '';
  }
  if (diagWrap) diagWrap.hidden = !diagnosticRef;
}

function labelFor(text, control) {
  const label = document.createElement('label');
  label.className = 'sync-settings-field';
  const span = document.createElement('span');
  span.textContent = text;
  label.append(span, control);
  return label;
}

function makeControls() {
  const panel = document.createElement('div');
  panel.setAttribute('data-sync-settings', '');
  panel.className = 'sync-panel';

  const state = document.createElement('p');
  state.className = 'sync-state';
  state.setAttribute('data-sync-state', '');
  state.setAttribute('role', 'status');
  state.setAttribute('aria-live', 'polite');

  const note = document.createElement('p');
  note.className = 'sync-honest-note';
  note.textContent =
    'Sync uses your own GitHub repository for the ledger and your own Hugging Face dataset for book files and covers. ' +
    'Each token is encrypted with your passphrase on this device before it is stored; tokens and passphrases are never included in backups or archives. ' +
    'When “Keep sync unlocked on this device” is on, the passphrase is stored privately in this app so sync restores itself when you reopen Gutter.';

  const rememberWrap = document.createElement('div');
  rememberWrap.className = 'sync-remember-box';
  const rememberLabel = document.createElement('label');
  rememberLabel.className = 'sync-remember';
  const rememberCheck = document.createElement('input');
  rememberCheck.type = 'checkbox';
  rememberCheck.setAttribute('data-sync-remember', '');
  rememberCheck.setAttribute('aria-label', 'Keep sync unlocked on this device');
  const rememberTitle = document.createElement('span');
  rememberTitle.className = 'sync-remember-title';
  rememberTitle.textContent = 'Keep sync unlocked on this device';
  rememberLabel.append(rememberCheck, rememberTitle);
  const rememberHint = document.createElement('p');
  rememberHint.className = 'sync-remember-hint';
  rememberHint.textContent =
    'Your passphrase stays in this app’s private storage so sync restores itself when you reopen Gutter. Turn this off if other people use this device.';
  rememberWrap.append(rememberLabel, rememberHint);
  rememberBox = rememberCheck;
  const savedChoice = readRememberChoice();
  rememberCheck.checked = Boolean(readRememberedPassphrase()) || savedChoice !== false;
  rememberCheck.addEventListener('change', () => {
    setRememberChoice(rememberCheck.checked);
    if (!rememberCheck.checked) clearRememberedPassphrase();
    refreshState();
  });

  const scope = document.createElement('div');
  scope.className = 'sync-scope';
  scope.setAttribute('data-sync-scope', '');
  const scopeHeading = document.createElement('p');
  scopeHeading.className = 'sync-scope-heading';
  scopeHeading.textContent = 'What your configured sync carries';
  const scopeList = document.createElement('ul');
  scopeList.className = 'sync-scope-list';
  for (const [name, detail] of [
    ['Books and files', 'book files and cover files travel through your two configured remotes'],
    ['Reading positions', 'where you left off in each book'],
    ['Marks and notes', 'highlights, marks and notes, with additive mark colour and style fields preserved'],
    ['Tags', 'book tags'],
    ['Status and favourites', 'reading status and favourite flags'],
    ['Collections', 'collection definitions and book membership'],
    ['Edited book records', 'edited title, author, series, publisher and description'],
    ['Custom covers', 'custom cover images and references; cover bytes are verified against their content hash before being accepted, and a missing or mismatched cover is reported plainly without blocking other data'],
    ['Reading history and goal', 'dated reading sessions and your daily goal'],
    ['View, sort and reading preferences', 'shelf view and sort, reading size, line height, typeface and recent items'],
  ]) {
    const li = document.createElement('li');
    li.className = 'sync-scope-row';
    const strong = document.createElement('strong');
    strong.textContent = name;
    const span = document.createElement('span');
    span.className = 'sync-scope-state';
    span.textContent = `${detail.charAt(0).toUpperCase()}${detail.slice(1)}.`;
    li.append(strong, span);
    scopeList.append(li);
  }
  const localOnly = document.createElement('p');
  localOnly.className = 'sync-scope-local';
  localOnly.textContent =
    'Local to this browser only: reader theme tone and Scrolled/Paginated mode stay in local storage and are not synced. ' +
    'When two devices change the same field while apart, both values are kept and shown as a conflict for you to resolve explicitly.';
  scope.append(scopeHeading, scopeList, localOnly);

  const conflictsBox = document.createElement('div');
  conflictsBox.className = 'sync-conflicts-box';
  conflictsBox.setAttribute('data-sync-conflicts', '');
  const conflictCount = document.createElement('p');
  conflictCount.className = 'sync-conflict-count';
  conflictCount.setAttribute('data-sync-conflict-count', '');
  conflictCount.setAttribute('role', 'status');
  conflictCount.setAttribute('aria-live', 'polite');
  const conflictBtn = document.createElement('button');
  conflictBtn.type = 'button';
  conflictBtn.className = 'sync-conflict-open';
  conflictBtn.setAttribute('data-sync-conflicts-open', '');
  conflictBtn.setAttribute('aria-haspopup', 'dialog');
  conflictBtn.setAttribute('aria-controls', 'conflict-dialog');
  conflictBtn.textContent = 'Review conflicts';
  conflictBtn.hidden = true;
  conflictBtn.addEventListener('click', () => openConflictDialog(conflictBtn));
  conflictsBox.append(conflictCount, conflictBtn);

  const conflictHost = document.createElement('div');
  conflictHost.className = 'sync-conflict-host';
  conflictHost.setAttribute('data-conflict-host', '');

  const notices = document.createElement('p');
  notices.className = 'sync-notices';
  notices.setAttribute('data-sync-notices', '');
  notices.setAttribute('role', 'status');
  notices.setAttribute('aria-live', 'polite');
  notices.hidden = true;

  const form = document.createElement('div');
  form.className = 'sync-settings-form';

  const provider = document.createElement('select');
  provider.setAttribute('data-sync-provider', '');
  provider.setAttribute('aria-label', 'Sync provider');
  for (const option of PROVIDERS) {
    const node = document.createElement('option');
    node.value = option.value;
    node.textContent = option.label;
    provider.append(node);
  }

  const repo = document.createElement('input');
  repo.type = 'text';
  repo.setAttribute('data-sync-repo', '');
  repo.setAttribute('placeholder', 'owner/repo');
  repo.setAttribute('aria-label', 'Repository');
  repo.autocomplete = 'off';

  const base = document.createElement('input');
  base.type = 'url';
  base.setAttribute('data-sync-base', '');
  base.setAttribute('placeholder', 'Leave blank for the hosted service');
  base.setAttribute('aria-label', 'API base URL');
  base.autocomplete = 'off';

  const token = document.createElement('input');
  token.type = 'password';
  token.setAttribute('data-sync-token', '');
  token.setAttribute('placeholder', 'Access token');
  token.setAttribute('aria-label', 'Access token');
  token.autocomplete = 'off';
  token.spellcheck = false;

  const passphrase = document.createElement('input');
  passphrase.type = 'password';
  passphrase.setAttribute('data-sync-passphrase', '');
  passphrase.setAttribute('placeholder', 'Passphrase');
  passphrase.setAttribute('aria-label', 'Passphrase');
  passphrase.autocomplete = 'new-password';

  const passphraseConfirm = document.createElement('input');
  passphraseConfirm.type = 'password';
  passphraseConfirm.setAttribute('data-sync-passphrase-confirm', '');
  passphraseConfirm.setAttribute('placeholder', 'Re-enter passphrase to confirm');
  passphraseConfirm.setAttribute('aria-label', 'Confirm passphrase');
  passphraseConfirm.autocomplete = 'new-password';

  const save = document.createElement('button');
  save.type = 'button';
  save.setAttribute('data-sync-save', '');
  save.textContent = 'Save';

  const unlock = document.createElement('button');
  unlock.type = 'button';
  unlock.setAttribute('data-sync-unlock', '');
  unlock.textContent = 'Unlock';

  const forget = document.createElement('button');
  forget.type = 'button';
  forget.setAttribute('data-sync-forget', '');
  forget.textContent = 'Forget';

  const status = document.createElement('p');
  status.setAttribute('data-sync-status', '');
  status.className = 'sync-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.textContent = 'No account action taken yet.';

  form.append(
    labelFor('Provider', provider),
    labelFor('Repository', repo),
    labelFor('API base', base),
    labelFor('Token', token),
    labelFor('Passphrase', passphrase),
    labelFor('Confirm passphrase', passphraseConfirm)
  );

  const actions = document.createElement('div');
  actions.className = 'sync-settings-actions';
  actions.append(save, unlock, forget);
  form.append(actions, status);

  const diagWrap = document.createElement('details');
  diagWrap.className = 'diagnostics sync-diagnostics';
  diagWrap.setAttribute('data-sync-diagnostic-wrap', '');
  diagWrap.hidden = true;
  const diagSummary = document.createElement('summary');
  diagSummary.textContent = 'Sync diagnostics';
  const diagNote = document.createElement('p');
  diagNote.className = 'diagnostics-note';
  diagNote.textContent = 'Secondary technical reference for troubleshooting only. The status sentence above is the message to act on.';
  const diagText = document.createElement('p');
  diagText.className = 'sync-diagnostic';
  diagText.setAttribute('data-sync-diagnostic', '');
  diagWrap.append(diagSummary, diagNote, diagText);

  // Optional CLI-assisted setup.  The local server bridge checks gh/hf
  // sign-in, opens the CLI's own authorization terminal when asked, and
  // inspects/creates only the single GitHub repository and Hugging Face
  // dataset entered here.  It never lists or searches any other repo/dataset.
  async function cliPost(pathname, payload) {
    let response;
    try {
      response = await fetch(pathname, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload || {}),
        cache: 'no-store',
      });
    } catch {
      return { ok: false, code: 'NO_SERVER', message: 'The local Gutter server is not reachable. Is gutter.service running?' };
    }
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok) {
      return {
        ok: false,
        code: (data && data.code) || 'NO_SERVER',
        message:
          (data && data.message) ||
          'The local CLI setup helper is not available on this server. Use the manual form below instead.',
      };
    }
    if (!data || typeof data !== 'object') {
      return { ok: false, code: 'NO_SERVER', message: 'The local CLI setup helper returned an unreadable answer.' };
    }
    return data;
  }

  function buildCliPanel() {
    const wrapper = document.createElement('details');
    wrapper.className = 'sync-cli-setup';
    wrapper.setAttribute('data-sync-cli', '');
    const summary = document.createElement('summary');
    summary.textContent = 'Set up with gh and hf CLIs';
    const body = document.createElement('div');
    body.className = 'sync-cli-body';

    const warning = document.createElement('p');
    warning.className = 'sync-cli-warning';
    warning.textContent =
      'CLI setup uses the accounts already signed in to gh and hf on this computer. Those CLI tokens are broad: a gh login can reach every repository your GitHub account can reach, and an hf login can reach every dataset your Hugging Face account can reach. ' +
      'Gutter itself only reads and writes the one GitHub repository and one Hugging Face dataset you enter below. It never lists, searches or touches your other repositories or datasets. ' +
      'For the narrowest access, use fine-grained tokens scoped to just those two remotes in the manual form instead. Gutter seals both CLI tokens with your passphrase before storing them on this device.';
    const tools = document.createElement('div');
    tools.className = 'sync-cli-tools';
    tools.setAttribute('data-cli-tools', '');

    const ghRepo = document.createElement('input');
    ghRepo.type = 'text';
    ghRepo.setAttribute('data-cli-github-repo', '');
    ghRepo.setAttribute('placeholder', 'owner/repo');
    ghRepo.setAttribute('aria-label', 'GitHub repository for CLI setup');
    ghRepo.autocomplete = 'off';

    const hfData = document.createElement('input');
    hfData.type = 'text';
    hfData.setAttribute('data-cli-hf-dataset', '');
    hfData.setAttribute('placeholder', 'owner/dataset');
    hfData.setAttribute('aria-label', 'Hugging Face dataset for CLI setup');
    hfData.autocomplete = 'off';

    const cliPass = document.createElement('input');
    cliPass.type = 'password';
    cliPass.setAttribute('data-cli-passphrase', '');
    cliPass.setAttribute('placeholder', 'Passphrase');
    cliPass.setAttribute('aria-label', 'Passphrase for sealing CLI tokens');
    cliPass.autocomplete = 'new-password';

    const cliPassConfirm = document.createElement('input');
    cliPassConfirm.type = 'password';
    cliPassConfirm.setAttribute('data-cli-passphrase-confirm', '');
    cliPassConfirm.setAttribute('placeholder', 'Re-enter passphrase to confirm');
    cliPassConfirm.setAttribute('aria-label', 'Confirm passphrase for sealing CLI tokens');
    cliPassConfirm.autocomplete = 'new-password';

    const connect = document.createElement('button');
    connect.type = 'button';
    connect.setAttribute('data-cli-connect', '');
    connect.textContent = 'Connect with gh + hf';

    const refresh = document.createElement('button');
    refresh.type = 'button';
    refresh.setAttribute('data-cli-refresh', '');
    refresh.textContent = 'Check CLI sign-in';

    const copy = document.createElement('button');
    copy.type = 'button';
    copy.setAttribute('data-cli-copy', '');
    copy.textContent = 'Copy sign-in commands';

    const actions = document.createElement('div');
    actions.className = 'sync-settings-actions sync-cli-actions';
    actions.append(connect, refresh, copy);

    const statusLine = document.createElement('p');
    statusLine.className = 'sync-cli-status';
    statusLine.setAttribute('data-cli-status', '');
    statusLine.setAttribute('role', 'status');
    statusLine.setAttribute('aria-live', 'polite');
    statusLine.textContent = 'Not checked yet. Open to check gh and hf.';

    const hint = document.createElement('p');
    hint.className = 'sync-cli-hint';
    hint.textContent =
      'If a terminal does not open, run these in your own terminal: gh auth login (GitHub) and hf auth login (Hugging Face). ' +
      'If the two remotes already hold Gutter data, connecting recovers it; if they are empty, connecting creates a new sync from this device.';

    body.append(
      warning,
      tools,
      labelFor('GitHub repository', ghRepo),
      labelFor('Hugging Face dataset', hfData),
      labelFor('Passphrase', cliPass),
      labelFor('Confirm passphrase', cliPassConfirm),
      actions,
      statusLine,
      hint
    );
    wrapper.append(summary, body);

    let checked = null;
    let pollTimer = null;
    let busy = false;
    let statusVersion = 0;

    function setCliStatus(text) {
      statusVersion += 1;
      statusLine.textContent = String(text || '');
    }

    function stopPoll() {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }

    function renderTools(data) {
      tools.textContent = '';
      for (const key of ['github', 'huggingface']) {
        const info = data && data[key];
        if (!info) continue;
        const row = document.createElement('div');
        row.className = 'sync-cli-tool';
        row.setAttribute('data-cli-tool', key);
        const name = document.createElement('span');
        name.className = 'sync-cli-tool-name';
        name.textContent = info.label || key;
        const stateText = document.createElement('span');
        stateText.className = 'sync-cli-tool-state';
        if (!info.installed) {
          stateText.textContent = 'not installed';
          row.append(name, stateText);
          const install = document.createElement('span');
          install.className = 'sync-cli-tool-help';
          install.textContent = info.install || '';
          row.append(install);
        } else if (info.authenticated) {
          stateText.textContent = info.account ? `signed in as ${info.account}` : 'signed in';
          row.append(name, stateText);
        } else {
          stateText.textContent = 'installed, not signed in';
          const authorize = document.createElement('button');
          authorize.type = 'button';
          authorize.setAttribute('data-cli-authorize', key);
          authorize.textContent = key === 'github' ? 'Open gh authorization terminal' : 'Open hf authorization terminal';
          authorize.addEventListener('click', () => authorizeCli(key));
          row.append(name, stateText, authorize);
        }
        tools.append(row);
      }
    }

    async function refreshCliStatus(options = {}) {
      const startedAt = statusVersion;
      const data = await cliPost('/api/cli/status', {});
      const fresh = statusVersion === startedAt;
      if (!data || !data.ok) {
        checked = null;
        tools.textContent = '';
        const unavailable = document.createElement('p');
        unavailable.className = 'sync-cli-unavailable';
        unavailable.textContent =
          (data && data.message) || 'CLI setup is not available on this server. Use the manual form below.';
        tools.append(unavailable);
        connect.disabled = true;
        if (!options.quiet && fresh) setCliStatus('CLI helper unavailable here; use the manual form below.');
        return null;
      }
      checked = data;
      renderTools(data);
      connect.disabled = busy || false;
      const gh = data.github || {};
      const hf = data.huggingface || {};
      if (!fresh) return data;
      if (!gh.installed || !hf.installed) {
        const missing = [];
        if (!gh.installed) missing.push('gh');
        if (!hf.installed) missing.push('hf');
        if (!options.quiet) setCliStatus(`${missing.join(' and ')} not installed. Install from the instructions above, then check sign-in again.`);
        stopPoll();
      } else if (!gh.authenticated || !hf.authenticated) {
        const need = [];
        if (!gh.authenticated) need.push('GitHub');
        if (!hf.authenticated) need.push('Hugging Face');
        if (!options.quiet) setCliStatus(`${need.join(' and ')} CLI sign-in needed. Open the authorization terminal, finish there, then check sign-in again.`);
      } else if (!options.quiet) {
        setCliStatus('gh and hf are both signed in. Enter the repository, dataset and passphrase, then connect.');
        stopPoll();
      }
      return data;
    }

    function startPoll() {
      stopPoll();
      let ticks = 0;
      pollTimer = setInterval(async () => {
        ticks += 1;
        if (ticks > 120 || !wrapper.isConnected) {
          stopPoll();
          return;
        }
        const data = await refreshCliStatus({ quiet: true });
        if (data && data.github && data.huggingface && data.github.authenticated && data.huggingface.authenticated) {
          setCliStatus('Both CLIs are signed in. Enter the repository, dataset and passphrase, then connect.');
          stopPoll();
        }
      }, 2500);
    }

    async function authorizeCli(provider) {
      const label = provider === 'github' ? 'GitHub' : 'Hugging Face';
      setCliStatus(`Opening the ${label} sign-in terminal…`);
      const out = await cliPost('/api/cli/authorize', { provider });
      if (!out || !out.ok) {
        setCliStatus((out && out.message) || `The ${label} authorization terminal could not be opened. Use the command shown above in your own terminal.`);
        return;
      }
      if (out.already) {
        setCliStatus(out.message || `${label} is already signed in.`);
        await refreshCliStatus({ quiet: false });
        return;
      }
      setCliStatus(out.message || `Opened a terminal for ${label} sign-in. Finish there, then check sign-in again.`);
      startPoll();
    }

    wrapper.addEventListener('toggle', () => {
      if (wrapper.open && !checked) refreshCliStatus();
    });

    refresh.addEventListener('click', async () => {
      setCliStatus('Checking gh and hf sign-in…');
      const data = await refreshCliStatus();
      if (data && data.github && data.huggingface && data.github.installed && data.huggingface.installed) {
        const ghReady = data.github.authenticated;
        const hfReady = data.huggingface.authenticated;
        if (ghReady && hfReady) {
          setCliStatus('gh and hf are both signed in. Enter the repository, dataset and passphrase, then connect.');
        } else if (!ghReady || !hfReady) {
          setCliStatus('Sign in to the remaining CLI above, then connect.');
        }
      }
    });

    copy.addEventListener('click', async () => {
      const text = 'gh auth login\nhf auth login';
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text);
          setCliStatus('Copied the two sign-in commands.');
          return;
        }
      } catch {
        /* fall through to the plain instruction */
      }
      setCliStatus('Run these in your own terminal: gh auth login and hf auth login.');
    });

    connect.addEventListener('click', async () => {
      if (busy) return;
      const gh = ghRepo.value.trim();
      const hf = hfData.value.trim();
      const pass = cliPass.value;
      if (!gh) {
        setCliStatus('Enter the GitHub repository as owner/repo.');
        ghRepo.focus();
        return;
      }
      if (!hf) {
        setCliStatus('Enter the Hugging Face dataset as owner/dataset.');
        hfData.focus();
        return;
      }
      if (!pass) {
        setCliStatus('Choose a passphrase; both CLI tokens are encrypted with it before they are stored.');
        cliPass.focus();
        return;
      }
      if (cliPassConfirm.value !== pass) {
        setCliStatus('The passphrases do not match. Nothing was stored on this device.');
        cliPassConfirm.focus();
        return;
      }
      busy = true;
      connect.disabled = true;
      refresh.disabled = true;
      try {
        setCliStatus('Checking your CLI sign-ins and the two configured remotes…');
        const prep = await cliPost('/api/cli/prepare', { githubRepo: gh, hfDataset: hf });
        if (!prep || !prep.ok) {
          const msg = (prep && prep.message) || 'The CLI setup could not check those remotes.';
          setCliStatus(msg);
          status.textContent = msg;
          await refreshCliStatus({ quiet: true });
          return;
        }
        const mode = prep.mode === 'recovery' ? 'recovery' : 'new';
        setCliStatus(
          mode === 'recovery'
            ? 'Existing Gutter data found in your remotes. Recovering it onto this device…'
            : 'Your remotes are empty. Creating a new sync from this device…'
        );

        const ghTok = await cliPost('/api/cli/token', { provider: 'github' });
        if (!ghTok || !ghTok.ok || !ghTok.token) {
          throw Object.assign(new Error((ghTok && ghTok.message) || 'The GitHub CLI token could not be read.'), { code: (ghTok && ghTok.code) || 'NO_TOKEN' });
        }
        const hfTok = await cliPost('/api/cli/token', { provider: 'huggingface' });
        if (!hfTok || !hfTok.ok || !hfTok.token) {
          throw Object.assign(new Error((hfTok && hfTok.message) || 'The Hugging Face CLI token could not be read.'), { code: (hfTok && hfTok.code) || 'NO_TOKEN' });
        }

        try {
          await saveToken({ provider: 'github', token: ghTok.token, passphrase: pass, repo: gh, base: '' });
        } catch (error) {
          throw Object.assign(new Error(mapSyncError(error, 'save')), { code: (error && error.code) || 'SAVE' });
        }
        try {
          await saveToken({ provider: 'huggingface', token: hfTok.token, passphrase: pass, repo: hf, base: '' });
        } catch (error) {
          throw Object.assign(new Error('The GitHub token was sealed, but the Hugging Face token could not be saved on this device. Try again.'), { code: (error && error.code) || 'SAVE' });
        }
        holders.set('github', { token: ghTok.token, repo: gh, base: '', branch: 'main' });
        holders.set('huggingface', { token: hfTok.token, repo: hf, base: '', branch: 'main' });
        markSealed('github');
        markUnlocked('github');
        markSealed('huggingface');
        markUnlocked('huggingface');
        persistRememberChoice(pass);
        cliPass.value = '';
        cliPassConfirm.value = '';
        diagnosticRef = '';
        emitUi('save', { provider: 'github' });
        emitUi('save', { provider: 'huggingface' });
        refreshState();

        // A fresh engine must bind to these remotes even if this tab had an
        // older account configured before.
        const prior = wiring();
        if (prior && typeof prior.disconnect === 'function') {
          try {
            prior.disconnect();
          } catch {
            /* the new configuration below still rebuilds the engine */
          }
        }
        config = null;

        let restoreOutcome = null;
        const captureRestore = (event) => {
          const detail = event && event.detail ? event.detail : {};
          if (detail.mode === 'restore') restoreOutcome = detail.result || null;
        };
        window.addEventListener('gutter:sync-result', captureRestore);
        try {
          await installConfig();
        } finally {
          window.removeEventListener('gutter:sync-result', captureRestore);
        }

        if (restoreOutcome && restoreOutcome.ok === false) {
          const code = String(restoreOutcome.error || 'SYNC_FAILED');
          lastOutcome = { kind: code === 'AUTH' ? 'error' : errorKind(code) };
          diagnosticRef = code;
          const msg = 'The sync account was saved, but your existing data could not be recovered yet. Your library is safe on this device; try Sync now or check Sync diagnostics.';
          status.textContent = msg;
          setCliStatus(msg);
          refreshState();
          return;
        }

        let syncResult = null;
        const live = wiring();
        if (live && typeof live.sync === 'function') {
          setCliStatus(
            mode === 'recovery'
              ? 'Existing data recovered; finishing sync…'
              : 'Pushing this device’s books and reading data to your new remotes…'
          );
          try {
            syncResult = await live.sync();
          } catch (error) {
            syncResult = { error: (error && error.code) || 'SYNC_FAILED' };
          }
        }
        if (syncResult && syncResult.error) {
          const code = String(syncResult.error);
          lastOutcome = { kind: code === 'AUTH' ? 'error' : errorKind(code) };
          diagnosticRef = code;
          const msg = 'The sync account was saved, but the first sync could not finish. Your library is safe on this device; try Sync now later.';
          status.textContent = msg;
          setCliStatus(msg);
        } else if (mode === 'recovery') {
          lastOutcome = { kind: 'restored' };
          const imported = Number(restoreOutcome && restoreOutcome.books_imported) || 0;
          const pulled = Number(restoreOutcome && (restoreOutcome.pulled || restoreOutcome.note_ops)) || 0;
          const detail = imported > 0 ? `${imported} ${imported === 1 ? 'book was' : 'books were'} restored.` : '';
          const msg = `Recovered existing Gutter sync from ${gh} and ${hf}.${detail ? ` ${detail}` : ''}`;
          status.textContent = msg;
          setCliStatus(msg);
        } else {
          lastOutcome = { kind: 'synced' };
          const pushed = Number(syncResult && syncResult.pushed) || 0;
          const msg = `Created a new Gutter sync from this device in ${gh} and ${hf}. Use Sync now in the header when you want to sync.`;
          status.textContent = msg;
          setCliStatus(msg);
        }
        refreshState();
        await refreshCliStatus({ quiet: true });
      } catch (error) {
        const message = (error && error.message) || 'CLI setup could not finish. Check the message and try again.';
        diagnosticRef = (error && error.code) || '';
        status.textContent = message;
        setCliStatus(message);
        refreshState();
      } finally {
        busy = false;
        connect.disabled = false;
        refresh.disabled = false;
      }
    });

    return wrapper;
  }

  const cliPanel = buildCliPanel();

  panel.append(state, note, rememberWrap, scope, conflictsBox, conflictHost, notices, cliPanel, form, diagWrap);

  provider.addEventListener('change', () => {
    lastOutcome = null;
    diagnosticRef = '';
    status.textContent = `${providerLabel(provider.value)} selected.`;
    refreshState();
  });

  save.addEventListener('click', async () => {
    const providerValue = provider.value;
    const tokenValue = token.value.trim();
    const passValue = passphrase.value;
    const repoValue = repo.value.trim();
    const baseValue = base.value.trim();
    if (!tokenValue) {
      status.textContent = 'Paste a token first; nothing is stored until it is sealed.';
      return;
    }
    if (!passValue) {
      status.textContent = 'Choose a passphrase; the token is encrypted with it before it is stored.';
      return;
    }
    if (passphraseConfirm.value !== passValue) {
      status.textContent = 'The passphrases do not match. Nothing was stored on this device.';
      passphraseConfirm.focus();
      return;
    }
    try {
      await saveToken({
        provider: providerValue,
        token: tokenValue,
        passphrase: passValue,
        repo: repoValue,
        base: baseValue,
      });
      holders.set(providerValue, {
        token: tokenValue,
        repo: repoValue,
        base: baseValue,
        branch: 'main',
      });
      markSealed(providerValue);
      markUnlocked(providerValue);
      persistRememberChoice(passValue);
      emitUi('save', { provider: providerValue });
      token.value = '';
      diagnosticRef = '';
      lastOutcome = { kind: 'saved', provider: providerLabel(providerValue) };
      status.textContent =
        rememberBox && rememberBox.checked
          ? `Saved encrypted ${providerLabel(providerValue)} account. Kept unlocked on this device.`
          : `Saved encrypted ${providerLabel(providerValue)} account. Unlocked for this session.`;
      refreshState();
      await installConfig();
      refreshState();
    } catch (error) {
      diagnosticRef = String((error && (error.code || error.message)) || 'ERROR');
      lastOutcome = { kind: errorKind(error) };
      status.textContent = mapSyncError(error, 'save');
      refreshState();
    }
  });

  unlock.addEventListener('click', async () => {
    const providerValue = provider.value;
    const passValue = passphrase.value;
    if (!passValue) {
      status.textContent = 'Enter the passphrase that sealed the stored token.';
      return;
    }
    try {
      const opened = await unlockToken(providerValue, passValue);
      holders.set(providerValue, {
        token: opened.token,
        repo: opened.repo,
        base: opened.base,
        branch: opened.branch || 'main',
      });
      markSealed(providerValue);
      markUnlocked(providerValue);
      persistRememberChoice(passValue);
      emitUi('unlock', { provider: providerValue });
      if (opened.repo) repo.value = opened.repo;
      if (opened.base) base.value = opened.base;
      if (rememberBox && rememberBox.checked) {
        const other = providerValue === 'github' ? 'huggingface' : 'github';
        if (!holders.has(other)) {
          try {
            if (await hasToken(other)) {
              const openedOther = await unlockToken(other, passValue);
              holders.set(other, {
                token: openedOther.token,
                repo: openedOther.repo,
                base: openedOther.base,
                branch: openedOther.branch || 'main',
              });
              markSealed(other);
              markUnlocked(other);
              emitUi('unlock', { provider: other });
            }
          } catch {
            /* the other provider may use a different passphrase; unlock it on its own */
          }
        }
      }
      diagnosticRef = '';
      lastOutcome = { kind: 'unlocked', provider: providerLabel(providerValue) };
      status.textContent =
        rememberBox && rememberBox.checked
          ? `Unlocked ${providerLabel(providerValue)}. Sync will stay unlocked on this device.`
          : `Unlocked ${providerLabel(providerValue)} for this session.`;
      refreshState();
      await installConfig();
      refreshState();
    } catch (error) {
      diagnosticRef = String((error && (error.code || error.message)) || 'ERROR');
      lastOutcome = { kind: errorKind(error) };
      status.textContent = mapSyncError(error, 'unlock');
      refreshState();
      refreshSealedState()
        .then(() => {
          refreshState();
          emitUi('sealed-check', { provider: providerValue });
        })
        .catch(() => {});
    }
  });

  forget.addEventListener('click', async () => {
    const providerValue = provider.value;
    try {
      await forgetToken(providerValue);
      holders.delete(providerValue);
      unmarkSealed(providerValue);
      markLocked(providerValue);
      const syncWiring = wiring();
      if (syncWiring && typeof syncWiring.disconnect === 'function') {
        try {
          syncWiring.disconnect();
        } catch {
          /* the header still reflects the shared locked state */
        }
      }
      token.value = '';
      passphrase.value = '';
      diagnosticRef = '';
      lastOutcome = null;
      try {
        if (!(await hasToken('github')) && !(await hasToken('huggingface'))) {
          clearRememberedPassphrase();
          if (rememberBox) rememberBox.checked = false;
        }
      } catch {
        /* keeping the remembered passphrase is harmless when a record remains */
      }
      emitUi('forget', { provider: providerValue });
      status.textContent = `${providerLabel(providerValue)} account forgotten; the sealed record was removed.`;
      refreshState();
    } catch (error) {
      diagnosticRef = String((error && (error.code || error.message)) || 'ERROR');
      lastOutcome = { kind: errorKind(error) };
      status.textContent = mapSyncError(error, 'forget');
      refreshState();
    }
  });

  return panel;
}

function bind() {
  if (bound) return;
  bound = true;
  window.addEventListener('gutter:sync-result', (event) => {
    const detail = event && event.detail ? event.detail : {};
    handleOutcome(detail.mode || 'sync', detail.result);
  });
  window.addEventListener('gutter:sync-working', () => {
    diagnosticRef = '';
    lastOutcome = { kind: 'working' };
    refreshState();
  });
  window.addEventListener('gutter:sync-configured', () => {
    if (lastOutcome && ['saved', 'unlocked'].includes(lastOutcome.kind)) {
      refreshState();
      return;
    }
    lastOutcome = null;
    refreshState();
  });
  window.addEventListener('gutter:settings-shown', () => {
    refreshState();
  });
}

/**
 * Mount the Sync & accounts panel inside the Settings view (or the legacy
 * `.library-details` host if a caller still passes that scope).  Safe to call
 * more than once: the second call returns the panel already in place.
 */
export function mountSyncSettings(scope) {
  const search = scope && typeof scope.querySelector === 'function' ? scope : document;
  const existing = document.querySelector('[data-sync-settings]');
  if (existing) return existing;
  const host =
    search.querySelector('[data-settings-sync]') ||
    search.querySelector('#settings-sync') ||
    search.querySelector('.library-details');
  if (!host) return null;
  const panel = makeControls();
  host.append(panel);
  refreshState();
  return panel;
}

export function syncSettingsRecord(provider) {
  return readTokenRecord(provider);
}

async function autoUnlockRemembered() {
  const pass = readRememberedPassphrase();
  if (!pass) return false;
  let sealed = null;
  try {
    sealed = await refreshSealedState();
  } catch {
    sealed = new Set();
  }
  let unlockedAny = false;
  for (const provider of ['github', 'huggingface']) {
    if (!sealed.has(provider) || holders.has(provider)) continue;
    try {
      const opened = await unlockToken(provider, pass);
      holders.set(provider, {
        token: opened.token,
        repo: opened.repo,
        base: opened.base,
        branch: opened.branch || 'main',
      });
      markSealed(provider);
      markUnlocked(provider);
      unlockedAny = true;
    } catch (error) {
      if (error && error.code === 'DECRYPT') {
        clearRememberedPassphrase();
        if (rememberBox) rememberBox.checked = false;
        return false;
      }
    }
  }
  if (!unlockedAny) return false;
  emitUi('unlock', { provider: 'saved' });
  const statusNode = document.querySelector('[data-sync-status]');
  if (statusNode) statusNode.textContent = 'Unlocked saved sync on this device.';
  try {
    await installConfig();
  } catch {
    /* the unlocked account is still usable for Sync now */
  }
  refreshState();
  return true;
}

async function boot() {
  try {
    await refreshSealedState().catch(() => {});
    bind();
    mountSyncSettings(document);
    refreshState();
    await autoUnlockRemembered();
  } catch {
    /* the panel mounts when Settings is ready */
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
}

export default mountSyncSettings;

try {
  installWiring();
} catch {
  /* a windowless import has no shelf to wire */
}
