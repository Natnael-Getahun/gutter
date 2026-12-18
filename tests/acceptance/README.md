# Bundled test helpers and synthetic fixtures (provenance)

This directory keeps the original synthetic fixtures and helper modules that
are reused by the clean-checkout test runner (`tests/run-tests.mjs`, suites
under `tests/lib/`). It is not a separate runner and holds no run output.

- `fixtures/` — original DRM-free synthetic EPUBs (`small-hours.epub`,
  `quiet-rooms.epub`, `truncated.epub`, `large-shelf-01.epub` …
  `large-shelf-26.epub`) and the deterministic `large-shelf-export.json`
  restore fixture (26 books plus one damaged row refused honestly). SHA-256
  provenance for every file in this folder is in `fixtures/SHA256SUMS.txt`.
- `fake-hosts.mjs` — loopback-only HTTP fake of the GitHub contents/trees API
  and the Hugging Face dataset preupload/LFS/commit/resolve API used by the
  journeys loopback sync checks. Test infrastructure only; no real repo,
  dataset, token or remote is used.
- `audit.mjs` — observation helpers (1:1 PNG dimensions, AX snapshot,
  focus/ring/live-region measurement, computed-style/layout/contrast and motion
  scans) adapted into `tests/lib/app.mjs` and the suites.
- `real-phone.md` — an optional manual Android phone check (not automated; it
  does not block the automated desktop and 412 profile suite). Its naming
  follows the shipped control: Settings → Sync & accounts.

The active runner contract, flags, exit codes, evidence layout and hashing
conventions are documented in `tests/README.md`.
