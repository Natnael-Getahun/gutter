// The shared additive mark model.
//
// One small vocabulary for colour, style, tags and note placement lives on
// every annotation item.  This module is pure (no DOM, no storage) so the
// controller, overlay, interchange, drift and note layer all agree on the
// normal forms and labels.

export const COLOURS = ['yellow', 'orange', 'pink', 'green', 'blue', 'purple'];
export const STYLES = ['solid', 'underline', 'strikethrough', 'outline'];

export const COLOUR_LABEL = {
  yellow: 'Yellow',
  orange: 'Orange',
  pink: 'Pink',
  green: 'Green',
  blue: 'Blue',
  purple: 'Purple',
};

export const STYLE_LABEL = {
  solid: 'Solid',
  underline: 'Underline',
  strikethrough: 'Strikethrough',
  outline: 'Outline',
};

// Quiet bookish swatches: each carries a translucent wash for solid marks and
// a readable line colour for underline/strikethrough/outline marks and swatch
// fills.  Line colours resolve through theme variables (defined in the anchor
// stylesheet) and fall back to the light-paper values, so every colour keeps
// >=3:1 contrast against the paper in light, sepia, dark and dim themes.
export const COLOUR_PALETTE = {
  yellow: { wash: 'rgba(226, 188, 92, 0.34)', line: 'var(--g-mark-yellow, #9d771b)' },
  orange: { wash: 'rgba(222, 145, 82, 0.30)', line: 'var(--g-mark-orange, #bc691e)' },
  pink: { wash: 'rgba(214, 126, 162, 0.28)', line: 'var(--g-mark-pink, #b3567f)' },
  green: { wash: 'rgba(116, 172, 126, 0.28)', line: 'var(--g-mark-green, #458352)' },
  blue: { wash: 'rgba(108, 152, 202, 0.28)', line: 'var(--g-mark-blue, #3d72a8)' },
  purple: { wash: 'rgba(150, 124, 196, 0.28)', line: 'var(--g-mark-purple, #7555a8)' },
};

export function isColour(value) {
  return typeof value === 'string' && COLOURS.includes(value);
}

export function isStyle(value) {
  return typeof value === 'string' && STYLES.includes(value);
}

/** The colour used for display/overlay; an absent/unknown stored colour is yellow. */
export function effectiveColour(annotation) {
  const raw = annotation && annotation.colour;
  return isColour(raw) ? raw : 'yellow';
}

/** The style used for display/overlay; an absent/unknown stored style is solid. */
export function effectiveStyle(annotation) {
  const raw = annotation && annotation.mark_style;
  return isStyle(raw) ? raw : 'solid';
}

export function colourLabel(value) {
  return COLOUR_LABEL[isColour(value) ? value : 'yellow'];
}

export function styleLabel(value) {
  return STYLE_LABEL[isStyle(value) ? value : 'solid'];
}

/** Trim, drop empty, unique preserving first order, bounded to 32 x 32 chars. */
export function normalizeTags(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (out.length >= 32) break;
    let s = String(item == null ? '' : item).trim();
    if (!s) continue;
    if (s.length > 32) s = s.slice(0, 32);
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

export function parseTagInput(value) {
  return normalizeTags(String(value == null ? '' : value).split(','));
}

const SIDES = ['left', 'right', 'top', 'bottom'];

/** A normalized note placement or null.  Coordinates are clamped to 0..1. */
export function normalizeGeometry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const mode = raw.mode === 'manual' ? 'manual' : raw.mode === 'auto' ? 'auto' : null;
  if (!mode) return null;
  const side = SIDES.includes(raw.side) ? raw.side : 'right';
  const clampUnit = (v, fallback) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(1, n));
  };
  return {
    mode,
    side,
    x: clampUnit(raw.x, 0.5),
    y: clampUnit(raw.y, 0.5),
  };
}
