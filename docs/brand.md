# Gutter brand and usage sheet (v0.1.0)

Gutter's identity is quiet and editorial: a warm paper field, dark ink, one
mustard accent, Literata for reading and names, and an **Open Pages** app mark
— a rounded ink tile holding two paper pages with one mustard bar on the right
page. The bar is the product's daily gesture: a note in the margin.

## Palette

| Role | Hex | Usage |
| --- | --- | --- |
| Paper | `#f7f3ea` | Page and app background, book pages in the mark, light wordmark on dark surfaces |
| Ink | `#2f2a24` | Text, rounded icon tile, dark background |
| Mustard | `#c9a227` | Margin bar in the mark, top rule, small non-text accents and highlights |
| Quiet ink | `#4d463c` | Secondary body text on paper (8.40:1) |
| Mustard ink (derived, text only) | `#7a6114` | Mustard-coloured **text** on paper where a label needs accent colour (5.35:1); the main mustard `#c9a227` is kept for non-text use |

Measured contrast ratios (WCAG 2.x relative luminance):

- Ink `#2f2a24` on paper `#f7f3ea`: **12.83:1** (body text and paper pages).
- Paper `#f7f3ea` on ink `#2f2a24`: **12.83:1** (dark surface and icon tile).
- Ink `#2f2a24` on mustard `#c9a227`: **5.88:1**; mustard `#c9a227` on ink `#2f2a24`: **5.88:1**.
- Mustard `#c9a227` on paper `#f7f3ea`: **2.18:1** — below 4.5:1, so the
  main mustard is **never used for small text on paper**; it is a mark, rule
  and highlight colour. Use ink or the derived `#7a6114` for accent text.
- Quiet ink `#4d463c` on paper: **8.40:1**; derived `#7a6114` on paper: **5.35:1**.

No gradients, 3D, blur, glass or extra hues are used in the identity.

## Symbol: "Open Pages" (chosen direction A)

![Chosen mark sheet](brand/chosen-mark-sheet.png)

The final mark is a rounded ink tile (corner radius 42 of 192) that holds an
open book: two rounded paper pages separated by a narrow ink gutter, with one
solid mustard bar on the right page. It reads instantly as a book at 16 px,
keeps a calm rounded silhouette that matches the app's paper-and-ink UI, and
gives Gutter its own hook — the mustard **margin bar** — instead of relying on
a generic bookmark or letterform. All shapes are flat fills.

### Six explored directions

![Six logo alternatives at 16, 32, 48 and 192 px](brand/directions-sheet.png)

Source SVGs live in [`directions/`](brand/directions/):

- **A — Open Pages** (`directions/a-open-pages.svg`): chosen. Final mark uses
  the ink rounded tile with paper pages and a mustard margin bar. The clearest
  reading-app silhouette at 16 px and the strongest small-size presence.
- **B — Ribbon Page** (`directions/b-ribbon-page.svg`): rejected. The folded
  corner plus ribbon reads as a generic bookmark/file icon.
- **C — Book & Ribbon** (`directions/c-book-ribbon.svg`): rejected. Heavier
  book-cover blocks lose the open-page gesture and feel like a library app.
- **D — Outline Book** (`directions/d-outline-book.svg`): rejected. Outline
  strokes thin out at 16 px and lose the filled-tile app presence.
- **E — Margin Page** (`directions/e-margin-page.svg`): rejected. Reads as a
  note-taking page first, not a reader.
- **F — Bookmark** (`directions/f-bookmark.svg`): rejected. Most generic of the
  set and says nothing about reading a page.

The previous open-book mark and the retired page/spine blocks are gone: no old
icon file or reference remains in `public/icons/`, Android mipmaps, `index.html`
or the web manifest.

### Light, dark, monochrome and masks

- `public/icons/icon.svg` (and `docs/brand/mark.svg`) — primary mark: rounded
  ink tile with paper pages and mustard bar; transparent outside the tile.
- `public/icons/icon-dark.svg` — transparent paper pages and mustard bar for
  placement directly on ink or dark surfaces.
- `public/icons/icon-mono.svg` — single `currentColor` silhouette with a
  lighter margin bar for one-ink contexts.
- `public/icons/icon-maskable.svg` — full ink field with paper pages and
  mustard bar inside the central safe zone.
- `public/icons/icon-app.svg` — opaque paper field carrying the primary tile,
  used to render PNG/ICO app icons and Android mipmaps.

## Wordmark

![Gutter wordmark in Literata](brand/wordmark.png)

`Gutter` is set in the bundled **Literata** variable font (weight 600, optical
size 24) from `app/read/fonts/Literata[opsz,wght].ttf`, whose SIL Open Font
License is kept at `app/read/fonts/OFL.txt`. The SVG wordmarks contain outlined
paths so they do not depend on an installed font:

- `docs/brand/wordmark.svg` / `wordmark.png` use explicit ink `#2f2a24` glyph
  fills on a transparent background; `wordmark-light.svg` /
  `wordmark-light.png` use explicit paper `#f7f3ea` glyph fills on a
  transparent background.
- **Clear space:** keep at least the height of the capital `G` on every side
  (about 25% of the wordmark height).
- **Minimum size:** 120 px wide on screen; below that use the mark alone.
- **Light/dark:** ink wordmark on paper or light surfaces; paper wordmark on
  ink or dark surfaces; never place the mustard accent behind the wordmark.
- **Fallback:** where Literata is unavailable, use the system reading serif
  stack `Literata, "Iowan Old Style", "Palatino Linotype", Palatino, Georgia,
  serif`; UI labels use the system sans stack. The app already ships Literata
  locally and makes no font requests.

## File map

| Path | Size / format | Purpose |
| --- | --- | --- |
| `public/icons/icon.svg` | SVG, 192 viewBox | primary light master mark |
| `public/icons/icon-dark.svg` | SVG, 192 viewBox | transparent mark for dark surfaces |
| `public/icons/icon-mono.svg` | SVG, 192 viewBox | monochrome mark (`currentColor`) |
| `public/icons/icon-maskable.svg` | SVG, 192 viewBox | maskable master (solid ink field, safe-zone content) |
| `public/icons/icon-app.svg` | SVG, 192 viewBox | opaque paper app-icon master |
| `public/icons/favicon.ico` | ICO 16, 32, 48 | browser favicon |
| `public/icons/icon-16.png`, `icon-32.png`, `icon-48.png` | PNG 16/32/48 px | tab and small placements |
| `public/icons/apple-touch-icon.png` | PNG 180×180 | Apple touch icon |
| `public/icons/icon-192.png`, `icon-512.png`, `icon-1024.png` | PNG | PWA / app icons |
| `public/icons/icon-maskable-192.png`, `icon-maskable-512.png` | PNG, safe-zone content | adaptive/maskable icons |
| `public/icons/gutter.ico` | ICO 16, 32, 48, 64, 128, 256 | Windows multi-size icon |
| `android/res/mipmap-mdpi/ic_launcher.png` | PNG 48×48 | Android mdpi |
| `android/res/mipmap-hdpi/ic_launcher.png` | PNG 72×72 | Android hdpi |
| `android/res/mipmap-xhdpi/ic_launcher.png` | PNG 96×96 | Android xhdpi |
| `android/res/mipmap-xxhdpi/ic_launcher.png` | PNG 144×144 | Android xxhdpi |
| `android/res/mipmap-xxxhdpi/ic_launcher.png` | PNG 192×192 | Android xxxhdpi |
| `docs/brand/directions/` | SVG sources | six explored directions |
| `docs/brand/directions-sheet.png` | PNG | six alternatives comparison at 16/32/48/192 px |
| `docs/brand/chosen-mark-sheet.png` | PNG 960×1240 | chosen mark light/dark/monochrome/mask, small sizes, circle crop and construction rules |
| `docs/brand/wordmark.svg`, `wordmark-light.svg`, `wordmark.png`, `wordmark-light.png` | outlined Literata wordmark | docs, README, OG card |
| `docs/brand/og-card.svg`, `docs/brand/og-card.png` | self-contained SVG wrapper + PNG 1280×640 | social preview / Open Graph card |
| `docs/screenshots/` | PNG 1440×900 and 412×915 | original captures of the shipped `dist/` |

`public/manifest.webmanifest`, `index.html` (favicon, 16/32 PNGs, apple-touch,
theme colour), the built `dist/icons/` and the Android mipmap resources all
point at the new mark.

## OG card, README hero and screenshots

- `docs/brand/og-card.png` is a **1280×640 PNG** (under 1 MB): a dark ink card
  with the Open Pages mark and Literata wordmark, the headline **"A quiet
  reader with notes in the margin."**, the short subline "Your books,
  highlights and history stay on your device. Optional sync through your own
  remotes.", a small platform/MIT line, and a paper reading-page card showing
  real highlights and margin notes. It replaces the earlier cream card with
  the top mustard bar.
- README hero: the annotated reading-page plate
  `docs/graphics/annotated-epub-page.webp`, with the Open Pages logo above the
  title and the README intro text above the image.
- Original real-app screenshots captured from the shipped `dist/` through one
  sequential headless Chrome with a temporary profile and loopback server:
  - `docs/screenshots/shelf-1440x900.png`, `shelf-412x915.png` — library shelf.
  - `docs/screenshots/reading-1440x900.png`, `reading-412x915.png` — reading page.
  - `docs/screenshots/selection-1440x900.png`, `selection-412x915.png` —
    selection popup with Highlight and Highlight + note.
  - `docs/screenshots/notes-1440x900.png`, `notes-412x915.png` — highlighted
    passage and margin note.
  - `docs/screenshots/note-card-1440x900.png` — margin note card.
  - `docs/screenshots/notebook-1440x900.png`, `notebook-412x915.png` — Notebook
    index by book and chapter.
  - `docs/screenshots/settings-1440x900.png` — Settings with sync setup.
  - `docs/screenshots/shelf-continue-1440x900.png` — Continue reading strip.
  - `docs/screenshots/library-sync-2000x1125.png` (with `.webp`) — owner-supplied
    lighter library capture: Continue reading, four covers and sync status.

All shipped screenshots, OG art, video and icons are original Gutter work
captured or drawn for this repository; there are no third-party reference
images in the repository or release bundles.

## Usage and do-not list

Use the mark and wordmark with calm spacing on paper, ink or a plain light/dark
surface; keep the mark's proportions and preserve the mustard margin bar as the
single accent. Do not rotate, stretch, outline, add shadows, gradients, 3D,
blur, extra colours, additional symbols or text inside the symbol; do not
place the mark on a busy photo or low-contrast background; do not recolour it
into another reader's palette or combine it with another product's mark.

## Licences

- Gutter code, icons, wordmark outlines, brand art, OG card, landing-page
  graphics and screenshots: MIT (see `LICENSE`).
- Literata font (`app/read/fonts/Literata*.ttf`): SIL Open Font License 1.1;
  the full licence is kept at `app/read/fonts/OFL.txt`.
- Interface glyphs are adapted from Lucide 0.562.0 under the ISC licence with
  the Feather MIT notice for portions held by Cole Bemis 2013-2023; the full
  upstream terms are reproduced in `NOTICE.md`. The app mark, wordmark and
  brand art are original Gutter work.
