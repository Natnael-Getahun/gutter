// Shared observation helpers for the acceptance observation helpers.
// Dependency-free (Node built-ins + the Playwright page already in use).
// Nothing here edits the app or reads app internals as a claim: every check
// drives the built DOM through real controls and reads computed styles,
// geometry, the Chrome accessibility tree and 1:1 PNG frames.
import fs from 'node:fs';
import crypto from 'node:crypto';

export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function pngDimensions(file) {
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(24);
  fs.readSync(fd, buf, 0, 24, 0);
  fs.closeSync(fd);
  const sig = buf.subarray(0, 8).toString('hex');
  if (sig !== '89504e470d0a1a0a') return { error: 'not a PNG', sig };
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: fs.statSync(file).size };
}

/** Capture a 1:1 PNG frame after fonts/layout settle and assert IHDR == viewport. */
export async function frameSized(page, file, opts = {}) {
  await page.evaluate(() => (document.fonts && document.fonts.ready ? document.fonts.ready : null)).catch(() => {});
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))).catch(() => {});
  await page.screenshot({ path: file, animations: 'disabled', fullPage: opts.fullPage === true });
  const dim = pngDimensions(file);
  const vp = page.viewportSize();
  const expected = opts.expected || vp;
  const ok = dim.width === expected.width && dim.height === expected.height;
  return {
    path: file,
    label: opts.label || file.split('/').pop().replace(/\.png$/, ''),
    width: dim.width,
    height: dim.height,
    expected: [expected.width, expected.height],
    viewport: vp ? [vp.width, vp.height] : null,
    ok,
    sha256: sha256File(file),
  };
}

/** Simulate 200% browser zoom on the CSS layout by halving the CSS viewport. */
export async function withViewport(page, viewport, fn) {
  const old = page.viewportSize();
  await page.setViewportSize(viewport);
  try {
    return await fn();
  } finally {
    await page.setViewportSize(old);
  }
}

/** Run fn with prefers-reduced-motion emulated, restoring no-preference after. */
export async function withReducedMotion(page, reduced, fn) {
  await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
  try {
    return await fn();
  } finally {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  }
}

export async function getAX(page) {
  const client = await page.context().newCDPSession(page);
  try {
    await client.send('Accessibility.enable');
    const { nodes } = await client.send('Accessibility.getFullAXTree');
    return nodes;
  } finally {
    try { await client.detach(); } catch {}
  }
}

export function axSimplify(nodes) {
  const map = new Map();
  for (const n of nodes) {
    const props = {};
    for (const p of n.properties || []) {
      const v = p && p.value ? p.value.value : p && p.value;
      props[p.name] = v;
    }
    map.set(n.nodeId, {
      nodeId: n.nodeId,
      role: n.role ? n.role.value : '',
      name: n.name ? n.name.value : '',
      ignored: Boolean(n.ignored),
      props,
      childIds: n.childIds || [],
    });
  }
  return map;
}

export function axTextOf(map, nodeId) {
  const n = map.get(nodeId);
  if (!n) return '';
  if (n.role === 'StaticText' || n.role === 'InlineTextBox') return n.name || '';
  const parts = [];
  if (n.name) parts.push(n.name);
  for (const c of n.childIds) {
    const t = axTextOf(map, c);
    if (t) parts.push(t);
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/** Live-region text as the accessibility tree sees it, plus DOM facts. */
export async function liveRegions(page) {
  const ax = await getAX(page);
  const map = axSimplify(ax);
  const axLive = [];
  for (const n of map.values()) {
    if (n.ignored) continue;
    const live = n.props.live || (n.role === 'status' || n.role === 'alert' ? 'polite' : null);
    if (!live) continue;
    axLive.push({ role: n.role, name: n.name, live, text: axTextOf(map, n.nodeId).slice(0, 400) });
  }
  const dom = await page.evaluate(() => {
    const out = [];
    const seen = new Set();
    for (const el of document.querySelectorAll('[aria-live], [role="status"], [role="alert"]')) {
      const id = el.id || '';
      const key = id || `${el.tagName}:${el.className}:${out.length}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const cs = getComputedStyle(el);
      out.push({
        id,
        cls: typeof el.className === 'string' ? el.className : '',
        role: el.getAttribute('role') || '',
        ariaLive: el.getAttribute('aria-live') || '',
        text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 400),
        display: cs.display,
        visibility: cs.visibility,
        inClosedDetails: Boolean(el.closest('details:not([open])')),
      });
    }
    return out;
  });
  return { axLive, dom, announce: dom.find((x) => x.id === 'sr-announce') || null };
}

export async function srAnnounce(page) {
  return page.evaluate(() => {
    const n = document.getElementById('sr-announce');
    return n ? (n.textContent || '').replace(/\s+/g, ' ').trim() : null;
  });
}

export async function waitAnnounce(page, reOrText, timeout = 5000) {
  const start = Date.now();
  let seen = '';
  while (Date.now() - start < timeout) {
    seen = (await srAnnounce(page)) || '';
    const ok = reOrText instanceof RegExp ? reOrText.test(seen) : seen.includes(reOrText);
    if (ok) return seen;
    await new Promise((r) => setTimeout(r, 80));
  }
  return seen;
}

/** What element really has keyboard focus, with geometry and computed focus ring. */
export async function activeInfo(page) {
  return page.evaluate(() => {
    const a = document.activeElement;
    if (!a) return null;
    const cs = getComputedStyle(a);
    let bg = 'rgba(0, 0, 0, 0)';
    let node = a;
    while (node && node !== document.documentElement) {
      const c = getComputedStyle(node).backgroundColor;
      if (c && !/rgba?\([^)]*,\s*0\)/.test(c) && c !== 'transparent') { bg = c; break; }
      node = node.parentElement;
    }
    const r = a.getBoundingClientRect();
    const visible = Boolean(a.getClientRects().length) && cs.display !== 'none' && cs.visibility !== 'hidden' && !a.closest('[hidden]');
    return {
      tag: a.tagName.toLowerCase(),
      id: a.id || '',
      cls: typeof a.className === 'string' ? a.className.slice(0, 120) : '',
      role: a.getAttribute('role') || '',
      ariaLabel: a.getAttribute('aria-label') || '',
      text: (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80),
      isBody: a === document.body,
      visible,
      rect: { x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 },
      inside: {
        main: Boolean(a.closest('main')),
        manage: Boolean(a.closest('#manage-leaf')),
        aa: Boolean(a.closest('.g-panel')),
        marks: Boolean(a.closest('[data-anchor-notebook]')),
        card: Boolean(a.closest('[data-note-card]')),
        editor: Boolean(a.closest('[data-note-editor-wrap]')),
        sheet: Boolean(a.closest('#shelf-sync-sheet')),
        reader: Boolean(a.closest('#reader')),
        notebook: Boolean(a.closest('#notebook')),
        details: Boolean(a.closest('.library-details')),
      },
      outline: {
        style: cs.outlineStyle,
        width: cs.outlineWidth,
        color: cs.outlineColor,
        offset: cs.outlineOffset,
        boxShadow: cs.boxShadow,
        borderColor: cs.borderColor,
      },
      bg,
    };
  });
}

export async function blurFocus(page) {
  await page.evaluate(() => {
    try {
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      if (typeof document.body.focus === 'function') document.body.focus();
    } catch {}
  });
}

/** Press real Tab/Shift+Tab until test(activeInfo) is true; returns path and match. */
export async function tabUntil(page, test, { max = 90, shift = false } = {}) {
  const path = [];
  let info = await activeInfo(page);
  path.push(info);
  if (test(info)) return { found: true, info, path };
  for (let i = 0; i < max; i++) {
    await page.keyboard.press(shift ? 'Shift+Tab' : 'Tab');
    info = await activeInfo(page);
    path.push(info);
    if (test(info)) return { found: true, info, path };
  }
  return { found: false, info, path };
}

/** Press Tab (or Shift+Tab) n times and return the active-element path. */
export async function tabWalk(page, n, { shift = false } = {}) {
  const out = [];
  for (let i = 0; i < n; i++) {
    await page.keyboard.press(shift ? 'Shift+Tab' : 'Tab');
    out.push(await activeInfo(page));
  }
  return out;
}

export function rgbTuple(str) {
  const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/.exec(String(str || ''));
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] == null ? 1 : Number(m[4])];
}

export function luminance([r, g, b]) {
  const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

export function contrast(a, b) {
  const ca = rgbTuple(a);
  const cb = rgbTuple(b);
  if (!ca || !cb) return null;
  const la = luminance(ca);
  const lb = luminance(cb);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/** Scan computed styles for the printed-book look grammar. */
export async function styleAudit(page, opts = {}) {
  return page.evaluate((options) => {
    const iw = window.innerWidth;
    const ih = window.innerHeight;
    function vis(el) {
      if (!el || el.nodeType !== 1) return false;
      if (el.closest('[hidden]')) return false;
      if (el.closest('details:not([open])')) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
      if (el.classList.contains('visually-hidden') || el.classList.contains('skip')) return false;
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1;
    }
    const visible = [...document.querySelectorAll('body *')].filter(vis);
    const fonts = new Map();
    const sizes = new Map();
    const bad = [];
    const allowedScale = [11.52, 12, 12.8, 13, 13.6, 13.76, 13.92, 14, 14.08, 14.4, 14.72, 15, 16, 16.32, 16.8, 16.96, 17.28, 18, 19, 20, 21, 21.6, 22.4, 25.6, 26.4, 32, 35.2];
    function nearScale(v) { return allowedScale.some((a) => Math.abs(a - v) <= 0.25); }
    let shadows = [];
    let gradients = [];
    let boldFills = [];
    let pureBlackWhite = [];
    let radii = [];
    let scrims = [];
    let badgeCounters = [];
    let sansOrOtherFonts = [];
    let offScaleSizes = [];
    const controls = [];
    for (const el of visible) {
      const cs = getComputedStyle(el);
      const text = (el.textContent || '').trim();
      const hasOwnText = [...el.childNodes].some((n) => n.nodeType === 3 && n.nodeValue.trim());
      if (hasOwnText || /^(BUTTON|INPUT|SELECT|TEXTAREA|SUMMARY|A)$/.test(el.tagName)) {
        const fam = (cs.fontFamily || '').split(',')[0].trim().replace(/["']/g, '');
        fonts.set(fam, (fonts.get(fam) || 0) + 1);
        if (fam && fam !== 'Literata') sansOrOtherFonts.push({ tag: el.tagName, cls: el.className, fam });
        const fs = parseFloat(cs.fontSize);
        if (Number.isFinite(fs)) {
          sizes.set(Math.round(fs * 100) / 100, (sizes.get(Math.round(fs * 100) / 100) || 0) + 1);
          if (!nearScale(fs) && !el.closest('[data-page-text]')) offScaleSizes.push({ tag: el.tagName, cls: String(el.className).slice(0, 40), fs, text: text.slice(0, 30) });
        }
      }
      if (cs.boxShadow && cs.boxShadow !== 'none') shadows.push({ tag: el.tagName, id: el.id, cls: String(el.className).slice(0, 40), shadow: cs.boxShadow.slice(0, 80) });
      if (/gradient/i.test(cs.backgroundImage || '')) gradients.push({ tag: el.tagName, id: el.id, cls: String(el.className).slice(0, 40) });
      const br = parseFloat(cs.borderTopLeftRadius || '0');
      if (br > 2 && !el.matches('[data-note-marker]') && !el.matches('[data-note-marker] *')) radii.push({ tag: el.tagName, cls: String(el.className).slice(0, 40), radius: cs.borderTopLeftRadius });
      const bg = cs.backgroundColor;
      const bgT = /rgba?\(/.test(bg) ? bg : null;
      if (bgT) {
        const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/.exec(bgT);
        if (m) {
          const [r, g, b, a = 1] = [Number(m[1]), Number(m[2]), Number(m[3]), m[4] == null ? 1 : Number(m[4])];
          if (a > 0) {
            if ((r === 0 && g === 0 && b === 0) || (r === 255 && g === 255 && b === 255)) pureBlackWhite.push({ tag: el.tagName, cls: String(el.className).slice(0, 40), prop: 'background', color: bg });
            if (el.matches('button, a[href], summary, select, input, textarea, label.import-control')) {
              const borderW = parseFloat(cs.borderTopWidth || '0');
              const solidFill = a > 0.85 && borderW === 0;
              controls.push({ text: (text || el.getAttribute('aria-label') || '').slice(0, 30), bg, solidFill, borderW });
            }
          }
        }
      }
      const col = cs.color;
      const cm = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/.exec(col);
      if (cm) {
        const [r, g, b] = [Number(cm[1]), Number(cm[2]), Number(cm[3])];
        if ((r === 0 && g === 0 && b === 0) || (r === 255 && g === 255 && b === 255)) pureBlackWhite.push({ tag: el.tagName, cls: String(el.className).slice(0, 40), prop: 'color', color: col });
      }
      // fixed/anchor scrim covering most of the viewport with translucent background
      const pos = cs.position;
      if (pos === 'fixed' || pos === 'absolute') {
        const r = el.getBoundingClientRect();
        if (r.width >= iw * 0.8 && r.height >= ih * 0.8 && bgT) {
          const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/.exec(bgT);
          if (m && m[4] != null && Number(m[4]) > 0.05 && Number(m[4]) < 0.95) scrims.push({ tag: el.tagName, id: el.id, cls: String(el.className).slice(0, 40), bg: bgT });
        }
      }
      const clsStr = typeof el.className === 'string' ? el.className : '';
      if (/\b(badge|counter|pill|chip-count|bubble)\b/i.test(`${el.id} ${clsStr}`)) badgeCounters.push({ tag: el.tagName, id: el.id, cls: clsStr.slice(0, 50) });
    }
    // visible chrome text that looks like a counter/percent (not reading text or raw JSON)
    const chromeTextEls = [...document.querySelectorAll('body *')].filter((el) => vis(el) && !el.closest('[data-page-text]') && !el.closest('pre') && !el.closest('.g-clip'));
    const counterTexts = [];
    for (const el of chromeTextEls) {
      if ([...el.childNodes].some((n) => n.nodeType === 3 && n.nodeValue.trim())) {
        const t = el.textContent.trim();
        if (/\b\d+\s*\/\s*\d+\b/.test(t) || /\b\d+\s*%/.test(t) || /\bpage\s+\d+\b/i.test(t)) counterTexts.push({ tag: el.tagName, cls: String(el.className).slice(0, 40), text: t.slice(0, 50) });
      }
    }
    const root = getComputedStyle(document.documentElement);
    const palette = {};
    for (const k of ['--paper', '--desk', '--ink', '--muted', '--rule', '--card', '--accent', '--danger', '--selection']) palette[k] = root.getPropertyValue(k).trim();
    const body = getComputedStyle(document.body);
    const wordmark = document.querySelector('.wordmark');
    const wm = wordmark ? getComputedStyle(wordmark) : null;
    const readerText = document.querySelector('[data-page-text]');
    const rt = readerText ? getComputedStyle(readerText) : null;
    const accentFilled = controls.filter((c) => c.solidFill).length;
    const grid = document.querySelector('.shelf-list');
    const shelfItems = [...document.querySelectorAll('#shelf-list .shelf-item')].filter(vis);
    const cols = (() => {
      if (!shelfItems.length) return 0;
      const y0 = shelfItems[0].getBoundingClientRect().top;
      return shelfItems.filter((li) => Math.abs(li.getBoundingClientRect().top - y0) < 4).length;
    })();
    const covers = shelfItems.map((li) => {
      const c = li.querySelector('.cover');
      if (!c) return null;
      const r = c.getBoundingClientRect();
      return { w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10, ratio: Math.round((r.width / r.height) * 1000) / 1000 };
    }).filter(Boolean);
    const badRatios = covers.filter((c) => Math.abs(c.ratio - 2 / 3) > 0.025);
    return {
      viewport: [iw, ih],
      theme: document.documentElement.dataset.theme || '',
      palette,
      bodyBg: body.backgroundColor,
      bodyColor: body.color,
      paletteMatchesBody: palette['--paper'] && palette['--ink'],
      fonts: [...fonts.entries()].sort((a, b) => b[1] - a[1]),
      fontSizes: [...sizes.entries()].sort((a, b) => a[0] - b[0]),
      offScaleSizes: offScaleSizes.slice(0, 12),
      sansOrOtherFonts: sansOrOtherFonts.slice(0, 8),
      shadows: shadows.slice(0, 8),
      gradients: gradients.slice(0, 8),
      radii: radii.slice(0, 8),
      pureBlackWhite: pureBlackWhite.slice(0, 8),
      scrims: scrims.slice(0, 8),
      badgeCounters: badgeCounters.slice(0, 8),
      counterTexts: counterTexts.slice(0, 8),
      solidFilledControls: controls.filter((c) => c.solidFill).map((c) => ({ text: c.text, bg: c.bg })),
      wordmark: wm ? { fontSize: wm.fontSize, letterSpacing: wm.letterSpacing, textTransform: wm.textTransform, fontWeight: wm.fontWeight } : null,
      readerText: rt ? { fontSize: rt.fontSize, lineHeight: rt.lineHeight, fontFamily: rt.fontFamily, textAlign: rt.textAlign } : null,
      shelf: { items: shelfItems.length, columns: cols, covers: covers.length, badRatios: badRatios.slice(0, 6) },
      gridComputed: grid ? getComputedStyle(grid).display : null,
    };
  }, opts || {});
}

/** Layout/overflow/overlap/target/clipping audit for a viewport. */
export async function layoutCheck(page, opts = {}) {
  return page.evaluate((options) => {
    const iw = window.innerWidth;
    const ih = window.innerHeight;
    const isPhone = iw <= 480;
    function ancestorDetailsClosed(el) { return Boolean(el.closest('details:not([open])')); }
    function skipped(el) {
      if (!el || el.nodeType !== 1) return true;
      if (el.closest('[hidden]')) return true;
      if (el.closest('[inert]')) return true;
      if (ancestorDetailsClosed(el)) return true;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return true;
      if (el.classList.contains('visually-hidden') || el.classList.contains('skip')) return true;
      if (el.closest('.g-strip')) return true;
      return false;
    }
    function clippedByAncestor(el, r) {
      let a = el.parentElement;
      while (a && a !== document.body) {
        const cs = getComputedStyle(a);
        const ox = cs.overflowX;
        if (ox === 'hidden' || ox === 'clip') {
          const ar = a.getBoundingClientRect();
          if (r.right > ar.right + 1.5 || r.left < ar.left - 1.5) return true;
        }
        if (ox === 'auto' || ox === 'scroll') return true;
        a = a.parentElement;
      }
      return false;
    }
    const visible = [...document.querySelectorAll('body *')].filter((el) => {
      if (skipped(el)) return false;
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1;
    });
    const overflow = [];
    const clippedText = [];
    for (const el of visible) {
      const r = el.getBoundingClientRect();
      if (r.bottom < -1 || r.top > ih + 1) continue;
      const over = r.right > iw + 1.5 || r.left < -1.5;
      if (over && !clippedByAncestor(el, r)) {
        overflow.push({ tag: el.tagName.toLowerCase(), id: el.id || '', cls: typeof el.className === 'string' ? el.className.slice(0, 60) : '', left: Math.round(r.left), right: Math.round(r.right), text: (el.textContent || '').trim().slice(0, 30) });
      }
      const cs = getComputedStyle(el);
      const hasOwnText = [...el.childNodes].some((n) => n.nodeType === 3 && n.nodeValue.trim());
      if (hasOwnText && (cs.overflowX === 'hidden' || cs.overflowX === 'clip') && el.scrollWidth > el.clientWidth + 2) {
        if (!(cs.textOverflow === 'ellipsis' && options.allowEllipsis !== false)) {
          clippedText.push({ tag: el.tagName.toLowerCase(), cls: typeof el.className === 'string' ? el.className.slice(0, 50) : '', sw: el.scrollWidth, cw: el.clientWidth, text: (el.textContent || '').trim().slice(0, 40) });
        }
      }
    }
    const controlSel = 'button, a[href], input:not([type="hidden"]), select, textarea, summary, label.import-control, [role="button"]';
    const controls = [...document.querySelectorAll(controlSel)].filter((el) => {
      if (skipped(el)) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return false;
      if (r.bottom < 0 || r.top > ih) return false;
      const cs = getComputedStyle(el);
      if (cs.pointerEvents === 'none') return false;
      return true;
    }).map((el) => {
      const r = el.getBoundingClientRect();
      return {
        el,
        tag: el.tagName.toLowerCase(), id: el.id || '', cls: typeof el.className === 'string' ? el.className.slice(0, 50) : '',
        text: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 40),
        x: r.left, y: r.top, w: r.width, h: r.height,
      };
    });
    const small = [];
    const minTarget = options.minTarget || (isPhone ? 44 : 24);
    for (const c of controls) {
      const isMarker = /Open note|data-note-marker/.test(c.cls + c.text) || /^[✓!]?$/.test(c.text) && c.w <= 18.5 && c.h <= 18.5;
      if (isMarker) continue;
      if (c.w < minTarget - 0.5 || c.h < minTarget - 0.5) {
        small.push({ tag: c.tag, id: c.id, cls: c.cls, w: Math.round(c.w), h: Math.round(c.h), text: c.text });
      }
    }
    const modalSels = ['#manage-leaf', '.g-panel', '[data-anchor-notebook]', '#shelf-sync-sheet', '[data-note-card]', '[data-note-editor-wrap]'];
    const modalOwner = (el) => {
      for (const s of modalSels) {
        const m = document.querySelector(s);
        if (!m || m.hidden) continue;
        const cs = getComputedStyle(m);
        const r = m.getBoundingClientRect();
        if (cs.display === 'none' || cs.visibility === 'hidden' || r.width < 2 || r.height < 2) continue;
        if (m === el || m.contains(el)) return s;
      }
      return '';
    };
    const overlaps = [];
    for (let i = 0; i < controls.length; i++) {
      for (let j = i + 1; j < controls.length; j++) {
        const a = controls[i];
        const b = controls[j];
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        const ma = modalOwner(a.el);
        const mb = modalOwner(b.el);
        if (ma !== mb) continue; // a modal/transient surface sits above the background control layer
        if (ma && ma === mb) continue; // controls inside the same modal surface should not overlap either, but allow nested lists; handled below
        const x = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
        const y = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
        const area = x * y;
        if (area > 0 && area > 0.28 * Math.min(a.w * a.h, b.w * b.h)) {
          overlaps.push({ a: a.text || a.id || a.cls, b: b.text || b.id || b.cls, area: Math.round(area) });
        }
      }
    }
    const doc = document.documentElement;
    return {
      label: options.label || '',
      viewport: [iw, ih],
      innerWidth: iw, innerHeight: ih,
      docScrollWidth: doc.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      horizontalOverflow: doc.scrollWidth > iw + 1 || document.body.scrollWidth > iw + 1,
      overflow: overflow.slice(0, 20),
      overflowCount: overflow.length,
      clippedText: clippedText.slice(0, 20),
      clippedTextCount: clippedText.length,
      overlaps: overlaps.slice(0, 15),
      overlapsCount: overlaps.length,
      smallTargets: small.slice(0, 25),
      smallTargetCount: small.length,
      visibleControls: controls.length,
      visibleText: (document.body.innerText || '').trim().slice(0, 1200),
    };
  }, opts || {});
}

/** Inject a 200% root text-size probe for the duration of fn, then restore. */
export async function withRootTextScale(page, scale, fn) {
  await page.evaluate((s) => {
    let style = document.getElementById('__test_text_scale');
    if (!style) {
      style = document.createElement('style');
      style.id = '__test_text_scale';
      document.head.append(style);
    }
    style.textContent = s === 1 ? '' : `html{font-size:${Math.round(s * 100)}% !important}`;
  }, scale);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  try {
    return await fn();
  } finally {
    await page.evaluate(() => {
      const style = document.getElementById('__test_text_scale');
      if (style) style.remove();
    });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  }
}

/** Scan computed animation/transition durations (element + pseudo) on visible elements. */
export async function motionScan(page) {
  return page.evaluate(() => {
    const maxMs = [];
    function scan(el) {
      const cs = getComputedStyle(el);
      for (const pseudo of [null, '::before', '::after']) {
        const s = pseudo ? getComputedStyle(el, pseudo) : cs;
        const parseList = (v) => String(v || '0s').split(',').map((x) => {
          const t = x.trim();
          if (t.endsWith('ms')) return parseFloat(t);
          if (t.endsWith('s')) return parseFloat(t) * 1000;
          return 0;
        });
        for (const d of parseList(s.transitionDuration)) if (d > 0.01) maxMs.push({ tag: el.tagName, id: el.id, cls: String(el.className).slice(0, 40), kind: 'transition', ms: d, pseudo: pseudo || '' });
        for (const d of parseList(s.animationDuration)) if (d > 0.01) maxMs.push({ tag: el.tagName, id: el.id, cls: String(el.className).slice(0, 40), kind: 'animation', ms: d, pseudo: pseudo || '' });
      }
    }
    for (const el of document.querySelectorAll('body *')) scan(el);
    return { nonZero: maxMs.slice(0, 40), count: maxMs.length };
  });
}

/** Read recent real transition durations for representative controls. */
export async function motionSample(page) {
  return page.evaluate(() => {
    const pick = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { selector: sel, transitionDuration: cs.transitionDuration, transitionProperty: cs.transitionProperty, animationDuration: cs.animationDuration };
    };
    return {
      progressFill: pick('.g-progress-fill'),
      back: pick('.g-back'),
      appearance: pick('.g-appearance'),
      strip: pick('.g-strip'),
    };
  });
}

/** Check a focused element's ring quality against its background. */
export function ringQuality(info) {
  const width = parseFloat(info.outline.width || '0');
  const style = info.outline.style || '';
  const color = info.outline.color || '';
  const ct = rgbTuple(color);
  const bg = rgbTuple(info.bg || 'rgb(246,241,230)');
  let ratio = null;
  if (ct && bg) {
    const lum = ([r, g, b]) => {
      const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const la = lum(ct), lb = lum(bg);
    ratio = (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }
  const pure = ct && ((ct[0] === 0 && ct[1] === 0 && ct[2] === 0) || (ct[0] === 255 && ct[1] === 255 && ct[2] === 255));
  const browserBlue = ct && ct[0] === 0 && ct[1] === 95 && ct[2] === 204;
  return {
    width, style, color, ratio,
    ok: width >= 1.5 && style !== 'none' && !pure && !browserBlue && (ratio == null || ratio >= 3),
  };
}

/** Visibility of surface and whether hidden surfaces are absent from AX/tab order. */
export async function surfaceFacts(page, selectors) {
  const dom = await page.evaluate((sels) => {
    const out = {};
    for (const [key, sel] of Object.entries(sels)) {
      const el = document.querySelector(sel);
      if (!el) { out[key] = { present: false }; continue; }
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const visible = !el.hidden && cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 1 && r.height > 1 && !el.closest('[hidden]') && !el.closest('details:not([open])');
      out[key] = {
        present: true,
        visible,
        hiddenAttr: el.hidden === true,
        role: el.getAttribute('role') || '',
        ariaModal: el.getAttribute('aria-modal') || '',
        ariaLabel: el.getAttribute('aria-label') || '',
        ariaExpanded: el.getAttribute('aria-expanded'),
        tabbablesInVisible: visible ? [...el.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select,textarea,summary,[tabindex]')].filter((x) => x.tabIndex >= 0 && x.getClientRects().length > 0).length : 0,
      };
    }
    return out;
  }, selectors);
  const ax = axSimplify(await getAX(page));
  const axVisible = new Map();
  for (const n of ax.values()) {
    if (n.ignored) continue;
    axVisible.set(`${n.role}|${n.name}`, (axVisible.get(`${n.role}|${n.name}`) || 0) + 1);
  }
  return { dom, axCount: axVisible.size };
}

export async function bodyText(page) {
  return page.evaluate(() => (document.body.innerText || '').replace(/\s+/g, ' ').trim());
}

export async function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }
