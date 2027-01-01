// Bring your setup, piece 5: what code can prove about a new wording. Names,
// numbers, commands and quoted words must be the same ones to the letter,
// every word of the old text must be accounted for, and nothing may be new
// without saying where it is from. What code cannot see, whether the meaning
// is the same, a second model call judges (rewrite.ts).
import { redactNeverSave } from "../knowledge/never-save.ts";
import { scanSkillText } from "../../shared/skill-md.ts";
import type { SetupPiece } from "../../shared/bring-setup.ts";
import { comparable } from "./compare.ts";

/** A wording the writing model gave, with its own account of it. */
export interface Written {
  text: string;
  /** Which words of the old text live on in which words of the new one. */
  parts: { was: string; now: string }[];
  /** What is new, and the words it rests on. */
  added: { text: string; from: string }[];
}

const FENCED = /^[ \t]*(```+|~~~+)[\s\S]*?^[ \t]*\1[ \t]*$/gm;
const LITERAL = [
  /`[^`\n]+`/g,
  /\bhttps?:\/\/[^\s)>\]]+/g,
  /(?<![\w/])(?:~|\.{1,2})?\/[\w.@-]+(?:\/[\w.@*-]+)*/g,
  /(?<![\w-])--?[a-z][\w-]*/gi,
  /["“][^"“”\n]+["”]/g,
  /\d+(?:[.,:/-]\d+)*(?:%|°|[a-z]{1,3}\b)?/gi,
];

/** What must survive to the letter, once each. */
export function literalsOf(text: string): Set<string> {
  const found = new Set<string>();
  let rest = text.replace(FENCED, (block) => { found.add(block.trim()); return " "; });
  for (const pattern of LITERAL) rest = rest.replace(pattern, (match) => {
    found.add(match.replace(/[“”]/g, "\"").replace(/[.,:;]+$/, "").trim());
    return " ";
  });
  return found;
}

const FORCE = /\b(?:must|never|always|only|unless|except|before|after|not|don['’]t|do not|cannot|without)\b/gi;
const forceOf = (text: string) => [...text.matchAll(FORCE)].map((match) => match[0].toLowerCase().replace("’", "'").replace("do not", "don't")).sort().join(" ");

/** The old text as the parts a checker must answer for, one by one. A code
 * block is one part. */
export function sentencesOf(text: string): string[] {
  const blocks: string[] = [];
  const marked = text.replace(FENCED, (block) => `\n\0${blocks.push(block.trim()) - 1}\0\n`);
  return marked.split(/\n+|(?<=[.!?;])\s+(?=\S)/).map((part) => part.trim()).filter(Boolean)
    .map((part) => { const at = /^\0(\d+)\0$/.exec(part); return at ? blocks[Number(at[1])]! : part; });
}

const plain = (text: string) => text.replace(/\s+/g, " ").trim();
const quote = (text: string) => JSON.stringify(text.length > 120 ? `${text.slice(0, 120)} ...` : text);

/** Everything that is wrong with a new wording, as the writer is told it. */
export function wrongWith(piece: SetupPiece, written: Written): string[] {
  const wrong: string[] = [];
  const [before, after] = [plain(piece.text), plain(written.text)];
  if (!after) return ["the new text is empty"];
  if (written.text.length > piece.max) wrong.push(`the new text has ${written.text.length} characters, at most ${piece.max} fit`);
  const [had, has] = [literalsOf(piece.text), literalsOf(written.text)];
  const allowed = plain(`${piece.text}\n${piece.about ?? ""}`).replace(/[“”]/g, "\"");
  for (const literal of had) if (!has.has(literal) && !plain(written.text).replace(/[“”]/g, "\"").includes(plain(literal))) wrong.push(`${quote(literal)} is missing or changed`);
  for (const literal of has) if (!had.has(literal) && !allowed.includes(plain(literal))) wrong.push(`${quote(literal)} is not in the old text`);
  // The account it gives must be true, and leave no word out.
  let open = before;
  for (const part of written.parts) {
    const [was, now] = [plain(part.was), plain(part.now)];
    if (!was || !before.includes(was)) wrong.push(`${quote(part.was)} is not in the old text`);
    else if (!now || !after.includes(now)) wrong.push(`${quote(part.now)}, said to carry ${quote(part.was)}, is not in the new text`);
    else open = open.replace(was, " \0 ");
  }
  const lost = [...comparable(open.replaceAll("\0", " ")).words].filter((word) => /[\p{L}\p{N}]/u.test(word));
  if (lost.length) wrong.push(`these words of the old text are not accounted for: ${lost.slice(0, 20).join(", ")}`);
  for (const added of written.added) if (!added.from.trim() || !allowed.includes(plain(added.from))) wrong.push(`${quote(added.text)} is new and rests on nothing the person wrote`);
  if (/^#{1,6}\s/m.test(written.text.replace(FENCED, "")) && !/^#{1,6}\s/m.test(piece.text)) wrong.push("the new text has a heading, the old one has none");
  if (piece.kind === "description" && written.text.includes("\n")) wrong.push("a description is one line");
  const warned = new Set(scanSkillText(piece.text));
  for (const warning of scanSkillText(written.text)) if (!warned.has(warning)) wrong.push(warning);
  if (redactNeverSave(written.text).kinds.length > redactNeverSave(piece.text).kinds.length) wrong.push("the new text holds something that looks like a key or a personal number");
  return wrong;
}

/** Not wrong in itself, yet where meaning is lost most: the checker is told
 * to look here. */
export function lookCloselyAt(before: string, after: string): string[] {
  return [
    ...(forceOf(before) !== forceOf(after) ? ["words that set how strict it is, or when it holds, are not the same"] : []),
    ...(after.length < before.length * 0.6 ? ["it is much shorter"] : []),
  ];
}
