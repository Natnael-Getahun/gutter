// Shared helpers: exact tree hashing, PNG/frame facts, leaks, small utilities.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const AXE_SHA = '29348999450cdf2849a8e70b7912fc2da85a849da39c0d0d5394f51d4a9ed95c';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
export function sha256File(file) {
  return sha256Buf(fs.readFileSync(file));
}

function listFiles(base, skipDirs) {
  const files = [];
  (function walk(dir, rel) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.isDirectory() && skipDirs.has(e.name)) continue;
      const p = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r);
      else if (e.isFile() && !e.name.endsWith('.log')) files.push([r, p]);
    }
  })(base, '');
  return files;
}

export function treeHash(root, mode = 'product') {
  const rootAbs = path.resolve(root);
  let base = rootAbs;
  let skip;
  if (mode === 'product') {
    skip = new Set(['.git', 'dist', 'node_modules', 'tests', 'coverage', 'chrome-profiles', '.next', '.nuxt', '.pnpm-store']);
  } else if (mode === 'tests') {
    base = path.join(rootAbs, 'tests');
    skip = new Set(['node_modules', '.git', 'chrome-profiles', 'coverage', '__pycache__', 'test-out', 'out', 'tmp']);
  } else if (mode === 'dist') {
    base = path.join(rootAbs, 'dist');
    skip = new Set([]);
  } else {
    throw new Error(`bad hash mode ${mode}`);
  }
  if (!fs.existsSync(base)) return { hash: null, files: 0 };
  const files = listFiles(base, skip);
  const h = crypto.createHash('sha256');
  for (const [rel, p] of files) {
    h.update(rel);
    h.update('\0');
    h.update(fs.readFileSync(p));
    h.update('\0');
  }
  return { hash: h.digest('hex'), files: files.length };
}

export function testsTreeHash(testsDir) {
  if (!fs.existsSync(testsDir)) return { hash: null, files: 0 };
  const skip = new Set(['node_modules', '.git', 'chrome-profiles', 'coverage', '__pycache__', 'test-out', 'out', 'tmp']);
  const files = listFiles(path.resolve(testsDir), skip);
  const h = crypto.createHash('sha256');
  for (const [rel, p] of files) {
    h.update(rel);
    h.update('\0');
    h.update(fs.readFileSync(p));
    h.update('\0');
  }
  return { hash: h.digest('hex'), files: files.length };
}

export function pngInfo(file) {
  if (!fs.existsSync(file)) return { error: 'missing' };
  const st = fs.statSync(file);
  if (st.size < 24) return { error: 'too small', bytes: st.size };
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(24);
  fs.readSync(fd, buf, 0, 24, 0);
  fs.closeSync(fd);
  if (buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return { error: 'not a PNG', bytes: st.size };
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bytes: st.size,
    sha256: sha256File(file),
  };
}

export function rgbTuple(str) {
  const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/.exec(String(str || ''));
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] == null ? 1 : Number(m[4])];
}
export function luminance([r, g, b]) {
  const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
export function contrast(a, b) {
  const ca = rgbTuple(a);
  const cb = rgbTuple(b);
  if (!ca || !cb) return null;
  const la = luminance(ca);
  const lb = luminance(cb);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}
export function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}
export function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
export function listFilesRecursive(dir, skipDirs = new Set()) {
  const out = [];
  (function walk(d) {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.isDirectory()) { if (!skipDirs.has(e.name)) walk(path.join(d, e.name)); }
      else if (e.isFile()) out.push(path.join(d, e.name));
    }
  })(dir);
  return out;
}
export function bytesOfJson(obj) {
  return Buffer.byteLength(JSON.stringify(obj));
}
