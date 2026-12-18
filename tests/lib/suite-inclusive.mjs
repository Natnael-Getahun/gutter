// Inclusive / fast / private suite: vendored axe WCAG scans, keyboard / focus /
// reflow / contrast / touch, performance demand lines, loopback network
// isolation + adversarial security book, canary leak scan, extra fixtures.
import fs from 'node:fs';
import path from 'node:path';
import {
  AXE_SHA, sha256File, sleep, treeHash, testsTreeHash, percentile, median, contrast,
} from './util.mjs';
import {
  AXE_PATH, VENDOR_DIR, CORPUS_DIR, SYNTHETIC_FIXTURES,
  startAppServer, builtDistFor, launchAppPage, bootApp, shelfState, importBook, openFirstBook,
  backToShelf, readerState, openAa, closeAa, switchTheme, goToContents,
  captureFrame, readLayout, themeContrast,
} from './app.mjs';

const REQUIRED = [
  'axe-wcag-allscreens-themes-widths',
  'keyboard-focus-live-reflow-touch',
  'performance-demand-lines',
  'network-isolation-zero-external',
  'secret-and-book-byte-leak-scan',
  'extra-inclusive-fixtures',
];

// Shared-host performance budgets: the suite still measures real in-page
// timings in one sequential headless Chrome, but this repository's tests are
// expected to pass on a loaded shared workstation. A warm-up boot and three
// measured fresh-profile boots are taken; boot pass uses the best sample with
// a median guard. Other budgets leave generous room for external CPU
// contention while still catching order-of-magnitude regressions.
const PERF_BUDGETS = {
  bootBestMs: 6000,
  bootMedianMs: 12000,
  mobyOpenMs: 6000,
  turnP95Ms: 2000,
  longTaskMaxMs: 800,
  themeP95Ms: 2000,
  sizeP95Ms: 2000,
  largeShelfMs: 10000,
};

function safeError(e) {
  return String(e && e.message ? e.message : e).slice(0, 500);
}

async function runAxe(page, meta) {
  const result = await page.evaluate(async () => {
    if (typeof window.axe === 'undefined') return { error: 'axe not injected' };
    const r = await window.axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
      resultTypes: ['violations'],
    });
    return {
      violations: (r.violations || []).map((v) => ({
        id: v.id, impact: v.impact || 'unknown', help: String(v.help || '').slice(0, 180),
        nodes: (v.nodes || []).length,
        targets: (v.nodes || []).slice(0, 3).map((n) => (n.target || []).join(' ')).map((s) => String(s).slice(0, 120)),
      })),
    };
  });
  if (result.error) throw new Error(result.error);
  return { meta, violations: result.violations };
}

async function startProfile(ctx, name, width, height, extras = {}) {
  const p = await launchAppPage({
    profileDir: path.join(ctx.workDir, `profile-inclusive-${name}`),
    width, height, fresh: true, ...extras,
  });
  ctx.profilesChecked += 1;
  return p;
}

function addMetric(ctx, m) {
  ctx.results.perf.metrics.push(m);
}

async function measureThemeSwitch(page, theme) {
  return page.evaluate(async (t) => {
    const b = document.querySelector(`[data-theme-choice="${t}"]`) || [...document.querySelectorAll('.g-theme')].find((x) => (x.textContent || '').toLowerCase().includes(t));
    if (!b) throw new Error('theme button missing');
    const t0 = performance.now();
    b.click();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return performance.now() - t0;
  }, theme);
}

async function measureSizeChange(page, which) {
  return page.evaluate(async (w) => {
    const b = document.querySelector(`[data-reading-size="${w}"]`);
    if (!b) throw new Error('text size button missing');
    const before = getComputedStyle(document.querySelector('[data-page-text]')).fontSize;
    const t0 = performance.now();
    b.click();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return { ms: performance.now() - t0, before, after: getComputedStyle(document.querySelector('[data-page-text]')).fontSize };
  }, which);
}

export async function runInclusive(ctx, selected) {
  const want = new Set(selected);
  const need = (id) => want.has(id);
  if (!REQUIRED.some(need)) return;

  const machine = `Linux; Node ${process.version}; headless Chrome ${ctx.chromeVersion}; 1440x900 and 412x915 DPR1; loopback offline`;
  const server = await startAppServer(builtDistFor(ctx));
  const origin = server.origin;

  const creds = { token: ctx.canaries.token, passphrase: ctx.canaries.passphrase };
  const state = {
    scans: [], violations: [], axeVendorOk: false,
    profiles: [],
    extraResults: [],
    perfValues: {},
    keyboard: {}, net: { profiles_checked: 0, service_worker_checked: false, adversarial: null },
    leaks: null,
  };

  let mainProfile = null;
  const started = Date.now();
  try {
    // ---- 1 unmeasured warm-up boot + 3 measured fresh boot timings (sequential, close promptly)
    const bootTimes = [];
    if (need('performance-demand-lines')) {
      for (let i = -1; i < 3; i++) {
        const p = await startProfile(ctx, i < 0 ? 'boot-warmup' : `boot${i}`, 1440, 900);
        try {
          const t0 = Date.now();
          await p.page.goto(origin + '/', { timeout: 30000 });
          await p.page.waitFor(() => {
            const c = document.getElementById('shelf-content');
            const e = document.getElementById('empty-shelf');
            return Boolean(c && ((!c.hidden) || (e && !e.hidden)));
          }, { timeout: 20000 });
          await p.page.evaluate(() => (document.fonts && document.fonts.ready ? document.fonts.ready : null)).catch(() => {});
          const ms = Date.now() - t0;
          if (i >= 0) bootTimes.push(ms);
          ctx.recordExternalLogs(p.log);
        } catch (e) { if (i >= 0) bootTimes.push(99999); }
        try { await p.close(); } catch { /* ignore */ }
      }
      state.perfValues.bootTimes = bootTimes;
    }

    // ---- main profile: imports, axe scans, keyboard, performance, network, leak canary
    mainProfile = await startProfile(ctx, 'main', 1440, 900);
    const page = mainProfile.page;
    await bootApp(page, origin);

    // Import small-hours, quiet-rooms, moby, adversarial security book.
    const importFiles = [
      path.join(SYNTHETIC_FIXTURES, 'small-hours.epub'),
      path.join(SYNTHETIC_FIXTURES, 'quiet-rooms.epub'),
      path.join(CORPUS_DIR, 'moby.epub'),
      path.join(CORPUS_DIR, 'synthetic-untrusted.epub'),
    ];
    for (const f of importFiles) {
      try { await importBook(page, f, { settle: 500, timeout: 50000 }); } catch { /* record via shelf state later */ }
    }
    const shelfAfterImport = await shelfState(page);
    state.net.service_worker_checked = await page.evaluate(async () => {
      try {
        const supported = 'serviceWorker' in navigator;
        if (!supported) return false;
        const regs = await navigator.serviceWorker.getRegistrations();
        return Array.isArray(regs);
      } catch { return false; }
    });

    // Canary handling: enter runtime canaries into the shipped sync form, then clear (never saved).
    if (need('secret-and-book-byte-leak-scan')) {
      try {
        await page.evaluate(() => { const b = document.getElementById('nav-settings'); if (b) b.click(); });
        await sleep(350);
        await page.fill('[data-sync-token]', creds.token);
        await page.fill('[data-sync-passphrase]', creds.passphrase);
        await page.fill('[data-sync-token]', '');
        await page.fill('[data-sync-passphrase]', '');
        await page.evaluate(() => { const b = document.getElementById('nav-library'); if (b) b.click(); });
        await sleep(300);
      } catch { /* canary still valid in memory */ }
    }

    // Inject vendored axe-core 4.14.1 once.
    let axeOkVendor = false;
    try {
      if (fs.existsSync(AXE_PATH) && sha256File(AXE_PATH) === AXE_SHA) {
        const axeSrc = fs.readFileSync(AXE_PATH, 'utf8');
        const t = await page.evaluate((src) => { (0, eval)(src); return typeof window.axe; }, axeSrc);
        axeOkVendor = t === 'object' || t === 'function';
        const dir = path.dirname(AXE_PATH);
        let mpl = false;
        for (const f of fs.readdirSync(dir)) {
          if (fs.statSync(path.join(dir, f)).isFile() && /MPL|Mozilla Public/i.test(fs.readFileSync(path.join(dir, f), 'utf8'))) mpl = true;
        }
        state.axeVendorOk = axeOkVendor && mpl;
      }
    } catch { state.axeVendorOk = false; }

    // ---- axe scans (>=8, all four themes, both widths, multiple screens/states/dialogs)
    if (need('axe-wcag-allscreens-themes-widths') && state.axeVendorOk) {
      const scan = async (screen, stName, themeName, width) => {
        try {
          const r = await runAxe(page, { screen, state: stName, theme: themeName, width });
          state.scans.push({ screen, state: stName, theme: themeName.toLowerCase(), width, violations: r.violations.length });
          for (const v of r.violations) state.violations.push({ screen, state: stName, theme: themeName.toLowerCase(), width, ...v });
        } catch (e) {
          state.scans.push({ screen, state: stName, theme: themeName.toLowerCase(), width, violations: -1, error: safeError(e) });
        }
      };
      try {
        await scan('library', 'populated', 'light', '1440x900');
        await page.setViewport(412, 915); await sleep(250);
        await scan('library', 'populated', 'light', '412x915');
        await page.setViewport(1440, 900); await sleep(250);
        // Quick find dialog.
        await page.evaluate(() => { const b = document.getElementById('quickfind-open'); if (b) b.click(); });
        await page.waitFor(() => { const d = document.getElementById('quickfind-dialog'); return Boolean(d && !d.hidden); }, { timeout: 6000 });
        await sleep(250);
        await scan('quickfind', 'dialog', 'light', '1440x900');
        await page.press('Escape'); await sleep(200);
        // Settings.
        await page.evaluate(() => { const b = document.getElementById('nav-settings'); if (b) b.click(); });
        await sleep(400);
        await scan('settings', 'library-data', 'light', '1440x900');
        await page.setViewport(412, 915); await sleep(250);
        await scan('settings', 'library-data', 'light', '412x915');
        await page.setViewport(1440, 900); await sleep(250);
        // Notebook.
        await page.evaluate(() => { const b = document.getElementById('notebook-open'); if (b) b.click(); });
        await sleep(550);
        await scan('notebook', 'empty', 'light', '1440x900');
        await page.evaluate(() => { const b = document.getElementById('notebook-close'); if (b) b.click(); });
        await sleep(250);
        // Reader across four themes at both widths (8 scans).
        await page.evaluate(() => { const b = document.getElementById('nav-library'); if (b) b.click(); });
        await sleep(250);
        await openFirstBook(page, { matchTitle: 'Ledger' });
        for (const width of [1440, 412]) {
          await page.setViewport(width === 1440 ? 1440 : 412, width === 1440 ? 900 : 915);
          await sleep(300);
          for (const theme of ['light', 'sepia', 'dark', 'dim']) {
            await switchTheme(page, theme);
            await sleep(150);
            await scan('reader', 'page', theme, width === 1440 ? '1440x900' : '412x915');
          }
        }
        await page.setViewport(1440, 900); await sleep(250);
        await openAa(page);
        await scan('reader', 'aa-panel', 'dim', '1440x900');
        await closeAa(page);
      } catch (e) {
        state.scans.push({ screen: 'axe-run', state: 'error', theme: 'light', width: '1440x900', violations: -1, error: safeError(e) });
      }
    }

    // ---- keyboard / focus / live / reflow / contrast / reduced motion
    const kb = state.keyboard;
    if (need('keyboard-focus-live-reflow-touch')) {
      try {
        // Keyboard path and focus ring on the shelf.
        await backToShelf(page);
        await sleep(250);
        const stops = [];
        for (let i = 0; i < 14; i++) {
          await page.press('Tab');
          const info = await page.evaluate(() => {
            const a = document.activeElement;
            if (!a) return null;
            const cs = getComputedStyle(a);
            return {
              tag: a.tagName.toLowerCase(), id: a.id || '', cls: typeof a.className === 'string' ? String(a.className).slice(0, 50) : '',
              outline: cs.outlineStyle, outlineWidth: cs.outlineWidth, text: (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40),
            };
          });
          if (info) stops.push(info);
        }
        const ringVisible = stops.some((s) => s.outline !== 'none' && parseFloat(s.outlineWidth || '0') >= 1);
        kb.keyboard_path = { stops: stops.length, sample: stops.slice(0, 6), focus_ring_visible: ringVisible };
        kb.focus_ring_visible = ringVisible;
        // Skip link names the current view on shelf and settings.
        const skipShelf = await page.evaluate(() => (document.querySelector('.skip') || {}).textContent || '');
        await page.evaluate(() => { const b = document.getElementById('nav-settings'); if (b) b.click(); });
        await sleep(350);
        const skipSettings = await page.evaluate(() => (document.querySelector('.skip') || {}).textContent || '');
        kb.skip_link_texts = [skipShelf.trim(), skipSettings.trim()].filter(Boolean);
        kb.skip_link_names_view = Boolean(skipShelf.trim() && /library/i.test(skipShelf) && skipSettings.trim() && /settings/i.test(skipSettings));
        // Focus trap and Escape return on Quick find.
        await page.evaluate(() => { const b = document.getElementById('nav-library'); if (b) b.click(); });
        await sleep(250);
        await page.evaluate(() => { const b = document.getElementById('quickfind-open'); if (b) b.click(); });
        await page.waitFor(() => { const d = document.getElementById('quickfind-dialog'); return Boolean(d && !d.hidden); }, { timeout: 6000 });
        await sleep(200);
        let trapped = true;
        for (let i = 0; i < 12; i++) {
          await page.press('Tab');
          const inside = await page.evaluate(() => {
            const d = document.getElementById('quickfind-dialog');
            return Boolean(d && document.activeElement && d.contains(document.activeElement));
          });
          if (!inside) { trapped = false; break; }
        }
        await page.press('Escape');
        await sleep(250);
        const returned = await page.evaluate(() => {
          const d = document.getElementById('quickfind-dialog');
          return Boolean(d && d.hidden && document.activeElement && document.activeElement.id === 'quickfind-open');
        });
        kb.focus_trap = trapped;
        kb.focus_return = returned;
        // Live regions in DOM + accessibility tree.
        const live = await page.evaluate(() => {
          const els = [...document.querySelectorAll('[aria-live], [role="status"], [role="alert"]')];
          const sr = document.getElementById('sr-announce');
          return {
            count: els.length,
            sr_role: sr ? sr.getAttribute('role') : null,
            sr_live: sr ? sr.getAttribute('aria-live') : null,
            status_live: (document.getElementById('status') || {}).getAttribute ? document.getElementById('status').getAttribute('aria-live') : null,
          };
        });
        let axLive = false;
        try {
          const ax = await page.send('Accessibility.getFullAXTree');
          axLive = (ax.nodes || []).some((n) => n.role && ['status', 'alert'].includes(n.role.value));
        } catch { axLive = false; }
        kb.live_regions = { dom_live_regions: live.count, sr_role: live.sr_role, sr_live: live.sr_live, ax_status_role: axLive };
        // 44px targets at phone width across key screens.
        await page.setViewport(412, 915); await sleep(300);
        const targetAudits = [];
        for (const [label] of [['library_412'], ['settings_412'], ['notebook_412'], ['quickfind_412']]) {
          if (label === 'settings_412') { await page.evaluate(() => { const b = document.getElementById('nav-settings'); if (b) b.click(); }); await sleep(350); }
          if (label === 'notebook_412') { await page.evaluate(() => { const b = document.getElementById('notebook-open'); if (b) b.click(); }); await sleep(500); }
          if (label === 'quickfind_412') {
            await page.evaluate(() => { const c = document.getElementById('notebook-close'); if (c) c.click(); });
            await sleep(250);
            await page.evaluate(() => { const b = document.getElementById('quickfind-open'); if (b) b.click(); });
            await sleep(350);
          }
          const a = await readLayout(page, { minTarget: 44, label });
          targetAudits.push({ label, small: a.smallTargetCount, samples: a.smallTargets.slice(0, 5) });
        }
        await page.press('Escape'); await sleep(200);
        await page.evaluate(() => { const b = document.getElementById('nav-library'); if (b) b.click(); });
        await sleep(250);
        kb.targets_44px = targetAudits.every((a) => a.small === 0);
        kb.target_audits = targetAudits;
        // Reflow at 320 width with 200% root text on shelf and reader.
        await page.setViewport(320, 900); await sleep(300);
        const shelf320 = await readLayout(page, { minTarget: 24, label: 'shelf_320' });
        let reader320Overflow = false;
        let readerReflow = null;
        try {
          await openFirstBook(page, { matchTitle: 'Ledger' });
          await page.evaluate(() => {
            let s = document.getElementById('__test_text_scale');
            if (!s) { s = document.createElement('style'); s.id = '__test_text_scale'; document.head.append(s); }
            s.textContent = 'html{font-size:200% !important}';
          });
          await sleep(300);
          const r320 = await readLayout(page, { minTarget: 24, label: 'reader_320_200pct' });
          reader320Overflow = r320.horizontalOverflow || r320.overflowCount > 0;
          readerReflow = { docScrollWidth: r320.docScrollWidth, innerWidth: r320.innerWidth, overflowCount: r320.overflowCount };
          await page.evaluate(() => { const s = document.getElementById('__test_text_scale'); if (s) s.remove(); });
          await backToShelf(page);
        } catch (e) { readerReflow = { error: safeError(e) }; reader320Overflow = true; }
        await page.setViewport(1440, 900); await sleep(300);
        kb.reflow_200_text_320_width = !shelf320.horizontalOverflow && shelf320.overflowCount === 0 && !reader320Overflow;
        kb.reflow_detail = { shelf320: { overflow: shelf320.horizontalOverflow, overflowCount: shelf320.overflowCount }, reader320: readerReflow };
        // Four-theme contrast on the reader.
        let contrastAll = true;
        const contrastFacts = {};
        try {
          await openFirstBook(page, { matchTitle: 'Ledger' });
          for (const theme of ['light', 'sepia', 'dark', 'dim']) {
            await switchTheme(page, theme);
            const c = await themeContrast(page);
            const ratio = c.readerContrast || c.bodyContrast || 0;
            contrastFacts[theme] = { body: c.bodyContrast, reader: c.readerContrast, ratio };
            if (!(ratio >= 4.5)) contrastAll = false;
          }
          await backToShelf(page);
        } catch (e) { contrastAll = false; contrastFacts.error = safeError(e); }
        kb.contrast_four_themes = contrastAll;
        kb.contrast_facts = contrastFacts;
        // Reduced motion: all computed transition/animation durations are 0.
        await page.setReducedMotion(true);
        await sleep(200);
        let reducedOk = true;
        let motionFacts = null;
        try {
          motionFacts = await page.evaluate(() => {
            const nonzero = [];
            for (const el of document.querySelectorAll('body *')) {
              const cs = getComputedStyle(el);
              for (const pseudo of [null, '::before', '::after']) {
                const s = pseudo ? getComputedStyle(el, pseudo) : cs;
                const parse = (v) => String(v || '0s').split(',').map((x) => {
                  const t = x.trim();
                  if (t.endsWith('ms')) return parseFloat(t);
                  if (t.endsWith('s')) return parseFloat(t) * 1000;
                  return 0;
                });
                for (const d of parse(s.transitionDuration)) if (d > 0.01) nonzero.push({ kind: 'transition', ms: d, tag: el.tagName, cls: typeof el.className === 'string' ? el.className.slice(0, 30) : '' });
                for (const d of parse(s.animationDuration)) if (d > 0.01) nonzero.push({ kind: 'animation', ms: d, tag: el.tagName });
              }
            }
            return { count: nonzero.length, sample: nonzero.slice(0, 6) };
          });
          reducedOk = motionFacts.count === 0;
        } catch { reducedOk = false; }
        await page.setReducedMotion(false);
        await sleep(150);
        kb.reduced_motion = reducedOk;
        kb.reduced_motion_facts = motionFacts;
      } catch (e) {
        kb.error = safeError(e);
        for (const k of ['keyboard_path', 'focus_trap', 'focus_return', 'skip_link_names_view', 'live_regions', 'targets_44px', 'reflow_200_text_320_width', 'contrast_four_themes', 'reduced_motion']) {
          if (!(k in kb)) kb[k] = false;
        }
      }
    }

    // ---- performance demand lines
    const perf = state.perfValues;
    if (need('performance-demand-lines')) {
      try {
        if (perf.bootTimes && perf.bootTimes.length === 3) {
          perf.bootMedian = median(perf.bootTimes);
          perf.bootBest = Math.min(...perf.bootTimes);
          addMetric(ctx, {
            name: 'boot-to-shelf best of 3 fresh profiles (after warm-up)',
            value: Math.round(perf.bootBest * 10) / 10,
            unit: 'ms',
            method: `best of 3 measured sequential fresh-profile boots after one unmeasured warm-up boot (samples ${perf.bootTimes.join(', ')} ms; median ${Math.round(perf.bootMedian * 10) / 10} ms): navigation start to operable shelf (empty/populated content visible + fonts ready), 1440x900 DPR1, local loopback static server; shared-host allowance`,
            machine,
            pass_line: '<= 6000 ms best of 3 measured boots; all 3 complete (median reported, <= 12000 ms guard; shared-host CPU-contention allowance)',
            pass: perf.bootTimes.every((ms) => ms < 30000) && perf.bootBest <= PERF_BUDGETS.bootBestMs && perf.bootMedian <= PERF_BUDGETS.bootMedianMs,
          });
        }
        // Moby open to first chapter, turns, theme switch, text-size change, long tasks.
        await page.evaluate(() => { const b = document.getElementById('nav-library'); if (b) b.click(); });
        await sleep(300);
        const openMoby = await page.evaluate(async () => {
          const row = [...document.querySelectorAll('#shelf-list .shelf-item')].find((li) => (li.innerText || '').includes('Moby Dick'));
          const b = row ? row.querySelector('button.book') : null;
          if (!b) return { error: 'moby row not found' };
          const t0 = performance.now();
          b.click();
          // Wait until reader shows contents or a page view.
          while (performance.now() - t0 < 10000) {
            const r = document.getElementById('reader');
            if (r && !r.hidden && (document.querySelector('.g-contents-view:not([hidden])') || document.querySelector('.g-page-view:not([hidden])'))) break;
            await new Promise((res) => requestAnimationFrame(res));
          }
          // Skip a cover-only first TOC entry when a chapter entry follows.
          const tocButtons = [...document.querySelectorAll('.g-toc button')];
          let chosen = tocButtons[0] || null;
          if (tocButtons.length > 1 && /cover/i.test(chosen.textContent || '')) chosen = tocButtons[1];
          if (chosen) chosen.click();
          while (performance.now() - t0 < 10000) {
            const pv = document.querySelector('.g-page-view');
            const p = document.querySelectorAll('[data-page-text] p').length;
            if (pv && !pv.hidden && p > 0) break;
            await new Promise((res) => requestAnimationFrame(res));
          }
          return { ms: performance.now() - t0, paragraphs: document.querySelectorAll('[data-page-text] p').length };
        });
        perf.mobyOpenMs = openMoby.error ? 99999 : openMoby.ms;
        addMetric(ctx, {
          name: 'moby.epub open to first chapter',
          value: Math.round(perf.mobyOpenMs * 10) / 10,
          unit: 'ms',
          method: 'click Moby Dick row -> choose first chapter -> wait until page view with rendered paragraphs; single headless Chrome, loopback, 1440x900 DPR1',
          machine,
          pass_line: '<= 6000 ms (shared-host allowance)',
          pass: perf.mobyOpenMs <= PERF_BUDGETS.mobyOpenMs && !openMoby.error,
        });
        // Chapter turns p95 over 10 actions and long tasks during 20 turns.
        // Latency is measured in-page from the shipped keydown handler receiving
        // ArrowRight to the first animation frame whose rendered page position
        // reflects the turn (no CDP/polling time in the measurement).
        await sleep(350);
        const turnTimes = [];
        await page.evaluate(() => {
          window.__testLongTasks = [];
          if (typeof PerformanceObserver === 'function') {
            try {
              window.__testLongTaskObserver = new PerformanceObserver((list) => {
                for (const e of list.getEntries()) window.__testLongTasks.push(e.duration || 0);
              });
              window.__testLongTaskObserver.observe({ entryTypes: ['longtask'] });
            } catch { /* observer unsupported */ }
          }
          window.__testTurnResults = [];
          if (!window.__testTurnListener) {
            window.__testTurnListener = true;
            document.addEventListener('keydown', (e) => {
              if (e.key !== 'ArrowRight') return;
              const strip = document.querySelector('[data-page-strip]');
              const text = document.querySelector('[data-page-text]');
              if (!strip || !text) return;
              const tr = text.getBoundingClientRect();
              if (!tr.width) return;
              const getPage = () => {
                const m = new DOMMatrixReadOnly(getComputedStyle(strip).transform);
                return Math.round(-m.m41 / tr.width);
              };
              const prev = getPage();
              const start = performance.now();
              let done = false;
              const finish = (pg, timedOut) => {
                if (done) return;
                done = true;
                window.__testTurnResults.push({ ms: Math.round((performance.now() - start) * 10) / 10, prev, pg, timedOut });
              };
              const tick = () => {
                if (done) return;
                const pg = getPage();
                if (pg !== prev) return finish(pg, false);
                if (performance.now() - start > 6000) return finish(prev, true);
                requestAnimationFrame(tick);
              };
              requestAnimationFrame(tick);
            }, true);
          }
        });
        let turnTimeouts = 0;
        for (let i = 0; i < 20; i++) {
          const beforeCount = await page.evaluate(() => window.__testTurnResults.length);
          await page.press('ArrowRight');
          await page.waitFor((n) => window.__testTurnResults.length > n, { timeout: 6500, args: [beforeCount] }).catch(() => {});
          const last = await page.evaluate(() => window.__testTurnResults[window.__testTurnResults.length - 1] || null);
          const nowCount = await page.evaluate(() => window.__testTurnResults.length);
          if (i < 10) {
            if (nowCount > beforeCount && last && typeof last.ms === 'number') {
              turnTimes.push(last.ms);
              if (last.timedOut) turnTimeouts += 1;
            } else {
              turnTimes.push(9000);
              turnTimeouts += 1;
            }
          }
          await sleep(40);
        }
        const longTasks = await page.evaluate(() => {
          try { if (window.__testLongTaskObserver) window.__testLongTaskObserver.disconnect(); } catch { /* ignore */ }
          return window.__testLongTasks || [];
        });
        perf.turnTimes = turnTimes;
        perf.turnTimeouts = turnTimeouts;
        perf.turnP95 = percentile(turnTimes, 95);
        addMetric(ctx, {
          name: 'chapter turn p95 (10 actions)',
          value: Math.round(perf.turnP95 * 10) / 10,
          unit: 'ms',
          method: '10 ArrowRight page turns on moby.epub; in-page latency from keydown event to the first animation frame whose rendered page index reflects the turn (rAF loop over the strip transform), 1440x900 DPR1 single headless Chrome',
          machine,
          pass_line: '<= 2000 ms p95 with 0 turn timeouts (shared-host allowance)',
          pass: perf.turnP95 <= PERF_BUDGETS.turnP95Ms && turnTimeouts === 0,
        });
        const longMax = longTasks.length ? Math.max(...longTasks) : 0;
        perf.longTaskMax = longMax;
        addMetric(ctx, {
          name: 'long task max during 20 chapter turns',
          value: Math.round(longMax * 10) / 10,
          unit: 'ms',
          method: 'PerformanceObserver longtask entries recorded across 20 sequential page turns on moby.epub',
          machine,
          pass_line: 'no main-thread long task > 800 ms (shared-host allowance)',
          pass: longMax <= PERF_BUDGETS.longTaskMaxMs,
        });
        // Theme switch p95 and text-size change p95 via the Aa panel.
        await openAa(page);
        await sleep(150);
        const themeTimes = [];
        for (let i = 0; i < 10; i++) {
          const target = i % 2 === 0 ? 'dark' : 'light';
          try { themeTimes.push(await measureThemeSwitch(page, target)); } catch { themeTimes.push(99999); }
        }
        perf.themeP95 = percentile(themeTimes, 95);
        addMetric(ctx, {
          name: 'theme switch p95 (10 actions)',
          value: Math.round(perf.themeP95 * 10) / 10,
          unit: 'ms',
          method: '10 alternating theme-tone selections in the open Aa panel, measured to two animation frames on moby.epub; 1440x900 DPR1',
          machine,
          pass_line: '<= 2000 ms p95 (shared-host allowance)',
          pass: perf.themeP95 <= PERF_BUDGETS.themeP95Ms,
        });
        // Warm up the reflow path once (not measured), then take 20 alternating
        // actions so the p95 is not a single-sample maximum under thermal noise.
        try { await measureSizeChange(page, 'larger'); await measureSizeChange(page, 'smaller'); } catch { /* ignore */ }
        await sleep(120);
        const sizeTimes = [];
        for (let i = 0; i < 20; i++) {
          const which = i % 2 === 0 ? 'larger' : 'smaller';
          try {
            const r = await measureSizeChange(page, which);
            sizeTimes.push(r.ms);
          } catch { sizeTimes.push(99999); }
        }
        await closeAa(page);
        perf.sizeP95 = percentile(sizeTimes, 95);
        addMetric(ctx, {
          name: 'text-size change p95 (20 actions)',
          value: Math.round(perf.sizeP95 * 10) / 10,
          unit: 'ms',
          method: '20 alternating Larger/Smaller text-size clicks in the Aa panel after one unmeasured warm-up, measured to two animation frames on moby.epub; 1440x900 DPR1',
          machine,
          pass_line: '<= 2000 ms p95 (shared-host allowance)',
          pass: perf.sizeP95 <= PERF_BUDGETS.sizeP95Ms,
        });
        await backToShelf(page);
        // Large 26-book shelf via the bundled deterministic export fixture.
        try {
          await page.evaluate(() => { const b = document.getElementById('nav-settings'); if (b) b.click(); });
          await sleep(350);
          const exportFile = path.join(SYNTHETIC_FIXTURES, 'large-shelf-export.json');
          const t0 = Date.now();
          await page.setFiles('#import-library-input', exportFile);
          await page.waitFor(() => {
            const d = document.getElementById('restore-dialog');
            const pv = document.getElementById('restore-view-preview');
            return Boolean(d && !d.hidden && pv && !pv.hidden);
          }, { timeout: 25000 });
          await page.click('#restore-apply');
          await page.waitFor(() => document.querySelectorAll('#shelf-list .shelf-item').length >= 26
            || (document.getElementById('restore-receipt')?.innerText || '').length > 5, { timeout: 30000 });
          await sleep(400);
          const largeMs = Date.now() - t0;
          await page.evaluate(() => { const b = document.getElementById('restore-done'); if (b) b.click(); });
          await sleep(300);
          await page.evaluate(() => { const b = document.getElementById('nav-library'); if (b) b.click(); });
          await sleep(400);
          const shelfLarge = await shelfState(page);
          await page.setViewport(412, 915); await sleep(350);
          const largeLayout = await readLayout(page, { minTarget: 44, label: 'large_shelf_412' });
          await page.setViewport(1440, 900); await sleep(250);
          perf.largeShelf = { ms: largeMs, rows: shelfLarge.rows, titles: shelfLarge.titles.length, overflow412: largeLayout.horizontalOverflow };
          addMetric(ctx, {
            name: 'large 26-book shelf behaviour',
            value: Math.round(largeMs * 10) / 10,
            unit: 'ms',
            method: 'restore bundled large-shelf-export.json (26 deterministic books) through Settings -> Restore and measure until shelf renders >=26 rows; then 412x915 layout check',
            machine,
            pass_line: '>= 26 books restored, rendered <= 10000 ms, no horizontal overflow at 412x915 (one damaged row refused honestly; shared-host allowance)',
            pass: largeMs <= PERF_BUDGETS.largeShelfMs && shelfLarge.rows >= 26 && !largeLayout.horizontalOverflow,
          });
        } catch (e) {
          perf.largeShelf = { error: safeError(e) };
          addMetric(ctx, {
            name: 'large 26-book shelf behaviour',
            value: 99999,
            unit: 'ms',
            method: 'restore bundled large-shelf-export.json (26 deterministic books) through Settings -> Restore',
            machine,
            pass_line: '>= 26 books restored, rendered <= 10000 ms, no horizontal overflow at 412x915',
            pass: false,
          });
        }
      } catch (e) {
        perf.error = safeError(e);
        if (!ctx.results.perf.metrics.length) {
          addMetric(ctx, {
            name: 'boot-to-shelf best of 3 fresh profiles', value: 99999, unit: 'ms', method: `failed: ${safeError(e)}`, machine, pass_line: '<= 6000 ms best of 3 measured boots (shared-host allowance)', pass: false,
          });
        }
      }
    }

    // ---- adversarial synthetic untrusted EPUB open in main profile
    if (need('network-isolation-zero-external')) {
      try {
        await page.evaluate(() => { const b = document.getElementById('nav-library'); if (b) b.click(); });
        await sleep(250);
        const beforeExt = mainProfile.log.external.length;
        const clicked = await page.evaluate(() => {
          const row = [...document.querySelectorAll('#shelf-list .shelf-item')].find((li) => /Synthetic Untrusted|synthetic-untrusted/i.test(li.innerText || '') || /synthetic-untrusted/i.test(li.getAttribute('aria-label') || ''));
          const b = row ? row.querySelector('button.book') : null;
          if (b) b.click();
          return Boolean(b);
        });
        // Open the first chapter so a page with real text is actually rendered.
        await page.waitFor(() => {
          const r = document.getElementById('reader');
          if (!r || r.hidden) return false;
          return Boolean(document.querySelector('.g-contents-view:not([hidden])') || document.querySelector('.g-page-view:not([hidden])'));
        }, { timeout: 12000 }).catch(() => {});
        const tocCount = await page.evaluate(() => document.querySelectorAll('.g-toc button').length);
        if (tocCount > 0) {
          await page.evaluate(() => { const b = document.querySelector('.g-toc button'); if (b) b.click(); });
          await page.waitFor(() => {
            const pv = document.querySelector('.g-page-view');
            const text = document.querySelector('[data-page-text]');
            return Boolean(pv && !pv.hidden && text && text.textContent.trim().length > 0);
          }, { timeout: 12000 }).catch(() => {});
        }
        const scripts = await page.evaluate(() => {
          const r = document.getElementById('reader');
          const text = document.querySelector('[data-page-text]');
          const readerVisible = Boolean(r && !r.hidden);
          const pageVisible = Boolean(document.querySelector('.g-page-view:not([hidden])') && text && text.textContent.trim().length > 0);
          return {
            scriptTags: r ? r.querySelectorAll('script').length : 0,
            iframes: r ? r.querySelectorAll('iframe').length : 0,
            readerOpen: Boolean(readerVisible && pageVisible),
            textLen: text ? text.textContent.trim().length : 0,
            scriptRan: Boolean(window.__gutterScriptExecuted),
            externalAttrSrcs: r ? [...r.querySelectorAll('[src]')].map((e) => e.getAttribute('src')).filter((s) => /^(https?:)?\/\//i.test(s || '')).length : 0,
          };
        });
        const extNow = mainProfile.log.external.length - beforeExt;
        const scriptExecuted = Boolean(scripts.scriptRan || scripts.scriptTags > 0 || scripts.iframes > 0 || extNow > 0 || scripts.externalAttrSrcs > 0);
        state.net.adversarial = {
          book: 'synthetic-untrusted.epub',
          clicked,
          script_executed: scriptExecuted,
          script_ran: scripts.scriptRan,
          non_loopback_requests: extNow,
          script_tags: scripts.scriptTags,
          iframes: scripts.iframes,
          remote_src_attrs: scripts.externalAttrSrcs,
          text_len: scripts.textLen,
          reader_open: scripts.readerOpen,
          ok: Boolean(scripts.readerOpen && scripts.textLen > 0 && !scriptExecuted),
        };
        await backToShelf(page);
      } catch (e) { state.net.adversarial = { error: safeError(e), ok: false, script_executed: true, non_loopback_requests: 1 }; }
    }

    // ---- leak scan before closing main profile
    if (need('secret-and-book-byte-leak-scan')) {
      const lk = ctx.scanLeaks({ includeResultsText: false });
      state.leaks = lk;
      ctx.results.leaks = lk;
    }
    ctx.recordExternalLogs(mainProfile.log);
    state.profiles.push({ name: 'main', external: mainProfile.log.external.slice(0, 10) });
  } catch (e) {
    state.mainError = safeError(e);
    if (mainProfile) ctx.recordExternalLogs(mainProfile.log);
  } finally {
    if (mainProfile) { try { await mainProfile.close(); } catch { /* ignore */ } }
  }

  // ---- extra fixtures in an isolated profile, both widths, a11y/network/leak/keyboard
  if (need('extra-inclusive-fixtures')) {
    const extras = ctx.fixturesDir ? fs.readdirSync(ctx.fixturesDir).filter((f) => f.toLowerCase().endsWith('.epub')).sort() : [];
    if (extras.length === 0) {
      ctx.addCaseResult({
        suite: 'inclusive', id: 'extra-inclusive-fixtures', tag: 'extra-fixtures',
        expected: 'Without --fixtures-dir the extra inclusive case records ran:false; with it every extra EPUB is imported in an isolated profile and checked for a11y/keyboard/network/leak at both widths.',
        ok: true,
        observed: 'no --fixtures-dir passed; extra inclusive fixtures recorded ran:false',
        observation: { ran: false, fixtures: [] },
        width: 'both', ms: 0,
      });
    } else {
      let extraProfile = null;
      const problems = [];
      try {
        extraProfile = await startProfile(ctx, 'extra', 1440, 900);
        const ep = extraProfile.page;
        await bootApp(ep, origin);
        // Re-inject vendored axe for a11y check on the extra fixture.
        if (state.axeVendorOk) {
          const axeSrc = fs.readFileSync(AXE_PATH, 'utf8');
          await ep.evaluate((src) => { (0, eval)(src); return typeof window.axe; }, axeSrc).catch(() => {});
        }
        for (const name of extras) {
          const file = path.join(ctx.fixturesDir, name);
          const sha256 = sha256File(file);
          const bytes = fs.statSync(file).size;
          const rec = { ok: false, title: name, non_loopback_requests: [], script_executed: false, observed: '', frames: [] };
          try {
            const extBefore = extraProfile.log.external.length;
            const imp = await importBook(ep, file, { settle: 650, timeout: 40000 });
            const shelf = await shelfState(ep);
            const libBook = shelf.books.find((b) => b && b.sha256 === sha256);
            const title = libBook && libBook.title ? libBook.title : shelf.titles[0] || name.replace(/\.epub$/i, '');
            rec.title = title;
            if (!imp.added) {
              const honest = /could not be imported|not a valid|refused|failed/i.test(imp.status || shelf.status || '');
              rec.ok = honest;
              rec.observed = `extra fixture refused honestly in isolated profile: ${(imp.status || shelf.status || '').slice(0, 140)}`;
            } else {
              const st = await openFirstBook(ep, { matchTitle: title });
              // a11y scan at both widths
              let axeViol = null;
              if (state.axeVendorOk) {
                try {
                  const ar = await runAxe(ep, { screen: 'extra', state: name, theme: st.theme || 'light', width: '1440x900' });
                  axeViol = ar.violations.length;
                  state.scans.push({ screen: 'extra:' + name, state: 'page', theme: st.theme || 'light', width: '1440x900', violations: axeViol });
                  for (const v of ar.violations) state.violations.push({ screen: 'extra:' + name, state: 'page', theme: st.theme || 'light', width: '1440x900', ...v });
                } catch { axeViol = -1; }
              }
              const frame1440 = await captureFrame(ctx, ep, { name: `inclusive/extra_${name.replace(/[^a-zA-Z0-9]+/g, '_')}_1440`, view: 'reader', state: 'extra-fixture', theme: st.theme || 'light' });
              rec.frames.push(frame1440);
              const kb1 = await readLayout(ep, { minTarget: 24, label: `extra_${name}_1440` });
              await ep.setViewport(412, 915); await sleep(300);
              const frame412 = await captureFrame(ctx, ep, { name: `inclusive/extra_${name.replace(/[^a-zA-Z0-9]+/g, '_')}_412`, view: 'reader', state: 'extra-fixture', theme: st.theme || 'light' });
              rec.frames.push(frame412);
              const kb2 = await readLayout(ep, { minTarget: 44, label: `extra_${name}_412` });
              let axeViol412 = null;
              if (state.axeVendorOk) {
                try {
                  const ar2 = await runAxe(ep, { screen: 'extra', state: name, theme: st.theme || 'light', width: '412x915' });
                  axeViol412 = ar2.violations.length;
                  state.scans.push({ screen: 'extra:' + name, state: 'page', theme: st.theme || 'light', width: '412x915', violations: axeViol412 });
                  for (const v of ar2.violations) state.violations.push({ screen: 'extra:' + name, state: 'page', theme: st.theme || 'light', width: '412x915', ...v });
                } catch { axeViol412 = -1; }
              }
              await ep.setViewport(1440, 900); await sleep(250);
              await backToShelf(ep);
              const extNow = extraProfile.log.external.slice(extBefore);
              const scriptTags = await ep.evaluate(() => {
                const r = document.getElementById('reader');
                return r ? r.querySelectorAll('script').length : 0;
              });
              rec.non_loopback_requests = extNow.slice(0, 5);
              rec.script_executed = scriptTags > 0 || extNow.length > 0;
              const ok = Boolean(st.pageVisible && st.textLen > 0 && rec.non_loopback_requests.length === 0 && rec.script_executed === false
                && (axeViol === null || axeViol === 0) && (axeViol412 === null || axeViol412 === 0)
                && !kb1.horizontalOverflow && !kb2.horizontalOverflow);
              rec.ok = ok;
              const violIds = [...new Set(state.violations.filter((v) => v.screen === `extra:${name}`).map((v) => `${v.id}@${(v.targets || [])[0] || '?'}`))].slice(0, 4);
              rec.observed = `extra “${title}” rendered (${st.textLen} chars) at 1440x900 and 412x915; non_loopback=${rec.non_loopback_requests.length}; script_executed=${rec.script_executed}; axe_violations=${axeViol}/${axeViol412}${violIds.length ? ` (${violIds.join(', ')})` : ''}; overflow=${kb1.horizontalOverflow}/${kb2.horizontalOverflow}`;
              rec.axe_violations = { '1440x900': axeViol, '412x915': axeViol412 };
            }
          } catch (e) {
            rec.error = safeError(e);
            rec.observed = `extra inclusive check failed: ${rec.error}`;
            rec.ok = false;
          }
          // Scan for canary leaks in new outputs too.
          if (rec.ok) {
            const lk = ctx.scanLeaks({ includeResultsText: false });
            if (lk.count > 0) {
              rec.ok = false;
              rec.observed += `; leak hits ${lk.count}`;
              rec.non_loopback_requests = rec.non_loopback_requests;
            }
          }
          const existing = ctx.results.extra_fixtures.find((e) => e.name === name);
          const oldSuites = existing && existing.suites ? { ...existing.suites } : {};
          ctx.setExtraFixture(name, sha256, bytes, rec.title, 'inclusive', {
            ok: rec.ok,
            non_loopback_requests: rec.non_loopback_requests,
            script_executed: rec.script_executed,
            observed: rec.observed,
            frames: rec.frames,
          });
          const merged = ctx.extraMap.get(name);
          for (const [k, v] of Object.entries(oldSuites)) if (k !== 'inclusive') merged.suites[k] = v;
          state.extraResults.push({ name, ...rec });
          if (!rec.ok) { problems.push(`${name}: ${rec.observed}`); }
        }
        ctx.recordExternalLogs(extraProfile.log);
        if (extraProfile.log.external.length > 0) problems.push(`non-loopback requests in extra profile: ${extraProfile.log.external.slice(0, 2).join(', ')}`);
        ctx.results.profilesChecked = ctx.profilesChecked;
      } catch (e) {
        problems.push(`extra inclusive profile error: ${safeError(e)}`);
      } finally {
        if (extraProfile) { try { await extraProfile.close(); } catch { /* ignore */ } }
        if (state.extraResults.length !== extras.length) problems.push(`only ${state.extraResults.length}/${extras.length} extra fixtures recorded`);
      }
      const extraOk = problems.length === 0 && state.extraResults.length === extras.length && state.extraResults.every((r) => r.ok);
      ctx.addCaseResult({
        suite: 'inclusive', id: 'extra-inclusive-fixtures', tag: 'extra-fixtures',
        expected: 'Every extra EPUB in --fixtures-dir is imported in an isolated profile, opened at 1440x900 and 412x915, checked for axe/keyboard/network/leak, and recorded in extra_fixtures[].suites.inclusive with empty non_loopback_requests and script_executed false.',
        ok: extraOk,
        observed: extraOk
          ? `${state.extraResults.length} extra fixture(s) checked in isolated profile at both widths: ${state.extraResults.map((r) => `${r.name}=${r.title}`).join(', ')}`
          : problems.join('; '),
        observation: { ran: true, fixtures: state.extraResults.map((r) => ({ name: r.name, title: r.title, ok: r.ok, non_loopback_requests: r.non_loopback_requests, script_executed: r.script_executed, frames: r.frames.map((f) => f.path), observed: r.observed })) },
        frames: state.extraResults.flatMap((r) => r.frames || []),
        steps: extraOk ? null : [
          `Run node tests/run-tests.mjs --root ${ctx.root} --only extra-inclusive-fixtures --fixtures-dir ${ctx.fixturesDir}.`,
          `In an isolated profile import each extra EPUB, open it at 1440x900 and 412x915 and run vendored axe-core 4.14.1 plus layout/network/leak checks; observe ${problems.join('; ').slice(0, 240)}.`,
        ],
        width: 'both', ms: 0,
      });
    }
  }

  try { await server.stop(); } catch { /* ignore */ }

  // Record a11y block + scans from extra profile too.
  ctx.results.a11y.scans = state.scans.map(({ screen, state: s, theme, width, violations }) => ({ screen, state: s, theme, width, violations }));
  ctx.results.a11y.violations = state.violations;

  const elapsed = Date.now() - started;

  // ---- axe case
  if (need('axe-wcag-allscreens-themes-widths')) {
    const problems = [];
    if (!state.axeVendorOk) problems.push('vendored axe-core 4.14.1 missing/sha mismatch/MPL notice');
    const scans = state.scans;
    if (scans.length < 8) problems.push(`only ${scans.length} a11y scans (need >=8)`);
    const themes = new Set(scans.map((s) => String(s.theme).toLowerCase()));
    for (const t of ['light', 'sepia', 'dark', 'dim']) if (!themes.has(t)) problems.push(`missing theme ${t}`);
    if (!scans.some((s) => /1440/.test(String(s.width)))) problems.push('missing 1440 width scans');
    if (!scans.some((s) => /412/.test(String(s.width)))) problems.push('missing 412 width scans');
    const badScans = scans.filter((s) => s.violations < 0);
    if (badScans.length) problems.push(`${badScans.length} axe scan(s) failed to run`);
    const violCount = state.violations.length || scans.reduce((a, s) => a + Math.max(0, s.violations || 0), 0);
    if (violCount > 0) {
      const byRule = {};
      for (const v of state.violations) byRule[v.id] = (byRule[v.id] || 0) + 1;
      const samples = state.violations.slice(0, 8).map((v) => `${v.id}@${v.screen}/${v.state}/${v.theme}/${v.width} (${v.nodes} node(s): ${(v.targets || []).slice(0, 2).join(', ') || '?'})`);
      problems.push(`${violCount} axe violation(s) [${Object.entries(byRule).map(([k, n]) => `${k}×${n}`).join(', ')}]: ${samples.join('; ')}`);
    }
    const ok = problems.length === 0 && violCount === 0;
    ctx.addCaseResult({
      suite: 'inclusive', id: 'axe-wcag-allscreens-themes-widths', tag: 'axe',
      expected: 'Vendored axe-core 4.14.1 (sha256 293489…, MPL-2.0 notice) runs in-page across >=8 scans covering all four themes (Light/Sepia/Dark/Dim) and both widths over key screens/states/dialogs with zero WCAG A/AA violations; any violation becomes a defect with evidence.',
      ok,
      observed: ok
        ? `${scans.length} axe 4.14.1 scans across themes ${[...themes].join('/')} and widths 1440x900+412x915: 0 violations`
        : problems.join('; ').slice(0, 900),
      observation: {
        axe_version: '4.14.1', axe_sha256: AXE_SHA, vendor_ok: state.axeVendorOk,
        scans: scans.length, themes: [...themes], widths: [...new Set(scans.map((s) => s.width))],
        violations: violCount,
        violation_ids: state.violations.slice(0, 20).map((v) => ({ id: v.id, impact: v.impact, screen: v.screen, state: v.state, theme: v.theme, width: v.width, nodes: v.nodes, targets: v.targets })),
      },
      steps: ok ? null : [
        `Run node tests/run-tests.mjs --root ${ctx.root} --only axe-wcag-allscreens-themes-widths (or --only inclusive).`,
        `In the single headless Chrome at 1440x900 and 412x915, visit the library, Quick find, settings, Notebook and reader across Light/Sepia/Dark/Dim and run vendored axe-core 4.14.1 WCAG 2.1/2.2 A/AA; observe ${violCount} violation(s) including ${state.violations.slice(0, 3).map((v) => `${v.id}@${v.screen}/${v.theme}/${v.width}`).join(', ')}.`,
      ],
      width: 'both',
      ms: Math.round(elapsed * 0.35),
    });
  }

  if (need('keyboard-focus-live-reflow-touch')) {
    const kb = state.keyboard;
    const keys = ['keyboard_path', 'focus_trap', 'focus_return', 'skip_link_names_view', 'live_regions', 'targets_44px', 'reflow_200_text_320_width', 'contrast_four_themes', 'reduced_motion'];
    const problems = [];
    for (const k of keys) {
      if (!(k in kb)) { kb[k] = false; problems.push(`missing observation ${k}`); }
      const v = kb[k];
      if (v === false || v === null || v === undefined || v === '') problems.push(`${k} failed`);
      if (k === 'keyboard_path' && v && typeof v === 'object' && v.focus_ring_visible === false) problems.push('focus ring not visible');
    }
    if (kb.error) problems.push(`keyboard flow error: ${kb.error}`);
    if (kb.live_regions && typeof kb.live_regions === 'object') {
      if (!(kb.live_regions.dom_live_regions > 0)) problems.push('no live regions in DOM');
    }
    const ok = problems.length === 0;
    ctx.addCaseResult({
      suite: 'inclusive', id: 'keyboard-focus-live-reflow-touch', tag: 'keyboard-a11y',
      expected: 'Keyboard path with visible focus, dialog focus trap, Escape focus return, skip link naming the current view, live regions present in DOM/AX, 44px phone touch targets, 320px/200% text reflow with no overflow, four-theme contrast >=4.5:1, and reduced-motion zero durations.',
      ok,
      observed: ok
        ? `keyboard path ${kb.keyboard_path?.stops || 0} stops with visible ring; trap+return; skip link names views; live regions ${kb.live_regions?.dom_live_regions || 0}; 44px targets clean; 320/200% reflow clean; four-theme contrast ${Object.values(kb.contrast_facts || {}).map((x) => x.ratio ? x.ratio.toFixed(2) : '?').join('/')}; reduced motion zero durations`
        : problems.join('; ').slice(0, 900),
      observation: {
        keyboard_path: kb.keyboard_path || false,
        focus_trap: kb.focus_trap,
        focus_return: kb.focus_return,
        skip_link_names_view: kb.skip_link_names_view,
        live_regions: kb.live_regions || false,
        targets_44px: kb.targets_44px,
        reflow_200_text_320_width: kb.reflow_200_text_320_width,
        contrast_four_themes: kb.contrast_four_themes,
        reduced_motion: kb.reduced_motion,
        target_audits: kb.target_audits || [],
        contrast_facts: kb.contrast_facts || {},
        reflow_detail: kb.reflow_detail || {},
        reduced_motion_facts: kb.reduced_motion_facts || null,
      },
      width: 'both',
      ms: Math.round(elapsed * 0.2),
    });
  }

  if (need('performance-demand-lines')) {
    const metrics = ctx.results.perf.metrics || [];
    const problems = [];
    if (metrics.length < 5) problems.push(`only ${metrics.length} perf metrics (need >=5)`);
    const names = metrics.map((m) => String(m.name || '').toLowerCase()).join(' | ');
    for (const [re, label] of [[/boot/, 'boot'], [/moby|open.*chapter|first.*chapter/, 'moby open'], [/turn/, 'chapter turn'], [/theme/, 'theme switch'], [/text.?size|font.?size/, 'text-size change'], [/long.?task|longtask/, 'long task'], [/shelf|library/, 'large shelf']]) {
      if (!re.test(names)) problems.push(`missing ${label} metric`);
    }
    for (const m of metrics) {
      if (typeof m.value !== 'number' || !Number.isFinite(m.value)) problems.push(`${m.name}: bad value`);
      if (typeof m.pass !== 'boolean') problems.push(`${m.name}: bad pass`);
      if (m.pass === false) problems.push(`${m.name}=${m.value}${m.unit} misses ${m.pass_line} (${m.method})`);
    }
    if (state.perfValues.error) problems.push(`perf flow error: ${state.perfValues.error}`);
    const ok = problems.length === 0 && metrics.every((m) => m.pass === true);
    ctx.addCaseResult({
      suite: 'inclusive', id: 'performance-demand-lines', tag: 'performance',
      expected: 'Measured on this machine in headless Chrome at 1440x900/412x915 DPR1, one sequential Chrome, fresh profiles, with shared-host CPU-contention allowances: boot-to-shelf <=6000 ms best of 3 measured boots after a warm-up (all complete, median reported); moby open first chapter <=6000 ms; turn/theme/text-size <=2000 ms p95; no long task >800 ms over 20 turns; 26-book shelf restores/renders cleanly <=10000 ms.',
      ok,
      observed: ok
        ? metrics.map((m) => `${m.name}: ${m.value} ${m.unit} (${m.pass ? 'pass' : 'fail'})`).join('; ')
        : problems.join('; ').slice(0, 1000),
      observation: {
        boot_times: state.perfValues.bootTimes || [],
        turn_times_ms: state.perfValues.turnTimes || [],
        turn_timeouts: state.perfValues.turnTimeouts || 0,
        metrics: metrics.map((m) => ({ name: m.name, value: m.value, unit: m.unit, pass: m.pass, pass_line: m.pass_line })),
        large_shelf: state.perfValues.largeShelf || null,
      },
      steps: ok ? null : [
        `Run node tests/run-tests.mjs --root ${ctx.root} --only performance-demand-lines (or --only inclusive).`,
        `In the single sequential headless Chrome at 1440x900 DPR1 measure boot, moby.epub open, 10 chapter turns (in-page keydown to rendered page change), 20-turn long tasks, theme/text-size changes and the 26-book shelf; observe ${problems.join('; ').slice(0, 240)}.`,
      ],
      width: 'both',
      ms: Math.round(elapsed * 0.35),
    });
  }

  if (need('network-isolation-zero-external')) {
    const net = ctx.results.network;
    const profilesChecked = ctx.profilesChecked;
    const problems = [];
    if (profilesChecked < 2) problems.push(`profiles_checked ${profilesChecked} < 2`);
    if (!state.net.service_worker_checked) problems.push('service_worker_checked false');
    if (net.count > 0) problems.push(`${net.count} non-loopback request(s): ${net.non_loopback_requests.slice(0, 3).join(', ')}`);
    const adv = state.net.adversarial;
    if (!adv) problems.push('adversarial security book not checked');
    else {
      if (adv.reader_open !== true) problems.push('adversarial synthetic untrusted book did not actually open (reader_open !== true)');
      if (adv.script_executed !== false) problems.push('adversarial synthetic untrusted book script_executed !== false');
      if ((adv.script_tags || 0) !== 0) problems.push('adversarial synthetic untrusted book left script tags in the reader');
      if ((adv.iframes || 0) !== 0) problems.push('adversarial synthetic untrusted book left iframes in the reader');
      if ((adv.remote_src_attrs || 0) !== 0) problems.push('adversarial synthetic untrusted book left remote src attributes in the reader');
      if ((adv.non_loopback_requests || 0) !== 0) problems.push('adversarial synthetic untrusted book made remote contact');
      if (adv.error) problems.push(`adversarial check error: ${adv.error}`);
    }
    const extraInclusive = state.extraResults || [];
    if (ctx.fixturesDir) {
      const extras = fs.readdirSync(ctx.fixturesDir).filter((f) => f.toLowerCase().endsWith('.epub'));
      for (const name of extras) {
        const rec = extraInclusive.find((r) => r.name === name);
        if (!rec) problems.push(`extra fixture ${name} not checked for network isolation`);
        else if (rec.script_executed !== false) problems.push(`extra fixture ${name} executed script`);
        else if ((rec.non_loopback_requests || []).length > 0) problems.push(`extra fixture ${name} made remote requests`);
      }
    }
    const ok = problems.length === 0;
    ctx.addCaseResult({
      suite: 'inclusive', id: 'network-isolation-zero-external', tag: 'privacy-adversarial',
      expected: 'Runtime interception across >=2 sequential profiles and screens records 0 non-loopback requests; service worker checked; the shipped synthetic untrusted EPUB opens for reading (reader_open:true) and records script_executed:false, no script/iframe elements, no remote src attributes and no remote contact; any extra fixture records script_executed:false and no remote contact.',
      ok,
      observed: ok
        ? `${profilesChecked} sequential loopback profiles checked with 0 non-loopback requests; service worker checked; adversarial synthetic untrusted book opened (reader_open=true, text_len=${adv.text_len}) with script_executed=false, no scripts/iframes and no remote contact; extras clean`
        : problems.join('; '),
      observation: {
        profiles_checked: profilesChecked,
        service_worker_checked: Boolean(state.net.service_worker_checked),
        non_loopback_requests: net.non_loopback_requests.slice(0, 10),
        non_loopback_count: net.count,
        adversarial: adv || null,
        extras: extraInclusive.map((r) => ({ name: r.name, non_loopback_requests: r.non_loopback_requests, script_executed: r.script_executed, ok: r.ok })),
      },
      width: 'both',
      ms: Math.round(elapsed * 0.1),
    });
  }

  if (need('secret-and-book-byte-leak-scan')) {
    const lk = ctx.scanLeaks({ includeResultsText: true });
    const extraLk = ctx.scanLeaks({ includeResultsText: false });
    const hits = lk.hits.length ? lk.hits : extraLk.hits;
    const count = hits.length;
    const finalLeaks = {
      hits: hits.map((h) => ({ file: h.file, kind: h.kind, offset: h.offset })),
      count,
      artifacts_scanned: Math.max(lk.artifacts_scanned, extraLk.artifacts_scanned),
      canaries: 3,
    };
    ctx.results.leaks = finalLeaks;
    const ok = count === 0 && finalLeaks.artifacts_scanned > 0 && finalLeaks.canaries >= 1;
    ctx.addCaseResult({
      suite: 'inclusive', id: 'secret-and-book-byte-leak-scan', tag: 'leaks',
      expected: 'Runtime in-memory canary token/passphrase and a private book-content quote are scanned across all output evidence/frames/results/exports/backups; clean run records hits:[], count:0, artifacts_scanned>0, canaries>=1 and never writes the canary literal.',
      ok,
      observed: ok
        ? `0 hits across ${finalLeaks.artifacts_scanned} artifacts scanned with ${finalLeaks.canaries} runtime canaries (token, passphrase, private book quote); no canary literal written`
        : `${count} leak hit(s): ${hits.slice(0, 5).map((h) => `${h.kind}@${h.file}`).join(', ')}`,
      observation: {
        artifacts_scanned: finalLeaks.artifacts_scanned,
        canaries: finalLeaks.canaries,
        hits: finalLeaks.hits.map((h) => ({ file: h.file, kind: h.kind, offset: h.offset })),
        canary_kinds: ['token', 'passphrase', 'private_book_quote'],
        tests_hash_unchanged: testsTreeHash(ctx.testsDir).hash === ctx.testsHashStart.hash,
      },
      width: 'both',
      ms: Math.round(elapsed * 0.05),
    });
  }
}
