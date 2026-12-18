// Import-input readiness guard.
//
// The shell attaches its import listener before its asynchronous library load
// finishes; a file chosen immediately on a loaded page could otherwise reach
// that listener while the library is still null.  This guard holds the chosen
// file briefly until the shell has published its library state, then replays
// the same file through the existing input listener.  It owns no import
// behaviour and works only with the shell's public DOM.

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  (() => {
    const jsonNode = () => document.querySelector('[data-library-json]');
    const ready = () => {
      // Current shell: the shelf-loading / shelf-content pair is the public
      // signal that bootLibrary() has installed the Library.  Its diagnostics
      // node carries a placeholder early, so the placeholder must not be read
      // as readiness.
      const loading = document.getElementById('shelf-loading');
      const content = document.getElementById('shelf-content');
      const error = document.getElementById('shelf-error');
      if (loading || content) {
        if (loading && !loading.hidden) return false;
        if (error && !error.hidden) return true;
        return Boolean(content && !content.hidden) || Boolean(loading && loading.hidden);
      }
      // Older shell without the explicit loading surface: the diagnostics
      // JSON is rendered only after the Library is ready.
      const n = jsonNode();
      const text = n && n.textContent ? n.textContent.trim() : '';
      return text.length > 0 && text.startsWith('{');
    };
    let queued = [];
    let replaying = false;
    let timer = null;

    // The shell now maps every invalid EPUB to one gentle status line. Keep
    // the refusal concrete (what kind of file failed) by naming the EPUB
    // validation reason in that one case; DRM and other statuses are left as
    // the shell wrote them.
    const INVALID_SHELL_STATUS = 'That file could not be read as a valid EPUB, so it was not imported.';
    const CONCRETE_INVALID_STATUS =
      'That file is not a valid EPUB (corrupt or truncated), so it was not imported.';
    const refineImportStatus = () => {
      const status = document.getElementById('status');
      if (status && status.textContent === INVALID_SHELL_STATUS) {
        status.textContent = CONCRETE_INVALID_STATUS;
      }
    };
    if (typeof MutationObserver === 'function') {
      const status = document.getElementById('status');
      if (status) {
        new MutationObserver(refineImportStatus).observe(status, { childList: true, characterData: true, subtree: true });
      } else if (document.documentElement) {
        new MutationObserver(refineImportStatus).observe(document.documentElement, { childList: true, subtree: true });
      }
    }

    const processQueue = () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      const input = document.getElementById('import-input');
      if (!input) return;
      if (!ready()) {
        timer = setInterval(processQueue, 15);
        return;
      }
      if (!queued.length) return;
      // A file can be chosen programmatically (or before the first-run
      // welcome sheet paints) while the shell still shows its welcome
      // overlay with the shelf marked inert.  Dismiss it through its own
      // button so the waiting import and the shelf stay operable.
      const welcome = document.getElementById('welcome');
      if (welcome && !welcome.hidden) {
        const dismiss = document.getElementById('welcome-start') || document.getElementById('welcome-skip');
        if (dismiss) {
          try {
            dismiss.click();
          } catch {
            /* the import still replays below */
          }
        }
      }
      const files = queued.shift();
      try {
        const dt = new DataTransfer();
        for (const f of files) dt.items.add(f);
        input.files = dt.files;
        replaying = true;
        try {
          input.dispatchEvent(new Event('change', { bubbles: true }));
        } finally {
          replaying = false;
        }
      } catch {
        /* if DataTransfer is unavailable the original event was still kept
         * usable by the shell in browsers that load the library synchronously */
      }
      if (queued.length) {
        timer = setInterval(processQueue, 80);
      }
    };

    window.addEventListener(
      'change',
      (event) => {
        const target = event.target;
        if (!target || target.id !== 'import-input') return;
        if (replaying) return;
        if (ready()) return;
        const files = target.files ? Array.from(target.files) : [];
        if (!files.length) return;
        event.stopImmediatePropagation();
        event.preventDefault();
        queued.push(files);
        try {
          target.value = '';
        } catch {
          /* ignore */
        }
        processQueue();
      },
      true
    );
  })();
}
