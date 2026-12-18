// The quiet shelf sync surface: one sentence in the shelf header with one
// text action, and one small bordered sheet with the state, the honest privacy
// sentence, the primary action, the shipped account form link and Close.
//
// It owns no engine and no configuration: it speaks to the shelf controller
// through window.__gutterSyncWiring and listens for the controller's one
// `gutter:sync-result` event.  Shared sealed/unlocked status comes from
// app/sync/status.js so the header and Settings tell the same honest story.

import {
  anySealed,
  sealedLabel,
  isUnlocked,
  refreshSealedState,
} from './status.js';
import {
  isAutoSyncEnabled,
  setAutoSyncEnabled,
  startAutoSync,
} from './auto.js';

const PRIVACY =
  'Your books, marks, notes, organisation, reading history, preferences and verified cover bytes go only to the GitHub repository and Hugging Face dataset you configure. Nothing goes anywhere else.';

let host = null;
let lineText = null;
let control = null;
let sheet = null;
let sheetState = null;
let sheetAction = null;
let sheetAccount = null;
let sheetAuto = null;
let sheetClose = null;
let returnFocus = null;
let listenersBound = false;
let lastOutcome = null;

function wiring() {
  try {
    return typeof window !== 'undefined' ? window.__gutterSyncWiring || null : null;
  } catch {
    return null;
  }
}

function configured() {
  return isUnlocked();
}

function conflictCount() {
  const w = wiring();
  if (!w || typeof w.engine !== 'function') return 0;
  try {
    const eng = w.engine();
    if (!eng || typeof eng.conflicts !== 'function') return 0;
    const list = eng.conflicts();
    return Array.isArray(list) ? list.length : 0;
  } catch {
    return 0;
  }
}

function withConflictNote(text) {
  const n = conflictCount();
  if (!n) return text;
  return `${text} ${n} ${n === 1 ? 'conflict needs' : 'conflicts need'} your choice.`;
}

function bookCount() {
  try {
    const lib = globalThis.__gutterLibrary;
    if (lib && Array.isArray(lib.books)) return lib.books.length;
  } catch {
    /* fall through to the DOM */
  }
  const list = document.getElementById('shelf-list');
  return list ? list.querySelectorAll(':scope > li').length : 0;
}

function computeLine() {
  const books = bookCount();
  if (!configured()) {
    if (anySealed()) {
      return `${sealedLabel()} sync is saved on this device, locked until you unlock it for this visit.`;
    }
    if (books === 0) return 'No books yet, and sync is off.';
    return 'Sync is off on this device.';
  }
  const kind = lastOutcome && lastOutcome.kind;
  let base = '';
  if (kind === 'working') base = 'Syncing…';
  else if (kind === 'offline') base = 'Offline. Changes are safe here and will sync when the network returns.';
  else if (kind === 'locked') base = 'Unlock this account for this visit first.';
  else if (kind === 'decrypt') base = 'That passphrase did not unlock the stored token. Nothing was changed.';
  else if (kind === 'error') base = 'Sync could not finish. Your library is safe on this device.';
  else if (kind === 'restored' && books > 0) base = 'Restored. Your library is on both devices.';
  else if (kind === 'synced') base = 'Synced. Your library is on both devices.';
  else if (kind === 'nothing') base = 'Nothing new. Your library is on both devices.';
  else if (books === 0) base = 'No books yet; there is nothing to sync.';
  else if (isAutoSyncEnabled()) base = 'Sync is set up on this device. Automatic sync is on.';
  else base = 'Sync is set up on this device. Use Sync now when you want to sync.';
  return withConflictNote(base);
}

function sheetStateText() {
  if (!configured()) {
    if (anySealed()) {
      return `A sync account (${sealedLabel()}) is saved on this device but locked until you unlock it for this visit. Open Settings → Sync & accounts to unlock it.`;
    }
    return bookCount() > 0
      ? 'No sync account is set up on this device. Open Settings → Sync & accounts to add one and sync this library.'
      : 'No sync account is set up on this device. Open Settings → Sync & accounts to add one.';
  }
  return computeLine();
}

function refresh() {
  const ready = configured();
  const actionLabel = ready ? 'Sync now' : anySealed() ? 'Unlock in Settings' : 'Set up sync';
  if (lineText) lineText.textContent = computeLine();
  if (sheetState) sheetState.textContent = sheetStateText();
  if (control) control.textContent = actionLabel;
  if (sheetAction) sheetAction.textContent = actionLabel;
  // When sync is off or locked the primary action already opens the shipped
  // account form in Settings; keeping a second Account settings button would
  // duplicate the same destination.
  if (sheetAccount) sheetAccount.hidden = !ready;
  if (sheetAuto) sheetAuto.checked = isAutoSyncEnabled();
}

function handleOutcome(mode, result) {
  const res = result || {};
  if (res.error) {
    const code = String(res.error);
    const offline = /NETWORK|network|fetch|Failed to fetch|abort|offline/i.test(code);
    const kind = code === 'NO_TOKEN' ? 'locked' : code === 'DECRYPT' ? 'decrypt' : offline ? 'offline' : 'error';
    lastOutcome = { kind };
    refresh();
    return;
  }
  if (mode === 'restore') {
    if (res.ok === false) {
      lastOutcome = { kind: 'error' };
      refresh();
      return;
    }
    if (Number(res.pulled) > 0 || Number(res.books_imported) > 0) {
      lastOutcome = { kind: 'restored' };
      refresh();
      return;
    }
    const uploaded = Number(res.books_uploaded) || 0;
    const remoteBooks = Number(res.remote_books) || 0;
    if (uploaded > 0) {
      // The restore uploaded local books the remote lacked; the library is on
      // both devices now.
      lastOutcome = { kind: 'synced' };
      refresh();
      return;
    }
    if (remoteBooks > 0) {
      // The remote already holds this library and nothing needed to change.
      lastOutcome = { kind: 'nothing' };
      refresh();
      return;
    }
    // A truly empty remote (or an upload that did not happen) has nothing
    // agreed on both sides; keep the honest state rather than claiming both
    // devices.
    lastOutcome = null;
    refresh();
    return;
  }
  const pushed = Number(res.pushed) || 0;
  const pulled = Number(res.pulled) || 0;
  if (pushed > 0 || pulled > 0 || Number(res.books_imported) > 0) {
    lastOutcome = { kind: 'synced' };
  } else {
    lastOutcome = { kind: 'nothing' };
  }
  refresh();
}

function focusables() {
  if (!sheet) return [];
  return [...sheet.querySelectorAll('button, a[href], input, [tabindex]')].filter((el) => {
    if (el.disabled || el.tabIndex < 0) return false;
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  });
}

function onKeydown(event) {
  if (!sheet || sheet.hidden) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeSheet(true);
    return;
  }
  if (event.key === 'Tab') {
    const items = focusables();
    if (!items.length) return;
    const active = document.activeElement;
    const at = items.indexOf(active);
    if (event.shiftKey) {
      if (at <= 0) {
        event.preventDefault();
        items[items.length - 1].focus();
      }
    } else if (at < 0 || at === items.length - 1) {
      event.preventDefault();
      items[0].focus();
    }
  }
}

function onOutside(event) {
  if (!sheet || sheet.hidden) return;
  const target = event.target;
  if (!target) return;
  if (sheet.contains(target)) return;
  if (control && control.contains(target)) return;
  event.preventDefault();
  event.stopPropagation();
  closeSheet(true);
}

function positionSheet() {
  if (!sheet || sheet.hidden) return;
  if (window.innerWidth <= 720) {
    sheet.style.top = '';
    sheet.style.bottom = '';
    return;
  }
  const front = document.querySelector('#shelf .front');
  const top = front ? Math.round(front.getBoundingClientRect().bottom + 16) : 144;
  sheet.style.top = `${Math.max(0, top)}px`;
  sheet.style.bottom = 'auto';
}

function lockSheetBackground() {
  const a11y = typeof window !== 'undefined' ? window.__gutterA11y : null;
  if (!a11y) return;
  const els = [document.querySelector('main'), document.querySelector('.masthead'), document.querySelector('.skip')];
  a11y.lockBackground('sheet', els);
}

function unlockSheetBackground() {
  const a11y = typeof window !== 'undefined' ? window.__gutterA11y : null;
  if (a11y) a11y.unlockBackground('sheet');
}

function openSheet() {
  if (!sheet) return;
  refresh();
  returnFocus = control || document.activeElement;
  sheet.hidden = false;
  if (control) control.setAttribute('aria-expanded', 'true');
  lockSheetBackground();
  positionSheet();
  document.addEventListener('keydown', onKeydown, true);
  document.addEventListener('pointerdown', onOutside, true);
  const first = sheetAction || focusables()[0];
  if (first) {
    try {
      first.focus({ preventScroll: true });
    } catch {
      /* focus stays on the control if the sheet cannot take it */
    }
  }
}

function closeSheet(focusBack) {
  if (!sheet) return;
  const wasOpen = !sheet.hidden;
  sheet.hidden = true;
  if (control) control.setAttribute('aria-expanded', 'false');
  unlockSheetBackground();
  document.removeEventListener('keydown', onKeydown, true);
  document.removeEventListener('pointerdown', onOutside, true);
  if (wasOpen && focusBack) {
    const target = returnFocus || control;
    const refocus = () => {
      if (target && typeof target.focus === 'function') {
        try {
          target.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
    };
    refocus();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(refocus);
  }
}

function openAccountSettings() {
  closeSheet(false);
  try {
    window.dispatchEvent(new CustomEvent('gutter:show-settings', { detail: {} }));
  } catch {
    /* the settings view is still reachable through the primary navigation */
  }
  const provider = document.querySelector('[data-sync-provider]');
  if (provider) {
    try {
      provider.focus({ preventScroll: true });
    } catch {
      /* the form is still reachable */
    }
    requestAnimationFrame(() => {
      try {
        if (document.activeElement !== provider) provider.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    });
  }
}

async function runPrimary() {
  if (!configured()) {
    openAccountSettings();
    return;
  }
  const w = wiring();
  if (!w || typeof w.sync !== 'function') {
    lastOutcome = { kind: 'error' };
    refresh();
    return;
  }
  lastOutcome = { kind: 'working' };
  refresh();
  try {
    window.dispatchEvent(new CustomEvent('gutter:sync-working', { detail: {} }));
  } catch {
    /* the sheet still shows its own working sentence */
  }
  try {
    await w.sync();
  } catch (error) {
    handleOutcome('sync', { error: (error && (error.code || error.message)) || 'SYNC_FAILED' });
  }
}

function buildSheet() {
  const aside = document.createElement('aside');
  aside.id = 'shelf-sync-sheet';
  aside.className = 'shelf-sync-sheet';
  aside.setAttribute('role', 'dialog');
  aside.setAttribute('aria-modal', 'true');
  aside.setAttribute('aria-labelledby', 'shelf-sync-sheet-title');
  aside.hidden = true;

  const title = document.createElement('h2');
  title.id = 'shelf-sync-sheet-title';
  title.className = 'sync-sheet-title';
  title.textContent = 'Sync';

  const state = document.createElement('p');
  state.className = 'sync-sheet-state';
  state.setAttribute('data-sync-sheet-state', '');
  state.setAttribute('role', 'status');
  state.setAttribute('aria-live', 'polite');

  const privacy = document.createElement('p');
  privacy.className = 'sync-sheet-privacy';
  privacy.textContent = PRIVACY;

  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'sync-sheet-action';
  action.textContent = 'Sync now';
  action.addEventListener('click', () => {
    runPrimary();
  });

  const autoWrap = document.createElement('label');
  autoWrap.className = 'sync-sheet-auto';
  autoWrap.setAttribute('data-sync-auto-wrap', '');
  const autoToggle = document.createElement('input');
  autoToggle.type = 'checkbox';
  autoToggle.setAttribute('data-sync-auto-toggle', '');
  autoToggle.setAttribute('aria-label', 'Automatic sync');
  const autoCopy = document.createElement('span');
  autoCopy.className = 'sync-sheet-auto-copy';
  const autoTitle = document.createElement('span');
  autoTitle.className = 'sync-sheet-auto-title';
  autoTitle.textContent = 'Automatic sync';
  const autoHint = document.createElement('span');
  autoHint.className = 'sync-sheet-auto-hint';
  autoHint.textContent = 'Sync quietly every couple of minutes while Gutter is open and unlocked. Manual sync stays the default.';
  autoCopy.append(autoTitle, autoHint);
  autoWrap.append(autoToggle, autoCopy);
  autoToggle.addEventListener('change', () => {
    setAutoSyncEnabled(autoToggle.checked);
    refresh();
  });

  const links = document.createElement('div');
  links.className = 'sync-sheet-links';

  const account = document.createElement('button');
  account.type = 'button';
  account.className = 'sync-sheet-link';
  account.textContent = 'Account settings';
  account.addEventListener('click', openAccountSettings);

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'sync-sheet-link';
  close.textContent = 'Close';
  close.addEventListener('click', () => closeSheet(true));

  links.append(account, close);
  aside.append(title, state, privacy, action, autoWrap, links);
  document.body.append(aside);

  sheet = aside;
  sheetState = state;
  sheetAction = action;
  sheetAccount = account;
  sheetAuto = autoToggle;
  sheetClose = close;
}

function bindEvents() {
  if (listenersBound) return;
  listenersBound = true;
  window.addEventListener('gutter:shelf-changed', () => {
    if (!lastOutcome || lastOutcome.kind !== 'working') lastOutcome = null;
    refresh();
  });
  window.addEventListener('gutter:library-ready', () => {
    if (!lastOutcome || lastOutcome.kind !== 'working') lastOutcome = null;
    refresh();
  });
  window.addEventListener('gutter:sync-configured', () => {
    refresh();
  });
  window.addEventListener('gutter:sync-ui', (event) => {
    const reason = event && event.detail ? event.detail.reason : '';
    if (reason === 'forget' || reason === 'save' || reason === 'unlock') lastOutcome = null;
    refresh();
  });
  window.addEventListener('gutter:sync-result', (event) => {
    const detail = event && event.detail ? event.detail : {};
    handleOutcome(detail.mode || 'sync', detail.result);
  });
  window.addEventListener('gutter:view-changed', (event) => {
    if (event && event.detail && event.detail.view === 'reader') closeSheet(false);
    refresh();
  });
  window.addEventListener('resize', () => positionSheet());
}

function mount() {
  host = document.querySelector('[data-shelf-sync-host]');
  if (!host) {
    const front = document.querySelector('#shelf .front');
    if (front) {
      host = document.createElement('div');
      host.className = 'colophon-head shelf-sync';
      host.setAttribute('data-shelf-sync-host', '');
      front.append(host);
    }
  }
  if (host) {
    host.textContent = '';
    const line = document.createElement('p');
    line.className = 'sync-line';
    lineText = document.createElement('span');
    lineText.className = 'shelf-sync-status';
    lineText.setAttribute('data-shelf-sync-status', '');
    lineText.setAttribute('role', 'status');
    lineText.setAttribute('aria-live', 'polite');
    control = document.createElement('button');
    control.type = 'button';
    control.className = 'quiet shelf-sync-action';
    control.setAttribute('aria-expanded', 'false');
    control.setAttribute('aria-controls', 'shelf-sync-sheet');
    control.textContent = 'Sync now';
    control.addEventListener('click', () => {
      if (!sheet) return;
      if (sheet.hidden) openSheet();
      else closeSheet(true);
    });
    line.append(lineText, document.createTextNode(' '), control);
    host.append(line);
  }
  buildSheet();
  bindEvents();
  startAutoSync();
  refresh();
  refreshSealedState()
    .then(() => refresh())
    .catch(() => {});
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    mount();
  }
}

export default { mount };
