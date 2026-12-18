// Canonical text <-> rendered DOM text (`rendered-dom/1`).
//
// A mark's truth is the visible word stream of the rendered chapter, not the
// chapter's <p>-only slice and not raw textContent.  This module derives one
// canonical string from the connected [data-page-text] subtree using exactly
// the standard's block/visibility/whitespace/soft-hyphen contract, and keeps a
// character map back to the live text nodes so selections, ranges and overlay
// boxes all share one coordinate system.
//
// The book's text nodes are only read: nothing here wraps, splits, marks or
// mutates them.  Ranges are transient.

const SOFT_HYPHEN = '\u00ad';

const SKIP = new Set([
  'script', 'style', 'link', 'meta', 'base', 'title', 'head', 'iframe', 'frame',
  'frameset', 'object', 'embed', 'applet', 'param', 'video', 'audio', 'source',
  'track', 'canvas', 'input', 'button', 'select', 'option', 'optgroup', 'textarea',
  'noscript', 'template', 'portal',
]);

const BLOCK = new Set([
  'address', 'article', 'aside', 'blockquote', 'caption', 'dd', 'details', 'dialog',
  'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2',
  'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'li', 'main', 'nav', 'ol', 'p',
  'pre', 'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr',
  'ul',
]);

function styleHidden(el) {
  try {
    const cs = getComputedStyle(el);
    if (!cs) return false;
    if (
      cs.display === 'none' ||
      cs.visibility === 'hidden' ||
      cs.visibility === 'collapse' ||
      cs.contentVisibility === 'hidden'
    ) {
      return true;
    }
    if (Number(cs.opacity) === 0) return true;
  } catch {
    /* a detached or unstyled node is not hidden by computed style */
  }
  return false;
}

function isWhitespace(ch) {
  return ch === '\u00a0' || /\s/.test(ch);
}

/**
 * Build the canonical rendered word stream and its DOM map.
 *
 * Returns { ok, reason, text, map, tokens, domLength, ... } where `map[i]` is
 * `[textNode, offset]` for a real canonical character and `null` for a
 * synthetic block/whitespace separator.
 */
export function buildRenderedMap(root) {
  if (!root) return { ok: false, reason: 'no text container', text: '', map: [], domLength: 0 };
  const tokens = [];
  const enter = new Map();
  const exit = new Map();
  const nodeBase = new Map();

  const visit = (node, hiddenAnc) => {
    if (!node) return;
    enter.set(node, tokens.length);
    if (node.nodeType === 3) {
      if (!hiddenAnc) {
        const parent = node.parentElement;
        if (!(parent && styleHidden(parent))) {
          const data = node.nodeValue || '';
          nodeBase.set(node, tokens.length);
          for (let i = 0; i < data.length; i++) {
            tokens.push({ ch: data[i], node, offset: i });
          }
        }
      }
      exit.set(node, tokens.length);
      return;
    }
    if (node.nodeType !== 1) {
      if (!hiddenAnc) {
        for (const ch of Array.from(node.childNodes || [])) visit(ch, false);
      }
      exit.set(node, tokens.length);
      return;
    }
    if (hiddenAnc) {
      exit.set(node, tokens.length);
      return;
    }
    const name = String(node.localName || node.nodeName || '').toLowerCase();
    if (SKIP.has(name)) {
      exit.set(node, tokens.length);
      return;
    }
    if (node.hasAttribute && node.hasAttribute('hidden')) {
      exit.set(node, tokens.length);
      return;
    }
    const aria = node.getAttribute ? node.getAttribute('aria-hidden') : null;
    if (aria != null && String(aria).toLowerCase() === 'true') {
      exit.set(node, tokens.length);
      return;
    }
    if (styleHidden(node)) {
      exit.set(node, tokens.length);
      return;
    }
    if (name === 'br' || name === 'hr') {
      tokens.push({ boundary: true });
      exit.set(node, tokens.length);
      return;
    }
    const block = BLOCK.has(name);
    if (block) tokens.push({ boundary: true });
    for (const ch of Array.from(node.childNodes || [])) visit(ch, false);
    if (block) tokens.push({ boundary: true });
    exit.set(node, tokens.length);
  };
  visit(root, false);

  const chars = [];
  const map = [];
  const prefixBefore = new Array(tokens.length + 1);
  const charAtToken = new Map();
  let pending = false;
  for (let i = 0; i < tokens.length; i++) {
    prefixBefore[i] = chars.length;
    const t = tokens[i];
    if (t.boundary) {
      if (chars.length) pending = true;
      continue;
    }
    const ch = t.ch;
    if (ch === SOFT_HYPHEN) continue;
    if (isWhitespace(ch)) {
      pending = true;
      continue;
    }
    if (pending && chars.length) {
      chars.push(' ');
      map.push(null);
    }
    pending = false;
    charAtToken.set(i, chars.length);
    chars.push(ch);
    map.push([t.node, t.offset]);
  }
  prefixBefore[tokens.length] = chars.length;

  const text = chars.join('');

  function startAtToken(s) {
    const from = Math.max(0, Math.min(tokens.length, s | 0));
    for (let i = from; i < tokens.length; i++) {
      if (charAtToken.has(i)) return charAtToken.get(i);
    }
    return chars.length;
  }

  function endAtToken(s) {
    const at = Math.max(0, Math.min(tokens.length, s | 0));
    return prefixBefore[at];
  }

  function streamIndexForPoint(node, offset) {
    if (!node) return 0;
    if (node.nodeType === 3) {
      const base = nodeBase.get(node);
      const len = (node.nodeValue || '').length;
      const off = Math.max(0, Math.min(len, Number(offset) || 0));
      if (base != null) return base + off;
      return enter.get(node) || 0;
    }
    if (node.nodeType === 1) {
      const off = Math.max(0, Math.min(node.childNodes.length, Number(offset) || 0));
      if (off < node.childNodes.length) {
        const child = node.childNodes[off];
        if (enter.has(child)) return enter.get(child);
      }
      if (exit.has(node)) return exit.get(node);
      return enter.get(node) || 0;
    }
    return enter.get(node) || 0;
  }

  function startBoundaryAtPoint(node, offset) {
    return startAtToken(streamIndexForPoint(node, offset));
  }

  function endBoundaryAtPoint(node, offset) {
    return endAtToken(streamIndexForPoint(node, offset));
  }

  function rangeFor(start, end) {
    if (typeof document === 'undefined') return null;
    let s = Math.max(0, Math.min(chars.length - 1, Number(start) || 0));
    let e = Math.max(0, Math.min(chars.length - 1, (Number(end) || 0) - 1));
    while (s < chars.length && !map[s]) s++;
    while (e >= 0 && !map[e]) e--;
    if (s >= chars.length || e < 0 || e < s) return null;
    const a = map[s];
    const b = map[e];
    const range = document.createRange();
    try {
      range.setStart(a[0], a[1]);
      range.setEnd(b[0], b[1] + 1);
    } catch {
      return null;
    }
    return range;
  }

  return {
    ok: true,
    reason: 'ok',
    text,
    c: text,
    map,
    tokens,
    domLength: tokens.length,
    canonLength: chars.length,
    chars,
    startAtToken,
    endAtToken,
    streamIndexForPoint,
    startBoundaryAtPoint,
    endBoundaryAtPoint,
    rangeFor,
  };
}

/** Compatibility helper: build from root; the canonical is always the rendered one. */
export function buildDomMap(root) {
  return buildRenderedMap(root);
}

/** The canonical boundary just after a live DOM boundary (exclusive start). */
export function canonicalStartAt(m, node, offset) {
  if (!m || !m.ok) return null;
  return m.startBoundaryAtPoint(node, offset);
}

/** The canonical boundary just before a live DOM boundary (exclusive end). */
export function canonicalEndAt(m, node, offset) {
  if (!m || !m.ok) return null;
  return m.endBoundaryAtPoint(node, offset);
}

/** A transient Range over canonical [start,end). */
export function rangeForCanonical(m, start, end) {
  if (!m || !m.ok) return null;
  return m.rangeFor(start, end);
}

/** Compatibility alias. */
export function rangeForSelection(m, start, end) {
  return rangeForCanonical(m, start, end);
}

/** The canonical [start,end) a live DOM Selection names, or null. */
export function selectionToCanonical(m) {
  if (!m || !m.ok) return null;
  const sel = typeof window !== 'undefined' ? window.getSelection() : null;
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  let range;
  try {
    range = sel.getRangeAt(0);
  } catch {
    return null;
  }
  const a = m.startBoundaryAtPoint(range.startContainer, range.startOffset);
  const b = m.endBoundaryAtPoint(range.endContainer, range.endOffset);
  if (a == null || b == null) return null;
  const start = Math.min(a, b);
  const end = Math.max(a, b);
  if (end <= start) return null;
  return { start, end, text: m.text.slice(start, end) };
}

/** Select canonical [start,end) as a real DOM selection; return what the browser selected. */
export function selectCanonicalRange(m, start, end) {
  const range = rangeForCanonical(m, start, end);
  if (!range) return null;
  const sel = window.getSelection();
  if (!sel) return null;
  sel.removeAllRanges();
  sel.addRange(range);
  return { start, end, selected: sel.toString() };
}

/** Canonical text for a rendered container. */
export function renderedCanonical(root) {
  const m = buildRenderedMap(root);
  return m && m.ok ? m.text : '';
}
