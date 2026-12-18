# Sync: your own GitHub repository and Hugging Face dataset

Sync is optional. **Gutter runs no server and has no account or paid sync
plan.** If you never configure sync, every feature works offline.

## What sync uses

Sync is optional and uses your own private GitHub repository as the ledger and
your own private Hugging Face dataset for book files. Nothing is sent anywhere
else, and there is no Gutter-hosted storage.

- **GitHub repository (private, recommended):** stores the ledger of books,
  reading positions, marks, notes, tags, organisation, edited book records,
  covers, reading history, preferences and saved view state. Gutter creates
  small JSON documents through the GitHub contents API on a branch you choose
  (default `main`).
- **Hugging Face dataset (private, recommended):** stores the book files and
  custom cover bytes, addressed by their SHA-256 content hash, through the
  dataset commit/preupload/resolve API.
- Both remotes should be private. Use fine-grained tokens scoped to just those
  two repositories; never use a broad personal token if a narrow one will do.

## Setup on this computer (local server)

`npm run serve` serves `dist/` and a small local `/api/cli` bridge. In the app,
open **Settings → Sync & accounts**. You can either:

1. **Use the CLI setup helper** (only when the local server is running on this
   computer): if `gh` and `hf` are signed in, Gutter can read those CLI logins,
   create/check the two private remotes for you, and seal the tokens on this
   device. The helper says plainly that CLI tokens are broad; fine-grained
   tokens entered manually are narrower.
2. **Use the manual token form** (works everywhere, including the static PWA
   and Android): paste a GitHub token with access to your ledger repository,
   paste a Hugging Face token with access to your dataset, choose a passphrase
   and save. Tokens are masked in the form and cleared after saving.

**The static PWA and Android app have no local CLI bridge** — they always use
the manual token form. The CLI helper exists only on the local Node server.

## How tokens are stored

Each token is encrypted on this device before it is stored:

- **AES-GCM-256** authenticated encryption with a random 96-bit IV and
  additional authenticated data naming the provider.
- Key derived from your passphrase with **PBKDF2-SHA256, 600,000 iterations**
  and a 16-byte random salt.
- The sealed record is kept in this browser profile's IndexedDB token store.
- **Tokens are sealed on device and are never included in backups** or in the
  library export files; passphrases are kept only if the optional keep-unlocked
  control is on (see below).
- Stored tokens stay locked across reloads until you enter the passphrase for
  that visit unless the optional "Keep sync unlocked on this device" control is
  on (on by default in this build; it stores the passphrase privately in this
  app's local storage so sync restores itself on reopen — turn it off if others
  use this device). A wrong passphrase changes nothing.

## Manual default, automatic opt-in

**Manual sync is the default; automatic sync is opt-in.** Use **Sync now** in
the sync line or Settings to run a sync. Automatic sync is an explicit toggle
and runs on its own schedule while the app is open; turn it off at any time.
Offline keeps your library safe locally; errors are plain sentences, with
technical details only in the Diagnostics disclosure.

## Privacy caveat — read this before syncing

**Remote files are stored in your private GitHub/Hugging Face remotes and are
not end-to-end encrypted by Gutter.** The ledger documents and book files are
sent to those services in a form those services can read; Gutter encrypts only
the tokens on this device, not your synced content. Use private remotes and
fine-grained tokens, and understand your providers' access and retention terms.
See [`privacy.md`](privacy.md) for exactly what is local and what sync sends.

## How sync resolves changes

- Removing a book is queued as an ordered removal on the next sync (even while
  offline) so other devices move their copy to their own **Recently removed**
  and never re-upload or resurrect it; restoring emits a fresh ordered add and
  the latest choice wins.
- Same-field disagreements become conflicts you resolve explicitly in
  Settings; nothing is silently overwritten.
- A second unchanged sync emits no new operations.
- Reader theme tone and Scrolled/Paginated mode stay local to each browser
  rather than syncing.
- The loopback test suite exercises this flow against a local fake of both
  services; no real remote or token is used by tests.
