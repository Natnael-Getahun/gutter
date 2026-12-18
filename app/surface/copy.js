// Presentation-only copy guard for Gutter's shared surface layer.
//
// Some owner modules generate headings from a title and a field label. When
// both name the same thing (for example a reading-goal conflict), the heading
// would read "Reading goal · Reading goal". This helper deduplicates that
// displayed text without touching any state, label source or feature logic.

function dedupeConflictHeadings() {
  for (const heading of document.querySelectorAll('.conflict-card > h3')) {
    const text = heading.textContent || '';
    const parts = text.split(' · ');
    if (parts.length !== 2) continue;
    const left = parts[0].trim();
    const right = parts[1].trim();
    if (left && left === right && text !== left) heading.textContent = left;
  }
}

if (typeof document !== 'undefined') {
  const run = () => dedupeConflictHeadings();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, { once: true });
  else run();
  const observer = new MutationObserver(run);
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
}
