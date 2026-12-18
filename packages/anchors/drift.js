// Pure carry: locate a stored mark in a changed file.
//
// A mark is a quotation with a memory of where it lay.  The proof is the
// words: the exact quote plus its 32/32 context.  The stored offsets are
// provenance, never evidence, and a percentage never places a mark.
//
// This module has no DOM dependency and no state.  It is given the old
// notebook and every chapter of the new file (`{index, href, hash, text}`) and
// returns one of four outcomes per mark, with a reason:
//
//   exact        one complete occurrence; chapter hash and range unchanged
//   rebased      one complete occurrence; chapter hash or range changed
//   needs_review several complete occurrences (a tie); the context changed but
//                the quote alone survives; or the old prefix and suffix survive
//                around a gap about the quote's length (words changed inside)
//   unresolved   no complete occurrence, no quote alone, and the surviving
//                context is adjacent (the passage was removed) or gone
//
// The occurrence rule deliberately mirrors the W3C TextQuoteSelector and the
// Apache Annotator matcher finds the plain substring match here:
// concatenation `prefix + exact + suffix`; the marked range is the `exact`
// slice inside it.  No fuzzy matching, no first-occurrence shortcut.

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

function reasonFor(status, ...parts) {
  return parts.filter(Boolean).join('; ');
}

/**
 * The carry decision for one stored locator against all chapters of the new
 * file.  Returns `{status, chapter, hash, start, end, reason, matches}`; a
 * surfaced outcome carries `start:end:null`.
 */
export function carryLocator(locator, chapters) {
  const loc = locator || {};
  const list = Array.isArray(chapters) ? chapters.filter((c) => c && typeof c.text === 'string') : [];
  const quote = String(loc.quote == null ? '' : loc.quote);
  const prefix = String(loc.prefix == null ? '' : loc.prefix);
  const suffix = String(loc.suffix == null ? '' : loc.suffix);
  const prior = Number.isFinite(loc.char_start) ? loc.char_start : null;
  const oldHash = typeof loc.chapter_hash === 'string' ? loc.chapter_hash : '';

  if (!quote.length) {
    return { status: 'unresolved', chapter: null, hash: '', start: null, end: null, matches: [], reason: 'the mark has no quote to match' };
  }

  // 1. Every complete occurrence of prefix+quote+suffix, across the new file.
  const complete = [];
  if (prefix.length || suffix.length) {
    for (const chapter of list) {
      for (const at of occurrences(chapter.text, prefix + quote + suffix)) {
        complete.push({
          chapter: chapter.index,
          hash: chapter.hash || '',
          href: chapter.href || '',
          start: at + prefix.length,
          end: at + prefix.length + quote.length,
        });
      }
    }
  }
  // With no context at all the quote itself is the complete selector; this is
  // still strict character equality, never a fuzzy match.
  if (!prefix.length && !suffix.length) {
    for (const chapter of list) {
      for (const at of occurrences(chapter.text, quote)) {
        complete.push({
          chapter: chapter.index,
          hash: chapter.hash || '',
          href: chapter.href || '',
          start: at,
          end: at + quote.length,
        });
      }
    }
  }

  if (complete.length === 1) {
    const only = complete[0];
    const hashAgrees = Boolean(oldHash) && oldHash === only.hash;
    const exact = hashAgrees && prior === only.start;
    return {
      status: exact ? 'exact' : 'rebased',
      chapter: only.chapter,
      hash: only.hash,
      href: only.href,
      start: only.start,
      end: only.end,
      matches: complete,
      reason: exact
        ? 'one complete occurrence at the stored range in the same chapter'
        : hashAgrees
          ? 'one complete occurrence; the stored range moved'
          : 'one complete occurrence in a changed chapter file',
    };
  }

  if (complete.length > 1) {
    return {
      status: 'needs_review',
      chapter: null,
      hash: '',
      start: null,
      end: null,
      matches: complete,
      reason: reasonFor(
        'needs_review',
        `${complete.length} complete occurrences (a tie)`,
        'the prior is not proof enough to choose between them'
      ),
    };
  }

  // 2. No complete occurrence.  Does the quote alone survive?  The standard
  //    calls this doubt, not a placement: the context that proved the place is
  //    gone.
  const alone = [];
  for (const chapter of list) {
    for (const at of occurrences(chapter.text, quote)) {
      alone.push({
        chapter: chapter.index,
        hash: chapter.hash || '',
        href: chapter.href || '',
        start: at,
        end: at + quote.length,
      });
    }
  }
  if (alone.length === 1) {
    return {
      status: 'needs_review',
      chapter: alone[0].chapter,
      hash: alone[0].hash,
      href: alone[0].href,
      start: null,
      end: null,
      matches: alone,
      reason: 'the quote now stands alone: its surrounding context changed, so the place is doubtful',
    };
  }
  if (alone.length > 1) {
    return {
      status: 'needs_review',
      chapter: null,
      hash: '',
      start: null,
      end: null,
      matches: alone,
      reason: `the context changed and the quote alone occurs ${alone.length} times (a tie)`,
    };
  }

  // 3. Neither the quote nor its context survives verbatim.  Did words change
  //    *inside* the mark?  That is one gap between surviving prefix and
  //    suffix, about as long as the old quote.
  const gap = gapBetweenContext(prefix, suffix, quote.length, list, oldHash);
  if (gap) {
    return {
      status: 'needs_review',
      chapter: gap.chapter,
      hash: gap.hash,
      start: null,
      end: null,
      matches: [],
      reason: `the words inside the mark changed: the old context survives around a gap of ${gap.length} characters`,
    };
  }

  // 4. Context adjacent (the passage was removed) or absent: unresolved, kept
  //    and listed, never dropped.
  const adjacent = adjacentContext(prefix, suffix, list, oldHash);
  return {
    status: 'unresolved',
    chapter: adjacent ? adjacent.chapter : null,
    hash: adjacent ? adjacent.hash : '',
    start: null,
    end: null,
    matches: [],
    reason: adjacent
      ? 'the marked passage was removed; its surviving context now stands adjacent'
      : 'neither the words nor their surrounding context survive in the new file',
  };
}

/**
 * Find old prefix and suffix in one chapter with a gap about the quote's
 * length between them.  Prefer the chapter whose hash still agrees.
 */
function gapBetweenContext(prefix, suffix, quoteLength, chapters, oldHash) {
  if (!prefix.length || !suffix.length || !quoteLength) return null;
  const ordered = [...chapters].sort((a, b) => {
    const ah = a.hash && a.hash === oldHash ? 0 : 1;
    const bh = b.hash && b.hash === oldHash ? 0 : 1;
    return ah - bh;
  });
  const slop = Math.max(8, Math.round(quoteLength * 0.35));
  for (const chapter of ordered) {
    const text = chapter.text;
    for (const p of occurrences(text, prefix)) {
      const afterPrefix = p + prefix.length;
      for (const s of occurrences(text, suffix)) {
        if (s < afterPrefix) continue;
        const gap = s - afterPrefix;
        if (Math.abs(gap - quoteLength) <= slop) {
          return { chapter: chapter.index, hash: chapter.hash || '', href: chapter.href || '', length: gap };
        }
      }
    }
  }
  return null;
}

/** Are the old prefix and suffix still adjacent?  (The passage was removed.) */
function adjacentContext(prefix, suffix, chapters, oldHash) {
  if (!prefix.length || !suffix.length) return null;
  const ordered = [...chapters].sort((a, b) => {
    const ah = a.hash && a.hash === oldHash ? 0 : 1;
    const bh = b.hash && b.hash === oldHash ? 0 : 1;
    return ah - bh;
  });
  for (const chapter of ordered) {
    const text = chapter.text;
    for (const p of occurrences(text, prefix)) {
      const afterPrefix = p + prefix.length;
      for (const s of occurrences(text, suffix)) {
        const gap = s - afterPrefix;
        if (gap >= -prefix.length && gap <= 1) {
          return { chapter: chapter.index, hash: chapter.hash || '', href: chapter.href || '' };
        }
      }
    }
  }
  return null;
}

/**
 * Carry every annotation of the old notebook.  The result is a new list (never
 * mutating the input) plus the four-outcome summary the cases read.
 */
export function carryAll(annotations, chapters) {
  const source = Array.isArray(annotations) ? annotations : [];
  const carried = [];
  const summary = { exact: 0, rebased: 0, needs_review: 0, unresolved: 0 };
  for (const annotation of source) {
    if (!annotation || typeof annotation !== 'object') continue;
    const outcome = carryLocator(annotation, chapters);
    summary[outcome.status] = (summary[outcome.status] || 0) + 1;
    const placed = (outcome.status === 'exact' || outcome.status === 'rebased') && outcome.start != null;
    const old = {
      chapter_hash: annotation.chapter_hash || '',
      spine_index: Number.isInteger(annotation.spine_index) ? annotation.spine_index : null,
      char_start: Number.isFinite(annotation.char_start) ? annotation.char_start : null,
      char_end: Number.isFinite(annotation.char_end) ? annotation.char_end : null,
    };
    const additive = {};
    if (annotation.colour !== undefined) additive.colour = annotation.colour;
    if (annotation.mark_style !== undefined) additive.mark_style = annotation.mark_style;
    if (annotation.tags !== undefined) additive.tags = Array.isArray(annotation.tags) ? [...annotation.tags] : annotation.tags;
    if (annotation.note_geometry !== undefined) {
      additive.note_geometry =
        annotation.note_geometry && typeof annotation.note_geometry === 'object'
          ? { ...annotation.note_geometry }
          : annotation.note_geometry;
    }
    carried.push({
      v: annotation.v || 1,
      id: annotation.id,
      created: annotation.created,
      motivation: annotation.motivation,
      body: annotation.body,
      ...additive,
      href: placed && outcome.href ? outcome.href : annotation.href || outcome.href || '',
      quote: annotation.quote,
      prefix: annotation.prefix,
      suffix: annotation.suffix,
      chapter_hash: placed ? outcome.hash : outcome.chapter != null ? outcome.hash : old.chapter_hash,
      spine_index: placed
        ? outcome.chapter
        : outcome.chapter != null
          ? outcome.chapter
          : Number.isInteger(annotation.spine_index)
            ? annotation.spine_index
            : null,
      char_start: placed ? outcome.start : null,
      char_end: placed ? outcome.end : null,
      status: 'stored',
      carry_status: outcome.status,
      carry_reason: outcome.reason,
      origin: old,
      updated: new Date().toISOString(),
    });
  }
  return { carried, summary };
}
