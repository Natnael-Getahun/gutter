// The pure anchor resolver.
//
// A mark is a quotation with a memory of where it lay.  The proof is the
// words: the exact quote plus its 32/32 context, searched strictly in the
// chapter's canonical text.  The stored character offset is only a prior for
// choosing among several complete occurrences; it never overrides the words,
// and a tie is doubt, not a coin toss.
//
// This module has no DOM dependency and no state: `resolve(locator, text,
// hash)` is a pure function of its arguments, as the standard requires.
//
// The occurrence rule deliberately mirrors the W3C TextQuoteSelector and the
// Apache Annotator matcher uses the concatenation of text nodes here:
// `prefix + exact + suffix` is searched, every (including overlapping)
// occurrence is a candidate, and the marked range is the `exact` slice inside
// it.  No fuzzy matching, no first-occurrence shortcut.

export const CONTEXT = 32;

/** Every (overlapping) occurrence of `needle` in `text`, in text order. */
export function occurrences(text, needle) {
  const haystack = String(text == null ? '' : text);
  const pattern = String(needle == null ? '' : needle);
  const out = [];
  if (!pattern.length) {
    for (let i = 0; i <= haystack.length; i++) out.push(i);
    return out;
  }
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(pattern, from);
    if (at < 0) break;
    out.push(at);
    from = at + 1; // overlapping occurrences, continuing after the previous match
  }
  return out;
}

/**
 * The complete occurrences of a TextQuoteSelector: every place where
 * prefix+exact+suffix occurs, expressed as the exact slice.
 */
export function completeMatches(text, quote, prefix, suffix) {
  const exact = String(quote == null ? '' : quote);
  const before = String(prefix == null ? '' : prefix);
  const after = String(suffix == null ? '' : suffix);
  const pattern = before + exact + after;
  return occurrences(text, pattern).map((at) => ({
    start: at + before.length,
    end: at + before.length + exact.length,
  }));
}

/** A locator's fields, normalised, with the current chapter's identity. */
export function makeLocator({ chapterHash, spineIndex, start, end, text, id }) {
  const body = String(text == null ? '' : text);
  const s = Math.max(0, Math.min(body.length, Number.isInteger(start) ? start : 0));
  const e = Math.max(s, Math.min(body.length, Number.isInteger(end) ? end : s));
  return {
    v: 1,
    id: id || newId(),
    chapter_hash: chapterHash || '',
    spine_index: Number.isInteger(spineIndex) ? spineIndex : 0,
    char_start: s,
    char_end: e,
    quote: body.slice(s, e),
    prefix: body.slice(Math.max(0, s - CONTEXT), s),
    suffix: body.slice(e, Math.min(body.length, e + CONTEXT)),
    created: new Date().toISOString(),
    updated: new Date().toISOString(),
    status: 'stored',
  };
}

let seq = 0;
export function newId() {
  seq += 1;
  const rnd =
    typeof globalThis !== 'undefined' &&
    globalThis.crypto &&
    typeof globalThis.crypto.getRandomValues === 'function'
      ? (() => {
          const a = new Uint32Array(1);
          globalThis.crypto.getRandomValues(a);
          return a[0].toString(36);
        })()
      : Math.random().toString(36).slice(2);
  return `mk_${Date.now().toString(36)}_${seq.toString(36)}_${rnd}`;
}

/** Presentation normalisation for legacy <p>-canonical selectors: strip every
 * U+00AD and collapse whitespace runs to one ASCII space.  No fuzzy matching. */
export function normalizeLegacyText(value) {
  return String(value == null ? '' : value)
    .replace(/\u00ad/g, '')
    .replace(/[\u00a0\s]+/g, ' ');
}

/**
 * Resolve a stored locator, retrying with presentation normalisation when the
 * strict rule does not find an exact/placed match.  The normalised retry is
 * used only when it improves the strict answer; drops/moves never happen.
 */
export function resolveLocatorLegacy(locator, text, hash) {
  const strict = resolveLocator(locator, text, hash);
  if (strict.status === 'exact') return strict;
  const loc = locator || {};
  const nq = normalizeLegacyText(loc.quote);
  const np = normalizeLegacyText(loc.prefix);
  const ns = normalizeLegacyText(loc.suffix);
  if (nq === String(loc.quote == null ? '' : loc.quote) && np === String(loc.prefix == null ? '' : loc.prefix) && ns === String(loc.suffix == null ? '' : loc.suffix)) {
    return strict;
  }
  const retry = resolveLocator({ ...loc, quote: nq, prefix: np, suffix: ns }, text, hash);
  if (retry.status === 'exact' || retry.status === 'rebased') return retry;
  if (strict.status === 'exact' || strict.status === 'rebased') return strict;
  if ((retry.matches || []).length > (strict.matches || []).length) return retry;
  return strict;
}

/**
 * The resolution policy of anchor-guarantee 1.0.0.
 *
 * 1. every complete occurrence of prefix+exact+suffix;
 * 2. none: the quote alone exactly once is re-based; several is doubt;
 *    nowhere is unresolved;
 * 3. one complete occurrence is decisive (exact when the chapter and stored
 *    offset agree, otherwise rebased);
 * 4. several are decided only by a prior offset that is *strictly* nearer one
 *    of them; equal distance or no prior is needs_review;
 * 5. only exact/rebased carry a range; doubt carries null.
 */
export function resolveLocator(locator, text, hash) {
  const loc = locator || {};
  const body = String(text == null ? '' : text);
  const chapterHash = String(hash == null ? '' : hash);
  const quote = String(loc.quote == null ? '' : loc.quote);
  const prefix = String(loc.prefix == null ? '' : loc.prefix);
  const suffix = String(loc.suffix == null ? '' : loc.suffix);
  const prior = Number.isFinite(loc.char_start) ? loc.char_start : null;
  const hashAgrees = Boolean(loc.chapter_hash) && loc.chapter_hash === chapterHash;

  if (!quote.length) {
    return { status: 'unresolved', start: null, end: null, matches: [], reason: 'the locator has no quote' };
  }

  const complete = completeMatches(body, quote, prefix, suffix);
  if (complete.length === 1) {
    const only = complete[0];
    const exact = hashAgrees && prior === only.start;
    return {
      status: exact ? 'exact' : 'rebased',
      start: only.start,
      end: only.end,
      matches: complete,
      reason: exact
        ? 'one complete occurrence at the stored offset'
        : hashAgrees
          ? 'one complete occurrence; the stored offset no longer matches'
          : 'one complete occurrence in a different chapter revision',
    };
  }

  if (complete.length === 0) {
    const alone = occurrences(body, quote);
    if (alone.length === 1) {
      return {
        status: 'rebased',
        start: alone[0],
        end: alone[0] + quote.length,
        matches: [{ start: alone[0], end: alone[0] + quote.length }],
        reason: 'the context no longer matches; the quote alone occurs once',
      };
    }
    if (alone.length > 1) {
      return {
        status: 'needs_review',
        start: null,
        end: null,
        matches: alone.map((at) => ({ start: at, end: at + quote.length })),
        reason: `the context no longer matches and the quote alone occurs ${alone.length} times`,
      };
    }
    return {
      status: 'unresolved',
      start: null,
      end: null,
      matches: [],
      reason: 'neither the quote with its context nor the quote alone occurs in this chapter',
    };
  }

  // Several complete occurrences: the prior is a tie-breaker, never a proof.
  if (prior == null) {
    return {
      status: 'needs_review',
      start: null,
      end: null,
      matches: complete,
      reason: `${complete.length} complete occurrences and no stored prior to choose between them`,
    };
  }
  let best = Infinity;
  for (const m of complete) best = Math.min(best, Math.abs(m.start - prior));
  const winners = complete.filter((m) => Math.abs(m.start - prior) === best);
  if (winners.length !== 1) {
    return {
      status: 'needs_review',
      start: null,
      end: null,
      matches: complete,
      reason: `${complete.length} complete occurrences, ${winners.length} equally near the stored prior`,
    };
  }
  const chosen = winners[0];
  const exact = hashAgrees && prior === chosen.start;
  return {
    status: exact ? 'exact' : 'rebased',
    start: chosen.start,
    end: chosen.end,
    matches: complete,
    reason: exact
      ? 'the strictly nearest complete occurrence is the stored one'
      : 'the strictly nearest complete occurrence was re-based onto',
  };
}
