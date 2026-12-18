// Shared, honest sync UI status for Settings and the header sheet.
//
// The sealed token records live in the shipped IndexedDB token store.  On a
// fresh page load no provider is unlocked for this visit yet, so a sealed
// record means "saved on this device, locked until unlocked for this visit"
// rather than "no account set up".  Only this small UI module reads hasToken;
// the token/crypto flow and controller contracts stay untouched.

import { hasToken } from '../../packages/sync/token-store.js';

export const PROVIDERS = [
  { value: 'github', label: 'GitHub' },
  { value: 'huggingface', label: 'Hugging Face' },
];

export const syncUi = {
  sealed: new Set(),
  unlocked: new Set(),
  diagnostic: '',
};

export function providerLabel(value) {
  const found = PROVIDERS.find((p) => p.value === value);
  return found ? found.label : 'Sync';
}

export async function refreshSealedState() {
  const next = new Set();
  for (const provider of PROVIDERS) {
    try {
      if (await hasToken(provider.value)) next.add(provider.value);
    } catch {
      /* IndexedDB unavailable: treat as no sealed record for this check */
    }
  }
  syncUi.sealed = next;
  return syncUi.sealed;
}

export function anySealed() {
  return syncUi.sealed.size > 0;
}

export function sealedLabel() {
  const names = [...syncUi.sealed].map(providerLabel);
  if (!names.length) return 'Sync';
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export function isUnlocked() {
  return syncUi.unlocked.size > 0;
}

export function markSealed(provider) {
  if (provider) syncUi.sealed.add(provider);
}

export function unmarkSealed(provider) {
  if (provider) syncUi.sealed.delete(provider);
}

export function markUnlocked(provider) {
  if (provider) syncUi.unlocked.add(provider);
}

export function markLocked(provider) {
  if (provider) syncUi.unlocked.delete(provider);
}

export function setDiagnostic(code) {
  syncUi.diagnostic = code ? String(code) : '';
}

export function mapSyncError(error, action) {
  const code = String((error && (error.code || error.message)) || 'ERROR');
  if (code === 'DECRYPT') return 'That passphrase did not unlock the stored token. Nothing was changed.';
  if (code === 'NO_TOKEN') return 'Unlock this account for this visit first.';
  if (/NETWORK|network|fetch|Failed to fetch|timed?\s*out|abort|offline/i.test(code)) {
    return 'You appear to be offline. Nothing was lost on this device; try again when the connection returns.';
  }
  if (action === 'save') return 'That account could not be saved on this device. Nothing was changed.';
  if (action === 'unlock') return 'That account could not be unlocked. Nothing was changed.';
  if (action === 'forget') return 'That account could not be removed. Nothing was changed.';
  return 'That action could not finish. Nothing was changed.';
}

export function emitUi(reason, extra) {
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('gutter:sync-ui', { detail: { reason: reason || '', ...(extra || {}) } }));
    }
  } catch {
    /* the views still refresh on their next event */
  }
}
