// Bring your setup, piece 2: whether two points say the same, or cannot both
// be followed. Only from their words, so it is careful both ways: two points
// are the same only when every number, name and "not" in them agrees, and a
// possible contradiction is a question for the person, never an answer.
import { jaccard, shingles } from "../knowledge/minhash.ts";
import { normaliseName } from "../knowledge/store.ts";
import { tokenize } from "../knowledge/retrieve.ts";

const SAME = 0.9;
const ABOUT_THE_SAME = 0.6;

const NOT = new Set(["not", "never", "no", "dont", "don", "avoid", "without", "stop", "isnt", "cannot", "cant", "wont", "shouldnt", "mustnt", "instead"]);
const SMALL = new Set(("a an and any are as at be by do does for from have i if in is it its me my of on or our please should so that the their them then there these this to use using we when with you your "
  + "always must all every ever only will can may just t s").split(" "));

export interface Compared {
  /** Single spaces, lower case, no list marks or emphasis. */
  plain: string;
  shingles: Set<string>;
  words: Set<string>;
  nots: number;
  /** What must agree to the letter: numbers and names in code marks. */
  exact: string;
}

export function comparable(text: string): Compared {
  const plain = normaliseName(text.replace(/^(?:[-*+]|\d+[.)])\s+/gm, "").replace(/\*\*|__|(?<!\w)[*_]|[*_](?!\w)/g, "")).replace(/[’']/g, "").replace(/[.!;,:\s]+$/, "");
  const all = tokenize(plain);
  return {
    plain, shingles: shingles(plain), nots: all.filter((word) => NOT.has(word)).length,
    words: new Set(all.filter((word) => !NOT.has(word) && !SMALL.has(word))),
    exact: [...text.matchAll(/`[^`\n]+`|\d+(?:[.,:]\d+)*/g)].map((match) => match[0].toLowerCase()).sort().join("\0"),
  };
}

export function same(a: Compared, b: Compared): boolean {
  if (a.plain === b.plain) return true;
  return a.nots === b.nots && a.exact === b.exact && sameWords(a.words, b.words) && jaccard(a.shingles, b.shingles) >= SAME;
}

const sameWords = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((word) => b.has(word));

/** About the same thing, yet one says not to, or they give another value. */
export function mayContradict(a: Compared, b: Compared): boolean {
  if (a.words.size === 0 || b.words.size === 0 || same(a, b)) return false;
  const only = (x: ReadonlySet<string>, y: ReadonlySet<string>) => [...x].filter((word) => !y.has(word)).length;
  const aOnly = only(a.words, b.words);
  const bOnly = only(b.words, a.words);
  const shared = a.words.size - aOnly;
  if ((a.nots > 0) !== (b.nots > 0)) return shared / Math.min(a.words.size, b.words.size) >= ABOUT_THE_SAME && shared / Math.max(a.words.size, b.words.size) >= ABOUT_THE_SAME / 2;
  // The same sentence with one value changed: "indent with 2 spaces", "with 4".
  return a.nots === b.nots && shared >= 2 && aOnly === 1 && bOnly === 1 && shared / (shared + 2) >= 0.5;
}
