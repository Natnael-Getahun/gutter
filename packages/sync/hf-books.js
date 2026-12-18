// hfBooks: the engine's `books` adapter over the Hugging Face Hub API.
//
// Books are content-addressed under books/<sha256>.epub.  The engine names a
// book by its digest without the extension, so this adapter canonicalises a
// bare digest to the `.epub` object name and verifies every byte against it.
//
// A write is the Hub's LFS sequence: preupload, then a git-lfs batch, then the
// blob PUT the batch hands back, then one NDJSON commit carrying an `lfsFile`
// record (never the bytes inlined).  A read pins the revision and checks both
// the announced length and the sha256 in the object name; a mismatch is a
// protocol error, never a cacheable byte.
//
// `baseUrl` is the only switch between the hosted Hub and a local endpoint.

import { sha256Hex } from './sha256.js';

const DEFAULT_BASE = 'https://huggingface.co';
const LFS_MEDIA = 'application/vnd.git-lfs+json';

function coded(code, message, extra) {
  const error = new Error(message || code);
  error.name = 'SyncError';
  error.code = code;
  if (extra) Object.assign(error, extra);
  return error;
}

function asBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return new Uint8Array(value);
  throw coded('PROTOCOL', 'expected a byte array');
}

function toBase64(bytes) {
  let text = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    text += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(text);
}

function encodePath(path) {
  return String(path)
    .replace(/^\/+/, '')
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

// A bare digest and a digest with .epub are the same object.  Anything else is
// passed through and the name carries no digest to verify against.  Covers
// live under `covers/<sha256>` and are verified against their name too.
function canonical(path) {
  const text = String(path).replace(/^\/+/, '');
  const named = /^(books|covers)\/([0-9a-f]{64})(?:\.epub)?$/.exec(text);
  if (named) {
    const ns = named[1];
    const sha = named[2];
    return { path: ns === 'books' ? `books/${sha}.epub` : `covers/${sha}`, sha };
  }
  const base = text.split('/').pop();
  const loose = /^([0-9a-f]{64})(?:\.epub)?$/.exec(base);
  return { path: text, sha: loose ? loose[1] : null };
}

export function hfBooks({ token, repo, revision = 'main', baseUrl, fetch: fetchImpl } = {}) {
  if (!token) throw coded('NO_TOKEN', 'hfBooks needs a token');
  if (!repo) throw coded('PROTOCOL', 'hfBooks needs a repo');

  const call = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  const root = String(baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  const repoPath = String(repo)
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  const pin = String(revision || 'main');
  const auth = { Authorization: `Bearer ${token}` };

  async function send(url, init = {}) {
    const headers = Object.assign({}, auth, init.headers || {});
    let response;
    try {
      response = await call(url, Object.assign({ cache: 'no-store' }, init, { headers }));
    } catch (error) {
      throw coded('NETWORK', (error && error.message) || 'the request did not complete');
    }
    if (response.status === 401) throw coded('AUTH', 'Hugging Face rejected the token');
    if (response.status === 403) {
      const announced = Number(response.headers.get('x-ratelimit-reset'));
      const retryAfter = Number(response.headers.get('retry-after'));
      const reset =
        announced > 0
          ? announced
          : Math.floor(Date.now() / 1000) + (retryAfter > 0 ? retryAfter : 60);
      throw coded('RATE_LIMIT', 'Hugging Face refused the request', { reset });
    }
    return response;
  }

  async function preupload(path, sha, size) {
    const url = `${root}/api/datasets/${repoPath}/preupload/${encodeURIComponent(pin)}`;
    const response = await send(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: [{ path, size, oid: sha, sample: '' }] }),
    });
    if (!response.ok) throw coded('PROTOCOL', `preupload answered ${response.status}`);
    let body;
    try {
      body = await response.json();
    } catch {
      throw coded('PROTOCOL', 'the preupload response is not JSON');
    }
    const files = body && Array.isArray(body.files) ? body.files : [];
    const entry = files.find((f) => f && f.path === path) || files[0] || null;
    if (!entry) throw coded('PROTOCOL', 'preupload named no file');
    // A Hub dataset can announce `regular` (inline base64) and still refuse
    // the inline commit for a binary file above the Xet threshold.  Prefer the
    // LFS object path for a real book; keep the inline path for small files.
    return {
      uploadMode:
        entry.uploadMode === 'lfs' || entry.uploadMode === 'xet'
          ? 'lfs'
          : size > 1024
            ? 'lfs'
            : 'regular',
      oid: entry.oid || sha,
    };
  }

  async function uploadBlob(sha, bytes) {
    const url = `${root}/datasets/${repoPath}.git/info/lfs/objects/batch`;
    const response = await send(url, {
      method: 'POST',
      headers: { 'Content-Type': LFS_MEDIA, Accept: LFS_MEDIA },
      body: JSON.stringify({
        operation: 'upload',
        transfers: ['basic'],
        objects: [{ oid: sha, size: bytes.length }],
      }),
    });
    if (!response.ok) throw coded('PROTOCOL', `the LFS batch answered ${response.status}`);
    let body;
    try {
      body = await response.json();
    } catch {
      throw coded('PROTOCOL', 'the LFS batch response is not JSON');
    }
    const objects = body && Array.isArray(body.objects) ? body.objects : [];
    const object = objects.find((o) => o && o.oid === sha) || objects[0] || null;
    if (!object) throw coded('PROTOCOL', 'the LFS batch named no object');
    if (object.error) throw coded('PROTOCOL', 'the LFS batch refused the object');
    const action = object.actions && object.actions.upload;
    if (!action || !action.href) {
      // The object already exists; an identical blob needs no second PUT.
      return false;
    }
    // The signed object URL carries its own authorization; sending the Hub
    // bearer here would be two auth mechanisms and S3 refuses it.  The token
    // must not leave the Hub API origin either.
    const put = await call(action.href, {
      method: 'PUT',
      cache: 'no-store',
      headers: Object.assign({ 'Content-Type': 'application/octet-stream' }, action.header || {}),
      body: bytes,
    });
    if (!put.ok) throw coded('PROTOCOL', `the LFS blob PUT answered ${put.status}`);
    return true;
  }

  async function commitLfs(path, sha, size) {
    const url = `${root}/api/datasets/${repoPath}/commit/${encodeURIComponent(pin)}`;
    const ndjson =
      JSON.stringify({ key: 'header', value: { summary: `Upload ${path}`, description: '' } }) +
      '\n' +
      JSON.stringify({
        key: 'lfsFile',
        value: { path, algo: 'sha256', oid: sha, size },
      }) +
      '\n';
    const response = await send(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-ndjson' },
      body: ndjson,
    });
    if (!response.ok) throw coded('PROTOCOL', `the commit answered ${response.status}`);
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (!body || typeof body.commitOid !== 'string' || !body.commitOid) {
      throw coded('PROTOCOL', 'the commit response carries no commitOid');
    }
    return body.commitOid;
  }

  async function commitRegular(path, bytes) {
    const url = `${root}/api/datasets/${repoPath}/commit/${encodeURIComponent(pin)}`;
    const ndjson =
      JSON.stringify({ key: 'header', value: { summary: `Upload ${path}`, description: '' } }) +
      '\n' +
      JSON.stringify({
        key: 'file',
        value: { path, content: toBase64(bytes), encoding: 'base64' },
      }) +
      '\n';
    const response = await send(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-ndjson' },
      body: ndjson,
    });
    if (!response.ok) throw coded('PROTOCOL', `the commit answered ${response.status}`);
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return body && body.commitOid ? body.commitOid : null;
  }

  async function write(path, bytes) {
    const object = canonical(path);
    const data = asBytes(bytes);
    const digest = sha256Hex(data);
    if (object.sha && object.sha !== digest) {
      throw coded('PROTOCOL', `the bytes do not hash to the name ${object.path}`);
    }
    const sha = object.sha || digest;
    const planned = await preupload(object.path, sha, data.length);
    if (planned.uploadMode === 'lfs') {
      await uploadBlob(planned.oid || sha, data);
      const commitOid = await commitLfs(object.path, planned.oid || sha, data.length);
      return { path: object.path, oid: planned.oid || sha, commitOid };
    }
    const commitOid = await commitRegular(object.path, data);
    return { path: object.path, oid: sha, commitOid };
  }

  async function read(path) {
    const object = canonical(path);
    const url = `${root}/datasets/${repoPath}/resolve/${encodeURIComponent(pin)}/${encodePath(object.path)}`;
    const response = await send(url, { method: 'GET' });
    if (response.status === 404) return null;
    if (!response.ok) throw coded('PROTOCOL', `resolve answered ${response.status}`);
    const announced = response.headers.get('content-length');
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (announced != null && Number(announced) !== bytes.length) {
      throw coded('PROTOCOL', `the resolved object announced ${announced} bytes, received ${bytes.length}`);
    }
    if (object.sha && sha256Hex(bytes) !== object.sha) {
      throw coded('PROTOCOL', `the resolved bytes do not hash to ${object.path}`);
    }
    return bytes;
  }

  // The engine asks every remote for a head before a write.  A book is named
  // by its content, so the pinned revision is the only head it has; a write
  // cannot lose an update that the name would not already distinguish.
  async function head() {
    return pin;
  }

  return { read, write, head };
}

export default hfBooks;
