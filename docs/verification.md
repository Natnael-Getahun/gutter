# Gutter v0.1.0 verification record

Date: 2026-12-18. This is the released verification record for the assembled
v0.1.0 tree. It summarises the independent clean-copy verification pass, the
artifact checks, the exact commands and results, and the checks that were not
run here. Nothing below marked passed was unrun; the list of unverified items
is at the end.

## How the checks were run

- A clean copy of the public tree (without `.git` history, `dist/`, build
  output or the local Android APK) was made in a temporary directory and used
  for the build and public tests, with one sequential headless Chrome at a
  time and no network access.
- The release artifacts were built from the same final tree and checked in the
  local release bundle directory and the standalone APK copy.
- The pre-existing live local service was not touched by the tests; launcher
  and static checks used separate ephemeral/test ports and temporary Chrome
  profiles.
- Installed user data was not modified; Android signing used a pre-existing
  external keystore read-only through environment variables (no password,
  keystore or personal path is committed or printed).

## Result summary

**Verdict: verified, with the honest limits listed under "Unverified here".
No unrun check is marked passed.**

## 1. Clean-copy build and public tests — PASS

Commands, run in the clean copy after copying the public tree:

```sh
npm run build     # exit 0; built 81 files into dist/
npm test          # exit 0; 24/24 cases accepted, 0 defects, leaks=0, non_loopback=0
```

Suites: corpus 5/5, journeys 6/6, inclusive 6/6, look 3/3, verdict 4/4.
The build uses Node 20+ standard library only. The test runner uses Node's
built-in WebSocket CDP driver (Node 22+; tested on Node 26.15.0) with Chrome at
`/opt/google/chrome/chrome`; `tests/README.md` and `docs/testing.md` state this
honestly. No `npm install`, network access, absolute home path or committed
build output is needed. The tests build and open 9 vendored EPUBs (6 Project
Gutenberg public-domain titles plus 3 original synthetic MathML, fixed-layout
and untrusted books) and the 30 bundled synthetic fixtures, verify SHA-256
digests, capture 1:1 frames at 1440×900 and 412×915, and check byte leaks and
network isolation.

## 2. Residue and secret scan — PASS

A case-insensitive scan of the tracked tree, docs, tests, manifests, rebuilt
`dist/` and release archives using the full term, regex and token list
(internal process words, personal paths, old build hashes, token/private-key
patterns and keystore password literals) found **0 real hits**. The only lexical
match is the unchanged vendored minified
`tests/vendor/axe-core-4.14.1/axe.min.js` containing the DOM property
`previousSibling`; manual review allows it as vendor code for the test-only
MPL-2.0 asset. No secrets, keystore, password literal or real token appears in
the tree, docs, archives or git history.

## 3. Reference images, corpus and asset rights — PASS

- **0 third-party reference images**: the previous look-image directory was
  removed and no file hash or name matches third-party product images; the
  public look suite uses fresh own captures and an own-design checklist.
- **0 DAISY/W3C test books**: removed together with their manifest and SHA
  entries; `tests/vendor/corpus/` contains 9 files (6 Project Gutenberg
  public-domain EPUBs with per-book source and licence in `manifest.json` and
  `README.md`, plus 3 original synthetic fixtures under MIT).
- 30 original synthetic fixtures in `tests/acceptance/fixtures/` remain with
  `SHA256SUMS.txt` provenance.
- `tests/vendor/axe-core-4.14.1/axe.min.js` retains its exact digest
  `29348999450cdf2849a8e70b7912fc2da85a849da39c0d0d5394f51d4a9ed95c`,
  test-only with an accurate MPL-2.0 Deque notice and `LICENSE.txt`.
- Literata font and `app/read/fonts/OFL.txt` are kept; notices are in
  `NOTICE.md`.

## 4. MIT, version identity, Android APK and signer — PASS

- `LICENSE` is canonical MIT with `Copyright (c) 2026 Gutter contributors`;
  `package.json` sets `"license": "MIT"` and version `0.1.0` with no runtime
  dependencies; `package-lock.json` is version `0.1.0`; the README names MIT.
- About/Help (`index.html`) shows `0.1.0`; `CHANGELOG.md` and
  `docs/release-notes-v0.1.0.md` are `0.1.0`; tag `v0.1.0` points at the local
  `main` release commit (no remote).
- `android/AndroidManifest.xml`: package `dev.gutter.reader`,
  `versionName="0.1.0"`, `versionCode="10"`.
- `apksigner verify --verbose --print-certs` on the built APK: Verifies; v2/v3
  signed; signer DN `CN=Gutter, OU=Reader, O=Gutter, L=Local, ST=Local, C=US`;
  certificate SHA-256
  `ad5cafbafad83b6d48f14128bc75a2a031b9cc7f1bada9e659847f06ad7dfc88`
  (the same signing certificate as the previously installed 1.0.8,
  versionCode 9 build).
- `aapt2 dump badging`: package `dev.gutter.reader`, `versionCode='10'`,
  `versionName='0.1.0'`.
- The APK's embedded `assets/dist/` contains all 81 files matching the freshly
  built `dist/` byte-for-byte (including the service-worker version).
- APK SHA-256
  `977aa736b4a27d3ad81ca1b594b630164608b1fc6554cf0ca6dd13aec5c3292e`; the
  standalone APK copy and the release-bundle APK are byte-identical.
- `android/build-apk.sh` contains no personal path or password literal; it
  supports `ANDROID_HOME`/`ANDROID_SDK_ROOT`/`GUTTER_ANDROID_TOOLS`, JDK 17
  discovery and `GUTTER_ANDROID_KEYSTORE`/`KEYPASS`/`ALIAS` overrides; it was
  built with the pre-existing external keystore and certificate above.
  `android/Gutter.apk` is gitignored.

## 5. Docs, links, landing, launch kit and claims — PASS

- The README opens with plain what-and-who sentences before badges or logo, has
  an own hero screenshot, per-platform downloads and quick start, a feature
  table, Why Gutter, the sync and privacy caveat, honest what-it-is-not, doc
  links, contributing notes and MIT; it is about 1,280 words.
- Required docs exist: `install`, `sync`, `privacy`, `architecture`,
  `development`, `testing`, `faq`, `brand`, `user-guide`, release notes,
  repo metadata, this verification record, and `launch/{positioning,audience,
  x-thread,linkedin,show-hn,reddit,personal-site-blurb}.md`.
- Dependency-free relative link and image check across README, docs and the
  landing page: **0 broken relative links or images**.
- The sync and privacy caveat is accurate: private GitHub ledger plus private
  Hugging Face dataset; tokens sealed on device with AES-GCM-256 under
  PBKDF2-SHA256 (600,000 iterations) and never included in backups; manual
  sync by default and automatic sync opt-in; no Gutter server, account or paid
  plan; remote files are not end-to-end encrypted by Gutter; private remotes
  and fine-grained tokens are required; the CLI helper exists only on the local
  server while the static PWA and Android app use the manual token form; the
  optional keep-unlocked control is described honestly.
- Forbidden-claims scan of README, docs, landing, launch kit and CHANGELOG,
  reviewed in negation context: **0 real violations**; every format and feature
  limitation is stated honestly and no canvas, graph, extra-format, TTS, AI,
  dictionary, OCR, translation, end-to-end-encryption, hosted, paid, DRM,
  fixed-layout or CLI-on-static claim is made.
- The static landing page `docs/index.html`, served from `docs/` alone at
  1440×900 and 412×915 in headless Chrome: **0 console errors, 0 external
  requests, no horizontal overflow**, all images loaded, local Literata
  loaded, links resolve, alt text and focus styles present, own art and
  screenshots only.
- Launch kit files are distinct per channel, maker-voiced, framed as manual
  posts, with one feedback ask and no star, upvote or paid-promotion requests,
  and no personal residue.

## 6. Launchers, static PWA and workflows — PASS (with stated limits)

- `bash -n packaging/linux/gutter android/build-apk.sh scripts/package-release.sh`
  passes. The Linux launcher started on a test port, served HTTP 200, and
  cleaned up on exit; existing local services and installed data were not
  touched.
- `packaging/linux/dev.gutter.reader.desktop` has `Type=Application`, `Name`,
  `GenericName`, `Comment`, `Categories`, `Exec=gutter`, `Icon=gutter`,
  `Terminal=false`, `StartupNotify=true`, `Keywords`, `StartupWMClass` and no
  personal path. `gutter.service.example` uses `%h` placeholders.
- Windows `gutter.ps1` and `gutter.cmd` were reviewed statically (CRLF, Node
  20+ check, server start and readiness, Edge/Chrome `--app=`, dedicated
  profile, quoted paths with spaces, clear missing-Node/browser errors, no
  admin). **Not executed**: no Windows host or PowerShell was available here.
- Static PWA: `gutter-0.1.0-static.zip` was extracted and served from a plain
  static server at 1440×900 and 412×915; the app booted, the manual sync token
  form was present, there was no `/api` dependency, 0 external requests,
  0 console errors and no horizontal overflow.
- `.github/workflows/ci.yml` and `release.yml` parse as YAML; they reference
  existing commands and scripts, use Node 20 and 22, minimal `permissions` and
  pinned actions; Android signing uses repository secrets or a documented
  temporary-key fallback; no committed secrets or personal paths.

## 7. Visual assets — PASS

- Three original directions were rendered and compared at 16, 32, 48 and
  192 px (`docs/brand/directions/`, `directions-sheet.png`); the chosen
  "Margin" mark (open book plus mustard margin bar) was tested light, dark,
  monochrome, circle, squircle and maskable
  (`chosen-mark-sheet.png`). It is not a refinement of the old page/spine
  blocks and not a near-replica of a real-product mark.
- Full icon set present with exact sizes and formats: SVG light/dark/mono/
  maskable/app masters; `favicon.ico` (16/32/48); PNG 16/32/48/180/192/512/
  1024; maskable 192/512; Windows `gutter.ico` (16/32/48/64/128/256); Android
  mipmaps mdpi 48, hdpi 72, xhdpi 96, xxhdpi 144, xxxhdpi 192. Manifest, index
  and Android references are updated; no old icon shape remains.
- Literata wordmark SVG and PNG (outlined paths, OFL kept, clear-space,
  minimum-size, light/dark and fallback documented); `docs/brand.md` records
  the palette and measured contrast (ink/paper 12.83:1; mustard/paper 2.18:1
  so mustard is non-text; derived mustard-ink 5.35:1 for text), usage,
  do-not rules and file map.
- OG card: 1280×640 PNG, 55,908 bytes (under 1 MB), own mark, wordmark,
  palette and one honest positioning line; SHA-256
  `afba6932f1398bb8e8b58c83b373c59d7d6d078c41fd100974ef76c3a8839369`.
- README hero is an own capture; original screenshots at exactly **1440×900**
  and **412×915** cover shelf, reading, selection popup, margin note and
  Notebook, and Settings, all captured from the shipped `dist/` with a
  temporary profile and no reference images in the repo.

## 8. Release bundles and checksums — PASS

The local release bundle directory contains:

- `gutter-0.1.0-linux.tar.gz` — executable top-level `gutter` launcher
  (preserved mode 755), packaging files, `dist/`, serve script, README,
  LICENSE, NOTICE and docs.
- `gutter-0.1.0-windows.zip` — PowerShell and CMD launchers (CRLF), `dist/`,
  serve script, README, LICENSE, NOTICE and docs.
- `gutter-0.1.0-android.apk` — signed APK, byte-identical to the standalone
  APK copy and the workspace build.
- `gutter-0.1.0-static.zip` — built `dist/` contents at archive root.
- `RELEASE-NOTES.md` and `SHA256SUMS`.

`sha256sum -c SHA256SUMS` reports all files **OK**. Archives were extracted to
a temporary directory and checked for clean relative paths, no absolute paths,
executable launcher bits on the tar, self-contained content, and zero internal
residue or reference images. The static zip was loaded from a plain static
server (see check 6).

## 9. Local git, tag and record — PASS

- `git branch` is `main`; history is a clean initial commit with no old
  objects; `git status --porcelain` is clean at the release commit;
  `git remote -v` is empty; `dist/` and `android/Gutter.apk` are ignored and
  untracked.
- Tag `v0.1.0` points at the local release commit. No remote, push or GitHub
  API call was performed.
- SHA-256 digests for the release files are in `SHA256SUMS` alongside the
  bundles; the public tree itself is the committed source of truth.

## Unverified here (never marked passed)

- **Windows runtime**: no Windows host or PowerShell was available;
  `gutter.ps1` and `gutter.cmd` were reviewed statically only.
- **Physical Android device**: the APK was verified by signature, badging,
  embedded-dist hash match and byte-identical copies, but not installed or
  upgraded on a physical phone or emulator.
- **GitHub Actions/CI and GitHub Pages**: workflow YAML was parsed and reviewed
  statically; no CI run, Pages deployment, remote creation, push or GitHub API
  call was performed.
- **Real phone PWA sync**: the optional manual Android phone step in
  `tests/acceptance/real-phone.md` was not run; automated journeys cover the
  desktop and 412×915 profiles against a loopback fake.
- **Subjective blind-swap taste judgement**: fresh frames and the design
  checklist are checked proxies; the final human eye remains the caller's
  judgement.
