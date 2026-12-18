// One truthful controls manifest for the in-app Help view and the docs.
//
// Every entry below was checked against the shipped tree while climbing this
// batch: reader keys/gestures in app/read/reader.js, selection Highlight in
// packages/anchors/controller.js, note cards/markers in app/marginalia/mount.js,
// and the shell/settings/notebook controls in app/shell/, app/library/,
// app/notebook/ and app/sync/.  Do not add a control here until the shipped
// code implements it.

export const shortcuts = [
  {
    keys: 'm',
    where: 'Reading page',
    action: 'Open or close the Aa panel (appearance, text size, reading mode, Marks and notebook tools).',
  },
  {
    keys: 'h',
    where: 'Reading page with words selected',
    action: 'Highlight the selection with the current highlight colour and style.',
  },
  {
    keys: 'n',
    where: 'Reading page with words selected',
    action: 'Highlight the selection and open the note editor for it.',
  },
  {
    keys: 'ArrowRight / PageDown',
    where: 'Reading page, Paginated mode',
    action: 'Turn to the next page.',
  },
  {
    keys: 'ArrowLeft / PageUp',
    where: 'Reading page, Paginated mode',
    action: 'Turn back one page.',
  },
  {
    keys: 'Escape',
    where: 'Any open panel, sheet or dialog; shelf Select mode',
    action: 'Close the Aa panel, note editor, book details, cover picker, collections, Quick find, backup, restore or recovery, sync sheet or conflicts panel, welcome, cancel shelf Select mode, and return focus where it belongs.',
  },
  {
    keys: 'Tab / Shift+Tab',
    where: 'Open dialogs and the Aa panel',
    action: 'Move inside the open surface; focus stays trapped there until you close it.',
  },
  {
    keys: 'Ctrl K or Cmd K',
    where: 'Outside the reading page and not while typing in a field',
    action: 'Open Quick find to jump to a book, mark, collection, destination or real action. On a phone or anywhere, the visible Quick find button does the same.',
  },
  {
    keys: 'Arrow keys / Home / End / Enter',
    where: 'Quick find open',
    action: 'Move through the results and open the selected book, mark, collection, destination or action. Tab reaches the Details button for a selected book.',
  },
  {
    keys: '?',
    where: 'Library, Notebook, Insights or Settings',
    action: 'Open Help.',
  },
];

export const gestures = [
  {
    name: 'Turn the page',
    where: 'Reading page, Paginated mode',
    action: 'Tap the left or right edge of the page, or swipe horizontally, to turn back or forward.',
  },
  {
    name: 'Select and highlight',
    where: 'Reading page',
    action: 'Select words in the text, then choose Highlight above the selection. Choose Highlight + note to highlight and open the note editor at once. The mark appears in the Notebook.',
  },
  {
    name: 'Open a note',
    where: 'Reading page',
    action: 'Tap or click a margin note; on a phone, tap its edge marker to open the note card. The card offers Edit note, Delete note and Remove highlight.',
  },
  {
    name: 'Open appearance controls',
    where: 'Reading page',
    action: 'Tap the Aa control for theme tone, text size, reading mode, Contents, Marks and notebook tools.',
  },
];

export const sections = [
  {
    id: 'getting-started',
    title: 'Getting started',
    icon: 'book-open',
    summary: 'Add a DRM-free EPUB, open it, then use Aa for reading controls.',
    paragraphs: [
      'Gutter keeps your books on this device. Choose Add a book on the Library to import a DRM-free EPUB; it is stored unchanged, named by a fingerprint of its contents, and never sent anywhere unless you set up your own sync account.',
      'Select a cover or title to open the book. In the reading page, open the Aa control for theme tone, text size, reading mode and Contents. Use Back to return to the Library or Notebook you came from.',
      'Your Library is the shelf of every book; the Notebook is the index of marks and notes across all of them; Insights remembers reading time on this device. Settings holds sync, backup and library maintenance.',
    ],
  },
  {
    id: 'shortcuts',
    title: 'Keyboard shortcuts',
    icon: 'keyboard',
    paragraphs: [
      'These are the shortcuts the shipped reader and shell listen for. Nothing else is a hidden shortcut.',
    ],
  },
  {
    id: 'gestures',
    title: 'Touch gestures',
    icon: 'hand',
    paragraphs: [
      'On a phone or touchscreen, these are the gestures that work on the reading page. Every shell control also has a visible button with a 44 px target.',
    ],
  },
  {
    id: 'shelf-notebook',
    title: 'Shelf, Notebook and Quick find',
    icon: 'library',
    summary: 'Details opens a book’s status, collections, record, tags, cover and removal; Quick find reaches books, marks, collections, destinations and actions.',
    paragraphs: [
      'The primary navigation has five destinations: Library, Notebook, Insights, Settings and Help. Library search looks across effective titles, authors, book tags, collection names and parsed series, publisher and subjects. Filter chips compose with search and sort: All, Favourites, Reading, Finished, Not started, each collection and each book tag. Choose Grid or List for the shelf view and Select to act on several books at once; selection and status counts survive across pages.',
      'Open Details on any book to see where you left off, set its reading status or favourite, add it to collections, read and edit its book record, manage its tags, change its cover, refresh it from the stored file, or remove it from the library. Remove from library… asks for confirmation and moves the book and everything you made for it, including its file, details, cover, marks, notes, bookmarks, reading history and place, into Recently removed, a device-local copy kept on this device so you can restore it. With sync on, the removal travels to your synced shelves on the next sync and other devices move their copy to their own Recently removed; with sync off, other devices are not affected.',
      'Large libraries stay quick: the shelf and Notebook render in quiet pages of 48 cards, rows or mark entries with Previous / Next page controls that appear only when everything does not fit, and covers load lazily for the visible page only. A 500-book shelf remains bounded and responsive.',
      'Quick find is the visible button in the header (with its shortcut hint) and Ctrl K or Cmd K outside the reading page and while not typing in a field. It searches books (effective title, author, tags, collections, series, publisher and subjects), marks and notes, collections, destinations (Library, Notebook, Insights, Settings, Help) and real actions (Import a book, Back up or export, Verify library, Toggle grid or list, Change daily goal, Show welcome again, Open Help). Results are grouped and capped with a Show all N books option; arrow keys, Home/End, Enter and Escape work, and Details is reachable for a selected book. Quick find is disabled on the reading page and never steals reader keys.',
      'The Notebook reads marks and notes from the reading page by book and chapter. Each book heading shows its reading status, favourite mark and collections from the same organisation model. Filter by Book, Status, Favourite, Collection, Tag or colour (the colour filters appear only when your saved marks carry a colour or style field); filters and search compose, and search matches quotes, notes, titles, authors, chapters, tags, collections, status words, Favourite and colour names, highlighting matching words. Choose Open at passage to return to the exact words, or open the chapter only when a mark could not be placed after the book changed.',
    ],
  },
  {
    id: 'insights',
    title: 'Insights and reading history',
    icon: 'chart-column',
    summary: 'Insights records foreground reading time on this device in a quiet view that is never a scoreboard.',
    paragraphs: [
      'Insights is the reading-time view on this device: today, current and longest streaks, all-time time and reading days, Week / Month / Year calendar periods with a month calendar and per-day book detail, an optional daily goal and a year in review. It is a quiet reflection surface, never a scoreboard; there are no badges, warnings or streak-loss threats.',
      'Only foreground, visible reading time in the reading page is counted. Each heartbeat adds at most 30 seconds; after 5 minutes without pointer, key, wheel, touch or scroll activity the session pauses, so leaving a book open adds no minutes. Sessions are flushed when you leave the reading page, hide the tab or close or reload it. Time is split at local calendar day boundaries; clock jumps and invalid timestamps are clamped or skipped.',
      'History begins with the first tracked reading session. Nothing is invented for earlier days or years, and a day before your history began is shown as before history rather than zero. The streak counts consecutive local days with at least one minute of active reading; if today has not qualified yet, the current streak reflects through yesterday without shaming. The daily goal is optional, changeable and removable and never rewrites history or streaks.',
      'Marks and notes added appear only when saved marks carry readable created timestamps; otherwise that row is omitted. Books marked Finished from now on get a recorded date; older finished books are shown as “date not recorded”. Week periods run Sunday to Saturday and Month / Year use local calendar boundaries; Previous / Next never go into the future.',
      'Reading history, the daily goal, organisation details, edited book records and custom covers are kept on this device, included in your complete library export and carried by your own configured sync. A same-field disagreement between devices appears as a conflict you resolve explicitly rather than being silently overwritten. Removed books stay in your history by their title snapshot, never by an internal file name or fingerprint.',
    ],
  },
  {
    id: 'book-record',
    title: 'The book record and covers',
    icon: 'notebook-pen',
    summary: 'Details shows the shared book record; edits and custom covers stay on this device and never change the stored EPUB.',
    paragraphs: [
      'Open Details on any book to see its shared Book details sheet. The header shows the effective cover, title and author, plus a Series line when known. Book record shows Title, Author, Series (name and optional number), Publisher, Published (read only, from the file), Description, Subjects, quiet Identifiers and Book facts such as language, EPUB version, file size and the date it was added.',
      'Title, author, series, series number, publisher and description can be edited for this device. Each field is marked “from file” or “edited”, has its own Reset action, and Reset to file metadata restores those fields from the stored EPUB without touching Tags, collections, reading status, your cover or the EPUB file itself. Validation messages appear beside the field and Save writes once atomically; a failed save is rolled back and said so plainly.',
      'Subjects come from the EPUB file, while Tags are your own labels stored with the book record; they are separate. Choosing a subject closes Details, searches the Library for it and shows the results. A file with no subjects says so quietly, and personal Tags remain separate.',
      'Change cover opens a local cover picker accepting JPEG, PNG or WebP images up to 4 MB. The image is decoded and checked before saving; a corrupt, wrong-type or oversized file is rejected with a plain message while your previous cover stays. Apply stores the bytes on this device and keeps a 2:3 preview; Reset to file cover removes the custom cover. If a custom cover file is missing, the file cover or typographic plate is shown with a quiet notice.',
      'The stored EPUB is never modified, rewritten or re-fingerprinted by any metadata or cover edit. Book-record edits and custom covers are kept on this device, included in your complete library export and carried by your own configured sync; custom cover bytes are verified against their content hash before they are accepted, and a missing or mismatched cover is reported plainly without blocking other data. Gutter never looks up metadata or covers online.',
    ],
  },
  {
    id: 'backup',
    title: 'Backup, restore and undo',
    icon: 'download',
    summary: 'Back up, restore with preview and undo, Recently removed, verify and recovery all live in Settings → Library & data.',
    paragraphs: [
      'Settings → Library & data is the single backup, verify, recovery and Recently removed surface. Back up… offers a complete Full backup (every registered reader section: book files, reading positions, marks, notes, tags, organisation, edited book records, custom covers, reading history, preferences and saved UI state, with a section manifest of counts and checksums) or Reading data only (the same reader sections with no book files). Device-local Recently removed is not included in backup files. It shows live counts and an approximate size, names the file gutter-backup-YYYY-MM-DD.json or gutter-reading-YYYY-MM-DD.json, and plainly warns that the file is unencrypted and contains no sync tokens or passphrases.',
      'Restore from file… first checks the backup and opens a Restore preview before anything is written. It verifies every book’s bytes fingerprint, validates custom cover hashes and sizes, counts damaged entries, lists what is new or different by category with book titles only (never fingerprints), and lets you choose per category how conflicts are handled. Safe defaults keep this device’s reading place and merge additions such as new marks, notes, tags, preferences and history sessions; a choice that replaces local state names that consequence plainly. The complete archive preserves additive fields and extra preference fields.',
      'Apply import writes in order, shows progress and then a receipt of what changed plus a verification line. Repeating the same import with the default choices changes nothing and says “No changes needed”. If applying partially fails, the receipt says what was applied, what was not and what remains safe, with Undo available.',
      'Before applying, Gutter writes one undo copy on this device. Undo this import (also offered in Settings) asks for confirmation, moves books that import added to Recently removed with their kept bytes and data (it never hard-deletes them), restores the earlier reading rows, documents, preferences, saved UI state and custom covers, and is single use. It survives reload until a later import replaces it, and expires after 30 days. Older legacy Gutter `gutter-library-export/1` backups and reading-data-only files remain compatible; reading-data-only files apply only to matching books already on this device and skip the rest in plain words.',
      'Settings → Library & data → Recently removed lists the books you removed, newest first, with their title, author, local removal time and where the removal came from (Removed here, Removed on another device or Removed by import undo). Each entry keeps the book file, details, cover, marks and notes, place and bookmarks on this device. Restore checks the kept files and their checksums before putting the book back; a damaged entry or a book already on the shelf is refused plainly without overwriting or deleting anything. Delete permanently… asks for confirmation, removes only that book’s kept local copy and frees its space, and leaves backup files you made, the copy in your configured sync storage and other devices’ local copies unchanged. Recently removed is device-local, is not included in backup files, and has no automatic expiry. Importing a backup that contains a book currently in Recently removed reconciles and clears that entry instead of duplicating the book.',
      'On open, Gutter migrates older saved documents forward while keeping earlier copies under backups; unreadable documents are set aside safely under quarantine without deleting the original, and newer-version documents are left untouched with a plain notice. Verify library checks fixity across book files, covers, the index, owned documents, Recently removed kept copies, unlisted files and quarantined items and reports with checksums and plain sentences without deleting or repairing anything. Recover library is a separate confirmed action that keeps damaged saved document bytes safe in quarantine and never overwrites previously quarantined bytes.',
    ],
  },
  {
    id: 'sync-backup',
    title: 'Sync and accounts',
    icon: 'refresh-cw',
    summary: 'Sync is optional and uses only your own GitHub repository and Hugging Face dataset; conflicts wait for your explicit choice.',
    paragraphs: [
      'Sync is optional and uses your own GitHub repository for the ledger and Hugging Face dataset for book files and covers. In Settings → Sync & accounts, choose a provider, enter its repository and access token, and seal it with a passphrase. Save asks you to re-enter the new passphrase to confirm it, then seals the token on this device; Unlock restores the session; Forget removes the sealed record. Tokens and passphrases are never included in backups or archives.',
      'When the local Gutter server is running, Settings → Sync & accounts also offers Set up with gh and hf CLIs. It checks your gh and hf sign-ins, can open an authorization terminal for them, and reads their tokens only to seal them with your passphrase like a pasted token. The warning is explicit: CLI tokens can reach every repository or dataset that account can reach. Gutter itself only calls the one GitHub repository and one Hugging Face dataset you enter; it never lists, searches or touches any other repository or dataset. If those remotes already contain Gutter data, connecting restores it onto this device; if they are empty, connecting creates them privately when needed and pushes this device’s books and reading data as a new sync.',
      'Your configured sync carries books and files; reading positions; marks and notes; tags; status and favourites; collections; edited book records; custom covers; reading history and goal; and view/sort and reading preferences with recent items. Custom cover bytes are uploaded and downloaded with content-hash verification; a missing or mismatched cover is refused honestly and reported plainly without blocking other categories. Reader theme tone and Scrolled/Paginated mode stay local to this browser and are not synced.',
      'Removing a book is carried to your other devices as an ordered removal on the next sync. Those devices move their local copy to their own Recently removed (marked Removed on another device) instead of silently deleting it, and a later sync never re-uploads or resurrects the removed book. Restoring a book emits a fresh ordered add, so the latest choice wins; removals and restores made while offline are queued and sent on the next successful sync. Concurrent edits made on another device during a removal are kept in that device’s kept copy or surfaced as a conflict, never silently overwritten.',
      'When two devices change the same field while apart, both values are kept and shown in a conflict panel reachable from Settings → Sync & accounts (with a quiet count in the header and sync sheet). Each conflict names the book or preference and the field in plain words, shows every candidate value, and resolved only by your explicit choice; resolving clears that conflict, applies your choice locally and pushes it on the next sync without re-prompting after reload. A second sync over an unchanged device emits no new operations.',
      'Sync is manual by default: use Sync now in the header sheet. That sheet also has a small Automatic sync checkbox (off by default) for Kindle-like background syncing: when enabled, Gutter syncs quietly every couple of minutes while it is open and the account is unlocked, and shortly after local changes or when the app becomes visible or the network returns. Automatic sync is a per-device preference and never changes the manual Sync now control. Backup, restore, verify, recovery and Recently removed live in Settings → Library & data and are local files or device-local copies, not sync; Recently removed is excluded from backup files. Status sentences in the header and Settings are honest: no account set up, a saved account locked until unlocked for this visit, unlocked on this device, syncing, offline, error, synced, restored or nothing new, plus a conflict count when choices are waiting. Raw technical codes appear only in the secondary diagnostics.',
    ],
  },
  {
    id: 'troubleshooting',
    title: 'Troubleshooting',
    icon: 'triangle-alert',
    summary: 'If a book, import, save, organisation document or sync shows a problem, the honest status sentence says what happened and what is safe.',
    paragraphs: [
      'If a book will not open, its stored file may be missing or may no longer match its fingerprint. Use Verify library in Settings → Library & data to check fixity across book files, covers, the index, owned documents, Recently removed kept copies, unlisted files and quarantined items; it reports without deleting or repairing, and Recover library is a separate confirmed action that keeps damaged saved documents safely in quarantine. A damaged Recently removed entry is reported plainly and kept for inspection or explicit deletion; it is never quietly repaired or removed.',
      'If a book import is refused, it is either not a DRM-free EPUB that Gutter can read or the file bytes failed their fingerprint check. If a backup restore refuses a file, the preview names the damaged entries or says the backup is not a Gutter backup; nothing on your shelf is changed by a refused import or restore.',
      'If a change cannot be saved, Gutter says so and leaves the previous value in place; your files are untouched. On open, older documents migrate forward with earlier copies kept, unreadable ones are set aside in quarantine without deletion, and newer-version ones are left untouched with a plain notice. If the organisation document is unreadable, the shelf still opens from the library rows with plain defaults and tells you in Settings and Details.',
      'If sync shows an error, unlock the account for this visit first if it is locked; check your connection if offline; a wrong passphrase changes nothing. Sync conflicts need your explicit choice in the conflict panel and missing or mismatched custom cover bytes are reported plainly without storing unverified bytes. All reading and organisation work continues offline.',
    ],
  },
];

export const helpDocs = {
  about: [
    'Gutter is a local-first EPUB shelf. There is no store, no account with us, no telemetry and no DRM removal.',
    'Your books and reading data live in this browser’s origin-private file system. Optional sync talks only to the GitHub repository and Hugging Face dataset you configure with your own token, and only after you press Save or Sync now.',
  ],
};

export default { shortcuts, gestures, sections, helpDocs };
