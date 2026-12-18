// Run context: results schema, evidence, defects, frames, leak scan, write.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import {
  AXE_SHA, sha256File, listFilesRecursive, treeHash, testsTreeHash,
} from './util.mjs';

const now = () => new Date().toISOString();

export class TestContext {
  constructor({ root, testsDir, outDir, jsonPath, runId, fixturesDir, chromePath, chromeVersion, nodeVersion }) {
    this.root = path.resolve(root);
    this.testsDir = path.resolve(testsDir);
    this.outDir = path.resolve(outDir);
    this.jsonPath = jsonPath ? path.resolve(jsonPath) : null;
    this.runId = runId;
    this.fixturesDir = fixturesDir ? path.resolve(fixturesDir) : null;
    this.chromePath = chromePath;
    this.chromeVersion = chromeVersion;
    this.nodeVersion = nodeVersion;
    this.startedAt = Date.now();
    this.extraMap = new Map();
    this.externalSet = new Set();
    this.profilesChecked = 0;
    this.canaries = {
      token: `test-canary-token-${crypto.randomBytes(8).toString('hex')}`,
      passphrase: `test-canary-pass-${crypto.randomBytes(8).toString('hex')}`,
      quote: 'The second rule is that chairs should face something that does not move.',
    };
    this.workDir = path.join(os.tmpdir(), 'gutter-tests', `work-${runId}`);
    fs.mkdirSync(this.outDir, { recursive: true });
    fs.mkdirSync(path.join(this.outDir, 'frames'), { recursive: true });
    fs.mkdirSync(path.join(this.outDir, 'evidence'), { recursive: true });
    fs.mkdirSync(path.join(this.outDir, 'defects'), { recursive: true });
    fs.mkdirSync(path.join(this.outDir, 'downloads'), { recursive: true });
    fs.mkdirSync(this.workDir, { recursive: true });
    const prod = treeHash(this.root, 'product');
    const dist = treeHash(this.root, 'dist');
    const tests = testsTreeHash(this.testsDir);
    this.testsHashStart = tests;
    this.results = {
      schema: 'gutter-tests-results/1',
      run_id: runId,
      root: this.root,
      tree: {
        hash: prod.hash || '',
        files: prod.files,
        dist_hash: dist.hash || '',
        dist_files: dist.files,
        tests_hash: tests.hash || '',
        tests_files: tests.files,
      },
      environment: {
        node: nodeVersion,
        chrome_path: chromePath,
        chrome_version: chromeVersion,
        playwright_core_used: false,
        sequential: true,
        parallel_chromes: 1,
        out_dir: this.outDir,
      },
      verdict: 'refused',
      ok: false,
      suites: [],
      defects: [],
      frame_manifest: [],
      corpus: { fixtures: [] },
      network: { non_loopback_requests: [], count: 0 },
      leaks: { hits: [], count: 0, artifacts_scanned: 0, canaries: 0 },
      a11y: { axe_version: '4.14.1', axe_sha256: AXE_SHA, scans: [], violations: [] },
      perf: { metrics: [] },
      look: {
        frames_fresh: false,
        frames_reviewed: 0,
        report_path: null,
        copy_test: {
          passed: false,
          anchors_verified: 0,
          anchor_manifest_sha256: '0'.repeat(64),
          fingerprint_areas: [],
          distance_from_anchors: 0,
          distance_from_known_bad: 0,
          threshold_anchor: 0.025,
          threshold_known_bad: 0.002,
          byte_identical_to_anchor: false,
          blind_swap_notes: '',
          failure_reason: null,
        },
      },
      known_bad: { ran: false, ok: false, mutation: '', failed_cases: [] },
      repeatability: { runs: 3, same_verdict: false, exit_codes: [] },
      extra_fixtures: [],
      verdict_record: {
        report_path: 'verdict.md',
        claim_table: [],
        commands: [],
        tree_hash: prod.hash || '',
        dist_hash: dist.hash || '',
        uncovered: [],
      },
      uncovered: [],
    };
    this.frameManifest = this.results.frame_manifest;
    this.defectSeq = 0;
    this.writtenSuites = new Map();
    this.recordProfile = null;
  }

  recordExternalLogs(log) {
    if (!log || !Array.isArray(log.external)) return;
    for (const url of log.external) {
      this.externalSet.add(String(url).slice(0, 400));
    }
    this.results.network = {
      non_loopback_requests: [...this.externalSet],
      count: this.externalSet.size,
    };
  }

  ensureSuite(name) {
    let s = this.writtenSuites.get(name);
    if (!s) {
      s = { name, ok: false, cases: [] };
      this.writtenSuites.set(name, s);
      this.results.suites.push(s);
    }
    return s;
  }

  addCase(suiteName, caseObj) {
    const suite = this.ensureSuite(suiteName);
    suite.cases.push(caseObj);
    suite.ok = suite.cases.every((c) => c && c.ok === true);
    return caseObj;
  }

  writeEvidence(caseId, payload) {
    const safe = caseId.replace(/[^a-zA-Z0-9._-]/g, '_');
    const rel = `evidence/${safe}.json`;
    const abs = path.join(this.outDir, rel);
    fs.writeFileSync(abs, JSON.stringify(payload, null, 2) + '\n');
    return rel;
  }

  addDefect({ case_id, expected, observed, steps, evidence, width, theme }) {
    this.defectSeq += 1;
    const id = `DEF-${String(this.defectSeq).padStart(3, '0')}`;
    const st = Array.isArray(steps) && steps.filter((s) => typeof s === 'string' && s.trim()).length >= 2
      ? steps.filter((s) => typeof s === 'string' && s.trim())
      : [
          `Run node tests/run-tests.mjs --root ${this.root} (or the specific --only case) against the built product copy.`,
          `Observe: ${String(observed || 'the check failed').slice(0, 220)}`,
        ];
    const ev = [];
    for (const p of (evidence || [])) {
      if (typeof p !== 'string' || !p) continue;
      const abs = path.isAbsolute(p) ? p : path.resolve(this.outDir, p);
      if (fs.existsSync(abs) && !ev.includes(p)) ev.push(p);
    }
    if (ev.length === 0) {
      const rel = `defects/${id}_${String(case_id).replace(/[^a-zA-Z0-9._-]/g, '_')}.json`;
      const abs = path.join(this.outDir, rel);
      fs.writeFileSync(abs, JSON.stringify({ id, case_id, expected, observed, steps: st, at: now() }, null, 2) + '\n');
      ev.push(rel);
    }
    const defect = {
      id,
      case_id,
      tree_hash: this.results.tree.hash,
      dist_hash: this.results.tree.dist_hash,
      expected: String(expected || 'The check passes on the built product'),
      observed: String(observed || 'The check failed'),
      steps: st,
      evidence: ev,
      width: width || 'both',
      theme: theme === undefined ? null : theme,
    };
    this.results.defects.push(defect);
    const rel = `defects/${id}_${String(case_id).replace(/[^a-zA-Z0-9._-]/g, '_')}.json`;
    fs.writeFileSync(path.join(this.outDir, rel), JSON.stringify(defect, null, 2) + '\n');
    if (!defect.evidence.includes(rel)) defect.evidence.push(rel);
    return defect;
  }

  addCaseResult({
    suite, id, tag, checked = 'checked', expected, ok, observed, observation = {},
    steps = null, width = 'both', theme = null, evidence = [], frames = [], ms = 0,
    defect = null,
  }) {
    const rel = this.writeEvidence(id, { id, suite, expected, observed, ok, observation, frames: frames.map((f) => f && f.path) });
    const ev = [rel];
    for (const p of evidence || []) if (typeof p === 'string' && p && !ev.includes(p)) {
      const abs = path.isAbsolute(p) ? p : path.resolve(this.outDir, p);
      if (fs.existsSync(abs)) ev.push(p);
    }
    for (const f of frames || []) if (f && f.path && !ev.includes(f.path)) {
      const abs = path.isAbsolute(f.path) ? f.path : path.resolve(this.outDir, f.path);
      if (fs.existsSync(abs)) ev.push(f.path);
    }
    let defectId = null;
    if (!ok) {
      const def = defect || this.addDefect({
        case_id: id, expected, observed, steps, evidence: ev, width, theme,
      });
      defectId = def.id;
      if (!ev.includes(def.evidence[0])) ev.push(def.evidence[0]);
    }
    const caseObj = {
      id,
      ok: Boolean(ok),
      tag,
      checked: ['checked', 'judged'].includes(checked) ? checked : 'checked',
      expected: String(expected || 'The check passes'),
      observed: String(observed || (ok ? 'passed' : 'failed')),
      observation: observation && typeof observation === 'object' && !Array.isArray(observation) ? observation : { value: observation },
      evidence: ev,
      frames: (frames || []).filter(Boolean),
      defect_id: defectId,
      ms: Math.max(0, Math.round(ms)),
    };
    this.addCase(suite, caseObj);
    return caseObj;
  }

  setExtraFixture(name, sha256, bytes, title, suiteName, payload) {
    let rec = this.extraMap.get(name);
    if (!rec) {
      rec = { name, sha256, bytes, title, suites: {} };
      this.extraMap.set(name, rec);
      this.results.extra_fixtures = [...this.extraMap.values()];
    }
    rec.sha256 = sha256;
    rec.bytes = bytes;
    if (title) rec.title = title;
    rec.suites[suiteName] = payload;
    this.results.extra_fixtures = [...this.extraMap.values()];
    return rec;
  }

  scanLeaks({ includeResultsText = false } = {}) {
    const needles = [
      { kind: 'canary_token', value: this.canaries.token },
      { kind: 'canary_passphrase', value: this.canaries.passphrase },
      { kind: 'private_book_quote', value: this.canaries.quote },
    ].filter((n) => typeof n.value === 'string' && n.value.length >= 8);
    const skipDirs = new Set(['profiles', 'work']);
    const files = listFilesRecursive(this.outDir, skipDirs);
    const hits = [];
    let scanned = 0;
    for (const file of files) {
      let buf;
      try { buf = fs.readFileSync(file); } catch { continue; }
      scanned += 1;
      // Scan as latin1/utf8 bytes so PNG/JPEG text accidentally carrying a canary is caught.
      const text = buf.toString('latin1');
      for (const n of needles) {
        const at = text.indexOf(n.value);
        if (at >= 0) {
          hits.push({ file: path.relative(this.outDir, file).split(path.sep).join('/'), kind: n.kind, offset: at });
        }
      }
    }
    if (includeResultsText) {
      const text = JSON.stringify(this.results);
      scanned += 1;
      for (const n of needles) {
        const at = text.indexOf(n.value);
        if (at >= 0) hits.push({ file: '<results.json>', kind: n.kind, offset: at });
      }
    }
    return { hits, count: hits.length, artifacts_scanned: scanned, canaries: needles.length };
  }

  recomputeSuites() {
    for (const s of this.results.suites) {
      s.ok = Array.isArray(s.cases) && s.cases.length > 0 && s.cases.every((c) => c && c.ok === true);
    }
  }

  finalize({ leakScan = true } = {}) {
    this.recomputeSuites();
    this.results.network = {
      non_loopback_requests: [...this.externalSet],
      count: this.externalSet.size,
    };
    if (leakScan) {
      const lk = this.scanLeaks({ includeResultsText: true });
      this.results.leaks = lk;
    }
    const cases = [];
    for (const s of this.results.suites) for (const c of s.cases || []) cases.push(c);
    const allOk = cases.length > 0 && cases.every((c) => c && c.ok === true);
    const derivedOk = allOk && this.results.defects.length === 0 && this.results.leaks.count === 0
      && this.results.network.count === 0;
    this.results.ok = derivedOk;
    this.results.verdict = derivedOk ? 'accepted' : 'refused';
    const testsEnd = testsTreeHash(this.testsDir);
    this.results.tree.tests_hash = this.testsHashStart.hash;
    this.results.tree.tests_files = this.testsHashStart.files;
    this.testsHashEnd = testsEnd;
    return derivedOk;
  }

  writeResults() {
    const text = JSON.stringify(this.results, null, 2) + '\n';
    fs.writeFileSync(path.join(this.outDir, 'results.json'), text);
    if (this.jsonPath) {
      fs.mkdirSync(path.dirname(this.jsonPath), { recursive: true });
      fs.writeFileSync(this.jsonPath, text);
    }
  }
}
