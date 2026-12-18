// Theme bootstrap for the reading page.
//
// This module is imported first by app/shell/main.js.  On a normal load it puts
// the stored theme on <html> and the palette in the cascade before the reader
// is shown.  On a reload it also augments the service worker's cached copy of
// the shell with a classic boot script, so the palette is in effect during
// parsing, before the browser's first paint (see installBootShell below).

export const THEME_KEY = 'gutter.theme';
export const THEMES = ['light', 'sepia', 'dark', 'dim'];
const FALLBACK = 'light';

function readStored() {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return THEMES.includes(v) ? v : FALLBACK;
  } catch {
    return FALLBACK;
  }
}

export const initialTheme = readStored();
export const initialMode = (() => {
  try {
    return localStorage.getItem('gutter.mode') === 'scrolled' ? 'scrolled' : 'paginated';
  } catch {
    return 'paginated';
  }
})();

// The four palettes.  They are duplicated nowhere: the critical <style> below
// is injected on every load, and reader.css only carries structure.
export const PALETTES = {
  light: {
    paper: '#f6f1e6',
    desk: '#ddd5c5',
    ink: '#2a241d',
    muted: '#6b6053',
    rule: '#d8cdb8',
    card: '#fbf7ee',
    accent: '#7a5c2e',
    danger: '#8a2b1e',
    sel: 'rgba(122, 92, 46, 0.22)',
    covers: ['#efe6d4', '#e8ddc8', '#e3d8c2', '#3a3128', '#ece1cb'],
    coverDInk: '#f6f1e6',
    scheme: 'light',
  },
  sepia: {
    paper: '#f1e4ca',
    desk: '#d6c5a2',
    ink: '#382c1e',
    muted: '#6d5c45',
    rule: '#d3bd96',
    card: '#f8ecd6',
    accent: '#8a5a1f',
    danger: '#8a2b1e',
    sel: 'rgba(138, 90, 31, 0.22)',
    covers: ['#f0e0c2', '#ead7b3', '#e5d0a8', '#3f3120', '#eddcba'],
    coverDInk: '#f8ecd6',
    scheme: 'light',
  },
  dark: {
    paper: '#17161a',
    desk: '#0c0b0e',
    ink: '#e7e0d3',
    muted: '#a79e8f',
    rule: '#34313a',
    card: '#201f24',
    accent: '#c8a56a',
    danger: '#d98b7c',
    sel: 'rgba(200, 165, 106, 0.24)',
    covers: ['#2b2830', '#2d2a25', '#242a30', '#332c20', '#27252b'],
    coverDInk: '#e7e0d3',
    scheme: 'dark',
  },
  dim: {
    paper: '#27211a',
    desk: '#181310',
    ink: '#ecdfc9',
    muted: '#b5a68d',
    rule: '#3f3427',
    card: '#30281f',
    accent: '#d3ab6b',
    danger: '#d98b7c',
    sel: 'rgba(211, 171, 107, 0.24)',
    covers: ['#3a3126', '#3d3325', '#34322a', '#42351f', '#3b3224'],
    coverDInk: '#ecdfc9',
    scheme: 'dark',
  },
};

const DARK_BG = '#0c0b0e';
const DARK_INK = '#e7e0d3';

export function paletteCss() {
  const rules = [];
  for (const name of THEMES) {
    const p = PALETTES[name];
    rules.push(
      `:root[data-theme="${name}"]{` +
        `--paper:${p.paper};--desk:${p.desk};--ink:${p.ink};--muted:${p.muted};` +
        `--rule:${p.rule};--card:${p.card};--accent:${p.accent};--accent-ink:#fffaf0;` +
        `--danger:${p.danger};` +
        `--cover-a:${p.covers[0]};--cover-b:${p.covers[1]};--cover-c:${p.covers[2]};` +
        `--cover-d:${p.covers[3]};--cover-e:${p.covers[4]};--cover-d-ink:${p.coverDInk};` +
        `--selection:${p.sel};color-scheme:${p.scheme};}`
    );
    rules.push(
      `:root[data-theme="${name}"] body{background:var(--paper);color:var(--ink);}`
    );
  }
  return rules.join('\n');
}

// reader.js waits on this before measuring a page: the stylesheet must be
// parsed (so the @font-face exists) before document.fonts.load can be meaningful.
export let readerCssReady;
{
  let resolveCss;
  readerCssReady = new Promise((resolve) => {
    resolveCss = resolve;
  });
  const head = document.head || document.documentElement;
  const sheets = [
    ['gutter-reader-css', '/app/read/reader.css'],
    ['gutter-surface-reader-css', '/app/surface/reader.css'],
  ];
  let pending = 0;
  const done = () => {
    pending -= 1;
    if (pending <= 0) resolveCss();
  };
  for (const [id, href] of sheets) {
    if (document.getElementById(id)) continue;
    pending += 1;
    const link = document.createElement('link');
    link.id = id;
    link.rel = 'stylesheet';
    link.href = href;
    link.addEventListener('load', done, { once: true });
    link.addEventListener('error', done, { once: true });
    head.appendChild(link);
  }
  if (pending === 0) resolveCss();
}

function injectCritical() {
  if (document.getElementById('gutter-theme-critical')) return;
  const style = document.createElement('style');
  style.id = 'gutter-theme-critical';
  style.textContent = paletteCss();
  (document.head || document.documentElement).appendChild(style);
  // Dark must cover the very first painted frame; these rules are cheap and
  // synchronous.
  document.documentElement.dataset.theme = initialTheme;
  if (initialTheme === 'dark' || initialTheme === 'dim') {
    const critical = document.createElement('style');
    critical.id = 'gutter-theme-dark-first';
    critical.textContent =
      `html{background:${DARK_BG};color-scheme:dark}` +
      `html body{background:${DARK_BG};color:${DARK_INK}}`;
    (document.head || document.documentElement).appendChild(critical);
  }
  // Warm the bundled face while the shelf or Contents page is on screen.
  for (const [href, type] of [
    ['/app/read/fonts/Literata%5Bopsz%2Cwght%5D.ttf', 'font/ttf'],
  ]) {
    const pre = document.createElement('link');
    pre.rel = 'preload';
    pre.as = 'font';
    pre.type = type;
    pre.crossOrigin = 'anonymous';
    pre.href = href;
    (document.head || document.documentElement).appendChild(pre);
  }
}

injectCritical();

// A theme chosen in a previous visit lives in localStorage, but the shell's
// index.html is frozen and its stylesheet is light.  An ES module is deferred,
// so on a reload the browser can paint the light paper once before the module
// runs; that single frame is exactly the flash the page must not have.  The
// app therefore augments its own cached shell (the service worker's copy, not
// the source file) with a small classic boot script and the palette rules, so
// the stored theme is on <html> during parsing, before the first paint.
const BOOT_ATTR = 'data-gutter-boot';

function bootSnippet() {
  const script =
    "try{var t=localStorage.getItem('gutter.theme');" +
    "if(t==='light'||t==='sepia'||t==='dark'||t==='dim'){document.documentElement.setAttribute('data-theme',t);}" +
    '}catch(e){}';
  return `<script ${BOOT_ATTR}>${script}</` + `script><style ${BOOT_ATTR}>${paletteCss()}</style>`;
}

// The Android WebView build serves the app from bundled assets, so it never
// needs (or should wait on) a service worker cache.
const hasAndroidBridge = typeof window !== 'undefined' && !!window.GutterAndroid;

async function installBootShell() {
  if (hasAndroidBridge) return;
  if (!('serviceWorker' in navigator) || typeof caches === 'undefined') return;
  try {
    await navigator.serviceWorker.ready;
    // The generated worker names its cache exactly; prefer that name over a
    // guess, so an old version's cache is never rewritten.
    let name = null;
    try {
      const swText = await (await fetch('/sw.js', { cache: 'no-store' })).text();
      const m = /const\s+VERSION\s*=\s*"([^"]+)"/.exec(swText);
      if (m) name = m[1];
    } catch {
      name = null;
    }
    const names = (await caches.keys()).filter((n) => n.startsWith('gutter-')).sort();
    if (!name || !names.includes(name)) name = names[names.length - 1];
    if (!name) return;
    const cache = await caches.open(name);
    const snippet = bootSnippet();
    for (const key of ['/index.html', '/']) {
      const res = await cache.match(key);
      if (!res) continue;
      const html = await res.text();
      if (html.includes(BOOT_ATTR) || !/<head[^>]*>/i.test(html)) continue;
      const patched = html.replace(/<head([^>]*)>/i, `<head$1>${snippet}`);
      const headers = new Headers(res.headers);
      headers.delete('content-length');
      headers.set('content-type', 'text/html; charset=utf-8');
      await cache.put(key, new Response(patched, { status: 200, headers }));
    }
  } catch {
    /* A failed boot augmentation leaves the runtime palette in charge. */
  }
}

// Register the generated offline precache worker.  A shell build without its
// own registration call still gets offline reading; a second registration of
// the same scope is idempotent.
if ('serviceWorker' in navigator && !hasAndroidBridge) {
  const registerWorker = () => {
    try {
      Promise.resolve(navigator.serviceWorker.register('/sw.js')).catch(() => {});
    } catch {
      /* service workers may be unavailable; the page still works */
    }
  };
  if (document.readyState === 'complete') registerWorker();
  else window.addEventListener('load', registerWorker, { once: true });
}

installBootShell();
if ('serviceWorker' in navigator && !hasAndroidBridge) {
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    installBootShell();
  });
}


export function applyTheme(name, options = {}) {
  const theme = THEMES.includes(name) ? name : FALLBACK;
  document.documentElement.dataset.theme = theme;
  if (options.persist !== false) {
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      /* storage may be unavailable; the page still paints */
    }
  }
  try {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', PALETTES[theme].paper);
  } catch {
    /* ignore */
  }
  return theme;
}
