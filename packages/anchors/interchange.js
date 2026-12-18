// The interchange document: the notebook as a W3C EPUB Annotations 1.0
// `AnnotationSet` (Working Draft 15 October 2026), and the reader that refuses
// to lose a selector or field on the way back in.
//
// The mark's additive model (colour, mark_style, tags, note_geometry) rides as
// a TextualBody when it is non-default and always in `target.gutter` as a
// lossless sidecar.  Legacy Gutter sets are accepted and migrated in memory;
// foreign or lossy sets are refused before a single row is written.
//
// This module has no DOM dependency: the controller gives it the book row and
// the caller gives it the annotations.  Nothing here writes storage.

import {
  COLOURS,
  STYLES,
  isColour,
  isStyle,
  normalizeTags,
} from './model.js';

export const CONTEXT = 'https://www.w3.org/ns/epub-anno.jsonld';
export const LEGACY_CONTEXT = 'http://www.w3.org/ns/anno.jsonld';
export const SET_TYPE = 'AnnotationSet';
export const SOURCE_PREFIX = 'urn:gutter:book:';

function nowIso() {
  return new Date().toISOString();
}

function clean(value) {
  return String(value == null ? '' : value);
}

function normalizePath(value) {
  let p = clean(value).trim();
  if (!p) return '';
  try {
    p = decodeURI(p);
  } catch {
    /* leave the raw path when it cannot be decoded */
  }
  p = p.replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+/g, '/');
  while (p.startsWith('./')) p = p.slice(2);
  return p.replace(/\/$/, '');
}

function basename(value) {
  const p = normalizePath(value);
  const at = p.lastIndexOf('/');
  return at >= 0 ? p.slice(at + 1) : p;
}

function hrefFor(annotation, book) {
  const spine = (book && Array.isArray(book.spine) && book.spine) || [];
  const valid = new Set(spine.map((s) => s && s.href).filter(Boolean));
  const byHash = spine.find((s) => s && s.sha256 && s.sha256 === annotation.chapter_hash);
  const byIndex = spine[annotation.spine_index];
  const candidates = [
    annotation.href,
    byHash && byHash.href,
    byIndex && byIndex.href,
    spine[0] && spine[0].href,
  ];
  for (const href of candidates) {
    if (href && valid.has(href)) return href;
  }
  const first = candidates.find(Boolean) || '';
  if (first) return first;
  return '';
}

function noteTextOf(annotation) {
  if (!annotation) return '';
  const body = annotation.body;
  if (body == null) return '';
  if (typeof body === 'string') return body;
  if (typeof body === 'object' && body.value != null) return clean(body.value);
  return '';
}

function positionOf(annotation) {
  const a = annotation || {};
  let start = null;
  let end = null;
  if (Number.isFinite(a.char_start) && Number.isFinite(a.char_end)) {
    start = a.char_start;
    end = a.char_end;
  } else if (
    a.origin &&
    typeof a.origin === 'object' &&
    Number.isFinite(a.origin.char_start) &&
    Number.isFinite(a.origin.char_end)
  ) {
    start = a.origin.char_start;
    end = a.origin.char_end;
  }
  if (start == null || end == null) return { start: 0, end: 0 };
  return {
    start: Math.max(0, Math.trunc(start)),
    end: Math.max(0, Math.trunc(end)),
  };
}

function itemSpineFor(source, gutter, book) {
  const spine = (book && Array.isArray(book.spine) && book.spine) || [];
  const src = normalizePath(source);
  const rows = spine.map((s, i) => ({
    ...(s || {}),
    href: clean(s && s.href),
    index: Number.isInteger(s && s.index) ? s.index : i,
  }));
  if (src) {
    const exact = rows.filter((s) => normalizePath(s.href) === src);
    if (exact.length === 1) return exact[0];
    const suffix = rows.filter((s) => {
      const href = normalizePath(s.href);
      return href.endsWith('/' + src) || src.endsWith('/' + href) || basename(href) === basename(src);
    });
    if (suffix.length === 1) return suffix[0];
  }
  const hash = gutter && gutter.chapter_hash ? clean(gutter.chapter_hash) : '';
  if (hash) {
    const byHash = rows.filter((s) => clean(s.sha256) === hash);
    if (byHash.length === 1) return byHash[0];
  }
  return null;
}

function itemGutter(item) {
  const targetGutter =
    item && item.target && item.target.gutter && typeof item.target.gutter === 'object'
      ? item.target.gutter
      : null;
  const itemLevel = item && item.gutter && typeof item.gutter === 'object' ? item.gutter : null;
  if (targetGutter && itemLevel) return { ...itemLevel, ...targetGutter };
  return targetGutter || itemLevel || {};
}

function bodyKind(item) {
  const body = item && item.body;
  if (body == null) return 'none';
  if (typeof body === 'string') return 'textual';
  if (typeof body !== 'object') return 'textual';
  const type = clean(body.type);
  if (type === 'Image' || type === 'Audio' || type === 'Video') return 'unsupported';
  if (type === 'TextualBody' || type === '') return 'textual';
  return 'unsupported';
}

function isUnsupportedBody(item) {
  return bodyKind(item) === 'unsupported';
}

/**
 * Build the portable AnnotationSet for a book and its notebook.
 *
 * @param {object} opts
 * @param {object} opts.book      the library row (sha256/title/author/spine)
 * @param {object[]} opts.annotations
 */
export function itemFromAnnotation(annotation, book, options = {}) {
  const a = annotation || {};
  const row = book || {};
  const gen = (options && options.generated) || nowIso();
  const position = positionOf(a);
  const noteText = noteTextOf(a);
  const storedColour = typeof a.colour === 'string' && a.colour ? a.colour : 'yellow';
  const storedStyle = isStyle(a.mark_style) ? a.mark_style : 'solid';
  const tags = normalizeTags(a.tags);

  const aboutGutter = {
    chapter_hash: clean(a.chapter_hash),
    spine_index: Number.isInteger(a.spine_index) ? a.spine_index : null,
    colour: storedColour,
    note_geometry:
      a.note_geometry && typeof a.note_geometry === 'object' ? { ...a.note_geometry } : null,
    carry_status: clean(a.carry_status || a.status || 'stored'),
    carry_reason: clean(a.carry_reason || ''),
    origin: a.origin && typeof a.origin === 'object' ? { ...a.origin } : null,
    status: clean(a.status || 'stored'),
  };

  const item = {
    id: a.id,
    type: 'Annotation',
    created: a.created || gen,
    modified: a.updated || a.modified || gen,
    motivation: 'highlighting',
    target: {
      source: hrefFor(a, row),
      selector: [
        {
          type: 'TextQuoteSelector',
          exact: clean(a.quote),
          prefix: clean(a.prefix),
          suffix: clean(a.suffix),
        },
        {
          type: 'TextPositionSelector',
          start: position.start,
          end: position.end,
        },
      ],
      gutter: aboutGutter,
    },
  };

  const hasNonDefault =
    isColour(storedColour) && storedColour !== 'yellow'
      ? true
      : !isColour(storedColour)
        ? true
        : false;
  const nonDefaultStyle = storedStyle !== 'solid';
  const hasNote = noteText.length > 0;
  const nonDefault = hasNonDefault || nonDefaultStyle || tags.length > 0;
  if (hasNote || nonDefault) {
    const body = {
      type: 'TextualBody',
      value: noteText,
      highlight: storedStyle,
      tags,
    };
    if (isColour(storedColour)) body.color = storedColour;
    item.body = body;
  }
  return item;
}

export function isInterchangeAnnotation(item) {
  return Boolean(
    item &&
      typeof item === 'object' &&
      item.type === 'Annotation' &&
      item.target &&
      typeof item.target === 'object'
  );
}

/**
 * Build the portable AnnotationSet for a book and its notebook.
 *
 * @param {object} opts
 * @param {object} opts.book      the library row (sha256/title/author/spine)
 * @param {object[]} opts.annotations
 */
export function buildSet({ book, annotations, generated }) {
  const row = book || {};
  const sha = clean(row.sha256);
  const gen = generated || nowIso();
  const items = (Array.isArray(annotations) ? annotations : []).map((annotation) =>
    itemFromAnnotation(annotation, row, { generated: gen })
  );

  const about = {
    'dc:title': clean(row.title),
    'dc:creator': [clean(row.author)],
    source: `${SOURCE_PREFIX}${sha}`,
  };
  if (row.publisher) about['dc:publisher'] = clean(row.publisher);
  if (row.date) about['dc:date'] = clean(row.date);

  return {
    '@context': CONTEXT,
    id: `urn:gutter:annotationset:${sha.slice(0, 16)}`,
    type: SET_TYPE,
    generated: gen,
    about,
    items,
  };
}

/** Parse a string or an object into a set candidate. */
export function parseSet(json) {
  let set = json;
  if (typeof set === 'string') {
    try {
      set = JSON.parse(set);
    } catch {
      return null;
    }
  }
  return set && typeof set === 'object' ? set : null;
}

function refuse(reason) {
  return { ok: false, refused: true, reason };
}

function creatorList(value) {
  if (Array.isArray(value)) return value.map(clean).filter(Boolean);
  if (typeof value === 'string' && value.trim()) return [value];
  return [];
}

/**
 * Verify that a set belongs to this publication and still carries every
 * selector.  A refusal is a decision, not an error: nothing is written.
 */
export function validateSet(set, book) {
  if (!set || typeof set !== 'object') return refuse('the import is not an AnnotationSet document');
  if (clean(set.type) !== SET_TYPE) return refuse('the import is not an AnnotationSet (its type is not AnnotationSet)');
  if (!Array.isArray(set.items)) return refuse('the AnnotationSet has no items array');

  const row = book || {};
  const about = set.about;
  if (about && typeof about === 'object') {
    const modernTitle = clean(about['dc:title']);
    const legacyTitle = clean(about.title);
    const title = modernTitle || legacyTitle;
    if (title && clean(row.title) && title !== clean(row.title)) {
      return refuse(
        `the set belongs to another publication (“${title}” by ${clean(resolveCreator(about, row)) || 'unknown'}), not this book`
      );
    }
    const creators = creatorList(about['dc:creator'] != null ? about['dc:creator'] : about.creator);
    if (creators.length && clean(row.author) && !creators.includes(clean(row.author))) {
      return refuse(
        `the set belongs to another publication (“${title || 'unknown'}” by ${creators.join(', ')}), not this book`
      );
    }
    const source = clean(about.source);
    if (source.startsWith(SOURCE_PREFIX) && source !== `${SOURCE_PREFIX}${clean(row.sha256)}`) {
      return refuse(
        `the set names another book (${source}), not this publication; a foreign set is refused`
      );
    }
  }

  for (const item of set.items) {
    if (!item || typeof item !== 'object') return refuse('an item of the set is not an annotation');
    const target = item.target;
    if (!target || typeof target !== 'object') return refuse('an annotation has no target');
    const source = clean(target.source);
    const gutter = itemGutter(item);
    const spine = itemSpineFor(source, gutter, row);
    if (!spine) {
      return refuse(`the target source “${source || '(missing)'}” is not a chapter of this book`);
    }
    if (isUnsupportedBody(item)) continue;
    const selectors = target.selector;
    if (!Array.isArray(selectors) || selectors.length === 0) {
      return refuse(`an annotation (${clean(item.id) || 'unnamed'}) has no selector; a selector-less import is refused`);
    }
    const quote = selectors.find((s) => s && s.type === 'TextQuoteSelector');
    const position = selectors.find((s) => s && s.type === 'TextPositionSelector');
    if (!quote) return refuse('an annotation has no TextQuoteSelector; a selector-less import is refused');
    if (typeof quote.exact !== 'string') return refuse('a TextQuoteSelector has no exact quote');
    if (typeof quote.prefix !== 'string' || typeof quote.suffix !== 'string') {
      return refuse(
        'the quote-only selector has no prefix/suffix context; a lossy import (context dropped) is refused'
      );
    }
    if (!position) {
      return refuse('an annotation has no TextPositionSelector; a lossy import (position dropped) is refused');
    }
    if (
      !Number.isInteger(position.start) ||
      !Number.isInteger(position.end) ||
      position.start < 0 ||
      position.end < 0 ||
      position.end < position.start
    ) {
      return refuse('a TextPositionSelector has no integer non-negative start/end; a lossy import (position dropped) is refused');
    }
  }
  return { ok: true, skipped: set.items.filter(isUnsupportedBody).map((i) => clean(i && i.body && i.body.type)) };
}

function resolveCreator(about, row) {
  const list = creatorList(about['dc:creator'] != null ? about['dc:creator'] : about.creator);
  return list[0] || clean(row.author);
}

/**
 * Turn a validated set into stored annotations.  The carry state and the old
 * origin range survive beside the standard fields; unsupported audiovisual
 * items are skipped, never stored as text marks.
 */
export function annotationFromItem(item, book, options = {}) {
  if (!item || typeof item !== 'object') return null;
  if (isUnsupportedBody(item)) return null;
  const target = item.target && typeof item.target === 'object' ? item.target : null;
  if (!target) return null;
  const now = (options && options.now) || nowIso();
  const source = clean(target.source);
  const gutter = itemGutter(item);
  const spine = itemSpineFor(source, gutter, book);
  if (!spine) return null;
  const selectors = Array.isArray(target.selector) ? target.selector : [];
  const quote = selectors.find((s) => s && s.type === 'TextQuoteSelector');
  const position = selectors.find((s) => s && s.type === 'TextPositionSelector');
  if (!quote || !position) return null;
  if (typeof quote.exact !== 'string' || typeof quote.prefix !== 'string' || typeof quote.suffix !== 'string') return null;
  if (
    !Number.isInteger(position.start) ||
    !Number.isInteger(position.end) ||
    position.start < 0 ||
    position.end < 0 ||
    position.end < position.start
  ) {
    return null;
  }
  const carryStatus = clean(gutter.carry_status || gutter.status || 'stored');
  const surfaced = carryStatus === 'needs_review' || carryStatus === 'unresolved';
  const body = item.body && typeof item.body === 'object' ? item.body : null;
  const noteText = body && body.value != null ? clean(body.value) : typeof item.body === 'string' ? item.body : '';
  const bodyColor = body && isColour(body.color) ? body.color : null;
  const bodyStyle = body && isStyle(body.highlight) ? body.highlight : null;
  const colorRaw = typeof gutter.colour === 'string' && gutter.colour ? gutter.colour : bodyColor || 'yellow';
  const styleRaw = bodyStyle || (isStyle(gutter.mark_style) ? gutter.mark_style : 'solid');
  const tags = body && Array.isArray(body.tags) ? normalizeTags(body.tags) : normalizeTags(gutter.tags);
  const geometry =
    gutter.note_geometry && typeof gutter.note_geometry === 'object'
      ? { ...gutter.note_geometry }
      : null;
  const annotation = {
    v: 1,
    id: item.id,
    chapter_hash: spine.sha256 || clean(gutter.chapter_hash),
    spine_index: Number.isInteger(spine.index) ? spine.index : null,
    char_start: surfaced ? null : position.start,
    char_end: surfaced ? null : position.end,
    quote: quote.exact,
    prefix: quote.prefix,
    suffix: quote.suffix,
    href: spine.href || source,
    created: item.created || now,
    updated: item.modified || now,
    status: clean(gutter.status || 'stored'),
    carry_status: carryStatus,
    carry_reason: clean(gutter.carry_reason || ''),
    colour: colorRaw,
    mark_style: styleRaw,
    tags,
    note_geometry: geometry,
    origin: gutter.origin && typeof gutter.origin === 'object' ? { ...gutter.origin } : null,
  };
  if (noteText !== '') annotation.body = noteText;
  return annotation;
}

export function annotationsFromSet(set, book) {
  const now = nowIso();
  const out = [];
  for (const item of (set && Array.isArray(set.items) ? set.items : [])) {
    const annotation = annotationFromItem(item, book, { now });
    if (annotation) out.push(annotation);
  }
  return out;
}
