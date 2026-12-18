// A small, honest save-failure notice inside #reader.
//
// Both the annotation controller and the marginalia mount share this surface
// so a failed OPFS write is visible, announced, and offers a keyboard-reachable
// retry instead of failing silently or announcing a false success.  The
// element is removed on success so a stale hidden notice can never be mistaken
// for the current state.

const CSS_ID = 'gutter-save-notice-css';
const NOTICE_CSS = `
[data-save-notice]{position:fixed;left:50%;bottom:20px;transform:translateX(-50%);z-index:90;
  display:flex;align-items:center;gap:10px;box-sizing:border-box;
  max-width:calc(100vw - 24px);padding:8px 10px;margin:0;
  background:var(--card,#fbf7ee);color:var(--ink,#2a241d);
  border:1px solid var(--rule,#d8cdb8);border-radius:6px;box-shadow:0 8px 24px rgba(0,0,0,0.18);
  font-family:'Literata','Iowan Old Style','Palatino Linotype',Palatino,Georgia,serif;
  font-size:12px;line-height:1.4;pointer-events:auto}
[data-save-notice][hidden]{display:none!important}
[data-save-notice] [data-save-notice-text]{display:block}
[data-save-notice] [data-save-retry]{flex:0 0 auto;margin:0;padding:0 10px;
  min-width:44px;min-height:44px;box-sizing:border-box;
  background:transparent;color:var(--ink,#2a241d);border:1px solid var(--rule,#d8cdb8);
  border-radius:4px;font:inherit;font-size:12px;cursor:pointer}
[data-save-notice] [data-save-retry]:hover{border-color:var(--accent,#7a5c2e);color:var(--accent,#7a5c2e)}
[data-save-notice] [data-save-retry]:focus-visible{outline:2px solid var(--accent,#7a5c2e);outline-offset:2px}
[data-save-notice] [data-save-retry][disabled]{opacity:0.6;cursor:default}
`;

let seq = 0;

function injectNoticeCss(doc) {
  if (!doc || doc.getElementById(CSS_ID)) return;
  const style = doc.createElement('style');
  style.id = CSS_ID;
  style.textContent = NOTICE_CSS;
  (doc.head || doc.documentElement).append(style);
}

/** Show or update one surface's save-failure notice with a Retry control. */
export function showSaveNotice(host, key, message, retry) {
  if (!host || typeof document === 'undefined') return null;
  const doc = host.ownerDocument || document;
  injectNoticeCss(doc);
  const k = String(key || 'default');
  let el = host.querySelector(`[data-save-notice][data-save-notice-kind="${k}"]`);
  if (!el) {
    el = doc.createElement('div');
    el.setAttribute('data-save-notice', '');
    el.setAttribute('data-save-notice-kind', k);
    el.setAttribute('role', 'alert');
    el.setAttribute('aria-live', 'assertive');
    el.setAttribute('aria-atomic', 'true');
    const text = doc.createElement('span');
    text.setAttribute('data-save-notice-text', '');
    const button = doc.createElement('button');
    button.type = 'button';
    button.setAttribute('data-save-retry', '');
    button.setAttribute('aria-label', 'Retry save');
    button.textContent = 'Retry';
    el.append(text, button);
    host.append(el);
  }
  const text = el.querySelector('[data-save-notice-text]');
  if (text) text.textContent = String(message || '');
  el.hidden = false;
  const token = String(++seq);
  el.setAttribute('data-save-notice-seq', token);
  const button = el.querySelector('[data-save-retry]');
  if (button) {
    button.disabled = false;
    button.onclick = (event) => {
      if (event) {
        event.preventDefault();
        event.stopPropagation();
      }
      if (button.disabled) return;
      button.disabled = true;
      Promise.resolve()
        .then(() => (typeof retry === 'function' ? retry() : false))
        .then(
          (ok) => {
            if (ok !== false) {
              if (el.isConnected) el.remove();
            } else if (el.getAttribute('data-save-notice-seq') === token) {
              button.disabled = false;
            }
          },
          () => {
            if (el.getAttribute('data-save-notice-seq') === token) button.disabled = false;
          }
        );
    };
  }
  return el;
}

/** Remove one surface's save-failure notice (called after a successful write). */
export function clearSaveNotice(host, key) {
  if (!host) return;
  const k = String(key || 'default');
  const el = host.querySelector(`[data-save-notice][data-save-notice-kind="${k}"]`);
  if (el) el.remove();
}
