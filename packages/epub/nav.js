// EPUB navigation parsing.
//
// A publication's own navigation is the truth for Contents: the EPUB 3 nav
// document when it has a usable toc nav, otherwise the EPUB 2 NCX.  The spine
// is only the reading order; it is never used to invent labels or hierarchy.
// Dependency-free; written for this artifact.

const OPS_NS = 'http://www.idpf.org/2007/ops';

function dirname(path) {
  const s = String(path || '');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(0, i + 1) : '';
}

export function resolveEpubPath(baseDir, href) {
  let clean = String(href == null ? '' : href).trim();
  clean = clean.split('#')[0].split('?')[0];
  if (!clean) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean) || clean.startsWith('//')) return '';
  try {
    clean = decodeURIComponent(clean);
  } catch {
    /* keep the literal path when it is not valid percent-encoding */
  }
  if (clean.startsWith('/')) clean = clean.slice(1);
  const parts = `${baseDir || ''}${clean}`.split('/');
  const out = [];
  for (const p of parts) {
    if (!p || p === '.') continue;
    if (p === '..') out.pop();
    else out.push(p);
  }
  return out.join('/');
}

export function splitEpubHref(href) {
  const s = String(href == null ? '' : href).trim();
  const hash = s.indexOf('#');
  if (hash < 0) return { pathPart: s, fragment: '' };
  return { pathPart: s.slice(0, hash), fragment: s.slice(hash + 1) };
}

function normaliseText(value) {
  return String(value == null ? '' : value)
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function typeTokens(el) {
  if (!el || !el.getAttribute) return [];
  let raw = '';
  try {
    raw = el.getAttribute('epub:type') || el.getAttributeNS(OPS_NS, 'type') || el.getAttribute('type') || '';
  } catch {
    try {
      raw = el.getAttribute('epub:type') || el.getAttribute('type') || '';
    } catch {
      raw = '';
    }
  }
  return String(raw).split(/\s+/).filter(Boolean);
}

function hasType(el, wanted) {
  const tokens = typeTokens(el);
  if (tokens.some((t) => t === wanted || t.endsWith(`:${wanted}`) || t.endsWith(`-${wanted}`))) return true;
  // A few publishers write `epub:type="toc"` in ways a namespace parser keeps
  // as a namespaced attribute; those are covered above.  Also accept the
  // common `type` shorthand when it names a nav kind.
  return tokens.includes(wanted);
}

function parseXmlDetailed(text, preferred = 'application/xhtml+xml', options = {}) {
  if (typeof DOMParser === 'undefined') return { doc: null, error: 'the document parser is unavailable.' };
  const source = String(text || '');
  const types = [preferred, 'application/xml', 'text/xml', 'application/xhtml+xml'];
  let error = '';
  for (const type of types) {
    try {
      const doc = new DOMParser().parseFromString(source, type);
      if (!doc || !doc.documentElement) continue;
      const errors = doc.getElementsByTagName('parsererror');
      if (errors.length) {
        if (!error) {
          const raw = String(errors[0].textContent || '').replace(/\s+/g, ' ').trim();
          if (/premature end|unexpected end|no element found|truncat/i.test(raw)) {
            error = 'the navigation document is truncated or incomplete.';
          } else if (/syntax error|not well-formed|mismatched|error/i.test(raw)) {
            error = 'the navigation document is not well-formed XML.';
          } else {
            error = 'the navigation document could not be parsed as XML.';
          }
        }
        continue;
      }
      if (!doc.documentElement.localName && !doc.documentElement.nodeName) continue;
      return { doc, error: '' };
    } catch {
      /* try the next mime type */
    }
  }
  // XHTML navigation documents sometimes use HTML boolean attributes such as
  // `hidden` without a value.  Those fail strict XML parsing but are a complete
  // HTML document; accept the HTML parse only when the document is closed, so
  // a truncated or broken file is still reported honestly.
  if (options.allowHtmlComplete && /<\/html\s*>/i.test(source) && /<\/body\s*>/i.test(source)) {
    try {
      const doc = new DOMParser().parseFromString(source, 'text/html');
      if (doc && doc.documentElement && doc.getElementsByTagName('nav').length) {
        return { doc, error: '' };
      }
    } catch {
      /* fall through to the reported parse error */
    }
  }
  return { doc: null, error: error || 'the navigation document could not be parsed as XML.' };
}

function findElementsByLocal(root, localName) {
  if (!root || !root.getElementsByTagName) return [];
  const direct = [];
  try {
    const list = root.getElementsByTagName(localName);
    for (let i = 0; i < list.length; i++) direct.push(list[i]);
  } catch {
    /* ignore */
  }
  if (direct.length) return direct;
  const out = [];
  const walk = (node) => {
    for (const ch of node.childNodes || []) {
      if (ch.nodeType !== 1) continue;
      if (String(ch.localName || ch.nodeName || '').toLowerCase() === localName.toLowerCase()) out.push(ch);
      walk(ch);
    }
  };
  walk(root);
  return out;
}

function childElements(el) {
  const out = [];
  for (const ch of el && el.childNodes ? el.childNodes : []) {
    if (ch.nodeType === 1) out.push(ch);
  }
  return out;
}

function isElement(el, name) {
  return Boolean(el && String(el.localName || el.nodeName || '').toLowerCase() === String(name || '').toLowerCase());
}

function labelOf(el) {
  if (!el) return '';
  let text = normaliseText(el.textContent || '');
  if (text) return text;
  const imgs = findElementsByLocal(el, 'img');
  for (const img of imgs) {
    const alt = normaliseText(img.getAttribute('alt') || '');
    if (alt) return alt;
  }
  return '';
}

function ownDescendantsIn(li) {
  // Descendants of this li that belong to its own label, never entries
  // inside a nested ol/ul (those are children, not the parent's label).
  const out = [];
  const walk = (el) => {
    for (const ch of childElements(el)) {
      if (isElement(ch, 'ol') || isElement(ch, 'ul')) continue;
      out.push(ch);
      walk(ch);
    }
  };
  walk(li);
  return out;
}

function firstLinkIn(li) {
  for (const ch of childElements(li)) {
    if (isElement(ch, 'a')) return ch;
  }
  // Some documents wrap the anchor in a span/div inside the li, but a nested
  // list's links are child entries, never the parent's own link.
  for (const el of ownDescendantsIn(li)) {
    if (isElement(el, 'a')) return el;
  }
  return null;
}

function ownSpanIn(li) {
  for (const ch of childElements(li)) {
    if (isElement(ch, 'span')) return ch;
  }
  for (const el of ownDescendantsIn(li)) {
    if (isElement(el, 'span')) return el;
  }
  return null;
}

function ownTextOf(el) {
  if (!el) return '';
  let out = '';
  const walk = (node) => {
    for (const ch of node.childNodes || []) {
      if (ch.nodeType === 3) out += ch.nodeValue || '';
      else if (ch.nodeType === 1) {
        if (isElement(ch, 'ol') || isElement(ch, 'ul')) continue;
        walk(ch);
      }
    }
  };
  walk(el);
  return normaliseText(out);
}

function makeNode({ label, href, baseDir, depth, hidden }) {
  const cleanHref = String(href == null ? '' : href).trim();
  const { pathPart, fragment } = splitEpubHref(cleanHref);
  const external = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(pathPart) || pathPart.startsWith('//');
  const path = external ? '' : resolveEpubPath(baseDir, pathPart);
  return {
    label: normaliseText(label),
    href: cleanHref,
    path,
    fragment: fragment || '',
    external: Boolean(external),
    hidden: Boolean(hidden),
    depth,
    children: [],
  };
}

function parseNavList(listEl, baseDir, depth) {
  const out = [];
  if (!listEl) return out;
  for (const li of childElements(listEl)) {
    if (!isElement(li, 'li')) continue;
    const a = firstLinkIn(li);
    const span = ownSpanIn(li);
    const source = a || span;
    // A grouping li with a span label and a nested list keeps the span as
    // its own heading; never take the first nested child's link as the
    // parent's link or label.
    let label = '';
    if (a) label = labelOf(a);
    else if (span) label = ownTextOf(span);
    if (!label) label = ownTextOf(li);
    if (!label && !a) {
      // An li that only nests a list is transparent.
      for (const ol of childElements(li).filter((c) => isElement(c, 'ol') || isElement(c, 'ul'))) {
        out.push(...parseNavList(ol, baseDir, depth));
      }
      continue;
    }
    const hidden =
      li.hasAttribute('hidden') ||
      Boolean(a && a.hasAttribute('hidden')) ||
      Boolean(span && span.hasAttribute('hidden'));
    const node = makeNode({
      label: label || 'Untitled entry',
      href: a ? a.getAttribute('href') || '' : '',
      baseDir,
      depth,
      hidden,
    });
    if (!a) node.group = true;
    for (const ol of childElements(li).filter((c) => isElement(c, 'ol') || isElement(c, 'ul'))) {
      node.children.push(...parseNavList(ol, baseDir, depth + 1));
    }
    out.push(node);
  }
  return out;
}

function parseNavDocument(text, docPath) {
  const parsed = parseXmlDetailed(text, 'application/xhtml+xml', { allowHtmlComplete: true });
  const doc = parsed.doc;
  if (!doc) {
    return {
      toc: [],
      landmarks: [],
      pageList: [],
      error: { kind: 'nav', reason: parsed.error || 'the navigation document could not be parsed.' },
    };
  }
  const baseDir = dirname(docPath);
  const result = { toc: [], landmarks: [], pageList: [] };
  let sawTocNav = false;
  const navs = findElementsByLocal(doc, 'nav');
  for (const nav of navs) {
    let kind = '';
    if (hasType(nav, 'toc')) kind = 'toc';
    else if (hasType(nav, 'landmarks')) kind = 'landmarks';
    else if (hasType(nav, 'page-list') || hasType(nav, 'pagelist')) kind = 'pageList';
    if (!kind) continue;
    if (kind === 'toc') sawTocNav = true;
    // Navigation documents may contain headings inside the nav; use the
    // first ol/ul that carries the entries.
    const lists = findElementsByLocal(nav, 'ol').concat(findElementsByLocal(nav, 'ul'));
    const list = lists[0] || null;
    const tree = parseNavList(list, baseDir, 0);
    if (kind === 'toc') {
      if (tree.length || !result.toc.length) result.toc = tree;
    } else if (kind === 'landmarks') {
      result.landmarks = tree;
    } else if (kind === 'pageList') {
      result.pageList = tree;
    }
  }
  if (sawTocNav && !result.toc.length) {
    result.error = { kind: 'nav', reason: 'the navigation document has no readable contents list.' };
  }
  return result;
}

function parseNcxDetailed(text, ncxPath) {
  const parsed = parseXmlDetailed(text, 'application/xml');
  const doc = parsed.doc;
  if (!doc) {
    return {
      toc: [],
      error: { kind: 'ncx', reason: parsed.error || 'the NCX navigation file could not be parsed.' },
    };
  }
  const baseDir = dirname(ncxPath);
  const navMap = findElementsByLocal(doc, 'navMap')[0] || null;
  if (!navMap) {
    return { toc: [], error: { kind: 'ncx', reason: 'the NCX navigation file has no navigation map.' } };
  }

  const orderValue = (el) => {
    const raw = el.getAttribute('playOrder');
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) ? n : null;
  };

  const parsePoint = (point, depth) => {
    const labelEl = findElementsByLocal(point, 'navLabel')[0] || null;
    const textEl = labelEl ? findElementsByLocal(labelEl, 'text')[0] || null : null;
    const contentEl = findElementsByLocal(point, 'content')[0] || null;
    const label = normaliseText((textEl && textEl.textContent) || labelPrefix(point) || '');
    const src = contentEl ? contentEl.getAttribute('src') || '' : '';
    const node = makeNode({
      label: label || 'Untitled entry',
      href: src,
      baseDir,
      depth,
      hidden: point.hasAttribute('hidden'),
    });
    const kids = childElements(point).filter((c) => isElement(c, 'navPoint'));
    const sorted = sortNavPoints(kids);
    node.children = sorted.map((k) => parsePoint(k, depth + 1));
    return node;
  };

  function labelPrefix(point) {
    const labelEl = findElementsByLocal(point, 'navLabel')[0];
    return labelEl ? labelEl.textContent : '';
  }

  function sortNavPoints(points) {
    if (!points.length) return points;
    const orders = points.map(orderValue);
    if (orders.every((n) => n != null) && new Set(orders).size === orders.length) {
      return points.slice().sort((a, b) => orderValue(a) - orderValue(b));
    }
    return points;
  }

  const top = childElements(navMap).filter((c) => isElement(c, 'navPoint'));
  const toc = sortNavPoints(top).map((p) => parsePoint(p, 0));
  if (!toc.length) {
    return { toc, error: { kind: 'ncx', reason: 'the NCX navigation map is empty.' } };
  }
  return { toc, error: null };
}

function firstDirect(el, name) {
  for (const ch of el && el.childNodes ? el.childNodes : []) {
    if (ch.nodeType === 1 && String(ch.localName || ch.nodeName || '').toLowerCase() === name) return ch;
  }
  return null;
}

/**
 * Read the publication's navigation from an opened readEpub() result.
 * EPUB 3 nav wins when it carries a toc; EPUB 2 NCX is the fallback.
 */
export async function readNavigation(epub) {
  const zip = epub && epub.zip;
  const items = epub && epub.items instanceof Map ? epub.items : new Map();
  const opf = String((epub && epub.opf) || '');
  if (!zip) return { toc: [], landmarks: [], pageList: [], source: 'none', navHref: '' };

  let navHref = '';
  let ncxHref = '';
  for (const [, it] of items) {
    const props = String(it.properties || '').split(/\s+/);
    if (!navHref && props.includes('nav')) navHref = resolveEpubPath(epub.baseDir || '', it.href || '');
    if (!ncxHref && String(it['media-type'] || '').toLowerCase() === 'application/x-dtbncx+xml') {
      ncxHref = resolveEpubPath(epub.baseDir || '', it.href || '');
    }
  }
  // `<spine toc="ncx-id">` names the NCX even when media-type is missing.
  if (!ncxHref) {
    const spineTag = /<spine\b([^>]*)>/i.exec(opf);
    const tocId = spineTag ? /\btoc\s*=\s*["']([^"']+)["']/i.exec(spineTag[1]) : null;
    if (tocId && items.has(tocId[1])) {
      ncxHref = resolveEpubPath(epub.baseDir || '', items.get(tocId[1]).href || '');
    }
  }
  // Fall back to a well-known manifest item if properties are absent.
  if (!navHref) {
    for (const [, it] of items) {
      if (String(it['media-type'] || '').toLowerCase() === 'application/xhtml+xml' && /(^|\/)(nav|toc)\.x?html?$/i.test(String(it.href || ''))) {
        if (!ncxHref || /nav/i.test(String(it.href || ''))) {
          navHref = resolveEpubPath(epub.baseDir || '', it.href || '');
          break;
        }
      }
    }
  }

  let navError = null;
  let ncxError = null;

  if (navHref && zip.has(navHref)) {
    try {
      const bytes = await zip.read(navHref);
      const text = new TextDecoder('utf-8').decode(bytes);
      const parsed = parseNavDocument(text, navHref);
      if (parsed.error) navError = parsed.error;
      if (parsed.toc.length) {
        return {
          toc: parsed.toc,
          landmarks: parsed.landmarks,
          pageList: parsed.pageList,
          source: 'nav',
          navHref,
          ...(parsed.error ? { error: parsed.error } : {}),
        };
      }
      // A nav document with landmarks/page-list but no toc still supplies
      // those groups; the NCX may still carry the toc.
      if (parsed.landmarks.length || parsed.pageList.length) {
        if (ncxHref && zip.has(ncxHref)) {
          try {
            const ncxBytes = await zip.read(ncxHref);
            const ncx = parseNcxDetailed(new TextDecoder('utf-8').decode(ncxBytes), ncxHref);
            if (ncx.toc.length) return { ...parsed, toc: ncx.toc, source: 'ncx', navHref: ncxHref, error: undefined };
            if (ncx.error) ncxError = ncx.error;
          } catch {
            /* ignore */
          }
        }
        return {
          toc: [],
          landmarks: parsed.landmarks,
          pageList: parsed.pageList,
          source: 'nav',
          navHref,
          ...(parsed.error ? { error: parsed.error } : {}),
        };
      }
    } catch {
      navError = { kind: 'nav', reason: 'the navigation document could not be opened.' };
    }
  }

  if (ncxHref && zip.has(ncxHref)) {
    try {
      const bytes = await zip.read(ncxHref);
      const ncx = parseNcxDetailed(new TextDecoder('utf-8').decode(bytes), ncxHref);
      if (ncx.toc.length) return { toc: ncx.toc, landmarks: [], pageList: [], source: 'ncx', navHref: ncxHref };
      if (ncx.error) ncxError = ncx.error;
    } catch {
      ncxError = { kind: 'ncx', reason: 'the NCX navigation file could not be opened.' };
    }
  }

  const error = navError || ncxError;
  return {
    toc: [],
    landmarks: [],
    pageList: [],
    source: 'none',
    navHref: '',
    ...(error ? { error } : {}),
  };
}

export default readNavigation;
