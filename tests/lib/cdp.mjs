// Minimal dependency-free Chrome DevTools Protocol driver for the Gutter tests
// runner. Uses Node >=22 built-in WebSocket (no npm packages, no network).
// One headless Chrome process per profile; callers run profiles sequentially.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

function keyInfo(key) {
  const map = {
    Tab: { key: 'Tab', code: 'Tab', vk: 9 },
    Escape: { key: 'Escape', code: 'Escape', vk: 27 },
    Enter: { key: 'Enter', code: 'Enter', vk: 13 },
    ' ': { key: ' ', code: 'Space', vk: 32 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
    Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
    Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  };
  if (map[key]) return map[key];
  if (/^[a-zA-Z]$/.test(key)) return { key, code: `Key${key.toUpperCase()}`, vk: key.toUpperCase().charCodeAt(0) };
  if (/^[0-9]$/.test(key)) return { key, code: `Digit${key}`, vk: key.charCodeAt(0) };
  return { key, code: '', vk: 0 };
}

export class CDPPage {
  constructor(ws, opts = {}) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.log = opts.log || { console: [], errors: [], failed: [], external: [], bad_responses: [] };
    this.downloadDir = opts.downloadDir || null;
    this.viewport = { width: opts.width || 1440, height: opts.height || 900 };
    this.closed = false;
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new Error(`${msg.error.message || 'CDP error'}${msg.error.code ? ` (${msg.error.code})` : ''}`));
        else resolve(msg.result);
        return;
      }
      if (!msg.method) return;
      this.emit(msg.method, msg.params || {});
    });
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error('CDP websocket closed'));
      }
      this.pending.clear();
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  emit(method, params) {
    const list = this.listeners.get(method);
    if (list) for (const fn of list) { try { fn(params); } catch { /* keep event loop alive */ } }
  }

  send(method, params = {}, { timeout = 30000 } = {}) {
    if (this.closed) return Promise.reject(new Error('CDP page is closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeout}ms`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  recordExternal(url) {
    try {
      const u = new URL(url);
      if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'ws:' || u.protocol === 'wss:') {
        if (!isLoopbackHost(u.hostname)) {
          if (!this.log.external.includes(url)) this.log.external.push(url);
          return true;
        }
      }
    } catch { /* ignore */ }
    return false;
  }

  async init() {
    this.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error' || p.type === 'warning') {
        const text = (p.args || []).map((a) => (a.value !== undefined ? String(a.value) : a.description || '')).join(' ').slice(0, 500);
        if (!/Failed to load resource|net::ERR_NAME_NOT_RESOLVED|net::ERR_INTERNET_DISCONNECTED/.test(text)) {
          this.log.console.push({ type: p.type, text });
        }
      }
    });
    this.on('Runtime.exceptionThrown', (p) => {
      const d = p.exceptionDetails || {};
      const text = (d.exception && (d.exception.description || d.exception.value)) || d.text || 'exception';
      this.log.errors.push(String(text).slice(0, 1000));
    });
    this.on('Network.requestWillBeSent', (p) => {
      const url = p.request && p.request.url;
      if (url) this.recordExternal(url);
    });
    this.on('Network.responseReceived', (p) => {
      const r = p.response || {};
      if (typeof r.status === 'number' && r.status >= 400) {
        this.log.bad_responses.push({ url: String(r.url || '').slice(0, 300), status: r.status });
      }
    });
    this.on('Network.loadingFailed', (p) => {
      if (p.type === 'Document' || p.type === 'Script') {
        this.log.failed.push({ errorText: String(p.errorText || '').slice(0, 120), type: p.type });
      }
    });
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Network.enable');
    await this.send('DOM.enable');
    await this.send('Page.setLifecycleEventsEnabled', { enabled: true }).catch(() => {});
    // Abort/record any non-loopback HTTP(S) request before it leaves the process.
    try {
      await this.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
      this.on('Fetch.requestPaused', async (p) => {
        const url = p.request && p.request.url;
        let loop = true;
        try {
          const u = new URL(url);
          const net = ['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol);
          if (net) loop = isLoopbackHost(u.hostname);
        } catch { /* local schemes are fine */ }
        try {
          if (loop) await this.send('Fetch.continueRequest', { requestId: p.requestId });
          else {
            this.recordExternal(url);
            await this.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' });
          }
        } catch { /* request may already be gone */ }
      });
    } catch { /* Fetch domain unavailable: requestWillBeSent still records and launch flag blocks DNS */ }
    await this.setViewport(this.viewport.width, this.viewport.height);
    await this.send('Emulation.setEmulatedMedia', {
      media: 'screen',
      features: [
        { name: 'prefers-color-scheme', value: 'light' },
        { name: 'prefers-reduced-motion', value: 'no-preference' },
      ],
    }).catch(() => {});
    if (this.downloadDir) {
      await this.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: this.downloadDir }).catch(() => {});
      await this.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: this.downloadDir, eventsEnabled: false }).catch(() => {});
    }
  }

  async setViewport(width, height) {
    this.viewport = { width, height };
    await this.send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: false,
      screenWidth: width, screenHeight: height,
    });
    await this.send('Emulation.setVisibleSize', { width, height }).catch(() => {});
  }

  async setReducedMotion(reduced) {
    await this.send('Emulation.setEmulatedMedia', {
      media: 'screen',
      features: [
        { name: 'prefers-color-scheme', value: 'light' },
        { name: 'prefers-reduced-motion', value: reduced ? 'reduce' : 'no-preference' },
      ],
    }).catch(() => {});
  }

  async goto(url, { timeout = 45000 } = {}) {
    const loaded = new Promise((resolve) => {
      const timer = setTimeout(() => { off(); resolve(false); }, timeout);
      const handler = () => { clearTimeout(timer); off(); resolve(true); };
      const off = () => { const list = this.listeners.get('Page.loadEventFired'); if (list) { const i = list.indexOf(handler); if (i >= 0) list.splice(i, 1); } };
      this.on('Page.loadEventFired', handler);
    });
    await this.send('Page.navigate', { url }, { timeout });
    const ok = await loaded;
    if (!ok) throw new Error(`navigation to ${url} timed out waiting for load`);
  }

  async reload({ timeout = 45000 } = {}) {
    const loaded = new Promise((resolve) => {
      const timer = setTimeout(() => { off(); resolve(false); }, timeout);
      const handler = () => { clearTimeout(timer); off(); resolve(true); };
      const off = () => { const list = this.listeners.get('Page.loadEventFired'); if (list) { const i = list.indexOf(handler); if (i >= 0) list.splice(i, 1); } };
      this.on('Page.loadEventFired', handler);
    });
    await this.send('Page.reload', { ignoreCache: false }, { timeout });
    const ok = await loaded;
    if (!ok) throw new Error('reload timed out waiting for load');
  }

  async evaluate(fn, ...args) {
    const expression = typeof fn === 'function'
      ? `(${fn})(...${JSON.stringify(args)})`
      : String(fn);
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    }, { timeout: 60000 });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      const msg = (d.exception && (d.exception.description || d.exception.value)) || d.text || 'evaluation failed';
      throw new Error(String(msg).slice(0, 1200));
    }
    const r = res.result || {};
    if (r.type === 'undefined') return undefined;
    if ('value' in r) return r.value;
    if (r.unserializableValue) return r.unserializableValue;
    return null;
  }

  async waitFor(fn, { timeout = 20000, interval = 100, args = [] } = {}) {
    const start = Date.now();
    let lastError = null;
    while (Date.now() - start < timeout) {
      try {
        const v = await this.evaluate(fn, ...args);
        if (v) return v;
        lastError = null;
      } catch (e) { lastError = e; }
      await sleep(interval);
    }
    throw new Error(`waitFor timed out after ${timeout}ms${lastError ? `: ${lastError.message}` : ''}`);
  }

  async rect(selector) {
    return this.evaluate((sel) => {
      const el = typeof sel === 'string' ? document.querySelector(sel) : sel;
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, width: r.width, height: r.height, visible: r.width > 0 && r.height > 0 };
    }, selector);
  }

  async clickAt(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1, buttons: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1, buttons: 0 });
  }

  async click(selector, { timeout = 10000, wait = true } = {}) {
    if (wait) {
      await this.waitFor((sel) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && !el.closest('[hidden]') && getComputedStyle(el).visibility !== 'hidden';
      }, { timeout, args: [selector] });
    }
    const r = await this.rect(selector);
    if (!r || !r.visible) throw new Error(`cannot click missing/hidden element: ${selector}`);
    await sleep(60);
    const r2 = await this.rect(selector);
    await this.clickAt(r2.x, r2.y);
  }

  async clickText(selector, text, { timeout = 10000 } = {}) {
    const ok = await this.waitFor((sel, needle) => {
      const els = [...document.querySelectorAll(sel)];
      const el = els.find((e) => (e.textContent || '').replace(/\s+/g, ' ').trim().includes(needle));
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }, { timeout, args: [selector, text] });
    if (!ok) throw new Error(`no ${selector} containing ${JSON.stringify(text)}`);
    await this.evaluate((sel, needle) => {
      const els = [...document.querySelectorAll(sel)];
      const el = els.find((e) => (e.textContent || '').replace(/\s+/g, ' ').trim().includes(needle));
      if (el) el.scrollIntoView({ block: 'center', inline: 'center' });
    }, selector, text);
    await sleep(80);
    const pos = await this.evaluate((sel, needle) => {
      const els = [...document.querySelectorAll(sel)];
      const el = els.find((e) => (e.textContent || '').replace(/\s+/g, ' ').trim().includes(needle));
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, selector, text);
    if (!pos) throw new Error(`element disappeared: ${selector} ${text}`);
    await this.clickAt(pos.x, pos.y);
  }

  async fill(selector, text, { timeout = 10000 } = {}) {
    await this.waitFor((sel) => Boolean(document.querySelector(sel)), { timeout, args: [selector] });
    await this.evaluate((sel) => {
      const el = document.querySelector(sel);
      el.scrollIntoView({ block: 'center' });
      el.focus();
      try { if (typeof el.select === 'function') el.select(); } catch {}
    }, selector);
    await sleep(50);
    if (text === '') {
      await this.evaluate((sel) => {
        const el = document.querySelector(sel);
        el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }, selector);
    } else {
      await this.send('Input.insertText', { text });
      await sleep(40);
      // ensure value is exactly text (some fields receive extra composition quirks)
      const val = await this.evaluate((sel) => document.querySelector(sel)?.value ?? '', selector);
      if (val !== text) {
        await this.evaluate((sel, t) => {
          const el = document.querySelector(sel);
          el.focus();
          el.value = t;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }, selector, text);
      }
    }
  }

  async selectOption(selector, value) {
    await this.waitFor((sel) => Boolean(document.querySelector(sel)), { args: [selector] });
    await this.evaluate((sel, v) => {
      const el = document.querySelector(sel);
      el.focus();
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, selector, value);
  }

  async press(key) {
    const k = keyInfo(key);
    const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  async setFiles(selector, files) {
    const list = Array.isArray(files) ? files : [files];
    const res = await this.send('Runtime.evaluate', {
      expression: `document.querySelector(${JSON.stringify(selector)})`,
      returnByValue: false,
    });
    if (!res.result || !res.result.objectId) throw new Error(`setFiles: element not found: ${selector}`);
    await this.send('DOM.setFileInputFiles', { files: list.map((f) => path.resolve(f)), objectId: res.result.objectId });
  }

  async mouseMove(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  }

  async drag(from, to, { steps = 12 } = {}) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y });
    await sleep(60);
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', clickCount: 1, buttons: 1 });
    await sleep(60);
    for (let i = 1; i <= steps; i++) {
      const x = from.x + ((to.x - from.x) * i) / steps;
      const y = from.y + ((to.y - from.y) * i) / steps;
      await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
      await sleep(15);
    }
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', clickCount: 1, buttons: 0 });
  }

  async screenshot(file, { fullPage = false } = {}) {
    await this.evaluate(() => (document.fonts && document.fonts.ready ? document.fonts.ready : null)).catch(() => {});
    await this.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))).catch(() => {});
    const { data } = await this.send('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      captureBeyondViewport: fullPage,
    }, { timeout: 30000 });
    const buf = Buffer.from(data, 'base64');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, buf);
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return {
      path: file,
      width,
      height,
      bytes: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    };
  }

  async close() {
    this.closed = true;
    try { this.ws.close(); } catch {}
  }
}

export async function launchProfile({
  profileDir,
  width = 1440,
  height = 900,
  chromePath = process.env.CHROME_PATH || '/opt/google/chrome/chrome',
  downloadDir = null,
  fresh = false,
} = {}) {
  if (fresh) fs.rmSync(profileDir, { recursive: true, force: true });
  fs.mkdirSync(profileDir, { recursive: true });
  const args = [
    '--headless=new',
    // Hosted CI runners (Ubuntu 24.04 AppArmor userns restrictions) refuse
    // Chrome's sandbox; the tests only load loopback fixtures and local files.
    ...(process.env.GITHUB_ACTIONS === 'true' || process.env.CI === 'true' ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    `--window-size=${width},${height}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--force-device-scale-factor=1',
    '--font-render-hinting=none',
    '--disable-lcd-text',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-search-engine-choice-screen',
    '--disable-component-update',
    '--disable-sync',
    '--metrics-recording-only',
    '--no-pings',
    '--password-store=basic',
    '--use-mock-keychain',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
    'about:blank',
  ];
  const proc = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  let wsBrowser = null;
  const gotWs = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Chrome did not report DevTools endpoint within 25s: ${stderr.slice(-400)}`)), 25000);
    proc.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stderr += s;
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(s);
      if (m && !wsBrowser) { wsBrowser = m[1]; clearTimeout(timer); resolve(wsBrowser); }
    });
    proc.on('exit', (code) => { if (!wsBrowser) { clearTimeout(timer); reject(new Error(`Chrome exited early (${code}): ${stderr.slice(-400)}`)); } });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
  const browserWsUrl = await gotWs;
  const browserPort = new URL(browserWsUrl).port;
  let target = null;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${browserPort}/json/list`);
      const list = await res.json();
      target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) || null;
      if (target) break;
    } catch { /* retry */ }
    await sleep(120);
  }
  if (!target) {
    try { proc.kill('SIGKILL'); } catch {}
    throw new Error('Chrome started but no page target appeared');
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP websocket open timed out')), 15000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error(`CDP websocket error: ${e.message || 'error'}`)); }, { once: true });
  });
  const log = { console: [], errors: [], failed: [], external: [], bad_responses: [] };
  const page = new CDPPage(ws, { width, height, log, downloadDir });
  await page.init();
  return {
    proc,
    page,
    profileDir,
    log,
    chromePath,
    async close() {
      try { await page.close(); } catch {}
      try {
        await fetch(`http://127.0.0.1:${browserPort}/json/close/${target.id}`).catch(() => {});
      } catch {}
      await sleep(100);
      if (proc.exitCode === null && !proc.killed) {
        try { proc.kill('SIGTERM'); } catch {}
        for (let i = 0; i < 30 && proc.exitCode === null; i++) await sleep(100);
        if (proc.exitCode === null) { try { proc.kill('SIGKILL'); } catch {} }
      }
      await sleep(120);
    },
    async kill() {
      try { await page.close(); } catch {}
      try { proc.kill('SIGKILL'); } catch {}
      await sleep(250);
    },
    stderr,
  };
}
