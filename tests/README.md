# Gutter tests — clean-checkout acceptance suite

One command runs the assembled app offline in a clean checkout through one
sequential headless Chrome against real public-domain EPUBs, original synthetic
EPUBs and real screens at 1440x900 and 412x915, and writes an evidence-backed
verdict.

```sh
npm test                                  # same as: node tests/run-tests.mjs
node tests/run-tests.mjs --help           # flags, suites, exit codes
node tests/run-tests.mjs --root /path/to/product --only corpus
```

The tests never edit app code (`app/`, `packages/`, `index.html`, `public/`,
`docs/`, `README.md`, `package.json`, `package-lock.json`, `dist/`). App
defects are reported honestly with the tree hash, exact steps and evidence in
`results.defects` / `verdict.md`.

## Clean-checkout prerequisites

- **Build:** `npm run build` uses only Node's standard library, Node 20 or
  newer (`package.json` engines `>=20`). It copies the shipped files into
  `dist/` and writes the generated service worker.
- **Tests:** Node **22 or newer** (tested on Node 26) for the built-in
  `WebSocket` CDP driver, plus Chrome at `/opt/google/chrome/chrome` (override
  with `CHROME_PATH`). The CDP driver needs Node >= 22; Node 20 is enough for
  the build but not for the test runner.
- Optional fast path only: `PLAYWRIGHT_CORE` pointing at a local
  `playwright-core/index.mjs`; it is never required.
- No `npm install`, no network/remotes, no private run folders. All fixtures,
  corpus books and the pinned `axe-core 4.14.1` browser build live under
  `tests/` with provenance checksums (`tests/vendor/`,
  `tests/acceptance/fixtures/`).
- Run `npm run build` before `npm test` so `dist/` exists beside `tests/`; the
  runner also builds a clean temp copy of the product inputs itself.

## Flags

| flag | meaning |
|---|---|
| `--help`, `-h` | print usage (flags, suites, exit codes) and exit 0; no Chrome or build |
| `--root <product-tree>` | product tree to test (default: repo root beside `tests/`); read-only, built/served in a temp copy |
| `--out <dir>` | evidence directory (default `$GUTTER_TEST_OUT` or `$TMPDIR/gutter-tests/<run-id>` (system temp directory)) |
| `--json <path>` | also write the same results JSON to this path |
| `--only <suite-or-case>` | run exactly one suite (`corpus`, `journeys`, `inclusive`, `look`, `verdict`) or one case id; unknown -> exit 2 |
| `--fixtures-dir <dir>` | extra `.epub` files judged in `corpus`, imported/marked/verified in `journeys`, and accessibility/network/leak-checked in `inclusive` |

## Exit codes

- **0** accepted: every selected case `ok:true`, `defects` empty,
  `leaks.count === 0`, `network.count === 0`, `verdict:"accepted"`, and the
  `tests/` tree hash unchanged across the run.
- **1** refused: failed case, open defect, leak, non-loopback request,
  copy-build mismatch or stale result. A valid `results.json` is still written.
- **2** plumbing **only**: bad/missing arguments, missing `--root` or
  `--fixtures-dir`, missing/unusable Chrome, or unexpected setup failure; stderr
  begins `PLUMBING:`. App defects and broken/unreadable books are never plumbing.

## Suites and what they measure

- **corpus** — clean-checkout entry, content-hashed product tree, temp-copy
  build matching the shipped `dist/` when present, nine vendored EPUBs (six
  Project Gutenberg public-domain titles plus original synthetic MathML,
  fixed-layout and untrusted-content books) and the bundled synthetic fixtures,
  each opened at 1440x900 and 412x915 with a 1:1 PNG frame, real title and
  structure/media/math observations, honest readable notices for fixed-layout
  and broken books, no script execution, 0 non-loopback requests and one
  sequential Chrome.
- **journeys** — shipped-control journeys at both widths: import/dedupe/corrupt
  refusal, search/view/sort/collections/details/tags, read/mark/note/Notebook,
  Settings verify/backup/restore/undo/Recently removed, loopback two-device sync,
  SIGKILL crash + relaunch persistence, offline service-worker reload, dialog
  focus trap/Escape return, 44px phone targets, no horizontal overflow and look
  state honesty.
- **inclusive** — vendored `axe-core 4.14.1` (sha256
  `29348999450cdf2849a8e70b7912fc2da85a849da39c0d0d5394f51d4a9ed95c`, MPL-2.0
  notice and `LICENSE.txt`) WCAG A/AA scans across four themes and both widths,
  keyboard/focus/live-region/reflow/contrast/reduced-motion/touch checks,
  measured performance demand lines (boot, `moby.epub` open, turns,
  theme/text-size, long tasks, 26-book shelf) with shared-host allowances,
  runtime network isolation and the shipped synthetic untrusted EPUB (inline
  script, iframe and remote image blocked with `reader_open:true` and
  `script_executed:false`), runtime canary token/passphrase/private quote leak
  scan, extra fixtures.
- **look** — fresh deterministic 1:1 PNG frames at 1440x900 and 412x915 across
  Light/Sepia/Dark/Dim and key screens/states; own-design checklist (unique
  frames, alive against a known-bad canvas, own icon/brand/hero assets present,
  no third-party reference images, contrast/overflow/target guards); a
  human-readable look report and observed copy notes.
- **verdict** — lean `--only verdict`: `verdict.md` + `verdict_record` with
  content-hashed tree/dist hashes, a checked-vs-judged claim table,
  reproducible defect records, known-bad selftest (a planted broken build is
  refused), and three-run repeatability of the deterministic clean-build case.

## Evidence layout and hashing

All run output goes under `--out` (default
`$TMPDIR/gutter-tests/<run-id>` (system temp directory)), never inside `tests/` or the product
tree: `results.json` (schema `gutter-tests-results/1`), `verdict.md`,
`look-report.md`, `frames/.../*.png` (1:1 PNGs with manifest width/height/bytes/sha256),
`evidence/` and `defects/`. Profiles/work dirs live outside the output dir.
Secrets/tokens/passphrases are generated in memory for loopback tests only and
are never written to results, frames, evidence, exports, backups, logs or
filenames; the leak scan verifies this.

Hashing follows the repository tree-hash convention: walk recursively, sort
each directory's entries with `localeCompare`, SHA-256 over
`relative_posix_path + NUL + file_bytes + NUL` in traversal order.
- Product tree skips `.git`, `dist`, `node_modules`, `tests`, `coverage`,
  `chrome-profiles`, `.next`, `.nuxt`, `.pnpm-store` and `*.log`.
- Dist hash is over `dist/` (all files, including the generated `sw.js`).
- Tests tree hash is over `tests/` skipping `node_modules`, `.git`,
  `chrome-profiles`, `coverage`, `__pycache__`, `test-out`, `out`, `tmp`,
  `*.log`; the runner writes nothing inside `tests/`, so the tests hash is
  identical before and after a run.

## Performance demand lines on a shared host

The performance case measures real wall-clock and in-page timings in one
sequential headless Chrome at 1440x900 DPR1 against the loopback server; it
does not delete or mock the measurements. Because this clean-checkout suite is
expected to exit 0 on a loaded shared workstation, its pass lines include
explicit CPU-contention allowances and report every raw sample:

- **boot-to-shelf:** one unmeasured warm-up boot, then 3 measured fresh-profile
  boots; pass when all 3 complete and the **best <= 6000 ms** (median
  reported, <= 12000 ms guard; navigation start to operable shelf with fonts
  ready).
- **`moby.epub` open to first chapter:** <= 6000 ms.
- **chapter turns:** p95 over 10 ArrowRight actions <= 2000 ms, 0 timeouts
  (in-page keydown to the first rendered page change).
- **long tasks:** no main-thread long task > 800 ms across 20 turns.
- **theme switch:** p95 over 10 actions <= 2000 ms; **text-size change:** p95
  over 20 alternating actions after a warm-up <= 2000 ms.
- **26-book shelf:** restore/render <= 10000 ms, >= 26 rows, no horizontal
  overflow at 412x915.

Timeouts, missing metrics and order-of-magnitude regressions still fail the
case. The budgets are reported in `results.json` (`perf.metrics`) and in the
verdict evidence alongside the measured values.

## Safety / thermal

One loopback static server and **one headless Chrome at a time**, sequential,
closed promptly; no parallel Chromes, no external network, no fixed retries to
green. This host is shared and can be busy, so the performance budgets above
include documented contention allowances while still catching large
regressions. Suites are lean and can be split with `--only` while inspecting.
`npm test` runs every suite; `--only verdict` is lean and launches no Chrome.

## Bundled fixtures and provenance

`tests/acceptance/` keeps the synthetic fixtures and helper modules reused by
the runner: the synthetic EPUBs (`small-hours.epub`, `quiet-rooms.epub`,
`truncated.epub`, `large-shelf-01.epub` … `large-shelf-26.epub`) and the
deterministic `large-shelf-export.json` restore fixture, with checksums in
`fixtures/SHA256SUMS.txt`; `fake-hosts.mjs` (loopback GitHub/Hugging Face fake
for the journeys sync checks); `audit.mjs` (observation helpers adapted into
`tests/lib/app.mjs`); and `real-phone.md` (one optional manual Android phone
check). `tests/vendor/` holds the vendored public-domain and synthetic corpus
(see `tests/vendor/corpus/README.md` and `manifest.json`) and
`axe-core-4.14.1/axe.min.js` with its MPL-2.0 notice and `LICENSE.txt`.

Canary handling: the token, passphrase and private book-content quote are
generated/held in memory for the loopback tests only, never written into
results, frames, evidence, exports, backups, logs or filenames; the leak scan
covers every output artifact and records `hits:[]`, `count:0`.
