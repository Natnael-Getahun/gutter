// Small static dev server for manual testing (the runner builds and serves its
// own dist/; this file is not shipped in the artifact).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { cliStatus, cliToken, cliAuthorize, cliPrepare } from './cli-bridge.mjs';

const root = path.resolve('dist');
const port = Number(process.env.PORT || 4173);
// A static-only instance serves the PWA to a phone over HTTPS without exposing
// the local /api/cli bridge (the bridge is for this computer only).
const STATIC_ONLY = process.env.GUTTER_STATIC_ONLY === '1';
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
};

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(payload));
}

function readJson(req, limit = 32 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('request body too large'), { code: 'TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
      } catch {
        reject(Object.assign(new Error('bad json'), { code: 'BAD_JSON' }));
      }
    });
    req.on('error', reject);
  });
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const o = new URL(origin);
    return o.host === req.headers.host && (o.protocol === 'http:' || o.protocol === 'https:');
  } catch {
    return false;
  }
}

async function handleCliApi(req, res, pathname) {
  if (!sameOrigin(req)) {
    sendJson(res, 403, { ok: false, code: 'ORIGIN', message: 'Refused a request from another origin.' });
    return;
  }
  try {
    if (pathname === '/api/cli/status') {
      if (req.method !== 'GET' && req.method !== 'POST') {
        sendJson(res, 405, { ok: false, code: 'METHOD', message: 'Use GET or POST.' });
        return;
      }
      if (req.method === 'POST') await readJson(req);
      sendJson(res, 200, await cliStatus());
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, code: 'METHOD', message: 'Use POST.' });
      return;
    }
    const body = await readJson(req);
    if (pathname === '/api/cli/token') {
      const provider = body.provider === 'github' || body.provider === 'huggingface' ? body.provider : '';
      if (!provider) {
        sendJson(res, 400, { ok: false, code: 'BAD_PROVIDER', message: 'Unknown CLI provider.' });
        return;
      }
      try {
        const token = await cliToken(provider);
        sendJson(res, 200, { ok: true, provider, token });
      } catch (error) {
        sendJson(res, 200, {
          ok: false,
          provider,
          code: (error && error.code) || 'CLI_ERROR',
          message: (error && error.message) || 'The CLI token could not be read.',
        });
      }
      return;
    }
    if (pathname === '/api/cli/authorize') {
      const provider = body.provider === 'github' || body.provider === 'huggingface' ? body.provider : '';
      if (!provider) {
        sendJson(res, 400, { ok: false, code: 'BAD_PROVIDER', message: 'Unknown CLI provider.' });
        return;
      }
      try {
        const out = await cliAuthorize(provider);
        sendJson(res, 200, out);
      } catch (error) {
        sendJson(res, 200, {
          ok: false,
          provider,
          code: (error && error.code) || 'CLI_ERROR',
          message: (error && error.message) || 'The authorization terminal could not be opened.',
          command: error && error.command ? error.command : '',
        });
      }
      return;
    }
    if (pathname === '/api/cli/prepare') {
      try {
        const out = await cliPrepare({ githubRepo: body.githubRepo, hfDataset: body.hfDataset });
        sendJson(res, 200, out);
      } catch (error) {
        sendJson(res, 200, {
          ok: false,
          code: (error && error.code) || 'CLI_ERROR',
          message: (error && error.message) || 'The remotes could not be checked.',
        });
      }
      return;
    }
    sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: 'Unknown CLI helper endpoint.' });
  } catch (error) {
    const code = (error && error.code) || 'CLI_ERROR';
    if (code === 'TOO_LARGE') sendJson(res, 413, { ok: false, code, message: 'The request was too large.' });
    else if (code === 'BAD_JSON') sendJson(res, 400, { ok: false, code, message: 'The request could not be read.' });
    else sendJson(res, 500, { ok: false, code, message: 'The local CLI helper could not finish that request.' });
  }
}

const server = http.createServer((req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    res.writeHead(400).end('bad url');
    return;
  }
  if (!STATIC_ONLY && pathname.startsWith('/api/cli/')) {
    handleCliApi(req, res, pathname);
    return;
  }
  if (pathname.endsWith('/')) pathname += 'index.html';
  const target = path.resolve(root, '.' + pathname);
  if (!target.startsWith(root + path.sep)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  fs.readFile(target, (err, data) => {
    if (err) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(target)] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(data);
  });
});
server.listen(port, '127.0.0.1', () => process.stdout.write(`http://127.0.0.1:${port}/\n`));
