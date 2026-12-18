// The reader's anchor seam.
//
// The reading page owns layout and the person's chrome; this seam owns the
// mark.  reader.js imports it once and calls its hooks at the points where the
// page changes shape: a chapter rendered, a mode change, a page turn, a resize
// and a reading-set change.  The controller (packages/anchors/) holds the pure
// resolver, the OPFS notebook, the overlay and the public automation surface.
//
// The marginalia mount is the one addition: it hangs a separate note layer off
// the page root and repaints it after each of the controller's layout hooks.
// The controller's own behaviour (resolver, notebook bytes, overlay, public
// functions) is not changed.  Nothing here mutates the chapter's text nodes.

import { createAnchorController } from '../../packages/anchors/controller.js';
import { mountMarginalia } from '../marginalia/mount.js';

export function createAnchorSeam(hooks) {
  const controller = createAnchorController(hooks);

  // The note layer reads the controller's painted overlay boxes; it is never
  // the source of an annotation and never writes the anchor's document.
  const notes = mountMarginalia({ controller, hooks });

  const chapterHook = controller.onChapter;
  const layoutHook = controller.onLayout;
  const removeHook = controller.remove;

  // Removing a mark (from its open card, the Marks list, or a remote
  // tombstone) also removes its attached note and writes the empty-text note
  // tombstone, then repaints the note layer.
  controller.remove = function removeWithNote(id) {
    const removed = removeHook.call(controller, id);
    try {
      notes.removeForAnnotation(id);
    } catch {
      /* the mark is gone; the next paint reflects the remaining notes */
    }
    try {
      notes.paint();
    } catch {
      /* ignore */
    }
    return removed;
  };

  controller.onChapter = async function onChapterWithMarginalia(chapter, index) {
    try {
      await chapterHook.call(controller, chapter, index);
    } finally {
      notes.onChapter();
    }
  };

  controller.onLayout = function onLayoutWithMarginalia(...args) {
    try {
      return layoutHook.apply(controller, args);
    } finally {
      notes.onLayout();
    }
  };

  return controller;
}

export default createAnchorSeam;
