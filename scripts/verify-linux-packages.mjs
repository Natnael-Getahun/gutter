#!/usr/bin/env node
// Verify the native Linux packages written by scripts/build-linux-packages.mjs.
// Checks archive structure and metadata, extracts each package into a clean
// directory, and starts the packaged launcher with GUTTER_NO_BROWSER=1 on a
// loopback test port to prove the installed layout actually serves the app.
//
// Usage: node scripts/verify-linux-packages.mjs <packages-dir> [--no-launch]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.resolve(process.argv[2] || path.join(ROOT, 'release-dist'));
const NO_LAUNCH = process.argv.includes('--no-launch');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const DEB = path.join(DIR, `gutter_${VERSION}_all.deb`);
const RPM = path.join(DIR, `gutter-${VERSION}-1.noarch.rpm`);
const ARCH = path.join(DIR, `gutter-${VERSION}-1-any.pkg.tar.zst`);

let checks = 0;
function check(cond, msg) {
  checks++;
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`ok ${checks} - ${msg}`);
}
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (r.error) return { ok: false, error: r.error.message, status: -1, stdout: '', stderr: '' };
  return { ok: r.status === 0, status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}
function has(cmd) {
  return spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).status === 0;
}

function parseAr(buf) {
  if (buf.subarray(0, 8).toString('ascii') !== '!<arch>\n') throw new Error('not an ar archive');
  const members = {};
  let off = 8;
  while (off + 60 <= buf.length) {
    const name = buf.subarray(off, off + 16).toString('ascii').trim().replace(/\/$/, '');
    const size = Number(buf.subarray(off + 48, off + 58).toString('ascii').trim());
    const dataStart = off + 60;
    members[name] = buf.subarray(dataStart, dataStart + size);
    off = dataStart + size + (size % 2);
  }
  return members;
}
function rpmHeaders(buf) {
  function header(off) {
    if (buf.readUInt32BE(off) !== 0x8eade801) throw new Error('bad rpm header magic');
    const n = buf.readUInt32BE(off + 8);
    const h = buf.readUInt32BE(off + 12);
    const entries = new Map();
    for (let i = 0; i < n; i++) {
      const p = off + 16 + i * 16;
      entries.set(buf.readUInt32BE(p), { type: buf.readUInt32BE(p + 4), offset: buf.readUInt32BE(p + 8), count: buf.readUInt32BE(p + 12) });
    }
    const storeStart = off + 16 + 16 * n;
    const store = buf.subarray(storeStart, storeStart + h);
    return { entries, store, end: storeStart + h };
  }
  const sig = header(96);
  // The signature header is padded to an 8-byte boundary before the main header.
  const mainStart = (sig.end + 7) & ~7;
  const main = header(mainStart);
  return { sig, main, mainStart, payload: buf.subarray(main.end) };
}
function rpmString(store, e) {
  const raw = store.subarray(e.offset);
  let end = raw.indexOf(0);
  if (end < 0) end = raw.length;
  return raw.subarray(0, end).toString('utf8');
}
function rpmStrings(store, e) {
  const raw = store.subarray(e.offset);
  const out = [];
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === 0) {
      out.push(raw.subarray(start, i).toString('utf8'));
      start = i + 1;
      if (out.length === e.count) break;
    }
  }
  return out;
}
function checkTree(root, label) {
  const files = [
    'usr/bin/gutter',
    'usr/lib/gutter/gutter',
    'usr/lib/gutter/app/shell/serve.mjs',
    'usr/lib/gutter/app/shell/cli-bridge.mjs',
    'usr/lib/gutter/dist/index.html',
    'usr/lib/gutter/dist/sw.js',
    'usr/share/applications/dev.gutter.reader.desktop',
    'usr/share/icons/hicolor/512x512/apps/gutter.png',
    'usr/share/icons/hicolor/scalable/apps/gutter.svg',
    'usr/share/doc/gutter/LICENSE',
  ];
  for (const rel of files) check(fs.existsSync(path.join(root, rel)), `${label}: contains ${rel}`);
  const link = fs.readlinkSync(path.join(root, 'usr/bin/gutter'));
  check(link === '../lib/gutter/gutter', `${label}: /usr/bin/gutter symlink -> ${link}`);
  check((fs.statSync(path.join(root, 'usr/lib/gutter/gutter')).mode & 0o111) !== 0, `${label}: launcher is executable`);
  const desktop = fs.readFileSync(path.join(root, 'usr/share/applications/dev.gutter.reader.desktop'), 'utf8');
  check(/^Exec=gutter$/m.test(desktop) && /^Icon=gutter$/m.test(desktop), `${label}: desktop entry uses gutter command/icon`);
}
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}
async function launchTest(root, label, tmp) {
  const port = await freePort();
  const profile = path.join(tmp, 'profile-' + label.replace(/[^a-z0-9]+/gi, '-'));
  const child = spawn(path.join(root, 'usr/bin/gutter'), [], {
    cwd: tmp,
    env: { ...process.env, GUTTER_NO_BROWSER: '1', GUTTER_PORT: String(port), GUTTER_PROFILE: profile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  let status = 0;
  try {
    const deadline = Date.now() + 15000;
    let ok = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      try {
        const r = await fetch(`http://127.0.0.1:${port}/`);
        if (r.status === 200) {
          const text = await r.text();
          if (/<title>Gutter/.test(text)) { ok = true; break; }
        }
      } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 150));
    }
    check(ok, `${label}: packaged launcher serves the app on 127.0.0.1:${port}`);
  } catch (e) {
    status = 1;
    throw e;
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
    });
  }
  return status;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gutter-verify-packages-'));
try {
  for (const [name, f] of [['deb', DEB], ['rpm', RPM], ['arch', ARCH]]) {
    check(fs.existsSync(f), `${name}: package exists (${path.basename(f)})`);
  }

  // ---- .deb
  const ar = parseAr(fs.readFileSync(DEB));
  check(ar['debian-binary']?.toString('ascii') === '2.0\n', 'deb: debian-binary is 2.0');
  check(Boolean(ar['control.tar.gz']), 'deb: control.tar.gz member present');
  check(Boolean(ar['data.tar.gz']), 'deb: data.tar.gz member present');
  const debTmp = path.join(tmp, 'deb');
  fs.mkdirSync(debTmp, { recursive: true });
  fs.writeFileSync(path.join(tmp, 'control.tar.gz'), ar['control.tar.gz']);
  fs.writeFileSync(path.join(tmp, 'data.tar.gz'), ar['data.tar.gz']);
  const debControl = path.join(tmp, 'deb-control');
  fs.mkdirSync(debControl, { recursive: true });
  let r = run('tar', ['-xzf', path.join(tmp, 'control.tar.gz'), '-C', debControl]);
  check(r.ok, 'deb: control.tar.gz extracts');
  r = run('tar', ['-xzf', path.join(tmp, 'data.tar.gz'), '-C', debTmp]);
  check(r.ok, 'deb: data.tar.gz extracts');
  const control = fs.readFileSync(path.join(debControl, 'control'), 'utf8');
  check(/^Package: gutter$/m.test(control), 'deb: Package: gutter');
  check(new RegExp(`^Version: ${VERSION.replace(/\./g, '\\.')}$`, 'm').test(control), `deb: Version: ${VERSION}`);
  check(/^Architecture: all$/m.test(control), 'deb: Architecture: all');
  check(/^Depends: nodejs \(>= 20\)$/m.test(control), 'deb: Depends nodejs (>= 20)');
  check(fs.existsSync(path.join(debControl, 'postinst')) && (fs.statSync(path.join(debControl, 'postinst')).mode & 0o111) !== 0, 'deb: postinst executable');
  checkTree(debTmp, 'deb');
  if (has('dpkg-deb')) {
    r = run('dpkg-deb', ['--info', DEB]);
    check(r.ok && /Package: gutter/.test(r.stdout), 'deb: dpkg-deb --info reads package');
    r = run('dpkg-deb', ['--contents', DEB]);
    check(r.ok && /usr\/lib\/gutter\/gutter/.test(r.stdout), 'deb: dpkg-deb --contents lists payload');
  } else {
    console.log('skip - dpkg-deb not installed; structural checks used');
  }

  // ---- .rpm
  const rpm = rpmHeaders(fs.readFileSync(RPM));
  const name = rpmString(rpm.main.store, rpm.main.entries.get(1000));
  const version = rpmString(rpm.main.store, rpm.main.entries.get(1001));
  const release = rpmString(rpm.main.store, rpm.main.entries.get(1002));
  const arch = rpmString(rpm.main.store, rpm.main.entries.get(1022));
  check(name === 'gutter' && version === VERSION && release === '1' && arch === 'noarch', `rpm: header name/version/release/arch = gutter ${VERSION}-1 noarch`);
  // RPM v4 signatures: MD5 covers main header + compressed payload; the
  // SHA256/SHA1 header digests cover the main header only.
  const rpmBytes = fs.readFileSync(RPM);
  const immutableActual = rpmBytes.subarray(rpm.mainStart);
  const mainHeaderOnly = rpmBytes.subarray(rpm.mainStart, rpm.main.end);
  const md5 = crypto.createHash('md5').update(immutableActual).digest('hex');
  const sigMd5 = rpm.sig.store.subarray(rpm.sig.entries.get(1004).offset, rpm.sig.entries.get(1004).offset + 16).toString('hex');
  check(md5 === sigMd5, 'rpm: signature MD5 covers main header + payload');
  const sigSha256 = rpmString(rpm.sig.store, rpm.sig.entries.get(273));
  check(sigSha256 === crypto.createHash('sha256').update(mainHeaderOnly).digest('hex'), 'rpm: signature SHA256 covers main header');
  const sigSha1 = rpmString(rpm.sig.store, rpm.sig.entries.get(269));
  check(sigSha1 === crypto.createHash('sha1').update(mainHeaderOnly).digest('hex'), 'rpm: signature SHA1 covers main header');
  const cpio = zlib.gunzipSync(rpm.payload);
  check(cpio.subarray(0, 6).toString('ascii') === '070701', 'rpm: payload is gzip-compressed newc cpio');
  const rpmTmp = path.join(tmp, 'rpm');
  fs.mkdirSync(rpmTmp, { recursive: true });
  r = run('bsdtar', ['-xf', RPM, '-C', rpmTmp]);
  check(r.ok, 'rpm: payload extracts (bsdtar)');
  checkTree(rpmTmp, 'rpm');
  if (has('rpm')) {
    const db = path.join(tmp, 'rpmdb');
    fs.mkdirSync(db, { recursive: true });
    const base = ['--dbpath', db];
    r = run('rpm', [...base, '-q', '-p', '-i', RPM]);
    check(r.ok && /Name\s*:\s*gutter/.test(r.stdout) && /Version\s*:\s*0\.1\.0/.test(r.stdout), 'rpm: rpm query reads metadata');
    if (!r.ok) console.log(r.stderr.slice(0, 600));
    r = run('rpm', [...base, '-q', '-p', '-l', RPM]);
    check(r.ok && /\/usr\/lib\/gutter\/gutter/.test(r.stdout), 'rpm: rpm query lists files');
    if (!r.ok) console.log(r.stderr.slice(0, 600));
    r = run('rpm', [...base, '-q', '-p', '--qf', '%{NAME} %{VERSION}-%{RELEASE} %{ARCH} %{LICENSE}', RPM]);
    check(r.ok && r.stdout.trim() === `gutter ${VERSION}-1 noarch MIT`, `rpm: rpm query = ${r.stdout.trim()}`);
    if (!r.ok) console.log(r.stderr.slice(0, 600));
  } else {
    console.log('skip - rpm not installed; structural checks + bsdtar extract used');
  }

  // ---- Arch package
  if (has('pacman')) {
    r = run('pacman', ['-Qip', ARCH]);
    check(r.ok && /Name\s*:\s*gutter/.test(r.stdout) && /Version\s*:\s*0\.1\.0-1/.test(r.stdout), 'arch: pacman -Qip reads metadata');
    r = run('pacman', ['-Qlp', ARCH]);
    check(r.ok && /\/usr\/bin\/gutter/.test(r.stdout), 'arch: pacman -Qlp lists files');
  }
  r = run('tar', ['--zstd', '-xOf', ARCH, '.PKGINFO']);
  check(r.ok && /pkgname = gutter/.test(r.stdout) && /depend = nodejs>=20/.test(r.stdout) && /arch = any/.test(r.stdout), 'arch: .PKGINFO metadata');
  const archTmp = path.join(tmp, 'arch');
  fs.mkdirSync(archTmp, { recursive: true });
  r = run('tar', ['--zstd', '-xf', ARCH, '-C', archTmp]);
  check(r.ok, 'arch: archive extracts');
  r = run('tar', ['--zstd', '-xOf', ARCH, '.MTREE']);
  check(r.ok && r.stdout.length > 20, 'arch: .MTREE present');
  checkTree(archTmp, 'arch');

  if (!NO_LAUNCH) {
    await launchTest(debTmp, 'deb', tmp);
    await launchTest(rpmTmp, 'rpm', tmp);
    await launchTest(archTmp, 'arch', tmp);
  }
  console.log(`PASS: ${checks} checks across deb, rpm and Arch packages`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
