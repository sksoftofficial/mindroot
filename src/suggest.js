// "Not found" errors that tell the model what to try next. Pure helpers: no I/O, no state.

function editDistance(a, b) {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length];
}

const key = (value) => value.toLowerCase();
const lastSegment = (value) => value.split(/::|\//).pop().trim();
const words = (value) => key(value).split(/[^a-z0-9]+/).filter((word) => word.length >= 3);

// True when `b` is `a` with up to two slips: none for very short names, one for short ones.
function isTypoOf(a, b) {
  const allowed = Math.min(a.length, b.length) < 3 ? 0 : Math.min(a.length, b.length) < 5 ? 1 : 2;
  return allowed > 0 && Math.abs(a.length - b.length) <= allowed && editDistance(a, b) <= allowed;
}

// Ranks names against a miss the way a reader would: the same name apart from case, a path
// prefix or suffix ('Storage' finds 'Architecture::Storage'), a typo in the whole name or in
// its last segment, or a distinctive word ('gundemix' finds 'home-user-projects-gundemix-mobile').
// At most `limit`, best first.
export function suggest(candidates, wanted, limit = 3) {
  if (typeof wanted !== "string" || !wanted.trim()) return [];
  const miss = key(wanted.trim());
  const missWords = words(miss);
  return candidates
    .flatMap((candidate) => {
      const name = key(candidate);
      const distance = editDistance(name, miss);
      const found = words(candidate);
      let tier;
      if (name === miss) tier = 1;
      else if (lastSegment(name) === lastSegment(miss)) tier = 2;
      else if ((miss.length >= 3 && name.includes(miss)) || (name.length >= 3 && miss.includes(name))) tier = 3;
      else if (
        missWords.length > 0 &&
        missWords.every((word) => found.includes(word) || (word.length >= 4 && found.some((other) => other.startsWith(word))))
      )
        tier = 4;
      else if (isTypoOf(name, miss) || isTypoOf(lastSegment(name), lastSegment(miss))) tier = 5;
      else return [];
      return [{ name: candidate, tier, distance }];
    })
    .sort((a, b) => a.tier - b.tier || a.distance - b.distance || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map((entry) => entry.name);
}

// " Did you mean: a, b?" — empty when nothing is close, so callers can append it blindly.
export function didYouMean(candidates, wanted) {
  const found = suggest(candidates, wanted);
  return found.length ? ` Did you mean: ${found.join(", ")}?` : "";
}

// "Sections: A, B, C." — the first `limit` names, then how many were left out.
export function listing(label, items, limit = 30) {
  const shown = items.slice(0, limit).map((item) => (item === "" ? '"" (text under the title, before the first ## heading)' : item));
  const more = items.length - shown.length;
  return `${label}: ${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}.`;
}
