// Owned reading-history ledger.
//
// One atomic document (`reading/state.json`, format `gutter-reading-history/1`)
// holds an append-only list of dated session records with stable ids, an
// explicit `started_at`, and an optional daily goal.  Nothing else stores
// running totals: every figure shown in Insights is derived at read time from
// the dated records, so reloads, crashes, hidden tabs and imports cannot
// silently inflate or double-count time.
//
// Only foreground, visible reading time is counted, with an idle cap; each
// heartbeat counts at most 30 s and a session is flushed on leave, pagehide and
// visibilitychange.  A stale session is closed at its last heartbeat, never at
// the next boot.

import { readText, writeTextAtomic } from '../../packages/store/opfs-store.js';

export const HISTORY_DIR = 'reading';
export const HISTORY_NAME = 'state.json';
export const HISTORY_FORMAT = 'gutter-reading-history/1';
export const IDLE_CAP_MS = 5 * 60 * 1000;
export const HEARTBEAT_MS = 5 * 1000;
export const MAX_HEARTBEAT_MS = 30 * 1000;
export const STREAK_MIN_MS = 60 * 1000;
const MAX_SESSION_MS = 24 * 3600 * 1000;
const SHA_RE = /^[a-f0-9]{64}$/;

function nowIso(now = Date.now()) {
  return new Date(now).toISOString();
}

const HISTORY_SCHEMA_VERSION = 2;
const HISTORY_DOC_KEYS = new Set(['format', 'version', 'schema_version', 'started_at', 'goal', 'sessions', 'updated_at']);
const SESSION_KEYS = new Set([
  'id', 'kind', 'sha256', 'book_title', 'book_author', 'started_at', 'ended_at',
  'active_ms', 'start_percent', 'end_percent',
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

function defaultDoc() {
  return {
    format: HISTORY_FORMAT,
    version: 1,
    schema_version: HISTORY_SCHEMA_VERSION,
    started_at: '',
    goal: { minutesPerDay: null },
    sessions: [],
    updated_at: '',
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function emit(name, detail) {
  try {
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(name, { detail: detail || {} }));
  } catch {
    /* a windowless test still uses the module functions */
  }
}

function cleanIso(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return '';
  // Keep dates in a sane range: year 1970..2200 (clamps clock anomalies).
  const min = Date.UTC(1970, 0, 1);
  const max = Date.UTC(2200, 0, 1);
  if (ms < min || ms > max) return '';
  return new Date(ms).toISOString();
}

function cleanPercent(value) {
  if (value == null) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (n <= 1 && n >= 0) return Math.round(n * 1000) / 10;
  if (n > 1000) return null;
  return Math.round(Math.max(0, Math.min(100, n)) * 10) / 10;
}

function cleanSession(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 80) : '';
  if (!id) return null;
  const kind = raw.kind === 'finish' ? 'finish' : 'reading';
  const startedAt = cleanIso(raw.started_at);
  if (!startedAt) return null;
  let endedAt = cleanIso(raw.ended_at) || startedAt;
  let startMs = Date.parse(startedAt);
  let endMs = Date.parse(endedAt);
  if (endMs < startMs) endMs = startMs;
  if (endMs - startMs > MAX_SESSION_MS) endMs = startMs + MAX_SESSION_MS;
  endedAt = new Date(endMs).toISOString();
  let active = Number(raw.active_ms);
  if (!Number.isFinite(active) || active < 0) active = 0;
  if (kind === 'finish') active = 0;
  const wall = endMs - startMs;
  if (active > wall) active = wall;
  if (active > MAX_SESSION_MS) active = MAX_SESSION_MS;
  const sha = typeof raw.sha256 === 'string' && SHA_RE.test(raw.sha256) ? raw.sha256 : '';
  const out = {
    id,
    kind,
    sha256: sha,
    book_title: typeof raw.book_title === 'string' ? raw.book_title.slice(0, 400) : '',
    book_author: typeof raw.book_author === 'string' ? raw.book_author.slice(0, 400) : '',
    started_at: startedAt,
    ended_at: endedAt,
    active_ms: Math.round(active),
    start_percent: cleanPercent(raw.start_percent),
    end_percent: cleanPercent(raw.end_percent),
  };
  return copyExtras(out, raw, SESSION_KEYS);
}

function normaliseDoc(parsed) {
  const out = defaultDoc();
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
  if (parsed.format && parsed.format !== HISTORY_FORMAT) return out;
  if (parsed.goal && typeof parsed.goal === 'object' && !Array.isArray(parsed.goal)) {
    const n = Number(parsed.goal.minutesPerDay);
    if (Number.isFinite(n) && n >= 1 && n <= 1440) out.goal.minutesPerDay = Math.round(n);
    for (const [key, value] of Object.entries(parsed.goal)) {
      if (key === 'minutesPerDay') continue;
      out.goal[key] = cloneExtra(value);
    }
  }
  const seen = new Set();
  const sessions = [];
  for (const raw of Array.isArray(parsed.sessions) ? parsed.sessions : []) {
    const s = cleanSession(raw);
    if (!s) continue;
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    sessions.push(s);
    if (sessions.length >= 50000) break;
  }
  sessions.sort((a, b) => {
    const ta = Date.parse(a.started_at);
    const tb = Date.parse(b.started_at);
    if (ta !== tb) return ta - tb;
    return a.id.localeCompare(b.id);
  });
  out.sessions = sessions;
  let startedAt = cleanIso(parsed.started_at);
  if (!startedAt) {
    const starts = sessions.map((s) => Date.parse(s.started_at)).filter(Number.isFinite);
    if (starts.length) startedAt = new Date(Math.min(...starts)).toISOString();
  }
  out.started_at = startedAt;
  if (typeof parsed.updated_at === 'string') out.updated_at = parsed.updated_at;
  if (parsed.version !== undefined) out.version = cloneExtra(parsed.version);
  out.schema_version = HISTORY_SCHEMA_VERSION;
  copyExtras(out, parsed, HISTORY_DOC_KEYS);
  return out;
}

let doc = defaultDoc();
let loaded = false;
let loadPromise = null;
let corrupt = false;
let futureDoc = false;
let notice = '';
let saveChain = Promise.resolve();
let savePending = null;
let pendingTimer = null;
let active = null;
let trackingBound = false;
let heartbeatTimer = null;

function persistImmediate(next, { rollback = false } = {}) {
  if (futureDoc) return Promise.resolve({ ok: false, message: 'Saved reading history is from a newer version of Gutter and was left untouched.' });
  const previous = doc;
  doc = next;
  doc.updated_at = nowIso();
  const payload = JSON.stringify(doc);
  saveChain = saveChain
    .catch(() => {})
    .then(() => writeTextAtomic(HISTORY_DIR, HISTORY_NAME, payload));
  return saveChain
    .then(() => {
      if (doc === next) {
        corrupt = false;
      }
      emit('gutter:history-changed', { source: 'save' });
      return { ok: true };
    })
    .catch(() => {
      if (rollback && doc === next) {
        doc = previous;
        emit('gutter:history-changed', { source: 'rollback' });
      }
      return {
        ok: false,
        message: 'Reading history could not be saved on this device, so the previous history was kept.',
      };
    });
}

function schedulePersist(delay = 180) {
  if (corrupt) return;
  savePending = { doc: clone(doc) };
  if (pendingTimer) clearTimeout(pendingTimer);
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    void flushHistory();
  }, delay);
}

async function writePending() {
  if (futureDoc) return;
  if (!savePending || corrupt) return;
  const next = savePending;
  savePending = null;
  next.doc.updated_at = nowIso();
  doc.updated_at = next.doc.updated_at;
  const payload = JSON.stringify(next.doc);
  saveChain = saveChain
    .catch(() => {})
    .then(() => writeTextAtomic(HISTORY_DIR, HISTORY_NAME, payload));
  try {
    await saveChain;
    notice = '';
  } catch {
    notice = 'Reading history could not be saved on this device; the previous saved history is still here.';
    savePending = next;
  }
}

export async function flushHistory() {
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  await writePending();
}

async function readDoc() {
  let raw = null;
  try {
    raw = await readText(HISTORY_DIR, HISTORY_NAME);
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
    notice = 'Your reading history could not be opened. Nothing in your library was changed, and the unreadable history file was left untouched.';
    return defaultDoc();
  }
  if (!String(raw).trim()) {
    corrupt = false;
    notice = '';
    return defaultDoc();
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    corrupt = true;
    notice = 'Your saved reading history could not be read. Your books and marks are unchanged, and the unreadable history file was left untouched.';
    return defaultDoc();
  }
  if (!parsed || typeof parsed !== 'object' || (parsed.format && parsed.format !== HISTORY_FORMAT)) {
    corrupt = true;
    notice = 'Your saved reading history had an unknown shape. Your books and marks are unchanged, and the unreadable history file was left untouched.';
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

export async function loadHistory() {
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

export function historyReady() {
  return loaded;
}

export function isHistoryCorrupt() {
  return corrupt;
}

export function historyNotice() {
  return notice;
}

export function historyDocument() {
  return clone(doc);
}

export function exportHistory() {
  return clone(doc);
}

/** Normalise an arbitrary history document (preview/import/undo). */
export function normaliseHistoryDocument(raw) {
  return normaliseDoc(raw);
}

export async function replaceHistoryDocument(next, opts = {}) {
  await loadHistory();
  const clean = normaliseDoc(next);
  const previous = doc;
  const result = await persistImmediate(clean, { rollback: Boolean(opts.rollback) }).catch(() => ({ ok: false }));
  if (!result.ok) {
    doc = previous;
    return { ok: false, message: 'Reading history could not be saved on this device, so the previous history was kept.' };
  }
  if (!opts.silent) emit('gutter:history-changed', { source: 'replace' });
  return { ok: true };
}

export async function startFreshHistory() {
  await loadHistory();
  const fresh = defaultDoc();
  fresh.started_at = nowIso();
  const result = await persistImmediate(fresh, { rollback: true });
  if (!result.ok) return result;
  corrupt = false;
  notice = '';
  emit('gutter:history-changed', { source: 'fresh' });
  return { ok: true, message: 'Started a fresh reading history from today.' };
}

export async function setGoal(minutesPerDay) {
  await loadHistory();
  const next = clone(doc);
  if (minutesPerDay == null || minutesPerDay === '') {
    next.goal = { minutesPerDay: null };
  } else {
    const n = Number(minutesPerDay);
    if (!Number.isFinite(n) || n < 1 || n > 1440 || Math.round(n) !== n) {
      return { ok: false, field: 'goal', message: 'Choose a daily goal between 1 and 1440 minutes.' };
    }
    next.goal = { minutesPerDay: n };
  }
  const result = await persistImmediate(next, { rollback: true });
  if (!result.ok) return result;
  return {
    ok: true,
    message: next.goal.minutesPerDay ? `Daily goal set to ${next.goal.minutesPerDay} minutes.` : 'Daily goal cleared.',
  };
}

// ----------------------------------------------------------- time utilities

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function dayKeyFromMs(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function dayKeyFromDate(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) return dayKeyFromMs(Date.now());
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function parseDayKey(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

export function dayStartMs(key) {
  const p = parseDayKey(key);
  if (!p) return NaN;
  return new Date(p.y, p.m - 1, p.d).getTime();
}

export function addDaysToKey(key, delta) {
  const p = parseDayKey(key);
  if (!p) return key;
  const d = new Date(p.y, p.m - 1, p.d + delta);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function addMonthsToKey(key, delta) {
  const p = parseDayKey(key);
  if (!p) return key;
  const d = new Date(p.y, p.m - 1 + delta, 1);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-01`;
}

export function formatDayKeyLong(key) {
  const p = parseDayKey(key);
  if (!p) return '';
  const d = new Date(p.y, p.m - 1, p.d);
  try {
    return new Intl.DateTimeFormat('en', { day: 'numeric', month: 'long', year: 'numeric' }).format(d);
  } catch {
    return key;
  }
}

export function formatDuration(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n <= 0) return '0 min';
  if (n < 60 * 1000) {
    const sec = Math.max(1, Math.round(n / 1000));
    return `${sec} sec`;
  }
  const totalMin = Math.round(n / 60000);
  if (totalMin < 60) return `${totalMin} min`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

function splitSessionByDay(session, now) {
  const out = new Map();
  if (!session || session.kind === 'finish') return out;
  let startMs = Date.parse(session.started_at);
  let endMs = Date.parse(session.ended_at);
  let activeMs = Math.max(0, Number(session.active_ms) || 0);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return out;
  if (startMs > now + 5 * 60 * 1000) return out;
  if (endMs > now + 5 * 60 * 1000) endMs = now;
  if (endMs < startMs) endMs = startMs;
  if (startMs > endMs) return out;
  const wall = endMs - startMs;
  if (activeMs > wall) activeMs = wall;
  if (activeMs <= 0) return out;
  if (wall === 0) {
    out.set(dayKeyFromMs(startMs), activeMs);
    return out;
  }
  const days = [];
  let cursor = dayStartMs(dayKeyFromMs(startMs));
  const lastKey = dayKeyFromMs(endMs);
  let guard = 0;
  while (guard < 4000) {
    guard += 1;
    const p = parseDayKey(dayKeyFromMs(cursor));
    if (!p) break;
    const next = new Date(p.y, p.m - 1, p.d + 1).getTime();
    const overlap = Math.max(0, Math.min(endMs, next) - Math.max(startMs, cursor));
    if (overlap > 0) days.push({ key: dayKeyFromMs(cursor), overlap });
    if (dayKeyFromMs(cursor) === lastKey) break;
    cursor = next;
  }
  if (!days.length) return out;
  let allocated = 0;
  for (let i = 0; i < days.length; i++) {
    const item = days[i];
    let share;
    if (i === days.length - 1) share = activeMs - allocated;
    else share = Math.round(activeMs * (item.overlap / wall));
    if (share < 0) share = 0;
    allocated += share;
    if (share > 0) out.set(item.key, (out.get(item.key) || 0) + share);
  }
  return out;
}

function cleanSessionsForDerive(docIn, now) {
  const sessions = [];
  for (const raw of Array.isArray(docIn && docIn.sessions) ? docIn.sessions : []) {
    const s = cleanSession(raw);
    if (!s) continue;
    const startMs = Date.parse(s.started_at);
    if (startMs > now + 5 * 60 * 1000) continue;
    sessions.push(s);
  }
  return sessions;
}

/** Derive every figure from the dated session records. */
export function deriveHistory(docIn, now = Date.now()) {
  const d = docIn && typeof docIn === 'object' ? docIn : defaultDoc();
  const sessions = cleanSessionsForDerive(d, now);
  const byDay = new Map();
  const readingSessions = sessions.filter((s) => s.kind === 'reading' && s.active_ms > 0);
  const finishEvents = sessions.filter((s) => s.kind === 'finish');
  let totalMs = 0;
  for (const s of readingSessions) {
    const parts = splitSessionByDay(s, now);
    for (const [key, ms] of parts) {
      if (ms <= 0) continue;
      totalMs += ms;
      let day = byDay.get(key);
      if (!day) {
        day = { key, ms: 0, books: new Map(), sessions: [] };
        byDay.set(key, day);
      }
      day.ms += ms;
      let book = day.books.get(s.sha256 || s.book_title || 'unknown');
      if (!book) {
        book = { sha: s.sha256 || '', title: s.book_title || 'Untitled', author: s.book_author || '', ms: 0 };
        day.books.set(s.sha256 || s.book_title || 'unknown', book);
      }
      book.ms += ms;
      day.sessions.push({ id: s.id, ms, sha: s.sha256 || '', title: s.book_title || '', author: s.book_author || '' });
    }
  }
  const readingDays = byDay.size;
  const todayKey = dayKeyFromMs(now);
  const todayMs = byDay.get(todayKey) ? byDay.get(todayKey).ms : 0;
  const qualifying = new Set([...byDay.entries()].filter(([, v]) => v.ms >= STREAK_MIN_MS).map(([k]) => k));
  // Current streak counts through yesterday when today has not qualified yet.
  let currentStreak = 0;
  let cursor = qualifying.has(todayKey) ? todayKey : addDaysToKey(todayKey, -1);
  let guard = 0;
  while (qualifying.has(cursor) && guard < 20000) {
    currentStreak += 1;
    cursor = addDaysToKey(cursor, -1);
    guard += 1;
  }
  // Longest streak: max run of consecutive qualifying local days.
  const sortedDays = [...qualifying].sort();
  let longestStreak = 0;
  let run = 0;
  let prevKey = '';
  for (const key of sortedDays) {
    if (prevKey && addDaysToKey(prevKey, 1) === key) run += 1;
    else run = 1;
    if (run > longestStreak) longestStreak = run;
    prevKey = key;
  }
  let startedAt = cleanIso(d.started_at);
  if (!startedAt) {
    const starts = readingSessions.map((s) => Date.parse(s.started_at)).filter(Number.isFinite);
    if (starts.length) startedAt = new Date(Math.min(...starts)).toISOString();
  }
  const startDay = startedAt ? dayKeyFromMs(Date.parse(startedAt)) : '';
  const goalMinutes =
    d.goal && Number.isFinite(Number(d.goal.minutesPerDay)) && Number(d.goal.minutesPerDay) >= 1
      ? Math.round(Number(d.goal.minutesPerDay))
      : null;
  const goalMetMs = goalMinutes ? goalMinutes * 60000 : 0;
  // Days met this week (Sunday-Saturday containing today).
  let daysMetThisWeek = 0;
  if (goalMetMs) {
    const todayP = parseDayKey(todayKey);
    const dow = new Date(todayP.y, todayP.m - 1, todayP.d).getDay();
    const weekStart = addDaysToKey(todayKey, -dow);
    for (let i = 0; i < 7; i++) {
      const key = addDaysToKey(weekStart, i);
      const day = byDay.get(key);
      if (day && day.ms >= goalMetMs) daysMetThisWeek += 1;
    }
  }
  return {
    started_at: startedAt,
    startDay,
    todayKey,
    goalMinutes,
    goalMetMs,
    todayMs,
    daysMetThisWeek,
    byDay,
    readingSessions,
    finishEvents,
    totalMs,
    readingDays,
    currentStreak,
    longestStreak,
    hasHistory: Boolean(readingSessions.length || finishEvents.length),
  };
}

export function periodBounds(kind, anchorKey) {
  const p = parseDayKey(anchorKey);
  if (!p) return null;
  const base = new Date(p.y, p.m - 1, p.d);
  if (kind === 'week') {
    const dow = base.getDay(); // 0 Sunday
    const startKey = addDaysToKey(anchorKey, -dow);
    const endKey = addDaysToKey(startKey, 6);
    const days = [];
    for (let i = 0; i < 7; i++) days.push(addDaysToKey(startKey, i));
    return { kind, startKey, endKey, days, anchorKey };
  }
  if (kind === 'month') {
    const first = new Date(p.y, p.m - 1, 1);
    const last = new Date(p.y, p.m, 0);
    const startKey = dayKeyFromDate(first);
    const endKey = dayKeyFromDate(last);
    const days = [];
    for (let d = 1; d <= last.getDate(); d++) days.push(`${p.y}-${pad2(p.m)}-${pad2(d)}`);
    return { kind, startKey, endKey, days, anchorKey, year: p.y, month: p.m };
  }
  const startKey = `${p.y}-01-01`;
  const endKey = `${p.y}-12-31`;
  return { kind: 'year', startKey, endKey, days: [], anchorKey, year: p.y };
}

export function shiftPeriod(kind, anchorKey, delta) {
  if (kind === 'week') return addDaysToKey(anchorKey, delta * 7);
  if (kind === 'month') return addMonthsToKey(anchorKey, delta);
  const p = parseDayKey(anchorKey);
  return `${p.y + delta}-01-01`;
}

export function computePeriod(derived, kind, anchorKey) {
  const bounds = periodBounds(kind, anchorKey);
  if (!bounds) return null;
  const startDay = derived.startDay || '';
  const todayKey = derived.todayKey;
  const beforeHistory = Boolean(startDay && bounds.endKey < startDay);
  const afterToday = bounds.startKey > todayKey;
  const days = [];
  if (kind === 'month') {
    for (const key of bounds.days) {
      const day = derived.byDay.get(key);
      const isBefore = Boolean(startDay && key < startDay);
      const isFuture = key > todayKey;
      days.push({
        key,
        ms: day ? day.ms : 0,
        beforeHistory: isBefore,
        future: isFuture,
        books: day
          ? [...day.books.values()].map((b) => ({ ...b })).sort((a, b) => b.ms - a.ms)
          : [],
      });
    }
  } else if (kind === 'week') {
    for (const key of bounds.days) {
      const day = derived.byDay.get(key);
      days.push({
        key,
        ms: day ? day.ms : 0,
        beforeHistory: Boolean(startDay && key < startDay),
        future: key > todayKey,
        books: day ? [...day.books.values()].map((b) => ({ ...b })).sort((a, b) => b.ms - a.ms) : [],
      });
    }
  } else {
    for (let m = 1; m <= 12; m++) {
      const startMs = new Date(bounds.year, m - 1, 1).getTime();
      const endMs = new Date(bounds.year, m, 1).getTime();
      let ms = 0;
      let daysRead = 0;
      for (const [key, day] of derived.byDay) {
        const t = dayStartMs(key);
        if (t >= startMs && t < endMs) {
          ms += day.ms;
          daysRead += 1;
        }
      }
      const firstKey = `${bounds.year}-${pad2(m)}-01`;
      const lastDay = new Date(bounds.year, m, 0).getDate();
      const lastKey = `${bounds.year}-${pad2(m)}-${pad2(lastDay)}`;
      const beforeHistory = Boolean(startDay && lastKey < startDay);
      const future = firstKey > todayKey;
      days.push({ key: `${bounds.year}-${pad2(m)}`, month: m, ms, daysRead, beforeHistory, future });
    }
  }
  let totalMs = 0;
  let readingDays = 0;
  for (const [key, day] of derived.byDay) {
    if (key >= bounds.startKey && key <= bounds.endKey && (!startDay || key >= startDay)) {
      totalMs += day.ms;
      readingDays += 1;
    }
  }
  // Daily average over elapsed days inside the period (not before history,
  // not after today).
  const fromKey = startDay && startDay > bounds.startKey ? startDay : bounds.startKey;
  const toKey = todayKey < bounds.endKey ? todayKey : bounds.endKey;
  let elapsedDays = 0;
  if (fromKey <= toKey) {
    let cur = fromKey;
    let guard = 0;
    while (cur <= toKey && guard < 400) {
      elapsedDays += 1;
      cur = addDaysToKey(cur, 1);
      guard += 1;
    }
  }
  const dailyAverageMs = elapsedDays > 0 ? totalMs / elapsedDays : 0;
  let label = '';
  const p = parseDayKey(bounds.startKey);
  if (kind === 'week') {
    const s = parseDayKey(bounds.startKey);
    const e = parseDayKey(bounds.endKey);
    const fmt = (q) => {
      try {
        return new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short' }).format(new Date(q.y, q.m - 1, q.d));
      } catch {
        return `${q.d}/${q.m}`;
      }
    };
    label = `${fmt(s)} to ${fmt(e)} ${e.y}`;
  } else if (kind === 'month') {
    try {
      label = new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric' }).format(new Date(p.y, p.m - 1, 1));
    } catch {
      label = `${p.m}/${p.y}`;
    }
  } else {
    label = String(p.y);
  }
  return {
    kind,
    bounds,
    label,
    totalMs,
    dailyAverageMs,
    elapsedDays,
    readingDays,
    beforeHistory,
    afterToday,
    allDays: days,
  };
}

export function computeYear(derived, year, now = Date.now()) {
  const y = Number(year);
  let totalMs = 0;
  let daysRead = 0;
  const monthSet = new Set();
  for (const [key, day] of derived.byDay) {
    const p = parseDayKey(key);
    if (!p || p.y !== y) continue;
    totalMs += day.ms;
    daysRead += 1;
    monthSet.add(p.m);
  }
  const months = [];
  for (let m = 1; m <= 12; m++) {
    const firstKey = `${y}-${pad2(m)}-01`;
    const lastDay = new Date(y, m, 0).getDate();
    const lastKey = `${y}-${pad2(m)}-${pad2(lastDay)}`;
    let ms = 0;
    let days = 0;
    for (const [key, day] of derived.byDay) {
      const p = parseDayKey(key);
      if (p && p.y === y && p.m === m) {
        ms += day.ms;
        days += 1;
      }
    }
    months.push({
      month: m,
      key: `${y}-${pad2(m)}`,
      ms,
      days,
      beforeHistory: Boolean(derived.startDay && lastKey < derived.startDay),
      future: firstKey > derived.todayKey,
    });
  }
  const finishes = derived.finishEvents
    .filter((s) => {
      const p = parseDayKey(dayKeyFromMs(Date.parse(s.started_at)));
      return p && p.y === y;
    })
    .map((s) => ({
      dateKey: dayKeyFromMs(Date.parse(s.started_at)),
      title: s.book_title || 'Untitled',
      author: s.book_author || '',
      sha: s.sha256 || '',
    }))
    .sort((a, b) => a.dateKey.localeCompare(b.dateKey));
  const bookMs = new Map();
  for (const [key, day] of derived.byDay) {
    const p = parseDayKey(key);
    if (!p || p.y !== y) continue;
    for (const book of day.books.values()) {
      const id = book.sha || book.title;
      const existing = bookMs.get(id) || { sha: book.sha || '', title: book.title || 'Untitled', author: book.author || '', ms: 0 };
      existing.ms += book.ms;
      if (book.title && (!existing.title || existing.title === 'Untitled')) existing.title = book.title;
      bookMs.set(id, existing);
    }
  }
  const topBooks = [...bookMs.values()].sort((a, b) => b.ms - a.ms).slice(0, 8);
  return {
    year: y,
    totalMs,
    daysRead,
    monthsRead: monthSet.size,
    months,
    finishes,
    topBooks,
    hasHistory: totalMs > 0 || finishes.length > 0,
  };
}

/** Read saved annotation `created` timestamps defensively (read-only). */
export function yearMarksAdded(rows, year) {
  const counts = new Map();
  let sawCreated = false;
  for (const row of Array.isArray(rows) ? rows : []) {
    for (const ann of Array.isArray(row && row.annotations) ? row.annotations : []) {
      if (!ann || typeof ann !== 'object') continue;
      const created = ann.created || (ann.locator && ann.locator.created);
      if (typeof created !== 'string' || !created.trim()) continue;
      const ms = Date.parse(created);
      if (!Number.isFinite(ms)) continue;
      sawCreated = true;
      const p = parseDayKey(dayKeyFromMs(ms));
      if (p && p.y === Number(year)) counts.set(Number(year), (counts.get(Number(year)) || 0) + 1);
    }
  }
  if (!sawCreated) return null;
  return counts.get(Number(year)) || 0;
}

// --------------------------------------------------------------- tracking

function newId(prefix) {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

function ensureActiveRecord() {
  if (!active) return null;
  return doc.sessions.find((s) => s.id === active.sessionId) || null;
}

function addActiveTime(now) {
  if (!active) return 0;
  const record = ensureActiveRecord();
  if (!record) return 0;
  if (active.hidden) {
    active.lastTick = now;
    return 0;
  }
  const prev = active.lastTick;
  if (!Number.isFinite(prev) || now <= prev) {
    active.lastTick = now;
    return 0;
  }
  const sinceActivity = now - active.lastActivity;
  let end = now;
  if (sinceActivity > IDLE_CAP_MS) {
    // Count only up to the idle deadline (never across an idle gap).
    end = Math.min(now, active.lastActivity + IDLE_CAP_MS);
  }
  if (end < prev) end = prev;
  let add = end - prev;
  if (add > MAX_HEARTBEAT_MS) add = MAX_HEARTBEAT_MS;
  if (add > 0) {
    record.active_ms = Math.min(MAX_SESSION_MS, (record.active_ms || 0) + add);
    record.ended_at = new Date(now).toISOString();
  }
  active.lastTick = now;
  return add;
}

export async function startSession(info = {}) {
  await loadHistory();
  await endSession();
  if (corrupt) return null;
  const now = Date.now();
  const sha = typeof info.sha === 'string' && SHA_RE.test(info.sha) ? info.sha : '';
  if (!sha) return null;
  const iso = new Date(now).toISOString();
  if (!doc.started_at) doc.started_at = iso;
  const session = {
    id: newId('ses'),
    kind: 'reading',
    sha256: sha,
    book_title: String(info.title || '').slice(0, 400),
    book_author: String(info.author || '').slice(0, 400),
    started_at: iso,
    ended_at: iso,
    active_ms: 0,
    start_percent: cleanPercent(info.percent),
    end_percent: cleanPercent(info.percent),
  };
  doc.sessions.push(session);
  const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
  active = {
    sessionId: session.id,
    sha,
    lastTick: now,
    lastActivity: now,
    hidden,
  };
  schedulePersist(40);
  return session.id;
}

export function touchActivity(now = Date.now()) {
  if (!active) return;
  const wasIdle = now - active.lastActivity > IDLE_CAP_MS;
  active.lastActivity = now;
  if (wasIdle) active.lastTick = now;
}

export function noteProgress(percent) {
  if (!active) return;
  const record = ensureActiveRecord();
  if (!record) return;
  const clean = cleanPercent(percent);
  if (clean != null) record.end_percent = clean;
}

export function tick(now = Date.now()) {
  if (!active || !loaded || corrupt) return 0;
  let add = 0;
  if (!active.hidden) add = addActiveTime(now);
  else active.lastTick = now;
  if (add > 0) schedulePersist(120);
  return add;
}

export async function endSession(now = Date.now()) {
  if (!active) return;
  if (!active.hidden) addActiveTime(now);
  active = null;
  if (!corrupt) {
    schedulePersist(20);
    await flushHistory();
  }
}

export function pauseTrackingForHidden(now = Date.now()) {
  if (!active) return;
  if (!active.hidden) {
    addActiveTime(now);
    active.hidden = true;
  }
  active.lastTick = now;
  if (!corrupt) schedulePersist(20);
}

export function resumeTrackingFromHidden(now = Date.now()) {
  if (!active) return;
  active.hidden = false;
  active.lastTick = now;
  active.lastActivity = now;
}

export async function recordFinish(info = {}) {
  await loadHistory();
  if (corrupt) return;
  const sha = typeof info.sha === 'string' && SHA_RE.test(info.sha) ? info.sha : '';
  const now = Date.now();
  const iso = new Date(now).toISOString();
  if (!doc.started_at) doc.started_at = iso;
  doc.sessions.push({
    id: newId('fin'),
    kind: 'finish',
    sha256: sha,
    book_title: String(info.title || '').slice(0, 400),
    book_author: String(info.author || '').slice(0, 400),
    started_at: iso,
    ended_at: iso,
    active_ms: 0,
    start_percent: null,
    end_percent: null,
  });
  await persistImmediate(doc, { rollback: false });
}

export function initHistoryTracking() {
  if (trackingBound || typeof window === 'undefined') return;
  trackingBound = true;
  const activityEvents = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll'];
  for (const name of activityEvents) {
    document.addEventListener(name, () => touchActivity(), { passive: true, capture: true });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') pauseTrackingForHidden();
    else resumeTrackingFromHidden();
  });
  window.addEventListener('pagehide', () => {
    if (!active) return;
    if (!active.hidden) addActiveTime(Date.now());
    active = null;
    void flushHistory();
  });
  window.addEventListener('beforeunload', () => {
    if (!active) return;
    if (!active.hidden) addActiveTime(Date.now());
  });
  heartbeatTimer = setInterval(() => tick(), HEARTBEAT_MS);
  if (heartbeatTimer && typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
}

// ------------------------------------------------------------- merge/import

export function mergeHistoryDocuments(localInput, incomingInput, opts = {}) {
  const local = normaliseDoc(localInput || defaultDoc());
  const incoming = normaliseDoc(incomingInput || defaultDoc());
  const mode = opts.mode === 'keep-local' ? 'keep-local' : 'merge';
  const stats = {
    incomingSessions: incoming.sessions.length,
    newSessions: 0,
    overlapping: 0,
    extendedEarlier: false,
    earliestBefore: local.started_at || '',
    earliestAfter: local.started_at || '',
  };
  if (mode === 'keep-local' || !incoming.sessions.length) {
    return { doc: local, stats, changed: false };
  }
  const byId = new Map(local.sessions.map((s) => [s.id, { ...s }]));
  let changed = false;
  for (const s of incoming.sessions) {
    const existing = byId.get(s.id);
    if (!existing) {
      byId.set(s.id, { ...s });
      stats.newSessions += 1;
      changed = true;
    } else {
      stats.overlapping += 1;
      // Same stable id: keep a deterministic superset without double counting.
      const better =
        s.active_ms > existing.active_ms ||
        (s.active_ms === existing.active_ms && Date.parse(s.ended_at) > Date.parse(existing.ended_at));
      if (better) {
        byId.set(s.id, { ...s });
        changed = true;
      }
    }
  }
  const sessions = [...byId.values()].sort((a, b) => {
    const ta = Date.parse(a.started_at);
    const tb = Date.parse(b.started_at);
    if (ta !== tb) return ta - tb;
    return a.id.localeCompare(b.id);
  });
  let startedAt = local.started_at ? Date.parse(local.started_at) : NaN;
  const incomingStart = incoming.started_at ? Date.parse(incoming.started_at) : NaN;
  if (Number.isFinite(incomingStart) && (!Number.isFinite(startedAt) || incomingStart < startedAt)) {
    startedAt = incomingStart;
  }
  const sessionStarts = sessions.map((s) => Date.parse(s.started_at)).filter(Number.isFinite);
  if (sessionStarts.length) {
    const min = Math.min(...sessionStarts);
    if (!Number.isFinite(startedAt) || min < startedAt) startedAt = min;
  }
  const next = {
    format: HISTORY_FORMAT,
    version: 1,
    started_at: Number.isFinite(startedAt) ? new Date(startedAt).toISOString() : '',
    goal: local.goal.minutesPerDay
      ? { ...local.goal }
      : incoming.goal.minutesPerDay
        ? { ...incoming.goal }
        : { minutesPerDay: null },
    sessions,
    updated_at: local.updated_at || '',
  };
  stats.earliestAfter = next.started_at;
  stats.extendedEarlier = Boolean(
    next.started_at &&
      (!local.started_at ||
        dayKeyFromMs(Date.parse(next.started_at)) < dayKeyFromMs(Date.parse(local.started_at)))
  );
  const changedFinal =
    changed ||
    next.started_at !== local.started_at ||
    JSON.stringify(next.goal) !== JSON.stringify(local.goal);
  return { doc: next, stats, changed: changedFinal };
}

export default {
  loadHistory,
  deriveHistory,
  startSession,
  endSession,
  flushHistory,
};
