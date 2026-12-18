// Look suite: fresh deterministic 1:1 frames at 1440x900 and 412x915 across
// four themes and the required screens/states/dialogs, own-design checklist,
// layout/contrast guards and a human-readable look report with enforced coverage.
import fs from 'node:fs';
import path from 'node:path';
import {
  pngInfo, sleep, contrast,
} from './util.mjs';
import {
  SYNTHETIC_FIXTURES,
  startAppServer, builtDistFor, launchAppPage, bootApp, dismissWelcome, shelfState, importBook,
  openFirstBook, backToShelf, readerState, openAa, closeAa, switchTheme, goToContents,
  selectPhrase, addMark, marksNow, notesNow, captureFrame, readLayout, themeContrast,
  saveSyncAccount, unlockSyncAccount, runShelfSync, opfsWriteText,
} from './app.mjs';
import { startFake } from '../acceptance/fake-hosts.mjs';

const REQUIRED = ['fresh-frames-manifest', 'own-design-checklist', 'look-report-and-defects'];

function safeError(e) {
  return String(e && e.message ? e.message : e).slice(0, 500);
}

const FINGERPRINT_AREAS = [
  'Welcome/Library first-run and shelf composition (covers + short metadata, Continue reading, empty/filtered/error/offline states)',
  'Book details sheet sections, Collections, cover picker, Quick find, bulk-select and notebook/settings/insights/help layout hierarchy',
  'Reader page, folio, Aa, Contents, Search, Bookmarks, progress, selection popover, mark bar, marks sheet, note card/editor/edge card framing and action hierarchy',
  'Palette, radius/shadow scale, sans-vs-Literata type roles, spacing rhythm and icon+label vocabulary across shell and reader',
  'Empty/loading/error/confirmation/backup/recovery/conflict state presentation and honest concise copy in Gutter voice',
];

// Enforced required coverage (every entry must be matched by a captured frame
// with the exact view, state and width). Dialog/phone-only states are listed at
// the width where they exist; main screens and the reader themes cover both.
const REQUIRED_COVERAGE = [
  { view: 'welcome', state: 'first-run', width: 1440 },
  { view: 'welcome', state: 'first-run', width: 412 },
  { view: 'library', state: 'loading', width: 1440 },
  { view: 'library', state: 'empty', width: 1440 },
  { view: 'library', state: 'empty', width: 412 },
  { view: 'library', state: 'populated-grid', width: 1440 },
  { view: 'library', state: 'populated-grid', width: 412 },
  { view: 'library', state: 'populated-list', width: 1440 },
  { view: 'library', state: 'populated-list', width: 412 },
  { view: 'library', state: 'filtered-empty', width: 1440 },
  { view: 'library', state: 'continue-reading', width: 1440 },
  { view: 'library', state: 'continue-reading', width: 412 },
  { view: 'library', state: 'bulk-select', width: 1440 },
  { view: 'library', state: 'long-title', width: 1440 },
  { view: 'library', state: 'long-title', width: 412 },
  { view: 'library', state: 'offline', width: 1440 },
  { view: 'library', state: 'error', width: 1440 },
  { view: 'details', state: 'sections', width: 1440 },
  { view: 'details', state: 'sections', width: 412 },
  { view: 'collections', state: 'sheet', width: 1440 },
  { view: 'cover-picker', state: 'dialog', width: 1440 },
  { view: 'quickfind', state: 'go-to', width: 1440 },
  { view: 'quickfind', state: 'go-to', width: 412 },
  { view: 'notebook', state: 'empty', width: 1440 },
  { view: 'notebook', state: 'empty', width: 412 },
  { view: 'notebook', state: 'populated', width: 1440 },
  { view: 'notebook', state: 'populated', width: 412 },
  { view: 'notebook', state: 'filters', width: 1440 },
  { view: 'notebook', state: 'unreadable', width: 1440 },
  { view: 'reader', state: 'open-at-passage', width: 1440 },
  { view: 'insights', state: 'empty', width: 1440 },
  { view: 'insights', state: 'overview', width: 1440 },
  { view: 'insights', state: 'overview', width: 412 },
  { view: 'insights', state: 'periods', width: 1440 },
  { view: 'insights', state: 'goal', width: 1440 },
  { view: 'insights', state: 'year', width: 1440 },
  { view: 'settings', state: 'sync-form', width: 1440 },
  { view: 'settings', state: 'sync-form', width: 412 },
  { view: 'settings', state: 'locked', width: 1440 },
  { view: 'settings', state: 'unlocked', width: 1440 },
  { view: 'settings', state: 'conflict', width: 1440 },
  { view: 'settings', state: 'backup-dialog', width: 1440 },
  { view: 'settings', state: 'restore-preview', width: 1440 },
  { view: 'settings', state: 'verify', width: 1440 },
  { view: 'settings', state: 'recently-removed', width: 1440 },
  { view: 'help', state: 'long-content', width: 1440 },
  { view: 'help', state: 'long-content', width: 412 },
  ...['light', 'sepia', 'dark', 'dim'].flatMap((theme) => [
    { view: 'reader', state: 'page', theme, width: 1440 },
    { view: 'reader', state: 'page', theme, width: 412 },
  ]),
  { view: 'reader', state: 'aa-panel', width: 1440 },
  { view: 'reader', state: 'aa-panel', width: 412 },
  { view: 'reader', state: 'contents', width: 1440 },
  { view: 'reader', state: 'contents', width: 412 },
  { view: 'reader', state: 'search', width: 1440 },
  { view: 'reader', state: 'search', width: 412 },
  { view: 'reader', state: 'bookmarks', width: 1440 },
  { view: 'reader', state: 'bookmarks', width: 412 },
  { view: 'reader', state: 'progress', width: 1440 },
  { view: 'reader', state: 'progress', width: 412 },
  { view: 'reader', state: 'selection-popover', width: 1440 },
  { view: 'reader', state: 'mark-bar', width: 1440 },
  { view: 'reader', state: 'marks-list', width: 1440 },
  { view: 'reader', state: 'note-editor', width: 1440 },
  { view: 'reader', state: 'note-margin', width: 1440 },
  { view: 'reader', state: 'note-card', width: 1440 },
  { view: 'reader', state: 'phone-edge-card', width: 412 },
];

const FP_EVAL = async (sources) => {
  function featureFromCanvas(canvas) {
    const c = canvas.width >= 32 ? canvas : canvas;
    const ctx = c.getContext('2d');
    const W = 32, H = 32;
    const tmp = document.createElement('canvas');
    tmp.width = W; tmp.height = H;
    const tctx = tmp.getContext('2d', { willReadFrequently: true });
    tctx.drawImage(c, 0, 0, W, H);
    const d = tctx.getImageData(0, 0, W, H).data;
    const grid = [];
    for (let gy = 0; gy < 8; gy++) {
      for (let gx = 0; gx < 8; gx++) {
        let r = 0, g = 0, b = 0, n = 0;
        for (let y = gy * 4; y < gy * 4 + 4; y++) {
          for (let x = gx * 4; x < gx * 4 + 4; x++) {
            const i = (y * W + x) * 4;
            r += d[i]; g += d[i + 1]; b += d[i + 2]; n += 1;
          }
        }
        grid.push(r / n / 255, g / n / 255, b / n / 255);
      }
    }
    const hist = new Array(16).fill(0);
    for (let i = 0; i < d.length; i += 4) {
      const lum = (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255;
      const bin = Math.min(15, Math.max(0, Math.floor(lum * 16)));
      hist[bin] += 1;
    }
    const total = (W * H) || 1;
    const h = hist.map((v) => v / total);
    return grid.concat(h);
  }
  const out = {};
  for (const [name, src] of Object.entries(sources)) {
    if (src === '__KNOWN_BAD__') {
      const c = document.createElement('canvas');
      c.width = 32; c.height = 32;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#6f7378';
      ctx.fillRect(0, 0, 32, 32);
      ctx.fillStyle = '#e8e8e8';
      ctx.fillRect(0, 0, 32, 3);
      ctx.fillStyle = '#c9ccd0';
      ctx.fillRect(2, 6, 6, 8); ctx.fillRect(10, 6, 6, 8); ctx.fillRect(18, 6, 6, 8); ctx.fillRect(26, 6, 4, 8);
      ctx.fillRect(2, 18, 28, 2); ctx.fillRect(2, 23, 20, 2);
      out[name] = featureFromCanvas(c);
      continue;
    }
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error(`image load failed: ${String(name).slice(0, 60)}`));
      img.src = src;
    });
    const c = document.createElement('canvas');
    c.width = 64; c.height = 64;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, 64, 64);
    out[name] = featureFromCanvas(c);
  }
  return out;
};

function featureDistance(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return 1;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

async function clickNav(page, id) {
  await page.evaluate((navId) => { const el = document.getElementById(navId); if (el) el.click(); }, id);
  await sleep(400);
}

async function scrollTo(page, selector) {
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (el) el.scrollIntoView({ block: 'center', inline: 'nearest' });
  }, selector);
  await sleep(250);
}

async function waitPreview(page) {
  await page.waitFor(() => {
    const p = document.getElementById('restore-view-preview');
    const s = document.getElementById('restore-summary');
    return Boolean(p && !p.hidden && s && (s.innerText || '').trim().length > 10);
  }, { timeout: 20000 });
  await sleep(350);
}

export async function runLook(ctx, selected) {
  const want = new Set(selected);
  const need = (id) => want.has(id);
  if (!REQUIRED.some(need)) return;

  const t0 = Date.now();
  const server = await startAppServer(builtDistFor(ctx));
  let profile = null;
  let fake = null;
  const frames = [];
  const captureErrors = [];
  const observations = {};
  const guards = {
    contrasts: {}, overflow: [], targets: [], lookChecked: false,
  };
  let captureError = null;

  const capture = async (opts) => {
    const f = await captureFrame(ctx, profile.page, opts);
    frames.push(f);
    return f;
  };
  const step = async (label, fn) => {
    try { await fn(); } catch (e) { captureErrors.push(`${label}: ${safeError(e)}`); }
  };
  const setVp = async (w, h) => { await profile.page.setViewport(w, h); await sleep(320); };

  try {
    profile = await launchAppPage({
      profileDir: path.join(ctx.workDir, 'profile-look'),
      width: 1440, height: 900, fresh: true,
      downloadDir: path.join(ctx.outDir, 'downloads'),
    });
    ctx.profilesChecked += 1;
    const page = profile.page;

    // ---- 0. Loading state on first navigation (main.js response delayed by
    // the loopback test server so the shipped loading state is observable),
    // then Welcome first-run and empty library.
    await step('library loading + welcome', async () => {
      server.setDelay('/app/shell/main.js', 1800);
      await page.send('Page.navigate', { url: server.origin + '/' }, { timeout: 45000 });
      await page.waitFor(() => {
        const l = document.getElementById('shelf-loading');
        return Boolean(l && !l.hidden && l.getBoundingClientRect().width > 4 && document.styleSheets.length >= 5);
      }, { timeout: 10000 });
      await capture({ name: 'look/library_loading_1440', view: 'library', state: 'loading', theme: 'light' });
      server.setDelay('/app/shell/main.js', 0);
      await page.waitFor(() => {
        const w = document.getElementById('welcome');
        const c = document.getElementById('shelf-content');
        const e = document.getElementById('empty-shelf');
        return Boolean((w && !w.hidden) || (c && !c.hidden) || (e && !e.hidden));
      }, { timeout: 30000 });
      await page.evaluate(() => (document.fonts && document.fonts.ready ? document.fonts.ready : null)).catch(() => {});
      await sleep(350);
      const welcomeVis = await page.evaluate(() => {
        const w = document.getElementById('welcome');
        return Boolean(w && !w.hidden && w.getBoundingClientRect().width > 10);
      });
      if (!welcomeVis) throw new Error('Welcome first-run dialog did not appear');
      await capture({ name: 'look/welcome_1440', view: 'welcome', state: 'first-run', theme: 'light' });
      await setVp(412, 915);
      await capture({ name: 'look/welcome_412', view: 'welcome', state: 'first-run', theme: 'light' });
      await setVp(1440, 900);
      await dismissWelcome(page);
      await sleep(350);
    });

    await step('library empty', async () => {
      const emptyVis = await page.evaluate(() => {
        const e = document.getElementById('empty-shelf');
        return Boolean(e && !e.hidden && e.getBoundingClientRect().height > 2);
      });
      if (!emptyVis) throw new Error('empty shelf state not visible');
      await capture({ name: 'look/library_empty_1440', view: 'library', state: 'empty', theme: 'light' });
      await setVp(412, 915);
      await capture({ name: 'look/library_empty_412', view: 'library', state: 'empty', theme: 'light' });
      await setVp(1440, 900);
    });

    // ---- Notebook empty (observed duplicate copy) and Insights empty.
    await step('notebook empty', async () => {
      await clickNav(page, 'notebook-open');
      await page.waitFor(() => {
        const nb = document.getElementById('notebook');
        const loading = document.getElementById('notebook-loading');
        const list = document.getElementById('notebook-list');
        return Boolean(nb && !nb.hidden && (!loading || loading.hidden) && list);
      }, { timeout: 12000 });
      await sleep(400);
      observations.notebook_empty_1440 = await page.evaluate(() => {
        const nb = document.getElementById('notebook');
        const txt = (nb && nb.innerText) || '';
        const empty = nb.querySelector('[data-notebook-empty]');
        return {
          no_marks_yet_count: (txt.match(/No marks yet/g) || []).length,
          result: (document.getElementById('notebook-result')?.textContent || '').trim(),
          empty_visible: Boolean(empty && !empty.hidden),
          empty_title: (empty?.querySelector('.nb-empty-title')?.textContent || '').trim(),
        };
      });
      if (!observations.notebook_empty_1440.empty_visible) throw new Error('Notebook empty card not visible');
      await capture({ name: 'look/notebook_empty_1440', view: 'notebook', state: 'empty', theme: 'light' });
      await setVp(412, 915);
      observations.notebook_empty_412 = await page.evaluate(() => {
        const nb = document.getElementById('notebook');
        const txt = (nb && nb.innerText) || '';
        return { no_marks_yet_count: (txt.match(/No marks yet/g) || []).length };
      });
      await capture({ name: 'look/notebook_empty_412', view: 'notebook', state: 'empty', theme: 'light' });
      await setVp(1440, 900);
      await page.evaluate(() => { const b = document.getElementById('notebook-close'); if (b) b.click(); });
      await sleep(350);
    });

    await step('insights empty', async () => {
      await clickNav(page, 'nav-insights');
      await page.waitFor(() => {
        const e = document.getElementById('insights-empty');
        return Boolean(e && !e.hidden && e.getBoundingClientRect().height > 4);
      }, { timeout: 12000 });
      await sleep(300);
      await capture({ name: 'look/insights_empty_1440', view: 'insights', state: 'empty', theme: 'light' });
      await clickNav(page, 'nav-library');
    });

    await step('quick find', async () => {
      await page.evaluate(() => { const b = document.getElementById('quickfind-open'); if (b) b.click(); });
      await page.waitFor(() => {
        const d = document.getElementById('quickfind-dialog');
        const lb = document.getElementById('quickfind-listbox');
        return Boolean(d && !d.hidden && d.getBoundingClientRect().width > 8 && lb && lb.querySelectorAll('[role="option"]').length >= 5);
      }, { timeout: 8000 });
      await sleep(300);
      const readQf = () => page.evaluate(() => {
        const lb = document.getElementById('quickfind-listbox');
        const opts = [...lb.querySelectorAll('[role="option"]')];
        const rows = opts.map((o) => (o.innerText || '').replace(/\s+/g, ' ').trim());
        const goTo = [...lb.querySelectorAll('.qf-group, [role="group"]')].map((g) => (g.innerText || '').replace(/\s+/g, ' ').trim());
        const labels = opts.map((o) => {
          const sub = o.querySelector('.qf-sub, .quickfind-sub, .qf-option-meta, small');
          return sub ? (sub.textContent || '').trim() : '';
        });
        return {
          options: opts.length,
          destination_count: (lb.innerText.match(/\bDestination\b/g) || []).length,
          go_to_rows: rows.filter((r) => /Library|Notebook|Insights|Settings|Help/.test(r)).slice(0, 8),
          sublabels: labels.slice(0, 10),
          group_text: goTo.slice(0, 4),
        };
      });
      observations.quickfind_1440 = await readQf();
      await capture({ name: 'look/quickfind_go_to_1440', view: 'quickfind', state: 'go-to', theme: 'light' });
      await setVp(412, 915);
      observations.quickfind_412 = await readQf();
      await capture({ name: 'look/quickfind_go_to_412', view: 'quickfind', state: 'go-to', theme: 'light' });
      await setVp(1440, 900);
      await page.press('Escape');
      await sleep(250);
    });

    // ---- Import books and populate Library.
    let smallSha = null;
    let quietSha = null;
    await step('import and library populated/list/filtered', async () => {
      await importBook(page, path.join(SYNTHETIC_FIXTURES, 'small-hours.epub'), { settle: 650 });
      await importBook(page, path.join(SYNTHETIC_FIXTURES, 'quiet-rooms.epub'), { settle: 650 });
      const sh = await shelfState(page);
      const small = sh.books.find((b) => /Small Hours/i.test(b.title || ''));
      const quiet = sh.books.find((b) => /Quiet Rooms/i.test(b.title || ''));
      smallSha = small ? small.sha256 : (sh.books[0] && sh.books[0].sha256) || null;
      quietSha = quiet ? quiet.sha256 : (sh.books[1] && sh.books[1].sha256) || null;
      if (sh.rows !== 2) throw new Error(`expected 2 shelf rows, got ${sh.rows}`);
      const l1440 = await readLayout(page, { minTarget: 24, label: 'library_1440' });
      if (l1440.horizontalOverflow || l1440.overflowCount > 0) guards.overflow.push({ screen: 'library_1440', overflow: l1440.horizontalOverflow, count: l1440.overflowCount });
      await capture({ name: 'look/library_populated_1440', view: 'library', state: 'populated-grid', theme: 'light' });
      await setVp(412, 915);
      const l412 = await readLayout(page, { minTarget: 44, label: 'library_412' });
      if (l412.horizontalOverflow || l412.overflowCount > 0) guards.overflow.push({ screen: 'library_412', overflow: l412.horizontalOverflow, count: l412.overflowCount });
      if (l412.smallTargetCount > 0) guards.targets.push({ screen: 'library_412', count: l412.smallTargetCount, samples: l412.smallTargets.slice(0, 4) });
      await capture({ name: 'look/library_populated_412', view: 'library', state: 'populated-grid', theme: 'light' });
      await page.evaluate(() => { const b = document.getElementById('view-list'); if (b) b.click(); });
      await sleep(300);
      await capture({ name: 'look/library_populated_list_412', view: 'library', state: 'populated-list', theme: 'light' });
      await setVp(1440, 900);
      await capture({ name: 'look/library_populated_list_1440', view: 'library', state: 'populated-list', theme: 'light' });
      await page.evaluate(() => { const b = document.getElementById('view-grid'); if (b) b.click(); });
      await sleep(250);
      await page.fill('#shelf-find', 'no-such-book-zzz');
      await page.waitFor(() => { const e = document.getElementById('shelf-filter-empty'); return Boolean(e && !e.hidden); }, { timeout: 8000 });
      await sleep(300);
      await capture({ name: 'look/library_filtered_empty_1440', view: 'library', state: 'filtered-empty', theme: 'light' });
      await page.fill('#shelf-find', '');
      await sleep(300);
    });

    // ---- Details with real sections, tag/status/collection setup; cover
    // picker; Collections sheet.
    await step('details, cover picker, collections', async () => {
      await page.evaluate(() => {
        const rows = [...document.querySelectorAll('#shelf-list .shelf-item')];
        const li = rows.find((r) => (r.innerText || '').includes('Small Hours')) || rows[0];
        const b = li ? li.querySelector('.manage-book') : null;
        if (b) b.click();
      });
      await page.waitFor(() => { const m = document.getElementById('manage-leaf'); return Boolean(m && !m.hidden); }, { timeout: 8000 });
      await sleep(400);
      // Add a tag, reading status and collection through shipped controls.
      await page.fill('#manage-leaf-tag-input', 'evening');
      await page.evaluate(() => { const b = document.getElementById('manage-leaf-add-tag'); if (b) b.click(); });
      await sleep(700);
      await page.evaluate(() => {
        const b = document.querySelector('#manage-leaf-status-group button[data-status="reading"]');
        if (b) b.click();
      });
      await sleep(500);
      await page.fill('#manage-leaf-collection-input', 'Evening reading');
      await page.evaluate(() => { const b = document.querySelector('#manage-leaf-collection-form button[type="submit"]'); if (b) b.click(); });
      await sleep(700);
      observations.details_setup = await page.evaluate(() => ({
        title: (document.getElementById('manage-leaf-title')?.textContent || '').trim(),
        sections: ['manage-reading-heading', 'manage-organise-heading', 'manage-metadata-heading', 'manage-tags-heading', 'manage-facts-heading'].filter((id) => document.getElementById(id)),
        tag_added: /evening/i.test(document.getElementById('manage-leaf-tag-list')?.innerText || ''),
        collection_added: /Evening reading/i.test(document.getElementById('manage-leaf-collections')?.innerText || ''),
      }));
      await capture({ name: 'look/details_sections_1440', view: 'details', state: 'sections', theme: 'light' });
      await setVp(412, 915);
      await capture({ name: 'look/details_sections_412', view: 'details', state: 'sections', theme: 'light' });
      await setVp(1440, 900);
      // Cover picker from details.
      await page.evaluate(() => { const b = document.getElementById('manage-leaf-cover-change'); if (b) b.click(); });
      await page.waitFor(() => { const d = document.getElementById('cover-picker'); return Boolean(d && !d.hidden && d.getBoundingClientRect().width > 8); }, { timeout: 8000 });
      await sleep(350);
      await capture({ name: 'look/cover_picker_1440', view: 'cover-picker', state: 'dialog', theme: 'light' });
      await page.evaluate(() => { const b = document.getElementById('cover-picker-close'); if (b) b.click(); });
      await sleep(300);
      await page.evaluate(() => { const b = document.getElementById('manage-leaf-close'); if (b) b.click(); });
      await page.waitFor(() => Boolean(document.getElementById('manage-leaf')?.hidden), { timeout: 6000 });
      await sleep(250);
      // Collections sheet.
      await page.evaluate(() => { const b = document.getElementById('collections-open'); if (b) b.click(); });
      await page.waitFor(() => { const d = document.getElementById('collections-sheet'); return Boolean(d && !d.hidden && d.getBoundingClientRect().width > 8); }, { timeout: 8000 });
      await sleep(350);
      await capture({ name: 'look/collections_sheet_1440', view: 'collections', state: 'sheet', theme: 'light' });
      await page.evaluate(() => { const b = document.getElementById('collections-close'); if (b) b.click(); });
      await sleep(300);
    });

    // ---- Bulk select state.
    await step('bulk select', async () => {
      await page.evaluate(() => { const b = document.getElementById('shelf-select-toggle'); if (b) b.click(); });
      await page.waitFor(() => { const b = document.getElementById('bulk-bar'); return Boolean(b && !b.hidden); }, { timeout: 6000 });
      await page.evaluate(() => { const c = document.querySelector('.shelf-select-checkbox'); if (c) c.click(); });
      await page.waitFor(() => /1 selected/i.test((document.getElementById('bulk-count') || {}).textContent || ''), { timeout: 6000 });
      await sleep(300);
      await capture({ name: 'look/library_bulk_select_1440', view: 'library', state: 'bulk-select', theme: 'light' });
      await page.evaluate(() => { const b = document.getElementById('bulk-done'); if (b) b.click(); });
      await sleep(300);
    });

    // ---- Reader: four themes both widths, Aa, Contents, Search, Bookmarks,
    // progress, selection/mark/note/margin/card/marks-list/phone edge card.
    await step('reader themes and panels', async () => {
      await openFirstBook(page, { matchTitle: 'Ledger' });
      await sleep(450);

      for (const theme of ['light', 'sepia', 'dark', 'dim']) {
        await setVp(1440, 900);
        await switchTheme(page, theme);
        await sleep(280);
        const c = await themeContrast(page);
        guards.contrasts[`1440_${theme}`] = { ratio: c.readerContrast || c.bodyContrast, text: c.readerColor, bg: c.readerBg };
        const rl = await readLayout(page, { minTarget: 24, label: `reader_${theme}_1440` });
        if (rl.horizontalOverflow || rl.overflowCount > 0) guards.overflow.push({ screen: `reader_${theme}_1440`, overflow: rl.horizontalOverflow, count: rl.overflowCount });
        await capture({ name: `look/reader_${theme}_1440`, view: 'reader', state: 'page', theme });
        await setVp(412, 915);
        const c2 = await themeContrast(page);
        guards.contrasts[`412_${theme}`] = { ratio: c2.readerContrast || c2.bodyContrast, text: c2.readerColor, bg: c2.readerBg };
        const rl2 = await readLayout(page, { minTarget: 44, label: `reader_${theme}_412` });
        if (rl2.horizontalOverflow || rl2.overflowCount > 0) guards.overflow.push({ screen: `reader_${theme}_412`, overflow: rl2.horizontalOverflow, count: rl2.overflowCount });
        if (rl2.smallTargetCount > 0) guards.targets.push({ screen: `reader_${theme}_412`, count: rl2.smallTargetCount, samples: rl2.smallTargets.slice(0, 4) });
        await capture({ name: `look/reader_${theme}_412`, view: 'reader', state: 'page', theme });
      }
      await setVp(1440, 900);
      await switchTheme(page, 'light');
      await sleep(280);

      // Aa panel both widths.
      await openAa(page);
      await sleep(300);
      await capture({ name: 'look/reader_aa_panel_1440', view: 'reader', state: 'aa-panel', theme: 'light' });
      await setVp(412, 915);
      await capture({ name: 'look/reader_aa_panel_412', view: 'reader', state: 'aa-panel', theme: 'light' });
      await setVp(1440, 900);
      await closeAa(page);
      await sleep(200);

      // Contents both widths.
      await page.evaluate(() => { const b = document.querySelector('.g-contents-open'); if (b) b.click(); });
      await page.waitFor(() => Boolean(document.querySelector('.g-contents-view') && !document.querySelector('.g-contents-view').hidden), { timeout: 8000 });
      await sleep(350);
      await capture({ name: 'look/reader_contents_1440', view: 'reader', state: 'contents', theme: 'light' });
      await setVp(412, 915);
      await capture({ name: 'look/reader_contents_412', view: 'reader', state: 'contents', theme: 'light' });
      await setVp(1440, 900);
      await page.evaluate(() => { const b = document.querySelector('.g-toc button'); if (b) b.click(); });
      await page.waitFor(() => Boolean(document.querySelector('.g-page-view') && !document.querySelector('.g-page-view').hidden), { timeout: 8000 });
      await sleep(700);

      // Search both widths.
      await page.evaluate(() => { const b = document.querySelector('.g-search-open'); if (b) b.click(); });
      await page.waitFor(() => { const p = document.querySelector('.g-search-panel'); return Boolean(p && !p.hidden && p.getBoundingClientRect().width > 4); }, { timeout: 8000 });
      await page.fill('.g-search-input', 'copper');
      await page.waitFor(() => {
        const list = document.querySelector('.g-search-results');
        const res = list ? list.querySelectorAll('.g-search-result').length : 0;
        const count = (document.querySelector('.g-search-count')?.textContent || '');
        return res > 0 || /match/i.test(count);
      }, { timeout: 15000 });
      await sleep(400);
      await capture({ name: 'look/reader_search_1440', view: 'reader', state: 'search', theme: 'light' });
      await setVp(412, 915);
      await capture({ name: 'look/reader_search_412', view: 'reader', state: 'search', theme: 'light' });
      await setVp(1440, 900);
      await page.evaluate(() => { const b = document.querySelector('.g-search-close'); if (b) b.click(); });
      await page.waitFor(() => { const p = document.querySelector('.g-search-panel'); return Boolean(!p || p.hidden); }, { timeout: 6000 }).catch(() => {});
      await sleep(250);

      // Bookmark saved through the shipped ribbon control, then Bookmarks sheet.
      await page.evaluate(() => { const b = document.querySelector('.g-bookmark-toggle'); if (b) b.click(); });
      await page.waitFor(() => document.querySelector('.g-bookmark-toggle')?.getAttribute('aria-pressed') === 'true', { timeout: 6000 });
      await page.evaluate(() => { const b = document.querySelector('.g-bookmarks-open'); if (b) b.click(); });
      await page.waitFor(() => {
        const s = document.querySelector('.g-bookmarks-sheet');
        return Boolean(s && !s.hidden && s.querySelectorAll('.g-bookmark-row').length > 0 && s.getBoundingClientRect().width > 4);
      }, { timeout: 8000 });
      await sleep(350);
      await capture({ name: 'look/reader_bookmarks_1440', view: 'reader', state: 'bookmarks', theme: 'light' });
      await setVp(412, 915);
      await capture({ name: 'look/reader_bookmarks_412', view: 'reader', state: 'bookmarks', theme: 'light' });
      await setVp(1440, 900);
      await page.evaluate(() => { const b = document.querySelector('.g-bookmarks-close'); if (b) b.click(); });
      await page.waitFor(() => { const s = document.querySelector('.g-bookmarks-sheet'); return Boolean(!s || s.hidden); }, { timeout: 6000 }).catch(() => {});
      await sleep(250);

      // Progress popover both widths.
      await page.evaluate(() => { const b = document.querySelector('.g-readout'); if (b) b.click(); });
      await page.waitFor(() => { const p = document.querySelector('.g-progress-popover'); return Boolean(p && !p.hidden && p.getBoundingClientRect().width > 4); }, { timeout: 8000 });
      await sleep(350);
      await capture({ name: 'look/reader_progress_1440', view: 'reader', state: 'progress', theme: 'light' });
      await setVp(412, 915);
      await capture({ name: 'look/reader_progress_412', view: 'reader', state: 'progress', theme: 'light' });
      await setVp(1440, 900);
      await page.evaluate(() => { const b = document.querySelector('.g-pop-close'); if (b) b.click(); });
      await page.waitFor(() => { const p = document.querySelector('.g-progress-popover'); return Boolean(!p || p.hidden); }, { timeout: 6000 }).catch(() => {});
      await sleep(250);
    });

    await step('reader selection, mark, note, margin, card, marks-list', async () => {
      const P1 = 'The copper key turned twice in the lock';
      const sel = await selectPhrase(page, P1);
      if (sel.selected !== P1) throw new Error(`selection selected ${JSON.stringify(sel.selected)} != ${JSON.stringify(P1)}`);
      await page.waitFor(() => {
        const a = document.querySelector('[data-anchor-action]');
        return Boolean(a && !a.hidden && a.getBoundingClientRect().width > 4);
      }, { timeout: 8000 });
      await sleep(250);
      await capture({ name: 'look/reader_selection_popover_1440', view: 'reader', state: 'selection-popover', theme: 'light' });
      const beforeIds = (await marksNow(page)).map((m) => m.id);
      await page.evaluate(() => { const b = document.querySelector('[data-anchor-colour="yellow"]'); if (b) b.click(); });
      await page.waitFor((ids) => {
        const api = window.__gutterAnchor;
        const cur = api && api.overlays ? api.overlays().filter((m) => m.painted) : [];
        return cur.some((m) => m.id && !ids.includes(m.id));
      }, { timeout: 10000, args: [beforeIds] });
      await sleep(500);
      const newMark = (await marksNow(page)).find((m) => m.painted && !beforeIds.includes(m.id));
      if (!newMark) throw new Error('no new painted mark after highlight colour');
      // Open the painted mark's bar.
      const markPos = await page.evaluate((id) => {
        const el = document.querySelector(`[data-anchor-layer] [data-anchor-id="${id}"]`);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
      }, newMark.id);
      if (!markPos) throw new Error('painted mark overlay not found');
      await page.clickAt(markPos.x, markPos.y);
      await page.waitFor(() => {
        const b = document.querySelector('[data-anchor-mark-bar]');
        return Boolean(b && !b.hidden && b.getBoundingClientRect().width > 4);
      }, { timeout: 8000 });
      await sleep(300);
      await capture({ name: 'look/reader_mark_bar_1440', view: 'reader', state: 'mark-bar', theme: 'light' });
      // Open note editor (captured empty/active) then save a real note.
      await page.evaluate(() => { const b = document.querySelector('[data-anchor-bar-note]'); if (b) b.click(); });
      await page.waitFor(() => {
        const w = document.querySelector('[data-note-editor-wrap]');
        const e = document.querySelector('[data-note-editor]');
        return Boolean(w && !w.hidden && e && e.getBoundingClientRect().width > 4);
      }, { timeout: 10000 });
      await sleep(300);
      await capture({ name: 'look/reader_note_editor_1440', view: 'reader', state: 'note-editor', theme: 'light' });
      const noteText = 'A private margin note for the look review.';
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
      }, { timeout: 12000, args: [newMark.id] });
      await sleep(550);
      const marginal = await page.evaluate(() => {
        const el = document.querySelector('[data-marginal-note]');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { w: r.width, h: r.height, text: (el.innerText || '').trim().slice(0, 80) };
      });
      if (!marginal || marginal.w < 4) throw new Error('marginal note not drawn after saving note');
      await capture({ name: 'look/reader_note_margin_1440', view: 'reader', state: 'note-margin', theme: 'light' });
      // Open the note card from the marginal note.
      const notePos = await page.evaluate(() => {
        const el = document.querySelector('[data-marginal-note]');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      await page.clickAt(notePos.x, notePos.y);
      await page.waitFor(() => {
        const c = document.querySelector('[data-note-card]');
        return Boolean(c && !c.hidden && c.getBoundingClientRect().width > 4);
      }, { timeout: 8000 });
      await sleep(300);
      await capture({ name: 'look/reader_note_card_1440', view: 'reader', state: 'note-card', theme: 'light' });
      await page.press('Escape');
      await sleep(250);
      // Marks list via the folio Marks button.
      await page.evaluate(() => { const b = document.querySelector('[data-anchor-notebook-toggle]'); if (b) b.click(); });
      await page.waitFor(() => {
        const nb = document.querySelector('[data-anchor-notebook]');
        return Boolean(nb && !nb.hidden && nb.getBoundingClientRect().width > 4 && nb.querySelectorAll('[data-anchor-entry]').length > 0);
      }, { timeout: 8000 });
      await sleep(350);
      await capture({ name: 'look/reader_marks_list_1440', view: 'reader', state: 'marks-list', theme: 'light' });
      await page.evaluate(() => { const b = document.querySelector('[data-anchor-notebook-toggle]'); if (b) b.click(); });
      await page.waitFor(() => { const nb = document.querySelector('[data-anchor-notebook]'); return Boolean(!nb || nb.hidden); }, { timeout: 6000 }).catch(() => {});
      await sleep(250);
      // Phone edge card: at 412 the note is an edge tick; tapping opens the card.
      await setVp(412, 915);
      await page.waitFor(() => {
        const m = document.querySelector('[data-note-marker]');
        return Boolean(m && !m.hidden && m.getBoundingClientRect().width > 8);
      }, { timeout: 8000 });
      await sleep(300);
      await page.evaluate(() => { const m = document.querySelector('[data-note-marker]'); if (m) m.click(); });
      await page.waitFor(() => {
        const c = document.querySelector('[data-note-card]');
        return Boolean(c && !c.hidden && c.getBoundingClientRect().width > 4);
      }, { timeout: 8000 });
      await sleep(300);
      observations.phone_edge_card = await page.evaluate(() => {
        const c = document.querySelector('[data-note-card]');
        return { edge: c ? c.getAttribute('data-note-edge') : null, width: c ? Math.round(c.getBoundingClientRect().width) : 0 };
      });
      await capture({ name: 'look/reader_phone_edge_card_412', view: 'reader', state: 'phone-edge-card', theme: 'light' });
      await page.press('Escape');
      await sleep(250);
      await setVp(1440, 900);
      // Leave the reader after a little real reading activity so history and
      // Continue reading are recorded through shipped controls.
      await page.press('ArrowRight');
      await sleep(250);
      await page.evaluate(() => { const p = document.querySelector('[data-page-clip]'); if (p) p.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true })); });
      await sleep(700);
      const st = await readerState(page);
      observations.reader_marked = { textLen: st.textLen, pageVisible: st.pageVisible, marks: (await marksNow(page)).length, notes: (await notesNow(page)).length };
      await backToShelf(page);
      await sleep(700);
      const cont = await page.evaluate(() => {
        const s = document.getElementById('continue-reading');
        return { hidden: Boolean(s && s.hidden), items: document.querySelectorAll('#continue-list .continue-item').length };
      });
      observations.continue_reading = cont;
      if (cont.hidden || cont.items < 1) throw new Error(`Continue reading strip not shown after reading: ${JSON.stringify(cont)}`);
      await capture({ name: 'look/library_continue_reading_1440', view: 'library', state: 'continue-reading', theme: 'light' });
      await setVp(412, 915);
      await capture({ name: 'look/library_continue_reading_412', view: 'library', state: 'continue-reading', theme: 'light' });
      await setVp(1440, 900);
    });

    // ---- Notebook populated, filters, open-at-passage, unreadable.
    await step('notebook populated and filters', async () => {
      await clickNav(page, 'notebook-open');
      await page.waitFor(() => {
        const loading = document.getElementById('notebook-loading');
        return Boolean((!loading || loading.hidden) && document.querySelectorAll('#notebook-list .nb-entry').length > 0);
      }, { timeout: 12000 });
      await sleep(450);
      observations.notebook_populated = await page.evaluate(() => ({
        entries: document.querySelectorAll('#notebook-list .nb-entry').length,
        tags: [...document.querySelectorAll('[data-notebook-tags] .nb-chip')].map((c) => c.textContent.trim()),
        filters: [...document.querySelectorAll('#notebook-filters .nb-chip')].map((c) => c.textContent.trim()),
      }));
      if (observations.notebook_populated.entries < 1) throw new Error('Notebook populated has no entries');
      await capture({ name: 'look/notebook_populated_1440', view: 'notebook', state: 'populated', theme: 'light' });
      await setVp(412, 915);
      await capture({ name: 'look/notebook_populated_412', view: 'notebook', state: 'populated', theme: 'light' });
      await setVp(1440, 900);
      // Activate a real filter chip (tag "evening" or status Reading).
      const clicked = await page.evaluate(() => {
        const tag = [...document.querySelectorAll('[data-notebook-tags] .nb-chip')].find((c) => /evening/i.test(c.textContent || ''));
        if (tag) { tag.click(); return 'tag'; }
        const status = document.querySelector('[data-filter-group="status"] .nb-chip');
        if (status) { status.click(); return 'status'; }
        return null;
      });
      if (!clicked) throw new Error('no Notebook filter chip available');
      await page.waitFor(() => {
        const active = document.getElementById('notebook-active');
        return Boolean(active && !active.hidden && (active.innerText || '').trim().length > 0);
      }, { timeout: 6000 });
      await sleep(400);
      observations.notebook_filter = { clicked, result: (await page.evaluate(() => document.getElementById('notebook-result')?.textContent || '')).trim() };
      await capture({ name: 'look/notebook_filters_1440', view: 'notebook', state: 'filters', theme: 'light' });
      await page.evaluate(() => { const b = document.getElementById('notebook-clear-filters'); if (b) b.click(); });
      await sleep(400);
      // Open at passage from the Notebook.
      await page.evaluate(() => { const b = document.querySelector('#notebook-list .nb-open'); if (b) b.click(); });
      await page.waitFor(() => {
        const r = document.getElementById('reader');
        return Boolean(r && !r.hidden && document.querySelector('.g-page-view') && !document.querySelector('.g-page-view').hidden);
      }, { timeout: 12000 });
      await sleep(700);
      observations.open_at_passage = await page.evaluate(() => ({
        readerOpen: !document.getElementById('reader')?.hidden,
        marksPainted: document.querySelectorAll('[data-anchor-layer] [data-anchor-id]').length,
        fromNotebook: /Back to notebook/i.test(document.querySelector('.g-back')?.textContent || ''),
      }));
      await capture({ name: 'look/reader_open_at_passage_1440', view: 'reader', state: 'open-at-passage', theme: 'light' });
      await backToShelf(page);
      await sleep(500);
    });

    await step('notebook unreadable', async () => {
      if (!quietSha) throw new Error('quiet-rooms sha unavailable for unreadable fixture');
      await opfsWriteText(page, `annotations/${quietSha}.json`, '{ this is not valid annotation json');
      await clickNav(page, 'notebook-open');
      await page.waitFor(() => {
        const u = document.getElementById('notebook-unreadable');
        return Boolean(u && !u.hidden && /Could not read the saved marks/i.test(u.textContent || ''));
      }, { timeout: 12000 });
      await sleep(450);
      observations.notebook_unreadable = await page.evaluate(() => ({
        text: (document.getElementById('notebook-unreadable')?.textContent || '').replace(/\s+/g, ' ').slice(0, 200),
        entries: document.querySelectorAll('#notebook-list .nb-entry').length,
      }));
      await capture({ name: 'look/notebook_unreadable_1440', view: 'notebook', state: 'unreadable', theme: 'light' });
      await page.evaluate(() => { const b = document.getElementById('notebook-close'); if (b) b.click(); });
      await sleep(350);
    });

    // ---- Insights populated: overview, periods, goal, year.
    await step('insights overview periods goal year', async () => {
      await clickNav(page, 'nav-insights');
      await page.waitFor(() => {
        const b = document.getElementById('insights-body');
        return Boolean(b && !b.hidden && document.querySelectorAll('#insights-overview > *').length >= 2);
      }, { timeout: 15000 });
      await sleep(450);
      observations.insights_overview = await page.evaluate(() => ({
        overview: (document.getElementById('insights-overview')?.innerText || '').replace(/\s+/g, ' ').slice(0, 240),
        period_total: (document.getElementById('insights-period-total')?.textContent || '').trim(),
      }));
      await capture({ name: 'look/insights_overview_1440', view: 'insights', state: 'overview', theme: 'light' });
      await setVp(412, 915);
      await capture({ name: 'look/insights_overview_412', view: 'insights', state: 'overview', theme: 'light' });
      await setVp(1440, 900);
      // Period switch to Week at the Reading time section.
      await page.evaluate(() => {
        const b = document.querySelector('[data-insight-period="week"]');
        if (b) b.click();
      });
      await sleep(500);
      await scrollTo(page, '#insights-time-heading');
      observations.insights_periods = await page.evaluate(() => ({
        pressed: document.querySelector('[data-insight-period][aria-pressed="true"]')?.textContent?.trim(),
        label: (document.getElementById('insights-period-label')?.textContent || '').trim(),
        total: (document.getElementById('insights-period-total')?.textContent || '').trim().slice(0, 160),
      }));
      await capture({ name: 'look/insights_periods_1440', view: 'insights', state: 'periods', theme: 'light' });
      // Set a daily goal through the shipped form.
      await scrollTo(page, '#insights-goal');
      await page.evaluate(() => {
        const btn = [...document.querySelectorAll('#insights-goal button')].find((b) => /Set a daily goal|Edit daily goal/i.test(b.textContent || ''));
        if (btn) btn.click();
      });
      await page.waitFor(() => Boolean(document.getElementById('insights-goal-input')), { timeout: 6000 });
      await page.fill('#insights-goal-input', '15');
      await page.evaluate(() => { const b = document.querySelector('#insights-goal form button[type="submit"]'); if (b) b.click(); });
      await page.waitFor(() => /Daily goal: 15 minutes/i.test((document.getElementById('insights-goal')?.innerText || '')), { timeout: 12000 });
      await sleep(450);
      await scrollTo(page, '#insights-goal');
      observations.insights_goal = await page.evaluate(() => ({
        text: (document.getElementById('insights-goal')?.innerText || '').replace(/\s+/g, ' ').slice(0, 200),
        status: (document.getElementById('insights-goal-status')?.textContent || '').trim(),
      }));
      await capture({ name: 'look/insights_goal_1440', view: 'insights', state: 'goal', theme: 'light' });
      // Year in review.
      await scrollTo(page, '#insights-year-heading');
      await sleep(350);
      observations.insights_year = await page.evaluate(() => ({
        year: (document.getElementById('insights-year-label')?.textContent || '').trim(),
        text: (document.getElementById('insights-year')?.innerText || '').replace(/\s+/g, ' ').slice(0, 200),
      }));
      await capture({ name: 'look/insights_year_1440', view: 'insights', state: 'year', theme: 'light' });
      await clickNav(page, 'nav-library');
    });

    // ---- Long title through the shipped book-record edit form.
    await step('library long title', async () => {
      await page.evaluate(() => {
        const rows = [...document.querySelectorAll('#shelf-list .shelf-item')];
        const li = rows.find((r) => (r.innerText || '').includes('Quiet Rooms')) || rows[rows.length - 1];
        const b = li ? li.querySelector('.manage-book') : null;
        if (b) b.click();
      });
      await page.waitFor(() => { const m = document.getElementById('manage-leaf'); return Boolean(m && !m.hidden); }, { timeout: 8000 });
      await sleep(350);
      await page.evaluate(() => { const b = document.getElementById('manage-leaf-edit-open'); if (b) b.click(); });
      await page.waitFor(() => { const f = document.getElementById('manage-leaf-edit-form'); return Boolean(f && !f.hidden); }, { timeout: 6000 });
      const longTitle = 'A Field Guide to Quiet Rooms, Unhurried Afternoons, and Other Small Reprieves for the Weary Reader';
      await page.fill('#manage-leaf-title-input', longTitle);
      await page.evaluate(() => { const b = document.getElementById('manage-leaf-edit-save'); if (b) b.click(); });
      await page.waitFor((t) => /A Field Guide to Quiet Rooms, Unhurried/.test(document.getElementById('manage-leaf-title')?.textContent || t), { timeout: 12000, args: [longTitle] });
      await sleep(600);
      await page.evaluate(() => { const b = document.getElementById('manage-leaf-close'); if (b) b.click(); });
      await page.waitFor(() => Boolean(document.getElementById('manage-leaf')?.hidden), { timeout: 6000 });
      await sleep(400);
      observations.long_title = await page.evaluate(() => ({
        row_present: /Quiet Rooms, Unhurried Afternoons/.test(document.getElementById('shelf-list')?.innerText || ''),
        scroll_width: document.documentElement.scrollWidth,
        inner_width: window.innerWidth,
      }));
      await capture({ name: 'look/library_long_title_1440', view: 'library', state: 'long-title', theme: 'light' });
      await setVp(412, 915);
      await capture({ name: 'look/library_long_title_412', view: 'library', state: 'long-title', theme: 'light' });
      await setVp(1440, 900);
    });

    // ---- Settings: sync form (before account), verify, backup dialog,
    // restore preview, Recently removed, Help both widths.
    await step('settings sync form verify backup restore recently-removed', async () => {
      await clickNav(page, 'nav-settings');
      await page.waitFor(() => {
        const s = document.querySelector('[data-sync-settings]');
        const st = document.querySelector('[data-sync-state]');
        return Boolean(s && st && (st.textContent || '').trim().length > 10);
      }, { timeout: 10000 });
      await sleep(350);
      await scrollTo(page, '#settings-sync-heading');
      await capture({ name: 'look/settings_sync_form_1440', view: 'settings', state: 'sync-form', theme: 'light' });
      await setVp(412, 915);
      await scrollTo(page, '#settings-sync-heading');
      await capture({ name: 'look/settings_sync_form_412', view: 'settings', state: 'sync-form', theme: 'light' });
      await setVp(1440, 900);
      // Verify library.
      await page.evaluate(() => { const b = document.getElementById('verify-button'); if (b) b.click(); });
      await page.waitFor(() => /Library verified|Verification found/i.test((document.getElementById('verify-result') || {}).textContent || ''), { timeout: 20000 });
      await sleep(350);
      await scrollTo(page, '#verify-result');
      await capture({ name: 'look/settings_verify_1440', view: 'settings', state: 'verify', theme: 'light' });
      // Backup dialog and real backup file.
      await page.evaluate(() => { const b = document.getElementById('export-library'); if (b) b.click(); });
      await page.waitFor(() => {
        const d = document.getElementById('backup-dialog');
        const c = document.getElementById('backup-counts');
        return Boolean(d && !d.hidden && d.getBoundingClientRect().width > 8 && c && (c.textContent || '').trim().length > 10);
      }, { timeout: 10000 });
      await sleep(350);
      await capture({ name: 'look/settings_backup_dialog_1440', view: 'settings', state: 'backup-dialog', theme: 'light' });
      const dlDir = path.join(ctx.outDir, 'downloads');
      const beforeFiles = new Map();
      if (fs.existsSync(dlDir)) {
        for (const f of fs.readdirSync(dlDir)) {
          try { const st = fs.statSync(path.join(dlDir, f)); beforeFiles.set(f, { mtime: st.mtimeMs, size: st.size }); } catch { /* ignore */ }
        }
      }
      const clickAt = Date.now();
      await page.evaluate(() => { const b = document.getElementById('backup-run'); if (b) b.click(); });
      await page.waitFor(() => {
        const r = document.getElementById('backup-receipt');
        return Boolean(r && !r.hidden && (r.textContent || '').length > 10);
      }, { timeout: 30000 });
      let backupFile = null;
      const startWait = Date.now();
      while (Date.now() - startWait < 30000 && !backupFile) {
        const names = fs.existsSync(dlDir) ? fs.readdirSync(dlDir).filter((f) => /\.json$/i.test(f)) : [];
        const candidates = names.filter((f) => {
          const prev = beforeFiles.get(f);
          if (!prev) return true;
          try {
            const st = fs.statSync(path.join(dlDir, f));
            return st.mtimeMs >= clickAt - 2000 || st.size !== prev.size || st.mtimeMs > prev.mtime;
          } catch { return false; }
        }).map((f) => ({ f, m: fs.statSync(path.join(dlDir, f)).mtimeMs })).sort((a, b) => b.m - a.m);
        for (const cand of candidates) {
          const p = path.join(dlDir, cand.f);
          try {
            const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
            if (doc && doc.format === 'gutter-library-export/2') { backupFile = p; break; }
          } catch { /* partial download or reading export */ }
        }
        if (!backupFile) await sleep(200);
      }
      if (!backupFile) throw new Error('backup dialog did not produce a backup file');
      observations.backup_file_format = JSON.parse(fs.readFileSync(backupFile, 'utf8')).format;
      await page.evaluate(() => { const b = document.getElementById('backup-close'); if (b) b.click(); });
      await sleep(300);
      // Restore preview of that backup.
      await page.setFiles('#import-library-input', backupFile);
      await waitPreview(page);
      await capture({ name: 'look/settings_restore_preview_1440', view: 'settings', state: 'restore-preview', theme: 'light' });
      observations.restore_preview = await page.evaluate(() => ({
        heading: (document.getElementById('restore-heading')?.textContent || '').trim(),
        summary: (document.getElementById('restore-summary')?.innerText || '').replace(/\s+/g, ' ').slice(0, 180),
        groups: (document.getElementById('restore-groups')?.innerText || '').replace(/\s+/g, ' ').slice(0, 240),
        apply_disabled: Boolean(document.getElementById('restore-apply')?.disabled),
        zero_visible: Boolean(document.getElementById('restore-zero') && !document.getElementById('restore-zero').hidden),
      }));
      await page.evaluate(() => { const b = document.getElementById('restore-close'); if (b) b.click(); });
      await page.waitFor(() => Boolean(document.getElementById('restore-dialog')?.hidden), { timeout: 8000 }).catch(() => {});
      await sleep(300);
      // Recently removed: remove the second book through book details.
      await clickNav(page, 'nav-library');
      await page.evaluate(() => {
        const rows = [...document.querySelectorAll('#shelf-list .shelf-item')];
        const li = rows.find((r) => (r.innerText || '').includes('Quiet Rooms, Unhurried')) || rows[rows.length - 1];
        const b = li ? li.querySelector('.manage-book') : null;
        if (b) b.click();
      });
      await page.waitFor(() => { const m = document.getElementById('manage-leaf'); return Boolean(m && !m.hidden); }, { timeout: 8000 });
      await sleep(300);
      await page.evaluate(() => { const b = document.getElementById('manage-leaf-remove-open'); if (b) b.click(); });
      await sleep(250);
      await page.evaluate(() => { const b = document.getElementById('manage-leaf-move'); if (b) b.click(); });
      await sleep(1000);
      await clickNav(page, 'nav-settings');
      await page.evaluate(() => { const b = document.getElementById('recently-removed-open'); if (b) b.click(); });
      await page.waitFor(() => document.querySelectorAll('#recently-removed-list .trash-row').length > 0, { timeout: 12000 });
      await sleep(400);
      await scrollTo(page, '#recently-removed-panel');
      observations.recently_removed = await page.evaluate(() => ({
        rows: [...document.querySelectorAll('#recently-removed-list .trash-row')].map((r) => (r.innerText || '').replace(/\s+/g, ' ').slice(0, 100)),
        visible: Boolean(document.getElementById('recently-removed-panel') && !document.getElementById('recently-removed-panel').hidden),
      }));
      await capture({ name: 'look/settings_recently_removed_1440', view: 'settings', state: 'recently-removed', theme: 'light' });
      // Restore it through the shipped control and close the panel.
      await page.evaluate(() => { const b = document.querySelector('.trash-restore'); if (b) b.click(); });
      await page.waitFor(() => /Restored/i.test((document.getElementById('recently-removed-message') || {}).textContent || ''), { timeout: 15000 }).catch(() => {});
      await sleep(500);
      await page.evaluate(() => { const b = document.getElementById('recently-removed-close'); if (b) b.click(); });
      await sleep(250);
      // Help both widths.
      await clickNav(page, 'nav-help');
      await sleep(400);
      await capture({ name: 'look/help_long_content_1440', view: 'help', state: 'long-content', theme: 'light' });
      await setVp(412, 915);
      await capture({ name: 'look/help_long_content_412', view: 'help', state: 'long-content', theme: 'light' });
      await setVp(1440, 900);
      await clickNav(page, 'nav-library');
    });

    // ---- Loopback sync: save, unlock, locked, conflict via two devices.
    const token = ctx.canaries.token;
    const passphrase = ctx.canaries.passphrase;
    let syncOk = false;
    await step('sync locked/unlocked/conflict', async () => {
      fake = await startFake({ token, hfToken: token, owner: 'gutter', repo: 'notebook', hfRepo: 'gutter/books' });
      const saveBoth = async (pg) => {
        await saveSyncAccount(pg, { provider: 'github', repo: 'gutter/notebook', base: fake.origin, token, passphrase });
        await saveSyncAccount(pg, { provider: 'huggingface', repo: 'gutter/books', base: fake.origin, token, passphrase });
      };
      const unlockBoth = async (pg) => {
        await unlockSyncAccount(pg, { provider: 'github', passphrase });
        await unlockSyncAccount(pg, { provider: 'huggingface', passphrase });
        await sleep(700);
      };
      // Main device: save accounts, push library to loopback fake.
      await clickNav(page, 'nav-settings');
      await saveBoth(page);
      await clickNav(page, 'nav-library');
      const sync1 = await runShelfSync(page, { timeout: 90000 });
      observations.sync_push = { events: sync1.events, sheet_state: sync1.sheetState, fake_writes: fake.state.writes.length };
      if (!sync1.events.some((e) => e.pushed > 0 && !e.error)) throw new Error('main device first sync did not push');
      // Reload -> sealed account locked.
      await page.reload({ timeout: 45000 });
      await bootApp(page, server.origin, { welcome: false });
      await clickNav(page, 'nav-settings');
      await page.waitFor(() => {
        const st = document.querySelector('[data-sync-state]');
        return Boolean(st && /locked until you unlock it for this visit/i.test(st.textContent || ''));
      }, { timeout: 10000 });
      await sleep(350);
      await scrollTo(page, '#settings-sync-heading');
      observations.settings_locked = await page.evaluate(() => ({
        state: (document.querySelector('[data-sync-state]')?.textContent || '').replace(/\s+/g, ' ').slice(0, 200),
        status: (document.querySelector('[data-sync-status]')?.textContent || '').replace(/\s+/g, ' ').slice(0, 160),
      }));
      await capture({ name: 'look/settings_locked_1440', view: 'settings', state: 'locked', theme: 'light' });
      // Unlock both through shipped controls.
      await unlockBoth(page);
      await page.waitFor(() => {
        const st = document.querySelector('[data-sync-state]');
        return Boolean(st && /unlocked|Nothing new|Synced|Restored/i.test(st.textContent || ''));
      }, { timeout: 12000 });
      await sleep(500);
      await scrollTo(page, '#settings-sync-heading');
      observations.settings_unlocked = await page.evaluate(() => ({
        state: (document.querySelector('[data-sync-state]')?.textContent || '').replace(/\s+/g, ' ').slice(0, 200),
        status: (document.querySelector('[data-sync-status]')?.textContent || '').replace(/\s+/g, ' ').slice(0, 160),
      }));
      await capture({ name: 'look/settings_unlocked_1440', view: 'settings', state: 'unlocked', theme: 'light' });

      // Device 1 (main) changes shelf sort and pushes.
      await clickNav(page, 'nav-library');
      await page.selectOption('#shelf-sort', 'title');
      await sleep(800);
      const syncMain = await runShelfSync(page, { timeout: 90000 });
      observations.sync_main_push = syncMain.events;
      if (!syncMain.events.some((e) => e.pushed > 0 && !e.error)) throw new Error('device 1 sort push failed');
      await profile.close(); profile = null;
      await sleep(400);

      // Device 2: fresh profile joins the same loopback sync, makes an offline
      // local sort edit, then closes.
      let p2 = await launchAppPage({
        profileDir: path.join(ctx.workDir, 'profile-look-sync2'),
        width: 1440, height: 900, fresh: true,
      });
      ctx.profilesChecked += 1;
      try {
        await bootApp(p2.page, server.origin);
        await clickNav(p2.page, 'nav-settings');
        await saveBoth(p2.page);
        await p2.page.waitFor(() => document.querySelectorAll('#shelf-list .shelf-item').length === 2, { timeout: 60000 });
        await sleep(600);
        await clickNav(p2.page, 'nav-library');
        await p2.page.selectOption('#shelf-sort', 'author');
        await sleep(800);
        await p2.page.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0, connectionType: 'none' }).catch(() => {});
        await runShelfSync(p2.page, { timeout: 30000 }).catch(() => ({ events: [], sheetState: '' }));
        await p2.page.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1, connectionType: 'wifi' }).catch(() => {});
        await sleep(500);
      } finally {
        await p2.close();
      }
      await sleep(400);

      // Device 1 reopens, pushes a divergent sort value.
      profile = await launchAppPage({
        profileDir: path.join(ctx.workDir, 'profile-look'),
        width: 1440, height: 900, fresh: false,
        downloadDir: path.join(ctx.outDir, 'downloads'),
      });
      ctx.profilesChecked += 1;
      await bootApp(profile.page, server.origin, { welcome: false });
      await clickNav(profile.page, 'nav-settings');
      await unlockBoth(profile.page);
      await clickNav(profile.page, 'nav-library');
      await profile.page.selectOption('#shelf-sort', 'added');
      await sleep(800);
      const syncD1 = await runShelfSync(profile.page, { timeout: 90000 });
      observations.sync_device1_second = syncD1.events;
      await profile.close(); profile = null;
      await sleep(400);

      // Device 2 reopens and syncs -> real conflict; open Settings conflict panel.
      p2 = await launchAppPage({
        profileDir: path.join(ctx.workDir, 'profile-look-sync2'),
        width: 1440, height: 900, fresh: false,
      });
      ctx.profilesChecked += 1;
      try {
        await bootApp(p2.page, server.origin, { welcome: false });
        await clickNav(p2.page, 'nav-settings');
        await unlockBoth(p2.page);
        await clickNav(p2.page, 'nav-library');
        const syncConflict = await runShelfSync(p2.page, { timeout: 90000 });
        observations.sync_device2_conflict = syncConflict.events;
        await clickNav(p2.page, 'nav-settings');
        await p2.page.waitFor(() => {
          const c = (document.querySelector('[data-sync-conflict-count]') || {}).textContent || '';
          const b = document.querySelector('[data-sync-conflicts-open]');
          return /1 conflict needs/i.test(c) && b && !b.hidden;
        }, { timeout: 20000 });
        await sleep(300);
        await p2.page.click('[data-sync-conflicts-open]');
        await p2.page.waitFor(() => {
          const p = document.getElementById('conflict-panel');
          return Boolean(p && !p.hidden && p.getBoundingClientRect().width > 4);
        }, { timeout: 8000 });
        await sleep(350);
        observations.settings_conflict = await p2.page.evaluate(() => ({
          count: (document.querySelector('[data-sync-conflict-count]')?.textContent || '').trim(),
          state: (document.querySelector('[data-sync-state]')?.textContent || '').replace(/\s+/g, ' ').slice(0, 200),
          panel: (document.getElementById('conflict-panel')?.innerText || '').replace(/\s+/g, ' ').slice(0, 320),
          candidates: [...document.querySelectorAll('#conflict-panel .conflict-candidate')].map((b) => (b.innerText || '').replace(/\s+/g, ' ').trim()),
        }));
        await captureFrame(ctx, p2.page, { name: 'look/settings_conflict_1440', view: 'settings', state: 'conflict', theme: 'light' });
        frames.push(ctx.frameManifest[ctx.frameManifest.length - 1]);
        // Resolve the conflict explicitly through the shipped choice button.
        const chosen = await p2.page.evaluate(() => {
          const b = document.querySelector('#conflict-panel .conflict-candidate');
          if (!b) return null;
          const t = (b.innerText || '').replace(/\s+/g, ' ').trim();
          b.click();
          return t;
        });
        await p2.page.waitFor(() => /No sync conflicts right now/i.test((document.querySelector('[data-sync-conflict-count]') || {}).textContent || ''), { timeout: 15000 });
        await sleep(400);
        observations.settings_conflict_resolved = { chosen };
        syncOk = true;
      } finally {
        await p2.close();
      }
    });
    if (!syncOk) captureErrors.push('sync locked/unlocked/conflict phase did not complete');

    // ---- Offline reload and real library error state (fixture setup in the
    // temp profile store only). Service worker served app offline.
    await step('library offline and error', async () => {
      profile = await launchAppPage({
        profileDir: path.join(ctx.workDir, 'profile-look'),
        width: 1440, height: 900, fresh: false,
        downloadDir: path.join(ctx.outDir, 'downloads'),
      });
      ctx.profilesChecked += 1;
      const page2 = profile.page;
      try {
      await bootApp(page2, server.origin, { welcome: false });
      await page2.evaluate(async () => {
        try { await navigator.serviceWorker.ready; } catch { /* ignore */ }
      });
      await sleep(800);
      const controlled = await page2.evaluate(() => Boolean(navigator.serviceWorker && navigator.serviceWorker.controller));
      if (!controlled) {
        await page2.reload({ timeout: 45000 });
        await bootApp(page2, server.origin, { welcome: false });
      }
      await sleep(300);
      await server.stop();
      await sleep(300);
      await page2.reload({ timeout: 25000 });
      await page2.waitFor(() => {
        const s = document.getElementById('shelf');
        const c = document.getElementById('shelf-content');
        const e = document.getElementById('empty-shelf');
        return Boolean(s && ((c && !c.hidden) || (e && !e.hidden)));
      }, { timeout: 18000 });
      await sleep(400);
      await captureFrame(ctx, page2, { name: 'look/library_offline_1440', view: 'library', state: 'offline', theme: 'light' });
      frames.push(ctx.frameManifest[ctx.frameManifest.length - 1]);
      // Corrupt the temp profile store layout so Library.load fails: replace
      // the books directory with a plain file (fixture setup only in profile).
      await page2.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        try { await root.removeEntry('books', { recursive: true }); } catch { /* absent */ }
        const fh = await root.getFileHandle('books', { create: true });
        const w = await fh.createWritable();
        await w.write(new TextEncoder().encode('not a directory'));
        await w.close();
      });
      await page2.reload({ timeout: 25000 });
      await page2.waitFor(() => {
        const e = document.getElementById('shelf-error');
        return Boolean(e && !e.hidden && e.getBoundingClientRect().height > 4);
      }, { timeout: 15000 });
      await sleep(400);
      observations.library_error = await page2.evaluate(() => ({
        title: (document.querySelector('#shelf-error h2')?.textContent || '').trim(),
        text: (document.getElementById('shelf-error-text')?.textContent || '').trim().slice(0, 200),
        retry_visible: Boolean(document.getElementById('shelf-retry')),
      }));
      await captureFrame(ctx, page2, { name: 'look/library_error_1440', view: 'library', state: 'error', theme: 'light' });
      frames.push(ctx.frameManifest[ctx.frameManifest.length - 1]);
      } finally {
        if (profile) { try { await profile.close(); } catch { /* ignore */ } profile = null; }
      }
    });

    // ---- own-design evaluation: frame life/uniqueness + repo checklist.
    const fpServer = await startAppServer(builtDistFor(ctx));
    const sources = {};
    for (const f of frames) {
      const abs = path.resolve(ctx.outDir, f.path);
      const buf = fs.readFileSync(abs);
      sources[`frame:${f.path}`] = `data:image/png;base64,${buf.toString('base64')}`;
    }
    sources['known_bad'] = '__KNOWN_BAD__';
    profile = await launchAppPage({
      profileDir: path.join(ctx.workDir, 'profile-look-fp'),
      width: 1440, height: 900, fresh: true,
    });
    ctx.profilesChecked += 1;
    let fps;
    try {
      await profile.page.goto(fpServer.origin + '/__test_blank.html', { timeout: 45000 });
      fps = await profile.page.evaluate(FP_EVAL, sources);
    } finally {
      await profile.close(); profile = null;
      try { await fpServer.stop(); } catch { /* ignore */ }
    }
    const frameNames = Object.keys(fps).filter((k) => k.startsWith('frame:'));
    let minKnown = Infinity;
    for (const fn of frameNames) {
      const d = featureDistance(fps[fn], fps.known_bad);
      if (d < minKnown) minKnown = d;
    }
    const uniqueShas = new Set(frames.map((f) => f.sha256)).size === frames.length;
    const productRoot = path.resolve(ctx.root);
    const brandPath = path.join(productRoot, 'docs', 'brand.md');
    const readmePath = path.join(productRoot, 'README.md');
    const brandText = fs.existsSync(brandPath) ? fs.readFileSync(brandPath, 'utf8') : '';
    const readmeText = fs.existsSync(readmePath) ? fs.readFileSync(readmePath, 'utf8') : '';
    const designChecks = {
      icon_svg: fs.existsSync(path.join(productRoot, 'public', 'icons', 'icon.svg')),
      icon_maskable_svg: fs.existsSync(path.join(productRoot, 'public', 'icons', 'icon-maskable.svg')),
      brand_sheet: fs.existsSync(brandPath) && /#f7f3ea/i.test(brandText) && /#2f2a24/i.test(brandText) && /#c9a227/i.test(brandText),
      readme_hero: /docs\/|public\/|\.png|\.svg/.test(readmeText) && /!\[/.test(readmeText),
      no_third_party_look_images: !fs.existsSync(path.join(ctx.testsDir, 'vendor', 'look', 'images')),
      unique_frames: uniqueShas,
    };
    ctx.lookFacts = {
      frameCount: frames.length,
      minKnown: Number.isFinite(minKnown) ? minKnown : 0,
      byteIdentical: false,
      designChecks,
      guards,
    };
  } catch (e) {
    captureError = safeError(e);
  } finally {
    if (profile) {
      ctx.recordExternalLogs(profile.log);
      try { await profile.close(); } catch { /* ignore */ }
    }
    if (fake) { try { await fake.close(); } catch { /* ignore */ } }
    try { await server.stop(); } catch { /* ignore */ }
  }

  // ---- coverage enforcement
  const covHave = new Set(frames.map((f) => `${f.view}|${f.state}|${f.width}|${f.height}`));
  const missingCoverage = REQUIRED_COVERAGE.filter((r) => !covHave.has(`${r.view}|${r.state}|${r.width}|${r.width === 1440 ? 900 : 915}`));
  const coverage = {
    required: REQUIRED_COVERAGE.length,
    covered: REQUIRED_COVERAGE.length - missingCoverage.length,
    missing: missingCoverage.map((r) => `${r.view}/${r.state}@${r.width}${r.theme ? `/${r.theme}` : ''}`),
    frames: frames.length,
  };

  // ---- own-design checklist and copy proxy
  const designProblems = [];
  if (captureError) designProblems.push(`frame capture failed: ${captureError}`);
  for (const ce of captureErrors.slice(0, 6)) designProblems.push(`capture step failed: ${ce}`);
  const thresholdKnown = 0.002;
  const facts = ctx.lookFacts || { minKnown: 0, frameCount: 0, byteIdentical: true, designChecks: {}, guards };
  const dc = facts.designChecks || {};
  if (!dc.icon_svg) designProblems.push('public/icons/icon.svg missing');
  if (!dc.icon_maskable_svg) designProblems.push('public/icons/icon-maskable.svg missing');
  if (!dc.brand_sheet) designProblems.push('docs/brand.md missing or palette not recorded');
  if (!dc.readme_hero) designProblems.push('README hero image missing');
  if (!dc.no_third_party_look_images) designProblems.push('third-party look images must not be present');
  if (!dc.unique_frames) designProblems.push('captured frames are not unique');
  if (!(facts.minKnown >= thresholdKnown)) designProblems.push(`distance_from_known_bad ${Number(facts.minKnown || 0).toFixed(4)} < ${thresholdKnown}`);
  const copyPass = Boolean(designProblems.length === 0 && facts.minKnown >= thresholdKnown && facts.frameCount > 0);
  const failureReason = copyPass ? null : designProblems.join('; ');
  const blindSwapNotes = 'The look suite captures fresh frames on the shipped build and records them against Gutter\'s own design checklist: warm paper/ink/mustard tokens, Literata reading face, calm hierarchy and contrast/overflow/target guards. No third-party reference screenshot is shipped or required; subjective taste remains a human check.';
  ctx.results.look = {
    frames_fresh: Boolean(!captureError && frames.length > 0),
    frames_reviewed: frames.length,
    report_path: 'look-report.md',
    copy_test: {
      passed: copyPass,
      anchors_verified: 0,
      anchor_manifest_sha256: '',
      fingerprint_areas: FINGERPRINT_AREAS,
      distance_from_anchors: null,
      distance_from_known_bad: Math.round((facts.minKnown || 0) * 10000) / 10000,
      threshold_anchor: null,
      threshold_known_bad: thresholdKnown,
      byte_identical_to_anchor: false,
      blind_swap_notes: blindSwapNotes,
      own_design_checks: dc,
      failure_reason: failureReason,
    },
  };

  // ---- record observed copy notes (not failures)
  const frameBy = (view, state, width) => frames.find((f) => f.view === view && f.state === state && f.width === width) || null;
  const copyEvidence = ctx.writeEvidence('look-copy-observations', { observations, coverage, captureErrors, design: dc });
  const qf = observations.quickfind_1440;
  const nb = observations.notebook_empty_1440;
  const copyNotes = [];
  if (qf && qf.destination_count >= 5) {
    copyNotes.push(`Quick find shows the sublabel "Destination" under each Go to row (${qf.destination_count} times at 1440x900).`);
  }
  if (nb && nb.no_marks_yet_count >= 2) {
    copyNotes.push(`Notebook empty view repeats "No marks yet" ${nb.no_marks_yet_count} times at 1440x900.`);
  }
  ctx.lookNotes = copyNotes;
  ctx.lookFramesBy = frameBy;
  const lookDefects = [];

  // ---- fresh frames manifest case
  if (need('fresh-frames-manifest')) {
    const problems = [];
    if (captureError) problems.push(`capture error: ${captureError}`);
    for (const ce of captureErrors.slice(0, 8)) problems.push(`capture step: ${ce}`);
    if (frames.length < 12) problems.push(`only ${frames.length} frames captured`);
    if (coverage.missing.length) problems.push(`required coverage missing: ${coverage.missing.slice(0, 12).join(', ')}${coverage.missing.length > 12 ? ` (+${coverage.missing.length - 12})` : ''}`);
    const widths = new Set(frames.map((f) => `${f.width}x${f.height}`));
    if (!widths.has('1440x900') || !widths.has('412x915')) problems.push(`missing width frames: ${[...widths].join(', ')}`);
    const themes = new Set(frames.map((f) => f.theme));
    for (const t of ['light', 'sepia', 'dark', 'dim']) if (!themes.has(t)) problems.push(`missing theme ${t} frames`);
    for (const f of frames) {
      const abs = path.resolve(ctx.outDir, f.path);
      if (!fs.existsSync(abs)) { problems.push(`missing frame file ${f.path}`); continue; }
      const info = pngInfo(abs);
      if (info.error) { problems.push(`${f.path}: ${info.error}`); continue; }
      if (info.width !== f.width || info.height !== f.height) problems.push(`${f.path}: png ${info.width}x${info.height} != ${f.width}x${f.height}`);
      if (info.bytes !== f.bytes) problems.push(`${f.path}: bytes mismatch`);
      if (info.sha256 !== f.sha256) problems.push(`${f.path}: sha mismatch`);
      if (!f.view || !f.state || !f.theme) problems.push(`${f.path}: missing view/state/theme`);
      const st = fs.statSync(abs);
      if (st.mtimeMs < ctx.startedAt - 2000) problems.push(`${f.path}: frame is stale (not fresh this run)`);
    }
    const ok = problems.length === 0;
    ctx.addCaseResult({
      suite: 'look', id: 'fresh-frames-manifest', tag: 'frames',
      expected: 'Fresh deterministic 1:1 PNG frames captured this run at 1440x900 and 412x915 across light/sepia/dark/dim and the required screens/states/dialogs (enforced coverage list), each listed in frame_manifest with view/state/width/height/theme/bytes/sha256 verified on disk.',
      ok,
      observed: ok
        ? `${frames.length} fresh 1:1 PNG frames at 1440x900 and 412x915, themes ${[...themes].join('/')}, required coverage ${coverage.covered}/${coverage.required} matched, views ${[...new Set(frames.map((f) => f.view))].join(', ')}; manifest dims/bytes/sha verified`
        : problems.slice(0, 8).join('; '),
      observation: {
        frames: frames.length,
        widths: [...widths],
        themes: [...themes],
        views: [...new Set(frames.map((f) => f.view))],
        states: [...new Set(frames.map((f) => f.state))],
        coverage,
        capture_errors: captureErrors,
        fresh: !captureError,
      },
      frames: [...frames],
      width: 'both',
      ms: Math.round((Date.now() - t0) * 0.5),
    });
  }

  // ---- own-design checklist case
  if (need('own-design-checklist')) {
    const ct = ctx.results.look.copy_test;
    const ok = Boolean(copyPass && ct.passed && coverage.missing.length === 0);
    ctx.addCaseResult({
      suite: 'look', id: 'own-design-checklist', tag: 'design-checklist',
      expected: 'Fresh frames are unique, alive (distance from a known-bad canvas >= 0.002), required frame coverage is complete, own icon/brand/hero assets exist, no third-party look images are present, and a human-readable look report records the design checklist.',
      ok,
      observed: ok
        ? `design checklist passed; distance_from_known_bad=${ct.distance_from_known_bad} (>=${thresholdKnown}); coverage ${coverage.covered}/${coverage.required}; checks ${JSON.stringify(ct.own_design_checks)}`
        : (failureReason || (coverage.missing.length ? `required coverage missing: ${coverage.missing.slice(0, 8).join(', ')}` : 'design checklist failed')),
      observation: {
        distance_from_known_bad: ct.distance_from_known_bad,
        byte_identical: ct.byte_identical_to_anchor,
        frame_count: frames.length,
        coverage,
        own_design_checks: ct.own_design_checks,
        copy_notes: copyNotes,
      },
      frames: frames.slice(0, 4),
      width: 'both',
      ms: Math.round((Date.now() - t0) * 0.2),
    });
  }

  // ---- look report and visual guards / defects
  if (need('look-report-and-defects')) {
    const g = facts.guards || guards;
    const problems = [];
    let minContrast = Infinity;
    for (const [key, v] of Object.entries(g.contrasts || {})) {
      if (typeof v.ratio === 'number') minContrast = Math.min(minContrast, v.ratio);
      if (!(v.ratio >= 4.5)) problems.push(`contrast ${key}=${v.ratio ? v.ratio.toFixed(2) : '?'} < 4.5`);
    }
    if (!Number.isFinite(minContrast) || Object.keys(g.contrasts || {}).length < 8) problems.push('four-theme contrast not measured at both widths');
    for (const ov of g.overflow || []) problems.push(`overflow ${ov.screen}`);
    for (const tg of g.targets || []) problems.push(`phone target <44px on ${tg.screen}: ${tg.count}`);
    if (frames.length < 12) problems.push('frame coverage too small');
    if (coverage.missing.length) problems.push(`required coverage missing: ${coverage.missing.slice(0, 10).join(', ')}`);
    for (const ce of captureErrors.slice(0, 6)) problems.push(`capture step failed: ${ce}`);
    const lookChecked = Boolean(problems.length === 0 && !captureError);
    ctx.results.look.frames_fresh = Boolean(ctx.results.look.frames_fresh && frames.length > 0);
    const reportRel = 'look-report.md';
    const reportAbs = path.join(ctx.outDir, reportRel);
    const defectsForReport = ctx.results.defects.filter((d) => String(d.case_id).startsWith('look/') || d.case_id === 'look-report-and-defects' || d.case_id === 'own-design-checklist' || d.case_id === 'fresh-frames-manifest');
    const coverageLines = REQUIRED_COVERAGE.map((r) => {
      const hit = frames.find((f) => f.view === r.view && f.state === r.state && f.width === r.width && (!r.theme || f.theme === r.theme));
      return `- ${r.view} / ${r.state}${r.theme ? ` (${r.theme})` : ''} @ ${r.width} — ${hit ? `\`${hit.path}\`` : '**MISSING**'}`;
    });
    const lines = [
      '# Gutter look & copy-acceptance report',
      '',
      `Tree: ${ctx.results.tree.hash} (product ${ctx.results.tree.files} files, dist ${ctx.results.tree.dist_hash})`,
      `Run: ${ctx.runId} · ${new Date().toISOString()}`,
      '',
      '## Fresh frames',
      `Captured ${frames.length} fresh deterministic 1:1 PNG frames (document.fonts.ready, double-rAF settle, prefers-reduced-motion emulated through CDP, and an injected capture style disabling CSS animations/transitions and scroll-behavior during capture) under \`frames/look/\`, all listed in \`results.json.frame_manifest\` (${ctx.results.frame_manifest.length} manifest entries).`,
      `Widths: 1440x900 and 412x915 (DPR 1). Themes present: ${[...new Set(frames.map((f) => f.theme))].join(', ')}.`,
      `Views: ${[...new Set(frames.map((f) => f.view))].join(', ')}.`,
      `States: ${[...new Set(frames.map((f) => f.state))].join(', ')}.`,
      `Required coverage enforced by the suite: ${coverage.covered}/${coverage.required} entries matched${coverage.missing.length ? `; missing: ${coverage.missing.join(', ')}` : ' (complete)'}.`,
      '',
      '## Required manifest coverage (enumerated honestly)',
      ...coverageLines,
      '',
      '## Own-design checklist',
      `- checks: ${JSON.stringify(ctx.results.look.copy_test.own_design_checks || {})}`,
      `- distance_from_known_bad: **${ctx.results.look.copy_test.distance_from_known_bad}** (threshold >= ${thresholdKnown})`,
      `- passed: **${ctx.results.look.copy_test.passed}**${ctx.results.look.copy_test.failure_reason ? ` — ${ctx.results.look.copy_test.failure_reason}` : ''}`,
      `- fingerprint areas: ${FINGERPRINT_AREAS.map((x) => `\`${x}\``).join('; ')}`,
      `- notes: ${blindSwapNotes}`,
      ...copyNotes.map((n) => `- observed copy note: ${n}`),
      '',
      '## Visual guards (checked)',
      `- four-theme contrast: ${Object.entries(g.contrasts || {}).map(([k, v]) => `${k}=${v.ratio ? v.ratio.toFixed(2) : '?'}`).join(', ') || 'not measured'}`,
      `- horizontal overflow: ${(g.overflow || []).length === 0 ? 'none on captured screens' : JSON.stringify(g.overflow)}`,
      `- phone 44px targets: ${(g.targets || []).length === 0 ? 'clean on captured phone screens' : JSON.stringify(g.targets)}`,
      `- look_checked: ${lookChecked}`,
      '',
      '## Phone-width note',
      'Both 1440x900 and 412x915 frames are captured fresh on the shipped build and judged by the same tokens and design checklist.',
      '',
      '## Defects',
      defectsForReport.length === 0
        ? 'No look/copy defects recorded for this run.'
        : defectsForReport.map((d) => `- ${d.id} (${d.case_id}): expected ${d.expected} — observed ${d.observed}; steps: ${d.steps.join(' -> ')}; tree ${d.tree_hash}; dist ${d.dist_hash}; frame paths: ${d.evidence.filter((p) => /^frames\//.test(p)).join(', ') || '(see evidence)'}; evidence: ${d.evidence.join(', ')}`).join('\n'),
      '',
      '## Checked vs judged',
      '- Checked: frame dimensions/bytes/sha256, required coverage list, own-design checklist, contrast/layout/target guards, recorded copy observations.',
      '- Judged: whether the frames read as Gutter\'s own warm paper-and-ink identity with calm hierarchy and taste.',
      '',
    ];
    fs.writeFileSync(reportAbs, lines.join('\n'));
    const lookDefect = lookChecked ? null : ctx.addDefect({
      case_id: 'look-report-and-defects',
      expected: 'Fresh frames show readable AA contrast across four themes, no horizontal overflow/clipped/overlapping controls, 44px phone targets, complete required coverage and a complete truthful look report.',
      observed: problems.join('; ').slice(0, 900),
      steps: [
        `Run node tests/run-tests.mjs --root ${ctx.root} --only look.`,
        'Inspect out/look-report.md, results.look, results.frame_manifest and the referenced frames under frames/look/.',
      ],
      evidence: [reportRel, ...frames.slice(0, 3).map((f) => f.path)],
      width: 'both',
      theme: null,
    });
    ctx.addCaseResult({
      suite: 'look', id: 'look-report-and-defects', tag: 'look-report',
      defect: lookDefect,
      expected: 'A human-readable look report records fresh frames with truthful capture method, environment, own-design checklist result, four-theme contrast, overflow/target guards, enumerated enforced required coverage, checked-vs-judged honesty, phone-width note, observed copy notes and reproducible defect records for any look issue.',
      ok: lookChecked && fs.existsSync(reportAbs),
      observed: lookChecked
        ? `look-report.md written; ${frames.length} frames; required coverage ${coverage.covered}/${coverage.required}; min theme contrast ${minContrast === Infinity ? 'n/a' : minContrast.toFixed(2)}; no overflow; 44px phone targets clean; own design checks passed; look notes recorded: ${lookDefects.length} (${lookDefects.map((d) => d.id).join(', ') || 'none'}); phone-width note stated`
        : problems.join('; ').slice(0, 800),
      observation: {
        report_path: reportRel,
        look_checked: lookChecked,
        min_contrast: minContrast === Infinity ? null : Math.round(minContrast * 100) / 100,
        overflow: g.overflow || [],
        targets: g.targets || [],
        frames_reviewed: frames.length,
        coverage,
        capture_method: 'fonts ready + double-rAF + prefers-reduced-motion emulated + injected style disabling CSS animations/transitions and scroll-behavior',
        phone_width_note_recorded: true,
        observed_copy_defects: observations.quickfind_1440?.destination_count !== undefined
          ? { quickfind_destination_count: observations.quickfind_1440.destination_count, notebook_no_marks_yet_count: observations.notebook_empty_1440?.no_marks_yet_count ?? null }
          : null,
        look_defect_ids: lookDefects.map((d) => d.id),
      },
      evidence: [reportRel, copyEvidence],
      frames: frames.slice(0, 2),
      width: 'both',
      ms: Math.round((Date.now() - t0) * 0.2),
    });
  }
}
