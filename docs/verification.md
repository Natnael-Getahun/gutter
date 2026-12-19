# Gutter v0.1.0 verification record

Date: 2026-12-18, revised 2026-12-19 after owner feedback (the internal launch
drafts were moved out of the public repository and the OG / social-preview
card was redesigned; later the same day native Linux `.deb`/`.rpm`/Arch
packages, the system-detecting install page on GitHub Pages and the download
count snapshot/badge were added; earlier the Open Pages brand revision and the
landing-showcase revision replaced the rejected launch film with one designed
annotated reading-page plate, and the interim sync graphic was dropped at the
owner's direction). This is the public verification record for the assembled
v0.1.0 release. It records the verified product tree and commit, the
commands and exit codes actually run on a clean copy, the pass/fail result of
each release-verification check, the artifact hashes known before this record
was committed, the report-commit chain, and the checks that were not run here.
Nothing marked PASS was unrun; the unverified items are listed at the end.

## Report-commit chain

A file committed in a tree cannot contain the hash of the commit that contains
it. Gutter therefore uses a clean two-commit chain on `main`:

1. **Verified product commit:** `14ebbbd657bda1041b2185b2b62afd4a7caa3830`,
   git tree hash `68d9ed7058bcbcea55cb21214159d99f157836b4` (230 files; content
   hash convention over sorted relative path + NUL + bytes + NUL, skipping
   `.git`, `dist/`, `node_modules/`, generated APKs and logs:
   `1cff8dbd9852d1101031c7994cd05adc007665a4e375322db2ef7b6e2348d88c`).
   All product code, tests, corpus, Open Pages brand assets, docs, the
   annotated reading-page landing graphic, the native packaging scripts, the
   install/landing page and the download-count snapshot live here. The rejected
   launch film, its poster and its editable OpenMotion project are not in the
   tree, and internal launch drafts live outside the repository. The clean-copy
   build and public tests below were run from this exact tree.
2. **This verification-record commit:** replaces the earlier
   `docs/verification.md` on top of commit 1, without changing product code,
   tests, assets or build inputs. Tag `v0.1.0` sits on the final release
   commit. Final HEAD/tree hashes including this record — and the hashes of the
   final release bundles rebuilt after this record — are in the accompanying
   run report and in `SHA256SUMS` beside the release bundles.
   `git show`/`git diff` show that commit 2 changes only this verification
   record.

## How the checks were run

- A clean copy was extracted from product commit 1 (`git archive` of the
  committed tree, 230 files; no `.git`, `dist/`, `node_modules/` or APK).
- Build and test commands used Node 26.15.0, Chrome at
  `/opt/google/chrome/chrome`, one sequential headless Chrome at a time, and
  scratch/temp dirs under the shared scratch area (never the product tree).
- The pre-existing local service on `127.0.0.1:4180` and user library data
  under `~/.local/share/gutter` were not edited; launcher and static checks
  used separate test ports and temporary profiles.
- Android signing used the pre-existing external keystore read-only through
  environment variables; no password, keystore or personal path is in the
  repository. The showcase plate in `docs/graphics/` was composed as a local
  HTML design, rendered with system Chrome at 2× and downsampled to 1800 px
  wide. It uses the repo's Literata font, the Open Pages mark, public-domain
  Project Gutenberg text and original Gutter layout and icons; no third-party
  images are involved.

## Result: PASS (with the honest limits below)

All checks 1–12 below were actually run here and passed. The only unverified
items are listed under "Unverified here".

## 1. Clean-copy build and public tests — PASS

Commands in the clean copy extracted from commit 1
(`14ebbbd657bda1041b2185b2b62afd4a7caa3830`, 230 files):

```sh
npm run build
# exit 0; built 81 files into dist/ (service-worker build id
# gutter-9d33b8ce460572745c0e)

npm test
# exit 0; Tests accepted: 24/24 cases ok, 0 defect(s), leaks=0, non_loopback=0
# corpus: ok (5/5), journeys: ok (6/6), inclusive: ok (6/6),
# look: ok (3/3), verdict: ok (4/4)
```

The build and test commands ran sequentially in the clean copy from product
commit 1; the accepted run on the final product tree is
`run-mxtzev5x-b6655f`. One earlier clean-copy run
of the preceding revision under heavy shared-host contention (load average ~15
from an unrelated run) was refused at 22/24 because in the corpus suite only,
`republic.epub` and `synthetic-mathml.epub` timed out while the import status
still read "Importing your book…", and the same tree passed 24/24 on rerun once
host load dropped. The shared-host performance budgets are documented
in `tests/README.md` and `docs/testing.md`;
they keep real measurements in one sequential headless Chrome while allowing
for external CPU contention.

The runner uses Node >= 22's built-in WebSocket CDP driver and Chrome; the
build uses Node >= 20 standard library only, as stated in `tests/README.md` and
`docs/testing.md`. No `npm install`, network access, absolute home path or
stale committed build pin is required.

The adversarial security check now uses the shipped original synthetic fixture
`tests/vendor/corpus/synthetic-untrusted.epub` (sha256
`e295d8f89731cd557afd1cd37befda8e396f056f80441bc53db442b1cf44e4e1`, 1,809
bytes; inline script, iframe and remote image reference). Both full runs
observed `reader_open: true`, `reader_open` page text length 199,
`script_executed: false`, `script_ran: false`, `script_tags: 0`, `iframes: 0`,
`remote_src_attrs: 0` and `non_loopback_requests: 0`; the corpus security
fixture rendered the page (201 chars) with `script_executed: false`. No
removed-W3C/DAISY test-book expectations remain in the suite.

## 2. Residue and secret scan — PASS

Case-insensitive scan of the clean-copy tree including built `dist/` (220
decodable text files), and commit 1 history
(`git log --all -p`, excluding the vendored minified axe file from the diff
scan) using the full term/regex/token lists from the public-repo-hygiene
anchor: **0 real hits, exit 0**. The only lexical match permitted after manual
review is a DOM property-name substring inside the unchanged vendored minified
`tests/vendor/axe-core-4.14.1/axe.min.js`, reviewed as vendor code; no internal
process terms, personal paths, old run names, token literals, private keys or
keystore-password literals appear in the tree, history or archives.

## 3. Reference images, corpus and third-party rights — PASS

Asset inventory of the tracked tree and rebuilt `dist/` (images, screenshots,
Open Pages brand assets, the annotated landing graphic in PNG and WebP,
corpus): 105 image/EPUB assets, **0 hashes/names match** the 77 reference-image
hashes in the anchor stores or the removed look images, exit 0. The showcase
plate contains only original Gutter work: a designed composition of
public-domain text from *Alice's Adventures in Wonderland* (Project Gutenberg
eBook #11), the Open Pages mark, Gutter's mark and note palette, and Literata.
It is not a third-party reference image.

- `tests/vendor/look/images` is absent; no test or manifest dependency on
  third-party reference images remains.
- `tests/vendor/corpus/`: 9 EPUBs — 6 Project Gutenberg public-domain titles
  with per-book source/licence in `manifest.json`/`README.md`, plus 3 original
  Gutter synthetic EPUBs (MathML, fixed-layout, untrusted content) under MIT.
  All manifest bytes/SHA-256 values and `SHA256SUMS` verify; 0 DAISY/W3C books.
- `tests/acceptance/fixtures/`: 30 original synthetic fixtures verified by
  `SHA256SUMS.txt`.
- `tests/vendor/axe-core-4.14.1/axe.min.js` sha256
  `29348999450cdf2849a8e70b7912fc2da85a849da39c0d0d5394f51d4a9ed95c`,
  test-only, with accurate MPL-2.0 Deque notice and `LICENSE.txt`.
- Literata OFL kept at `app/read/fonts/OFL.txt`; the landing graphics' public
  domain text and font use are documented in `docs/graphics/README.md`.
- Lucide attribution is fixed to the exact upstream 0.562.0 licence text:
  copyright notice "Copyright (c) for portions of Lucide are held by Cole
  Bemis 2013-2023 as part of Feather (MIT). All other copyright (c) for Lucide
  are held by Lucide Contributors 2025.", the full ISC permission and
  disclaimer, and the full Feather MIT notice, reproduced in both
  `NOTICE.md` and the header comment of `app/design/icons.js` (comment-only;
  no code behaviour change). Literata OFL and axe MPL-2.0 notices remain
  accurate.

## 4. MIT, version identity, Android APK and signer — PASS

- `LICENSE` is canonical MIT with `Copyright (c) 2026 Gutter contributors`;
  README/package metadata name MIT; `package.json` version `0.1.0`, license
  MIT, no runtime dependencies; `package-lock.json` version `0.1.0`;
  About/Help, `CHANGELOG.md` and release notes show `0.1.0`; tag `v0.1.0`
  points at the final release commit (see report-commit chain).
- `android/AndroidManifest.xml`: package `dev.gutter.reader`,
  `versionName="0.1.0"`, `versionCode="10"`.
- `apksigner verify --verbose --print-certs android/Gutter.apk` -> exit 0,
  Verifies, v2 and v3 signed, 1 signer, DN
  `CN=Gutter, OU=Reader, O=Gutter, L=Local, ST=Local, C=US`, certificate
  SHA-256 `ad5cafbafad83b6d48f14128bc75a2a031b9cc7f1bada9e659847f06ad7dfc88`.
- `aapt2 dump badging android/Gutter.apk` -> exit 0, package
  `dev.gutter.reader`, `versionCode='10'`, `versionName='0.1.0'`, label
  `Gutter`.
- Rebuilt APK `assets/dist/` has 81 files matching the freshly built `dist/`
  byte-for-byte (including `sw.js` build id
  `gutter-9d33b8ce460572745c0e`), exit 0. APK sha256:
  `37e93a54cdfbda5c76bb4bdabc2242c987d0ff5530be4f201025d432365c0acc`.
- `android/build-apk.sh` contains no personal path or password literal;
  signing was rebuilt earlier today with the external keystore via environment
  variables. Final release copies (`Gutter.apk` beside the bundles and the
  standalone download) are compared byte-identical in the final packaging step
  and recorded in the run report.

## 5. Docs, links, landing and claims — PASS

- `README.md` opens with the Open Pages logo, the `# Gutter` name and two
  plain what+who sentences, then badges, immediately followed by the annotated
  Gutenberg reading-page plate (WebP) and a one-line caption naming it a
  designed plate rather than an app screenshot, before the per-platform quick
  start, feature table, honest what-it-is-not, docs links, contributing and
  MIT (1,438 words). The badge row now includes the local SVG downloads badge
  `docs/downloads-badge.svg` linked to the release; the README avoids literal
  repository-owner strings by using repository-relative links and assets.
  Internal launch drafts are kept outside the public repository; no video
  element, poster or launch-film link remains.
  `docs/index.html` is the redesigned install/landing page: dark ink hero
  matching the OG card, paper install panel with OS detection and platform/package
  switching, the single annotated reading-page plate (WebP with PNG fallback),
  real app screenshots, a download-counts table and docs links; it has no video
  element and no external request on load.
- `docs/graphics/README.md` documents the plate, its dimensions, the Gutenberg
  text source and the honest "designed composition, not a screenshot" status.
- Required docs exist: `install`, `sync`, `privacy`, `architecture`,
  `development`, `testing`, `faq`, `brand`, `user-guide`, release notes,
  repo metadata, this verification record, `graphics/README.md`,
  `docs/index.html`, `docs/.nojekyll`, `docs/downloads.json` and
  `docs/downloads-badge.svg`.
- Relative link/image check over README, CHANGELOG, docs Markdown and the
  install page: 16 files, 53 relative link/image references (including `srcset`
  sources), **0 broken**, exit 0. One additional README link
  (`../../releases/tag/v0.1.0`) is GitHub-relative by design and resolves on
  GitHub.
- Sync/privacy caveat present and accurate in docs:
  private GitHub ledger + private Hugging Face dataset for book files and
  custom covers; tokens sealed with AES-GCM-256 under PBKDF2-SHA256 (600,000
  iterations) and never included in backups; manual sync default, automatic
  sync opt-in (and only while the app is open, per `app/sync/auto.js`); no
  Gutter server, account or paid sync plan; remote files not end-to-end
  encrypted by Gutter; private remotes and fine-grained tokens required; CLI
  setup helper local-server only and manual token form on static PWA/Android.
- Forbidden-claims scan reviewed in negation context over README/docs/landing/
  CHANGELOG: **0 real violations**, exit 0; limitations are stated
  honestly and no canvas/graph, extra-format, TTS/AI/dictionary/OCR/
  translation, end-to-end-encryption, hosted/paid, DRM, fixed-layout or
  CLI-on-static claim is made. The plate makes no unbuilt claims: the annotated
  page is labelled a designed plate.
- Install/landing page `docs/index.html` served from `docs/` alone at
  1440×900 and 412×915 in headless Chrome: exit 0; 0 console errors/network
  failures, 0 external requests, 8/8 images loaded at both widths (brand mark,
  one showcase plate, two desktop and three phone real app screenshots), no
  video element, no horizontal overflow; own mark/screenshots/graphics/font
  only. System detection and controls exercised with Linux, Ubuntu, Fedora,
  openSUSE, Arch/Omarchy, Windows, Android, macOS and unknown-Linux user
  agents: the detected label, default tab, recommended Linux package, primary
  download target and command text update correctly; every platform tab and
  Linux package option updates the download href and command; the copy button
  falls back to selecting the command text when clipboard access is denied;
  `downloads.json` fills the per-format counts and totals. Repository/download
  URLs are derived at runtime from the GitHub Pages hostname, so the public
  source contains no literal repository-owner string and still works on Pages.
  The no-JavaScript view shows all platform panels with a note.

## 6. Launchers, static PWA and workflows — PASS (with stated limits)

- `bash -n packaging/linux/gutter android/build-apk.sh scripts/package-release.sh`
  -> exit 0.
- Linux launcher ran from the clean copy with `GUTTER_NO_BROWSER=1
  GUTTER_PORT=4477` and a scratch `GUTTER_PROFILE`: served HTTP 200, then
  stopped cleanly on SIGTERM (port closed). The live service on `127.0.0.1:4180` answered
  HTTP 200, served build `gutter-9d33b8ce460572745c0e`, and was not modified
  by tests; user library data was not edited. `.desktop` has the required
  fields (`Type=Application`, `Name`, `GenericName`, `Comment`, `Categories`,
  `Exec=gutter`, `Icon=gutter`, `Terminal=false`, `StartupNotify`, `Keywords`,
  `StartupWMClass`); systemd example uses `%h` placeholders and no personal
  path.
- Windows `gutter.ps1`/`gutter.cmd` static review: exit 0. The browser
  `Start-Process` arguments quote the profile value inside the argument
  (`"--user-data-dir=`"$profileArg`""`, with a trailing-backslash guard), so
  Windows PowerShell 5.1 keeps a profile path containing spaces together;
  the other browser arguments are fixed flags/loopback URL, the server
  argument is a fixed relative path, and `gutter.cmd` quotes
  `"%~dp0gutter.ps1"` and forwards `%*`. Both scripts are CRLF. **Not
  executed** on a Windows host (none available).
- Static PWA: the packaged static zip (sha256
  `7ae6f082c8728c379c40fea883cddee7616ff439ced65fdc65f686e95fd2cd1a`, 99
  archive members, 81 dist files, build id `gutter-9d33b8ce460572745c0e`) was
  extracted and served from a plain static server at 1440×900 and 412×915 in
  headless Chrome: exit 0; the app booted (title `Gutter`, shelf rendered), the
  manual sync token form was present in Settings, the service worker API was
  supported, 0 external resources, 0 console/page errors or bad responses, no
  horizontal overflow and no `/api` dependency.
- `.github/workflows/ci.yml`, `release.yml` and `downloads.yml` parse as valid
  YAML; pinned actions, minimal permissions, no committed secrets or personal
  paths. `downloads.yml` refreshes `docs/downloads.json` and
  `docs/downloads-badge.svg` from GitHub Release asset download counts on a
  6-hour schedule (committing only when counts change); `ci.yml` ignores those
  snapshot-only commits.
- GitHub runner compatibility: the first push of this repository failed CI and
  Release at the Chrome launch step because Ubuntu 24.04 AppArmor
  user-namespace restrictions crash Chrome's sandbox on hosted runners.
  `tests/lib/cdp.mjs` now adds `--no-sandbox --disable-setuid-sandbox` when
  `GITHUB_ACTIONS` or `CI` is set; the clean-copy test run above was executed
  with `GITHUB_ACTIONS=true` and passed 24/24. `release.yml` also discovers
  JDK 17 and the Android SDK on the hosted runner (installing platform 35 and
  build-tools 35.0.0 when missing) and passes `GUTTER_ANDROID_JDK` so
  `android/build-apk.sh` finds the toolchain.

## 7. Visual assets and brand — PASS

- Full icon set present with exact dimensions (identify/PIL/rsvg exit 0): SVG
  primary/dark/mono/maskable/app masters; `favicon.ico` 16/32/48; PNG
  16/32/48/192/512/1024; apple-touch 180; maskable 192/512; Windows
  `gutter.ico` 16/32/48/64/128/256; Android mipmaps 48/72/96/144/192.
- Final mark is **Open Pages**, chosen by the owner from six explored
  directions (A): a rounded ink tile (radius 42/192) holding two paper pages
  and one mustard margin bar. `docs/brand.md` records the palette, six
  alternatives, usage rules and file map; source SVGs are in
  `docs/brand/directions/` and the six-option sheet is
  `docs/brand/directions-sheet.png` (sha256
  `bc1b6fc15d551adcc37fef345aa9aadf4a6dcdfc1c9557d1391cc5095f5bcc04`).
  No old page/spine or earlier Margin mark files remain.
- Manifest, `index.html` and Android resources point at the new mark.
  `public/icons/icon-512.png` sha256
  `9fcf7ae8a493c0f9a630c22ab863c10f4f54ef36fe6085c135dfedcb8da322b8`;
  `favicon.ico` sha256
  `9bb266599a2e3d44b9e3aa82c9f3fdee9d0aaa9b96a45b071f2a5b7f5abca087`;
  `gutter.ico` sha256
  `de96911987361f0bddb4ee2bec07a21e6e2df84da1e44e3fce7fc29238219931`.
  `docs/brand/chosen-mark-sheet.png` is 960×1240 (light/dark/monochrome/
  maskable/app, 16/32/48/64/96/192/512 px, circle crop, construction rules),
  sha256
  `d18bff40b68d63b5ac00d352d4c2dc1d691e0963c0bf0822cad2eb7d5afb2d79`.
- Wordmark unchanged: `docs/brand/wordmark.svg`/`wordmark.png` use explicit ink
  `#2f2a24` fills; `wordmark-light.*` use explicit paper `#f7f3ea`; PNG hashes
  `aec3916ec9d271474bbe9d7d3c8b000c5938c1801829b766764ee62e09e6988f` and
  `c8a9c14baee51339b1c639c01c88e014d5c97885bdbf10b29057018b49bfdbf7`; ink/paper
  contrast remains 12.83:1.
- OG card 1280×640 PNG (under 1 MB; self-contained SVG wrapper alongside),
  sha256 `3a7b846b12674df2d404826d756c64189e384d0643747bcdba9c28b9678e5962`,
  redesigned 2026-12-19 after owner feedback: dark ink card, paper-chip Open
  Pages mark + Literata wordmark, headline "A quiet reader with notes in the
  margin.", short device/sync subline, platform/MIT line and a paper
  reading-page card with real highlights and margin notes; no top mustard bar,
  no divider line.
- 13 original screenshots at exactly 1440×900 and 412×915 from the shipped
  app remain; shelf hashes unchanged
  (`d59ba4c4f3b18b36ae7704ba48e7ea01a63f415a5b93cd934451cf4ad8c8efa5` and
  `b2c1c0046cf09a6ce558ed5b5aced7caca18f671966343191d814daf016554a8`).
  Zero reference images in tree, dist or archives.

## 8. Showcase graphic and landing page — PASS (design review; owner taste judgement remains human)

- **Annotated EPUB page** (`docs/graphics/annotated-epub-page.png` /
  `.webp`, 1800×1440; PNG 2,007,824 bytes sha256
  `713d5393ec22c816869a72cf353d2ac82a85cfa74e121706062409bd48e15ed2`;
  WebP 249,562 bytes sha256
  `4760a8a8eab4ea61da27901da7fe7624d5c87199121e96f1c5a693610fa44130`):
  Chapter I ("Down the Rabbit-Hole") of *Alice's Adventures in Wonderland*
  (Project Gutenberg eBook #11, public domain) in Literata on paper, with the
  Open Pages mark and Gutter chrome. It carries 18 marks — 6 solid highlights,
  6 underlines and 6 strikethroughs across all six Gutter colours — and 12
  italic margin notes (5 left, 7 right) with leader lines at varied distances
  and positions. The note and mark palette follow `app/anchors/model.js` and
  `app/marginalia/mount.js`. The reading toolbar sits above the credit line
  with clear space after the owner reported the earlier overlap. Captions and
  `docs/graphics/README.md` label it a designed plate, not an app screenshot.
- The owner reviewed the interim sync graphics (three-column overview, two-loop
  diagram, release-banner variant) and directed that the sync image be dropped
  and the release proceed with the annotated reading-page plate only. No sync
  graphic file, reference or landing figure remains; sync is explained in the
  README, landing text section and `docs/sync.md`.
- The plate was inspected at full resolution and in landing-page captures at
  1440×900 and 412×915 for legibility, spacing, leader-line collisions, text
  wrapping, contrast and accurate claims. The rejected launch film (MP4,
  poster, OpenMotion project source, README/landing video sections and release
  note mention) is removed from the product tree, history (rewritten local
  commit 1), landing page, README, CHANGELOG, release notes and bundles; no
  video element, MP4, poster or `docs/media/` directory remains.

## 9. Native Linux packages — PASS

- `scripts/build-linux-packages.mjs` writes three native packages from the
  built tree (pure Node + system tar/zstd): `gutter_0.1.0_all.deb` (ar archive
  with `control.tar.gz` and `data.tar.gz`), `gutter-0.1.0-1.noarch.rpm` (RPM
  lead, signature header, main header and gzip newc-cpio payload) and
  `gutter-0.1.0-1-any.pkg.tar.zst` (`.PKGINFO`, `.BUILDINFO`, `.MTREE` and
  files). All install the same `/usr/lib/gutter/` runtime, relative
  `/usr/bin/gutter` symlink, `.desktop` entry, hicolor icons, docs/licence and
  depend on Node.js 20+.
- `scripts/verify-linux-packages.mjs`: **PASS, 66 checks** — deb control fields
  (`Package`, `Version`, `Architecture: all`, `Depends: nodejs (>= 20)`,
  executable `postinst`), deb payload extraction; RPM header
  name/version/release/arch, MD5 over main header + payload, SHA1/SHA256 over
  main header, gzip newc-cpio payload extraction; Arch `.PKGINFO`/`.MTREE` and
  extraction; tree/symlink/executable checks; and each packaged launcher
  started with `GUTTER_NO_BROWSER=1` on a loopback test port serving the app
  with HTTP 200. On the local host `dpkg-deb` was absent (structural checks
  used) and `pacman -Qip`/`-Qlp` validated the Arch package; on the hosted CI
  runner `dpkg-deb --info/--contents`, `rpm -q` metadata/list/query and
  bsdtar extraction all pass.
- CI `261bb24` smoke run failed at `rpm -qip` on the first version of the RPM
  builder; the fix (header signatures over the main header only, signature
  header alignment, `HEADERI18NTABLE`) was verified locally with RPM 6.0.1
  (`rpm -q -p -i/-l/--qf` and `rpmkeys --checksig`: header SHA256 OK) and in the
  final CI run recorded in the run report.

## 10. Release bundles and checksums — PASS (final hashes in SHA256SUMS/report)

`scripts/package-release.sh <out>` was run (exit 0) after the verification
record commit, and its bundles were verified with a scripted
checksum/archive check and `verify-linux-packages.mjs` (exit 0):

- Local workspace APK sha256
  `37e93a54cdfbda5c76bb4bdabc2242c987d0ff5530be4f201025d432365c0acc`;
  local static dist zip sha256
  `7ae6f082c8728c379c40fea883cddee7616ff439ced65fdc65f686e95fd2cd1a`
  (same 81-file dist build id; zip container timestamps are new);
  `RELEASE-NOTES.md`, the Linux/Windows archives and the three native Linux
  packages are recorded in `SHA256SUMS` and the run report.
- `SHA256SUMS` verified 8/8 OK for the local bundle directory; archives extract
  cleanly with no absolute/`..` paths (except the intended relative
  `/usr/bin/gutter` package symlink), Linux launcher mode 755, Windows
  launchers CRLF with the quoted profile argument, static zip has `index.html`
  at root, and the annotated reading-page plate plus `docs/graphics/README.md`
  are present in the Linux/Windows `docs/graphics/` trees. No launch film,
  poster, OpenMotion assets, `docs/media/` or internal launch drafts appear in
  any archive. 0 residue/reference-image hits in archive members.
- Because the Linux and Windows archives embed this verification record, their
  archive hashes change when commit 2 adds this file; the final release
  directory is packaged after commit 2 (in CI on the pushed tag) and its
  `SHA256SUMS` and the run report record the final archive hashes.
- The workspace APK (`37e93a54…`) and the pre-publication bundle APK were
  byte-identical, with signer certificate `ad5cafba…`, versionName `0.1.0`,
  versionCode `10`. The published GitHub Release APK is rebuilt and signed by
  the Release workflow from the tagged final commit with the same release
  certificate; its hash and the other published asset hashes are recorded in
  the run report. The release now publishes 9 assets (APK, .deb, .rpm, Arch
  package, Linux tarball, Windows zip, static PWA zip, release notes and
  SHA256SUMS).

## 11. Local git, tag and report — PASS

- At verification time, branch `main` held root product commit
  `14ebbbd657bda1041b2185b2b62afd4a7caa3830` ("Gutter 0.1.0", 230 files), then
  commit 2 replacing this verification record only; tag `v0.1.0` points at the
  final release commit and the working tree is clean. Local history was
  rewritten to fold the owner-requested Open Pages mark, README lead layout,
  landing-showcase revision, removal of internal launch drafts from the public
  tree, the redesigned OG card, the native Linux packages, the install page and
  download-count snapshot/badge into the v0.1.0 product commit. The repository
  is published publicly to GitHub as the `gutter` repository with `main` and
  tag `v0.1.0`; GitHub Pages is enabled from `main`/`docs` and set as the
  repository homepage. The run report records the remote, Pages build, GitHub
  Release, workflow runs and published asset hashes.
- Final HEAD/tree hashes including this record — and the final artifact hashes
  rebuilt after commit 2 — are recorded in the accompanying run report
  (`SHA256SUMS` beside the release bundles); `git show`/`git diff` make the
  two-commit chain verifiable.

## 12. Reporting — PASS

This record names the verified product tree hash and commit hash, the command
and exit code for each check, pass/fail per check, artifact hashes, graphics
design/claim evidence and the explicit unverified-here list. The accompanying
run report names the final whole-tree hash, final commit/tag, final artifact
hashes and the same honest limits.

## Unverified here (never marked passed)

- **Windows runtime:** no Windows host or PowerShell was available;
  `gutter.ps1` and `gutter.cmd` were reviewed statically only.
- **Physical Android device:** the APK was verified by signature, badging,
  embedded-dist hash match and byte-identical copies, but not installed or
  upgraded on a physical phone or emulator (including over installed
  1.0.8/code 9).
- **GitHub Pages / GitHub Actions:** the Pages site, CI/Release/downloads
  workflow outcomes and published asset hashes are recorded from GitHub in the
  run report; this clean-copy record covers the local product tree, local
  package verification and local install-page checks.
- **Real-phone PWA sync:** the optional manual phone step in
  `tests/acceptance/real-phone.md` was not run; automated journeys cover
  desktop and 412×915 profiles against a loopback fake.
- **Owner visual/taste sign-off on the final plate:** it was inspected by the
  agent at full resolution and in landing-page captures at 1440×900 and
  412×915 for layout, legibility and accurate claims; the owner directed the
  release to proceed with the annotated reading-page plate only and approved
  the redesigned social-preview card; final subjective taste on the plate
  remains the owner's judgement.


## Post-release docs note (2026-12-19)

After tag `v0.1.0` was published, `main` received a docs-only update adding the
owner-supplied desktop capture `docs/screenshots/library-sync-2000x1125.png`
(with a WebP copy) to the README and the install page, and broadening the Linux
wording from "Linux/Omarchy" to the supported Debian/Ubuntu, Fedora/RHEL/
openSUSE, Arch/Omarchy and universal Linux paths. The tag, release assets,
verification commit and download counts were not changed. This note is
post-release and is not part of the verified tag tree. The capture was later
replaced in place with a lighter owner-supplied capture (2000×1086) showing
"Sync is set up on this device. Automatic sync is on."; the README and site
shelf section both use the lighter image.
