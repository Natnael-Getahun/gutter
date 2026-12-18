# Testing

Gutter's public tests run offline from a clean checkout with one sequential
headless Chrome. They never edit app code and never write inside the product or
`tests/` tree; evidence goes under `--out` (default
`$TMPDIR/gutter-tests/<run-id>`, under the system temp directory).

## Requirements

- **Build:** Node 20 or newer, standard library only. `npm run build` copies
  the app into `dist/` and generates `dist/sw.js`.
- **Tests:** **Node 22 or newer** (tested on Node 26) for the built-in
  `WebSocket` CDP driver, plus Chrome at `/opt/google/chrome/chrome` (or set
  `CHROME_PATH`). Node 20 is enough for `npm run build` but not for
  `npm test`.
- No `npm install` and no network: the vendored test corpus, synthetic
  fixtures and `axe-core 4.14.1` browser build live under `tests/`.

## Running

```sh
npm run build
npm test
node tests/run-tests.mjs --help
node tests/run-tests.mjs --root /path/to/product --only corpus
node tests/run-tests.mjs --only journeys --out "$TMPDIR/gutter-tests/my-run"
node tests/run-tests.mjs --only verdict
```

Useful flags: `--root <product-tree>`, `--out <dir>`, `--json <path>`,
`--only <suite-or-case>` (`corpus`, `journeys`, `inclusive`, `look`,
`verdict`, or a case id) and `--fixtures-dir <dir>` for extra `.epub` files.
`--help` exits 0 without Chrome or a build.

Exit codes: **0** accepted (every selected case ok, no defects, no leaks, no
non-loopback requests, tests tree unchanged), **1** refused (failed case,
defect, leak, non-loopback request or build mismatch; `results.json` is still
written), **2** plumbing only (bad arguments, missing root/fixtures dir,
missing/unusable Chrome, setup failure; stderr starts `PLUMBING:`).

## What the suites cover

- **corpus** — clean-checkout entry, content-hashed product tree, temp-copy
  build matching the shipped `dist/` when present, nine vendored EPUBs (six
  Project Gutenberg public-domain titles plus original synthetic MathML,
  fixed-layout and untrusted-content books) and synthetic fixtures opened at
  1440×900 and 412×915 with 1:1 PNG frames, real titles, media/math
  observations, honest notices for fixed-layout/broken books, no script
  execution, 0 non-loopback requests and one sequential Chrome.
- **journeys** — shipped controls at both widths: import/dedupe/corrupt
  refusal, library search/sort/collections/details/tags, reading/marking/
  noting/Notebook, Settings verify/backup/restore/undo/Recently removed,
  loopback two-device sync against a local fake, SIGKILL crash + relaunch,
  offline service-worker reload, dialog focus trap/Escape return, 44 px phone
  targets and no horizontal overflow.
- **inclusive** — vendored `axe-core 4.14.1` WCAG A/AA scans across four themes
  and both widths (`axe.min.js` sha256
  `29348999450cdf2849a8e70b7912fc2da85a849da39c0d0d5394f51d4a9ed95c`, MPL-2.0
  notice and `LICENSE.txt`), keyboard/focus/live-region/reflow/contrast/
  reduced-motion/touch checks, measured performance demand lines with
  shared-host allowances, runtime network isolation, an adversarial synthetic
  untrusted book (inline script, iframe and remote image blocked with
  `reader_open:true` and `script_executed:false`) and a runtime canary
  token/passphrase/quote leak scan over all output artifacts.
- **look** — fresh deterministic 1:1 PNG frames at 1440×900 and 412×915 across
  Light/Sepia/Dark/Dim and key screens/states, an own-design checklist
  (unique/live frames, own icon/brand/hero assets present, no third-party
  reference images, contrast/overflow/target guards) and a human-readable
  `look-report.md` with observed copy notes.
- **verdict** — lean `--only verdict`: `verdict.md` and `verdict_record` with
  content-hashed tree/dist hashes, a checked-vs-judged claim table,
  reproducible defect records, a known-bad selftest (a planted broken build is
  refused with exit 1) and three-run repeatability of the deterministic
  clean-build case.

## Performance budgets on shared hosts

The performance case measures real in-page and wall-clock timings in one
sequential headless Chrome at 1440×900 DPR1; no measurement is mocked or
removed. Clean-checkout tests are expected to exit 0 on a loaded shared
workstation, so the budgets carry explicit CPU-contention allowances and the
raw samples are reported in `results.json`:

| Measurement | Pass line |
| --- | --- |
| boot-to-shelf (1 warm-up + 3 measured fresh profiles) | best <= 6000 ms; all 3 complete (median reported, <= 12000 ms guard) |
| `moby.epub` open to first chapter | <= 6000 ms |
| chapter turn p95 (10 ArrowRight actions) | <= 2000 ms with 0 timeouts |
| main-thread long task max (20 turns) | <= 800 ms |
| theme switch p95 (10 actions) | <= 2000 ms |
| text-size change p95 (20 actions after warm-up) | <= 2000 ms |
| 26-book shelf restore/render | <= 10000 ms, >= 26 rows, no horizontal overflow at 412×915 |

Timeouts, missing metrics and large regressions still fail the case.

## Evidence and hashing

`results.json` (schema `gutter-tests-results/1`), `verdict.md`,
`look-report.md`, `frames/.../*.png` with width/height/bytes/sha256 in the frame
manifest, `evidence/` and `defects/` are written under `--out`. Secrets and
canaries are generated in memory and must never appear in output; the leak
scan checks every artifact.

Tree hashing walks recursively, sorts entries with `localeCompare`, and
hashes `relative_posix_path + NUL + file_bytes + NUL` in traversal order.
Product hashing skips `.git`, `dist`, `node_modules`, `tests`, `coverage`,
`chrome-profiles`, `.next`, `.nuxt`, `.pnpm-store` and `*.log`; dist hashing
covers `dist/`; tests hashing skips transient directories and logs.

## Bundled test assets and provenance

`tests/vendor/corpus/` holds the public-domain Gutenberg EPUBs and original
synthetic EPUBs; see its `README.md`, `manifest.json` and `SHA256SUMS`.
`tests/vendor/axe-core-4.14.1/` holds the MPL-2.0 test-only engine and notice.
`tests/acceptance/fixtures/` holds the original synthetic EPUBs and deterministic
export fixture with `SHA256SUMS.txt`; `tests/acceptance/fake-hosts.mjs` is the
loopback-only fake for sync journeys. No third-party reference screenshots are
present or required.

## Honest limits

The suite does not run on a Windows host, a physical Android phone, GitHub
Actions or GitHub Pages. `tests/acceptance/real-phone.md` records the optional
manual phone check, and `docs/verification.md` records what could not be
verified in this environment.
