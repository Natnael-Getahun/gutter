# Changelog

## 0.1.0 — 2026-12-18

First public release of Gutter, a quiet local-first EPUB shelf for Linux,
Windows, Android and the web.

### Highlights

- Read reflowable EPUB 2 and EPUB 3 books offline on this device, with four
  reading tones, text size, Scrolled and Paginated modes, a contents panel and
  full-text search.
- Highlight passages and add a note in the floating popup; drag margin notes
  with leader lines beside the page; browse every mark and note by book and
  chapter in the Notebook.
- Organise a library with covers, collections, tags, reading status,
  favourites, search, sort and multi-select bulk actions.
- Keep whole-library custody: full and reading-data backups, restore preview
  with conflict choices, single-use undo, Verify library fixity checks,
  confirmed Recover with quarantine, and device-local Recently removed.
- See quiet reading Insights from an owned session ledger, with a monthly
  calendar, year in review and optional daily goal.
- Optional bring-your-own sync using a private GitHub repository as the ledger
  and a private Hugging Face dataset for book files. Tokens are sealed on
  device and never included in backups; manual sync is the default and
  automatic sync is opt-in.

### Platforms and packaging

- Dependency-free ES modules with a generated service worker, served by a
  small local Node server; installable as a static PWA on any HTTPS host.
- Native Linux packages: Debian/Ubuntu `.deb`, Fedora/RHEL/openSUSE `.rpm`
  and Arch/Omarchy/Manjaro `.pkg.tar.zst`, plus the universal Linux tarball,
  Omarchy/desktop launcher, desktop entry and optional systemd user example;
  Windows PowerShell and CMD launchers; signed Android WebView APK
  (`dev.gutter.reader`, versionName 0.1.0, versionCode 10).
- Install page (GitHub Pages from `docs/`) with system detection and
  per-format download counts.
- CI, release and download-count workflows for building, testing, packaging and
  refreshing the public download snapshot and README badge.
- New Open Pages brand mark (rounded ink tile, paper pages, mustard margin bar),
  full icon set and an original annotated Gutenberg reading-page graphic for
  the landing page and README.

### Limits

- Reflowable EPUB 2/3 only. Fixed-layout books are refused with an honest
  message; there is no PDF, MOBI, AZW3, FB2 or CBZ support, no text-to-speech,
  AI features, dictionary, OCR or translation, and no canvas or graph view.
- Sync setup needs your own GitHub and Hugging Face accounts and tokens, and
  remote files are not end-to-end encrypted by Gutter.
- Desktop is a local Node server plus a Chrome/Chromium app window; Linux
  packages install a launcher, desktop entry and icons but require Node.js 20+
  and a Chromium browser, and there is no auto-updater. Android is a WebView
  APK; there is no iOS app.

See `LICENSE` (MIT).
