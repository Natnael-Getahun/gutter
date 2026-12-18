// Presentation-only polish for Gutter's shared surface layer.
//
// This helper never changes state, storage, feature logic or event wiring.
// It hydrates the shared inline-SVG icon vocabulary in static HTML, adds the
// same icon grammar to JS-generated/injected markup, adjusts visible labels
// and moves long explanatory copy into labelled, keyboard-operable <details>
// disclosures so every screen keeps a short truth line in flow while all
// honest text remains present and readable.

import { hydrateIcons, iconSvg } from '../design/icons.js';

function makeDisclosure(summaryText, className = 'ui-disclosure compact-disclosure') {
  const details = document.createElement('details');
  details.className = className;
  details.dataset.polish = 'disclosure';
  const summary = document.createElement('summary');
  summary.textContent = summaryText;
  details.append(summary);
  return details;
}

function wrapNode(node, summaryText, className) {
  if (!node || node.closest('details.ui-disclosure')) return null;
  const parent = node.parentNode;
  if (!parent) return null;
  const details = makeDisclosure(summaryText, className);
  parent.insertBefore(details, node);
  details.append(node);
  return details;
}

function hasIcon(node) {
  return Boolean(node && node.querySelector && node.querySelector('.g-icon'));
}

function decorateButton(btn, iconName, { size = 'sm' } = {}) {
  if (!btn || !iconName) return;
  if (hasIcon(btn)) return;
  const text = (btn.textContent || '').replace(/\s+/g, ' ').trim();
  if (!text) {
    if (!btn.getAttribute('aria-label')) return;
    btn.innerHTML = iconSvg(iconName, { size });
    btn.dataset.iconDecor = iconName;
    return;
  }
  const svg = iconSvg(iconName, { size });
  if (!svg) return;
  btn.innerHTML = `${svg}<span class="btn-label"></span>`;
  const label = btn.querySelector('.btn-label');
  if (label) label.textContent = text;
  btn.dataset.iconDecor = iconName;
}

function decorateHeading(node, iconName, { size = 'sm' } = {}) {
  if (!node || !iconName || hasIcon(node)) return;
  const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
  if (!text) return;
  const svg = iconSvg(iconName, { size });
  if (!svg) return;
  node.innerHTML = `${svg}<span class="btn-label"></span>`;
  const label = node.querySelector('.btn-label');
  if (label) label.textContent = text;
  node.dataset.iconDecor = iconName;
}

function iconizeDetailsButton(btn) {
  if (!btn) return;
  const label = btn.getAttribute('aria-label') || 'Details';
  if (!btn.getAttribute('title')) btn.setAttribute('title', label);
  if (btn.dataset.detailsIcon === 'ellipsis' && hasIcon(btn)) return;
  btn.classList.add('icon-button', 'details-icon-button');
  btn.innerHTML = iconSvg('ellipsis', { size: 'md' });
  btn.dataset.detailsIcon = 'ellipsis';
  btn.dataset.iconDecor = 'ellipsis';
}

function polishIcons() {
  hydrateIcons(document);

  // Shelf cards, continue strip and Notebook group details.
  for (const btn of document.querySelectorAll('[data-details-sha]')) {
    if (btn.classList.contains('nb-book-details')) {
      decorateButton(btn, 'info', { size: 'sm' });
    } else {
      iconizeDetailsButton(btn);
    }
  }

  // Controls whose label is rewritten by owner modules: re-add the icon after
  // each rewrite without touching the label or the handler.
  decorateButton(document.getElementById('shelf-select-toggle'), 'square-check');
  decorateButton(document.getElementById('shelf-filters-more'), 'list-filter');
  for (const btn of document.querySelectorAll('.shelf-sync-action')) decorateButton(btn, 'refresh-cw', { size: 'sm' });
  for (const btn of document.querySelectorAll('.sync-sheet-action')) decorateButton(btn, 'refresh-cw', { size: 'sm' });
  decorateHeading(document.querySelector('.sync-sheet-title'), 'refresh-cw', { size: 'md' });
  for (const btn of document.querySelectorAll('.sync-sheet-link')) {
    const text = (btn.textContent || '').trim();
    decorateButton(btn, /close/i.test(text) ? 'x' : 'settings', { size: 'sm' });
  }
  decorateButton(document.getElementById('quickfind-details'), 'info', { size: 'sm' });

  // Notebook book-filter select uses the same chevron icon as Sort.
  for (const select of document.querySelectorAll('.nb-filter-select')) {
    if (select.parentElement && select.parentElement.classList.contains('select-wrap')) continue;
    const wrap = document.createElement('span');
    wrap.className = 'select-wrap';
    select.parentNode.insertBefore(wrap, select);
    wrap.append(select);
    const chev = document.createElement('span');
    chev.className = 'g-icon-slot select-chevron';
    chev.setAttribute('aria-hidden', 'true');
    chev.innerHTML = iconSvg('chevron-down', { size: 'sm' });
    wrap.append(chev);
  }

  // Paging rows (shelf and Notebook).
  for (const btn of document.querySelectorAll('.paging-row .tool-button')) {
    const text = (btn.textContent || '').trim();
    decorateButton(btn, /prev/i.test(text) ? 'chevron-left' : 'chevron-right', { size: 'sm' });
  }

  // Notebook generated controls.
  const nbLabelIcons = {
    Book: 'book-open',
    Status: 'square-check',
    Favourite: 'star',
    Collections: 'folder-plus',
    Tags: 'tag',
    Colours: 'palette',
  };
  for (const label of document.querySelectorAll('#notebook .nb-filter-label')) {
    const text = (label.textContent || '').trim();
    if (nbLabelIcons[text]) decorateHeading(label, nbLabelIcons[text], { size: 'sm' });
  }
  decorateButton(document.getElementById('notebook-tags-more'), 'tag', { size: 'sm' });
  for (const btn of document.querySelectorAll('#notebook .nb-open')) decorateButton(btn, 'arrow-right', { size: 'sm' });
  for (const btn of document.querySelectorAll('#notebook .nb-empty .quiet-action')) decorateButton(btn, 'info', { size: 'sm' });
  for (const btn of document.querySelectorAll('#notebook .nb-empty .nb-clear-inline')) decorateButton(btn, 'x', { size: 'sm' });

  // Insights generated controls and state titles.
  for (const title of document.querySelectorAll('#insights .insights-state-title')) {
    const text = (title.textContent || '').trim();
    if (/could not be read/i.test(text)) decorateHeading(title, 'triangle-alert', { size: 'md' });
    else decorateHeading(title, 'chart-column', { size: 'md' });
  }
  for (const btn of document.querySelectorAll('#insights .insights-book-actions .quiet-action')) {
    const text = (btn.textContent || '').trim();
    decorateButton(btn, /details/i.test(text) ? 'info' : 'book-open', { size: 'sm' });
  }
  for (const btn of document.querySelectorAll('#insights .quiet-action, #insights .tool-button')) {
    if (btn.closest('.insights-book-actions')) continue;
    if (btn.closest('.insights-period-switch')) continue;
    const text = (btn.textContent || '').trim();
    let icon = '';
    if (/go to library/i.test(text)) icon = 'library';
    else if (/open book/i.test(text)) icon = 'book-open';
    else if (/edit daily goal/i.test(text)) icon = 'pencil';
    else if (/clear daily goal/i.test(text)) icon = 'trash';
    else if (/set a daily goal/i.test(text)) icon = 'target';
    else if (/save goal/i.test(text)) icon = 'check';
    else if (/^cancel$/i.test(text)) icon = 'x';
    if (icon) decorateButton(btn, icon, { size: 'sm' });
  }

  // Sync settings generated buttons.
  for (const btn of document.querySelectorAll('.sync-settings-actions button')) {
    const text = (btn.textContent || '').trim();
    let icon = '';
    if (/^save$/i.test(text)) icon = 'check';
    else if (/^unlock$/i.test(text)) icon = 'lock';
    else if (/^forget$/i.test(text)) icon = 'trash';
    if (icon) decorateButton(btn, icon, { size: 'sm' });
  }
  for (const btn of document.querySelectorAll('.sync-conflict-open')) decorateButton(btn, 'triangle-alert', { size: 'sm' });

  // Library Recently removed row actions generated by durable.js.
  for (const btn of document.querySelectorAll('.trash-row-actions button, .recently-removed-actions button')) {
    const text = (btn.textContent || '').trim();
    let icon = '';
    if (/restore/i.test(text)) icon = 'rotate-ccw';
    else if (/delete/i.test(text)) icon = 'trash';
    if (icon) decorateButton(btn, icon, { size: 'sm' });
  }
}

function polishFolioLabels() {
  for (const btn of document.querySelectorAll('.g-bookmark-toggle')) {
    if (btn.textContent.trim() === 'Ribbon') btn.textContent = 'Bookmark';
  }
  for (const empty of document.querySelectorAll('.g-bookmarks-empty')) {
    const text = empty.textContent || '';
    if (/use the ribbon/i.test(text)) {
      empty.textContent = text.replace(/use the ribbon/gi, 'use Bookmark');
    }
  }
}

function polishSettings() {
  for (const note of document.querySelectorAll('.sync-honest-note')) {
    if (note.closest('details.ui-disclosure')) continue;
    wrapNode(note, 'About tokens and privacy', 'ui-disclosure sync-disclosure');
  }
  for (const scope of document.querySelectorAll('[data-sync-scope]')) {
    if (scope.closest('details.ui-disclosure')) continue;
    if (scope.parentElement && scope.parentElement.dataset.polish === 'sync-scope-wrap') continue;
    const heading = scope.querySelector('.sync-scope-heading');
    const details = makeDisclosure(
      (heading && heading.textContent.trim()) || 'What your configured sync carries',
      'ui-disclosure sync-disclosure'
    );
    details.dataset.polish = 'sync-scope-wrap';
    scope.parentNode.insertBefore(details, scope);
    details.append(scope);
  }
  for (const privacy of document.querySelectorAll('.sync-sheet-privacy')) {
    if (privacy.closest('details.ui-disclosure')) continue;
    wrapNode(privacy, 'Where your data goes', 'ui-disclosure sync-disclosure');
  }
}

function polishNotebook() {
  for (const body of document.querySelectorAll('#notebook .nb-empty .nb-empty-body')) {
    if (body.closest('details.ui-disclosure')) continue;
    if ((body.textContent || '').trim().length < 120) continue;
    // Keep a short action line visible; the longer explanation is disclosed.
    wrapNode(body, 'About marks and notes', 'ui-disclosure nb-disclosure');
  }
}

function polishInsights() {
  const corruptText = document.getElementById('insights-corrupt-text');
  if (corruptText && !corruptText.closest('details.ui-disclosure')) {
    const host = corruptText.parentElement;
    if (host) {
      if (!host.querySelector('.insights-truth')) {
        const truth = document.createElement('p');
        truth.className = 'ui-truth insights-truth';
        truth.textContent = 'Your books, marks and notes are unchanged.';
        host.insertBefore(truth, corruptText);
      }
      wrapNode(corruptText, 'What happened to the history file', 'ui-disclosure insights-disclosure');
    }
  }
  const states = [document.getElementById('insights-empty')];
  for (const state of states) {
    if (!state) continue;
    for (const p of state.querySelectorAll(':scope > p')) {
      if (p.closest('details.ui-disclosure')) continue;
      if ((p.textContent || '').trim().length < 140) continue;
      wrapNode(p, 'About reading history', 'ui-disclosure insights-disclosure');
    }
  }
  for (const p of document.querySelectorAll('#insights .insights-quiet')) {
    if (p.closest('details.ui-disclosure')) continue;
    if ((p.textContent || '').trim().length < 140) continue;
    const summary = /daily goal/i.test(p.textContent || '')
      ? 'About the daily goal'
      : 'About this view';
    wrapNode(p, summary, 'ui-disclosure insights-disclosure');
  }
}

function polishConflict() {
  for (const intro of document.querySelectorAll('#conflict-body .conflict-intro')) {
    if (intro.closest('details.ui-disclosure')) continue;
    if ((intro.textContent || '').trim().length < 100) continue;
    wrapNode(intro, 'How conflicts work', 'ui-disclosure conflict-disclosure');
  }
}

function polishMarksSheet() {
  for (const hint of document.querySelectorAll(
    '[data-anchor-notebook] .g-marks-count:not([data-anchor-count])'
  )) {
    if (hint.closest('details.ui-disclosure')) continue;
    wrapNode(hint, 'Highlight mode and moving notes', 'ui-disclosure marks-disclosure');
  }
}

function polishAll() {
  polishIcons();
  polishFolioLabels();
  polishSettings();
  polishNotebook();
  polishInsights();
  polishConflict();
  polishMarksSheet();
}

if (typeof document !== 'undefined') {
  let scheduled = false;
  const run = () => {
    if (scheduled) return;
    scheduled = true;
    const tick = () => {
      scheduled = false;
      try {
        polishAll();
      } catch {
        /* presentational polish never blocks the product */
      }
    };
    if (typeof queueMicrotask === 'function') queueMicrotask(tick);
    else Promise.resolve().then(tick);
  };
  const start = () => {
    run();
    try {
      const observer = new MutationObserver(run);
      observer.observe(document.documentElement, { childList: true, subtree: true });
    } catch {
      /* static pass already ran */
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
}
