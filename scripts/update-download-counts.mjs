#!/usr/bin/env node
// Refresh docs/downloads.json from GitHub's public Release asset download_count.
// This is the single source for the landing-page counters and the README badge
// (shields.io reads GitHub's count directly). It counts asset downloads only:
// browser PWA installs and auto-generated source archives are not counted by
// GitHub's API.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function deriveRepo() {
  if (process.env.GUTTER_REPOSITORY) return process.env.GUTTER_REPOSITORY;
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  try {
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: ROOT, encoding: 'utf8' }).trim();
    const m = remote.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/i);
    if (m) return m[1];
  } catch { /* no git remote */ }
  console.error('update-download-counts: set GITHUB_REPOSITORY or configure the git remote');
  process.exit(1);
}
const REPO = deriveRepo();
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const TAG = `v${VERSION}`;
const OUT = path.join(ROOT, 'docs/downloads.json');
const BADGE = path.join(ROOT, 'docs/downloads-badge.svg');
const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';

const labels = {
  'gutter-0.1.0-android.apk': { label: 'Android APK', platform: 'Android', kind: 'installer', order: 6 },
  'gutter-0.1.0-windows.zip': { label: 'Windows zip', platform: 'Windows', kind: 'installer', order: 5 },
  'gutter_0.1.0_all.deb': { label: 'Debian / Ubuntu .deb', platform: 'Linux', kind: 'installer', order: 1 },
  'gutter-0.1.0-1.noarch.rpm': { label: 'Fedora / RHEL / openSUSE .rpm', platform: 'Linux', kind: 'installer', order: 2 },
  'gutter-0.1.0-1-any.pkg.tar.zst': { label: 'Arch / Omarchy package', platform: 'Linux', kind: 'installer', order: 3 },
  'gutter-0.1.0-linux.tar.gz': { label: 'Linux universal tarball', platform: 'Linux', kind: 'installer', order: 4 },
  'gutter-0.1.0-static.zip': { label: 'Static PWA zip', platform: 'Web', kind: 'installer', order: 7 },
  'SHA256SUMS': { label: 'SHA-256 checksums', platform: 'Metadata', kind: 'metadata', order: 8 },
  'RELEASE-NOTES.md': { label: 'Release notes', platform: 'Metadata', kind: 'metadata', order: 9 },
};

const headers = {
  'User-Agent': 'gutter-download-counter',
  'Accept': 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
};
if (token) headers.Authorization = `Bearer ${token}`;
const res = await fetch(`https://api.github.com/repos/${REPO}/releases/tags/${TAG}`, { headers });
if (!res.ok) {
  console.error(`GitHub API ${res.status}: ${(await res.text()).slice(0, 200)}`);
  process.exit(1);
}
const release = await res.json();
const orderOf = (name) => labels[name]?.order ?? 100;
const assets = (release.assets || [])
  .map((a) => {
    const meta = labels[a.name] || { label: a.name, platform: 'Other', kind: 'other', order: 100 };
    return {
      name: a.name,
      label: meta.label,
      platform: meta.platform,
      kind: meta.kind,
      downloads: a.download_count || 0,
      size: a.size,
    };
  })
  .sort((a, b) => orderOf(a.name) - orderOf(b.name) || a.name.localeCompare(b.name));

const totalAll = assets.reduce((n, a) => n + a.downloads, 0);
const totalInstallers = assets.filter((a) => a.kind === 'installer').reduce((n, a) => n + a.downloads, 0);
let previous = null;
try { previous = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch { /* new file */ }
const unchanged = previous
  && previous.tag === TAG
  && previous.total_all_assets === totalAll
  && previous.total_installers === totalInstallers
  && JSON.stringify(previous.assets) === JSON.stringify(assets);
if (unchanged) {
  console.log(`downloads.json unchanged (${totalAll} total asset downloads)`);
} else {
  const payload = {
    schema: 1,
    tag: TAG,
    generated_at: new Date().toISOString(),
    source: 'GitHub Release asset download_count',
    note: 'Counts downloads of published release assets. Installing the PWA from a browser and downloading GitHub auto-generated source archives are not counted by GitHub.',
    total_all_assets: totalAll,
    total_installers: totalInstallers,
    assets,
  };
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
  console.log(`downloads.json updated (${totalAll} total asset downloads)`);
}
// Static README badge (relative path, no external image host or analytics).
const countText = totalAll.toLocaleString('en-US');
const labelW = 72, valueW = Math.max(32, 14 + countText.length * 8);
const W = labelW + valueW;
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="20" role="img" aria-label="downloads: ${countText}"><title>downloads: ${countText}</title><clipPath id="r"><rect width="${W}" height="20" rx="3"/></clipPath><g clip-path="url(#r)"><rect width="${labelW}" height="20" fill="#555"/><rect x="${labelW}" width="${valueW}" height="20" fill="#c9a227"/></g><g text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11"><text x="${labelW / 2}" y="14" fill="#fff">downloads</text><text x="${labelW + valueW / 2}" y="14" font-weight="700" fill="#2f2a24">${countText}</text></g></svg>\n`;
let oldBadge = '';
try { oldBadge = fs.readFileSync(BADGE, 'utf8'); } catch { /* new file */ }
if (oldBadge.trim() !== svg.trim()) {
  fs.writeFileSync(BADGE, svg);
  console.log('downloads-badge.svg updated');
}
