// githubLedger: the engine's `ledger` adapter over the GitHub REST API.
//
// One append file per device under ops/.  The ledger is a dumb file store, so
// this adapter is only HTTP: auth, the paginated trees listing, a conditional
// read, and a contents write whose `sha` is the *blob* sha of the file at the
// expected revision.
//
// The engine calls `head()` before a write and passes that revision back as
// `expectHead`.  We re-read the file at that revision and send its blob sha to
// the contents API.  If the file changed since, the remote refuses with
// 409/422 and the engine retries at a fresh head.  The weak ETag is only a
// cache validator for reads; it is never used as the update sha.
//
// `baseUrl` is the only switch between the hosted API and a local endpoint.

const DEFAULT_BASE = 'https://api.github.com';
const API_VERSION = '2022-11-28';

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

function fromBase64(value) {
  const binary = atob(String(value).replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodePath(path) {
  return String(path)
    .replace(/^\/+/, '')
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

// The rel="next" target from a Link header, or null.
function nextLink(header) {
  if (!header) return null;
  for (const part of String(header).split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part.trim());
    if (match) return match[1];
  }
  return null;
}

export function githubLedger({ token, owner, repo, branch = 'main', baseUrl, fetch: fetchImpl } = {}) {
  if (!token) throw coded('NO_TOKEN', 'githubLedger needs a token');
  if (!owner || !repo) throw coded('PROTOCOL', 'githubLedger needs an owner and a repo');

  const call = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  const root = String(baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  const repoRoot = `${root}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const baseHeaders = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': API_VERSION,
  };

  // path -> { etag, bytes }; the conditional read's cache.
  const cache = new Map();

  async function send(url, init = {}) {
    const headers = Object.assign({}, baseHeaders, init.headers || {});
    let response;
    try {
      // The browser HTTP cache can serve a stale commits/main or contents
      // response after another device (or an earlier pass) moved the head;
      // conditional reads use this adapter's own ETag cache instead.
      response = await call(url, Object.assign({ cache: 'no-store' }, init, { headers }));
    } catch (error) {
      throw coded('NETWORK', (error && error.message) || 'the request did not complete');
    }
    if (response.status === 401) {
      throw coded('AUTH', 'GitHub rejected the bearer token');
    }
    if (response.status === 403) {
      const announced = Number(response.headers.get('x-ratelimit-reset'));
      const retryAfter = Number(response.headers.get('retry-after'));
      const remaining = response.headers.get('x-ratelimit-remaining');
      // A reset is always a positive hint: the header when the API sends one,
      // otherwise the Retry-After hint, otherwise a conservative minute.
      const reset =
        announced > 0
          ? announced
          : Math.floor(Date.now() / 1000) + (retryAfter > 0 ? retryAfter : 60);
      throw coded('RATE_LIMIT', 'GitHub rate limit reached', {
        reset,
        remaining: remaining == null ? null : Number(remaining),
      });
    }
    return response;
  }

  function contentsUrl(path, ref) {
    let url = `${repoRoot}/contents/${encodePath(path)}`;
    if (ref != null && ref !== '') url += `?ref=${encodeURIComponent(String(ref))}`;
    return url;
  }

  async function readAt(path, ref) {
    const response = await send(contentsUrl(path, ref), { method: 'GET' });
    if (response.status === 404) return null;
    if (!response.ok) throw coded('PROTOCOL', `GitHub contents read answered ${response.status}`);
    let body;
    try {
      body = await response.json();
    } catch {
      throw coded('PROTOCOL', 'the contents response is not JSON');
    }
    if (!body || typeof body.content !== 'string') {
      throw coded('PROTOCOL', 'the contents response carries no base64 content');
    }
    if (body.encoding && body.encoding !== 'base64') {
      throw coded('PROTOCOL', `unexpected contents encoding ${body.encoding}`);
    }
    return { sha: body.sha, bytes: fromBase64(body.content) };
  }

  async function head() {
    const response = await send(`${repoRoot}/commits/${encodeURIComponent(String(branch))}`, {
      method: 'GET',
    });
    // GitHub answers 404 when the branch is missing and 409 ("Git Repository
    // is empty") when a repository has no commits yet.  Both mean "no head".
    if (response.status === 404 || response.status === 409) return null;
    if (!response.ok) throw coded('PROTOCOL', `GitHub commit head answered ${response.status}`);
    let body;
    try {
      body = await response.json();
    } catch {
      throw coded('PROTOCOL', 'the commit response is not JSON');
    }
    if (!body || typeof body.sha !== 'string' || !body.sha) {
      throw coded('PROTOCOL', 'the commit response carries no sha');
    }
    return body.sha;
  }

  async function list(prefix = '') {
    let url =
      `${repoRoot}/git/trees/${encodeURIComponent(String(branch))}` +
      '?recursive=1';
    const want = String(prefix || '');
    const found = new Set();
    let pages = 0;
    while (url && pages < 1000) {
      pages += 1;
      const response = await send(url, { method: 'GET' });
      if (response.status === 404 || response.status === 409) return [];
      if (!response.ok) throw coded('PROTOCOL', `GitHub tree listing answered ${response.status}`);
      let body;
      try {
        body = await response.json();
      } catch {
        throw coded('PROTOCOL', 'the tree response is not JSON');
      }
      if (body && Array.isArray(body.tree)) {
        for (const entry of body.tree) {
          if (!entry || entry.type !== 'blob') continue;
          const path = String(entry.path || '');
          if (path && path.startsWith(want)) found.add(path);
        }
      }
      // Follow the Link header exactly; a first page is not the whole tree.
      url = nextLink(response.headers.get('link'));
    }
    return [...found].sort();
  }

  async function read(path) {
    const key = String(path);
    const cached = cache.get(key) || null;
    const headers = {};
    if (cached && cached.etag) headers['If-None-Match'] = cached.etag;
    const response = await send(contentsUrl(key, null), { method: 'GET', headers });
    if (response.status === 304) {
      return cached ? cached.bytes : null;
    }
    if (response.status === 404) {
      cache.delete(key);
      return null;
    }
    if (!response.ok) throw coded('PROTOCOL', `GitHub contents read answered ${response.status}`);
    let body;
    try {
      body = await response.json();
    } catch {
      throw coded('PROTOCOL', 'the contents response is not JSON');
    }
    if (!body || typeof body.content !== 'string') {
      throw coded('PROTOCOL', 'the contents response carries no base64 content');
    }
    if (body.encoding && body.encoding !== 'base64') {
      throw coded('PROTOCOL', `unexpected contents encoding ${body.encoding}`);
    }
    const bytes = fromBase64(body.content);
    cache.set(key, { etag: response.headers.get('etag') || null, bytes });
    return bytes;
  }

  async function write(path, bytes, options = {}) {
    const key = String(path);
    const data = asBytes(bytes);
    const expectHead = options && options.expectHead != null ? String(options.expectHead) : null;

    // The update sha is the blob sha of the file at the expected revision.
    // A null result means the file did not exist there, so this is a create.
    const at = await readAt(key, expectHead);
    const body = {
      message: `gutter: sync ${key}`,
      content: toBase64(data),
    };
    if (at && at.sha) body.sha = at.sha;

    const response = await send(contentsUrl(key, null), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (response.status === 409 || response.status === 422) {
      cache.delete(key);
      throw coded('REMOTE_CONFLICT', `the head moved before ${key} could be written`);
    }
    if (!response.ok) throw coded('PROTOCOL', `GitHub contents write answered ${response.status}`);
    let out = null;
    try {
      out = await response.json();
    } catch {
      out = null;
    }
    cache.delete(key);
    return {
      head: out && out.commit && out.commit.sha ? out.commit.sha : null,
      sha: out && out.content && out.content.sha ? out.content.sha : null,
    };
  }

  return { list, read, head, write };
}

export default githubLedger;
