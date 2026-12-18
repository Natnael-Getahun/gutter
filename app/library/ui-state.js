// Small owned UI preferences document (e.g. recently chosen Quick find items).
// Kept separate from organisation/state.json so typing in Quick find never
// rewrites the library's organisation record.

import { readText, writeTextAtomic } from '../../packages/store/opfs-store.js';

const DIR = 'ui';
const NAME = 'state.json';
const FORMAT = 'gutter-ui/1';

let state = null;
let loading = null;
let saveTimer = null;
let futureDoc = false;
let saveChain = Promise.resolve();

const SCHEMA_VERSION = 2;
const UI_DOC_KEYS = new Set(['format', 'version', 'schema_version', 'recent']);
const UI_RECENT_KEYS = new Set(['kind', 'id', 'label', 'at']);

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

function empty() {
  return { format: FORMAT, version: 1, schema_version: SCHEMA_VERSION, recent: [] };
}

function clean(parsed) {
  const out = empty();
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || (parsed.format && parsed.format !== FORMAT)) return out;
  if (parsed.version !== undefined) out.version = cloneExtra(parsed.version);
  out.schema_version = SCHEMA_VERSION;
  if (Array.isArray(parsed.recent)) {
    for (const item of parsed.recent) {
      if (!item || typeof item !== 'object') continue;
      const kind = ['book', 'mark', 'collection', 'view', 'action'].includes(item.kind) ? item.kind : '';
      const id = typeof item.id === 'string' ? item.id.slice(0, 160) : '';
      if (!kind || !id) continue;
      const cleaned = { kind, id, label: typeof item.label === 'string' ? item.label.slice(0, 160) : '', at: typeof item.at === 'string' ? item.at : '' };
      out.recent.push(copyExtras(cleaned, item, UI_RECENT_KEYS));
      if (out.recent.length >= 8) break;
    }
  }
  copyExtras(out, parsed, UI_DOC_KEYS);
  return out;
}

export async function loadUiState() {
  if (state) return state;
  if (!loading) {
    loading = (async () => {
      let raw = null;
      try {
        raw = await readText(DIR, NAME);
      } catch {
        raw = null;
      }
      if (!raw) state = empty();
      else {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && Number.isFinite(Number(parsed.schema_version)) && Number(parsed.schema_version) > 2) {
            futureDoc = true;
            state = empty();
          } else {
            state = clean(parsed);
          }
        } catch {
          state = empty();
        }
      }
      return state;
    })();
  }
  return loading;
}

export function uiState() {
  return state || empty();
}

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (futureDoc) return;
    saveChain = saveChain
      .catch(() => {})
      .then(() => writeTextAtomic(DIR, NAME, JSON.stringify(state || empty())))
      .catch(() => {});
  }, 250);
}

export function rememberRecent(item) {
  if (!item || !item.kind || !item.id) return;
  const doc = state || empty();
  state = doc;
  const next = doc.recent.filter((r) => !(r.kind === item.kind && r.id === item.id));
  next.unshift({
    kind: item.kind,
    id: String(item.id).slice(0, 160),
    label: String(item.label || '').slice(0, 160),
    at: new Date().toISOString(),
  });
  doc.recent = next.slice(0, 8);
  scheduleSave();
}
