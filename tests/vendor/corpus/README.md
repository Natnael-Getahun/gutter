# Test book corpus

This directory holds test-only EPUB books used by `npm test`; they are never
copied into `dist/`.

- `alice.epub`, `yellow.epub`, `flatland.epub`, `sherlock.epub`,
  `republic.epub`, `moby.epub` — Project Gutenberg eBooks, public domain in the
  United States and redistributed under the Project Gutenberg License terms
  (<https://www.gutenberg.org/policy/license.html>). Per-book source URLs,
  titles and download dates are recorded in `manifest.json`.
- `synthetic-mathml.epub`, `synthetic-fixed-layout.epub`,
  `synthetic-untrusted.epub` — original Gutter test fixtures (MIT licence)
  written for this repository to cover MathML, fixed-layout refusal and
  untrusted content handling (inline script, iframe and remote image are blocked).
- `manifest.json` records each file's title, source, licence and checksum;
  `SHA256SUMS` records checksums for the manifest and every book.
