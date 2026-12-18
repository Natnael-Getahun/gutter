# Notices

Gutter is licensed under the MIT Licence in `LICENSE` (Copyright (c) 2026
Gutter contributors).

## Bundled font

- **Literata** — `app/read/fonts/Literata[opsz,wght].ttf` and
  `app/read/fonts/Literata-Italic[opsz,wght].ttf`, Copyright 2017 The Literata
  Project Authors (<https://github.com/googlefonts/literata>), licensed under
  the SIL Open Font License, Version 1.1. The full licence text is kept at
  `app/read/fonts/OFL.txt`.

## Interface glyphs

- Interface icons in `app/design/icons.js` are adapted from **Lucide 0.562.0**
  (<https://github.com/lucide-icons/lucide/tree/0.562.0/icons>). The upstream
  Lucide 0.562.0 licence text is reproduced here in full:

```
ISC License

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2023 as part of Feather (MIT). All other copyright (c) for Lucide are held by Lucide Contributors 2025.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

---

The MIT License (MIT) (for portions derived from Feather)

Copyright (c) 2013-2023 Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

  Additional glyphs in `app/design/icons.js` are original Gutter work on the
  same 24×24 grid.

## Test-only accessibility engine

- **axe-core 4.14.1** — vendored only for tests at
  `tests/vendor/axe-core-4.14.1/axe.min.js`, Copyright Deque Systems, Inc.,
  licensed under the Mozilla Public License 2.0 (MPL-2.0). The licence text
  and notice are in `tests/vendor/axe-core-4.14.1/LICENSE.txt` and `README.md`.
  It is never a runtime dependency and never appears in `dist/`.

## Test corpus

- Project Gutenberg EPUBs in `tests/vendor/corpus/` are public domain in the
  United States and redistributed under the Project Gutenberg License terms;
  per-book source URLs and dates are recorded in
  `tests/vendor/corpus/manifest.json` and `README.md`.
- The `synthetic-*.epub` files in `tests/vendor/corpus/` and the fixtures in
  `tests/acceptance/fixtures/` are original Gutter test fixtures under the MIT
  Licence.

## Brand and screenshots

Gutter's mark, wordmark outlines, brand sheet, OG card and all screenshots in
`docs/` are original work created for this repository (see `docs/brand.md`).
