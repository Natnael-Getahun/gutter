// Gutter tests app helpers: loopback static server, build copy, boot, shipped
// controls (import / open / marks / dialogs / themes), frames and audits.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { launchProfile } from './cdp.mjs';
import { pngInfo, sha256File, sleep, treeHash, contrast, rgbTuple } from './util.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const TESTS_DIR = path.resolve(HERE, '..');
export const VENDOR_DIR = path.join(TESTS_DIR, 'vendor');
export const CORPUS_DIR = path.join(VENDOR_DIR, 'corpus');
export const LOOK_DIR = path.join(VENDOR_DIR, 'look');
export const AXE_PATH = path.join(VENDOR_DIR, 'axe-core-4.14.1', 'axe.min.js');
export const SYNTHETIC_FIXTURES = path.join(TESTS_DIR, 'acceptance', 'fixtures');
export const WORK_BASE = path.join(os.tmpdir(), 'gutter-tests');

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
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff2': 'font/woff2',
};

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

/** Loopback static server for the built dist copy plus a virtual vendor mount. */
export function startAppServer(rootDir, { vendorDir = VENDOR_DIR, port = 0 } = {}) {
  const root = path.resolve(rootDir);
  const delays = new Map();
  const server = http.createServer(async (req, res) => {
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400); res.end('bad url'); return; }
    for (const [prefix, ms] of delays) {
      if (pathname === prefix || pathname.startsWith(prefix)) { await sleep(ms); break; }
    }
    if (pathname === '/__test_blank.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end('<!doctype html><html><head><meta charset="utf-8"><title>Test blank</title></head><body>blank</body></html>');
      return;
    }
    let base = root;
    if (pathname.startsWith('/__test_vendor/')) {
      if (!vendorDir) { res.writeHead(404); res.end('not found'); return; }
      base = path.resolve(vendorDir);
      pathname = pathname.slice('/__test_vendor'.length);
    }
    if (pathname.endsWith('/')) pathname += 'index.html';
    const target = path.resolve(base, '.' + pathname);
    if (!target.startsWith(base + path.sep)) { res.writeHead(403); res.end('forbidden'); return; }
    fs.readFile(target, (err, data) => {
      if (err) { res.writeHead(404); res.end('not found'); return; }
      res.writeHead(200, {
        'content-type': MIME[path.extname(target)] || 'application/octet-stream',
        'cache-control': 'no-cache',
        'service-worker-allowed': '/',
      });
      res.end(data);
    });
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port || 0, '127.0.0.1', () => {
      const origin = `http://127.0.0.1:${server.address().port}`;
      resolve({
        server,
        origin,
        port: server.address().port,
        setDelay: (prefix, ms) => { if (ms > 0) delays.set(prefix, ms); else delays.delete(prefix); },
        stop: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

/** Copy the product inputs to a temp dir and run the repo's own build there. */
export function buildProductCopy(productRoot, workDir) {
  const root = path.resolve(productRoot);
  const buildSrc = path.join(workDir, 'build-src');
  fs.rmSync(buildSrc, { recursive: true, force: true });
  fs.mkdirSync(buildSrc, { recursive: true });
  for (const entry of ['app', 'packages', 'public', 'index.html', 'package.json', 'package-lock.json']) {
    const src = path.join(root, entry);
    if (!fs.existsSync(src)) continue;
    fs.cpSync(src, path.join(buildSrc, entry), { recursive: true });
  }
  const r = spawnSync(process.execPath, ['app/shell/build.mjs'], {
    cwd: buildSrc, encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024,
  });
  const distDir = path.join(buildSrc, 'dist');
  const built = treeHash(buildSrc, 'dist');
  return {
    exit: typeof r.status === 'number' ? r.status : -1,
    stdout: String(r.stdout || '').trim(),
    stderr: String(r.stderr || '').slice(0, 2000),
    error: r.error ? String(r.error.message || r.error) : null,
    distDir,
    dist: built,
  };
}

/** Dist directory of the clean temp copy build; a failed/missing build is a real failure, never a fallback to shipped dist. */
export function builtDistFor(ctx) {
  if (!ctx.build || ctx.build.exit !== 0 || !ctx.build.distDir) {
    const why = ctx.build
      ? `exit ${ctx.build.exit}${ctx.build.error ? `: ${String(ctx.build.error).slice(0, 160)}` : ''}${ctx.build.stderr ? `: ${String(ctx.build.stderr).slice(0, 160)}` : ''}`
      : 'not attempted';
    throw new Error(`product copy build failed (${why})`);
  }
  return ctx.build.distDir;
}

export function chromeVersion(chromePath) {
  try {
    const r = spawnSync(chromePath, ['--version'], { encoding: 'utf8', timeout: 15000 });
    return String(r.stdout || r.stderr || '').trim().split('\n')[0] || 'unknown';
  } catch { return 'unknown'; }
}

export async function dismissWelcome(page) {
  const visible = await page.evaluate(() => {
    const w = document.getElementById('welcome');
    if (!w) return false;
    const r = w.getBoundingClientRect();
    return !w.hidden && r.width > 10 && r.height > 10;
  }).catch(() => false);
  if (visible) {
    try { await page.click('#welcome-skip', { timeout: 3000 }); } catch {
      await page.evaluate(() => { const b = document.getElementById('welcome-skip'); if (b) b.click(); });
    }
    await sleep(250);
  }
  return visible;
}

export async function bootApp(page, origin, { welcome = true } = {}) {
  await page.goto(origin + '/', { timeout: 45000 });
  await page.waitFor(() => {
    const shelf = document.getElementById('shelf');
    const content = document.getElementById('shelf-content');
    const empty = document.getElementById('empty-shelf');
    return Boolean(shelf && ((content && !content.hidden) || (empty && !empty.hidden)));
  }, { timeout: 25000 });
  const hadWelcome = welcome ? await dismissWelcome(page) : false;
  await page.evaluate(() => (document.fonts && document.fonts.ready ? document.fonts.ready : null)).catch(() => {});
  await sleep(250);
  return { hadWelcome, shelf: await shelfState(page) };
}

export async function shelfState(page) {
  return page.evaluate(() => {
    const json = document.querySelector('[data-library-json]');
    let parsed = null;
    try { parsed = JSON.parse(json ? json.textContent : '{}'); } catch { /* empty */ }
    let apiBooks = [];
    try {
      const api = window.__gutterLibrary;
      if (api && Array.isArray(api.books)) apiBooks = api.books;
      else if (api && typeof api.toJSON === 'function') apiBooks = (api.toJSON() || {}).books || [];
    } catch { /* public API optional */ }
    const empty = document.getElementById('empty-shelf');
    const rows = [...document.querySelectorAll('#shelf-list .shelf-item')];
    const books = apiBooks.length ? apiBooks : ((parsed && parsed.books) || []);
    return {
      rows: rows.length,
      emptyVisible: Boolean(empty && !empty.hidden && empty.getBoundingClientRect().height > 2),
      emptyText: (empty ? empty.innerText : '').replace(/\s+/g, ' ').trim(),
      status: (document.getElementById('status') || {}).textContent || '',
      durableStatus: (document.getElementById('durable-status') || {}).textContent || '',
      verifyResult: (document.getElementById('verify-result') || {}).textContent || '',
      syncLine: (document.querySelector('[data-shelf-sync-status]') || {}).textContent || '',
      titles: rows.map((li) => (li.querySelector('.book-title') || {}).textContent || '').filter(Boolean),
      bookAria: rows.map((li) => { const b = li.querySelector('button.book'); return b ? b.getAttribute('aria-label') || '' : ''; }),
      books,
      readerHidden: (document.getElementById('reader') || {}).hidden !== false,
      shelfHidden: (document.getElementById('shelf') || {}).hidden === true,
      notebookHidden: (document.getElementById('notebook') || {}).hidden !== false,
      loadingPresent: Boolean(document.getElementById('shelf-loading')),
      loadingText: (document.getElementById('shelf-loading') || {}).innerText || '',
      errorPresent: Boolean(document.getElementById('shelf-error')),
      errorRole: (document.getElementById('shelf-error') || {}).getAttribute ? document.getElementById('shelf-error').getAttribute('role') : '',
      migrationPresent: Boolean(document.getElementById('migration-notice')),
      migrationNoticeText: (document.getElementById('migration-notice') || {}).textContent || '',
    };
  });
}

export async function waitShelfRows(page, n, timeout = 30000) {
  await page.waitFor((count) => document.querySelectorAll('#shelf-list .shelf-item').length === count, { timeout, args: [n] });
  await sleep(350);
}

export async function importBook(page, file, { settle = 500, timeout = 35000 } = {}) {
  const before = await page.evaluate(() => ({
    rows: document.querySelectorAll('#shelf-list .shelf-item').length,
    status: (document.getElementById('status') || {}).textContent || '',
  }));
  await page.setFiles('#import-input', file);
  await page.waitFor((b) => {
    const rows = document.querySelectorAll('#shelf-list .shelf-item').length;
    const status = (document.getElementById('status') || {}).textContent || '';
    return rows !== b.rows || (status.trim() !== '' && status !== b.status);
  }, { timeout, args: [before] });
  await sleep(settle);
  const after = await shelfState(page);
  return { before, after, added: after.rows > before.rows, status: after.status };
}

export async function openFirstBook(page, { tocIndex = 0, matchTitle = null } = {}) {
  await page.waitFor(() => document.querySelectorAll('#shelf-list .shelf-item').length > 0, { timeout: 15000 });
  if (matchTitle) {
    await page.evaluate((needle) => {
      const rows = [...document.querySelectorAll('#shelf-list .shelf-item')];
      const li = rows.find((r) => (r.innerText || '').includes(needle) || (r.querySelector('button.book')?.getAttribute('aria-label') || '').includes(needle)) || rows[0];
      const b = li.querySelector('button.book') || li.querySelector('button');
      if (b) b.click();
    }, matchTitle);
  } else {
    await page.evaluate(() => {
      const b = document.querySelector('#shelf-list .shelf-item button.book') || document.querySelector('#shelf-list .shelf-item button');
      if (b) b.click();
    });
  }
  await page.waitFor(() => {
    const r = document.getElementById('reader');
    if (!r || r.hidden) return false;
    const cv = document.querySelector('.g-contents-view');
    const pv = document.querySelector('.g-page-view');
    return Boolean((cv && !cv.hidden) || (pv && !pv.hidden));
  }, { timeout: 20000 });
  await sleep(300);
  const tocCount = await page.evaluate(() => document.querySelectorAll('.g-toc button').length);
  if (tocCount > tocIndex) {
    await page.evaluate((idx) => {
      const b = document.querySelectorAll('.g-toc button')[idx];
      if (b) b.click();
    }, tocIndex);
  }
  await sleep(600);
  return readerState(page);
}

export async function backToShelf(page) {
  const readerVisible = await page.evaluate(() => !document.getElementById('reader')?.hidden).catch(() => false);
  if (readerVisible) {
    await page.evaluate(() => {
      const b = document.querySelector('.g-back') || document.getElementById('back-button');
      if (b) b.click();
    });
    await page.waitFor(() => {
      const r = document.getElementById('reader');
      const s = document.getElementById('shelf');
      const nb = document.getElementById('notebook');
      return Boolean(r && r.hidden && ((s && !s.hidden) || (nb && !nb.hidden)));
    }, { timeout: 10000 });
    await sleep(250);
  }
  const nbVisible = await page.evaluate(() => !document.getElementById('notebook')?.hidden).catch(() => false);
  if (nbVisible) {
    await page.evaluate(() => { const b = document.getElementById('notebook-close'); if (b) b.click(); });
    await sleep(250);
  }
}

export async function readerState(page) {
  return page.evaluate(() => {
    const text = document.querySelector('[data-page-text]');
    const strip = document.querySelector('[data-page-strip]');
    const clip = document.querySelector('[data-page-clip]');
    const reader = document.getElementById('reader');
    const bodyText = (reader ? reader.innerText : document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 600);
    if (!text || !strip || !clip) {
      return {
        pageVisible: Boolean(document.querySelector('.g-page-view') && !document.querySelector('.g-page-view').hidden),
        contentsVisible: Boolean(document.querySelector('.g-contents-view') && !document.querySelector('.g-contents-view').hidden),
        readerHidden: reader ? reader.hidden : true,
        textLen: 0, bodyText,
        title: (document.getElementById('reader-title') || {}).textContent || '',
      };
    }
    const tr = text.getBoundingClientRect();
    const m = new DOMMatrixReadOnly(getComputedStyle(strip).transform);
    const anchor = window.__gutterAnchor;
    let pos = null;
    try { pos = anchor && anchor.position ? anchor.position() : null; } catch { /* public API absent */ }
    return {
      pageVisible: Boolean(document.querySelector('.g-page-view') && !document.querySelector('.g-page-view').hidden),
      contentsVisible: Boolean(document.querySelector('.g-contents-view') && !document.querySelector('.g-contents-view').hidden),
      readerHidden: reader ? reader.hidden : true,
      textWidth: tr.width,
      fontSize: getComputedStyle(text).fontSize,
      lineHeight: getComputedStyle(text).lineHeight,
      pages: tr.width ? Math.round(text.scrollWidth / tr.width) : 0,
      page: tr.width ? Math.round(-m.m41 / tr.width) : 0,
      textLen: text.textContent.replace(/\u00ad/g, '').length,
      chars: text.textContent.replace(/\u00ad/g, '').length,
      imgs: reader ? reader.querySelectorAll('img').length : 0,
      math: reader ? reader.querySelectorAll('math').length : 0,
      svg: reader ? reader.querySelectorAll('svg').length : 0,
      tables: reader ? reader.querySelectorAll('table').length : 0,
      blocks: reader ? reader.querySelectorAll('figure,pre,blockquote').length : 0,
      fontLoaded: document.fonts ? document.fonts.check('400 19px "Literata"') : null,
      theme: document.documentElement.dataset.theme || '',
      locator: pos && pos.locator ? {
        spine_index: pos.locator.spine_index, chapter_hash: pos.locator.chapter_hash,
        char_start: pos.locator.char_start, char_end: pos.locator.char_end,
        quote: pos.locator.quote,
      } : null,
      bodyText,
    };
  });
}

export async function openAa(page) {
  const openNow = await page.evaluate(() => Boolean(document.querySelector('.g-panel') && !document.querySelector('.g-panel').hidden));
  if (!openNow) {
    await page.evaluate(() => {
      const b = document.querySelector('.g-appearance');
      if (b) b.click();
    });
    await page.waitFor(() => {
      const p = document.querySelector('.g-panel');
      return Boolean(p && !p.hidden && p.getBoundingClientRect().width > 4);
    }, { timeout: 8000 });
    await sleep(150);
  }
}

export async function closeAa(page) {
  const open = await page.evaluate(() => Boolean(document.querySelector('.g-panel') && !document.querySelector('.g-panel').hidden));
  if (open) {
    await page.press('Escape');
    await page.waitFor(() => !document.querySelector('.g-panel') || document.querySelector('.g-panel').hidden, { timeout: 5000 }).catch(() => {});
    await sleep(150);
  }
}

export async function switchTheme(page, theme) {
  await openAa(page);
  await page.evaluate((t) => {
    const b = document.querySelector(`[data-theme-choice="${t}"]`) || [...document.querySelectorAll('.g-theme')].find((x) => (x.textContent || '').toLowerCase().includes(t));
    if (b) b.click();
  }, theme);
  await page.waitFor((t) => document.documentElement.dataset.theme === t, { timeout: 6000, args: [theme] });
  await sleep(120);
  await closeAa(page);
  await sleep(150);
}

export async function goToContents(page) {
  const cv = await page.evaluate(() => Boolean(document.querySelector('.g-contents-view') && !document.querySelector('.g-contents-view').hidden));
  if (cv) return;
  await openAa(page);
  await page.evaluate(() => {
    for (const b of document.querySelectorAll('.g-panel button')) {
      if ((b.textContent || '').trim() === 'Contents') { b.click(); return; }
    }
  });
  await page.waitFor(() => Boolean(document.querySelector('.g-contents-view') && !document.querySelector('.g-contents-view').hidden), { timeout: 8000 });
  await sleep(200);
}

export const FIND_PHRASE = (phrase) => {
  const root = document.querySelector('[data-page-text]');
  if (!root) return { found: false };
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let full = '';
  let n;
  while ((n = walker.nextNode())) { nodes.push({ node: n, start: full.length }); full += n.nodeValue; }
  const clean = [];
  const map = [];
  for (let i = 0; i < full.length; i++) {
    if (full[i] === '\u00ad') continue;
    clean.push(full[i]);
    map.push(i);
  }
  const hay = clean.join('');
  const at = hay.indexOf(phrase);
  if (at < 0) return { found: false };
  const rawStart = map[at];
  const rawEnd = map[at + phrase.length - 1] + 1;
  const locate = (idx) => {
    for (let i = nodes.length - 1; i >= 0; i--) if (idx >= nodes[i].start) return { node: nodes[i].node, offset: idx - nodes[i].start };
    return { node: nodes[0].node, offset: 0 };
  };
  const a = locate(rawStart);
  const b = locate(rawEnd);
  const range = document.createRange();
  range.setStart(a.node, a.offset);
  range.setEnd(b.node, b.offset);
  const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
  if (!rects.length) return { found: true, visible: false };
  const first = rects[0];
  const last = rects[rects.length - 1];
  const textRect = root.getBoundingClientRect();
  const clipRect = document.querySelector('[data-page-clip]').getBoundingClientRect();
  return {
    found: true,
    visible: first.left >= clipRect.left - 1 && first.right <= clipRect.right + 1 && first.top >= clipRect.top - 1 && first.bottom <= clipRect.bottom + 1,
    quote: range.toString().replace(/\u00ad/g, ''),
    column: Math.floor((first.left - textRect.left) / textRect.width + 1e-4),
    from: { x: first.left + 1.5, y: first.top + first.height / 2 },
    to: { x: last.right - 1.5, y: last.bottom - last.height / 2 },
  };
};

export async function selectPhrase(page, phrase) {
  let info = await page.evaluate(FIND_PHRASE, phrase);
  if (!info.found) throw new Error(`phrase not rendered in current chapter: ${phrase}`);
  let guard = 0;
  while (info.found && !info.visible && guard++ < 25) {
    const st = await readerState(page);
    const dir = st.page < info.column ? 'ArrowRight' : 'ArrowLeft';
    await page.press(dir);
    await sleep(200);
    info = await page.evaluate(FIND_PHRASE, phrase);
  }
  if (!info.visible) throw new Error(`phrase not inside the page clip: ${phrase}`);
  await page.drag(info.from, info.to, { steps: 12 });
  await sleep(300);
  const selected = await page.evaluate(() => window.getSelection().toString().replace(/\u00ad/g, ''));
  return { info, selected };
}

export async function addMark(page, phrase, noteText = null) {
  const sel = await selectPhrase(page, phrase);
  if (sel.selected !== phrase) throw new Error(`drag selected ${JSON.stringify(sel.selected)} instead of ${JSON.stringify(phrase)}`);
  const before = await marksNow(page);
  await page.waitFor(() => {
    const b = document.querySelector('[data-anchor-colour="yellow"]');
    return Boolean(b && b.getBoundingClientRect().width > 4);
  }, { timeout: 8000 });
  await page.click('[data-anchor-colour="yellow"]');
  await sleep(450);
  const marks = await marksNow(page);
  const fresh = marks.find((m) => !before.some((b) => b.id === m.id) && m.id);
  if (!fresh) throw new Error('no new mark found after choosing highlight colour');
  let noteSaved = false;
  if (noteText) {
    const pos = await page.evaluate((id) => {
      const el = document.querySelector(`[data-anchor-layer] [data-anchor-id="${id}"]`);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
    }, fresh.id);
    if (!pos) throw new Error('painted mark overlay not found to open mark controls');
    await page.clickAt(pos.x, pos.y);
    await page.waitFor(() => {
      const bar = document.querySelector('[data-anchor-mark-bar]');
      return Boolean(bar && !bar.hidden && bar.getBoundingClientRect().width > 4);
    }, { timeout: 8000 });
    await page.evaluate(() => { const b = document.querySelector('[data-anchor-bar-note]'); if (b) b.click(); });
    await page.waitFor(() => {
      const e = document.querySelector('[data-note-editor]');
      return Boolean(e && e.getBoundingClientRect().width > 4 && !e.closest('[hidden]'));
    }, { timeout: 10000 });
    await page.evaluate((t) => {
      const e = document.querySelector('[data-note-editor]');
      e.focus();
      e.value = t;
      e.dispatchEvent(new Event('input', { bubbles: true }));
    }, noteText);
    await page.evaluate(() => { const b = document.querySelector('[data-note-save]'); if (b) b.click(); });
    await page.waitFor((id) => {
      const api = window.__gutterNotes;
      return Boolean(api && api.list && api.list().some((n) => n.annotationId === id && (n.text || '').trim()));
    }, { timeout: 12000, args: [fresh.id] });
    noteSaved = true;
  }
  await sleep(350);
  const marksAfter = await marksNow(page);
  return { mark: marksAfter.find((m) => m.id === fresh.id) || fresh, marks: marksAfter, selection: sel, noteSaved };
}

export async function marksNow(page) {
  return page.evaluate(() => {
    const api = window.__gutterAnchor;
    return api && api.overlays ? api.overlays().map((o) => ({ id: o.id, status: o.status, start: o.start, end: o.end, painted: o.painted })) : [];
  });
}

export async function notesNow(page) {
  return page.evaluate(() => {
    const api = window.__gutterNotes;
    return api && api.list ? api.list().map((n) => ({ id: n.id, annotationId: n.annotationId, text: n.text })) : [];
  });
}

export async function readLayout(page, { minTarget = 24, label = '' } = {}) {
  const data = await page.evaluate((options) => {
    const iw = window.innerWidth;
    const ih = window.innerHeight;
    const isPhone = iw <= 480;
    function skipped(el) {
      if (!el || el.nodeType !== 1) return true;
      if (el.closest('[hidden]')) return true;
      if (el.closest('[inert]')) return true;
      if (el.closest('details:not([open])')) return true;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return true;
      if (el.classList.contains('visually-hidden') || el.classList.contains('skip')) return true;
      if (el.closest('.g-strip')) return true;
      return false;
    }
    function clippedByAncestor(el, r) {
      let a = el.parentElement;
      while (a && a !== document.body) {
        const cs = getComputedStyle(a);
        const ox = cs.overflowX;
        if (ox === 'hidden' || ox === 'clip') {
          const ar = a.getBoundingClientRect();
          if (r.right > ar.right + 1.5 || r.left < ar.left - 1.5) return true;
        }
        if (ox === 'auto' || ox === 'scroll') return true;
        a = a.parentElement;
      }
      return false;
    }
    const overflow = [];
    for (const el of document.querySelectorAll('body *')) {
      if (skipped(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      if (r.bottom < -1 || r.top > ih + 1) continue;
      if ((r.right > iw + 1.5 || r.left < -1.5) && !clippedByAncestor(el, r)) {
        overflow.push({ tag: el.tagName.toLowerCase(), id: el.id || '', cls: typeof el.className === 'string' ? el.className.slice(0, 50) : '', left: Math.round(r.left), right: Math.round(r.right) });
      }
    }
    const controlSel = 'button, a[href], input:not([type="hidden"]), select, textarea, summary, label.import-control, [role="button"]';
    const minT = options.minTarget || (isPhone ? 44 : 24);
    const small = [];
    for (const el of document.querySelectorAll(controlSel)) {
      if (skipped(el)) continue;
      let r = el.getBoundingClientRect();
      if (el.tagName === 'INPUT' && el.closest('label')) {
        const lr = el.closest('label').getBoundingClientRect();
        if (lr.width > r.width || lr.height > r.height) {
          r = { left: lr.left, top: lr.top, width: lr.width, height: lr.height, right: lr.right, bottom: lr.bottom };
        }
      }
      if (r.width < 1 || r.height < 1) continue;
      if (r.bottom < 0 || r.top > ih) continue;
      const cs = getComputedStyle(el);
      if (cs.pointerEvents === 'none') continue;
      const text = (el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 40);
      const isMarker = /Open note/.test(el.className || '') || (el.matches('[data-note-marker]') && r.width <= 24 && r.height <= 24);
      if (isMarker) continue;
      if (r.width < minT - 0.5 || r.height < minT - 0.5) {
        small.push({ tag: el.tagName.toLowerCase(), id: el.id || '', cls: typeof el.className === 'string' ? el.className.slice(0, 40) : '', w: Math.round(r.width), h: Math.round(r.height), text });
      }
    }
    const body = getComputedStyle(document.body);
    const root = getComputedStyle(document.documentElement);
    let readerText = null;
    const rt = document.querySelector('[data-page-text]');
    if (rt) {
      const cs = getComputedStyle(rt);
      readerText = { color: cs.color, fontSize: cs.fontSize, fontFamily: cs.fontFamily };
    }
    return {
      viewport: [iw, ih],
      innerWidth: iw,
      innerHeight: ih,
      docScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      horizontalOverflow: document.documentElement.scrollWidth > iw + 1 || document.body.scrollWidth > iw + 1,
      overflowCount: overflow.length,
      overflow: overflow.slice(0, 12),
      smallTargetCount: small.length,
      smallTargets: small.slice(0, 18),
      theme: document.documentElement.dataset.theme || '',
      bodyBg: body.backgroundColor,
      bodyColor: body.color,
      rootBg: root.getPropertyValue('--paper').trim(),
      readerText,
      bodyText: (document.body.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 600),
    };
  }, { minTarget });
  return { label, ...data };
}

export async function themeContrast(page) {
  const facts = await page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    const body = getComputedStyle(document.body);
    const rt = document.querySelector('[data-page-text]');
    const cs = rt ? getComputedStyle(rt) : null;
    const opaqueish = (c) => {
      const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/.exec(String(c || ''));
      if (!m) return null;
      const a = m[4] == null ? 1 : Number(m[4]);
      return a > 0.05 ? c : null;
    };
    let readerBg = null;
    let node = rt;
    while (node && node !== document.documentElement) {
      const bg = getComputedStyle(node).backgroundColor;
      if (opaqueish(bg)) { readerBg = bg; break; }
      node = node.parentElement;
    }
    if (!readerBg) readerBg = opaqueish(body.backgroundColor) || root.getPropertyValue('--paper').trim() || body.backgroundColor;
    return {
      theme: document.documentElement.dataset.theme || '',
      bodyBg: body.backgroundColor,
      bodyColor: body.color,
      paper: root.getPropertyValue('--paper').trim(),
      ink: root.getPropertyValue('--ink').trim(),
      readerColor: cs ? cs.color : null,
      readerBg,
    };
  });
  const bodyRatio = contrast(facts.bodyColor, facts.bodyBg);
  const readerRatio = facts.readerColor ? contrast(facts.readerColor, facts.readerBg) : bodyRatio;
  return { ...facts, bodyContrast: bodyRatio, readerContrast: readerRatio };
}

export function frameEntryFromShot(ctx, shot, { view, state, theme }) {
  const rel = path.relative(ctx.outDir, shot.path).split(path.sep).join('/');
  const frame = {
    path: rel,
    view,
    state,
    width: shot.width,
    height: shot.height,
    theme: theme || null,
    bytes: shot.bytes,
    sha256: shot.sha256,
  };
  ctx.frameManifest.push(frame);
  return frame;
}

// Capture contract: fonts settle, CSS animations/transitions/scroll-behavior
// are actually disabled through an injected capture style, prefers-reduced-motion
// is emulated through CDP, then screenshot() waits double-rAF before the 1:1 PNG.
export async function prepareCapture(page) {
  await page.evaluate(() => {
    if (!document.getElementById('__test_capture_motion_off')) {
      const st = document.createElement('style');
      st.id = '__test_capture_motion_off';
      st.textContent = '*,*::before,*::after{animation-duration:0s !important;animation-delay:0s !important;animation-iteration-count:1 !important;transition-duration:0s !important;transition-delay:0s !important;scroll-behavior:auto !important;} html{scroll-behavior:auto !important;}';
      (document.head || document.documentElement).appendChild(st);
    }
  }).catch(() => {});
  if (typeof page.setReducedMotion === 'function') await page.setReducedMotion(true).catch(() => {});
}

export async function captureFrame(ctx, page, { name, view, state, theme }) {
  await prepareCapture(page);
  const file = path.join(ctx.outDir, 'frames', `${name}.png`);
  const shot = await page.screenshot(file);
  const dim = pngInfo(file);
  if (dim.width !== shot.width || dim.height !== shot.height) throw new Error(`frame ${name} header mismatch`);
  const frame = frameEntryFromShot(ctx, shot, { view, state, theme });
  return frame;
}

export function launchAppPage({ profileDir, width, height, downloadDir = null, fresh = true }) {
  const chromePath = process.env.CHROME_PATH || '/opt/google/chrome/chrome';
  return launchProfile({ profileDir, width, height, chromePath, downloadDir, fresh });
}

// ------------------------------------------------------------ OPFS fixtures
// Read/write/inspect temp-profile store files for fixture setup and stored-state
// observation only. Journey actions themselves always go through shipped
// controls; these helpers never touch the product tree or tests/ tree.

export async function opfsReadText(page, relPath) {
  return page.evaluate(async (rel) => {
    try {
      const parts = String(rel).split('/').filter(Boolean);
      const name = parts.pop();
      let d = await navigator.storage.getDirectory();
      for (const part of parts) d = await d.getDirectoryHandle(part, { create: false });
      const fh = await d.getFileHandle(name, { create: false });
      const buf = await (await fh.getFile()).arrayBuffer();
      return new TextDecoder().decode(new Uint8Array(buf));
    } catch {
      return null;
    }
  }, relPath);
}

export async function opfsWriteText(page, relPath, text) {
  return page.evaluate(async (rel, value) => {
    try {
      const parts = String(rel).split('/').filter(Boolean);
      const name = parts.pop();
      let d = await navigator.storage.getDirectory();
      for (const part of parts) d = await d.getDirectoryHandle(part, { create: true });
      const fh = await d.getFileHandle(name, { create: true });
      const w = await fh.createWritable();
      await w.write(new TextEncoder().encode(String(value)));
      await w.close();
      return true;
    } catch {
      return false;
    }
  }, relPath, text);
}

export async function opfsRemovePath(page, relPath) {
  return page.evaluate(async (rel) => {
    try {
      const parts = String(rel).split('/').filter(Boolean);
      const name = parts.pop();
      let d = await navigator.storage.getDirectory();
      for (const part of parts) d = await d.getDirectoryHandle(part, { create: false });
      await d.removeEntry(name);
      return true;
    } catch {
      return false;
    }
  }, relPath);
}

export async function opfsDigest(page, relPath) {
  return page.evaluate(async (rel) => {
    try {
      const parts = String(rel).split('/').filter(Boolean);
      const name = parts.pop();
      let d = await navigator.storage.getDirectory();
      for (const part of parts) d = await d.getDirectoryHandle(part, { create: false });
      const fh = await d.getFileHandle(name, { create: false });
      const buf = await (await fh.getFile()).arrayBuffer();
      const bytes = new Uint8Array(buf);
      const hash = await crypto.subtle.digest('SHA-256', bytes);
      const hex = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
      return { exists: true, bytes: bytes.length, sha256: hex };
    } catch {
      return { exists: false, bytes: 0, sha256: null };
    }
  }, relPath);
}

export async function opfsListPaths(page) {
  return page.evaluate(async () => {
    const out = [];
    async function walk(dir, prefix) {
      try {
        for await (const [name, handle] of dir.entries()) {
          const rel = prefix ? `${prefix}/${name}` : name;
          if (handle.kind === 'directory') await walk(handle, rel);
          else out.push(rel);
        }
      } catch { /* missing directory */ }
    }
    try {
      const root = await navigator.storage.getDirectory();
      await walk(root, '');
    } catch { /* no OPFS */ }
    return out.sort();
  });
}

// ------------------------------------------------------- shipped sync controls

const PROVIDER_LABEL = { github: 'GitHub', huggingface: 'Hugging Face' };

export async function saveSyncAccount(page, { provider, repo, base, token, passphrase, timeout = 45000 }) {
  await page.selectOption('[data-sync-provider]', provider);
  await sleep(150);
  // Uncheck the optional "Keep sync unlocked on this device" control so the
  // sealed account is locked after reload and the unlock flow can be tested.
  await page.evaluate(() => {
    const r = document.querySelector('[data-sync-remember]');
    if (r && r.checked) { r.click(); }
  });
  await sleep(80);
  await page.fill('[data-sync-repo]', repo);
  await page.fill('[data-sync-base]', base);
  await page.fill('[data-sync-token]', token);
  await page.fill('[data-sync-passphrase]', passphrase);
  await page.fill('[data-sync-passphrase-confirm]', passphrase);
  await page.evaluate(() => { const b = document.querySelector('[data-sync-save]'); if (b) b.click(); });
  const label = PROVIDER_LABEL[provider] || provider;
  await page.waitFor((want) => {
    const s = (document.querySelector('[data-sync-status]') || {}).textContent || '';
    return s.includes(`Saved encrypted ${want} account`);
  }, { timeout, args: [label] });
  const status = ((await page.evaluate(() => (document.querySelector('[data-sync-status]') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 220);
  await page.fill('[data-sync-token]', '');
  await page.fill('[data-sync-passphrase]', '');
  await page.fill('[data-sync-passphrase-confirm]', '');
  return status;
}

export async function unlockSyncAccount(page, { provider, passphrase, timeout = 45000 }) {
  const label = PROVIDER_LABEL[provider] || provider;
  let status = '';
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.selectOption('[data-sync-provider]', provider);
    await sleep(180);
    await page.fill('[data-sync-passphrase]', '');
    await page.fill('[data-sync-passphrase]', passphrase);
    await sleep(60);
    await page.evaluate(() => {
      const b = document.querySelector('[data-sync-unlock]');
      if (b && !b.disabled) b.click();
    });
    try {
      await page.waitFor((want) => {
        const s = (document.querySelector('[data-sync-status]') || {}).textContent || '';
        const st = (document.querySelector('[data-sync-state]') || {}).textContent || '';
        return s.includes(`Unlocked ${want} for this session`)
          || s.includes(`Unlocked ${want}. Sync will stay unlocked`)
          || /Sync is unlocked on this device|Sync account is unlocked for this visit/i.test(st);
      }, { timeout: Math.min(timeout, 30000), args: [label] });
      status = ((await page.evaluate(() => (document.querySelector('[data-sync-status]') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 220);
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
      await sleep(700);
    }
  }
  if (lastErr) throw lastErr;
  await page.fill('[data-sync-passphrase]', '');
  return status;
}

export async function forgetSyncAccount(page, provider) {
  await page.selectOption('[data-sync-provider]', provider);
  await sleep(120);
  await page.evaluate(() => { const b = document.querySelector('[data-sync-forget]'); if (b) b.click(); });
  const label = PROVIDER_LABEL[provider] || provider;
  await page.waitFor((want) => {
    const s = (document.querySelector('[data-sync-status]') || {}).textContent || '';
    return s.includes(`${want} account forgotten; the sealed record was removed.`);
  }, { timeout: 15000, args: [label] });
  return ((await page.evaluate(() => (document.querySelector('[data-sync-status]') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 220);
}

export async function installSyncEventHook(page) {
  await page.evaluate(() => {
    window.__testSyncEvents = window.__testSyncEvents || [];
    if (!window.__testSyncHook) {
      window.__testSyncHook = true;
      window.addEventListener('gutter:sync-result', (e) => {
        const d = (e && e.detail) || {};
        const r = d.result || {};
        window.__testSyncEvents.push({
          mode: d.mode || 'sync',
          pushed: Number(r.pushed) || 0,
          pulled: Number(r.pulled) || 0,
          conflicts: Number(r.conflicts) || 0,
          books_imported: Number(r.books_imported) || 0,
          error: r.error ? String(r.error).slice(0, 100) : null,
          ok: r.ok === undefined ? null : Boolean(r.ok),
        });
      });
    }
  });
}

export async function runShelfSync(page, { timeout = 90000 } = {}) {
  await installSyncEventHook(page);
  const before = await page.evaluate(() => window.__testSyncEvents.length);
  await page.evaluate(() => { const b = document.querySelector('.shelf-sync-action'); if (b) b.click(); });
  await page.waitFor(() => {
    const s = document.getElementById('shelf-sync-sheet');
    return Boolean(s && !s.hidden && s.getBoundingClientRect().width > 4);
  }, { timeout: 8000 });
  await page.evaluate(() => { const b = document.querySelector('.sync-sheet-action'); if (b) b.click(); });
  await page.waitFor((n) => window.__testSyncEvents.length > n, { timeout, args: [before] });
  await sleep(450);
  const events = await page.evaluate((n) => window.__testSyncEvents.slice(n), before);
  const sheetState = ((await page.evaluate(() => (document.querySelector('[data-sync-sheet-state]') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 240);
  await page.evaluate(() => {
    for (const b of document.querySelectorAll('.sync-sheet-link')) {
      if (/Close/i.test(b.textContent || '')) { b.click(); return; }
    }
  });
  await sleep(250);
  return { events, sheetState };
}
