<img src="docs/brand/mark.svg" width="64" height="64" alt="Gutter Open Pages logo" />

# Gutter

Gutter is a quiet, local-first EPUB reader for people who want their own books,
reading positions, notes and history to stay on their device. It is a free,
MIT-licensed reader for Linux (Debian/Ubuntu, Fedora/RHEL/openSUSE,
Arch/Omarchy and other distributions), Windows, Android and any modern browser,
with an original reading-first design and optional sync through your own private
GitHub repository and Hugging Face dataset.

[![License: MIT](https://img.shields.io/badge/License-MIT-c9a227.svg)](LICENSE)
![Version 0.1.0](https://img.shields.io/badge/version-0.1.0-2f2a24.svg)
![CI workflow](https://img.shields.io/badge/CI-workflow%20ready-2f2a24.svg)
![Release workflow](https://img.shields.io/badge/release-v0.1.0-2f2a24.svg)
[![Downloads](docs/downloads-badge.svg)](../../releases/tag/v0.1.0)

![Designed annotated Gutenberg reading page](docs/graphics/annotated-epub-page.webp)

*Alice's Adventures in Wonderland* (Project Gutenberg #11, public domain)
dressed with Gutter's highlights, strikethroughs and anchored margin notes — a
designed plate, not an app screenshot. See [`docs/graphics/`](docs/graphics/).

## What it is

Gutter is a small, dependency-free ES-module web app. A tiny Node server serves
the built files locally, and your browser stores books in its origin-private
file system (OPFS). On Android the same built files ship inside a WebView APK;
on any HTTPS host the static build installs as a PWA. There is no Gutter
server, account or telemetry.

The reading experience is calm: Literata book text, four tones, text size,
Scrolled or Paginated mode, contents and search. Marks and notes stay anchored
to the words they belong to across text-size and theme changes.

## Downloads and quick start

The install page (the repository homepage, served from `docs/` on GitHub Pages)
detects your system and points to the right file and command. Every package is a
GitHub Release asset on the [v0.1.0 release](../../releases/tag/v0.1.0), and the
install page shows download counts for each format from GitHub's public release
metadata. Details, including Android signing and the desktop entry, are in
[`docs/install.md`](docs/install.md).

| Platform | How to start |
| --- | --- |
| **Linux — Debian / Ubuntu** | Download `gutter_0.1.0_all.deb` and run `sudo apt install ./gutter_0.1.0_all.deb`. Installs the `gutter` launcher, desktop entry and icons. Needs Node.js 20+ and Chrome/Chromium. |
| **Linux — Fedora / RHEL / openSUSE** | Download `gutter-0.1.0-1.noarch.rpm` and run `sudo dnf install ./gutter-0.1.0-1.noarch.rpm` (or `sudo zypper install ./gutter-0.1.0-1.noarch.rpm`). Needs Node.js 20+ and Chrome/Chromium. |
| **Linux — Arch / Omarchy / Manjaro** | Download `gutter-0.1.0-1-any.pkg.tar.zst` and run `sudo pacman -U ./gutter-0.1.0-1-any.pkg.tar.zst`. Needs Node.js 20+ and Chrome/Chromium. |
| **Linux — any other** | Extract `gutter-0.1.0-linux.tar.gz` and run its executable `gutter` launcher (or run `node app/shell/serve.mjs` after `npm run build`). A `.desktop` entry and optional systemd user example are in `packaging/linux/`. |
| **Windows** | Extract the Windows zip and run `gutter.ps1` or `gutter.cmd`; it checks Node 20+, starts the local server on `127.0.0.1` and opens Edge or Chrome in app mode. The scripts were reviewed statically on Linux, not run on a Windows host. |
| **Android** | Install `gutter-0.1.0-android.apk` (package `dev.gutter.reader`, versionName `0.1.0`, versionCode 10). The APK is signed by the release key and embeds the same built `dist/`. |
| **Static PWA** | Serve the static `dist/` zip on any HTTPS host; install it from the browser. It needs no `/api` bridge and uses the manual sync token form. |
| **From source** | `npm run build` (Node 20+, stdlib only), then `npm run serve` and open `http://127.0.0.1:4173/`. Tests need Node 22+ and Chrome; run `npm test`. |

## Features

| Area | What Gutter does |
| --- | --- |
| **Library** | Cover-first shelf with visible titles and authors, typographic fallback covers, Continue reading, grid/list views, search, filters, sort, collections, tags and bulk actions. Large shelves page quietly with lazy covers. |
| **Reading** | Reflowable EPUB 2 and EPUB 3 with Literata text, Light/Sepia/Dark/Dim tones, text size, Scrolled or Paginated mode, contents, in-book search, bookmarks, progress and honest refusal of fixed-layout books. |
| **Highlights & notes** | Select a passage to open the floating popup with **Highlight** and **Highlight + note**; highlights stay anchored to the words. Drag margin notes with leader lines beside the page, open a note card, and manage marks from the Marks list. |
| **Notebook** | A read-only back-of-book index of every mark and note across the library, grouped by book with real chapter titles, composable filters, search with highlighted hits, honest handling of unplaced marks and an Open at passage action. |
| **Insights** | Quiet reading history from one owned session ledger: today, streaks, totals, periods with a calendar, optional daily goal and year in review. No invented history. |
| **Sync** | Optional own-remote sync: private GitHub repo ledger + private Hugging Face dataset. Manual default, automatic opt-in. |
| **Backup / Verify / Recover** | Full and reading-data backups with checksums, restore preview with conflict choices and undo, fixity Verify, confirmed Recover with quarantine and Recently removed. |
| **Accessibility** | Landmarks, one main heading per view, skip link, visible focus, labelled fields, live regions, 44 px phone targets, focus trapping and return, reduced motion/contrast and AA contrast. |
| **Platforms** | Native Linux packages (`.deb`, `.rpm`, Arch `.pkg.tar.zst`, universal tarball) with launcher, desktop entry and systemd example; Windows PowerShell/CMD launchers; signed Android APK; static PWA; one dependency-free MIT codebase. |

## Screenshots

![Gutter library with Continue reading, book covers, search and sync status](docs/screenshots/library-sync-2000x1125.png)

The library shelf with Continue reading, real covers, search, filters and sync
status — a capture of the shipped app at desktop width. More screenshots at
desktop and phone widths are in [`docs/screenshots/`](docs/screenshots/).

## Why Gutter

Gutter is for the reader who wants a small, legible tool that respects the
book and the person reading it. It puts reading first, keeps notes anchored in
the margin, looks after the whole library, and lets you keep your own copy of
the data. The whole app is plain ES modules with no runtime npm dependencies.
Original captures of the shipped app at desktop and phone widths are in
[`docs/screenshots/`](docs/screenshots/).

## How sync works — and its privacy caveat

**Gutter runs no server and has no account or paid sync plan.** Sync is optional
and uses your own private GitHub repository as the ledger and your own private
Hugging Face dataset for book files. You paste fine-grained tokens in Settings,
choose a passphrase, and Gutter seals both tokens on this device with
AES-GCM-256 under PBKDF2-SHA256 (600,000 iterations). **Tokens are sealed on
device and are never included in backups.** Manual sync is the default;
automatic sync is opt-in.

**Remote files are stored in your private GitHub/Hugging Face remotes and are
not end-to-end encrypted by Gutter** — anyone who can read those remotes can
read the synced files, so use private remotes and fine-grained tokens scoped to
just those two repositories. The local `npm run serve` server offers a CLI
setup helper that reads the `gh` and `hf` command-line logins on this computer;
the static PWA and Android app have no local CLI bridge and use the manual token
form instead. Gutter never sends data anywhere else. See
[`docs/sync.md`](docs/sync.md) and [`docs/privacy.md`](docs/privacy.md).

## What Gutter is not

- **Only reflowable EPUB 2 and EPUB 3.** Fixed-layout (pre-paginated) books are
  refused with an honest message. There is no PDF, MOBI, AZW3, FB2 or CBZ
  support, and no text-to-speech, AI features, dictionary, OCR or translation.
- **No canvas or graph feature.** Notes are anchored highlights and margin
  notes with a Notebook index — there is no canvas note board and no graph view.
- **Not a hosted service.** No Gutter account, no hosted cloud, no paid sync
  plan, no ads and no telemetry; sync needs your own GitHub and Hugging Face
  accounts and tokens.
- **Not end-to-end encrypted sync.** Tokens are sealed on device, but remote
  files are not end-to-end encrypted by Gutter.
- **Not a self-contained native binary or auto-updater.** Desktop is a local
  Node server plus a browser app window; Linux packages install a launcher,
  desktop entry and icons but need Node.js 20+ and Chrome/Chromium. Android is
  a WebView APK; there is no iOS app. Sync tokens are never included in
  backups, and backups are unencrypted JSON files.
- **A young v0.1.0 project** maintained by one person. Please report bugs and
  read the honest platform limits in [`docs/install.md`](docs/install.md).

## Documentation

- [`docs/install.md`](docs/install.md) — platforms, launchers, Android signing and build from source.
- [`docs/sync.md`](docs/sync.md) — own GitHub + Hugging Face remotes, tokens and setup.
- [`docs/privacy.md`](docs/privacy.md) — local data, backups and what sync sends.
- [`docs/architecture.md`](docs/architecture.md) — modules, OPFS store, anchors, Notebook and sync.
- [`docs/development.md`](docs/development.md) and [`docs/testing.md`](docs/testing.md) — build, conventions and tests.
- [`docs/faq.md`](docs/faq.md) · [`docs/brand.md`](docs/brand.md) · [`docs/user-guide.md`](docs/user-guide.md)
- [`docs/release-notes-v0.1.0.md`](docs/release-notes-v0.1.0.md) · [`CHANGELOG.md`](CHANGELOG.md) · [`docs/repo-metadata.md`](docs/repo-metadata.md)
- [`docs/index.html`](docs/index.html) — install and landing page (served as the repository homepage on GitHub Pages) with system detection and download counts from GitHub release metadata.
- [`docs/verification.md`](docs/verification.md) — independent verification record and honest limits.

## Contributing

Contributions are welcome. Start with [`CONTRIBUTING.md`](CONTRIBUTING.md), the
[`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) and [`SECURITY.md`](SECURITY.md).
Run `npm run build` and `npm test` before opening a pull request, and keep
Gutter dependency-free at runtime.

## Licence

Gutter is released under the [MIT Licence](LICENSE). Copyright (c) 2026 Gutter
contributors. Literata is used under the SIL Open Font License; interface glyphs
adapted from Lucide 0.562.0 are credited with the full ISC and Feather MIT
notices in [`NOTICE.md`](NOTICE.md).
