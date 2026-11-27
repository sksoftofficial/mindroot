// Exact-text search/replace for note sections. Pure functions: no I/O, no state.

// Typographic quotes, dashes and spaces collapse to their ASCII look-alikes. Every
// replacement is one UTF-16 unit, so offsets in the normalized text map 1:1 onto the original.
const normalizeForMatch = (value) =>
  value
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");

function occurrences(text, search) {
  const found = [];
  if (!search) return found;
  let from = text.indexOf(search);
  while (from !== -1) {
    found.push({ start: from, end: from + search.length });
    from = text.indexOf(search, from + search.length);
  }
  return found;
}

// Non-overlapping places where `search` occurs in `text`. Exact matches count first; only when
// there are none do matches that differ by typographic quotes, dashes or spaces.
export function findMatches(text, search) {
  const exact = occurrences(text, search);
  return exact.length ? exact : occurrences(normalizeForMatch(text), normalizeForMatch(search));
}

export function replaceMatches(text, matches, replacement) {
  let out = "";
  let last = 0;
  for (const { start, end } of matches) {
    out += text.slice(last, start) + replacement;
    last = end;
  }
  return out + text.slice(last);
}

// Where else in the note `search` occurs, for a miss caused by editing the wrong section.
export function foundElsewhere(sections, current, search) {
  const paths = sections.filter((s) => s.path !== current && findMatches(s.body, search).length).map((s) => s.path);
  if (!paths.length) return undefined;
  const names = paths.map((p) => `'${p}'`).join(", ");
  return `It does occur in section${paths.length > 1 ? "s" : ""} ${names} of this note: retry with that heading_path.`;
}

const HINT_LINES = 10;
const HINT_LINE_CHARS = 300;

const words = (line) =>
  normalizeForMatch(line).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= 2);

// Why an old_string missed, so the next attempt can succeed without re-reading the section:
// new_string is already there (often an edit that already applied), or the lines closest to
// old_string, verbatim, to copy from.
export function missHint(text, oldString, newString) {
  if (newString.trim().length >= 20 && normalizeForMatch(text).includes(normalizeForMatch(newString))) {
    return "new_string is already in this section, so this edit may already be applied.";
  }
  const lines = text.split("\n").map((line) => new Set(words(line)));
  const linesWith = new Map();
  for (const tokens of lines) {
    for (const token of tokens) linesWith.set(token, (linesWith.get(token) ?? 0) + 1);
  }
  // A rare word places a line far better than a common one, so a word counts for 1 / (lines
  // containing it); a word the section lacks counts as little as one found on every line.
  const weight = (token) => 1 / (linesWith.get(token) ?? Math.max(lines.length, 1));
  const recall = (tokens, index) => {
    let hit = 0;
    let total = 0;
    for (const token of tokens) {
      total += weight(token);
      if (lines[index]?.has(token)) hit += weight(token);
    }
    return total ? hit / total : 0;
  };
  const wanted = oldString
    .split("\n")
    .map((line, index) => ({ tokens: words(line), index }))
    .filter((entry) => entry.tokens.length);
  if (!wanted.length) return undefined;
  // Every line of old_string votes for where old_string starts: its best-matching line, minus its own offset.
  const votes = new Map();
  for (const { tokens, index } of wanted) {
    let best = 0;
    let at = -1;
    lines.forEach((_, candidate) => {
      const score = recall(tokens, candidate);
      if (score > best) {
        best = score;
        at = candidate;
      }
    });
    if (best < 0.5) continue;
    const start = at - index;
    votes.set(start, (votes.get(start) ?? 0) + 1);
  }
  const [start, count] = [...votes].reduce((top, vote) => (vote[1] > top[1] ? vote : top), [0, 0]);
  // Less than half the lines agree on a place: nothing worth showing.
  if (count * 2 < wanted.length) return undefined;
  const matched = wanted
    .filter(({ tokens, index }) => recall(tokens, start + index) >= 0.5)
    .map(({ index }) => start + index);
  const from = matched[0];
  if (from === undefined) return undefined;
  const to = Math.min(matched.at(-1) + 1, from + HINT_LINES);
  return [
    "The closest lines in the section:",
    ...text
      .split("\n")
      .slice(from, to)
      .map((line) => (line.length > HINT_LINE_CHARS ? `${line.slice(0, HINT_LINE_CHARS)}…` : line)),
  ].join("\n");
}
