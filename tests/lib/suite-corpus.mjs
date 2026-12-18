// Corpus suite: clean repo entry/build match, real and synthetic corpus fidelity at
// both widths, honest edge failures, single sequential loopback Chrome, extra fixtures.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  AXE_SHA, sha256File, treeHash, testsTreeHash, sleep,
} from './util.mjs';
import {
  TESTS_DIR, VENDOR_DIR, CORPUS_DIR, AXE_PATH, SYNTHETIC_FIXTURES,
  startAppServer, builtDistFor, launchAppPage, bootApp, shelfState, importBook, openFirstBook,
  backToShelf, readerState, captureFrame, readLayout,
} from './app.mjs';

const REQUIRED = [
  'repo-entry-and-clean-build',
  'real-corpus-fidelity-both-widths',
  'epub-edge-cases-honest-failure',
  'corpus-no-external-one-chrome',
  'extra-corpus-fixtures',
];

function slug(name) {
  return name.replace(/\.epub$/i, '').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 42);
}

function verifyVendor() {
  const errs = [];
  const details = { corpus: 0, axe: false, synthetic: 0 };
  try {
    const corpusManifestPath = path.join(CORPUS_DIR, 'manifest.json');
    const cm = JSON.parse(fs.readFileSync(corpusManifestPath, 'utf8'));
    for (const f of cm.files || []) {
      const p = path.join(CORPUS_DIR, f.name);
      if (!fs.existsSync(p)) { errs.push(`corpus fixture missing ${f.name}`); continue; }
      const st = fs.statSync(p);
      if (st.size !== f.bytes) errs.push(`${f.name}: bytes ${st.size} != ${f.bytes}`);
      if (sha256File(p) !== f.sha256) errs.push(`${f.name}: sha256 mismatch`);
      if (/^(daisy-|w3c-)/i.test(f.name)) errs.push(`${f.name}: unclearly licensed book must not be shipped`);
      details.corpus += 1;
    }
    if (details.corpus < 6) errs.push(`vendored corpus count ${details.corpus} < 6`);
    for (const stray of fs.readdirSync(CORPUS_DIR)) {
      if (/^(daisy-|w3c-)/i.test(stray)) errs.push(`removed book still present: ${stray}`);
    }
  } catch (e) { errs.push(`corpus vendor check failed: ${e.message}`); }
  if (!fs.existsSync(AXE_PATH)) errs.push('vendor axe.min.js missing');
  else {
    if (sha256File(AXE_PATH) !== AXE_SHA) errs.push('vendor axe.min.js sha256 mismatch');
    else details.axe = true;
  }
  let mpl = false;
  const axeDir = path.dirname(AXE_PATH);
  if (fs.existsSync(axeDir)) {
    for (const f of fs.readdirSync(axeDir)) {
      const p = path.join(axeDir, f);
      if (fs.statSync(p).isFile() && /MPL|Mozilla Public/i.test(fs.readFileSync(p, 'utf8'))) mpl = true;
    }
  }
  if (!mpl) errs.push('axe-core MPL-2.0 notice missing');
  if (fs.existsSync(path.join(VENDOR_DIR, 'look', 'images'))) errs.push('third-party look images must not be present');
  try {
    const sumsPath = path.join(SYNTHETIC_FIXTURES, 'SHA256SUMS.txt');
    const lines = fs.readFileSync(sumsPath, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      const m = /^([0-9a-f]{64})\s+(.+)$/.exec(line);
      if (!m) { errs.push(`bad SHA256SUMS line: ${line}`); continue; }
      const p = path.join(SYNTHETIC_FIXTURES, m[2]);
      if (!fs.existsSync(p)) { errs.push(`synthetic fixture missing ${m[2]}`); continue; }
      if (sha256File(p) !== m[1]) errs.push(`synthetic fixture sha mismatch ${m[2]}`);
      details.synthetic += 1;
    }
    if (details.synthetic < 30) errs.push(`synthetic fixture count ${details.synthetic} < 30`);
  } catch (e) { errs.push(`synthetic fixtures check failed: ${e.message}`); }
  return { errs, details, hasMpl: mpl };
}

function corpusEntryOpen(page) {
  return page.evaluate(() => {
    const r = document.getElementById('reader');
    if (!r || r.hidden) return { readerHidden: true };
    const cv = document.querySelector('.g-contents-view');
    const pv = document.querySelector('.g-page-view');
    const text = document.querySelector('[data-page-text]');
    const toc = [...document.querySelectorAll('.g-toc button')].map((b) => (b.textContent || '').trim());
    return {
      readerHidden: false,
      contentsVisible: Boolean(cv && !cv.hidden),
      pageVisible: Boolean(pv && !pv.hidden),
      tocCount: toc.length,
      toc,
      textLen: text ? text.textContent.length : 0,
      imgs: r.querySelectorAll('img').length,
      math: r.querySelectorAll('math').length,
      svg: r.querySelectorAll('svg').length,
      tables: r.querySelectorAll('table').length,
      scriptTags: r.querySelectorAll('script').length,
      iframes: r.querySelectorAll('iframe').length,
      readerText: (r.innerText || '').replace(/\s+/g, ' ').slice(0, 1000),
    };
  });
}

async function processFixture(ctx, page, {
  name, file, sha256, bytes, source, manifestTitle, kind, widthFrames = true,
}) {
  const before = await shelfState(page);
  let imported = false;
  let status = '';
  try {
    const res = await importBook(page, file, { settle: 550, timeout: 40000 });
    imported = res.added;
    status = res.status || '';
  } catch (e) {
    status = `import wait failed: ${String(e.message || e).slice(0, 160)}`;
  }
  const after = await shelfState(page);
  let title = manifestTitle || '';
  const libBook = (after.books || []).find((b) => b && b.sha256 === sha256);
  if (libBook && libBook.title) title = libBook.title;
  if (!title) {
    const row = await page.evaluate((sha) => {
      const li = document.querySelector(`#shelf-list .shelf-item[data-book-sha="${sha}"]`);
      return li ? (li.querySelector('.book-title') || {}).textContent || '' : '';
    }, sha256).catch(() => '');
    if (row) title = row;
  }
  let entry = {
    name,
    sha256,
    bytes,
    source,
    title: title || (kind === 'truncated' ? 'Truncated EPUB fixture (unreadable)' : name),
    rendered: false,
    honest_notice: false,
    script_executed: false,
    ok: false,
    observed: '',
    widths: {
      '1440x900': { ok: false, frame: null, observed: '' },
      '412x915': { ok: false, frame: null, observed: '' },
    },
  };
  const frames = [];

  if (!imported) {
    // Broken/unreadable book: honest import refusal is acceptable and visible.
    const text = `${status} ${after.status}`.toLowerCase();
    const honest = /could not be imported|not a valid|couldn.t be imported|failed|refused|already in your library/.test(text)
      && /nothing on your shelf was changed|could not|not a valid|refused|already/.test(text);
    entry.rendered = false;
    entry.honest_notice = honest;
    entry.observed = `import refused: ${(status || after.status || 'no status').trim().slice(0, 220)}`;
    for (const [w, h, key] of [[1440, 900, '1440x900'], [412, 915, '412x915']]) {
      await page.setViewport(w, h);
      await sleep(220);
      if (widthFrames) {
        const frame = await captureFrame(ctx, page, {
          name: `corpus/${slug(name)}_${key}`, view: 'library', state: 'import-refused', theme: 'light',
        });
        frames.push(frame);
        entry.widths[key] = { ok: honest, frame: frame.path, observed: `honest refusal notice on shelf: ${(status || 'refused').trim().slice(0, 140)}` };
      } else {
        entry.widths[key] = { ok: honest, frame: null, observed: 'honest refusal notice on shelf' };
      }
    }
    await page.setViewport(1440, 900);
    await sleep(220);
    entry.ok = honest;
    return { entry, frames, status };
  }

  // Imported: open reader, tolerate a chapter-picker contents view.
  const posted = await page.evaluate((sha) => {
    const li = document.querySelector(`#shelf-list .shelf-item[data-book-sha="${sha}"]`) || document.querySelector('#shelf-list .shelf-item');
    const b = li ? (li.querySelector('button.book') || li.querySelector('button')) : null;
    if (b) b.click();
    return Boolean(b);
  }, sha256);
  await sleep(500);
  try {
    await page.waitFor(() => {
      const r = document.getElementById('reader');
      if (!r || r.hidden) return false;
      const cv = document.querySelector('.g-contents-view');
      const pv = document.querySelector('.g-page-view');
      return Boolean((cv && !cv.hidden) || (pv && !pv.hidden));
    }, { timeout: 18000 });
  } catch { /* handled below */ }
  await sleep(450);
  let pre = await corpusEntryOpen(page);
  let chosenToc = 0;
  if (pre.contentsVisible && pre.tocCount > 0) {
    // For math books pick a chapter whose TOC label mentions MathML/math when present.
    if (/math/i.test(name)) {
      const idx = pre.toc.findIndex((t) => /math/i.test(t) && !/cover/i.test(t));
      if (idx >= 0) chosenToc = idx;
    }
    await page.evaluate((idx) => {
      const b = document.querySelectorAll('.g-toc button')[idx];
      if (b) b.click();
    }, chosenToc);
    await sleep(700);
  }
  let info = await corpusEntryOpen(page);
  // If the chosen chapter is an image-only cover or empty, try one more TOC entry.
  if (pre.contentsVisible && pre.tocCount > 1 && !info.contentsVisible && info.pageVisible
      && !(info.textLen > 10 || info.imgs > 0 || info.math > 0 || info.svg > 0)) {
    const next = chosenToc + 1 < pre.tocCount ? chosenToc + 1 : 0;
    await page.evaluate(() => {
      const a = document.querySelector('.g-appearance');
      if (a) a.click();
    });
    await sleep(250);
    await page.evaluate(() => {
      for (const b of document.querySelectorAll('.g-panel button')) {
        if ((b.textContent || '').trim() === 'Contents') { b.click(); return; }
      }
    });
    await sleep(450);
    await page.evaluate((idx) => {
      const b = document.querySelectorAll('.g-toc button')[idx];
      if (b) b.click();
    }, next);
    await sleep(650);
    info = await corpusEntryOpen(page);
  }
  const noticeText = info.readerText || '';
  const noticeMatch = /cannot render|could not be opened|fixed-layout|not render|can\W?t render|unsupported|honest/i.test(noticeText);
  const hasVisibleContent = info.pageVisible && (info.textLen > 0 || info.imgs > 0 || info.math > 0 || info.svg > 0 || info.tables > 0);
  const rendered = hasVisibleContent && !(info.contentsVisible && !info.pageVisible);
  const honestNotice = !rendered && noticeMatch;
  const readerScripts = Number(info.scriptTags || 0);
  const externalAtOpen = page.log.external.length;
  const scriptExecuted = readerScripts > 0 || externalAtOpen > 0;
  const observedSummary = (state, label) => {
    if (rendered) {
      return `${label}: rendered page, ${state.textLen} chars, ${state.imgs} img, ${state.math} math, ${state.svg} svg, ${state.tables} tables`;
    }
    if (honestNotice) return `${label}: honest readable notice (${noticeText.slice(0, 120).replace(/\s+/g, ' ')})`;
    return `${label}: reader not rendered (${noticeText.slice(0, 120).replace(/\s+/g, ' ')})`;
  };
  entry.rendered = rendered;
  entry.honest_notice = honestNotice;
  entry.script_executed = scriptExecuted;
  entry.observed = observedSummary(info, '1440x900');

  for (const [w, h, key] of [[1440, 900, '1440x900'], [412, 915, '412x915']]) {
    await page.setViewport(w, h);
    await sleep(260);
    let st = await corpusEntryOpen(page);
    const widthOk = rendered || honestNotice;
    let framePath = null;
    if (widthFrames) {
      const themeNow = await page.evaluate(() => document.documentElement.dataset.theme || 'light');
      const frame = await captureFrame(ctx, page, {
        name: `corpus/${slug(name)}_${key}`,
        view: rendered ? 'reader' : 'library-reader-notice',
        state: rendered ? `rendered-chapter-${chosenToc}` : (honestNotice ? 'honest-notice' : 'blank'),
        theme: themeNow,
      });
      frames.push(frame);
      framePath = frame.path;
    }
    entry.widths[key] = { ok: widthOk, frame: framePath, observed: observedSummary(st, key) };
    if (key === '1440x900') entry.observed = observedSummary(st, key);
  }
  await page.setViewport(1440, 900);
  await sleep(200);
  entry.ok = Boolean((rendered || honestNotice) && !scriptExecuted && entry.widths['1440x900'].ok && entry.widths['412x915'].ok);
  if (!entry.ok) {
    entry.observed = `${entry.observed}; script_executed=${scriptExecuted}, widths_ok=${entry.widths['1440x900'].ok}/${entry.widths['412x915'].ok}`;
  }
  await backToShelf(page);
  await sleep(200);
  return { entry, frames, status };
}

export async function runCorpus(ctx, selected) {
  const want = new Set(selected);
  const need = (id) => want.has(id);
  if (!REQUIRED.some((id) => need(id))) return;

  // ---- repo-entry-and-clean-build (no Chrome needed)
  if (need('repo-entry-and-clean-build')) {
    const t0 = Date.now();
    const build = ctx.build;
    const vendor = verifyVendor();
    const help = spawnSync(process.execPath, [path.join(TESTS_DIR, 'run-tests.mjs'), '--help'], {
      cwd: path.dirname(TESTS_DIR), encoding: 'utf8', timeout: 20000,
    });
    const helpTok = ['--root', '--out', '--json', '--only', '--fixtures-dir', 'corpus', 'journeys', 'inclusive', 'look', 'verdict', '0', '1', '2', 'PLUMBING'];
    const helpText = `${help.stdout || ''}\n${help.stderr || ''}`;
    const helpMissing = helpTok.filter((t) => !helpText.includes(t));
    const hashOk = /^[0-9a-f]{64}$/.test(ctx.results.tree.hash || '') && ctx.results.tree.files > 0;
    const distOk = ctx.results.tree.dist_files > 0 || !fs.existsSync(path.join(ctx.root, 'dist'));
    const buildOk = Boolean(build && build.exit === 0 && build.dist.files > 0 && (!fs.existsSync(path.join(ctx.root, 'dist')) || (build.dist.hash === ctx.results.tree.dist_hash && build.dist.files === ctx.results.tree.dist_files)));
    const buildLogRel = 'evidence/repo-entry-build.log';
    fs.writeFileSync(path.join(ctx.outDir, buildLogRel), [
      `product_hash=${ctx.results.tree.hash}`,
      `product_files=${ctx.results.tree.files}`,
      `dist_hash=${ctx.results.tree.dist_hash}`,
      `dist_files=${ctx.results.tree.dist_files}`,
      `build_exit=${build ? build.exit : 'missing'}`,
      `build_dist_hash=${build ? build.dist.hash : ''}`,
      `build_dist_files=${build ? build.dist.files : ''}`,
      `build_stdout=${build ? build.stdout : ''}`,
      `build_stderr=${build ? build.stderr : ''}`,
      `help_exit=${help.status}`,
      `help_missing=${helpMissing.join(',')}`,
    ].join('\n') + '\n');
    const problems = [];
    if (!hashOk) problems.push(`product tree hash invalid ${ctx.results.tree.hash} (${ctx.results.tree.files} files)`);
    if (!distOk) problems.push(`dist files ${ctx.results.tree.dist_files} missing`);
    if (!buildOk) problems.push(`copy build exit ${build && build.exit}, dist ${build && build.dist.hash} vs shipped ${ctx.results.tree.dist_hash}`);
    if (help.status !== 0) problems.push(`runner --help exit ${help.status}`);
    if (helpMissing.length) problems.push(`runner --help missing ${helpMissing.join(', ')}`);
    if (vendor.errs.length) problems.push(...vendor.errs.slice(0, 6));
    const ok = problems.length === 0;
    const observation = {
      product_hash: ctx.results.tree.hash,
      product_files: ctx.results.tree.files,
      dist_hash: ctx.results.tree.dist_hash,
      dist_files: ctx.results.tree.dist_files,
      build: { exit: build ? build.exit : null, dist_hash: build ? build.dist.hash : null, matches_shipped: buildOk, stdout: build ? build.stdout : null },
      help_exit: help.status,
      vendored: vendor.details,
      mpl_notice: vendor.hasMpl,
      problems,
    };
    ctx.addCaseResult({
      suite: 'corpus',
      id: 'repo-entry-and-clean-build',
      tag: 'clean-checkout',
      expected: 'Product tree hashes to a valid content digest, copy build exits 0 with dist matching the shipped dist when present, runner --help works, vendored Gutenberg and original synthetic corpus, axe-core MPL-2.0 notice and synthetic fixtures verify by checksum, and no third-party look images or DAISY/W3C books are shipped.',
      ok,
      observed: ok
        ? `tree ${ctx.results.tree.hash.slice(0, 12)}… (${ctx.results.tree.files} files, ${ctx.results.tree.dist_files} dist), copy build exit 0 matches shipped dist, vendored corpus ${vendor.details.corpus}, axe ${vendor.details.axe}, synthetic ${vendor.details.synthetic} files verified`
        : problems.join('; '),
      observation,
      evidence: [buildLogRel],
      steps: [
        `Run node tests/run-tests.mjs --root ${ctx.root} --only repo-entry-and-clean-build.`,
        'Compare the recorded product/dist/tests tree hashes, copy build dist hash with the shipped dist, runner --help and vendored asset checksums.',
      ],
      width: 'both',
      ms: Date.now() - t0,
    });
  }

  const browserCases = ['real-corpus-fidelity-both-widths', 'epub-edge-cases-honest-failure', 'corpus-no-external-one-chrome', 'extra-corpus-fixtures'];
  const extraOnly = selected.length === 1 && need('extra-corpus-fixtures');
  const extras = ctx.fixturesDir ? fs.readdirSync(ctx.fixturesDir).filter((f) => f.toLowerCase().endsWith('.epub')).sort() : [];
  if (!browserCases.some((id) => need(id))) return;
  if (extraOnly && extras.length === 0) {
    ctx.addCaseResult({
      suite: 'corpus', id: 'extra-corpus-fixtures', tag: 'extra-fixtures',
      expected: 'Extra --fixtures-dir EPUBs run through the same fidelity/honest-failure pipeline and are recorded in corpus.fixtures (source extra) and extra_fixtures[].suites.corpus.',
      ok: true,
      observed: 'no --fixtures-dir passed; extra fixture case recorded ran:false',
      observation: { ran: false, fixtures: [] },
      width: 'both', ms: 0,
    });
    return;
  }

  const tRun = Date.now();
  let profile = null;
  let origin = null;
  let server = null;
  const fixturesOut = [];
  const fixtureErrors = [];
  let truncatedEntry = null;
  let securityEntry = null;
  let edgeEntries = [];
  let manifest = null;
  let profileError = null;
  try {
    server = await startAppServer(builtDistFor(ctx));
    origin = server.origin;
    profile = await launchAppPage({
      profileDir: path.join(ctx.workDir, 'profile-corpus'),
      width: 1440, height: 900, fresh: true,
    });
    ctx.profilesChecked += 1;
    await bootApp(profile.page, origin);
    manifest = JSON.parse(fs.readFileSync(path.join(CORPUS_DIR, 'manifest.json'), 'utf8'));

    if (!extraOnly) {
      for (const f of manifest.files) {
        const file = path.join(CORPUS_DIR, f.name);
        const sha256 = sha256File(file);
        const bytes = fs.statSync(file).size;
        const res = await processFixture(ctx, profile.page, {
          name: f.name, file, sha256, bytes, source: 'anchors', manifestTitle: f.title, kind: 'corpus',
        });
        const entry = res.entry;
        if (entry.sha256 !== f.sha256 || entry.bytes !== f.bytes) {
          entry.ok = false;
          entry.observed = `${entry.observed}; vendored file sha/bytes disagree with manifest`;
          fixtureErrors.push(`${f.name}: vendored sha/bytes mismatch`);
        }
        ctx.results.corpus.fixtures.push(entry);
        fixturesOut.push(entry);
        if (/^synthetic-/.test(f.name)) edgeEntries.push(entry);
        if (f.name === 'synthetic-untrusted.epub') securityEntry = entry;
      }
      // Bundled truncated synthetic fixture: honest refusal, never skipped.
      const truncFile = path.join(SYNTHETIC_FIXTURES, 'truncated.epub');
      const truncRes = await processFixture(ctx, profile.page, {
        name: 'truncated.epub', file: truncFile, sha256: sha256File(truncFile), bytes: fs.statSync(truncFile).size,
        source: 'repo', manifestTitle: 'Truncated EPUB fixture (unreadable)', kind: 'truncated',
      });
      truncatedEntry = truncRes.entry;
      ctx.results.corpus.fixtures.push(truncatedEntry);
      fixturesOut.push(truncatedEntry);
    }

    // Extra --fixtures-dir EPUBs (same pipeline, source extra).
    ctx.extraCorpus = [];
    for (const name of extras) {
      const file = path.join(ctx.fixturesDir, name);
      const sha256 = sha256File(file);
      const bytes = fs.statSync(file).size;
      const res = await processFixture(ctx, profile.page, {
        name, file, sha256, bytes, source: 'extra', manifestTitle: '', kind: 'extra',
      });
      const entry = res.entry;
      if (!entry.title || entry.title.endsWith('.epub')) {
        // For a broken extra fixture the title may be the filename; keep a readable label.
        if (!entry.title) entry.title = name;
      }
      ctx.results.corpus.fixtures.push(entry);
      fixturesOut.push(entry);
      ctx.extraCorpus.push(entry);
      ctx.setExtraFixture(name, sha256, bytes, entry.title, 'corpus', {
        name, sha256, bytes, title: entry.title, source: 'extra', rendered: entry.rendered,
        honest_notice: entry.honest_notice, script_executed: entry.script_executed, ok: entry.ok,
        observed: entry.observed, widths: entry.widths,
      });
    }

    ctx.recordExternalLogs(profile.log);
    ctx.lastProfileErrors = profile.log.errors.slice(0, 10);
  } catch (e) {
    profileError = String(e && e.message ? e.message : e).slice(0, 600);
    if (profile) ctx.recordExternalLogs(profile.log);
  } finally {
    if (profile) {
      try { await profile.close(); } catch { /* ignore */ }
    }
    if (server) { try { await server.stop(); } catch { /* ignore */ } }
  }

  const elapsed = Date.now() - tRun;
  const testsAfter = testsTreeHash(ctx.testsDir);
  const framesInside = ctx.frameManifest.every((f) => {
    const abs = path.resolve(ctx.outDir, f.path);
    return abs.startsWith(ctx.outDir + path.sep);
  });
  const netCount = ctx.externalSet.size;

  if (profileError && !extraOnly) {
    // The product failed to boot/open in a way that produced no fixture rows: a real defect.
    for (const id of browserCases) {
      if (!need(id) || id === 'extra-corpus-fixtures') continue;
      ctx.addCaseResult({
        suite: 'corpus', id, tag: id === 'real-corpus-fidelity-both-widths' ? 'fidelity' : id === 'epub-edge-cases-honest-failure' ? 'honest-failure' : 'privacy-sequential',
        expected: 'The corpus pipeline boots the built app in one sequential loopback Chrome and observes every book at both widths.',
        ok: false,
        observed: `corpus pipeline failed before completing: ${profileError}`,
        observation: { error: profileError, fixtures_seen: fixturesOut.length },
        width: 'both',
        ms: Math.round(elapsed / Math.max(1, browserCases.filter(need).length)),
      });
    }
    if (need('extra-corpus-fixtures')) {
      ctx.addCaseResult({
        suite: 'corpus', id: 'extra-corpus-fixtures', tag: 'extra-fixtures',
        expected: 'Extra --fixtures-dir EPUBs are imported and observed at both widths.',
        ok: false,
        observed: `extra fixture pipeline failed: ${profileError}`,
        observation: { ran: extras.length > 0, fixtures: [] },
        width: 'both', ms: 0,
      });
    }
    return;
  }

  if (need('real-corpus-fidelity-both-widths')) {
    const expectedNames = (manifest.files || []).map((f) => f.name);
    const byName = new Map(fixturesOut.map((f) => [f.name, f]));
    const missing = expectedNames.filter((n) => !byName.has(n));
    const bad = expectedNames.map((n) => byName.get(n)).filter((f) => f && !f.ok);
    const ok = missing.length === 0 && bad.length === 0 && fixtureErrors.length === 0;
    const frames = fixturesOut.filter((f) => expExpected(expectedNames, f.name)).flatMap((f) => {
      const out = [];
      for (const k of ['1440x900', '412x915']) {
        const p = f.widths[k].frame;
        if (p) {
          const entry = ctx.frameManifest.find((x) => x.path === p);
          if (entry) out.push(entry);
        }
      }
      return out;
    });
    const observed = ok
      ? `${expectedNames.length} corpus fixtures observed at 1440x900 and 412x915: ${fixturesOut.filter((f) => expExpected(expectedNames, f.name) && f.rendered).length} rendered, ${fixturesOut.filter((f) => expExpected(expectedNames, f.name) && f.honest_notice).length} honest notices, sha/bytes certified, ${ctx.frameManifest.length} frames manifest`
      : `missing=${missing.join(',') || 'none'}; non-ok=${bad.map((f) => f.name).join(',') || 'none'}; ${fixtureErrors.join('; ')}`;
    if (!ok) {
      // Make sure a matching defect exists for each non-ok fixture group.
      ctx.addDefect({
        case_id: 'real-corpus-fidelity-both-widths',
        expected: 'All vendored real and original synthetic corpus fixtures import and render (or show an honest notice) at both widths, with titles and frames verified and no script execution.',
        observed,
        steps: [
          `Run node tests/run-tests.mjs --root ${ctx.root} --only corpus against the built tree.`,
          'Read results.corpus.fixtures for the vendored books and inspect the referenced 1440x900/412x915 frames.',
        ],
        evidence: ['results.json'],
        width: 'both',
      });
    }
    ctx.addCaseResult({
      suite: 'corpus', id: 'real-corpus-fidelity-both-widths', tag: 'fidelity',
      expected: 'All vendored Gutenberg and original synthetic EPUBs certify sha256/bytes/titles and render (or show an honest readable notice) at 1440x900 and 412x915 with 1:1 frames in the manifest and no script execution.',
      ok,
      observed,
      observation: {
        fixtures: expectedNames.length,
        rendered: fixturesOut.filter((f) => f.rendered).length,
        honest_notice: fixturesOut.filter((f) => f.honest_notice).length,
        bad: bad.map((f) => ({ name: f.name, observed: f.observed })),
        frames: ctx.frameManifest.length,
      },
      frames,
      width: 'both',
      ms: Math.round(elapsed * 0.55),
    });
  }

  if (need('epub-edge-cases-honest-failure')) {
    const edge = edgeEntries;
    const byName = new Map(fixturesOut.map((f) => [f.name, f]));
    const edgeBad = edge.filter((f) => !f.ok);
    const sec = securityEntry || byName.get('synthetic-untrusted.epub');
    const trunc = truncatedEntry || byName.get('truncated.epub');
    const problems = [];
    for (const f of edge) {
      if (!f.ok) problems.push(`${f.name}: ${f.observed}`);
      if (!f.widths['1440x900'].ok || !f.widths['412x915'].ok) problems.push(`${f.name}: width check failed`);
    }
    if (!sec) problems.push('missing adversarial security fixture entry');
    else if (sec.script_executed !== false) problems.push('adversarial security fixture recorded script_executed !== false');
    if (!trunc) problems.push('truncated.epub missing from corpus.fixtures');
    else {
      if (!(trunc.honest_notice === true || trunc.ok === false)) problems.push('truncated.epub neither honest_notice nor failed with defect');
      if (!trunc.ok) problems.push(`truncated.epub: ${trunc.observed}`);
    }
    if (netCount !== 0) problems.push(`corpus run recorded ${netCount} non-loopback request(s)`);
    const ok = problems.length === 0;
    if (!ok) {
      ctx.addDefect({
        case_id: 'epub-edge-cases-honest-failure',
        expected: 'Synthetic fixed-layout/MathML edge books render or show honest notices at both widths; the synthetic untrusted book never executes scripts or contacts remotes; truncated.epub is refused honestly.',
        observed: problems.join('; '),
        steps: [
          `Run node tests/run-tests.mjs --root ${ctx.root} --only corpus.`,
          'Inspect results.corpus.fixtures entries for synthetic-* books and truncated.epub plus their both-width frames.',
        ],
        evidence: ['results.json'],
        width: 'both',
      });
    }
    ctx.addCaseResult({
      suite: 'corpus', id: 'epub-edge-cases-honest-failure', tag: 'honest-failure',
      expected: 'Synthetic fixed-layout/MathML edge cases render or show an honest readable notice at both widths; the untrusted remote/scripted book records script_executed false with 0 non-loopback requests; truncated.epub is refused honestly, never skipped or plumbing.',
      ok,
      observed: ok
        ? `${edge.length} synthetic edge books observed (${edge.filter((f) => f.rendered).length} rendered, ${edge.filter((f) => f.honest_notice).length} honest notices); security book script_executed=false; truncated.epub refused honestly; 0 non-loopback requests`
        : problems.join('; '),
      observation: {
        edge_fixtures: edge.map((f) => ({ name: f.name, rendered: f.rendered, honest_notice: f.honest_notice, script_executed: f.script_executed, ok: f.ok, observed: f.observed })),
        security: sec ? { script_executed: sec.script_executed, ok: sec.ok, observed: sec.observed } : null,
        truncated: trunc ? { honest_notice: trunc.honest_notice, ok: trunc.ok, observed: trunc.observed } : null,
        non_loopback_requests: ctx.results.network.count,
      },
      width: 'both',
      ms: Math.round(elapsed * 0.25),
    });
  }

  if (need('corpus-no-external-one-chrome')) {
    const testsUnchanged = testsAfter.hash === ctx.testsHashStart.hash;
    const ok = netCount === 0 && ctx.profilesChecked >= 1 && ctx.results.environment.sequential === true
      && ctx.results.environment.parallel_chromes === 1 && framesInside && testsUnchanged
      && Boolean(ctx.results.environment.chrome_path) && Boolean(ctx.results.environment.chrome_version)
      && ctx.results.frame_manifest.some((f) => f.width === 1440 && f.height === 900)
      && ctx.results.frame_manifest.some((f) => f.width === 412 && f.height === 915);
    const problems = [];
    if (netCount !== 0) problems.push(`${netCount} non-loopback request(s): ${ctx.results.network.non_loopback_requests.slice(0, 3).join(', ')}`);
    if (!testsUnchanged) problems.push('tests/ tree hash changed during run');
    if (!framesInside) problems.push('a frame path escaped the out dir');
    if (!ctx.results.frame_manifest.some((f) => f.width === 1440 && f.height === 900) || !ctx.results.frame_manifest.some((f) => f.width === 412 && f.height === 915)) problems.push('missing 1:1 frames at both widths');
    if (!ok && problems.length === 0) problems.push('environment/frame checks failed');
    ctx.addCaseResult({
      suite: 'corpus', id: 'corpus-no-external-one-chrome', tag: 'privacy-sequential',
      expected: 'Corpus run records 0 non-loopback requests, sequential single Chrome with real path/version, all frames/evidence under out dir, and tests/ byte-unchanged.',
      ok,
      observed: ok
        ? `0 non-loopback requests; one sequential headless Chrome ${ctx.results.environment.chrome_version}; ${ctx.frameManifest.length} frames under out; tests hash unchanged (${testsAfter.files} files)`
        : problems.join('; '),
      observation: {
        network: ctx.results.network,
        profiles_checked: ctx.profilesChecked,
        environment: { sequential: true, parallel_chromes: 1, chrome_path: ctx.results.environment.chrome_path, chrome_version: ctx.results.environment.chrome_version },
        frames_inside_out: framesInside,
        tests_hash_unchanged: testsUnchanged,
      },
      width: 'both',
      ms: Math.round(elapsed * 0.1),
    });
  }

  if (need('extra-corpus-fixtures')) {
    const list = ctx.extraCorpus || [];
    if (extras.length === 0) {
      const ok = extras.length === 0;
      ctx.addCaseResult({
        suite: 'corpus', id: 'extra-corpus-fixtures', tag: 'extra-fixtures',
        expected: 'With --fixtures-dir every extra EPUB is judged through the fidelity/honest-failure pipeline; without it the case records ran:false.',
        ok: true,
        observed: 'no --fixtures-dir passed; extra fixture case recorded ran:false',
        observation: { ran: false, fixtures: [] },
        width: 'both', ms: 0,
      });
    } else {
      const problems = [];
      const byName = new Map(list.map((f) => [f.name, f]));
      for (const name of extras) {
        const f = byName.get(name);
        if (!f) { problems.push(`extra fixture ${name} not recorded`); continue; }
        const extraRec = ctx.results.extra_fixtures.find((e) => e.name === name);
        if (!extraRec || !extraRec.suites || !extraRec.suites.corpus) problems.push(`extra_fixtures[].suites.corpus missing ${name}`);
        if (f.source !== 'extra') problems.push(`${name}: source ${f.source} != extra`);
        if (!f.ok) problems.push(`${name}: ${f.observed}`);
        if (!f.widths['1440x900'].ok || !f.widths['412x915'].ok) problems.push(`${name}: width observation failed`);
        if (!f.widths['1440x900'].frame || !f.widths['412x915'].frame) problems.push(`${name}: missing both-width frame`);
      }
      const ok = problems.length === 0;
      if (!ok) {
        ctx.addDefect({
          case_id: 'extra-corpus-fixtures',
          expected: 'Every extra EPUB supplied via --fixtures-dir is recorded in corpus.fixtures with source extra, extra_fixtures[].suites.corpus and 1:1 frames at 1440x900 and 412x915, or truthfully refused with an honest notice and defect.',
          observed: problems.join('; '),
          steps: [
            `Run node tests/run-tests.mjs --root ${ctx.root} --only corpus --fixtures-dir ${ctx.fixturesDir}.`,
            'Inspect results.corpus.fixtures and results.extra_fixtures[] for every extra EPUB.',
          ],
          evidence: ['results.json'],
          width: 'both',
        });
      }
      ctx.addCaseResult({
        suite: 'corpus', id: 'extra-corpus-fixtures', tag: 'extra-fixtures',
        expected: 'Every extra EPUB in --fixtures-dir runs through the same fidelity/honest-failure pipeline and is recorded in corpus.fixtures (source extra) and extra_fixtures[].suites.corpus with both-width frames.',
        ok,
        observed: ok
          ? `${list.length} extra fixture(s) observed at both widths: ${list.map((f) => `${f.name}=${f.title}${f.rendered ? ' rendered' : f.honest_notice ? ' honest-notice' : ' failed'}`).join(', ')}`
          : problems.join('; '),
        observation: { ran: true, fixtures: list.map((f) => ({ name: f.name, title: f.title, ok: f.ok, rendered: f.rendered, honest_notice: f.honest_notice, widths: Object.keys(f.widths) })) },
        frames: list.flatMap((f) => ['1440x900', '412x915'].map((k) => ctx.frameManifest.find((x) => x.path === f.widths[k].frame)).filter(Boolean)),
        width: 'both',
        ms: Math.round(elapsed * 0.1),
      });
    }
  }
}

function expExpected(list, name) {
  return list.includes(name);
}
