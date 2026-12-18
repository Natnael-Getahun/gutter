// The reading page.
//
// One module owns the region inside #reader: the publisher-faithful rendered
// chapter, the Contents view built from the book's own nav/NCX, the quiet
// folio chrome (progress, bookmarks, search, history, Aa), pagination and
// continuous flow, themes and the anchor seam.  It is mounted once per
// document and re-fed chapters by the shell.

import './import-guard.js';
import { applyTheme, initialTheme, THEMES, readerCssReady } from './theme-boot.js';
import { createAnchorSeam } from './anchors.js';
import { readText, writeTextAtomic, readBytes } from '../../packages/store/opfs-store.js';
import { hyphenateWord } from './hyphenate.js';
import { readEpub } from '../../packages/epub/epub.js';
import { readNavigation, resolveEpubPath, splitEpubHref } from '../../packages/epub/nav.js';
import {
  makeResourceContext,
  releaseResourceContext,
  renderChapterDocument,
  renderFragmentDocument,
  buildSearchText,
  paragraphCanonical,
  rawSearchText,
} from './render.js';

const MODE_KEY = 'gutter.mode';
const READING_KEY = 'gutter.reading';
const BOOK_READING_KEY = 'gutter.reading.books';
const BOOKMARKS_KEY = 'gutter.bookmarks';
const READING_PREF_DIR = 'preferences';
const READING_PREF_NAME = 'reading.json';
const BOOK_READING_PREF_NAME = 'reading-books.json';
const BOOKMARKS_PREF_NAME = 'bookmarks.json';

const SERIF_STACK =
  "'Literata', 'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, " +
  "'Noto Serif', 'Noto Serif CJK SC', 'Noto Serif CJK JP', 'Noto Serif CJK KR', 'Noto Serif CJK TC', " +
  "'Noto Naskh Arabic', 'Noto Sans Hebrew', 'Noto Serif Devanagari', 'Noto Sans Ethiopic', serif";
const SANS_STACK =
  "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, " +
  "'Noto Sans', 'Noto Sans CJK SC', 'Noto Sans CJK JP', 'Noto Sans CJK KR', 'Noto Sans CJK TC', " +
  "'Noto Sans Arabic', 'Noto Sans Hebrew', 'Noto Sans Devanagari', 'Noto Sans Ethiopic', sans-serif";

const DEFAULT_PREFS = {
  size: 19,
  lineHeight: 1.6,
  family: 'book',
  measure: 66,
  margins: 'balanced',
  align: 'justify',
  hyphenation: false,
  updated_at: 0,
};

const DEFAULT_MODE = 'paginated';

function storedMode() {
  try {
    return localStorage.getItem(MODE_KEY) === 'scrolled' ? 'scrolled' : 'paginated';
  } catch {
    return DEFAULT_MODE;
  }
}

function nowMs() {
  return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
}

function clamp(n, lo, hi) {
  const v = Number(n);
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function cleanSpace(value) {
  return String(value == null ? '' : value)
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function div(cls) {
  const d = document.createElement('div');
  if (cls) d.className = cls;
  return d;
}

function button(cls, text) {
  const b = document.createElement('button');
  b.type = 'button';
  if (cls) b.className = cls;
  if (text != null) b.textContent = text;
  return b;
}

function normalizePrefs(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const family = r.family === 'serif' || r.family === 'sans' || r.family === 'book' ? r.family : 'book';
  const margins = r.margins === 'narrow' || r.margins === 'wide' || r.margins === 'balanced' ? r.margins : 'balanced';
  const align = r.align === 'left' || r.align === 'justify' ? r.align : 'justify';
  return {
    size: Number.isFinite(r.size) ? clamp(r.size, 12, 36) : DEFAULT_PREFS.size,
    lineHeight: Number.isFinite(r.lineHeight) ? clamp(r.lineHeight, 1.1, 2.6) : DEFAULT_PREFS.lineHeight,
    family,
    measure: Number.isFinite(r.measure) ? clamp(r.measure, 40, 96) : DEFAULT_PREFS.measure,
    margins,
    align,
    hyphenation: typeof r.hyphenation === 'boolean' ? r.hyphenation : DEFAULT_PREFS.hyphenation,
    updated_at: Number.isFinite(r.updated_at) ? r.updated_at : 0,
  };
}

function normalizeBookPrefs(raw) {
  const base = normalizePrefs(raw);
  const r = raw && typeof raw === 'object' ? raw : {};
  const out = { ...base };
  if (THEMES.includes(r.theme)) out.theme = r.theme;
  if (r.mode === 'paginated' || r.mode === 'scrolled') out.mode = r.mode;
  return out;
}

function readLocalJson(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeLocalJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* localStorage may be unavailable; the in-memory value still applies */
  }
}

function loadGlobalPrefs() {
  return normalizePrefs(readLocalJson(READING_KEY));
}

function loadBookPrefsMap() {
  const raw = readLocalJson(BOOK_READING_KEY);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [sha, value] of Object.entries(raw)) {
    if (typeof sha === 'string' && value && typeof value === 'object') out[sha] = normalizeBookPrefs({ ...DEFAULT_PREFS, ...value });
  }
  return out;
}

function loadBookmarksMap() {
  const raw = readLocalJson(BOOKMARKS_KEY);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [sha, list] of Object.entries(raw)) {
    if (Array.isArray(list)) out[sha] = list.filter((b) => b && typeof b === 'object' && b.id);
  }
  return out;
}

const st = {
  mounted: false,
  root: null,
  contentsView: null,
  contentsColumn: null,
  backButton: null,
  shelfBackLabel: 'Back to shelf',
  titleEl: null,
  contentsNote: null,
  tocError: null,
  toc: null,
  tocGroups: null,
  refusalBox: null,
  pageView: null,
  surface: null,
  clip: null,
  strip: null,
  text: null,
  progressFill: null,
  panel: null,
  themeButtons: new Map(),
  modeButtons: new Map(),
  modeButton: null,
  prefControls: null,
  book: null,
  onSelect: null,
  onShelf: null,
  onNavigate: null,
  chapter: null,
  anchorChapter: null,
  chapterIndex: 0,
  chapterTitle: '',
  pages: 1,
  page: 0,
  mode: storedMode(),
  panelTimer: null,
  panelReturnFocus: null,
  pageHeading: null,
  tocButtons: [],
  resizeTimer: null,
  ready: false,
  renderToken: 0,
  anchor: null,
  chapterEnd: null,
  hasPrev: false,
  hasNext: false,
  nextLabel: '',
  navLock: false,
  navGraceUntil: 0,
  gesture: null,
  readingReady: null,
  restoredLocator: null,
  forcedFraction: null,
  pinnedReading: null,
  readingAnchor: null,
  liveTextCache: null,
  updatingTimer: null,
  fontMissing: false,
  suppressHeadingFocus: false,
  progressSession: null,
  scrubCommitTimer: null,
  searchReturnFocus: null,
  _ignoreScroll: false,
  _ignoreScrollUntil: 0,
  _ignoreScrollTimer: null,
  resizePending: false,
  layoutWidth: 0,
  hyphenatedNodes: [],
  hyphenatedOriginal: null,
  currentFragment: '',
  tocData: { toc: [], landmarks: [], pageList: [], source: 'none' },
  tocDataLoaded: false,
  tocPromise: null,
  epubBook: null,
  epubPromise: null,
  bookCtx: null,
  bookCssText: '',
  bookStyleEl: null,
  blobUrls: [],
  renderWaiters: [],
  pendingNavigation: null,
  history: [],
  historyPos: -1,
  contentsOrigin: null,
  chapterPlaces: new Map(),
  panelLocked: false,
  globalPrefs: DEFAULT_PREFS,
  bookPrefs: {},
  scopeBook: false,
  bookmarksByBook: {},
  bookmarks: [],
  bookmarksPending: false,
  folio: null,
  folioHidden: false,
  readoutBtn: null,
  readoutChapter: null,
  readoutPct: null,
  readoutPage: null,
  readoutBusyEl: null,
  readoutBusy: null,
  readerLockOwner: '',
  readerLockElements: [],
  bookmarkToggle: null,
  bookmarksOpen: null,
  searchOpen: null,
  progressPopover: null,
  bookmarksSheet: null,
  searchPanel: null,
  footnotePopup: null,
  footnoteReturnEl: null,
  routeStatus: null,
  routeTimer: null,
  search: {
    query: '',
    scope: 'book',
    results: [],
    active: -1,
    generation: 0,
    busy: false,
    error: '',
    chapterCache: new Map(),
    otherClose: null,
  },
  lastAnnouncedPlace: '',
  announceTimer: null,
};

let fontsPromise = null;
let wakeTimer = null;

function announce(text) {
  try {
    if (typeof window !== 'undefined' && window.__gutterA11y && typeof window.__gutterA11y.announce === 'function') {
      window.__gutterA11y.announce(text);
      return;
    }
    const node = typeof document !== 'undefined' ? document.getElementById('sr-announce') : null;
    if (node) node.textContent = String(text == null ? '' : text);
  } catch {
    /* announcements never block reading */
  }
}

function targetIsProtected(target) {
  if (!target || !target.closest) return false;
  if (target.closest('button, a, input, textarea, select, label, [role="button"], [role="link"], [tabindex]')) return true;
  if (
    target.closest(
      '.g-panel, .g-folio, .g-toc, .g-search-panel, .g-footnote-popup, .g-bookmarks-sheet, .g-progress-popover, .g-route-status, [data-anchor-notebook], [data-anchor-action], [data-anchor-mark-bar], [data-anchor-mark], [data-anchor-mark-hit], [data-note-card], [data-note-editor-wrap], [data-note-marker], [data-marginal-note], [data-note-drag-handle]'
    )
  )
    return true;
  return false;
}

function elementVisible(el) {
  if (!el || el.hidden) return false;
  try {
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
  } catch {
    /* fall through to geometry */
  }
  const s = getComputedStyle(el);
  if (!s || s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) <= 0.05) return false;
  const r = el.getBoundingClientRect();
  return r.width > 1 && r.height > 1;
}

function transientOpen() {
  const list = [st.searchPanel, st.bookmarksSheet, st.progressPopover, st.footnotePopup];
  for (const el of list) if (el && !el.hidden) return true;
  if (st.panel && !st.panel.hidden) return true;
  const notebook = document.querySelector('[data-anchor-notebook]');
  if (notebook && elementVisible(notebook)) return true;
  const card = document.querySelector('[data-note-card]');
  if (card && elementVisible(card)) return true;
  const editor = document.querySelector('[data-note-editor-wrap]');
  if (editor && elementVisible(editor)) return true;
  return false;
}

function overlayOpen() {
  return transientOpen();
}

function notebookElement() {
  return typeof document !== 'undefined' ? document.querySelector('[data-anchor-notebook]') : null;
}

function notebookVisible() {
  const nb = notebookElement();
  return Boolean(nb && elementVisible(nb));
}

function noteEditorElement() {
  if (typeof document === 'undefined') return null;
  const wrap = document.querySelector('[data-note-editor-wrap]');
  if (!wrap || wrap.hidden) return null;
  return elementVisible(wrap) ? wrap : null;
}

function noteCardElement() {
  if (typeof document === 'undefined') return null;
  const card = document.querySelector('[data-note-card]');
  return card && elementVisible(card) ? card : null;
}

function closeNotebook(focusBack = true) {
  const nb = notebookElement();
  if (!nb || nb.hidden) return;
  // Release our supplementary folio/clip lock first so the controller's focus
  // return to the Marks button is not blocked by inert.
  if (st.readerLockOwner === 'reader-notebook') {
    unlockReaderBackgroundOwner('reader-notebook');
    st.readerLockOwner = '';
    st.readerLockElements = [];
  }
  if (typeof window !== 'undefined' && window.__gutterAnchor && typeof window.__gutterAnchor.closeNotebook === 'function') {
    try {
      window.__gutterAnchor.closeNotebook();
      restoreReaderBackgroundIfIdle();
      if (focusBack && st.marksOpen) {
        const active = document.activeElement;
        if (!active || active === document.body || nb.contains(active)) {
          try {
            st.marksOpen.focus({ preventScroll: true });
          } catch {
            /* focus stays where it is */
          }
        }
      }
      return;
    } catch {
      /* fall through to the direct close below */
    }
  }
  nb.hidden = true;
  const toggle = st.root && st.root.querySelector('[data-anchor-notebook-toggle]');
  if (toggle) toggle.setAttribute('aria-expanded', 'false');
  if (typeof window !== 'undefined' && window.__gutterA11y && typeof window.__gutterA11y.unlockBackground === 'function') {
    window.__gutterA11y.unlockBackground('marks');
  }
  restoreReaderBackgroundIfIdle();
}

function closeNoteSurfaces() {
  if (typeof document === 'undefined') return;
  const editorWrap = document.querySelector('[data-note-editor-wrap]');
  if (editorWrap && !editorWrap.hidden) {
    const editor = editorWrap.querySelector('[data-note-editor]');
    if (editor && typeof KeyboardEvent === 'function') {
      try {
        editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      } catch {
        /* the layer's own close path remains the fallback */
      }
    }
  }
  try {
    const notes = typeof window !== 'undefined' ? window.__gutterNotes : null;
    if (notes && typeof notes.close === 'function' && typeof notes.opened === 'function' && notes.opened()) notes.close();
  } catch {
    /* closing notes is best effort */
  }
  restoreReaderBackgroundIfIdle();
}

function readerBackgroundElements(includeMarginalia = true) {
  if (!st.root) return [];
  const els = [];
  const selectors = ['.g-back', '.g-clip', '.g-contents-view', '.g-folio', '.g-page-view'];
  if (includeMarginalia) selectors.push('[data-marginalia-layer]');
  for (const sel of selectors) {
    const node = st.root.querySelector(sel);
    if (node) els.push(node);
  }
  const skip = document.querySelector('.skip');
  if (skip) els.push(skip);
  return els;
}

function activeReaderLockKind() {
  if (!st.root || st.root.hidden) return '';
  if (notebookVisible()) return 'notebook';
  if (noteEditorElement() || noteCardElement()) return 'note';
  if (st.footnotePopup && !st.footnotePopup.hidden) return 'footnote';
  if (st.searchPanel && !st.searchPanel.hidden) return 'search';
  if (st.progressPopover && !st.progressPopover.hidden) return 'progress';
  if (st.bookmarksSheet && !st.bookmarksSheet.hidden) return 'bookmarks';
  if (st.panel && !st.panel.hidden) return 'aa';
  return '';
}

function lockOwnerForKind(kind) {
  if (kind === 'aa') return 'aa';
  if (kind === 'notebook') return 'reader-notebook';
  if (kind === 'note') return 'reader-note';
  return `reader-${kind}`;
}

function elementsHeldByOtherLocks(a11y, exceptOwner) {
  const held = new Set();
  const locks = a11y && a11y._locks;
  if (!locks || typeof locks.forEach !== 'function') return held;
  try {
    locks.forEach((list, owner) => {
      if (owner === exceptOwner || !Array.isArray(list)) return;
      for (const item of list) {
        if (item && item.el) held.add(item.el);
      }
    });
  } catch {
    /* helper without readable locks: only our own bookkeeping applies */
  }
  return held;
}

function unlockReaderBackgroundOwner(owner) {
  if (!owner) return;
  const a11y = typeof window !== 'undefined' ? window.__gutterA11y : null;
  if (a11y && typeof a11y.unlockBackground === 'function') {
    try {
      a11y.unlockBackground(owner);
      return;
    } catch {
      /* fall through to the direct restore */
    }
  }
  for (const el of st.readerLockElements || []) {
    if (!el) continue;
    if (el.inert) {
      try {
        el.inert = false;
      } catch {
        /* ignore */
      }
    }
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') el.removeAttribute('aria-hidden');
  }
}

// One shared transient-surface contract: while any transient (Aa, search,
// bookmarks, scrubber, footnote, marks notebook, note card/editor) is open,
// the reading background is inert and aria-hidden through the shared
// window.__gutterA11y lock/unlock helper.  Owners never overlap each other,
// and closing restores whatever previous state each element had.
function syncReaderBackgroundLock() {
  const a11y = typeof window !== 'undefined' ? window.__gutterA11y : null;
  const desiredKind = activeReaderLockKind();
  const desiredOwner = desiredKind ? lockOwnerForKind(desiredKind) : '';
  if (st.readerLockOwner && st.readerLockOwner !== desiredOwner) {
    unlockReaderBackgroundOwner(st.readerLockOwner);
    st.readerLockOwner = '';
    st.readerLockElements = [];
  }
  if (!desiredOwner) return;
  if (st.readerLockOwner === desiredOwner && st.readerLockElements && st.readerLockElements.length) return;
  const all = readerBackgroundElements(desiredKind !== 'note');
  const held = elementsHeldByOtherLocks(a11y, desiredOwner);
  const els = all.filter((el) => !held.has(el));
  if (!els.length) {
    st.readerLockOwner = desiredOwner;
    st.readerLockElements = [];
    return;
  }
  if (a11y && typeof a11y.lockBackground === 'function') {
    try {
      a11y.lockBackground(desiredOwner, els);
    } catch {
      for (const el of els) {
        el.inert = true;
        el.setAttribute('aria-hidden', 'true');
      }
    }
  } else {
    for (const el of els) {
      el.inert = true;
      el.setAttribute('aria-hidden', 'true');
    }
  }
  st.readerLockOwner = desiredOwner;
  st.readerLockElements = els;
}

function releaseNoteLockForFocus() {
  if (st.readerLockOwner !== 'reader-note') return;
  unlockReaderBackgroundOwner('reader-note');
  st.readerLockOwner = '';
  st.readerLockElements = [];
  setTimeout(() => {
    if (noteEditorElement() || noteCardElement()) restoreReaderBackgroundIfIdle();
  }, 0);
}

function restoreReaderBackgroundIfIdle() {
  if (!st.root || st.root.hidden) {
    if (st.readerLockOwner) unlockReaderBackgroundOwner(st.readerLockOwner);
    st.readerLockOwner = '';
    st.readerLockElements = [];
    return;
  }
  syncReaderBackgroundLock();
  if (activeReaderLockKind()) return;
  // Clear stale inert/aria-hidden from an earlier surface only when no
  // shared-helper lock (ours or another owner's) still holds the element.
  const a11y = typeof window !== 'undefined' ? window.__gutterA11y : null;
  const held = elementsHeldByOtherLocks(a11y, '');
  for (const el of readerBackgroundElements(true)) {
    if (!el || held.has(el)) continue;
    if (el.inert) {
      try {
        el.inert = false;
      } catch {
        /* ignore */
      }
    }
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') el.removeAttribute('aria-hidden');
  }
}

function selectionActive() {
  try {
    const sel = window.getSelection && window.getSelection();
    return Boolean(sel && sel.rangeCount && !sel.isCollapsed && String(sel).trim().length > 0);
  } catch {
    return false;
  }
}

function zoneForClientX(x) {
  if (!st.surface) return 'middle';
  const r = st.surface.getBoundingClientRect();
  if (!r.width) return 'middle';
  if (x < r.left + r.width / 3) return 'left';
  if (x > r.left + (r.width * 2) / 3) return 'right';
  return 'middle';
}

function ensureFonts() {
  if (!fontsPromise) {
    const load = () =>
      document.fonts && document.fonts.load ? document.fonts.load('400 19px "Literata"') : Promise.resolve();
    fontsPromise = Promise.resolve(readerCssReady)
      .then(load)
      .then(() => (document.fonts && document.fonts.ready ? document.fonts.ready : undefined))
      .catch(() => undefined);
  }
  return fontsPromise;
}

function awaitFontsBounded(ms = 500) {
  if (!document.fonts || !document.fonts.ready) return Promise.resolve();
  return Promise.race([
    document.fonts.ready.catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, ms)),
  ]);
}

function humanLabel(raw, index) {
  const s = cleanSpace(raw);
  if (!s) return `Chapter ${Number(index) + 1}`;
  if (/^[^\s]+[\\/][^\s]*$/.test(s)) return `Chapter ${Number(index) + 1}`;
  if (/\.(?:x?html?|xml|ncx|opf|css|js|mjs|svg|png|jpe?g|gif|webp|ttf|otf|woff2?)$/i.test(s)) return `Chapter ${Number(index) + 1}`;
  if (/^[0-9a-f]{16,}$/i.test(s)) return `Chapter ${Number(index) + 1}`;
  return s;
}

function spineOf() {
  return st.book && Array.isArray(st.book.spine) ? st.book.spine : [];
}

function chapterPath(index) {
  const entry = spineOf()[index];
  return entry && entry.href ? entry.href : '';
}

function spineIndexForPath(path) {
  const want = String(path || '').trim();
  if (!want) return -1;
  const spine = spineOf();
  for (let i = 0; i < spine.length; i++) {
    const href = String((spine[i] && spine[i].href) || '');
    if (href === want) return i;
  }
  let decoded = want;
  try {
    decoded = decodeURIComponent(want);
  } catch {
    /* literal */
  }
  for (let i = 0; i < spine.length; i++) {
    const href = String((spine[i] && spine[i].href) || '');
    if (href === decoded || href.toLowerCase() === decoded.toLowerCase()) return i;
  }
  return -1;
}

function chapterLabelFor(index) {
  if (index === st.chapterIndex && st.chapterTitle) return st.chapterTitle;
  const navLabel = findNavLabelForIndex(index);
  if (navLabel) return navLabel;
  const spine = spineOf()[index];
  if (!spine) return `Chapter ${Number(index) + 1}`;
  return humanLabel(spine.label, index);
}

function allTocNodes() {
  const out = [];
  const walk = (nodes) => {
    for (const n of nodes || []) {
      out.push(n);
      walk(n.children);
    }
  };
  walk(st.tocData.toc);
  walk(st.tocData.landmarks);
  walk(st.tocData.pageList);
  return out;
}

function findNavLabelForIndex(index) {
  const path = chapterPath(index);
  if (!path) return '';
  const walk = (nodes) => {
    for (const n of nodes || []) {
      if (n && n.path === path && !n.fragment) return n.label;
      const hit = walk(n && n.children);
      if (hit) return hit;
    }
    return '';
  };
  const fromToc = walk(st.tocData.toc);
  if (fromToc) return fromToc;
  const spine = spineOf()[index];
  return spine ? humanLabel(spine.label, index) : '';
}

function findNavNodeForFragment(index, fragment) {
  const want = String(fragment || '');
  if (!want) return null;
  const path = chapterPath(index);
  const matches = (n) => {
    if (!n || !n.fragment || n.fragment !== want) return false;
    if (n.path && path && n.path === path) return true;
    return n.path && spineIndexForPath(n.path) === index;
  };
  const walk = (nodes) => {
    for (const n of nodes || []) {
      if (matches(n)) return n;
      const hit = walk(n && n.children);
      if (hit) return hit;
    }
    return null;
  };
  return (
    walk(st.tocData && st.tocData.toc) ||
    walk(st.tocData && st.tocData.landmarks) ||
    walk(st.tocData && st.tocData.pageList) ||
    null
  );
}

function currentReadoutLabel() {
  const fragment = st.currentFragment || '';
  if (fragment) {
    const node = findNavNodeForFragment(st.chapterIndex, fragment);
    if (node && node.label) return node.label;
  }
  return chapterLabelFor(st.chapterIndex);
}

function fallbackToc(error) {
  const nodes = spineOf().map((s, i) => ({
    label: humanLabel(s && s.label, i),
    path: (s && s.href) || '',
    fragment: '',
    external: false,
    hidden: false,
    depth: 0,
    children: [],
    index: i,
  }));
  return { toc: nodes, landmarks: [], pageList: [], source: 'none', ...(error ? { error } : {}) };
}

// ------------------------------------------------------------- preferences

function currentBookSha() {
  return st.book && st.book.sha256 ? st.book.sha256 : '';
}

function currentOverride() {
  const sha = currentBookSha();
  return sha && st.bookPrefs[sha] ? st.bookPrefs[sha] : null;
}

function storedGlobalTheme() {
  try {
    const v = localStorage.getItem('gutter.theme');
    return THEMES.includes(v) ? v : 'light';
  } catch {
    return 'light';
  }
}

function effectiveTheme() {
  const override = currentOverride();
  if (override && THEMES.includes(override.theme)) return override.theme;
  return storedGlobalTheme();
}

function effectiveMode() {
  const override = currentOverride();
  if (override && (override.mode === 'scrolled' || override.mode === 'paginated')) return override.mode;
  return storedMode();
}

function effectivePrefs() {
  const override = currentOverride();
  return normalizePrefs({ ...st.globalPrefs, ...(override || {}) });
}

function syncEffectiveThemeAndMode() {
  const theme = effectiveTheme();
  applyTheme(theme, { persist: false });
  applyThemeButtons();
  const mode = effectiveMode();
  if (st.mode !== mode) {
    st.mode = mode;
    if (st.root) st.root.dataset.mode = st.mode;
    readingModeAnnounce();
    updateChapterEnd();
  } else {
    updateModeButtons();
  }
}

function applyEffectiveChrome(opts = {}) {
  const theme = effectiveTheme();
  const mode = effectiveMode();
  applyTheme(theme, { persist: false });
  applyThemeButtons();
  const change = () => {
    if (st.mode !== mode) {
      st.mode = mode;
      if (st.root) st.root.dataset.mode = st.mode;
      st.restoredLocator = null;
      st.pinnedReading = null;
      st.forcedFraction = null;
      if (st.strip) {
        st.strip.style.transition = 'none';
        st.strip.style.transform = 'translateX(0px)';
      }
      if (st.clip) st.clip.scrollTop = 0;
      readingModeAnnounce();
      updateChapterEnd();
    }
    applyReadingStyles();
    updateChapterEnd();
    if (st.pageView && !st.pageView.hidden && st.chapter) layout();
  };
  const live = st.pageView && !st.pageView.hidden && st.chapter && st.text && st.clip;
  if (opts.preserve !== false && live) preservePlaceAnd(change);
  else change();
  syncPrefControls();
  updateProgress();
  updateBookmarkState();
  updateScrubberIfOpen();
  scheduleShellSave();
}

function persistGlobalPrefs() {
  st.globalPrefs = normalizePrefs({ ...st.globalPrefs, updated_at: Date.now() });
  writeLocalJson(READING_KEY, st.globalPrefs);
  writeTextAtomic(
    READING_PREF_DIR,
    READING_PREF_NAME,
    JSON.stringify({ ...st.globalPrefs, schema_version: 2 })
  ).catch(() => {});
}

function persistBookPrefs() {
  writeLocalJson(BOOK_READING_KEY, st.bookPrefs);
  writeTextAtomic(
    READING_PREF_DIR,
    BOOK_READING_PREF_NAME,
    JSON.stringify({
      format: 'gutter-reading-books/1',
      schema_version: 2,
      updated_at: Date.now(),
      books: st.bookPrefs,
    })
  ).catch(() => {});
}

async function loadDurablePrefs() {
  try {
    const raw = await readText(READING_PREF_DIR, READING_PREF_NAME);
    if (raw) {
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = null;
      }
      if (parsed && typeof parsed === 'object') {
        const durable = normalizePrefs(parsed);
        if (!st.globalPrefs.updated_at || durable.updated_at > st.globalPrefs.updated_at) {
          st.globalPrefs = durable;
          writeLocalJson(READING_KEY, st.globalPrefs);
        }
      }
    }
  } catch {
    /* localStorage remains the normal path */
  }
  try {
    const raw = await readText(READING_PREF_DIR, BOOK_READING_PREF_NAME);
    if (raw) {
      const parsed = JSON.parse(raw);
      const books = parsed && parsed.books && typeof parsed.books === 'object' ? parsed.books : parsed;
      if (books && typeof books === 'object') {
        for (const [sha, value] of Object.entries(books)) {
          if (!sha || !value || typeof value !== 'object') continue;
          if (!st.bookPrefs[sha]) st.bookPrefs[sha] = normalizeBookPrefs({ ...DEFAULT_PREFS, ...value });
        }
      }
    }
  } catch {
    /* corrupt durable preferences leave the local choices in place */
  }
  try {
    const raw = await readText(READING_PREF_DIR, BOOKMARKS_PREF_NAME);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [sha, list] of Object.entries(parsed)) {
          if (!sha || !Array.isArray(list)) continue;
          if (!Object.prototype.hasOwnProperty.call(st.bookmarksByBook, sha)) {
            st.bookmarksByBook[sha] = list.filter((b) => b && typeof b === 'object' && b.id);
          }
        }
        const sha = currentBookSha();
        if (sha) syncCurrentBookmarks();
      }
    }
  } catch {
    /* best effort */
  }
  if (currentBookSha()) st.scopeBook = Boolean(currentOverride());
  syncEffectiveThemeAndMode();
  applyReadingStyles();
  refreshFontAvailability();
  if (st.chapter && st.pageView && !st.pageView.hidden) {
    preservePlaceAnd(() => layout());
  }
}

function overrideCss(prefs) {
  const rules = [];
  rules.push(`.g-book-body{display:block !important;visibility:visible !important;opacity:1 !important;}`);
  rules.push(`.g-book-body{font-size:${prefs.size}px !important;line-height:${prefs.lineHeight} !important;text-align:${prefs.align} !important;}`);
  if (prefs.family === 'serif' || prefs.family === 'sans') {
    const stack = prefs.family === 'sans' ? SANS_STACK : SERIF_STACK;
    rules.push(`.g-book-body,.g-book-body *{font-family:${stack} !important;}`);
  }
  rules.push(
    `.g-book-body p,.g-book-body li,.g-book-body blockquote,.g-book-body dd,.g-book-body dt,.g-book-body figcaption,.g-book-body td,.g-book-body th{` +
      `line-height:${prefs.lineHeight} !important;text-align:${prefs.align} !important;` +
      `hyphens:${prefs.hyphenation ? 'auto' : 'manual'} !important;-webkit-hyphens:${prefs.hyphenation ? 'auto' : 'manual'} !important;` +
      `}`
  );
  rules.push(`.g-book-body h1,.g-book-body h2,.g-book-body h3,.g-book-body h4,.g-book-body h5,.g-book-body h6{hyphens:manual !important;-webkit-hyphens:manual !important;}`);
  return rules.join('\n');
}

function restoreHyphenationDom() {
  if (!st.hyphenatedNodes || !st.hyphenatedNodes.length) return false;
  let changed = false;
  for (const node of st.hyphenatedNodes) {
    const original = st.hyphenatedOriginal ? st.hyphenatedOriginal.get(node) : null;
    if (original != null) {
      try {
        node.nodeValue = original;
        changed = true;
      } catch {
        /* ignore */
      }
    }
  }
  st.hyphenatedNodes = [];
  st.hyphenatedOriginal = null;
  if (changed) st.liveTextCache = null;
  return changed;
}

function applyHyphenationDom(enabled) {
  const wrapper = st.text && st.text.querySelector('.g-book-body');
  if (!wrapper) return;
  if (!enabled) {
    restoreHyphenationDom();
    return;
  }
  if (!st.hyphenatedOriginal) st.hyphenatedOriginal = new WeakMap();
  if (st.hyphenatedNodes.length && st.hyphenatedNodes[0] && !wrapper.contains(st.hyphenatedNodes[0])) {
    st.hyphenatedNodes = [];
  }
  const walker = document.createTreeWalker(wrapper, NodeFilter.SHOW_TEXT);
  let node;
  let changed = false;
  while ((node = walker.nextNode())) {
    if (st.hyphenatedOriginal.has(node)) continue;
    const parent = node.parentElement;
    if (!parent) continue;
    if (parent.closest('h1,h2,h3,h4,h5,h6,a,code,pre,kbd,samp,script,style,svg,math')) continue;
    const value = node.nodeValue || '';
    if (value.length < 10 || value.includes('\u00ad')) continue;
    const next = value.replace(/[A-Za-z]{10,}/g, (word) => hyphenateWord(word));
    if (next !== value) {
      st.hyphenatedOriginal.set(node, value);
      node.nodeValue = next;
      st.hyphenatedNodes.push(node);
      changed = true;
    }
  }
  if (changed) st.liveTextCache = null;
}

function applyReadingStyles() {
  if (!st.root) return;
  const prefs = effectivePrefs();
  applyHyphenationDom(prefs.hyphenation);
  st.root.style.fontSize = `${prefs.size}px`;
  st.root.style.setProperty('--g-measure', String(prefs.measure));
  st.root.dataset.margins = prefs.margins;
  st.root.dataset.align = prefs.align;
  st.root.dataset.hyphenation = prefs.hyphenation ? 'auto' : 'manual';
  if (st.bookStyleEl) {
    st.bookStyleEl.textContent = `${st.bookCssText}\n${overrideCss(prefs)}`;
  }
  if (st.text) {
    st.text.style.fontSize = '';
    st.text.style.lineHeight = '';
    st.text.style.fontFamily = '';
  }
  syncPrefControls();
}

function showUpdating() {
  // Preference changes reflow the page synchronously.  The Aa panel stays
  // still: a transient "Updating page…" row used to appear and disappear
  // inside the panel on every adjustment, shifting every control twice.
}

function finishUpdating() {
  // Kept as a no-op for callers; the panel has no transient layout row.
}

function setFontNotice(text) {
  const el = st.prefControls && st.prefControls.fontNotice;
  if (!el) return;
  if (text) {
    el.textContent = text;
    el.hidden = false;
  } else {
    el.textContent = '';
    el.hidden = true;
  }
}

async function refreshFontAvailability() {
  const prefs = effectivePrefs();
  if (prefs.family !== 'serif') {
    st.fontMissing = false;
    setFontNotice('');
    return;
  }
  let ok = false;
  try {
    if (document.fonts && typeof document.fonts.load === 'function') {
      const loaded = await Promise.race([
        document.fonts.load('400 19px "Literata"'),
        new Promise((resolve) => setTimeout(() => resolve([]), 1200)),
      ]);
      ok = Array.isArray(loaded) ? loaded.length > 0 : Boolean(loaded);
      if (ok && typeof document.fonts.check === 'function' && !document.fonts.check('400 19px "Literata"')) ok = false;
    }
  } catch {
    ok = false;
  }
  st.fontMissing = !ok;
  setFontNotice(ok ? '' : 'Literata is unavailable, so Gutter is using your system serif fallback instead.');
}

function setPrefs(patch, opts = {}) {
  const before = effectivePrefs();
  const next = normalizePrefs({ ...before, ...patch });
  const sha = currentBookSha();
  if (st.scopeBook && sha) {
    const prev = st.bookPrefs[sha] || { theme: effectiveTheme(), mode: effectiveMode() };
    st.bookPrefs[sha] = { ...prev, ...next, updated_at: Date.now() };
    persistBookPrefs();
  } else {
    st.globalPrefs = { ...next, updated_at: Date.now() };
    persistGlobalPrefs();
  }
  showUpdating();
  const change = () => {
    applyReadingStyles();
    layout();
  };
  if (opts.noPreserve) change();
  else preservePlaceAnd(change);
  updateBookmarkState();
  if (Object.prototype.hasOwnProperty.call(patch, 'family')) refreshFontAvailability();
  finishUpdating();
}

function resetPrefs() {
  showUpdating();
  const sha = currentBookSha();
  if (st.scopeBook && sha && st.bookPrefs[sha]) {
    // This-book scope returns to the shared settings, including their theme
    // and flow mode; the shared values themselves are untouched.
    delete st.bookPrefs[sha];
    persistBookPrefs();
    st.scopeBook = false;
  } else {
    st.globalPrefs = normalizePrefs({ ...DEFAULT_PREFS, updated_at: Date.now() });
    persistGlobalPrefs();
    applyTheme('light', { persist: true });
    try {
      localStorage.setItem(MODE_KEY, 'paginated');
    } catch {
      /* storage may be unavailable; the in-memory default still applies */
    }
  }
  applyEffectiveChrome();
  syncPrefControls();
  updateBookmarkState();
  refreshFontAvailability();
  finishUpdating();
}

function applyThemeButtons() {
  const current = document.documentElement.dataset.theme || initialTheme;
  for (const [name, b] of st.themeButtons) b.setAttribute('aria-pressed', name === current ? 'true' : 'false');
}

function setThemeChoice(name) {
  const theme = THEMES.includes(name) ? name : 'light';
  const sha = currentBookSha();
  if (st.scopeBook && sha && st.bookPrefs[sha]) {
    st.bookPrefs[sha] = { ...st.bookPrefs[sha], theme, updated_at: Date.now() };
    persistBookPrefs();
    applyTheme(theme, { persist: false });
  } else {
    applyTheme(theme, { persist: true });
  }
  applyThemeButtons();
  applyReadingStyles();
  syncPrefControls();
  updateProgress();
  updateBookmarkState();
}

function updateModeButtons() {
  for (const [name, b] of st.modeButtons) b.setAttribute('aria-pressed', name === st.mode ? 'true' : 'false');
}

function syncPrefControls() {
  if (!st.prefControls) return;
  const prefs = effectivePrefs();
  const set = (key, value) => {
    const el = st.prefControls[key];
    if (!el) return;
    if (el instanceof HTMLInputElement) {
      if (el.type === 'checkbox') el.checked = Boolean(value);
      else el.value = String(value);
      const out = st.prefControls[`${key}Out`];
      if (out) out.textContent = el.dataset.format === 'px' ? `${el.value} px` : el.dataset.format === 'line' ? Number(el.value).toFixed(2) : `${el.value} characters`;
    }
  };
  set('size', prefs.size);
  set('lineHeight', prefs.lineHeight);
  set('measure', prefs.measure);
  const pressed = (key, value) => {
    const buttons = st.prefControls[key];
    if (!Array.isArray(buttons)) return;
    for (const b of buttons) {
      const v = b.dataset.value || b.getAttribute('data-theme-choice') || '';
      b.setAttribute('aria-pressed', v === value ? 'true' : 'false');
    }
  };
  pressed('family', prefs.family);
  pressed('margins', prefs.margins);
  pressed('align', prefs.align);
  pressed('theme', document.documentElement.dataset.theme || initialTheme);
  pressed('mode', st.mode);
  if (st.prefControls.hyphenation) {
    const hy = st.prefControls.hyphenation;
    hy.setAttribute('aria-pressed', prefs.hyphenation ? 'true' : 'false');
    hy.textContent = prefs.hyphenation ? 'On, break long words' : 'Off, wrap whole words';
    hy.title = `Hyphenation is ${prefs.hyphenation ? 'on, long words may break at line ends' : 'off, words wrap whole'}`;
    hy.setAttribute('aria-description', 'Breaks long words at line ends when the page needs it; off keeps words whole.');
  }
  if (st.prefControls.bookToggle) {
    st.prefControls.bookToggle.setAttribute('aria-pressed', st.scopeBook ? 'true' : 'false');
    st.prefControls.bookToggle.textContent = st.scopeBook ? 'This book only: on' : 'This book only: off';
  }
  if (st.prefControls.bookScopeNote) {
    st.prefControls.bookScopeNote.textContent = st.scopeBook
      ? 'Changes are saved for this book only. Turn this off to return to your shared settings.'
      : 'Changes are saved as your shared settings. Turn this on to keep a different reading fit for this book.';
  }
}

// ------------------------------------------------------------- book loading

async function ensureBookEpub() {
  const sha = currentBookSha();
  if (!sha) return null;
  if (st.epubBook && st.epubBook.sha === sha) return st.epubBook;
  if (st.epubPromise && st.epubPromise.sha === sha) return st.epubPromise.promise;
  const promise = (async () => {
    const bytes = await readBytes('books', sha);
    if (!bytes) throw new Error('the stored book file is missing');
    const epub = await readEpub(bytes, { labels: false });
    let nav = { toc: [], landmarks: [], pageList: [], source: 'none', navHref: '' };
    try {
      nav = await readNavigation(epub);
    } catch {
      /* a broken navigation document leaves the fallback tree visible */
    }
    return { sha, bytes, epub, nav };
  })();
  st.epubPromise = { sha, promise };
  try {
    const loaded = await promise;
    if (currentBookSha() === sha) st.epubBook = loaded;
    return loaded;
  } finally {
    if (st.epubPromise && st.epubPromise.promise === promise) st.epubPromise = null;
  }
}

async function loadNavigationForBook(book) {
  const sha = book && book.sha256 ? book.sha256 : '';
  if (!sha) return;
  if (st.tocDataLoaded && st.tocData.bookSha === sha) return;
  try {
    const loaded = await ensureBookEpub();
    if (currentBookSha() !== sha) return;
    const nav = loaded && loaded.nav;
    if (nav && nav.toc && nav.toc.length) {
      st.tocData = { ...nav, bookSha: sha };
      if (!st.tocData.error) delete st.tocData.error;
      st.tocDataLoaded = true;
      renderTocTree();
      updateTocCurrent();
    } else {
      const error = nav && nav.error ? nav.error : null;
      st.tocData = { ...fallbackToc(error), bookSha: sha };
      st.tocDataLoaded = true;
      renderTocTree();
      updateTocCurrent();
    }
  } catch {
    if (currentBookSha() !== sha) return;
    st.tocData = {
      ...fallbackToc({ kind: 'nav', reason: 'the book’s navigation could not be read.' }),
      bookSha: sha,
    };
    st.tocDataLoaded = true;
    renderTocTree();
    updateTocCurrent();
  }
}

// ---------------------------------------------------------------- TOC view

function tocNodeButton(node, extraClass) {
  if (!node.href && (node.group || (node.children && node.children.length))) {
    const span = document.createElement('span');
    span.className = `g-toc-entry g-toc-group-label${extraClass ? ` ${extraClass}` : ''}`;
    span.textContent = node.label || 'Untitled';
    return span;
  }
  const b = button(`g-toc-entry${extraClass ? ` ${extraClass}` : ''}`, node.label || 'Untitled');
  b.setAttribute('data-path', node.path || '');
  b.setAttribute('data-fragment', node.fragment || '');
  const idx = node.index != null ? node.index : spineIndexForPath(node.path);
  if (idx >= 0) b.setAttribute('data-chapter-index', String(idx));
  if (node.hidden) {
    b.classList.add('g-toc-hidden');
    b.setAttribute('data-hidden-entry', '1');
  }
  if (node.external) {
    b.disabled = true;
    b.title = 'This entry points outside the book.';
  } else {
    b.addEventListener('click', () => {
      closePanel(false);
      closeTransient();
      navigateToTarget({ path: node.path, fragment: node.fragment, index: idx >= 0 ? idx : null, label: node.label });
    });
  }
  return b;
}

function renderTocList(nodes, parent, depth = 0) {
  for (const node of nodes || []) {
    const li = document.createElement('li');
    li.className = 'g-toc-item';
    if (node.hidden) li.classList.add('g-toc-item-hidden');
    li.setAttribute('data-depth', String(depth));
    const b = tocNodeButton(node);
    li.append(b);
    if (b.tagName === 'BUTTON') st.tocButtons.push(b);
    if (node.children && node.children.length) {
      const ol = document.createElement('ol');
      ol.className = 'g-toc-children';
      renderTocList(node.children, ol, depth + 1);
      li.append(ol);
    }
    parent.append(li);
  }
}

function renderTocTree() {
  if (!st.toc) return;
  st.toc.textContent = '';
  st.tocButtons = [];
  const data = st.tocData || fallbackToc();
  const tocNodes = data.toc && data.toc.length ? data.toc : fallbackToc().toc;
  renderTocList(tocNodes, st.toc, 0);
  if (st.tocGroups) {
    st.tocGroups.textContent = '';
    const addGroup = (title, nodes, cls) => {
      if (!nodes || !nodes.length) return;
      const section = document.createElement('section');
      section.className = `g-toc-group ${cls || ''}`.trim();
      const h = document.createElement('h2');
      h.className = 'g-toc-group-title';
      h.textContent = title;
      const list = document.createElement('ul');
      list.className = 'g-toc-group-list';
      for (const node of nodes) {
        const li = document.createElement('li');
        li.append(tocNodeButton(node, 'g-toc-group-entry'));
        list.append(li);
      }
      section.append(h, list);
      st.tocGroups.append(section);
    };
    addGroup('Landmarks', data.landmarks, 'g-toc-landmarks');
    addGroup('Page list', data.pageList, 'g-toc-pages');
  }
  if (st.tocError) {
    if (data.error) {
      st.tocError.hidden = false;
      st.tocError.textContent = '';
      const heading = document.createElement('h2');
      heading.className = 'g-toc-error-title';
      heading.textContent = 'Contents could not be read';
      const detail = document.createElement('p');
      detail.className = 'g-toc-error-detail';
      detail.textContent = `The book’s own navigation could not be read because ${data.error.reason || 'its navigation file is damaged or incomplete.'} Showing chapter labels read from the book’s pages instead.`;
      st.tocError.append(heading, detail);
    } else {
      st.tocError.hidden = true;
      st.tocError.textContent = '';
    }
  }
  if (st.contentsNote) {
    if (data.error) {
      st.contentsNote.textContent =
        'Navigation could not be read; this fallback list uses labels found in the book’s own chapter pages.';
    } else if (!data.source || data.source === 'none') {
      st.contentsNote.textContent = 'This book has no navigation document; showing its chapters in reading order.';
    } else {
      st.contentsNote.textContent = 'Choose a chapter to begin reading.';
    }
  }
}

function updateTocCurrent() {
  let marked = false;
  const sameChapter = [];
  for (const b of st.tocButtons) {
    if (!b) continue;
    const idx = Number(b.getAttribute('data-chapter-index'));
    if (Number.isInteger(idx) && idx === st.chapterIndex) {
      sameChapter.push(b);
      if (b.getAttribute('data-fragment') === (st.currentFragment || '')) {
        if (!marked) {
          b.setAttribute('aria-current', 'true');
          marked = true;
        } else b.removeAttribute('aria-current');
      } else b.removeAttribute('aria-current');
    } else b.removeAttribute('aria-current');
  }
  if (!marked && sameChapter.length) {
    const exact = sameChapter.find((b) => !b.getAttribute('data-fragment'));
    (exact || sameChapter[0]).setAttribute('aria-current', 'true');
  }
}

// --------------------------------------------------------------- chapter load

function resolvePathForNode(node) {
  if (!node) return '';
  return node.path || '';
}

function currentChapterPath() {
  return (st.chapter && st.chapter.spine && st.chapter.spine.href) || chapterPath(st.chapterIndex) || '';
}

function getLiveSearchText() {
  const wrapper = st.text && st.text.querySelector('.g-book-body');
  if (!wrapper) return { wrapper: null, text: '', map: [] };
  if (st.liveTextCache && st.liveTextCache.wrapper === wrapper) return st.liveTextCache;
  const built = buildSearchText(wrapper);
  st.liveTextCache = { wrapper, text: built.text, map: built.map };
  return st.liveTextCache;
}

function visiblePageBox() {
  const clip = st.clip;
  if (!clip) return null;
  const c = clip.getBoundingClientRect();
  if (!c.width || !c.height) return null;
  if (st.mode === 'paginated' && st.strip) {
    const m = measurePx();
    if (!m) return null;
    const sr = st.strip.getBoundingClientRect();
    const left = sr.left + st.page * m;
    return {
      left,
      right: left + m,
      top: c.top,
      bottom: c.bottom,
      clip: c,
      column: st.page,
      measure: m,
      stripLeft: sr.left,
    };
  }
  return { left: c.left, right: c.right, top: c.top, bottom: c.bottom, clip: c, column: null, measure: 0, stripLeft: 0 };
}

function visibleTextPriority(node, wrapper) {
  const parent = node && node.parentElement;
  if (!parent || !wrapper || !wrapper.contains(parent)) return 3;
  if (parent.closest('figcaption, caption')) return 2;
  if (parent.closest('h1, h2, h3, h4, h5, h6')) return 2;
  if (parent.closest('p, li, blockquote, dd, dt')) return 0;
  if (parent.closest('td, th, pre')) return 1;
  return 3;
}

function visibleTextPoint() {
  const wrapper = st.text && st.text.querySelector('.g-book-body');
  const box = visiblePageBox();
  if (!wrapper || !box) return null;
  // The Aa/search/bookmark surfaces mark the reading page inert while open.
  // Temporarily release inert on the whole ancestor chain so hit-testing and
  // caret queries see the book page, not a stale or panel element.
  const changedInert = [];
  let anc = wrapper;
  while (anc && anc !== document.documentElement && anc !== document.body) {
    if (anc.inert === true) {
      try {
        anc.inert = false;
        changedInert.push(anc);
      } catch {
        /* ignore */
      }
    }
    anc = anc.parentElement;
  }
  const pointFor = (node, value) => {
    let offset = -1;
    if (st.mode === 'paginated' && box.measure && st.strip) {
      // Find the first character of this node in the requested column by
      // geometry alone.  Column index is monotonic in reading order even
      // when a paragraph spans pages, and geometry does not depend on
      // hit-testing an inert/aria-hidden or temporarily transformed page.
      const sr = st.strip.getBoundingClientRect();
      const m = box.measure;
      const colOf = (i) => {
        const r = document.createRange();
        try {
          r.setStart(node, i);
          r.setEnd(node, Math.min(value.length, i + 1));
        } catch {
          return -1;
        }
        const rr = r.getBoundingClientRect();
        if (!rr || !rr.width) return -1;
        return Math.floor((rr.left - sr.left) / m + 1e-4);
      };
      let lo = 0;
      let hi = value.length - 1;
      let ans = value.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const col = colOf(mid);
        if (col >= st.page) {
          ans = mid;
          hi = mid - 1;
        } else {
          lo = mid + 1;
        }
      }
      offset = ans;
    } else {
      // Scrolled flow: find the first character whose box intersects the
      // reading clip.  Text lines are monotonic in the vertical direction.
      const charRect = (i) => {
        const r = document.createRange();
        try {
          r.setStart(node, i);
          r.setEnd(node, Math.min(value.length, i + 1));
        } catch {
          return null;
        }
        return r.getBoundingClientRect();
      };
      let lo = 0;
      let hi = value.length - 1;
      let ans = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const rr = charRect(mid);
        if (!rr || !rr.width) {
          lo = mid + 1;
          continue;
        }
        if (rr.bottom <= box.top + 0.2) lo = mid + 1;
        else if (rr.top >= box.bottom - 0.2) hi = mid - 1;
        else {
          ans = mid;
          hi = mid - 1;
        }
      }
      if (ans >= 0) offset = ans;
      else {
        offset = 0;
        for (let i = 0; i < value.length; i++) {
          const rr = charRect(i);
          if (
            rr &&
            rr.width > 0.1 &&
            rr.height > 0.1 &&
            rr.right > box.left + 0.2 &&
            rr.left < box.right - 0.2 &&
            rr.bottom > box.top + 0.2 &&
            rr.top < box.bottom - 0.2
          ) {
            offset = i;
            break;
          }
        }
      }
    }
    offset = clamp(offset, 0, Math.max(0, value.length - 1));
    while (offset < value.length && (/\s/.test(value[offset]) || value[offset] === '\u00ad')) offset++;
    if (offset >= value.length) offset = Math.max(0, value.length - 1);
    return { node, offset };
  };
  try {
    const walker = document.createTreeWalker(wrapper, NodeFilter.SHOW_TEXT);
    let node;
    let fallback = null;
    while ((node = walker.nextNode())) {
      const value = node.nodeValue || '';
      if (!value.trim()) continue;
      const parent = node.parentElement;
      if (!parent) continue;
      if (parent.closest('script,style')) continue;
      const hiddenHost = parent.closest('[hidden],[aria-hidden="true"]');
      if (hiddenHost && wrapper.contains(hiddenHost)) continue;
      let pcs = null;
      try {
        pcs = getComputedStyle(parent);
      } catch {
        pcs = null;
      }
      if (
        pcs &&
        (pcs.display === 'none' ||
          pcs.visibility === 'hidden' ||
          pcs.visibility === 'collapse' ||
          Number(pcs.opacity) === 0)
      ) {
        continue;
      }
      let rects = [];
      try {
        const r = document.createRange();
        r.selectNodeContents(node);
        rects = [...r.getClientRects()];
      } catch {
        continue;
      }
      const visible = rects.filter(
        (rr) =>
          rr.width > 0.5 &&
          rr.height > 0.5 &&
          rr.right > box.left + 0.2 &&
          rr.left < box.right - 0.2 &&
          rr.bottom > box.top + 0.2 &&
          rr.top < box.bottom - 0.2
      );
      if (!visible.length) continue;
      const priority = visibleTextPriority(node, wrapper);
      // The reading sentence the person is looking at is prose, not a
      // figure caption or heading that merely sits above it.  Return the
      // first visible prose text in reading order; keep the first visible
      // text of any kind as a fallback for image-only/caption-only pages.
      if (priority === 0) return pointFor(node, value);
      if (!fallback || priority < fallback.priority) {
        fallback = { node, value, priority };
      }
    }
    if (fallback) return pointFor(fallback.node, fallback.value);
    return null;
  } finally {
    for (const el of changedInert) {
      try {
        el.inert = true;
      } catch {
        /* ignore */
      }
    }
  }
}

const CONTENT_ELEMENT_SELECTOR =
  'img, svg, math, table, pre, figure, hr, .g-table-scroll, .g-pre-scroll, video, audio, canvas, object, picture, blockquote';

function contentElements(wrapper) {
  if (!wrapper || !wrapper.querySelectorAll) return [];
  return Array.from(wrapper.querySelectorAll(CONTENT_ELEMENT_SELECTOR));
}

function visibleContentPoint() {
  const wrapper = st.text && st.text.querySelector('.g-book-body');
  const box = visiblePageBox();
  if (!wrapper || !box) return null;
  const els = contentElements(wrapper);
  let best = null;
  let bestArea = 0;
  for (const el of els) {
    if (!el || (el.closest && el.closest('script,style,head,[hidden]'))) continue;
    let style = null;
    try {
      style = getComputedStyle(el);
    } catch {
      style = null;
    }
    if (style && (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) <= 0.05)) continue;
    let r = null;
    try {
      r = el.getBoundingClientRect();
    } catch {
      r = null;
    }
    if (!r || r.width <= 1 || r.height <= 1) continue;
    const ix = Math.min(r.right, box.right) - Math.max(r.left, box.left);
    const iy = Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top);
    if (ix <= 0.5 || iy <= 0.5) continue;
    const area = ix * iy;
    if (area > bestArea + 0.5) {
      bestArea = area;
      best = el;
    }
  }
  if (!best) return null;
  const list = contentElements(wrapper);
  const index = list.indexOf(best);
  return { kind: 'content', el: best, elIndex: index >= 0 ? index : null };
}

function builtIndexForElement(built, el) {
  if (!built || !built.map || !built.map.length || !el) return -1;
  for (let i = 0; i < built.map.length; i++) {
    const m = built.map[i];
    if (!m || !m.node) continue;
    try {
      if (m.node === el || (el.contains && el.contains(m.node))) return i;
      if (el.compareDocumentPosition(m.node) & Node.DOCUMENT_POSITION_FOLLOWING) return i;
    } catch {
      /* keep scanning */
    }
  }
  for (let i = built.map.length - 1; i >= 0; i--) {
    if (built.map[i] && built.map[i].node) return i;
  }
  return -1;
}

function builtIndexForPoint(built, point) {
  if (!built || !point) return -1;
  let sameNodeFallback = -1;
  for (let i = 0; i < built.map.length; i++) {
    const m = built.map[i];
    if (!m) continue;
    if (m.node === point.node) {
      if (sameNodeFallback < 0) sameNodeFallback = i;
      if (m.offset >= point.offset) return i;
    }
  }
  if (sameNodeFallback >= 0) return sameNodeFallback;
  // The caret can sit on a whitespace text node; choose the next mapped
  // character in document order rather than guessing a page fraction.
  try {
    for (let i = 0; i < built.map.length; i++) {
      const m = built.map[i];
      if (!m || !m.node) continue;
      if (point.node.compareDocumentPosition(m.node) & Node.DOCUMENT_POSITION_FOLLOWING) return i;
    }
  } catch {
    /* ignore */
  }
  return built.map.length ? Math.max(0, built.map.length - 1) : -1;
}

function builtOffsetForQuote(built, quote) {
  if (!built || !built.text || !quote) return -1;
  const q = cleanSpace(quote).slice(0, 60);
  if (!q) return -1;
  return built.text.indexOf(q);
}

function paragraphOffsetForPoint(node, offset) {
  const wrapper = st.text && st.text.querySelector('.g-book-body');
  if (!wrapper || !node) return 0;
  const ps = Array.from(wrapper.querySelectorAll('p'));
  let global = 0;
  let firstFollowing = null;
  const visibleLen = (text, upto) => {
    const s = String(text || '');
    const limit = upto == null ? s.length : Math.min(upto, s.length);
    let n = 0;
    for (let j = 0; j < limit; j++) if (s[j] !== '\u00ad') n++;
    return n;
  };
  for (let i = 0; i < ps.length; i++) {
    const p = ps[i];
    if (p.contains(node)) {
      let local = 0;
      let found = false;
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = walker.nextNode())) {
        if (n === node) {
          local += visibleLen(n.nodeValue, offset);
          found = true;
          break;
        }
        local += visibleLen(n.nodeValue);
      }
      if (!found) local = 0;
      return global + local;
    }
    try {
      if (firstFollowing == null && node.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING) {
        firstFollowing = global;
      }
    } catch {
      /* ignore */
    }
    global += String(p.textContent || '').replace(/\u00ad/g, '').length + 1;
  }
  return firstFollowing != null ? firstFollowing : Math.max(0, global - 1);
}

function makeReaderLocator(start, end, builtText) {
  const text = String((st.anchorChapter && st.anchorChapter.text) || '');
  if (!text) return null;
  const s = clamp(Math.trunc(start), 0, Math.max(0, text.length - 1));
  const e = clamp(Math.trunc(end), s, text.length);
  return {
    v: 1,
    id: 'position',
    chapter_hash: chapterHash(),
    spine_index: st.chapterIndex,
    char_start: s,
    char_end: e,
    quote: text.slice(s, e),
    prefix: text.slice(Math.max(0, s - 32), s),
    suffix: text.slice(e, Math.min(text.length, e + 32)),
    created: new Date().toISOString(),
    updated: new Date().toISOString(),
    status: 'stored',
  };
}

function captureReadingAnchor(opts = {}) {
  const built = getLiveSearchText();
  if (!built || !built.text.length) return null;
  const stored =
    st.readingAnchor && st.readingAnchor.chapterIndex === st.chapterIndex ? st.readingAnchor : null;
  if (opts.useStored && stored) return { ...stored };
  const textPoint = visibleTextPoint();
  const contentPoint = textPoint ? null : visibleContentPoint();
  let contentIndex = null;
  let idx = textPoint ? builtIndexForPoint(built, textPoint) : -1;
  if (idx < 0 && contentPoint) {
    idx = builtIndexForElement(built, contentPoint.el);
    contentIndex = contentPoint.elIndex;
  }
  if (idx < 0) {
    if (st.pinnedReading && st.pinnedReading.chapterIndex === st.chapterIndex) idx = st.pinnedReading.offset;
    else if (stored) idx = stored.offset;
    else if (st.mode === 'paginated' && st.pages > 1) idx = Math.round((st.page / (st.pages - 1)) * Math.max(0, built.text.length - 1));
    else if (st.clip && st.clip.scrollHeight > st.clip.clientHeight) {
      idx = Math.round((st.clip.scrollTop / (st.clip.scrollHeight - st.clip.clientHeight)) * Math.max(0, built.text.length - 1));
    } else idx = 0;
  }
  idx = clamp(idx, 0, Math.max(0, built.text.length - 1));
  let point = textPoint;
  if (!point && idx >= 0) {
    const m = built.map[idx];
    if (m && m.node) point = { node: m.node, offset: m.offset };
  }
  let pStart = 0;
  let pEnd = 0;
  const canonicalLen = st.anchorChapter && st.anchorChapter.text ? st.anchorChapter.text.length : 0;
  if (textPoint) {
    pStart = paragraphOffsetForPoint(textPoint.node, textPoint.offset);
    pEnd = Math.min(canonicalLen > 0 ? canonicalLen : pStart + 64, pStart + 64);
  } else if (point) {
    pStart = paragraphOffsetForPoint(point.node, point.offset);
    pEnd = Math.min(canonicalLen > 0 ? canonicalLen : pStart + 64, pStart + 64);
  } else if (stored && Number.isFinite(stored.pStart)) {
    pStart = stored.pStart;
    pEnd = Number.isFinite(stored.pEnd) ? stored.pEnd : pStart + 64;
  } else if (canonicalLen > 0) {
    const frac = built.text.length > 1 ? idx / (built.text.length - 1) : 0;
    pStart = Math.floor(frac * canonicalLen);
    pEnd = Math.min(canonicalLen, pStart + 64);
  }
  const anchor = {
    chapterIndex: st.chapterIndex,
    offset: idx,
    length: built.text.length,
    point,
    pStart,
    pEnd,
    contentIndex,
  };
  if (!opts.noStore) {
    st.readingAnchor = {
      chapterIndex: anchor.chapterIndex,
      offset: anchor.offset,
      length: anchor.length,
      pStart: anchor.pStart,
      pEnd: anchor.pEnd,
      ...(Number.isInteger(contentIndex) ? { contentIndex } : {}),
    };
  }
  return anchor;
}

function restoreReadingAnchor(anchor) {
  if (!anchor || anchor.chapterIndex !== st.chapterIndex) return false;
  const built = getLiveSearchText();
  if (!built || !built.text.length) return false;
  if (Number.isInteger(anchor.contentIndex)) {
    const wrapper = st.text && st.text.querySelector('.g-book-body');
    const els = wrapper ? contentElements(wrapper) : [];
    const el = els[anchor.contentIndex];
    let rect = null;
    try {
      rect = el ? el.getBoundingClientRect() : null;
    } catch {
      rect = null;
    }
    if (rect && rect.width > 1 && rect.height > 1) {
      const idx = clamp(anchor.offset, 0, Math.max(0, built.text.length - 1));
      if (st.mode === 'paginated') {
        const measure = measurePx();
        const sr = st.strip.getBoundingClientRect();
        if (!measure) return false;
        const col = Math.max(0, Math.floor((rect.left - sr.left) / measure + 1e-4));
        st.page = clamp(col, 0, Math.max(0, st.pages - 1));
        applyPage(false);
      } else if (st.clip) {
        holdScroll(150);
        const cr = st.clip.getBoundingClientRect();
        st.clip.scrollTop = Math.max(0, st.clip.scrollTop + (rect.top - cr.top) - 12);
      }
      st.readingAnchor = {
        chapterIndex: anchor.chapterIndex,
        offset: idx,
        length: built.text.length,
        pStart: Number.isFinite(anchor.pStart) ? anchor.pStart : 0,
        pEnd: Number.isFinite(anchor.pEnd) ? anchor.pEnd : 0,
        contentIndex: anchor.contentIndex,
      };
      return true;
    }
  }
  let idx = clamp(anchor.offset, 0, Math.max(0, built.text.length - 1));
  while (idx < built.map.length && !built.map[idx] && idx > 0) idx--;
  while (idx > 0 && !built.map[idx]) idx--;
  const m = built.map[idx];
  if (!m) return false;
  const range = document.createRange();
  try {
    range.setStart(m.node, m.offset);
    range.setEnd(m.node, Math.min((m.node.nodeValue || '').length, m.offset + 1));
  } catch {
    return false;
  }
  let rect = null;
  try {
    rect = [...range.getClientRects()].find((r) => r.width > 0.5) || range.getBoundingClientRect();
  } catch {
    rect = null;
  }
  if (!rect) return false;
  const anchorRect = () => {
    try {
      return [...range.getClientRects()].find((r) => r.width > 0.5 && r.height > 0.5) || range.getBoundingClientRect();
    } catch {
      return null;
    }
  };
  const rectVisible = (r) => {
    if (!r || !st.clip) return false;
    const c = st.clip.getBoundingClientRect();
    return r.right > c.left + 0.5 && r.left < c.right - 0.5 && r.bottom > c.top + 0.5 && r.top < c.bottom - 0.5;
  };
  if (st.mode === 'paginated') {
    const measure = measurePx();
    if (!measure) return false;
    let target = rect;
    let placed = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      const sr = st.strip.getBoundingClientRect();
      const col = clamp(Math.floor((target.left - sr.left) / measure + 1e-4), 0, Math.max(0, st.pages - 1));
      if (attempt === 0) {
        st.page = col;
      } else if (st.page === col) {
        const clipRect = st.clip ? st.clip.getBoundingClientRect() : null;
        const dir = clipRect && target.right <= clipRect.left + 0.5 ? -1 : 1;
        st.page = clamp(st.page + dir, 0, Math.max(0, st.pages - 1));
      } else {
        st.page = col;
      }
      applyPage(false);
      target = anchorRect() || target;
      if (rectVisible(target)) {
        placed = true;
        break;
      }
    }
    if (!placed) {
      const sr = st.strip.getBoundingClientRect();
      st.page = clamp(Math.floor((rect.left - sr.left) / measure + 1e-4), 0, Math.max(0, st.pages - 1));
      applyPage(false);
    }
  } else if (st.clip) {
    holdScroll(150);
    const cr = st.clip.getBoundingClientRect();
    let target = rect;
    for (let attempt = 0; attempt < 3; attempt++) {
      const chunk = target.top - cr.top - 8;
      if (Math.abs(chunk) < 0.5) break;
      st.clip.scrollTop = Math.max(0, st.clip.scrollTop + chunk);
      const next = anchorRect();
      if (!next) break;
      target = next;
      if (rectVisible(target)) break;
    }
  }
  st.readingAnchor = {
    chapterIndex: anchor.chapterIndex,
    offset: idx,
    length: built.text.length,
    pStart: Number.isFinite(anchor.pStart) ? anchor.pStart : 0,
    pEnd: Number.isFinite(anchor.pEnd) ? anchor.pEnd : 0,
  };
  return true;
}

function controllerRawLocator() {
  if (st.anchor && typeof st._controllerPosition === 'function') {
    try {
      const p = st._controllerPosition.call(st.anchor);
      if (p && p.locator) return p.locator;
    } catch {
      /* ignore */
    }
  }
  return null;
}

function currentTopLocator() {
  if (st.restoredLocator) return st.restoredLocator;
  if (st.chapter) {
    try {
      const stored =
        st.readingAnchor && st.readingAnchor.chapterIndex === st.chapterIndex ? st.readingAnchor : null;
      const anchor = stored || captureReadingAnchor();
      if (anchor) {
        const loc = makeReaderLocator(anchor.pStart, anchor.pEnd);
        if (loc && loc.quote) return loc;
      }
    } catch {
      /* fall through to the anchor seam's own locator */
    }
  }
  return controllerRawLocator();
}

function anchorTextLength() {
  const t = st.anchorChapter && typeof st.anchorChapter.text === 'string' ? st.anchorChapter.text : '';
  return t.length;
}

function chapterHash() {
  return (st.chapter && st.chapter.spine && st.chapter.spine.sha256) || '';
}

function fallbackLocatorAtDomPoint() {
  if (!st.chapter) return null;
  const textRoot = st.text && st.text.querySelector('.g-book-body');
  if (!textRoot) return null;
  const built = buildSearchText(textRoot);
  if (!built.text.length) return null;
  let idx = 0;
  const clip = st.clip;
  if (clip) {
    const r = clip.getBoundingClientRect();
    const probe = document.caretPositionFromPoint
      ? document.caretPositionFromPoint(r.left + 12, r.top + 12)
      : null;
    if (probe && probe.offsetNode && textRoot.contains(probe.offsetNode)) {
      for (let i = 0; i < built.map.length; i++) {
        const m = built.map[i];
        if (m && m.node === probe.offsetNode && m.offset >= probe.offset) {
          idx = i;
          break;
        }
      }
    }
  }
  const start = clamp(idx, 0, Math.max(0, built.text.length - 1));
  const end = Math.min(built.text.length, start + 64);
  const hash = chapterHash();
  return {
    v: 1,
    id: 'position',
    chapter_hash: hash,
    spine_index: st.chapterIndex,
    char_start: start,
    char_end: end,
    quote: built.text.slice(start, end),
    prefix: built.text.slice(Math.max(0, start - 32), start),
    suffix: built.text.slice(end, Math.min(built.text.length, end + 32)),
    created: new Date().toISOString(),
    updated: new Date().toISOString(),
    status: 'stored',
  };
}

function effectiveLocator() {
  return st.restoredLocator || currentTopLocator() || fallbackLocatorAtDomPoint();
}

function bookWeights() {
  const spine = spineOf();
  const weights = [];
  let total = 0;
  for (const s of spine) {
    const w = Math.max(1, Number(s && s.size) || 1);
    weights.push(w);
    total += w;
  }
  if (!total) return { weights: [1], total: 1 };
  return { weights, total };
}

function currentFractionWithinChapter() {
  if (st.pinnedReading && st.pinnedReading.chapterIndex === st.chapterIndex && st.pinnedReading.length > 0) {
    return clamp(st.pinnedReading.offset / st.pinnedReading.length, 0, 1);
  }
  if (st.readingAnchor && st.readingAnchor.chapterIndex === st.chapterIndex && st.readingAnchor.length > 0) {
    return clamp(st.readingAnchor.offset / st.readingAnchor.length, 0, 1);
  }
  if (st.restoredLocator && Number.isFinite(st.restoredLocator.char_start)) {
    const len = anchorTextLength();
    if (len > 0) return clamp(st.restoredLocator.char_start / len, 0, 1);
  }
  if (st.chapter) {
    try {
      const anchor = captureReadingAnchor();
      if (anchor && anchor.length > 0) return clamp(anchor.offset / anchor.length, 0, 1);
    } catch {
      /* fall through */
    }
  }
  if (st.mode === 'paginated' && st.pages > 1) return clamp(st.page / Math.max(1, st.pages - 1), 0, 1);
  return 0;
}

function currentPercent() {
  if (st.forcedFraction && st.forcedFraction.index === st.chapterIndex) {
    const { weights, total } = bookWeights();
    let before = 0;
    for (let i = 0; i < st.chapterIndex && i < weights.length; i++) before += weights[i];
    const w = weights[st.chapterIndex] || 1;
    return clamp(((before + w * clamp(st.forcedFraction.frac, 0, 1)) / total) * 100, 0, 100);
  }
  const { weights, total } = bookWeights();
  let before = 0;
  for (let i = 0; i < st.chapterIndex && i < weights.length; i++) before += weights[i];
  const w = weights[st.chapterIndex] || 1;
  const frac = currentFractionWithinChapter();
  let pct = ((before + w * frac) / total) * 100;
  if (st.chapterIndex === weights.length - 1) {
    let atEnd = false;
    if (st.mode === 'paginated') atEnd = st.page >= Math.max(0, st.pages - 1);
    else if (st.clip) atEnd = st.clip.scrollTop + st.clip.clientHeight >= st.clip.scrollHeight - 2;
    if (atEnd) pct = 100;
  }
  return clamp(pct, 0, 100);
}

function pageReadout() {
  if (st.mode === 'paginated') {
    return { page: Math.min(st.pages, st.page + 1), total: Math.max(1, st.pages) };
  }
  if (st.clip && st.clip.clientHeight > 0) {
    const total = Math.max(1, Math.ceil(st.clip.scrollHeight / st.clip.clientHeight));
    const page = clamp(Math.floor(st.clip.scrollTop / st.clip.clientHeight) + 1, 1, total);
    return { page, total };
  }
  return { page: 1, total: 1 };
}

function renderReadout() {
  if (!st.readoutBtn) return;
  const pct = currentPercent();
  const pctText = `${Math.round(pct)}%`;
  const label = currentReadoutLabel();
  const pg = pageReadout();
  const compact = typeof window !== 'undefined' && window.innerWidth <= 780;
  const pageText = compact ? `${pg.page}/${pg.total}` : `page ${pg.page} of ${pg.total}`;
  if (st.readoutChapter) st.readoutChapter.textContent = label;
  if (st.readoutPct) st.readoutPct.textContent = pctText;
  if (st.readoutPage) st.readoutPage.textContent = pageText;
  // WCAG 2.5.3 (label in name): the button's accessible name must contain the
  // visible text exactly as shown, including the compact phone form and the
  // busy label that replaces the chapter name during a chapter change.  Keep
  // the tooltip friendlier; it is not the accessible name.
  if (st.readoutBusy) {
    // The busy state lives inside the readout itself; the stored place and
    // the numbers stay untouched until the new chapter actually arrives.
    if (st.readoutBusyEl) {
      st.readoutBusyEl.hidden = false;
      st.readoutBusyEl.textContent = st.readoutBusy.label;
    }
    st.readoutBtn.classList.add('is-busy');
    st.readoutBtn.setAttribute('aria-busy', 'true');
    const visible = `${st.readoutBusy.label}${pctText} · ${pageText}`;
    st.readoutBtn.setAttribute('aria-label', visible);
    st.readoutBtn.title = `${st.readoutBusy.label} Position kept at ${pctText}, page ${pg.page} of ${pg.total}`;
  } else {
    if (st.readoutBusyEl) {
      st.readoutBusyEl.hidden = true;
      st.readoutBusyEl.textContent = '';
    }
    st.readoutBtn.classList.remove('is-busy');
    st.readoutBtn.removeAttribute('aria-busy');
    const visible = compact ? `${pctText} · ${pageText}` : `${label} · ${pctText} · ${pageText}`;
    st.readoutBtn.setAttribute('aria-label', visible);
    st.readoutBtn.title = `${label}, ${pctText} read, page ${pg.page} of ${pg.total}`;
  }
  if (st.progressFill) st.progressFill.style.width = `${Math.max(1.2, clamp(pct, 0, 100))}%`;
  const announceText = `${label}, ${Math.round(pct)} percent, ${pageText}`;
  if (announceText !== st.lastAnnouncedPlace && st.pageView && !st.pageView.hidden) {
    st.lastAnnouncedPlace = announceText;
    if (st.announceTimer) clearTimeout(st.announceTimer);
    st.announceTimer = setTimeout(() => {
      st.announceTimer = null;
      announce(announceText);
    }, 400);
  }
}

function updateProgress() {
  renderReadout();
}

// ---------------------------------------------------------------- geometry

function measurePx() {
  if (!st.text) return 0;
  const r = st.text.getBoundingClientRect();
  return r.width || parseFloat(getComputedStyle(st.text).width) || 0;
}

function topRange() {
  if (!st.clip) return null;
  const c = st.clip.getBoundingClientRect();
  try {
    return document.caretRangeFromPoint(c.left + 6, c.top + 6) || null;
  } catch {
    return null;
  }
}

function rangeColumn(range, measure) {
  if (!range || !st.text || !measure) return 0;
  let rects = [];
  try {
    rects = range.getClientRects ? [...range.getClientRects()] : [];
  } catch {
    rects = [];
  }
  const rr = rects.find((r) => r.width > 0) || (range.getBoundingClientRect && range.getBoundingClientRect());
  if (!rr) return 0;
  const tr = st.text.getBoundingClientRect();
  return Math.max(0, Math.floor((rr.left - tr.left) / measure + 1e-4));
}

function applyPage(animate) {
  if (!st.strip) return;
  const m = measurePx();
  if (!m) return;
  // Turn pages immediately.  The strip can be many viewport-widths wide on a
  // long chapter; transitioning its transform makes the compositor rasterise
  // the whole strip frame by frame, which shows up as multi-hundred-millisecond
  // long tasks and sluggish ArrowRight latency in software/headless Chrome.
  // An instant column jump stays crisp, calm and responsive on every device
  // (and is what reduced-motion already asked for).
  void animate;
  st.strip.style.transition = 'none';
  st.strip.style.transform = `translateX(${-(st.page * m)}px)`;
}

function holdScroll(ms = 120) {
  const until = nowMs() + Math.max(0, ms);
  st._ignoreScroll = true;
  if (!(st._ignoreScrollUntil > until)) st._ignoreScrollUntil = until;
  if (st._ignoreScrollTimer) clearTimeout(st._ignoreScrollTimer);
  const wait = Math.max(0, st._ignoreScrollUntil - nowMs());
  st._ignoreScrollTimer = setTimeout(() => {
    st._ignoreScrollTimer = null;
    if (nowMs() >= st._ignoreScrollUntil - 2) {
      st._ignoreScroll = false;
      st._ignoreScrollUntil = 0;
    }
  }, wait + 12);
}

function scrollIsIgnored() {
  return Boolean(st._ignoreScroll) || (st._ignoreScrollUntil > 0 && nowMs() < st._ignoreScrollUntil);
}

function updateChapterPages() {
  if (!st.clip) return;
  const clipWidth = st.clip.clientWidth;
  if (clipWidth > 0) st.layoutWidth = clipWidth;
  if (st.mode === 'paginated') {
    const m = measurePx();
    if (!m) return;
    const scrollWidth = st.text.scrollWidth;
    st.pages = Math.max(1, Math.round(scrollWidth / m));
    if (st.page > st.pages - 1) st.page = st.pages - 1;
    if (st.page < 0) st.page = 0;
    applyPage(false);
  } else {
    const h = Math.max(1, st.clip.clientHeight);
    const total = Math.max(1, Math.ceil(st.clip.scrollHeight / h));
    st.pages = total;
  }
}

function layout() {
  if (!st.text || !st.clip || !st.pageView || st.pageView.hidden) return;
  updateChapterPages();
  updateChapterEnd();
  updateProgress();
  updateBookmarkState();
  updateScrubberIfOpen();
}

function callAnchorRestorePosition(locator) {
  if (!st.anchor || typeof st.anchor.restorePosition !== 'function') return null;
  st.internalRestoreDepth = (st.internalRestoreDepth || 0) + 1;
  try {
    return st.anchor.restorePosition(locator);
  } finally {
    st.internalRestoreDepth = Math.max(0, (st.internalRestoreDepth || 1) - 1);
  }
}

function markPlaceRestoreGuard(anchor) {
  if (!anchor) return;
  st.placeRestoreGuard = {
    until: nowMs() + 900,
    chapterIndex: st.chapterIndex,
    offset: Number.isFinite(anchor.offset) ? anchor.offset : null,
  };
}

function preservePlaceAnd(fn, opts = {}) {
  const anchor = captureReadingAnchor({ useStored: opts.useStored === true });
  const loc = effectiveLocator();
  const oldPage = st.page;
  const oldScroll = st.clip ? st.clip.scrollTop : 0;
  const oldMode = st.mode;
  st.forcedFraction = null;
  fn();
  let restored = false;
  if (anchor) restored = restoreReadingAnchor(anchor);
  if (!restored && loc && st.mode === oldMode && st.anchor && typeof st.anchor.restorePosition === 'function') {
    try {
      const res = callAnchorRestorePosition(loc);
      if (res && (res.status === 'exact' || res.status === 'rebased') && !res.fallback) {
        st.restoredLocator = { ...loc };
        restored = true;
      }
    } catch {
      restored = false;
    }
  }
  if (!restored) {
    if (st.mode === 'paginated') {
      st.page = clamp(oldPage, 0, Math.max(0, st.pages - 1));
      applyPage(false);
    } else if (st.clip) {
      st.clip.scrollTop = oldScroll;
    }
  }
  if (restored && anchor) {
    st.pinnedReading = {
      chapterIndex: st.chapterIndex,
      offset: anchor.offset,
      length: anchor.length,
      ...(Number.isInteger(anchor.contentIndex) ? { contentIndex: anchor.contentIndex } : {}),
    };
    st.readingAnchor = {
      chapterIndex: st.chapterIndex,
      offset: anchor.offset,
      length: anchor.length,
      pStart: anchor.pStart,
      pEnd: anchor.pEnd,
      ...(Number.isInteger(anchor.contentIndex) ? { contentIndex: anchor.contentIndex } : {}),
    };
    const freshLoc = makeReaderLocator(anchor.pStart, anchor.pEnd);
    if (freshLoc && freshLoc.quote) st.restoredLocator = freshLoc;
  } else if (!restored) {
    st.pinnedReading = null;
    st.readingAnchor = null;
  }
  markPlaceRestoreGuard(anchor);
  if (st.anchor && typeof st.anchor.onLayout === 'function') {
    try {
      st.anchor.onLayout('prefs');
    } catch {
      /* ignore */
    }
  }
  updateProgress();
  updateBookmarkState();
  scheduleShellSave();
}

// -------------------------------------------------------------- map current

function readingModeAnnounce() {
  if (st.root) st.root.dataset.mode = st.mode;
  updateModeButtons();
}

// ------------------------------------------------------------- chapter text

async function renderChapter(chapter, options = {}) {
  const token = ++st.renderToken;
  if (!st.mounted) {
    if (!buildShell()) return false;
    st.mounted = true;
  }
  await ensureFonts();
  if (token !== st.renderToken) return false;
  if (st.readingReady) {
    try {
      await st.readingReady;
    } catch {
      /* local choices remain */
    }
  }
  if (token !== st.renderToken) return false;

  let bookLoaded = null;
  try {
    bookLoaded = await ensureBookEpub();
  } catch {
    bookLoaded = null;
  }
  if (token !== st.renderToken) return false;

  const index = Number(options.index || 0);
  if (bookLoaded && bookLoaded.epub && bookLoaded.epub.layout && bookLoaded.epub.layout.fixed) {
    showFixedRefusal(bookLoaded.epub.layout.reason || 'This book is marked fixed-layout (pre-paginated).');
    notifyRenderDone(index, false);
    return false;
  }

  st.chapter = chapter;
  st.chapterIndex = index;
  st.placeRestoreGuard = null;
  st.restoredLocator = null;
  st.forcedFraction = null;
  st.pinnedReading = null;
  st.readingAnchor = null;
  st.liveTextCache = null;
  st.currentFragment = '';
  st.hasPrev = options.hasPrev === true;
  st.hasNext = options.hasNext === true;
  st.nextLabel = options.nextLabel ? humanLabel(options.nextLabel, index + 1) : '';
  st.lastAnnouncedPlace = '';

  applyReadingStyles();
  const language = String((st.book && st.book.language) || '').trim();
  if (language) st.text.setAttribute('lang', language);
  else st.text.removeAttribute('lang');

  // Release the previous chapter's transient resources and stylesheet.
  releaseResourceContext(st.bookCtx);
  st.bookCtx = null;
  if (st.bookStyleEl) {
    try {
      st.bookStyleEl.remove();
    } catch {
      /* ignore */
    }
    st.bookStyleEl = null;
  }
  clearSearchHighlight();
  closeFootnotePopup(false);

  const spine = (chapter && chapter.spine) || {};
  const docPath = spine.href || chapterPath(index);
  let rawText = '';
  try {
    if (chapter && chapter.doc instanceof Uint8Array) rawText = new TextDecoder('utf-8').decode(chapter.doc);
    else if (chapter && typeof chapter.doc === 'string') rawText = chapter.doc;
    else if (chapter && typeof chapter.text === 'string' && chapter.text) rawText = chapter.text;
    if (!rawText && bookLoaded && bookLoaded.epub && bookLoaded.epub.zip) {
      const bytes = await bookLoaded.epub.zip.read(docPath);
      rawText = new TextDecoder('utf-8').decode(bytes);
    }
  } catch {
    rawText = '';
  }
  if (token !== st.renderToken) return false;
  if (!rawText) {
    showRefusalCard('This chapter could not be read', 'The chapter document is missing or empty, so Gutter cannot show its words instead of guessing.');
    notifyRenderDone(index, false);
    return false;
  }

  const ctx = makeResourceContext(bookLoaded && bookLoaded.epub ? bookLoaded.epub.zip : (chapter && chapter.epub && chapter.epub.zip));
  st.bookCtx = ctx;
  let rendered;
  try {
    rendered = await renderChapterDocument({ rawText, docPath, epub: bookLoaded && bookLoaded.epub, ctx });
  } catch (e) {
    showRefusalCard('This chapter could not be read', `${e && e.message ? e.message : 'The chapter is not readable XHTML.'}`);
    notifyRenderDone(index, false);
    return false;
  }
  if (token !== st.renderToken) return false;

  st.text.textContent = '';
  st.text.appendChild(rendered.wrapper);
  st.bookCssText = rendered.cssText || '';
  const styleEl = document.createElement('style');
  styleEl.setAttribute('data-gutter-book-style', '');
  styleEl.textContent = `${st.bookCssText}\n${overrideCss(effectivePrefs())}`;
  (document.head || document.documentElement).appendChild(styleEl);
  st.bookStyleEl = styleEl;

  const labelRaw = String((chapter && chapter.spine && chapter.spine.label) || '');
  const navLabel = findNavLabelForIndex(index);
  st.chapterTitle = navLabel || (rendered.heading ? rendered.heading : '') || humanLabel(labelRaw, index);
  if (st.pageHeading) {
    st.pageHeading.textContent = st.chapterTitle;
    st.pageHeading.tabIndex = -1;
  }

  const pc = paragraphCanonical(rendered.wrapper);
  st.anchorChapter = {
    ...(chapter || {}),
    spine: { ...(spine || {}), href: docPath, sha256: spine.sha256 || chapterHash() || '' },
    text: pc.text,
    paragraphs: pc.paragraphs,
  };
  st.hyphenatedNodes = [];
  st.hyphenatedOriginal = new WeakMap();
  st.liveTextCache = null;
  if (effectivePrefs().hyphenation) applyHyphenationDom(true);

  st.page = 0;
  st.root.dataset.mode = st.mode;
  readingModeAnnounce();
  updateChapterEnd();
  if (options.reveal !== false) {
    st.folioHidden = false;
    showPageView();
    await awaitFontsBounded(550);
    if (token !== st.renderToken) return false;
    layout();
    if (!st.suppressHeadingFocus) focusPageHeading();
    if (st.mode === 'paginated' && options.landLast) {
      st.page = Math.max(0, st.pages - 1);
      applyPage(false);
      updateProgress();
    }
    if (st.mode === 'scrolled') {
      st.clip.scrollTop = 0;
      updateProgress();
    }
  } else if (st.pageView && !st.pageView.hidden) {
    layout();
  } else {
    layout();
  }

  // Anchor/marginalia seam sees the rendered chapter; canonical text is the
  // paragraph text so existing mark/selection behaviour keeps working.
  if (st.anchor) {
    try {
      await st.anchor.onChapter(st.anchorChapter, st.chapterIndex);
    } catch {
      /* the seam must never stop the page from rendering */
    }
  }
  if (token !== st.renderToken) return false;

  // A pending navigation from a link/search/bookmark waits until after shell's
  // own post-render restore/save turn; the caller applies it after awaiting.
  updateTocCurrent();
  seedHistoryIfNeeded();
  updateProgress();
  updateBookmarkState();
  updateHistoryControls();
  notifyRenderDone(index, true);
  st.navLock = false;
  return true;
}

function notifyRenderDone(index, ok) {
  const remaining = [];
  for (const waiter of st.renderWaiters) {
    if (waiter.index === index || waiter.index == null) {
      try {
        waiter.resolve(ok);
      } catch {
        /* ignore */
      }
    } else remaining.push(waiter);
  }
  st.renderWaiters = remaining;
}

function waitForRender(index, timeout = 3500) {
  return new Promise((resolve) => {
    let done = false;
    const waiter = {
      index,
      resolve: (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(Boolean(ok));
      },
    };
    const timer = setTimeout(() => waiter.resolve(false), timeout);
    st.renderWaiters.push(waiter);
  });
}

function nextFrame() {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame !== 'function') {
      setTimeout(resolve, 16);
      return;
    }
    requestAnimationFrame(() => resolve());
  });
}

function scheduleShellSave() {
  try {
    if (st.root) st.root.dispatchEvent(new Event('pointerup', { bubbles: true }));
    document.dispatchEvent(new Event('keyup', { bubbles: true }));
  } catch {
    /* saving is best effort */
  }
}

function showBusyStatus(label) {
  if (st.routeTimer) clearTimeout(st.routeTimer);
  st.routeTimer = null;
  // The busy state belongs in the folio readout; the route-status line is
  // reserved for honest route errors and is kept hidden and clear of the folio.
  if (st.routeStatus) {
    st.routeStatus.classList.remove('is-busy');
    st.routeStatus.hidden = true;
    st.routeStatus.textContent = '';
  }
  st.readoutBusy = { label: label || 'Opening…' };
  renderReadout();
}

function hideBusyStatus() {
  if (!st.readoutBusy) return;
  st.readoutBusy = null;
  renderReadout();
}

async function loadChapterIndex(index, opts = {}) {
  if (!st.book) return false;
  if (!opts.force && index === st.chapterIndex && st.chapter) return true;
  if (typeof st.onSelect !== 'function') return false;
  const label = chapterLabelFor(index);
  showBusyStatus(`Opening ${label}…`);
  const waiter = waitForRender(index, 4000);
  try {
    st.onSelect(index);
  } catch {
    hideBusyStatus();
    return false;
  }
  const ok = await waiter;
  hideBusyStatus();
  return ok;
}

// --------------------------------------------------------------- navigation

function showFixedRefusal(reason) {
  st.navLock = false;
  clearSearchHighlight();
  if (st.bookStyleEl) {
    try {
      st.bookStyleEl.remove();
    } catch {
      /* ignore */
    }
    st.bookStyleEl = null;
  }
  releaseResourceContext(st.bookCtx);
  st.bookCtx = null;
  st.text.textContent = '';
  st.chapter = null;
  st.anchorChapter = null;
  st.pageView.hidden = true;
  st.contentsView.hidden = false;
  if (st.root) st.root.dataset.view = 'contents';
  if (st.folio) st.folio.hidden = true;
  if (st.refusalBox) {
    st.refusalBox.textContent = '';
    st.refusalBox.hidden = false;
    const h = document.createElement('h2');
    h.textContent = 'This book is fixed-layout';
    const p1 = document.createElement('p');
    p1.textContent =
      'The publisher laid this book out as fixed-layout (pre-paginated) pages, where every word has a fixed position on a fixed canvas. ' +
      'Gutter cannot render fixed-layout pages yet, so it refuses this book plainly instead of flattening its pages into flowing paragraphs.';
    const p2 = document.createElement('p');
    p2.textContent = reason || 'This content is pre-paginated and not supported as reflowable text.';
    st.refusalBox.append(h, p1, p2);
  }
  updateTocCurrent();
  focusContentsHeading();
}

function showRefusalCard(title, message) {
  st.navLock = false;
  if (st.pageView) st.pageView.hidden = true;
  if (st.contentsView) st.contentsView.hidden = false;
  if (st.root) st.root.dataset.view = 'contents';
  if (st.folio) st.folio.hidden = true;
  if (st.refusalBox) {
    st.refusalBox.textContent = '';
    st.refusalBox.hidden = false;
    const h = document.createElement('h2');
    h.textContent = title || 'This book cannot be opened';
    const p = document.createElement('p');
    p.textContent = message || 'The content could not be rendered.';
    st.refusalBox.append(h, p);
  }
  focusContentsHeading();
}

function showRouteError(message) {
  if (!st.routeStatus) return;
  hideBusyStatus();
  st.routeStatus.classList.remove('is-busy');
  st.routeStatus.hidden = false;
  st.routeStatus.textContent = message;
  if (st.routeTimer) clearTimeout(st.routeTimer);
  st.routeTimer = setTimeout(() => {
    st.routeTimer = null;
    if (st.routeStatus) {
      st.routeStatus.hidden = true;
      st.routeStatus.textContent = '';
    }
  }, 5200);
  announce(message);
}

function clearRouteError() {
  if (!st.routeStatus) return;
  if (st.routeTimer) clearTimeout(st.routeTimer);
  st.routeTimer = null;
  st.routeStatus.classList.remove('is-busy');
  st.routeStatus.hidden = true;
  st.routeStatus.textContent = '';
}

function currentPlace() {
  const locator = effectiveLocator();
  let anchor = null;
  try {
    const a = captureReadingAnchor();
    if (a) {
      anchor = {
        chapterIndex: a.chapterIndex,
        offset: a.offset,
        length: a.length,
        pStart: a.pStart,
        pEnd: a.pEnd,
        ...(Number.isInteger(a.contentIndex) ? { contentIndex: a.contentIndex } : {}),
      };
    }
  } catch {
    anchor = null;
  }
  return {
    index: st.chapterIndex,
    path: currentChapterPath(),
    fragment: st.currentFragment || '',
    label: chapterLabelFor(st.chapterIndex),
    page: st.page,
    scrollTop: st.clip ? st.clip.scrollTop : 0,
    locator: locator ? { ...locator } : null,
    anchor,
  };
}

function samePlace(a, b) {
  if (!a || !b) return false;
  if (a.index !== b.index || (a.fragment || '') !== (b.fragment || '')) return false;
  if (a.page !== b.page || Math.abs((a.scrollTop || 0) - (b.scrollTop || 0)) >= 2) return false;
  const la = a.locator;
  const lb = b.locator;
  if (!la && !lb) return true;
  if (!la || !lb) return false;
  return (
    la.spine_index === lb.spine_index &&
    (la.chapter_hash || '') === (lb.chapter_hash || '') &&
    Number(la.char_start) === Number(lb.char_start)
  );
}

function rememberChapterPlace(index, place) {
  if (!Number.isInteger(index) || !place || place.index !== index) return;
  st.chapterPlaces.set(index, {
    ...place,
    anchor: place.anchor ? { ...place.anchor } : null,
    locator: place.locator ? { ...place.locator } : null,
  });
}

function rememberedChapterPlace(index) {
  const place = st.chapterPlaces.get(index);
  return place ? { ...place, anchor: place.anchor ? { ...place.anchor } : null, locator: place.locator ? { ...place.locator } : null } : null;
}

function pushHistory(place) {
  if (!place) return;
  const last = st.history[st.historyPos];
  if (samePlace(last, place)) {
    // Keep the page/scroll of the current entry fresh for scroll-based places.
    st.history[st.historyPos] = place;
    return;
  }
  if (st.historyPos < st.history.length - 1) st.history = st.history.slice(0, st.historyPos + 1);
  st.history.push(place);
  if (st.history.length > 60) st.history.shift();
  st.historyPos = st.history.length - 1;
  updateHistoryControls();
}

function seedHistoryIfNeeded() {
  if (st.history.length) return;
  if (!st.chapter || !st.pageView || st.pageView.hidden) return;
  st.history = [currentPlace()];
  st.historyPos = 0;
  updateHistoryControls();
}

function rememberDestination() {
  if (!st.chapter || !st.pageView || st.pageView.hidden) return;
  pushHistory(currentPlace());
}

function updateHistoryControls() {
  if (!st.historyBack || !st.historyForward) return;
  const canBack = st.historyPos > 0;
  const canForward = st.historyPos < st.history.length - 1;
  st.historyBack.hidden = !canBack;
  st.historyForward.hidden = !canForward;
}

async function restorePlace(place) {
  if (!place) return false;
  const apply = async () => {
    if (place.index !== st.chapterIndex) {
      const ok = await loadChapterIndex(place.index);
      if (!ok) return false;
      await nextFrame();
      await nextFrame();
    }
    st.currentFragment = place.fragment || '';
    st.restoredLocator = place.locator ? { ...place.locator } : null;
    st.forcedFraction = null;
    st.pinnedReading = null;
    let restored = false;
    if (place.anchor && place.anchor.chapterIndex === st.chapterIndex) {
      restored = restoreReadingAnchor(place.anchor);
      if (restored) st.pinnedReading = { ...place.anchor };
    }
    if (!restored && place.locator && st.anchor && typeof st.anchor.restorePosition === 'function') {
      try {
        const res = callAnchorRestorePosition(place.locator);
        if (res && !res.fallback && (res.status === 'exact' || res.status === 'rebased')) restored = true;
        else st.restoredLocator = null;
      } catch {
        st.restoredLocator = null;
      }
    }
    if (!restored) {
      if (st.mode === 'paginated') {
        st.page = clamp(place.page || 0, 0, Math.max(0, st.pages - 1));
        applyPage(false);
      } else if (st.clip) {
        st.clip.scrollTop = place.scrollTop || 0;
      }
    }
    updateTocCurrent();
    updateProgress();
    updateBookmarkState();
    updateHistoryControls();
    rememberChapterPlace(st.chapterIndex, currentPlace());
    scheduleShellSave();
    return true;
  };
  return apply();
}

function historyBack() {
  if (st.historyPos <= 0) return false;
  st.historyPos -= 1;
  const place = st.history[st.historyPos];
  restorePlace(place);
  return true;
}

function historyForward() {
  if (st.historyPos >= st.history.length - 1) return false;
  st.historyPos += 1;
  const place = st.history[st.historyPos];
  restorePlace(place);
  return true;
}

function locateElement(root, fragment) {
  if (!root || !fragment) return null;
  for (const el of Array.from(root.querySelectorAll('[id]'))) {
    if (el.id === fragment) return el;
  }
  for (const el of Array.from(root.querySelectorAll('a[name]'))) {
    if (el.getAttribute('name') === fragment) return el;
  }
  return null;
}

function flashTarget(el) {
  if (!el) return;
  el.classList.add('g-target-flash');
  setTimeout(() => el.classList.remove('g-target-flash'), 1500);
}

function applyFragment(fragment, opts = {}) {
  const root = st.text && st.text.querySelector('.g-book-body');
  if (!root) return false;
  st.currentFragment = fragment || '';
  st.forcedFraction = null;
  if (!fragment) {
    if (st.mode === 'paginated') {
      st.page = 0;
      applyPage(false);
    } else if (st.clip) st.clip.scrollTop = 0;
    updateTocCurrent();
    updateProgress();
    updateBookmarkState();
    return true;
  }
  const target = locateElement(root, fragment);
  if (!target) {
    showRouteError(`The link points to “${fragment}”, but that section could not be found in this chapter.`);
    updateTocCurrent();
    updateProgress();
    return false;
  }
  let rect = null;
  try {
    rect = target.getBoundingClientRect();
  } catch {
    rect = null;
  }
  st.restoredLocator = null;
  if (rect && rect.height > 0) {
    if (st.mode === 'paginated') {
      const m = measurePx();
      const sr = st.strip.getBoundingClientRect();
      if (m) {
        const col = Math.max(0, Math.floor((rect.left - sr.left) / m + 1e-4));
        st.page = clamp(col, 0, Math.max(0, st.pages - 1));
        applyPage(false);
      }
    } else if (st.clip) {
      const cr = st.clip.getBoundingClientRect();
      st.clip.scrollTop = Math.max(0, st.clip.scrollTop + (rect.top - cr.top) - 12);
    }
  }
  flashTarget(target);
  st.readingAnchor = null;
  try {
    captureReadingAnchor();
  } catch {
    /* the fragment target remains on screen */
  }
  if (opts.tocOnly !== true) updateTocCurrent();
  updateProgress();
  updateBookmarkState();
  scheduleShellSave();
  return true;
}

async function navigateToTarget(target, opts = {}) {
  clearRouteError();
  const rawPath = String(target.path || '').trim();
  const fragment = String(target.fragment || '').trim();
  let path = rawPath;
  if (!path) path = currentChapterPath();
  const index = target.index != null ? Number(target.index) : spineIndexForPath(path);
  if (!Number.isInteger(index) || index < 0 || index >= spineOf().length) {
    const who = target.label ? `The link “${target.label}”` : 'The link target';
    if (path) {
      const where = `${path}${fragment ? `#${fragment}` : ''}`;
      const named = target.label && target.label === path ? '' : ` (${where})`;
      showRouteError(`${who}${named} could not be found in this book.`);
    } else {
      showRouteError(`${who}${fragment ? ` (#${fragment})` : ''} could not be found in this book.`);
    }
    return false;
  }
  const pageVisible = Boolean(st.pageView && !st.pageView.hidden && st.chapter);
  let source = null;
  if (pageVisible) source = currentPlace();
  else if (st.contentsOrigin && st.chapter) source = { ...st.contentsOrigin };
  const record = opts.recordHistory !== false && Boolean(source && st.chapter);
  if (record) {
    rememberChapterPlace(source.index, source);
    pushHistory(source);
  }
  if (index === st.chapterIndex && st.chapter) {
    if (!pageVisible) {
      showPageView();
      layout();
    }
    st.restoredLocator = null;
    st.forcedFraction = null;
    st.pinnedReading = null;
    st.readingAnchor = null;
    st.currentFragment = fragment || '';
    if (fragment) {
      applyFragment(fragment);
    } else {
      // A Contents entry without a fragment in the current spine file is an
      // explicit jump to the top of that document, clearing any earlier
      // fragment destination and marking the activated entry current.
      if (st.mode === 'paginated') {
        st.page = 0;
        applyPage(false);
      } else if (st.clip) {
        st.clip.scrollTop = 0;
      }
      updateTocCurrent();
      updateProgress();
      updateBookmarkState();
      scheduleShellSave();
    }
    rememberChapterPlace(st.chapterIndex, currentPlace());
    if (record) rememberDestination();
    st.contentsOrigin = null;
    return true;
  }
  st.pendingNavigation = {
    type: 'fragment',
    index,
    fragment,
  };
  const ok = await loadChapterIndex(index, { force: index === st.chapterIndex });
  if (!ok) {
    st.pendingNavigation = null;
    st.contentsOrigin = null;
    showRouteError('That chapter could not be opened.');
    return false;
  }
  await nextFrame();
  await nextFrame();
  st.pendingNavigation = null;
  let restoredMemory = false;
  if (fragment) {
    applyFragment(fragment);
  } else {
    st.currentFragment = '';
    const memory = rememberedChapterPlace(index);
    // Pages/scroll remembered for a chapter with no fragment are restored
    // (the Contents-entry place memory), but a remembered fragment cannot
    // leak into an entry that names the document start.
    if (memory && memory.index === index && !memory.fragment) {
      restoredMemory = await restorePlace(memory);
    }
    st.currentFragment = '';
  }
  if (!fragment && !restoredMemory) {
    updateTocCurrent();
    updateProgress();
    updateBookmarkState();
    scheduleShellSave();
  }
  rememberChapterPlace(st.chapterIndex, currentPlace());
  if (record) rememberDestination();
  st.contentsOrigin = null;
  return true;
}

// ---------------------------------------------------------------- footnotes

function isFootnoteElement(el) {
  if (!el) return false;
  if (el.getAttribute && el.getAttribute('data-gutter-footnote') === '1') return true;
  const tag = el.tagName ? el.tagName.toLowerCase() : '';
  if (tag === 'aside') return true;
  const type = String((el.getAttribute && (el.getAttribute('epub:type') || el.getAttribute('data-epub-type'))) || '').toLowerCase();
  if (/(?:^|\s)(?:footnote|endnote|rearnote|note)(?:\s|$)/.test(type)) return true;
  const role = String((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
  if (role === 'doc-footnote' || role === 'doc-endnote') return true;
  return false;
}

async function targetFootnoteStatus(path, fragment, linkEl) {
  if (linkEl && linkEl.getAttribute('data-gutter-noteref') === '1') return { footnote: true, element: null };
  if (!fragment) return { footnote: false, element: null };
  if (path === currentChapterPath()) {
    const root = st.text && st.text.querySelector('.g-book-body');
    const target = root ? locateElement(root, fragment) : null;
    if (!target) return { footnote: false, element: null, missing: true };
    return { footnote: isFootnoteElement(target) || isFootnoteElement(target.parentElement), element: target };
  }
  // A link into another spine file: inspect the target document locally.
  try {
    const loaded = st.epubBook || (await ensureBookEpub());
    if (!loaded || !loaded.epub || !loaded.epub.zip) return { footnote: false, element: null };
    const bytes = await loaded.epub.zip.read(path);
    const raw = new TextDecoder('utf-8').decode(bytes);
    const ctx = makeResourceContext(loaded.epub.zip);
    let res = null;
    try {
      res = await renderFragmentDocument({ rawText: raw, docPath: path, epub: loaded.epub, ctx, fragment });
      if (!res) return { footnote: false, element: null, missing: true };
      const first = res.wrapper.firstElementChild;
      const footnote = Boolean(first && isFootnoteElement(first));
      return { footnote, element: null };
    } finally {
      releaseResourceContext(ctx);
    }
  } catch {
    return { footnote: false, element: null };
  }
}

async function buildFootnoteContent(path, fragment) {
  if (path === currentChapterPath()) {
    const root = st.text && st.text.querySelector('.g-book-body');
    const target = root ? locateElement(root, fragment) : null;
    if (!target) return null;
    const wrapper = document.createElement('div');
    wrapper.className = 'g-footnote-content g-book-note';
    const clone = target.cloneNode(true);
    clone.removeAttribute('hidden');
    clone.removeAttribute('style');
    for (const el of Array.from(clone.querySelectorAll('[id]'))) el.removeAttribute('id');
    if (clone.id) clone.removeAttribute('id');
    wrapper.append(clone);
    return wrapper;
  }
  try {
    const loaded = st.epubBook || (await ensureBookEpub());
    if (!loaded || !loaded.epub || !loaded.epub.zip) return null;
    const bytes = await loaded.epub.zip.read(path);
    const raw = new TextDecoder('utf-8').decode(bytes);
    const ctx = makeResourceContext(loaded.epub.zip);
    const res = await renderFragmentDocument({ rawText: raw, docPath: path, epub: loaded.epub, ctx, fragment });
    if (!res) {
      releaseResourceContext(ctx);
      return null;
    }
    // The popup's blob resources must outlive this function; keep the ctx on
    // the popup so it is released when the popup closes.
    const wrapper = document.createElement('div');
    wrapper.className = 'g-footnote-content g-book-note';
    wrapper.append(res.wrapper);
    wrapper._resourceCtx = ctx;
    return wrapper;
  } catch {
    return null;
  }
}

function closeFootnotePopup(focusBack = true) {
  if (!st.footnotePopup) return;
  const content = st.footnotePopup.querySelector('.g-footnote-content');
  if (content && content._resourceCtx) releaseResourceContext(content._resourceCtx);
  const wasOpen = !st.footnotePopup.hidden;
  st.footnotePopup.hidden = true;
  restoreReaderBackgroundIfIdle();
  if (st.footnotePopup._returnEl) {
    try {
      st.footnotePopup._returnEl.classList.remove('g-noteref-open');
    } catch {
      /* ignore */
    }
  }
  if (wasOpen && focusBack && st.footnotePopup._returnEl && typeof st.footnotePopup._returnEl.focus === 'function') {
    try {
      st.footnotePopup._returnEl.focus({ preventScroll: true });
    } catch {
      /* focus remains on page */
    }
  }
}

async function openFootnotePopup(linkEl, path, fragment) {
  const content = await buildFootnoteContent(path, fragment);
  if (!st.footnotePopup) return;
  closeTransientExcept('footnote');
  if (!content) {
    showRouteError(`The note${fragment ? ` “${fragment}”` : ''} could not be found in this book.`);
    return;
  }
  const popup = st.footnotePopup;
  const holder = popup.querySelector('.g-footnote-content');
  if (holder && holder._resourceCtx) releaseResourceContext(holder._resourceCtx);
  holder.replaceWith(content);
  popup._returnEl = linkEl || null;
  if (linkEl) linkEl.classList.add('g-noteref-open');
  popup.hidden = false;
  popup.setAttribute('aria-hidden', 'false');
  restoreReaderBackgroundIfIdle();
  // Position on desktop near the reference, always inside the viewport with
  // the note body scrolling inside its own bounded popup.  Phone CSS turns
  // this into a bottom sheet.
  try {
    const r = linkEl && linkEl.getBoundingClientRect ? linkEl.getBoundingClientRect() : null;
    if (r && window.innerWidth > 780) {
      const pw = Math.min(440, window.innerWidth - 32);
      popup.style.width = `${pw}px`;
      const left = clamp(r.left + r.width / 2 - pw / 2, 16, Math.max(16, window.innerWidth - pw - 16));
      popup.style.left = `${left}px`;
      popup.style.right = 'auto';
      popup.style.bottom = 'auto';
      const maxViewport = Math.max(140, window.innerHeight - 32);
      const belowAt = r.bottom + 12;
      const belowRoom = window.innerHeight - 16 - belowAt;
      const aboveRoom = r.top - 12 - 16;
      const preferBelow = belowRoom >= Math.min(300, maxViewport) || belowRoom >= aboveRoom;
      const space = Math.max(140, Math.min(maxViewport, preferBelow ? belowRoom : aboveRoom));
      popup.style.maxHeight = `${space}px`;
      const h = popup.getBoundingClientRect().height || Math.min(space, 320);
      let top = preferBelow ? belowAt : r.top - 12 - h;
      top = clamp(top, 16, Math.max(16, window.innerHeight - 16 - h));
      popup.style.top = `${top}px`;
    } else {
      popup.style.left = '';
      popup.style.right = '';
      popup.style.top = '';
      popup.style.bottom = '';
      popup.style.width = '';
      popup.style.maxHeight = '';
    }
  } catch {
    /* CSS fallback placement keeps the sheet inside the viewport */
  }
  const ret = popup.querySelector('.g-footnote-return');
  if (ret && typeof ret.focus === 'function') {
    try {
      ret.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
  announce('Note opened. Back to text returns to the sentence.');
}

async function handleLinkActivation(linkEl, event) {
  if (event) event.preventDefault();
  if (!linkEl) return;
  if (linkEl.getAttribute('data-gutter-inert') === '1' || linkEl.getAttribute('data-gutter-external') === '1') {
    if (linkEl.getAttribute('data-gutter-external') === '1') showRouteError('That link points outside this book, so Gutter did not open it.');
    return;
  }
  const full = linkEl.getAttribute('data-gutter-href');
  if (!full) return;
  const hash = full.indexOf('#');
  const path = hash >= 0 ? full.slice(0, hash) : full;
  const fragment = hash >= 0 ? full.slice(hash + 1) : '';
  clearRouteError();

  const linkLabel = cleanSpace(linkEl.textContent || '').slice(0, 80);
  if (fragment) {
    const fn = await targetFootnoteStatus(path, fragment, linkEl);
    if (fn.missing && path === currentChapterPath()) {
      showRouteError(`The link${linkLabel ? ` “${linkLabel}”` : ''} points to “#${fragment}”, but that section could not be found in this chapter.`);
      return;
    }
    if (fn.footnote) {
      await openFootnotePopup(linkEl, path, fragment);
      return;
    }
  }
  closeFootnotePopup(false);
  await navigateToTarget(
    { path, fragment, index: spineIndexForPath(path), label: linkLabel, href: full },
    { recordHistory: true }
  );
}

function onContentClick(event) {
  const target = event.target;
  if (!target || !target.closest) return;
  const a = target.closest('a[data-gutter-href], a[data-gutter-inert], a[data-gutter-external]');
  if (!a) return;
  if (!st.text.contains(a) && !(st.footnotePopup && !st.footnotePopup.hidden && st.footnotePopup.contains(a))) return;
  handleLinkActivation(a, event);
}

// ------------------------------------------------------------------ search

function closeSearchPanel(focusBack = true) {
  if (!st.searchPanel) return;
  const wasOpen = !st.searchPanel.hidden;
  st.searchPanel.hidden = true;
  restoreReaderBackgroundIfIdle();
  st.searchPanel.classList.remove('is-collapsed');
  const searchTogOff = st.searchPanel.querySelector('.g-search-toggle');
  if (searchTogOff) searchTogOff.hidden = true;
  if (st.searchOpen) st.searchOpen.setAttribute('aria-expanded', 'false');
  st.search.generation += 1;
  st.search.busy = false;
  if (wasOpen && focusBack && st.searchOpen && typeof st.searchOpen.focus === 'function') {
    try {
      st.searchOpen.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

async function chapterRawText(index) {
  if (st.search.chapterCache.has(index)) return st.search.chapterCache.get(index);
  const loaded = st.epubBook || (await ensureBookEpub());
  if (!loaded || !loaded.epub || !loaded.epub.zip) throw new Error('the book file is unavailable');
  const entry = spineOf()[index];
  if (!entry || !entry.href) throw new Error('the chapter is missing');
  const bytes = await loaded.epub.zip.read(entry.href);
  const raw = new TextDecoder('utf-8').decode(bytes);
  return raw;
}

function isNavigationDocument(index, raw) {
  const entry = spineOf()[index];
  const href = String((entry && entry.href) || '');
  if (/(^|\/)(nav|toc|contents)\.(?:x?html?|xml)$/i.test(href)) return true;
  if (st.epubBook && st.epubBook.nav && st.epubBook.nav.navHref && href === st.epubBook.nav.navHref) return true;
  if (/epub:type\s*=\s*["'][^"']*\btoc\b/i.test(raw) || /role\s*=\s*["']doc-toc["']/i.test(raw)) return true;
  return false;
}

function normaliseQuery(q) {
  return cleanSpace(q);
}

function findOccurrences(text, query) {
  if (!query) return [];
  const out = [];
  const needle = query.toLowerCase();
  const hay = text.toLowerCase();
  let from = 0;
  for (;;) {
    const at = hay.indexOf(needle, from);
    if (at < 0) break;
    out.push({ start: at, end: at + needle.length });
    from = at + 1; // overlapping occurrences are still hits
  }
  return out;
}

function contextForHit(text, start, end) {
  const beforeStart = Math.max(0, start - 70);
  let before = text.slice(beforeStart, start);
  let after = text.slice(end, Math.min(text.length, end + 80));
  if (beforeStart > 0) {
    const sp = before.search(/[A-Za-z0-9]/);
    if (sp > 0) before = before.slice(sp);
    before = `…${before}`;
  }
  if (end + 80 < text.length) {
    let cut = after.length;
    while (cut > 0 && !/\s/.test(after[cut - 1])) cut--;
    if (cut > 12) after = after.slice(0, cut);
    after = `${after}…`;
  }
  return { before: before.replace(/\s+/g, ' '), match: text.slice(start, end), after: after.replace(/\s+/g, ' ') };
}

function updateSearchCount() {
  if (!st.searchPanel) return;
  const countEl = st.searchPanel.querySelector('.g-search-count');
  const navEl = st.searchPanel.querySelector('.g-search-nav');
  const prev = st.searchPanel.querySelector('.g-search-prev');
  const next = st.searchPanel.querySelector('.g-search-next');
  const n = st.search.results.length;
  const active = st.search.active >= 0 ? st.search.active + 1 : 0;
  if (st.search.busy) {
    countEl.textContent = n ? `Searching… ${n} ${n === 1 ? 'match' : 'matches'} so far` : 'Searching…';
  } else if (st.search.error && !n) {
    countEl.textContent = st.search.error;
  } else if (!st.search.query.trim()) {
    countEl.textContent = 'Search this book';
  } else if (!n) {
    countEl.textContent = `No matches for “${st.search.query.trim()}”. Try fewer words`;
  } else {
    const chapters = new Set(st.search.results.map((r) => r.chapterIndex)).size;
    let txt = `${n} ${n === 1 ? 'match' : 'matches'} in ${chapters} ${chapters === 1 ? 'chapter' : 'chapters'}`;
    if (st.search.error) txt += ` · ${st.search.error}`;
    countEl.textContent = txt;
  }
  if (navEl) navEl.textContent = n ? `${active || 1} of ${n}` : '0 of 0';
  if (prev) prev.disabled = !n || st.search.active <= 0;
  if (next) next.disabled = !n || st.search.active >= n - 1;
}

function renderSearchResults() {
  if (!st.searchPanel) return;
  const list = st.searchPanel.querySelector('.g-search-results');
  list.textContent = '';
  const q = st.search.query;
  if (!st.search.results.length) {
    const empty = document.createElement('p');
    empty.className = 'g-search-empty';
    if (st.search.busy) empty.textContent = 'Searching the pages of this book…';
    else if (st.search.error) empty.textContent = st.search.error;
    else if (!q.trim()) empty.textContent = 'Type a word or phrase to find it across the whole book.';
    else empty.textContent = `No matches for “${q.trim()}”. Try fewer words, or check this chapter only.`;
    list.append(empty);
    updateSearchCount();
    return;
  }
  let currentChapter = null;
  let group = null;
  for (let i = 0; i < st.search.results.length; i++) {
    const r = st.search.results[i];
    if (r.chapterIndex !== currentChapter) {
      currentChapter = r.chapterIndex;
      const h = document.createElement('h3');
      h.className = 'g-search-chapter';
      h.textContent = chapterLabelFor(r.chapterIndex);
      list.append(h);
      group = document.createElement('ol');
      group.className = 'g-search-group';
      list.append(group);
    }
    const li = document.createElement('li');
    const b = button('g-search-result', '');
    b.type = 'button';
    b.setAttribute('data-result-index', String(i));
    if (i === st.search.active) {
      b.classList.add('is-active');
      b.setAttribute('aria-current', 'true');
    }
    const mk = (cls, text) => {
      const s = document.createElement('span');
      s.className = cls;
      s.textContent = text;
      return s;
    };
    const before = mk('g-search-before', r.before);
    const mark = document.createElement('mark');
    mark.className = 'g-search-match';
    mark.textContent = r.match;
    const after = mk('g-search-after', r.after);
    const holder = document.createElement('span');
    holder.className = 'g-search-snippet';
    holder.append(before, mark, after);
    const chapterTag = document.createElement('span');
    chapterTag.className = 'g-search-result-chapter';
    chapterTag.textContent = r.chapterLabel || chapterLabelFor(r.chapterIndex);
    b.append(holder, chapterTag);
    b.addEventListener('click', () => activateSearchResult(i));
    li.append(b);
    group.append(li);
  }
  updateSearchCount();
}

async function runSearch() {
  const generation = ++st.search.generation;
  const rawQuery = st.search.query;
  const query = normaliseQuery(rawQuery);
  st.search.results = [];
  st.search.active = -1;
  st.search.error = '';
  clearSearchHighlight();
  if (!query) {
    st.search.busy = false;
    renderSearchResults();
    clearSearchHighlight();
    return;
  }
  st.search.busy = true;
  updateSearchCount();
  renderSearchResults();

  const indices = [];
  if (st.search.scope === 'chapter') indices.push(st.chapterIndex);
  else {
    for (let i = 0; i < spineOf().length; i++) indices.push(i);
  }
  const errors = [];
  let occurrenceInChapter = 0;
  for (const idx of indices) {
    if (generation !== st.search.generation) return;
    let raw = '';
    try {
      raw = await chapterRawText(idx);
    } catch (e) {
      errors.push(`Could not read “${chapterLabelFor(idx)}”.`);
      continue;
    }
    if (generation !== st.search.generation) return;
    if (isNavigationDocument(idx, raw)) continue;
    if (st.search.scope === 'chapter' && idx === st.chapterIndex && st.text && st.text.querySelector('.g-book-body')) {
      // Search truth is the rendered chapter text in this chapter scope.
      const live = buildSearchText(st.text.querySelector('.g-book-body')).text;
      const hits = findOccurrences(live, query);
      occurrenceInChapter = 0;
      for (const hit of hits) {
        st.search.results.push({
          chapterIndex: idx,
          chapterLabel: chapterLabelFor(idx),
          start: hit.start,
          end: hit.end,
          occurrence: occurrenceInChapter++,
          ...contextForHit(live, hit.start, hit.end),
        });
      }
    } else {
      let text = '';
      try {
        const loaded = st.epubBook || (await ensureBookEpub());
        const zip = loaded && loaded.epub ? loaded.epub.zip : null;
        const docPath = (spineOf()[idx] && spineOf()[idx].href) || '';
        text = await rawSearchText(raw, { zip, docPath });
      } catch {
        text = await rawSearchText(raw);
      }
      const hits = findOccurrences(text, query);
      occurrenceInChapter = 0;
      for (const hit of hits) {
        st.search.results.push({
          chapterIndex: idx,
          chapterLabel: chapterLabelFor(idx),
          start: hit.start,
          end: hit.end,
          occurrence: occurrenceInChapter++,
          ...contextForHit(text, hit.start, hit.end),
        });
      }
    }
    if (generation !== st.search.generation) return;
    if (st.search.results.length) {
      st.search.error = errors.join(' ');
      st.search.busy = true;
      renderSearchResults();
    }
    // Yield between chapters so a long book never freezes the page.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (generation !== st.search.generation) return;
  st.search.busy = false;
  st.search.error = errors.join(' ');
  renderSearchResults();
  if (st.search.results.length && st.search.active < 0) {
    // Leave results un-jumped until the reader picks one or presses next.
    updateSearchCount();
  }
}

function searchTextForLiveChapter() {
  const wrapper = st.text && st.text.querySelector('.g-book-body');
  if (!wrapper) return { text: '', map: [] };
  return buildSearchText(wrapper);
}

function paintSearchHighlight(ranges, active) {
  clearSearchHighlight();
  if (!st.strip || !ranges.length) return 0;
  const layer = document.createElement('div');
  layer.className = 'g-search-layer';
  layer.setAttribute('aria-hidden', 'true');
  layer.setAttribute('data-search-layer', '');
  const stripRect = st.strip.getBoundingClientRect();
  let added = 0;
  for (const range of ranges) {
    let rects = [];
    try {
      rects = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
    } catch {
      rects = [];
    }
    if (!rects.length) {
      try {
        const r = range.getBoundingClientRect();
        if (r && r.width > 0.5) rects = [r];
      } catch {
        rects = [];
      }
    }
    for (const rect of rects) {
      const box = document.createElement('span');
      box.className = active ? 'g-search-hit is-active' : 'g-search-hit';
      box.setAttribute('data-search-hit', active ? 'active' : 'match');
      box.style.left = `${rect.left - stripRect.left}px`;
      box.style.top = `${rect.top - stripRect.top}px`;
      box.style.width = `${rect.width}px`;
      box.style.height = `${rect.height}px`;
      layer.append(box);
      added += 1;
    }
  }
  if (added) st.strip.appendChild(layer);
  return added;
}

function clearSearchHighlight() {
  if (!st.strip) return;
  for (const layer of Array.from(st.strip.querySelectorAll('.g-search-layer'))) layer.remove();
  try {
    if (typeof CSS !== 'undefined' && CSS.highlights) CSS.highlights.delete('gutter-search');
  } catch {
    /* ignore */
  }
}

async function locateAndShowMatch(result) {
  if (!result) return false;
  let pending = null;
  try {
    return await locateAndShowMatchInner(result, (p) => {
      pending = p;
      st.pendingSearchJump = p;
    });
  } finally {
    if (pending && st.pendingSearchJump === pending) st.pendingSearchJump = null;
  }
}

async function locateAndShowMatchInner(result, markPending) {
  const record = st.pageView && !st.pageView.hidden && st.chapter;
  const sourcePlace = record ? currentPlace() : null;
  const sourceIndex = st.chapterIndex;
  let changedChapter = false;
  const failRestoreSource = async () => {
    if (!sourcePlace) return;
    if (st.chapterIndex !== sourceIndex) {
      try {
        const ok = await loadChapterIndex(sourceIndex);
        if (!ok) return;
        await nextFrame();
        await nextFrame();
      } catch {
        return;
      }
    }
    try {
      await restorePlace(sourcePlace);
    } catch {
      /* the source place is best-effort */
    }
  };
  if (result.chapterIndex !== st.chapterIndex || !st.chapter || !st.pageView || st.pageView.hidden) {
    if (typeof markPending === 'function') {
      markPending({ chapterIndex: result.chapterIndex, occurrence: result.occurrence });
    }
    const ok = await loadChapterIndex(result.chapterIndex, { force: Boolean(st.pageView && st.pageView.hidden) });
    if (!ok) return false;
    changedChapter = true;
    // Let the shell's own post-render restore/save turn finish and the new
    // chapter settle before we place and validate the match.
    await nextFrame();
    await nextFrame();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  const built = searchTextForLiveChapter();
  const query = normaliseQuery(st.search.query);
  const hits = findOccurrences(built.text, query);
  let hit = hits[Math.min(result.occurrence, hits.length - 1)];
  if (!hit) {
    // Fall back to the recorded normalised offset if the live text is same.
    if (Number.isFinite(result.start)) hit = { start: result.start, end: result.end };
    else {
      await failRestoreSource();
      return false;
    }
  }
  const startMap = built.map[hit.start];
  const endMap = built.map[Math.max(hit.start, hit.end - 1)];
  if (!startMap || !endMap) {
    await failRestoreSource();
    return false;
  }
  const range = document.createRange();
  try {
    range.setStart(startMap.node, startMap.offset);
    range.setEnd(endMap.node, endMap.offset + 1);
  } catch {
    await failRestoreSource();
    return false;
  }
  const visibleRects = (list) =>
    list.filter((r) => r && r.width > 0.5 && r.height > 0.5);
  const rectOnScreen = (r, clip) =>
    clip
      ? r.right > clip.left + 0.5 &&
        r.left < clip.right - 0.5 &&
        r.bottom > clip.top + 0.5 &&
        r.top < clip.bottom - 0.5
      : true;
  const safeScrollTop = (clip) => {
    let safeBottom = clip.bottom;
    if (st.searchPanel && !st.searchPanel.hidden) {
      const pr = st.searchPanel.getBoundingClientRect();
      // A bottom sheet covering the reading width: keep the hit above it.
      if (pr.width >= clip.width * 0.7 && pr.top < clip.bottom && pr.bottom > clip.top) {
        safeBottom = Math.min(safeBottom, pr.top - 12);
      }
    }
    const safeTop = clip.top + 12;
    return safeTop + Math.min(90, Math.max(0, (safeBottom - safeTop) * 0.18));
  };
  let onScreen = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    let rects = visibleRects([...range.getClientRects()]);
    let first = rects[0] || range.getBoundingClientRect();
    if (!first || first.width <= 0.5 || first.height <= 0.5) break;
    const clip = st.clip ? st.clip.getBoundingClientRect() : null;
    const hitRect = clip ? rects.find((r) => rectOnScreen(r, clip)) : first;
    if (hitRect) {
      onScreen = hitRect;
      break;
    }
    if (!clip) break;
    if (st.mode === 'paginated') {
      const m = measurePx();
      if (!m || !st.strip) break;
      const sr = st.strip.getBoundingClientRect();
      let next = clamp(Math.floor((first.left - sr.left) / m + 1e-4), 0, Math.max(0, st.pages - 1));
      if (next === st.page) {
        const dir = first.right <= clip.left + 0.5 ? -1 : 1;
        next = clamp(st.page + dir, 0, Math.max(0, st.pages - 1));
      }
      if (next === st.page) break;
      st.page = next;
      applyPage(false);
    } else if (st.clip) {
      const targetTop = safeScrollTop(clip);
      const nextScroll = Math.max(0, st.clip.scrollTop + (first.top - targetTop));
      if (Math.abs(nextScroll - st.clip.scrollTop) < 0.5) break;
      st.clip.scrollTop = nextScroll;
    } else break;
  }
  if (!onScreen) {
    await failRestoreSource();
    return false;
  }
  let first = onScreen;
  st.restoredLocator = null;
  st.forcedFraction = null;
  st.pinnedReading = null;
  const canonLen = st.anchorChapter && st.anchorChapter.text ? st.anchorChapter.text.length : 0;
  const pStart = paragraphOffsetForPoint(startMap.node, startMap.offset);
  const pEnd = Math.min(canonLen > 0 ? canonLen : pStart + 64, pStart + 64);
  st.readingAnchor = {
    chapterIndex: st.chapterIndex,
    offset: hit.start,
    length: built.text.length,
    pStart,
    pEnd,
  };
  const freshLoc = makeReaderLocator(pStart, pEnd);
  if (freshLoc && freshLoc.quote) st.restoredLocator = freshLoc;
  const added = paintSearchHighlight([range], true);
  if (!added) {
    clearSearchHighlight();
    if (changedChapter) await failRestoreSource();
    return false;
  }
  try {
    if (typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function') {
      const h = new Highlight(range);
      CSS.highlights.set('gutter-search', h);
    }
  } catch {
    /* overlay boxes remain the visible highlight */
  }
  if (sourcePlace) pushHistory(sourcePlace);
  updateProgress();
  updateBookmarkState();
  if (record) rememberDestination();
  scheduleShellSave();
  return true;
}

async function activateSearchResult(i) {
  const result = st.search.results[i];
  if (!result) return;
  const panel = st.searchPanel;
  const input = panel && panel.querySelector('.g-search-input');
  const inputHadFocus = Boolean(input && document.activeElement === input);
  const phone = typeof window !== 'undefined' && window.innerWidth <= 780;
  if (phone && panel) {
    panel.classList.add('is-collapsed');
    const tog = panel.querySelector('.g-search-toggle');
    if (tog) tog.hidden = false;
  }
  st.search.active = i;
  renderSearchResults();
  st.suppressHeadingFocus = true;
  let ok = false;
  try {
    ok = await locateAndShowMatch(result);
  } finally {
    st.suppressHeadingFocus = false;
  }
  if (!ok) {
    const list = st.searchPanel && st.searchPanel.querySelector('.g-search-results');
    if (list) {
      const note = document.createElement('p');
      note.className = 'g-search-error';
      note.textContent = 'That match could not be located on the rendered page, so Gutter did not jump to a guess.';
      list.prepend(note);
    }
  }
  updateSearchCount();
  const total = st.search.results.length;
  if (ok && total) {
    if (st.announceTimer) {
      clearTimeout(st.announceTimer);
      st.announceTimer = null;
    }
    announce(`Match ${i + 1} of ${total} in ${chapterLabelFor(result.chapterIndex)}`);
  }
  if (panel && !panel.hidden) {
    const active = document.activeElement;
    const focusLost =
      !active ||
      active === document.body ||
      active === st.pageHeading ||
      !panel.contains(active);
    if (input && input.offsetParent !== null && (inputHadFocus || focusLost)) {
      try {
        input.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    } else if (focusLost) {
      const collapsed = panel.classList.contains('is-collapsed');
      const fallback =
        (collapsed && panel.querySelector('.g-search-next:not([disabled])')) ||
        (collapsed && panel.querySelector('.g-search-prev:not([disabled])')) ||
        panel.querySelector('.g-search-toggle:not([hidden])') ||
        panel.querySelector('.g-search-close');
      if (fallback && typeof fallback.focus === 'function') {
        try {
          fallback.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
    }
  }
}

function openSearchPanel() {
  if (!st.searchPanel) return;
  closeTransientExcept('search');
  st.searchPanel.classList.remove('is-collapsed');
  const searchTog = st.searchPanel.querySelector('.g-search-toggle');
  if (searchTog) searchTog.hidden = true;
  st.searchPanel.hidden = false;
  restoreReaderBackgroundIfIdle();
  if (st.searchOpen) st.searchOpen.setAttribute('aria-expanded', 'true');
  const input = st.searchPanel.querySelector('.g-search-input');
  if (input) {
    try {
      input.focus({ preventScroll: true });
      input.select();
    } catch {
      /* ignore */
    }
  }
  updateSearchCount();
}

function closeTransient() {
  closeTransientExcept('none');
}

function closeTransientExcept(kind) {
  if (kind !== 'aa') closePanel(false);
  if (kind !== 'search') closeSearchPanel(false);
  if (kind !== 'bookmarks') closeBookmarksSheet(false);
  if (kind !== 'progress') closeProgressPopover(false);
  if (kind !== 'footnote') closeFootnotePopup(false);
  if (kind !== 'notebook') closeNotebook(false);
  if (kind !== 'note') closeNoteSurfaces();
  restoreReaderBackgroundIfIdle();
}

// ------------------------------------------------------------- bookmarks

function syncCurrentBookmarks() {
  const sha = currentBookSha();
  st.bookmarks = sha && Array.isArray(st.bookmarksByBook[sha]) ? st.bookmarksByBook[sha] : [];
}

function persistBookmarks() {
  const sha = currentBookSha();
  if (!sha) return;
  st.bookmarksByBook[sha] = st.bookmarks.map((b) => ({ ...b }));
  writeLocalJson(BOOKMARKS_KEY, st.bookmarksByBook);
  writeTextAtomic(
    READING_PREF_DIR,
    BOOKMARKS_PREF_NAME,
    JSON.stringify({
      format: 'gutter-bookmarks/1',
      schema_version: 2,
      ...st.bookmarksByBook,
    })
  ).catch(() => {});
}

function bookmarkMatchesLocator(bookmark, locator) {
  if (!bookmark || !locator) return false;
  return (
    bookmark.spine_index === locator.spine_index &&
    bookmark.chapter_hash === locator.chapter_hash &&
    Math.abs(Number(bookmark.locator && bookmark.locator.char_start) - Number(locator.char_start)) <= 4
  );
}

function currentBookmark() {
  const loc = effectiveLocator();
  if (!loc) return null;
  return st.bookmarks.find((b) => bookmarkMatchesLocator(b, loc)) || null;
}

function updateBookmarkState() {
  if (!st.bookmarkToggle) return;
  const has = Boolean(currentBookmark());
  st.bookmarkToggle.setAttribute('aria-pressed', has ? 'true' : 'false');
  st.bookmarkToggle.setAttribute('data-bookmarked', has ? 'true' : 'false');
  st.bookmarkToggle.classList.toggle('is-marked', has);
  st.bookmarkToggle.title = has ? 'Bookmark this place. Saved; choose it again to remove.' : 'Bookmark this place';
  st.bookmarkToggle.setAttribute('aria-label', 'Bookmark this place');
  if (st.bookmarksOpen) {
    const count = st.bookmarks.length;
    st.bookmarksOpen.textContent = count ? `Bookmarks (${count})` : 'Bookmarks';
    st.bookmarksOpen.setAttribute('aria-label', count ? `Bookmarks, ${count} saved` : 'Bookmarks');
  }
  if (st.bookmarksCount) {
    const count = st.bookmarks.length;
    st.bookmarksCount.textContent = count ? `${count} saved` : '';
    st.bookmarksCount.hidden = !count;
  }
}

function toggleBookmark() {
  if (!st.chapter) return;
  const loc = effectiveLocator();
  if (!loc) {
    showRouteError('Gutter could not find the words at this place, so it did not save a bookmark.');
    return;
  }
  const existing = currentBookmark();
  if (existing) {
    st.bookmarks = st.bookmarks.filter((b) => b.id !== existing.id);
    persistBookmarks();
    updateBookmarkState();
    renderBookmarksList();
    announce('Bookmark removed.');
    return;
  }
  const start = Number.isFinite(loc.char_start) ? loc.char_start : 0;
  const end = Number.isFinite(loc.char_end) ? loc.char_end : start + 64;
  const quote = String(loc.quote || '').trim() || (chapterLabelFor(st.chapterIndex));
  const entry = {
    id: `bm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    spine_index: st.chapterIndex,
    chapter_hash: loc.chapter_hash || chapterHash(),
    chapter_label: chapterLabelFor(st.chapterIndex),
    locator: { ...loc, id: `bm_${Date.now().toString(36)}` },
    quote,
    name: '',
    created: new Date().toISOString(),
  };
  st.bookmarks.push(entry);
  persistBookmarks();
  updateBookmarkState();
  renderBookmarksList();
  announce(`Bookmark saved at ${chapterLabelFor(st.chapterIndex)}.`);
}

function closeBookmarksSheet(focusBack = true) {
  if (!st.bookmarksSheet) return;
  const wasOpen = !st.bookmarksSheet.hidden;
  st.bookmarksSheet.hidden = true;
  restoreReaderBackgroundIfIdle();
  if (wasOpen && focusBack) {
    const target = st.bookmarksOpen || st.bookmarkToggle;
    if (target && typeof target.focus === 'function') {
      try {
        target.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
  }
}

function relativeDate(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return 'saved earlier';
  const diff = Math.max(0, Date.now() - t);
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'saved just now';
  if (mins < 60) return `saved ${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `saved ${hrs} h ago`;
  const days = Math.floor(hrs / 24);
  return `saved ${days} ${days === 1 ? 'day' : 'days'} ago`;
}

function renderBookmarksList() {
  if (!st.bookmarksSheet) return;
  const list = st.bookmarksSheet.querySelector('.g-bookmarks-list');
  const empty = st.bookmarksSheet.querySelector('.g-bookmarks-empty');
  if (!list) return;
  list.textContent = '';
  if (!st.bookmarks.length) {
    if (empty) empty.hidden = false;
    return;
  }
  if (empty) empty.hidden = true;
  let renamingId = st.bookmarksSheet._renamingId || null;
  for (const bm of st.bookmarks) {
    const li = document.createElement('li');
    li.className = 'g-bookmark-row';
    li.setAttribute('data-bookmark-id', bm.id);

    const main = button('g-bookmark-jump', '');
    main.type = 'button';
    main.setAttribute('aria-label', `Jump to bookmark: ${bm.name || bm.quote}`);
    main.addEventListener('click', () => jumpToBookmark(bm));

    const preview = document.createElement('span');
    preview.className = 'g-bookmark-quote';
    preview.textContent = `“${cleanSpace(bm.name || bm.quote)}”`;
    const meta = document.createElement('span');
    meta.className = 'g-bookmark-meta';
    meta.textContent = `${bm.chapter_label || chapterLabelFor(bm.spine_index)} · ${relativeDate(bm.created)}`;
    main.append(preview, meta);

    const actions = document.createElement('span');
    actions.className = 'g-bookmark-actions';

    if (renamingId === bm.id) {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'g-bookmark-rename-input';
      input.value = bm.name || bm.quote;
      input.setAttribute('aria-label', 'Bookmark name');
      const save = button('g-bookmark-action', 'Save');
      save.addEventListener('click', () => {
        bm.name = cleanSpace(input.value);
        st.bookmarksSheet._renamingId = null;
        persistBookmarks();
        renderBookmarksList();
      });
      const cancel = button('g-bookmark-action', 'Cancel');
      cancel.addEventListener('click', () => {
        st.bookmarksSheet._renamingId = null;
        renderBookmarksList();
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          save.click();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          cancel.click();
        }
      });
      actions.append(input, save, cancel);
    } else {
      const rename = button('g-bookmark-action', 'Rename');
      rename.setAttribute('aria-label', `Rename bookmark: ${bm.name || bm.quote}`);
      rename.addEventListener('click', () => {
        st.bookmarksSheet._renamingId = bm.id;
        renderBookmarksList();
        const inp = st.bookmarksSheet.querySelector('.g-bookmark-rename-input');
        if (inp) inp.focus();
      });
      const del = button('g-bookmark-action', 'Delete');
      del.setAttribute('aria-label', `Delete bookmark: ${bm.name || bm.quote}`);
      del.addEventListener('click', () => {
        st.bookmarks = st.bookmarks.filter((x) => x.id !== bm.id);
        persistBookmarks();
        updateBookmarkState();
        renderBookmarksList();
        announce('Bookmark deleted.');
      });
      actions.append(rename, del);
    }
    li.append(main, actions);
    const problem = document.createElement('p');
    problem.className = 'g-bookmark-problem';
    problem.hidden = !bm._missing;
    if (bm._missing) problem.textContent = 'Cannot place these words in this edition. You can delete this bookmark.';
    li.append(problem);
    list.append(li);
  }
}

function openBookmarksSheet() {
  if (!st.bookmarksSheet) return;
  closeTransientExcept('bookmarks');
  renderBookmarksList();
  st.bookmarksSheet.hidden = false;
  restoreReaderBackgroundIfIdle();
  const first = st.bookmarksSheet.querySelector('.g-bookmark-jump, .g-bookmarks-close');
  if (first) {
    try {
      first.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

async function jumpToBookmark(bm) {
  if (!bm) return;
  const targetIndex = Number.isInteger(bm.spine_index) ? bm.spine_index : spineIndexForPath((bm.locator && bm.locator.path) || '');
  if (targetIndex < 0 || targetIndex >= spineOf().length) {
    bm._missing = true;
    renderBookmarksList();
    announce('That bookmark cannot be placed in this edition.');
    return;
  }
  const record = st.pageView && !st.pageView.hidden && st.chapter;
  if (record) pushHistory(currentPlace());
  const loc = bm.locator || {
    spine_index: targetIndex,
    chapter_hash: bm.chapter_hash || (spineOf()[targetIndex] && spineOf()[targetIndex].sha256) || '',
    char_start: 0,
    char_end: 0,
    quote: bm.quote || '',
    prefix: '',
    suffix: '',
  };
  if (targetIndex !== st.chapterIndex) {
    const ok = await loadChapterIndex(targetIndex);
    if (!ok) {
      bm._missing = true;
      renderBookmarksList();
      return;
    }
    await nextFrame();
    await nextFrame();
  }
  let restored = false;
  if (st.anchor && typeof st.anchor.restorePosition === 'function') {
    try {
      const res = callAnchorRestorePosition(loc);
      if (res && !res.fallback && (res.status === 'exact' || res.status === 'rebased')) {
        st.restoredLocator = { ...loc };
        restored = true;
      }
    } catch {
      restored = false;
    }
  }
  if (!restored) {
    // Fall back to words inside the rendered page; never guess a wrong spot.
    const built = searchTextForLiveChapter();
    const quote = String(bm.quote || (loc && loc.quote) || '').replace(/\s+/g, ' ').trim();
    if (quote) {
      const at = built.text.indexOf(quote.slice(0, Math.min(40, quote.length)));
      if (at >= 0) {
        const sm = built.map[at];
        const em = built.map[Math.min(built.text.length - 1, at + Math.max(1, quote.length - 1))];
        if (sm && em) {
          const range = document.createRange();
          try {
            range.setStart(sm.node, sm.offset);
            range.setEnd(em.node, em.offset + 1);
            const rect = [...range.getClientRects()].find((r) => r.width > 0.5) || range.getBoundingClientRect();
            if (rect && rect.height > 0) {
              if (st.mode === 'paginated') {
                const m = measurePx();
                const sr = st.strip.getBoundingClientRect();
                if (m) {
                  st.page = clamp(Math.floor((rect.left - sr.left) / m + 1e-4), 0, Math.max(0, st.pages - 1));
                  applyPage(false);
                }
              } else if (st.clip) {
                const cr = st.clip.getBoundingClientRect();
                st.clip.scrollTop = Math.max(0, st.clip.scrollTop + (rect.top - cr.top) - 12);
              }
              restored = true;
              const canonLen = st.anchorChapter && st.anchorChapter.text ? st.anchorChapter.text.length : 0;
              const pStart = paragraphOffsetForPoint(sm.node, sm.offset);
              const pEnd = Math.min(canonLen > 0 ? canonLen : pStart + 64, pStart + 64);
              st.readingAnchor = {
                chapterIndex: st.chapterIndex,
                offset: at,
                length: built.text.length,
                pStart,
                pEnd,
              };
              const freshLoc = makeReaderLocator(pStart, pEnd);
              if (freshLoc && freshLoc.quote) st.restoredLocator = freshLoc;
              paintSearchHighlight([range], true);
              setTimeout(() => clearSearchHighlight(), 1600);
            }
          } catch {
            restored = false;
          }
        }
      }
    }
  }
  if (!restored) {
    bm._missing = true;
    renderBookmarksList();
    showRouteError('That bookmark’s words could not be placed in this edition.');
    announce('That bookmark cannot be placed in this edition.');
    return;
  }
  bm._missing = false;
  st.currentFragment = '';
  updateTocCurrent();
  if (record) rememberDestination();
  updateProgress();
  updateBookmarkState();
  updateHistoryControls();
  closeBookmarksSheet(false);
  scheduleShellSave();
  announce(`Jumped to bookmark in ${chapterLabelFor(targetIndex)}.`);
}

// --------------------------------------------------------- progress scrubber

function progressSummaryText(pct) {
  const pg = pageReadout();
  return `${Math.round(pct)}% · ${chapterLabelFor(st.chapterIndex)} · page ${pg.page} of ${pg.total}`;
}

function closeProgressPopover(focusBack = true) {
  if (!st.progressPopover) return;
  const wasOpen = !st.progressPopover.hidden;
  const session = st.progressSession;
  if (wasOpen && session && session.dirty && !session.committed) {
    session.canceled = true;
    session.dirty = false;
    const pct = currentPercent();
    const range = st.progressPopover.querySelector('.g-pop-range');
    if (range) range.value = String(Math.round(pct * 10));
    const num = st.progressPopover.querySelector('.g-pop-number');
    if (num) num.value = String(Math.round(pct));
    const out = st.progressPopover.querySelector('.g-pop-current');
    if (out) out.textContent = progressSummaryText(pct);
  }
  st.progressPopover.hidden = true;
  restoreReaderBackgroundIfIdle();
  st.progressSession = null;
  if (wasOpen && focusBack && st.readoutBtn && typeof st.readoutBtn.focus === 'function') {
    try {
      st.readoutBtn.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
  if (st.popoverTimer) {
    clearTimeout(st.popoverTimer);
    st.popoverTimer = null;
  }
  if (st.readoutBtn) st.readoutBtn.setAttribute('aria-expanded', 'false');
}

function updateScrubberIfOpen(opts = {}) {
  if (!st.progressPopover) return;
  if (st.progressPopover.hidden && !opts.force) return;
  const session = st.progressSession;
  if (session && session.dirty && !opts.force) return;
  const pct = currentPercent();
  const range = st.progressPopover.querySelector('.g-pop-range');
  if (range && (document.activeElement !== range || opts.force)) range.value = String(Math.round(pct * 10));
  const num = st.progressPopover.querySelector('.g-pop-number');
  if (num && (document.activeElement !== num || opts.force)) num.value = String(Math.round(pct));
  const out = st.progressPopover.querySelector('.g-pop-current');
  if (out && !(session && session.dirty)) out.textContent = progressSummaryText(pct);
  const select = st.progressPopover.querySelector('.g-pop-chapter');
  if (select) {
    if (!select.options.length) fillChapterSelect(select);
    if (Number(select.value) !== st.chapterIndex) select.value = String(st.chapterIndex);
  }
}

function setScrubberPreview(rawValue) {
  if (!st.progressPopover || !st.progressSession) return;
  const range = st.progressPopover.querySelector('.g-pop-range');
  const pct = clamp(Number(rawValue) / 10, 0, 100);
  st.progressSession.previewPct = pct;
  st.progressSession.dirty = true;
  st.progressSession.canceled = false;
  if (range) range.value = String(Math.round(pct * 10));
  const num = st.progressPopover.querySelector('.g-pop-number');
  if (num) num.value = String(Math.round(pct));
  const out = st.progressPopover.querySelector('.g-pop-current');
  if (out) {
    const target = percentTarget(pct);
    out.textContent = `Preview ${Math.round(pct)}% · ${chapterLabelFor(target.index)}`;
  }
}

function commitScrubberPreview() {
  const session = st.progressSession;
  if (!session || !st.progressPopover || st.progressPopover.hidden) return;
  if (session.canceled || !session.dirty) return;
  session.dirty = false;
  session.committed = true;
  const pct = session.previewPct;
  goToPercent(pct).then(() => {
    if (st.progressSession === session) {
      session.committed = true;
      updateScrubberIfOpen();
    }
  });
}

function applyOffsetFractionLive(frac) {
  const wrapper = st.text && st.text.querySelector('.g-book-body');
  if (!wrapper) return;
  const built = buildSearchText(wrapper);
  const len = built.text.length;
  if (!len) return;
  let idx = Math.floor(clamp(frac, 0, 1) * Math.max(0, len - 1));
  while (idx < len && !built.map[idx] && idx > 0) idx++;
  while (idx > 0 && !built.map[idx]) idx--;
  const m = built.map[idx];
  if (!m) return;
  const range = document.createRange();
  try {
    range.setStart(m.node, m.offset);
    range.setEnd(m.node, Math.min(m.node.nodeValue.length, m.offset + 1));
  } catch {
    return;
  }
  const rect = [...range.getClientRects()].find((r) => r.width > 0.5) || range.getBoundingClientRect();
  st.restoredLocator = null;
  if (rect && rect.height > 0) {
    if (st.mode === 'paginated') {
      const measure = measurePx();
      const sr = st.strip.getBoundingClientRect();
      if (measure) {
        const col = Math.max(0, Math.floor((rect.left - sr.left) / measure + 1e-4));
        st.page = clamp(col, 0, Math.max(0, st.pages - 1));
        applyPage(false);
      }
    } else if (st.clip) {
      const cr = st.clip.getBoundingClientRect();
      st.clip.scrollTop = Math.max(0, st.clip.scrollTop + (rect.top - cr.top) - cr.height * 0.2);
    }
  }
  st.forcedFraction = { index: st.chapterIndex, frac: clamp(frac, 0, 1) };
  st.pinnedReading = { chapterIndex: st.chapterIndex, offset: idx, length: len };
  const canonLen = st.anchorChapter && st.anchorChapter.text ? st.anchorChapter.text.length : 0;
  const pStart = paragraphOffsetForPoint(m.node, m.offset);
  const pEnd = Math.min(canonLen > 0 ? canonLen : pStart + 64, pStart + 64);
  st.readingAnchor = { chapterIndex: st.chapterIndex, offset: idx, length: len, pStart, pEnd };
  const freshLoc = makeReaderLocator(pStart, pEnd);
  if (freshLoc && freshLoc.quote) st.restoredLocator = freshLoc;
  updateTocCurrent();
  updateProgress();
  updateBookmarkState();
  scheduleShellSave();
}

async function goToChapterOffset(index, frac, opts = {}) {
  if (index < 0 || index >= spineOf().length) return false;
  const record = opts.recordHistory !== false && st.pageView && !st.pageView.hidden && st.chapter;
  if (record) pushHistory(currentPlace());
  if (index !== st.chapterIndex) {
    const ok = await loadChapterIndex(index);
    if (!ok) return false;
    await nextFrame();
    await nextFrame();
  }
  applyOffsetFractionLive(frac);
  if (record) rememberDestination();
  return true;
}

function percentTarget(pct) {
  const p = clamp(pct, 0, 100);
  const { weights, total } = bookWeights();
  const target = (total * p) / 100;
  let index = 0;
  let before = 0;
  for (let i = 0; i < weights.length; i++) {
    if (target <= before + weights[i] || i === weights.length - 1) {
      index = i;
      break;
    }
    before += weights[i];
  }
  const w = weights[index] || 1;
  return { index, frac: clamp((target - before) / w, 0, 1) };
}

async function goToPercent(pct) {
  const t = percentTarget(pct);
  await goToChapterOffset(t.index, t.frac, { recordHistory: true });
  updateScrubberIfOpen();
  return true;
}

function fillChapterSelect(select) {
  select.textContent = '';
  const spine = spineOf();
  for (let i = 0; i < spine.length; i++) {
    const opt = document.createElement('option');
    opt.value = String(i);
    opt.textContent = chapterLabelFor(i);
    select.append(opt);
  }
}

function openProgressPopover() {
  if (!st.progressPopover) return;
  closeTransientExcept('progress');
  const pct = currentPercent();
  st.progressPopover.hidden = false;
  restoreReaderBackgroundIfIdle();
  st.progressSession = {
    previewPct: pct,
    dirty: false,
    committed: false,
    canceled: false,
  };
  const range = st.progressPopover.querySelector('.g-pop-range');
  if (range) range.value = String(Math.round(pct * 10));
  const num = st.progressPopover.querySelector('.g-pop-number');
  if (num) num.value = String(Math.round(pct));
  const select = st.progressPopover.querySelector('.g-pop-chapter');
  if (select) {
    if (!select.options.length) fillChapterSelect(select);
    select.value = String(st.chapterIndex);
  }
  fillProgressSegments();
  updateScrubberIfOpen({ force: true });
  if (st.readoutBtn) st.readoutBtn.setAttribute('aria-expanded', 'true');
  if (range) {
    try {
      range.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function fillProgressSegments() {
  const host = st.progressPopover && st.progressPopover.querySelector('.g-pop-segments');
  if (!host) return;
  host.textContent = '';
  const { weights, total } = bookWeights();
  const spine = spineOf();
  for (let i = 0; i < weights.length; i++) {
    const b = button('g-pop-segment', '');
    b.type = 'button';
    b.style.flexGrow = String(weights[i]);
    b.style.flexBasis = '0';
    b.setAttribute('aria-label', `Go to ${chapterLabelFor(i)}`);
    b.title = chapterLabelFor(i);
    b.addEventListener('click', () => {
      st.currentFragment = '';
      goToChapterOffset(i, 0, { recordHistory: true }).then(() => updateScrubberIfOpen());
    });
    if (i === st.chapterIndex) b.classList.add('is-current');
    host.append(b);
  }
}

// ------------------------------------------------------------- shell file UI

function contentsCanReturn() {
  return Boolean(st.contentsView && !st.contentsView.hidden && st.chapter && st.contentsOrigin);
}

function updateBackButton() {
  if (!st.backButton) return;
  st.backButton.textContent = contentsCanReturn() ? 'Back to reading' : st.shelfBackLabel || 'Back to shelf';
}

function showContents() {
  if (!st.contentsView) return;
  if (st.pageView && !st.pageView.hidden && st.chapter) {
    try {
      const origin = currentPlace();
      st.contentsOrigin = origin;
      rememberChapterPlace(origin.index, origin);
    } catch {
      st.contentsOrigin = null;
    }
  }
  st.contentsView.hidden = false;
  st.pageView.hidden = true;
  st.folioHidden = false;
  if (st.folio) st.folio.hidden = true;
  updateBackButton();
  st.navLock = false;
  st.gesture = null;
  st.forcedFraction = null;
  if (document.body) document.body.classList.add('g-reading');
  if (st.root) {
    st.root.hidden = false;
    st.root.dataset.view = 'contents';
  }
  closePanel(false);
  closeTransient();
  updateTocCurrent();
  focusContentsHeading();
}

function showPageView() {
  if (!st.contentsView) return;
  st.contentsView.hidden = true;
  st.pageView.hidden = false;
  if (st.folio) st.folio.hidden = Boolean(st.folioHidden);
  updateBackButton();
  if (document.body) document.body.classList.add('g-reading');
  if (st.root) {
    st.root.hidden = false;
    st.root.dataset.view = 'page';
  }
  updateTocCurrent();
  updateProgress();
  updateBookmarkState();
  updateHistoryControls();
}

function focusContentsHeading() {
  if (!st.titleEl || typeof st.titleEl.focus !== 'function') return;
  if (!st.contentsView || st.contentsView.hidden) return;
  try {
    st.titleEl.focus({ preventScroll: true });
  } catch {
    /* ignore */
  }
}

function focusPageHeading() {
  const heading = st.pageHeading;
  if (!heading || typeof heading.focus !== 'function') return;
  if (!st.pageView || st.pageView.hidden) return;
  try {
    heading.focus({ preventScroll: true });
  } catch {
    /* ignore */
  }
}

function wakeChrome() {
  if (!st.root) return;
  st.root.classList.add('g-chrome-awake');
  if (wakeTimer) clearTimeout(wakeTimer);
  wakeTimer = setTimeout(() => {
    wakeTimer = null;
    if (st.root) st.root.classList.remove('g-chrome-awake');
  }, 2600);
}

function lockPanelBackground() {
  if (!st.root) return;
  st.panelLocked = true;
  syncReaderBackgroundLock();
}

function unlockPanelBackground() {
  st.panelLocked = false;
  restoreReaderBackgroundIfIdle();
}

function openPanel() {
  if (!st.panel) return;
  closeTransientExcept('aa');
  applyThemeButtons();
  updateModeButtons();
  syncPrefControls();
  refreshFontAvailability();
  st.panel.hidden = false;
  const trigger = st.root && st.root.querySelector('.g-appearance');
  st.panelReturnFocus = trigger || document.activeElement;
  if (trigger) trigger.setAttribute('aria-expanded', 'true');
  lockPanelBackground();
  const first = st.panel.querySelector('button:not([disabled]), [href], input:not([disabled]), select, textarea');
  if (first && typeof first.focus === 'function') {
    try {
      first.focus({ preventScroll: true });
    } catch {
      /* panel remains reachable by Tab */
    }
  }
}

function closePanel(focusBack = true) {
  if (!st.panel) return;
  const wasOpen = !st.panel.hidden;
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const activeInPanel = Boolean(active && st.panel.contains(active));
  st.panel.hidden = true;
  if (st.panelTimer) clearTimeout(st.panelTimer);
  st.panelTimer = null;
  const trigger = (st.root && st.root.querySelector('.g-appearance')) || st.panelReturnFocus;
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
  unlockPanelBackground();
  restoreReaderBackgroundIfIdle();
  if (wasOpen && focusBack && trigger && typeof trigger.focus === 'function') {
    if (activeInPanel || active === document.body || active === st.panel) {
      try {
        trigger.focus({ preventScroll: true });
      } catch {
        /* focus stays on page */
      }
    }
  }
}

function armPanel() {
  // Kept for compatibility with the existing gesture hooks; the panel stays
  // open until the reader dismisses it so controls can be read and adjusted.
}

// ---------------------------------------------------------------- gestures

function onWindowPointerDown(event) {
  if (!st.surface || !st.pageView || st.pageView.hidden) return;
  if (event.isPrimary === false) return;
  if (st.gesture) return;
  const target = event.target;
  let overlayWasOpen = false;
  if (st.panel && !st.panel.hidden) {
    overlayWasOpen = true;
    const insidePanel = target && target.closest && (target.closest('.g-panel') || target.closest('.g-appearance'));
    if (!insidePanel) closePanel();
  }
  if (!overlayWasOpen && overlayOpen()) overlayWasOpen = true;
  const now = nowMs();
  const blocked =
    overlayWasOpen ||
    targetIsProtected(target) ||
    selectionActive() ||
    st.navLock ||
    now < st.navGraceUntil ||
    (event.button != null && event.button !== 0);
  st.gesture = {
    id: event.pointerId,
    pointerType: event.pointerType || 'mouse',
    x0: event.clientX,
    y0: event.clientY,
    x: event.clientX,
    y: event.clientY,
    t0: now,
    zone: zoneForClientX(event.clientX),
    blocked,
  };
}

function onWindowPointerMove(event) {
  const g = st.gesture;
  if (!g || g.id !== event.pointerId) return;
  g.x = event.clientX;
  g.y = event.clientY;
}

function onWindowPointerCancel(event) {
  const g = st.gesture;
  if (!g || g.id !== event.pointerId) return;
  st.gesture = null;
}

function canToggleFolioFor(pointerType) {
  if (pointerType === 'touch' || pointerType === 'pen') return true;
  try {
    return Boolean(typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(max-width: 720px)').matches);
  } catch {
    return false;
  }
}

function toggleFolio() {
  if (!st.pageView || st.pageView.hidden || !st.folio) return false;
  st.folioHidden = !st.folioHidden;
  st.folio.hidden = st.folioHidden;
  return true;
}

function onWindowPointerUp(event) {
  const g = st.gesture;
  if (!g || g.id !== event.pointerId) return;
  st.gesture = null;
  g.x = event.clientX;
  g.y = event.clientY;
  if (!st.pageView || st.pageView.hidden) return;
  if (g.blocked) return;
  if (st.mode !== 'paginated' && st.mode !== 'scrolled') return;
  if (st.navLock || nowMs() < st.navGraceUntil) return;
  if (selectionActive()) return;
  const dx = g.x - g.x0;
  const dy = g.y - g.y0;
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  const isTouch = g.pointerType === 'touch' || g.pointerType === 'pen';
  if (st.mode === 'scrolled') {
    if (Math.max(ax, ay) <= (isTouch ? 12 : 8) && canToggleFolioFor(g.pointerType)) toggleFolio();
    return;
  }
  if (isTouch) {
    if (ax >= 40 && ax > 1.2 * ay) {
      st.forcedFraction = null;
      turn(dx < 0 ? 1 : -1);
      return;
    }
    if (Math.max(ax, ay) <= 12) {
      if (g.zone === 'right') {
        st.forcedFraction = null;
        turn(1);
      } else if (g.zone === 'left') {
        st.forcedFraction = null;
        turn(-1);
      } else {
        toggleFolio();
      }
    }
    return;
  }
  if (g.pointerType === 'mouse') {
    if (Math.max(ax, ay) <= 8) {
      if (g.zone === 'right') {
        st.forcedFraction = null;
        turn(1);
      } else if (g.zone === 'left') {
        st.forcedFraction = null;
        turn(-1);
      } else if (canToggleFolioFor(g.pointerType)) {
        toggleFolio();
      }
    }
  }
}

function turn(delta) {
  if (st.mode !== 'paginated' || !st.pageView || st.pageView.hidden) return false;
  const now = nowMs();
  if (st.navLock || now < st.navGraceUntil) return true;
  const next = st.page + delta;
  if (next >= 0 && next <= st.pages - 1) {
    clearSearchHighlight();
    st.search.active = -1;
    st.page = next;
    st.restoredLocator = null;
    st.forcedFraction = null;
    st.pinnedReading = null;
    st.readingAnchor = null;
    applyPage(true);
    updateProgress();
    updateBookmarkState();
    if (st.anchor) st.anchor.onLayout('page-turn');
    updateTocCurrent();
    scheduleShellSave();
    setTimeout(() => {
      if (st.page === next && st.mode === 'paginated') {
        updateProgress();
        updateBookmarkState();
      }
    }, 150);
    return true;
  }
  if (delta > 0 && st.hasNext) return requestFlow(1);
  if (delta < 0 && st.hasPrev) return requestFlow(-1);
  return false;
}

function requestFlow(delta) {
  if (st.navLock) return true;
  const now = nowMs();
  if (now < st.navGraceUntil) return true;
  if (delta > 0 ? !st.hasNext : !st.hasPrev) return false;
  if (typeof st.onNavigate !== 'function') return false;
  st.navLock = true;
  st.navGraceUntil = now + 200;
  st.restoredLocator = null;
  let pending = null;
  try {
    pending = st.onNavigate(delta);
  } catch {
    st.navLock = false;
    return false;
  }
  if (pending && typeof pending.then === 'function') {
    pending.then(
      (ok) => {
        if (ok === false) st.navLock = false;
      },
      () => {
        st.navLock = false;
      }
    );
  }
  return true;
}

function updateChapterEnd() {
  const end = st.chapterEnd;
  if (!end) return;
  end.textContent = '';
  end.hidden = true;
  if (!st.root || st.mode !== 'scrolled') return;
  if (!st.text || !st.text.children.length) return;
  end.hidden = false;
  if (st.hasNext) {
    const label = st.nextLabel || `Chapter ${st.chapterIndex + 2}`;
    const line = document.createElement('p');
    line.className = 'g-chapter-end-line';
    line.textContent = 'Next chapter';
    const nextButton = button('g-chapter-end-next', label);
    nextButton.setAttribute('aria-label', `Next chapter: ${label}`);
    nextButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      requestFlow(1);
    });
    end.append(line, nextButton);
  } else {
    const line = document.createElement('p');
    line.className = 'g-chapter-end-line g-chapter-end-last';
    line.textContent = 'The end';
    end.append(line);
  }
}

function setMode(mode, options = {}) {
  const next = mode === 'scrolled' ? 'scrolled' : 'paginated';
  if (options.commit !== false) {
    const sha = currentBookSha();
    if (st.scopeBook && sha && st.bookPrefs[sha]) {
      st.bookPrefs[sha] = { ...st.bookPrefs[sha], mode: next, updated_at: Date.now() };
      persistBookPrefs();
    } else {
      try {
        localStorage.setItem(MODE_KEY, next);
      } catch {
        /* storage may be unavailable; the in-memory mode still applies */
      }
    }
  }
  if (!st.pageView || next === st.mode) {
    updateModeButtons();
    return;
  }
  const anchor = captureReadingAnchor();
  const loc = effectiveLocator();
  const oldPage = st.page;
  const oldScroll = st.clip ? st.clip.scrollTop : 0;
  st.mode = next;
  st.root.dataset.mode = st.mode;
  readingModeAnnounce();
  st.restoredLocator = null;
  st.pinnedReading = null;
  st.forcedFraction = null;
  if (st.mode === 'scrolled') {
    st.strip.style.transition = 'none';
    st.strip.style.transform = 'translateX(0px)';
    if (st.clip) st.clip.scrollTop = 0;
  } else {
    if (st.clip) st.clip.scrollTop = 0;
    st.strip.style.transition = 'none';
    st.strip.style.transform = 'translateX(0px)';
  }
  updateModeButtons();
  updateChapterEnd();
  layout();
  let restored = false;
  if (anchor) restored = restoreReadingAnchor(anchor);
  if (!restored && loc && st.anchor && typeof st.anchor.restorePosition === 'function') {
    try {
      const res = callAnchorRestorePosition(loc);
      if (res && !res.fallback && (res.status === 'exact' || res.status === 'rebased')) {
        st.restoredLocator = { ...loc };
        restored = true;
      }
    } catch {
      restored = false;
    }
  }
  if (!restored) {
    if (st.mode === 'paginated') {
      st.page = clamp(oldPage, 0, Math.max(0, st.pages - 1));
      applyPage(false);
    } else if (st.clip) {
      st.clip.scrollTop = oldScroll;
    }
  } else if (anchor) {
    st.pinnedReading = { chapterIndex: st.chapterIndex, offset: anchor.offset, length: anchor.length };
    st.readingAnchor = {
      chapterIndex: st.chapterIndex,
      offset: anchor.offset,
      length: anchor.length,
      pStart: anchor.pStart,
      pEnd: anchor.pEnd,
    };
    const freshLoc = makeReaderLocator(anchor.pStart, anchor.pEnd);
    if (freshLoc && freshLoc.quote) st.restoredLocator = freshLoc;
  }
  markPlaceRestoreGuard(anchor);
  if (st.anchor) st.anchor.onLayout('mode');
  updateProgress();
  updateBookmarkState();
  updateScrubberIfOpen();
  scheduleShellSave();
}

// ------------------------------------------------------------------- keys

function topTransient() {
  const nb = notebookElement();
  if (nb && elementVisible(nb)) return { el: nb, kind: 'notebook', close: () => closeNotebook(true) };
  const noteEditor = noteEditorElement();
  if (noteEditor) return { el: noteEditor, kind: 'note', close: () => closeNoteSurfaces() };
  const noteCard = noteCardElement();
  if (noteCard) return { el: noteCard, kind: 'note', close: () => closeNoteSurfaces() };
  if (st.footnotePopup && !st.footnotePopup.hidden) return { el: st.footnotePopup, kind: 'footnote', close: () => closeFootnotePopup(true) };
  if (st.searchPanel && !st.searchPanel.hidden) return { el: st.searchPanel, kind: 'search', close: () => closeSearchPanel(true) };
  if (st.progressPopover && !st.progressPopover.hidden) return { el: st.progressPopover, kind: 'progress', close: () => closeProgressPopover(true) };
  if (st.bookmarksSheet && !st.bookmarksSheet.hidden) return { el: st.bookmarksSheet, kind: 'bookmarks', close: () => closeBookmarksSheet(true) };
  if (st.panel && !st.panel.hidden) return { el: st.panel, kind: 'aa', close: () => closePanel(true) };
  return null;
}

function onKeydown(event) {
  if (event.defaultPrevented) return;
  const target = event.target;
  const tag = target && target.tagName ? target.tagName.toLowerCase() : '';
  const inField = tag === 'input' || tag === 'textarea' || tag === 'select' || (target && target.isContentEditable);

  if ((event.ctrlKey || event.metaKey) && !event.altKey && (event.key === 'f' || event.key === 'F')) {
    if (st.pageView && !st.pageView.hidden) {
      event.preventDefault();
      openSearchPanel();
      return;
    }
  }
  if (event.ctrlKey || event.metaKey || event.altKey) {
    if (topTransient()) {
      const t = topTransient();
      if (event.key === 'Escape') {
        event.preventDefault();
        t.close();
      }
    }
    return;
  }

  const trans = topTransient();
  if (trans) {
    if (event.key === 'Escape') {
      event.preventDefault();
      trans.close();
      return;
    }
    if (event.key === 'Tab') {
      const trap = typeof window !== 'undefined' && window.__gutterA11y ? window.__gutterA11y.trapTab(event, trans.el) : false;
      if (trap) return;
    }
    if (trans.kind === 'notebook' || trans.kind === 'note') {
      if (event.key === 'm' || event.key === 'M') {
        event.preventDefault();
        trans.close();
        openPanel();
        return;
      }
      return;
    }
    if (trans.el === st.panel) {
      if (event.key === 'm' || event.key === 'M') {
        event.preventDefault();
        closePanel(true);
        return;
      }
      if (!inField) armPanel();
      return;
    }
    // Search input handles its own keys; Escape above closes the sheet.
    return;
  }

  if (event.key === 'Escape') return;
  if (!st.pageView || st.pageView.hidden) {
    if (event.key === 'c' || event.key === 'C') {
      showContents();
      event.preventDefault();
    }
    return;
  }
  if (event.key === 'm' || event.key === 'M') {
    openPanel();
    event.preventDefault();
    return;
  }
  if ((event.key === 'b' || event.key === 'B') && !inField) {
    toggleBookmark();
    event.preventDefault();
    return;
  }
  if ((event.key === 'c' || event.key === 'C') && !inField) {
    showContents();
    event.preventDefault();
    return;
  }
  if (event.key === '/' && !inField) {
    event.preventDefault();
    openSearchPanel();
    return;
  }
  if (event.key === '[' && !inField) {
    if (st.historyPos > 0) {
      event.preventDefault();
      historyBack();
    }
    return;
  }
  if (event.key === ']' && !inField) {
    if (st.historyPos < st.history.length - 1) {
      event.preventDefault();
      historyForward();
    }
    return;
  }
  if (inField) return;
  if (st.mode !== 'paginated') return;
  if (event.key === 'ArrowRight' || event.key === 'PageDown') {
    if (turn(1)) event.preventDefault();
  } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
    if (turn(-1)) event.preventDefault();
  }
}

function onResize() {
  if (!st.pageView || st.pageView.hidden) return;
  // The browser reflows and may adjust the scroller (scroll anchoring) before
  // our debounced restore runs.  Hold the stored reading anchor across that
  // settling window so the resize-induced scroll events cannot erase the words
  // the person was reading; otherwise the next restore falls back to whatever
  // drifted under the viewport.
  st.resizePending = true;
  holdScroll(600);
  if (st.resizeTimer) clearTimeout(st.resizeTimer);
  st.resizeTimer = setTimeout(() => {
    st.resizeTimer = null;
    preservePlaceAnd(() => layout(), { useStored: true });
    closeFootnotePopup(false);
    st.resizePending = false;
    holdScroll(220);
  }, 80);
}

// -------------------------------------------------------------------- shell

function buildPrefsPanel(panel) {
  const section = (title) => {
    const wrap = div('g-pref-section');
    const h = document.createElement('h3');
    h.className = 'g-pref-heading';
    h.textContent = title;
    wrap.append(h);
    return wrap;
  };
  const label = (text, className = 'g-pref-label') => {
    const el = document.createElement('p');
    el.className = className;
    el.textContent = text;
    return el;
  };
  const helper = (text) => label(text, 'g-pref-help');
  const describe = (el, title, desc) => {
    if (!el) return;
    if (title) el.title = title;
    if (desc || title) el.setAttribute('aria-description', desc || title);
  };

  const own = div('g-panel-own');
  st.panelOwn = own;
  const controls = {};
  st.prefControls = controls;

  const fontNotice = document.createElement('p');
  fontNotice.className = 'g-pref-notice';
  fontNotice.setAttribute('role', 'status');
  fontNotice.setAttribute('aria-live', 'polite');
  fontNotice.hidden = true;
  controls.fontNotice = fontNotice;

  // Text
  const textSec = section('Text');
  textSec.append(label('Typeface'));
  const familyRow = div('g-pref-row');
  controls.family = [];
  for (const [value, name, note] of [
    ['book', 'Book', "Follow the publisher's own typeface"],
    ['serif', 'Serif', "Gutter's Literata reading serif"],
    ['sans', 'Sans', 'A clear sans reading face'],
  ]) {
    const b = button('g-pref-choice', name);
    b.dataset.value = value;
    b.type = 'button';
    describe(b, note, `Typeface: ${name}. ${note}.`);
    b.addEventListener('click', () => {
      setPrefs({ family: value });
      syncPrefControls();
    });
    controls.family.push(b);
    familyRow.append(b);
  }
  textSec.append(familyRow, helper("Book keeps the publisher's own face; Serif and Sans replace it everywhere on this page."));

  const rangeControl = (parentSec, key, labelText, helpText, min, max, step, format) => {
    const lab = document.createElement('label');
    lab.className = 'g-pref-range-label';
    lab.textContent = labelText;
    const row = div('g-pref-range-row');
    const input = document.createElement('input');
    input.type = 'range';
    input.className = 'g-pref-range';
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.setAttribute('aria-label', labelText);
    describe(input, `${labelText}. ${helpText}`, helpText);
    input.dataset.format = format;
    const out = document.createElement('output');
    out.className = 'g-pref-value';
    out.setAttribute('aria-hidden', 'true');
    controls[key] = input;
    controls[`${key}Out`] = out;
    input.addEventListener('input', () => {
      const num = Number(input.value);
      if (key === 'size') setPrefs({ size: num });
      else if (key === 'lineHeight') setPrefs({ lineHeight: num });
      else if (key === 'measure') setPrefs({ measure: num });
      syncPrefControls();
    });
    row.append(input, out);
    lab.append(row);
    parentSec.append(lab);
    if (helpText) parentSec.append(helper(helpText));
  };
  rangeControl(textSec, 'size', 'Text size', 'Sets the base size of the book text; headings scale with it.', 12, 36, 1, 'px');
  rangeControl(textSec, 'lineHeight', 'Leading (line spacing)', 'Distance between lines, tied to a comfortable measure.', 1.1, 2.4, 0.05, 'line');

  // Page
  const pageSec = section('Page');
  rangeControl(pageSec, 'measure', 'Measure', 'Line length. About 66 characters is a comfortable long-form measure.', 40, 96, 1, 'chars');
  pageSec.append(label('Margins'));
  const marginsRow = div('g-pref-row');
  controls.margins = [];
  for (const [value, note] of [
    ['narrow', 'A closer page frame with more text on screen'],
    ['balanced', 'A balanced page frame around the text'],
    ['wide', 'A generous page frame with quieter margins'],
  ]) {
    const b = button('g-pref-choice', value[0].toUpperCase() + value.slice(1));
    b.dataset.value = value;
    b.type = 'button';
    describe(b, `${value[0].toUpperCase() + value.slice(1)} margins. ${note}`, note);
    b.addEventListener('click', () => {
      setPrefs({ margins: value });
      syncPrefControls();
    });
    controls.margins.push(b);
    marginsRow.append(b);
  }
  pageSec.append(marginsRow, helper('The page frame around the text: narrow, balanced or wide.'));

  pageSec.append(label('Alignment'));
  const alignRow = div('g-pref-row');
  controls.align = [];
  for (const [value, name, note] of [
    ['left', 'Left', 'Ragged right edge, even word spacing'],
    ['justify', 'Justified', 'Squares both edges of the text column'],
  ]) {
    const b = button('g-pref-choice', name);
    b.dataset.value = value;
    b.type = 'button';
    describe(b, `${name}. ${note}`, note);
    b.addEventListener('click', () => {
      setPrefs({ align: value });
      syncPrefControls();
    });
    controls.align.push(b);
    alignRow.append(b);
  }
  pageSec.append(alignRow, helper('Left leaves a ragged right edge; Justified squares both edges.'));

  pageSec.append(label('Hyphenation'));
  const hyRow = div('g-pref-row');
  const hy = button('g-pref-choice g-pref-wide', 'On');
  hy.addEventListener('click', () => {
    const next = !effectivePrefs().hyphenation;
    setPrefs({ hyphenation: next });
    syncPrefControls();
  });
  controls.hyphenation = hy;
  hyRow.append(hy);
  pageSec.append(hyRow, helper('Breaks long words at line ends when the page needs it; off keeps words whole.'));

  // Display
  const displaySec = section('Display');
  displaySec.append(label('Theme'));
  const themeRow = div('g-pref-row');
  controls.theme = [];
  const themeNotes = {
    light: 'Warm paper and dark ink',
    sepia: 'Soft sepia paper for long reading',
    dark: 'Dim paper with pale ink',
    dim: 'Lower-contrast night palette',
  };
  for (const name of THEMES) {
    const b = button('g-theme', name[0].toUpperCase() + name.slice(1));
    b.setAttribute('data-theme-choice', name);
    b.setAttribute('aria-pressed', 'false');
    describe(b, `${name[0].toUpperCase() + name.slice(1)} theme. ${themeNotes[name] || 'Page palette'}`, themeNotes[name] || 'Page palette');
    b.addEventListener('click', () => {
      setThemeChoice(name);
    });
    st.themeButtons.set(name, b);
    controls.theme.push(b);
    themeRow.append(b);
  }
  displaySec.append(themeRow, helper('The paper and ink palette for the whole app.'));

  displaySec.append(label('Flow'));
  const modeRow = div('g-pref-row');
  controls.mode = [];
  for (const [value, name, note] of [
    ['paginated', 'Paginated', 'Turn pages one column at a time'],
    ['scrolled', 'Scrolled', 'Run one continuous column'],
  ]) {
    const b = button('g-pref-choice', name);
    b.dataset.value = value;
    b.type = 'button';
    describe(b, `${name} flow. ${note}`, note);
    b.addEventListener('click', () => {
      setMode(value);
      syncPrefControls();
    });
    controls.mode.push(b);
    st.modeButtons.set(value, b);
    modeRow.append(b);
  }
  displaySec.append(modeRow, helper('Paginated turns pages; Scrolled runs one continuous column.'));

  // Per-book
  const bookSec = section('This book');
  const scopeRow = div('g-pref-row');
  const bookToggle = button('g-action g-pref-wide', 'This book only: off');
  bookToggle.setAttribute('aria-pressed', 'false');
  describe(bookToggle, 'This book only. Keep a different reading fit for this book', 'Keep a different reading fit for this book instead of changing your shared settings.');
  bookToggle.addEventListener('click', () => {
    const sha = currentBookSha();
    if (!st.scopeBook) {
      st.scopeBook = true;
      if (sha && !st.bookPrefs[sha]) {
        st.bookPrefs[sha] = {
          ...normalizePrefs({ ...effectivePrefs(), updated_at: Date.now() }),
          theme: effectiveTheme(),
          mode: effectiveMode(),
          updated_at: Date.now(),
        };
        persistBookPrefs();
      }
    } else {
      st.scopeBook = false;
      if (sha) {
        delete st.bookPrefs[sha];
        persistBookPrefs();
      }
      applyEffectiveChrome();
    }
    syncPrefControls();
  });
  controls.bookToggle = bookToggle;
  const reset = button('g-action', 'Reset');
  describe(reset, 'Reset reading fit. Restore defaults for this scope', 'Restore the default reading fit, or return to your shared settings in this-book scope.');
  reset.addEventListener('click', () => resetPrefs());
  scopeRow.append(bookToggle, reset);
  const scopeNote = helper('');
  controls.bookScopeNote = scopeNote;
  bookSec.append(scopeRow, scopeNote, helper('Reset returns this scope to defaults or to your shared settings.'));

  const contentsRow = div('g-pref-row g-pref-footer-row');
  const tocButton = button('g-action', 'Contents');
  describe(tocButton, 'Contents. Open the book’s chapters and landmarks', 'Open the book’s own contents, landmarks and page list.');
  tocButton.addEventListener('click', () => {
    closePanel(false);
    showContents();
  });
  const closeBtn = button('g-action', 'Done');
  describe(closeBtn, 'Done. Close appearance', 'Close the appearance panel and return focus to the page controls.');
  closeBtn.addEventListener('click', () => closePanel(true));
  contentsRow.append(tocButton, closeBtn);
  bookSec.append(contentsRow);

  own.append(fontNotice, textSec, pageSec, displaySec, bookSec);
  panel.append(own);
}

function cleanPanelOwnership() {
  if (!st.panel || !st.panelOwn) return;
  for (const node of Array.from(st.panel.childNodes)) {
    if (node !== st.panelOwn) {
      try {
        node.remove();
      } catch {
        /* ignore */
      }
    }
  }
}

function buildShell() {
  const root = document.getElementById('reader');
  if (!root) return false;
  root.textContent = '';
  root.classList.add('g-reader');
  root.dataset.mode = st.mode;
  root.setAttribute('aria-label', 'Reading page');

  const back = button('g-back', st.shelfBackLabel || 'Back to shelf');
  back.addEventListener('click', () => {
    if (contentsCanReturn()) {
      showPageView();
      focusPageHeading();
      return;
    }
    if (typeof st.onShelf === 'function') st.onShelf();
  });
  st.backButton = back;
  root.append(back);

  // Contents page.
  const contents = div('g-contents-view');
  const column = div('g-contents-column');
  const kicker = document.createElement('p');
  kicker.className = 'g-contents-kicker';
  kicker.textContent = 'Contents';
  const title = document.createElement('h1');
  title.className = 'g-contents-title';
  title.tabIndex = -1;
  const note = document.createElement('p');
  note.className = 'g-contents-note';
  note.textContent = 'Choose a chapter to begin reading.';
  const nav = document.createElement('nav');
  nav.setAttribute('aria-label', 'Contents');
  const toc = document.createElement('ol');
  toc.className = 'g-toc';
  const tocGroups = div('g-toc-groups');
  nav.append(toc, tocGroups);
  const tocError = div('g-toc-error');
  tocError.hidden = true;
  tocError.setAttribute('role', 'status');
  const refusal = div('g-refusal-box');
  refusal.hidden = true;
  column.append(kicker, title, note, tocError, nav, refusal);
  contents.append(column);
  st.tocError = tocError;

  // Reading page.
  const pageView = div('g-page-view');
  pageView.hidden = true;
  const pageHeading = document.createElement('h1');
  pageHeading.className = 'g-page-heading visually-hidden';
  pageHeading.tabIndex = -1;
  pageView.append(pageHeading);
  const surface = div('g-surface');
  surface.setAttribute('data-page-surface', '');
  const clip = div('g-clip');
  clip.setAttribute('data-page-clip', '');
  const strip = div('g-strip');
  strip.setAttribute('data-page-strip', '');
  const text = div('g-text');
  text.setAttribute('data-page-text', '');
  text.setAttribute('role', 'document');
  const chapterEnd = div('g-chapter-end');
  chapterEnd.setAttribute('data-chapter-end', '');
  chapterEnd.hidden = true;
  strip.append(text, chapterEnd);
  clip.append(strip);

  const progress = div('g-progress');
  progress.setAttribute('aria-hidden', 'true');
  const progressFill = div('g-progress-fill');
  progressFill.setAttribute('aria-hidden', 'true');
  progress.append(progressFill);

  // Quiet folio chrome at the bottom edge of the page.
  const folio = div('g-folio');
  folio.setAttribute('role', 'toolbar');
  folio.setAttribute('aria-label', 'Reading controls');

  const contentsOpen = button('g-folio-btn g-contents-open', 'Contents');
  contentsOpen.setAttribute('aria-label', 'Contents');
  contentsOpen.title = 'Contents';
  contentsOpen.addEventListener('click', () => showContents());

  const searchOpen = button('g-folio-btn g-search-open', 'Search');
  searchOpen.setAttribute('aria-label', 'Search in book');
  searchOpen.title = 'Search in book (Ctrl+F or /)';
  searchOpen.setAttribute('aria-expanded', 'false');
  searchOpen.addEventListener('click', () => openSearchPanel());

  const readout = button('g-readout', '');
  readout.setAttribute('aria-haspopup', 'dialog');
  readout.setAttribute('aria-expanded', 'false');
  readout.title = 'Where you are in the book';
  const rChapter = document.createElement('span');
  rChapter.className = 'g-readout-chapter';
  const rBusy = document.createElement('span');
  rBusy.className = 'g-readout-busy';
  rBusy.hidden = true;
  const rPct = document.createElement('span');
  rPct.className = 'g-readout-pct';
  const rPage = document.createElement('span');
  rPage.className = 'g-readout-page';
  const sep1 = document.createElement('span');
  sep1.className = 'g-readout-sep g-readout-sep1';
  sep1.textContent = ' · ';
  const sep2 = document.createElement('span');
  sep2.className = 'g-readout-sep g-readout-sep2';
  sep2.textContent = ' · ';
  readout.append(rChapter, rBusy, sep1, rPct, sep2, rPage);
  readout.addEventListener('click', () => openProgressPopover());

  const bookmarkToggle = button('g-folio-btn g-bookmark-toggle', 'Ribbon');
  bookmarkToggle.setAttribute('aria-label', 'Bookmark this place');
  bookmarkToggle.setAttribute('aria-pressed', 'false');
  bookmarkToggle.title = 'Bookmark this place (B)';
  bookmarkToggle.addEventListener('click', () => toggleBookmark());

  const bookmarksOpen = button('g-folio-btn g-bookmarks-open', 'Bookmarks');
  bookmarksOpen.setAttribute('aria-label', 'Bookmarks');
  bookmarksOpen.setAttribute('aria-haspopup', 'dialog');
  bookmarksOpen.title = 'Bookmarks';
  bookmarksOpen.addEventListener('click', () => openBookmarksSheet());

  const historyBack = button('g-folio-btn g-history-back', 'Back');
  historyBack.setAttribute('aria-label', 'Back to previous place');
  historyBack.title = 'Back to previous place ([)';
  historyBack.hidden = true;
  historyBack.addEventListener('click', () => historyBackAction());

  const historyForward = button('g-folio-btn g-history-forward', 'Forward');
  historyForward.setAttribute('aria-label', 'Forward');
  historyForward.title = 'Forward (])';
  historyForward.hidden = true;
  historyForward.addEventListener('click', () => historyForwardAction());

  const marksOpen = button('g-folio-btn g-marks-open', 'Marks');
  marksOpen.setAttribute('data-anchor-notebook-toggle', '');
  marksOpen.setAttribute('aria-label', 'Marks and notes');
  marksOpen.setAttribute('aria-expanded', 'false');
  marksOpen.title = 'Marks and notes. Open the notebook';
  marksOpen.addEventListener('click', () => {
    if (notebookVisible()) {
      closeNotebook(true);
      return;
    }
    const api = typeof window !== 'undefined' ? window.__gutterAnchor : null;
    if (api && typeof api.openNotebook === 'function') {
      try {
        closeTransientExcept('notebook');
        api.openNotebook();
      } catch {
        /* the notebook remains closed if it cannot open */
      }
    }
  });

  const appearance = button('g-appearance', 'Aa');
  appearance.setAttribute('aria-label', 'Appearance');
  appearance.setAttribute('aria-haspopup', 'dialog');
  appearance.setAttribute('aria-expanded', 'false');
  appearance.setAttribute('aria-controls', 'gutter-appearance-panel');
  appearance.title = 'Appearance (M)';

  const panel = div('g-panel');
  panel.id = 'gutter-appearance-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Appearance');
  panel.hidden = true;
  buildPrefsPanel(panel);

  folio.append(contentsOpen, searchOpen, readout, bookmarkToggle, bookmarksOpen, historyBack, historyForward, marksOpen, appearance);

  // Footnote popup (desktop anchored popover / phone sheet).
  const footnote = div('g-footnote-popup');
  footnote.setAttribute('role', 'dialog');
  footnote.setAttribute('aria-label', 'Note');
  footnote.hidden = true;
  const footnoteReturn = button('g-footnote-return', 'Back to text');
  footnoteReturn.addEventListener('click', () => closeFootnotePopup(true));
  const footnoteContent = div('g-footnote-content');
  footnoteContent.hidden = true;
  footnote.append(footnoteReturn, footnoteContent);
  footnote.addEventListener('click', (event) => {
    const t = event.target;
    if (!t || !t.closest) return;
    const a = t.closest('a[data-gutter-href]');
    if (a) {
      event.preventDefault();
      closeFootnotePopup(false);
      handleLinkActivation(a, event);
    }
  });

  // Search panel (desktop side panel / phone bottom sheet).
  const searchPanel = div('g-search-panel');
  searchPanel.setAttribute('role', 'dialog');
  searchPanel.setAttribute('aria-label', 'Search in book');
  searchPanel.hidden = true;
  const searchHead = div('g-search-head');
  const searchTitle = document.createElement('h2');
  searchTitle.className = 'g-search-title';
  searchTitle.textContent = 'Search';
  const searchToggle = button('g-search-toggle', 'Results');
  searchToggle.setAttribute('aria-label', 'Show all search results');
  searchToggle.hidden = true;
  searchToggle.addEventListener('click', () => {
    if (!searchPanel.classList.contains('is-collapsed')) return;
    searchPanel.classList.remove('is-collapsed');
    searchToggle.hidden = true;
    const inp = searchPanel.querySelector('.g-search-input');
    if (inp) {
      try {
        inp.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
  });
  const searchClose = button('g-search-close', 'Close');
  searchClose.setAttribute('aria-label', 'Close search');
  searchClose.addEventListener('click', () => closeSearchPanel(true));
  searchHead.append(searchTitle, searchToggle, searchClose);
  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.className = 'g-search-input';
  searchInput.placeholder = 'Search this book';
  searchInput.setAttribute('aria-label', 'Search in book');
  searchInput.autocomplete = 'off';
  searchInput.spellcheck = false;
  let searchDebounce = null;
  searchInput.addEventListener('input', () => {
    st.search.query = searchInput.value || '';
    clearSearchHighlight();
    if (searchDebounce) clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      searchDebounce = null;
      runSearch();
    }, 160);
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey) searchPrev();
      else searchNext();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeSearchPanel(true);
    }
  });
  const scopeRow = div('g-search-scope-row');
  scopeRow.setAttribute('role', 'group');
  scopeRow.setAttribute('aria-label', 'Search scope');
  const scopeBook = button('g-search-scope', 'Whole book');
  const scopeChapter = button('g-search-scope', 'This chapter');
  scopeBook.setAttribute('aria-pressed', 'true');
  scopeChapter.setAttribute('aria-pressed', 'false');
  scopeBook.addEventListener('click', () => {
    st.search.scope = 'book';
    scopeBook.setAttribute('aria-pressed', 'true');
    scopeChapter.setAttribute('aria-pressed', 'false');
    runSearch();
  });
  scopeChapter.addEventListener('click', () => {
    st.search.scope = 'chapter';
    scopeChapter.setAttribute('aria-pressed', 'true');
    scopeBook.setAttribute('aria-pressed', 'false');
    runSearch();
  });
  scopeRow.append(scopeBook, scopeChapter);
  const searchCount = div('g-search-count');
  searchCount.setAttribute('role', 'status');
  searchCount.setAttribute('aria-live', 'polite');
  searchCount.textContent = 'Search this book';
  const searchNavRow = div('g-search-nav-row');
  const searchPrevBtn = button('g-search-navbtn g-search-prev', '‹');
  searchPrevBtn.setAttribute('aria-label', 'Previous match');
  searchPrevBtn.title = 'Previous match (Shift+Enter)';
  searchPrevBtn.setAttribute('aria-description', 'Go to the previous matching passage');
  searchPrevBtn.addEventListener('click', () => searchPrev());
  const searchNav = document.createElement('span');
  searchNav.className = 'g-search-nav';
  searchNav.textContent = '0 of 0';
  const searchNextBtn = button('g-search-navbtn g-search-next', '›');
  searchNextBtn.setAttribute('aria-label', 'Next match');
  searchNextBtn.title = 'Next match (Enter)';
  searchNextBtn.setAttribute('aria-description', 'Go to the next matching passage');
  searchNextBtn.addEventListener('click', () => searchNext());
  searchNavRow.append(searchPrevBtn, searchNav, searchNextBtn);
  const searchResults = div('g-search-results');
  searchResults.setAttribute('role', 'region');
  searchResults.setAttribute('aria-label', 'Search results');
  searchPanel.addEventListener('keydown', (e) => {
    if (e.defaultPrevented) return;
    if (e.key !== 'Enter') return;
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('.g-search-navbtn')) {
      e.preventDefault();
      if (e.shiftKey) searchPrev();
      else searchNext();
      return;
    }
    if (!t.closest('.g-search-result, .g-search-results')) return;
    e.preventDefault();
    if (e.shiftKey) searchPrev();
    else searchNext();
  });
  searchPanel.append(searchHead, searchInput, scopeRow, searchCount, searchNavRow, searchResults);

  // Progress scrubber popover.
  const progressPopover = div('g-progress-popover');
  progressPopover.setAttribute('role', 'dialog');
  progressPopover.setAttribute('aria-label', 'Go to a place in the book');
  progressPopover.hidden = true;
  const popTitle = document.createElement('h2');
  popTitle.className = 'g-pop-title';
  popTitle.textContent = 'Where you are';
  const popCurrent = div('g-pop-current');
  const popSegments = div('g-pop-segments');
  const popRange = document.createElement('input');
  popRange.type = 'range';
  popRange.className = 'g-pop-range';
  popRange.min = '0';
  popRange.max = '1000';
  popRange.step = '1';
  popRange.setAttribute('aria-label', 'Progress in book');
  popRange.addEventListener('input', () => {
    setScrubberPreview(Number(popRange.value));
  });
  popRange.addEventListener('change', () => {
    commitScrubberPreview();
  });
  popRange.addEventListener('pointerup', () => {
    const session = st.progressSession;
    if (session && session.dirty && !session.canceled) commitScrubberPreview();
  });
  popRange.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const step = e.shiftKey ? 10 : 1;
    let val = Number(popRange.value);
    let handled = true;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') val -= step;
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') val += step;
    else if (e.key === 'PageDown') val -= 100;
    else if (e.key === 'PageUp') val += 100;
    else if (e.key === 'Home') val = 0;
    else if (e.key === 'End') val = 1000;
    else if (e.key === 'Enter') {
      e.preventDefault();
      commitScrubberPreview();
      return;
    } else handled = false;
    if (handled) {
      e.preventDefault();
      val = clamp(val, 0, 1000);
      popRange.value = String(Math.round(val));
      setScrubberPreview(Number(popRange.value));
    }
  });
  const gotoRow = div('g-pop-goto-row');
  const chapterSelect = document.createElement('select');
  chapterSelect.className = 'g-pop-chapter';
  chapterSelect.setAttribute('aria-label', 'Go to chapter');
  chapterSelect.addEventListener('focus', () => {
    if (!chapterSelect.options.length) fillChapterSelect(chapterSelect);
  });
  const chapterGo = button('g-pop-go', 'Go');
  chapterGo.setAttribute('aria-label', 'Go to chapter');
  chapterGo.addEventListener('click', () => {
    const idx = Number(chapterSelect.value);
    if (Number.isInteger(idx)) {
      st.currentFragment = '';
      if (st.progressSession) st.progressSession.committed = true;
      goToChapterOffset(idx, 0, { recordHistory: true }).then(() => updateScrubberIfOpen());
      // Commit closes the scrubber so the readout's busy state is on screen.
      closeProgressPopover(true);
    }
  });
  gotoRow.append(chapterSelect, chapterGo);
  const percentRow = div('g-pop-goto-row');
  const percentLabel = document.createElement('label');
  percentLabel.className = 'g-pop-label';
  percentLabel.textContent = 'Go to %';
  const percentNum = document.createElement('input');
  percentNum.type = 'number';
  percentNum.className = 'g-pop-number';
  percentNum.min = '0';
  percentNum.max = '100';
  percentNum.step = '1';
  percentNum.setAttribute('aria-label', 'Go to percent');
  const percentGo = button('g-pop-go', 'Go');
  percentGo.setAttribute('aria-label', 'Go to percent');
  const commitPercent = () => {
    const val = clamp(Number(percentNum.value), 0, 100);
    if (st.progressSession) st.progressSession.committed = true;
    goToPercent(val).then(() => updateScrubberIfOpen());
    closeProgressPopover(true);
  };
  percentGo.addEventListener('click', commitPercent);
  percentNum.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitPercent();
    }
  });
  percentLabel.append(percentNum);
  percentRow.append(percentLabel, percentGo);
  const popClose = button('g-pop-close', 'Done');
  popClose.addEventListener('click', () => closeProgressPopover(true));
  progressPopover.append(popTitle, popCurrent, popSegments, popRange, gotoRow, percentRow, popClose);

  // Bookmarks sheet.
  const bookmarksSheet = div('g-bookmarks-sheet');
  bookmarksSheet.setAttribute('role', 'dialog');
  bookmarksSheet.setAttribute('aria-label', 'Bookmarks');
  bookmarksSheet.hidden = true;
  const bmHead = div('g-bookmarks-head');
  const bmTitleWrap = div('g-bookmarks-title-wrap');
  const bmTitle = document.createElement('h2');
  bmTitle.className = 'g-bookmarks-title';
  bmTitle.textContent = 'Bookmarks';
  const bmCount = document.createElement('span');
  bmCount.className = 'g-bookmarks-count';
  bmCount.hidden = true;
  bmTitleWrap.append(bmTitle, bmCount);
  const bmClose = button('g-bookmarks-close', 'Close');
  bmClose.setAttribute('aria-label', 'Close bookmarks');
  bmClose.title = 'Close bookmarks';
  bmClose.setAttribute('aria-description', 'Close the bookmarks sheet and return to the page');
  bmClose.addEventListener('click', () => closeBookmarksSheet(true));
  bmHead.append(bmTitleWrap, bmClose);
  const bmEmpty = document.createElement('p');
  bmEmpty.className = 'g-bookmarks-empty';
  bmEmpty.textContent = 'No bookmarks yet. Use the ribbon to save the words you are reading.';
  const bmList = document.createElement('ol');
  bmList.className = 'g-bookmarks-list';
  bookmarksSheet.append(bmHead, bmEmpty, bmList);

  const routeStatus = div('g-route-status');
  routeStatus.setAttribute('role', 'status');
  routeStatus.setAttribute('aria-live', 'polite');
  routeStatus.hidden = true;

  surface.append(clip, progress, folio);
  pageView.append(surface);

  // Transient surfaces sit beside the reading page, not inside it as descendants of
  // it, so the reading background can be inert/aria-hidden while any of them
  // is open without making the open surface itself inert.
  root.append(contents, pageView, panel, footnote, searchPanel, progressPopover, bookmarksSheet, routeStatus);

  st.root = root;
  st.contentsView = contents;
  st.contentsColumn = column;
  st.titleEl = title;
  st.contentsNote = note;
  st.toc = toc;
  st.tocGroups = tocGroups;
  st.tocButtons = [];
  st.refusalBox = refusal;
  st.pageView = pageView;
  st.pageHeading = pageHeading;
  st.surface = surface;
  st.clip = clip;
  st.strip = strip;
  st.text = text;
  st.chapterEnd = chapterEnd;
  st.progressFill = progressFill;
  st.folio = folio;
  st.readoutBtn = readout;
  st.readoutChapter = rChapter;
  st.readoutBusyEl = rBusy;
  st.readoutPct = rPct;
  st.readoutPage = rPage;
  st.bookmarkToggle = bookmarkToggle;
  st.bookmarksOpen = bookmarksOpen;
  st.bookmarksCount = bmCount;
  st.marksOpen = marksOpen;
  st.searchOpen = searchOpen;
  st.historyBack = historyBack;
  st.historyForward = historyForward;
  st.panel = panel;
  st.modeButton = appearance;
  st.footnotePopup = footnote;
  st.searchPanel = searchPanel;
  st.progressPopover = progressPopover;
  st.bookmarksSheet = bookmarksSheet;
  st.routeStatus = routeStatus;

  // The anchor seam over the rendered chapter.
  st.anchor = createAnchorSeam({
    root: () => st.root,
    book: () => (st.book && st.book.sha256) || '',
    text: () => st.text,
    strip: () => st.strip,
    clip: () => st.clip,
    surface: () => st.surface,
    panel: () => st.panel,
    mode: () => st.mode,
    page: () => st.page,
    pages: () => st.pages,
    measure: () => measurePx(),
    setPage: (page) => {
      if (st.mode !== 'paginated') return;
      st.page = Math.max(0, Math.min(Number(page) || 0, Math.max(0, st.pages - 1)));
      applyPage(false);
      updateProgress();
    },
    relayout: () => layout(),
    applyReading: () => applyReadingStyles(),
  });
  const originalSetReading = st.anchor.setReading;
  st.anchor.setReading = function setReadingWithPrefs(patch) {
    const p = patch || {};
    const next = {};
    if (Number.isFinite(p.size)) next.size = p.size;
    if (Number.isFinite(p.lineHeight)) next.lineHeight = p.lineHeight;
    if (p.family === 'serif' || p.family === 'sans' || p.family === 'book') next.family = p.family;
    setPrefs(next);
    try {
      if (originalSetReading) originalSetReading.call(st.anchor, { size: effectivePrefs().size, lineHeight: effectivePrefs().lineHeight, family: effectivePrefs().family === 'book' ? 'serif' : effectivePrefs().family });
    } catch {
      /* our own preference layer already applied */
    }
    // Keep the richer saved record intact after the controller's own write.
    writeLocalJson(READING_KEY, st.globalPrefs);
    return effectivePrefs();
  };
  st.anchor.reading = function readingFull() {
    return { ...effectivePrefs() };
  };

  // Pinned restored place: while the restored words are still on screen, the
  // position reports that exact place even if a different viewport/font put
  // those words mid-page.
  const restorePosition = st.anchor.restorePosition;
  if (typeof restorePosition === 'function') {
    st.anchor.restorePosition = function restorePositionPinned(locator) {
      if (!st.internalRestoreDepth && locator) {
        const targetSpine = Number.isFinite(Number(locator.spine_index)) ? Number(locator.spine_index) : st.chapterIndex;
        const pending = st.pendingSearchJump;
        if (pending && pending.chapterIndex === st.chapterIndex && targetSpine === st.chapterIndex) {
          // A chapter-changing search jump owns the target page; shell's
          // post-render restore of the chapter's stored place must not pull
          // the match back off screen.  Report success so shell does not
          // treat the chapter as unrestorable and fall back to chapter one.
          return { status: 'exact', fallback: false, suppressed: 'search-pending' };
        }
        const guard = st.placeRestoreGuard;
        if (
          guard &&
          nowMs() <= guard.until &&
          targetSpine === st.chapterIndex &&
          guard.chapterIndex === st.chapterIndex
        ) {
          let stale = false;
          try {
            const built = getLiveSearchText();
            const guardOffset =
              Number.isFinite(guard.offset)
                ? guard.offset
                : st.readingAnchor && st.readingAnchor.chapterIndex === st.chapterIndex
                  ? st.readingAnchor.offset
                  : null;
            const locOffset = builtOffsetForQuote(built, locator.quote);
            if (locOffset >= 0 && guardOffset != null && Math.abs(locOffset - guardOffset) > 32) {
              stale = true;
            }
          } catch {
            stale = false;
          }
          if (stale) {
            return { status: 'stale', fallback: true, suppressed: 'pref-reflow' };
          }
        }
      }
      let result = null;
      try {
        result = restorePosition.call(st.anchor, locator);
      } catch (error) {
        st.restoredLocator = null;
        throw error;
      }
      if (
        locator &&
        result &&
        !result.fallback &&
        (result.status === 'exact' || result.status === 'rebased')
      ) {
        st.restoredLocator = { ...locator };
        try {
          const built = getLiveSearchText();
          const at = builtOffsetForQuote(built, locator.quote);
          if (at >= 0 && built && built.text) {
            st.readingAnchor = {
              chapterIndex: st.chapterIndex,
              offset: at,
              length: built.text.length,
              pStart: Number.isFinite(locator.char_start) ? locator.char_start : 0,
              pEnd: Number.isFinite(locator.char_end) ? locator.char_end : 64,
            };
          } else {
            captureReadingAnchor();
          }
        } catch {
          /* geometry capture is best effort; the locator remains */
        }
        try {
          updateProgress();
          updateBookmarkState();
        } catch {
          /* the restored place still stands */
        }
      } else {
        st.restoredLocator = null;
      }
      return result;
    };
  }
  st._controllerPosition = st.anchor.position;
  st.anchor.position = function positionReaderOwned() {
    const loc = currentTopLocator();
    return { locator: loc || null, percent: null, fallback: !loc };
  };

  applyReadingStyles();
  st.anchor.mount();
  cleanPanelOwnership();
  try {
    if (typeof MutationObserver === 'function') {
      new MutationObserver(cleanPanelOwnership).observe(st.panel, { childList: true });
      const transientSelector =
        '[data-note-card], [data-note-editor-wrap], [data-anchor-notebook]';
      const nodeTouchesTransient = (node) => {
        if (!node || node.nodeType !== 1) return false;
        try {
          return Boolean(
            (node.matches && node.matches(transientSelector)) ||
              (node.querySelector && node.querySelector(transientSelector))
          );
        } catch {
          return false;
        }
      };
      const mutationTouchesTransient = (m) => {
        const target = m.target && m.target.nodeType === 1 ? m.target : m.target && m.target.parentElement;
        if (target && target.closest) {
          try {
            if (target.closest('[data-note-card], [data-note-editor-wrap], [data-anchor-notebook]')) return true;
          } catch {
            /* ignore */
          }
        }
        for (const n of m.addedNodes || []) if (nodeTouchesTransient(n)) return true;
        for (const n of m.removedNodes || []) if (nodeTouchesTransient(n)) return true;
        return false;
      };
      new MutationObserver((mutations) => {
        if (!mutations.some(mutationTouchesTransient)) return;
        const notebook = notebookElement();
        if (st.marksOpen && notebook) {
          st.marksOpen.setAttribute('aria-expanded', notebook.hidden ? 'false' : 'true');
        }
        if (notebookVisible()) {
          // One transient surface at a time: a notebook opened by any path
          // dismisses the Aa panel, search, bookmark, scrubber, footnote and
          // note card/editor.
          if (st.panel && !st.panel.hidden) closePanel(false);
          if (st.searchPanel && !st.searchPanel.hidden) closeSearchPanel(false);
          if (st.bookmarksSheet && !st.bookmarksSheet.hidden) closeBookmarksSheet(false);
          if (st.progressPopover && !st.progressPopover.hidden) closeProgressPopover(false);
          if (st.footnotePopup && !st.footnotePopup.hidden) closeFootnotePopup(false);
          closeNoteSurfaces();
        } else if (noteEditorElement() || noteCardElement()) {
          if (st.panel && !st.panel.hidden) closePanel(false);
          if (st.searchPanel && !st.searchPanel.hidden) closeSearchPanel(false);
          if (st.bookmarksSheet && !st.bookmarksSheet.hidden) closeBookmarksSheet(false);
          if (st.progressPopover && !st.progressPopover.hidden) closeProgressPopover(false);
          if (st.footnotePopup && !st.footnotePopup.hidden) closeFootnotePopup(false);
          if (notebookVisible()) closeNotebook(false);
        }
        restoreReaderBackgroundIfIdle();
      }).observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['hidden', 'style', 'class'],
      });
    }
  } catch {
    /* the clean panel remains without the observer */
  }
  // Release the note surface's background lock just before its own close
  // handler returns focus to the page (the lock is retaken if it stays open).
  try {
    window.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Escape' && (noteEditorElement() || noteCardElement())) releaseNoteLockForFocus();
      },
      true
    );
    window.addEventListener(
      'pointerdown',
      () => {
        if (noteEditorElement() || noteCardElement()) releaseNoteLockForFocus();
      },
      true
    );
  } catch {
    /* focus return remains best effort */
  }
  st.readingReady = loadDurablePrefs();

  appearance.addEventListener('click', () => {
    if (panel.hidden) openPanel();
    else closePanel(true);
  });
  try {
    window.addEventListener('gutter:close-aa', () => closePanel(false));
  } catch {
    /* ignore */
  }

  text.addEventListener('click', onContentClick);
  clip.addEventListener('scroll', () => {
    const widthNow = st.clip ? st.clip.clientWidth : 0;
    const widthChanged = st.layoutWidth > 0 && widthNow > 0 && Math.abs(widthNow - st.layoutWidth) > 0.5;
    if (!scrollIsIgnored() && !st.resizePending && !widthChanged && st.mode === 'scrolled') {
      st.pinnedReading = null;
      st.restoredLocator = null;
      st.forcedFraction = null;
      st.readingAnchor = null;
    }
    updateProgress();
    if (st.anchor && st.mode === 'scrolled') st.anchor.onLayout('scroll');
  }, { passive: true });
  root.addEventListener('pointermove', wakeChrome, { passive: true });
  root.addEventListener('pointerdown', wakeChrome, { passive: true });
  window.addEventListener('pointerdown', onWindowPointerDown, true);
  window.addEventListener('pointermove', onWindowPointerMove, true);
  window.addEventListener('pointerup', onWindowPointerUp, true);
  window.addEventListener('pointercancel', onWindowPointerCancel, true);
  window.addEventListener('resize', onResize);
  document.addEventListener('keydown', onKeydown);
  root.addEventListener('click', (event) => {
    const t = event.target;
    if (!t || !t.closest) return;
    if (t.closest('.g-footnote-popup') || t.closest('.g-search-panel') || t.closest('.g-bookmarks-sheet') || t.closest('.g-progress-popover') || t.closest('.g-panel')) return;
    // Outside click on an open transient closes it before the page acts.
    if (st.searchPanel && !st.searchPanel.hidden) {
      closeSearchPanel(false);
      clearSearchHighlight();
      st.search.active = -1;
    }
    if (st.bookmarksSheet && !st.bookmarksSheet.hidden) closeBookmarksSheet(false);
    if (st.progressPopover && !st.progressPopover.hidden) closeProgressPopover(false);
    if (st.footnotePopup && !st.footnotePopup.hidden) closeFootnotePopup(false);
  }, true);

  updateModeButtons();
  applyThemeButtons();
  syncPrefControls();
  updateHistoryControls();
  return true;
}

// Keep the history button callbacks after buildShell's hoisted functions.
function historyBackAction() {
  return historyBack();
}
function historyForwardAction() {
  return historyForward();
}

function searchNext() {
  if (!st.search.results.length) return;
  if (st.search.active < 0) {
    activateSearchResult(0);
    return;
  }
  const next = (st.search.active + 1) % st.search.results.length;
  activateSearchResult(next);
}
function searchPrev() {
  if (!st.search.results.length) return;
  if (st.search.active < 0) {
    activateSearchResult(st.search.results.length - 1);
    return;
  }
  const prev = (st.search.active - 1 + st.search.results.length) % st.search.results.length;
  activateSearchResult(prev);
}

// ------------------------------------------------------------------ public

export const reader = {
  show(options = {}) {
    if (typeof options.onShelf === 'function') st.onShelf = options.onShelf;
    if (typeof options.onNavigate === 'function') st.onNavigate = options.onNavigate;
    if (!st.mounted) {
      st.globalPrefs = loadGlobalPrefs();
      st.bookPrefs = loadBookPrefsMap();
      st.bookmarksByBook = loadBookmarksMap();
      if (!buildShell()) return;
      st.mounted = true;
      ensureFonts();
    }
    st.root.hidden = false;
    if (st.pageView) st.pageView.hidden = true;
    st.contentsOrigin = null;
    showContents();
  },

  setBackLabel(label) {
    st.shelfBackLabel = label || 'Back to shelf';
    updateBackButton();
  },

  hide() {
    if (!st.root) return;
    closePanel(false);
    closeSearchPanel(false);
    closeBookmarksSheet(false);
    closeProgressPopover(false);
    closeFootnotePopup(false);
    st.navLock = false;
    st.gesture = null;
    st.placeRestoreGuard = null;
    st.restoredLocator = null;
    st.forcedFraction = null;
    if (st.anchor && typeof st.anchor.closeNotebook === 'function') {
      try {
        st.anchor.closeNotebook();
      } catch {
        /* an overlay hide never blocks leaving the reader */
      }
    }
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = null;
    st.folioHidden = false;
    st.root.classList.remove('g-chrome-awake');
    st.root.hidden = true;
    if (document.body) document.body.classList.remove('g-reading');
    applyTheme(storedGlobalTheme(), { persist: false });
    applyThemeButtons();
  },

  renderContents(book, onSelect) {
    if (!st.mounted) {
      st.globalPrefs = loadGlobalPrefs();
      st.bookPrefs = loadBookPrefsMap();
      st.bookmarksByBook = loadBookmarksMap();
      if (!buildShell()) return;
      st.mounted = true;
      ensureFonts();
    }
    const shaChanged = !st.book || st.book.sha256 !== (book && book.sha256);
    st.book = book;
    st.onSelect = onSelect;
    if (shaChanged) {
      st.chapter = null;
      st.chapterIndex = 0;
      st.chapterTitle = '';
      st.tocDataLoaded = false;
      st.tocData = { ...fallbackToc(), bookSha: book && book.sha256 };
      st.epubBook = null;
      st.epubPromise = null;
      st.history = [];
      st.historyPos = -1;
      st.historyBack && (st.historyBack.hidden = true);
      st.contentsOrigin = null;
      st.chapterPlaces = new Map();
      st.restoredLocator = null;
      st.forcedFraction = null;
      st.currentFragment = '';
      st.search.chapterCache = new Map();
      st.search.results = [];
      st.search.active = -1;
      st.search.query = '';
      st.search.busy = false;
      syncCurrentBookmarks();
      const override = book && book.sha256 ? st.bookPrefs[book.sha256] : null;
      st.scopeBook = Boolean(override);
    } else {
      syncCurrentBookmarks();
    }
    syncEffectiveThemeAndMode();
    if (st.titleEl) st.titleEl.textContent = book && book.title ? book.title : '';
    if (st.toc) {
      st.tocData = st.tocData && st.tocData.toc && st.tocData.toc.length ? st.tocData : { ...fallbackToc(), bookSha: book && book.sha256 };
      renderTocTree();
      updateTocCurrent();
    }
    if (st.refusalBox) {
      st.refusalBox.hidden = true;
      st.refusalBox.textContent = '';
    }
    applyReadingStyles();
    updateBookmarkState();
    updateHistoryControls();
    showContents();
    if (book && book.sha256) {
      st.tocPromise = loadNavigationForBook(book);
    }
  },

  async renderChapter(chapter, options = {}) {
    return renderChapter(chapter, options);
  },

  refusal(message) {
    if (!st.mounted) {
      st.globalPrefs = loadGlobalPrefs();
      if (!buildShell()) return;
      st.mounted = true;
    }
    st.navLock = false;
    st.chapter = null;
    showRefusalCard('This book cannot be opened', String(message || 'The book could not be opened.'));
  },
};

export default reader;
