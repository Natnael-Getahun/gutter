#!/usr/bin/env node
// Build native Linux packages from a built tree:
//   gutter_<ver>_all.deb          Debian / Ubuntu / Mint / Pop!_OS
//   gutter-<ver>-1.noarch.rpm     Fedora / RHEL / openSUSE
//   gutter-<ver>-1-any.pkg.tar.zst  Arch / Omarchy / Manjaro
//
// Pure Node + system tar/zstd/gzip: the formats are written directly (ar for
// .deb, RPM lead/signature/header + newc cpio payload, Arch .PKGINFO/.MTREE tar)
// so the release workflow does not need dpkg-deb or rpmbuild.
//
// Usage: node scripts/build-linux-packages.mjs [out-dir]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.resolve(process.argv[2] || path.join(ROOT, 'release-dist'));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;
const EPOCH = Number(process.env.SOURCE_DATE_EPOCH || 1797465600); // 2026-12-17T00:00:00Z
function deriveHomepage() {
  if (process.env.GUTTER_HOMEPAGE) return process.env.GUTTER_HOMEPAGE;
  const fromActions = process.env.GITHUB_REPOSITORY;
  if (fromActions && fromActions.includes('/')) return `https://github.com/${fromActions}`;
  try {
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: ROOT, encoding: 'utf8' }).trim();
    const m = remote.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/i);
    if (m) return `https://github.com/${m[1]}`;
  } catch { /* no git remote */ }
  return 'https://github.com';
}
const HOMEPAGE = deriveHomepage();
const SUMMARY = 'A quiet, local-first EPUB reader with notes in the margin';
const DESCRIPTION = 'Gutter keeps your own EPUB books, reading positions, highlights, margin notes and history on your device. No store, no account, no telemetry. Optional sync through your own GitHub and Hugging Face remotes.';

function fail(message) {
  console.error(`build-linux-packages: ${message}`);
  process.exit(1);
}
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (r.error) fail(`${cmd}: ${r.error.message}`);
  if (r.status !== 0) fail(`${cmd} ${args.join(' ')}: ${r.stderr || r.stdout || `exit ${r.status}`}`);
  return r;
}
function ensureFile(rel) {
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) fail(`missing ${rel}; run npm run build first`);
  return p;
}
for (const rel of ['dist/index.html', 'dist/sw.js', 'app/shell/serve.mjs', 'app/shell/cli-bridge.mjs', 'packaging/linux/gutter', 'packaging/linux/dev.gutter.reader.desktop', 'public/icons/icon.svg', 'public/icons/icon-192.png', 'public/icons/icon-512.png', 'LICENSE']) ensureFile(rel);

function walk(dir, prefix = '') {
  const out = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push({ rel, abs, kind: 'dir', mode: 0o755 });
      out.push(...walk(abs, rel));
    } else if (entry.isSymbolicLink()) {
      out.push({ rel, abs, kind: 'link', mode: 0o777, target: fs.readlinkSync(abs) });
    } else if (entry.isFile()) {
      let mode = 0o644;
      if (rel === 'usr/lib/gutter/gutter') mode = 0o755;
      out.push({ rel, abs, kind: 'file', mode });
    }
  }
  return out;
}
function copyFile(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  fs.chmodSync(dst, 0o644);
}
function copyTree(src, dst, skip = () => false) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (skip(entry.name)) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) copyTree(from, to, skip);
    else if (entry.isFile()) copyFile(from, to);
  }
}

// Stage the shared installed layout under <stage>/root.
function stageTree(stage) {
  const root = path.join(stage, 'root');
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  copyTree(path.join(ROOT, 'dist'), path.join(root, 'usr/lib/gutter/dist'));
  fs.mkdirSync(path.join(root, 'usr/lib/gutter/app/shell'), { recursive: true });
  copyFile(path.join(ROOT, 'app/shell/serve.mjs'), path.join(root, 'usr/lib/gutter/app/shell/serve.mjs'));
  copyFile(path.join(ROOT, 'app/shell/cli-bridge.mjs'), path.join(root, 'usr/lib/gutter/app/shell/cli-bridge.mjs'));
  fs.mkdirSync(path.join(root, 'usr/lib/gutter'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'packaging/linux/gutter'), path.join(root, 'usr/lib/gutter/gutter'));
  fs.chmodSync(path.join(root, 'usr/lib/gutter/gutter'), 0o755);
  fs.mkdirSync(path.join(root, 'usr/bin'), { recursive: true });
  fs.symlinkSync('../lib/gutter/gutter', path.join(root, 'usr/bin/gutter'));
  fs.mkdirSync(path.join(root, 'usr/share/applications'), { recursive: true });
  copyFile(path.join(ROOT, 'packaging/linux/dev.gutter.reader.desktop'), path.join(root, 'usr/share/applications/dev.gutter.reader.desktop'));
  copyFile(path.join(ROOT, 'public/icons/icon.svg'), path.join(root, 'usr/share/icons/hicolor/scalable/apps/gutter.svg'));
  copyFile(path.join(ROOT, 'public/icons/icon-192.png'), path.join(root, 'usr/share/icons/hicolor/192x192/apps/gutter.png'));
  copyFile(path.join(ROOT, 'public/icons/icon-512.png'), path.join(root, 'usr/share/icons/hicolor/512x512/apps/gutter.png'));
  fs.mkdirSync(path.join(root, 'usr/share/doc/gutter'), { recursive: true });
  copyFile(path.join(ROOT, 'README.md'), path.join(root, 'usr/share/doc/gutter/README.md'));
  copyFile(path.join(ROOT, 'LICENSE'), path.join(root, 'usr/share/doc/gutter/LICENSE'));
  copyFile(path.join(ROOT, 'NOTICE.md'), path.join(root, 'usr/share/doc/gutter/NOTICE.md'));
  copyFile(path.join(ROOT, 'docs/install.md'), path.join(root, 'usr/share/doc/gutter/install.md'));
  fs.mkdirSync(path.join(root, 'usr/share/licenses/gutter'), { recursive: true });
  copyFile(path.join(ROOT, 'LICENSE'), path.join(root, 'usr/share/licenses/gutter/LICENSE'));
  // Normalise directory and file mtimes so the archives are reproducible.
  for (const p of [root, ...fs.readdirSync(root, { recursive: true }).map((rel) => path.join(root, rel))]) {
    try {
      const st = fs.lstatSync(p);
      if (!st.isSymbolicLink()) fs.utimesSync(p, EPOCH, EPOCH);
    } catch { /* skip */ }
  }
  return root;
}
function listTree(root) {
  const all = walk(root);
  return all.filter((e) => e.rel !== 'usr' && !e.rel.startsWith('usr/bin') && !e.rel.startsWith('usr/share/applications') && !e.rel.startsWith('usr/share/icons') && !e.rel.startsWith('usr/share/doc') && !e.rel.startsWith('usr/share/licenses') && e.rel !== 'usr/lib' && e.rel !== 'usr/lib/gutter')
    .concat([]);
}

// ---------------------------------------------------------------------------
// .deb (ar archive containing debian-binary, control.tar.gz, data.tar.gz)
function buildDeb(stage, root) {
  const controlDir = path.join(stage, 'deb-control');
  fs.rmSync(controlDir, { recursive: true, force: true });
  fs.mkdirSync(controlDir, { recursive: true });
  const entries = walk(root);
  const installedKb = Math.ceil(entries.filter((e) => e.kind === 'file').reduce((n, e) => n + fs.statSync(e.abs).size, 0) / 1024);
  const md5 = [];
  for (const e of entries) {
    if (e.kind === 'file') md5.push(`${crypto.createHash('md5').update(fs.readFileSync(e.abs)).digest('hex')}  ${e.rel}`);
  }
  fs.writeFileSync(path.join(controlDir, 'md5sums'), md5.join('\n') + '\n');
  fs.writeFileSync(path.join(controlDir, 'control'), [
    'Package: gutter',
    `Version: ${VERSION}`,
    'Section: office',
    'Priority: optional',
    'Architecture: all',
    'Depends: nodejs (>= 20)',
    'Recommends: chromium | chromium-browser',
    'Installed-Size: ' + installedKb,
    'Maintainer: Gutter contributors <gutter@users.noreply.github.com>',
    `Homepage: ${HOMEPAGE}`,
    `Description: ${SUMMARY}`,
    ...DESCRIPTION.split('. ').map((s, i, a) => ' ' + s + (i < a.length - 1 ? '.' : '')),
    ' Gutter is a dependency-free ES-module web app that runs as a local Node',
    ' server plus a Chrome/Chromium app window.',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(controlDir, 'postinst'), '#!/bin/sh\nset -e\nif command -v update-desktop-database >/dev/null 2>&1; then update-desktop-database -q /usr/share/applications || true; fi\nexit 0\n');
  fs.writeFileSync(path.join(controlDir, 'postrm'), '#!/bin/sh\nset -e\nif command -v update-desktop-database >/dev/null 2>&1; then update-desktop-database -q /usr/share/applications || true; fi\nexit 0\n');
  fs.chmodSync(path.join(controlDir, 'postinst'), 0o755);
  fs.chmodSync(path.join(controlDir, 'postrm'), 0o755);
  for (const p of [controlDir, ...fs.readdirSync(controlDir).map((f) => path.join(controlDir, f))]) {
    fs.utimesSync(p, EPOCH, EPOCH);
  }
  const controlTar = path.join(stage, 'control.tar.gz');
  const dataTar = path.join(stage, 'data.tar.gz');
  run('tar', ['--format=gnu', '--owner=0', '--group=0', '--numeric-owner', '--mtime=@' + EPOCH, '--sort=name', '-czf', controlTar, '-C', controlDir, '.']);
  run('tar', ['--format=gnu', '--owner=0', '--group=0', '--numeric-owner', '--mtime=@' + EPOCH, '--sort=name', '-czf', dataTar, '-C', root, '.']);

  const ar = [];
  const addMember = (name, data) => {
    const header = Buffer.alloc(60, 0x20);
    header.write(name.padEnd(16, ' ').slice(0, 16), 0, 'ascii');
    header.write(String(EPOCH).padEnd(12, ' '), 16, 'ascii');
    header.write('0'.padEnd(6, ' '), 28, 'ascii');
    header.write('0'.padEnd(6, ' '), 34, 'ascii');
    header.write('100644'.padEnd(8, ' '), 40, 'ascii');
    header.write(String(data.length).padEnd(10, ' '), 48, 'ascii');
    header.write('`\n', 58, 'ascii');
    ar.push(header, data);
    if (data.length % 2 === 1) ar.push(Buffer.from('\n'));
  };
  addMember('debian-binary', Buffer.from('2.0\n'));
  addMember('control.tar.gz', fs.readFileSync(controlTar));
  addMember('data.tar.gz', fs.readFileSync(dataTar));
  const out = path.join(OUT, `gutter_${VERSION}_all.deb`);
  fs.writeFileSync(out, Buffer.concat([Buffer.from('!<arch>\n'), ...ar]));
  return out;
}

// ---------------------------------------------------------------------------
// .rpm (RPM v3 lead + signature header + main header + gzip cpio payload)
const RPMTYPE = { INT16: 3, INT32: 4, STRING: 6, BIN: 7, STRING_ARRAY: 8, I18NSTRING: 9 };
const T = {
  NAME: 1000, VERSION: 1001, RELEASE: 1002, SUMMARY: 1004, DESCRIPTION: 1005,
  BUILDTIME: 1006, BUILDHOST: 1007, SIZE: 1009, LICENSE: 1014, PACKAGER: 1015,
  GROUP: 1016, URL: 1020, OS: 1021, ARCH: 1022, POSTIN: 1024, POSTUN: 1025,
  FILESIZES: 1028, FILEMODES: 1030, FILERDEVS: 1033, FILEMTIMES: 1034,
  FILEDIGESTS: 1035, FILELINKTOS: 1036, FILEFLAGS: 1037, FILEUSERNAME: 1039,
  FILEGROUPNAME: 1040, REQUIREFLAGS: 1048, REQUIRENAME: 1049, REQUIREVERSION: 1050,
  PROVIDEFLAGS: 1112, PROVIDENAME: 1047, PROVIDEVERSION: 1113, DIRINDEXES: 1116,
  BASENAMES: 1117, DIRNAMES: 1118, PAYLOADFORMAT: 1124, PAYLOADCOMPRESSOR: 1125,
  PAYLOADFLAGS: 1126, PLATFORM: 1132, FILEDEVICES: 1095, FILEINODES: 1096,
  RPMVERSION: 1064, PAYLOADSIZE: 1007, FILEDIGESTALGO: 5011,
};
const SIG = { SIZE: 1000, MD5: 1004, PAYLOADSIZE: 1007, SHA1: 269, SHA256: 273 };

function rpmHeader(entries) {
  const sorted = [...entries].sort((a, b) => a.tag - b.tag);
  const index = [];
  const store = [];
  const alignOf = (type) => (type === RPMTYPE.INT16 ? 2 : type === RPMTYPE.INT32 ? 4 : 1);
  for (const e of sorted) {
    const align = alignOf(e.type);
    while (store.length % align !== 0) store.push(0);
    const offset = store.length;
    let data;
    let count = 1;
    if (e.type === RPMTYPE.STRING || e.type === RPMTYPE.STRING_ARRAY || e.type === RPMTYPE.I18NSTRING) {
      const arr = Array.isArray(e.value) ? e.value : [e.value];
      count = arr.length;
      data = Buffer.from(arr.map((s) => String(s) + '\0').join(''), 'utf8');
    } else if (e.type === RPMTYPE.INT32) {
      const arr = Array.isArray(e.value) ? e.value : [e.value];
      count = arr.length;
      data = Buffer.alloc(4 * count);
      arr.forEach((v, i) => data.writeInt32BE(v | 0, i * 4));
    } else if (e.type === RPMTYPE.INT16) {
      const arr = Array.isArray(e.value) ? e.value : [e.value];
      count = arr.length;
      data = Buffer.alloc(2 * count);
      arr.forEach((v, i) => data.writeUInt16BE(v & 0xffff, i * 2));
    } else if (e.type === RPMTYPE.BIN) {
      data = Buffer.isBuffer(e.value) ? e.value : Buffer.from(e.value);
      count = data.length;
    } else {
      throw new Error(`unsupported rpm type ${e.type}`);
    }
    index.push({ tag: e.tag, type: e.type, offset, count });
    for (const b of data) store.push(b);
  }
  const head = Buffer.alloc(16);
  head.writeUInt32BE(0x8eade801, 0);
  head.writeUInt32BE(index.length, 8);
  head.writeUInt32BE(store.length, 12);
  const idx = Buffer.alloc(16 * index.length);
  index.forEach((e, i) => {
    idx.writeInt32BE(e.tag, i * 16);
    idx.writeUInt32BE(e.type, i * 16 + 4);
    idx.writeUInt32BE(e.offset, i * 16 + 8);
    idx.writeUInt32BE(e.count, i * 16 + 12);
  });
  return Buffer.concat([head, idx, Buffer.from(store)]);
}

function cpioNewc(entries, root, epoch) {
  const chunks = [];
  let ino = 1;
  const pad4 = (buf) => Buffer.concat([buf, Buffer.alloc((4 - (buf.length % 4)) % 4)]);
  for (const e of entries) {
    let data = Buffer.alloc(0);
    let mode;
    let nlink = 1;
    if (e.kind === 'dir') {
      mode = 0o040755;
      nlink = 2;
    } else if (e.kind === 'link') {
      mode = 0o120777;
      data = Buffer.from(e.target, 'utf8');
    } else {
      mode = 0o100000 | e.mode;
      data = fs.readFileSync(e.abs);
    }
    const name = Buffer.from('./' + e.rel + '\0', 'utf8');
    const hdr = Buffer.alloc(110);
    hdr.write('070701', 0, 'ascii');
    hdr.write(ino.toString(16).padStart(8, '0'), 6, 'ascii');
    hdr.write(mode.toString(16).padStart(8, '0'), 14, 'ascii');
    hdr.write('0'.padStart(8, '0'), 22, 'ascii'); // uid
    hdr.write('0'.padStart(8, '0'), 30, 'ascii'); // gid
    hdr.write(nlink.toString(16).padStart(8, '0'), 38, 'ascii');
    hdr.write(epoch.toString(16).padStart(8, '0'), 46, 'ascii');
    hdr.write(data.length.toString(16).padStart(8, '0'), 54, 'ascii');
    hdr.write('00000000', 62, 'ascii'); // devmajor
    hdr.write('00000000', 70, 'ascii'); // devminor
    hdr.write('00000000', 78, 'ascii'); // rdevmajor
    hdr.write('00000000', 86, 'ascii'); // rdevminor
    hdr.write(name.length.toString(16).padStart(8, '0'), 94, 'ascii');
    hdr.write('00000000', 102, 'ascii'); // check
    const hdrPad = Buffer.alloc((4 - ((hdr.length + name.length) % 4)) % 4);
    chunks.push(hdr, name, hdrPad, pad4(data));
    ino++;
  }
  const trailerName = Buffer.from('TRAILER!!!\0', 'utf8');
  const trailer = Buffer.alloc(110);
  trailer.write('070701', 0, 'ascii');
  for (const off of [6, 14, 22, 30, 38, 46, 54, 62, 70, 78, 86, 94, 102]) trailer.write('0'.padStart(8, '0'), off, 'ascii');
  trailer.write(trailerName.length.toString(16).padStart(8, '0'), 94, 'ascii');
  const trPad = Buffer.alloc((4 - ((trailer.length + trailerName.length) % 4)) % 4);
  chunks.push(trailer, trailerName, trPad);
  return Buffer.concat(chunks);
}

function buildRpm(stage, root) {
  const all = walk(root);
  // Own the custom directories and every file/symlink, but not system dirs.
  const ownedDirs = new Set(['usr/lib/gutter', 'usr/lib/gutter/app', 'usr/lib/gutter/app/shell', 'usr/lib/gutter/dist', 'usr/share/doc/gutter', 'usr/share/licenses/gutter']);
  for (const e of all) {
    if (e.rel.startsWith('usr/lib/gutter/dist/')) ownedDirs.add(path.posix.dirname(e.rel));
  }
  const entries = all.filter((e) => e.kind !== 'dir' || ownedDirs.has(e.rel));
  entries.sort((a, b) => a.rel.localeCompare(b.rel));
  entries.forEach((e, i) => { e.ino = i + 1; });
  const dirNames = [...new Set(entries.map((e) => {
    const d = path.posix.dirname('/' + e.rel);
    return d === '/' ? '/' : d + '/';
  }))].sort();
  const totalSize = entries.reduce((n, e) => n + (e.kind === 'file' ? fs.statSync(e.abs).size : 0), 0);
  // RPM file modes include the file type; int16 values are written as uint16.
  const modes = entries.map((e) => (e.kind === 'dir' ? 0o40755 : e.kind === 'link' ? 0o120777 : 0o100000 | e.mode));
  const sizes = entries.map((e) => (e.kind === 'file' ? fs.statSync(e.abs).size : e.kind === 'link' ? Buffer.byteLength(e.target) : 0));
  const digests = entries.map((e) => (e.kind === 'file' ? crypto.createHash('sha256').update(fs.readFileSync(e.abs)).digest('hex') : ''));
  const links = entries.map((e) => (e.kind === 'link' ? e.target : ''));
  const basenames = entries.map((e) => path.posix.basename(e.rel));
  const dirindexes = entries.map((e) => dirNames.indexOf(path.posix.dirname('/' + e.rel) + '/'));
  const cpio = cpioNewc(entries, root, EPOCH);
  const payload = zlib.gzipSync(cpio, { level: 9 });
  const script = 'update-desktop-database -q /usr/share/applications >/dev/null 2>&1 || :';
  const headerEntries = [
    { tag: 100, type: RPMTYPE.STRING_ARRAY, value: ['C'] },
    { tag: T.NAME, type: RPMTYPE.STRING, value: 'gutter' },
    { tag: T.VERSION, type: RPMTYPE.STRING, value: VERSION },
    { tag: T.RELEASE, type: RPMTYPE.STRING, value: '1' },
    { tag: T.SUMMARY, type: RPMTYPE.I18NSTRING, value: SUMMARY },
    { tag: T.DESCRIPTION, type: RPMTYPE.I18NSTRING, value: DESCRIPTION },
    { tag: T.BUILDTIME, type: RPMTYPE.INT32, value: EPOCH },
    { tag: T.BUILDHOST, type: RPMTYPE.STRING, value: 'gutter-build' },
    { tag: T.SIZE, type: RPMTYPE.INT32, value: totalSize },
    { tag: T.LICENSE, type: RPMTYPE.STRING, value: 'MIT' },
    { tag: T.PACKAGER, type: RPMTYPE.STRING, value: 'Gutter contributors' },
    { tag: T.GROUP, type: RPMTYPE.I18NSTRING, value: 'Applications/Office' },
    { tag: T.URL, type: RPMTYPE.STRING, value: HOMEPAGE },
    { tag: T.OS, type: RPMTYPE.STRING, value: 'linux' },
    { tag: T.ARCH, type: RPMTYPE.STRING, value: 'noarch' },
    { tag: T.POSTIN, type: RPMTYPE.STRING, value: script },
    { tag: T.POSTUN, type: RPMTYPE.STRING, value: script },
    { tag: T.FILESIZES, type: RPMTYPE.INT32, value: sizes },
    { tag: T.FILEMODES, type: RPMTYPE.INT16, value: modes },
    { tag: T.FILERDEVS, type: RPMTYPE.INT16, value: entries.map(() => 0) },
    { tag: T.FILEMTIMES, type: RPMTYPE.INT32, value: entries.map(() => EPOCH) },
    { tag: T.FILEDIGESTALGO, type: RPMTYPE.INT32, value: 8 },
    { tag: T.FILEDIGESTS, type: RPMTYPE.STRING_ARRAY, value: digests },
    { tag: T.FILELINKTOS, type: RPMTYPE.STRING_ARRAY, value: links },
    { tag: T.FILEFLAGS, type: RPMTYPE.INT32, value: entries.map(() => 0) },
    { tag: T.FILEUSERNAME, type: RPMTYPE.STRING_ARRAY, value: entries.map(() => 'root') },
    { tag: T.FILEGROUPNAME, type: RPMTYPE.STRING_ARRAY, value: entries.map(() => 'root') },
    { tag: T.FILEDEVICES, type: RPMTYPE.INT32, value: entries.map(() => 1) },
    { tag: T.FILEINODES, type: RPMTYPE.INT32, value: entries.map((e) => e.ino) },
    { tag: T.DIRINDEXES, type: RPMTYPE.INT32, value: dirindexes },
    { tag: T.BASENAMES, type: RPMTYPE.STRING_ARRAY, value: basenames },
    { tag: T.DIRNAMES, type: RPMTYPE.STRING_ARRAY, value: dirNames },
    { tag: T.PAYLOADFORMAT, type: RPMTYPE.STRING, value: 'cpio' },
    { tag: T.PAYLOADCOMPRESSOR, type: RPMTYPE.STRING, value: 'gzip' },
    { tag: T.PAYLOADFLAGS, type: RPMTYPE.STRING, value: '9' },
    { tag: T.RPMVERSION, type: RPMTYPE.STRING, value: '4.14.0' },
    { tag: T.PLATFORM, type: RPMTYPE.STRING, value: 'noarch-linux' },
    { tag: T.REQUIRENAME, type: RPMTYPE.STRING_ARRAY, value: ['nodejs', 'bash'] },
    { tag: T.REQUIREVERSION, type: RPMTYPE.STRING_ARRAY, value: ['20', ''] },
    { tag: T.REQUIREFLAGS, type: RPMTYPE.INT32, value: [12, 0] },
    { tag: T.PROVIDENAME, type: RPMTYPE.STRING_ARRAY, value: ['gutter'] },
    { tag: T.PROVIDEVERSION, type: RPMTYPE.STRING_ARRAY, value: [VERSION] },
    { tag: T.PROVIDEFLAGS, type: RPMTYPE.INT32, value: [8] },
  ];
  const mainHeader = rpmHeader(headerEntries);
  const immutable = Buffer.concat([mainHeader, payload]);
  // RPM v4 signatures: MD5 covers header + compressed payload; the SHA1 and
  // SHA256 header digests cover the main header only.
  const md5 = crypto.createHash('md5').update(immutable).digest();
  const sha1 = crypto.createHash('sha1').update(mainHeader).digest('hex');
  const sha256 = crypto.createHash('sha256').update(mainHeader).digest('hex');
  const sigHeader = rpmHeader([
    { tag: SIG.SIZE, type: RPMTYPE.INT32, value: immutable.length },
    { tag: SIG.PAYLOADSIZE, type: RPMTYPE.INT32, value: cpio.length },
    { tag: SIG.MD5, type: RPMTYPE.BIN, value: md5 },
    { tag: SIG.SHA1, type: RPMTYPE.STRING, value: sha1 },
    { tag: SIG.SHA256, type: RPMTYPE.STRING, value: sha256 },
  ]);
  const lead = Buffer.alloc(96);
  lead.writeUInt32BE(0xedabeedb, 0);
  lead[4] = 3; lead[5] = 0;
  lead.writeUInt16BE(0, 6);
  lead.writeUInt16BE(1, 8);
  Buffer.from(`gutter-${VERSION}-1`).copy(lead, 10, 0, 65);
  lead.writeUInt16BE(1, 76);
  lead.writeUInt16BE(5, 78);
  // The signature header is padded to an 8-byte boundary before the main
  // header; the main header starts immediately before the payload.
  const sigPad = Buffer.alloc((8 - ((lead.length + sigHeader.length) % 8)) % 8);
  const out = path.join(OUT, `gutter-${VERSION}-1.noarch.rpm`);
  fs.writeFileSync(out, Buffer.concat([lead, sigHeader, sigPad, mainHeader, payload]));
  return out;
}

// ---------------------------------------------------------------------------
// Arch package (tar.zst with .PKGINFO, .BUILDINFO, .MTREE and usr/)
function buildArch(stage, root) {
  const archStage = path.join(stage, 'arch');
  fs.rmSync(archStage, { recursive: true, force: true });
  fs.mkdirSync(archStage, { recursive: true });
  fs.cpSync(root, archStage, { recursive: true, verbatimSymlinks: true });
  const all = walk(archStage);
  const installedSize = all.filter((e) => e.kind === 'file').reduce((n, e) => n + fs.statSync(e.abs).size, 0);
  const pkginfo = [
    '# Generated by gutter build-linux-packages',
    'pkgname = gutter',
    'pkgbase = gutter',
    'xdata = pkgtype=pkg',
    `pkgver = ${VERSION}-1`,
    `pkgdesc = ${SUMMARY}`,
    `url = ${HOMEPAGE}`,
    `builddate = ${EPOCH}`,
    'packager = Gutter contributors',
    `size = ${installedSize}`,
    'arch = any',
    'license = MIT',
    'depend = nodejs>=20',
    'optdepend = chromium: app-mode browser for the desktop launcher',
    'provides = gutter',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(archStage, '.PKGINFO'), pkginfo);
  const pkgbuildHash = '0'.repeat(64);
  const buildinfo = [
    'format = 2',
    'pkgname = gutter',
    'pkgbase = gutter',
    `pkgver = ${VERSION}-1`,
    'pkgarch = any',
    `pkgbuild_sha256sum = ${pkgbuildHash}`,
    'packager = Gutter contributors',
    `builddate = ${EPOCH}`,
    'builddir = /build',
    'buildtool = build-linux-packages',
    'buildtoolver = 0.1.0',
    'options = strip',
    'options = docs',
    'options = !libtool',
    'options = emptydirs',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(archStage, '.BUILDINFO'), buildinfo);
  // .MTREE: gzip-compressed mtree listing of every packaged path except .MTREE.
  fs.utimesSync(path.join(archStage, '.PKGINFO'), EPOCH, EPOCH);
  fs.utimesSync(path.join(archStage, '.BUILDINFO'), EPOCH, EPOCH);
  for (const e of all) {
    if (e.kind !== 'link') fs.utimesSync(e.abs, EPOCH, EPOCH);
  }
  const mtreeLines = ['#mtree', '/set type=file uid=0 gid=0 mode=644'];
  const mtreeEntries = [
    { rel: '.BUILDINFO', kind: 'file', mode: 0o644, abs: path.join(archStage, '.BUILDINFO') },
    { rel: '.PKGINFO', kind: 'file', mode: 0o644, abs: path.join(archStage, '.PKGINFO') },
    ...all,
  ].sort((a, b) => a.rel.localeCompare(b.rel));
  for (const e of mtreeEntries) {
    const p = './' + e.rel;
    if (e.kind === 'dir') {
      mtreeLines.push(`${p} time=${EPOCH}.0 mode=755 type=dir`);
    } else if (e.kind === 'link') {
      mtreeLines.push(`${p} time=${EPOCH}.0 mode=777 type=link link=${e.target}`);
    } else {
      const data = fs.readFileSync(e.abs);
      const mode = (e.mode || 0o644) === 0o755 ? '755' : '644';
      mtreeLines.push(`${p} time=${EPOCH}.0 size=${data.length} mode=${mode} sha256digest=${crypto.createHash('sha256').update(data).digest('hex')}`);
    }
  }
  fs.writeFileSync(path.join(archStage, '.MTREE'), zlib.gzipSync(Buffer.from(mtreeLines.join('\n') + '\n', 'utf8'), { level: 9 }));
  fs.utimesSync(path.join(archStage, '.MTREE'), EPOCH, EPOCH);
  const out = path.join(OUT, `gutter-${VERSION}-1-any.pkg.tar.zst`);
  run('tar', ['--zstd', '--owner=0', '--group=0', '--numeric-owner', '--mtime=@' + EPOCH, '-cf', out, '-C', archStage, '.PKGINFO', '.BUILDINFO', '.MTREE', 'usr']);
  return out;
}

fs.mkdirSync(OUT, { recursive: true });
const stage = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'gutter-linux-packages-'));
try {
  const root = stageTree(stage);
  const deb = buildDeb(stage, root);
  const rpm = buildRpm(stage, root);
  const arch = buildArch(stage, root);
  for (const f of [deb, rpm, arch]) console.log(`${path.basename(f)}  ${fs.statSync(f).size} bytes`);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
