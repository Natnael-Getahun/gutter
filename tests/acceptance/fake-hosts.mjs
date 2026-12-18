// A real loopback HTTP fake of the GitHub contents/trees API and the Hugging
// Face preupload/LFS/commit/resolve API.  This is test infrastructure: the
// candidate's client never imports it and must reach it only through baseUrl.
//
// It speaks real status codes, sends ETag / If-None-Match / 304, paginates the
// git tree two entries per page with Link, refuses a stale blob sha with
// 409/422, returns 401 for a wrong bearer, 403 with a rate-limit reset, and
// implements preupload -> LFS batch -> blob PUT -> NDJSON commit -> resolve.
import http from 'node:http';
import crypto from 'node:crypto';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function json(res, code, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, X-GitHub-Api-Version, Content-Type, Accept, If-None-Match',
    'Access-Control-Expose-Headers': 'ETag, Link, X-RateLimit-Remaining, X-RateLimit-Reset',
    'Access-Control-Allow-Methods': 'GET, PUT, POST, OPTIONS',
    ...headers,
  });
  res.end(text);
}

function raw(res, code, buf, headers = {}) {
  res.writeHead(code, {
    'Content-Type': 'application/octet-stream',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, X-GitHub-Api-Version, Content-Type, Accept, If-None-Match',
    'Access-Control-Expose-Headers': 'ETag, Link, Content-Length, X-RateLimit-Remaining, X-RateLimit-Reset',
    'Access-Control-Allow-Methods': 'GET, PUT, POST, OPTIONS',
    ...headers,
  });
  res.end(buf);
}

export async function startFake(opts = {}) {
  const token = opts.token || 'local-test-github';
  const hfToken = opts.hfToken || 'local-test-hf';
  const owner = opts.owner || 'gutter';
  const repo = opts.repo || 'notebook';
  const hfRepo = opts.hfRepo || 'gutter/books';
  const branch = opts.branch || 'main';

  const state = {
    requests: [],
    writes: [],
    notModified: 0,
    treePages: 0,
    auth: 0,
    apiVersion: 0,
    rateLimited: 0,
    preupload: 0,
    lfsBatch: 0,
    lfsPuts: 0,
    commits: [],
    resolve: 0,
    conflict409: 0,
    conflict422: 0,
    authFailures: 0,
    rateLimit: false,
    tampered: new Map(),
    commitSeq: 0,
    delay: opts.delay || 0,
  };

  // repo state: a map of path -> {bytes, sha}; commits are immutable snapshots
  const files = new Map();
  const commits = new Map(); // commit sha -> Map(path -> bytes)
  let head = null;
  const newCommit = (label) => {
    state.commitSeq += 1;
    const sha = sha256(Buffer.from(`${label}:${state.commitSeq}:${Date.now()}`)).slice(0, 40);
    commits.set(sha, new Map([...files].map(([p, v]) => [p, v.bytes])));
    head = sha;
    return sha;
  };
  newCommit('init');

  const lfs = new Map(); // oid -> bytes
  const hfCommits = new Map(); // commit sha -> Map(path -> bytes)
  const hfFiles = new Map(); // path -> bytes
  let hfHead = null;
  let hfSeq = 0;
  const hfCommit = (label, updates) => {
    hfSeq += 1;
    const sha = sha256(Buffer.from(`${label}:${hfSeq}:${Date.now()}`)).slice(0, 40);
    for (const [path, bytes] of Object.entries(updates)) hfFiles.set(path, bytes);
    hfCommits.set(sha, new Map([...hfFiles]));
    hfHead = sha;
    return sha;
  };
  hfCommit('init', {});

  const server = http.createServer(async (req, res) => {
    if (state.delay) await new Promise((r) => setTimeout(r, state.delay));
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = decodeURIComponent(url.pathname);
    const auth = req.headers.authorization || '';
    const gh = path.startsWith('/repos/') || path.startsWith('/lfs/') || path.startsWith('/datasets/');
    const hf = path.startsWith('/api/datasets/') || path.startsWith('/datasets/') || path.startsWith('/lfs/');
    state.requests.push({ method: req.method, path, auth: /^Bearer /.test(auth) });

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, X-GitHub-Api-Version, Content-Type, Accept, If-None-Match',
        'Access-Control-Expose-Headers': 'ETag, Link, X-RateLimit-Remaining, X-RateLimit-Reset',
        'Access-Control-Allow-Methods': 'GET, PUT, POST, OPTIONS',
      });
      return res.end();
    }

    // control surface: test infrastructure, never imported by the client
    if (path === '/__control/state' && req.method === 'GET') {
      return json(res, 200, {
        requests: state.requests, writes: state.writes, notModified: state.notModified,
        treePages: state.treePages, auth: state.auth, apiVersion: state.apiVersion,
        rateLimited: state.rateLimited, preupload: state.preupload, lfsBatch: state.lfsBatch,
        lfsPuts: state.lfsPuts, commits: state.commits, resolve: state.resolve,
        conflict409: state.conflict409, conflict422: state.conflict422,
        authFailures: state.authFailures, head,
      });
    }
    if (path === '/__control/rate-limit' && req.method === 'POST') {
      const body = await readBody(req);
      state.rateLimit = Boolean(JSON.parse(body || '{}').on);
      return json(res, 200, { rateLimit: state.rateLimit });
    }
    if (path === '/__control/tamper' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      state.tampered.set(body.oid, Buffer.from(body.bytes || '', 'utf8'));
      return json(res, 200, { tampered: body.oid });
    }
    if (path === '/__control/delay' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      state.delay = Math.max(0, Number(body.ms) || 0);
      return json(res, 200, { delay: state.delay });
    }

    // ---- GitHub
    const ghMatch = path.match(/^\/repos\/([^/]+)\/([^/]+)\/(.*)$/);
    if (ghMatch) {
      if (state.rateLimit) {
        state.rateLimited += 1;
        return json(res, 403, { message: 'API rate limit exceeded' }, {
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 60),
        });
      }
      if (auth !== `Bearer ${token}`) {
        state.authFailures += 1;
        return json(res, 401, { message: 'Bad credentials' });
      }
      state.auth += 1;
      if (req.headers['x-github-api-version']) state.apiVersion += 1;
      const [, o, r, rest] = ghMatch;
      if (o !== owner || r !== repo) return json(res, 404, { message: 'Not Found' });

      if (rest.startsWith('commits/') && req.method === 'GET') {
        return json(res, 200, { sha: head });
      }
      if (rest.startsWith('git/trees/') && req.method === 'GET') {
        const per = Math.max(1, Number(url.searchParams.get('per_page') || 2));
        const page = Math.max(1, Number(url.searchParams.get('page') || 1));
        const entries = [...files].map(([p, v]) => ({ path: p, type: 'blob', sha: v.sha, size: v.bytes.length }));
        const start = (page - 1) * per;
        const slice = entries.slice(start, start + per);
        state.treePages += 1;
        const headers = {};
        if (start + per < entries.length) {
          const u = new URL(url);
          u.searchParams.set('page', String(page + 1));
          headers.Link = `<http://127.0.0.1:${server.address().port}${u.pathname}${u.search}>; rel="next"`;
        }
        return json(res, 200, { sha: head, tree: slice, truncated: start + per < entries.length }, headers);
      }
      const contentMatch = rest.match(/^contents\/(.+)$/);
      if (contentMatch) {
        const filePath = contentMatch[1];
        if (req.method === 'GET') {
          const ref = url.searchParams.get('ref') || head;
          const snapshot = ref === branch || ref === head ? new Map([...files].map(([p, v]) => [p, v.bytes])) : commits.get(ref);
          const bytes = snapshot ? snapshot.get(filePath) : undefined;
          if (!bytes) return json(res, 404, { message: 'Not Found' });
          const blob = sha256(bytes);
          const etag = `W/"etag-${blob}"`;
          if (req.headers['if-none-match'] === etag) {
            state.notModified += 1;
            res.writeHead(304, { ETag: etag, 'Access-Control-Allow-Origin': '*' });
            return res.end();
          }
          return json(res, 200, {
            name: filePath.split('/').pop(), path: filePath, sha: blob, size: bytes.length,
            content: Buffer.from(bytes).toString('base64'), encoding: 'base64',
          }, { ETag: etag });
        }
        if (req.method === 'PUT') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const bytes = Buffer.from(body.content || '', 'base64');
          const current = files.get(filePath);
          const currentSha = current ? current.sha : null;
          if (currentSha && body.sha !== currentSha) {
            state.conflict409 += 1;
            return json(res, 409, { message: 'sha does not match' });
          }
          if (!currentSha && body.sha) {
            state.conflict422 += 1;
            return json(res, 422, { message: 'sha supplied for a new file' });
          }
          const blob = sha256(bytes);
          files.set(filePath, { bytes, sha: blob });
          state.writes.push({ path: filePath, sha: blob });
          const commit = newCommit(`write ${filePath}`);
          return json(res, 200, { content: { path: filePath, sha: blob }, commit: { sha: commit } });
        }
      }
      return json(res, 404, { message: 'Not Found' });
    }

    // ---- Hugging Face
    const pre = path.match(/^\/api\/datasets\/(.+?)\/preupload\/(.+)$/);
    if (pre && req.method === 'POST') {
      if (auth !== `Bearer ${hfToken}`) return json(res, 401, { error: 'unauthorized' });
      state.preupload += 1;
      const body = JSON.parse((await readBody(req)) || '{}');
      const out = (body.files || []).map((f) => {
        const oid = f.oid || sha256(Buffer.from(String(f.path)));
        return { path: f.path, uploadMode: f.size > 1024 ? 'lfs' : 'regular', oid, size: f.size };
      });
      return json(res, 200, { files: out });
    }
    const batch = path.match(/^\/datasets\/(.+?)\.git\/info\/lfs\/objects\/batch$/);
    if (batch && req.method === 'POST') {
      if (auth !== `Bearer ${hfToken}`) return json(res, 401, { error: 'unauthorized' });
      state.lfsBatch += 1;
      const body = JSON.parse((await readBody(req)) || '{}');
      const out = (body.objects || []).map((o) => ({
        oid: o.oid, size: o.size,
        actions: { upload: { href: `http://127.0.0.1:${server.address().port}/lfs/${o.oid}` } },
      }));
      return json(res, 200, { transfer: 'basic', objects: out }, {
        'Content-Type': 'application/vnd.git-lfs+json',
      });
    }
    const putLfs = path.match(/^\/lfs\/([0-9a-f]+)$/);
    if (putLfs && req.method === 'PUT') {
      const oid = putLfs[1];
      const bytes = await readBody(req, true);
      if (sha256(bytes) !== oid) return json(res, 422, { error: 'oid mismatch' });
      lfs.set(oid, bytes);
      state.lfsPuts += 1;
      return json(res, 200, { oid });
    }
    const commit = path.match(/^\/api\/datasets\/(.+?)\/commit\/(.+)$/);
    if (commit && req.method === 'POST') {
      if (auth !== `Bearer ${hfToken}`) return json(res, 401, { error: 'unauthorized' });
      const text = (await readBody(req)).toString('utf8');
      const lines = text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
      const header = lines.find((l) => l.key === 'header');
      const rec = lines.find((l) => l.key === 'lfsFile');
      if (!header || !rec) return json(res, 422, { error: 'NDJSON needs a header and an lfsFile' });
      const v = rec.value || {};
      if (v.algo !== 'sha256' || !v.path || !v.oid) return json(res, 422, { error: 'lfsFile shape' });
      const bytes = lfs.get(v.oid);
      if (!bytes || sha256(bytes) !== v.oid || bytes.length !== v.size) return json(res, 422, { error: 'lfs object mismatch' });
      const sha = hfCommit('commit', { [v.path]: bytes });
      state.commits.push({ sha, path: v.path, oid: v.oid, size: v.size, header: header.value });
      return json(res, 200, { commitOid: sha, commitUrl: '', prUrl: '', ingest: 'done' });
    }
    const resolve = path.match(/^\/datasets\/(.+?)\/resolve\/([^/]+)\/(.+)$/);
    if (resolve && req.method === 'GET') {
      if (auth !== `Bearer ${hfToken}`) return json(res, 401, { error: 'unauthorized' });
      state.resolve += 1;
      const [, , rev, filePath] = resolve;
      const snapshot = hfCommits.get(rev) || (rev === branch || rev === hfHead ? hfFiles : null);
      const bytes = snapshot ? snapshot.get(filePath) : undefined;
      if (!bytes) return json(res, 404, { error: 'not found' });
      const bad = state.tampered.get(sha256(bytes));
      return raw(res, 200, bad || bytes, { 'Content-Length': String((bad || bytes).length) });
    }

    return json(res, 404, { message: 'Not Found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    port: server.address().port,
    state,
    token,
    hfToken,
    head: () => head,
    hfHead: () => hfHead,
    files: () => new Map([...files].map(([p, v]) => [p, Buffer.from(v.bytes)])),
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function readBody(req, binary = false) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(binary ? Buffer.concat(chunks) : Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
