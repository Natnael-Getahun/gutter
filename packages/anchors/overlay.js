// The overlay layer.
//
// Highlights are a second projection over the page: absolutely positioned
// boxes in a separate layer inside the moving strip.  The book text is never
// wrapped, split, marked or given an attribute; removing the overlay leaves
// the chapter's DOM text byte-identical.  Boxes are measured from a transient
// Range and are rebuilt from the canonical range on every layout change, so a
// page turn, resize, theme, mode or reading-set change cannot leave them stale.
//
// The layer lives inside [data-page-strip] so a paginated page turn (a
// translateX on the strip) moves the marks with the text for free.  Reported
// boxes are in the strip's coordinate space, the same space the page's own
// geometry uses.  Each box carries the mark's effective colour and style and
// is itself the tappable surface that opens the mark edit bar.
//
// Painted boxes stay exactly Range-sized.  A separate transparent hit target
// (a real DOM element, not a pseudo-element) sits above the mark's painted
// first line, at least 48x48 px centred on the line and clamped in the
// viewport, carrying role/tabindex/aria-label for keyboard editing.  A drag
// starting on that target selects the underlying words through a real DOM
// Selection and leaves the selection popover to open; only a tap/click
// without movement opens the mark bar.

import { COLOUR_PALETTE, effectiveColour, effectiveStyle } from './model.js';

const LAYER_ATTR = 'data-anchor-layer';
const MARK_ATTR = 'data-anchor-mark';
const HIT_ATTR = 'data-anchor-mark-hit';
const HIT_SIZE = 48;
const DRAG_THRESHOLD = 4;

let dragInfo = null;
let suppressMarkClickUntil = 0;
let dragBound = false;

function round(n) {
  return Math.round(n * 100) / 100;
}

function caretAt(x, y, root, layer) {
  let range = null;
  if (layer && layer.classList) layer.classList.add('g-anchor-selecting');
  try {
    range = document.caretRangeFromPoint(x, y);
  } catch {
    range = null;
  }
  if (layer && layer.classList) layer.classList.remove('g-anchor-selecting');
  if (!range) return null;
  const node = range.startContainer;
  if (root && node && node !== root && !root.contains(node)) return null;
  return range;
}

function setDragSelection(info, x, y) {
  if (!info.startCaret) info.startCaret = caretAt(info.startX, info.startY, info.root, info.layer);
  if (!info.startCaret) return;
  const current = caretAt(x, y, info.root, info.layer);
  if (!current) return;
  const sel = typeof window !== 'undefined' ? window.getSelection() : null;
  if (!sel) return;
  const START_TO_START = typeof Range !== 'undefined' && Range.START_TO_START != null ? Range.START_TO_START : 0;
  const cmp = info.startCaret.compareBoundaryPoints(START_TO_START, current);
  const first = cmp <= 0 ? info.startCaret : current;
  const last = cmp <= 0 ? current : info.startCaret;
  const range = document.createRange();
  try {
    range.setStart(first.startContainer, first.startOffset);
    range.setEnd(last.startContainer, last.startOffset);
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {
    /* a caret that cannot span the two points leaves the old selection */
  }
}

function onDragMove(event) {
  const info = dragInfo;
  if (!info) return;
  if (info.pointerId != null && event.pointerId != null && event.pointerId !== info.pointerId) return;
  const dx = event.clientX - info.startX;
  const dy = event.clientY - info.startY;
  if (!info.dragging) {
    if (Math.hypot(dx, dy) <= DRAG_THRESHOLD) return;
    info.dragging = true;
    info.root = document.querySelector('[data-page-text]');
    info.startCaret = caretAt(info.startX, info.startY, info.root, info.layer);
  }
  info.lastX = event.clientX;
  info.lastY = event.clientY;
  setDragSelection(info, event.clientX, event.clientY);
}

function onDragUp(event) {
  const info = dragInfo;
  if (!info) return;
  if (info.pointerId != null && event.pointerId != null && event.pointerId !== info.pointerId) return;
  if (info.dragging) {
    if (info.lastX != null && info.lastY != null) setDragSelection(info, info.lastX, info.lastY);
    suppressMarkClickUntil = Date.now() + 700;
  }
  dragInfo = null;
}

function bindDragOnce() {
  if (dragBound || typeof window === 'undefined') return;
  dragBound = true;
  window.addEventListener('pointermove', onDragMove, { capture: true, passive: false });
  window.addEventListener('pointerup', onDragUp, true);
  window.addEventListener('pointercancel', onDragUp, true);
}

function bindHitDrag(el, layer) {
  bindDragOnce();
  el.addEventListener('pointerdown', (event) => {
    if (!event) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    suppressMarkClickUntil = 0;
    dragInfo = {
      el,
      layer,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      dragging: false,
      startCaret: null,
      root: null,
      lastX: null,
      lastY: null,
    };
  });
}

function activateMark(annotation, box, onMarkClick) {
  if (Date.now() < suppressMarkClickUntil) {
    suppressMarkClickUntil = 0;
    return;
  }
  if (typeof onMarkClick === 'function') onMarkClick(annotation, box);
}

export function ensureLayer(strip) {
  if (!strip) return null;
  let layer = strip.querySelector(`:scope > [${LAYER_ATTR}]`);
  if (layer) return layer;
  layer = document.createElement('div');
  layer.setAttribute(LAYER_ATTR, '');
  layer.setAttribute('aria-hidden', 'false');
  layer.style.cssText = [
    'position:absolute',
    'left:0',
    'top:0',
    'width:100%',
    'height:100%',
    'z-index:1',
    'pointer-events:none',
    'overflow:visible',
  ].join(';');
  strip.append(layer);
  return layer;
}

export function clearLayer(layer) {
  if (layer) {
    if (layer.classList) layer.classList.remove('g-anchor-selecting');
    layer.textContent = '';
  }
}

function paintStyle(colourName, styleName) {
  const palette = COLOUR_PALETTE[colourName] || COLOUR_PALETTE.yellow;
  if (styleName === 'underline') {
    return {
      background: 'transparent',
      border: '0',
      borderBottom: `2px solid ${palette.line}`,
      borderRadius: '0',
    };
  }
  if (styleName === 'strikethrough') {
    return {
      background: `linear-gradient(to bottom, transparent calc(50% - 0.75px), ${palette.line} calc(50% - 0.75px), ${palette.line} calc(50% + 0.75px), transparent calc(50% + 0.75px))`,
      border: '0',
      borderRadius: '2px',
    };
  }
  if (styleName === 'outline') {
    return {
      background: 'transparent',
      border: `1.5px solid ${palette.line}`,
      borderRadius: '2px',
    };
  }
  return {
    background: palette.wash,
    border: '0',
    borderRadius: '2px',
  };
}

/**
 * Draw the placed marks and return the overlay report.
 *
 * @param {object} opts
 * @param {HTMLElement} opts.layer
 * @param {HTMLElement} opts.strip
 * @param {(annotation) => object} opts.resolve  resolve for one annotation
 * @param {(start,end) => Range|null} opts.rangeFor
 *   transient Range builder; only called for resolved marks
 * @param {object[]} opts.annotations
 * @param {(annotation) => void} [opts.onMarkClick] opens the edit bar
 */
export function paintOverlay({ layer, strip, annotations, resolve, rangeFor, onMarkClick }) {
  const entries = [];
  if (!layer || !strip) return entries;
  clearLayer(layer);
  const stripRect = strip.getBoundingClientRect();
  const vw = typeof window !== 'undefined' ? window.innerWidth || 0 : 0;
  const vh = typeof window !== 'undefined' ? window.innerHeight || 0 : 0;
  for (const annotation of annotations) {
    const r = resolve(annotation);
    if (!r || r.status === 'foreign') continue;
    const entry = {
      id: annotation.id,
      status: r.status,
      start: r.start == null ? null : r.start,
      end: r.end == null ? null : r.end,
      painted: false,
      boxes: [],
    };
    if ((r.status === 'exact' || r.status === 'rebased') && r.start != null) {
      const range = rangeFor(r.start, r.end);
      if (range) {
        let rects = [];
        try {
          rects = [...range.getClientRects()];
        } catch {
          rects = [];
        }
        const layerRect = layer.getBoundingClientRect();
        const colourName = effectiveColour(annotation);
        const styleName = effectiveStyle(annotation);
        const style = paintStyle(colourName, styleName);
        let hitTarget = null;
        for (const rect of rects) {
          if (!(rect.width > 0.5) || !(rect.height > 0.5)) continue;
          const box = {
            left: round(rect.left - stripRect.left),
            top: round(rect.top - stripRect.top),
            width: round(rect.width),
            height: round(rect.height),
          };
          entry.boxes.push(box);
          const el = document.createElement('div');
          el.setAttribute(MARK_ATTR, '');
          el.setAttribute('data-anchor-id', annotation.id || '');
          el.setAttribute('data-colour', colourName);
          el.setAttribute('data-mark-style', styleName);
          el.style.cssText = [
            'position:absolute',
            `left:${round(rect.left - layerRect.left)}px`,
            `top:${round(rect.top - layerRect.top)}px`,
            `width:${round(rect.width)}px`,
            `height:${round(rect.height)}px`,
            'min-width:0!important',
            'min-height:0!important',
            `background:${style.background}`,
            `border:${style.border}`,
            `border-bottom:${style.borderBottom || '0'}`,
            `border-radius:${style.borderRadius}`,
            'box-sizing:border-box',
            'pointer-events:auto',
            'cursor:pointer',
          ].join(';');
          if (typeof onMarkClick === 'function') {
            el.addEventListener('click', (event) => {
              event.preventDefault();
              event.stopPropagation();
              activateMark(annotation, box, onMarkClick);
            });
          }
          layer.append(el);
          const visible = !vw || !vh || (rect.right > 0 && rect.left < vw && rect.bottom > 0 && rect.top < vh);
          if (visible && !hitTarget) hitTarget = { rect, box };
        }
        if (hitTarget) {
          const { rect, box } = hitTarget;
          const hit = document.createElement('div');
          hit.setAttribute(HIT_ATTR, '');
          hit.setAttribute('data-anchor-id', annotation.id || '');
          hit.setAttribute('role', 'button');
          hit.setAttribute('tabindex', '0');
          hit.setAttribute('aria-label', 'Edit mark');
          let hitW = Math.max(HIT_SIZE, rect.width);
          if (vw > 0) hitW = Math.min(hitW, Math.max(HIT_SIZE, vw));
          const hitH = HIT_SIZE;
          let leftV = rect.left + rect.width / 2 - hitW / 2;
          let topV = rect.top + rect.height / 2 - hitH / 2;
          if (vw > 0) leftV = Math.max(0, Math.min(leftV, Math.max(0, vw - hitW)));
          if (vh > 0) topV = Math.max(0, Math.min(topV, Math.max(0, vh - hitH)));
          hit.style.cssText = [
            'position:absolute',
            `left:${round(leftV - layerRect.left)}px`,
            `top:${round(topV - layerRect.top)}px`,
            `width:${round(hitW)}px`,
            `height:${round(hitH)}px`,
            'z-index:2',
            'background:transparent',
            'border:0',
            'padding:0',
            'margin:0',
            'box-sizing:border-box',
            'pointer-events:auto',
            'cursor:pointer',
            'touch-action:manipulation',
            'user-select:none',
            '-webkit-user-select:none',
          ].join(';');
          bindHitDrag(hit, layer);
          if (typeof onMarkClick === 'function') {
            hit.addEventListener('click', (event) => {
              event.preventDefault();
              event.stopPropagation();
              activateMark(annotation, box, onMarkClick);
            });
            hit.addEventListener('keydown', (event) => {
              if (!event) return;
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              event.stopPropagation();
              if (typeof onMarkClick === 'function') onMarkClick(annotation, box);
            });
          }
          layer.append(hit);
        }
        entry.painted = entry.boxes.length > 0;
      }
    }
    entries.push(entry);
  }
  return entries;
}
