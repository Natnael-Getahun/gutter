// Owned bibliographic record extracted from each book's OPF package document.
//
// The EPUB itself is never modified.  `Library.openForRead()` (public, read
// only) gives us the stored ZIP; the OPF document is read from that ZIP and
// parsed here with a field-tolerant, namespace-agnostic parser.  Facts are
// cached in one owned atomic document (`metadata/records.json`) keyed by the
// book's content sha256, so details and search keep working offline after the
// first read.  Local edits are NOT stored here. They live in
// organisation/state.json as reversible overrides layered over these facts.
//
// Every field is parsed independently: a missing or malformed field simply
// yields an empty value and never throws into opening a book or showing
// details.

import { readText, writeTextAtomic } from '../../packages/store/opfs-store.js';
import { decodeEntities } from '../../packages/epub/epub.js';

export const META_DIR = 'metadata';
export const META_NAME = 'records.json';
export const META_FORMAT = 'gutter-metadata/1';
export const REFRESH_EVENT = 'gutter:metadata-changed';

const SHA_RE = /^[a-f0-9]{64}$/;

function nowIso() {
  return new Date().toISOString();
}

function safeString(value, max) {
  const s = String(value == null ? '' : value).replace(/\u0000/g, '').trim();
  return max && s.length > max ? s.slice(0, max) : s;
}

function foldKey(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/\s+/g, ' ').trim();
}

function parseAttrs(source) {
  const out = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(String(source || '')))) {
    const name = m[1].toLowerCase();
    const value = m[3] !== undefined ? m[3] : m[4];
    out[name] = decodeEntities(value);
  }
  return out;
}

function attr(attrs, local) {
  if (!attrs) return '';
  if (Object.prototype.hasOwnProperty.call(attrs, local)) return attrs[local];
  const suffix = `:${local}`;
  for (const key of Object.keys(attrs)) {
    if (key.endsWith(suffix)) return attrs[key];
  }
  return '';
}

function stripComments(xml) {
  return String(xml || '').replace(/<!--[\s\S]*?-->/g, ' ');
}

/** Strip HTML markup to safe plain text with paragraphs preserved. */
export function htmlToPlainText(raw) {
  let s = String(raw == null ? '' : raw).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  if (!s) return '';
  // Some packages entity-encode the description's markup (&lt;p&gt;...).
  const decoded = decodeEntities(s);
  if (/<[a-z!/]/i.test(decoded)) s = decoded;
  s = s
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<(iframe|object|embed|link|meta)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(iframe|object|embed|link|meta|img|image|source|video|audio|track|input|hr|br)\b[^>]*\/?>/gi, (m) =>
      /^<(br|hr)\b/i.test(m) ? '\n' : ' '
    )
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, ' ')
    .replace(
      /<\/(p|div|h[1-6]|li|tr|td|th|blockquote|section|article|pre|table|ul|ol|dl|dd|dt|figure|figcaption|header|footer|nav|aside|main|body)\s*>/gi,
      '\n'
    )
    .replace(/[ \t\r\f\v]+/g, ' ');
  // Remove tags, including malformed fragments left behind by nested markup.
  for (let i = 0; i < 3; i++) {
    const next = s.replace(/<[^>]*>/g, ' ');
    if (next === s) break;
    s = next;
  }
  s = decodeEntities(s);
  const paras = s
    .split(/\n+/)
    .map((p) => p.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);
  if (!paras.length) return '';
  let out = paras.join('\n\n');
  if (out.length > 20000) out = out.slice(0, 20000);
  return out;
}

function cleanInline(raw, max = 400) {
  let s = String(raw == null ? '' : raw);
  if (!s) return '';
  const decoded = decodeEntities(s);
  if (/<[a-z!/]/i.test(decoded)) s = decoded;
  s = s
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ');
  s = decodeEntities(s)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return max && s.length > max ? s.slice(0, max).trim() : s;
}

function elementMatches(xml, local, { allowSelfClosing = false } = {}) {
  const d = local.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const open = `<(?:[A-Za-z_][\\w.-]*:)?${d}\\b([^>]*)>`;
  const close = `<\\/(?:[A-Za-z_][\\w.-]*:)?${d}\\s*>`;
  const rePaired = new RegExp(open + `([\\s\\S]*?)` + close, 'gi');
  const out = [];
  let m;
  while ((m = rePaired.exec(xml))) {
    out.push({ attrs: parseAttrs(m[1]), inner: m[2], raw: m[0] });
  }
  if (allowSelfClosing) {
    const reSelf = new RegExp(`<(?:[A-Za-z_][\\w.-]*:)?${d}\\b([^>]*?)\\/?>`, 'gi');
    while ((m = reSelf.exec(xml))) {
      if (/\/\s*$/.test(m[0])) out.push({ attrs: parseAttrs(m[1]), inner: '', raw: m[0] });
    }
  }
  // Keep document order when both paired and self-closing forms exist.
  out.sort((a, b) => {
    const ia = xml.indexOf(a.raw);
    const ib = xml.indexOf(b.raw);
    return ia - ib;
  });
  return out;
}

function parseMetaElements(xml) {
  const out = [];
  const re = /<(?:[A-Za-z_][\w.-]*:)?meta\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?meta\s*>)/gi;
  let m;
  while ((m = re.exec(xml))) {
    out.push({ attrs: parseAttrs(m[1]), inner: m[2] == null ? '' : m[2] });
  }
  return out;
}

function parsePositiveNumber(raw) {
  const s = String(raw == null ? '' : raw).trim().replace(/,/g, '.');
  if (!s) return null;
  const m = /^(\d+(?:\.\d+)?)/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 1000) / 1000;
}

function looksLikeDate(raw) {
  return /^\d{4}(?:[-/.]\d{1,2}(?:[-/.]\d{1,2})?)?(?:[T\s].*)?$/.test(String(raw || '').trim());
}

/**
 * Format a publication date honestly: a year stays a year, a year-month keeps
 * only month+year, a full date is formatted; nothing is invented for a missing
 * day or month.
 */
export function formatPublicationDate(raw) {
  const s = String(raw == null ? '' : raw).replace(/\u0000/g, '').trim();
  if (!s) return '';
  if (!looksLikeDate(s)) return s.length <= 80 ? s : s.slice(0, 80);
  const m = /^(\d{4})(?:[-/.](\d{1,2})(?:[-/.](\d{1,2}))?)?/.exec(s);
  if (!m) return s.slice(0, 80);
  const year = m[1];
  if (!m[2]) return year;
  const month = Number(m[2]);
  if (!Number.isFinite(month) || month < 1 || month > 12) return year;
  const monthNames = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];
  if (!m[3]) return `${monthNames[month - 1]} ${year}`;
  const day = Number(m[3]);
  if (!Number.isFinite(day) || day < 1 || day > 31) return `${monthNames[month - 1]} ${year}`;
  // Validate the calendar day without inventing one.
  const d = new Date(Date.UTC(Number(year), month - 1, day));
  if (d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return `${monthNames[month - 1]} ${year}`;
  try {
    return new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(d);
  } catch {
    return `${day} ${monthNames[month - 1].slice(0, 3)} ${year}`;
  }
}

function classifyIdentifier(rawValue, attrs, refinesType) {
  const value = cleanInline(rawValue, 160);
  if (!value) return null;
  if (/[\\/]/.test(value) && /\.(x?html?|xml|opf|ncx|css|js|json|png|jpe?g|webp|svg)$/i.test(value)) return null;
  if (/^[a-f0-9]{64}$/i.test(value)) return null;
  const scheme = (attr(attrs, 'scheme') || '').toLowerCase();
  const id = (attr(attrs, 'id') || '').toLowerCase();
  const typeText = foldKey(refinesType);
  let kind = 'other';
  let cleaned = value.replace(/^urn:/i, '');
  if (/^(?:uuid|isbn)[:\s-]+/i.test(cleaned)) cleaned = cleaned.replace(/^(?:uuid|isbn)[:\s-]+/i, '');
  const isbnDigits = cleaned.replace(/[-\s]/g, '');
  if (/isbn/.test(scheme) || /isbn/.test(typeText) || /isbn/.test(id)) kind = 'isbn';
  else if (/^\d{9}[\dXx]$/.test(isbnDigits) || /^\d{13}$/.test(isbnDigits)) kind = 'isbn';
  else if (
    /uuid/.test(scheme) ||
    /uuid/.test(typeText) ||
    /uuid/.test(id) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleaned)
  ) {
    kind = 'uuid';
  }
  return {
    kind,
    label: kind === 'isbn' ? 'ISBN' : kind === 'uuid' ? 'UUID' : 'Identifier',
    value: kind === 'isbn' ? cleaned : kind === 'uuid' ? cleaned : value,
  };
}

/**
 * Parse an OPF package document into bibliographic facts.  Pure; never throws
 * for malformed input: returns `{facts, malformed}`.
 */
export function parseOpfMetadata(xml, opts = {}) {
  const source = stripComments(String(xml == null ? '' : xml));
  const facts = {
    title: '',
    author: '',
    authors: [],
    creators: [],
    language: '',
    series: null,
    publisher: '',
    dateRaw: '',
    dateDisplay: '',
    description: '',
    subjects: [],
    identifiers: [],
    opfVersion: '',
    extracted_from: 'file',
  };
  let malformed = false;
  try {
    if (typeof DOMParser !== 'undefined') {
      try {
        const dom = new DOMParser().parseFromString(source, 'application/xml');
        if (dom && typeof dom.getElementsByTagName === 'function' && dom.getElementsByTagName('parsererror').length) {
          malformed = true;
        }
      } catch {
        /* structural check is advisory; fields still parse below */
      }
    }
    const versionMatch = /<(?:\w+:)?package\b[^>]*\bversion\s*=\s*["']([^"']+)["']/i.exec(source);
    if (versionMatch) facts.opfVersion = cleanInline(versionMatch[1], 20);

    const metaBlockMatch = /<(?:\w+:)?metadata\b[^>]*>([\s\S]*?)<\/(?:\w+:)?metadata\s*>/i.exec(source);
    if (!metaBlockMatch) {
      malformed = true;
      return { facts, malformed };
    }
    const block = metaBlockMatch[1];

    const first = (local, max) => {
      const items = elementMatches(block, local);
      for (const item of items) {
        const text = cleanInline(item.inner, max || 400);
        if (text) return { text, attrs: item.attrs };
      }
      return null;
    };

    const title = first('title', 400);
    if (title) facts.title = title.text;

    const language = first('language', 60);
    if (language) facts.language = language.text;

    // --- creators with roles (OPF role attribute + EPUB 3 meta refines)
    const metas = parseMetaElements(block);
    const refines = new Map();
    for (const meta of metas) {
      const ref = attr(meta.attrs, 'refines');
      if (!ref) continue;
      const key = ref.replace(/^#/, '').trim().toLowerCase();
      if (!key) continue;
      const prop = (attr(meta.attrs, 'property') || '').toLowerCase();
      const value = cleanInline(meta.inner, 200);
      if (!prop || !value) continue;
      if (!refines.has(key)) refines.set(key, new Map());
      refines.get(key).set(prop, value);
    }
    const creatorEls = elementMatches(block, 'creator');
    const creators = [];
    const seenCreators = new Set();
    for (const el of creatorEls) {
      const name = cleanInline(el.inner, 240);
      if (!name) continue;
      const key = foldKey(name);
      if (seenCreators.has(key)) continue;
      seenCreators.add(key);
      const id = (attr(el.attrs, 'id') || '').trim().toLowerCase();
      let role = (attr(el.attrs, 'role') || '').trim().toLowerCase();
      if (!role && id && refines.has(id)) role = (refines.get(id).get('role') || '').trim().toLowerCase();
      creators.push({ name, role: role || '' });
      if (creators.length >= 24) break;
    }
    facts.creators = creators;
    const primary = creators.filter((c) => !c.role || c.role === 'aut');
    const chosen = primary.length ? primary : creators;
    facts.authors = chosen.map((c) => c.name);
    facts.author = cleanInline(chosen.map((c) => c.name).join(', '), 400);

    // --- publisher
    const publisher = first('publisher', 240);
    if (publisher) facts.publisher = publisher.text;

    // --- date (prefer publication event when present)
    const dateEls = elementMatches(block, 'date');
    let dateRaw = '';
    for (const el of dateEls) {
      const value = cleanInline(el.inner, 120);
      if (!value) continue;
      const event = (attr(el.attrs, 'event') || '').toLowerCase();
      if (!dateRaw || /publication|published|issued/.test(event)) {
        dateRaw = value;
        if (/publication|published|issued/.test(event)) break;
      }
    }
    if (dateRaw) {
      facts.dateRaw = dateRaw;
      facts.dateDisplay = formatPublicationDate(dateRaw);
    }

    // --- description
    const descEls = elementMatches(block, 'description');
    for (const el of descEls) {
      const text = htmlToPlainText(el.inner);
      if (text) {
        facts.description = text;
        break;
      }
    }

    // --- subjects
    const subjectEls = elementMatches(block, 'subject');
    const seenSubjects = new Set();
    const subjects = [];
    for (const el of subjectEls) {
      const text = cleanInline(el.inner, 160);
      if (!text) continue;
      const key = foldKey(text);
      if (seenSubjects.has(key)) continue;
      seenSubjects.add(key);
      subjects.push(text);
      if (subjects.length >= 60) break;
    }
    facts.subjects = subjects;

    // --- identifiers
    const identifierEls = elementMatches(block, 'identifier');
    const identifiers = [];
    const seenIdent = new Set();
    for (const el of identifierEls) {
      const id = (attr(el.attrs, 'id') || '').trim().toLowerCase();
      let refinesType = '';
      if (id && refines.has(id)) {
        refinesType = refines.get(id).get('identifier-type') || '';
      }
      const ident = classifyIdentifier(el.inner, el.attrs, refinesType);
      if (!ident) continue;
      if (/^[a-f0-9]{64}$/i.test(ident.value) && opts.sha && ident.value.toLowerCase() === String(opts.sha).toLowerCase()) continue;
      const key = `${ident.kind}:${foldKey(ident.value)}`;
      if (seenIdent.has(key)) continue;
      seenIdent.add(key);
      identifiers.push(ident);
      if (identifiers.length >= 12) break;
    }
    facts.identifiers = identifiers;

    // --- series: EPUB 3 belongs-to-collection / group-position /
    // collection-type, with EPUB 2 calibre:series fallback.
    const collections = new Map();
    for (const meta of metas) {
      const property = (attr(meta.attrs, 'property') || '').toLowerCase();
      if (property !== 'belongs-to-collection') continue;
      const name = cleanInline(meta.inner, 240);
      if (!name) continue;
      const id = (attr(meta.attrs, 'id') || name).trim().toLowerCase();
      const entry = collections.get(id) || { id, name, type: '', position: null };
      collections.set(id, entry);
    }
    for (const meta of metas) {
      const ref = attr(meta.attrs, 'refines');
      if (!ref) continue;
      const key = ref.replace(/^#/, '').trim().toLowerCase();
      const entry = collections.get(key);
      if (!entry) continue;
      const prop = (attr(meta.attrs, 'property') || '').toLowerCase();
      const value = cleanInline(meta.inner, 160);
      if (prop === 'collection-type') entry.type = value.toLowerCase();
      else if (prop === 'group-position') entry.position = parsePositiveNumber(value);
    }
    let series = null;
    if (collections.size) {
      const list = [...collections.values()];
      const preferred =
        list.find((c) => c.type === 'series') ||
        list.find((c) => c.position != null) ||
        list[0];
      if (preferred && preferred.name) {
        series = { name: preferred.name, index: preferred.position != null ? preferred.position : null, total: null };
      }
    }
    if (!series) {
      let calName = '';
      let calIndex = null;
      for (const meta of metas) {
        const name = (attr(meta.attrs, 'name') || '').toLowerCase();
        const content = cleanInline(attr(meta.attrs, 'content') || meta.inner, 240);
        if (name === 'calibre:series' && content) calName = content;
        if (name === 'calibre:series_index' && content) calIndex = parsePositiveNumber(content);
        if (name === 'calibre:series_total' && content) {
          const total = parsePositiveNumber(content);
          if (series && total) series.total = total;
        }
      }
      if (calName) series = { name: calName, index: calIndex, total: series ? series.total : null };
    }
    if (series && !series.name) series = null;
    facts.series = series;
    // A calibre series_total may refine the chosen collection.
    for (const meta of metas) {
      const name = (attr(meta.attrs, 'name') || '').toLowerCase();
      if (name === 'calibre:series_total' && facts.series) {
        const total = parsePositiveNumber(attr(meta.attrs, 'content') || meta.inner);
        if (total) facts.series.total = total;
      }
    }
  } catch {
    malformed = true;
  }
  return { facts, malformed };
}

// ------------------------------------------------------------ owned document

const META_SCHEMA_VERSION = 2;
const DOC_KEYS = new Set(['format', 'version', 'schema_version', 'updated_at', 'records']);
const RECORD_KEYS = new Set(['status', 'malformed', 'error', 'extracted_at', 'facts']);
const FACTS_KEYS = new Set([
  'title', 'author', 'authors', 'creators', 'language', 'series', 'publisher',
  'dateRaw', 'dateDisplay', 'description', 'subjects', 'identifiers', 'opfVersion', 'extracted_from',
]);

function cloneExtra(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function copyExtras(target, source, knownKeys) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return target;
  for (const key of Object.keys(source)) {
    if (knownKeys && knownKeys.has(key)) continue;
    if (Object.prototype.hasOwnProperty.call(target, key)) continue;
    target[key] = cloneExtra(source[key]);
  }
  return target;
}

function carryVersionFields(out, parsed, fallbackVersion = 1) {
  if (parsed && typeof parsed === 'object' && parsed.version !== undefined) out.version = cloneExtra(parsed.version);
  else if (out.version === undefined) out.version = fallbackVersion;
  out.schema_version = META_SCHEMA_VERSION;
  return out;
}

function defaultDoc() {
  return { format: META_FORMAT, version: 1, schema_version: META_SCHEMA_VERSION, updated_at: '', records: {} };
}

function cleanIdentifier(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const value = safeString(raw.value, 160);
  if (!value) return null;
  const kind = raw.kind === 'isbn' || raw.kind === 'uuid' ? raw.kind : 'other';
  const out = {
    kind,
    label: safeString(raw.label || (kind === 'isbn' ? 'ISBN' : kind === 'uuid' ? 'UUID' : 'Identifier'), 40),
    value,
  };
  return copyExtras(out, raw, new Set(['kind', 'label', 'value']));
}

export function cleanFacts(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const seriesRaw = src.series && typeof src.series === 'object' ? src.series : null;
  const seriesName = seriesRaw ? safeString(seriesRaw.name, 240) : '';
  const seriesIndex = seriesRaw && Number.isFinite(Number(seriesRaw.index)) && Number(seriesRaw.index) > 0
    ? Math.round(Number(seriesRaw.index) * 1000) / 1000
    : null;
  const seriesTotal = seriesRaw && Number.isFinite(Number(seriesRaw.total)) && Number(seriesRaw.total) > 0
    ? Math.round(Number(seriesRaw.total) * 1000) / 1000
    : null;
  const creators = [];
  const seenC = new Set();
  for (const c of Array.isArray(src.creators) ? src.creators : []) {
    if (!c || typeof c !== 'object') continue;
    const name = safeString(c.name, 240);
    if (!name) continue;
    const key = foldKey(name);
    if (seenC.has(key)) continue;
    seenC.add(key);
    const cleanCreator = { name, role: safeString(c.role, 20).toLowerCase() };
    copyExtras(cleanCreator, c, new Set(['name', 'role']));
    creators.push(cleanCreator);
    if (creators.length >= 24) break;
  }
  const authors = [];
  const seenA = new Set();
  for (const a of Array.isArray(src.authors) ? src.authors : []) {
    const name = safeString(a, 240);
    if (!name) continue;
    const key = foldKey(name);
    if (seenA.has(key)) continue;
    seenA.add(key);
    authors.push(name);
    if (authors.length >= 24) break;
  }
  const subjects = [];
  const seenS = new Set();
  for (const s of Array.isArray(src.subjects) ? src.subjects : []) {
    const text = safeString(s, 160);
    if (!text) continue;
    const key = foldKey(text);
    if (seenS.has(key)) continue;
    seenS.add(key);
    subjects.push(text);
    if (subjects.length >= 60) break;
  }
  const identifiers = [];
  const seenI = new Set();
  for (const i of Array.isArray(src.identifiers) ? src.identifiers : []) {
    const ident = cleanIdentifier(i);
    if (!ident) continue;
    const key = `${ident.kind}:${foldKey(ident.value)}`;
    if (seenI.has(key)) continue;
    seenI.add(key);
    identifiers.push(ident);
    if (identifiers.length >= 12) break;
  }
  const dateRaw = safeString(src.dateRaw, 120);
  let series = null;
  if (seriesName) {
    series = { name: seriesName, index: seriesIndex, total: seriesTotal };
    if (seriesRaw) copyExtras(series, seriesRaw, new Set(['name', 'index', 'total']));
  }
  const out = {
    title: safeString(src.title, 400),
    author: safeString(src.author, 400),
    authors,
    creators,
    language: safeString(src.language, 60),
    series,
    publisher: safeString(src.publisher, 240),
    dateRaw,
    dateDisplay: safeString(src.dateDisplay || formatPublicationDate(dateRaw), 120),
    description: safeString(src.description, 20000),
    subjects,
    identifiers,
    opfVersion: safeString(src.opfVersion, 20),
    extracted_from: 'file',
  };
  return copyExtras(out, src, FACTS_KEYS);
}

export function cleanRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const status = raw.status === 'error' ? 'error' : 'ok';
  const out = {
    status,
    malformed: Boolean(raw.malformed),
    error: status === 'error' ? safeString(raw.error, 240) : '',
    extracted_at: typeof raw.extracted_at === 'string' ? raw.extracted_at : '',
    facts: cleanFacts(raw.facts),
  };
  return copyExtras(out, raw, RECORD_KEYS);
}

function normaliseDoc(parsed) {
  const out = defaultDoc();
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
  if (parsed.format && parsed.format !== META_FORMAT) return out;
  if (parsed.records && typeof parsed.records === 'object' && !Array.isArray(parsed.records)) {
    for (const [sha, rec] of Object.entries(parsed.records)) {
      if (!SHA_RE.test(sha)) continue;
      const clean = cleanRecord(rec);
      if (clean) out.records[sha] = clean;
    }
  }
  if (typeof parsed.updated_at === 'string') out.updated_at = parsed.updated_at;
  carryVersionFields(out, parsed);
  copyExtras(out, parsed, DOC_KEYS);
  return out;
}

let doc = defaultDoc();
let loaded = false;
let loadPromise = null;
let corrupt = false;
let notice = '';
let saveTimer = null;
let saveChain = Promise.resolve();
let savePending = false;
let futureDoc = false;
const queue = [];
let queueRunning = false;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function emit(name, detail) {
  try {
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(name, { detail: detail || {} }));
  } catch {
    /* an old browser still renders in place */
  }
}

async function readDoc() {
  let raw = null;
  try {
    raw = await readText(META_DIR, META_NAME);
  } catch {
    raw = undefined;
  }
  if (raw === null) {
    corrupt = false;
    notice = '';
    return defaultDoc();
  }
  if (raw === undefined) {
    corrupt = true;
    notice = 'Saved book details could not be opened; existing titles and covers are unchanged and details will be read again when needed.';
    return defaultDoc();
  }
  if (!String(raw).trim()) return defaultDoc();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    corrupt = true;
    notice = 'Saved book details could not be read; existing titles and covers are unchanged and details will be read again when needed.';
    return defaultDoc();
  }
  if (!parsed || typeof parsed !== 'object' || (parsed.format && parsed.format !== META_FORMAT)) {
    corrupt = true;
    notice = 'Saved book details had an unknown shape; existing titles and covers are unchanged.';
    return defaultDoc();
  }
  if (Number.isFinite(Number(parsed.schema_version)) && Number(parsed.schema_version) > 2) {
    futureDoc = true;
    corrupt = false;
    notice = '';
    return defaultDoc();
  }
  corrupt = false;
  notice = '';
  return normaliseDoc(parsed);
}

export async function loadMetadata() {
  if (loaded) return doc;
  if (!loadPromise) {
    loadPromise = (async () => {
      doc = await readDoc();
      loaded = true;
      return doc;
    })();
  }
  return loadPromise;
}

export function metadataReady() {
  return loaded;
}

export function metadataCorrupt() {
  return corrupt;
}

export function metadataNotice() {
  return notice;
}

export function metadataDocument() {
  return clone(doc);
}

function scheduleSave() {
  if (futureDoc) return;
  savePending = true;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushMetadata();
  }, 450);
}

export async function flushMetadata() {
  if (futureDoc) return;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!savePending) return;
  savePending = false;
  doc.updated_at = nowIso();
  const payload = JSON.stringify(doc);
  saveChain = saveChain
    .catch(() => {})
    .then(() => writeTextAtomic(META_DIR, META_NAME, payload));
  try {
    await saveChain;
  } catch {
    /* the read-only facts cache can be re-read later; details still work */
  }
}

export async function applyMetadataDocument(next) {
  await loadMetadata();
  if (futureDoc) return { ok: false, message: 'Saved book details are from a newer version of Gutter and were left untouched.' };
  const clean = normaliseDoc(next);
  clean.updated_at = nowIso();
  const previous = doc;
  doc = clean;
  try {
    saveChain = saveChain.catch(() => {}).then(() => writeTextAtomic(META_DIR, META_NAME, JSON.stringify(doc)));
    await saveChain;
    savePending = false;
    corrupt = false;
    notice = '';
    emit(REFRESH_EVENT, { sha: '', source: 'import' });
    return { ok: true };
  } catch {
    doc = previous;
    return { ok: false, message: 'Book details could not be saved on this device, so they were left as they were.' };
  }
}

export async function removeRecord(sha) {
  await loadMetadata();
  if (!SHA_RE.test(String(sha || ''))) return { ok: true };
  if (!doc.records[sha]) return { ok: true };
  delete doc.records[sha];
  scheduleSave();
  emit(REFRESH_EVENT, { sha, removed: true });
  return { ok: true };
}

export async function reconcileMetadata(books) {
  await loadMetadata();
  const valid = new Set(
    (Array.isArray(books) ? books : []).map((b) => b && b.sha256).filter((sha) => SHA_RE.test(String(sha || '')))
  );
  let removed = 0;
  for (const sha of Object.keys(doc.records)) {
    if (!valid.has(sha)) {
      delete doc.records[sha];
      removed += 1;
    }
  }
  if (removed) {
    scheduleSave();
    await flushMetadata();
  }
  return removed;
}

// ----------------------------------------------------------------- lookups

export function factsFor(sha) {
  const rec = sha ? doc.records[sha] : null;
  return rec && rec.status === 'ok' ? rec.facts : null;
}

export function recordFor(sha) {
  return sha && doc.records[sha] ? clone(doc.records[sha]) : null;
}

export function statusFor(sha) {
  const rec = sha ? doc.records[sha] : null;
  if (!rec) return 'pending';
  if (rec.status === 'error') return 'error';
  return 'ok';
}

export function isMalformed(sha) {
  const rec = sha ? doc.records[sha] : null;
  return Boolean(rec && rec.status === 'ok' && rec.malformed);
}

export function exportMetadata() {
  return clone(doc);
}

/** Normalise an arbitrary metadata document (preview/import/undo). */
export function normaliseMetadataDocument(raw) {
  return normaliseDoc(raw);
}

// --------------------------------------------------------------- extraction

async function runExtraction(sha, force = false) {
  if (futureDoc) return false;
  if (!SHA_RE.test(String(sha || ''))) return false;
  if (!force) {
    const existing = doc.records[sha];
    if (existing && existing.status === 'ok') return false;
  }
  const lib = typeof globalThis !== 'undefined' ? globalThis.__gutterLibrary : null;
  if (!lib || typeof lib.openForRead !== 'function') {
    // Library is not ready yet; leave pending and let boot retry.
    return false;
  }
  let result;
  try {
    result = await lib.openForRead(sha);
  } catch {
    result = { error: 'parse' };
  }
  if (!result || result.error) {
    doc.records[sha] = {
      status: 'error',
      malformed: false,
      error: result && result.error ? result.error : 'parse',
      extracted_at: nowIso(),
      facts: cleanFacts({}),
    };
    scheduleSave();
    emit(REFRESH_EVENT, { sha, status: 'error' });
    return true;
  }
  let opfXml = '';
  let failed = false;
  try {
    const zip = result.epub && result.epub.zip;
    const opfName = result.epub && result.epub.opfName;
    if (!zip || !opfName) failed = true;
    else {
      const bytes = await zip.read(opfName);
      opfXml = new TextDecoder('utf-8').decode(bytes);
    }
  } catch {
    failed = true;
  }
  if (failed) {
    doc.records[sha] = {
      status: 'error',
      malformed: false,
      error: 'unreadable',
      extracted_at: nowIso(),
      facts: cleanFacts({}),
    };
    scheduleSave();
    emit(REFRESH_EVENT, { sha, status: 'error' });
    return true;
  }
  const { facts, malformed } = parseOpfMetadata(opfXml, { sha });
  doc.records[sha] = {
    status: 'ok',
    malformed,
    error: '',
    extracted_at: nowIso(),
    facts: cleanFacts(facts),
  };
  scheduleSave();
  emit(REFRESH_EVENT, { sha, status: 'ok' });
  return true;
}

async function pumpQueue() {
  if (queueRunning) return;
  queueRunning = true;
  try {
    while (queue.length) {
      const job = queue.shift();
      try {
        await runExtraction(job.sha, job.force);
      } catch {
        /* one unreadable book never blocks the queue */
      }
      // Yield between books so the shelf stays responsive.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await flushMetadata();
  } finally {
    queueRunning = false;
  }
}

/** Queue background extraction (concurrency 1) for rows missing details. */
export function queueExtraction(rows, opts = {}) {
  if (futureDoc) return;
  const force = Boolean(opts.force);
  const only = opts.only && SHA_RE.test(String(opts.only)) ? opts.only : '';
  const seen = new Set(queue.map((j) => j.sha));
  let queued = 0;
  for (const book of Array.isArray(rows) ? rows : []) {
    const sha = book && book.sha256;
    if (!SHA_RE.test(String(sha || ''))) continue;
    if (only && sha !== only) continue;
    if (!force) {
      const rec = doc.records[sha];
      if (rec && (rec.status === 'ok' || rec.status === 'error')) continue;
    }
    if (seen.has(sha)) continue;
    seen.add(sha);
    queue.push({ sha, force: force || Boolean(only) });
    queued += 1;
    if (queue.length >= 2000) break;
  }
  if (queued) void pumpQueue();
  return queued;
}

export function retryExtraction(sha) {
  if (!SHA_RE.test(String(sha || ''))) return 0;
  return queueExtraction([{ sha256: sha }], { force: true, only: sha });
}

export async function reextractBook(sha) {
  await loadMetadata();
  if (!SHA_RE.test(String(sha || ''))) return { ok: false };
  const changed = await runExtraction(sha, true);
  return { ok: changed };
}

export async function extractNow(sha) {
  await loadMetadata();
  if (!SHA_RE.test(String(sha || ''))) return null;
  if (!doc.records[sha]) await runExtraction(sha, false);
  return recordFor(sha);
}

/** Test/automation seam: parse one OPF without touching storage. */
export function parseOpfForTest(xml, opts) {
  return parseOpfMetadata(xml, opts);
}

export default {
  loadMetadata,
  factsFor,
  statusFor,
  queueExtraction,
  exportMetadata,
  import: applyMetadataDocument,
};
