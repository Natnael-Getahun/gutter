# Privacy and what Gutter stores

Gutter is local-first. **Gutter runs no server, has no account, and has no
paid sync plan.** There is no telemetry, no analytics, no advertising and no
recommendation feed. The app makes no third-party requests; the only network
requests are to the GitHub repository and Hugging Face dataset you configure
yourself when sync is enabled.

## Data kept on this device

In this browser's origin-private file system (OPFS) and IndexedDB, keyed to
this origin and profile:

- **Book files** — stored unchanged, named by the SHA-256 fingerprint of their
  bytes.
- **Library index and organisation** — catalogue rows, collections, tags,
  reading status, favourites and saved shelf state.
- **Book records and covers** — edited title/author/series/publisher/
  description kept with per-field provenance (the stored EPUB itself is never
  modified) and any custom cover image (JPEG, PNG or WebP up to 4 MB).
- **Reading data** — positions, bookmarks, highlights, margin notes, the
  Notebook index, reading history/sessions, daily goal and preferences.
- **Recently removed** — a device-local kept copy, its journal and its entries
  (excluded from backups, no automatic expiry).
- **Quarantine and earlier document copies** — older or unreadable saved
  documents are kept aside rather than deleted.
- **Sealed sync tokens** — only if you configure sync, encrypted on device
  with AES-GCM-256 under a key derived with PBKDF2-SHA256 (600,000 iterations).
  Tokens stay locked until unlocked for the visit unless you leave the optional
  "Keep sync unlocked on this device" control on (it is on by default in this
  build and stores the passphrase privately in this app's local storage so sync
  restores itself on reopen; turn it off to require the passphrase on each
  visit). Passphrases are never included in backups.

## Backups

**Back up…** writes a local JSON file on your request:

- Full backup (`gutter-library-export/2`): book files, positions, marks,
  notes, tags, organisation, edited book records, custom covers, reading
  history, preferences and saved UI state, with a section manifest of counts
  and checksums.
- Reading-data-only backup (`gutter-reading-export/1`): the same reader
  sections without book files.

**Backups are not encrypted** — they contain your books, notes and reading
data in plain JSON, so store them somewhere private. Backups **never contain
sync tokens, passphrases, device-local backup/undo journals or the device-local
Recently removed copy and journal**. Restore previews the file before writing
and offers a single-use undo on this device.

## What sync sends

Only when you configure sync and run it (or opt in to automatic sync):

- **To your GitHub repository:** the ledger documents — library records,
  positions, marks, notes, tags, organisation, edited book records, custom
  covers with checksummed bytes, reading history and goal, and view/reading
  preferences. Removals are sent as ordered tombstones so other devices move
  their copy to their own Recently removed.
- **To your Hugging Face dataset:** book files and custom cover bytes, by
  content hash.
- **Nowhere else.** No Gutter server, account or analytics receives anything.

Remote files are stored in your private GitHub/Hugging Face remotes and are
**not end-to-end encrypted by Gutter**. Use private remotes and fine-grained
tokens. Reader theme tone and Scrolled/Paginated mode stay local and are not
synced.

## What is not collected

No telemetry, usage statistics, crash reports, advertising identifiers,
location, contacts or device fingerprints are collected or sent. No external
CDN, font or script is loaded. The app works offline after the first load.

## Deleting local data

- **Remove from library…** moves a book and its related local documents to
  device-local **Recently removed** so it can be restored.
- **Delete permanently…** removes only that kept local copy after confirmation;
  backup files, your sync remotes and other devices' local copies are not
  changed.
- Clearing this browser profile/site data removes the local library and sealed
  tokens for that profile. Backups you exported remain wherever you saved them.
