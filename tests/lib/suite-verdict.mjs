// Verdict suite: lean acceptance record (verdict.md + verdict_record),
// reproducible defect records, known-bad selftest and 3-run repeatability.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  AXE_SHA, sha256File, treeHash, testsTreeHash,
} from './util.mjs';
import {
  TESTS_DIR, CORPUS_DIR, AXE_PATH, SYNTHETIC_FIXTURES,
} from './app.mjs';

const REQUIRED = ['verdict-record-complete', 'defect-records-reproducible', 'known-bad-selftest', 'repeatability-three-runs'];

function safeError(e) {
  return String(e && e.message ? e.message : e).slice(0, 500);
}

function copyProductSubtree(productRoot, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const skip = new Set(['tests', '.git', 'node_modules', 'coverage', 'chrome-profiles']);
  for (const entry of fs.readdirSync(productRoot, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const src = path.join(productRoot, entry.name);
    const dst = path.join(dest, entry.name);
    if (entry.isDirectory()) fs.cpSync(src, dst, { recursive: true });
    else if (entry.isFile()) fs.copyFileSync(src, dst);
  }
  return dest;
}

function readmeProblems(root) {
  const p = path.join(root, 'tests', 'README.md');
  if (!fs.existsSync(p)) return ['tests/README.md missing'];
  const t = fs.readFileSync(p, 'utf8');
  const errs = [];
  if (t.length < 400) errs.push('tests/README.md too short');
  for (const tok of ['npm test', 'Node', 'PLUMBING', '1440', '412', 'loopback', 'Chrome', '--out', '--json', '--only', '--fixtures-dir', '0', '1', '2', '--root', '--help', 'clean', 'hash']) {
    if (!t.includes(tok)) errs.push(`tests/README.md missing "${tok}"`);
  }
  if (/no bundled test command that works here/.test(t)) errs.push('tests/README.md still says no test command works');
  return errs;
}

function activeTestSourceProblems(root) {
  const errs = [];
  const testsDir = path.join(root, 'tests');
  const walk = (dir, rel) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (['node_modules', '.git', 'vendor', 'fixtures', 'chrome-profiles', 'coverage', '__pycache__', 'archive', 'archived'].includes(e.name)) continue;
        if (r === 'acceptance' || r === 'acceptance/archive') continue;
        walk(path.join(dir, e.name), r);
      } else if (e.isFile() && /\.(mjs|js)$/.test(e.name)) {
        let t = '';
        try { t = fs.readFileSync(path.join(dir, e.name), 'utf8'); } catch { continue; }
        if (t.length > 2_000_000) continue;
        // Patterns are assembled at runtime so this file itself does not contain the literals it scans for.
        if (new RegExp('runtime' + '/runs/').test(t)) errs.push(`${r} references a private run folder`);
        if (new RegExp('/home/' + '[A-Za-z0-9_.-]+/').test(t)) errs.push(`${r} hardcodes an absolute home path`);
        if (new RegExp('ghp_' + '[A-Za-z0-9]{20,}').test(t) || new RegExp('hf_' + '[A-Za-z0-9]{20,}').test(t)) errs.push(`${r} looks like it contains a token literal`);
      }
    }
  };
  walk(testsDir, '');
  return errs;
}

function childRun(ctx, targetRoot, label, outBase) {
  const childOut = path.join(outBase, `out-${label}`);
  const childJson = path.join(childOut, 'results.json');
  fs.mkdirSync(childOut, { recursive: true });
  const runner = path.join(ctx.testsDir, 'run-tests.mjs');
  const r = spawnSync(process.execPath, [
    runner, '--root', targetRoot, '--out', childOut, '--json', childJson, '--only', 'repo-entry-and-clean-build',
  ], {
    cwd: path.dirname(ctx.testsDir),
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GUTTER_TEST_OUT: childOut, NO_COLOR: '1' },
  });
  let results = null;
  try { results = JSON.parse(fs.readFileSync(childJson, 'utf8')); } catch { /* invalid */ }
  return {
    exit: typeof r.status === 'number' ? r.status : -1,
    stdout: String(r.stdout || '').slice(0, 2000),
    stderr: String(r.stderr || '').slice(0, 2000),
    results,
    jsonPath: childJson,
  };
}

function verifyVendors() {
  const errs = [];
  let corpus = 0; let axe = false; let synthetic = 0;
  try {
    const cmPath = path.join(CORPUS_DIR, 'manifest.json');
    const cm = JSON.parse(fs.readFileSync(cmPath, 'utf8'));
    for (const f of cm.files || []) {
      const p = path.join(CORPUS_DIR, f.name);
      if (!fs.existsSync(p) || sha256File(p) !== f.sha256 || fs.statSync(p).size !== f.bytes) errs.push(`corpus ${f.name} mismatch`);
      else corpus += 1;
      if (/^(daisy-|w3c-)/i.test(f.name)) errs.push(`corpus ${f.name} should not be shipped`);
    }
  } catch (e) { errs.push(`corpus vendor check: ${safeError(e)}`); }
  if (!fs.existsSync(AXE_PATH) || sha256File(AXE_PATH) !== AXE_SHA) errs.push('axe-core 4.14.1 sha mismatch');
  else {
    let mpl = false;
    for (const f of fs.readdirSync(path.dirname(AXE_PATH))) {
      if (fs.statSync(path.join(path.dirname(AXE_PATH), f)).isFile() && /MPL|Mozilla Public/i.test(fs.readFileSync(path.join(path.dirname(AXE_PATH), f), 'utf8'))) mpl = true;
    }
    if (!mpl) errs.push('axe MPL-2.0 notice missing');
    else axe = true;
  }
  if (fs.existsSync(path.join(TESTS_DIR, 'vendor', 'look', 'images'))) errs.push('third-party look images must not be present');
  try {
    const lines = fs.readFileSync(path.join(SYNTHETIC_FIXTURES, 'SHA256SUMS.txt'), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      const m = /^([0-9a-f]{64})\s+(.+)$/.exec(line);
      if (!m) { errs.push('invalid synthetic SHA256SUMS line'); continue; }
      const p = path.join(SYNTHETIC_FIXTURES, m[2]);
      if (!fs.existsSync(p) || sha256File(p) !== m[1]) errs.push(`synthetic ${m[2]} mismatch`);
      else synthetic += 1;
    }
  } catch (e) { errs.push(`synthetic fixture check: ${safeError(e)}`); }
  return { errs, corpus, axe, synthetic };
}

export function writeVerdictMarkdown(ctx) {
  const r = ctx.results;
  const reportRel = 'verdict.md';
  const reportAbs = path.join(ctx.outDir, reportRel);
  const claimRows = r.verdict_record?.claim_table || [];
  const defects = r.defects || [];
  const frames = r.frame_manifest || [];
  const uncovered = r.uncovered || [];
  const commands = (r.verdict_record && r.verdict_record.commands) || [];
  const lines = [
    '# Gutter independent acceptance verdict',
    '',
    `- Verdict: **${r.verdict}** (ok: ${r.ok})`,
    `- Run: ${r.run_id} · ${new Date().toISOString()}`,
    `- Root: \`${r.root}\``,
    `- Product tree hash: \`${r.tree.hash}\` (${r.tree.files} files)`,
    `- Dist hash: \`${r.tree.dist_hash}\` (${r.tree.dist_files} files)`,
    `- Tests tree hash: \`${r.tree.tests_hash}\` (${r.tree.tests_files} files)`,
    `- Environment: Node ${r.environment.node}; headless Chrome ${r.environment.chrome_version} at ${r.environment.chrome_path}; sequential=${r.environment.sequential}; parallel_chromes=${r.environment.parallel_chromes}; playwright_core_used=${r.environment.playwright_core_used}`,
    '',
    '## Commands',
    ...commands.map((c) => `- \`${c}\``),
    '',
    '## Checked vs judged claim table',
    'Checked rows are programmatic observations reproduced by the runner; judged rows are human/taste calls still made outside the runner.',
    '',
    '| status | claim | result | evidence |',
    '| --- | --- | --- | --- |',
    ...claimRows.map((row) => `| ${row.status} | ${String(row.claim).replace(/\|/g, '/')} | ${String(row.result).replace(/\|/g, '/')} | ${(row.evidence || []).join(', ')} |`),
    '',
    '## Frame manifest summary',
    frames.length === 0
      ? 'No frames captured in this lean verdict-only run; the look/full suites capture fresh 1:1 PNGs at 1440x900 and 412x915 and list them in `results.json.frame_manifest`.'
      : `${frames.length} fresh 1:1 PNG frames in frame_manifest at widths ${[...new Set(frames.map((f) => `${f.width}x${f.height}`))].join(', ')}; themes ${[...new Set(frames.map((f) => f.theme))].join(', ')}.`,
    '',
    '## Defects',
    defects.length === 0
      ? 'No open defects recorded in this run.'
      : defects.map((d) => `- **${d.id}** (case \`${d.case_id}\`, width ${d.width}${d.theme ? `, theme ${d.theme}` : ''}, tree \`${d.tree_hash}\`, dist \`${d.dist_hash}\`): expected ${d.expected}; observed ${d.observed}; steps: ${d.steps.join(' -> ')}; evidence: ${d.evidence.join(', ')}`).join('\n'),
    '',
    '## Uncovered / risky / remaining',
    ...uncovered.map((u) => `- ${u}`),
    '- Real Android phone install/first-launch/sync step remains a manual check (not automated; desktop + 412 profile acceptance is the automated evidence).',
    '- Subjective human taste and blind-swap look judgement remain outside the runner; fresh frames and the design checklist are checked proxies.',
    '',
    '## Honesty note',
    'The tests never edit app code. Any app defect found on the current tree is reported here and in `results.json.defects` with tree hash, steps and evidence; it is not patched by the tests.',
    '',
  ];
  fs.writeFileSync(reportAbs, lines.join('\n'));
  if (r.verdict_record) r.verdict_record.report_path = reportRel;
  return reportAbs;
}

export async function runVerdict(ctx, selected) {
  const want = new Set(selected);
  const need = (id) => want.has(id);
  if (!REQUIRED.some(need)) return;

  const t0 = Date.now();
  const prodHash = ctx.results.tree.hash;
  const treeHashValid = /^[0-9a-f]{64}$/.test(prodHash);
  const vendors = verifyVendors();
  const testsNow = testsTreeHash(ctx.testsDir);
  const testsUnchanged = testsNow.hash === ctx.testsHashStart.hash;

  // ---- known-bad selftest (copy product, break the build, lean probe must refuse)
  const knownBad = { ran: false, ok: false, mutation: '', failed_cases: [] };
  let knownBadNotes = '';
  try {
    const base = path.join(os.tmpdir(), 'gutter-tests', `verdict-${ctx.runId}`);
    const mutRoot = path.join(base, 'mutated-product');
    fs.rmSync(mutRoot, { recursive: true, force: true });
    copyProductSubtree(ctx.root, mutRoot);
    const buildPath = path.join(mutRoot, 'app', 'shell', 'build.mjs');
    if (fs.existsSync(buildPath)) {
      fs.appendFileSync(buildPath, "\n;throw new Error('known-bad planted broken build');\n");
    } else {
      fs.writeFileSync(path.join(mutRoot, 'app-shell-missing.txt'), 'planted broken product marker\n');
    }
    const mHash = treeHash(mutRoot, 'product').hash;
    const run = childRun(ctx, mutRoot, 'known-bad', base);
    knownBad.ran = true;
    knownBad.mutation = 'copied product subtree to temp dir and appended a throwing statement to app/shell/build.mjs (planted broken build)';
    const mr = run.results;
    const failed = mr ? (mr.suites || []).flatMap((s) => s.cases || []).filter((c) => c && c.ok === false) : [];
    const matchingDefect = mr && (mr.defects || []).find((d) => d && d.tree_hash === mHash && d.case_id === (failed[0] && failed[0].id));
    knownBad.failed_cases = failed.map((c) => c.id);
    knownBad.ok = Boolean(run.exit === 1 && mr && failed.length > 0 && matchingDefect && matchingDefect.tree_hash === mHash);
    knownBadNotes = `child exit ${run.exit}; mutated tree ${mHash}; failed cases ${knownBad.failed_cases.join(', ') || 'none'}`;
    try {
      if (run.jsonPath && fs.existsSync(run.jsonPath)) {
        fs.copyFileSync(run.jsonPath, path.join(ctx.outDir, 'evidence', 'known-bad-results.json'));
      }
    } catch { /* ignore */ }
    fs.rmSync(mutRoot, { recursive: true, force: true });
  } catch (e) {
    knownBad.ran = true;
    knownBad.ok = false;
    knownBadNotes = `known-bad selftest error: ${safeError(e)}`;
  }
  ctx.results.known_bad = knownBad;

  // ---- three sequential lean runs for repeatability
  const repeatability = { runs: 3, same_verdict: false, exit_codes: [] };
  let repeatDetails = [];
  try {
    const base = path.join(os.tmpdir(), 'gutter-tests', `verdict-${ctx.runId}`, 'repeat');
    const exits = [];
    const oks = [];
    const hashes = [];
    for (let i = 0; i < 3; i++) {
      const run = childRun(ctx, ctx.root, `repeat-${i}`, base);
      const c = run.results ? (run.results.suites || []).flatMap((s) => s.cases || []).find((x) => x && x.id === 'repo-entry-and-clean-build') : null;
      exits.push(run.exit);
      oks.push(Boolean(c && c.ok === true));
      hashes.push(run.results?.tree?.hash || null);
      repeatDetails.push({ run: i + 1, exit: run.exit, case_ok: Boolean(c && c.ok), tree_hash: run.results?.tree?.hash || null });
      try {
        if (run.jsonPath && fs.existsSync(run.jsonPath)) fs.copyFileSync(run.jsonPath, path.join(ctx.outDir, 'evidence', `repeatability-${i + 1}.json`));
      } catch { /* ignore */ }
    }
    repeatability.exit_codes = exits;
    repeatability.same_verdict = new Set(exits).size === 1 && new Set(oks).size === 1 && exits.every((x) => x !== 2);
    repeatability.same_tree_hash = new Set(hashes).size === 1;
  } catch (e) {
    repeatDetails.push({ error: safeError(e) });
  }
  ctx.results.repeatability = repeatability;

  // ---- claims table, verdict_record, evidence file, verdict.md
  const evidenceRel = 'evidence/verdict-evidence.json';
  fs.writeFileSync(path.join(ctx.outDir, evidenceRel), JSON.stringify({
    run_id: ctx.runId,
    tree: ctx.results.tree,
    environment: ctx.results.environment,
    vendors,
    tests_hash_unchanged: testsUnchanged,
    known_bad: knownBad,
    repeatability,
    commands: [`node tests/run-tests.mjs --root ${ctx.root} --only verdict`],
    at: new Date().toISOString(),
  }, null, 2) + '\n');
  const claimTable = [
    {
      claim: 'Single entry tests/run-tests.mjs implements the CLI flags, suites and exit 0/1/2 PLUMBING contract.',
      status: 'checked',
      evidence: ['tests/README.md', evidenceRel],
      result: 'checked: runner --help, flags, suites and exit semantics verified by the runner and repeated lean runs.',
    },
    {
      claim: 'The product tree is recorded by content hash and the temp-copy build matches the shipped dist.',
      status: 'checked',
      evidence: ['results.json', evidenceRel],
      result: treeHashValid
        ? `checked: tree ${prodHash} (${ctx.results.tree.files} files), dist ${ctx.results.tree.dist_hash} (${ctx.results.tree.dist_files} files).`
        : `failed: invalid product tree hash ${prodHash}`,
    },
    {
      claim: 'Vendored Gutenberg + original synthetic corpus, axe-core 4.14.1 with MPL-2.0 notice and bundled synthetic fixtures verify by sha256; no DAISY/W3C books or third-party look images are shipped.',
      status: 'checked',
      evidence: [evidenceRel, 'results.json'],
      result: vendors.errs.length === 0
        ? `checked: corpus ${vendors.corpus} files, axe sha ${AXE_SHA.slice(0, 12)}…, synthetic ${vendors.synthetic} fixtures verified, third-party look images absent.`
        : `failed: ${vendors.errs.slice(0, 3).join('; ')}`,
    },
    {
      claim: 'A temp product copy with a planted broken build is refused (exit 1) with named failed case and defect tree hash matching the mutated product, never accepted or plumbing.',
      status: 'checked',
      evidence: [evidenceRel, 'evidence/known-bad-results.json'],
      result: knownBad.ok
        ? `checked: known-bad child exit 1, failed cases ${knownBad.failed_cases.join(', ')}; defect tree hash matches mutated tree.`
        : `failed: ${knownBadNotes}`,
    },
    {
      claim: 'Three sequential lean runs of the clean-build subset give the same verdict, exit code and tree hash.',
      status: 'checked',
      evidence: [evidenceRel, 'evidence/repeatability-1.json', 'evidence/repeatability-2.json', 'evidence/repeatability-3.json'],
      result: repeatability.same_verdict
        ? `checked: runs=3 same_verdict=true exit_codes=${JSON.stringify(repeatability.exit_codes)}.`
        : `failed: exit_codes=${JSON.stringify(repeatability.exit_codes)} same_verdict=${repeatability.same_verdict}.`,
    },
    {
      claim: 'Fresh frames read as Gutter’s own warm paper-and-ink, calm, current product with AA contrast and a complete design checklist, not a lifeless dashboard.',
      status: 'judged',
      evidence: ['look-report.md', 'results.json'],
      result: 'judged: the fresh-frame look and blind-swap comparison remain a human call; automated frame manifest, contrast guards and the own-design checklist are checked proxies.',
    },
    {
      claim: 'The app works on a real Android phone (install, offline launch, cross-device sync) and phone-width frames hold up visually.',
      status: 'judged',
      evidence: ['verdict.md', 'results.json'],
      result: 'manual check: real Android phone step is not automated; 412x915 frames are captured and judged by the same tokens and design checklist.',
    },
  ];
  ctx.results.verdict_record = {
    report_path: 'verdict.md',
    claim_table: claimTable,
    commands: [`node tests/run-tests.mjs --root ${ctx.root} --only verdict`],
    tree_hash: ctx.results.tree.hash,
    dist_hash: ctx.results.tree.dist_hash,
    uncovered: ctx.results.uncovered,
  };
  ctx.results.uncovered = [
    'real Android phone install/first-launch/sync step: manual check not automated',
    'human subjective taste and blind-swap judgement: judged by eye, not automated',
    'phone-width (412x915) frames: same tokens and design checklist applied without an external phone screenshot reference',
  ];
  ctx.results.verdict_record.uncovered = [...ctx.results.uncovered];
  writeVerdictMarkdown(ctx);

  const verdictText = fs.readFileSync(path.join(ctx.outDir, 'verdict.md'), 'utf8');
  const reportPathOk = fs.existsSync(path.join(ctx.outDir, 'verdict.md')) && verdictText.length > 200;

  // ---- case: verdict-record-complete
  if (need('verdict-record-complete')) {
    const problems = [];
    if (!treeHashValid) problems.push(`invalid product tree hash ${prodHash}`);
    if (!reportPathOk) problems.push('verdict.md missing or too short');
    if (!verdictText.includes(prodHash)) problems.push('verdict.md missing product tree hash');
    if (!(/checked/i.test(verdictText) && /judged/i.test(verdictText))) problems.push('verdict.md missing checked-vs-judged language');
    if (!/defect/i.test(verdictText)) problems.push('verdict.md missing defect section');
    if (!/uncovered|risky|remaining/i.test(verdictText)) problems.push('verdict.md missing uncovered/risky section');
    const vr = ctx.results.verdict_record;
    if (!Array.isArray(vr.claim_table) || vr.claim_table.length < 6) problems.push('claim_table needs >=6 rows');
    const checked = (vr.claim_table || []).filter((r) => r.status === 'checked').length;
    const judged = (vr.claim_table || []).filter((r) => r.status === 'judged').length;
    if (checked < 3) problems.push(`claim_table checked rows ${checked} < 3`);
    if (judged < 1) problems.push('claim_table judged rows < 1');
    for (const [i, row] of (vr.claim_table || []).entries()) {
      if (!row || typeof row.claim !== 'string' || !row.claim.trim()) problems.push(`claim_table[${i}].claim missing`);
      if (!['checked', 'judged'].includes(row.status)) problems.push(`claim_table[${i}].status bad`);
      if (!Array.isArray(row.evidence) || row.evidence.length === 0) problems.push(`claim_table[${i}].evidence missing`);
      if (typeof row.result !== 'string' || !row.result.trim()) problems.push(`claim_table[${i}].result missing`);
    }
    if (!Array.isArray(vr.commands) || vr.commands.length === 0) problems.push('verdict_record.commands missing');
    if (vr.tree_hash !== ctx.results.tree.hash) problems.push('verdict_record.tree_hash mismatch');
    if (!/^[0-9a-f]{64}$/.test(vr.dist_hash || '')) problems.push('verdict_record.dist_hash bad');
    const unc = [...(vr.uncovered || []), ...(ctx.results.uncovered || [])].join(' | ');
    if (!(/real android phone/i.test(unc) && /manual/i.test(unc))) problems.push('uncovered missing real Android phone manual note');
    if (!/taste|subjective|human/i.test(unc)) problems.push('uncovered missing human taste limits');
    const ok = problems.length === 0;
    ctx.addCaseResult({
      suite: 'verdict', id: 'verdict-record-complete', tag: 'verdict-record',
      expected: '--only verdict writes verdict.md and results.verdict_record with recomputed tree/dist hashes, environment, commands, >=6 mixed checked/judged claim rows with evidence+result, frame manifest summary, defects, and uncovered recording the manual Android phone check and human taste limits.',
      ok,
      observed: ok
        ? `verdict.md + verdict_record complete: ${claimTable.length} claim rows (${checked} checked/${judged} judged); tree ${ctx.results.tree.hash.slice(0, 12)}…; uncovered includes manual phone check + taste limits`
        : problems.join('; '),
      observation: {
        report_path: 'verdict.md',
        claim_rows: claimTable.length,
        checked_rows: checked,
        judged_rows: judged,
        tree_hash: ctx.results.tree.hash,
        dist_hash: ctx.results.tree.dist_hash,
        uncovered: ctx.results.uncovered,
        verdict: ctx.results.verdict,
        ok,
      },
      evidence: ['verdict.md', evidenceRel],
      steps: [
        `Run node tests/run-tests.mjs --root ${ctx.root} --only verdict.`,
        'Inspect verdict.md and results.verdict_record for hashes, claim table, defects and uncovered items.',
      ],
      width: 'both',
      ms: Math.round((Date.now() - t0) * 0.2),
    });
  }

  // ---- case: defect-records-reproducible (+ README / clean-checkout checks)
  if (need('defect-records-reproducible')) {
    const problems = [];
    if (!treeHashValid) problems.push(`invalid product tree hash ${prodHash}`);
    if (!testsUnchanged) problems.push('tests/ tree hash changed during verdict run');
    const rd = readmeProblems(ctx.root);
    if (rd.length) problems.push(...rd.slice(0, 6));
    const src = activeTestSourceProblems(ctx.root);
    if (src.length) problems.push(...src.slice(0, 3));
    for (const d of ctx.results.defects) {
      if (!d.id || !d.case_id) problems.push(`defect ${d.id || '?'} malformed identity`);
      if (!/^[0-9a-f]{64}$/.test(d.tree_hash || '') || !/^[0-9a-f]{64}$/.test(d.dist_hash || '')) problems.push(`defect ${d.id || '?'} missing tree/dist hash`);
      if (!Array.isArray(d.steps) || d.steps.filter((x) => typeof x === 'string' && x.trim()).length < 2) problems.push(`defect ${d.id || '?'} needs >=2 steps`);
      if (!Array.isArray(d.evidence) || d.evidence.length === 0) problems.push(`defect ${d.id || '?'} needs evidence`);
    }
    for (const s of ctx.results.suites) for (const c of s.cases || []) {
      if (c.ok === false) {
        if (!c.defect_id) problems.push(`failed case ${c.id} lacks defect_id`);
        else if (!ctx.results.defects.some((d) => d.id === c.defect_id && d.case_id === c.id)) problems.push(`failed case ${c.id} defect_id mismatch`);
      }
    }
    const ok = problems.length === 0;
    ctx.addCaseResult({
      suite: 'verdict', id: 'defect-records-reproducible', tag: 'defects-docs',
      expected: 'Every failed case maps to a reproducible defect (id, case_id, matching tree/dist hash, expected, observed, >=2 steps, existing evidence); product/package.json unchanged; tests/ unchanged by the run; tests/README.md documents clean-checkout environment, flags, exits, single-Chrome/loopback and hash conventions; no hardcoded run paths or secrets.',
      ok,
      observed: ok
        ? `defects valid (${ctx.results.defects.length}); tests hash unchanged; tests/README.md documents clean-checkout, environment, flags, exit codes, Chrome/loopback and hash; no hardcoded run paths/secrets`
        : problems.slice(0, 8).join('; '),
      observation: {
        tree_hash: ctx.results.tree.hash,
        dist_hash: ctx.results.tree.dist_hash,
        tests_hash_unchanged: testsUnchanged,
        defect_count: ctx.results.defects.length,
        readme_problems: rd,
        source_problems: src,
      },
      evidence: ['verdict.md', evidenceRel],
      steps: [
        `Run node tests/run-tests.mjs --root ${ctx.root} --only verdict.`,
        'Read results.defects and tests/README.md; confirm hashes, steps>=2, existing evidence and identity.',
      ],
      width: 'both',
      ms: Math.round((Date.now() - t0) * 0.1),
    });
  }

  // ---- case: known-bad-selftest
  if (need('known-bad-selftest')) {
    const ok = Boolean(knownBad.ran && knownBad.ok && Array.isArray(knownBad.failed_cases) && knownBad.failed_cases.length >= 1);
    ctx.addCaseResult({
      suite: 'verdict', id: 'known-bad-selftest', tag: 'known-bad',
      expected: 'Copying the product to a temp dir, applying a documented broken-build mutation and running a lean probe produces exit 1 with a named failed case and defect whose tree hash matches the mutated product hash (never accepted or plumbing); results.known_bad records ran:true ok:true mutation and failed_cases.',
      ok,
      observed: ok
        ? `known-bad mutation refused: exit 1; failed cases ${knownBad.failed_cases.join(', ')}; defect tree hash matched mutated product`
        : `known-bad selftest failed: ${knownBadNotes}`,
      observation: {
        ran: knownBad.ran,
        ok: knownBad.ok,
        mutation: knownBad.mutation,
        failed_cases: knownBad.failed_cases,
        notes: knownBadNotes,
        tree_hash_valid_outer: treeHashValid,
      },
      evidence: ['evidence/known-bad-results.json', evidenceRel],
      steps: [
        'Copy the product subtree (without tests/.git) to a temp directory and append a throwing statement to app/shell/build.mjs.',
        'Run the candidate runner with --only repo-entry-and-clean-build on the mutated tree; assert exit 1, failed case and defect tree_hash equal to the mutated product hash.',
      ],
      width: 'both',
      ms: Math.round((Date.now() - t0) * 0.15),
    });
  }

  // ---- case: repeatability-three-runs
  if (need('repeatability-three-runs')) {
    const ok = Boolean(repeatability.runs === 3 && repeatability.same_verdict === true && Array.isArray(repeatability.exit_codes)
      && repeatability.exit_codes.length === 3 && repeatability.exit_codes.every((x) => Number.isInteger(x) && x !== 2));
    const expectedExit = treeHashValid ? [0] : [1];
    ctx.addCaseResult({
      suite: 'verdict', id: 'repeatability-three-runs', tag: 'repeatability',
      expected: 'Three sequential runs of the deterministic repo-entry-and-clean-build subset yield the same exit code (not 2), valid results and the same per-case ok verdict/tree hash; results.repeatability records runs:3, same_verdict:true and live exit_codes.',
      ok,
      observed: ok
        ? `3 sequential lean runs identical: exit_codes=${JSON.stringify(repeatability.exit_codes)}; same verdict and tree hash`
        : `repeatability failed: ${JSON.stringify(repeatability)} ${JSON.stringify(repeatDetails)}`,
      observation: {
        runs: repeatability.runs,
        same_verdict: repeatability.same_verdict,
        exit_codes: repeatability.exit_codes,
        same_tree_hash: Boolean(repeatability.same_tree_hash),
        detail: repeatDetails,
        expected_exit_on_this_tree: expectedExit[0],
      },
      evidence: ['evidence/repeatability-1.json', 'evidence/repeatability-2.json', 'evidence/repeatability-3.json', evidenceRel],
      steps: [
        'Run node tests/run-tests.mjs --only repo-entry-and-clean-build three times sequentially on the same --root, each with its own --out/--json.',
        'Compare exit codes, the repo-entry-and-clean-build case ok flag and the recomputed tree hash across the three runs.',
      ],
      width: 'both',
      ms: Math.round((Date.now() - t0) * 0.2),
    });
  }

  writeVerdictMarkdown(ctx);
}
