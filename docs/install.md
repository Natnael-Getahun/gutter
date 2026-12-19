# Install and launch Gutter

Gutter 0.1.0 ships from one dependency-free tree to Linux (Debian/Ubuntu,
Fedora/RHEL/openSUSE, Arch/Omarchy and other distributions), Windows, Android
and any static HTTPS host. The install page (served from `docs/` as the
repository homepage on GitHub Pages) detects your platform and links the right
GitHub Release asset and command. All release files are also listed on the
project's v0.1.0 GitHub Release. All commands below assume you are in the
repository root unless a step says otherwise.

## Prerequisites

- **Node 20 or newer** for `npm run build`, `npm run serve` and the desktop
  launchers (`node --version`).
- **Node 22 or newer and Chrome/Chromium** only if you want to run `npm test`
  (the test runner uses the built-in WebSocket CDP driver). See
  [`testing.md`](testing.md).
- No `npm install` is needed: the app has no runtime npm dependencies.
- **Linux desktop:** Chrome or Chromium for the app-mode window.
- **Windows:** Node 20+ and Microsoft Edge or Google Chrome.
- **Android build only:** JDK 17, Android build-tools 35 (`aapt2`, `d8`,
  `zipalign`, `apksigner`), Android platform 35 `android.jar`, plus a signing
  keystore kept outside git.

## Build the web app

```sh
npm run build
npm run serve
```

`npm run build` copies the shipped files into `dist/` and generates
`dist/sw.js` with only the files that exist. `npm run serve` serves `dist/` at
`http://127.0.0.1:4173/`. Open that address in a current desktop or phone
browser with OPFS support. `PORT=4391 npm run serve` chooses another loopback
port; keep your own test port away from any service already listening on loopback.

## Linux (Debian/Ubuntu, Fedora/RHEL/openSUSE, Arch/Omarchy, other)

### Native packages (recommended)

Release assets include three native Linux packages built from the same `dist/`
and launcher, plus the universal tarball. They install to `/usr/lib/gutter/`
with `/usr/bin/gutter` as a symlink, a desktop entry under
`/usr/share/applications/`, hicolor icons and docs/licenses. Every package
depends on Node.js 20+ and needs Chrome or Chromium for the app-mode window.

| Distribution | File | Install command |
| --- | --- | --- |
| Debian, Ubuntu, Mint, Pop!_OS | `gutter_0.1.0_all.deb` | `sudo apt install ./gutter_0.1.0_all.deb` |
| Fedora, RHEL, Rocky, Alma | `gutter-0.1.0-1.noarch.rpm` | `sudo dnf install ./gutter-0.1.0-1.noarch.rpm` |
| openSUSE | `gutter-0.1.0-1.noarch.rpm` | `sudo zypper install ./gutter-0.1.0-1.noarch.rpm` |
| Arch, Omarchy, Manjaro, EndeavourOS | `gutter-0.1.0-1-any.pkg.tar.zst` | `sudo pacman -U ./gutter-0.1.0-1-any.pkg.tar.zst` |
| Any other Linux (Alpine, Void, Gentoo, NixOS, …) | `gutter-0.1.0-linux.tar.gz` | extract and run `./gutter-0.1.0-linux/gutter` |

The Debian package declares `Depends: nodejs (>= 20)` and the RPM/Arch packages
declare the same requirement. Ubuntu 22.04 and 24.04 currently ship older Node
versions in their default archives; install Node.js 20+ first (for example from
NodeSource or with nvm) if `node --version` is below 20. The packages do not
bundle Node or Chromium and are not self-contained native binaries. Each package
embeds the identical built `dist/`; the packaged launcher is verified on a
loopback test port for all three formats.

The repository also includes a relocatable launcher and desktop files in
`packaging/linux/`:

- `packaging/linux/gutter` — executable bash launcher. It checks Node 20+,
  starts `app/shell/serve.mjs` for `dist/` on `127.0.0.1` (default port 4173,
  override with `GUTTER_PORT`), waits for HTTP 200, and opens installed
  Chrome/Chromium in app mode with a dedicated profile under
  `${XDG_DATA_HOME:-$HOME/.local/share}/gutter-desktop/profile`. Set
  `CHROME_PATH` to choose a browser, `GUTTER_PROFILE` to change the profile,
  `GUTTER_NO_BROWSER=1` (or `--server-only`) to run just the server, and
  `GUTTER_DATA_DIR` if you keep the installed `app/shell/serve.mjs` elsewhere.
  It does not touch an existing `~/.local/share/gutter` data directory or an
  existing service already listening on loopback.
- `packaging/linux/dev.gutter.reader.desktop` — desktop entry using the generic
  `Exec=gutter` and `Icon=gutter` names. It declares `Type=Application`, a
  `Comment` and `GenericName`, `Categories=Office;Viewer;`, `Terminal=false`,
  `StartupNotify=true`, `StartupWMClass=Gutter` and keywords.
- `packaging/linux/gutter.service.example` — optional systemd user unit example
  using `%h` placeholders. It only starts the loopback server; open the URL in
  your browser, or edit it to launch your browser too.

A manual per-user Linux install (any distribution, no admin):

```sh
# from the extracted release archive or repository root
install -Dm755 packaging/linux/gutter "$HOME/.local/bin/gutter"
install -Dm644 packaging/linux/dev.gutter.reader.desktop \
  "$HOME/.local/share/applications/dev.gutter.reader.desktop"
install -Dm644 public/icons/icon-512.png \
  "$HOME/.local/share/icons/hicolor/512x512/apps/gutter.png"
install -Dm644 public/icons/icon-192.png \
  "$HOME/.local/share/icons/hicolor/192x192/apps/gutter.png"
# refresh the desktop database if your desktop provides update-desktop-database
update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
```

Then launch **Gutter** from your application launcher, or run `gutter` in a
terminal. If you keep the app somewhere other than the extracted archive/root,
point `GUTTER_DATA_DIR` at the directory that contains `app/shell/serve.mjs`
and `dist/`. To install the optional user unit:

```sh
mkdir -p "$HOME/.config/systemd/user"
cp packaging/linux/gutter.service.example \
  "$HOME/.config/systemd/user/gutter.service"
# edit the paths inside the example for your install location
systemctl --user daemon-reload
systemctl --user enable --now gutter.service
```

To uninstall, remove `~/.local/bin/gutter`, the `.desktop` file, the icons and
the optional unit; remove `~/.local/share/gutter-desktop` only if you also want
to delete that browser profile's local library and notes. Your browser profile
is the library store — removing it removes your local Gutter data for that
profile.

## Windows

`packaging/windows/gutter.ps1` and `packaging/windows/gutter.cmd` check
Node 20+, start the packaged or repository `app\shell\serve.mjs` on
`127.0.0.1` (default port 4173, override `GUTTER_PORT`), wait for readiness and
open installed Edge or Chrome with `--app=http://127.0.0.1:<port>/` and a
dedicated profile under `%LOCALAPPDATA%\Gutter\profile`. The profile path is
quoted inside the browser `--user-data-dir` argument so paths with spaces work;
missing Node or browser gives a clear error, and no administrator rights or
installer are needed.

```powershell
# from the extracted Windows zip (PowerShell)
.\packaging\windows\gutter.ps1
# or from CMD
packaging\windows\gutter.cmd
```

Set `CHROME_PATH` to force a browser or `GUTTER_NO_BROWSER=1` to only start
the server. These scripts were reviewed statically on Linux; no Windows host
or PowerShell runtime was available to run them here, so they are documented
as static-reviewed only until someone tries them on Windows.

## Android APK

The signed release APK is `gutter-0.1.0-android.apk` in the release bundle
(also copied to `Gutter.apk` in the download location). It uses package
`dev.gutter.reader`, versionName `0.1.0`, versionCode `10`, and upgrades an
installed 1.0.8 (versionCode 9) app only when signed by the same release key.
The APK embeds the same `dist/` files as the release.

### Build it yourself

`android/build-apk.sh` is portable and contains no author paths or passwords.
It looks for the toolchain in `ANDROID_HOME`, `ANDROID_SDK_ROOT` or
`GUTTER_ANDROID_TOOLS` (and accepts `GUTTER_ANDROID_JDK` for the JDK 17
directory). It expects:

- JDK 17 (`jdk-17*`; `javac`, `keytool`)
- Android build-tools 35 (`aapt2`, `d8`, `zipalign`, `apksigner`)
- Android platform 35 (`android.jar`)

Create and keep a signing key **outside** the repository, for example:

```sh
keytool -genkeypair -v -keystore "$HOME/keys/gutter-release.p12" \
  -storetype PKCS12 -alias gutter -keyalg RSA -keysize 2048 -validity 10000 \
  -dname "CN=Gutter, OU=Reader, O=Gutter, L=Local, S=Local, C=US"
chmod 600 "$HOME/keys/gutter-release.p12"
```

Then build (pass the password through your shell only; never commit it):

```sh
npm run build
GUTTER_ANDROID_TOOLS=/path/to/android-sdk-or-toolchain \
GUTTER_ANDROID_KEYSTORE="$HOME/keys/gutter-release.p12" \
GUTTER_ANDROID_KEYPASS='<your-keystore-password>' \
GUTTER_ANDROID_ALIAS=gutter \
./android/build-apk.sh
```

The script writes `android/Gutter.apk` (gitignored). `GUTTER_ANDROID_KEYSTORE`,
`GUTTER_ANDROID_KEYPASS`, `GUTTER_ANDROID_ALIAS`, `GUTTER_ANDROID_TOOLS` and
`GUTTER_ANDROID_JDK` override the defaults. Installing on a phone: copy the APK
and open it with Android's installer (allow install from this source); keep
your key backed up, because Android only accepts an update signed by the same
certificate. The APK was verified here by signature, badging and embedded-dist
comparison; it was not installed on a physical device in this environment.

## Static PWA (any HTTPS host)

The release includes `gutter-0.1.0-static.zip`, which contains the built
`dist/` folder. Extract it to any static HTTPS host (GitHub Pages, a web
server, or a local static server such as `python3 -m http.server` for testing).
It needs no Node server, no `/api` route and no CLI bridge. The service worker
caches the app for offline use; on first load open it in a browser with OPFS
support, install it from the browser menu if you want an app icon, and use the
manual token form in Settings → Sync & accounts for sync.

For a local test of the static build without the CLI bridge:

```sh
PORT=4391 GUTTER_STATIC_ONLY=1 node app/shell/serve.mjs
# or unpack the static zip and serve that directory with any static file server
```

## Honest platform limits

Verified locally here: the clean build, the desktop/local server launcher on a
test port, the Debian/RPM/Arch packages' metadata, extraction and packaged
launcher on loopback, the Android APK's signature/version/embedded `dist/`, and
the static PWA at 1440×900 and 412×915. GitHub Actions CI, Release and Pages
are live; the Release workflow rebuilds the signed APK and all packages from
the tagged commit. Not run here: a Windows host or `pwsh` (the Windows scripts
are static-reviewed only) and installation or upgrade on a physical Android
device.
