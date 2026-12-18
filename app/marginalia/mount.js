// The marginalia mount.
//
// The note surface is a separate layer, never a change to the book's DOM.  It
// reads the anchor controller's painted overlay boxes (already in the strip's
// coordinate space), sorts the visible marks into the printed order, and lays
// the notes out as one greedy stack in the outer margin: each note sits at its
// own line unless the note above would touch it, in which case it is pushed
// down by the fixed 6 px gap.  The last visible text line is the horizon: a
// note that would pass it becomes an ordered end-of-lane marker instead of
// being drawn over the text.  The text column is never asked to make room.
//
// On a phone the same marks become edge ticks and a tap opens a small
// non-modal card.  A carried note whose passage could not be placed is never
// drawn at a guessed line: it becomes a status marker in the lane.

import { NoteStore, liveNotesFrom, mergeNoteList } from '../../packages/marginalia/store.js';
import { showSaveNotice, clearSaveNotice } from '../../packages/marginalia/save-notice.js';
import { openSync } from '../../packages/sync/index.js';
import { readBytes } from '../../packages/store/opfs-store.js';
import {
  MIN_NOTE_WIDTH,
  PHONE_QUERY,
  STACK_GAP,
  MARKER_GAP,
  NOTE_LINE_HEIGHT,
  LEADER_INSET,
  LEADER_GAP,
  TOP_REACH,
  BOTTOM_REACH,
  MAX_SIDE_DRIFT,
  MAX_X_DRIFT,
  VIEWPORT_INSET,
  alignedTopFor,
  anchorBox,
  cardPlacement,
  laneFor,
  markerRect,
  marginRegions,
  sideDistances,
  orderSides,
  collisionFree,
  placeVertical,
  placeHorizontal,
  geometryTarget,
  normalizeGeometryFromRect,
  resolveLanePlacement,
  NOTE_CAP_RATIO,
} from '../../packages/marginalia/geometry.js';
import {
  COLOURS,
  COLOUR_PALETTE,
  STYLE_LABEL,
  effectiveColour,
  effectiveStyle,
} from '../../packages/anchors/model.js';

const LAYER_ATTR = 'data-marginalia-layer';
const CSS_ID = 'gutter-marginalia-css';

const NOTE_CSS = `
[${LAYER_ATTR}]{position:fixed;inset:0;z-index:5;pointer-events:none;overflow:visible}
[data-marginal-note]{position:absolute;box-sizing:border-box;margin:0;padding:0 0 0 14px;
  max-height:45vh;overflow-y:auto;overflow-x:hidden;
  font-family:'Literata','Iowan Old Style','Palatino Linotype',Palatino,Georgia,serif;
  font-size:12px;line-height:1.5;font-weight:400;font-style:italic;color:var(--muted);
  text-align:left;white-space:pre-wrap;overflow-wrap:break-word;hyphens:auto;pointer-events:auto;cursor:pointer}
[data-marginal-note][data-note-open]{color:var(--ink)}
[data-marginal-note]:focus-visible{outline:2px solid var(--accent);outline-offset:2px;color:var(--ink)}
[data-marginal-note][data-note-dragging]{opacity:0.82;cursor:grabbing;z-index:6}
[data-note-drag-handle]{position:absolute;left:0;top:1px;width:12px;height:18px;box-sizing:border-box;
  cursor:grab;touch-action:none;pointer-events:auto;color:var(--muted);opacity:0.45;
  background-image:radial-gradient(circle,currentColor 1px,transparent 1.2px);background-size:4px 4px}
[data-marginal-note]:hover [data-note-drag-handle],[data-marginal-note]:focus-within [data-note-drag-handle],
[data-marginal-note][data-note-dragging] [data-note-drag-handle]{opacity:0.95}
[data-note-leader]{position:absolute;height:1px;
  background:color-mix(in srgb,var(--ink) 34%,transparent);pointer-events:none}
[data-note-overflow-marker],[data-note-status-marker]{position:absolute;box-sizing:border-box;margin:0;padding:0;
  background:transparent;border:0;cursor:pointer;pointer-events:auto;
  font-family:'Literata','Iowan Old Style','Palatino Linotype',Palatino,Georgia,serif;
  font-size:12px;line-height:1.5;font-style:italic;color:var(--muted);text-align:left;
  white-space:normal;overflow-wrap:break-word}
[data-note-overflow-marker]::before{content:'\\203A\\00a0';color:var(--muted)}
[data-note-status-marker]{color:var(--ink)}
[data-note-status-marker]::before{content:'\\21ba\\00a0';color:var(--accent)}
[data-note-overflow-marker]:focus-visible,[data-note-status-marker]:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
[data-note-review-quote]{display:block;margin:0 0 6px;font-style:italic;white-space:pre-wrap}
[data-note-review-reason]{display:block;margin:0 0 4px;font-size:12px;font-style:normal;color:var(--muted);white-space:pre-wrap}
[data-note-marker]{position:absolute;box-sizing:border-box;width:44px;height:44px;min-height:44px;margin:0;padding:0;
  background:none;border:0;color:var(--muted);font:inherit;cursor:pointer;pointer-events:auto;
  touch-action:manipulation}
[data-note-marker]::before{content:'';display:block;width:5px;height:5px;margin:0;position:absolute;left:76%;top:50%;
  transform:translate(-50%,-50%);background:currentColor;border-radius:50%}
[data-note-marker]:focus-visible{outline:1px solid var(--accent);outline-offset:2px}
[data-note-card]{position:fixed;box-sizing:border-box;left:0;right:0;margin:0;padding:16px;
  background:var(--card);color:var(--ink);border:1px solid var(--rule);border-radius:0;box-shadow:none;
  font-family:'Literata','Iowan Old Style','Palatino Linotype',Palatino,Georgia,serif;
  font-size:13px;line-height:1.5;font-style:italic;white-space:pre-wrap;overflow-wrap:break-word;
  overflow-x:hidden;overflow-y:auto;pointer-events:auto;z-index:7;text-align:left}
[data-note-card][data-note-edge="top"]{border-top:0;border-bottom:1px solid var(--rule)}
[data-note-current]{white-space:pre-wrap}
[data-note-actions]{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px;padding-top:8px;
  border-top:1px solid var(--rule)}
[data-note-actions] button{flex:0 0 auto;margin:0;padding:0 4px;min-height:36px;
  background:transparent;border:0;border-radius:0;box-shadow:none;color:var(--muted);
  font-family:'Literata','Iowan Old Style','Palatino Linotype',Palatino,Georgia,serif;
  font-size:12px;font-style:normal;line-height:1.3;text-align:left;cursor:pointer}
[data-note-actions] button:hover{color:var(--ink)}
[data-note-actions] button:focus-visible{outline:2px solid var(--accent);outline-offset:2px;color:var(--ink)}
[data-note-mark-tools]{display:flex;flex-wrap:wrap;gap:4px;align-items:center;margin-top:8px;padding-top:8px;
  border-top:1px solid var(--rule)}
[data-note-mark-tools] button{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;
  width:32px;height:32px;min-width:32px;min-height:32px;margin:0;padding:0;background:transparent;
  border:1px solid transparent;border-radius:50%;cursor:pointer;color:var(--muted);font:inherit;font-size:11px}
[data-note-mark-tools] button[data-note-card-colour] span{display:block;width:16px;height:16px;border-radius:50%;
  border:1px solid rgba(0,0,0,0.18)}
[data-note-mark-tools] button[aria-pressed="true"]{border-color:var(--accent);color:var(--ink)}
[data-note-mark-tools] button[data-note-card-style]{width:auto;padding:0 6px;border-radius:4px;border-color:var(--rule)}
[data-note-editor-wrap]{position:fixed;z-index:8;box-sizing:border-box;background:var(--card);
  color:var(--ink);border:1px solid var(--rule);border-radius:0;box-shadow:none;padding:8px;
  font-family:'Literata','Iowan Old Style','Palatino Linotype',Palatino,Georgia,serif;
  font-size:13px;line-height:1.5;font-style:normal;pointer-events:auto}
[data-note-editor-wrap][hidden]{display:none!important}
[data-note-editor]{display:block;width:100%;box-sizing:border-box;min-height:72px;margin:0;
  padding:8px;background:var(--paper);color:var(--ink);border:1px solid var(--rule);border-radius:0;
  font-family:'Literata','Iowan Old Style','Palatino Linotype',Palatino,Georgia,serif;
  font-size:13px;line-height:1.5;font-style:normal;resize:none}
[data-note-editor]:focus,[data-note-editor]:focus-visible{outline:2px solid var(--accent);outline-offset:-2px;border-color:var(--accent)}
[data-note-editor-actions]{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px;justify-content:flex-end}
[data-note-editor-actions] button{flex:0 0 auto;margin:0;padding:0 8px;min-height:36px;
  background:transparent;border:0;border-radius:0;box-shadow:none;color:var(--muted);
  font-family:'Literata','Iowan Old Style','Palatino Linotype',Palatino,Georgia,serif;
  font-size:12px;font-style:normal;line-height:1.3;cursor:pointer}
[data-note-editor-actions] button:hover{color:var(--ink)}
[data-note-editor-actions] button:focus-visible{outline:2px solid var(--accent);outline-offset:2px;color:var(--ink)}
[data-note-conflict]{display:block;margin:4px 0 0;padding:4px 0 0;border-top:1px solid var(--rule);
  color:var(--muted)}
[data-conflict-text]{display:block;white-space:pre-wrap}
[data-note-conflict-resolve]{display:inline-block;margin:3px 0 0;padding:1px 6px;min-height:0;
  background:transparent;border:1px solid var(--rule);border-radius:2px;color:var(--accent);
  font:inherit;font-size:12px;line-height:1.4;font-style:normal;cursor:pointer;pointer-events:auto}
[data-note-conflict-resolve]:hover{border-color:var(--accent)}
[data-note-card] [data-note-conflict]{font-size:12px}
@media (max-width:780px){
  [data-note-card]{left:0;right:0;padding:16px;border:0;border-top:1px solid var(--rule);border-radius:0}
  [data-note-card][data-note-edge="top"]{border-top:0;border-bottom:1px solid var(--rule)}
  [data-note-card][data-note-edge="bottom"]{border-top:1px solid var(--rule);border-bottom:0}
  [data-note-editor-wrap]{left:0;right:0;bottom:0;top:auto;width:auto;max-height:80vh;overflow-y:auto;
    border:0;border-top:1px solid var(--rule);border-radius:0;padding:16px}
  [data-note-actions] button,[data-note-editor-actions] button{min-height:44px;min-width:44px}
  [data-note-mark-tools] button{width:44px;height:44px;min-width:44px;min-height:44px}
  [data-note-mark-tools] button[data-note-card-style]{width:auto;min-width:44px}
}
`;

function injectCss() {
  if (typeof document === 'undefined') return;
  if (document.getElementById(CSS_ID)) return;
  const style = document.createElement('style');
  style.id = CSS_ID;
  style.textContent = NOTE_CSS;
  (document.head || document.documentElement).append(style);
}

function raf2() {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame !== 'function') {
      resolve();
      return;
    }
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

function nowIso() {
  return new Date().toISOString();
}

function newNoteId() {
  return `note-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function isPhone() {
  try {
    return window.matchMedia(PHONE_QUERY).matches;
  } catch {
    return window.innerWidth <= 640;
  }
}

function copyNote(note) {
  return { id: note.id, annotationId: note.annotation_id, text: note.text };
}

function entryFor(entries, annotationId) {
  for (const entry of entries) if (entry && entry.id === annotationId) return entry;
  return null;
}

/**
 * The bottom of the last visible line box: the horizon.  Measured from the
 * page's own words, exactly as the page reports them, so a note and the
 * measurement agree about where the text ends.  Words of other columns are
 * outside the clip and are skipped; a line clipped at the block's edge keeps
 * its full line box, again matching the page.
 */
/**
 * Every rendered reading-text line box inside the clip, measured from the
 * page's own text nodes exactly as the page reports them.  Phone markers and
 * edge cards use these boxes so their hit areas and cards never paint over a
 * word, even when the page text wraps to full-width lines.
 */
function readingLineBoxes(textEl, clip) {
  const boxes = [];
  if (!textEl || !clip) return boxes;
  let walker;
  try {
    walker = document.createTreeWalker(textEl, NodeFilter.SHOW_TEXT);
  } catch {
    return boxes;
  }
  let node;
  while ((node = walker.nextNode())) {
    if (!node.textContent || !node.textContent.trim()) continue;
    const range = document.createRange();
    try {
      range.selectNodeContents(node);
    } catch {
      continue;
    }
    let rects;
    try {
      rects = range.getClientRects();
    } catch {
      continue;
    }
    for (const r of rects) {
      if (!(r.width > 0.5) || !(r.height > 0.5)) continue;
      const left = Math.max(r.left, clip.left);
      const top = Math.max(r.top, clip.top);
      const right = Math.min(r.right, clip.right);
      const bottom = Math.min(r.bottom, clip.bottom);
      if (right - left <= 0.5 || bottom - top <= 0.5) continue;
      boxes.push({ left, top, right, bottom, width: right - left, height: bottom - top });
    }
  }
  return boxes;
}

function horizonBottom(textEl, clip) {
  if (!textEl) return null;
  let bottom = null;
  for (const p of textEl.querySelectorAll('p')) {
    const node = p.firstChild;
    if (!node || node.nodeType !== 3) continue;
    const raw = node.data;
    const re = /\S+/g;
    let m;
    while ((m = re.exec(raw))) {
      const range = document.createRange();
      range.setStart(node, m.index);
      range.setEnd(node, m.index + m[0].length);
      let rects;
      try {
        rects = range.getClientRects();
      } catch {
        continue;
      }
      for (const b of rects) {
        if (!(b.width > 0.5) || !(b.height > 0.5)) continue;
        if (b.bottom < clip.top || b.top > clip.bottom) continue;
        if (b.right <= clip.left || b.left >= clip.right) continue;
        bottom = bottom == null ? b.bottom : Math.max(bottom, b.bottom);
      }
    }
  }
  return bottom;
}

export function mountMarginalia({ controller, hooks }) {
  const store = new NoteStore();
  const loading = store.load().catch(() => {});
  loading
    .then(() => {
      try {
        paint();
        refreshNotebook();
        if (typeof setTimeout === 'function') {
          setTimeout(() => {
            try {
              paint();
            } catch {
              /* ignore */
            }
          }, 120);
        }
      } catch {
        /* the next layout hook paints when the page is ready */
      }
    })
    .catch(() => {});
  const H = hooks || {};
  const C = controller || {};

  // ------------------------------------------------------------ sync wire
  //
  // With a transport injected the mount owns one revision contract: the note
  // document merges the ledger's visible note leaves on restore and after every
  // pull, exactly one paint follows a merge that changed anything, and a
  // person's save writes the document (and emits its own op) without pulling.
  let pulls = 0;
  let applies = 0;
  let saves = 0;
  let paints = 0;
  let mergePaints = 0;
  let revision = 0;
  let engine = null;
  try {
    if (typeof window !== 'undefined' && window.__gutterSyncInjectedEngine) engine = window.__gutterSyncInjectedEngine;
  } catch {
    /* windowless */
  }
  let witnessMap = new Map();
  let pendingLocal = Promise.resolve();

  let syncConfig = null;
  try {
    if (typeof window !== 'undefined') syncConfig = window.__gutterSyncConfig || null;
  } catch {
    syncConfig = null;
  }

  function isConflictId(id) {
    return String(id || '').startsWith('conflict:');
  }

  function queueLocal(task) {
    pendingLocal = pendingLocal
      .catch(() => {})
      .then(task)
      .catch(() => {});
    return pendingLocal;
  }

  // The engine's own state lives in OPFS; `marginalia/sync-state.json` is the
  // reference name.  The book cache is content-addressed beside it.
  function engineFileName(key) {
    if (key === 'sync/state.v1') return 'sync-state.json';
    return 'sync-' + String(key).replace(/[^a-z0-9]+/gi, '-');
  }

  async function readEngineFile(name) {
    try {
      return await readBytes('marginalia', name);
    } catch {
      return null;
    }
  }

  async function writeEngineFile(name, bytes) {
    const root = await navigator.storage.getDirectory();
    const d = await root.getDirectoryHandle('marginalia', { create: true });
    const fh = await d.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(bytes);
    await w.close();
  }

  function createEngineStore() {
    return {
      get: (key) => readEngineFile(engineFileName(key)),
      async put(key, bytes) {
        await writeEngineFile(engineFileName(key), bytes);
      },
      async delete(key) {
        try {
          const root = await navigator.storage.getDirectory();
          const d = await root.getDirectoryHandle('marginalia', { create: false });
          await d.removeEntry(engineFileName(key));
        } catch {
          /* an absent cache file is already deleted */
        }
      },
    };
  }

  // Every ledger listing the engine makes is counted; this is the `pulls`
  // counter the contract names.
  function countedLedger(remote) {
    if (!remote) return null;
    return {
      head: () => remote.head(),
      list: (prefix) => {
        pulls += 1;
        return remote.list(prefix);
      },
      read: (path) => remote.read(path),
      write: (path, bytes, opts) => remote.write(path, bytes, opts),
      remove: (path, opts) => remote.remove(path, opts),
    };
  }

  function noteIdOf(op) {
    return op && typeof op.note_id === 'string' ? op.note_id : '';
  }

  // Apply one batch of visible leaves.  `initial` is the document restore: it
  // always bumps the revision once and paints once, even when the ledger held
  // nothing, because the reader has now been told the device's state.
  async function mergeOps(ops, { initial = false } = {}) {
    const batch = Array.isArray(ops) ? ops : [];
    const before = JSON.stringify(store.notes);
    try {
      await store.applyRemote(batch);
    } catch {
      /* an unreadable batch is not a reason to stop reading */
    }
    let dropped = false;
    for (const op of batch) {
      if (op && op.resolve && noteIdOf(op)) {
        try {
          if (store.dropConflicts(noteIdOf(op))) dropped = true;
        } catch {
          /* ignore */
        }
      }
    }
    if (dropped) {
      try {
        await saveNotes({});
      } catch {
        /* the in-memory document is still the adjudicated one */
      }
    }
    const changed = JSON.stringify(store.notes) !== before;
    if (changed) {
      applies += 1;
      saves += 1;
    }
    if (initial) {
      revision += 1;
      if (changed) mergePaints += 1;
      paint();
    } else if (changed) {
      revision += 1;
      mergePaints += 1;
      paint();
    }
    return changed;
  }

  let syncReady = Promise.resolve();
  if (engine) {
    syncReady = (async () => {
      try {
        await store.load();
        const result = await engine.restore();
        await mergeOps((result && result.note_ops) || engine.noteOps(), { initial: true });
      } catch {
        /* the local note document still paints; the next pull can merge */
      }
    })();
  } else if (syncConfig && syncConfig.remote && syncConfig.remote.ledger) {
    const cfg = syncConfig;
    const ledger = countedLedger(cfg.remote.ledger);
    syncReady = (async () => {
      try {
        engine = await openSync({
          deviceId: String(cfg.deviceId || 'device'),
          store: createEngineStore(),
          remote: { ledger, books: cfg.remote.books || null },
        });
      } catch {
        engine = null;
        return;
      }
      try {
        await store.load();
        let ops = [];
        if (cfg.restore !== false) {
          const result = await engine.restore();
          ops = (result && result.note_ops) || engine.noteOps();
        } else {
          ops = engine.noteOps();
        }
        await mergeOps(ops, { initial: true });
      } catch {
        /* the local note document still paints; the next pull can merge */
      }
    })();
  }

  async function settleLocal() {
    try {
      await pendingLocal;
    } catch {
      /* the op that failed is not a reason to stop painting */
    }
  }

  async function syncNow() {
    try {
      await syncReady;
    } catch {
      /* fall through to the no-transport answer */
    }
    await settleLocal();
    if (!engine) return { pushed: 0, pulled: 0, conflicts: 0, note_ops: [] };
    const result = await engine.sync();
    await mergeOps(engine.noteOps());
    return {
      pushed: Number(result && result.pushed) || 0,
      pulled: Number(result && result.pulled) || 0,
      conflicts: Number(result && result.conflicts) || 0,
      note_ops: engine.noteOps(),
    };
  }

  async function restoreNow() {
    try {
      await syncReady;
    } catch {
      /* fall through */
    }
    await settleLocal();
    if (!engine) return false;
    await engine.restore();
    await mergeOps(engine.noteOps(), { initial: true });
    return true;
  }

  function deviceFromToken(token) {
    if (typeof token !== 'string') return '';
    const m = /^\d{12}\.([0-9a-f.]+)\.\d{8}$/.exec(token);
    if (!m) return '';
    const hex = m[1].replace(/\.+$/, '');
    let out = '';
    for (let i = 0; i + 4 <= hex.length; i += 4) {
      const code = parseInt(hex.slice(i, i + 4), 16);
      if (!Number.isFinite(code) || code === 0) break;
      out += String.fromCharCode(code);
    }
    return out;
  }

  function witnessFor(note) {
    const op = witnessMap.get(note.updated) || null;
    let device = op && op.device ? String(op.device) : deviceFromToken(note.updated);
    let time = '';
    if (op && Number.isFinite(op.at)) {
      try {
        time = new Date(op.at).toISOString();
      } catch {
        time = '';
      }
    }
    if (!time && typeof note.updated === 'string' && note.updated.includes('T')) time = note.updated;
    if (!time && typeof note.created === 'string' && note.created.includes('T')) time = note.created;
    return { device, time };
  }

  function groupNotes() {
    const by = new Map();
    const order = [];
    for (const note of store.notes) {
      const key = note.annotation_id;
      let group = by.get(key);
      if (!group) {
        group = { annotationId: key, primary: null, conflicts: [] };
        by.set(key, group);
        order.push(group);
      }
      if (isConflictId(note.id)) group.conflicts.push(note);
      else if (!group.primary) group.primary = note;
    }
    const out = [];
    for (const group of order) {
      if (!group.primary && group.conflicts.length) group.primary = group.conflicts.shift();
      if (group.primary) out.push(group);
    }
    return out;
  }

  function conflictSection(copy, primaryId) {
    const section = document.createElement('div');
    section.setAttribute('data-note-conflict', '');
    const witness = witnessFor(copy);
    if (witness.device) section.setAttribute('data-conflict-device', witness.device);
    if (witness.time) section.setAttribute('data-conflict-time', witness.time);
    const text = document.createElement('span');
    text.setAttribute('data-conflict-text', '');
    text.textContent = copy.text;
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('data-note-conflict-resolve', '');
    button.setAttribute('aria-label', `Make the ${witness.device || 'other'} reading current`);
    button.textContent = witness.device ? `Use the ${witness.device} reading` : 'Use this reading';
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      resolveConflictById(primaryId, copy.id);
    });
    section.append(text, button);
    return section;
  }

  function fillNoteContent(el, group) {
    const current = document.createElement('span');
    current.setAttribute('data-note-current', '');
    current.textContent = group.primary.text;
    el.append(current);
    el.setAttribute('data-note-conflict-count', String(group.conflicts.length));
    if (!group.conflicts.length) {
      el.removeAttribute('data-note-conflict-count');
      return;
    }
    const witness = witnessFor(group.primary);
    if (witness.device) el.setAttribute('data-note-current-device', witness.device);
    if (witness.time) el.setAttribute('data-note-current-time', witness.time);
    for (const copy of group.conflicts) el.append(conflictSection(copy, group.primary.id));
  }

  function emitCreate(note) {
    if (!engine) return;
    const id = note.id;
    const annotationId = note.annotation_id;
    const text = note.text;
    queueLocal(async () => {
      const result = await engine.addAnnotationNote({ annotation_id: annotationId, text, note_id: id });
      const record = store.notes.find((n) => n.id === id);
      if (record && result && result.updated) {
        record.updated = result.updated;
        saves += 1;
        await saveNotes({});
      }
    });
  }

  function emitEdit(note) {
    if (!engine) return;
    const id = note.id;
    const text = note.text;
    queueLocal(async () => {
      let result = null;
      try {
        result = await engine.editAnnotationNote(id, text);
      } catch {
        return;
      }
      const record = store.notes.find((n) => n.id === id);
      if (record && result && result.updated) {
        record.updated = result.updated;
        saves += 1;
        await saveNotes({});
      }
    });
  }

  // A deleted note travels as an existing-schema empty-text `note.set`
  // tombstone so a pull cannot resurrect it.  When the ledger has never seen
  // the note yet, the empty leaf is created with the same note id.
  function emitDelete(note) {
    if (!engine) return;
    const id = note.id;
    const annotationId = note.annotation_id;
    queueLocal(async () => {
      try {
        await engine.editAnnotationNote(id, '');
        return;
      } catch {
        /* the note has no ledger version yet; make the tombstone leaf */
      }
      try {
        await engine.addAnnotationNote({ annotation_id: annotationId, text: '', note_id: id });
      } catch {
        /* the local note is already gone; a later delete can retry */
      }
    });
  }

  function refreshNotebook() {
    try {
      const anchor = typeof window !== 'undefined' ? window.__gutterAnchor : null;
      if (anchor && typeof anchor.refreshNotebook === 'function') anchor.refreshNotebook();
    } catch {
      /* the Marks list, if open, refreshes on its next paint */
    }
  }

  function resolveConflictById(noteId, conflictId) {
    if (typeof noteId !== 'string' || typeof conflictId !== 'string') return false;
    let promoted = null;
    try {
      promoted = store.promoteConflict(noteId, conflictId);
    } catch {
      promoted = null;
    }
    if (!promoted) return false;
    const primary = store.notes.find((n) => n.id === noteId);
    const text = promoted.text;
    if (primary) primary.updated = nowIso();
    saves += 1;
    saveNotes({});
    if (engine) {
      queueLocal(async () => {
        const result = await engine.resolveAnnotationNote(noteId, text);
        const record = store.notes.find((n) => n.id === noteId);
        if (record && result && result.updated) {
          record.updated = result.updated;
          saves += 1;
          await saveNotes({});
        }
      });
    }
    paint();
    return true;
  }

  let layer = null;
  let editorWrap = null;
  let editorArea = null;
  let editorFor = null;
  let opened = null;
  let reviewFor = null;
  let overlayStatus = new Map();
  let actionSnapshot = null;

  injectCss();

  function root() {
    return (H.root && H.root()) || document.getElementById('reader') || document.body;
  }

  function ensureLayer() {
    if (layer && layer.isConnected) return layer;
    const parent = root();
    if (!parent) return null;
    layer = document.createElement('div');
    layer.setAttribute(LAYER_ATTR, '');
    parent.append(layer);
    return layer;
  }

  function clearLayer() {
    if (layer) layer.textContent = '';
  }

  function statusFor(annotationId) {
    return overlayStatus.get(annotationId) || 'exact';
  }

  function annotationExists(annotationId) {
    try {
      return (C.list ? C.list() : []).some((a) => a && a.id === annotationId);
    } catch {
      return false;
    }
  }

  function anchorFor(annotationId, entries) {
    let list = entries;
    if (!list) {
      try {
        list = C.overlays ? C.overlays() : [];
      } catch {
        list = [];
      }
    }
    const entry = entryFor(list, annotationId);
    if (!entry || !entry.painted) return null;
    const measure = H.measure ? Number(H.measure()) || 0 : 0;
    const page = H.page ? Number(H.page()) || 0 : 0;
    return anchorBox(entry.boxes, measure, page);
  }

  // ------------------------------------------------------- placement context

  function annotationFor(annotationId) {
    try {
      return (C.list ? C.list() : []).find((a) => a && a.id === annotationId) || null;
    } catch {
      return null;
    }
  }

  function annotationReason(annotationId) {
    try {
      const nb = C.notebook ? C.notebook() : null;
      const item = nb && Array.isArray(nb.items) ? nb.items.find((x) => x && x.id === annotationId) : null;
      return item && item.reason ? String(item.reason) : '';
    } catch {
      return '';
    }
  }

  function currentLayoutContext() {
    try {
      const clipEl = H.clip && H.clip();
      const surfaceEl = H.surface && H.surface();
      if (!clipEl || !surfaceEl) return null;
      const clip = clipEl.getBoundingClientRect();
      const surface = surfaceEl.getBoundingClientRect();
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      const regions = marginRegions(clip, surface, viewport);
      return { clip, surface, viewport, regions, clipEl, surfaceEl };
    } catch {
      return null;
    }
  }

  function placeLeaderForNote(annotationId, side, noteRect, clip) {
    if (!layer) return;
    const leader = layer.querySelector(`[data-note-leader][data-annotation-id="${CSS.escape(annotationId)}"]`);
    if (!leader) return;
    const anchorX = Number(leader.getAttribute('data-anchor-x'));
    const anchorY = Number(leader.getAttribute('data-anchor-y'));
    if (!Number.isFinite(anchorX) || !Number.isFinite(anchorY)) return;
    let x1;
    let y1;
    let x2;
    let y2;
    if (side === 'left' || side === 'right') {
      x1 = side === 'left' ? clip.left - LEADER_INSET : clip.right + LEADER_INSET;
      y1 = anchorY;
      x2 = side === 'left' ? noteRect.right : noteRect.left;
      y2 = noteRect.top + NOTE_LINE_HEIGHT / 2;
    } else if (side === 'top') {
      x1 = anchorX;
      y1 = clip.top - LEADER_INSET;
      x2 = Math.max(noteRect.left + 2, Math.min(noteRect.right - 2, anchorX));
      y2 = noteRect.bottom;
    } else {
      x1 = anchorX;
      y1 = clip.bottom + LEADER_INSET;
      x2 = Math.max(noteRect.left + 2, Math.min(noteRect.right - 2, anchorX));
      y2 = noteRect.top;
    }
    const dx = x2 - x1;
    const dy = y2 - y1;
    const length = Math.max(3, Math.hypot(dx, dy));
    const angle = Math.atan2(dy, dx);
    leader.setAttribute('data-x1', x1.toFixed(2));
    leader.setAttribute('data-y1', y1.toFixed(2));
    leader.setAttribute('data-x2', x2.toFixed(2));
    leader.setAttribute('data-y2', y2.toFixed(2));
    leader.style.left = `${x1}px`;
    leader.style.top = `${y1 - 0.5}px`;
    leader.style.width = `${length}px`;
    leader.style.transformOrigin = '0 50%';
    leader.style.transform = `rotate(${angle}rad)`;
  }

  function clampNoteToMargin(rect, ctx) {
    const { clip, viewport, regions } = ctx;
    const width = rect.right - rect.left;
    const height = rect.bottom - rect.top;
    const side = (() => {
      if (rect.right <= clip.left + 0.01) return 'left';
      if (rect.left >= clip.right - 0.01) return 'right';
      if (rect.bottom <= clip.top + 0.01) return 'top';
      if (rect.top >= clip.bottom - 0.01) return 'bottom';
      const cx = (rect.left + rect.right) / 2;
      const cy = (rect.top + rect.bottom) / 2;
      const ds = [
        ['right', Math.max(0, clip.right - cx)],
        ['left', Math.max(0, cx - clip.left)],
        ['bottom', Math.max(0, clip.bottom - cy)],
        ['top', Math.max(0, cy - clip.top)],
      ];
      ds.sort((a, b) => a[1] - b[1]);
      return ds[0][0];
    })();
    const clampTo = (value, lo, hi) => (hi < lo ? lo : Math.max(lo, Math.min(hi, value)));
    let left = rect.left;
    let top = rect.top;
    if (side === 'left') {
      left = clampTo(left, regions.left.left, Math.max(regions.left.left, regions.left.right - width));
      top = clampTo(top, viewport.height ? regions.left.top : VIEWPORT_INSET, Math.max(regions.left.top, regions.left.bottom - height));
    } else if (side === 'right') {
      left = clampTo(left, regions.right.left, Math.max(regions.right.left, regions.right.right - width));
      top = clampTo(top, regions.right.top, Math.max(regions.right.top, regions.right.bottom - height));
    } else if (side === 'top') {
      top = clampTo(top, regions.top.top, Math.max(regions.top.top, regions.top.bottom - height));
      left = clampTo(left, regions.top.left, Math.max(regions.top.left, regions.top.right - width));
    } else {
      top = clampTo(top, regions.bottom.top, Math.max(regions.bottom.top, regions.bottom.bottom - height));
      left = clampTo(left, regions.bottom.left, Math.max(regions.bottom.left, regions.bottom.right - width));
    }
    return {
      side,
      left: Math.round(left),
      top: Math.round(top),
      width,
      height,
      right: Math.round(left) + width,
      bottom: Math.round(top) + height,
    };
  }

  function startNoteDrag(event, el, note, handle) {
    if (event.button != null && event.button !== 0 && event.pointerType === 'mouse') return;
    event.preventDefault();
    event.stopPropagation();
    const startRect = el.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    const startCtx = currentLayoutContext();
    let moved = false;
    el.setAttribute('data-note-dragging', '');
    try {
      if (handle.setPointerCapture && event.pointerId != null) handle.setPointerCapture(event.pointerId);
    } catch {
      /* capture is best effort */
    }
    const onMove = (ev) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) moved = true;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const leftRaw = Math.max(4, Math.min(vw - startRect.width - 4, startRect.left + dx));
      const topRaw = Math.max(4, Math.min(vh - startRect.height - 4, startRect.top + dy));
      const rawRect = {
        left: leftRaw,
        top: topRaw,
        right: leftRaw + startRect.width,
        bottom: topRaw + startRect.height,
        width: startRect.width,
        height: startRect.height,
      };
      const placed = startCtx ? clampNoteToMargin(rawRect, startCtx) : { ...rawRect, side: el.getAttribute('data-note-side') || 'right', left: Math.round(leftRaw), top: Math.round(topRaw) };
      const left = Math.round(placed.left);
      const top = Math.round(placed.top);
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
      el.setAttribute('data-note-side', placed.side);
      // Keep the leader attached to the note while it is being dragged so the
      // motion reads as one connected gesture, not a line left behind.
      if (startCtx) {
        placeLeaderForNote(
          note.annotation_id,
          placed.side,
          { left, top, right: left + startRect.width, bottom: top + startRect.height, width: startRect.width, height: startRect.height },
          startCtx.clip
        );
      }
    };
    const onUp = () => {
      document.removeEventListener('pointermove', onMove, true);
      document.removeEventListener('pointerup', onUp, true);
      document.removeEventListener('pointercancel', onUp, true);
      el.removeAttribute('data-note-dragging');
      try {
        if (handle.releasePointerCapture && event.pointerId != null) handle.releasePointerCapture(event.pointerId);
      } catch {
        /* ignore */
      }
      if (!moved) return;
      const finalRect = el.getBoundingClientRect();
      const ctx = currentLayoutContext();
      if (!ctx) {
        paint();
        return;
      }
      const geo = normalizeGeometryFromRect({
        rect: finalRect,
        clip: ctx.clip,
        surface: ctx.surface,
        viewport: ctx.viewport,
        width: finalRect.width,
        height: finalRect.height,
      });
      try {
        if (typeof C.setPlacement === 'function') C.setPlacement(note.annotation_id, geo);
        else if (typeof C.updateAnnotation === 'function') C.updateAnnotation(note.annotation_id, { note_geometry: geo });
      } catch {
        /* the card stays where the reader dropped it this paint */
      }
      reviewFor = null;
      paint();
    };
    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onUp, true);
  }

  function nudgeNote(note, el, event) {
    if (!event) return false;
    const key = event.key;
    if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'ArrowUp' && key !== 'ArrowDown') return false;
    event.preventDefault();
    event.stopPropagation();
    const ctx = currentLayoutContext();
    if (!ctx) return true;
    const rect = el.getBoundingClientRect();
    const annotation = annotationFor(note.annotation_id);
    const stored = annotation && annotation.note_geometry && annotation.note_geometry.mode === 'manual'
      ? { ...annotation.note_geometry }
      : null;
    const preferSide = el.getAttribute('data-note-side') || undefined;
    const base =
      stored ||
      normalizeGeometryFromRect({
        rect,
        clip: ctx.clip,
        surface: ctx.surface,
        viewport: ctx.viewport,
        width: rect.width,
        height: rect.height,
        preferSide,
      });
    const step = 0.05;
    let side = ['left', 'right', 'top', 'bottom'].includes(base.side) ? base.side : 'right';
    let x = Number(base.x);
    let y = Number(base.y);
    if (!Number.isFinite(x)) x = 0.5;
    if (!Number.isFinite(y)) y = 0.5;
    if (key === 'ArrowLeft') {
      if (x > 0.0005) x -= step;
      else if (side === 'right') {
        side = 'left';
        x = 1;
      }
    } else if (key === 'ArrowRight') {
      if (x < 0.9995) x += step;
      else if (side === 'left') {
        side = 'right';
        x = 0;
      }
    } else if (key === 'ArrowUp') y -= step;
    else if (key === 'ArrowDown') y += step;
    x = Math.max(0, Math.min(1, Math.round(x * 1000) / 1000));
    y = Math.max(0, Math.min(1, Math.round(y * 1000) / 1000));
    const next = { mode: 'manual', side, x, y };
    let delegated = false;
    try {
      if (typeof C.setPlacement === 'function') {
        C.setPlacement(note.annotation_id, next);
        delegated = true;
      } else if (typeof C.updateAnnotation === 'function') {
        C.updateAnnotation(note.annotation_id, { note_geometry: next });
        delegated = true;
      }
    } catch {
      /* the in-memory fallback below still announces the position */
    }
    if (!delegated) {
      announceNote(
        `Note moved to the ${next.side} lane, ${Math.round(x * 100)}% across, ${Math.round(y * 100)}% down.`
      );
    }
    paint();
    return true;
  }

  // ---------------------------------------------------------------- drawing

  function createNoteElement(group) {
    const note = group.primary;
    const el = document.createElement('div');
    el.setAttribute('data-marginal-note', '');
    el.setAttribute('data-annotation-id', note.annotation_id);
    el.setAttribute('data-note-id', note.id);
    el.setAttribute('role', 'note');
    el.setAttribute('tabindex', '0');
    const handle = document.createElement('span');
    handle.setAttribute('data-note-drag-handle', '');
    handle.setAttribute('aria-hidden', 'true');
    handle.setAttribute('title', 'Drag note to move');
    handle.addEventListener('pointerdown', (event) => startNoteDrag(event, el, note, handle));
    handle.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    el.append(handle);
    fillNoteContent(el, group);
    if (opened === note.annotation_id) el.setAttribute('data-note-open', '');
    el.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      api.open(note.annotation_id);
    });
    el.addEventListener('keydown', (event) => {
      if (nudgeNote(note, el, event)) return;
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      event.stopPropagation();
      api.open(note.annotation_id);
    });
    return el;
  }

  function drawLeader(note, { side, clip, anchorRect, lineTop, lineHeight, noteRect, anchorCenterX }) {
    let x1;
    let y1;
    let x2;
    let y2;
    if (side === 'left' || side === 'right') {
      x1 = side === 'left' ? clip.left - LEADER_INSET : clip.right + LEADER_INSET;
      y1 = lineTop + lineHeight / 2;
      x2 = side === 'left' ? noteRect.right : noteRect.left;
      y2 = noteRect.top + NOTE_LINE_HEIGHT / 2;
    } else if (side === 'top') {
      x1 = anchorCenterX;
      y1 = clip.top - LEADER_INSET;
      x2 = Math.max(noteRect.left + 2, Math.min(noteRect.right - 2, anchorCenterX));
      y2 = noteRect.bottom;
    } else {
      x1 = anchorCenterX;
      y1 = clip.bottom + LEADER_INSET;
      x2 = Math.max(noteRect.left + 2, Math.min(noteRect.right - 2, anchorCenterX));
      y2 = noteRect.top;
    }
    const dx = x2 - x1;
    const dy = y2 - y1;
    const length = Math.max(3, Math.hypot(dx, dy));
    const angle = Math.atan2(dy, dx);

    const leader = document.createElement('span');
    leader.setAttribute('data-note-leader', '');
    leader.setAttribute('data-annotation-id', note.annotation_id);
    leader.setAttribute('aria-hidden', 'true');
    leader.setAttribute('data-anchor-x', anchorCenterX.toFixed(2));
    leader.setAttribute('data-anchor-y', (lineTop + lineHeight / 2).toFixed(2));
    leader.setAttribute('data-x1', x1.toFixed(2));
    leader.setAttribute('data-y1', y1.toFixed(2));
    leader.setAttribute('data-x2', x2.toFixed(2));
    leader.setAttribute('data-y2', y2.toFixed(2));
    leader.style.left = `${x1}px`;
    leader.style.top = `${y1 - 0.5}px`;
    leader.style.width = `${length}px`;
    leader.style.transformOrigin = '0 50%';
    leader.style.transform = `rotate(${angle}rad)`;
    layer.append(leader);
  }

  function rectFromBox(b) {
    return {
      left: b.left,
      top: b.top,
      right: b.right != null ? b.right : b.left + b.width,
      bottom: b.bottom != null ? b.bottom : b.top + b.height,
      width: b.width,
      height: b.height,
    };
  }

  function elementIsVisible(el) {
    if (!el || el.hidden) return false;
    try {
      const s = getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) <= 0.02) return false;
    } catch {
      /* ignore */
    }
    return true;
  }

  function chromeObstacles() {
    const rects = [];
    const sels = ['.g-back', '.g-appearance', '.g-progress'];
    for (const sel of sels) {
      for (const el of document.querySelectorAll(sel)) {
        if (!elementIsVisible(el)) continue;
        const b = el.getBoundingClientRect();
        if (!(b.width > 0.5) || !(b.height > 0.5)) continue;
        rects.push(rectFromBox(b));
      }
    }
    return rects;
  }

  function panelObstacleRects() {
    const rects = [];
    for (const sel of ['.g-panel', '[data-anchor-notebook]']) {
      for (const el of document.querySelectorAll(sel)) {
        if (!elementIsVisible(el)) continue;
        const b = el.getBoundingClientRect();
        if (!(b.width > 0.5) || !(b.height > 0.5)) continue;
        rects.push(rectFromBox(b));
      }
    }
    return rects;
  }

  function noteLayerRect(el) {
    if (!elementIsVisible(el)) return null;
    const b = el.getBoundingClientRect();
    if (!(b.width > 0.5) || !(b.height > 0.5)) return null;
    return rectFromBox(b);
  }

  function noteRectsInLayer() {
    const out = [];
    if (!layer) return out;
    for (const el of layer.querySelectorAll('[data-marginal-note]')) {
      const r = noteLayerRect(el);
      if (r) out.push(r);
    }
    return out;
  }

  function marginColumns(clip, viewport) {
    const leftWidth = Math.max(0, clip.left - LEADER_GAP - VIEWPORT_INSET);
    const rightLeft = clip.right + LEADER_GAP;
    const rightWidth = Math.max(0, viewport.width - VIEWPORT_INSET - rightLeft);
    return {
      left: { left: VIEWPORT_INSET, width: leftWidth },
      right: { left: rightLeft, width: rightWidth },
    };
  }

  function placeMarginElement({ sidePreference, clip, viewport, width, height, targetTop, obstacles, gap }) {
    const cols = marginColumns(clip, viewport);
    const order = sidePreference === 'left' ? ['left', 'right'] : ['right', 'left'];
    const maxWidth = 340;
    const minWidth = Math.min(120, Math.max(cols.left.width, cols.right.width));
    for (const side of order) {
      const col = cols[side];
      if (col.width < minWidth || col.width <= 0) continue;
      const w = Math.min(width == null ? maxWidth : width, col.width);
      if (w < 80 && side !== order[0]) continue;
      const alignedTop = Math.max(
        VIEWPORT_INSET,
        Math.min(targetTop, viewport.height - height - VIEWPORT_INSET)
      );
      const rect = placeVertical({
        left: col.left,
        width: w,
        height,
        alignedTop,
        drift: viewport.height,
        bounds: { top: VIEWPORT_INSET, bottom: viewport.height - VIEWPORT_INSET },
        obstacles,
        gap,
      });
      if (rect) return { side, rect, width: w };
    }
    return null;
  }

  function placeMarkerRect({ width, height, obstacles, clip, regions, viewport }) {
    const maxY = viewport.height - VIEWPORT_INSET - height;
    const cols = [];
    if (regions.right && regions.right.width >= width) cols.push(regions.right.left);
    if (regions.left && regions.left.width >= width) cols.push(regions.left.right - width);
    if (!cols.length && regions.right) cols.push(Math.max(VIEWPORT_INSET, viewport.width - VIEWPORT_INSET - width));
    if (!cols.length) cols.push(VIEWPORT_INSET);
    const fits = (x, y) => {
      if (y < VIEWPORT_INSET - 0.01 || y > maxY + 0.01) return null;
      if (x < VIEWPORT_INSET - 0.01 || x + width > viewport.width - VIEWPORT_INSET + 0.01) return null;
      const rect = { left: x, top: y, right: x + width, bottom: y + height, width, height };
      if (collisionFree(rect, obstacles, MARKER_GAP)) return rect;
      return null;
    };
    for (const x of cols) {
      for (let y = clip.bottom + LEADER_GAP; y <= maxY + 0.01; y += height + MARKER_GAP) {
        const r = fits(x, y);
        if (r) return r;
      }
    }
    for (const x of cols) {
      for (let y = VIEWPORT_INSET; y <= maxY + 0.01; y += 4) {
        const r = fits(x, y);
        if (r) return r;
      }
    }
    const fallbackLeft = cols[0];
    const fallbackTop = Math.max(VIEWPORT_INSET, Math.min(maxY, clip.bottom + LEADER_GAP));
    return {
      left: fallbackLeft,
      top: fallbackTop,
      right: fallbackLeft + width,
      bottom: fallbackTop + height,
      width,
      height,
    };
  }

  function placeInMargin(marker, noteWidth, obstacles, clip, regions, viewport) {
    marker.style.left = '0px';
    marker.style.top = '-10000px';
    marker.style.width = `${noteWidth}px`;
    layer.append(marker);
    const height = Math.max(NOTE_LINE_HEIGHT, marker.getBoundingClientRect().height);
    const rect = placeMarkerRect({ width: noteWidth, height, obstacles, clip, regions, viewport });
    marker.style.left = `${rect.left}px`;
    marker.style.top = `${rect.top}px`;
    obstacles.push(rect);
    return rect;
  }

  function openReviewFor(annotationId, options = {}) {
    const annotation = annotationFor(annotationId);
    const note = store.notes.find((n) => n && n.annotation_id === annotationId && !isConflictId(n.id)) || null;
    const quote =
      (annotation && annotation.quote) ||
      (note && note.text ? note.text : '') ||
      '';
    const reason = options.reason || annotationReason(annotationId) || 'the passage could not be placed after the book changed';
    reviewFor = {
      annotationId,
      status: options.status || (annotation && annotation.carry_status) || 'needs_review',
      quote,
      reason,
      kind: options.kind || 'note',
    };
    opened = null;
    paint();
    focusCardFor(annotationId);
  }

  function closeReview() {
    if (!reviewFor) return;
    const previous = reviewFor.annotationId;
    reviewFor = null;
    paint();
    focusAnnotationTarget(previous);
  }

  function drawOverflowMarkers(overflowList, obstacles, clip, regions, viewport, noteWidth) {
    for (const c of overflowList) {
      if (!c) continue;
      const marker = document.createElement('button');
      marker.type = 'button';
      marker.setAttribute('data-note-overflow-marker', '');
      marker.setAttribute('data-annotation-id', c.note.annotation_id);
      marker.setAttribute('data-note-overflow', 'marker');
      marker.setAttribute('aria-label', 'Note beyond the margin. Open its review card.');
      marker.textContent = 'beyond the margin';
      marker.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openReviewFor(c.note.annotation_id, {
          kind: 'overflow',
          status: 'overflow',
          reason: 'No room left in the margin lane for this note.',
        });
      });
      placeInMargin(marker, noteWidth, obstacles, clip, regions, viewport);
    }
  }

  function drawStatusMarkers(statuses, obstacles, clip, regions, viewport, noteWidth) {
    for (const item of statuses) {
      const marker = document.createElement('button');
      marker.type = 'button';
      marker.setAttribute('data-note-status-marker', '');
      marker.setAttribute('data-annotation-id', item.note.annotation_id);
      marker.setAttribute('data-note-status', item.status);
      const label = item.status === 'needs_review' ? 'needs review' : 'could not be placed';
      marker.setAttribute('aria-label', `${label}: open review card`);
      marker.textContent = label;
      marker.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openReviewFor(item.note.annotation_id, {
          kind: 'status',
          status: item.status,
          reason: item.reason || annotationReason(item.note.annotation_id),
        });
      });
      placeInMargin(marker, noteWidth, obstacles, clip, regions, viewport);
    }
  }

  function drawDesktop(clip, surface, yBase, scrolled, entries, page, measure, textEl) {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const regions = marginRegions(clip, surface, viewport);
    const noteWidth = Math.max(MIN_NOTE_WIDTH, regions.noteWidth);
    const candidates = [];
    const statuses = [];

    for (const group of groupNotes()) {
      const note = group.primary;
      const entry = entryFor(entries, note.annotation_id);
      const status = entry ? entry.status : 'exact';
      if (status === 'needs_review' || status === 'unresolved') {
        statuses.push({
          note,
          status,
          quote: (annotationFor(note.annotation_id) || {}).quote || '',
          reason: annotationReason(note.annotation_id),
        });
        continue;
      }
      const box = anchorBox(entry && entry.boxes, measure, page);
      if (!box) continue;
      const lineTop = yBase + box.top;
      if (scrolled && (lineTop + box.height < clip.top || lineTop > clip.bottom)) continue;
      const anchorLeft = clip.left + box.left - (scrolled ? 0 : page * measure);
      const anchorRect = {
        left: anchorLeft,
        top: lineTop,
        right: anchorLeft + box.width,
        bottom: lineTop + box.height,
        width: box.width,
        height: box.height,
      };
      const start = entry && entry.start != null && Number.isFinite(Number(entry.start)) ? Number(entry.start) : 0;
      const annotation = annotationFor(note.annotation_id);
      const geo =
        annotation &&
        annotation.note_geometry &&
        annotation.note_geometry.mode === 'manual'
          ? annotation.note_geometry
          : null;
      candidates.push({ note, group, lineTop, lineHeight: box.height, anchorRect, start, geo });
    }

    candidates.sort(
      (a, b) =>
        a.lineTop - b.lineTop ||
        a.start - b.start ||
        String(a.note.annotation_id).localeCompare(String(b.note.annotation_id))
    );

    // Measure every note at its natural width once, off the page, capped at
    // the lane measure so long notes wrap and short notes keep a tight box
    // whose leader touches the visible text rather than invisible padding.
    for (const c of candidates) {
      const el = createNoteElement(c.group);
      el.style.left = '0px';
      el.style.width = 'fit-content';
      el.style.maxWidth = `${noteWidth}px`;
      el.style.top = '-10000px';
      layer.append(el);
      c.el = el;
      const measured = el.getBoundingClientRect();
      c.width = Math.max(1, Math.min(noteWidth, measured.width));
      c.height = Math.max(NOTE_LINE_HEIGHT, measured.height);
    }

    const obstacles = [...chromeObstacles()];
    const overflowList = [];
    const placedRects = [];
    const ordered = [
      ...candidates.filter((c) => c.geo),
      ...candidates.filter((c) => !c.geo),
    ];

    for (const c of ordered) {
      const distances = sideDistances(c.anchorRect, clip);
      const anchorCenterX = (c.anchorRect.left + c.anchorRect.right) / 2;
      const available = {
        left: regions.left.ok && regions.left.width + 0.01 >= noteWidth,
        right: regions.right.ok && regions.right.width + 0.01 >= noteWidth,
        top: regions.top.ok,
        bottom: regions.bottom.ok,
      };
      let placed = null;
      const noteW = c.width;
      if (c.geo) {
        const reg = regions[c.geo.side];
        if (reg && reg.width + 0.01 >= noteW) {
          const target = geometryTarget({ geometry: c.geo, regions, width: noteW, height: c.height });
          const rect = target
            ? resolveLanePlacement({
                target,
                region: reg,
                obstacles,
                gap: STACK_GAP,
                width: noteW,
                height: c.height,
              })
            : null;
          if (rect) placed = { side: c.geo.side, rect };
        }
      }
      const sides = orderSides(distances, {
        topReach: TOP_REACH,
        bottomReach: BOTTOM_REACH,
        available,
      });
      if (!placed) {
        for (const side of sides) {
          let rect = null;
          if (side === 'left' || side === 'right') {
            const reg = regions[side];
            if (!reg || reg.width + 0.01 < noteW) continue;
            const left = side === 'left' ? reg.right - noteW : reg.left;
            rect = placeVertical({
              left,
              width: noteW,
              height: c.height,
              alignedTop: alignedTopFor(c.lineTop, c.lineHeight),
              drift: MAX_SIDE_DRIFT,
              bounds: { top: reg.top, bottom: reg.bottom },
              obstacles,
              gap: STACK_GAP,
            });
          } else if (side === 'top') {
            if (distances.top > TOP_REACH) continue;
            if (c.height > regions.top.height + 0.01) continue;
            const top = clip.top - LEADER_GAP - c.height;
            if (top < VIEWPORT_INSET - 0.01) continue;
            rect = placeHorizontal({
              top,
              height: c.height,
              width: noteW,
              anchorCenterX,
              drift: MAX_X_DRIFT,
              bounds: { left: VIEWPORT_INSET, right: viewport.width - VIEWPORT_INSET },
              obstacles,
              gap: STACK_GAP,
            });
          } else if (side === 'bottom') {
            if (distances.bottom > BOTTOM_REACH) continue;
            if (c.height > regions.bottom.height + 0.01) continue;
            const top = clip.bottom + LEADER_GAP;
            if (top + c.height > viewport.height - VIEWPORT_INSET + 0.01) continue;
            rect = placeHorizontal({
              top,
              height: c.height,
              width: noteW,
              anchorCenterX,
              drift: MAX_X_DRIFT,
              bounds: { left: VIEWPORT_INSET, right: viewport.width - VIEWPORT_INSET },
              obstacles,
              gap: STACK_GAP,
            });
          }
          if (rect) {
            placed = { side, rect };
            break;
          }
        }
      }
      if (!placed) {
        if (c.el) c.el.remove();
        overflowList.push(c);
        continue;
      }
      c.side = placed.side;
      c.rect = placed.rect;
      c.anchorCenterX = anchorCenterX;
      c.el.setAttribute('data-note-side', placed.side);
      c.el.style.left = `${placed.rect.left}px`;
      c.el.style.top = `${placed.rect.top}px`;
      c.el.style.width = `${noteW}px`;
      obstacles.push(placed.rect);
      placedRects.push(placed.rect);
      drawLeader(c.note, {
        side: placed.side,
        clip,
        anchorRect: c.anchorRect,
        lineTop: c.lineTop,
        lineHeight: c.lineHeight,
        noteRect: placed.rect,
        anchorCenterX,
      });
    }

    if (opened && !isEditing()) {
      const openC = candidates.find((c) => c.note.annotation_id === opened);
      if (openC) {
        buildCard(openC.group, openC.lineTop, openC.lineHeight, {
          desktop: true,
          side: openC.side || 'left',
          obstacles,
          regions,
          clip,
          viewport,
        });
      }
    }
    if (reviewFor) {
      const anchorCandidate = candidates.find((c) => c.note.annotation_id === reviewFor.annotationId);
      const lineTop = anchorCandidate ? anchorCandidate.lineTop : clip.top + 24;
      const lineHeight = anchorCandidate ? anchorCandidate.lineHeight : 20;
      buildReviewCard(reviewFor, lineTop, lineHeight, {
        desktop: true,
        obstacles,
        regions,
        clip,
        viewport,
      });
    }

    drawOverflowMarkers(overflowList, obstacles, clip, regions, viewport, noteWidth);
    drawStatusMarkers(statuses, obstacles, clip, regions, viewport, noteWidth);
  }

  function drawPhone(clip, surface, measure, page, yBase, scrolled, entries, textEl) {
    const lane = laneFor(clip, surface);
    const items = [];
    const statuses = [];
    const lineBoxes = readingLineBoxes(textEl, clip);

    for (const group of groupNotes()) {
      const note = group.primary;
      const entry = entryFor(entries, note.annotation_id);
      const status = entry ? entry.status : 'exact';
      if (status === 'needs_review' || status === 'unresolved') {
        statuses.push({
          note,
          status,
          quote: (annotationFor(note.annotation_id) || {}).quote || '',
          reason: annotationReason(note.annotation_id),
        });
        continue;
      }
      const box = anchorBox(entry && entry.boxes, measure, page);
      if (!box) continue;
      const lineTop = yBase + box.top;
      if (scrolled && (lineTop + box.height < clip.top || lineTop > clip.bottom)) continue;
      const start = entry && entry.start != null && Number.isFinite(Number(entry.start)) ? Number(entry.start) : 0;
      items.push({ note, group, lineTop, lineHeight: box.height, start });
    }

    items.sort(
      (a, b) =>
        a.lineTop - b.lineTop ||
        a.start - b.start ||
        String(a.note.annotation_id).localeCompare(String(b.note.annotation_id))
    );

    const placedRects = [];
    let cardFor = null;
    let cardLine = null;
    for (const c of items) {
      const marker = markerRect(
        clip.right,
        surface.right,
        window.innerWidth,
        c.lineTop,
        c.lineHeight,
        window.innerHeight,
        { avoid: lineBoxes, obstacles: placedRects }
      );
      const top = marker.top;
      placedRects.push({
        left: marker.left,
        top,
        right: marker.left + marker.width,
        bottom: top + marker.height,
        width: marker.width,
        height: marker.height,
      });

      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('data-note-marker', '');
      button.setAttribute('data-annotation-id', c.note.annotation_id);
      button.setAttribute('data-note-id', c.note.id);
      button.setAttribute('aria-label', `Open note: “${String(c.note.text || '').slice(0, 36)}”`);
      button.style.left = `${marker.left}px`;
      button.style.top = `${top}px`;
      button.style.width = `${marker.width}px`;
      button.style.height = `${marker.height}px`;
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        api.open(c.note.annotation_id);
      });
      layer.append(button);

      if (opened === c.note.annotation_id) {
        cardFor = c.group;
        cardLine = { lineTop: c.lineTop, lineHeight: c.lineHeight };
      }
    }

    if (cardFor && cardLine && !isEditing()) {
      const card = buildCard(cardFor, cardLine.lineTop, cardLine.lineHeight, { lineBoxes });
      if (card) layer.append(card);
    }

    if (statuses.length) {
      for (const item of statuses) {
        const horizon = horizonBottom(textEl, clip);
        const lineY = Math.max(horizon == null ? clip.bottom : horizon, clip.top);
        const marker = markerRect(
          clip.right,
          surface.right,
          window.innerWidth,
          lineY,
          0,
          window.innerHeight,
          { avoid: lineBoxes, obstacles: placedRects }
        );
        const top = marker.top;
        placedRects.push({
          left: marker.left,
          top,
          right: marker.left + marker.width,
          bottom: top + marker.height,
          width: marker.width,
          height: marker.height,
        });
        const button = document.createElement('button');
        button.type = 'button';
        button.setAttribute('data-note-status-marker', '');
        button.setAttribute('data-annotation-id', item.note.annotation_id);
        button.setAttribute('data-note-status', item.status);
        button.setAttribute(
          'aria-label',
          `${item.status === 'needs_review' ? 'Needs review' : 'Could not be placed'}: open review card`
        );
        button.textContent = '!';
        button.style.left = `${marker.left}px`;
        button.style.top = `${top}px`;
        button.style.width = `${marker.width}px`;
        button.style.height = `${marker.height}px`;
        button.style.padding = '0 0 0 28px';
        button.style.textAlign = 'left';
        button.style.fontSize = '14px';
        button.style.lineHeight = '44px';
        button.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          openReviewFor(item.note.annotation_id, {
            kind: 'status',
            status: item.status,
            reason: item.reason || annotationReason(item.note.annotation_id),
          });
        });
        layer.append(button);
      }
    }

    if (reviewFor) {
      const card = buildReviewCard(reviewFor, clip.top + 24, 20, { lineBoxes });
      if (card) layer.append(card);
    }
  }

  function buildReviewCard(review, lineTop, lineHeight, options = {}) {
    const card = document.createElement('section');
    card.setAttribute('data-note-card', '');
    card.setAttribute('data-note-review', '');
    card.setAttribute('data-annotation-id', review.annotationId);
    card.setAttribute('data-note-status', review.status || 'needs_review');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', 'Review note');
    card.setAttribute('tabindex', '-1');
    card.style.visibility = 'hidden';
    layer.append(card);

    const quote = document.createElement('span');
    quote.setAttribute('data-note-review-quote', '');
    quote.textContent = `“${String(review.quote || '').slice(0, 220)}”`;
    const reason = document.createElement('span');
    reason.setAttribute('data-note-review-reason', '');
    reason.textContent = review.reason || 'the words could not be confirmed in this chapter';
    card.append(quote, reason);

    const actions = document.createElement('div');
    actions.setAttribute('data-note-actions', '');

    const relocate = document.createElement('button');
    relocate.type = 'button';
    relocate.setAttribute('data-note-relocate', '');
    relocate.setAttribute('aria-label', 'Relocate note to the next free spot');
    relocate.textContent = 'Relocate';
    relocate.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const id = review.annotationId;
      reviewFor = null;
      let delegated = false;
      try {
        if (typeof C.clearPlacement === 'function') {
          C.clearPlacement(id);
          delegated = true;
        } else if (typeof C.setPlacement === 'function') {
          C.setPlacement(id, null);
          delegated = true;
        }
      } catch {
        /* the note remains listed for review */
      }
      if (!delegated) announceNote('Note relocated to the next free spot.');
      paint();
      refreshNotebook();
    });

    const edit = document.createElement('button');
    edit.type = 'button';
    edit.setAttribute('data-note-edit', '');
    edit.setAttribute('aria-label', 'Edit note');
    edit.textContent = 'Edit note';
    edit.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const id = review.annotationId;
      reviewFor = null;
      showEditor(id);
    });

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.setAttribute('data-note-remove', '');
    remove.setAttribute('aria-label', 'Remove mark and note');
    remove.textContent = 'Remove';
    remove.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const id = review.annotationId;
      reviewFor = null;
      opened = null;
      try {
        if (typeof C.remove === 'function') C.remove(id);
      } catch {
        /* the next paint reflects the notebook */
      }
      paint();
      refreshNotebook();
    });

    actions.append(relocate, edit, remove);
    card.append(actions);

    if (options.desktop) {
      const clip = options.clip;
      const viewport = options.viewport || { width: window.innerWidth, height: window.innerHeight };
      const regions = options.regions || marginRegions(clip, null, viewport);
      const obstacles = [...(options.obstacles || []), ...panelObstacleRects()];
      const cols = marginColumns(clip, viewport);
      const order = ['right', 'left'];
      let chosen = null;
      const cap = Math.max(80, Math.min(viewport.height * NOTE_CAP_RATIO, viewport.height - 16));
      for (const side of order) {
        const col = cols[side];
        if (col.width < 120) continue;
        const w = Math.min(340, col.width);
        card.style.left = `${col.left}px`;
        card.style.right = 'auto';
        card.style.width = `${w}px`;
        card.style.top = '8px';
        card.style.bottom = 'auto';
        card.style.maxHeight = `${cap}px`;
        const h = Math.min(cap, Math.max(80, card.scrollHeight));
        const target = Math.max(VIEWPORT_INSET, Math.min(lineTop, viewport.height - h - VIEWPORT_INSET));
        const rect = placeVertical({
          left: col.left,
          width: w,
          height: h,
          alignedTop: target,
          drift: viewport.height,
          bounds: { top: VIEWPORT_INSET, bottom: viewport.height - VIEWPORT_INSET },
          obstacles,
          gap: 8,
        });
        if (rect) {
          chosen = { rect, width: w };
          break;
        }
      }
      if (!chosen) {
        const side = cols.right && cols.right.width >= 120 ? 'right' : 'left';
        const col = cols[side] || { left: VIEWPORT_INSET, width: Math.max(120, viewport.width - 16) };
        const w = Math.min(340, Math.max(120, col.width || 120));
        const top = Math.max(VIEWPORT_INSET, Math.min(lineTop, viewport.height - 160 - VIEWPORT_INSET));
        chosen = {
          rect: { left: col.left, top, right: col.left + w, bottom: top + 160, width: w, height: 160 },
          width: w,
        };
      }
      card.setAttribute('data-note-edge', 'lane');
      card.style.left = `${chosen.rect.left}px`;
      card.style.right = 'auto';
      card.style.width = `${chosen.width}px`;
      card.style.top = `${chosen.rect.top}px`;
      card.style.bottom = 'auto';
      card.style.maxHeight = `${cap}px`;
      card.style.visibility = 'visible';
    } else {
      const placement = cardPlacement({
        contentHeight: card.scrollHeight,
        lineTop,
        lineHeight,
        viewportHeight: window.innerHeight,
        lineBoxes: options.lineBoxes,
      });
      card.setAttribute('data-note-edge', placement.edge);
      card.style.maxHeight = `${Math.max(1, placement.maxHeight)}px`;
      card.style.left = '4px';
      card.style.right = '4px';
      card.style.width = 'auto';
      if (placement.edge === 'top') {
        card.style.top = `${Math.max(4, placement.top)}px`;
        card.style.bottom = 'auto';
      } else {
        card.style.top = 'auto';
        card.style.bottom = `${Math.max(4, placement.bottom)}px`;
      }
      card.style.visibility = 'visible';
    }
    if (card.scrollHeight > card.clientHeight + 2) {
      card.setAttribute('data-note-overflow', 'scroll');
    }
    return card;
  }

  function buildCard(group, lineTop, lineHeight, options = {}) {
    const note = group.primary;
    const card = document.createElement('section');
    card.setAttribute('data-note-card', '');
    card.setAttribute('data-note-id', note.id);
    card.setAttribute('data-annotation-id', note.annotation_id);
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', 'Note');
    card.setAttribute('tabindex', '-1');
    card.style.visibility = 'hidden';
    layer.append(card);
    fillNoteContent(card, group);

    const actions = document.createElement('div');
    actions.setAttribute('data-note-actions', '');

    const edit = document.createElement('button');
    edit.type = 'button';
    edit.setAttribute('data-note-edit', '');
    edit.setAttribute('aria-label', 'Edit note');
    edit.textContent = 'Edit note';
    edit.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      showEditor(note.annotation_id);
    });

    const del = document.createElement('button');
    del.type = 'button';
    del.setAttribute('data-note-delete', '');
    del.setAttribute('aria-label', 'Delete note');
    del.textContent = 'Delete note';
    del.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      deleteNoteForAnnotation(note.annotation_id);
      if (document.activeElement === document.body) focusAnnotationTarget(note.annotation_id);
    });

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.setAttribute('data-note-remove', '');
    remove.setAttribute('aria-label', 'Remove highlight');
    remove.textContent = 'Remove highlight';
    remove.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      opened = null;
      try {
        if (typeof C.remove === 'function') C.remove(note.annotation_id);
      } catch {
        /* the next paint still reflects the notebook */
      }
      paint();
      refreshNotebook();
    });

    actions.append(edit, del, remove);

    try {
      const annotation = annotationFor(note.annotation_id);
      if (annotation && typeof C.setMarkColour === 'function') {
        const tools = document.createElement('div');
        tools.setAttribute('data-note-mark-tools', '');
        tools.setAttribute('role', 'group');
        tools.setAttribute('aria-label', 'Mark colour and style');
        const currentColour = effectiveColour(annotation);
        const currentStyle = effectiveStyle(annotation);
        for (const colour of COLOURS) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.setAttribute('data-note-card-colour', colour);
          btn.setAttribute('aria-label', `Set colour ${colour}`);
          btn.setAttribute('aria-pressed', colour === currentColour ? 'true' : 'false');
          const dot = document.createElement('span');
          dot.style.background = COLOUR_PALETTE[colour].line;
          btn.append(dot);
          btn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            try {
              C.setMarkColour(note.annotation_id, colour);
            } catch {
              /* the store remains unchanged */
            }
            paint();
          });
          tools.append(btn);
        }
        for (const style of ['solid', 'underline', 'strikethrough']) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.setAttribute('data-note-card-style', style);
          btn.setAttribute('aria-label', `Set style ${STYLE_LABEL[style]}`);
          btn.setAttribute('aria-pressed', style === currentStyle ? 'true' : 'false');
          btn.textContent = STYLE_LABEL[style];
          btn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            try {
              C.setMarkStyle(note.annotation_id, style);
            } catch {
              /* the store remains unchanged */
            }
            paint();
          });
          tools.append(btn);
        }
        card.append(tools);
      }
    } catch {
      /* the note card remains usable without the mark tools */
    }

    card.append(actions);

    if (options.desktop) {
      const clip = options.clip;
      const viewport = options.viewport || { width: window.innerWidth, height: window.innerHeight };
      const regions = options.regions || marginRegions(clip, null, viewport);
      const obstacles = [...(options.obstacles || []), ...panelObstacleRects()];
      const preferred = options.side === 'left' ? 'right' : 'left';
      const cols = marginColumns(clip, viewport);
      const order = preferred === 'left' ? ['left', 'right'] : ['right', 'left'];
      let chosen = null;
      for (const side of order) {
        const col = cols[side];
        if (col.width < 120) continue;
        const w = Math.min(340, col.width);
        card.style.left = `${col.left}px`;
        card.style.right = 'auto';
        card.style.width = `${w}px`;
        card.style.top = '8px';
        card.style.bottom = 'auto';
        const h = Math.min(
          Math.max(48, Math.min(viewport.height * NOTE_CAP_RATIO, viewport.height - 16)),
          Math.max(48, card.scrollHeight)
        );
        const target = Math.max(
          VIEWPORT_INSET,
          Math.min(lineTop, viewport.height - h - VIEWPORT_INSET)
        );
        const rect = placeVertical({
          left: col.left,
          width: w,
          height: h,
          alignedTop: target,
          drift: viewport.height,
          bounds: { top: VIEWPORT_INSET, bottom: viewport.height - VIEWPORT_INSET },
          obstacles,
          gap: 8,
        });
        if (rect) {
          chosen = { rect, width: w };
          break;
        }
      }
      if (!chosen) {
        const side = cols[preferred] && cols[preferred].width >= 120 ? preferred : preferred === 'left' ? 'right' : 'left';
        const col = cols[side] || { left: VIEWPORT_INSET, width: Math.max(120, viewport.width - 16) };
        const w = Math.min(340, Math.max(120, col.width || 120));
        const fallbackTop = Math.max(
          VIEWPORT_INSET,
          Math.min(lineTop, viewport.height - 160 - VIEWPORT_INSET)
        );
        chosen = {
          rect: { left: col.left, top: fallbackTop, right: col.left + w, bottom: fallbackTop + 160, width: w, height: 160 },
          width: w,
        };
      }
      card.setAttribute('data-note-edge', 'lane');
      card.style.left = `${chosen.rect.left}px`;
      card.style.right = 'auto';
      card.style.width = `${chosen.width}px`;
      card.style.top = `${chosen.rect.top}px`;
      card.style.bottom = 'auto';
      card.style.maxHeight = `${Math.max(48, Math.min(viewport.height * NOTE_CAP_RATIO, viewport.height - 16))}px`;
      card.style.visibility = 'visible';
    } else {
      const placement = cardPlacement({
        contentHeight: card.scrollHeight,
        lineTop,
        lineHeight,
        viewportHeight: window.innerHeight,
        lineBoxes: options.lineBoxes,
      });
      card.setAttribute('data-note-edge', placement.edge);
      card.style.maxHeight = `${Math.max(1, placement.maxHeight)}px`;
      card.style.left = '4px';
      card.style.right = '4px';
      card.style.width = 'auto';
      if (placement.edge === 'top') {
        card.style.top = `${Math.max(4, placement.top)}px`;
        card.style.bottom = 'auto';
      } else {
        card.style.top = 'auto';
        card.style.bottom = `${Math.max(4, placement.bottom)}px`;
      }
      card.style.visibility = 'visible';
    }

    if (card.scrollHeight > card.clientHeight + 2) {
      card.setAttribute('data-note-overflow', 'scroll');
      card.setAttribute('aria-label', 'Note. Scroll for more');
    }
    return card;
  }

  function announceNote(text) {
    try {
      if (typeof window !== 'undefined' && window.__gutterA11y && typeof window.__gutterA11y.announce === 'function') {
        window.__gutterA11y.announce(text);
        return;
      }
      const node = typeof document !== 'undefined' ? document.getElementById('sr-announce') : null;
      if (node) node.textContent = String(text == null ? '' : text);
    } catch {
      /* an announcement never blocks the page */
    }
  }

  /**
   * Save the note document and surface a visible, retryable error notice when
   * the write fails, rather than announcing success over an unsaved change.
   * Resolves true on commit and false on failure; on retry success the original
   * success sentence is announced and the error notice clears.
   */
  function saveNotes(options = {}) {
    const failureMessage = options.failureMessage || 'Could not save note.';
    const retryOptions = options;
    let raw;
    try {
      raw = store.save();
    } catch {
      raw = Promise.resolve(false);
    }
    return Promise.resolve(raw).then(
      (ok) => {
        if (ok === false) {
          showSaveNotice(root(), 'notes', failureMessage, () => {
            saves += 1;
            return saveNotes(retryOptions);
          });
          announceNote(failureMessage);
          return false;
        }
        const host = root();
        if (host) clearSaveNotice(host, 'notes');
        if (options.successMessage) announceNote(options.successMessage);
        return true;
      },
      () => {
        showSaveNotice(root(), 'notes', failureMessage, () => {
          saves += 1;
          return saveNotes(retryOptions);
        });
        announceNote(failureMessage);
        return false;
      }
    );
  }

  function deleteNoteForAnnotation(annotationId) {
    if (typeof annotationId !== 'string' || !annotationId) return false;
    const removed = store.notes.filter((n) => n && n.annotation_id === annotationId);
    if (!removed.length) {
      if (opened === annotationId) opened = null;
      return false;
    }
    store.notes = store.notes.filter((n) => !n || n.annotation_id !== annotationId);
    if (opened === annotationId) opened = null;
    saves += 1;
    saveNotes({ successMessage: 'Note deleted.' });
    for (const note of removed) if (!isConflictId(note.id)) emitDelete(note);
    paint();
    refreshNotebook();
    return true;
  }

  function isEditing() {
    return Boolean(editorWrap && !editorWrap.hidden && editorFor);
  }

  function paint() {
    paints += 1;
    try {
      const el = ensureLayer();
      if (!el) return;
      let focusedNoteId = null;
      try {
        const active = document.activeElement;
        if (active && layer && layer.contains(active)) {
          const noteEl = active.closest ? active.closest('[data-marginal-note]') : null;
          if (noteEl) focusedNoteId = noteEl.getAttribute('data-annotation-id');
        }
      } catch {
        focusedNoteId = null;
      }
      if (!store.notes.length) {
        if (opened) opened = null;
        reviewFor = null;
        if (el.childElementCount) clearLayer();
        overlayStatus = new Map();
        return;
      }
      if (reviewFor && !annotationExists(reviewFor.annotationId)) reviewFor = null;
      const clipEl = H.clip && H.clip();
      const surfaceEl = H.surface && H.surface();
      if (!clipEl || !surfaceEl) return;
      const clip = clipEl.getBoundingClientRect();
      const surface = surfaceEl.getBoundingClientRect();
      if (!clip || !surface) return;

      witnessMap = new Map();
      if (engine) {
        try {
          for (const op of engine.noteOps()) if (op && op.updated) witnessMap.set(op.updated, op);
        } catch {
          witnessMap = new Map();
        }
      }

      let entries = [];
      try {
        entries = C.overlays ? C.overlays() : [];
      } catch {
        entries = [];
      }
      overlayStatus = new Map();
      for (const entry of entries) if (entry && entry.id) overlayStatus.set(entry.id, entry.status);

      clearLayer();
      const mode = H.mode ? H.mode() : 'paginated';
      const scrolled = mode === 'scrolled';
      const stripEl = H.strip && H.strip();
      // Paginated: the strip slides, but the note lands at its final column, so
      // the paint never runs ahead of a transitioning line.  Scrolled: the
      // strip itself moves under a fixed clip, so the animation-free final
      // position is the strip's current one.
      const yBase = scrolled && stripEl ? stripEl.getBoundingClientRect().top : clip.top;
      const page = scrolled ? 0 : H.page ? Number(H.page()) || 0 : 0;
      const measure = H.measure ? Number(H.measure()) || clip.width : clip.width;
      const textEl = H.text ? H.text() : null;
      const lane = laneFor(clip, surface);
      if (isPhone() || lane.width < MIN_NOTE_WIDTH) {
        drawPhone(clip, surface, measure, page, yBase, scrolled, entries, textEl);
      } else {
        drawDesktop(clip, surface, yBase, scrolled, entries, page, measure, textEl);
      }
      if (focusedNoteId) {
        const target = Array.from(layer.querySelectorAll('[data-marginal-note]')).find(
          (node) => node.getAttribute('data-annotation-id') === focusedNoteId
        );
        if (target && typeof target.focus === 'function') {
          try {
            target.focus({ preventScroll: true });
          } catch {
            /* focus stays on the page */
          }
        }
      }
    } catch {
      /* the reader must keep painting even if a note cannot be placed */
    }
  }

  // ---------------------------------------------------------------- editor

  function ensureEditor() {
    if (editorWrap && editorWrap.isConnected) return editorWrap;
    editorWrap = document.createElement('div');
    editorWrap.setAttribute('data-note-editor-wrap', '');
    editorWrap.setAttribute('role', 'dialog');
    editorWrap.setAttribute('aria-modal', 'true');
    editorWrap.setAttribute('aria-label', 'Edit note');
    editorWrap.hidden = true;

    editorArea = document.createElement('textarea');
    editorArea.setAttribute('data-note-editor', '');
    editorArea.setAttribute('aria-label', 'Note');
    editorArea.setAttribute('spellcheck', 'false');

    const actions = document.createElement('div');
    actions.setAttribute('data-note-editor-actions', '');

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.setAttribute('data-note-cancel', '');
    cancel.setAttribute('aria-label', 'Cancel');
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      hideEditor();
    });

    const save = document.createElement('button');
    save.type = 'button';
    save.setAttribute('data-note-save', '');
    save.setAttribute('aria-label', 'Save note');
    save.textContent = 'Save note';
    save.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const id = editorFor;
      const text = editorArea.value;
      if (!id) return;
      if (!text.trim()) {
        /* An empty or whitespace-only note is refused; the editor stays open. */
        try {
          editorArea.focus();
        } catch {
          /* ignore */
        }
        return;
      }
      hideEditor(false);
      api.add(id, text);
      if (!focusCardFor(id)) focusAnnotationTarget(id);
    });

    editorArea.addEventListener('keydown', (event) => {
      // Typing in the note editor must never reach the reader's global
      // shortcuts (which bind m/M to the Aa panel, Espace/Tab navigation, …).
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        hideEditor();
      }
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        save.click();
      }
    });

    editorWrap.addEventListener('keydown', (event) => {
      // Keys on Cancel/Save (or anything else inside the dialog) stay local.
      event.stopPropagation();
    });

    actions.append(cancel, save);
    editorWrap.append(editorArea, actions);
    root().append(editorWrap);
    return editorWrap;
  }

  function showEditor(annotationId) {
    if (!annotationId) return;
    const wrap = ensureEditor();
    if (!wrap) return;
    const clipEl = H.clip && H.clip();
    const surfaceEl = H.surface && H.surface();
    editorFor = annotationId;

    if (isPhone() || !clipEl || !surfaceEl) {
      wrap.style.visibility = '';
      wrap.style.left = '0px';
      wrap.style.right = '0px';
      wrap.style.width = 'auto';
      wrap.style.bottom = '0px';
      wrap.style.top = 'auto';
    } else {
      const clip = clipEl.getBoundingClientRect();
      const surface = surfaceEl.getBoundingClientRect();
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      const box = anchorFor(annotationId);
      const lineTop = box ? clip.top + box.top : clip.top + 40;
      const obstacles = [...chromeObstacles(), ...panelObstacleRects(), ...noteRectsInLayer()];
      if (layer) {
        for (const el of layer.querySelectorAll('[data-note-card]')) {
          const r = noteLayerRect(el);
          if (r) obstacles.push(r);
        }
      }
      const existingSideEl = layer
        ? layer.querySelector(`[data-marginal-note][data-annotation-id="${annotationId}"]`)
        : null;
      let noteSide = existingSideEl ? existingSideEl.getAttribute('data-note-side') : '';
      if (!noteSide && box) {
        const measure = H.measure ? Number(H.measure()) || clip.width : clip.width;
        const scrolledNow = (H.mode ? H.mode() : 'paginated') === 'scrolled';
        const pageNow = scrolledNow ? 0 : (H.page ? Number(H.page()) || 0 : 0);
        const aLeft = clip.left + (box.left - (scrolledNow ? 0 : pageNow * measure));
        const aRect = {
          left: aLeft,
          top: lineTop,
          right: aLeft + box.width,
          bottom: lineTop + box.height,
          width: box.width,
          height: box.height,
        };
        const sideOrder = orderSides(sideDistances(aRect, clip), { topReach: TOP_REACH, bottomReach: BOTTOM_REACH });
        noteSide = sideOrder[0] || 'right';
      }
      wrap.hidden = false;
      wrap.style.visibility = 'hidden';
      const preferred = noteSide === 'left' ? 'right' : noteSide === 'right' ? 'left' : 'right';
      const cols = marginColumns(clip, viewport);
      const order = preferred === 'left' ? ['left', 'right'] : ['right', 'left'];
      let placed = null;
      for (const side of order) {
        const col = cols[side];
        if (col.width < 120) continue;
        const width = Math.min(340, col.width);
        wrap.style.left = `${col.left}px`;
        wrap.style.right = 'auto';
        wrap.style.width = `${width}px`;
        wrap.style.top = `${VIEWPORT_INSET}px`;
        wrap.style.bottom = 'auto';
        const h = Math.max(80, wrap.getBoundingClientRect().height);
        const target = Math.max(
          VIEWPORT_INSET,
          Math.min(lineTop, viewport.height - h - VIEWPORT_INSET)
        );
        const rect = placeVertical({
          left: col.left,
          width,
          height: h,
          alignedTop: target,
          drift: viewport.height,
          bounds: { top: VIEWPORT_INSET, bottom: viewport.height - VIEWPORT_INSET },
          obstacles,
          gap: 8,
        });
        if (rect) {
          placed = { side, rect, width };
          break;
        }
      }
      if (!placed) {
        const side = cols[preferred] && cols[preferred].width >= 120 ? preferred : preferred === 'left' ? 'right' : 'left';
        const col = cols[side] || { left: VIEWPORT_INSET, width: Math.max(120, viewport.width - 16) };
        const width = Math.min(340, Math.max(120, col.width || 120));
        placed = {
          side,
          rect: { left: col.left, top: VIEWPORT_INSET, right: col.left + width, bottom: VIEWPORT_INSET + 160, width, height: 160 },
          width,
        };
      }
      wrap.style.left = `${placed.rect.left}px`;
      wrap.style.right = 'auto';
      wrap.style.width = `${placed.width}px`;
      wrap.style.top = `${placed.rect.top}px`;
      wrap.style.bottom = 'auto';
      wrap.style.visibility = '';
    }
    const existing = store.notes.find((n) => n.annotation_id === annotationId && !isConflictId(n.id));
    editorArea.value = existing ? existing.text : '';
    wrap.hidden = false;
    paint();
    try {
      editorArea.focus({ preventScroll: true });
    } catch {
      /* the textarea is still reachable with Tab */
    }
  }

  function focusAnnotationTarget(annotationId) {
    if (!annotationId || typeof document === 'undefined') return false;
    const candidates = [
      `[data-marginal-note][data-annotation-id="${annotationId}"]`,
      `[data-note-marker][data-annotation-id="${annotationId}"]`,
      '[data-marginal-note]',
      '[data-note-marker]',
    ];
    for (const sel of candidates) {
      const node = document.querySelector(sel);
      if (node && typeof node.focus === 'function') {
        try {
          node.focus({ preventScroll: true });
          return true;
        } catch {
          /* try the next target */
        }
      }
    }
    return false;
  }

  function focusCardFor(annotationId) {
    if (typeof document === 'undefined') return false;
    const card = document.querySelector('[data-note-card]');
    if (card && typeof card.focus === 'function') {
      try {
        card.focus({ preventScroll: true });
        return true;
      } catch {
        /* fall through to the mark */
      }
    }
    return false;
  }

  function hideEditor(returnFocus = true) {
    const wasOpen = Boolean(editorWrap && !editorWrap.hidden);
    const annotationId = editorFor;
    editorFor = null;
    if (!editorWrap) return;
    editorWrap.hidden = true;
    if (editorArea) editorArea.value = '';
    if (wasOpen) paint();
    if (wasOpen && returnFocus) {
      if (!focusCardFor(annotationId)) focusAnnotationTarget(annotationId);
    }
  }

  // ---------------------------------------------------------------- surface

  const api = {
    async ready() {
      try {
        await loading;
      } catch {
        /* an unreadable note store is an empty one */
      }
      try {
        await syncReady;
      } catch {
        /* a failed transport leaves the local document usable */
      }
      await settleLocal();
      try {
        await store.flush();
      } catch {
        /* the in-memory notes remain usable */
      }
      paint();
      await raf2();
    },

    list() {
      return store.notes
        .filter((note) => !isConflictId(note.id))
        .map((note) => ({
          id: note.id,
          annotationId: note.annotation_id,
          text: note.text,
          status: statusFor(note.annotation_id),
        }));
    },

    /** The live note records for a library export (no tombstones or conflicts). */
    exportNotes() {
      return liveNotesFrom(store.notes);
    },

    /** Merge imported note records atomically into the loaded document. */
    async importNotes(records) {
      try {
        await store.load();
      } catch {
        /* an unreadable document is an empty one; the merge below re-creates it */
      }
      const merged = mergeNoteList(store.notes, records);
      if (merged.added > 0) {
        store.notes = merged.notes;
        saves += 1;
        await saveNotes({});
        paint();
        refreshNotebook();
      }
      return {
        added: merged.added,
        unchanged: merged.unchanged,
        skipped: merged.skipped,
        notes: liveNotesFrom(store.notes),
      };
    },

    /** Restore one imported annotation's note body into the live document. */
    async importAnnotationNote(annotationId, text) {
      if (typeof annotationId !== 'string' || !annotationId) return false;
      if (typeof text !== 'string' || !text.trim()) return false;
      try {
        await store.load();
      } catch {
        /* an unreadable document is an empty one */
      }
      const existing = store.notes.find(
        (note) => note && note.annotation_id === annotationId && !isConflictId(note.id)
      );
      if (existing) {
        if (existing.text === text) return false;
        existing.text = text;
        existing.updated = nowIso();
        saves += 1;
        await saveNotes({});
        paint();
        refreshNotebook();
        return true;
      }
      const when = nowIso();
      const note = {
        id: newNoteId(),
        annotation_id: annotationId,
        text,
        created: when,
        updated: when,
      };
      store.notes.push(note);
      saves += 1;
      await saveNotes({});
      paint();
      refreshNotebook();
      return true;
    },

    add(annotationId, text) {
      if (typeof annotationId !== 'string' || !annotationId) return null;
      if (typeof text !== 'string') return null;
      if (!annotationExists(annotationId)) return null;
      const when = nowIso();
      const existing = store.notes.find((n) => n.annotation_id === annotationId && !isConflictId(n.id));
      if (existing) {
        existing.text = text;
        existing.updated = when;
        saves += 1;
        saveNotes({ successMessage: 'Note updated.' });
        emitEdit(existing);
        paint();
        refreshNotebook();
        return copyNote(existing);
      }
      const note = {
        id: newNoteId(),
        annotation_id: annotationId,
        text,
        created: when,
        updated: when,
      };
      store.notes.push(note);
      saves += 1;
      saveNotes({ successMessage: 'Note saved.' });
      emitCreate(note);
      paint();
      refreshNotebook();
      return copyNote(note);
    },

    update(noteId, text) {
      if (typeof noteId !== 'string' || typeof text !== 'string') return null;
      const note = store.notes.find((n) => n.id === noteId);
      if (!note) return null;
      note.text = text;
      note.updated = nowIso();
      saves += 1;
      saveNotes({ successMessage: 'Note updated.' });
      emitEdit(note);
      paint();
      refreshNotebook();
      return copyNote(note);
    },

    remove(noteId) {
      if (typeof noteId !== 'string') return false;
      const at = store.notes.findIndex((n) => n.id === noteId);
      if (at < 0) return false;
      const [note] = store.notes.splice(at, 1);
      if (opened === note.annotation_id) opened = null;
      saves += 1;
      saveNotes({ successMessage: 'Note deleted.' });
      if (note && !isConflictId(note.id)) emitDelete(note);
      paint();
      refreshNotebook();
      return true;
    },

    open(annotationId) {
      if (typeof annotationId !== 'string') return null;
      const note = store.notes.find((n) => n.annotation_id === annotationId && !isConflictId(n.id));
      if (!note) return null;
      reviewFor = null;
      opened = annotationId;
      paint();
      focusCardFor(annotationId);
      return { annotationId, noteId: note.id };
    },

    close() {
      const previous = opened || (reviewFor && reviewFor.annotationId);
      opened = null;
      reviewFor = null;
      paint();
      if (previous) focusAnnotationTarget(previous);
    },

    openReview(annotationId, options) {
      if (typeof annotationId !== 'string' || !annotationId) return false;
      openReviewFor(annotationId, options || {});
      return true;
    },

    setPlacement(annotationId, geometry) {
      try {
        if (typeof C.setPlacement === 'function') return C.setPlacement(annotationId, geometry);
      } catch {
        /* fall through */
      }
      return null;
    },

    clearPlacement(annotationId) {
      try {
        if (typeof C.clearPlacement === 'function') return C.clearPlacement(annotationId);
      } catch {
        /* fall through */
      }
      return null;
    },

    opened() {
      return opened;
    },

    paint() {
      paint();
    },

    revision() {
      return revision;
    },

    stats() {
      return {
        pulls,
        applies,
        saves,
        paints,
        mergePaints,
        revisions: revision,
        notes: store.notes.filter((note) => !isConflictId(note.id)).length,
      };
    },

    resolveConflict(noteId, conflictId) {
      return resolveConflictById(noteId, conflictId);
    },

    /** Open the optional note editor for a mark; marking itself never forces it. */
    showEditor(annotationId) {
      showEditor(annotationId);
      return true;
    },

    openEditor(annotationId) {
      showEditor(annotationId);
      return true;
    },
  };

  // Notes are opened from their own card, a phone marker, or the mark's edit
  // bar; creating a mark never forces the note editor open.
  if (typeof document !== 'undefined') {
    // A tap outside an open card dismisses it; the page underneath is never
    // dimmed by a scrim because none exists.
    document.addEventListener(
      'keydown',
      (event) => {
        if (!event) return;
        if (isEditing() && editorWrap) {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            hideEditor(true);
            return;
          }
          if (event.key === 'Tab') {
            if (typeof window !== 'undefined' && window.__gutterA11y && window.__gutterA11y.trapTab(event, editorWrap)) return;
            return;
          }
          return;
        }
        const card = layer && (opened || reviewFor) ? layer.querySelector('[data-note-card]') : null;
        if (card) {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            if (reviewFor) closeReview();
            else api.close();
            return;
          }
          if (event.key === 'Tab') {
            if (typeof window !== 'undefined' && window.__gutterA11y && window.__gutterA11y.trapTab(event, card)) return;
          }
        }
      },
      true
    );

    document.addEventListener(
      'pointerdown',
      (event) => {
        if (!opened && !reviewFor) return;
        const target = event.target;
        const card = layer && layer.querySelector('[data-note-card]');
        if (card && target && card.contains(target)) return;
        if (target && target.closest && target.closest('[data-note-marker]')) return;
        if (target && target.closest && target.closest('[data-note-status-marker]')) return;
        if (target && target.closest && target.closest('[data-note-overflow-marker]')) return;
        if (target && target.closest && target.closest('[data-marginal-note]')) return;
        if (target && target.closest && target.closest('[data-note-editor-wrap]')) return;
        if (reviewFor) closeReview();
        else api.close();
      },
      true
    );
  }

  ensureLayer();

  let resizePaintQueued = false;
  function schedulePaint() {
    if (resizePaintQueued) return;
    resizePaintQueued = true;
    const run = () => {
      resizePaintQueued = false;
      try {
        paint();
      } catch {
        /* ignore */
      }
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else if (typeof setTimeout === 'function') setTimeout(run, 0);
    else run();
  }

  try {
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => schedulePaint());
      const targets = [root(), H.clip && H.clip(), H.surface && H.surface(), H.text && H.text()].filter(Boolean);
      for (const target of targets) ro.observe(target);
    }
  } catch {
    /* layout hooks still repaint */
  }
  // The Aa panel, Marks sheet and reader mode/theme attributes change the
  // visible chrome without always resizing the page; repaint the note layer
  // when any of them opens, closes or changes so no stale lane/overflow state
  // survives a panel dismissal.
  try {
    if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
      const mo = new MutationObserver(() => schedulePaint());
      const observePanel = (el) => {
        if (!el) return;
        try {
          mo.observe(el, { attributes: true, attributeFilter: ['hidden', 'class', 'style'] });
        } catch {
          /* ignore */
        }
      };
      for (const sel of ['.g-panel', '[data-anchor-notebook]']) {
        for (const el of document.querySelectorAll(sel)) observePanel(el);
      }
      const readerRoot = root();
      if (readerRoot) {
        try {
          mo.observe(readerRoot, { attributes: true, attributeFilter: ['data-mode', 'data-theme'] });
        } catch {
          /* ignore */
        }
      }
      try {
        mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode', 'data-theme'] });
      } catch {
        /* ignore */
      }
      const matchesPanel = (node) =>
        Boolean(
          node &&
            node.nodeType === 1 &&
            ((node.matches && node.matches('.g-panel, [data-anchor-notebook]')) ||
              (node.querySelector && node.querySelector('.g-panel, [data-anchor-notebook]')))
        );
      const moAdd = new MutationObserver((mutations) => {
        let changed = false;
        for (const m of mutations) {
          if (layer && m.target && (m.target === layer || layer.contains(m.target))) continue;
          for (const node of m.addedNodes) {
            if (matchesPanel(node)) {
              for (const el of document.querySelectorAll('.g-panel, [data-anchor-notebook]')) observePanel(el);
              changed = true;
            }
          }
          for (const node of m.removedNodes) {
            if (matchesPanel(node)) changed = true;
          }
        }
        if (changed) schedulePaint();
      });
      const host = document.body || document.documentElement;
      if (host) moAdd.observe(host, { childList: true, subtree: true });
    }
  } catch {
    /* layout hooks still repaint */
  }
  try {
    if (typeof document !== 'undefined' && document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => {
        schedulePaint();
        if (typeof setTimeout === 'function') setTimeout(schedulePaint, 120);
      }).catch(() => {});
    }
  } catch {
    /* ignore */
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', () => schedulePaint(), { passive: true });
  }

  // In continuous mode the text scrolls under the clip; keep a placed note
  // beside its line instead of leaving it behind.  Paginated turns already
  // repaint through the controller's layout hook.
  let scrollQueued = false;
  const clipEl = H.clip && H.clip();
  if (clipEl && clipEl.addEventListener) {
    clipEl.addEventListener(
      'scroll',
      () => {
        if (scrollQueued || !store.notes.length) return;
        if ((H.mode && H.mode()) !== 'scrolled') return;
        scrollQueued = true;
        const run = () => {
          scrollQueued = false;
          paint();
        };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
        else run();
      },
      { passive: true }
    );
  }

  api.pushExisting = async () => {
    await settleLocal();
    if (!engine) return { pushed: 0, pulled: 0, conflicts: 0, note_ops: [] };
    for (const n of store.notes) {
      const has = engine.noteOps().some((op) => op.annotation_id === n.annotation_id && op.text === n.text);
      if (!has) await engine.addAnnotationNote({ annotation_id: n.annotation_id, text: n.text, note_id: n.id });
    }
    return syncNow();
  };
  api.rebind = (injected) => {
    engine = injected || null;
    syncReady = Promise.resolve();
  };

  try {
    window.__gutterNotes = api;
    const wiring = typeof window !== 'undefined' ? window.__gutterSyncWiring : null;
    window.__gutterSync = {
      ready: syncReady,
      configured: Boolean(engine),
      sync: wiring ? () => wiring.sync() : syncNow,
      restore: wiring ? () => wiring.restore() : restoreNow,
      syncNotes: syncNow,
      restoreNotes: restoreNow,
      pushExisting: api.pushExisting,
      rebind: api.rebind,
      engine: () => engine,
      revision: () => revision,
      stats: () => api.stats(),
      resolveConflict: (noteId, conflictId) => resolveConflictById(noteId, conflictId),
    };
  } catch {
    /* a windowless import (a unit test) just gets the mount object */
  }

  return {
    ready: api.ready,
    paint,
    removeForAnnotation(annotationId) {
      return deleteNoteForAnnotation(annotationId);
    },
    refreshNotebook,
    onChapter() {
      opened = null;
      reviewFor = null;
      hideEditor(false);
      paint();
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          try {
            paint();
          } catch {
            /* ignore */
          }
        });
      }
      if (typeof setTimeout === 'function') {
        setTimeout(() => {
          try {
            paint();
          } catch {
            /* ignore */
          }
        }, 90);
        setTimeout(() => {
          try {
            paint();
          } catch {
            /* ignore */
          }
        }, 260);
      }
    },
    onLayout() {
      paint();
    },
    showEditor,
  };
}

export default mountMarginalia;
