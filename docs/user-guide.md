# Gutter user guide

This guide describes the controls that exist in the shipped app. There are no
hidden gestures, menu trees or cloud-account features.

## Build, serve and open

```sh
npm run build
npm run serve
```

Then open `http://127.0.0.1:4173/` in a current browser with OPFS support.
`npm run build` writes `dist/` and its service worker; `npm run serve` serves
that folder locally. These are the supported local commands for this build.

## First run and onboarding

On first use Gutter shows a calm three-step welcome: add a book, read and
adjust in the Aa panel, and find marks and notes in the Notebook. Choose
**Skip** or **Begin** to dismiss it; you can reopen it from **Help → Show
welcome again**. Escape also closes it. Returning readers go straight to their
shelf.

## The shell

A persistent header holds the wordmark, five destinations — **Library**,
**Notebook**, **Insights**, **Settings** and **Help** — the quiet **Quick
find** button and the sync line on the right. On a phone the destinations
become a fixed bottom navigation bar with five equal 44 px targets and the
active view is marked with `aria-current="page"`; Quick find is a full-width
control in the header. The
skip link at the top of each page names the current view. While a book is open
on the reading page, the shell chrome hides; **Back** returns to the Library
or Notebook you came from.

## Library: finding, filtering and sorting

- **Search** matches effective titles, authors, book tags and collection
  names. Use **Clear search** to empty it without touching the filters.
- **Filter chips** compose with search and sort: All, Favourites, Reading,
  Finished, Not started, each collection and each book tag. Active chips are
  pressed (`aria-pressed="true"`). When there are many collections or tags,
  **More filters** reveals the rest without pushing the row into overflow.
- **Sort** offers Recently added (default), Recently read, Title (ignoring a
  leading A, An or The), Author, Progress and Status. Your choice is saved with
  your organisation details and survives reload.
- **Grid / List** switches between the cover grid and a compact row view with a
  small cover, title, author, state and Details action. The choice is saved.
- A filtered shelf with no results names what is active and offers **Clear
  filters** and **Add a book** without clearing your search first.
- **Continue reading** appears above the shelf when at least one book has a
  stored place. It shows the cover or typographic plate, effective title,
  author and the chapter/percentage in plain words. Each item has one
  **Continue reading** action and one **Details** action.

## Cards, covers and states

Every card shows a 2:3 cover plate — the real cover when stored, or a designed
typographic plate with the title and author. If cover bytes are missing or the
image cannot be decoded, the typographic plate takes its place; a broken-image
icon never appears. Title and author are visible on every card, including
image covers; titles clamp cleanly with the full title available on the card's
accessible name and in Details. The quiet meta line carries progress, reading
status and Favourite; collections and book tags are listed only when present
and never overflow the card.

The shelf has designed states for initial opening ("Opening your library…",
with no blank flash or fake empty shelf), a truly empty shelf, a filtered
empty shelf, a library that could not be opened (with Reload), importing,
missing or unreadable covers, offline use (everything is local), long
titles/authors/tags and a 26-book shelf. Internal storage names and
fingerprints never appear as book metadata, progress, chapter captions or
status messages.

## Book details

Open **Details** on any book, from the shelf, Continue reading or a Notebook
book heading. The same shared sheet is used everywhere. The stored EPUB is
never modified. Its sections are:

- **Header** — the effective cover (your custom cover over the file cover over
  the typographic plate), effective title and author, a Series line when
  known, and **Change cover** / **Reset to file cover**. A missing custom
  cover file falls back honestly with a quiet notice.
- **Reading** — where you left off and an **Open book** action.
- **Organise** — reading status (Not started, Reading, Finished), Favourite,
  collections (check or uncheck any number; create a new collection and add
  this book in one step) and **Manage collections…** for renaming and deleting.
- **Book record** — the real bibliographic record read from the EPUB's OPF:
  Title, Author, Series (name and optional positive number), Publisher,
  Published (read-only, honest partial dates), Description (safe plain text,
  clamped with Read more / Show less), Subjects (buttons that close Details and
  search the Library for that subject), quiet Identifiers and Book facts
  (language, EPUB version, file size, added date). Each editable field shows
  **from file** or **edited**, has its own Reset action, and **Edit book
  record** opens a labelled form with field-level validation and a 4000
  character description limit. Save writes once atomically; Cancel discards;
  Reset to file metadata restores the record from the file without touching
  Tags, collections, reading status or your cover.
- **Cover picker** — accepts JPEG, PNG or WebP up to 4 MB, decodes and
  validates the image before saving, previews it at a 2:3 cover face, and
  rejects wrong-type, oversized or damaged files with a plain message while
  keeping the old cover. Reset to file cover removes the custom cover and
  cleans up unused cover bytes. A failed storage write rolls back honestly.
- **Tags** — add or remove this book's tags. Tags are your own labels and stay
  separate from Subjects from the file; they remain the existing book tag data
  that sync and the Notebook understand.
- **Book facts** — language, EPUB version, file size and the date the book was
  added, in plain words.
- **Refresh from file** re-reads the file's cover and book-record facts while
  keeping your edits and custom cover; a missing or mismatched file is
  reported honestly and keeps your local record. **Remove from library…**
  asks for confirmation and moves the book into **Recently removed**: its
  file, extracted and custom cover, edited details, tags, status/favourite/
  collections, marks, notes, reading history, reading-page bookmarks and
  reading preferences and place are kept on this device so you can restore it
  from Settings → Library & data → Recently removed. The confirmation says
  whether sync is on (the removal leaves synced shelves on the next sync and
  other devices move their copy to their own Recently removed) or off (other
  devices are not affected). Cancel or Escape cancels with nothing written.

Close the sheet with **Close**, Escape, or a click outside it; focus returns to
the Details button of the same book even after the shelf has re-rendered.
Book-record edits and custom covers are kept on this device, included in your
complete library export and carried by your own configured sync; custom cover
bytes are verified against their content hash before being accepted, and a
missing or mismatched cover is reported plainly without blocking other data.
Gutter never looks up metadata or covers online.

## Collections, status, favourites and honesty

Collections are named shelves you create. A book can be in as many as you
like; deleting a collection never deletes a book or a tag, and an empty
collection has a designed state. Names must be non-empty and unique
(case-insensitive); duplicates are rejected with a plain sentence. Rename and
delete from **Collections…** in the shelf toolbar or from a book's Organise
section.

Reading status is single-valued; Favourite is a separate yes/no; Tags stay
book tags; Collections are many-to-many. These are deliberately separate axes,
not one overloaded chip list.

Status, favourites, collections, title/author edits and view/sort preferences
are stored in one atomic organisation document on this device, keyed by the
book's content fingerprint. They are included in the complete library export
and carried by your own configured sync. When two devices change the same
field while apart, both values are kept and shown as a visible conflict that
you resolve explicitly in Settings → Sync & accounts; nothing is silently
overwritten.

## Multi-select bulk actions

Choose **Select** on the shelf to show a checkbox on each card (each checkbox
is labelled with the book's effective title). The bulk bar shows **N selected**
and lets you set reading status, mark Favourite or Unfavourite, add a tag, or
add the selected books to a collection in one atomic operation. **Clear
selection** empties the selection; **Done** leaves Select mode; **Escape** also
cancels Select mode, clears the selection and returns focus to the Select
control. There is intentionally no bulk remove in this batch;
per-book removal keeps its confirmation.

## Notebook: the back-of-book index

The Notebook gathers every mark and note on this device from the existing
library rows, per-book annotation documents, marginalia notes and sync read
seams. It is read-only: it never writes annotation documents and never creates
a second note or colour store.

- A plain result sentence gives counts, for example marks in books, or how
  many of the total match the active filters.
- **Search** matches quotes, notes, effective book title/author, chapter, tags,
  collections, reading status words, Favourite and colour label. Matching
  words are highlighted in the quote and note. Clear the search on its own or
  use **Clear filters** to reset everything.
- **Book** selects one book that has marks. **Status** and **Favourite**
  filters appear when marked books carry those organisation values, and
  **Collections** appears for collections that contain a marked book; like
  Book, Tag and Colour they compose with each other and with search and use
  `aria-pressed`. **Tags** are the existing book tags
  on books with marks; the filter row has no destructive tag-remove control —
  tag editing lives in book details. **Colours** appears only when at least one
  saved mark actually carries a colour or style field; it leads with **All**
  and shows a swatch plus the colour name in text and accessible name.
- Marks are grouped under their book's effective title and author, with a
  quiet organisation line naming the book's reading status, Favourite and
  collection membership from the shared organisation model. Each entry
  shows its chapter using the real human chapter title when one exists (or
  `Chapter N` when the file has no readable title — never an internal file
  name), a visible colour bar and text label when colour exists, the quote in
  bookish reading type, the note body if present, and an honest sentence when
  a mark could not be placed after the book changed.
- **Open at passage** sends the exact stored locator to the reading page. An
  ambiguous mark opens the chapter only, and says so.
- States include no marks yet (with a short explanation and a link to Help),
  loading, filtered-empty naming the active filters with **Clear filters**, an
  unreadable annotation document for one book (that book's marks are skipped
  and named while the rest of the index still opens), long quotes and notes
  that wrap cleanly, and offline use at both widths.

## Insights and reading history

**Insights** is the quiet reading-history destination between Notebook and
Settings. It shows:

- A plain line: **“History on this device begins <date>.”** — never invented
  days before that.
- **Overview** — today's time, current streak, longest streak, all-time time,
  reading days, finished books recorded from history, and marks/notes added
  only when saved marks carry readable created timestamps.
- **Reading time** — Week / Month / Year calendar periods (Week runs Sunday to
  Saturday; Month and Year use local calendar boundaries) with Previous / Next
  arrows that never go into the future, total time and daily average over
  elapsed days. Week and Year show a bar chart with a Show as table
  alternative; Month shows a keyboard-operable calendar grid with per-day
  minutes and a selected-day book detail that opens the book or its Details.
- **Reading goal** — an optional daily minutes goal you can set, edit or
  clear inline, with a quiet progress line for today and days met this week.
  There are no red failure states or streak-loss threats, and changing the
  goal never rewrites history or streaks.
- **Year in review** — pick a year with the arrows: time, days and months
  read, recorded finishes with dates, marks added when timestamps exist, early
  months marked “Before history”, and most-read books with their effective
  covers and titles. Removed books appear by their title snapshot, never by an
  internal file name or fingerprint.

Tracking counts only foreground, visible reading time on the reading page.
Each heartbeat adds at most 30 seconds, and after 5 minutes without pointer,
key, wheel, touch or scroll activity the session pauses. Time is flushed when
you leave the reading page, hide the tab, reload or close it; a stale session
is closed at its last heartbeat, never at the next start. Sessions have stable
identities, so reloading or importing the same export twice never duplicates
or inflates time. Importing older sessions extends the beginning of history
and says so. History and your daily goal are kept on this device, included in your
complete library export and carried by your own configured sync with conflicts
resolved explicitly by you. If the history file is unreadable, Insights
explains plainly and offers a confirmed **Start fresh history** that begins
today without touching your books or marks.

## Quick find and large libraries

- The visible **Quick find** button in the header (with its shortcut hint) and
  **Ctrl K** or **Cmd K** outside the reading page and while not typing in a
  field open the Quick find dialog. It is disabled inside the reading page so
  reader keys are never stolen.
- It searches **Books** (effective title, author, tags, collections, parsed
  series, publisher and subjects with a cover thumb and quiet progress/status),
  **Marks & notes** (quote and note snippets with book title and chapter;
  Enter opens at the passage), **Collections** (name and count; Enter applies
  the shelf collection filter and shows Library), **Go to** (Library, Notebook,
  Insights, Settings, Help) and **Actions** (Import a book, Back up or export,
  Verify library, Toggle grid or list, Change daily goal, Show welcome again,
  Open Help). All actions route through the real controls.
- Empty query shows recently used items and destinations. Matches are
  highlighted, capped per group (books up to 6) with **Show all N books**,
  which closes Quick find and sets the shelf search to your words. Arrow keys,
  Home/End, Enter and Escape work; the selected book's **Details** button is
  reachable with Tab. IME composition is respected. No results names your
  query and offers a shelf search or Clear.
- The shelf and Notebook render bounded pages of 48 cards, rows or mark
  entries with Previous / Next page controls shown only when everything does
  not fit; status counts and selection persist across pages, and covers load
  lazily for the visible page only. The 26-book shelf has no pagination
  chrome. Typing in the shelf search or Quick find uses one in-memory index
  built once per library change, not a full rebuild per keystroke.

## Reading page

The reading page is owned by the reader. Open a book from the shelf or the
Notebook; Back returns to where you came from.

### Keyboard shortcuts (verified in the shipped reader and shell)

| Keys | Where | Action |
| --- | --- | --- |
| `m` | Reading page | Open or close the Aa panel |
| `h` | Reading page with words selected | Highlight the selection with the current colour and style |
| `n` | Reading page with words selected | Highlight the selection and open the note editor |
| `ArrowRight` / `PageDown` | Reading page, Paginated mode | Next page |
| `ArrowLeft` / `PageUp` | Reading page, Paginated mode | Previous page |
| `Escape` | Open panel, sheet or dialog | Close it and return focus |
| `Tab` / `Shift+Tab` | Open dialogs and Aa panel | Move inside the open surface |
| `Ctrl K` / `Cmd K` | Outside reading page and not typing in a field | Open Quick find |
| `Arrow keys` / `Home` / `End` / `Enter` | Quick find open | Move and open the selected result |
| `?` | Library, Notebook, Insights or Settings | Open Help |

### Touch and pointer

- In **Paginated** mode, tap the left or right edge of the page, or swipe
  horizontally, to turn back or forward. A mouse click on the left or right
  page edge also turns the page.
- Select words in the text and choose **Highlight** above the selection to
  make a mark, or press `h`; press `n` to highlight and open the note editor
  at once. The mark appears in the Notebook.
- Tap or click a margin note to open the note card; on a phone tap its edge
  marker. The note card offers Edit note, Delete note and Remove highlight.
- Choose **Aa** (or press `m`) for the Aa panel: **Typeface tone** (Light,
  Sepia, Dark, Dim), **Text size** (Smaller text, Larger text), **Reading**
  (Scrolled/Paginated and Contents), **Notebook** (Marks) and **Editions**
  (Carry marks, Export notebook, Import notebook).

## Settings

### Sync & accounts

Sync is optional and uses your own remotes: a GitHub repository for the ledger
and a Hugging Face dataset for book files and custom covers. Choose a provider,
enter its repository, an optional API base, your access token and a passphrase,
then:

- **Save** seals the token encrypted with your passphrase on this device and
  unlocks it for this session. It asks for the new passphrase twice so a typo
  cannot seal a token under an unintended passphrase.
- **Unlock** restores a saved session with the passphrase.
- **Forget** removes the sealed record.

When the local Gutter server is running (the normal installed app), **Set up
with gh and hf CLIs** offers an optional CLI-assisted setup. It reads the
tokens from the `gh` and `hf` CLIs already signed in on this computer, opens an
authorization terminal when a CLI is not signed in yet, and asks for one
GitHub repository (`owner/repo`), one Hugging Face dataset (`owner/dataset`)
and a passphrase (entered twice to confirm it). The warning shown in the panel is important: CLI tokens can
be broad (a `gh` login may reach every repository the GitHub account can reach,
and an `hf` login every dataset that account can reach). Gutter itself only
calls the one GitHub repository and one Hugging Face dataset entered in the
form; it never lists, searches or touches other repositories or datasets. If
the entered remotes already hold Gutter data, connecting classifies the setup
as a recovery and restores that data onto this device (including books and
reading places); if they are empty, it creates the remotes privately when
missing and pushes this device's books and reading data as a new sync. For the
narrowest access, fine-grained tokens scoped to only those two remotes can
still be saved through the manual form.

What your configured sync carries: books and files; reading positions; marks
and notes; tags; status and favourites; collections; edited book records;
custom covers with content-hash verified bytes; reading history and daily
goal; and view/sort and reading preferences including recent items. A missing
or mismatched custom cover is refused honestly and reported plainly without
caching unverified bytes and without blocking other categories. Reader theme
tone and Scrolled/Paginated mode stay local to this browser and are not
synced. A second sync over an unchanged device emits no new operations. Book
removals travel as ordered removals on the next sync (queued while offline):
other devices move their local copy into their own Recently removed and never
re-upload or resurrect it, restoring emits a fresh ordered add and the latest
choice wins, and concurrent edits are preserved or surfaced as conflicts
rather than silently overwritten.

When two devices disagree on the same field, both candidate values are kept
and shown in a conflict panel reachable from Settings → Sync & accounts (with
a quiet count in the header and sync sheet). Each conflict names the book or
preference and the field in plain words, shows every candidate value, and is
resolved only by your explicit choice; resolving clears that conflict, applies
your choice locally and pushes it on the next sync without re-prompting after
reload.

The status sentence is honest about each state: no account set up, a saved
account still sealed on this device and locked until unlocked for this visit,
unlocked for this session, syncing, offline, an error, synced, restored or
nothing new. Errors are written in plain language, for example a wrong
passphrase says that the stored token was not unlocked and nothing was
changed; an offline connection says your library is safe and to try again when
the connection returns. Technical references appear only under **Sync
diagnostics**, never as the main message. The header's sync control opens a
designed sheet with the same state, a privacy sentence, **Sync now** when an
account is unlocked for the session (or an unlock/setup shortcut when it is
not), an optional **Automatic sync** checkbox (off by default: manual sync is
the default; when enabled, Gutter syncs quietly every couple of minutes while
it is open and the account is unlocked, and shortly after local changes or
when the app becomes visible or the network returns), a shortcut to this
Settings section, Escape/outside-click close and focus return, and a
bottom-docked layout on a phone.

### Library & data

- Summary counts show books, marks, notes, collections, reading statuses,
  favourites, edited book records, custom covers and tagged books.
- **Verify library** checks fixity across the library index, every stored book
  file, covers, owned saved documents, unlisted stored files and quarantined
  items. It reports either a plain success sentence or an itemised list of
  plain-language findings (for example a missing or tampered book file, a
  cover checksum mismatch, an unreadable owned document, an orphan stored
  file or quarantined items set aside) with counts, titles and kinds and no
  raw fingerprints as the main copy. It states plainly that nothing was
  deleted and never deletes, repairs, rewrites or quarantines anything.
- **Recover library…** is a separate control from Verify that asks for
  confirmation first. Escape or Cancel changes nothing; confirming keeps
  damaged saved documents safely in quarantine without deleting the originals
  and never deletes, overwrites or silently repairs stored book files,
  covers, unlisted files, previously quarantined bytes or backup bytes.
- **Recently removed** opens an in-flow panel of books moved off the shelf on
  this device, newest first, with readable title, author, local removal date
  and time, source label (**Removed here**, **Removed on another device** or
  **Removed by import undo**) and a short Keeps line (book file, details,
  cover, marks and notes, place, bookmarks). **Restore** verifies every kept
  file and its checksum before putting the complete book and its data back; a
  damaged kept copy or a book already on the shelf is refused in plain words
  without deleting or overwriting anything. **Delete permanently…** asks for
  confirmation in a dialog (the destructive button is not focused by default;
  Cancel or Escape writes nothing), removes only that book’s kept local copy
  and frees its space, and states plainly that backup files you made, the copy
  in your configured sync storage and other devices’ local copies are not
  changed. **Delete all permanently…** appears when more than one book is
  waiting. The footer states the copy is kept only on this device, is not
  included in backup files, and restoring checks the kept files first. There
  is no automatic expiry. When the panel is empty it explains that nothing is
  waiting and that removing a book keeps a recoverable copy here.
- **Back up…** offers a complete **Full backup**
  (`gutter-library-export/2`: every registered reader section including book
  files, reading positions, marks, notes, tags, organisation, edited book
  records, custom covers, reading history, preferences and saved UI state,
  with a section manifest of counts and checksums) or **Reading data only**
  (`gutter-reading-export/1`: the same reader-data sections losslessly with no
  book files and no EPUB bytes; applies only to matching books already on this
  device and names skipped missing books). It shows live counts and
  approximate size and writes `gutter-backup-YYYY-MM-DD.json` or
  `gutter-reading-YYYY-MM-DD.json`. The file is not encrypted and never
  contains sync tokens or passphrases; device-local backup and undo journals
  and the device-local Recently removed kept copy and journal are excluded,
  and the dialog says so. A success receipt reports what was written; a
  failure says nothing on your shelf was changed.
- **Restore from file…** verifies the file and opens a **Restore preview**
  before writing anything: book fingerprints are checked, custom covers
  validated, and per-category counts and expandable title lists show what is
  new or different with book titles only (never fingerprints). Damaged entries
  are named and skipped with plain reasons; all-invalid or non-Gutter files
  change nothing. Conflicts are presented as native radio choices in labelled
  fieldsets with safe defaults (keep this device's reading place; keep local
  and add new marks, notes and tags; merge organisation edits; merge reading
  sessions without duplicates) and non-default choices are honoured. Additive
  mark colour/style/custom fields and extra preference fields are preserved.
  **Apply import** is the single primary button and reports a receipt with a
  verification line and an **Undo this import** action. Repeating the same
  import with the default choices changes nothing and says **No changes
  needed**. A partial failure says what was applied, what was not and what
  remains safe, with Undo or Review again.
- Importing a backup that contains a book currently waiting in Recently
  removed reconciles and clears that kept entry instead of duplicating the
  book; the book and its data are present on the shelf once.
- **Undo last import** in Settings (and in the receipt) asks for confirmation,
  moves books that import added into Recently removed with their kept bytes and
  data (marked **Removed by import undo**, never hard-deleted), restores the
  previous reading rows, owned documents, reading preferences, saved UI state
  and custom covers, and is single use. The undo copy survives reload until a
  later import replaces it and expires after 30 days; it reports honestly if a
  stored book file was missing or changed since.
- Older `gutter-library-export/1` backups (legacy library exports) and
  reading-data-only `gutter-reading-export/1` files remain importable.
  Reading-data-only files apply only to matching books on this shelf and skip
  missing books in plain words.
- On open, Gutter runs one idempotent migration pass over every registered
  saved document: older documents migrate forward with their earlier bytes
  kept under backups, unreadable documents are left untouched with an exact
  copy set aside in quarantine and a plain notice naming the affected kind,
  and newer-version documents are refused byte-untouched with a plain notice
  that an update is needed. A failed migration leaves the app usable, changes
  nothing and writes no partial backups; rerunning boot is idempotent.
- **Diagnostics** is a collapsed secondary disclosure holding the raw local
  library index for troubleshooting. Everyday status and maintenance live in
  the sections above, never only in a collapsed footer.
- If the index was damaged and rebuilt from the stored files, a plain notice
  explains what happened and how many books were recovered. If an owned
  document was unreadable, the shelf still opens with plain defaults and the
  notice says so.

### Appearance & reading

Typography, theme tone, reading mode and Contents live in the reader's **Aa**
panel, so there is one place to adjust a book rather than duplicate controls in
Settings. This section explains how to open the panel and links to the Help
controls. Gutter follows your system's reduced-motion and higher-contrast
preferences.

### About & privacy

Gutter is local-first: books, positions, marks, notes and organisation details
live in this browser on this device. There is no store, recommendation feed,
telemetry or DRM removal. Optional sync sends data only to the GitHub
repository and Hugging Face dataset you configure with your own token. If a
change cannot be saved, Gutter says so and leaves the previous value in place.

## Error and troubleshooting notes

- **A book will not open** — its stored file may be missing or may no longer
  match its fingerprint. Run **Verify library** to check every stored file;
  nothing is deleted automatically.
- **Book import refused** — the file is not a readable DRM-free EPUB, or its
  book bytes failed their fingerprint check. Nothing on the shelf was changed.
- **Backup restore refused** — the file is not a Gutter backup, has no valid
  entries, or every book entry failed verification. The preview names damaged
  entries; nothing on your shelf was changed.
- **Migration or newer-version notice** — on open, older saved data is brought
  forward with earlier copies kept under backups, unreadable documents are set
  aside safely in quarantine without deleting the original, and newer-version
  documents are left untouched; update Gutter before editing that part.
- **Verify finds a problem** — Verify only reports fixity findings and never
  deletes or repairs anything. Use Recover library… only after reading its
  confirmation; it keeps damaged saved documents safely in quarantine and
  never overwrites stored books, covers, unlisted files or previous quarantine
  bytes.
- **Book details or cover could not be read/saved** — a malformed OPF field is
  omitted field by field without breaking the book; a failed cover save rolls
  back and keeps your previous cover; a missing custom cover falls back to the
  file cover or typographic plate with a notice.
- **Reading history unreadable** — Insights explains plainly and offers a
  confirmed Start fresh history from today; your books and marks are unchanged.
- **A change could not be saved** — Gutter rolls the change back and says so;
  your files are unchanged.
- **Organisation details unreadable** — the shelf uses safe defaults and tells
  you in Settings and on the shelf; your books and tags stay usable.
- **Sync error** — unlock the account for this visit if it is locked, check
  your connection if offline, or check the token/repository. A wrong
  passphrase changes nothing. The main message is always a plain sentence.
- **Sync conflict** — when two devices change the same field while apart,
  both candidate values stay visible in the conflict panel; resolve explicitly
  and the choice is applied locally and pushed on the next sync.

## Data locations and backup outline

Inside this browser profile, Gutter keeps immutable book and cover files,
positions/marks/tags in the library index, annotation documents, marginalia
notes, the owned organisation document (status, favourites, collections,
title/author/series/publisher/description edits and custom-cover references),
book-detail record cache, reading-history ledger, custom covers, UI
preferences and the backup undo copy in the browser's origin-private file
system. The app never needs a network connection unless you configure and run
sync. Backup and restore are the portable copy, and your own configured sync
carries books and files, positions, marks and notes, tags, status and
favourites, collections, edited book records, custom covers with verified
bytes, reading history and goal, and view/sort and reading preferences;
conflicts are resolved explicitly and a second unchanged sync emits no new
operations. Sync tokens and passphrases, device-local backup and undo journals
and the device-local Recently removed journal and kept files are excluded from
archives. Removing a book moves its local files and records into Recently
removed on this device rather than deleting them; with sync configured, the
removal travels as an ordered removal on the next sync so other devices move
their local copy into their own Recently removed and never re-upload it, and
Delete permanently removes only this device’s kept copy without changing
backup files or configured sync storage.

## Accessibility notes

- One main heading per view; landmarks for header, primary navigation, main,
  dialogs and lists/headings in the Notebook.
- The skip link names the view it skips to.
- All form controls have labels; filter chips are toggle buttons with
  `aria-pressed`; result counts and save/import/verify/sync messages are
  announced politely.
- Dialogs and sheets trap Tab while open, close on Escape, and return focus to
  the control that opened them (Details returns to the same book by identity).
- On phone widths, shell controls and dialog actions are at least 44 px tall
  and nothing overflows horizontally.
- Colours are never the only signal: the Notebook pairs every colour bar or
  swatch with a text/accessible name.
