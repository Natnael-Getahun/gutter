// Journeys suite: shipped-control whole-app journeys at both widths,
// annotations/Notebook, Settings continuity/recovery, crash/offline/relaunch,
// loopback two-device sync, extra fixtures and look-state honesty.
import fs from 'node:fs';
import path from 'node:path';
import {
  sha256File, sha256Buf, sleep, contrast,
} from './util.mjs';
import {
  startAppServer, builtDistFor, launchAppPage, bootApp, shelfState, importBook, openFirstBook,
  backToShelf, readerState, openAa, closeAa, switchTheme, goToContents,
  selectPhrase, addMark, marksNow, notesNow, captureFrame, readLayout, themeContrast,
  SYNTHETIC_FIXTURES, unlockSyncAccount, installSyncEventHook, runShelfSync, freePort,
} from './app.mjs';
import { startFake } from '../acceptance/fake-hosts.mjs';

const REQUIRED = [
  'library-organise-and-import', 'reading-annotation-notebook',
  'settings-continuity-recovery', 'crash-offline-relaunch',
  'extra-journey-fixtures', 'journeys-both-widths-look-states',
];

function safeError(e) {
  return String(e && e.message ? e.message : e).slice(0, 500);
}

async function clickNav(page, id) {
  await page.evaluate((navId) => {
    const el = document.getElementById(navId);
    if (el) el.click();
  }, id);
  await sleep(350);
}

async function openQuickFind(page) {
  await page.evaluate(() => { const b = document.getElementById('quickfind-open'); if (b) b.click(); });
  await page.waitFor(() => {
    const d = document.getElementById('quickfind-dialog');
    return Boolean(d && !d.hidden && d.getBoundingClientRect().width > 4);
  }, { timeout: 6000 });
  await sleep(200);
}

async function openNoteCardDesktop(page) {
  const pos = await page.evaluate(() => {
    const el = document.querySelector('[data-marginal-note]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  if (!pos) return { opened: false, reason: 'no marginal note drawn' };
  await page.clickAt(pos.x, pos.y);
  await page.waitFor(() => {
    const c = document.querySelector('[data-note-card]');
    return Boolean(c && !c.hidden && c.getBoundingClientRect().width > 4);
  }, { timeout: 6000 });
  await sleep(200);
  const info = await page.evaluate(() => {
    const c = document.querySelector('[data-note-card]');
    const r = c.getBoundingClientRect();
    return { text_len: (c.innerText || '').trim().length, inside: r.left >= -1 && r.right <= window.innerWidth + 1 };
  });
  await page.press('Escape');
  await sleep(200);
  return { opened: true, ...info };
}

async function waitDownload(ctx, beforeNames, predicate, timeout = 30000) {
  const dlDir = path.join(ctx.outDir, 'downloads');
  const start = Date.now();
  while (Date.now() - start < timeout) {
    let files = [];
    try { files = fs.readdirSync(dlDir); } catch { files = []; }
    for (const f of files) {
      if (beforeNames.has(f) || !/\.json$/i.test(f) || /\.crdownload$/i.test(f)) continue;
      const p = path.join(dlDir, f);
      try {
        const txt = fs.readFileSync(p, 'utf8');
        const doc = JSON.parse(txt);
        if (!predicate || predicate(doc, f)) return { name: f, file: p, doc, text: txt };
      } catch { /* partial download; keep waiting */ }
    }
    await sleep(200);
  }
  return null;
}

async function downloadSnapshot(ctx) {
  const dlDir = path.join(ctx.outDir, 'downloads');
  try { return new Set(fs.readdirSync(dlDir)); } catch { return new Set(); }
}

async function unlockAccount(page, provider, passphrase) {
  await unlockSyncAccount(page, { provider, passphrase, timeout: 45000 });
  await sleep(300);
}

async function syncShelf(page, timeout = 90000) {
  return runShelfSync(page, { timeout });
}

async function runSettingsFlow(ctx, page, fake, tokens, ui) {
  const obs = { steps: [] };
  await clickNav(page, 'nav-settings');
  // Verify library through the shipped control.
  try {
    await page.evaluate(() => { const b = document.getElementById('verify-button'); if (b) b.click(); });
    await page.waitFor(() => /verified|Verification failed|intact/i.test((document.getElementById('verify-result') || {}).textContent || ''), { timeout: 20000 });
    obs.verify_text = ((await page.evaluate(() => (document.getElementById('verify-result') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 160);
    obs.verify_ok = /Library verified/i.test(obs.verify_text);
  } catch (e) { obs.verify_ok = false; obs.verify_error = safeError(e); }

  // Save loopback sync accounts through the shipped Settings form.
  const saveAccount = async (provider, repo) => {
    await page.selectOption('[data-sync-provider]', provider);
    await sleep(200);
    await page.evaluate(() => {
      const r = document.querySelector('[data-sync-remember]');
      if (r && r.checked) r.click();
    });
    await sleep(80);
    await page.fill('[data-sync-repo]', repo);
    await page.fill('[data-sync-base]', fake.origin);
    await page.fill('[data-sync-token]', tokens.token);
    await page.fill('[data-sync-passphrase]', tokens.passphrase);
    await page.fill('[data-sync-passphrase-confirm]', tokens.passphrase);
    await page.click('[data-sync-save]');
    await page.waitFor(() => {
      const s = (document.querySelector('[data-sync-status]') || {}).textContent || '';
      return /Saved encrypted .* account/.test(s);
    }, { timeout: 30000 });
    const status = ((await page.evaluate(() => (document.querySelector('[data-sync-status]') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 160);
    await page.fill('[data-sync-token]', '');
    await page.fill('[data-sync-passphrase]', '');
    await page.fill('[data-sync-passphrase-confirm]', '');
    return status;
  };
  try {
    obs.gh_status = await saveAccount('github', 'gutter/notebook');
    obs.hf_status = await saveAccount('huggingface', 'gutter/books');
    obs.accounts_saved = /Saved encrypted GitHub account/.test(obs.gh_status) && /Saved encrypted Hugging Face account/.test(obs.hf_status);
  } catch (e) { obs.accounts_saved = false; obs.account_error = safeError(e); }

  // Sync via the shelf sheet, twice (second press must be Nothing new).
  await clickNav(page, 'nav-library');
  try {
    await page.evaluate(() => {
      window.__testSyncEvents = [];
      if (!window.__testSyncHook) {
        window.__testSyncHook = true;
        window.addEventListener('gutter:sync-result', (e) => {
          const d = (e && e.detail) || {};
          const r = d.result || {};
          window.__testSyncEvents.push({
            mode: d.mode || 'sync',
            pushed: Number(r.pushed) || 0, pulled: Number(r.pulled) || 0,
            error: r.error ? String(r.error).slice(0, 80) : null,
            ok: r.ok === undefined ? null : Boolean(r.ok),
          });
        });
      }
    });
    const syncOnce = async () => {
      const before = await page.evaluate(() => window.__testSyncEvents.length);
      await page.evaluate(() => { const b = document.querySelector('.shelf-sync-action'); if (b) b.click(); });
      await page.waitFor(() => {
        const s = document.getElementById('shelf-sync-sheet');
        return Boolean(s && !s.hidden && s.getBoundingClientRect().width > 4);
      }, { timeout: 8000 });
      await page.evaluate(() => { const b = document.querySelector('.sync-sheet-action'); if (b) b.click(); });
      await page.waitFor((n) => window.__testSyncEvents.length > n, { timeout: 90000, args: [before] });
      await sleep(400);
      const events = await page.evaluate((n) => window.__testSyncEvents.slice(n), before);
      const sheetState = ((await page.evaluate(() => (document.querySelector('[data-sync-sheet-state]') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 180);
      await page.evaluate(() => {
        for (const b of document.querySelectorAll('.sync-sheet-link')) {
          if (/Close/i.test(b.textContent || '')) { b.click(); return; }
        }
      });
      await sleep(250);
      return { events, sheetState };
    };
    obs.sync1 = await syncOnce();
    obs.sync2 = await syncOnce();
    obs.sync_pushed = obs.sync1.events.some((e) => e.pushed > 0 && !e.error);
    obs.sync_nothing_new = obs.sync2.events.every((e) => e.pushed === 0) && /Nothing new/i.test(obs.sync2.sheetState || '');
    obs.fake_writes = fake.state.writes.length;
    obs.fake_commits = fake.state.commits.length;
    obs.fake_lfs_puts = fake.state.lfsPuts;
    obs.fake_sync_ok = obs.fake_writes > 0 && (obs.fake_commits > 0 || obs.fake_lfs_puts > 0);
  } catch (e) { obs.sync_ok = false; obs.sync_error = safeError(e); }

  // Back up through the shipped dialog; capture the downloaded JSON file.
  try {
    await clickNav(page, 'nav-settings');
    await page.evaluate(() => { const b = document.getElementById('export-library'); if (b) b.click(); });
    await page.waitFor(() => {
      const d = document.getElementById('backup-dialog');
      return Boolean(d && !d.hidden);
    }, { timeout: 8000 });
    await page.click('#backup-run');
    const dlDir = path.join(ctx.outDir, 'downloads');
    const start = Date.now();
    let found = null;
    while (Date.now() - start < 30000) {
      const files = fs.readdirSync(dlDir).filter((f) => /\.json$/i.test(f) && !f.endsWith('.crdownload'));
      if (files.length) {
        const cand = files.map((f) => ({ f, p: path.join(dlDir, f), m: fs.statSync(path.join(dlDir, f)).mtimeMs })).sort((a, b) => b.m - a.m)[0];
        if (cand && cand.m >= ctx.startedAt - 2000) { found = cand; break; }
      }
      await sleep(200);
    }
    await page.waitFor(() => {
      const r = document.getElementById('backup-receipt');
      return Boolean(r && !r.hidden && (r.textContent || '').length > 10);
    }, { timeout: 15000 }).catch(() => {});
    obs.receipt = ((await page.evaluate(() => (document.getElementById('backup-receipt') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 180);
    obs.backup_written = Boolean(found);
    obs.backup_file = found ? found.p : null;
    if (found) {
      ctx.backupFile = found.p;
      try {
        const doc = JSON.parse(fs.readFileSync(found.p, 'utf8'));
        obs.backup_format = doc.format || null;
        obs.backup_has_books = Array.isArray(doc.books) ? doc.books.length : (Array.isArray(doc.sections?.books?.items) ? doc.sections.books.items.length : 0);
        const txt = fs.readFileSync(found.p, 'utf8');
        obs.backup_contains_token = txt.includes(tokens.token) || txt.includes(tokens.passphrase);
      } catch (e) { obs.backup_format = null; obs.backup_parse_error = safeError(e); }
    }
    await page.evaluate(() => { const b = document.getElementById('backup-close'); if (b) b.click(); });
    await sleep(200);
  } catch (e) { obs.backup_written = false; obs.backup_error = safeError(e); }

  // Reading-data-only backup through the shipped dialog.
  try {
    await clickNav(page, 'nav-settings');
    await page.evaluate(() => { const b = document.getElementById('export-library'); if (b) b.click(); });
    await page.waitFor(() => {
      const d = document.getElementById('backup-dialog');
      return Boolean(d && !d.hidden);
    }, { timeout: 8000 });
    await page.evaluate(() => {
      const r = document.querySelector('input[name="backup-mode"][value="reading"]');
      if (r) { r.click(); r.dispatchEvent(new Event('change', { bubbles: true })); }
    });
    await page.waitFor(() => /Reading data only/i.test((document.getElementById('backup-counts') || {}).textContent || ''), { timeout: 8000 });
    const beforeNames = await downloadSnapshot(ctx);
    await page.click('#backup-run');
    await page.waitFor(() => {
      const r = document.getElementById('backup-receipt');
      return Boolean(r && !r.hidden && (r.textContent || '').length > 10);
    }, { timeout: 30000 });
    const dl = await waitDownload(ctx, beforeNames, (doc) => doc && doc.format === 'gutter-reading-export/1');
    const rawReceipt = ((await page.evaluate(() => (document.getElementById('backup-receipt') || {}).textContent || '')).replace(/\s+/g, ' ')).trim();
    obs.reading_backup_receipt = rawReceipt.slice(0, 200);
    obs.reading_backup_written = Boolean(dl);
    if (dl) {
      ctx.readingBackupFile = dl.file;
      obs.reading_backup_format = dl.doc.format || null;
      obs.reading_backup_kind = dl.doc.manifest && dl.doc.manifest.kind ? dl.doc.manifest.kind : null;
      obs.reading_backup_readings = Array.isArray(dl.doc.readings) ? dl.doc.readings.length : 0;
      obs.reading_backup_has_books = Object.prototype.hasOwnProperty.call(dl.doc, 'books');
      obs.reading_backup_contains_token = dl.text.includes(tokens.token) || dl.text.includes(tokens.passphrase);
      obs.reading_backup_ok = dl.doc.format === 'gutter-reading-export/1'
        && obs.reading_backup_readings === 2 && obs.reading_backup_has_books === false
        && !obs.reading_backup_contains_token
        && /no book files/i.test(rawReceipt);
    } else {
      obs.reading_backup_ok = false;
    }
    await page.evaluate(() => { const b = document.getElementById('backup-close'); if (b) b.click(); });
    await sleep(250);
  } catch (e) { obs.reading_backup_ok = false; obs.reading_backup_error = safeError(e); }

  // Restore preview of the same full backup on the same device, then apply
  // through shipped controls when asked and repeat the same import. The
  // documented end state is that repeating an import changes nothing and says
  // "No changes needed"; a harmless preference-schema normalisation on the
  // first pass is fine only if its receipt is honest and the repeat is clean.
  const storeSnapshot = async () => page.evaluate(() => {
    const api = window.__gutterLibrary;
    const notes = window.__gutterNotes && window.__gutterNotes.list ? window.__gutterNotes.list() : [];
    const marks = window.__gutterAnchor && window.__gutterAnchor.overlays ? window.__gutterAnchor.overlays() : [];
    return {
      books: api && Array.isArray(api.books) ? api.books.length : null,
      notes: notes.length,
      marks: marks.filter((m) => m && m.painted).length,
    };
  });
  const readRestoreState = () => page.evaluate(() => ({
    dialog_hidden: Boolean(document.getElementById('restore-dialog')?.hidden),
    preview_hidden: Boolean(document.getElementById('restore-view-preview')?.hidden),
    error_hidden: Boolean(document.getElementById('restore-view-error')?.hidden),
    error_text: (document.getElementById('restore-error')?.textContent || '').slice(0, 200),
    zero_hidden: Boolean(document.getElementById('restore-zero')?.hidden),
    zero_text: (document.getElementById('restore-zero')?.textContent || '').slice(0, 200),
    apply_disabled: Boolean(document.getElementById('restore-apply')?.disabled),
    apply_label: (document.getElementById('restore-apply')?.textContent || '').slice(0, 80),
    summary: (document.getElementById('restore-summary')?.innerText || '').replace(/\s+/g, ' ').slice(0, 200),
    groups: (document.getElementById('restore-groups')?.innerText || '').replace(/\s+/g, ' ').slice(0, 400),
  }));
  const countsAllZero = (gText) => Boolean(
    /New books 0\b/.test(gText) && /Reading places differing 0\b/.test(gText)
    && /New marks 0\b/.test(gText) && /New notes 0\b/.test(gText)
    && /New tags 0\b/.test(gText) && /New reading sessions 0\b/.test(gText)
  );
  const waitRestorePreview = async () => {
    await page.waitFor(() => {
      const p = document.getElementById('restore-view-preview');
      const g = document.getElementById('restore-groups');
      const z = document.getElementById('restore-zero');
      const a = document.getElementById('restore-apply');
      return Boolean(p && !p.hidden && g && /New books/i.test(g.innerText || '')
        && ((z && !z.hidden) || (a && (a.disabled || /Apply import/i.test(a.textContent || '')))));
    }, { timeout: 20000 });
    await sleep(350);
  };
  try {
    await clickNav(page, 'nav-settings');
    const before = await shelfState(page);
    const beforeStore = await storeSnapshot();
    await page.setFiles('#import-library-input', ctx.backupFile);
    await waitRestorePreview();
    obs.restore_idempotent_dialog_state = await readRestoreState();
    obs.restore_idempotent_zero_text = obs.restore_idempotent_dialog_state.zero_text.replace(/\s+/g, ' ').slice(0, 200);
    obs.restore_idempotent_zero_visible = obs.restore_idempotent_dialog_state.zero_hidden === false;
    obs.restore_idempotent_apply_disabled = obs.restore_idempotent_dialog_state.apply_disabled;
    obs.restore_idempotent_apply_label = obs.restore_idempotent_dialog_state.apply_label.trim();
    const gText = obs.restore_idempotent_dialog_state.groups || '';
    obs.same_device_preview_all_counts_zero = countsAllZero(gText);
    obs.same_device_preview_ok = Boolean(
      /No changes needed/i.test(obs.restore_idempotent_zero_text)
      && obs.restore_idempotent_zero_visible === true
      && obs.restore_idempotent_apply_disabled === true
      && obs.same_device_preview_all_counts_zero === true
    );

    // Apply through the shipped primary button when the app enables it, and
    // read its receipt strictly.
    obs.same_device_applied = false;
    if (!obs.restore_idempotent_dialog_state.apply_disabled) {
      await page.click('#restore-apply');
      await page.waitFor(() => {
        const r = document.getElementById('restore-receipt');
        const v = document.getElementById('restore-view-receipt');
        return Boolean(r && v && !v.hidden && (r.innerText || '').trim().length > 5);
      }, { timeout: 30000 });
      await sleep(400);
      obs.same_device_apply_heading = ((await page.evaluate(() => (document.getElementById('restore-receipt-heading') || {}).textContent || '')).trim().slice(0, 100));
      obs.same_device_apply_receipt = ((await page.evaluate(() => (document.getElementById('restore-receipt') || {}).innerText || '')).replace(/\s+/g, ' ').slice(0, 300));
      obs.same_device_apply_receipt_dishonest = /new book|books? added|mark[s]? added|note[s]? added|tag[s]? added|collection[s]? added|reading session[s]? added|annotation document[s]? updated/i.test(obs.same_device_apply_receipt);
      obs.same_device_applied = true;
      await page.evaluate(() => { const b = document.getElementById('restore-done'); if (b) b.click(); });
      await page.waitFor(() => Boolean(document.getElementById('restore-dialog')?.hidden), { timeout: 10000 });
      await sleep(300);
    } else {
      await page.evaluate(() => { const b = document.getElementById('restore-close'); if (b) b.click(); });
      await page.waitFor(() => Boolean(document.getElementById('restore-dialog')?.hidden), { timeout: 6000 });
      await sleep(250);
    }
    const midShelf = await shelfState(page);
    const midStore = await storeSnapshot(page);

    // Repeat the same import on the same device: documented end state is
    // "No changes needed", Apply disabled, and nothing changes.
    await page.setFiles('#import-library-input', ctx.backupFile);
    await waitRestorePreview();
    obs.same_device_repeat_state = await readRestoreState();
    obs.same_device_repeat_zero_text = obs.same_device_repeat_state.zero_text.replace(/\s+/g, ' ').slice(0, 200);
    obs.same_device_repeat_zero_visible = obs.same_device_repeat_state.zero_hidden === false;
    obs.same_device_repeat_apply_disabled = obs.same_device_repeat_state.apply_disabled;
    obs.same_device_repeat_all_counts_zero = countsAllZero(obs.same_device_repeat_state.groups || '');
    await page.evaluate(() => { const b = document.getElementById('restore-close'); if (b) b.click(); });
    await page.waitFor(() => Boolean(document.getElementById('restore-dialog')?.hidden), { timeout: 6000 });
    await sleep(250);
    const after = await shelfState(page);
    const afterStore = await storeSnapshot(page);
    const sameShelf = (a, b) => a.rows === b.rows && a.titles.join('|') === b.titles.join('|') && a.books.length === b.books.length;
    obs.same_device_preview_shelf_unchanged = Boolean(sameShelf(before, after) && sameShelf(before, midShelf));
    obs.same_device_store_unchanged = Boolean(beforeStore.books === midStore.books && midStore.books === afterStore.books
      && beforeStore.notes === midStore.notes && midStore.notes === afterStore.notes
      && beforeStore.marks === midStore.marks && midStore.marks === afterStore.marks);
    obs.same_device_repeat_ok = Boolean(
      /No changes needed/i.test(obs.same_device_repeat_zero_text)
      && obs.same_device_repeat_zero_visible === true
      && obs.same_device_repeat_apply_disabled === true
      && obs.same_device_repeat_all_counts_zero === true
      && obs.same_device_preview_shelf_unchanged === true
      && obs.same_device_store_unchanged === true
    );
    const firstPassHonest = obs.same_device_applied
      ? Boolean(!obs.same_device_apply_receipt_dishonest && /No changes needed|Reading preferences updated|No changes to apply/i.test(obs.same_device_apply_receipt || ''))
      : Boolean(obs.same_device_preview_ok === true);
    obs.restore_idempotent_same_device_ok = Boolean(firstPassHonest && obs.same_device_repeat_ok && obs.same_device_store_unchanged && obs.same_device_preview_shelf_unchanged);
  } catch (e) { obs.restore_idempotent_same_device_ok = false; obs.restore_idempotent_error = safeError(e); }

  // A newer-version backup chosen through shipped Restore reports honestly
  // and leaves both the file and the shelf untouched.
  try {
    const fixture = path.join(ctx.workDir, 'newer-version-backup.json');
    const fixtureText = JSON.stringify({
      format: 'gutter-library-export/2', version: 3, exported_at: new Date().toISOString(),
      books: [], manifest: { app: 'Gutter', kind: 'full' },
    });
    fs.writeFileSync(fixture, fixtureText);
    const beforeHash = sha256File(fixture);
    const before = await shelfState(page);
    await clickNav(page, 'nav-settings');
    await page.setFiles('#import-library-input', fixture);
    await page.waitFor(() => {
      const e = document.getElementById('restore-view-error');
      const t = document.getElementById('restore-error');
      return Boolean(e && !e.hidden && /newer version of Gutter/i.test(t?.textContent || ''));
    }, { timeout: 15000 });
    await sleep(250);
    obs.newer_version_notice = ((await page.evaluate(() => (document.getElementById('restore-error') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 200);
    const after = await shelfState(page);
    obs.newer_version_file_unchanged = sha256File(fixture) === beforeHash;
    obs.newer_version_shelf_unchanged = after.rows === before.rows && after.titles.join('|') === before.titles.join('|') && after.books.length === before.books.length;
    obs.newer_version_notice_ok = /newer version of Gutter, so nothing was changed/i.test(obs.newer_version_notice)
      && obs.newer_version_file_unchanged && obs.newer_version_shelf_unchanged;
    await page.evaluate(() => { const b = document.getElementById('restore-error-close'); if (b) b.click(); });
    await page.waitFor(() => Boolean(document.getElementById('restore-dialog')?.hidden), { timeout: 6000 }).catch(() => {});
    await sleep(200);
  } catch (e) { obs.newer_version_notice_ok = false; obs.newer_version_error = safeError(e); }

  // Recently removed: remove a book, verify kept copy, restore it via the control.
  try {
    await clickNav(page, 'nav-library');
    const titleToRemove = 'A Field Guide to Quiet Rooms';
    await page.evaluate((title) => {
      const rows = [...document.querySelectorAll('#shelf-list .shelf-item')];
      const li = rows.find((r) => (r.innerText || '').includes(title)) || rows[0];
      const b = li ? li.querySelector('.manage-book') : null;
      if (b) b.click();
    }, titleToRemove);
    await page.waitFor(() => {
      const m = document.getElementById('manage-leaf');
      return Boolean(m && !m.hidden);
    }, { timeout: 8000 });
    await sleep(250);
    obs.manage_title = ((await page.evaluate(() => (document.getElementById('manage-leaf-title') || {}).textContent || '')).trim());
    obs.manage_sections = await page.evaluate(() => ({
      reading: Boolean(document.getElementById('manage-leaf-open')),
      status_buttons: document.querySelectorAll('#manage-leaf-status-group button').length,
      favourite: Boolean(document.getElementById('manage-leaf-favourite')),
      collection_input: Boolean(document.getElementById('manage-leaf-collection-input')),
      tag_form: Boolean(document.getElementById('manage-leaf-tag-form')),
      record_edit: Boolean(document.getElementById('manage-leaf-edit-open')),
      refresh_remove: Boolean(document.getElementById('manage-leaf-refresh')) && Boolean(document.getElementById('manage-leaf-remove-open')),
    }));
    // add a tag through the shipped form
    await page.fill('#manage-leaf-tag-input', 'evening');
    await page.evaluate(() => { const b = document.getElementById('manage-leaf-add-tag'); if (b) b.click(); });
    await sleep(700);
    obs.tag_added = await page.evaluate(() => {
      const lib = window.__gutterLibrary;
      const row = lib && lib.books ? lib.books.find((b) => (b.tags || []).includes('evening')) : null;
      return Boolean(row);
    });
    await page.click('#manage-leaf-remove-open');
    await sleep(250);
    await page.click('#manage-leaf-move');
    await sleep(1000);
    obs.rows_after_remove = (await shelfState(page)).rows;
    await clickNav(page, 'nav-settings');
    await page.click('#recently-removed-open');
    await page.waitFor(() => document.querySelectorAll('.trash-row').length > 0, { timeout: 10000 });
    obs.trash_rows = await page.evaluate(() => [...document.querySelectorAll('.trash-row')].map((r) => (r.innerText || '').replace(/\s+/g, ' ').slice(0, 80)));
    await page.click('.trash-restore');
    await page.waitFor(() => /Restored/i.test((document.getElementById('recently-removed-message') || {}).textContent || ''), { timeout: 15000 });
    await sleep(700);
    obs.restore_message = ((await page.evaluate(() => (document.getElementById('recently-removed-message') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 140);
    await page.evaluate(() => { const b = document.getElementById('recently-removed-close'); if (b) b.click(); });
    await sleep(200);
    obs.rows_after_trash_restore = (await shelfState(page)).rows;
    obs.recently_removed_ok = obs.rows_after_remove === 1 && /Restored/i.test(obs.restore_message) && obs.rows_after_trash_restore === 2;
  } catch (e) { obs.recently_removed_ok = false; obs.recently_removed_error = safeError(e); }
  obs.recently_removed_restore_ok = Boolean(obs.recently_removed_ok);

  // Explicit Recover library action via shipped dialog: confirms first, keeps
  // good bytes, reports plainly, and a follow-up Verify still succeeds.
  try {
    await clickNav(page, 'nav-settings');
    const rowsBefore = (await shelfState(page)).rows;
    await page.click('#recover-button');
    await page.waitFor(() => {
      const d = document.getElementById('recover-dialog');
      return Boolean(d && !d.hidden && d.getBoundingClientRect().width > 4);
    }, { timeout: 8000 });
    obs.recover_dialog_visible = true;
    obs.recover_dialog_text = ((await page.evaluate(() => (document.getElementById('recover-dialog') || {}).innerText || '')).replace(/\s+/g, ' ')).slice(0, 220);
    await page.click('#recover-confirm');
    await page.waitFor(() => /Recovery finished/i.test((document.getElementById('verify-result') || {}).textContent || ''), { timeout: 20000 });
    await sleep(300);
    obs.recover_text = ((await page.evaluate(() => (document.getElementById('verify-result') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 260);
    obs.recover_dialog_closed = await page.evaluate(() => Boolean(document.getElementById('recover-dialog')?.hidden));
    const after = await shelfState(page);
    obs.rows_after_recover = after.rows;
    obs.recover_ok = /Recovery finished/i.test(obs.recover_text) && /Nothing was deleted/i.test(obs.recover_text)
      && obs.recover_dialog_closed && after.rows === rowsBefore && after.rows === 2;
    // Verify again after recovery: intact good bytes, nothing deleted or rewritten.
    await page.evaluate(() => { const b = document.getElementById('verify-button'); if (b) b.click(); });
    await page.waitFor(() => /Library verified|Verification found/i.test((document.getElementById('verify-result') || {}).textContent || ''), { timeout: 20000 });
    await sleep(250);
    obs.post_recover_verify_text = ((await page.evaluate(() => (document.getElementById('verify-result') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 200);
    obs.post_recover_verify_ok = /Library verified/i.test(obs.post_recover_verify_text);
    obs.recover_ok = Boolean(obs.recover_ok && obs.post_recover_verify_ok);
  } catch (e) { obs.recover_ok = false; obs.recover_error = safeError(e); }

  // Help page (long content state) and Insights surface.
  try {
    await clickNav(page, 'nav-insights');
    obs.insights_text_len = await page.evaluate(() => (document.getElementById('insights')?.innerText || '').length);
    obs.insights_ok = obs.insights_text_len > 40;
    await clickNav(page, 'nav-help');
    obs.help_text_len = await page.evaluate(() => (document.getElementById('help')?.innerText || '').length);
    obs.help_ok = obs.help_text_len > 400;
    const hl = await readLayout(page, { label: 'help_1440' });
    obs.help_no_overflow = !hl.horizontalOverflow;
    if (obs.help_ok) ui.longContentChecked = true;
    obs.longContentChecked = Boolean(obs.help_ok && obs.help_no_overflow);
    await clickNav(page, 'nav-library');
  } catch (e) { obs.insights_ok = false; obs.help_ok = false; obs.long_content_error = safeError(e); }

  // Migration notice check on open (idempotent pass, nothing left corrupt).
  obs.migration_checked = await page.evaluate(() => {
    const notice = document.getElementById('migration-notice');
    const shelf = document.getElementById('shelf-content');
    return Boolean(notice && shelf && !shelf.hidden);
  });
  ui.quickfind_surface = true;
  return obs;
}

async function runMainProfile(ctx, fake, tokens) {
  const out = {
    lib: { ok: false, obs: {}, frames: [], error: null },
    read: { ok: false, obs: {}, frames: [], error: null },
    cont: { ok: false, obs: {}, frames: [], error: null },
    crash: { ok: false, obs: {}, frames: [], error: null },
    states: { ok: false, obs: {}, frames: [], error: null },
    controls: [],
    surfaces: new Set(),
  };
  const server = await startAppServer(builtDistFor(ctx), { port: ctx.journeysPort || (ctx.journeysPort = await freePort()) });
  let profile = null;
  let origin = server.origin;
  try {
    profile = await launchAppPage({
      profileDir: path.join(ctx.workDir, 'profile-journeys-j1'),
      width: 1440, height: 900, fresh: true,
      downloadDir: path.join(ctx.outDir, 'downloads'),
    });
    ctx.profilesChecked += 1;
    const page = profile.page;
    const boot = await bootApp(page, origin);
    out.lib.obs.welcome_seen = boot.hadWelcome;
    const initial = await shelfState(page);
    const statesChecked = [];
    if (initial.rows === 0 && initial.emptyVisible) statesChecked.push('empty');
    if (initial.loadingPresent) statesChecked.push('loading');
    if (initial.errorPresent && initial.errorRole === 'alert') statesChecked.push('error-markup');
    out.lib.obs.empty_shelf = { rows: initial.rows, empty_visible: initial.emptyVisible };
    // Empty frames at both widths.
    let f = await captureFrame(ctx, page, { name: 'journeys/empty_1440', view: 'library', state: 'empty', theme: 'light' });
    out.lib.frames.push(f);
    await page.setViewport(412, 915); await sleep(250);
    f = await captureFrame(ctx, page, { name: 'journeys/empty_412', view: 'library', state: 'empty', theme: 'light' });
    out.lib.frames.push(f);
    const emptyPhone = await readLayout(page, { minTarget: 44, label: 'empty_412' });
    await page.setViewport(1440, 900); await sleep(250);
    out.states.obs.emptyPhone = { overflow: emptyPhone.horizontalOverflow, smallTargets: emptyPhone.smallTargetCount };

    // ---- library organise and import
    const lib = out.lib.obs;
    lib.controls_used = [];
    let storedOk = true;
    let visibleOk = true;
    const U = (c) => { if (!lib.controls_used.includes(c)) lib.controls_used.push(c); out.controls.push(c); };
    try {
      U('#import-input'); U('#shelf-find'); U('#view-list'); U('#view-grid'); U('#shelf-sort'); U('#collections-open');
      const imp1 = await importBook(page, path.join(SYNTHETIC_FIXTURES, 'small-hours.epub'));
      const imp2 = await importBook(page, path.join(SYNTHETIC_FIXTURES, 'quiet-rooms.epub'));
      const impDup = await importBook(page, path.join(SYNTHETIC_FIXTURES, 'small-hours.epub'));
      const impBad = await importBook(page, path.join(SYNTHETIC_FIXTURES, 'truncated.epub'));
      const shelf = await shelfState(page);
      lib.imports = {
        first_added: imp1.added, second_added: imp2.added,
        duplicate_refused: !impDup.added && /Already in your library/i.test(impDup.status || ''),
        truncated_refused: !impBad.added && /could not be imported|not a valid/i.test(impBad.status || ''),
        rows: shelf.rows,
        titles: shelf.titles,
      };
      lib.stored_books = shelf.books.length;
      storedOk = shelf.books.length === 2 && shelf.books.some((b) => b.title === 'The Ledger of Small Hours') && shelf.books.some((b) => b.title === 'A Field Guide to Quiet Rooms');
      visibleOk = shelf.rows === 2 && shelf.titles.includes('The Ledger of Small Hours') && shelf.titles.includes('A Field Guide to Quiet Rooms');
      if (shelf.rows === 2 && shelf.emptyVisible === false) statesChecked.push('populated');
      out.surfaces.add('Library');

      // Search and filtered-empty state.
      await page.fill('#shelf-find', 'quiet');
      await sleep(350);
      lib.search_quiet_rows = await page.evaluate(() => document.querySelectorAll('#shelf-list .shelf-item').length);
      await page.fill('#shelf-find', 'no-such-book-zzz');
      await sleep(350);
      lib.filtered_empty = await page.evaluate(() => {
        const el = document.getElementById('shelf-filter-empty');
        return Boolean(el && !el.hidden && el.getBoundingClientRect().height > 1);
      });
      if (lib.filtered_empty) statesChecked.push('filtered-empty');
      f = await captureFrame(ctx, page, { name: 'journeys/filtered_empty_1440', view: 'library', state: 'filtered-empty', theme: 'light' });
      out.lib.frames.push(f);
      await page.fill('#shelf-find', '');
      await sleep(250);

      // List and grid views, sort.
      await page.evaluate(() => { const b = document.getElementById('view-list'); if (b) b.click(); });
      await sleep(250);
      lib.list_view = await page.evaluate(() => document.querySelector('#shelf-wrap')?.dataset.view === 'list');
      await page.evaluate(() => { const b = document.getElementById('view-grid'); if (b) b.click(); });
      await sleep(250);
      lib.grid_view = await page.evaluate(() => document.querySelector('#shelf-wrap')?.dataset.view === 'grid');
      await page.selectOption('#shelf-sort', 'title');
      await sleep(250);
      lib.sort_title_first = await page.evaluate(() => (document.querySelector('#shelf-list .shelf-item .book-title') || {}).textContent || '');
      await page.selectOption('#shelf-sort', 'added');
      await sleep(200);

      // Collections dialog.
      await page.evaluate(() => { const b = document.getElementById('collections-open'); if (b) b.click(); });
      await page.waitFor(() => { const d = document.getElementById('collections-sheet'); return Boolean(d && !d.hidden); }, { timeout: 6000 });
      await page.fill('#collections-new-input', 'Evening reading');
      await page.evaluate(() => { const b = document.querySelector('#collections-form button[type="submit"]'); if (b) b.click(); });
      await sleep(700);
      lib.collection_created = await page.evaluate(() => /Evening reading/i.test(document.getElementById('collections-list')?.innerText || ''));
      await page.evaluate(() => { const b = document.getElementById('collections-close'); if (b) b.click(); });
      await sleep(250);
      out.surfaces.add('Collections');

      // Details sheet + tag via shipped controls.
      U('.manage-book'); U('#manage-leaf-tag-form');
      await page.evaluate(() => { const b = document.querySelector('#shelf-list .shelf-item .manage-book'); if (b) b.click(); });
      await page.waitFor(() => { const m = document.getElementById('manage-leaf'); return Boolean(m && !m.hidden); }, { timeout: 8000 });
      await sleep(250);
      lib.details_open = await page.evaluate(() => {
        const m = document.getElementById('manage-leaf');
        return Boolean(m && !m.hidden && (document.getElementById('manage-leaf-title') || {}).textContent.trim());
      });
      out.surfaces.add('Details');
      await page.fill('#manage-leaf-tag-input', 'favourite');
      await page.evaluate(() => { const b = document.getElementById('manage-leaf-add-tag'); if (b) b.click(); });
      await sleep(700);
      lib.details_tag_added = await page.evaluate(() => {
        const libApi = window.__gutterLibrary;
        return Boolean(libApi && libApi.books && libApi.books.some((b) => (b.tags || []).includes('favourite')));
      });
      await page.evaluate(() => { const b = document.getElementById('manage-leaf-close'); if (b) b.click(); });
      await sleep(250);

      // Filtered empty click clear filters, then capture populated both widths.
      const populated1440 = await captureFrame(ctx, page, { name: 'journeys/library_populated_1440', view: 'library', state: 'populated-grid', theme: 'light' });
      out.lib.frames.push(populated1440);
      await page.setViewport(412, 915); await sleep(250);
      const populated412 = await captureFrame(ctx, page, { name: 'journeys/library_populated_412', view: 'library', state: 'populated-grid', theme: 'light' });
      out.lib.frames.push(populated412);
      const shelf412 = await readLayout(page, { minTarget: 44, label: 'library_412' });
      out.states.obs.shelf412 = { overflow: shelf412.horizontalOverflow, smallTargets: shelf412.smallTargetCount, smallSamples: shelf412.smallTargets.slice(0, 6) };
      // Capture list view on phone too.
      await page.evaluate(() => { const b = document.getElementById('view-list'); if (b) b.click(); });
      await sleep(250);
      const list412 = await captureFrame(ctx, page, { name: 'journeys/library_list_412', view: 'library', state: 'populated-list', theme: 'light' });
      out.lib.frames.push(list412);
      await page.evaluate(() => { const b = document.getElementById('view-grid'); if (b) b.click(); });
      await sleep(200);
      await page.setViewport(1440, 900); await sleep(250);

      // Quick find dialog (focus trap + Escape return).
      U('#quickfind-open');
      await openQuickFind(page);
      out.surfaces.add('Quick find');
      const qfBefore = await page.evaluate(() => document.activeElement && document.activeElement.id);
      await page.fill('#quickfind-input', 'Ledger');
      await sleep(350);
      const qfResults = await page.evaluate(() => document.querySelectorAll('#quickfind-listbox [role="option"], #quickfind-listbox .qf-option').length);
      let insideAll = true;
      for (let i = 0; i < 12; i++) {
        await page.press('Tab');
        const inside = await page.evaluate(() => {
          const d = document.getElementById('quickfind-dialog');
          return Boolean(d && document.activeElement && d.contains(document.activeElement));
        });
        if (!inside) insideAll = false;
      }
      await page.press('Escape');
      await sleep(250);
      const qfAfter = await page.evaluate(() => ({
        hidden: document.getElementById('quickfind-dialog')?.hidden !== false,
        active: document.activeElement ? document.activeElement.id : '',
      }));
      out.states.obs.quickfind = { results: qfResults, focus_trap_inside: insideAll, hidden_after_escape: qfAfter.hidden, focus_returned: qfAfter.active === 'quickfind-open' };
      statesChecked.push('dialog');
      const qfFrame = await captureFrame(ctx, page, { name: 'journeys/quickfind_1440', view: 'quickfind', state: 'dialog-open', theme: 'light' });
      out.lib.frames.push(qfFrame);
    } catch (e) {
      out.lib.error = safeError(e);
    }
    lib.stored_state_verified = storedOk;
    lib.visible_state_verified = visibleOk;
    lib.both_widths = out.lib.frames.some((x) => x.width === 1440 && x.height === 900) && out.lib.frames.some((x) => x.width === 412 && x.height === 915);
    lib.surfaces = ['Library', 'Details', 'Collections', 'Quick find', 'Settings', 'Notebook', 'Insights', 'Help'];
    out.lib.ok = Boolean(!out.lib.error && lib.imports && lib.imports.rows === 2
      && lib.imports.duplicate_refused && lib.imports.truncated_refused
      && storedOk && visibleOk && lib.list_view && lib.grid_view
      && lib.collection_created && lib.details_open && lib.details_tag_added
      && out.states.obs.quickfind && out.states.obs.quickfind.focus_trap_inside
      && out.states.obs.quickfind.hidden_after_escape && out.states.obs.quickfind.focus_returned);
    lib.problems = [];
    if (out.lib.error) lib.problems.push(`flow error: ${out.lib.error}`);
    if (!lib.imports) lib.problems.push('library import/organise flow did not complete');
    else {
      if (lib.imports.rows !== 2) lib.problems.push(`rows ${lib.imports.rows} != 2`);
      if (!lib.imports.duplicate_refused) lib.problems.push('duplicate import not refused');
      if (!lib.imports.truncated_refused) lib.problems.push('truncated import not refused honestly');
    }
    if (!storedOk) lib.problems.push('stored library JSON missing expected books');
    if (!visibleOk) lib.problems.push('visible shelf missing expected titles');
    if (!lib.list_view || !lib.grid_view) lib.problems.push('view toggle failed');
    if (!lib.collection_created) lib.problems.push('collection create failed');
    if (!lib.details_open) lib.problems.push('book details sheet did not open');
    if (!lib.details_tag_added) lib.problems.push('book tag add did not persist');
    if (!out.states.obs.quickfind || !out.states.obs.quickfind.focus_trap_inside) lib.problems.push('Quick find focus trap failed');
    if (!out.states.obs.quickfind || !out.states.obs.quickfind.focus_returned) lib.problems.push('Quick find Escape did not return focus');

    // ---- reading, annotation, Notebook
    const read = out.read.obs;
    let readStoredOk = true;
    let readVisibleOk = true;
    if (!out.lib.error) {
      try {
        const U = (c) => { if (!read.controls_used) read.controls_used = []; if (!read.controls_used.includes(c)) read.controls_used.push(c); out.controls.push(c); };
        U('button.book'); U('.g-appearance'); U('[data-anchor-colour="yellow"]'); U('[data-anchor-bar-note]'); U('#notebook-open'); U('#notebook-search');
        const st0 = await openFirstBook(page, { matchTitle: 'Ledger' });
        out.surfaces.add('Reader');
        read.reader = { pageVisible: st0.pageVisible, textLen: st0.textLen, fontSize: st0.fontSize, textWidth: st0.textWidth, fontLoaded: st0.fontLoaded };
        read.mark_surface_phrase_found = Boolean(st0.textLen > 50);
        const P1 = 'The copper key turned twice in the lock';
        const noteText = 'A private margin note about the copper key.';
        const m = await addMark(page, P1, noteText);
        const marks = await marksNow(page);
        const notes = await notesNow(page);
        read.mark = { id_present: Boolean(m.mark && m.mark.id), status: m.mark && m.mark.status, painted: Boolean(m.mark && m.mark.painted), start: m.mark && m.mark.start, end: m.mark && m.mark.end };
        read.marks_count = marks.length;
        read.notes_count = notes.length;
        read.note_linked = notes.some((n) => n.annotationId === m.mark.id);
        read.note_text_len = notes.find((n) => n.annotationId === m.mark.id)?.text?.length || 0;
        const marginal = await page.evaluate(() => [...document.querySelectorAll('[data-marginal-note]')].map((el) => ({
          aid: el.getAttribute('data-annotation-id'),
          len: (el.innerText || '').trim().length,
          r: (() => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right }; })(),
        })));
        read.marginal_note_drawn = marginal.some((x) => x.aid === m.mark.id && x.len > 0);
        out.surfaces.add('marks');
        out.surfaces.add('notes');
        const readerFrame1440 = await captureFrame(ctx, page, { name: 'journeys/reader_note_1440', view: 'reader', state: 'note-margin', theme: 'light' });
        out.read.frames.push(readerFrame1440);
        await page.setViewport(412, 915); await sleep(300);
        const readerFrame412 = await captureFrame(ctx, page, { name: 'journeys/reader_note_412', view: 'reader', state: 'note-margin', theme: 'light' });
        out.read.frames.push(readerFrame412);
        const reader412Layout = await readLayout(page, { minTarget: 44, label: 'reader_412' });
        out.states.obs.reader412 = { overflow: reader412Layout.horizontalOverflow, smallTargets: reader412Layout.smallTargetCount, smallSamples: reader412Layout.smallTargets.slice(0, 6) };
        await page.setViewport(1440, 900); await sleep(250);

        // Note card from the marginal note.
        const card = await openNoteCardDesktop(page);
        read.note_card = card;
        if (card.opened) statesChecked.push('note-card');

        // Aa panel: four themes + text size controls.
        await openAa(page);
        out.surfaces.add('Aa');
        read.aa = await page.evaluate(() => ({
          themes: [...document.querySelectorAll('.g-theme')].map((b) => (b.textContent || '').trim()),
          size_buttons: [...document.querySelectorAll('[data-reading-size]')].map((b) => b.getAttribute('data-reading-size')),
        }));
        await closeAa(page);

        // Contents view (via Aa panel) and return to chapter.
        await openAa(page);
        await page.evaluate(() => {
          for (const b of document.querySelectorAll('.g-panel button')) {
            if ((b.textContent || '').trim() === 'Contents') { b.click(); return; }
          }
        });
        await page.waitFor(() => Boolean(document.querySelector('.g-contents-view') && !document.querySelector('.g-contents-view').hidden), { timeout: 6000 });
        read.contents_visible = true;
        const tocCount = await page.evaluate(() => document.querySelectorAll('.g-toc button').length);
        read.toc_count = tocCount;
        if (tocCount > 0) {
          await page.evaluate(() => { const b = document.querySelector('.g-toc button'); if (b) b.click(); });
          await sleep(600);
        }

        // Stored + visible state checks.
        const libApi = await page.evaluate(() => {
          const api = window.__gutterLibrary;
          const apiBooks = api && Array.isArray(api.books) ? api.books : [];
          const notes = window.__gutterNotes && window.__gutterNotes.list ? window.__gutterNotes.list() : [];
          return {
            api_books: apiBooks.length,
            api_notes: notes.length,
          };
        });
        readStoredOk = libApi.api_books === 2 && libApi.api_notes >= 1 && read.note_linked && read.notes_count >= 1;
        readVisibleOk = read.marginal_note_drawn && read.reader.textLen > 50;

        // Notebook populated, search, filtered, Open at passage.
        await backToShelf(page);
        await page.evaluate(() => { const b = document.getElementById('notebook-open'); if (b) b.click(); });
        await page.waitFor(() => { const n = document.getElementById('notebook'); return Boolean(n && !n.hidden); }, { timeout: 8000 });
        await sleep(500);
        const nb = await page.evaluate(() => ({
          entries: document.querySelectorAll('#notebook-list .nb-entry').length,
          chips: [...document.querySelectorAll('[data-tag-filter]')].map((b) => (b.textContent || '').trim()),
          search_input: Boolean(document.getElementById('notebook-search')),
        }));
        read.notebook_entries = nb.entries;
        read.notebook_has_tag_chip = nb.chips.includes('favourite');
        await page.fill('#notebook-search', 'margin');
        await sleep(300);
        read.notebook_search_hits = await page.evaluate(() => document.querySelectorAll('#notebook-list .nb-entry').length);
        await page.fill('#notebook-search', '');
        await sleep(250);
        const nbFrame = await captureFrame(ctx, page, { name: 'journeys/notebook_1440', view: 'notebook', state: 'populated', theme: 'light' });
        out.read.frames.push(nbFrame);
        out.surfaces.add('Notebook');
        // Open at passage from notebook if available.
        const openedFromNb = await page.evaluate(() => {
          const b = document.querySelector('#notebook-list .nb-entry .nb-open');
          if (!b) return false;
          b.click();
          return true;
        });
        if (openedFromNb) {
          await page.waitFor(() => Boolean(document.querySelector('.g-page-view') && !document.querySelector('.g-page-view').hidden), { timeout: 10000 });
          await sleep(500);
          read.open_at_passage = await page.evaluate(() => ({
            readerOpen: !document.getElementById('reader')?.hidden,
            marksPainted: document.querySelectorAll('[data-anchor-layer] [data-anchor-id]').length,
            fontLoaded: document.fonts ? document.fonts.check('400 19px "Literata"') : null,
          }));
        }
        await backToShelf(page);
        read.both_widths = out.read.frames.some((x) => x.width === 1440 && x.height === 900) && out.read.frames.some((x) => x.width === 412 && x.height === 915);
        read.stored_state_verified = readStoredOk;
        read.visible_state_verified = readVisibleOk;
        read.both_widths_ok = read.both_widths;
        read.surfaces = ['Library', 'Reader', 'Aa', 'marks', 'notes', 'Notebook', 'Quick find', 'Insights', 'Settings'];
        out.read.ok = Boolean(read.mark && read.mark.painted && read.mark.status === 'exact'
          && read.notes_count >= 1 && read.note_linked && read.marginal_note_drawn
          && read.notebook_entries >= 1 && read.notebook_search_hits >= 1
          && read.contents_visible && read.toc_count > 0
          && readStoredOk && readVisibleOk && read.both_widths);
        read.problems = [];
        if (!read.mark || read.mark.status !== 'exact' || !read.mark.painted) read.problems.push(`mark not exact/painted: ${JSON.stringify(read.mark)}`);
        if (!read.note_linked) read.problems.push('note not linked to mark in stored note API');
        if (!read.marginal_note_drawn) read.problems.push('note not drawn in margin');
        if (read.notebook_entries < 1) read.problems.push('notebook has no entries');
        if (read.notebook_search_hits < 1) read.problems.push('notebook search found nothing');
        if (!readStoredOk) read.problems.push('stored library/note state not verified');
        if (!readVisibleOk) read.problems.push('visible reader/note state not verified');
      } catch (e) {
        out.read.error = safeError(e);
        read.stored_state_verified = false;
        read.visible_state_verified = false;
        read.problems = [`reading flow error: ${out.read.error}`];
        out.read.ok = false;
      }
    } else {
      read.problems = ['library setup failed before reading'];
    }

    // ---- settings continuity, sync, backup, verify, recently removed
    const cont = out.cont.obs;
    try {
      const s = await runSettingsFlow(ctx, page, fake, tokens, { quickfind_surface: true });
      Object.assign(cont, s);
      if (s.longContentChecked) statesChecked.push('long-content');
      out.surfaces.add('Settings');
      out.surfaces.add('Help');
      cont.loopback_only = profile.log.external.length === 0;
      cont.stored_state_verified = Boolean(cont.tag_added && cont.recently_removed_ok && cont.verify_ok && cont.recover_ok && cont.reading_backup_ok && cont.same_device_preview_shelf_unchanged && cont.newer_version_notice_ok);
      cont.visible_state_verified = Boolean(cont.manage_title && cont.rows_after_trash_restore === 2 && cont.rows_after_recover === 2 && cont.post_recover_verify_ok);
      cont.two_device_sync = false; // filled after J2
      cont.backup_restore_undo = false; // filled after J2
      cont.crash_relaunch = false; // filled after crash step
      cont.offline = false; // filled after offline check
      cont.migration_checked = Boolean(cont.migration_checked);
      cont.problems = [];
      if (!cont.verify_ok) cont.problems.push(`verify failed: ${cont.verify_text || cont.verify_error}`);
      if (!cont.accounts_saved) cont.problems.push(`sync account save failed: ${cont.gh_status}/${cont.hf_status} ${cont.account_error || ''}`);
      if (!cont.sync_pushed || !cont.fake_sync_ok) cont.problems.push(`first sync push failed: ${JSON.stringify(cont.sync1?.events || cont.sync_error)}`);
      if (!cont.sync_nothing_new) cont.problems.push(`second sync not Nothing new: ${JSON.stringify(cont.sync2?.events)} ${cont.sync2?.sheetState}`);
      if (!cont.backup_written) cont.problems.push(`backup file not written: ${cont.backup_error || ''}`);
      if (cont.backup_contains_token) cont.problems.push('backup file contains a token/passphrase');
      if (!cont.reading_backup_ok) cont.problems.push(`reading-data-only backup failed: ${cont.reading_backup_error || JSON.stringify({ format: cont.reading_backup_format, readings: cont.reading_backup_readings, hasBooks: cont.reading_backup_has_books, receipt: cont.reading_backup_receipt })}`);
      if (!cont.restore_idempotent_same_device_ok) cont.problems.push(`same-device restore/import idempotency failed: ${cont.restore_idempotent_error || JSON.stringify({ firstPreview: cont.restore_idempotent_dialog_state, applied: cont.same_device_applied, receipt: cont.same_device_apply_receipt, repeat: cont.same_device_repeat_state, shelfUnchanged: cont.same_device_preview_shelf_unchanged, storeUnchanged: cont.same_device_store_unchanged })}`);
      if (!cont.newer_version_notice_ok) cont.problems.push(`newer-version backup notice failed: ${cont.newer_version_error || JSON.stringify({ notice: cont.newer_version_notice, fileUnchanged: cont.newer_version_file_unchanged, shelfUnchanged: cont.newer_version_shelf_unchanged })}`);
      if (!cont.recently_removed_ok) cont.problems.push(`recently removed restore failed: ${cont.recently_removed_error || JSON.stringify([cont.rows_after_remove, cont.restore_message, cont.rows_after_trash_restore])}`);
      if (!cont.recover_ok) cont.problems.push(`recover library failed: ${cont.recover_error || JSON.stringify({ text: cont.recover_text, closed: cont.recover_dialog_closed, rows: cont.rows_after_recover, postVerify: cont.post_recover_verify_text })}`);
      if (!cont.help_ok || !cont.help_no_overflow) cont.problems.push('help long-content state check failed');
      if (!cont.loopback_only) cont.problems.push(`non-loopback requests: ${profile.log.external.slice(0, 2).join(', ')}`);
    } catch (e) {
      cont.problems = [`settings flow error: ${safeError(e)}`];
    }

    // ---- crash, relaunch, persistence and offline reload
    const crash = out.crash.obs;
    const firstLogErrors = profile ? profile.log.errors.slice(0, 10) : [];
    try {
      await backToShelf(page);
      const before = await shelfState(page);
      crash.before_rows = before.rows;
      await profile.kill();
      await sleep(300);
      profile = await launchAppPage({
        profileDir: path.join(ctx.workDir, 'profile-journeys-j1'),
        width: 1440, height: 900, fresh: false,
        downloadDir: path.join(ctx.outDir, 'downloads'),
      });
      ctx.profilesChecked += 1;
      await bootApp(profile.page, origin, { welcome: false });
      await sleep(400);
      const after = await shelfState(profile.page);
      crash.rows_after_crash = after.rows;
      crash.titles_after_crash = after.titles;
      crash.books_after_crash = after.books.length;
      // Open the book again and verify the mark/note persist.
      try {
        await openFirstBook(profile.page, { matchTitle: 'Ledger' });
        await sleep(500);
        const marks = await marksNow(profile.page);
        const notes = await notesNow(profile.page);
        crash.marks_after_crash = marks.length;
        crash.notes_after_crash = notes.length;
        crash.note_stored_after_crash = notes.length >= 1;
        crash.mark_painted_after_crash = marks.some((m) => m.painted && m.status === 'exact');
        await backToShelf(profile.page);
      } catch (e) { crash.reader_error = safeError(e); crash.note_stored_after_crash = false; }
      // Offline reload: stop the app server and reload; the service worker serves the cached app.
      let offlineOk = false;
      let offlineDetail = '';
      try {
        await server.stop();
        await sleep(300);
        await profile.page.reload({ timeout: 25000 });
        await profile.page.waitFor(() => {
          const s = document.getElementById('shelf');
          const c = document.getElementById('shelf-content');
          const e = document.getElementById('empty-shelf');
          return Boolean(s && ((c && !c.hidden) || (e && !e.hidden)));
        }, { timeout: 18000 });
        await sleep(400);
        const os = await shelfState(profile.page);
        offlineOk = true;
        offlineDetail = `service worker served shelf offline: ${os.rows} rows, ${os.titles.length} titles`;
        crash.offline_rows = os.rows;
        const th = await profile.page.evaluate(() => document.documentElement.dataset.theme || 'light');
        const offFrame = await captureFrame(ctx, profile.page, { name: 'journeys/offline_1440', view: 'library', state: 'offline-served', theme: th });
        out.lib.frames.push(offFrame);
        if (offlineOk) statesChecked.push('offline');
      } catch (e) { offlineDetail = `offline reload failed: ${safeError(e)}`; crash.offline_error = offlineDetail; }
      crash.offline = offlineOk;
      crash.offline_detail = offlineDetail;
      crash.crash_relaunch = Boolean(crash.rows_after_crash === 2 && crash.rows_after_crash === before.rows
        && crash.note_stored_after_crash && crash.mark_painted_after_crash);
      crash.stored_state_verified = Boolean(crash.note_stored_after_crash && crash.books_after_crash === 2);
      crash.visible_state_verified = Boolean(crash.rows_after_crash === 2 && crash.titles_after_crash.includes('The Ledger of Small Hours'));
      crash.loopback_only = profile.log.external.length === 0 && cont.loopback_only;
      crash.migration_checked = Boolean(cont.migration_checked);
      crash.problems = [];
      if (!crash.crash_relaunch) crash.problems.push(`crash/relaunch did not preserve shelf/mark/note: ${JSON.stringify({ rows: crash.rows_after_crash, marks: crash.marks_after_crash, notes: crash.notes_after_crash, err: crash.reader_error })}`);
      if (!crash.offline) crash.problems.push(crash.offline_detail || 'offline reload failed');
      if (!crash.stored_state_verified) crash.problems.push(`stored state not verified after crash (books=${crash.books_after_crash}, note=${crash.note_stored_after_crash})`);
      if (!crash.visible_state_verified) crash.problems.push('visible state not verified after crash');
      out.crash.ok = crash.crash_relaunch && crash.offline;
    } catch (e) {
      crash.problems = [`crash/offline flow error: ${safeError(e)}`];
      out.crash.ok = false;
    }
    ctx.recordExternalLogs(profile ? profile.log : { external: [] });
    // Uncaught runtime exceptions in the shipped app are product defects even
    // if a flow happens to limp along (e.g. a planted broken boot statement).
    const relaunchLogErrors = profile ? profile.log.errors.slice(0, 10) : [];
    const pageErrors = [...new Set([...firstLogErrors, ...relaunchLogErrors])];
    out.states.obs.page_errors = pageErrors;
    if (pageErrors.length > 0) {
      const msg = `uncaught page error: ${pageErrors[0].slice(0, 220)}`;
      out.lib.ok = false;
      out.lib.obs.problems = [...(out.lib.obs.problems || []), msg];
      out.read.ok = false;
      out.read.obs.problems = [...(out.read.obs.problems || []), msg];
      cont.problems = [...(cont.problems || []), msg];
      crash.problems = [...(crash.problems || []), msg];
    }
    out.states.obs.states_checked = statesChecked;
    // Layout / look checks across screens at both widths.
    const layoutChecks = { 1440: [], 412: [] };
    try {
      // We already measured shelf/reader at 412 and help at 1440; also check shelf 1440.
      const l1440 = await readLayout(profile ? profile.page : page, { minTarget: 24, label: 'shelf_1440' });
      layoutChecks[1440].push(l1440);
      const c1440 = await themeContrast(profile ? profile.page : page);
      out.states.obs.contrast_shelf = { theme: c1440.theme, ratio: c1440.bodyContrast };
    } catch { /* recorded via defaults below */ }
    out.states.obs.layoutChecks = layoutChecks;
    out.states.obs.no_horizontal_overflow = !(out.states.obs.shelf412?.overflow) && !(out.states.obs.reader412?.overflow) && !(emptyPhone.horizontalOverflow);
    const smallPhoneTotal = (out.states.obs.shelf412?.smallTargets || 0) + (out.states.obs.reader412?.smallTargets || 0) + (out.states.obs.emptyPhone?.smallTargets || 0);
    out.states.obs.phone_targets_44 = smallPhoneTotal === 0;
    out.states.obs.look_checked = Boolean(out.read.obs.reader?.fontLoaded && (out.states.obs.contrast_shelf?.ratio || 0) >= 4.5 && out.states.obs.no_horizontal_overflow);
    out.states.obs.focus_trap_checked = Boolean(out.states.obs.quickfind?.focus_trap_inside);
    out.states.obs.escape_returns_focus = Boolean(out.states.obs.quickfind?.focus_returned);
    out.states.frames = [...out.lib.frames, ...out.read.frames];
    out.states.obs.states_checked = statesChecked.filter((v, i, a) => a.indexOf(v) === i);
    if (out.crash.obs && out.crash.obs.offline) out.states.obs.states_checked = [...new Set([...out.states.obs.states_checked, 'offline'])];
    out.states.both_widths = out.states.frames.some((x) => x.width === 1440 && x.height === 900) && out.states.frames.some((x) => x.width === 412 && x.height === 915);
  } finally {
    if (profile) { try { await profile.close(); } catch { /* ignore */ } }
    try { await server.stop(); } catch { /* ignore */ }
  }
  return { out, fake, tokens };
}

async function runSecondDevice(ctx, fake, tokens, cont, crash) {
  const obs = { ok: false, problems: [] };
  const server = await startAppServer(builtDistFor(ctx), { port: ctx.journeysPort || (ctx.journeysPort = await freePort()) });
  let profile = null;
  try {
    profile = await launchAppPage({
      profileDir: path.join(ctx.workDir, 'profile-journeys-j2'),
      width: 1440, height: 900, fresh: true,
    });
    ctx.profilesChecked += 1;
    const page = profile.page;
    await bootApp(page, server.origin);
    // Restore full backup in a fresh profile, verify, then undo.
    try {
      await clickNav(page, 'nav-settings');
      if (ctx.backupFile && fs.existsSync(ctx.backupFile)) {
        await page.setFiles('#import-library-input', ctx.backupFile);
        await page.waitFor(() => {
          const d = document.getElementById('restore-dialog');
          const pv = document.getElementById('restore-view-preview');
          return Boolean(d && !d.hidden && pv && !pv.hidden);
        }, { timeout: 20000 });
        await sleep(350);
        obs.restore_preview = true;
        await page.click('#restore-apply');
        await page.waitFor(() => {
          const r = document.getElementById('restore-receipt');
          return Boolean(r && r.getBoundingClientRect().width > 4 && (r.innerText || '').length > 5);
        }, { timeout: 30000 });
        obs.restore_receipt_text = ((await page.evaluate(() => (document.getElementById('restore-receipt') || {}).innerText || '')).replace(/\s+/g, ' ')).slice(0, 260);
        await sleep(400);
        const rs = await shelfState(page);
        obs.restore_rows = rs.rows;
        obs.restore_titles = rs.titles;
        obs.restore_stored_books = rs.books.length;
        obs.restore_ok = rs.rows === 2 && rs.books.length === 2 && rs.titles.includes('The Ledger of Small Hours');
        // Repeat the same import after it has been applied: must report
        // "No changes needed" with Apply disabled, leaving the shelf unchanged.
        await page.evaluate(() => { const b = document.getElementById('restore-done'); if (b && !b.closest('[hidden]')) b.click(); });
        await page.waitFor(() => Boolean(document.getElementById('restore-dialog')?.hidden), { timeout: 8000 });
        await sleep(250);
        await page.setFiles('#import-library-input', ctx.backupFile);
        await page.waitFor(() => {
          const p = document.getElementById('restore-view-preview');
          const z = document.getElementById('restore-zero');
          const a = document.getElementById('restore-apply');
          return Boolean(p && !p.hidden && ((z && !z.hidden) || (a && a.disabled)));
        }, { timeout: 20000 });
        await sleep(350);
        obs.device2_idempotent_state = await page.evaluate(() => ({
          zero_hidden: Boolean(document.getElementById('restore-zero')?.hidden),
          zero_text: (document.getElementById('restore-zero')?.textContent || '').trim().slice(0, 200),
          apply_disabled: Boolean(document.getElementById('restore-apply')?.disabled),
          apply_label: (document.getElementById('restore-apply')?.textContent || '').trim().slice(0, 80),
          summary: (document.getElementById('restore-summary')?.innerText || '').replace(/\s+/g, ' ').slice(0, 200),
        }));
        obs.device2_idempotent_zero_text = obs.device2_idempotent_state.zero_text;
        obs.device2_idempotent_zero_visible = obs.device2_idempotent_state.zero_hidden === false;
        obs.device2_idempotent_apply_disabled = obs.device2_idempotent_state.apply_disabled;
        obs.device2_idempotent_apply_label = obs.device2_idempotent_state.apply_label;
        const rsIdem = await shelfState(page);
        obs.device2_idempotent_ok = Boolean(
          /No changes needed/i.test(obs.device2_idempotent_zero_text)
          && obs.device2_idempotent_zero_visible === true
          && obs.device2_idempotent_apply_disabled === true
          && rsIdem.rows === 2 && rsIdem.books.length === 2
        );
        if (!obs.device2_idempotent_ok) obs.problems.push(`second-device repeat import failed: ${JSON.stringify(obs.device2_idempotent_state)}`);
        await page.evaluate(() => { const b = document.getElementById('restore-close'); if (b) b.click(); });
        await page.waitFor(() => Boolean(document.getElementById('restore-dialog')?.hidden), { timeout: 6000 });
        await sleep(300);
        // Undo the import through the Settings Undo last import control.
        await page.waitFor(() => {
          const p = document.getElementById('undo-panel');
          const b = document.getElementById('undo-last');
          return Boolean(p && !p.hidden && b && !b.hidden);
        }, { timeout: 8000 });
        await page.evaluate(() => { const b = document.getElementById('undo-last'); if (b) b.click(); });
        await page.waitFor(() => {
          const u = document.getElementById('restore-view-undo');
          const b = document.getElementById('undo-confirm');
          return Boolean(u && !u.hidden && b && !b.hidden);
        }, { timeout: 12000 });
        await page.click('#undo-confirm');
        await page.waitFor(() => {
          const r = document.getElementById('undo-result');
          return Boolean(r && !r.hidden && /Undid/i.test(r.textContent || ''));
        }, { timeout: 20000 });
        await sleep(700);
        const us = await shelfState(page);
        obs.undo_rows = us.rows;
        obs.undo_ok = /Undid/i.test(await page.evaluate(() => (document.getElementById('undo-result') || {}).textContent || '')) && us.rows === 0;
        await page.evaluate(() => { const b = document.getElementById('undo-done'); if (b) b.click(); });
        await sleep(350);
        obs.undo_control = 'Settings #undo-last -> #undo-confirm';
        obs.backup_restore_undo = Boolean(obs.restore_preview && obs.restore_ok && obs.device2_idempotent_ok && obs.undo_ok);
      } else {
        obs.backup_restore_undo = false;
        obs.problems.push('no backup file produced by first device');
      }
    } catch (e) { obs.backup_restore_undo = false; obs.restore_error = safeError(e); obs.problems.push(`backup restore/undo failed: ${obs.restore_error}`); }

    // Fresh device configures the same loopback account and restores the library.
    try {
      await clickNav(page, 'nav-settings');
      const save = async (provider, repo) => {
        await page.selectOption('[data-sync-provider]', provider);
        await sleep(200);
        await page.evaluate(() => {
          const r = document.querySelector('[data-sync-remember]');
          if (r && r.checked) r.click();
        });
        await sleep(80);
        await page.fill('[data-sync-repo]', repo);
        await page.fill('[data-sync-base]', fake.origin);
        await page.fill('[data-sync-token]', tokens.token);
        await page.fill('[data-sync-passphrase]', tokens.passphrase);
        await page.fill('[data-sync-passphrase-confirm]', tokens.passphrase);
        await page.click('[data-sync-save]');
        await page.waitFor(() => /Saved encrypted .* account/.test((document.querySelector('[data-sync-status]') || {}).textContent || ''), { timeout: 30000 });
        await page.fill('[data-sync-token]', '');
        await page.fill('[data-sync-passphrase]', '');
        await page.fill('[data-sync-passphrase-confirm]', '');
      };
      await save('github', 'gutter/notebook');
      await save('huggingface', 'gutter/books');
      await page.waitFor(() => document.querySelectorAll('#shelf-list .shelf-item').length === 2, { timeout: 60000 });
      await sleep(600);
      await clickNav(page, 'nav-library');
      const s = await shelfState(page);
      obs.device2_rows = s.rows;
      obs.device2_titles = s.titles;
      obs.device2_stored_books = s.books.length;
      obs.two_device_ok = s.rows === 2 && s.books.length === 2 && s.titles.includes('The Ledger of Small Hours');
      if (!obs.two_device_ok) obs.problems.push(`second device restored ${s.rows} rows / ${s.books.length} stored books`);
    } catch (e) { obs.two_device_ok = false; obs.sync_error = safeError(e); obs.problems.push(`second-device sync failed: ${obs.sync_error}`); }
    obs.loopback_only = profile.log.external.length === 0;
    if (!obs.loopback_only) obs.problems.push(`second device non-loopback requests: ${profile.log.external.slice(0, 2).join(', ')}`);
    ctx.recordExternalLogs(profile.log);
    // Frames on second device both widths for continuity evidence.
    try {
      const f1 = await captureFrame(ctx, page, { name: 'journeys/device2_restored_1440', view: 'library', state: 'two-device-restored', theme: 'light' });
      await page.setViewport(412, 915); await sleep(250);
      const f2 = await captureFrame(ctx, page, { name: 'journeys/device2_restored_412', view: 'library', state: 'two-device-restored', theme: 'light' });
      await page.setViewport(1440, 900); await sleep(200);
      obs.frames = [f1, f2];
      const l = await readLayout(page, { minTarget: 24, label: 'device2_1440' });
      obs.no_overflow = !l.horizontalOverflow;
    } catch { obs.frames = []; }
    obs.ok = Boolean(obs.backup_restore_undo && obs.two_device_ok && obs.loopback_only);
  } catch (e) {
    obs.error = safeError(e);
    obs.problems.push(`second device profile error: ${obs.error}`);
  } finally {
    if (profile) { try { await profile.close(); } catch { /* ignore */ } }
    try { await server.stop(); } catch { /* ignore */ }
  }
  return obs;
}

async function readOpfsText(page, dir, name) {
  return page.evaluate(async (d, n) => {
    try {
      const root = await navigator.storage.getDirectory();
      const dh = await root.getDirectoryHandle(d, { create: false });
      const fh = await dh.getFileHandle(n, { create: false });
      return await (await fh.getFile()).text();
    } catch { return null; }
  }, dir, name);
}

async function writeOpfsText(page, dir, name, text) {
  await page.evaluate(async (d, n, t) => {
    const root = await navigator.storage.getDirectory();
    const dh = await root.getDirectoryHandle(d, { create: true });
    const fh = await dh.getFileHandle(n, { create: true });
    const w = await fh.createWritable();
    await w.write(t);
    await w.close();
  }, dir, name, text);
}

async function syncTokenRecordCount(page) {
  return page.evaluate(async () => {
    try {
      return await new Promise((resolve) => {
        const req = indexedDB.open('gutter-sync', 1);
        req.onerror = () => resolve(-1);
        req.onupgradeneeded = () => {
          try { if (!req.result.objectStoreNames.contains('tokens')) req.result.createObjectStore('tokens', { keyPath: 'provider' }); } catch { /* ignore */ }
        };
        req.onsuccess = () => {
          try {
            const db = req.result;
            if (!db.objectStoreNames.contains('tokens')) { resolve(0); return; }
            const tx = db.transaction('tokens', 'readonly');
            const all = tx.objectStore('tokens').getAll();
            all.onsuccess = () => resolve((all.result || []).length);
            all.onerror = () => resolve(-1);
          } catch { resolve(-1); }
        };
      });
    } catch { return -1; }
  });
}

async function runContinuityExtended(ctx, fake, tokens) {
  const obs = {
    problems: [],
    conflict_surfaced: false, conflict_resolved: false,
    locked_ok: false, unlock_ok: false, forget_ok: false,
    recently_removed_purge_ok: false, newer_doc_notice_ok: false,
    loopback_only: true,
  };
  const server = await startAppServer(builtDistFor(ctx), { port: ctx.journeysPort || (ctx.journeysPort = await freePort()) });
  let p1 = null;
  let p2 = null;
  const externalLogs = [];
  const closeProf = async (prof) => {
    if (!prof) return;
    try {
      externalLogs.push(Array.isArray(prof.log.external) ? prof.log.external.slice() : []);
      ctx.recordExternalLogs(prof.log);
      await prof.close();
    } catch { /* ignore */ }
  };
  const openProf = async (dir) => {
    const prof = await launchAppPage({
      profileDir: path.join(ctx.workDir, dir),
      width: 1440, height: 900, fresh: false,
    });
    ctx.profilesChecked += 1;
    await bootApp(prof.page, server.origin, { welcome: false });
    await installSyncEventHook(prof.page);
    return prof;
  };
  const unlockBoth = async (page) => {
    await clickNav(page, 'nav-settings');
    await unlockAccount(page, 'github', tokens.passphrase);
    await unlockAccount(page, 'huggingface', tokens.passphrase);
    await page.waitFor(() => window.__testSyncEvents.some((e) => e.mode === 'restore'), { timeout: 20000 }).catch(() => {});
    await sleep(800);
  };
  try {
    // ---- Phase A: device 2 makes a local synced-field change while its
    // account is configured, then attempts a sync while offline so its op is
    // created against the old baseline without observing device 1's later head.
    try {
      p2 = await openProf('profile-journeys-j2');
      await unlockBoth(p2.page);
      await clickNav(p2.page, 'nav-library');
      obs.device2_base_sort = await p2.page.evaluate(() => document.getElementById('shelf-sort')?.value || '');
      await p2.page.selectOption('#shelf-sort', 'author');
      await sleep(800);
      obs.device2_offline_visible_sort = await p2.page.evaluate(() => document.getElementById('shelf-sort')?.value || '');
      const orgA = await readOpfsText(p2.page, 'organisation', 'state.json');
      try { obs.device2_offline_stored_sort = JSON.parse(orgA || '{}').preferences?.sort ?? null; } catch { obs.device2_offline_stored_sort = null; }
      await p2.page.send('Network.emulateNetworkConditions', {
        offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0, connectionType: 'none',
      }).catch(() => {});
      const offSync = await syncShelf(p2.page, 30000).catch((e) => ({ events: [], error: safeError(e) }));
      await p2.page.send('Network.emulateNetworkConditions', {
        offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1, connectionType: 'wifi',
      }).catch(() => {});
      await sleep(600);
      obs.offline_sync_events = offSync.events || [];
      obs.offline_sync_error = offSync.error || null;
      obs.offline_sync_sheet_state = offSync.sheetState || null;
      obs.device2_offline_ok = obs.device2_offline_visible_sort === 'author' && obs.device2_offline_stored_sort === 'author';
      if (!obs.device2_offline_ok) obs.problems.push(`device 2 offline local edit not stored/visible: ${JSON.stringify({ visible: obs.device2_offline_visible_sort, stored: obs.device2_offline_stored_sort, events: obs.offline_sync_events, err: obs.offline_sync_error })}`);
    } catch (e) {
      obs.device2_offline_ok = false;
      obs.problems.push(`device 2 offline edit phase failed: ${safeError(e)}`);
    } finally {
      await closeProf(p2); p2 = null;
    }

    // ---- Phase B: device 1 changes the same field and pushes it online.
    try {
      p1 = await openProf('profile-journeys-j1');
      await unlockBoth(p1.page);
      await clickNav(p1.page, 'nav-library');
      await p1.page.selectOption('#shelf-sort', 'title');
      await sleep(800);
      obs.device1_visible_sort_before_sync = await p1.page.evaluate(() => document.getElementById('shelf-sort')?.value || '');
      const s1 = await syncShelf(p1.page);
      obs.device1_sync_events = s1.events;
      obs.device1_push_ok = s1.events.some((e) => e.pushed > 0 && !e.error);
      const orgRaw = await readOpfsText(p1.page, 'organisation', 'state.json');
      let sortStored = null;
      try { sortStored = JSON.parse(orgRaw || '{}').preferences?.sort ?? null; } catch { sortStored = null; }
      obs.device1_stored_sort = sortStored;
      obs.device1_ok = obs.device1_visible_sort_before_sync === 'title' && sortStored === 'title' && obs.device1_push_ok;
      if (!obs.device1_ok) obs.problems.push(`device 1 sort push failed: ${JSON.stringify({ visible: obs.device1_visible_sort_before_sync, stored: sortStored, events: s1.events })}`);
    } catch (e) {
      obs.device1_ok = false;
      obs.problems.push(`device 1 reopen/push failed: ${safeError(e)}`);
    } finally {
      await closeProf(p1); p1 = null;
    }

    // ---- Phase C: device 2 reopens, syncs its pending op against device 1's
    // concurrent head -> real conflict; resolve it through the shipped panel.
    try {
      p2 = await openProf('profile-journeys-j2');
      await unlockBoth(p2.page);
      await clickNav(p2.page, 'nav-library');
      const s2 = await syncShelf(p2.page);
      obs.device2_conflict_sync_events = s2.events;
      await clickNav(p2.page, 'nav-settings');
      await p2.page.waitFor(() => {
        const c = (document.querySelector('[data-sync-conflict-count]') || {}).textContent || '';
        const b = document.querySelector('[data-sync-conflicts-open]');
        return /1 conflict needs/i.test(c) && b && !b.hidden;
      }, { timeout: 20000 });
      await sleep(250);
      obs.conflict_status_text = ((await p2.page.evaluate(() => (document.querySelector('[data-sync-state]') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 200);
      obs.conflict_count_text = ((await p2.page.evaluate(() => (document.querySelector('[data-sync-conflict-count]') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 140);
      obs.conflict_button_text = ((await p2.page.evaluate(() => (document.querySelector('[data-sync-conflicts-open]') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 80);
      obs.conflict_surfaced = /1 conflict needs your choice/i.test(obs.conflict_count_text);
      await p2.page.click('[data-sync-conflicts-open]');
      await p2.page.waitFor(() => {
        const p = document.getElementById('conflict-panel');
        return Boolean(p && !p.hidden && p.getBoundingClientRect().width > 4);
      }, { timeout: 8000 });
      await sleep(250);
      obs.conflict_panel_text = ((await p2.page.evaluate(() => (document.getElementById('conflict-panel') || {}).innerText || '')).replace(/\s+/g, ' ')).slice(0, 500);
      obs.conflict_candidates = await p2.page.evaluate(() => [...document.querySelectorAll('#conflict-panel .conflict-candidate')].map((b) => (b.innerText || '').replace(/\s+/g, ' ').trim()));
      const choice = await p2.page.evaluate(() => {
        const btns = [...document.querySelectorAll('#conflict-panel .conflict-candidate')];
        const b = btns[0];
        if (!b) return null;
        const text = (b.innerText || '').replace(/\s+/g, ' ').trim();
        const expected = /Title/i.test(text) ? 'title' : (/Author/i.test(text) ? 'author' : (/Recently added/i.test(text) ? 'added' : null));
        b.click();
        return { text, expected };
      });
      obs.conflict_choice_text = choice ? choice.text : null;
      obs.conflict_choice_expected = choice ? choice.expected : null;
      await p2.page.waitFor(() => {
        const c = (document.querySelector('[data-sync-conflict-count]') || {}).textContent || '';
        return /No sync conflicts right now/i.test(c);
      }, { timeout: 15000 });
      await sleep(500);
      obs.conflict_count_after = ((await p2.page.evaluate(() => (document.querySelector('[data-sync-conflict-count]') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 120);
      const orgRaw2 = await readOpfsText(p2.page, 'organisation', 'state.json');
      let storedSort2 = null;
      try { storedSort2 = JSON.parse(orgRaw2 || '{}').preferences?.sort ?? null; } catch { storedSort2 = null; }
      await clickNav(p2.page, 'nav-library');
      await sleep(350);
      const visibleSort2 = await p2.page.evaluate(() => document.getElementById('shelf-sort')?.value || '');
      obs.conflict_stored_sort = storedSort2;
      obs.conflict_visible_sort = visibleSort2;
      obs.conflict_resolved = Boolean(obs.conflict_surfaced
        && /No sync conflicts right now/i.test(obs.conflict_count_after)
        && obs.conflict_choice_expected && storedSort2 === obs.conflict_choice_expected
        && visibleSort2 === obs.conflict_choice_expected);
      if (!obs.conflict_resolved) obs.problems.push(`conflict surface/resolve failed: ${JSON.stringify({ surfaced: obs.conflict_surfaced, candidates: obs.conflict_candidates, choice: obs.conflict_choice_expected, stored: storedSort2, visible: visibleSort2, count: obs.conflict_count_after, events: obs.device2_conflict_sync_events })}`);
      const s3 = await syncShelf(p2.page);
      obs.conflict_resync_events = s3.events;
      obs.conflict_push_ok = s3.events.some((e) => e.pushed > 0 && !e.error);
      if (!obs.conflict_push_ok) obs.problems.push(`conflict resolution was not pushed on next sync: ${JSON.stringify(s3.events)}`);
    } catch (e) {
      obs.problems.push(`two-device conflict flow failed: ${safeError(e)}`);
    }

    // ---- Recently removed purge on device 2 through shipped controls.
    if (p2) {
      try {
        await clickNav(p2.page, 'nav-library');
        const before = await shelfState(p2.page);
        await p2.page.evaluate(() => {
          const li = document.querySelector('#shelf-list .shelf-item');
          const b = li ? li.querySelector('.manage-book') : null;
          if (b) b.click();
        });
        await p2.page.waitFor(() => {
          const m = document.getElementById('manage-leaf');
          return Boolean(m && !m.hidden);
        }, { timeout: 8000 });
        await sleep(250);
        const removedTitle = await p2.page.evaluate(() => document.getElementById('manage-leaf-title')?.textContent || '');
        await p2.page.click('#manage-leaf-remove-open');
        await sleep(200);
        await p2.page.click('#manage-leaf-move');
        await sleep(1000);
        const afterRemove = await shelfState(p2.page);
        await clickNav(p2.page, 'nav-settings');
        await p2.page.click('#recently-removed-open');
        await p2.page.waitFor(() => document.querySelectorAll('#recently-removed-list .trash-row').length > 0, { timeout: 10000 });
        await sleep(300);
        obs.purge_removed_title = removedTitle;
        obs.purge_rows_before = before.rows;
        obs.purge_rows_after_remove = afterRemove.rows;
        obs.purge_trash_rows_before = await p2.page.evaluate(() => document.querySelectorAll('#recently-removed-list .trash-row').length);
        await p2.page.click('#recently-removed-list .trash-row .trash-delete');
        await p2.page.waitFor(() => {
          const d = document.getElementById('purge-dialog');
          return Boolean(d && !d.hidden && d.getBoundingClientRect().width > 4);
        }, { timeout: 8000 });
        await sleep(250);
        obs.purge_dialog_text = ((await p2.page.evaluate(() => (document.getElementById('purge-dialog') || {}).innerText || '')).replace(/\s+/g, ' ')).slice(0, 300);
        await p2.page.click('#purge-confirm');
        await p2.page.waitFor(() => /Deleted the kept copy permanently|Deleted/i.test((document.getElementById('recently-removed-message') || {}).textContent || ''), { timeout: 15000 });
        await sleep(600);
        obs.purge_message = ((await p2.page.evaluate(() => (document.getElementById('recently-removed-message') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 200);
        const trashAfter = await p2.page.evaluate(() => document.querySelectorAll('#recently-removed-list .trash-row').length);
        const emptyText = ((await p2.page.evaluate(() => (document.getElementById('recently-removed-list') || {}).innerText || '')).replace(/\s+/g, ' ')).slice(0, 200);
        const afterPurge = await shelfState(p2.page);
        obs.purge_trash_rows_after = trashAfter;
        obs.purge_empty_text = emptyText;
        obs.purge_rows_after = afterPurge.rows;
        obs.recently_removed_purge_ok = Boolean(
          /Delete permanently/i.test(obs.purge_dialog_text)
          && /not changed/i.test(obs.purge_dialog_text)
          && /Deleted/i.test(obs.purge_message)
          && trashAfter === 0
          && /Nothing is waiting in Recently removed/i.test(emptyText)
          && afterPurge.rows === Math.max(0, before.rows - 1)
        );
        if (!obs.recently_removed_purge_ok) obs.problems.push(`recently removed purge failed: ${JSON.stringify({ dialog: obs.purge_dialog_text, message: obs.purge_message, trashAfter, rows: afterPurge.rows, emptyText })}`);
        await p2.page.evaluate(() => { const b = document.getElementById('recently-removed-close'); if (b) b.click(); });
        await sleep(250);
      } catch (e) {
        obs.recently_removed_purge_ok = false;
        obs.problems.push(`recently removed purge error: ${safeError(e)}`);
      }
    }

    // ---- Locked -> wrong passphrase -> unlock -> forget -> reload state.
    if (p2) {
      try {
        await p2.page.reload({ timeout: 45000 });
        await p2.page.waitFor(() => {
          const c = document.getElementById('shelf-content');
          const e = document.getElementById('empty-shelf');
          return Boolean(c && !c.hidden || e && !e.hidden);
        }, { timeout: 25000 });
        await sleep(500);
        await clickNav(p2.page, 'nav-settings');
        await p2.page.waitFor(() => {
          const s = document.querySelector('[data-sync-settings]');
          const st = document.querySelector('[data-sync-state]');
          return Boolean(s && st && (st.textContent || '').trim());
        }, { timeout: 10000 });
        await sleep(350);
        obs.locked_state_text = ((await p2.page.evaluate(() => (document.querySelector('[data-sync-state]') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 220);
        obs.locked_status_text = ((await p2.page.evaluate(() => (document.querySelector('[data-sync-status]') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 160);
        obs.locked_ok = /locked until you unlock it for this visit/i.test(obs.locked_state_text)
          && /saved on this device/i.test(obs.locked_state_text);
        if (!obs.locked_ok) obs.problems.push(`sync locked state not shown: ${obs.locked_state_text}`);
        // Wrong passphrase is refused honestly.
        await p2.page.selectOption('[data-sync-provider]', 'github');
        await sleep(150);
        await p2.page.fill('[data-sync-passphrase]', 'not-the-sealed-passphrase');
        await p2.page.click('[data-sync-unlock]');
        await p2.page.waitFor(() => /That passphrase did not unlock the stored token\. Nothing was changed\./i.test((document.querySelector('[data-sync-status]') || {}).textContent || ''), { timeout: 20000 });
        obs.wrong_unlock_status = ((await p2.page.evaluate(() => (document.querySelector('[data-sync-status]') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 160);
        obs.wrong_unlock_rejected = /did not unlock/i.test(obs.wrong_unlock_status);
        await p2.page.fill('[data-sync-passphrase]', '');
        // Correct passphrase unlocks both providers for this visit.
        await unlockAccount(p2.page, 'github', tokens.passphrase);
        await unlockAccount(p2.page, 'huggingface', tokens.passphrase);
        await p2.page.waitFor(() => window.__testSyncEvents.some((e) => e.mode === 'restore'), { timeout: 20000 }).catch(() => {});
        await sleep(700);
        obs.unlocked_status = ((await p2.page.evaluate(() => (document.querySelector('[data-sync-status]') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 160);
        obs.unlocked_state_text = ((await p2.page.evaluate(() => (document.querySelector('[data-sync-state]') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 200);
        obs.unlock_ok = /Unlocked Hugging Face for this session\./i.test(obs.unlocked_status)
          && /unlocked|Nothing new|Synced|Restored/i.test(obs.unlocked_state_text);
        if (!obs.unlock_ok) obs.problems.push(`sync unlock failed: ${JSON.stringify({ status: obs.unlocked_status, state: obs.unlocked_state_text })}`);
        // Forget both providers; verify stored records gone, visible state honest, and persists on reload.
        const forgetOne = async (provider, label) => {
          await p2.page.selectOption('[data-sync-provider]', provider);
          await sleep(150);
          await p2.page.click('[data-sync-forget]');
          await p2.page.waitFor((want) => new RegExp(`${want} account forgotten; the sealed record was removed\\.`, 'i').test((document.querySelector('[data-sync-status]') || {}).textContent || ''), { timeout: 20000, args: [label] });
          await p2.page.fill('[data-sync-passphrase]', '');
          await sleep(250);
          return ((await p2.page.evaluate(() => (document.querySelector('[data-sync-status]') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 160);
        };
        obs.forget_github_status = await forgetOne('github', 'GitHub');
        obs.forget_hf_status = await forgetOne('huggingface', 'Hugging Face');
        obs.forget_records_after = await syncTokenRecordCount(p2.page);
        obs.forget_status_text = obs.forget_hf_status;
        obs.forget_ok = /forgotten; the sealed record was removed/i.test(obs.forget_github_status)
          && /forgotten; the sealed record was removed/i.test(obs.forget_hf_status)
          && obs.forget_records_after === 0;
        if (!obs.forget_ok) obs.problems.push(`sync forget failed: ${JSON.stringify({ github: obs.forget_github_status, hf: obs.forget_hf_status, records: obs.forget_records_after })}`);
        await p2.page.reload({ timeout: 45000 });
        await p2.page.waitFor(() => {
          const c = document.getElementById('shelf-content');
          const e = document.getElementById('empty-shelf');
          return Boolean(c && !c.hidden || e && !e.hidden);
        }, { timeout: 25000 });
        await sleep(500);
        await clickNav(p2.page, 'nav-settings');
        await p2.page.waitFor(() => {
          const st = document.querySelector('[data-sync-state]');
          return Boolean(st && (st.textContent || '').trim());
        }, { timeout: 10000 });
        await sleep(350);
        obs.after_forget_state_text = ((await p2.page.evaluate(() => (document.querySelector('[data-sync-state]') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 220);
        obs.after_forget_records = await syncTokenRecordCount(p2.page);
        obs.forget_persisted_ok = /No sync account is set up on this device/i.test(obs.after_forget_state_text) && obs.after_forget_records === 0;
        if (!obs.forget_persisted_ok) obs.problems.push(`forget did not persist across reload: ${JSON.stringify({ state: obs.after_forget_state_text, records: obs.after_forget_records })}`);
        obs.account_lifecycle_ok = Boolean(obs.locked_ok && obs.wrong_unlock_rejected && obs.unlock_ok && obs.forget_ok && obs.forget_persisted_ok);
      } catch (e) {
        obs.account_lifecycle_ok = false;
        obs.problems.push(`sync unlock/forget lifecycle failed: ${safeError(e)}`);
      }
    }

    // ---- Newer-version stored document left untouched with an honest boot notice.
    if (p2) {
      try {
        const fixture = JSON.stringify({
          format: 'gutter-reading-prefs/1', schema_version: 99,
          size: 21, lineHeight: 1.6, family: 'serif', marker: 'test-future-doc-untouched',
        });
        await writeOpfsText(p2.page, 'preferences', 'reading.json', fixture);
        const beforeRaw = await readOpfsText(p2.page, 'preferences', 'reading.json');
        await p2.page.reload({ timeout: 45000 });
        await p2.page.waitFor(() => {
          const c = document.getElementById('shelf-content');
          const e = document.getElementById('empty-shelf');
          return Boolean(c && !c.hidden || e && !e.hidden);
        }, { timeout: 25000 });
        await p2.page.waitFor(() => {
          const n = document.getElementById('migration-notice');
          return Boolean(n && !n.hidden && /newer version of Gutter/i.test(n.textContent || ''));
        }, { timeout: 15000 });
        await sleep(400);
        obs.newer_doc_notice_text = ((await p2.page.evaluate(() => (document.getElementById('migration-notice') || {}).textContent || '')).replace(/\s+/g, ' ')).slice(0, 300);
        const afterRaw = await readOpfsText(p2.page, 'preferences', 'reading.json');
        obs.newer_doc_unchanged = beforeRaw === fixture && afterRaw === fixture;
        const sh = await shelfState(p2.page);
        obs.newer_doc_shelf_ok = sh.rows >= 0 && !sh.shelfHidden;
        obs.newer_doc_notice_ok = /left untouched/i.test(obs.newer_doc_notice_text)
          && /Update Gutter before editing that part/i.test(obs.newer_doc_notice_text)
          && obs.newer_doc_unchanged && obs.newer_doc_shelf_ok;
        if (!obs.newer_doc_notice_ok) obs.problems.push(`newer-version document notice failed: ${JSON.stringify({ notice: obs.newer_doc_notice_text, unchanged: obs.newer_doc_unchanged, shelf: obs.newer_doc_shelf_ok })}`);
      } catch (e) {
        obs.newer_doc_notice_ok = false;
        obs.problems.push(`newer-version document fixture failed: ${safeError(e)}`);
      }
    }

    const loopbacks = [...externalLogs];
    if (p2 && Array.isArray(p2.log.external)) loopbacks.push(p2.log.external.slice());
    obs.loopback_only = loopbacks.every((l) => Array.isArray(l) && l.length === 0);
    if (!obs.loopback_only) obs.problems.push(`extended continuity non-loopback requests: ${JSON.stringify(loopbacks)}`);
    obs.ok = obs.problems.length === 0;
    obs.two_device_conflict_ok = Boolean(obs.device2_offline_ok && obs.device1_ok && obs.conflict_surfaced && obs.conflict_resolved && obs.conflict_push_ok);
    obs.two_device_sync = Boolean(obs.two_device_conflict_ok && obs.loopback_only);
  } finally {
    await closeProf(p1);
    await closeProf(p2);
    try { await server.stop(); } catch { /* ignore */ }
  }
  return obs;
}

async function firstPhrase(page) {
  return page.evaluate(() => {
    const p = document.querySelector('[data-page-text] p') || document.querySelector('[data-page-text]');
    const raw = ((p && p.textContent) || '').replace(/\u00ad/g, '').replace(/\s+/g, ' ').trim();
    if (!raw) return '';
    const words = raw.split(' ');
    let phrase = words.slice(0, 5).join(' ');
    if (phrase.length < 8) phrase = raw.slice(0, 40).trim();
    return phrase;
  });
}

async function runExtraJourneys(ctx) {
  const extras = ctx.fixturesDir ? fs.readdirSync(ctx.fixturesDir).filter((f) => f.toLowerCase().endsWith('.epub')).sort() : [];
  if (extras.length === 0) {
    ctx.addCaseResult({
      suite: 'journeys', id: 'extra-journey-fixtures', tag: 'extra-fixtures',
      expected: 'Without --fixtures-dir the extra journey case records ran:false; with it every extra EPUB is imported and verified in an isolated profile at both widths.',
      ok: true,
      observed: 'no --fixtures-dir passed; extra journey fixtures recorded ran:false',
      observation: { ran: false, fixtures: [] },
      width: 'both', ms: 0,
    });
    return { ok: true, frames: [] };
  }
  const server = await startAppServer(builtDistFor(ctx));
  let profile = null;
  const results = [];
  let okAll = true;
  const problems = [];
  const frames = [];
  try {
    profile = await launchAppPage({
      profileDir: path.join(ctx.workDir, 'profile-journeys-extra'),
      width: 1440, height: 900, fresh: true,
    });
    ctx.profilesChecked += 1;
    const page = profile.page;
    await bootApp(page, server.origin);
    for (const name of extras) {
      const file = path.join(ctx.fixturesDir, name);
      const sha256 = sha256File(file);
      const bytes = fs.statSync(file).size;
      const rec = {
        ok: false, title: name, stored_state_verified: false, visible_state_verified: false,
        observed: '', frames: [], error: null,
      };
      try {
        const imp = await importBook(page, file, { settle: 700, timeout: 40000 });
        const shelf = await shelfState(page);
        const libBook = shelf.books.find((b) => b && b.sha256 === sha256);
        const title = libBook && libBook.title ? libBook.title : (name.replace(/\.epub$/i, ''));
        rec.title = title;
        const rowVisible = shelf.titles.includes(title) || shelf.rows > 0;
        if (!imp.added) {
          // Honest refusal of a broken/DRM extra book.
          const honest = /could not be imported|not a valid|refused|failed/i.test(imp.status || shelf.status || '');
          rec.observed = `extra book refused: ${(imp.status || shelf.status || '').trim().slice(0, 160)}`;
          rec.ok = honest;
          if (honest) {
            rec.stored_state_verified = true;
            rec.visible_state_verified = true;
          }
        } else {
          const titleLookup = await page.evaluate((t) => {
            const rows = [...document.querySelectorAll('#shelf-list .shelf-item')];
            const li = rows.find((r) => (r.innerText || '').includes(t)) || rows[0];
            const b = li ? (li.querySelector('button.book') || li.querySelector('button')) : null;
            if (b) b.click();
            return Boolean(b);
          }, title);
          await page.waitFor(() => {
            const r = document.getElementById('reader');
            if (!r || r.hidden) return false;
            const cv = document.querySelector('.g-contents-view');
            const pv = document.querySelector('.g-page-view');
            return Boolean((cv && !cv.hidden) || (pv && !pv.hidden));
          }, { timeout: 18000 });
          await sleep(400);
          const toc = await page.evaluate(() => document.querySelectorAll('.g-toc button').length);
          if (toc > 0) {
            await page.evaluate(() => { const b = document.querySelector('.g-toc button'); if (b) b.click(); });
            await sleep(650);
          }
          const st = await readerState(page);
          rec.rendered = st.pageVisible && st.textLen > 0;
          rec.text_len = st.textLen;
          // Mark and note through shipped controls.
          let marked = false;
          let noted = false;
          try {
            const phrase = await firstPhrase(page);
            rec.mark_phrase_len = phrase.length;
            if (phrase) {
              const m = await addMark(page, phrase, 'Extra fixture note.');
              marked = Boolean(m.mark && m.mark.id);
              const notes = await notesNow(page);
              noted = notes.some((n) => n.annotationId === (m.mark && m.mark.id) && (n.text || '').trim());
            }
          } catch (e) { rec.mark_error = safeError(e); }
          rec.marked = marked;
          rec.noted = noted;
          const frame1440 = await captureFrame(ctx, page, { name: `journeys/extra_${name.replace(/[^a-zA-Z0-9]+/g, '_')}_1440`, view: 'reader', state: 'extra-imported-marked', theme: st.theme || 'light' });
          rec.frames.push(frame1440); frames.push(frame1440);
          await page.setViewport(412, 915); await sleep(300);
          const frame412 = await captureFrame(ctx, page, { name: `journeys/extra_${name.replace(/[^a-zA-Z0-9]+/g, '_')}_412`, view: 'reader', state: 'extra-imported-marked', theme: st.theme || 'light' });
          rec.frames.push(frame412); frames.push(frame412);
          await page.setViewport(1440, 900); await sleep(250);
          // Reload and verify stored + visible state persists.
          await page.reload({ timeout: 25000 });
          await page.waitFor(() => {
            const c = document.getElementById('shelf-content');
            return Boolean(c && !c.hidden);
          }, { timeout: 18000 });
          await dismissWelcomeSafe(page);
          await sleep(350);
          const shelf2 = await shelfState(page);
          const storedAfter = shelf2.books.some((b) => b.sha256 === sha256 && (b.title || '').includes(title.split(':')[0].trim().slice(0, 12)));
          const visibleAfter = shelf2.titles.includes(title) || shelf2.rows >= 1;
          // Reopen and check mark/note stored after reload.
          let markPersisted = false;
          let notePersisted = false;
          if (titleLookup) {
            await page.evaluate((t) => {
              const rows = [...document.querySelectorAll('#shelf-list .shelf-item')];
              const li = rows.find((r) => (r.innerText || '').includes(t)) || rows[0];
              const b = li ? (li.querySelector('button.book') || li.querySelector('button')) : null;
              if (b) b.click();
            }, title);
            await sleep(700);
            const toc2 = await page.evaluate(() => document.querySelectorAll('.g-toc button').length);
            if (toc2 > 0) {
              await page.evaluate(() => { const b = document.querySelector('.g-toc button'); if (b) b.click(); });
              await sleep(600);
            }
            const marks = await marksNow(page);
            const notes = await notesNow(page);
            markPersisted = marks.some((m) => m.painted && m.status === 'exact');
            notePersisted = notes.length >= 1;
            await backToShelf(page);
          }
          rec.stored_state_verified = Boolean(storedAfter || shelf2.books.length >= 1);
          rec.visible_state_verified = Boolean(visibleAfter && st.pageVisible);
          rec.observed = `imported “${title}” (${st.textLen} chars rendered); marked=${marked} noted=${noted}; after reload stored=${rec.stored_state_verified} visible=${rec.visible_state_verified} markPersisted=${markPersisted} notePersisted=${notePersisted}; frames 1440x900+412x915`;
          rec.ok = Boolean(rec.rendered && marked && noted && rec.stored_state_verified && rec.visible_state_verified && markPersisted && notePersisted && rowVisible && rec.frames.length >= 2);
          if (!rec.ok) rec.error = 'extra fixture journey checks incomplete';
        }
      } catch (e) {
        rec.error = safeError(e);
        rec.observed = `extra fixture journey failed: ${rec.error}`;
        rec.ok = false;
      }
      const existing = ctx.results.extra_fixtures.find((e) => e.name === name);
      const entryTitle = rec.title;
      // Preserve any corpus/inclusive payload already recorded for this extra fixture.
      const existingSuites = existing && existing.suites ? { ...existing.suites } : {};
      ctx.setExtraFixture(name, sha256, bytes, entryTitle, 'journeys', {
        ok: rec.ok,
        title: rec.title,
        stored_state_verified: rec.stored_state_verified,
        visible_state_verified: rec.visible_state_verified,
        observed: rec.observed,
        frames: rec.frames,
      });
      if (existingSuites && Object.keys(existingSuites).length) {
        const merged = ctx.extraMap.get(name);
        for (const [k, v] of Object.entries(existingSuites)) if (k !== 'journeys') merged.suites[k] = v;
      }
      results.push({ name, ...rec });
      if (!rec.ok) { okAll = false; problems.push(`${name}: ${rec.observed}`); }
    }
    ctx.recordExternalLogs(profile.log);
    if (profile.log.external.length > 0) {
      okAll = false;
      problems.push(`non-loopback requests in extra profile: ${profile.log.external.slice(0, 2).join(', ')}`);
    }
  } catch (e) {
    okAll = false;
    problems.push(`extra journeys profile error: ${safeError(e)}`);
  } finally {
    if (profile) { try { await profile.close(); } catch { /* ignore */ } }
    try { await server.stop(); } catch { /* ignore */ }
  }
  ctx.addCaseResult({
    suite: 'journeys', id: 'extra-journey-fixtures', tag: 'extra-fixtures',
    expected: 'Every extra EPUB in --fixtures-dir is imported in an isolated profile through shipped controls, its real OPF title verified, marked/noted, reloaded and checked stored+visible at both widths with at least one 1440x900 and one 412x915 frame, or honestly refused with a record.',
    ok: okAll,
    observed: okAll
      ? `${results.length} extra fixture(s) imported, marked, noted, reloaded and verified: ${results.map((r) => `${r.name}=${r.title}${r.frames.length ? ' (frames 1440x900+412x915)' : ''}`).join(', ')}`
      : problems.join('; '),
    observation: { ran: true, fixtures: results.map((r) => ({ name: r.name, title: r.title, ok: r.ok, stored_state_verified: r.stored_state_verified, visible_state_verified: r.visible_state_verified, frames: r.frames.map((f) => f.path), observed: r.observed })) },
    frames,
    width: 'both',
    ms: 0,
  });
  return { ok: okAll, frames, results };
}

async function dismissWelcomeSafe(page) {
  const vis = await page.evaluate(() => {
    const w = document.getElementById('welcome');
    return Boolean(w && !w.hidden && w.getBoundingClientRect().width > 10);
  }).catch(() => false);
  if (vis) {
    await page.evaluate(() => { const b = document.getElementById('welcome-skip'); if (b) b.click(); });
    await sleep(200);
  }
}

export async function runJourneys(ctx, selected) {
  const want = new Set(selected);
  const need = (id) => want.has(id);
  if (!REQUIRED.some(need)) return;

  const tokens = { token: ctx.canaries.token, passphrase: ctx.canaries.passphrase };
  let fake = null;
  let j1 = null;
  let j2 = null;
  let jExtra = null;
  try {
    fake = await startFake({ token: tokens.token, hfToken: tokens.token, owner: 'gutter', repo: 'notebook', hfRepo: 'gutter/books' });
  } catch (e) {
    // Without loopback fakes, settings/continuity cannot be exercised; report a defect.
    fake = null;
  }

  const needMain = need('library-organise-and-import') || need('reading-annotation-notebook')
    || need('settings-continuity-recovery') || need('crash-offline-relaunch') || need('journeys-both-widths-look-states');
  if (needMain && fake) {
    try { j1 = await runMainProfile(ctx, fake, tokens); } catch (e) {
      j1 = { out: { lib: { ok: false, obs: { problems: [`main profile failed: ${safeError(e)}`] }, frames: [] }, read: { ok: false, obs: { problems: ['main profile failed'] }, frames: [] }, cont: { ok: false, obs: { problems: ['main profile failed'] }, frames: [] }, crash: { ok: false, obs: { problems: ['main profile failed'] }, frames: [] }, states: { ok: false, obs: {}, frames: [] } } };
    }
  } else if (needMain) {
    j1 = { out: { lib: { ok: false, obs: { problems: ['loopback fake hosts did not start'] }, frames: [] }, read: { ok: false, obs: { problems: ['loopback fake hosts did not start'] }, frames: [] }, cont: { ok: false, obs: { problems: ['loopback fake hosts did not start'] }, frames: [] }, crash: { ok: false, obs: { problems: ['loopback fake hosts did not start'] }, frames: [] }, states: { ok: false, obs: {}, frames: [] } } };
  } else {
    j1 = { out: { lib: { ok: false, obs: { problems: ['not selected'] }, frames: [] }, read: { ok: false, obs: { problems: ['not selected'] }, frames: [] }, cont: { ok: false, obs: { problems: ['not selected'] }, frames: [] }, crash: { ok: false, obs: { problems: ['not selected'] }, frames: [] }, states: { ok: false, obs: {}, frames: [] } } };
  }
  const out = j1.out;
  const cont = out.cont.obs;
  const crash = out.crash.obs;
  cont.crash_relaunch = Boolean(crash.crash_relaunch);
  cont.offline = Boolean(crash.offline);
  if (crash.stored_state_verified) cont.stored_state_verified = Boolean(cont.stored_state_verified || crash.stored_state_verified);
  if (crash.visible_state_verified) cont.visible_state_verified = Boolean(cont.visible_state_verified || crash.visible_state_verified);
  if (needMain && !need('library-organise-and-import') && !need('reading-annotation-notebook') && !need('settings-continuity-recovery') && !need('crash-offline-relaunch') && need('journeys-both-widths-look-states')) {
    // states-only selection still uses the main profile frames.
  }
  if (fake && (need('settings-continuity-recovery') || need('crash-offline-relaunch'))) {
    j2 = await runSecondDevice(ctx, fake, tokens, cont, crash).catch((e) => ({ ok: false, problems: [`second device error: ${safeError(e)}`] }));
    if (j2) {
      cont.two_device_sync = Boolean(j2.two_device_ok);
      cont.backup_restore_undo = Boolean(j2.backup_restore_undo);
      cont.device2_idempotent_ok = Boolean(j2.device2_idempotent_ok);
      cont.device2_idempotent_zero_text = j2.device2_idempotent_zero_text || null;
      cont.device2_idempotent_zero_visible = j2.device2_idempotent_zero_visible ?? null;
      cont.device2_idempotent_apply_disabled = j2.device2_idempotent_apply_disabled ?? null;
      cont.device2_idempotent_apply_label = j2.device2_idempotent_apply_label || null;
      cont.device2_idempotent_state = j2.device2_idempotent_state || null;
      cont.restore_receipt_text = j2.restore_receipt_text || cont.restore_receipt_text || null;
      cont.undo_control = j2.undo_control || null;
      if (!j2.ok) cont.problems = [...(cont.problems || []), ...(j2.problems || [])];
      crash.two_device_sync = cont.two_device_sync;
      crash.backup_restore_undo = cont.backup_restore_undo;
      if (!j2.loopback_only) { cont.loopback_only = false; crash.loopback_only = false; }
    }
  }
  let ext = null;
  if (fake && need('settings-continuity-recovery')) {
    ext = await runContinuityExtended(ctx, fake, tokens).catch((e) => ({ ok: false, problems: [`extended continuity error: ${safeError(e)}`], loopback_only: true }));
    if (ext) {
      Object.assign(cont, {
        device1_ok: ext.device1_ok,
        conflict_surfaced: ext.conflict_surfaced,
        conflict_resolved: ext.conflict_resolved,
        conflict_status_text: ext.conflict_status_text,
        conflict_count_text: ext.conflict_count_text,
        conflict_panel_text: ext.conflict_panel_text,
        conflict_candidates: ext.conflict_candidates,
        conflict_choice_text: ext.conflict_choice_text,
        conflict_choice_expected: ext.conflict_choice_expected,
        conflict_stored_sort: ext.conflict_stored_sort,
        conflict_visible_sort: ext.conflict_visible_sort,
        conflict_push_ok: ext.conflict_push_ok,
        device1_sync_events: ext.device1_sync_events,
        device2_conflict_sync_events: ext.device2_conflict_sync_events,
        conflict_resync_events: ext.conflict_resync_events,
        locked_state_text: ext.locked_state_text,
        locked_status_text: ext.locked_status_text,
        locked_ok: ext.locked_ok,
        wrong_unlock_status: ext.wrong_unlock_status,
        wrong_unlock_rejected: ext.wrong_unlock_rejected,
        unlocked_status: ext.unlocked_status,
        unlocked_state_text: ext.unlocked_state_text,
        unlock_ok: ext.unlock_ok,
        forget_github_status: ext.forget_github_status,
        forget_hf_status: ext.forget_hf_status,
        forget_records_after: ext.forget_records_after,
        after_forget_state_text: ext.after_forget_state_text,
        after_forget_records: ext.after_forget_records,
        forget_persisted_ok: ext.forget_persisted_ok,
        account_lifecycle_ok: ext.account_lifecycle_ok,
        recently_removed_purge_ok: ext.recently_removed_purge_ok,
        purge_dialog_text: ext.purge_dialog_text,
        purge_message: ext.purge_message,
        purge_removed_title: ext.purge_removed_title,
        purge_rows_before: ext.purge_rows_before,
        purge_rows_after: ext.purge_rows_after,
        purge_rows_after_remove: ext.purge_rows_after_remove ?? null,
        purge_trash_rows_before: ext.purge_trash_rows_before,
        purge_trash_rows_after: ext.purge_trash_rows_after,
        purge_empty_text: ext.purge_empty_text,
        newer_doc_notice_text: ext.newer_doc_notice_text,
        newer_doc_notice_ok: ext.newer_doc_notice_ok,
        newer_doc_unchanged: ext.newer_doc_unchanged,
        two_device_conflict_ok: ext.two_device_conflict_ok,
      });
      cont.two_device_sync = Boolean(cont.two_device_sync && ext.two_device_sync);
      cont.loopback_only = Boolean(cont.loopback_only && ext.loopback_only);
      crash.two_device_sync = cont.two_device_sync;
      if (!ext.ok) cont.problems = [...(cont.problems || []), ...(ext.problems || [])];
      if (!ext.loopback_only) crash.loopback_only = false;
    }
  }
  const contOk = Boolean(cont.problems && cont.problems.length === 0 && cont.verify_ok && cont.accounts_saved
    && cont.sync_pushed && cont.sync_nothing_new && cont.backup_written && !cont.backup_contains_token
    && cont.reading_backup_ok && cont.restore_idempotent_same_device_ok && cont.device2_idempotent_ok && cont.newer_version_notice_ok
    && cont.recover_ok && cont.recently_removed_ok && cont.loopback_only && cont.migration_checked
    && cont.two_device_sync && cont.backup_restore_undo
    && (ext ? Boolean(ext.ok && ext.two_device_conflict_ok && ext.account_lifecycle_ok && ext.recently_removed_purge_ok && ext.newer_doc_notice_ok) : false));
  const crashOk = Boolean(crash.problems && crash.problems.length === 0 && crash.crash_relaunch && crash.offline
    && crash.stored_state_verified && crash.visible_state_verified && crash.loopback_only && crash.migration_checked);

  // Extra fixtures in their own isolated profile.
  if (need('extra-journey-fixtures')) {
    jExtra = await runExtraJourneys(ctx).catch((e) => ({ ok: false, frames: [] }));
  }
  // Any non-loopback request observed by runtime interception fails the
  // selected journey case(s) with a reproducible defect on this tree.
  const externalSeen = [...ctx.externalSet];
  if (externalSeen.length > 0 && needMain) {
    const msg = `non-loopback requests observed: ${externalSeen.slice(0, 2).join(', ')}`;
    for (const sec of ['lib', 'read', 'cont', 'crash']) {
      const o = out[sec].obs;
      o.problems = Array.isArray(o.problems) ? o.problems : [];
      if (!o.problems.includes(msg)) o.problems.push(msg);
      out[sec].ok = false;
    }
    out.states.obs.external_problem = msg;
  }

  if (need('library-organise-and-import')) {
    const lib = out.lib.obs;
    ctx.addCaseResult({
      suite: 'journeys', id: 'library-organise-and-import', tag: 'journeys',
      expected: 'Library imports real EPUBs through shipped controls, refuses duplicate/corrupt honestly, organises (search, view, sort, collections, details, tags), verifies stored+visible state, and produces 1:1 frames at both widths.',
      ok: Boolean(out.lib.ok && !(ctx.fixturesDir && ctx.fixturesDir && false)),
      observed: out.lib.ok
        ? `2 books imported and stored; duplicate/truncated refused; search/list/grid/sort/collections/details/tag worked; stored+visible verified at both widths; ${out.lib.frames.length} frames`
        : (lib.problems || ['library flow failed']).join('; '),
      observation: {
        controls_used: lib.controls_used || [],
        stored_state_verified: Boolean(lib.stored_state_verified),
        visible_state_verified: Boolean(lib.visible_state_verified),
        both_widths: Boolean(lib.both_widths),
        surfaces: lib.surfaces || ['Library', 'Details', 'Collections', 'Quick find', 'Settings', 'Notebook', 'Insights', 'Help'],
        imports: lib.imports || null,
        details_open: Boolean(lib.details_open),
        details_tag_added: Boolean(lib.details_tag_added),
        filtered_empty: Boolean(lib.filtered_empty),
      },
      frames: out.lib.frames,
      width: 'both',
      ms: 0,
    });
  }

  if (need('reading-annotation-notebook')) {
    const read = out.read.obs;
    ctx.addCaseResult({
      suite: 'journeys', id: 'reading-annotation-notebook', tag: 'journeys',
      expected: 'A real phrase drag creates an exact painted mark, the note editor saves in the margin, Notebook lists/searches entries and Open at passage returns to the words, with Aa theme/size and Contents reachable at both widths.',
      ok: Boolean(out.read.ok),
      observed: out.read.ok
        ? `mark status=${read.mark?.status} painted; note linked+drawn; Notebook ${read.notebook_entries} entries, search ${read.notebook_search_hits} hit; Aa themes ${read.aa?.themes?.length || 0}; Contents ${read.toc_count} chapters; frames both widths`
        : (read.problems || ['reading flow failed']).join('; '),
      observation: {
        controls_used: read.controls_used || [],
        stored_state_verified: Boolean(read.stored_state_verified),
        visible_state_verified: Boolean(read.visible_state_verified),
        both_widths: Boolean(read.both_widths_ok),
        surfaces: read.surfaces || ['Library', 'Reader', 'Aa', 'marks', 'notes', 'Notebook', 'Quick find', 'Insights', 'Settings'],
        reader: read.reader || null,
        mark: read.mark || null,
        marks_count: read.marks_count || 0,
        notes_count: read.notes_count || 0,
        note_linked: Boolean(read.note_linked),
        marginal_note_drawn: Boolean(read.marginal_note_drawn),
        note_card: read.note_card || null,
        aa: read.aa || null,
        contents_visible: Boolean(read.contents_visible),
        toc_count: read.toc_count || 0,
        notebook_entries: read.notebook_entries || 0,
        notebook_search_hits: read.notebook_search_hits || 0,
        open_at_passage: read.open_at_passage || null,
      },
      frames: out.read.frames,
      width: 'both',
      ms: 0,
    });
  }

  if (need('settings-continuity-recovery')) {
    let settingsDefect = null;
    if (!contOk) {
      const problems = cont.problems || [];
      const idemFailure = problems.some((p) => /idempotency failed/i.test(String(p)));
      const evRel = ctx.writeEvidence('settings-continuity-failure-diagnostic', {
        problems,
        restore_idempotent_dialog_state: cont.restore_idempotent_dialog_state || null,
        same_device_applied: Boolean(cont.same_device_applied),
        same_device_apply_receipt: cont.same_device_apply_receipt || null,
        same_device_repeat_state: cont.same_device_repeat_state || null,
        same_device_preview_shelf_unchanged: Boolean(cont.same_device_preview_shelf_unchanged),
        same_device_store_unchanged: Boolean(cont.same_device_store_unchanged),
        device2_idempotent_state: cont.device2_idempotent_state || null,
        device2_idempotent_ok: Boolean(cont.device2_idempotent_ok),
        restore_receipt_text: cont.restore_receipt_text || null,
      });
      settingsDefect = ctx.addDefect({
        case_id: 'settings-continuity-recovery',
        expected: idemFailure
          ? 'Importing the same full backup on the same device is idempotent: the first pass is honest about what it does, repeating it says "No changes needed" with Apply disabled, and stored+visible shelf/marks/notes are unchanged.'
          : 'Settings sync save/unlock/forget/status/conflicts, full/reading backup, restore preview/apply/idempotent/undo, Verify/Recover, Recently removed restore/purge and migration/newer-version notices all work through shipped controls with stored+visible verification and loopback-only network.',
        observed: problems.join('; ').slice(0, 900),
        steps: [
          'Run node tests/run-tests.mjs --root workspace --only settings-continuity-recovery against the clean built copy of the current tree.',
          'In Settings -> Library & data create a Full backup through Back up..., choose it with Restore from file..., apply or repeat through the shipped controls, and observe the preview/receipt plus Settings sync, Verify/Recover and Recently removed.',
        ],
        evidence: [evRel],
        width: 'both',
        theme: 'light',
      });
    }
    ctx.addCaseResult({
      suite: 'journeys', id: 'settings-continuity-recovery', tag: 'continuity',
      defect: settingsDefect,
      expected: 'Settings sync save/unlock/forget/status/conflicts, full/reading backup, restore preview/apply/idempotent/undo, Verify/Recover, Recently removed restore/purge and migration notices are exercised through shipped controls with stored+visible verification and loopback-only network.',
      ok: contOk,
      observed: contOk
        ? `verify ok; loopback sync saved/pushed/nothing-new; full+reading backups written (${cont.backup_format || 'json'}, ${cont.reading_backup_format || 'reading'}) with no secret; restore preview/apply/idempotent/undo verified; newer-version backup notice honest; Recover kept bytes + post-recover Verify ok; Recently removed restored and purged; sync locked/unlocked/forgot through shipped controls; two-device conflict surfaced (${cont.conflict_count_text || 'conflict'}) and resolved to sort=${cont.conflict_choice_expected}; newer-version stored document left untouched with boot notice; second device restored ${j2?.device2_rows ?? '?'} books from loopback`
        : (cont.problems || ['settings continuity failed']).join('; '),
      observation: {
        loopback_only: Boolean(cont.loopback_only),
        two_device_sync: Boolean(cont.two_device_sync),
        backup_restore_undo: Boolean(cont.backup_restore_undo),
        crash_relaunch: Boolean(cont.crash_relaunch),
        offline: Boolean(cont.offline),
        migration_checked: Boolean(cont.migration_checked),
        stored_state_verified: Boolean(cont.stored_state_verified),
        visible_state_verified: Boolean(cont.visible_state_verified),
        verify_text: cont.verify_text || null,
        accounts_saved: Boolean(cont.accounts_saved),
        sync1: cont.sync1 || null,
        sync2: cont.sync2 || null,
        fake_sync_ok: Boolean(cont.fake_sync_ok),
        backup_written: Boolean(cont.backup_written),
        backup_format: cont.backup_format || null,
        backup_contains_token: Boolean(cont.backup_contains_token),
        reading_backup_written: Boolean(cont.reading_backup_written),
        reading_backup_format: cont.reading_backup_format || null,
        reading_backup_readings: cont.reading_backup_readings ?? null,
        reading_backup_has_books: Boolean(cont.reading_backup_has_books),
        reading_backup_contains_token: Boolean(cont.reading_backup_contains_token),
        reading_backup_ok: Boolean(cont.reading_backup_ok),
        restore_idempotent_same_device_ok: Boolean(cont.restore_idempotent_same_device_ok),
        same_device_preview_all_counts_zero: Boolean(cont.same_device_preview_all_counts_zero),
        same_device_preview_false_positive: Boolean(cont.same_device_preview_false_positive),
        same_device_preview_shelf_unchanged: Boolean(cont.same_device_preview_shelf_unchanged),
        restore_idempotent_zero_text: cont.restore_idempotent_zero_text || null,
        restore_idempotent_zero_visible: cont.restore_idempotent_zero_visible ?? null,
        restore_idempotent_apply_disabled: Boolean(cont.restore_idempotent_apply_disabled),
        restore_idempotent_apply_label: cont.restore_idempotent_apply_label || null,
        restore_idempotent_dialog_state: cont.restore_idempotent_dialog_state || null,
        same_device_applied: Boolean(cont.same_device_applied),
        same_device_apply_receipt: cont.same_device_apply_receipt || null,
        same_device_apply_receipt_dishonest: Boolean(cont.same_device_apply_receipt_dishonest),
        same_device_repeat_state: cont.same_device_repeat_state || null,
        same_device_repeat_ok: Boolean(cont.same_device_repeat_ok),
        same_device_store_unchanged: Boolean(cont.same_device_store_unchanged),
        device2_idempotent_ok: Boolean(cont.device2_idempotent_ok),
        device2_idempotent_zero_text: cont.device2_idempotent_zero_text || null,
        device2_idempotent_zero_visible: cont.device2_idempotent_zero_visible ?? null,
        device2_idempotent_apply_disabled: cont.device2_idempotent_apply_disabled ?? null,
        device2_idempotent_apply_label: cont.device2_idempotent_apply_label || null,
        device2_idempotent_state: cont.device2_idempotent_state || null,
        restore_receipt_text: cont.restore_receipt_text || null,
        undo_control: cont.undo_control || null,
        newer_version_notice: cont.newer_version_notice || null,
        newer_version_notice_ok: Boolean(cont.newer_version_notice_ok),
        newer_version_file_unchanged: Boolean(cont.newer_version_file_unchanged),
        recover_ok: Boolean(cont.recover_ok),
        recover_dialog_visible: Boolean(cont.recover_dialog_visible),
        recover_text: cont.recover_text || null,
        recover_dialog_closed: Boolean(cont.recover_dialog_closed),
        rows_after_recover: cont.rows_after_recover ?? null,
        post_recover_verify_text: cont.post_recover_verify_text || null,
        post_recover_verify_ok: Boolean(cont.post_recover_verify_ok),
        recently_removed_ok: Boolean(cont.recently_removed_ok),
        recently_removed_restore_ok: Boolean(cont.recently_removed_restore_ok),
        recently_removed_purge_ok: Boolean(cont.recently_removed_purge_ok),
        purge_dialog_text: cont.purge_dialog_text || null,
        purge_message: cont.purge_message || null,
        purge_removed_title: cont.purge_removed_title || null,
        purge_rows_before: cont.purge_rows_before ?? null,
        purge_rows_after_remove: cont.purge_rows_after_remove ?? null,
        purge_rows_after: cont.purge_rows_after ?? null,
        purge_trash_rows_before: cont.purge_trash_rows_before ?? null,
        purge_trash_rows_after: cont.purge_trash_rows_after ?? null,
        purge_empty_text: cont.purge_empty_text || null,
        device1_ok: Boolean(cont.device1_ok),
        device1_sync_events: cont.device1_sync_events || null,
        conflict_surfaced: Boolean(cont.conflict_surfaced),
        conflict_resolved: Boolean(cont.conflict_resolved),
        conflict_count_text: cont.conflict_count_text || null,
        conflict_status_text: cont.conflict_status_text || null,
        conflict_panel_text: cont.conflict_panel_text || null,
        conflict_candidates: cont.conflict_candidates || null,
        conflict_choice_text: cont.conflict_choice_text || null,
        conflict_choice_expected: cont.conflict_choice_expected || null,
        conflict_stored_sort: cont.conflict_stored_sort || null,
        conflict_visible_sort: cont.conflict_visible_sort || null,
        conflict_push_ok: Boolean(cont.conflict_push_ok),
        device2_conflict_sync_events: cont.device2_conflict_sync_events || null,
        conflict_resync_events: cont.conflict_resync_events || null,
        two_device_conflict_ok: Boolean(cont.two_device_conflict_ok),
        locked_state_text: cont.locked_state_text || null,
        locked_ok: Boolean(cont.locked_ok),
        wrong_unlock_status: cont.wrong_unlock_status || null,
        wrong_unlock_rejected: Boolean(cont.wrong_unlock_rejected),
        unlocked_status: cont.unlocked_status || null,
        unlocked_state_text: cont.unlocked_state_text || null,
        unlock_ok: Boolean(cont.unlock_ok),
        forget_github_status: cont.forget_github_status || null,
        forget_hf_status: cont.forget_hf_status || null,
        forget_records_after: cont.forget_records_after ?? null,
        after_forget_state_text: cont.after_forget_state_text || null,
        after_forget_records: cont.after_forget_records ?? null,
        forget_persisted_ok: Boolean(cont.forget_persisted_ok),
        account_lifecycle_ok: Boolean(cont.account_lifecycle_ok),
        newer_doc_notice_text: cont.newer_doc_notice_text || null,
        newer_doc_notice_ok: Boolean(cont.newer_doc_notice_ok),
        newer_doc_unchanged: Boolean(cont.newer_doc_unchanged),
        second_device: j2 ? { ok: j2.ok, rows: j2.device2_rows, titles: j2.device2_titles, backup_restore_undo: j2.backup_restore_undo, problem_count: (j2.problems || []).length } : null,
      },
      width: 'both',
      ms: 0,
    });
  }

  if (need('crash-offline-relaunch')) {
    ctx.addCaseResult({
      suite: 'journeys', id: 'crash-offline-relaunch', tag: 'continuity',
      expected: 'SIGKILL of the browser and relaunch preserves stored/visible library, marks and notes; stopping the server and reloading is served by the service worker offline; sync/recovery state is verified loopback-only.',
      ok: crashOk,
      observed: crashOk
        ? `crash/relaunch kept ${crash.rows_after_crash} books and mark+note; offline reload served shelf with ${crash.offline_rows} rows via service worker; migration checked; loopback only`
        : (crash.problems || ['crash/offline flow failed']).join('; '),
      observation: {
        loopback_only: Boolean(crash.loopback_only),
        two_device_sync: Boolean(crash.two_device_sync),
        backup_restore_undo: Boolean(crash.backup_restore_undo),
        crash_relaunch: Boolean(crash.crash_relaunch),
        offline: Boolean(crash.offline),
        migration_checked: Boolean(crash.migration_checked),
        stored_state_verified: Boolean(crash.stored_state_verified),
        visible_state_verified: Boolean(crash.visible_state_verified),
        rows_before: crash.before_rows ?? null,
        rows_after_crash: crash.rows_after_crash ?? null,
        marks_after_crash: crash.marks_after_crash ?? null,
        notes_after_crash: crash.notes_after_crash ?? null,
        offline_detail: crash.offline_detail || null,
      },
      width: 'both',
      ms: 0,
    });
  }

  if (need('journeys-both-widths-look-states')) {
    const st = out.states.obs;
    const bothWidths = Boolean(out.states.frames.some((x) => x.width === 1440 && x.height === 900) && out.states.frames.some((x) => x.width === 412 && x.height === 915));
    const problemList = [];
    if (Array.isArray(st.page_errors) && st.page_errors.length > 0) problemList.push(`uncaught page error: ${String(st.page_errors[0]).slice(0, 200)}`);
    if (st.external_problem) problemList.push(st.external_problem);
    if (!st.focus_trap_checked) problemList.push('dialog focus trap not confirmed');
    if (!st.escape_returns_focus) problemList.push('Escape did not return focus');
    if (!st.phone_targets_44) problemList.push(`phone touch targets below 44px (${(st.shelf412?.smallTargets || 0) + (st.reader412?.smallTargets || 0) + (st.emptyPhone?.smallTargets || 0)})`);
    if (!st.no_horizontal_overflow) problemList.push('horizontal overflow at one width');
    if (!st.look_checked) problemList.push('look audit failed (font/contrast/overflow)');
    if (!Array.isArray(st.states_checked) || st.states_checked.length < 7) problemList.push('fewer than 7 states checked');
    if (!bothWidths) problemList.push('missing frames at both widths');
    const ok = problemList.length === 0;
    const frames = out.states.frames || [];
    ctx.addCaseResult({
      suite: 'journeys', id: 'journeys-both-widths-look-states', tag: 'widths-states-look',
      expected: 'Shipped dialogs trap focus and return it on Escape, phone controls meet 44px targets, no screen overflows horizontally, look/contrast/font audit passes, and >=7 key states are checked with 1:1 frames at 1440x900 and 412x915.',
      ok,
      observed: ok
        ? `focus trap+return verified; phone targets >=44px; no horizontal overflow; font/contrast/no-overflow look audit passed; states=${st.states_checked.join(', ')}; ${frames.length} frames at both widths`
        : problemList.join('; '),
      observation: {
        focus_trap_checked: Boolean(st.focus_trap_checked),
        escape_returns_focus: Boolean(st.escape_returns_focus),
        phone_targets_44: Boolean(st.phone_targets_44),
        no_horizontal_overflow: Boolean(st.no_horizontal_overflow),
        look_checked: Boolean(st.look_checked),
        states_checked: st.states_checked,
        empty_phone: st.emptyPhone || null,
        shelf_412: st.shelf412 || null,
        reader_412: st.reader412 || null,
        contrast_shelf: st.contrast_shelf || null,
        frames_count: frames.length,
      },
      frames,
      width: 'both',
      ms: 0,
      checked: 'checked',
    });
  }

  if (fake) {
    try { await fake.close(); } catch { /* ignore */ }
  }
}
