#!/usr/bin/env node
// Gutter test runner (tests/run-tests.mjs, wired by package.json "test").
// Dependency-free Node >= 22 + one sequential headless Chrome (CDP WebSocket).
// Exit codes: 0 accepted, 1 refused/defect/leak/build-mismatch, 2 PLUMBING setup failure.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { TestContext } from './lib/context.mjs';
import { buildProductCopy, chromeVersion, TESTS_DIR } from './lib/app.mjs';

const CASE_IDS = {
  corpus: ['repo-entry-and-clean-build', 'real-corpus-fidelity-both-widths', 'epub-edge-cases-honest-failure', 'corpus-no-external-one-chrome', 'extra-corpus-fixtures'],
  journeys: ['library-organise-and-import', 'reading-annotation-notebook', 'settings-continuity-recovery', 'crash-offline-relaunch', 'extra-journey-fixtures', 'journeys-both-widths-look-states'],
  inclusive: ['axe-wcag-allscreens-themes-widths', 'keyboard-focus-live-reflow-touch', 'performance-demand-lines', 'network-isolation-zero-external', 'secret-and-book-byte-leak-scan', 'extra-inclusive-fixtures'],
  look: ['fresh-frames-manifest', 'own-design-checklist', 'look-report-and-defects'],
  verdict: ['verdict-record-complete', 'defect-records-reproducible', 'known-bad-selftest', 'repeatability-three-runs'],
};
const SUITE_MODULES = {
  corpus: './lib/suite-corpus.mjs',
  journeys: './lib/suite-journeys.mjs',
  inclusive: './lib/suite-inclusive.mjs',
  look: './lib/suite-look.mjs',
  verdict: './lib/suite-verdict.mjs',
};

const HELP = `Gutter test runner (tests/run-tests.mjs)

Usage:
  node tests/run-tests.mjs [flags]        (same as: npm test)
  node tests/run-tests.mjs --help

Flags:
  --help, -h                 Print this usage and exit 0 (no Chrome, no build).
  --root <product-tree>      Product tree to test (default: repo root beside tests/).
  --out <dir>                Evidence output directory (default: $GUTTER_TEST_OUT or
                             system temp dir gutter-tests/<run-id>).
  --json <path>              Also write the results JSON to this path.
  --only <suite-or-case>     Run one suite or one case id.
  --fixtures-dir <dir>       Extra .epub files promoted through corpus/journeys/inclusive.

Suites: corpus, journeys, inclusive, look, verdict.
  corpus     clean repo entry/build match, real + synthetic corpus fidelity at 1440x900
             + 412x915, fixed-layout/truncated honest failures, one sequential loopback Chrome.
  journeys   shipped-control library/reading/annotation/Notebook/Settings/backup/sync,
             crash/offline/relaunch, both-width states and look honesty.
  inclusive  vendored axe-core 4.14.1 WCAG scans, keyboard/focus/reflow/contrast,
             performance demand lines, network isolation, canary leak scan.
  look       fresh deterministic 1:1 frames across themes and states, own design and
             contrast checklist and a human-readable look report.
  verdict    lean independent verdict.md, reproducible defect records, known-bad
             selftest and 3-run repeatability.

Exit codes:
  0  accepted: every selected case ok, no defects, no leaks, no non-loopback requests,
     tests tree unchanged across the run.
  1  refused: failed case/defect/leak/non-loopback request/build mismatch. A valid
     results JSON is still written.
  2  PLUMBING: setup failure (bad arguments, missing root/fixtures dir, no Chrome at
     CHROME_PATH or /opt/google/chrome/chrome, unreadable setup). stderr starts PLUMBING:.

Environment: Node >= 22 (built-in WebSocket CDP), headless Chrome at
/opt/google/chrome/chrome (override CHROME_PATH), optional PLAYWRIGHT_CORE fast path
is never required. Loopback only; one headless Chrome at a time, sequential. Evidence
is written under --out, never inside tests/ or the product tree.
`;

function usageError(msg) {
  console.error(`PLUMBING: ${msg}`);
  process.exit(2);
}

function parseArgs(argv) {
  const out = {
    help: false, root: null, out: null, json: null, only: null, fixturesDir: null,
  };
  const need = (i, flag) => {
    if (i + 1 >= argv.length) usageError(`missing value for ${flag}`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (a === '--root') { out.root = need(i, a); i++; continue; }
    if (a.startsWith('--root=')) { out.root = a.slice(7); continue; }
    if (a === '--out') { out.out = need(i, a); i++; continue; }
    if (a.startsWith('--out=')) { out.out = a.slice(6); continue; }
    if (a === '--json') { out.json = need(i, a); i++; continue; }
    if (a.startsWith('--json=')) { out.json = a.slice(7); continue; }
    if (a === '--only') { out.only = need(i, a); i++; continue; }
    if (a.startsWith('--only=')) { out.only = a.slice(7); continue; }
    if (a === '--fixtures-dir') { out.fixturesDir = need(i, a); i++; continue; }
    if (a.startsWith('--fixtures-dir=')) { out.fixturesDir = a.slice(14); continue; }
    usageError(`unknown argument: ${a}`);
  }
  return out;
}

function resolveSelection(only) {
  if (!only) {
    return Object.fromEntries(Object.entries(CASE_IDS).map(([k, v]) => [k, [...v]]));
  }
  if (Object.prototype.hasOwnProperty.call(CASE_IDS, only)) {
    return { [only]: [...CASE_IDS[only]] };
  }
  for (const [suite, ids] of Object.entries(CASE_IDS)) {
    if (ids.includes(only)) return { [suite]: [only] };
  }
  usageError(`unknown --only suite or case: ${only}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    process.exit(0);
  }
  const repoRootDefault = path.resolve(TESTS_DIR, '..');
  const root = path.resolve(args.root || repoRootDefault);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) usageError(`--root is not a directory: ${root}`);
  if (args.fixturesDir) {
    const fd = path.resolve(args.fixturesDir);
    if (!fs.existsSync(fd) || !fs.statSync(fd).isDirectory()) usageError(`--fixtures-dir is not a directory: ${fd}`);
    args.fixturesDir = fd;
  }
  const selection = resolveSelection(args.only);

  const chromePath = process.env.CHROME_PATH || '/opt/google/chrome/chrome';
  if (!fs.existsSync(chromePath)) usageError(`Chrome not found at ${chromePath} (set CHROME_PATH)`);
  try { fs.accessSync(chromePath, fs.constants.X_OK); } catch { usageError(`Chrome at ${chromePath} is not executable`); }
  const chromeVer = chromeVersion(chromePath);

  const runId = `run-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  let outDir;
  if (args.out) outDir = path.resolve(args.out);
  else if (process.env.GUTTER_TEST_OUT) outDir = path.resolve(process.env.GUTTER_TEST_OUT);
  else outDir = path.join(os.tmpdir(), 'gutter-tests', runId);
  try {
    fs.mkdirSync(outDir, { recursive: true });
    fs.accessSync(outDir, fs.constants.W_OK);
  } catch (e) { usageError(`cannot create/write --out directory ${outDir}: ${e.message}`); }

  const ctx = new TestContext({
    root,
    testsDir: TESTS_DIR,
    outDir,
    jsonPath: args.json ? path.resolve(args.json) : null,
    runId,
    fixturesDir: args.fixturesDir,
    chromePath,
    chromeVersion: chromeVer,
    nodeVersion: process.version,
  });
  ctx.results.uncovered = [
    'real Android phone install/first-launch/sync step: manual check not automated',
    'human subjective taste and blind-swap judgement: not automated',
  ];
  ctx.results.verdict_record.uncovered = [...ctx.results.uncovered];

  // Build a clean copy in a temp dir (never writes in the product or tests tree).
  try {
    ctx.build = buildProductCopy(root, ctx.workDir);
  } catch (e) {
    ctx.build = { exit: -1, stdout: '', stderr: String(e.message || e), distDir: null, dist: { hash: null, files: 0 } };
  }

  let fatalSuiteError = null;
  for (const [suite, cases] of Object.entries(selection)) {
    try {
      const mod = await import(SUITE_MODULES[suite]);
      const runner = mod[`run${suite[0].toUpperCase()}${suite.slice(1)}`];
      if (typeof runner !== 'function') throw new Error(`suite module ${SUITE_MODULES[suite]} has no runner`);
      await runner(ctx, cases);
    } catch (e) {
      fatalSuiteError = String(e && e.stack ? e.stack : e).slice(0, 2000);
      const existing = ctx.ensureSuite(suite);
      for (const id of cases) {
        if (existing.cases.some((c) => c.id === id)) continue;
        ctx.addCaseResult({
          suite,
          id,
          tag: `${suite}-unexpected`,
          expected: 'The selected suite runs and produces its observation.',
          ok: false,
          observed: `suite ${suite} aborted with an unexpected error: ${String(e && e.message ? e.message : e).slice(0, 500)}`,
          observation: { suite, error: String(e && e.message ? e.message : e).slice(0, 800) },
          steps: [
            `Run node tests/run-tests.mjs --root ${root} --only ${suite}.`,
            `Observe the suite abort: ${String(e && e.message ? e.message : e).slice(0, 200)}`,
          ],
          width: 'both',
          ms: 0,
        });
      }
    }
  }

  for (const suite of Object.values(SUITE_MODULES)) void suite;
  // Give the verdict module a chance to rewrite verdict.md with the final verdict.
  if (selection.verdict) {
    try {
      const vmod = await import(SUITE_MODULES.verdict);
      if (typeof vmod.writeVerdictMarkdown === 'function') vmod.writeVerdictMarkdown(ctx);
    } catch { /* verdict suite already reported its own case failure */ }
  }

  const derivedOk = ctx.finalize({ leakScan: true });
  if (ctx.testsHashEnd && ctx.testsHashStart && ctx.testsHashEnd.hash !== ctx.testsHashStart.hash) {
    ctx.results.notes = ctx.results.notes || [];
    ctx.results.notes.push('tests/ tree hash changed during the run');
    ctx.results.ok = false;
    ctx.results.verdict = 'refused';
  }
  if (selection.verdict) {
    try {
      const vmod = await import(SUITE_MODULES.verdict);
      if (typeof vmod.writeVerdictMarkdown === 'function') vmod.writeVerdictMarkdown(ctx);
      ctx.results.ok = derivedOk && ctx.testsHashEnd.hash === ctx.testsHashStart.hash;
      ctx.results.verdict = ctx.results.ok ? 'accepted' : 'refused';
    } catch { /* ignore */ }
  }
  ctx.writeResults();

  const cases = ctx.results.suites.flatMap((s) => s.cases || []);
  const failed = cases.filter((c) => !c.ok);
  console.log(`Tests ${ctx.results.verdict}: ${cases.length - failed.length}/${cases.length} cases ok, ${ctx.results.defects.length} defect(s), leaks=${ctx.results.leaks.count}, non_loopback=${ctx.results.network.count}, out=${ctx.outDir}`);
  for (const s of ctx.results.suites) {
    console.log(`  ${s.name}: ${s.ok ? 'ok' : 'failed'} (${s.cases.filter((c) => c.ok).length}/${s.cases.length})`);
    for (const c of s.cases) {
      if (!c.ok) console.log(`    FAIL ${c.id}: ${String(c.observed).slice(0, 220)}`);
    }
  }
  if (fatalSuiteError) console.error(`suite error: ${fatalSuiteError.split('\n')[0]}`);
  process.exit(ctx.results.ok ? 0 : 1);
}

main().catch((e) => {
  console.error(`PLUMBING: unexpected setup error: ${e && e.stack ? e.stack : e}`);
  process.exit(2);
});
