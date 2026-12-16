// C14: "@" followed by part of a path finds a file in the working folder.
// The server ranks with this so a capped answer holds the best matches; the
// client keeps the server's order. A query matches when its characters appear
// in the path in order (a subsequence), the way editor file pickers match.

const BOUNDARY = /[/\\_\-. ]/;

function lastSegmentStart(path: string): number {
  return Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
}

/** Characters at these places start a word: after a separator, or an
 * upper-case letter after a lower-case one (camelCase). */
function startsWord(path: string, index: number): boolean {
  if (index === 0) return true;
  const before = path[index - 1]!;
  if (BOUNDARY.test(before)) return true;
  const here = path[index]!;
  return before === before.toLowerCase() && before !== before.toUpperCase() && here !== here.toLowerCase();
}

/** How well `path` matches `query`; null when it does not. Higher is better.
 * Matches in the file name beat matches spread across folders, word starts
 * and runs of adjacent characters count extra, and a shorter path wins a tie
 * in score. An empty query ranks shallow files first. */
export function fuzzyPathScore(path: string, query: string): number | null {
  const needle = query.replace(/\s+/g, "").toLowerCase();
  const depth = path.split(/[/\\]/).length - 1;
  if (!needle) return -depth * 10 - path.length / 100;
  const haystack = path.toLowerCase();
  const nameStart = lastSegmentStart(path);
  const name = haystack.slice(nameStart);
  // A query that spells part of the file name ranks above any scattered match.
  let score = 0;
  const inName = name.indexOf(needle);
  if (inName === 0) score += 80;
  else if (inName > 0) score += 50;
  else if (haystack.includes(needle)) score += 25;
  // Match the query's characters in order, from the file name's end of the
  // path where possible: try the name alone first, then the whole path.
  const from = needle.includes("/") || needle.includes("\\") ? 0 : subsequenceStart(haystack, needle, nameStart);
  let at = from;
  let previous = -2;
  for (const char of needle) {
    const found = haystack.indexOf(char, at);
    if (found === -1) return null;
    score += 1;
    if (startsWord(path, found)) score += 8;
    if (found === previous + 1) score += 6;
    if (found >= nameStart) score += 2;
    previous = found;
    at = found + 1;
  }
  return score - depth - path.length / 100;
}

/** Where to start matching: in the file name when the whole query fits
 * there, otherwise at the start of the path. */
function subsequenceStart(haystack: string, needle: string, nameStart: number): number {
  let at = nameStart;
  for (const char of needle) {
    const found = haystack.indexOf(char, at);
    if (found === -1) return 0;
    at = found + 1;
  }
  return nameStart;
}

/** The paths that match `query`, best first. Equal scores keep a stable,
 * readable order: shorter path, then alphabetical. */
export function rankPaths(paths: readonly string[], query: string): string[] {
  const scored: Array<{ path: string; score: number }> = [];
  for (const path of paths) {
    const score = fuzzyPathScore(path, query);
    if (score !== null) scored.push({ path, score });
  }
  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return scored.map((entry) => entry.path);
}
