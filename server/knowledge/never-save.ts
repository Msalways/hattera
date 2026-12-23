// Memory eval fix M3: what knowledge never saves (the owner's "never saved"
// list, as Claude Code and claude.ai keep one): credentials (API keys and
// tokens by their known formats, and long random strings), passwords, door,
// alarm and PIN codes stated as codes, card and bank numbers, and government
// ids. Rules only, no model: the same text always gives the same answer.
//
// - store.ts addEpisode redacts them from an episode's text before it is
//   written, so the raw words kept in hattera.db never hold them (and no
//   quoted span, which is cut from that text, can).
// - extract.ts rejects a fact whose statement, value or search terms hold
//   one, or a redaction mark, before anything is stored; the extraction
//   prompt also tells the model never to record them.
//
// Precision first, as in shared/redact.ts: a number is a card only when its
// Luhn check passes, an IBAN only when its check digits do, and a long
// string counts as random only when it mixes upper and lower case letters
// with several digits, so commit ids, UUIDs, links and code words stay.
import { mask, secretSpans } from "../../shared/redact.ts";

export type NeverSaveKind = "key" | "password" | "code" | "card" | "bank" | "government_id";

export interface NeverSaveHit {
  kind: NeverSaveKind;
  start: number;
  end: number;
}

/** The mark redaction leaves (shared/redact.ts mask). */
const MARK = /«redacted \d+ chars»/;

/** Keys in a looser shape than the shared patterns take: test keys written
 * with a word in them. */
const KEY_FORMATS = [/\b[rs]k_(?:test|live)_[A-Za-z0-9_]{10,}/g];
/** A long run of key characters; random() decides. */
const LONG_TOKEN = /(?<![A-Za-z0-9_+=-])[A-Za-z0-9_+=-]{24,}(?![A-Za-z0-9_+=-])/g;
/** "password is X", "password: X", "password for the bank is X". A word
 * right after "password" makes it part of a compound ("password hint",
 * "password manager", "password policy"), whose value is not a password:
 * only a phrase that starts with a preposition may come between. Before,
 * "the deploy password hint is the dog's name" lost the fact as holding the
 * password "the" (live verification, 2026-12-20). */
const PASSWORD = /\b(?:password|passphrase|passwd|pwd)\b(?:\s+(?:for|to|of|on|at|in|with)\b[^\n.]{0,36}?)?\s*(?:\bis\b|[:=])\s*["']?([^\s"']+)/gi;
const CODE = /(?:\b(?:door|gate|entry|entrance|building|alarm|lock|lockbox|key ?safe|safe|garage|access|security|parking)\s+code|\bpin(?:\s+(?:code|number))?|\bpasscode)\b[^\n.\d]{0,20}?(\d(?:[\d#*]|[ -](?=\d)){2,15}#?)/gi;
const CARD = /(?<![\d-])\d(?:[ -]?\d){12,18}(?![\d-])/g;
const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,32}/g;
const BANK = /(?:\b(?:account|acct)\s*(?:number|no\b\.?|#)|\brouting\s+number|\bsort\s+code|\bbsb)\b[^\n.\d]{0,20}?(\d(?:\d|[ -](?=\d)){4,24})/gi;
const SSN = /\b\d{3}-\d{2}-\d{4}\b/g;
const GOVERNMENT_ID = /\b(?:passport|social security|ssn|national insurance|national id|identity card|id card|driver'?s licen[cs]e|tax id|bsn|personal id)(?:\s+(?:number|no\b\.?|#))?\b[^\n.]{0,20}?(?:\bis\b|[:#])?\s*([A-Z0-9][A-Z0-9-]{4,19})\b/gi;

const digits = (value: string) => value.replace(/\D/g, "").length;

/** Luhn's check, as card numbers carry it. */
function luhn(number: string): boolean {
  let sum = 0;
  for (let index = 0; index < number.length; index += 1) {
    let digit = Number(number[number.length - 1 - index]);
    if (index % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

/** ISO 13616's check: the IBAN read as a number is 1 modulo 97. */
function ibanValid(compact: string): boolean {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(compact)) return false;
  const moved = compact.slice(4) + compact.slice(0, 4);
  let rest = 0;
  for (const char of moved) {
    const value = /\d/.test(char) ? char : String(char.charCodeAt(0) - 55);
    for (const digit of value) rest = (rest * 10 + Number(digit)) % 97;
  }
  return rest === 1;
}

/** Shannon entropy in bits per character. */
function entropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) bits -= (count / value.length) * Math.log2(count / value.length);
  return bits;
}

/** A string that looks generated: upper and lower case letters, at least
 * three digits with one inside the run, and high entropy. */
function random(value: string): boolean {
  return /[A-Z]/.test(value) && /[a-z]/.test(value) && digits(value) >= 3 && /\d[A-Za-z]/.test(value) && entropy(value) >= 3.5;
}

/** Every item never saved in `text`, as offsets in `text`, in order;
 * overlapping finds are one, of the kind of the longer. */
export function findNeverSave(text: string): NeverSaveHit[] {
  const hits: NeverSaveHit[] = [];
  const add = (kind: NeverSaveKind, start: number, end: number) => {
    if (end > start) hits.push({ kind, start, end });
  };
  const each = (re: RegExp, found: (match: RegExpExecArray) => void) => {
    for (const match of text.matchAll(new RegExp(re.source, re.flags.includes("d") ? re.flags : `${re.flags}d`))) found(match);
  };
  const group = (kind: NeverSaveKind, re: RegExp, accept: (value: string) => boolean = () => true) => each(re, (match) => {
    const at = match.indices?.[1];
    if (at && accept(match[1]!)) add(kind, at[0], at[1]);
  });

  for (const span of secretSpans(text)) add("key", span.start, span.end);
  for (const re of KEY_FORMATS) each(re, (match) => add("key", match.index, match.index + match[0].length));
  each(LONG_TOKEN, (match) => { if (random(match[0])) add("key", match.index, match.index + match[0].length); });
  group("password", PASSWORD, (value) => !MARK.test(value));
  group("code", CODE);
  each(CARD, (match) => {
    const number = match[0].replace(/\D/g, "");
    if (number.length >= 13 && number.length <= 19 && luhn(number)) add("card", match.index, match.index + match[0].length);
  });
  each(IBAN, (match) => {
    // The longest prefix that checks out: a word in capitals after it is not part of it.
    for (let end = match[0].length; end >= 15; end -= 1) {
      const candidate = match[0].slice(0, end);
      if (candidate.endsWith(" ")) continue;
      if (ibanValid(candidate.replace(/ /g, ""))) {
        add("bank", match.index, match.index + end);
        return;
      }
    }
  });
  group("bank", BANK);
  each(SSN, (match) => add("government_id", match.index, match.index + match[0].length));
  group("government_id", GOVERNMENT_ID, (value) => digits(value) >= 3);
  return merge(hits);
}

function merge(hits: NeverSaveHit[]): NeverSaveHit[] {
  const sorted = [...hits].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: NeverSaveHit[] = [];
  for (const hit of sorted) {
    const last = out.at(-1);
    if (!last || hit.start >= last.end) {
      out.push({ ...hit });
      continue;
    }
    const kind = hit.end - hit.start > last.end - last.start ? hit.kind : last.kind;
    last.end = Math.max(last.end, hit.end);
    last.kind = kind;
  }
  return out;
}

/** The values found in `texts`: what a turn's other line may repeat
 * without the words that marked it (a bot echoing "4471#, noted"). */
export function neverSaveValues(texts: readonly string[]): { value: string; kind: NeverSaveKind }[] {
  const values = new Map<string, NeverSaveKind>();
  for (const text of texts) {
    for (const hit of findNeverSave(text)) {
      const value = text.slice(hit.start, hit.end);
      if (value.length >= 4 && !values.has(value)) values.set(value, hit.kind);
    }
  }
  return [...values].map(([value, kind]) => ({ value, kind }));
}

/** `text` with every item never saved masked in place, and their kinds;
 * `values` found elsewhere (neverSaveValues) are masked wherever they recur.
 * Redacting redacted text changes nothing. */
export function redactNeverSave(text: string, values: readonly { value: string; kind: NeverSaveKind }[] = []): { text: string; kinds: NeverSaveKind[] } {
  const found = findNeverSave(text);
  const again: NeverSaveHit[] = [];
  for (const { value, kind } of values) {
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + value.length)) again.push({ kind, start: at, end: at + value.length });
  }
  const repeated = again.filter((hit) => !found.some((known) => hit.start < known.end && known.start < hit.end));
  const hits = merge([...found, ...repeated]);
  let out = "";
  let at = 0;
  for (const hit of hits) {
    out += text.slice(at, hit.start) + mask(text.slice(hit.start, hit.end));
    at = hit.end;
  }
  return { text: out + text.slice(at), kinds: hits.map((hit) => hit.kind) };
}

/** Whether `text` holds an item never saved, or the mark of one redacted. */
export function hasNeverSave(text: string): boolean {
  return MARK.test(text) || findNeverSave(text).length > 0;
}
