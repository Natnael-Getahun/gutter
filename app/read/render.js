// Faithful, sanitised rendering of the book's own XHTML and publisher CSS.
//
// The book's chapter is parsed into a detached document, cleaned of active
// content and foreign URLs, its stylesheets and resources resolved against the
// EPUB ZIP to local blob URLs, and its CSS scoped to the book content wrapper
// so no publisher rule can reach Gutter's chrome.  Dependency-free; written
// for this artifact (patterns follow EPUB 3.3 and W3C Reading Systems
// requirements, not copied from any reader).

import { resolveEpubPath, splitEpubHref } from '../../packages/epub/nav.js';

const OPS_NS = 'http://www.idpf.org/2007/ops';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const SVG_NS = 'http://www.w3.org/2000/svg';
const MATH_NS = 'http://www.w3.org/1998/Math/MathML';

const MIME = {
  png: 'image/png',
  apng: 'image/apng',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  ttf: 'font/ttf',
  otf: 'font/otf',
  woff: 'font/woff',
  woff2: 'font/woff2',
  eot: 'application/vnd.ms-fontobject',
  css: 'text/css',
  xhtml: 'application/xhtml+xml',
  html: 'text/html',
  xml: 'application/xml',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  webm: 'video/webm',
};

const SKIP_TAGS = new Set([
  'script',
  'style',
  'link',
  'meta',
  'base',
  'title',
  'head',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'param',
  'video',
  'audio',
  'source',
  'track',
  'canvas',
  'input',
  'button',
  'select',
  'option',
  'optgroup',
  'textarea',
  'noscript',
  'template',
  'portal',
]);

const BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'caption',
  'dd',
  'details',
  'dialog',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
]);

function dirname(path) {
  const s = String(path || '');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(0, i + 1) : '';
}

function mimeFor(path) {
  const s = String(path || '');
  const m = /\.([a-z0-9]+)$/i.exec(s);
  return (m && MIME[m[1].toLowerCase()]) || 'application/octet-stream';
}

function cleanText(value) {
  return String(value == null ? '' : value)
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function makeResourceContext(zip) {
  return {
    zip,
    urlByPath: new Map(),
    urls: [],
    styleCache: new Map(),
    importStack: new Set(),
    pubColors: new Map(),
  };
}

export function releaseResourceContext(ctx) {
  if (!ctx) return;
  for (const url of ctx.urls || []) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* an already-revoked URL is harmless */
    }
  }
  ctx.urls = [];
  ctx.urlByPath.clear();
  ctx.styleCache.clear();
  if (ctx.pubColors) ctx.pubColors.clear();
}

async function blobUrlFor(ctx, path) {
  if (!ctx || !ctx.zip || !path) return '';
  if (ctx.urlByPath.has(path)) return ctx.urlByPath.get(path);
  const promise = (async () => {
    let bytes = null;
    try {
      if (!ctx.zip.has(path) && !ctx.zip.find(path)) return '';
      bytes = await ctx.zip.read(path);
    } catch {
      return '';
    }
    if (!bytes || !bytes.byteLength) return '';
    const blob = new Blob([bytes], { type: mimeFor(path) });
    const url = URL.createObjectURL(blob);
    ctx.urls.push(url);
    return url;
  })();
  ctx.urlByPath.set(path, promise);
  const result = await promise;
  if (!result) ctx.urlByPath.delete(path);
  return result;
}

function safeDataUrl(raw) {
  const s = String(raw || '').trim();
  if (!/^data:/i.test(s)) return '';
  if (/^data:\s*text\/html/i.test(s) || /^data:\s*image\/svg\+xml/i.test(s) && /<script/i.test(s)) return '';
  return s;
}

function isForeignScheme(s) {
  const value = String(s || '').trim();
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value);
}

async function resolveCssUrl(raw, baseDir, ctx) {
  const value = String(raw == null ? '' : raw).trim();
  if (!value) return '';
  if (value.startsWith('#')) return value;
  const data = safeDataUrl(value);
  if (data) return data;
  if (isForeignScheme(value)) return '';
  const pathPart = value.split('#')[0].split('?')[0];
  if (!pathPart) return '';
  const path = resolveEpubPath(baseDir, pathPart);
  if (!path) return '';
  return blobUrlFor(ctx, path);
}

async function rewriteCssUrls(value, baseDir, ctx) {
  const s = String(value == null ? '' : value);
  let out = '';
  let i = 0;
  while (i < s.length) {
    const at = s.toLowerCase().indexOf('url(', i);
    if (at < 0) {
      out += s.slice(i);
      break;
    }
    out += s.slice(i, at);
    let j = at + 4;
    while (j < s.length && /\s/.test(s[j])) j++;
    let quote = '';
    if (s[j] === '"' || s[j] === "'") {
      quote = s[j];
      j++;
    }
    let end = j;
    if (quote) {
      while (end < s.length && s[end] !== quote) end++;
      const raw = s.slice(j, end);
      while (end < s.length && s[end] !== ')') end++;
      end = Math.min(s.length, end + 1);
      const resolved = await resolveCssUrl(raw, baseDir, ctx);
      out += resolved ? `url("${resolved.replace(/"/g, '\\"')}")` : 'url("data:,")';
      i = end;
    } else {
      while (end < s.length && s[end] !== ')') end++;
      const raw = s.slice(j, end).trim();
      end = Math.min(s.length, end + 1);
      const resolved = await resolveCssUrl(raw, baseDir, ctx);
      out += resolved ? `url("${resolved.replace(/"/g, '\\"')}")` : 'url("data:,")';
      i = end;
    }
  }
  return out;
}

function splitDeclarations(body) {
  const out = [];
  const s = String(body || '');
  let start = 0;
  let quote = '';
  let paren = 0;
  let bracket = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === ';' && paren === 0 && bracket === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  if (start < s.length) out.push(s.slice(start));
  return out;
}

const DROP_PROPS = new Set([
  'behavior',
  '-moz-binding',
  'binding',
  '-webkit-user-modify',
  '-moz-user-modify',
]);

let colorCanvasCtx = null;

function parseHexColor(hex) {
  const h = String(hex || '').replace('#', '');
  if (h.length === 3 || h.length === 4) {
    const r = parseInt(h[0] + h[0], 16);
    const g = parseInt(h[1] + h[1], 16);
    const b = parseInt(h[2] + h[2], 16);
    const a = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
    return { r, g, b, a };
  }
  if (h.length === 6 || h.length === 8) {
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    return { r, g, b, a };
  }
  return null;
}

function parseFunctionalColor(value) {
  const m = /^rgba?\(\s*([^)]+)\s*\)$/i.exec(value);
  if (m) {
    const parts = m[1].split(/\s*[,/\s]\s*/).filter(Boolean);
    if (parts.length >= 3) {
      const channel = (raw) => {
        const p = String(raw || '').trim();
        if (p.endsWith('%')) return Math.max(0, Math.min(255, Math.round((parseFloat(p) / 100) * 255)));
        return Math.max(0, Math.min(255, Math.round(parseFloat(p))));
      };
      const r = channel(parts[0]);
      const g = channel(parts[1]);
      const b = channel(parts[2]);
      if (![r, g, b].every(Number.isFinite)) return null;
      let a = 1;
      if (parts[3] != null) {
        const p = String(parts[3]).trim();
        a = p.endsWith('%') ? parseFloat(p) / 100 : parseFloat(p);
        if (!Number.isFinite(a)) a = 1;
        a = Math.max(0, Math.min(1, a));
      }
      return { r, g, b, a };
    }
  }
  return null;
}

function parseCssColor(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  if (/^(?:inherit|initial|unset|revert|revert-layer|transparent|currentcolor|none|auto|normal)$/i.test(s)) return null;
  if (/var\(|url\(|gradient\(|image\(|element\(|env\(|attr\(|color-mix\(/i.test(s)) return null;
  if (/^#[0-9a-f]{3,8}$/i.test(s)) return parseHexColor(s);
  const fn = parseFunctionalColor(s);
  if (fn) return fn.a > 0.001 ? fn : null;
  if (/^hsla?\(/i.test(s)) {
    try {
      if (typeof document !== 'undefined') {
        if (!colorCanvasCtx) {
          const c = document.createElement('canvas');
          c.width = 1;
          c.height = 1;
          colorCanvasCtx = c.getContext && c.getContext('2d');
        }
        if (colorCanvasCtx) {
          colorCanvasCtx.fillStyle = '#010203';
          colorCanvasCtx.fillStyle = s;
          const out = String(colorCanvasCtx.fillStyle || '');
          if (out && out !== '#010203') {
            if (/^#[0-9a-f]{6}$/i.test(out)) return parseHexColor(out);
            const parsed = parseFunctionalColor(out);
            if (parsed) return parsed.a > 0.001 ? parsed : null;
          }
        }
      }
    } catch {
      return null;
    }
    return null;
  }
  // Named colours (and any other CSS colour syntax) via the canvas normaliser.
  if (/^[a-zA-Z]+$/.test(s)) {
    try {
      if (typeof document !== 'undefined') {
        if (!colorCanvasCtx) {
          const c = document.createElement('canvas');
          c.width = 1;
          c.height = 1;
          colorCanvasCtx = c.getContext && c.getContext('2d');
        }
        if (colorCanvasCtx) {
          colorCanvasCtx.fillStyle = '#010203';
          colorCanvasCtx.fillStyle = s;
          const out = String(colorCanvasCtx.fillStyle || '');
          if (out && out !== '#010203' && out.toLowerCase() !== '#000000' + '') {
            if (/^#[0-9a-f]{6}$/i.test(out)) return parseHexColor(out);
            const parsed = parseFunctionalColor(out);
            if (parsed) return parsed.a > 0.001 ? parsed : null;
          } else if (out.toLowerCase() === '#000000') {
            // A named colour that resolved to black (e.g. "black") is valid;
            // the sentinel was #010203 so #000000 is a real result.
            return { r: 0, g: 0, b: 0, a: 1 };
          }
        }
      }
    } catch {
      return null;
    }
  }
  return null;
}

function srgbLinear(v) {
  const c = Math.max(0, Math.min(255, Number(v) || 0)) / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function relativeLuminance(rgb) {
  return 0.2126 * srgbLinear(rgb[0]) + 0.7152 * srgbLinear(rgb[1]) + 0.0722 * srgbLinear(rgb[2]);
}

function contrastRatio(a, b) {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

function rgbToHsl(rgb) {
  const r = Math.max(0, Math.min(255, rgb[0])) / 255;
  const g = Math.max(0, Math.min(255, rgb[1])) / 255;
  const b = Math.max(0, Math.min(255, rgb[2])) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  const d = max - min;
  if (d > 1e-6) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
  }
  return [h, s, l];
}

function hslToRgb(h, s, l) {
  const hue = ((h % 1) + 1) % 1;
  const sat = Math.max(0, Math.min(1, s));
  const lig = Math.max(0, Math.min(1, l));
  if (sat <= 1e-6) {
    const v = Math.round(lig * 255);
    return [v, v, v];
  }
  const q = lig < 0.5 ? lig * (1 + sat) : lig + sat - lig * sat;
  const p = 2 * lig - q;
  const channel = (t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return [
    Math.round(channel(hue + 1 / 3) * 255),
    Math.round(channel(hue) * 255),
    Math.round(channel(hue - 1 / 3) * 255),
  ];
}

function formatRgb(rgb, alpha) {
  const r = Math.max(0, Math.min(255, Math.round(Number(rgb[0]) || 0)));
  const g = Math.max(0, Math.min(255, Math.round(Number(rgb[1]) || 0)));
  const b = Math.max(0, Math.min(255, Math.round(Number(rgb[2]) || 0)));
  const a = alpha == null ? 1 : Math.max(0, Math.min(1, Number(alpha)));
  if (a < 0.999) return `rgba(${r}, ${g}, ${b}, ${Number(a.toFixed(3))})`;
  return `rgb(${r}, ${g}, ${b})`;
}

const DARK_THEME_PAPERS = { dark: [23, 22, 26], dim: [39, 33, 26] };

function mapForegroundForTheme(rgb, theme) {
  const paper = DARK_THEME_PAPERS[theme] || DARK_THEME_PAPERS.dark;
  const base = [rgb[0], rgb[1], rgb[2]];
  if (contrastRatio(base, paper) >= 7 && relativeLuminance(base) >= 0.24) return base;
  const [h, s, l] = rgbToHsl(base);
  let sat;
  if (s < 0.12) sat = 0;
  else sat = Math.min(0.56, Math.max(0.18, s));
  let targetL = l > 0.45 ? 0.78 : Math.max(0.68, Math.min(0.86, l + 0.5));
  if (s < 0.12) targetL = Math.max(targetL, 0.75);
  let out = hslToRgb(h, sat, targetL);
  let guard = 0;
  while (contrastRatio(out, paper) < 5.5 && targetL < 0.94 && guard++ < 24) {
    targetL = Math.min(0.94, targetL + 0.025);
    out = hslToRgb(h, sat, targetL);
  }
  return out;
}

function mapBackgroundForTheme(rgb, theme) {
  const base = [rgb[0], rgb[1], rgb[2]];
  const [h, s, l] = rgbToHsl(base);
  // A dark publisher background is already a dark surface; leave its intent.
  if (l <= 0.22) return base;
  const dim = theme === 'dim';
  let targetL = l > 0.55 ? (dim ? 0.23 : 0.20) : dim ? 0.27 : 0.24;
  const sat = Math.min(s, 0.3);
  const ink = dim ? [236, 223, 201] : [231, 224, 211];
  let out = hslToRgb(h, sat, targetL);
  let guard = 0;
  while (contrastRatio(out, ink) < 5.5 && targetL > 0.07 && guard++ < 24) {
    targetL -= 0.02;
    out = hslToRgb(h, sat, targetL);
  }
  return out;
}

function wrapPubColor(value, ctx, role) {
  if (!ctx) return value;
  const m = /(\s*!\s*important\s*)$/i.exec(String(value || ''));
  const core = m ? String(value).slice(0, m.index).trim() : String(value || '').trim();
  const suffix = m ? m[0] : '';
  const parsed = parseCssColor(core);
  if (!parsed) return value;
  if (!ctx.pubColors) ctx.pubColors = new Map();
  const key = `${role}:${parsed.r},${parsed.g},${parsed.b},${parsed.a.toFixed(3)}`;
  let entry = ctx.pubColors.get(key);
  if (!entry) {
    entry = {
      name: `--g-pub-${role}-${ctx.pubColors.size + 1}`,
      original: core,
      rgb: [parsed.r, parsed.g, parsed.b],
      alpha: parsed.a,
      role,
    };
    ctx.pubColors.set(key, entry);
  }
  return `var(${entry.name}, ${core})${suffix}`;
}

function emitPubColorDefs(ctx) {
  if (!ctx || !ctx.pubColors || !ctx.pubColors.size) return '';
  const light = [];
  const dark = [];
  const dim = [];
  for (const entry of ctx.pubColors.values()) {
    light.push(`${entry.name}:${entry.original};`);
    const map = entry.role === 'fg' ? mapForegroundForTheme : mapBackgroundForTheme;
    dark.push(`${entry.name}:${formatRgb(map(entry.rgb, 'dark'), entry.alpha)};`);
    dim.push(`${entry.name}:${formatRgb(map(entry.rgb, 'dim'), entry.alpha)};`);
  }
  return (
    `:root{${light.join('')}}\n` +
    `:root[data-theme="dark"]{${dark.join('')}}\n` +
    `:root[data-theme="dim"]{${dim.join('')}}`
  );
}

async function transformDeclarations(body, baseDir, ctx) {
  const out = [];
  for (const rawDecl of splitDeclarations(body)) {
    const decl = rawDecl.trim();
    if (!decl) continue;
    let colon = -1;
    let quote = '';
    let paren = 0;
    for (let i = 0; i < decl.length; i++) {
      const ch = decl[i];
      if (quote) {
        if (ch === '\\') i++;
        else if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(') paren++;
      else if (ch === ')') paren = Math.max(0, paren - 1);
      else if (ch === ':' && paren === 0) {
        colon = i;
        break;
      }
    }
    if (colon < 0) continue;
    const name = decl.slice(0, colon).trim();
    if (!name || /[^a-zA-Z0-9_-]/.test(name)) continue;
    const lower = name.toLowerCase();
    if (DROP_PROPS.has(lower)) continue;
    let value = decl.slice(colon + 1).trim();
    if (!value) continue;
    if (lower === 'position' && /(?:fixed|sticky)/i.test(value)) continue;
    if (lower === '-webkit-position' && /(?:fixed|sticky)/i.test(value)) continue;
    if (/expression\s*\(/i.test(value)) continue;
    if (lower === 'content' && /url\s*\(/i.test(value)) value = await rewriteCssUrls(value, baseDir, ctx);
    else if (/url\s*\(/i.test(value)) value = await rewriteCssUrls(value, baseDir, ctx);
    if (!value) continue;
    if (lower === 'color') value = wrapPubColor(value, ctx, 'fg');
    else if (lower === 'background-color') value = wrapPubColor(value, ctx, 'bg');
    else if (lower === 'background') {
      const m = /(\s*!\s*important\s*)$/i.exec(value);
      const core = m ? value.slice(0, m.index).trim() : value.trim();
      if (parseCssColor(core)) value = wrapPubColor(value, ctx, 'bg');
    }
    out.push(`${name}:${value}`);
  }
  return out.join(';');
}

function stripCssComments(css) {
  return String(css || '').replace(/\/\*[\s\S]*?\*\//g, '');
}

function findBlockEnd(css, openAt) {
  let depth = 0;
  let quote = '';
  for (let i = openAt; i < css.length; i++) {
    const ch = css[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitSelectorList(prelude) {
  const out = [];
  const s = String(prelude || '');
  let start = 0;
  let quote = '';
  let paren = 0;
  let bracket = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === ',' && paren === 0 && bracket === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  if (start < s.length) out.push(s.slice(start));
  return out;
}

function replaceTypeTokens(selector) {
  const sel = String(selector || '');
  let out = '';
  let i = 0;
  let quote = '';
  let bracket = 0;
  while (i < sel.length) {
    const ch = sel[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < sel.length) {
        out += sel[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = '';
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '[') {
      bracket++;
      out += ch;
      i++;
      continue;
    }
    if (ch === ']') {
      bracket = Math.max(0, bracket - 1);
      out += ch;
      i++;
      continue;
    }
    if (bracket > 0) {
      out += ch;
      i++;
      continue;
    }
    if (ch === ':' && sel.slice(i, i + 5).toLowerCase() === ':root') {
      out += '.g-book-body';
      i += 5;
      continue;
    }
    if (/[A-Za-z_-]/.test(ch)) {
      let j = i + 1;
      while (j < sel.length && /[A-Za-z0-9_-]/.test(sel[j])) j++;
      const token = sel.slice(i, j);
      const prev = out.length ? out[out.length - 1] : '';
      if ((token.toLowerCase() === 'html' || token.toLowerCase() === 'body') && !/[.#:]/.test(prev)) {
        out += '.g-book-body';
      } else {
        out += token;
      }
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function scopeSelector(selector) {
  let sel = String(selector || '').trim();
  if (!sel) return '';
  // Collapse the document/documentElement pairs onto our single wrapper.
  sel = sel
    .replace(/:root\s*>\s*body\b/gi, 'body')
    .replace(/:root\s+body\b/gi, 'body')
    .replace(/\bhtml\s*>\s*body\b/gi, 'body')
    .replace(/\bhtml\s+body\b/gi, 'body');
  sel = replaceTypeTokens(sel);
  sel = sel.replace(/\.g-book-body\s*>\s*\.g-book-body\b/g, '.g-book-body');
  sel = sel.replace(/\.g-book-body\s+\.g-book-body\b/g, '.g-book-body');
  if (/^:host(?:\([^)]*\))?/i.test(sel)) sel = sel.replace(/^:host(?:\([^)]*\))?/i, '.g-book-body');
  const startsWrapper = /^\.g-book-body(?:\b|[.:#\[>~+])/.test(sel);
  if (!startsWrapper) sel = `.g-book-body ${sel}`;
  return sel;
}

async function transformKeyframes(body, baseDir, ctx) {
  const s = String(body || '');
  let out = '';
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    const brace = s.indexOf('{', i);
    if (brace < 0) break;
    const close = findBlockEnd(s, brace);
    if (close < 0) break;
    const frame = s.slice(i, brace).trim();
    const decls = await transformDeclarations(s.slice(brace + 1, close), baseDir, ctx);
    if (frame && decls) out += `${frame}{${decls}}`;
    i = close + 1;
  }
  return out;
}

async function transformCss(cssText, baseDir, ctx, depth = 0) {
  if (depth > 12) return '';
  const css = stripCssComments(cssText);
  let out = '';
  let i = 0;
  const len = css.length;
  while (i < len) {
    while (i < len && /\s/.test(css[i])) i++;
    if (i >= len) break;
    const start = i;
    if (css[i] === '@') {
      // Statement at-rule (@import, @charset, ...) or block at-rule.
      let quote = '';
      let paren = 0;
      let j = i;
      let terminator = -1;
      for (; j < len; j++) {
        const ch = css[j];
        if (quote) {
          if (ch === '\\') j++;
          else if (ch === quote) quote = '';
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          continue;
        }
        if (ch === '(') paren++;
        else if (ch === ')') paren = Math.max(0, paren - 1);
        else if (paren === 0 && (ch === ';' || ch === '{')) {
          terminator = j;
          break;
        }
      }
      if (terminator < 0) break;
      const prelude = css.slice(start, terminator).trim();
      if (css[terminator] === ';') {
        const m = /^@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)|"([^"]*)"|'([^']*)')\s*([^;]*)$/i.exec(prelude);
        if (m) {
          const rawHref = m[1] != null ? m[1] : m[2] != null ? m[2] : m[3] != null ? m[3] : m[4] != null ? m[4] : m[5] || '';
          const media = String(m[6] || '').trim();
          const value = String(rawHref || '').trim();
          if (value && !isForeignScheme(value) && !value.startsWith('data:')) {
            const pathPart = value.split('#')[0].split('?')[0];
            const path = resolveEpubPath(baseDir, pathPart);
            if (path && ctx.zip && (ctx.zip.has(path) || ctx.zip.find(path)) && !ctx.importStack.has(path)) {
              ctx.importStack.add(path);
              try {
                const bytes = await ctx.zip.read(path);
                const imported = await transformCss(new TextDecoder('utf-8').decode(bytes), dirname(path), ctx, depth + 1);
                if (imported) out += media && !/^all$/i.test(media) ? `@media ${media}{${imported}}` : imported;
              } catch {
                /* an unreadable imported stylesheet is skipped locally */
              } finally {
                ctx.importStack.delete(path);
              }
            }
          }
        }
        i = terminator + 1;
        continue;
      }
      const close = findBlockEnd(css, terminator);
      if (close < 0) break;
      const body = css.slice(terminator + 1, close);
      const lower = prelude.toLowerCase();
      if (lower.startsWith('@font-face')) {
        const decls = await transformDeclarations(body, baseDir, ctx);
        const family = /font-family\s*:\s*(["']?)([^;]+)\1/i.exec(decls || '');
        const name = family ? family[2].trim().replace(/["']/g, '').toLowerCase() : '';
        if (decls && name !== 'literata') out += `@font-face{${decls}}`;
      } else if (
        lower.startsWith('@media') ||
        lower.startsWith('@supports') ||
        lower.startsWith('@layer') ||
        lower.startsWith('@container')
      ) {
        const inner = await transformCss(body, baseDir, ctx, depth + 1);
        if (inner) out += `${prelude}{${inner}}`;
      } else if (lower.startsWith('@keyframes') || lower.startsWith('@-webkit-keyframes')) {
        const inner = await transformKeyframes(body, baseDir, ctx);
        if (inner) out += `${prelude}{${inner}}`;
      }
      // @page, @property, @charset, @namespace, unknown blocks are dropped:
      // they cannot affect the screen page safely or meaningfully here.
      i = close + 1;
      continue;
    }

    // Regular style rule.
    let quote = '';
    let paren = 0;
    let bracket = 0;
    let brace = -1;
    for (let j = i; j < len; j++) {
      const ch = css[j];
      if (quote) {
        if (ch === '\\') j++;
        else if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(') paren++;
      else if (ch === ')') paren = Math.max(0, paren - 1);
      else if (ch === '[') bracket++;
      else if (ch === ']') bracket = Math.max(0, bracket - 1);
      else if (ch === '{' && paren === 0 && bracket === 0) {
        brace = j;
        break;
      } else if (ch === '}' && paren === 0 && bracket === 0) {
        // stray close brace; skip it
        brace = -2;
        break;
      }
    }
    if (brace === -1) break;
    if (brace === -2) {
      i += 1;
      continue;
    }
    const close = findBlockEnd(css, brace);
    if (close < 0) break;
    const prelude = css.slice(start, brace).trim();
    const body = css.slice(brace + 1, close);
    if (prelude) {
      const selectors = splitSelectorList(prelude)
        .map(scopeSelector)
        .filter(Boolean);
      const decls = await transformDeclarations(body, baseDir, ctx);
      if (selectors.length && decls) out += `${selectors.join(',')}{${decls}}`;
    }
    i = close + 1;
  }
  return out;
}

export function parseXhtml(rawText) {
  const source = String(rawText == null ? '' : rawText).replace(/^\ufeff/, '');
  let doc = null;
  if (typeof DOMParser !== 'undefined') {
    try {
      doc = new DOMParser().parseFromString(source, 'application/xhtml+xml');
      if (doc && doc.getElementsByTagName('parsererror').length) doc = null;
    } catch {
      doc = null;
    }
    if (!doc || !doc.documentElement) {
      try {
        doc = new DOMParser().parseFromString(source, 'text/html');
      } catch {
        doc = null;
      }
    }
  }
  if (!doc) return null;
  const body = doc.body || doc.getElementsByTagName('body')[0] || doc.documentElement;
  return { doc, body, head: doc.head || doc.getElementsByTagName('head')[0] || null };
}

function isExternalOrScript(href) {
  const s = String(href == null ? '' : href).trim();
  if (!s) return false;
  if (/^\s*(?:javascript|vbscript|data|file|blob):/i.test(s)) return true;
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(s);
}

function resolveDocHref(docPath, rawHref) {
  const href = String(rawHref == null ? '' : rawHref).trim();
  if (!href) return { kind: 'none' };
  if (/^\s*(?:javascript|vbscript|data|file|blob):/i.test(href)) return { kind: 'unsafe' };
  if (/^(?:https?:|ftp:|mailto:|tel:|\/\/)/i.test(href)) return { kind: 'external' };
  const { pathPart, fragment } = splitEpubHref(href);
  let path;
  if (!pathPart) path = docPath;
  else {
    if (/^[a-z][a-z0-9+.-]*:/i.test(pathPart)) return { kind: 'external' };
    path = resolveEpubPath(dirname(docPath), pathPart);
  }
  let frag = fragment;
  try {
    frag = decodeURIComponent(fragment);
  } catch {
    /* keep literal */
  }
  return { kind: 'internal', path, fragment: frag, raw: href };
}

async function resolveMediaUrl(ctx, baseDir, rawSrc) {
  const src = String(rawSrc == null ? '' : rawSrc).trim();
  if (!src) return '';
  const data = safeDataUrl(src);
  if (data) return data;
  if (isForeignScheme(src)) return '';
  const pathPart = src.split('#')[0].split('?')[0];
  if (!pathPart) return '';
  const path = resolveEpubPath(baseDir, pathPart);
  if (!path) return '';
  return blobUrlFor(ctx, path);
}

function detectFootnote(el) {
  if (!el) return false;
  const tokens = String(el.getAttribute && (el.getAttribute('epub:type') || el.getAttribute('data-epub-type') || '')).toLowerCase().split(/\s+/);
  const role = String((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
  if (tokens.some((t) => /(?:^|:)(?:footnote|endnote|rearnote|note)$/.test(t) || t === 'footnote' || t === 'endnote' || t === 'rearnote')) return true;
  if (role === 'doc-footnote' || role === 'doc-endnote') return true;
  if (el.tagName && el.tagName.toLowerCase() === 'aside') return true;
  const id = String((el.id || '') + ' ' + (el.getAttribute && el.getAttribute('class') || '')).toLowerCase();
  if (/(?:^|[-_\s])(?:footnote|endnote|fn|note)[-_]?\d*(?:$|[-_\s])/.test(id) && el.tagName && el.tagName.toLowerCase() !== 'a' && el.tagName.toLowerCase() !== 'p') return true;
  return false;
}

async function cloneSanitizedNode(node, docPath, ctx, doc) {
  if (!node) return null;
  if (node.nodeType === 3) return doc.createTextNode(node.nodeValue || '');
  if (node.nodeType !== 1) return null;
  const rawLocal = String(node.localName || node.nodeName || '');
  const name = rawLocal.toLowerCase();
  if (SKIP_TAGS.has(name)) return null;
  const ns = node.namespaceURI || null;
  let el;
  try {
    if (ns === SVG_NS || ns === MATH_NS) el = doc.createElementNS(ns, rawLocal);
    else el = doc.createElement(name);
  } catch {
    el = doc.createElement(name);
  }

  // Attributes first (styles are processed asynchronously below).
  for (const attr of Array.from(node.attributes || [])) {
    const rawName = attr.name || '';
    const local = (attr.localName || rawName).toLowerCase();
    const value = attr.value == null ? '' : attr.value;
    if (local.startsWith('on')) continue;
    if (local === 'xmlns' || rawName.startsWith('xmlns:')) continue;
    if (local === 'srcset' || local === 'imagesrcset' || local === 'ping' || local === 'formaction' || local === 'action') continue;
    if (local === 'epub:type' || rawName === 'epub:type') {
      try {
        el.setAttribute('data-epub-type', value);
      } catch {
        /* keep going */
      }
      try {
        el.setAttribute('epub:type', value);
      } catch {
        /* HTML documents may refuse a colon in an attribute name */
      }
      continue;
    }
    if (local === 'style') continue;
    if (local === 'href' || local === 'xlink:href' || local === 'src' || local === 'poster' || local === 'data') {
      continue;
    }
    try {
      if (rawName === 'xml:lang' || rawName === 'xml:space') {
        el.setAttribute(rawName, value);
      } else if (rawName.includes(':')) {
        el.setAttributeNS(OPS_NS, rawName, value);
      } else {
        el.setAttribute(rawName, value);
      }
    } catch {
      /* skip an attribute the DOM refuses */
    }
  }

  if (name === 'a' || name === 'area') {
    const rawHref = node.getAttribute('href') || node.getAttributeNS(XLINK_NS, 'href') || '';
    const resolved = resolveDocHref(docPath, rawHref);
    if (resolved.kind === 'internal') {
      const full = resolved.fragment ? `${resolved.path}#${resolved.fragment}` : resolved.path;
      el.setAttribute('data-gutter-href', full);
      el.setAttribute('href', resolved.raw || (resolved.fragment ? `#${resolved.fragment}` : '#'));
      el.classList.add('g-internal-link');
      if (resolved.fragment) el.classList.add('has-fragment');
    } else if (resolved.kind === 'external') {
      el.setAttribute('data-gutter-external', '1');
      el.removeAttribute('href');
      el.setAttribute('aria-disabled', 'true');
    } else if (resolved.kind === 'unsafe') {
      el.setAttribute('data-gutter-inert', '1');
      el.removeAttribute('href');
      el.setAttribute('aria-disabled', 'true');
    }
    const epType = String(node.getAttribute('epub:type') || node.getAttributeNS(OPS_NS, 'type') || '').toLowerCase();
    const role = String(node.getAttribute('role') || '').toLowerCase();
    if (/\b(?:noteref|doc-noteref)\b/.test(epType) || role === 'doc-noteref') el.setAttribute('data-gutter-noteref', '1');
  } else if (name === 'img') {
    const src = node.getAttribute('src') || node.getAttributeNS(XLINK_NS, 'href') || '';
    const url = await resolveMediaUrl(ctx, dirname(docPath), src);
    if (!url) return null;
    el.setAttribute('src', url);
    if (node.getAttribute('alt') != null) el.setAttribute('alt', node.getAttribute('alt'));
    el.setAttribute('decoding', 'async');
  } else if (name === 'image' && ns === SVG_NS) {
    const raw = node.getAttribute('href') || node.getAttributeNS(XLINK_NS, 'href') || '';
    if (raw.startsWith('#')) {
      el.setAttribute('href', raw);
    } else {
      const url = await resolveMediaUrl(ctx, dirname(docPath), raw);
      if (!url) return null;
      el.setAttribute('href', url);
    }
  } else if (name === 'use') {
    const raw = node.getAttribute('href') || node.getAttributeNS(XLINK_NS, 'href') || '';
    if (raw.startsWith('#')) el.setAttribute('href', raw);
  } else if (name === 'input' || name === 'button' || name === 'select' || name === 'textarea') {
    return null;
  }

  if (node.hasAttribute && node.hasAttribute('style')) {
    const styleText = node.getAttribute('style') || '';
    const safe = await transformDeclarations(styleText, dirname(docPath), ctx);
    if (safe) el.setAttribute('style', safe);
  }

  if (node.hasAttribute && node.hasAttribute('hidden')) el.setAttribute('hidden', '');
  if (detectFootnote(el)) el.setAttribute('data-gutter-footnote', '1');

  for (const ch of Array.from(node.childNodes || [])) {
    const cloned = await cloneSanitizedNode(ch, docPath, ctx, doc);
    if (cloned) el.appendChild(cloned);
  }

  if (name === 'table' || name === 'pre') {
    const wrap = doc.createElement('div');
    wrap.className = name === 'table' ? 'g-table-scroll' : 'g-pre-scroll';
    if (name === 'table') wrap.setAttribute('role', 'region');
    wrap.setAttribute('tabindex', '0');
    wrap.appendChild(el);
    return wrap;
  }
  return el;
}

/**
 * Render a chapter XHTML document into a sanitised wrapper and its scoped CSS.
 * Returns { wrapper, cssText, docTitle, heading }.
 */
export async function renderChapterDocument({ rawText, docPath, epub, ctx }) {
  const parsed = parseXhtml(rawText);
  if (!parsed) throw new Error('The chapter is not readable XHTML.');
  const doc = document;
  const wrapper = doc.createElement('div');
  wrapper.className = 'g-book-body';
  const body = parsed.body;
  if (body) {
    if (body.getAttribute('class')) wrapper.className += ` ${body.getAttribute('class')}`;
    if (body.getAttribute('id')) wrapper.id = body.getAttribute('id');
    const lang = body.getAttribute('lang') || body.getAttributeNS('http://www.w3.org/XML/1998/namespace', 'lang') || '';
    if (lang) wrapper.setAttribute('lang', lang);
    if (body.getAttribute('dir')) wrapper.setAttribute('dir', body.getAttribute('dir'));
  }

  const cssParts = [];
  const seen = new Set();
  const baseDir = dirname(docPath);

  // <link rel="stylesheet"> and processing-instruction stylesheets.
  const addStyleLink = async (rawHref) => {
    const href = String(rawHref || '').trim();
    if (!href || isForeignScheme(href) || href.startsWith('data:')) return;
    const pathPart = href.split('#')[0].split('?')[0];
    const path = resolveEpubPath(baseDir, pathPart);
    if (!path || seen.has(path) || !ctx.zip || (!ctx.zip.has(path) && !ctx.zip.find(path))) return;
    seen.add(path);
    try {
      const bytes = await ctx.zip.read(path);
      const css = new TextDecoder('utf-8').decode(bytes);
      const transformed = await transformCss(css, dirname(path), ctx);
      if (transformed) cssParts.push(transformed);
    } catch {
      /* a missing stylesheet never stops the chapter text */
    }
  };

  const links = parsed.doc.getElementsByTagName('link');
  for (const link of Array.from(links)) {
    const rel = String(link.getAttribute('rel') || '').toLowerCase();
    if (!rel.split(/\s+/).includes('stylesheet')) continue;
    await addStyleLink(link.getAttribute('href'));
  }
  const piRe = /<\?xml-stylesheet\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*\?>/gi;
  let pi;
  while ((pi = piRe.exec(String(rawText))) ) await addStyleLink(pi[1]);

  const styleEls = parsed.doc.getElementsByTagName('style');
  for (const st of Array.from(styleEls)) {
    const css = st.textContent || '';
    const transformed = await transformCss(css, baseDir, ctx);
    if (transformed) cssParts.push(transformed);
  }

  // Sanitised body content.
  for (const ch of Array.from(body ? body.childNodes : [])) {
    const cloned = await cloneSanitizedNode(ch, docPath, ctx, doc);
    if (cloned) wrapper.appendChild(cloned);
  }

  const pubDefs = emitPubColorDefs(ctx);
  if (pubDefs) cssParts.push(pubDefs);

  const titleEl = parsed.head ? parsed.head.getElementsByTagName('title')[0] : null;
  const docTitle = titleEl ? cleanText(titleEl.textContent) : '';
  let heading = '';
  const h1 = wrapper.querySelector('h1');
  if (h1) heading = cleanText(h1.textContent);
  return { wrapper, cssText: cssParts.join('\n'), docTitle, heading };
}

/**
 * Render only the element with `fragment` id from a chapter document, for an
 * in-place footnote popup whose target lives in another spine file.
 */
export async function renderFragmentDocument({ rawText, docPath, epub, ctx, fragment }) {
  const parsed = parseXhtml(rawText);
  if (!parsed || !parsed.body) return null;
  const body = parsed.body;
  let target = null;
  if (fragment) {
    for (const el of Array.from(body.querySelectorAll('[id]'))) {
      if (el.id === fragment) {
        target = el;
        break;
      }
    }
    if (!target) {
      for (const a of Array.from(body.querySelectorAll('a[name]'))) {
        if (a.getAttribute('name') === fragment) {
          target = a;
          break;
        }
      }
    }
  }
  if (!target) return null;
  const wrapper = document.createElement('div');
  wrapper.className = 'g-book-body';
  const cloned = await cloneSanitizedNode(target, docPath, ctx, document);
  if (!cloned) return null;
  wrapper.appendChild(cloned);
  return { wrapper, title: cleanText(target.getAttribute('title') || '') };
}

// ---------------------------------------------------------- text extraction

const TEXT_SKIP = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'param',
  'video',
  'audio',
  'canvas',
  'source',
  'track',
  'input',
  'button',
  'select',
  'option',
  'optgroup',
  'textarea',
  'portal',
  'head',
  'title',
  'meta',
  'link',
  'base',
]);

/**
 * Normalised reading-order text plus a character map back to the DOM.
 * Whitespace collapses to single spaces; block boundaries become spaces; soft
 * hyphens are removed; script/style content, stripped controls and hidden
 * elements are excluded.  The same function runs on the detached raw chapter
 * and on the rendered DOM; on a connected rendered DOM it also honours the
 * browser's computed visibility (publisher CSS display:none / visibility).
 */
export function buildSearchText(root, options = {}) {
  const text = [];
  const map = [];
  let pendingSpace = false;
  const ensureSpace = () => {
    if (text.length) pendingSpace = true;
  };
  const skipElement = typeof options.skipElement === 'function' ? options.skipElement : null;
  const checkStyle =
    options.checkStyle != null ? options.checkStyle === true : Boolean(root && root.nodeType === 1 && root.isConnected);
  const pushChar = (ch, node, offset) => {
    if (ch === '\u00ad') return;
    if (ch === '\u00a0' || /\s/.test(ch)) {
      pendingSpace = true;
      return;
    }
    if (pendingSpace && text.length) {
      text.push(' ');
      map.push(null);
    }
    pendingSpace = false;
    text.push(ch);
    map.push({ node, offset });
  };

  const visit = (node, hiddenByAncestor) => {
    if (!node) return;
    if (node.nodeType === 3) {
      if (hiddenByAncestor) return;
      if (checkStyle) {
        const parent = node.parentElement;
        if (parent) {
          try {
            const cs = getComputedStyle(parent);
            if (cs && (cs.visibility === 'hidden' || cs.visibility === 'collapse' || Number(cs.opacity) === 0)) return;
          } catch {
            /* style lookup is best effort */
          }
        }
      }
      const data = node.nodeValue || '';
      for (let i = 0; i < data.length; i++) pushChar(data[i], node, i);
      return;
    }
    if (node.nodeType !== 1) {
      for (const ch of Array.from(node.childNodes || [])) visit(ch, hiddenByAncestor);
      return;
    }
    if (hiddenByAncestor) return;
    const name = String(node.localName || node.nodeName || '').toLowerCase();
    if (TEXT_SKIP.has(name)) return;
    if (node.hasAttribute && node.hasAttribute('hidden')) return;
    const ariaHidden = node.getAttribute && node.getAttribute('aria-hidden');
    if (ariaHidden != null && String(ariaHidden).toLowerCase() === 'true') return;
    if (skipElement && skipElement(node)) return;
    if (checkStyle) {
      try {
        const cs = getComputedStyle(node);
        if (cs && (cs.display === 'none' || cs.contentVisibility === 'hidden')) return;
      } catch {
        /* style lookup is best effort */
      }
    }
    if (name === 'br' || name === 'hr') {
      ensureSpace();
      return;
    }
    const block = BLOCK_TAGS.has(name);
    if (block) ensureSpace();
    for (const ch of Array.from(node.childNodes || [])) visit(ch, false);
    if (block) ensureSpace();
  };

  if (root && root.nodeType === 1 && !BLOCK_TAGS.has(String(root.localName || root.nodeName || '').toLowerCase())) {
    visit(root, false);
  } else {
    ensureSpace();
    visit(root, false);
    ensureSpace();
  }
  return { text: text.join(''), map };
}

/** Paragraph-only canonical text used by the existing anchor seam. */
export function paragraphCanonical(root) {
  if (!root) return { text: '', paragraphs: [] };
  const paragraphs = [];
  for (const p of Array.from(root.querySelectorAll('p'))) {
    paragraphs.push(String(p.textContent || ''));
  }
  return { text: paragraphs.join(' '), paragraphs };
}

function splitTopLevelCss(text, separator) {
  const out = [];
  let start = 0;
  let depth = 0;
  let quote = '';
  const source = String(text || '');
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === separator && depth === 0) {
      out.push(source.slice(start, i));
      start = i + 1;
    }
  }
  out.push(source.slice(start));
  return out;
}

function parseCssDeclarations(block) {
  const out = [];
  for (const piece of splitTopLevelCss(block, ';')) {
    const part = piece.trim();
    if (!part) continue;
    const colon = part.indexOf(':');
    if (colon < 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    let value = part.slice(colon + 1).trim();
    let important = false;
    if (/!\s*important\s*$/i.test(value)) {
      important = true;
      value = value.replace(/!\s*important\s*$/i, '').trim();
    }
    if (prop) out.push({ prop, value, important });
  }
  return out;
}

function cssBlockEnd(css, openIndex) {
  let depth = 0;
  let quote = '';
  for (let i = openIndex; i < css.length; i++) {
    const ch = css[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return css.length;
}

function mediaConditionMatches(condition) {
  const cond = String(condition || '').trim();
  if (!cond) return true;
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia(cond).matches;
    }
  } catch {
    /* fall through to a conservative check */
  }
  if (/\bamzn-(?:mobi|kf8)\b/i.test(cond)) {
    if (/^\s*not\b/i.test(cond)) return true;
    if (!/\bnot\b/i.test(cond)) return false;
  }
  if (/\bprint\b/i.test(cond) && !/\bnot\s+print\b/i.test(cond)) return false;
  return true;
}

function walkCssRules(css, onRule) {
  const source = String(css || '');
  let i = 0;
  while (i < source.length) {
    while (i < source.length && /\s/.test(source[i])) i++;
    if (i >= source.length) break;
    if (source[i] === '}') {
      i++;
      continue;
    }
    if (source[i] === '@') {
      let j = i;
      while (j < source.length && source[j] !== '{' && source[j] !== ';' && source[j] !== '}') j++;
      if (j >= source.length) break;
      if (source[j] === ';') {
        i = j + 1;
        continue;
      }
      if (source[j] !== '{') {
        i = j + 1;
        continue;
      }
      const end = cssBlockEnd(source, j);
      const prelude = source.slice(i, j).trim();
      const inner = source.slice(j + 1, end);
      if (/^@media\b/i.test(prelude)) {
        const cond = prelude.replace(/^@media\b/i, '').trim();
        if (mediaConditionMatches(cond)) walkCssRules(inner, onRule);
      } else if (/^@supports\b/i.test(prelude)) {
        const cond = prelude.replace(/^@supports\b/i, '').trim();
        let ok = true;
        try {
          if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function') ok = CSS.supports(cond);
        } catch {
          ok = true;
        }
        if (ok) walkCssRules(inner, onRule);
      } else if (/^@(?:layer|container|scope|document)\b/i.test(prelude)) {
        walkCssRules(inner, onRule);
      }
      i = end + 1;
      continue;
    }
    let j = i;
    let quote = '';
    while (j < source.length && source[j] !== '{' && source[j] !== '}') {
      const ch = source[j];
      if (quote) {
        if (ch === '\\') j++;
        else if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      }
      j++;
    }
    if (j >= source.length) break;
    if (source[j] !== '{') {
      i = j + 1;
      continue;
    }
    const end = cssBlockEnd(source, j);
    const selector = source.slice(i, j).trim();
    const body = source.slice(j + 1, end);
    if (selector && !selector.startsWith('@')) {
      try {
        onRule(selector, body);
      } catch {
        /* a malformed rule is ignored like a browser would skip it */
      }
    }
    i = end + 1;
  }
}

function selectorSpecificity(selector) {
  let s = String(selector || '');
  s = s.replace(/:not\(([^)]*)\)/g, ' $1 ');
  const ids = (s.match(/#[\w-]+/g) || []).length;
  const attrs = (s.match(/\[[^\]]*\]/g) || []).length;
  const classes = (s.match(/\.[\w-]+/g) || []).length;
  const pseudos = (s.match(/:(?!:)[\w-]+(?:\([^)]*\))?/g) || []).length;
  const without = s
    .replace(/#[\w-]+/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\.[\w-]+/g, ' ')
    .replace(/::?[\w-]+(?:\([^)]*\))?/g, ' ')
    .replace(/[*+>~]/g, ' ');
  const tags = (without.match(/[A-Za-z][\w-]*/g) || []).length;
  return [ids, classes + attrs + pseudos, tags];
}

function compareSpecificity(a, b) {
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0);
  }
  return 0;
}

async function cssHiddenElements(parsed, zip, docPath) {
  const cssTexts = [];
  const seen = new Set();
  const baseDir = dirname(docPath);
  const readCss = async (rawHref) => {
    const href = String(rawHref || '').trim();
    if (!href || isExternalOrScript(href) || href.startsWith('data:')) return;
    const pathPart = href.split('#')[0].split('?')[0];
    const path = resolveEpubPath(baseDir, pathPart);
    if (!path || seen.has(path)) return;
    if (!zip || ((!zip.has || !zip.has(path)) && (!zip.find || !zip.find(path)))) return;
    seen.add(path);
    try {
      const bytes = await zip.read(path);
      cssTexts.push(new TextDecoder('utf-8').decode(bytes));
    } catch {
      /* an unreadable stylesheet hides nothing we can prove */
    }
  };
  for (const link of Array.from(parsed.doc.querySelectorAll('link') || [])) {
    const rel = String(link.getAttribute('rel') || '').toLowerCase().split(/\s+/);
    if (!rel.includes('stylesheet')) continue;
    const media = link.getAttribute('media');
    if (media && !mediaConditionMatches(media)) continue;
    await readCss(link.getAttribute('href') || '');
  }
  for (const styleEl of Array.from(parsed.doc.querySelectorAll('style') || [])) {
    cssTexts.push(styleEl.textContent || '');
  }
  if (!cssTexts.length) return null;

  const body = parsed.body;
  const elements = [body, ...Array.from(body.querySelectorAll ? body.querySelectorAll('*') : [])];
  const wins = new Map();
  let order = 0;
  const consider = (el, decls, spec, inline) => {
    for (const decl of decls) {
      if (
        decl.prop !== 'display' &&
        decl.prop !== 'visibility' &&
        decl.prop !== 'content-visibility' &&
        decl.prop !== 'opacity'
      ) {
        continue;
      }
      let table = wins.get(el);
      if (!table) {
        table = new Map();
        wins.set(el, table);
      }
      const prev = table.get(decl.prop);
      const next = { value: decl.value.trim().toLowerCase(), important: decl.important, inline, spec, order };
      let take = !prev;
      if (prev && !take) {
        if (next.important !== prev.important) take = next.important;
        else if (next.inline !== prev.inline) take = next.inline;
        else {
          const cmp = compareSpecificity(next.spec, prev.spec);
          if (cmp > 0) take = true;
          else if (cmp === 0 && next.order >= prev.order) take = true;
        }
      }
      if (take) table.set(decl.prop, next);
    }
  };
  for (const cssText of cssTexts) {
    const clean = stripCssComments(cssText);
    walkCssRules(clean, (selectorText, block) => {
      const decls = parseCssDeclarations(block);
      if (
        !decls.some(
          (d) =>
            d.prop === 'display' ||
            d.prop === 'visibility' ||
            d.prop === 'content-visibility' ||
            d.prop === 'opacity'
        )
      ) {
        return;
      }
      const selectors = splitTopLevelCss(selectorText, ',');
      const matched = [];
      for (const el of elements) {
        let best = null;
        for (const sel of selectors) {
          const s = sel.trim();
          if (!s) continue;
          let ok = false;
          try {
            ok = typeof el.matches === 'function' && el.matches(s);
          } catch {
            ok = false;
          }
          if (!ok) continue;
          const sp = selectorSpecificity(s);
          if (!best || compareSpecificity(sp, best) > 0) best = sp;
        }
        if (best) matched.push({ el, spec: best });
      }
      for (const m of matched) consider(m.el, decls, m.spec, false);
      order++;
    });
  }
  for (const el of elements) {
    const rawStyle = el.getAttribute && el.getAttribute('style');
    if (!rawStyle) continue;
    consider(el, parseCssDeclarations(rawStyle), [0, 0, 0], true);
    order++;
  }
  const hidden = new Set();
  for (const [el, table] of wins) {
    const display = table.get('display');
    const visibility = table.get('visibility');
    const content = table.get('content-visibility');
    const opacity = table.get('opacity');
    if (
      (display && display.value === 'none') ||
      (visibility && (visibility.value === 'hidden' || visibility.value === 'collapse')) ||
      (content && content.value === 'hidden') ||
      (opacity && Number(opacity.value) === 0)
    ) {
      hidden.add(el);
    }
  }
  return hidden.size ? hidden : null;
}

/**
 * The plain text of a raw XHTML document for whole-book search indexing.
 * When the EPUB ZIP and chapter path are supplied, publisher CSS rules that
 * hide elements (display:none / visibility:hidden) are resolved so the index
 * only contains text the rendered page can actually show.
 */
export async function rawSearchText(rawText, options = {}) {
  const parsed = parseXhtml(rawText);
  if (!parsed || !parsed.body) return '';
  let hidden = null;
  if (options && options.zip && options.docPath) {
    try {
      hidden = await cssHiddenElements(parsed, options.zip, options.docPath);
    } catch {
      hidden = null;
    }
  }
  return buildSearchText(parsed.body, {
    checkStyle: false,
    skipElement: hidden ? (el) => hidden.has(el) : null,
  }).text;
}
