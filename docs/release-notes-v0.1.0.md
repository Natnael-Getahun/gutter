# Gutter v0.1.0 release notes

Released: 2026-12-18

Gutter 0.1.0 is the first public release: a quiet, local-first EPUB reader with
margin notes, whole-library custody and optional bring-your-own sync.

## What is included

- **Reading:** reflowable EPUB 2 and EPUB 3 with Literata text, Light/Sepia/
  Dark/Dim tones, text size, Scrolled and Paginated modes, contents, search,
  bookmarks, progress and honest refusal of fixed-layout books.
- **Library:** cover-first shelf with typographic fallback covers, Continue
  reading, grid/list, search, filters, sort, collections, tags, bulk actions
  and book details with edited records kept locally (the EPUB is never changed).
- **Notes and Notebook:** floating selection popup with **Highlight** and
  **Highlight + note**, draggable margin notes with leader lines, note card,
  Marks list and the read-only Notebook index by book and chapter.
- **Insights:** reading history from an owned session ledger, streaks, periods,
  month calendar, daily goal and year in review.
- **Custody:** full and reading-data backups with section counts/checksums,
  restore preview and single-use undo, Verify library fixity checks, confirmed
  Recover with quarantine, and device-local Recently removed.
- **Sync:** optional own GitHub repository ledger + own Hugging Face dataset
  for book files; tokens sealed on device (AES-GCM-256, PBKDF2-SHA256 600,000
  iterations) and never in backups; manual default, automatic opt-in.
- **Packaging:** native Linux packages for Debian/Ubuntu (`.deb`),
  Fedora/RHEL/openSUSE (`.rpm`) and Arch/Omarchy/Manjaro (`.pkg.tar.zst`), plus
  the universal Linux tarball, Omarchy/desktop launcher, `.desktop` entry and
  systemd user example; Windows PowerShell/CMD launchers; signed Android APK
  (`dev.gutter.reader`, versionName `0.1.0`, versionCode `10`); static PWA zip;
  CI, release and download-count workflows; install page with system detection
  (served from `docs/` on GitHub Pages).
- **Brand:** new **Open Pages** mark — a rounded ink tile with two paper pages
  and one mustard margin bar — chosen from six explored directions; full icon
  set (SVG light/dark/mono/maskable/app, favicon, PNG sizes, Windows ICO,
  Android mipmaps), Literata wordmark, brand sheet, 1280×640 OG card, README
  hero and original 1440×900 / 412×915 screenshots of the shipped app.
- **Landing graphic:** one original designed plate for the landing page and
  README — a reading page from Project Gutenberg's *Alice's Adventures in
  Wonderland* (#11, public domain) filled with highlights, strikethroughs and
  anchored margin notes.

## Licence and assets

Gutter is released under the MIT Licence (`LICENSE`, Copyright (c) 2026 Gutter
contributors). Literata is used under the SIL Open Font License; interface
glyphs adapted from Lucide 0.562.0 are credited with the full ISC and Feather
MIT notices in `NOTICE.md`. The repository contains
no third-party reference images; test books are public-domain Gutenberg titles
or original synthetic fixtures, with the test-only axe-core MPL-2.0 notice.

## Known limits and honest unverified items

- Reflowable EPUB 2/3 only; no PDF, MOBI, AZW3, FB2, CBZ, fixed-layout support,
  text-to-speech, AI features, dictionary, OCR or translation. No canvas or
  graph notes feature exists or is claimed.
- Sync requires your own GitHub and Hugging Face accounts/tokens; remote files
  are not end-to-end encrypted by Gutter.
- Desktop is a local server plus a browser app window, not a native installer
  or auto-updater; Android is a WebView APK; there is no iOS app.
- **Verified locally here:** clean-copy build and public tests, Linux launcher
  on a test port, Debian/RPM/Arch package metadata/extraction/packaged-launcher
  checks, Android APK signature/version/embedded-dist match, static PWA load at
  1440×900 and 412×915, docs links, install page system detection and landing,
  visual asset sizes. GitHub Actions CI, Release and Pages are live.
- **Not run in this environment:** a Windows host or PowerShell (Windows
  scripts are static-reviewed only); installation or upgrade on a physical
  Android device. See `docs/verification.md` for the full check list and
  results.
