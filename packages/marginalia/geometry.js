// Pure geometry for the marginalia layer.
//
// The page itself (reader.css, reader.js) is frozen.  These helpers only read
// the rectangles the page already reports: the text block, the page plane and
// the anchor line boxes in the strip's own coordinate space.  Keeping them
// pure makes the layout rules inspectable and repeatable.

export const LEADER_GAP = 10; // px from the text block edge to the note's left edge
export const LEADER_INSET = 1.5; // px kept between the text edge and the leader's start
export const PLANE_INSET = 2; // px kept clear at the plane's right edge
export const MIN_NOTE_WIDTH = 80;
export const PHONE_QUERY = '(max-width: 780px)';

// The printed stack: 12 px note type at line-height 1.5, a fixed 6 px gap.
export const NOTE_LINE_HEIGHT = 18;
export const STACK_GAP = 6;
export const MARKER_GAP = 4;

/** Column of a strip-space box (0-based). */
export function columnOf(box, measure) {
  if (!box || !measure) return -1;
  return Math.floor((box.left + 1) / measure);
}

/** The first box of an anchor that is actually on the visible page. */
export function visibleBox(boxes, measure, page) {
  if (!Array.isArray(boxes) || !measure) return null;
  for (const box of boxes) {
    if (!(box.width > 0.5) || !(box.height > 0.5)) continue;
    if (columnOf(box, measure) !== page) continue;
    const endsInColumn = box.left + box.width <= page * measure + measure + 2;
    if (endsInColumn) return box;
  }
  return null;
}

/**
 * The anchor line of a mark: the first box the mark paints.  A mark whose
 * first line is not on the visible page is not on this page, even when the
 * tail of a long range wraps into the next column.
 */
export function anchorBox(boxes, measure, page) {
  if (!Array.isArray(boxes) || !measure) return null;
  for (const box of boxes) {
    if (!(box.width > 0.5) || !(box.height > 0.5)) continue;
    if (columnOf(box, measure) !== page) return null;
    const endsInColumn = box.left + box.width <= page * measure + measure + 2;
    return endsInColumn ? box : null;
  }
  return null;
}

/**
 * The note lane in viewport coordinates: the outer margin of the page plane,
 * starting a leader's length to the right of the text block and ending inside
 * the plane's right edge.
 */
export function laneFor(clip, surface) {
  const left = clip.right + LEADER_GAP;
  const right = surface.right - PLANE_INSET;
  return { left, right, width: right - left };
}

/**
 * Keep a single note on the plane without losing its alignment with the line:
 * a note that would run past the plane bottom rises by at most 12 px.  The
 * density layer never needs this (a note that does not fit becomes a marker),
 * but the floor-1 one-note mount does.
 */
export function fitNoteTop(lineTop, noteHeight, surfaceBottom) {
  const lowest = surfaceBottom - 3 - noteHeight;
  return Math.min(lineTop, Math.max(lineTop - 12, lowest));
}

/** The aligned top of a note beside a line: its first line centred on the line. */
export function alignedTopFor(lineTop, lineHeight) {
  return lineTop + Math.max(0, (lineHeight - NOTE_LINE_HEIGHT) / 2);
}

/**
 * The greedy stack of the placement contract.
 *
 * `items` are in placement order (anchor line top, then mark start, then id),
 * each `{ key, alignedTop, height }`.  The first note sits at its aligned top;
 * every later note sits at `max(its aligned top, previous drawn bottom + gap)`.
 * A note whose measured bottom passes `horizon` is not drawn, becomes an
 * overflow item, and does not advance the cursor.
 *
 * Returns `{ drawn: [{ key, top, bottom }], overflow: [{ key, top, height }] }`.
 */
export function stackPlan(items, horizon, gap = STACK_GAP) {
  const drawn = [];
  const overflow = [];
  let cursor = null;
  for (const it of items) {
    const top = cursor == null ? it.alignedTop : Math.max(it.alignedTop, cursor + gap);
    const bottom = top + it.height;
    if (Number.isFinite(horizon) && bottom > horizon + 0.01) {
      overflow.push({ key: it.key, top, height: it.height });
    } else {
      drawn.push({ key: it.key, top, bottom });
      cursor = bottom;
    }
  }
  return { drawn, overflow };
}

// ------------------------------------------------------- four-side field

// A highlight only reaches the top band when it sits on the line adjacent to
// the top edge; the bottom band reaches the last line even when a page-bottom
// widow leaves white space below it.  Side lanes take any line.
export const TOP_REACH = 28;
export const BOTTOM_REACH = 96;
export const MAX_SIDE_DRIFT = 95;
export const MAX_X_DRIFT = 139;
export const VIEWPORT_INSET = 8;

function asRect(r) {
  return {
    left: r.left,
    top: r.top,
    right: r.right != null ? r.right : r.left + r.width,
    bottom: r.bottom != null ? r.bottom : r.top + r.height,
    width: r.width != null ? r.width : r.right - r.left,
    height: r.height != null ? r.height : r.bottom - r.top,
  };
}

function clamp(value, lo, hi) {
  if (value < lo) return lo;
  if (value > hi) return hi;
  return value;
}

/**
 * The four margin regions around the text block, all outside the clip.  Side
 * lanes use the full available margin beside the reading column, capped at
 * the accepted page-plane lane width so a single right-lane note keeps its
 * historical x and measure.  Top and bottom are horizontal bands.
 */
export function marginRegions(clip, surface, viewport) {
  const vw = viewport && Number.isFinite(viewport.width) ? viewport.width : clip.right;
  const vh = viewport && Number.isFinite(viewport.height) ? viewport.height : clip.bottom;
  const planeCap = Math.max(
    MIN_NOTE_WIDTH,
    surface && Number.isFinite(surface.right)
      ? surface.right - PLANE_INSET - (clip.right + LEADER_GAP)
      : clip.right - clip.left
  );
  // The whole free margin outside the reading column is available for note
  // placement: left and right extend to the viewport edges, top and bottom
  // span the full width outside the text block.  `planeCap` still caps a
  // note's wrapping width at the accepted page-plane lane measure so notes
  // stay a comfortable reading measure even when moved further out.
  const leftRight = clip.left - LEADER_GAP;
  const leftAvail = Math.max(0, leftRight - VIEWPORT_INSET);
  const rightLeft = clip.right + LEADER_GAP;
  const rightAvail = Math.max(0, vw - VIEWPORT_INSET - rightLeft);
  const leftWidth = Math.min(planeCap, leftAvail);
  const rightWidth = Math.min(planeCap, rightAvail);
  const topBottom = clip.top - LEADER_GAP;
  const topHeight = Math.max(0, topBottom - VIEWPORT_INSET);
  const bottomTop = clip.bottom + LEADER_GAP;
  const bottomHeight = Math.max(0, vh - VIEWPORT_INSET - bottomTop);
  const availableSides = [];
  if (leftWidth >= MIN_NOTE_WIDTH) availableSides.push(leftWidth);
  if (rightWidth >= MIN_NOTE_WIDTH) availableSides.push(rightWidth);
  const noteWidth = availableSides.length
    ? Math.min(planeCap, Math.min(...availableSides))
    : Math.min(planeCap, Math.max(leftWidth, rightWidth));
  return {
    planeCap,
    noteWidth,
    left: {
      side: 'left',
      left: VIEWPORT_INSET,
      right: leftRight,
      width: leftAvail,
      top: VIEWPORT_INSET,
      bottom: vh - VIEWPORT_INSET,
      ok: leftWidth >= MIN_NOTE_WIDTH,
    },
    right: {
      side: 'right',
      left: rightLeft,
      right: vw - VIEWPORT_INSET,
      width: rightAvail,
      top: VIEWPORT_INSET,
      bottom: vh - VIEWPORT_INSET,
      ok: rightWidth >= MIN_NOTE_WIDTH,
    },
    top: {
      side: 'top',
      left: VIEWPORT_INSET,
      right: vw - VIEWPORT_INSET,
      width: Math.max(0, vw - VIEWPORT_INSET * 2),
      top: VIEWPORT_INSET,
      bottom: topBottom,
      height: topHeight,
      ok: topHeight >= NOTE_LINE_HEIGHT && noteWidth >= MIN_NOTE_WIDTH,
    },
    bottom: {
      side: 'bottom',
      left: VIEWPORT_INSET,
      right: vw - VIEWPORT_INSET,
      width: Math.max(0, vw - VIEWPORT_INSET * 2),
      top: bottomTop,
      bottom: vh - VIEWPORT_INSET,
      height: bottomHeight,
      ok: bottomHeight >= NOTE_LINE_HEIGHT && noteWidth >= MIN_NOTE_WIDTH,
    },
  };
}

/** Distance from a highlight box to each of the four text-block edges. */
export function sideDistances(box, clip) {
  const b = asRect(box);
  return {
    left: Math.max(0, b.left - clip.left),
    right: Math.max(0, clip.right - b.right),
    top: Math.max(0, b.top - clip.top),
    bottom: Math.max(0, clip.bottom - b.bottom),
  };
}

/**
 * Deterministic side ranking: nearest first, right tie-first so an edge or
 * full-width highlight keeps the accepted right lane.  Top and bottom are
 * only reachable from their adjacent lines.
 */
export function orderSides(distances, options = {}) {
  const topReach = options.topReach == null ? TOP_REACH : options.topReach;
  const bottomReach = options.bottomReach == null ? BOTTOM_REACH : options.bottomReach;
  const available = options.available || null;
  const priority = { right: 0, left: 1, bottom: 2, top: 3 };
  const sides = ['right', 'left', 'bottom', 'top'].filter((side) => {
    if (available && available[side] === false) return false;
    if (side === 'top' && distances.top > topReach) return false;
    if (side === 'bottom' && distances.bottom > bottomReach) return false;
    return true;
  });
  sides.sort((a, b) => {
    const da = Number(distances[a]) || 0;
    const db = Number(distances[b]) || 0;
    if (Math.abs(da - db) > 1e-6) return da - db;
    return priority[a] - priority[b];
  });
  return sides;
}

/** True when `rect` keeps `gap` clear of every obstacle rect. */
export function collisionFree(rect, others, gap = STACK_GAP) {
  const r = asRect(rect);
  for (const raw of others || []) {
    if (!raw) continue;
    const o = asRect(raw);
    const separated =
      r.right + gap <= o.left + 0.01 ||
      o.right + gap <= r.left + 0.01 ||
      r.bottom + gap <= o.top + 0.01 ||
      o.bottom + gap <= r.top + 0.01;
    if (!separated) return false;
  }
  return true;
}

/**
 * Bounded vertical search for a side-lane note: the aligned top first, then
 * positions pushed clear above/below colliding obstacles, never farther than
 * `drift` from the line.  Returns a rect or null.
 */
export function placeVertical({
  left,
  width,
  height,
  alignedTop,
  drift = MAX_SIDE_DRIFT,
  bounds = null,
  obstacles = [],
  gap = STACK_GAP,
}) {
  const bTop = bounds ? bounds.top : -Infinity;
  const bBottom = bounds ? bounds.bottom : Infinity;
  const lo = Math.max(bTop, alignedTop - drift);
  const hi = Math.min(bBottom - height, alignedTop + drift);
  if (lo > hi + 0.01) return null;
  const target = clamp(alignedTop, lo, hi);
  const candidates = [target];
  for (const raw of obstacles || []) {
    if (!raw) continue;
    const o = asRect(raw);
    candidates.push(o.bottom + gap);
    candidates.push(o.top - gap - height);
  }
  candidates.push(lo, hi);
  const seen = [];
  const opts = [];
  for (const cand of candidates) {
    if (!Number.isFinite(cand)) continue;
    if (cand < lo - 0.01 || cand > hi + 0.01) continue;
    const t = clamp(cand, lo, hi);
    const key = Math.round(t * 100);
    if (seen.includes(key)) continue;
    seen.push(key);
    opts.push(t);
  }
  opts.sort((a, b) => Math.abs(a - target) - Math.abs(b - target) || a - b);
  for (const top of opts) {
    const rect = { left, top, right: left + width, bottom: top + height, width, height };
    if (collisionFree(rect, obstacles, gap)) return rect;
  }
  return null;
}

/**
 * Bounded horizontal search for an above/below note: centred near the
 * highlight's x first, then shifted left/right clear of obstacles, never
 * farther than `drift` from the highlight centre.  Returns a rect or null.
 */
export function placeHorizontal({
  top,
  height,
  width,
  anchorCenterX,
  drift = MAX_X_DRIFT,
  bounds = null,
  obstacles = [],
  gap = STACK_GAP,
}) {
  const bLeft = bounds ? bounds.left : -Infinity;
  const bRight = bounds ? bounds.right : Infinity;
  const lo = Math.max(bLeft, anchorCenterX - drift - width / 2);
  const hi = Math.min(bRight - width, anchorCenterX + drift - width / 2);
  if (lo > hi + 0.01) return null;
  const desired = anchorCenterX - width / 2;
  const target = clamp(desired, lo, hi);
  const candidates = [target];
  for (const raw of obstacles || []) {
    if (!raw) continue;
    const o = asRect(raw);
    candidates.push(o.left - gap - width);
    candidates.push(o.right + gap);
  }
  candidates.push(lo, hi);
  const seen = [];
  const opts = [];
  for (const cand of candidates) {
    if (!Number.isFinite(cand)) continue;
    if (cand < lo - 0.01 || cand > hi + 0.01) continue;
    const l = clamp(cand, lo, hi);
    const key = Math.round(l * 100);
    if (seen.includes(key)) continue;
    seen.push(key);
    opts.push(l);
  }
  const centerOf = (l) => l + width / 2;
  opts.sort(
    (a, b) =>
      Math.abs(centerOf(a) - anchorCenterX) - Math.abs(centerOf(b) - anchorCenterX) || a - b
  );
  for (const left of opts) {
    const rect = { left, top, right: left + width, bottom: top + height, width, height };
    if (collisionFree(rect, obstacles, gap)) return rect;
  }
  return null;
}

/**
 * The phone edge marker: a 44 px touch target just outside the text block,
 * centred on the line, clamped inside the viewport.  The visible tick is a
 * small pseudo-element at the centre (mount.js); the hit area is the full
 * square so touch meets the 44 px floor.
 */
export const MARKER_HIT_SIZE = 44;

function rectsOverlap(a, b, gap = 0) {
  return (
    Math.min(a.right + gap, b.right) - Math.max(a.left - gap, b.left) > 0.5 &&
    Math.min(a.bottom + gap, b.bottom) - Math.max(a.top - gap, b.top) > 0.5
  );
}

/**
 * Place a 44 px marker square near its anchor line.  When the caller passes
 * the rendered reading-text line boxes (`options.avoid`) and already placed
 * markers (`options.obstacles`), the square is shifted to the nearest vertical
 * slot that intersects none of them, so the generous touch target never paints
 * over a word while the visible tick stays next to the anchor line.
 */
export function markerRect(
  clipRight,
  surfaceRight,
  viewportWidth,
  lineTop,
  lineHeight,
  viewportHeight,
  options = {}
) {
  const size = MARKER_HIT_SIZE;
  const inset = GEOMETRY_INSET;
  const maxLeft = Math.max(
    inset,
    Math.min(surfaceRight || viewportWidth, viewportWidth - inset) - size
  );
  const tickLeft = clipRight + 3;
  const left = Math.max(inset, Math.min(tickLeft - (size - 18) / 2, maxLeft));
  const hasHeight = Number.isFinite(viewportHeight) && viewportHeight > 0;
  const minTop = inset;
  const maxTop = hasHeight ? Math.max(inset, viewportHeight - inset - size) : Infinity;
  const desiredTop = Math.max(inset, lineTop + lineHeight / 2 - size / 2);
  const clamped = hasHeight ? Math.max(minTop, Math.min(desiredTop, maxTop)) : desiredTop;
  const avoid = Array.isArray(options && options.avoid) ? options.avoid : [];
  const obstacles = Array.isArray(options && options.obstacles) ? options.obstacles : [];
  if (!avoid.length && !obstacles.length) {
    return { left, top: clamped, width: size, height: size };
  }
  const gap = options && options.gap != null ? options.gap : 2;
  const clear = 0.6;
  const make = (top) => ({
    left,
    top,
    right: left + size,
    bottom: top + size,
    width: size,
    height: size,
  });
  const collides = (rect) => {
    for (const box of avoid) if (box && rectsOverlap(rect, box, 0)) return true;
    for (const box of obstacles) if (box && rectsOverlap(rect, box, gap)) return true;
    return false;
  };
  const candidates = [clamped];
  for (const box of avoid) {
    if (!box) continue;
    candidates.push(box.bottom + clear, box.top - size - clear);
  }
  for (const box of obstacles) {
    if (!box) continue;
    const top = box.top != null ? box.top : box.y;
    const bottom = box.bottom != null ? box.bottom : (box.height != null ? box.top + box.height : top);
    if (Number.isFinite(bottom)) candidates.push(bottom + gap, top - size - gap);
  }
  candidates.push(minTop, maxTop);
  const lo = minTop;
  const hi = hasHeight ? maxTop : Math.max(...candidates.filter(Number.isFinite), clamped);
  // Dense fallback scan so a slot is always found when one exists.
  for (let t = lo; t <= hi + 0.01; t += 2) candidates.push(t);
  const seen = new Set();
  const opts = [];
  for (const cand of candidates) {
    if (!Number.isFinite(cand)) continue;
    if (cand < lo - 0.01 || cand > hi + 0.01) continue;
    const t = Math.max(lo, Math.min(hi, cand));
    const key = Math.round(t * 100);
    if (seen.has(key)) continue;
    seen.add(key);
    opts.push(t);
  }
  opts.sort((a, b) => Math.abs(a - clamped) - Math.abs(b - clamped) || a - b);
  for (const top of opts) {
    const rect = make(top);
    if (!collides(rect)) return rect;
  }
  return make(clamped);
}

/**
 * Decide where a phone card opens.
 *
 * Bottom by default: its lower edge stays 4 px above the viewport's bottom and
 * it grows upward.  It docks to the top edge instead when the anchor line is in
 * the bottom 40% of the viewport, when there is less than 96 px below the line,
 * or when the bottom card would reach the line itself.  `contentHeight` is the
 * card's natural height; the result is a max-height that is also capped to 45%
 * of the viewport (well inside the 55% area limit).
 */
export function cardPlacement({ contentHeight, lineTop, lineHeight, viewportHeight, lineBoxes }) {
  const vh = viewportHeight;
  const cap = Math.min(vh * 0.45, vh * 0.55);
  const natural = Math.min(Math.max(1, contentHeight), cap);
  if (Array.isArray(lineBoxes)) {
    // Place the phone card in the free band below the last rendered text line
    // or above the first, capped to that band so the card never covers a word.
    let lastBottom = null;
    let firstTop = null;
    for (const box of lineBoxes) {
      if (!box) continue;
      const top = Number.isFinite(box.top) ? box.top : null;
      const bottom = Number.isFinite(box.bottom) ? box.bottom : null;
      if (top != null) firstTop = firstTop == null ? top : Math.min(firstTop, top);
      if (bottom != null) lastBottom = lastBottom == null ? bottom : Math.max(lastBottom, bottom);
    }
    const bottomAvail = lastBottom == null ? vh - 8 : vh - 4 - (lastBottom + 8);
    const topAvail = firstTop == null ? vh - 8 : firstTop - 8 - 4;
    const minUseful = Math.min(Math.max(1, contentHeight), 96);
    const useBottom = bottomAvail >= minUseful || bottomAvail >= topAvail;
    if (useBottom) {
      const avail = Math.max(1, bottomAvail);
      return {
        edge: 'bottom',
        maxHeight: Math.max(1, Math.min(cap, avail)),
        top: null,
        bottom: 4,
      };
    }
    const availTop = Math.max(1, topAvail);
    return {
      edge: 'top',
      maxHeight: Math.max(1, Math.min(cap, availTop)),
      top: 4,
      bottom: null,
    };
  }
  const lineBottom = lineTop + lineHeight;
  const bottomTop = vh - 4 - natural;
  const lineInBottomBand = lineBottom >= vh * 0.6;
  const tooLittleBelow = vh - lineBottom < 96;
  const reachesLine = lineBottom > bottomTop - 8;

  if (lineInBottomBand || tooLittleBelow || reachesLine) {
    const maxHeight = Math.min(cap, Math.max(48, lineTop - 20));
    return { edge: 'top', maxHeight, top: 4, bottom: null };
  }

  const maxHeight = Math.min(cap, Math.max(48, vh - 8 - (lineBottom + 10)));
  return { edge: 'bottom', maxHeight, top: null, bottom: 4 };
}

// ------------------------------------------------- normalized note placement

const GEOMETRY_INSET = 4;

function unit(value, fallback = 0.5) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}

/**
 * Derive the collision-free target rect for a stored `note_geometry` from the
 * current lane regions.  Placement is relative (side + normalized x/y), never
 * raw pixels, so reflow/resize/theme/mode changes re-derive it cleanly.
 */
export function geometryTarget({ geometry, regions, width, height }) {
  if (!geometry || typeof geometry !== 'object') return null;
  const side = ['left', 'right', 'top', 'bottom'].includes(geometry.side) ? geometry.side : 'right';
  const reg = regions && regions[side];
  if (!reg) return null;
  const w = Math.max(1, Number.isFinite(width) ? width : reg.width || MIN_NOTE_WIDTH);
  const h = Math.max(1, Number.isFinite(height) ? height : NOTE_LINE_HEIGHT);
  const x = unit(geometry.x, 0.5);
  const y = unit(geometry.y, 0.5);
  const spanX = Math.max(0, reg.right - reg.left - w);
  const spanY = Math.max(0, reg.bottom - reg.top - h);
  const left = reg.left + x * spanX;
  const top = reg.top + y * spanY;
  const l = clamp(left, reg.left, Math.max(reg.left, reg.right - w));
  const t = clamp(top, reg.top, Math.max(reg.top, reg.bottom - h));
  return { side, left: l, top: t, width: w, height: h, right: l + w, bottom: t + h };
}

/**
 * Pick the free margin a card belongs to.  A card wholly in one margin keeps
 * that margin; a card that overlaps the reading text goes to the nearest
 * margin edge so a dropped note never covers the words.
 */
export function pickSideForRect(rect, clip) {
  if (!rect || !clip) return 'right';
  if (rect.right <= clip.left + 0.01) return 'left';
  if (rect.left >= clip.right - 0.01) return 'right';
  if (rect.bottom <= clip.top + 0.01) return 'top';
  if (rect.top >= clip.bottom - 0.01) return 'bottom';
  const cx = (rect.left + rect.right) / 2;
  const cy = (rect.top + rect.bottom) / 2;
  const ds = [
    ['right', Math.max(0, clip.right - cx)],
    ['left', Math.max(0, cx - clip.left)],
    ['bottom', Math.max(0, clip.bottom - cy)],
    ['top', Math.max(0, cy - clip.top)],
  ];
  ds.sort((a, b) => a[1] - b[1]);
  return ds[0][0];
}

/**
 * Convert a dropped/current card rect back into the reader's normalized intent
 * (`side` + relative `x`,`y`).  `x` runs left-to-right across the free margin
 * for that side and `y` top-to-bottom; if `preferSide` is given it wins.
 */
export function normalizeGeometryFromRect({ rect, clip, surface, viewport, width, height, preferSide, regions: givenRegions }) {
  const vw = viewport && Number.isFinite(viewport.width) ? viewport.width : rect.right;
  const vh = viewport && Number.isFinite(viewport.height) ? viewport.height : rect.bottom;
  const regions = givenRegions || marginRegions(clip, surface, viewport || { width: vw, height: vh });
  const side = preferSide && ['left', 'right', 'top', 'bottom'].includes(preferSide)
    ? preferSide
    : pickSideForRect(rect, clip);
  const reg = regions[side];
  const w = Math.max(1, Number(width) || (rect.right - rect.left) || 120);
  const h = Math.max(1, Number(height) || (rect.bottom - rect.top) || NOTE_LINE_HEIGHT);
  const spanX = Math.max(1, reg.right - reg.left - w);
  const spanY = Math.max(1, reg.bottom - reg.top - h);
  const x = unit((rect.left - reg.left) / spanX, 0.5);
  const y = unit((rect.top - reg.top) / spanY, 0.5);
  return {
    mode: 'manual',
    side,
    x: Math.round(x * 1000) / 1000,
    y: Math.round(y * 1000) / 1000,
  };
}

/** Find a collision-free spot in a side lane near a desired target rect. */
export function resolveLanePlacement({ target, region, obstacles, gap = STACK_GAP, width, height }) {
  if (!target) return null;
  const tries = [];
  const pushTry = (left, top) => {
    if (!Number.isFinite(left) || !Number.isFinite(top)) return;
    const l = clamp(left, GEOMETRY_INSET, Math.max(GEOMETRY_INSET, region.right - width));
    const t = clamp(top, region.top, Math.max(region.top, region.bottom - height));
    const key = `${Math.round(l * 10)}:${Math.round(t * 10)}`;
    if (tries.some((x) => x.key === key)) return;
    tries.push({ key, left: l, top: t });
  };
  pushTry(target.left, target.top);
  // Nudge within the same lane first: vertical steps, then horizontal steps.
  for (let d = 16; d <= Math.max(260, region.bottom - region.top); d += 16) {
    pushTry(target.left, target.top + d);
    pushTry(target.left, target.top - d);
  }
  const maxDx = region.right - region.left - width;
  for (let dx = 16; dx <= Math.max(0, maxDx); dx += 16) {
    for (const dy of [0, 16, -16, 32, -32, 64, -64]) {
      pushTry(target.left + dx, target.top + dy);
      pushTry(target.left - dx, target.top + dy);
    }
  }
  pushTry(region.left, region.top);
  pushTry(region.right - width, region.top);
  for (const tr of tries) {
    const rect = { left: tr.left, top: tr.top, right: tr.left + width, bottom: tr.top + height, width, height };
    if (collisionFree(rect, obstacles, gap)) return rect;
  }
  return null;
}

export const NOTE_CAP_RATIO = 0.45;

