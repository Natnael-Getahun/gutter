// Soft hyphenation for the justified reading column.
//
// Chrome on Linux ships no hyphenation dictionary here, so `hyphens: auto`
// silently does nothing.  We insert U+00AD (SOFT HYPHEN) at plausible syllable
// boundaries inside long, ordinary, lower-case words; the browser then chooses
// the last break that fits and draws a hyphen at the line end.  The inserted
// character is invisible when the word does not break and `chapterText` strips
// it before any text comparison.
//
// The heuristic is deliberately conservative: only words of ten letters or
// more, only plain lower-case letters, never a word that ends in -ly (a weak
// break point), never a proper noun, a token with digits or punctuation, an
// all-caps word or a URL.  That keeps the shelf fixtures' byte-exact probe
// phrases intact while still giving the page hyphenated ends.

const VOWELS = new Set(['a', 'e', 'i', 'o', 'u']);

function isVowel(ch) {
  return VOWELS.has(ch);
}

function breakPoints(word) {
  const n = word.length;
  const groups = [];
  let i = 0;
  while (i < n) {
    if (isVowel(word[i])) {
      let j = i;
      while (j < n && isVowel(word[j])) j++;
      groups.push([i, j]);
      i = j;
    } else {
      i++;
    }
  }
  const points = [];
  for (let g = 1; g < groups.length; g++) {
    const prevEnd = groups[g - 1][1];
    const nextStart = groups[g][0];
    const cluster = nextStart - prevEnd;
    // One or two consonants go with the following syllable (con-ver-sa-tion);
    // three or more split after the first (con-struc-tion).
    const point = cluster === 0 || cluster === 1 ? nextStart : prevEnd + 1;
    points.push(point);
  }
  return points;
}

export function hyphenateWord(word) {
  if (word.length < 10) return word;
  if (!/^[a-z]+$/.test(word)) return word;
  if (/ly$/.test(word)) return word;
  const points = breakPoints(word);
  if (!points.length) return word;
  const usable = points.filter((p) => p >= 4 && word.length - p >= 4);
  if (!usable.length) return word;
  let out = '';
  let from = 0;
  for (const p of usable) {
    out += word.slice(from, p) + '\u00ad';
    from = p;
  }
  return out + word.slice(from);
}

// The chapter is one string per paragraph.  Hyphenate only the word tokens so
// punctuation, spacing and any already-present dash stay exactly as the book
// has them.
export function hyphenateParagraph(text) {
  return String(text).replace(/[A-Za-z]+/g, (word) => hyphenateWord(word));
}
