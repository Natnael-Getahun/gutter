# Architecture

Gutter is a small dependency-free web app made of plain ES modules, a
generated service worker and one tiny Node static server. There is no build
bundler, no framework and no runtime npm dependency.

## Module map

```text
index.html                 shell markup (Library, Reader, Notebook, Insights, Settings, Help)
public/                    manifest, icons, offline app shell
app/
  shell/                   build.mjs, serve.mjs, main.js (views and controls), help-content.js,
                           quickfind.js, insights.js, cli-bridge.mjs (local /api/cli bridge)
  design/                  tokens.css, base.css, components.css, icons.css, icons.js
  surface/                 reader.css, surface.css, polish.js, copy.js
  read/                    reader.js, render.js, anchors.js, hyphenate.js, theme-boot.js,
                           import-guard.js, reader.css, fonts/Literata + OFL.txt
  library/                 library.js helpers: backup, book-metadata, durable, organisation,
                           reading-history, trash, ui-state
  marginalia/              mount.js — the margin-note layer beside the reading page
  notebook/                notebook.js — read-only mark/note index
  sync/                    controller.js, settings.js, shelf-sync.js, auto.js, status.js
packages/
  epub/                    EPUB parsing (container, OPF, nav/NCX, entities, fixed-layout detection)
  store/                   OPFS content-addressed store, schema, trash store
  anchors/                 anchor model, text map, resolve/drift, storage, overlay, interchange
  marginalia/              geometry and save notice
  library/                 library/index helpers
  sync/                    github-ledger.js, hf-books.js, token-store.js, sha256.js, index.js
  sync/index.js            sync engine
android/                   WebView APK shell, manifest and mipmap icons
packaging/                 Linux launcher/.desktop/systemd and Windows launchers
docs/                      public documentation, brand sheet, screenshots and static landing
tests/                     clean-checkout acceptance suite, vendored test corpus, fixtures
```

## Library and OPFS store

Book bytes are written unchanged to the browser's origin-private file system
(OPFS), addressed by a SHA-256 content hash. The library index and organisation
documents are rebuildable JSON records; saved documents carry a
`schema_version` and are migrated forward on open with earlier copies kept
under backups, unreadable documents copied to quarantine, and newer-version
documents left untouched with a plain notice.

**Verify library** checks fixity across the index, book files, covers, owned
documents, unlisted stored files, Recently removed kept copies and quarantined
items, with checksums and without deleting or repairing. **Recover library** is
a separate confirmed action that finishes interrupted writes and keeps damaged
bytes in quarantine. **Recently removed** is device-local and excluded from
backups. Backups are versioned JSON (`gutter-library-export/2` full,
`gutter-reading-export/1` reading data only) with a section manifest of counts
and checksums.

## EPUB reading

`packages/epub/` reads the ZIP container, `container.xml`, the OPF manifest and
spine, EPUB 2 NCX or EPUB 3 nav, metadata and entities. Fixed-layout
(pre-paginated) books are detected from `rendition:layout` and spine/manifest
markers and refused with an honest explanation instead of being flattened.
Reflowable content is rendered into the reading surface with no remote loads
and no script execution from book files; images are decoded locally and
sanitised. Literata, bundled under the SIL Open Font License, is the reading
face; themes are CSS token palettes (Light, Sepia, Dark, Dim).

## Anchors, margin notes and the Notebook

Highlights and notes use one anchor model (`packages/anchors/`): a locator
stores spine index, chapter hash, character range and a quote, with text-map
resolution and drift handling when the visible text changes (for example after
a font-size change). Painted overlays are separate layers above the page; the
book DOM is never rewritten to carry note markup. `app/marginalia/mount.js`
hangs the draggable margin-note layer and leader lines beside the page.
`app/notebook/notebook.js` builds the read-only Notebook index from the same
annotation documents and never creates a second store.

## Sync engine

Sync is a two-remote, bring-your-own-storage design:

- `packages/sync/github-ledger.js` reads and writes small JSON ledger documents
  through the GitHub contents API (configured repository and branch).
- `packages/sync/hf-books.js` stores book and cover bytes in a configured
  Hugging Face dataset by content hash.
- `app/sync/controller.js` reconciles local and remote state: ordered add/remove
  operations, conflict detection, deterministic receipts, no-op second syncs,
  offline queueing and plain-language status.
- `packages/sync/token-store.js` seals each provider token with AES-GCM-256
  under a PBKDF2-SHA256 key (600,000 iterations, random salt) in IndexedDB;
  tokens never enter backups.
- `app/sync/auto.js` holds the optional automatic sync timer; manual sync is the
  default and automatic sync is opt-in.

The local Node server (`app/shell/serve.mjs`) serves `dist/` and, unless
`GUTTER_STATIC_ONLY=1`, a same-origin `/api/cli` bridge that checks the local
`gh`/`hf` logins for the setup helper. Static hosts and the Android WebView use
the manual token form only.

## Build and service worker

`app/shell/build.mjs` copies `index.html`, `public/`, `app/` (except the Node
build/server scripts) and `packages/` into `dist/`, then generates `dist/sw.js`
with a content version and the exact precache file list (with URL-encoded font
paths). The service worker serves navigation from the cached `index.html`,
caches static files and never intercepts `/api/` or cross-origin requests.

## Security posture

- No runtime dependencies, no external requests, no remote scripts or fonts.
- Book content is parsed locally; scripts and remote resources in EPUBs are
  not executed (the test corpus includes a synthetic untrusted book).
- The local server binds `127.0.0.1`, rejects cross-origin `/api/cli` calls,
  and limits request body size.
- Android uses a WebView with file/content access disabled except assets,
  no cleartext traffic (`usesCleartextTraffic="false"`), and an asset-only
  request interceptor.
