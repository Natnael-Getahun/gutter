// The token at rest.
//
// A provider token is sealed with AES-GCM-256 under a key derived from the
// person's passphrase with PBKDF2-SHA256 (600,000 iterations, a 16-byte salt
// and a 12-byte IV).  The derived key is non-extractable and lives only in
// memory for the length of the unlock; IndexedDB holds the ciphertext, the
// salt, the IV and the iteration count, and nothing else.  The passphrase is
// never stored and the plaintext token is never written to storage.
//
// This protects the token from another app reading the browser profile's
// storage.  It does not protect against a compromised browser, a malicious
// extension with page access, or a keylogger; a leaked token must be revoked.

const DB_NAME = 'gutter-sync';
const STORE = 'tokens';
const ITERATIONS = 600000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const KDF = 'PBKDF2-SHA256';
const CIPHER = 'AES-GCM';

function coded(code, message, extra) {
  const error = new Error(message || code);
  error.name = 'SyncError';
  error.code = code;
  if (extra) Object.assign(error, extra);
  return error;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function subtle() {
  const webcrypto = globalThis.crypto;
  if (!webcrypto || !webcrypto.subtle) {
    throw coded('UNSUPPORTED', 'this runtime has no WebCrypto');
  }
  return webcrypto.subtle;
}

function randomBytes(length) {
  const webcrypto = globalThis.crypto;
  if (!webcrypto || typeof webcrypto.getRandomValues !== 'function') {
    throw coded('UNSUPPORTED', 'this runtime has no secure random source');
  }
  return webcrypto.getRandomValues(new Uint8Array(length));
}

function asBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return new Uint8Array(value);
  throw coded('PROTOCOL', 'the stored record is not a byte array');
}

function additionalData(provider) {
  return textEncoder.encode(`gutter-sync-token.v1|${provider}`);
}

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const factory = globalThis.indexedDB;
    if (!factory) {
      reject(coded('UNSUPPORTED', 'this runtime has no IndexedDB'));
      return;
    }
    const request = factory.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'provider' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(coded('STORAGE', 'IndexedDB refused to open'));
    request.onblocked = () => reject(coded('STORAGE', 'IndexedDB is blocked by another connection'));
  });
  return dbPromise;
}

async function getRecord(provider) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const request = tx.objectStore(STORE).get(String(provider));
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(coded('STORAGE', 'the token record could not be read'));
  });
}

async function putRecord(record) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(record);
    tx.oncomplete = () => resolve(record);
    tx.onerror = () => reject(coded('STORAGE', 'the token record could not be written'));
    tx.onabort = () => reject(coded('STORAGE', 'the token write was aborted'));
  });
}

async function deleteRecord(provider) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(String(provider));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(coded('STORAGE', 'the token record could not be removed'));
    tx.onabort = () => reject(coded('STORAGE', 'the token delete was aborted'));
  });
}

async function clearRecords() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(coded('STORAGE', 'the token store could not be cleared'));
    tx.onabort = () => reject(coded('STORAGE', 'the token clear was aborted'));
  });
}

async function deriveKey(passphrase, salt, iterations) {
  const webcrypto = subtle();
  const base = await webcrypto.importKey('raw', textEncoder.encode(String(passphrase)), 'PBKDF2', false, [
    'deriveKey',
  ]);
  return webcrypto.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Seal a provider token and store the ciphertext.  `record` is what a caller
 * can safely show: it has no plaintext and no key.
 */
export async function saveToken({ provider, token, passphrase, repo = '', base = '', branch = 'main' } = {}) {
  const name = String(provider || '');
  if (!name) throw coded('INVALID', 'a provider is required');
  if (typeof token !== 'string' || token.length === 0) {
    throw coded('NO_TOKEN', 'a token is required');
  }
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw coded('INVALID', 'a passphrase is required');
  }

  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = await deriveKey(passphrase, salt, ITERATIONS);
  const payload = textEncoder.encode(
    JSON.stringify({
      provider: name,
      token,
      repo: String(repo || ''),
      base: String(base || ''),
      branch: String(branch || 'main'),
    })
  );
  const sealed = await subtle().encrypt(
    { name: 'AES-GCM', iv, additionalData: additionalData(name) },
    key,
    payload
  );

  const record = {
    provider: name,
    version: 1,
    cipher: CIPHER,
    kdf: KDF,
    iterations: ITERATIONS,
    salt: Array.from(salt),
    iv: Array.from(iv),
    ciphertext: Array.from(new Uint8Array(sealed)),
    updated: new Date().toISOString(),
  };
  await putRecord(record);
  return { provider: name, iterations: ITERATIONS, cipher: CIPHER, updated: record.updated };
}

/**
 * Unseal the provider's token with the passphrase.  A wrong passphrase is a
 * DECRYPT refusal; an absent record is NO_TOKEN.
 */
export async function unlockToken(provider, passphrase) {
  const name = String(provider || '');
  const record = await getRecord(name);
  if (!record) throw coded('NO_TOKEN', `no token is stored for ${name || 'that provider'}`);
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw coded('DECRYPT', 'DECRYPT: a passphrase is required');
  }

  let key;
  try {
    key = await deriveKey(passphrase, asBytes(record.salt), Number(record.iterations) || ITERATIONS);
  } catch (error) {
    throw coded('DECRYPT', 'DECRYPT: the stored key derivation failed', { cause: error });
  }

  let opened;
  try {
    opened = await subtle().decrypt(
      { name: 'AES-GCM', iv: asBytes(record.iv), additionalData: additionalData(name) },
      key,
      asBytes(record.ciphertext)
    );
  } catch {
    throw coded('DECRYPT', 'DECRYPT: that passphrase did not unlock the token');
  }

  let payload;
  try {
    payload = JSON.parse(textDecoder.decode(opened));
  } catch {
    throw coded('DECRYPT', 'DECRYPT: the unlocked record is not a token document');
  }
  if (!payload || typeof payload.token !== 'string' || payload.token.length === 0) {
    throw coded('DECRYPT', 'DECRYPT: the unlocked record carries no token');
  }
  return {
    provider: name,
    token: payload.token,
    repo: String(payload.repo || ''),
    base: String(payload.base || ''),
    branch: String(payload.branch || 'main'),
  };
}

/** Remove one provider's record, or every record when no provider is named. */
export async function forgetToken(provider) {
  if (provider == null || provider === '') {
    await clearRecords();
    return { cleared: true };
  }
  await deleteRecord(String(provider));
  return { provider: String(provider) };
}

/** Whether a sealed record exists for the provider. */
export async function hasToken(provider) {
  return Boolean(await getRecord(String(provider || '')));
}

/** The sealed record as stored (ciphertext, salt, IV, iterations); no token. */
export async function tokenRecord(provider) {
  return getRecord(String(provider || ''));
}

export const TOKEN_STORE = { DB_NAME, STORE, ITERATIONS, SALT_BYTES, IV_BYTES, KDF, CIPHER };
