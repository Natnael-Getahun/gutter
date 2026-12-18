// Minimal, dependency-free EPUB / OCF / ZIP reader.
//
// Scope: ZIP central-directory reading with stored and deflate entries,
// META-INF/container.xml, the OPF package document, cover extraction and the
// spine.  Deliberately no DRM handling: an EPUB that carries
// META-INF/encryption.xml is refused rather than decrypted.
//
// EPUB 3.3 (W3C Recommendation 2023-05-25) is the shape this follows.
// Written for this artifact; no third-party code copied.

import { NAMED_ENTITIES } from './entities.js';

export class EpubError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = 'EpubError';
    this.kind = kind; // 'invalid' | 'drm' | 'unsupported'
  }
}

const utf8 = new TextDecoder('utf-8');

// --------------------------------------------------------------------- text

export function decodeEntities(input) {
  return String(input).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/g, (m, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const digits = body.slice(hex ? 2 : 1);
      const code = parseInt(digits, hex ? 16 : 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return m;
      // Surrogate code points are not characters; preserve the reference
      // rather than emit an unpaired surrogate.
      if (code >= 0xd800 && code <= 0xdfff) return m;
      try {
        return String.fromCodePoint(code);
      } catch {
        return m;
      }
    }
    // Own keys only: unknown references such as &toString; or &constructor; must
    // be preserved, not resolved through Object.prototype.
    const hit = Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : undefined;
    return hit === undefined ? m : hit;
  });
}

export function norm(s) {
  return decodeEntities(String(s == null ? '' : s))
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTags(s) {
  return String(s).replace(/<[^>]*>/g, '');
}

/** Plain text of an XHTML document, with a space where each tag was. */
export function plainTextDocument(raw) {
  const s = String(raw)
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  return norm(s);
}

/** The readable body HTML of an XHTML document, with active content removed. */
export function chapterHtml(raw) {
  const s = String(raw);
  const body = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(s);
  let inner = body ? body[1] : s;
  inner = inner
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<(iframe|object|embed|link|meta)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(iframe|object|embed|link|meta|img|image|source|video|audio|track|input)\b[^>]*\/?>/gi, ' ')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s(href|src)\s*=\s*("?\s*javascript:[^"\s>]*"?)/gi, '');
  return inner;
}

/**
 * The chapter as plain-text paragraphs, extracted with the same whitespace
 * rules the shelf/openability cases use: every tag is a space, every block
 * boundary a line break, entities decoded, runs of whitespace collapsed.
 * Rendering this (rather than the source markup) guarantees the rendered,
 * normalized text is the document's text, so no word can be lost by an inline
 * tag that happened to sit inside a sentence.
 */
export function chapterParagraphs(raw) {
  const s = String(raw);
  const body = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(s);
  let inner = body ? body[1] : s;
  inner = inner
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<(iframe|object|embed|link|meta)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(
      /<\/(p|div|h[1-6]|li|tr|td|th|blockquote|section|article|pre|table|ul|ol|dl|dd|dt|figure|figcaption|header|footer|nav|aside|main|body)\s*>/gi,
      '\n'
    )
    .replace(/<(br|hr)\b[^>]*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const paras = inner
    .split(/\n+/)
    .map((p) => norm(p))
    .filter(Boolean);
  if (!paras.length) {
    const t = norm(inner);
    if (t) paras.push(t);
  }
  return paras;
}

// ---------------------------------------------------------------------- zip

function u16(dv, off) {
  return dv.getUint16(off, true);
}
function u32(dv, off) {
  return dv.getUint32(off, true);
}

export function openZip(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf.byteLength < 22) throw new EpubError('invalid', 'not a valid EPUB: the file is too short to be a ZIP archive');
  let eocd = -1;
  const stop = Math.max(0, buf.byteLength - 22 - 65535);
  for (let i = buf.byteLength - 22; i >= stop; i--) {
    if (u32(dv, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new EpubError('invalid', 'not a valid EPUB: no ZIP end-of-central-directory record (the file is truncated or corrupt)');
  }
  const entries = u16(dv, eocd + 10);
  const cdSize = u32(dv, eocd + 12);
  const cdOffset = u32(dv, eocd + 16);
  if (entries === 0xffff || cdOffset === 0xffffffff) {
    throw new EpubError('unsupported', 'ZIP64 EPUBs are not supported');
  }
  if (cdOffset + cdSize > buf.byteLength) {
    throw new EpubError('invalid', 'not a valid EPUB: the ZIP central directory lies past the end of the file');
  }
  const byName = new Map();
  let cd = cdOffset;
  for (let i = 0; i < entries; i++) {
    if (cd + 46 > buf.byteLength || u32(dv, cd) !== 0x02014b50) {
      throw new EpubError('invalid', 'not a valid EPUB: a malformed ZIP central-directory entry');
    }
    const flags = u16(dv, cd + 8);
    const method = u16(dv, cd + 10);
    const csize = u32(dv, cd + 20);
    const usize = u32(dv, cd + 24);
    const nlen = u16(dv, cd + 28);
    const elen = u16(dv, cd + 30);
    const clen = u16(dv, cd + 32);
    const localOffset = u32(dv, cd + 42);
    if (cd + 46 + nlen > buf.byteLength) {
      throw new EpubError('invalid', 'not a valid EPUB: a ZIP entry name runs past the end of the file');
    }
    const name = utf8.decode(buf.subarray(cd + 46, cd + 46 + nlen));
    if (!byName.has(name)) {
      byName.set(name, { name, flags, method, csize, usize, localOffset });
    }
    cd += 46 + nlen + elen + clen;
  }
  return new ZipArchive(buf, dv, byName);
}

class ZipArchive {
  constructor(buf, dv, byName) {
    this.buf = buf;
    this.dv = dv;
    this.byName = byName;
    this.names = [...byName.keys()];
    this._cache = new Map();
  }

  has(name) {
    return this.byName.has(name);
  }

  find(name) {
    if (this.byName.has(name)) return this.byName.get(name);
    let decoded;
    try {
      decoded = decodeURIComponent(name);
    } catch {
      return null;
    }
    return this.byName.get(decoded) || null;
  }

  async read(name) {
    const entry = this.find(name);
    if (!entry) throw new EpubError('invalid', `the EPUB is missing ${name}`);
    if (this._cache.has(entry.name)) return this._cache.get(entry.name);
    const promise = this._inflate(entry);
    this._cache.set(entry.name, promise);
    return promise;
  }

  async _inflate(entry) {
    const { buf, dv } = this;
    const local = entry.localOffset;
    if (local + 30 > buf.byteLength || u32(dv, local) !== 0x04034b50) {
      throw new EpubError('invalid', `not a valid EPUB: bad local header for ${entry.name}`);
    }
    const nlen = u16(dv, local + 26);
    const elen = u16(dv, local + 28);
    const start = local + 30 + nlen + elen;
    const end = start + entry.csize;
    if (end > buf.byteLength) {
      throw new EpubError('invalid', `not a valid EPUB: ${entry.name} is truncated`);
    }
    const compressed = buf.subarray(start, end);
    if (entry.method === 0) {
      if (entry.usize && compressed.byteLength !== entry.usize) {
        throw new EpubError('invalid', `not a valid EPUB: ${entry.name} has the wrong size`);
      }
      return compressed.slice();
    }
    if (entry.method === 8) {
      if (typeof DecompressionStream !== 'function') {
        throw new EpubError('unsupported', 'this browser cannot inflate ZIP entries');
      }
      const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      const out = new Uint8Array(await new Response(stream).arrayBuffer());
      if (entry.usize && out.byteLength !== entry.usize) {
        throw new EpubError('invalid', `not a valid EPUB: ${entry.name} inflates to the wrong size`);
      }
      return out;
    }
    throw new EpubError('unsupported', `unsupported ZIP compression method ${entry.method} for ${entry.name}`);
  }
}

// --------------------------------------------------------------------- opf

function resolveHref(href) {
  const clean = String(href).split('#')[0].split('?')[0];
  try {
    return decodeURIComponent(clean);
  } catch {
    return clean;
  }
}

function resolvePath(baseDir, href) {
  const parts = (baseDir + resolveHref(href)).split('/');
  const out = [];
  for (const p of parts) {
    if (p === '..') out.pop();
    else if (p && p !== '.') out.push(p);
  }
  return out.join('/');
}

function attrMap(attrs) {
  const out = {};
  const re = /([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrs))) out[m[1]] = m[3] !== undefined ? m[3] : m[4];
  return out;
}

function parseManifest(opf) {
  const items = new Map();
  const re = /<item\b([^>]*?)\/?>/gi;
  let m;
  while ((m = re.exec(opf))) {
    const a = attrMap(m[1]);
    if (a.id && a.href) items.set(a.id, a);
  }
  return items;
}

function parseSpine(opf) {
  const ids = [];
  const re = /<itemref\b([^>]*?)\/?>/gi;
  let m;
  while ((m = re.exec(opf))) {
    const a = attrMap(m[1]);
    if (a.idref) ids.push(a.idref);
  }
  return ids;
}

function detectLayout(opf) {
  const s = String(opf || '');
  // EPUB 3.3 fixed-layout metadata: rendition:layout=pre-paginated, whether
  // written as a property meta with text content or a name/content meta.
  const metaRe = /<meta\b([^>]*?)(?:\/>|>([\s\S]*?)<\/meta>)/gi;
  let m;
  while ((m = metaRe.exec(s))) {
    const attrs = m[1] || '';
    const body = norm(stripTags(m[2] || ''));
    const prop = /\bproperty\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const name = /\bname\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const content = /\bcontent\s*=\s*["']([^"']*)["']/i.exec(attrs);
    const key = (prop && prop[1]) || (name && name[1]) || '';
    const value = body || (content ? content[1] : '');
    if (/rendition:layout/i.test(key) && /pre-paginated/i.test(value)) {
      return { fixed: true, reason: 'The publisher marked this book as fixed-layout (pre-paginated).' };
    }
  }
  const metaSelf = /<meta\b[^>]*\b(?:property|name)\s*=\s*["']rendition:layout["'][^>]*>/gi;
  while ((m = metaSelf.exec(s))) {
    if (/pre-paginated/i.test(m[0])) {
      return { fixed: true, reason: 'The publisher marked this book as fixed-layout (pre-paginated).' };
    }
  }
  const itemrefRe = /<itemref\b([^>]*?)\/?>/gi;
  while ((m = itemrefRe.exec(s))) {
    const attrs = m[1] || '';
    if (/rendition:layout\s*-\s*pre[-_]?paginated/i.test(attrs) || /rendition:layout-pre-paginated/i.test(attrs)) {
      return { fixed: true, reason: 'A spine item is marked pre-paginated (fixed layout).' };
    }
    if (/\bproperties\s*=\s*["'][^"']*page-spread-[^"']*["']/i.test(attrs)) {
      return { fixed: true, reason: 'The spine uses fixed-layout page spreads.' };
    }
  }
  const itemRe = /<item\b([^>]*?)\/?>/gi;
  while ((m = itemRe.exec(s))) {
    const attrs = m[1] || '';
    if (/\bproperties\s*=\s*["'][^"']*rendition:layout-pre-paginated[^"']*["']/i.test(attrs)) {
      return { fixed: true, reason: 'A manifest item is marked pre-paginated (fixed layout).' };
    }
  }
  return { fixed: false, reason: '' };
}

function documentLabel(rawBytes, href) {
  const s = String(rawBytes == null ? '' : rawBytes);
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(s);
  if (title) {
    const t = norm(stripTags(title[1]));
    if (t) return t;
  }
  const heading = /<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/i.exec(s);
  if (heading) {
    const t = norm(stripTags(heading[2]));
    if (t) return t;
  }
  // No readable label: return empty rather than the internal ZIP path or file
  // name. Callers show their own honest fallback ("Chapter N").
  return '';
}

function bytesToText(bytes) {
  return utf8.decode(bytes);
}

/**
 * Read the package document and spine. Returns a live object with the open ZIP
 * so a caller can read chapters on demand without inflating the whole book.
 *
 * `labels: false` skips inflating every spine document (the expensive step)
 * and is used when opening a book: the index already stores the labels and the
 * requested chapter is inflated on its own.
 */
export async function readEpub(bytes, options = {}) {
  const wantLabels = options.labels !== false;
  const zip = openZip(bytes);
  if (zip.has('META-INF/encryption.xml')) {
    throw new EpubError('drm', 'This EPUB is encrypted (META-INF/encryption.xml). Gutter does not remove DRM, so the import was refused.');
  }
  const container = await zip.read('META-INF/container.xml').catch(() => null);
  if (!container) throw new EpubError('invalid', 'not a valid EPUB: META-INF/container.xml is missing');
  const rootMatch = /full-path\s*=\s*"([^"]+)"/i.exec(bytesToText(container));
  if (!rootMatch) throw new EpubError('invalid', 'not a valid EPUB: container.xml names no package document');
  const opfName = rootMatch[1];
  if (!zip.has(opfName)) throw new EpubError('invalid', `not a valid EPUB: the package document ${opfName} is missing`);
  const opf = bytesToText(await zip.read(opfName));
  const baseDir = opfName.includes('/') ? opfName.slice(0, opfName.lastIndexOf('/') + 1) : '';

  const meta = (tag) => {
    const m = new RegExp(`<dc:${tag}\\b[^>]*>([\\s\\S]*?)</dc:${tag}>`, 'i').exec(opf);
    return m ? norm(stripTags(m[1])) : '';
  };
  const title = meta('title');
  const author = meta('creator');
  const language = meta('language');
  if (!title) throw new EpubError('invalid', 'not a valid EPUB: the package document has no dc:title');

  const items = parseManifest(opf);

  // Cover: <meta name="cover" content="id">, then properties="cover-image",
  // then an image whose href mentions "cover" (EPUB 2 fallback).
  let coverId = null;
  const coverMeta = /<meta\b([^>]*)>/gi;
  let cm;
  while ((cm = coverMeta.exec(opf))) {
    const a = attrMap(cm[1]);
    if (a.name === 'cover' && a.content && items.has(a.content)) {
      coverId = a.content;
      break;
    }
  }
  if (!coverId) {
    for (const [id, it] of items) {
      if (/\bcover-image\b/.test(it.properties || '')) {
        coverId = id;
        break;
      }
    }
  }
  if (!coverId) {
    for (const [id, it] of items) {
      if (/cover/i.test(it.href || '') && /^image\//i.test(it['media-type'] || '')) {
        coverId = id;
        break;
      }
    }
  }
  let cover = null;
  if (coverId && items.has(coverId)) {
    const it = items.get(coverId);
    const path = resolvePath(baseDir, it.href);
    if (zip.has(path)) {
      const coverBytes = await zip.read(path);
      cover = {
        path,
        media_type: it['media-type'] || 'application/octet-stream',
        bytes: coverBytes,
        size: coverBytes.byteLength,
      };
    }
  }

  const spine = [];
  const spineIds = parseSpine(opf);
  for (let index = 0; index < spineIds.length; index++) {
    const id = spineIds[index];
    const it = items.get(id);
    if (!it) continue;
    const path = resolvePath(baseDir, it.href);
    if (!wantLabels) {
      spine.push({
        index,
        id,
        href: path,
        media_type: it['media-type'] || '',
        label: '',
        sha256: '',
        size: 0,
      });
      continue;
    }
    let docBytes = null;
    try {
      docBytes = zip.has(path) ? await zip.read(path) : null;
    } catch {
      docBytes = null;
    }
    if (!docBytes) {
      // A spine item whose file is absent still occupies a Contents entry;
      // its label falls back to the file name, as the OPF says the spine does.
      spine.push({ index, id, href: path, media_type: it['media-type'] || '', label: documentLabel('', path), opening: '', size: 0 });
      continue;
    }
    spine.push({
      index,
      id,
      href: path,
      media_type: it['media-type'] || '',
      label: documentLabel(bytesToText(docBytes), path),
      opening: chapterParagraphs(bytesToText(docBytes)).join(' ').slice(0, 160),
      sha256: await sha256Hex(docBytes),
      size: docBytes.byteLength,
    });
  }
  if (!spine.length) throw new EpubError('invalid', 'not a valid EPUB: the spine is empty');

  const layout = detectLayout(opf);
  return { zip, title, author, language, opfName, baseDir, items, cover, spine, bytes, layout };
}

/** Re-read just enough metadata to rebuild an index row from a book file. */
export async function readEpubSummary(bytes) {
  const book = await readEpub(bytes);
  return {
    title: book.title,
    author: book.author,
    language: book.language,
    opf: book.opfName,
    cover: book.cover
      ? {
          path: book.cover.path,
          media_type: book.cover.media_type,
          sha256: await sha256Hex(book.cover.bytes),
          size: book.cover.size,
          bytes: book.cover.bytes,
        }
      : null,
    spine: book.spine.map((s) => ({
      id: s.id,
      href: s.href,
      media_type: s.media_type,
      label: s.label,
      opening: s.opening || '',
      sha256: s.sha256 || '',
      size: s.size,
    })),
  };
}

export async function sha256Hex(data) {
  const buf = data instanceof Uint8Array ? data : new Uint8Array(data);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
