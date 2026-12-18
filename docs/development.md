# Development

Gutter is dependency-free: plain ES modules, CSS and one Node static server.
There is no `node_modules` to install and no bundler.

## Requirements

- **Node 20 or newer** for `npm run build` and `npm run serve` (standard
  library only).
- **Node 22 or newer and Chrome/Chromium** for `npm test` (the CDP driver uses
  the built-in `WebSocket`). `CHROME_PATH` overrides
  `/opt/google/chrome/chrome`.
- Optional for the Android build: JDK 17, Android build-tools 35 and platform
  35 `android.jar` (see [`install.md`](install.md)).

## Commands

```sh
npm run build                 # rebuild dist/ and generated dist/sw.js
npm run serve                 # serve dist/ at http://127.0.0.1:4173/
PORT=4391 npm run serve       # choose another loopback port
npm test                      # run the full clean-checkout acceptance suite
node tests/run-tests.mjs --help
```

## Code conventions

- ES modules only; no runtime npm dependencies and no network at test time.
- Keep the reading surface quiet: use the design tokens in `app/design/` and
  the reading tokens in `app/read/`; do not add a second theme system.
- Saved documents carry `schema_version`; migrate forward without deleting
  earlier bytes; keep newer-version documents untouched with a plain notice.
- User-facing words are plain, calm sentences; technical details go behind a
  Diagnostics disclosure or in docs.
- Add or change tests in `tests/lib/` when behaviour changes. The suite must
  not write inside the product or `tests/` tree during a run.

## Adding or changing a packaged file

`app/shell/build.mjs` copies `index.html`, `public/`, `app/` and `packages/`
to `dist/`. Anything new that the browser needs must live under those paths;
the Node-only scripts (`build.mjs`, `serve.mjs`, `cli-bridge.mjs`) are excluded
from `dist/`. Run `npm run build` and check `dist/sw.js` lists the new files.

## Packaging

- **Linux:** `scripts/build-linux-packages.mjs` writes the `.deb`, `.rpm` and
  Arch `.pkg.tar.zst` packages from the built tree; `scripts/verify-linux-packages.mjs`
  checks their metadata, extraction and packaged launcher.
  `packaging/linux/gutter`, `dev.gutter.reader.desktop` and
  `gutter.service.example` are the launcher, desktop entry and service example
  (see [`install.md`](install.md)).
- **Windows:** `packaging/windows/gutter.ps1` and `gutter.cmd` (static-reviewed
  only in this environment).
- **Android:** `android/build-apk.sh` builds and signs the WebView APK from
  `dist/` and `android/`. The script contains no author path or password;
  pass `GUTTER_ANDROID_KEYSTORE`, `GUTTER_ANDROID_KEYPASS`,
  `GUTTER_ANDROID_ALIAS`, `GUTTER_ANDROID_TOOLS`/`ANDROID_HOME` through the
  environment. Never commit a keystore or password.
- **Static PWA / release archives:** `scripts/package-release.sh` (or the
  release workflow) builds the Linux tar.gz, Windows zip, Android APK copy,
  static dist zip, release notes and `SHA256SUMS`. See
  [`install.md`](install.md).
- **Workflows:** `.github/workflows/ci.yml`, `release.yml` and `downloads.yml`
  run on Node 20 and the current LTS with minimal permissions and pinned
  actions. `downloads.yml` refreshes `docs/downloads.json` from GitHub Release
  asset download counts every six hours (if changes) for the landing page.
  The install page is served from `docs/` with GitHub Pages.

## House rules

- Do not commit `dist/`, `node_modules/`, `android/Gutter.apk` or editor/OS
  scratch files (see `.gitignore`).
- Do not include third-party reference screenshots, brand art or test books
  without a clear redistribution licence.
- Keep `LICENSE` (MIT), `CODE_OF_CONDUCT.md` (Contributor Covenant 2.1),
  `SECURITY.md` and `NOTICE.md` current.
- Version `0.1.0` is the single version identity across `package.json`,
  `package-lock.json`, `android/AndroidManifest.xml` (`versionName`),
  `index.html`, `CHANGELOG.md` and the release notes; Android `versionCode` is
  `10`.
