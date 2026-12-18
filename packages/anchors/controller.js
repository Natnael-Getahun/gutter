// The anchor controller: the one seam between the reading page and the
// annotation model.  It owns the public automation surface the standard names
// (window.__gutterAnchor), the person-facing highlight / size / marks controls,
// the overlay repaint and the reading position.
//
// Everything that decides *where* a mark goes lives in resolve.js (pure).  This
// file is the adapter: it maps the chapter's canonical text to the rendered DOM
// through transient Ranges, stores marks on the OPFS file API, and repaints the
// overlay after every layout change.  It never wraps or marks a text node.

import { AnnotationStore, FORMAT } from './store.js';
import { completeMatches, makeLocator, newId, resolveLocator, resolveLocatorLegacy } from './resolve.js';
import { buildRenderedMap, rangeForCanonical, selectCanonicalRange, selectionToCanonical } from './textmap.js';
import { ensureLayer, paintOverlay } from './overlay.js';
import { carryAll } from './drift.js';
import {
  annotationFromItem,
  annotationsFromSet,
  buildSet,
  isInterchangeAnnotation,
  parseSet,
  validateSet,
} from './interchange.js';
import { readLiveNotes } from '../marginalia/store.js';
import { showSaveNotice, clearSaveNotice } from '../marginalia/save-notice.js';
import {
  COLOURS,
  STYLES,
  COLOUR_LABEL,
  STYLE_LABEL,
  COLOUR_PALETTE,
  isColour,
  isStyle,
  effectiveColour,
  effectiveStyle,
  colourLabel,
  styleLabel,
  normalizeTags,
  parseTagInput,
  normalizeGeometry,
} from './model.js';

const ACTION_ATTR = 'data-anchor-action';
const NOTEBOOK_ATTR = 'data-anchor-notebook';
const NOTEBOOK_TOGGLE_ATTR = 'data-anchor-notebook-toggle';
const ENTRY_ATTR = 'data-anchor-entry';
const MARK_BAR_ATTR = 'data-anchor-mark-bar';
const CSS_ID = 'gutter-anchor-css';
const PENCIL_KEY = 'gutter.marking.pencil';

function loadPencil() {
  const out = { colour: 'yellow', style: 'solid', locked: false };
  let raw = null;
  try {
    raw = localStorage.getItem(PENCIL_KEY);
  } catch {
    raw = null;
  }
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return out;
    if (isColour(parsed.colour)) out.colour = parsed.colour;
    if (isStyle(parsed.style)) out.style = parsed.style;
    out.locked = Boolean(parsed.locked);
  } catch {
    /* defaults stand */
  }
  return out;
}

function savePencil(pencil) {
  try {
    localStorage.setItem(
      PENCIL_KEY,
      JSON.stringify({ colour: pencil.colour, style: pencil.style, locked: Boolean(pencil.locked) })
    );
  } catch {
    /* per-device prefs may be unavailable; the in-memory pencil still applies */
  }
}

const ANCHOR_CSS = `
:root{--g-mark-yellow:#9d771b;--g-mark-orange:#bc691e;--g-mark-pink:#b3567f;
  --g-mark-green:#458352;--g-mark-blue:#3d72a8;--g-mark-purple:#7555a8}
:root[data-theme="light"]{--g-mark-yellow:#9d771b;--g-mark-orange:#bc691e;--g-mark-pink:#b3567f;
  --g-mark-green:#458352;--g-mark-blue:#3d72a8;--g-mark-purple:#7555a8}
:root[data-theme="sepia"]{--g-mark-yellow:#947119;--g-mark-orange:#af611c;--g-mark-pink:#b3567f;
  --g-mark-green:#458352;--g-mark-blue:#3d72a8;--g-mark-purple:#7555a8}
:root[data-theme="dark"]{--g-mark-yellow:#b0861e;--g-mark-orange:#c06b1f;--g-mark-pink:#b55982;
  --g-mark-green:#478454;--g-mark-blue:#497aad;--g-mark-purple:#8669b2}
:root[data-theme="dim"]{--g-mark-yellow:#b0861e;--g-mark-orange:#c06b1f;--g-mark-pink:#ba658b;
  --g-mark-green:#548d60;--g-mark-blue:#5684b3;--g-mark-purple:#8e74b8}
[data-anchor-action]{position:fixed;z-index:70;display:flex;flex-direction:column;gap:6px;
  box-sizing:border-box;max-width:min(17rem,calc(100vw - 16px));padding:8px;
  background:var(--card,#fbf7ee);color:var(--ink,#2a241d);border:1px solid var(--rule,#d8cdb8);
  border-radius:6px;box-shadow:0 8px 24px rgba(0,0,0,0.18);
  font-family:'Literata','Iowan Old Style','Palatino Linotype',Palatino,Georgia,serif;font-size:12px}
[data-anchor-action][hidden]{display:none!important}
[data-anchor-action] .g-sel-hint{margin:2px 2px 0;color:var(--muted,#6b6053);font-family:var(--font-ui,inherit);
  font-size:10px;font-style:normal;line-height:1.3;text-align:center}
[data-anchor-action] .g-sel-lock{display:flex;align-items:center;justify-content:space-between;gap:6px;
  margin:0;padding:4px 6px;min-height:32px;box-sizing:border-box;background:transparent;
  border:1px solid var(--rule,#d8cdb8);border-radius:4px;color:var(--ink,#2a241d);font:inherit;cursor:pointer}
[data-anchor-action] .g-sel-lock[aria-pressed="true"]{border-color:var(--accent);color:var(--accent)}
[data-anchor-action] .g-sel-row{display:flex;flex-wrap:wrap;gap:4px;align-items:center}
[data-anchor-action] .g-sel-colour{display:inline-flex;align-items:center;justify-content:center;
  width:34px;height:34px;min-width:34px;min-height:34px;padding:0;margin:0;background:transparent;
  border:1px solid transparent;border-radius:50%;cursor:pointer;box-sizing:border-box}
[data-anchor-action] .g-sel-colour span{display:block;width:20px;height:20px;border-radius:50%;
  border:1px solid rgba(0,0,0,0.18)}
[data-anchor-action] .g-sel-colour[aria-pressed="true"]{border-color:var(--accent,#7a5c2e)}
[data-anchor-action] .g-sel-style{min-height:34px;padding:0 8px;margin:0;background:transparent;
  border:1px solid var(--rule,#d8cdb8);border-radius:4px;color:var(--ink,#2a241d);
  font:inherit;font-size:11px;cursor:pointer;box-sizing:border-box}
[data-anchor-action] .g-sel-style[aria-pressed="true"]{border-color:var(--accent);color:var(--accent);
  background:color-mix(in srgb,var(--accent) 10%,transparent)}
[data-anchor-layer] [data-anchor-mark]{min-width:0!important;min-height:0!important;max-width:none}
[data-anchor-layer] [data-anchor-mark-hit]{background:transparent;border:0;padding:0;margin:0;
  pointer-events:auto;cursor:pointer;touch-action:manipulation;box-sizing:border-box}
[data-anchor-layer] [data-anchor-mark-hit]:focus-visible{outline:2px solid var(--accent,#7a5c2e);
  outline-offset:2px;border-radius:2px}
[data-anchor-layer].g-anchor-selecting > *{pointer-events:none!important}
[data-anchor-action] button:focus-visible,[data-anchor-mark-bar] button:focus-visible,
[data-anchor-notebook] button:focus-visible,[data-anchor-notebook] input:focus-visible{
  outline:2px solid var(--accent,#7a5c2e);outline-offset:2px}
[data-anchor-mark-bar]{position:fixed;z-index:72;display:flex;flex-direction:column;gap:6px;
  box-sizing:border-box;max-width:min(17rem,calc(100vw - 16px));padding:8px;
  background:var(--card,#fbf7ee);color:var(--ink,#2a241d);border:1px solid var(--rule,#d8cdb8);
  border-radius:6px;box-shadow:0 8px 24px rgba(0,0,0,0.18);
  font-family:'Literata','Iowan Old Style','Palatino Linotype',Palatino,Georgia,serif;font-size:12px}
[data-anchor-mark-bar][hidden]{display:none!important}
[data-anchor-mark-bar] .g-sel-colour{display:inline-flex;align-items:center;justify-content:center;
  width:34px;height:34px;min-width:34px;min-height:34px;padding:0;margin:0;background:transparent;
  border:1px solid transparent;border-radius:50%;cursor:pointer;box-sizing:border-box}
[data-anchor-mark-bar] .g-sel-colour span{display:block;width:20px;height:20px;border-radius:50%;
  border:1px solid rgba(0,0,0,0.18)}
[data-anchor-mark-bar] .g-sel-colour[aria-pressed="true"]{border-color:var(--accent,#7a5c2e)}
[data-anchor-mark-bar] .g-sel-row{display:flex;flex-wrap:wrap;gap:4px;align-items:center}
[data-anchor-mark-bar] .g-sel-style{min-height:34px;padding:0 8px;margin:0;background:transparent;
  border:1px solid var(--rule,#d8cdb8);border-radius:4px;color:var(--ink,#2a241d);
  font:inherit;font-size:11px;cursor:pointer;box-sizing:border-box}
[data-anchor-mark-bar] .g-sel-style[aria-pressed="true"]{border-color:var(--accent);color:var(--accent)}
[data-anchor-mark-bar] .g-bar-actions{display:flex;flex-wrap:wrap;gap:6px;padding-top:6px;
  border-top:1px solid var(--rule,#d8cdb8)}
[data-anchor-mark-bar] .g-bar-actions button{min-height:34px;padding:0 8px;margin:0;background:transparent;
  border:1px solid var(--rule,#d8cdb8);border-radius:4px;color:var(--muted,#6b6053);font:inherit;cursor:pointer}
[data-anchor-mark-bar] .g-bar-quote{margin:0;font-style:italic;color:var(--ink,#2a241d);
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
[data-anchor-notebook]{box-sizing:border-box;max-width:calc(100vw - 16px);overflow-y:auto}
[data-anchor-notebook] .g-marks-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 8px}
[data-anchor-notebook] .g-marks-head h2{margin:0}
[data-anchor-notebook] .g-marks-count{margin:0 0 8px;color:var(--muted);font-size:11px;font-style:italic}
[data-anchor-notebook] [data-anchor-search]{display:block;width:100%;box-sizing:border-box;margin:0 0 8px;
  padding:6px 8px;min-height:36px;background:var(--paper,#fffdf8);color:var(--ink);
  border:1px solid var(--rule);border-radius:4px;font:inherit;font-size:12px}
[data-anchor-notebook] .g-filter-group{display:flex;flex-wrap:wrap;gap:4px;align-items:center;margin:0 0 6px}
[data-anchor-notebook] .g-filter-label{margin:0 4px 0 0;color:var(--muted);font-size:10px;
  letter-spacing:0.08em;text-transform:uppercase}
[data-anchor-notebook] .g-filter-chip{display:inline-flex;align-items:center;justify-content:center;
  gap:4px;min-height:30px;min-width:30px;padding:0 8px;margin:0;box-sizing:border-box;
  background:transparent;color:var(--ink);border:1px solid var(--rule);border-radius:999px;
  font:inherit;font-size:11px;cursor:pointer}
[data-anchor-notebook] .g-filter-chip[aria-pressed="true"]{border-color:var(--accent);color:var(--accent);
  background:color-mix(in srgb,var(--accent) 10%,transparent)}
[data-anchor-notebook] .g-filter-swatch{display:inline-block;width:9px;height:9px;border-radius:50%;
  border:1px solid rgba(0,0,0,0.2)}
[data-anchor-notebook] .g-marks-entry-meta{display:flex;flex-wrap:wrap;gap:6px;align-items:center;
  margin:4px 0 0;font-size:11px;color:var(--muted)}
[data-anchor-notebook] .g-marks-colour{display:inline-flex;align-items:center;gap:4px}
[data-anchor-notebook] .g-marks-swatch{display:inline-block;width:10px;height:10px;border-radius:50%;
  border:1px solid rgba(0,0,0,0.2)}
[data-anchor-notebook] .g-marks-tags{display:inline-flex;flex-wrap:wrap;gap:4px}
[data-anchor-notebook] [data-anchor-tag]{display:inline-block;padding:1px 6px;border:1px solid var(--rule);
  border-radius:999px;font-size:10px;color:var(--ink);background:var(--paper)}
[data-anchor-notebook] .g-marks-status{margin:4px 0 0;font-size:11px;color:var(--muted)}
[data-anchor-notebook] .g-marks-doubt{margin:4px 0 0;font-size:11px;color:var(--ink)}
[data-anchor-notebook] .g-marks-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
[data-anchor-notebook] .g-marks-actions button{min-height:34px;min-width:34px;padding:0 10px;margin:0;
  background:transparent;border:1px solid var(--rule);border-radius:4px;color:var(--muted);
  font:inherit;font-size:11px;cursor:pointer;box-sizing:border-box}
[data-anchor-notebook] .g-marks-actions button:hover{color:var(--ink);border-color:var(--accent)}
[data-anchor-notebook] .g-tag-edit{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:8px}
[data-anchor-notebook] [data-anchor-tag-input]{min-height:34px;min-width:0;flex:1 1 8rem;box-sizing:border-box;
  padding:4px 8px;background:var(--paper);color:var(--ink);border:1px solid var(--rule);border-radius:4px;font:inherit}
[data-anchor-notebook] .g-tag-edit button{min-height:34px;min-width:34px;padding:0 8px;background:transparent;
  border:1px solid var(--rule);border-radius:4px;color:var(--muted);font:inherit;font-size:11px;cursor:pointer}
[data-anchor-notebook] [data-anchor-no-match]{margin:8px 0;color:var(--muted);font-style:italic;font-size:12px}
@media (max-width:780px){
  [data-anchor-action],[data-anchor-mark-bar]{max-width:calc(100vw - 16px)}
  [data-anchor-action] .g-sel-lock{min-height:44px}
  [data-anchor-action] .g-sel-colour,[data-anchor-mark-bar] .g-sel-colour{width:44px;height:44px;min-width:44px;min-height:44px}
  [data-anchor-action] .g-sel-style,[data-anchor-mark-bar] .g-sel-style{min-height:44px;min-width:44px}
  [data-anchor-mark-bar] .g-bar-actions button{min-height:44px;min-width:44px}
  [data-anchor-notebook] [data-anchor-search],
  [data-anchor-notebook] .g-filter-chip,
  [data-anchor-notebook] .g-marks-actions button,
  [data-anchor-notebook] .g-tag-edit button,
  [data-anchor-notebook] [data-anchor-tag-input],
  [data-anchor-notebook] [data-anchor-lock-toggle],
  [data-anchor-notebook] .g-marks-head button{min-height:44px;min-width:44px;box-sizing:border-box}
}
`;

function injectAnchorCss() {
  if (typeof document === 'undefined') return;
  if (document.getElementById(CSS_ID)) return;
  const style = document.createElement('style');
  style.id = CSS_ID;
  style.textContent = ANCHOR_CSS;
  (document.head || document.documentElement).append(style);
}

function copy(obj) {
  return obj && typeof obj === 'object' ? { ...obj } : obj;
}

function nowIso() {
  return new Date().toISOString();
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

const READING_KEY = 'gutter.reading';
const DEFAULT_READING = { size: 19, lineHeight: 1.6, family: 'serif' };

function loadReading() {
  const out = { ...DEFAULT_READING };
  let raw = null;
  try {
    raw = localStorage.getItem(READING_KEY);
  } catch {
    raw = null;
  }
  if (!raw) return out;
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== 'object') return out;
  if (typeof parsed.size === 'number' && Number.isFinite(parsed.size)) {
    out.size = clamp(parsed.size, 12, 48);
  }
  if (typeof parsed.lineHeight === 'number' && Number.isFinite(parsed.lineHeight)) {
    out.lineHeight = clamp(parsed.lineHeight, 1.1, 2.6);
  }
  if (parsed.family === 'serif' || parsed.family === 'sans') out.family = parsed.family;
  return out;
}

function saveReading(reading) {
  try {
    localStorage.setItem(
      READING_KEY,
      JSON.stringify({ size: reading.size, lineHeight: reading.lineHeight, family: reading.family })
    );
  } catch {
    /* storage may be unavailable; the page still uses the chosen size */
  }
}

export function createAnchorController(hooks) {
  const H = hooks || {};
  const store = new AnnotationStore();

  const state = {
    chapter: null,
    chapterReady: false,
    index: 0,
    hash: '',
    book: '',
    reading: loadReading(),
    overlays: [],
    dragging: false,
    onMarkHit: false,
    actionTimer: 0,
    ui: null,
    mappedFor: null,
    pencil: loadPencil(),
    filters: { colour: 'all', style: 'all', tag: 'all', status: 'all', search: '' },
    tagEditFor: null,
    markBarFor: null,
    markBar: null,
    pendingSelection: null,
    lastLockedMark: '',
  };

  const api = {};

  // --------------------------------------------------------------- identity

  function renderMap() {
    const root = typeof H.text === 'function' ? H.text() : null;
    if (!root) return null;
    const map = buildRenderedMap(root);
    return map && map.ok ? map : null;
  }

  function chapterText() {
    const map = renderMap();
    if (map && typeof map.text === 'string' && map.text.length) return map.text;
    const root = typeof H.text === 'function' ? H.text() : null;
    if (root) {
      const m = buildRenderedMap(root);
      if (m && m.ok) return m.text;
    }
    const ch = state.chapter;
    if (!ch) return '';
    if (typeof ch.text === 'string') return ch.text;
    return Array.isArray(ch.paragraphs) ? ch.paragraphs.join(' ') : '';
  }

  function chapterParagraphs() {
    return Array.isArray(state.chapter && state.chapter.paragraphs) ? state.chapter.paragraphs : [];
  }

  function chapterHash() {
    const spine = state.chapter && state.chapter.spine;
    return (spine && spine.sha256) || state.hash || '';
  }

  /**
   * Whether a stored mark belongs to the chapter currently on screen.  Marks
   * saved in another chapter must stay invisible here: resolving them against
   * this chapter's text would report every one of them as "could not be
   * placed" on every page.  Older rows may carry only one identity field, so
   * any matching identity (hash, spine slot or href) keeps a mark in its
   * chapter; rows with no identity at all keep the legacy behaviour.
   */
  function annotationBelongsToChapter(annotation) {
    if (!annotation || typeof annotation !== 'object') return false;
    const curHash = chapterHash();
    const curIndex = state.index;
    const curHref = (state.chapter && state.chapter.spine && state.chapter.spine.href) || '';
    const hasHash = typeof annotation.chapter_hash === 'string' && annotation.chapter_hash.length > 0;
    const hasIndex = Number.isInteger(annotation.spine_index);
    const hasHref = typeof annotation.href === 'string' && annotation.href.length > 0;
    if (!hasHash && !hasIndex && !hasHref) return true;
    if (hasHash && curHash && annotation.chapter_hash === curHash) return true;
    if (hasIndex && Number.isInteger(curIndex) && annotation.spine_index === curIndex) return true;
    if (hasHref && curHref && annotation.href === curHref) return true;
    return false;
  }

  /**
   * The shelf's index row identifies the book; the chapter document's hash
   * identifies the chapter.  The reader passes the book it opened as a hook
   * (`book: () => st.book`): two editions share every unchanged chapter, so a
   * chapter hash alone would open the old notebook.  The JSON the shell already
   * renders on the page stays as the fallback.
   */
  function findBookKey() {
    const el = document.querySelector('[data-library-json]');
    let rows = [];
    if (el && el.textContent) {
      try {
        const parsed = JSON.parse(el.textContent);
        if (parsed && Array.isArray(parsed.books)) rows = parsed.books;
      } catch {
        rows = [];
      }
    }
    const wanted = chapterHash();
    for (const row of rows) {
      if (!row || !Array.isArray(row.spine)) continue;
      if (row.spine.some((s) => s && s.sha256 && s.sha256 === wanted)) {
        return typeof row.sha256 === 'string' ? row.sha256 : '';
      }
    }
    return wanted ? `chapter-${wanted}` : '';
  }

  function bookFromHook() {
    const given = typeof H.book === 'function' ? H.book() : '';
    if (typeof given === 'string' && given) return given;
    if (given && typeof given === 'object' && typeof given.sha256 === 'string') return given.sha256;
    return '';
  }

  function currentBookSha() {
    return bookFromHook() || findBookKey();
  }

  function libraryRow(sha) {
    const lib = typeof globalThis !== 'undefined' ? globalThis.__gutterLibrary : null;
    if (!lib || typeof lib.get !== 'function' || !sha) return null;
    try {
      return lib.get(sha) || null;
    } catch {
      return null;
    }
  }

  // ----------------------------------------------------------------- store

  async function openForChapter() {
    const book = currentBookSha();
    state.book = book;
    try {
      await store.open(book);
    } catch {
      /* an unreadable notebook is an empty one; the page still works */
    }
    hydrateFromLibraryRow();
    repairStoredAnnotations();
  }

  /**
   * Some sync paths used to copy a portable W3C AnnotationSet item straight
   * into the library row when no reader was open.  A stored item in that
   * interchange shape has target/selectors/gutter, not the controller's flat
   * fields, so it paints as "could not be placed".  Convert it once on load
   * and persist the same mark in the notebook's native shape.
   */
  function repairStoredAnnotations() {
    const row = libraryRow(state.book);
    let changed = false;
    for (let i = 0; i < store.annotations.length; i += 1) {
      const raw = store.annotations[i];
      if (!isInterchangeAnnotation(raw)) continue;
      const converted = annotationFromItem(raw, row);
      if (!converted) continue;
      store.annotations[i] = normaliseAnnotation(converted);
      changed = true;
    }
    if (changed) persist();
    return changed;
  }

  /**
   * The frozen library already serialises `row.annotations` in its export.
   * Mirror the notebook into that field on every write, and hydrate an empty
   * notebook from it on open, so one library export carries the marks and a
   * restored book shows them.  No library file is edited.
   */
  function hydrateFromLibraryRow() {
    const row = libraryRow(state.book);
    if (!row || !Array.isArray(row.annotations) || !row.annotations.length) return;
    const known = new Set(store.annotations.map((a) => a && a.id));
    let added = 0;
    for (const raw of row.annotations) {
      if (!raw || typeof raw !== 'object' || !raw.id || known.has(raw.id)) continue;
      const item = isInterchangeAnnotation(raw)
        ? normaliseAnnotation(annotationFromItem(raw, row))
        : { ...raw };
      if (!item || !item.id) continue;
      store.annotations.push(item);
      known.add(item.id);
      added += 1;
    }
    if (added) persist();
  }

  function mirrorToLibraryRow() {
    const lib = typeof globalThis !== 'undefined' ? globalThis.__gutterLibrary : null;
    if (!lib || typeof lib.save !== 'function') return;
    const row = libraryRow(state.book);
    if (!row) return;
    row.annotations = store.annotations.map(copy);
    try {
      Promise.resolve(lib.save()).catch(() => {});
    } catch {
      /* the in-memory notebook is still the truth for this page */
    }
  }

  function anchorRoot() {
    if (typeof document === 'undefined') return null;
    return (H.root && H.root()) || document.getElementById('reader') || document.body;
  }

  function showAnchorSaveError(message, retry) {
    const host = anchorRoot();
    if (host) showSaveNotice(host, 'anchor', message, retry);
    announceText(message);
  }

  function clearAnchorSaveError() {
    const host = anchorRoot();
    if (host) clearSaveNotice(host, 'anchor');
  }

  /**
   * Persist the annotation document and report whether the write committed.
   * `options.failureMessage` lets a note_geometry write say "Could not save
   * note position." while mark writes say "Could not save mark."; on success
   * `options.onSuccess` runs (so success is never announced for a failed
   * write) and the visible error notice clears.
   */
  function persist(options = {}) {
    const failureMessage = options.failureMessage || 'Could not save mark.';
    const retryOptions = options;
    let raw;
    try {
      raw = store.save();
    } catch (err) {
      store.lastError = err;
      raw = Promise.resolve(false);
    }
    mirrorToLibraryRow();
    return Promise.resolve(raw).then(
      (ok) => {
        if (ok === false) {
          showAnchorSaveError(failureMessage, () => persist(retryOptions));
          return false;
        }
        clearAnchorSaveError();
        if (typeof options.onSuccess === 'function') {
          try {
            options.onSuccess();
          } catch {
            /* the saved state is still the truthful one */
          }
        }
        return true;
      },
      () => {
        showAnchorSaveError(failureMessage, () => persist(retryOptions));
        return false;
      }
    );
  }

  // --------------------------------------------------------------- mapping

  function domMap() {
    return renderMap();
  }

  // -------------------------------------------------------------- painting

  /**
   * A stored row's carry state is the notebook's truth.  Placed rows still
   * resolve through the pure resolver to a range; a needs_review/unresolved
   * row reports its stored state with no range, so it is listed and never
   * drawn.  Rows written before this version (no carry_status) resolve as before;
   * legacy <p>-canonical locators retry with presentation normalisation.
   */
  function describe(annotation, canonicalArg) {
    if (!annotationBelongsToChapter(annotation)) {
      return { status: 'foreign', start: null, end: null, matches: [], reason: '' };
    }
    const canonical = typeof canonicalArg === 'string' ? canonicalArg : chapterText();
    const hash = chapterHash();
    const stored = annotation && annotation.carry_status;
    if (stored === 'needs_review' || stored === 'unresolved') {
      return {
        status: stored,
        start: null,
        end: null,
        matches: [],
        reason: annotation.carry_reason || 'the words could not be matched',
      };
    }
    if (stored === 'exact' || stored === 'rebased') {
      const own = annotation.chapter_hash && hash && annotation.chapter_hash === hash;
      if (!own) {
        return {
          status: stored,
          start: null,
          end: null,
          matches: [],
          reason: annotation.carry_reason || 'carried to another chapter',
        };
      }
      const r = resolveLocatorLegacy(annotation, canonical, hash);
      if (r.status === 'exact' || r.status === 'rebased') return { ...r, status: stored };
      return {
        status: stored,
        start: null,
        end: null,
        matches: r.matches || [],
        reason: annotation.carry_reason || r.reason,
      };
    }
    return resolveLocatorLegacy(annotation, canonical, hash);
  }

  function paint() {
    const text = H.text && H.text();
    const strip = H.strip && H.strip();
    if (!text || !strip || !state.chapter) {
      state.overlays = [];
      return state.overlays;
    }
    const layer = ensureLayer(strip);
    const map = buildRenderedMap(text);
    const canonical = map.ok ? map.text : chapterText();
    const rangeFor = (start, end) => (map.ok ? rangeForCanonical(map, start, end) : null);
    state.overlays = paintOverlay({
      layer,
      strip,
      annotations: store.annotations,
      resolve: (annotation) => describe(annotation, canonical),
      rangeFor,
      onMarkClick: (annotation) => {
        openMarkBar(annotation.id, annotation);
      },
    });
    if (state.markBarFor && !store.annotations.some((a) => a && a.id === state.markBarFor)) {
      closeMarkBar();
    } else if (state.markBarFor && state.markBar && !state.markBar.hidden) {
      renderMarkBar(state.markBarFor);
    }
    return state.overlays;
  }

  // ------------------------------------------------------------ public API

  api.chapter = function chapter() {
    if (!state.chapter || !state.chapterReady) return null;
    const paragraphs = chapterParagraphs();
    const text = chapterText();
    return {
      index: state.index,
      hash: chapterHash(),
      text,
      paragraphs,
      length: text.length,
    };
  };

  api.createLocator = function createLocator(start, end) {
    if (!state.chapter) return null;
    return makeLocator({
      chapterHash: chapterHash(),
      spineIndex: state.index,
      start,
      end,
      text: chapterText(),
    });
  };

  api.selectCanonical = function selectCanonical(start, end) {
    const map = domMap();
    if (!map) return null;
    return selectCanonicalRange(map, start, end);
  };

  api.createFromSelection = function createFromSelection() {
    const map = domMap();
    if (!map) return null;
    const sel = selectionToCanonical(map);
    if (!sel) return null;
    return api.createLocator(sel.start, sel.end);
  };

  function normaliseAnnotation(locator) {
    if (!locator || typeof locator !== 'object') return null;
    if (isInterchangeAnnotation(locator)) {
      const converted = annotationFromItem(locator, libraryRow(currentBookSha()));
      if (converted) return normaliseAnnotation(converted);
    }
    const a = { ...locator };
    // Never store interchange/presentation aliases or the note body on the
    // annotation item; those have their own homes.
    delete a.body;
    delete a.motivation;
    delete a.style;
    delete a.highlight;
    delete a.highlightStyle;
    if (!a.id) a.id = newId();
    if (!a.chapter_hash) a.chapter_hash = chapterHash();
    if (a.spine_index == null) a.spine_index = state.index;
    if (!a.href && state.chapter && state.chapter.spine) a.href = state.chapter.spine.href || '';
    a.v = a.v || 1;
    if (!a.created) a.created = nowIso();
    if (!a.updated) a.updated = nowIso();
    a.colour = typeof a.colour === 'string' && a.colour ? a.colour : 'yellow';
    a.mark_style = typeof a.mark_style === 'string' && a.mark_style ? a.mark_style : 'solid';
    a.tags = normalizeTags(a.tags);
    a.note_geometry = a.note_geometry == null ? null : normalizeGeometry(a.note_geometry);
    return a;
  }

  function putAnnotation(a) {
    const list = store.annotations;
    const at = list.findIndex((x) => x && x.id === a.id);
    if (at >= 0) list[at] = a;
    else list.push(a);
  }

  api.add = function add(locator, options = {}) {
    const a = normaliseAnnotation(locator);
    if (!a) return null;
    putAnnotation(a);
    paint();
    persist({ failureMessage: 'Could not save mark.', onSuccess: options.onSuccess });
    return copy(a);
  };

  api.addFromSelection = function addFromSelection(colour, style) {
    let loc = null;
    if (state.pendingSelection) {
      loc = api.createLocator(state.pendingSelection.start, state.pendingSelection.end);
    } else {
      loc = api.createFromSelection();
    }
    if (!loc) return null;
    if (isColour(colour)) loc.colour = colour;
    if (isStyle(style)) loc.mark_style = style;
    hideAction();
    try {
      window.getSelection().removeAllRanges();
    } catch {
      /* ignore */
    }
    return api.add(loc);
  };

  api.remove = function remove(id) {
    const list = store.annotations;
    const at = list.findIndex((x) => x && x.id === id);
    if (at >= 0) list.splice(at, 1);
    if (state.markBarFor === id) closeMarkBar();
    paint();
    persist({
      failureMessage: 'Could not save mark.',
      onSuccess: () => {
        if (at >= 0) announceMarkRemoved();
      },
    });
    if (state.ui && state.ui.notebook && !state.ui.notebook.hidden) renderNotebook(state.ui);
    return at >= 0;
  };

  api.removeMark = function removeMark(id) {
    return api.remove(id);
  };

  function updateAnnotation(id, patch, options = {}) {
    const a = store.annotations.find((x) => x && x.id === id);
    if (!a) return null;
    Object.assign(a, patch);
    if (options.touch !== false) a.updated = nowIso();
    paint();
    persist({
      failureMessage: options.failureMessage || 'Could not save mark.',
      onSuccess: options.onSuccess,
    });
    if (state.ui && state.ui.notebook && !state.ui.notebook.hidden) renderNotebook(state.ui);
    return copy(a);
  }

  api.setMarkColour = function setMarkColour(id, colour) {
    if (!isColour(colour)) return null;
    let updated = null;
    updated = updateAnnotation(id, { colour }, {
      failureMessage: 'Could not save mark.',
      onSuccess: () => {
        announceText(`Marked ${colourLabel(colour)}, ${styleLabel(updated.mark_style)}`);
      },
    });
    if (updated) {
      if (state.markBar && state.markBarFor === id && !state.markBar.hidden) renderMarkBar(id);
    }
    return updated;
  };

  api.setMarkStyle = function setMarkStyle(id, style) {
    if (!isStyle(style)) return null;
    let updated = null;
    updated = updateAnnotation(id, { mark_style: style }, {
      failureMessage: 'Could not save mark.',
      onSuccess: () => {
        announceText(`Marked ${colourLabel(updated.colour)}, ${styleLabel(style)}`);
      },
    });
    if (updated) {
      if (state.markBar && state.markBarFor === id && !state.markBar.hidden) renderMarkBar(id);
    }
    return updated;
  };

  api.setPlacement = function setPlacement(annotationId, geometry) {
    const normalized = geometry == null ? null : normalizeGeometry(geometry);
    const updated = updateAnnotation(annotationId, { note_geometry: normalized }, {
      failureMessage: 'Could not save note position.',
      onSuccess: () => announceNotePosition(normalized),
    });
    return updated;
  };

  api.clearPlacement = function clearPlacement(annotationId) {
    const updated = updateAnnotation(annotationId, { note_geometry: null }, {
      failureMessage: 'Could not save note position.',
      onSuccess: () => announceText('Note placement cleared.'),
    });
    return updated;
  };

  api.getPlacement = function getPlacement(annotationId) {
    const a = store.annotations.find((x) => x && x.id === annotationId);
    return a && a.note_geometry ? { ...a.note_geometry } : null;
  };

  api.lockedMode = function lockedMode(value) {
    if (value === undefined) {
      return { locked: Boolean(state.pencil.locked), colour: state.pencil.colour, style: state.pencil.style };
    }
    if (typeof value === 'boolean') {
      state.pencil.locked = value;
    } else if (value && typeof value === 'object') {
      if (typeof value.locked === 'boolean') state.pencil.locked = value.locked;
      if (isColour(value.colour)) state.pencil.colour = value.colour;
      if (isStyle(value.style)) state.pencil.style = value.style;
    }
    savePencil(state.pencil);
    updatePencilUi();
    if (state.ui && state.ui.notebook && !state.ui.notebook.hidden) renderNotebook(state.ui);
    announceText(state.pencil.locked ? 'Locked highlight on' : 'Locked highlight off');
    return { locked: Boolean(state.pencil.locked), colour: state.pencil.colour, style: state.pencil.style };
  };

  api.setLockedMode = function setLockedMode(value) {
    return api.lockedMode(value);
  };

  api.list = function list() {
    return store.annotations.map(copy);
  };

  api.resolve = function resolve(locator, text, hash) {
    const body = typeof text === 'string' ? text : chapterText();
    const id = typeof hash === 'string' ? hash : chapterHash();
    return resolveLocatorLegacy(locator, body, id);
  };

  api.importAnnotations = function importAnnotations(json) {
    let payload = json;
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload);
      } catch {
        payload = null;
      }
    }
    const list = Array.isArray(payload)
      ? payload
      : payload && Array.isArray(payload.annotations)
        ? payload.annotations
        : [];
    let imported = 0;
    for (const raw of list) {
      const a = normaliseAnnotation(raw);
      if (!a) continue;
      putAnnotation(a);
      imported += 1;
    }
    paint();
    persist();
    return { imported, total: store.annotations.length };
  };

  api.exportAnnotations = function exportAnnotations(bookSha) {
    return {
      format: FORMAT,
      book: bookSha || state.book || '',
      annotations: store.annotations.map(copy),
    };
  };

  // -------------------------------------------------------------- collections

  async function chaptersOf(bookSha) {
    const lib = typeof globalThis !== 'undefined' ? globalThis.__gutterLibrary : null;
    const row = libraryRow(bookSha);
    if (!lib || !row) return [];
    let epub = null;
    try {
      const opened = await lib.openForRead(bookSha);
      if (opened && opened.epub) epub = opened.epub;
    } catch {
      epub = null;
    }
    const out = [];
    for (let i = 0; i < row.spine.length; i += 1) {
      try {
        const chapter = await lib.chapter(row, i, epub);
        out.push({
          index: i,
          href: (chapter.spine && chapter.spine.href) || (row.spine[i] && row.spine[i].href) || '',
          hash: (chapter.spine && chapter.spine.sha256) || (row.spine[i] && row.spine[i].sha256) || '',
          text: chapter.text,
        });
      } catch {
        /* a chapter that cannot be read simply offers no match */
      }
    }
    return out;
  }

  async function annotationsForBook(bookSha) {
    const row = libraryRow(bookSha);
    const native = (list) => {
      const out = [];
      for (const raw of Array.isArray(list) ? list : []) {
        if (!raw || typeof raw !== 'object') continue;
        if (isInterchangeAnnotation(raw)) {
          const converted = annotationFromItem(raw, row);
          if (converted) {
            const fixed = normaliseAnnotation(converted);
            if (fixed) out.push(fixed);
            continue;
          }
        }
        out.push(copy(raw));
      }
      return out;
    };
    if (bookSha && bookSha === state.book) return native(store.annotations);
    const other = new AnnotationStore();
    try {
      await other.open(bookSha);
    } catch {
      /* an unreadable notebook is empty */
    }
    if (other.annotations.length) return native(other.annotations);
    if (row && Array.isArray(row.annotations)) return native(row.annotations);
    return [];
  }

  async function writeNotebook(bookSha, annotations) {
    if (bookSha && bookSha === state.book) {
      store.doc.annotations = annotations;
      paint();
      const ok = await persist();
      try {
        await store.pending;
      } catch {
        /* the in-memory notebook remains the truth for this page */
      }
      return ok;
    }
    const other = new AnnotationStore();
    await other.open(bookSha);
    other.doc.annotations = annotations;
    const saved = await other.save();
    const retryOther = () =>
      other.save().then(
        (ok) => {
          if (ok === false) {
            showAnchorSaveError('Could not save mark.', retryOther);
            return false;
          }
          clearAnchorSaveError();
          const row = libraryRow(bookSha);
          if (row) row.annotations = annotations.map(copy);
          return true;
        },
        () => {
          showAnchorSaveError('Could not save mark.', retryOther);
          return false;
        }
      );
    if (saved === false) {
      showAnchorSaveError('Could not save mark.', retryOther);
      return false;
    }
    clearAnchorSaveError();
    const row = libraryRow(bookSha);
    if (row) {
      row.annotations = annotations.map(copy);
      const lib = typeof globalThis !== 'undefined' ? globalThis.__gutterLibrary : null;
      if (lib && typeof lib.save === 'function') {
        try {
          await lib.save();
        } catch {
          /* the OPFS notebook remains the truth */
        }
      }
    }
    return true;
  }

  // ----------------------------------------------------------------- currency

  /**
   * Carry one edition's marks to another.  The stored offsets are only a
   * prior; the words decide.  Every old mark gets exactly one of exact /
   * rebased / needs_review / unresolved with a reason, and doubtful or lost
   * marks are kept and listed, never moved or dropped.
   */
  api.carryFrom = async function carryFrom(oldBookSha, newBookSha) {
    const oldSha = typeof oldBookSha === 'string' ? oldBookSha : '';
    const nextSha = typeof newBookSha === 'string' && newBookSha ? newBookSha : state.book;
    if (!oldSha || !nextSha) return { ok: false, reason: 'carry needs the old and new book identities' };
    if (oldSha === nextSha) return { ok: false, reason: 'the two identities name the same book' };
    const oldRow = libraryRow(oldSha);
    const newRow = libraryRow(nextSha);
    if (!oldRow) return { ok: false, reason: 'the old edition is not on the shelf' };
    if (!newRow) return { ok: false, reason: 'the new edition is not on the shelf' };

    const oldMarks = await annotationsForBook(oldSha);
    if (!oldMarks.length) {
      return { ok: true, summary: { exact: 0, rebased: 0, needs_review: 0, unresolved: 0 }, carried: 0 };
    }
    const chapters = await chaptersOf(nextSha);
    if (!chapters.length) return { ok: false, reason: 'the new edition has no readable chapters' };

    const { carried, summary } = carryAll(oldMarks, chapters);

    // Merge the carried rows into the new edition's notebook by id.  Existing
    // new-book marks are not touched; a carried row replaces the old state of
    // the same mark.
    const target = (await annotationsForBook(nextSha)).slice();
    const at = new Map(target.map((a, i) => [a && a.id, i]));
    for (const row of carried) {
      if (at.has(row.id)) target[at.get(row.id)] = row;
      else {
        at.set(row.id, target.length);
        target.push(row);
      }
    }
    const saved = await writeNotebook(nextSha, target);
    if (!saved) return { ok: false, reason: 'the carried marks could not be saved' };
    return { ok: true, summary, carried: carried.length, total: target.length };
  };

  // -------------------------------------------------------------- interchange

  function liveNoteTextByAnnotation() {
    try {
      const api = typeof window !== 'undefined' ? window.__gutterNotes : null;
      if (api && typeof api.exportNotes === 'function') {
        const records = api.exportNotes();
        if (Array.isArray(records)) return Promise.resolve(records);
      }
    } catch {
      /* fall through to the stored document */
    }
    return readLiveNotes().catch(() => []);
  }

  function bodyNoteText(item) {
    if (!item || item.body == null) return '';
    const body = item.body;
    if (typeof body === 'string') return body.trim() ? body : '';
    if (typeof body === 'object' && body.value != null) {
      const value = String(body.value);
      return value.trim() ? value : '';
    }
    return '';
  }

  function plainAnnotation(annotation) {
    const copy = { ...annotation };
    delete copy.body;
    delete copy.motivation;
    delete copy.style;
    delete copy.highlight;
    delete copy.highlightStyle;
    return copy;
  }

  async function liveNoteMap() {
    const byAnnotation = new Map();
    try {
      const records = await liveNoteTextByAnnotation();
      for (const record of Array.isArray(records) ? records : []) {
        if (!record || typeof record.annotation_id !== 'string') continue;
        const text = typeof record.text === 'string' ? record.text : '';
        if (text.trim()) byAnnotation.set(record.annotation_id, text);
      }
    } catch {
      /* no note map means marks export without their bodies */
    }
    return byAnnotation;
  }

  /**
   * Export the notebook as a W3C EPUB Annotations 1.0 AnnotationSet.  The
   * standard fields carry what another reader needs; the additive mark model
   * and carry state ride on the body and target.gutter sidecar.
   */
  api.exportAnnotationSet = async function exportAnnotationSet(bookSha, options) {
    const sha = typeof bookSha === 'string' && bookSha ? bookSha : state.book;
    const row = libraryRow(sha);
    if (!row) return { ok: false, refused: true, reason: 'that book is not on the shelf' };
    const annotations = await annotationsForBook(sha);
    const includeNotes = !(options && options.notes === false);
    const noteMap = includeNotes ? await liveNoteMap() : new Map();
    const clean = annotations.map((annotation) => {
      const c = plainAnnotation(annotation);
      if (includeNotes) {
        const text = noteMap.get(annotation.id);
        if (text && text.trim()) c.body = text;
      }
      return c;
    });
    const set = buildSet({ book: row, annotations: clean });
    return { ok: true, set };
  };

  function readableDate(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toISOString().slice(0, 10);
  }

  api.exportMarkdown = async function exportMarkdown(bookSha) {
    const sha = typeof bookSha === 'string' && bookSha ? bookSha : state.book;
    const row = libraryRow(sha);
    if (!row) return { ok: false, refused: true, reason: 'that book is not on the shelf' };
    const annotations = await annotationsForBook(sha);
    const notes = await liveNoteMap();
    const title = row.title || 'Untitled';
    const author = row.author || '';
    const generated = nowIso();
    const lines = [];
    lines.push(`# ${title}`);
    if (author) lines.push(`By ${author}`);
    lines.push('');
    lines.push(`Exported ${readableDate(generated)}. ${annotations.length} ${annotations.length === 1 ? 'mark' : 'marks'}.`);
    lines.push('');
    const spine = Array.isArray(row.spine) ? row.spine : [];
    annotations.forEach((a, index) => {
      const chapter = spine.find((s) => s && s.sha256 && s.sha256 === a.chapter_hash) || spine[a.spine_index] || null;
      const chapterName = (chapter && (chapter.label || chapter.href)) || a.href || '';
      const colour = colourLabel(effectiveColour(a));
      const style = styleLabel(effectiveStyle(a));
      const tags = normalizeTags(a.tags);
      const note = notes.get(a.id) || '';
      lines.push(`## ${index + 1}. ${colour} ${style}`);
      lines.push('');
      if (chapterName) lines.push(`- Chapter: ${chapterName}`);
      lines.push(`- Colour: ${colour}`);
      lines.push(`- Style: ${style}`);
      if (tags.length) lines.push(`- Tags: ${tags.join(', ')}`);
      const marked = readableDate(a.created);
      if (marked) lines.push(`- Marked: ${marked}`);
      if (a.status || a.carry_status) {
        const status = a.carry_status || a.status;
        if (status === 'needs_review' || status === 'unresolved') {
          lines.push(`- Status: ${status === 'needs_review' ? 'Needs review' : 'Unresolved'}${a.carry_reason ? `. ${a.carry_reason}` : ''}`);
        }
      }
      lines.push('');
      lines.push(`> ${String(a.quote || '').replace(/\s+/g, ' ').trim()}`);
      lines.push('');
      if (note) {
        lines.push(note);
        lines.push('');
      }
    });
    return { ok: true, text: lines.join('\n'), filename: `notebook-${sha.slice(0, 12)}.md` };
  };

  /**
   * Import an AnnotationSet into one book's notebook.  A lossy or foreign set
   * is refused before a row is written; needs-review/unresolved items are
   * preserved with their old origin.  An optional standard body becomes the
   * mark's marginalia note; the stored annotation shape stays body-free.
   */
  api.importAnnotationSet = async function importAnnotationSet(json, options) {
    const set = parseSet(json);
    const sha =
      options && typeof options.bookSha === 'string' && options.bookSha
        ? options.bookSha
        : state.book;
    const row = libraryRow(sha);
    if (!row) return { ok: false, refused: true, reason: 'that book is not on the shelf' };
    const verdict = validateSet(set, row);
    if (!verdict.ok) return verdict;
    const incoming = annotationsFromSet(set, row);
    const notesToRestore = [];
    for (const item of Array.isArray(set.items) ? set.items : []) {
      if (!item || typeof item.id !== 'string' || !item.id) continue;
      const bodyType = item.body && typeof item.body === 'object' ? String(item.body.type || '') : '';
      if (bodyType === 'Image' || bodyType === 'Audio' || bodyType === 'Video') continue;
      const text = bodyNoteText(item);
      if (text) notesToRestore.push({ id: item.id, text });
    }
    const target = (await annotationsForBook(sha)).slice();
    const at = new Map(target.map((a, i) => [a && a.id, i]));
    let imported = 0;
    for (const annotation of incoming) {
      const a = normaliseAnnotation(plainAnnotation(annotation));
      if (!a) continue;
      if (at.has(a.id)) target[at.get(a.id)] = a;
      else {
        at.set(a.id, target.length);
        target.push(a);
      }
      imported += 1;
    }
    const saved = await writeNotebook(sha, target);
    if (!saved) return { ok: false, refused: false, reason: 'the imported marks could not be saved' };
    if (notesToRestore.length) {
      try {
        const notesApi = typeof window !== 'undefined' ? window.__gutterNotes : null;
        if (notesApi && typeof notesApi.importAnnotationNote === 'function') {
          for (const note of notesToRestore) {
            await notesApi.importAnnotationNote(note.id, note.text);
          }
        }
      } catch {
        /* a note that cannot be written leaves the imported marks usable */
      }
    }
    return {
      ok: true,
      imported,
      total: target.length,
      skipped: Array.isArray(verdict.skipped) ? verdict.skipped : [],
    };
  };

  // -------------------------------------------------------- reading position

  function topPoint() {
    const clip = H.clip && H.clip();
    const text = H.text && H.text();
    if (!clip || !text) return null;
    const c = clip.getBoundingClientRect();
    const probes = [
      [c.left + 6, c.top + 6],
      [c.left + 10, c.top + 10],
      [c.left + 18, c.top + 8],
      [c.left + Math.min(40, c.width / 3), c.top + 12],
    ];
    for (const [x, y] of probes) {
      let range = null;
      try {
        range = document.caretRangeFromPoint(x, y);
      } catch {
        range = null;
      }
      if (!range) continue;
      for (let node = range.startContainer; node; node = node.parentNode) {
        if (node === text) return range;
      }
    }
    return null;
  }

  api.topLocator = function topLocator() {
    if (!state.chapter) return null;
    const canonical = chapterText();
    if (!canonical.length) return null;
    const map = domMap();
    if (!map) return null;
    const range = topPoint();
    let start = 0;
    if (range) {
      let node = range.startContainer;
      let offset = range.startOffset;
      // A caretRange may land in an element rather than a text node.
      if (node && node.nodeType === 1 && node.firstChild) {
        node = node.firstChild;
        offset = 0;
      }
      const b = boundaryForPoint(map, node, offset);
      if (b != null) start = b;
    }
    start = clamp(start, 0, Math.max(0, canonical.length - 1));
    const end = Math.min(canonical.length, start + 64);
    return makeLocator({
      chapterHash: chapterHash(),
      spineIndex: state.index,
      start,
      end,
      text: canonical,
      id: 'position',
    });
  };

  function boundaryForPoint(map, node, offset) {
    if (!node) return null;
    const base = map.nodeBase.get(node);
    if (base == null) return null;
    const g = base + offset;
    if (g < 0 || g > map.domLength) return null;
    const b = map.boundary[g];
    return b < 0 ? null : b;
  }

  api.restorePosition = function restorePosition(locator) {
    const canonical = chapterText();
    const r = resolveLocatorLegacy(locator, canonical, chapterHash());
    if ((r.status === 'exact' || r.status === 'rebased') && r.start != null) {
      const map = domMap();
      const range = map ? rangeForCanonical(map, r.start, r.end) : null;
      let rect = null;
      if (range) {
        try {
          rect = [...range.getClientRects()].find((x) => x.width > 0.5 && x.height > 0.5) || null;
        } catch {
          rect = null;
        }
      }
      if (rect) {
        const clip = H.clip && H.clip();
        const strip = H.strip && H.strip();
        const mode = H.mode ? H.mode() : 'paginated';
        if (mode === 'scrolled' && clip) {
          const cr = clip.getBoundingClientRect();
          clip.scrollTop = Math.max(0, clip.scrollTop + (rect.top - cr.top));
        } else if (strip) {
          const m = H.measure ? H.measure() : 0;
          if (m) {
            const sr = strip.getBoundingClientRect();
            const column = Math.max(0, Math.floor((rect.left - sr.left) / m + 1e-4));
            if (H.setPage) H.setPage(column);
          }
        }
      }
      paint();
      return { status: r.status, start: r.start, end: r.end, fallback: false, percent: null };
    }
    const length = Math.max(1, canonical.length);
    const percent = Number.isFinite(locator && locator.char_start)
      ? clamp((locator.char_start / length) * 100, 0, 100)
      : 0;
    const clip = H.clip && H.clip();
    const mode = H.mode ? H.mode() : 'paginated';
    if (clip && mode === 'scrolled') {
      clip.scrollTop = Math.max(0, (clip.scrollHeight - clip.clientHeight) * (percent / 100));
    }
    return { status: r.status, start: null, end: null, fallback: true, percent };
  };

  api.position = function position() {
    const loc = api.topLocator();
    if (!loc) return { locator: null, percent: null, fallback: false };
    return { locator: loc, percent: null, fallback: false };
  };

  // -------------------------------------------------------------- reading set

  api.setReading = function setReading(patch) {
    const p = patch || {};
    if (Number.isFinite(p.size)) state.reading.size = clamp(p.size, 12, 48);
    if (Number.isFinite(p.lineHeight)) state.reading.lineHeight = clamp(p.lineHeight, 1.1, 2.6);
    if (p.family === 'serif' || p.family === 'sans') state.reading.family = p.family;
    saveReading(state.reading);
    if (H.applyReading) H.applyReading({ ...state.reading });
    if (H.relayout) H.relayout();
    paint();
    return { ...state.reading };
  };

  api.reading = function reading() {
    return { ...state.reading };
  };

  // ------------------------------------------------------------------ report

  api.overlays = function overlays() {
    paint();
    return state.overlays.map((o) => ({
      id: o.id,
      status: o.status,
      start: o.start,
      end: o.end,
      painted: o.painted,
      boxes: o.boxes.map((b) => ({ ...b })),
    }));
  };

  function notebookModel() {
    const map = renderMap();
    const canonical = map ? map.text : chapterText();
    const items = store.annotations.map((a) => {
      const foreign = !annotationBelongsToChapter(a);
      const storedStatus = a && (a.carry_status || a.status);
      const r = foreign
        ? {
            status:
              storedStatus === 'needs_review' || storedStatus === 'unresolved' ? storedStatus : 'stored',
            start: null,
            end: null,
            matches: [],
            reason: storedStatus === 'needs_review' || storedStatus === 'unresolved' ? a.carry_reason || '' : 'saved in another chapter',
          }
        : describe(a, canonical);
      return {
        id: a.id,
        status: r.status,
        quote: a.quote || '',
        reason: r.reason || '',
        start: r.start == null ? null : r.start,
        end: r.end == null ? null : r.end,
        matches: Array.isArray(r.matches) ? r.matches.map((m) => ({ ...m })) : [],
        colour: effectiveColour(a),
        markStyle: effectiveStyle(a),
        mark_style: effectiveStyle(a),
        tags: normalizeTags(a.tags),
        note_geometry: a.note_geometry && typeof a.note_geometry === 'object' ? { ...a.note_geometry } : null,
      };
    });
    return {
      items,
      needsReview: items.filter((i) => i.status === 'needs_review').length,
      unresolved: items.filter((i) => i.status === 'unresolved').length,
    };
  }

  api.notebook = function notebook() {
    return notebookModel();
  };

  function announceText(text) {
    try {
      if (typeof window !== 'undefined' && window.__gutterA11y && typeof window.__gutterA11y.announce === 'function') {
        window.__gutterA11y.announce(text);
        return;
      }
      const node = typeof document !== 'undefined' ? document.getElementById('sr-announce') : null;
      if (node) node.textContent = String(text == null ? '' : text);
    } catch {
      /* an announcement never blocks the page */
    }
  }

  function announceMarkRemoved() {
    announceText('Mark removed.');
  }

  function syncMarginalLayer() {
    if (typeof document === 'undefined') return;
    const nb = state.ui && state.ui.notebook;
    const layer = document.querySelector('[data-marginalia-layer]');
    if (!layer) return;
    layer.style.visibility = nb && !nb.hidden ? 'hidden' : '';
  }

  function marksBackgroundElements(ui) {
    const els = [];
    const root = (H.root && H.root()) || document.getElementById('reader') || document.body;
    if (!root || !root.querySelector) return els;
    for (const sel of ['.g-back', '.g-page-view', '.g-contents-view', '[data-marginalia-layer]']) {
      const node = root.querySelector(sel);
      if (node) els.push(node);
    }
    const skip = document.querySelector('.skip');
    if (skip) els.push(skip);
    return els;
  }

  function lockMarksBackground(ui) {
    if (typeof window === 'undefined' || !window.__gutterA11y) return;
    window.__gutterA11y.lockBackground('marks', marksBackgroundElements(ui));
  }

  function unlockMarksBackground() {
    if (typeof window === 'undefined' || !window.__gutterA11y) return;
    window.__gutterA11y.unlockBackground('marks');
  }

  function focusMarks(ui) {
    if (!ui || !ui.notebook || ui.notebook.hidden) return;
    const focusables =
      typeof window !== 'undefined' && window.__gutterA11y && window.__gutterA11y.focusables
        ? window.__gutterA11y.focusables(ui.notebook)
        : [];
    const target = focusables[0] || ui.notebook;
    if (target && typeof target.focus === 'function') {
      try {
        target.focus({ preventScroll: true });
      } catch {
        /* the list is still reachable with Tab */
      }
    }
  }

  function setNotebookOpen(ui, open, focusBack) {
    if (!ui) return;
    const wasOpen = !ui.notebook.hidden;
    ui.notebook.hidden = !open;
    if (ui.panelControls && ui.panelControls.marks) {
      try {
        ui.panelControls.marks.setAttribute('aria-expanded', open ? 'true' : 'false');
      } catch {
        /* the toggle still works without the attribute */
      }
    }
    if (open) {
      lockMarksBackground(ui);
      renderNotebook(ui);
      focusMarks(ui);
    } else {
      unlockMarksBackground();
      if (wasOpen && focusBack && typeof document !== 'undefined') {
        const toggle = ui.panelControls && ui.panelControls.marks;
        const active = document.activeElement;
        if (active && (ui.notebook.contains(active) || active === document.body)) {
          let target = toggle;
          const panel = H.panel && H.panel();
          if (!panel || panel.hidden) {
            try {
              const root = (H.root && H.root()) || document;
              const appearance = root.querySelector ? root.querySelector('.g-appearance') : null;
              if (appearance && typeof appearance.focus === 'function') target = appearance;
            } catch {
              /* fall back to the panel toggle */
            }
          }
          if (target && typeof target.focus === 'function') {
            try {
              target.focus({ preventScroll: true });
            } catch {
              /* focus stays where it was if it cannot move */
            }
          }
        }
      }
    }
    syncMarginalLayer();
  }

  function closeAppearancePanel() {
    const panel = H.panel && H.panel();
    if (!panel || panel.hidden) return;
    try {
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new CustomEvent('gutter:close-aa'));
      }
    } catch {
      /* fall through to the direct hide */
    }
    if (!panel.hidden) {
      panel.hidden = true;
      try {
        const root = H.root && H.root();
        const trigger = root && root.querySelector ? root.querySelector('.g-appearance') : null;
        if (trigger) trigger.setAttribute('aria-expanded', 'false');
      } catch {
        /* the panel is hidden even if the trigger cannot be updated */
      }
      if (typeof window !== 'undefined' && window.__gutterA11y) window.__gutterA11y.unlockBackground('aa');
    }
  }

  api.openNotebook = function openNotebook() {
    hideAction();
    const ui = ensureUi();
    if (ui) {
      // The Marks list is a transient overlay; opening it dismisses the Aa
      // panel it was opened from, like opening the note card or editor.
      closeAppearancePanel();
      setNotebookOpen(ui, true, false);
    }
    return notebookModel();
  };

  api.closeNotebook = function closeNotebook() {
    const ui = state.ui;
    if (ui && !ui.notebook.hidden) setNotebookOpen(ui, false, true);
    return notebookModel();
  };

  api.repaint = function repaint() {
    paint();
    return Promise.resolve();
  };

  api.ready = async function ready() {
    try {
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
    } catch {
      /* fonts settling is best effort */
    }
    try {
      await store.pending;
    } catch {
      /* a failed write leaves the in-memory notebook */
    }
    try {
      await new Promise((resolve) => {
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        } else {
          resolve();
        }
      });
    } catch {
      /* ignore */
    }
    paint();
  };

  // -------------------------------------------------------------------- UI

  function announceNotePosition(geometry) {
    if (!geometry) {
      announceText('Note placement cleared.');
      return;
    }
    const side = geometry.side || 'right';
    const xPct = Math.round((Number(geometry.x) || 0) * 100);
    const yPct = Math.round((Number(geometry.y) || 0) * 100);
    announceText(`Note moved to the ${side} lane, ${xPct}% across, ${yPct}% down.`);
  }

  function updatePencilUi() {
    const ui = state.ui;
    if (!ui) return;
    const p = state.pencil;
    const action = ui.action;
    if (action) {
      const lock = action.querySelector('[data-anchor-lock]');
      if (lock) {
        const label = `Highlight mode: ${colourLabel(p.colour)} · ${styleLabel(p.style)}`;
        lock.textContent = p.locked ? `Locked · ${label}` : label;
        lock.setAttribute('aria-pressed', p.locked ? 'true' : 'false');
        lock.setAttribute('aria-label', p.locked ? `${label} (locked on)` : `${label} (locked off)`);
      }
      for (const btn of action.querySelectorAll('[data-anchor-colour]')) {
        const value = btn.getAttribute('data-anchor-colour');
        btn.setAttribute('aria-pressed', p.colour === value ? 'true' : 'false');
      }
      for (const btn of action.querySelectorAll('[data-anchor-style]')) {
        const value = btn.getAttribute('data-anchor-style');
        btn.setAttribute('aria-pressed', p.style === value ? 'true' : 'false');
      }
    }
    if (ui.notebook) {
      const lock = ui.notebook.querySelector('[data-anchor-lock-toggle]');
      if (lock) {
        const label = `Highlight mode: ${colourLabel(p.colour)} · ${styleLabel(p.style)}`;
        lock.textContent = p.locked ? `Locked · ${label}` : label;
        lock.setAttribute('aria-pressed', p.locked ? 'true' : 'false');
      }
    }
  }

  function buildSelectionPopover() {
    const action = document.createElement('div');
    action.setAttribute(ACTION_ATTR, '');
    action.setAttribute('role', 'toolbar');
    action.setAttribute('aria-label', 'Highlight selection');
    action.hidden = true;
    action.setAttribute('aria-keyshortcuts', 'H N');
    action.addEventListener('mousedown', (event) => {
      // Keep the live selection while a control is pressed; the locator is
      // also snapshotted on show, so a browser that still clears it cannot
      // lose the words.
      event.preventDefault();
    });
    action.addEventListener('keydown', (event) => {
      if (!event) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        hideAction();
        return;
      }
      if (event.key === 'Tab') {
        const buttons = [...action.querySelectorAll('button')].filter((b) => !b.disabled);
        if (!buttons.length) return;
        const at = buttons.indexOf(document.activeElement);
        event.preventDefault();
        event.stopPropagation();
        const dir = event.shiftKey ? -1 : 1;
        const next = buttons[(Math.max(0, at) + dir + buttons.length) % buttons.length];
        if (next && typeof next.focus === 'function') next.focus();
        return;
      }
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown' || event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        const buttons = [...action.querySelectorAll('button')].filter((b) => !b.disabled);
        if (!buttons.length) return;
        const at = buttons.indexOf(document.activeElement);
        if (at < 0) return;
        event.preventDefault();
        event.stopPropagation();
        const dir = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
        const next = buttons[(at + dir + buttons.length) % buttons.length];
        if (next && typeof next.focus === 'function') next.focus();
      }
    });

    const lock = document.createElement('button');
    lock.type = 'button';
    lock.className = 'g-sel-lock';
    lock.setAttribute('data-anchor-lock', '');
    lock.setAttribute('aria-pressed', 'false');
    lock.textContent = 'Highlight mode: Yellow · Solid';
    lock.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      api.lockedMode(!state.pencil.locked);
    });
    action.append(lock);

    const colours = document.createElement('div');
    colours.className = 'g-sel-row g-sel-colours';
    colours.setAttribute('role', 'group');
    colours.setAttribute('aria-label', 'Highlight colour');
    for (const colour of COLOURS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'g-sel-colour';
      btn.setAttribute('data-anchor-colour', colour);
      btn.setAttribute('aria-label', `Highlight ${colour}`);
      btn.title = `Highlight ${colour}`;
      const dot = document.createElement('span');
      dot.style.background = COLOUR_PALETTE[colour].line;
      btn.append(dot);
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        createMarkFromPending(colour, state.pencil.style);
      });
      colours.append(btn);
    }
    action.append(colours);

    const styles = document.createElement('div');
    styles.className = 'g-sel-row g-sel-styles';
    styles.setAttribute('role', 'group');
    styles.setAttribute('aria-label', 'Highlight style');
    for (const style of ['solid', 'underline', 'strikethrough']) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'g-sel-style';
      btn.setAttribute('data-anchor-style', style);
      btn.setAttribute('aria-label', styleLabel(style));
      btn.title = `${styleLabel(style)} highlight`;
      btn.textContent = styleLabel(style);
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        createMarkFromPending(state.pencil.colour, style);
      });
      styles.append(btn);
    }
    action.append(styles);

    const actions = document.createElement('div');
    actions.className = 'g-sel-row g-sel-actions';
    const noteBtn = document.createElement('button');
    noteBtn.type = 'button';
    noteBtn.className = 'g-sel-note';
    noteBtn.setAttribute('data-anchor-add-note', '');
    noteBtn.setAttribute('aria-label', 'Highlight and add a note');
    noteBtn.textContent = 'Highlight + note';
    noteBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      createMarkFromPending(state.pencil.colour, state.pencil.style, { openNote: true });
    });
    actions.append(noteBtn);
    action.append(actions);

    const hint = document.createElement('p');
    hint.className = 'g-sel-hint';
    hint.setAttribute('aria-hidden', 'true');
    hint.textContent = 'H highlight · N highlight + note';
    action.append(hint);
    return action;
  }

  function buildMarkBarElement() {
    const bar = document.createElement('div');
    bar.setAttribute(MARK_BAR_ATTR, '');
    bar.setAttribute('role', 'dialog');
    bar.setAttribute('aria-label', 'Edit mark');
    bar.setAttribute('tabindex', '-1');
    bar.hidden = true;
    bar.addEventListener('keydown', (event) => {
      if (!event) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMarkBar();
        return;
      }
      if (['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Tab'].includes(event.key)) {
        if (event.key === 'Tab') return;
        event.preventDefault();
        event.stopPropagation();
        const buttons = [...bar.querySelectorAll('button')].filter((b) => !b.disabled);
        if (!buttons.length) return;
        const at = buttons.indexOf(document.activeElement);
        const dir = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
        const next = buttons[(Math.max(0, at) + dir + buttons.length) % buttons.length];
        if (next && typeof next.focus === 'function') next.focus();
      }
    });
    bar.addEventListener('mousedown', (event) => {
      if (event.target && event.target.closest && event.target.closest('button')) event.preventDefault();
    });
    return bar;
  }

  function ensureUi() {
    if (state.ui) return state.ui;
    if (typeof document === 'undefined') return null;
    injectAnchorCss();
    const root = (H.root && H.root()) || document.getElementById('reader') || document.body;

    const action = buildSelectionPopover();
    root.append(action);
    const markBar = buildMarkBarElement();
    root.append(markBar);

    const notebook = document.createElement('section');
    notebook.setAttribute(NOTEBOOK_ATTR, '');
    notebook.setAttribute('role', 'dialog');
    notebook.setAttribute('aria-modal', 'true');
    notebook.setAttribute('aria-label', 'Marks');
    notebook.setAttribute('tabindex', '-1');
    notebook.hidden = true;
    root.append(notebook);
    if (typeof MutationObserver === 'function') {
      try {
        new MutationObserver(() => syncMarginalLayer()).observe(notebook, {
          attributes: true,
          attributeFilter: ['hidden'],
        });
      } catch {
        /* the layer still stays visible if the observer cannot run */
      }
    }
    syncMarginalLayer();

    const ui = { action, markBar, notebook, list: null, panelControls: null };
    state.ui = ui;
    updatePencilUi();

    buildPanelControls(ui);
    watchPanel();
    bindSelection();
    bindNotebookDismiss();
    bindMarkBarDismiss();
    bindTheme();
    bindScroll();
    return ui;
  }

  function bindMarkBarDismiss() {
    if (typeof document === 'undefined') return;
    document.addEventListener(
      'keydown',
      (event) => {
        if (!event) return;
        const ui = state.ui;
        if (!ui || !ui.markBar || ui.markBar.hidden) return;
        if (ui.notebook && !ui.notebook.hidden) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          closeMarkBar();
        }
      },
      true
    );
    document.addEventListener(
      'pointerdown',
      (event) => {
        const ui = state.ui;
        if (!ui || !ui.markBar || ui.markBar.hidden) return;
        const target = event && event.target;
        if (target && ui.markBar.contains(target)) return;
        if (target && target.closest && target.closest('[data-anchor-mark],[data-anchor-mark-hit]')) return;
        closeMarkBar();
      },
      true
    );
  }

  // The Marks list is a transient overlay, like the note card and the Aa
  // panel: Escape, an outside pointerdown, or the Marks control again dismiss
  // it without leaving the book.
  function bindNotebookDismiss() {
    if (typeof document === 'undefined') return;
    document.addEventListener(
      'keydown',
      (event) => {
        if (!event) return;
        const ui = state.ui;
        if (!ui || !ui.notebook || ui.notebook.hidden) return;
        if (event.key === 'Tab') {
          if (window.__gutterA11y && window.__gutterA11y.trapTab(event, ui.notebook)) return;
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          setNotebookOpen(ui, false, true);
        }
      },
      true
    );
    document.addEventListener(
      'pointerdown',
      (event) => {
        const ui = state.ui;
        if (!ui || !ui.notebook || ui.notebook.hidden) return;
        const target = event && event.target;
        if (target && ui.notebook.contains(target)) return;
        if (target && target.closest && target.closest(`[${NOTEBOOK_TOGGLE_ATTR}]`)) return;
        // The Aa control and its panel are the transient chrome that opened
        // the list, not an outside click on the page.
        if (
          target &&
          target.closest &&
          (target.closest('.g-appearance') || target.closest('.g-panel'))
        ) {
          return;
        }
        setNotebookOpen(ui, false, false);
      },
      true
    );
  }

  function setNotice(ui, text) {
    if (ui && ui.notice) ui.notice.textContent = text || '';
  }

  function plural(n, one, many) {
    const count = Number(n) || 0;
    return `${count} ${count === 1 ? one : many}`;
  }

  function attachedNoteCount() {
    try {
      const anchor = window.__gutterAnchor;
      const notes = window.__gutterNotes;
      if (!anchor || !notes || typeof anchor.list !== 'function' || typeof notes.list !== 'function') return 0;
      const ids = new Set((anchor.list() || []).map((a) => a && a.id).filter(Boolean));
      return (notes.list() || []).filter(
        (n) => n && ids.has(n.annotationId) && String(n.text || '').trim()
      ).length;
    } catch {
      return 0;
    }
  }

  /** The most recently imported other edition with the same title. */
  function latestOtherEdition() {
    const lib = typeof globalThis !== 'undefined' ? globalThis.__gutterLibrary : null;
    const here = libraryRow(state.book);
    if (!lib || !here || !Array.isArray(lib.books)) return null;
    const same = lib.books.filter(
      (b) => b && b.sha256 && b.sha256 !== here.sha256 && b.title === here.title
    );
    same.sort((a, b) => String(b.imported_at || '').localeCompare(String(a.imported_at || '')));
    return same[0] || null;
  }

  async function carryFromPanel(ui) {
    const other = latestOtherEdition();
    if (!other) {
      setNotice(ui, 'No other edition of this book is on the shelf to carry from.');
      return;
    }
    setNotice(ui, 'Carrying marks…');
    try {
      const r = await api.carryFrom(other.sha256, state.book);
      if (!r || !r.ok) {
        setNotice(ui, `Carry refused: ${(r && r.reason) || 'unknown error'}`);
        return;
      }
      const s = r.summary || {};
      const n = r.carried || 0;
      setNotice(
        ui,
        `Carried ${n} ${n === 1 ? 'mark' : 'marks'}: ${s.exact || 0} exact, ${s.rebased || 0} rebased, ` +
          `${s.needs_review || 0} need review, ${s.unresolved || 0} unresolved.`
      );
      paint();
      const opened = ensureUi();
      if (opened && !opened.notebook.hidden) renderNotebook(opened);
    } catch (e) {
      setNotice(ui, `Carry failed: ${e && e.message ? e.message : String(e)}`);
    }
  }

  function downloadText(filename, mime, text) {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  async function exportNotebookFromPanel(ui) {
    try {
      setNotice(ui, 'Preparing export…');
      const r = await api.exportAnnotationSet(state.book, { notes: true });
      if (!r || !r.ok) {
        setNotice(ui, `Export refused: ${(r && r.reason) || 'unknown error'}`);
        return;
      }
      downloadText(
        `notebook-${String(state.book || 'book').slice(0, 12)}.json`,
        'application/json',
        JSON.stringify(r.set, null, 2)
      );
      const items = Array.isArray(r.set.items) ? r.set.items : [];
      const notes = items.filter((item) => {
        const text = bodyNoteText(item);
        return Boolean(text && text.trim());
      }).length;
      setNotice(
        ui,
        `This book's notebook is in one file: ${plural(items.length, 'mark', 'marks')} and ${plural(notes, 'note', 'notes')}.`
      );
    } catch (e) {
      setNotice(ui, `Export failed: ${e && e.message ? e.message : String(e)}`);
    }
  }

  async function exportMarkdownFromPanel(ui) {
    try {
      setNotice(ui, 'Preparing Markdown export…');
      const r = await api.exportMarkdown(state.book);
      if (!r || !r.ok) {
        setNotice(ui, `Export refused: ${(r && r.reason) || 'unknown error'}`);
        return;
      }
      downloadText(r.filename || 'notebook.md', 'text/markdown', r.text);
      setNotice(ui, 'Markdown export ready.');
    } catch (e) {
      setNotice(ui, `Export failed: ${e && e.message ? e.message : String(e)}`);
    }
  }

  async function importNotebookFile(ui, file) {
    if (!file) return;
    try {
      setNotice(ui, 'Checking import…');
      const text = await file.text();
      const r = await api.importAnnotationSet(text, { bookSha: state.book });
      if (!r || !r.ok) {
        setNotice(ui, `Import refused: ${(r && r.reason) || 'unknown error'}`);
        return;
      }
      paint();
      const opened = ensureUi();
      if (opened && !opened.notebook.hidden) renderNotebook(opened);
      const skipped = Array.isArray(r.skipped) ? r.skipped.filter(Boolean) : [];
      if (skipped.length) {
        const kinds = [...new Set(skipped)].join(', ') || 'payload';
        setNotice(
          ui,
          `Imported ${plural(r.imported || 0, 'mark', 'marks')}; skipped ${plural(skipped.length, 'unsupported payload', 'unsupported payloads')} (${kinds}). Audio/visual bodies are not supported as text marks.`
        );
      } else {
        const marks = typeof r.total === 'number' ? r.total : r.imported || 0;
        setNotice(
          ui,
          `This book's notebook now holds ${plural(marks, 'mark', 'marks')} and ${plural(attachedNoteCount(), 'note', 'notes')}.`
        );
      }
    } catch (e) {
      setNotice(ui, `Import failed: ${e && e.message ? e.message : String(e)}`);
    }
  }

  /**
   * The note editor and this panel are both transient popovers.  When the
   * person opens the panel, dismiss a half-open editor so it cannot sit over
   * the size and edition controls; the note layer itself is untouched.
   */
  function watchPanel() {
    const panel = H.panel && H.panel();
    if (!panel || typeof MutationObserver !== 'function') return;
    const dismissEditor = () => {
      const editor = document.querySelector('[data-note-editor-wrap]');
      if (editor && !editor.hidden) editor.hidden = true;
    };
    try {
      new MutationObserver(() => {
        if (!panel.hidden) dismissEditor();
      }).observe(panel, { attributes: true, attributeFilter: ['hidden'] });
    } catch {
      /* the panel still works without the coordination */
    }
  }

  function buildPanelControls(ui) {
    const panel = H.panel && H.panel();
    if (!panel) return;
    const container = panel.querySelector('.g-panel-own') || panel;
    const label = document.createElement('p');
    label.className = 'g-panel-label';
    label.textContent = 'Text size';
    const row = document.createElement('div');
    row.className = 'g-panel-row';
    const smaller = document.createElement('button');
    smaller.type = 'button';
    smaller.className = 'g-action';
    smaller.setAttribute('data-reading-size', 'smaller');
    smaller.setAttribute('aria-label', 'Smaller text');
    smaller.textContent = 'Smaller text';
    smaller.addEventListener('click', () => {
      api.setReading({ ...state.reading, size: state.reading.size - 2 });
    });
    const larger = document.createElement('button');
    larger.type = 'button';
    larger.className = 'g-action';
    larger.setAttribute('data-reading-size', 'larger');
    larger.setAttribute('aria-label', 'Larger text');
    larger.textContent = 'Larger text';
    larger.addEventListener('click', () => {
      api.setReading({ ...state.reading, size: state.reading.size + 2 });
    });
    row.append(smaller, larger);

    const marksLabel = document.createElement('p');
    marksLabel.className = 'g-panel-label';
    marksLabel.textContent = 'Notebook';
    const marksRow = document.createElement('div');
    marksRow.className = 'g-panel-row';
    const marks = document.createElement('button');
    marks.type = 'button';
    marks.className = 'g-action';
    marks.setAttribute('data-anchor-notebook-toggle', '');
    marks.setAttribute('aria-label', 'Marks and notes');
    marks.setAttribute('aria-expanded', 'false');
    marks.textContent = 'Marks';
    marks.addEventListener('click', () => {
      const live = state.ui;
      if (live && live.notebook && !live.notebook.hidden) {
        setNotebookOpen(live, false, false);
        closeAppearancePanel();
      } else {
        api.openNotebook();
      }
    });
    marksRow.append(marks);
    const marksHelp = document.createElement('p');
    marksHelp.className = 'g-pref-help';
    marksHelp.textContent =
      'Locked highlight mode marks each selection in the current colour and style. Drag a note to move it; arrow keys move it when focused.';
    marksHelp.style.cssText = 'margin:0 0 8px;color:var(--muted);font-size:0.72rem;font-style:italic;line-height:1.4';

    const editionsLabel = document.createElement('p');
    editionsLabel.className = 'g-panel-label';
    editionsLabel.textContent = 'Editions';
    const editionsRow = document.createElement('div');
    editionsRow.className = 'g-panel-row';
    const carry = document.createElement('button');
    carry.type = 'button';
    carry.className = 'g-action';
    carry.setAttribute('data-anchor-carry', '');
    carry.textContent = 'Carry marks';
    carry.addEventListener('click', () => {
      carryFromPanel(ui);
    });
    const exportSet = document.createElement('button');
    exportSet.type = 'button';
    exportSet.className = 'g-action';
    exportSet.setAttribute('data-anchor-export-set', '');
    exportSet.textContent = 'Export notebook';
    exportSet.addEventListener('click', () => {
      exportNotebookFromPanel(ui);
    });
    const exportMd = document.createElement('button');
    exportMd.type = 'button';
    exportMd.className = 'g-action';
    exportMd.setAttribute('data-anchor-export-markdown', '');
    exportMd.textContent = 'Export Markdown';
    exportMd.addEventListener('click', () => {
      exportMarkdownFromPanel(ui);
    });
    const importSet = document.createElement('label');
    importSet.className = 'g-action';
    importSet.setAttribute('data-anchor-import-set', '');
    importSet.setAttribute('role', 'button');
    importSet.setAttribute('tabindex', '0');
    importSet.setAttribute('aria-label', 'Import notebook');
    importSet.textContent = 'Import notebook';
    importSet.style.cursor = 'pointer';
    const importInput = document.createElement('input');
    importInput.type = 'file';
    importInput.accept = '.json,application/json';
    importInput.setAttribute('data-anchor-import-set-input', '');
    importInput.style.display = 'none';
    importSet.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      try {
        importInput.click();
      } catch {
        /* the file input remains reachable through the label */
      }
    });
    importInput.addEventListener('change', async (event) => {
      const file = event.target.files && event.target.files[0];
      try {
        await importNotebookFile(ui, file);
      } finally {
        event.target.value = '';
      }
    });
    importSet.append(importInput);
    editionsRow.append(carry, exportSet, exportMd, importSet);

    const notice = document.createElement('p');
    notice.setAttribute('data-anchor-notice', '');
    notice.setAttribute('role', 'status');
    notice.setAttribute('aria-live', 'polite');
    notice.style.cssText =
      'margin:0.5rem 0;color:var(--muted, #6b6053);font-family:inherit;font-size:0.72rem;line-height:1.45';

    container.append(label, row, marksLabel, marksRow, marksHelp, editionsLabel, editionsRow, notice);
    ui.panelControls = { smaller, larger, marks, carry, exportSet, exportMd, importSet, notice };
    ui.notice = notice;
  }

  function clearDomSelection() {
    try {
      if (typeof window !== 'undefined' && window.getSelection) window.getSelection().removeAllRanges();
    } catch {
      /* ignore */
    }
  }

  function pendingSelectionOrDom() {
    if (state.pendingSelection) return state.pendingSelection;
    const text = H.text && H.text();
    const sel = typeof window !== 'undefined' ? window.getSelection() : null;
    if (!text || !sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    let range;
    try {
      range = sel.getRangeAt(0);
    } catch {
      return null;
    }
    if (!text.contains(range.startContainer) && !text.contains(range.commonAncestorContainer)) return null;
    const map = renderMap();
    if (!map) return null;
    const selCanon = selectionToCanonical(map);
    if (!selCanon) return null;
    return { start: selCanon.start, end: selCanon.end };
  }

  function readingPageActive() {
    if (!state.chapterReady) return false;
    if (typeof document === 'undefined') return false;
    try {
      if (document.querySelector('.g-panel:not([hidden])')) return false;
      if (document.querySelector('[data-anchor-notebook]:not([hidden])')) return false;
      if (document.querySelector('[data-note-editor-wrap]:not([hidden])')) return false;
      const root = (H.root && H.root()) || document;
      const page = root.querySelector ? root.querySelector('.g-page-view') : null;
      if (page && page.hidden) return false;
    } catch {
      return false;
    }
    return true;
  }

  function createMarkFromPending(colour, style, opts = {}) {
    const useColour = isColour(colour) ? colour : state.pencil.colour;
    const useStyle = isStyle(style) ? style : state.pencil.style;
    const pending = pendingSelectionOrDom();
    if (!pending) return null;
    const loc = api.createLocator(pending.start, pending.end);
    if (!loc) return null;
    loc.colour = useColour;
    loc.mark_style = useStyle;
    loc.tags = [];
    loc.note_geometry = null;
    state.pencil.colour = useColour;
    state.pencil.style = useStyle;
    savePencil(state.pencil);
    updatePencilUi();
    hideAction();
    clearDomSelection();
    const openNote = opts && opts.openNote === true;
    const mark = api.add(loc, {
      onSuccess: () => announceText(openNote ? `Marked ${useColour}, ${useStyle}. Note editor opened.` : `Marked ${useColour}, ${useStyle}`),
    });
    if (openNote && mark && mark.id) {
      const show = () => {
        try {
          const notesApi = typeof window !== 'undefined' ? window.__gutterNotes : null;
          if (notesApi && typeof notesApi.openEditor === 'function') notesApi.openEditor(mark.id);
          else if (notesApi && typeof notesApi.showEditor === 'function') notesApi.showEditor(mark.id);
        } catch {
          /* the mark is saved; the note can be opened from its mark bar */
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(show));
      } else {
        setTimeout(show, 0);
      }
    }
    return mark;
  }

  function tryLockedMark() {
    if (!state.pencil.locked) return false;
    const ui = state.ui;
    if (!ui) return false;
    const text = H.text && H.text();
    const sel = typeof window !== 'undefined' ? window.getSelection() : null;
    if (!text || !sel || sel.isCollapsed || sel.rangeCount === 0) return false;
    const map = renderMap();
    if (!map) return false;
    let range;
    try {
      range = sel.getRangeAt(0);
    } catch {
      return false;
    }
    if (!text.contains(range.startContainer) && !text.contains(range.commonAncestorContainer)) return false;
    const selCanon = selectionToCanonical(map);
    if (!selCanon) return false;
    const key = `${selCanon.start}:${selCanon.end}`;
    if (state.lastLockedMark === key) return false;
    const loc = api.createLocator(selCanon.start, selCanon.end);
    if (!loc) return false;
    const colour = state.pencil.colour;
    const style = state.pencil.style;
    loc.colour = colour;
    loc.mark_style = style;
    loc.tags = [];
    loc.note_geometry = null;
    state.lastLockedMark = key;
    hideAction();
    clearDomSelection();
    const mark = api.add(loc, {
      onSuccess: () => announceText(`Marked ${colour}, ${style}`),
    });
    setTimeout(() => {
      if (state.lastLockedMark === key) state.lastLockedMark = '';
    }, 700);
    return Boolean(mark);
  }

  function bindSelection() {
    const endDrag = () => {
      if (!state.dragging) {
        return;
      }
      state.dragging = false;
      const skipLocked = state.uiClick || state.onMarkHit;
      state.uiClick = false;
      state.onMarkHit = false;
      // Chrome cancels the pointer stream when a native text-selection drag
      // begins; the selection is final a tick after the release.
      setTimeout(() => {
        if (!skipLocked && state.pencil.locked) {
          if (tryLockedMark()) return;
        }
        updateAction();
      }, 24);
    };
    document.addEventListener(
      'pointerdown',
      (event) => {
        const t = event.target;
        if (t && t.closest && t.closest(`[${ACTION_ATTR}]`)) return;
        state.uiClick = Boolean(
          t &&
            t.closest &&
            t.closest(
              '[data-anchor-mark-bar],[data-anchor-notebook],[data-anchor-mark],.g-panel,.g-appearance,.g-back,.g-folio,[data-note-card],[data-note-marker],[data-marginal-note]'
            )
        );
        // Any pointerdown outside the popover dismisses it, including shell
        // chrome (Aa trigger/panel, Marks sheet, mark bar) that should not
        // start a drag but must never leave a stale popover behind.
        hideAction();
        if (state.uiClick) return;
        state.onMarkHit = Boolean(t && t.closest && t.closest('[data-anchor-mark-hit]'));
        state.dragging = true;
      },
      true
    );
    for (const type of ['pointerup', 'pointercancel', 'mouseup']) {
      document.addEventListener(type, endDrag, true);
    }
    document.addEventListener('selectionchange', () => {
      if (state.dragging) {
        hideAction();
        return;
      }
      let sel = null;
      try {
        sel = window.getSelection();
      } catch {
        sel = null;
      }
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        hideAction();
        return;
      }
      scheduleAction();
    });
    document.addEventListener(
      'keydown',
      (event) => {
        if (!event) return;
        const ui = state.ui;
        const popoverOpen = Boolean(ui && ui.action && !ui.action.hidden);
        if (popoverOpen && event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          hideAction();
          return;
        }
        if (
          popoverOpen &&
          event.key === 'Tab' &&
          !(event.target && event.target.closest && event.target.closest(`[${ACTION_ATTR}]`))
        ) {
          const buttons = [...ui.action.querySelectorAll('button')].filter((b) => !b.disabled);
          if (buttons.length) {
            event.preventDefault();
            event.stopPropagation();
            const targetBtn = event.shiftKey ? buttons[buttons.length - 1] : buttons[0];
            if (targetBtn && typeof targetBtn.focus === 'function') targetBtn.focus();
          }
          return;
        }
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        const target = event.target;
        const tag = target && target.tagName ? String(target.tagName).toLowerCase() : '';
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || (target && target.isContentEditable)) return;
        if (event.key === 'h' || event.key === 'H' || event.key === 'n' || event.key === 'N') {
          const wantsNote = event.key === 'n' || event.key === 'N';
          if (!popoverOpen && (!readingPageActive() || !pendingSelectionOrDom())) return;
          event.preventDefault();
          event.stopPropagation();
          createMarkFromPending(
            state.pencil.colour,
            state.pencil.style,
            wantsNote ? { openNote: true } : undefined
          );
          return;
        }
        if (!popoverOpen) return;
        if (event.key >= '1' && event.key <= '6') {
          const colour = COLOURS[Number(event.key) - 1];
          if (colour) {
            event.preventDefault();
            event.stopPropagation();
            createMarkFromPending(colour, state.pencil.style);
          }
          return;
        }
        if (event.key === 'u' || event.key === 'U') {
          event.preventDefault();
          event.stopPropagation();
          createMarkFromPending(state.pencil.colour, 'underline');
          return;
        }
        if (event.key === 's' || event.key === 'S') {
          event.preventDefault();
          event.stopPropagation();
          createMarkFromPending(state.pencil.colour, 'strikethrough');
        }
      },
      true
    );
  }

  function bindTheme() {
    if (typeof MutationObserver !== 'function') return;
    const observer = new MutationObserver(() => paint());
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  function bindScroll() {
    const clip = H.clip && H.clip();
    if (!clip) return;
    clip.addEventListener(
      'scroll',
      () => {
        if ((H.mode && H.mode()) === 'scrolled') paint();
      },
      { passive: true }
    );
  }

  function scheduleAction() {
    if (state.actionTimer) return;
    state.actionTimer = setTimeout(() => {
      state.actionTimer = 0;
      updateAction();
    }, 0);
  }

  function hideAction() {
    const ui = state.ui;
    if (ui && !ui.action.hidden) ui.action.hidden = true;
    state.pendingSelection = null;
  }

  function rectsIntersect(a, b) {
    return !(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top);
  }

  function popoverPosition(uiRoot, rects) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const w = Math.max(44, uiRoot.offsetWidth || 220);
    const h = Math.max(44, uiRoot.offsetHeight || 88);
    const margin = 8;
    // Keep touch popovers clear of the native selection handles, which extend
    // below the selected line on Android.
    const gap = vw <= 780 ? 20 : 8;
    const visible = rects.filter((r) => r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw);
    const usable = visible.length ? visible : rects;
    if (!usable.length) return { left: margin, top: margin };
    const topMost = Math.min(...usable.map((r) => r.top));
    const bottomMost = Math.max(...usable.map((r) => r.bottom));
    const first = usable[0];
    const last = usable[usable.length - 1];
    const makeRect = (left, top) => {
      const l = clamp(left, margin, Math.max(margin, vw - w - margin));
      const t = clamp(top, margin, Math.max(margin, vh - h - margin));
      return { left: l, top: t, right: l + w, bottom: t + h };
    };
    const candidateFor = (anchor, side) => {
      if (side === 'below') {
        const left = anchor.left + anchor.width / 2 - w / 2;
        const top = anchor.bottom + gap;
        if (top + h > vh - margin) return null;
        return makeRect(left, top);
      }
      if (side === 'above') {
        const left = anchor.left + anchor.width / 2 - w / 2;
        const top = anchor.top - gap - h;
        if (top < margin) return null;
        return makeRect(left, top);
      }
      if (side === 'right') {
        const left = anchor.right + gap;
        const top = anchor.top;
        if (left + w > vw - margin) return null;
        return makeRect(left, top);
      }
      const left = anchor.left - gap - w;
      const top = anchor.top;
      if (left < margin) return null;
      return makeRect(left, top);
    };
    const candidates = [];
    for (const [anchor, side] of [
      [last, 'below'],
      [last, 'above'],
      [first, 'above'],
      [first, 'below'],
      [last, 'right'],
      [last, 'left'],
    ]) {
      const cand = candidateFor(anchor, side);
      if (cand) candidates.push(cand);
    }
    if (!candidates.length) {
      candidates.push(makeRect(last.left, last.bottom + gap));
      candidates.push(makeRect(last.left, last.top - gap - h));
    }
    let best = null;
    let bestScore = Infinity;
    for (const cand of candidates) {
      let overlap = 0;
      for (const r of usable) {
        const ix = Math.max(0, Math.min(cand.right, r.right) - Math.max(cand.left, r.left));
        const iy = Math.max(0, Math.min(cand.bottom, r.bottom) - Math.max(cand.top, r.top));
        overlap += ix * iy;
      }
      if (overlap === 0) return { left: cand.left, top: cand.top };
      const dx = cand.left - last.left;
      const dy = cand.top - bottomMost;
      const score = overlap * 1000 + Math.hypot(dx, dy);
      if (score < bestScore) {
        bestScore = score;
        best = cand;
      }
    }
    const chosen = best || candidates[0];
    return { left: chosen.left, top: chosen.top };
  }

  function updateAction() {
    const ui = state.ui;
    if (!ui || state.dragging) return hideAction();
    // The selection popover yields to the shell's own overlays: the Aa panel,
    // the Marks sheet, and an open mark bar all take precedence.
    try {
      if (state.markBarFor) return hideAction();
      if (document.querySelector('.g-panel:not([hidden])')) return hideAction();
      if (document.querySelector('[data-anchor-notebook]:not([hidden])')) return hideAction();
    } catch {
      /* keep the selection path working if a selector check fails */
    }
    const text = H.text && H.text();
    const sel = typeof window !== 'undefined' ? window.getSelection() : null;
    if (!text || !sel || sel.isCollapsed || sel.rangeCount === 0) {
      return hideAction();
    }
    let range;
    try {
      range = sel.getRangeAt(0);
    } catch {
      return hideAction();
    }
    if (!text.contains(range.startContainer) && !text.contains(range.commonAncestorContainer)) {
      return hideAction();
    }
    const map = renderMap();
    if (!map) return hideAction();
    const selCanon = selectionToCanonical(map);
    if (!selCanon) return hideAction();
    let rects = [];
    try {
      rects = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
    } catch {
      rects = [];
    }
    if (!rects.length) {
      const r = range.getBoundingClientRect();
      if (r && (r.width > 0.5 || r.height > 0.5)) rects = [r];
    }
    if (!rects.length) return hideAction();
    state.pendingSelection = { start: selCanon.start, end: selCanon.end };
    const uiRoot = ui.action;
    uiRoot.hidden = false;
    updatePencilUi();
    const pos = popoverPosition(uiRoot, rects);
    uiRoot.style.left = `${Math.round(pos.left)}px`;
    uiRoot.style.top = `${Math.round(pos.top)}px`;
  }

  function noteTextFor(annotationId) {
    try {
      const api = typeof window !== 'undefined' ? window.__gutterNotes : null;
      if (!api || typeof api.list !== 'function') return '';
      const found = (api.list() || []).find((n) => n && n.annotationId === annotationId);
      return found && typeof found.text === 'string' ? found.text : '';
    } catch {
      return '';
    }
  }

  // -------------------------------------------------------------- mark bar

  function closeMarkBar() {
    const ui = state.ui;
    state.markBarFor = null;
    if (ui && ui.markBar) ui.markBar.hidden = true;
  }

  function renderMarkBar(annotationId) {
    const ui = state.ui;
    if (!ui || !ui.markBar) return;
    const a = store.annotations.find((x) => x && x.id === annotationId);
    if (!a) {
      closeMarkBar();
      return;
    }
    const bar = ui.markBar;
    bar.textContent = '';
    const quote = document.createElement('p');
    quote.className = 'g-bar-quote';
    quote.textContent = `“${String(a.quote || '').slice(0, 140)}”`;
    bar.append(quote);

    const colourName = effectiveColour(a);
    const styleName = effectiveStyle(a);
    const colourRow = document.createElement('div');
    colourRow.className = 'g-sel-row g-sel-colours';
    colourRow.setAttribute('role', 'group');
    colourRow.setAttribute('aria-label', 'Mark colour');
    for (const colour of COLOURS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'g-sel-colour';
      btn.setAttribute('data-anchor-bar-colour', colour);
      btn.setAttribute('aria-label', `Set colour ${colour}`);
      btn.title = `Colour ${colour}`;
      btn.setAttribute('aria-pressed', colourName === colour ? 'true' : 'false');
      const dot = document.createElement('span');
      dot.style.background = COLOUR_PALETTE[colour].line;
      btn.append(dot);
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        api.setMarkColour(annotationId, colour);
        renderMarkBar(annotationId);
      });
      colourRow.append(btn);
    }
    bar.append(colourRow);

    const styleRow = document.createElement('div');
    styleRow.className = 'g-sel-row g-sel-styles';
    styleRow.setAttribute('role', 'group');
    styleRow.setAttribute('aria-label', 'Mark style');
    for (const style of ['solid', 'underline', 'strikethrough']) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'g-sel-style';
      btn.setAttribute('data-anchor-bar-style', style);
      btn.setAttribute('aria-label', `Set style ${styleLabel(style)}`);
      btn.setAttribute('aria-pressed', styleName === style ? 'true' : 'false');
      btn.textContent = styleLabel(style);
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        api.setMarkStyle(annotationId, style);
        renderMarkBar(annotationId);
      });
      styleRow.append(btn);
    }
    bar.append(styleRow);

    const actions = document.createElement('div');
    actions.className = 'g-bar-actions';
    const noteBtn = document.createElement('button');
    noteBtn.type = 'button';
    noteBtn.setAttribute('data-anchor-bar-note', '');
    const hasNote = Boolean(noteTextFor(annotationId));
    noteBtn.textContent = hasNote ? 'Edit note' : 'Add note';
    noteBtn.setAttribute('aria-label', hasNote ? 'Edit note' : 'Add note');
    noteBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      closeMarkBar();
      try {
        const notesApi = typeof window !== 'undefined' ? window.__gutterNotes : null;
        if (notesApi && typeof notesApi.openEditor === 'function') notesApi.openEditor(annotationId);
        else if (notesApi && typeof notesApi.showEditor === 'function') notesApi.showEditor(annotationId);
      } catch {
        /* the mark bar closes; the note surface remains the place to write */
      }
    });
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.setAttribute('data-anchor-bar-remove', '');
    removeBtn.setAttribute('data-anchor-remove', '');
    removeBtn.textContent = 'Remove';
    removeBtn.setAttribute('aria-label', 'Remove mark');
    removeBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      closeMarkBar();
      try {
        api.remove(annotationId);
      } catch {
        /* the next paint reflects the store */
      }
    });
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.setAttribute('data-anchor-bar-close', '');
    closeBtn.textContent = 'Close';
    closeBtn.setAttribute('aria-label', 'Close mark controls');
    closeBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      closeMarkBar();
    });
    actions.append(noteBtn, removeBtn, closeBtn);
    bar.append(actions);
  }

  function openMarkBar(annotationId, anchorRectOrAnnotation) {
    const ui = ensureUi();
    if (!ui || !ui.markBar) return;
    const a = store.annotations.find((x) => x && x.id === annotationId);
    if (!a) return;
    state.markBarFor = annotationId;
    renderMarkBar(annotationId);
    const bar = ui.markBar;
    bar.hidden = false;
    bar.style.maxWidth = '';
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    // Collect every painted line box of this mark, not just the first: a
    // wrapped mark paints several disjoint rectangles and the bar must avoid
    // all of them.
    const markBoxes = [];
    let anchor = null;
    try {
      const boxes = document.querySelectorAll(`[data-anchor-layer] [data-anchor-id="${annotationId}"]`);
      for (const box of boxes) {
        const r = box.getBoundingClientRect();
        if (r.width > 0.5 && r.height > 0.5) {
          markBoxes.push(r);
          if (!anchor) anchor = r;
        }
      }
    } catch {
      anchor = null;
    }
    if (!anchor && anchorRectOrAnnotation && anchorRectOrAnnotation.getBoundingClientRect) {
      anchor = anchorRectOrAnnotation.getBoundingClientRect();
      if (anchor && anchor.width > 0.5 && anchor.height > 0.5) markBoxes.push(anchor);
    }
    const markTop = markBoxes.length ? Math.min(...markBoxes.map((r) => r.top)) : anchor ? anchor.top : 0;
    const markBottom = markBoxes.length ? Math.max(...markBoxes.map((r) => r.bottom)) : anchor ? anchor.bottom : 0;
    const markLeft = markBoxes.length ? Math.min(...markBoxes.map((r) => r.left)) : anchor ? anchor.left : 8;
    const markRight = markBoxes.length ? Math.max(...markBoxes.map((r) => r.right)) : anchor ? anchor.right : 8;
    let pos = null;
    let clipRect = null;
    const inset = 8;
    try {
      const phone = typeof window.matchMedia === 'function' && window.matchMedia('(max-width:780px)').matches;
      const clipEl = H.clip && H.clip();
      if (clipEl) {
        try {
          const cr = clipEl.getBoundingClientRect();
          if (!phone) clipRect = cr;
        } catch {
          /* clipping rect unavailable */
        }
      }
      // Visible note cards/markers in the margin must never be painted over by
      // the bar for their own mark (or any mark).  Prefer shifting the bar
      // vertically past the card within the same outer-margin lane.
      const cards = [];
      try {
        for (const el of document.querySelectorAll('[data-marginal-note], [data-note-marker]')) {
          if (!el || el.hidden) continue;
          let hidden = false;
          try {
            const cs = getComputedStyle(el);
            hidden =
              !cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || Number(cs.opacity) === 0;
          } catch {
            hidden = false;
          }
          if (hidden) continue;
          const r = el.getBoundingClientRect();
          if (r.width > 0.5 && r.height > 0.5) cards.push(r);
        }
      } catch {
        /* no cards to avoid */
      }
      const hitsCard = (rect) => cards.some((c) => rectsIntersect(rect, c));
      const hitsMark = (rect) => markBoxes.some((m) => rectsIntersect(rect, m));
      const fits = (left, top, bw, bh, avoidClip) => {
        const rect = { left, top, right: left + bw, bottom: top + bh };
        if (rect.left < inset - 0.5 || rect.top < inset - 0.5 || rect.right > vw - inset + 0.5 || rect.bottom > vh - inset + 0.5) {
          return false;
        }
        if (hitsCard(rect)) return false;
        if (hitsMark(rect)) return false;
        if (avoidClip && clipRect && rectsIntersect(rect, clipRect)) return false;
        return true;
      };
      const verticalOptions = (baseTop, bh, left, bw, avoidClip) => {
        const out = [];
        const push = (t) => {
          const top = clamp(t, inset, Math.max(inset, vh - bh - inset));
          if (fits(left, top, bw, bh, avoidClip)) out.push({ left, top });
        };
        push(baseTop);
        for (const card of cards) {
          push(card.bottom + 8);
          push(card.top - 8 - bh);
        }
        return out;
      };
      let cardFallback = null;
      if (!phone && clipRect && anchor) {
        const clip = clipRect;
        const gap = 10;
        const leftLane = { left: inset, right: clip.left - gap };
        const rightLane = { left: clip.right + gap, right: vw - inset };
        leftLane.width = Math.max(0, leftLane.right - leftLane.left);
        rightLane.width = Math.max(0, rightLane.right - rightLane.left);
        const order =
          (markLeft + markRight) / 2 < (clip.left + clip.right) / 2 ? ['left', 'right'] : ['right', 'left'];
        const lanes = { left: leftLane, right: rightLane };
        for (const side of order) {
          const lane = lanes[side];
          if (!lane || lane.width < 160) continue;
          const naturalW = Math.max(120, bar.offsetWidth || 242);
          const bw = Math.min(naturalW, lane.width);
          if (bw < naturalW) bar.style.maxWidth = `${bw}px`;
          const actualW = Math.min(bw, Math.max(120, bar.offsetWidth || bw));
          const bh = Math.max(60, bar.offsetHeight || 150);
          const left = side === 'left' ? lane.right - actualW : lane.left;
          const baseTop = clamp(anchor.top - 8, inset, Math.max(inset, vh - bh - inset));
          const baseRect = { left, top: baseTop, right: left + actualW, bottom: baseTop + bh };
          if (rectsIntersect(baseRect, clip)) continue;
          const good = verticalOptions(baseTop, bh, left, actualW, true);
          if (good.length) {
            pos = good[0];
            break;
          }
          const cardPhase = verticalOptions(baseTop, bh, left, actualW, false);
          if (!cardFallback && cardPhase.length) cardFallback = cardPhase[0];
        }
      }
      if (!pos) {
        bar.style.maxWidth = '';
        const w = Math.max(120, bar.offsetWidth || 242);
        const h = Math.max(60, bar.offsetHeight || 150);
        for (const avoidClip of clipRect ? [true, false] : [false]) {
          const candidates = [];
          if (markBoxes.length) {
            const belowLeft = clamp(markLeft, inset, Math.max(inset, vw - w - inset));
            const aboveLeft = clamp(markLeft, inset, Math.max(inset, vw - w - inset));
            // Phone prefers below the bottom-most line or above the top-most.
            candidates.push({ left: belowLeft, top: markBottom + 8 });
            candidates.push({ left: aboveLeft, top: markTop - 8 - h });
            for (const mb of markBoxes) {
              const mbLeft = clamp(mb.left, inset, Math.max(inset, vw - w - inset));
              candidates.push({ left: mbLeft, top: mb.bottom + 8 });
              candidates.push({ left: mbLeft, top: mb.top - 8 - h });
              candidates.push({ left: clamp(mb.right + 8, inset, Math.max(inset, vw - w - inset)), top: mb.top });
            }
            for (const card of cards) {
              candidates.push({ left: belowLeft, top: card.bottom + 8 });
              candidates.push({ left: aboveLeft, top: card.top - 8 - h });
            }
          }
          candidates.push({ left: Math.max(inset, vw - w - 16), top: Math.max(inset, vh - h - 16) });
          for (const cand of candidates) {
            const left = clamp(cand.left, inset, Math.max(inset, vw - w - inset));
            const top = clamp(cand.top, inset, Math.max(inset, vh - h - inset));
            const rect = { left, top, right: left + w, bottom: top + h };
            if (hitsMark(rect)) continue;
            if (!fits(left, top, w, h, avoidClip)) continue;
            pos = { left, top };
            break;
          }
          if (pos) break;
        }
      }
      if (!pos && cardFallback) pos = cardFallback;
      if (!pos && clipRect && anchor) {
        // Last resort: keep the lane placement clear of cards even if it
        // must sit near the viewport edge.
        for (const side of ['left', 'right']) {
          const clip = clipRect;
          const gap = 10;
          const lane = side === 'left' ? { left: inset, right: clip.left - gap } : { left: clip.right + gap, right: vw - inset };
          const laneW = Math.max(0, lane.right - lane.left);
          if (laneW < 120) continue;
          const naturalW = Math.max(120, bar.offsetWidth || 242);
          const bw = Math.min(naturalW, laneW);
          if (bw < naturalW) bar.style.maxWidth = `${bw}px`;
          const actualW = bw;
          const bh = Math.max(60, bar.offsetHeight || 150);
          const left = side === 'left' ? lane.right - actualW : lane.left;
          for (const card of cards) {
            for (const t of [card.bottom + 8, card.top - 8 - bh]) {
              const top = clamp(t, inset, Math.max(inset, vh - bh - inset));
              if (fits(left, top, actualW, bh, false)) {
                pos = { left, top };
                break;
              }
            }
            if (pos) break;
          }
          if (pos) break;
        }
      }
    } catch {
      pos = null;
    }
    if (!pos) {
      bar.style.maxWidth = '';
      const w = Math.max(120, bar.offsetWidth || 242);
      const h = Math.max(60, bar.offsetHeight || 150);
      const candidates = [];
      if (markBoxes.length) {
        const below = { left: clamp(markLeft, 8, Math.max(8, vw - w - 8)), top: markBottom + 8 };
        const above = { left: clamp(markLeft, 8, Math.max(8, vw - w - 8)), top: markTop - 8 - h };
        if (below.top + h <= vh - 8) candidates.push(below);
        if (above.top >= 8) candidates.push(above);
        for (const mb of markBoxes) {
          const ml = clamp(mb.left, 8, Math.max(8, vw - w - 8));
          candidates.push({ left: ml, top: mb.bottom + 8 });
          candidates.push({ left: ml, top: mb.top - 8 - h });
          candidates.push({ left: clamp(mb.right + 8, 8, Math.max(8, vw - w - 8)), top: mb.top });
        }
      }
      candidates.push({ left: Math.max(8, vw - w - 16), top: Math.max(8, vh - h - 16) });
      let chosen = { left: 8, top: 8 };
      for (const cand of candidates) {
        const rect = { left: cand.left, top: cand.top, right: cand.left + w, bottom: cand.top + h };
        if (rect.left < 8 || rect.top < 8 || rect.right > vw - 8 || rect.bottom > vh - 8) continue;
        if (hitsMark(rect)) continue;
        if (clipRect && rectsIntersect(rect, clipRect)) continue;
        chosen = { left: rect.left, top: rect.top };
        break;
      }
      pos = chosen;
    }
    bar.style.left = `${Math.round(pos.left)}px`;
    bar.style.top = `${Math.round(pos.top)}px`;
    try {
      bar.focus({ preventScroll: true });
    } catch {
      /* the bar remains reachable with Tab */
    }
  }

  // -------------------------------------------------------------- Marks sheet

  function makeFilterGroup(ui, group, values, labelText, optionLabel) {
    const host = document.createElement('div');
    host.className = 'g-filter-group';
    host.setAttribute('data-anchor-filter-' + group, '');
    host.setAttribute('role', 'group');
    host.setAttribute('aria-label', `Filter by ${labelText}`);
    const label = document.createElement('span');
    label.className = 'g-filter-label';
    label.textContent = labelText;
    host.append(label);
    const current = state.filters[group] || 'all';
    for (const value of values) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'g-filter-chip';
      btn.setAttribute('data-value', value);
      btn.setAttribute('aria-pressed', current === value ? 'true' : 'false');
      const isColour = group === 'colour' && value !== 'all';
      btn.setAttribute('aria-label', `Filter by ${labelText} ${isColour ? value : optionLabel ? optionLabel(value) : value}`);
      if (isColour) {
        const sw = document.createElement('span');
        sw.className = 'g-filter-swatch';
        sw.style.background = COLOUR_PALETTE[value].line;
        btn.append(sw);
      }
      const text = document.createElement('span');
      text.textContent = optionLabel ? optionLabel(value) : value;
      btn.append(text);
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        state.filters[group] = value;
        for (const b of host.querySelectorAll('[data-value]')) {
          b.setAttribute('aria-pressed', b.getAttribute('data-value') === value ? 'true' : 'false');
        }
        renderEntries(ui);
      });
      host.append(btn);
    }
    return host;
  }

  function renderEntries(ui) {
    const host = ui && ui.entriesHost;
    if (!host) return;
    const model = notebookModel();
    const filters = state.filters;
    const all = model.items.map((item) => ({
      item,
      note: noteTextFor(item.id),
      colourLabel: colourLabel(item.colour),
      styleLabel: styleLabel(item.markStyle),
      tags: item.tags,
      statusText:
        item.status === 'needs_review'
          ? 'Needs review'
          : item.status === 'unresolved'
            ? 'Unresolved'
            : item.status === 'rebased'
              ? 'Rebased'
              : item.status === 'exact'
                ? 'Exact'
                : item.status,
    }));
    const q = String(filters.search || '').trim().toLowerCase();
    const filtered = all.filter(({ item, note, colourLabel: cL, styleLabel: sL, tags, statusText }) => {
      if (filters.colour && filters.colour !== 'all' && item.colour !== filters.colour) return false;
      if (filters.style && filters.style !== 'all' && item.markStyle !== filters.style) return false;
      if (filters.tag && filters.tag !== 'all' && !tags.includes(filters.tag)) return false;
      if (filters.status && filters.status !== 'all' && item.status !== filters.status) return false;
      if (q) {
        const hay = [item.quote, item.reason, note, tags.join(' '), cL, sL, statusText, item.status]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    host.textContent = '';
    if (!filtered.length) {
      const none = document.createElement('p');
      none.setAttribute('data-anchor-no-match', '');
      none.textContent = 'No marks match this filter or search. Adjust or clear the filters above.';
      host.append(none);
      return;
    }
    for (let index = 0; index < filtered.length; index += 1) {
      const { item, note, tags } = filtered[index];
      const entry = document.createElement('div');
      entry.setAttribute(ENTRY_ATTR, '');
      entry.setAttribute('data-status', item.status);
      entry.setAttribute('data-annotation-id', item.id);
      entry.className = 'g-marks-entry';

      const quote = document.createElement('p');
      quote.className = 'g-marks-quote';
      quote.textContent = `“${String(item.quote || '').slice(0, 200)}”`;
      entry.append(quote);

      const meta = document.createElement('div');
      meta.className = 'g-marks-entry-meta';
      const colourSpan = document.createElement('span');
      colourSpan.className = 'g-marks-colour';
      const swatch = document.createElement('span');
      swatch.className = 'g-marks-swatch';
      swatch.style.background = COLOUR_PALETTE[item.colour].line;
      colourSpan.append(swatch, document.createTextNode(colourLabel(item.colour)));
      const styleSpan = document.createElement('span');
      styleSpan.className = 'g-marks-style';
      styleSpan.textContent = styleLabel(item.markStyle);
      meta.append(colourSpan, styleSpan);
      if (tags.length) {
        const tagWrap = document.createElement('span');
        tagWrap.className = 'g-marks-tags';
        for (const tag of tags) {
          const tagEl = document.createElement('span');
          tagEl.setAttribute('data-anchor-tag', '');
          tagEl.textContent = tag;
          tagWrap.append(tagEl);
        }
        meta.append(tagWrap);
      }
      entry.append(meta);

      if (note) {
        const noteEl = document.createElement('p');
        noteEl.className = 'g-marks-note';
        noteEl.textContent = note;
        entry.append(noteEl);
      }

      const status = document.createElement('p');
      status.className =
        item.status === 'needs_review' || item.status === 'unresolved' ? 'g-marks-doubt' : 'g-marks-status';
      if (item.status === 'needs_review' || item.status === 'unresolved') {
        const label = item.status === 'needs_review' ? 'Needs review' : 'Unresolved';
        status.textContent = `${label}. ${(item.reason || 'the words could not be confirmed').replace(/^./, (c) => c.toUpperCase())}`;
      } else {
        status.textContent = `Status: ${item.status}`;
      }
      entry.append(status);

      const actions = document.createElement('div');
      actions.className = 'g-marks-actions';
      const editTags = document.createElement('button');
      editTags.type = 'button';
      editTags.setAttribute('data-anchor-edit-tags', '');
      editTags.setAttribute('aria-label', `Edit tags for mark ${index + 1}`);
      editTags.textContent = 'Edit tags';
      editTags.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        state.tagEditFor = item.id;
        renderEntries(ui);
        const input = ui.notebook.querySelector('[data-anchor-tag-input]');
        if (input && typeof input.focus === 'function') {
          try {
            input.focus({ preventScroll: true });
          } catch {
            /* ignore */
          }
        }
      });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'g-marks-remove';
      remove.setAttribute('data-anchor-remove', '');
      remove.setAttribute('aria-label', `Remove mark ${index + 1}`);
      remove.textContent = 'Remove';
      remove.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        try {
          api.remove(item.id);
        } catch {
          /* the next repaint still reflects the store */
        }
        const live = state.ui;
        if (live && live.notebook && !live.notebook.hidden) {
          renderNotebook(live);
          if (document.activeElement === document.body) focusMarks(live);
        }
        if (H.refreshNoteLayer) H.refreshNoteLayer();
      });
      actions.append(editTags, remove);
      entry.append(actions);

      if (state.tagEditFor === item.id) {
        const editWrap = document.createElement('div');
        editWrap.className = 'g-tag-edit';
        const input = document.createElement('input');
        input.type = 'text';
        input.setAttribute('data-anchor-tag-input', '');
        input.setAttribute('aria-label', 'Tags, comma separated');
        input.setAttribute('placeholder', 'tag-one, tag-two');
        input.value = tags.join(', ');
        const save = document.createElement('button');
        save.type = 'button';
        save.setAttribute('data-anchor-tag-save', '');
        save.setAttribute('aria-label', 'Save tags');
        save.textContent = 'Save tags';
        save.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          const parsed = parseTagInput(input.value);
          state.tagEditFor = null;
          updateAnnotation(item.id, { tags: parsed });
          const live = state.ui;
          if (live && live.notebook && !live.notebook.hidden) renderNotebook(live);
        });
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.setAttribute('data-anchor-tag-cancel', '');
        cancel.setAttribute('aria-label', 'Cancel tag editing');
        cancel.textContent = 'Cancel';
        cancel.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          state.tagEditFor = null;
          renderEntries(ui);
        });
        editWrap.append(input, save, cancel);
        entry.append(editWrap);
      }

      host.append(entry);
    }
  }

  function renderNotebook(ui) {
    const model = notebookModel();
    const box = ui.notebook;
    box.textContent = '';

    const head = document.createElement('div');
    head.className = 'g-marks-head';
    const title = document.createElement('h2');
    title.className = 'g-panel-label';
    title.textContent = 'Marks';
    head.append(title);
    box.append(head);

    const lock = document.createElement('button');
    lock.type = 'button';
    lock.className = 'g-filter-chip';
    lock.setAttribute('data-anchor-lock-toggle', '');
    lock.setAttribute('aria-pressed', state.pencil.locked ? 'true' : 'false');
    const lockLabel = `Highlight mode: ${colourLabel(state.pencil.colour)} · ${styleLabel(state.pencil.style)}`;
    lock.textContent = state.pencil.locked ? `Locked · ${lockLabel}` : lockLabel;
    lock.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      api.lockedMode(!state.pencil.locked);
    });
    box.append(lock);

    if (!model.items.length) {
      const empty = document.createElement('p');
      empty.className = 'g-marks-empty';
      empty.textContent = 'No marks in this book yet. Select words in the reading page, then choose a colour to mark them.';
      box.append(empty);
      ui.entriesHost = null;
      delete ui.notebook.dataset.hasMarks;
      return;
    }
    ui.notebook.dataset.hasMarks = '1';

    const hint = document.createElement('p');
    hint.className = 'g-marks-count';
    hint.textContent = 'Locked highlight mode marks each selection. Drag a note to move it; arrow keys move it when focused.';
    box.append(hint);

    const search = document.createElement('input');
    search.type = 'search';
    search.setAttribute('data-anchor-search', '');
    search.setAttribute('aria-label', 'Search marks');
    search.setAttribute('placeholder', 'Search marks');
    search.value = state.filters.search || '';
    search.addEventListener('input', () => {
      state.filters.search = search.value;
      renderEntries(ui);
    });
    box.append(search);

    const tagValues = ['all'];
    for (const item of model.items) {
      for (const tag of item.tags) if (!tagValues.includes(tag)) tagValues.push(tag);
    }
    const colourOptions = ['all', ...COLOURS];
    const styleOptions = ['all', ...STYLES];
    const statusOptions = ['all', 'needs_review', 'unresolved'];
    const opt = (v) => {
      if (v === 'all') return 'All';
      if (v === 'needs_review') return 'Needs review';
      if (v === 'unresolved') return 'Unresolved';
      return COLOUR_LABEL[v] || STYLE_LABEL[v] || v;
    };
    box.append(makeFilterGroup(ui, 'colour', colourOptions, 'Colour', opt));
    box.append(makeFilterGroup(ui, 'style', styleOptions, 'Style', opt));
    box.append(makeFilterGroup(ui, 'tag', tagValues, 'Tag', opt));
    box.append(makeFilterGroup(ui, 'status', statusOptions, 'Status', opt));

    const count = document.createElement('p');
    count.className = 'g-marks-count';
    count.setAttribute('data-anchor-count', '');
    count.textContent = `${model.items.length} ${model.items.length === 1 ? 'mark' : 'marks'}`;
    box.append(count);

    const host = document.createElement('div');
    host.setAttribute('data-anchor-entries', '');
    box.append(host);
    ui.entriesHost = host;
    renderEntries(ui);
  }

  api.refreshNotebook = function refreshNotebook() {
    const ui = state.ui;
    if (ui && ui.notebook && !ui.notebook.hidden) renderNotebook(ui);
    return notebookModel();
  };

  // ------------------------------------------------------------ page hooks

  async function onChapter(chapter, index) {
    state.chapterReady = false;
    state.chapter = chapter || null;
    state.index = Number.isInteger(index) ? index : 0;
    state.hash = chapterHash();
    const openUi = state.ui;
    if (openUi && openUi.notebook && !openUi.notebook.hidden) {
      setNotebookOpen(openUi, false, false);
    }
    await openForChapter();
    state.chapterReady = Boolean(state.chapter);
    ensureUi();
    paint();
  }

  function onLayout() {
    paint();
  }

  // ------------------------------------------------------------- the seam

  api.mount = function mount() {
    ensureUi();
    return api;
  };

  api.onChapter = async function hookChapter(chapter, index) {
    try {
      await onChapter(chapter, index);
    } catch {
      /* the seam must never break the page */
    }
  };
  api.onLayout = function hookLayout() {
    try {
      onLayout();
    } catch {
      /* the seam must never break the page */
    }
  };

  // Expose the documented surface.  The person's controls use the same code.
  if (typeof window !== 'undefined') window.__gutterAnchor = api;

  return api;
}
