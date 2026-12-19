# Frequently asked questions

## What is Gutter?

A quiet, local-first EPUB reader for the web, Linux (Debian/Ubuntu,
Fedora/RHEL/openSUSE, Arch/Omarchy and other distributions), Windows and
Android. Your books, reading positions, marks, notes and history stay on your
device unless you choose to sync them with your own private GitHub repository
and Hugging Face dataset. It is MIT-licensed and dependency-free at runtime.

## Does Gutter have a server, account, ads or telemetry?

No. **Gutter runs no server and has no account or paid sync plan.** There is no
telemetry, advertising or recommendation feed. The local Node server only
serves the app files to your browser; sync talks only to the remotes you
configure.

## Which book formats work?

Reflowable **EPUB 2 and EPUB 3** only. Fixed-layout (pre-paginated) books are
refused with an honest notice. There is no PDF, MOBI, AZW3, FB2 or CBZ support.

## Can I take notes in the margin?

Yes. Select text and use the floating popup for **Highlight** or
**Highlight + note**. Notes can be dragged in the margin with leader lines,
opened as a card, and found again in the Notebook index by book and chapter.
There is no canvas note board and no graph view.

## How does sync work, and is it private?

Sync is optional and uses your own private GitHub repository as the ledger and
your own private Hugging Face dataset for book files. You enter fine-grained
tokens and a passphrase; tokens are sealed on this device with AES-GCM-256
under PBKDF2-SHA256 (600,000 iterations) and are never included in backups.
Manual sync is the default; automatic sync is opt-in. Remote files are stored
in your private remotes and are **not end-to-end encrypted by Gutter** — use
private remotes and fine-grained tokens.

## Can I use sync without the local server?

Yes. On the static PWA and the Android app there is no CLI bridge; use the
manual token form in Settings → Sync & accounts. The CLI setup helper exists
only on the local Node server.

## Where are my books and notes stored?

In this browser profile's origin-private file system (OPFS) and IndexedDB.
Back up with Settings → Library & data → Back up… Full backups contain book
files and reading data; reading-data-only backups omit book files. Backups are
unencrypted JSON and never contain sync tokens or passphrases.

## What happens when I remove a book?

**Remove from library…** moves the book and its local files into device-local
**Recently removed**, where you can restore it or delete it permanently.
Deleting permanently removes only that kept local copy; backups, sync remotes
and other devices' copies are not changed.

## Is there a native desktop installer or auto-update?

No. Desktop is a local Node server plus a browser app window with a
`.desktop` entry and launcher scripts; there is no native signed installer or
auto-update. Android is a WebView APK; there is no iOS app.

## What if a book will not open?

Gutter refuses broken or fixed-layout books with a plain message rather than
guessing. Check that the file is a valid DRM-free reflowable EPUB 2/3. EPUBs
that cannot be parsed are reported honestly; book files are never modified.

## How do I verify my library?

Settings → Library & data → **Verify library** checks fixity across the index,
book files, covers, owned documents, unlisted stored files, Recently removed
kept copies and quarantined items. It reports with checksums and never deletes
or repairs anything. **Recover library** is a separate confirmed action.

## How do I run the tests?

```sh
npm run build    # Node 20+, standard library only
npm test         # Node 22+ and Chrome (see docs/testing.md)
```

## Where do I report a bug or security problem?

See [`../CONTRIBUTING.md`](../CONTRIBUTING.md) for bugs and
[`../SECURITY.md`](../SECURITY.md) for private security reports.
