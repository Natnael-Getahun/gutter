# Optional manual Android phone check

Everything else in the acceptance journey runs on the desktop 1440×900
profile, the 412×915 phone profile, offline, after a crash, a wipe and a
restart, against the loopback fake of GitHub + Hugging Face. This optional
manual step is the only thing that uses a real phone:

1. Serve the shipped `dist/` on the local network or Tailscale (Android Chrome
   needs HTTPS or a localhost-style secure origin for install/SW/OPFS). Use a
   loopback/LAN static server; the app makes no third-party requests.
2. On the Android phone in Chrome, open the URL, install the PWA (Add to Home
   screen / Install app), turn airplane mode on and launch it from the home
   screen. Confirm the shelf appears offline and the empty message is honest.
3. Enter the scoped fine-grained GitHub PAT and Hugging Face token in
   *Settings → Sync & accounts* on the phone with a passphrase (tokens entered
   at run time, never logged or written to a file).
4. Confirm the book, mark, note, tag and last reading position from the PC are
   on the phone; make a mark and note on the phone; press Sync now; return to
   the PC, press Sync now and confirm the phone mark/note/position arrive.
5. Run *Verify library* on both devices; confirm the books and intact files.
6. Optional crash check: kill the installed app/tab, reopen it; library, marks,
   note, tag and position are still there.

This manual step is recorded as uncovered in `results.json` and `verdict.md`;
it does not block the automated desktop + 412 acceptance verdict.
