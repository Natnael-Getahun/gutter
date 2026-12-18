// Optional automatic sync (off by default: manual sync stays the default).
//
// The choice is device-local (localStorage) because it controls how this
// device behaves, not what is stored in the sync account.  When enabled and
// the account is unlocked for this visit, sync runs quietly:
//   - shortly after local reading/library changes settle (debounced);
//   - when the app becomes visible again or the network comes back;
//   - on a gentle two-minute interval while the app is open and visible.
// When the tab is hidden or the account is locked nothing runs; on return the
// visibility/unlock events schedule a pass.  A failed pass backs off for a
// minute so an offline laptop or a rate limit is not hammered.

import { isUnlocked } from './status.js';

const STORAGE_KEY = 'gutter.sync.auto.v1';
export const AUTO_SYNC_INTERVAL_MS = 120000;
export const AUTO_SYNC_DEBOUNCE_MS = 6000;

let started = false;
let intervalTimer = null;
let debounceTimer = null;
let running = false;
let pending = false;
let retryAt = 0;

export function isAutoSyncEnabled() {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function wiring() {
  try {
    return typeof window !== 'undefined' ? window.__gutterSyncWiring || null : null;
  } catch {
    return null;
  }
}

function readyToAutoSync() {
  if (!isUnlocked()) return false;
  const w = wiring();
  if (!w || typeof w.sync !== 'function') return false;
  try {
    if (typeof w.engine === 'function' && !w.engine()) return false;
  } catch {
    return false;
  }
  return true;
}

function clearDebounce() {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
}

function stopInterval() {
  if (intervalTimer) {
    clearInterval(intervalTimer);
    intervalTimer = null;
  }
}

function ensureInterval() {
  if (intervalTimer) return;
  intervalTimer = setInterval(() => {
    if (!isAutoSyncEnabled()) {
      stopInterval();
      return;
    }
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    runAutoSync();
  }, AUTO_SYNC_INTERVAL_MS);
}

export function scheduleAutoSync(delay = AUTO_SYNC_DEBOUNCE_MS) {
  if (!isAutoSyncEnabled()) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  clearDebounce();
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    runAutoSync();
  }, Math.max(0, Number(delay) || 0));
}

export async function runAutoSync() {
  if (!isAutoSyncEnabled()) return false;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
  if (!readyToAutoSync()) return false;
  if (Date.now() < retryAt) return false;
  const w = wiring();
  if (!w || typeof w.sync !== 'function') return false;
  if (running) {
    pending = true;
    return false;
  }
  running = true;
  pending = false;
  try {
    await w.sync();
    return true;
  } catch {
    retryAt = Date.now() + 60000;
    return false;
  } finally {
    running = false;
    if (pending && isAutoSyncEnabled()) {
      pending = false;
      scheduleAutoSync(2000);
    }
  }
}

export function setAutoSyncEnabled(enabled) {
  const on = Boolean(enabled);
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, on ? '1' : '0');
  } catch {
    /* the in-memory module state still reflects the choice for this visit */
  }
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('gutter:sync-auto-changed', { detail: { enabled: on } }));
    }
  } catch {
    /* no window: storage was still updated */
  }
  if (on) {
    ensureInterval();
    scheduleAutoSync(800);
  } else {
    clearDebounce();
    stopInterval();
  }
  return on;
}

export function startAutoSync() {
  if (started || typeof window === 'undefined') return;
  started = true;
  if (isAutoSyncEnabled()) ensureInterval();

  const onLocalChange = () => scheduleAutoSync(AUTO_SYNC_DEBOUNCE_MS);
  for (const name of [
    'gutter:shelf-changed',
    'gutter:library-ready',
    'gutter:tags-changed',
    'gutter:organisation-changed',
    'gutter:metadata-changed',
    'gutter:history-changed',
  ]) {
    window.addEventListener(name, onLocalChange);
  }
  window.addEventListener('gutter:sync-configured', () => scheduleAutoSync(4000));
  window.addEventListener('gutter:sync-ui', (event) => {
    const reason = event && event.detail ? event.detail.reason : '';
    if (reason === 'unlock' || reason === 'save' || reason === 'forget') scheduleAutoSync(3000);
  });
  window.addEventListener('online', () => scheduleAutoSync(1500));
  window.addEventListener('gutter:sync-auto-changed', (event) => {
    const on = Boolean(event && event.detail && event.detail.enabled);
    if (on) scheduleAutoSync(800);
    else clearDebounce();
  });
  window.addEventListener('gutter:sync-result', (event) => {
    const result = event && event.detail && event.detail.result ? event.detail.result : null;
    if (result && (result.error || result.ok === false)) {
      retryAt = Date.now() + 60000;
    } else {
      retryAt = 0;
    }
  });
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') scheduleAutoSync(1500);
    });
  }
}
