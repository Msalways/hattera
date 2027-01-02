// Bring your setup, piece 2: from what was found to a proposal. No model and
// no tool's name in here. Every point found ends up in exactly one place:
// kept as a rule, a skill or a note, or left out with the reason, where the
// person can still take it. Nothing is cut to fit: what is too much to read
// in every conversation becomes a skill that holds the same words.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

import { redactNeverSave } from "../knowledge/never-save.ts";
import { STANDING_RULE_MAX } from "../knowledge/store.ts";
import type { LeftOutReason, SetupAnswer, SetupLeftOut, SetupMark, SetupNote, SetupPlan, SetupQuestion, SetupRule, SetupScope, SetupSkill, SetupSource } from "../../shared/bring-setup.ts";
import { DESCRIPTION_MAX, scanSkillText, SKILL_NAME_MAX } from "../../shared/skill-md.ts";
import { comparable, mayContradict, same, type Compared } from "./compare.ts";
import type { FoundItem, FoundSetup } from "./found.ts";
import { pointsOf, withoutMark } from "./points.ts";
import { TOOL_PLACES } from "./tools.ts";

/** What is read in every conversation stays under this, for everywhere and
 * for one project each: a brief carries at most 8,000 characters of rules
 * (knowledge/envelope.ts), the person's later ones included. */
export const ALWAYS_MAX = 3_500;
const QUESTIONS_MAX = 12;

export interface HeldRule { text: string; scope: SetupScope }
export interface PlanOptions {
  home?: string;
  exists?: (path: string) => boolean;
  /** Rules Hattera has already. */
  held?: readonly HeldRule[];
  /** Skill names Hattera has already, with a hash of their words (skillHash). */
  heldSkills?: ReadonlyMap<string, string>;
  /** Ids of entries kept before: a skill may be held without a file of its
   * own that was left out, and so have another hash. */
  heldIds?: ReadonlySet<string>;
  /** Notes Hattera has already. */
  heldNotes?: readonly string[];
  /** Words that only mean something in one tool, by tool. */
  own?: ReadonlyMap<string, RegExp>;
}

interface Draft {
  text: string;
  topic: string;
  scope: SetupScope;
  sources: SetupSource[];
  marks: SetupMark[];
  compared: Compared;
  appliesTo: string[];
  /** The file it stood in, to keep what belongs together together. */
  from: FoundItem;
}

const OWN: ReadonlyMap<string, RegExp> = new Map(TOOL_PLACES.flatMap((tool) => tool.own ? [[tool.id, tool.own] as const] : []));
const STRICT = /\b(?:always|never|must|do not|don['’]t|only|required?|important|critical)\b/i;

const hash = (...parts: string[]) => createHash("sha256").update(parts.join("\0")).digest("hex");
const scopeKey = (scope: SetupScope) => scope.kind === "project" ? scope.path : "";
const idOf = (kind: string, scope: SetupScope, ...parts: string[]) => `${kind}-${hash(kind, scopeKey(scope), ...parts).slice(0, 16)}`;
/** Whether what holds in `a` holds wherever `b` does. */
const covers = (a: SetupScope, b: SetupScope) => a.kind === "everywhere" || scopeKey(a) === scopeKey(b);
const meets = (a: SetupScope, b: SetupScope) => covers(a, b) || covers(b, a);

const addSources = (to: SetupSource[], from: readonly SetupSource[]) => {
  for (const source of from) if (!to.some((held) => held.tool === source.tool && held.path === source.path)) to.push(source);
};

export function slug(text: string, fallback = "imported"): string {
  const made = text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, SKILL_NAME_MAX).replace(/-+$/, "");
  return made || fallback;
}

/** The words without keys and personal numbers, and what the person should know. */
function cleaned(text: string, item: FoundItem, options: Required<Pick<PlanOptions, "home" | "exists">>): { text: string; marks: SetupMark[] } {
  const kept = redactNeverSave(text);
  const marks: SetupMark[] = [];
  if (kept.kinds.length) marks.push({ kind: "key-removed", count: kept.kinds.length });
  const gone = namesGone(kept.text, item, options);
  if (gone.length) marks.push({ kind: "names-gone", names: gone });
  for (const warning of scanSkillText(text)) marks.push({ kind: "warning", text: warning });
  return { text: kept.text, marks };
}

/** Files named in code marks that are not on this computer. Only a name that
 * says for sure which file it means: from the root, from home, or, in a
 * project's text, from the project's folder or the text's own. */
function namesGone(text: string, item: FoundItem, { home, exists }: Required<Pick<PlanOptions, "home" | "exists">>): string[] {
  const gone = new Set<string>();
  for (const match of text.replace(/^(```|~~~)[\s\S]*?^\1/gm, "").matchAll(/`([^`\s]+)`/g)) {
    const name = match[1]!.replace(/:\d+(?:-\d+)?$/, "");
    if (!/\/.*\.[A-Za-z0-9]{1,8}$/.test(name) || /[*<>{}$|]|:\/\/|\.\.\./.test(name) || name.startsWith("@")) continue;
    const paths = name.startsWith("~/") ? [join(home, name.slice(2))] : isAbsolute(name) ? [name]
      : item.scope.kind === "project" ? [join(item.scope.path, name), join(dirname(item.path), name)] : [];
    if (paths.length && !paths.some(exists)) gone.add(name);
  }
  return [...gone];
}

/** One line that says when to read a skill, for one that has none. */
function whenToRead(item: FoundItem, text: string): string {
  const first = text.replace(/^#+.*$/gm, "").replace(/[*_`>#]/g, "").split(/\n\s*\n/).map((part) => part.replace(/\s+/g, " ").trim()).find(Boolean) ?? item.name;
  const sentence = /^.{10,300}?[.!?](?=\s|$)/.exec(first)?.[0] ?? (first.length <= 300 ? first : `${first.slice(0, 300).replace(/\s+\S*$/, "")} ...`);
  return sentence;
}

/** What two copies of a skill must share to be one: its words and its files. */
export const skillHash = (text: string, files: readonly { path: string; bytes: number }[]) =>
  hash(comparable(text).plain, ...files.map((file) => `${file.path}:${file.bytes}`).sort());

export function planSetup(found: FoundSetup, options: PlanOptions = {}): SetupPlan {
  const place = { home: options.home ?? homedir(), exists: options.exists ?? existsSync };
  const own = options.own ?? OWN;
  const labels = new Map(found.tools.map((tool) => [tool.id, tool.label]));
  const sourcesOf = (item: FoundItem): SetupSource[] => [item.tool, ...item.alsoIn].map((tool) => ({ tool, toolLabel: labels.get(tool) ?? TOOL_PLACES.find((known) => known.id === tool)?.label ?? tool, path: item.path }));
  const plan: SetupPlan = { rules: [], skills: [], notes: [], leftOut: [], questions: [], always: { before: 0, after: 0 } };
  const items = found.tools.flatMap((tool) => tool.items);
  // Everywhere first: a project's repeat of it is the one left out.
  const ordered = [...items.filter((item) => item.scope.kind === "everywhere"), ...items.filter((item) => item.scope.kind === "project")];
  const leaveOut = (kind: SetupLeftOut["kind"], reason: LeftOutReason, entry: { title: string; text: string; scope: SetupScope; sources: SetupSource[]; marks?: SetupMark[]; keptAs?: string }) =>
    plan.leftOut.push({ id: idOf(`left-${kind}`, entry.scope, reason, entry.title, entry.text, entry.sources[0]?.path ?? ""), kind, reason, marks: [], ...entry });

  // ── instructions, point by point ──
  const held = (options.held ?? []).map((rule) => ({ scope: rule.scope, compared: comparable(rule.text) }));
  const drafts: Draft[] = [];
  const repeats: { draft: Draft; of: Draft }[] = [];
  for (const item of ordered.filter((candidate) => candidate.kind === "instructions")) {
    const sources = sourcesOf(item);
    if (!item.appliesTo.length) plan.always.before += item.text.length;
    const ownWords = own.get(item.tool);
    for (const point of pointsOf(item.text)) {
      const { text, marks } = cleaned(withoutMark(point.text), item, place);
      const topic = point.headings.join(" / ");
      const draft: Draft = { text, topic, scope: item.scope, sources: [...sources], marks, compared: comparable(text), appliesTo: item.appliesTo, from: item };
      const title = topic || basename(item.path);
      if (ownWords?.test(text)) {
        leaveOut("rule", "only-for-tool", { title, text, scope: item.scope, sources, marks });
        continue;
      }
      if (held.some((rule) => covers(rule.scope, item.scope) && same(rule.compared, draft.compared))) {
        leaveOut("rule", "already-here", { title, text, scope: item.scope, sources, marks });
        continue;
      }
      // A rule for some files only is no repeat of one for other files.
      const of = drafts.find((kept) => covers(kept.scope, item.scope) && (kept.appliesTo.length === 0 || kept.appliesTo.join() === item.appliesTo.join()) && same(kept.compared, draft.compared));
      if (of) {
        addSources(of.sources, sources);
        repeats.push({ draft, of });
      } else drafts.push(draft);
    }
  }

  const ruleId = (draft: Draft) => idOf("rule", draft.scope, draft.text);
  const keptAs = new Map<Draft, string>();
  const scopes = [...new Map(drafts.map((draft) => [scopeKey(draft.scope), draft.scope])).values()];
  const names = new Set(options.heldSkills?.keys() ?? []);
  const takeName = (wanted: string, ...more: string[]): string => {
    const join = (suffix: string) => `${wanted.slice(0, SKILL_NAME_MAX - suffix.length - 1).replace(/-+$/, "")}-${suffix}`;
    const free = [wanted, ...more.map(join)].find((name) => !names.has(name));
    let name = free ?? wanted;
    for (let count = 2; !free && names.has(name); count += 1) name = join(String(count));
    names.add(name);
    return name;
  };

  // ── skills, and what is kept as one ──
  const heldWords = new Set(options.heldSkills?.values());
  const skillsByWords = new Map<string, SetupSkill>();
  for (const item of ordered.filter((candidate) => ["skill", "command", "agent"].includes(candidate.kind))) {
    const sources = sourcesOf(item);
    const { text: body, marks } = cleaned(item.text, item, place);
    // A saved prompt's place for what the person adds is called {input} here.
    const text = item.kind === "command" ? body.replace(/\$ARGUMENTS\b|\{\{args\}\}/g, "{input}") : body;
    if (item.skipped.length) marks.push({ kind: "files-left", names: item.skipped.map((file) => file.path) });
    const wanted = slug(item.name);
    const words = skillHash(text, item.files);
    const twin = [skillsByWords.get(`\0${words}`), skillsByWords.get(`${scopeKey(item.scope)}\0${words}`)].find(Boolean);
    if (twin) {
      addSources(twin.sources, sources);
      leaveOut("skill", "repeat", { title: item.name, text: "", scope: item.scope, sources, keptAs: twin.id });
      continue;
    }
    const id = idOf("skill", item.scope, item.path, text);
    // Under whatever name it was kept.
    if (heldWords.has(words) || options.heldIds?.has(id)) {
      leaveOut("skill", "already-here", { title: item.name, text: "", scope: item.scope, sources });
      continue;
    }
    const files = item.files.map(({ path, bytes, executable }) => ({ path, bytes, executable }));
    const name = takeName(wanted, slug(item.tool), ...(item.scope.kind === "project" ? [slug(basename(item.scope.path))] : []));
    const skill = asSkill({ id, name, was: item.kind as SetupSkill["was"], scope: item.scope, sources, marks, files,
      text, description: redactNeverSave(item.description).text || whenToRead(item, text), appliesTo: item.appliesTo });
    skillsByWords.set(`${scopeKey(item.scope)}\0${words}`, skill);
    plan.skills.push(skill);
  }

  // ── which points are read always ──
  for (const scope of scopes) {
    const mine = drafts.filter((draft) => scopeKey(draft.scope) === scopeKey(scope));
    const may = mine.filter((draft) => !draft.appliesTo.length && draft.text.length <= STANDING_RULE_MAX);
    const size = (list: readonly Draft[]) => list.reduce((sum, draft) => sum + draft.text.length, 0);
    let always = new Set(may);
    if (size(may) > ALWAYS_MAX) {
      // Strict ones first, each in the order it was written.
      always = new Set();
      let used = 0;
      for (const draft of [...may.filter((one) => STRICT.test(one.text)), ...may.filter((one) => !STRICT.test(one.text))]) {
        if (used + draft.text.length > ALWAYS_MAX) continue;
        used += draft.text.length;
        always.add(draft);
      }
    }
    for (const draft of mine.filter((one) => always.has(one))) {
      const rule: SetupRule = { id: ruleId(draft), scope: draft.scope, sources: draft.sources, marks: draft.marks, text: draft.text, topic: draft.topic };
      keptAs.set(draft, rule.id);
      plan.rules.push(rule);
      plan.always.after += draft.text.length;
    }
    // The rest, by the file it stood in and its first heading, in order.
    const groups = new Map<string, Draft[]>();
    for (const draft of mine.filter((one) => !always.has(one))) {
      const key = `${draft.from.id}\0${draft.topic.split(" / ")[0]}`;
      groups.set(key, [...(groups.get(key) ?? []), draft]);
    }
    for (const group of groups.values()) {
      const skill = groupSkill(group, scope, takeName);
      for (const draft of group) keptAs.set(draft, skill.id);
      plan.skills.push(skill);
    }
  }
  for (const { draft, of } of repeats) leaveOut("rule", "repeat", { title: draft.topic || basename(draft.from.path), text: draft.text, scope: draft.scope, sources: draft.sources, marks: draft.marks, keptAs: keptAs.get(of)! });

  // ── what may not go together ──
  const ask = (a: Draft, b: Draft) => plan.questions.push({ id: idOf("question", b.scope, a.text, b.text), between: [keptAs.get(a)!, keptAs.get(b)!], texts: [a.text, b.text], sources: [a.sources, b.sources] } satisfies SetupQuestion);
  for (let i = 0; i < drafts.length; i += 1) for (let j = i + 1; j < drafts.length && plan.questions.length < QUESTIONS_MAX; j += 1) {
    const [a, b] = [drafts[i]!, drafts[j]!];
    if (meets(a.scope, b.scope) && a.appliesTo.join() === b.appliesTo.join() && mayContradict(a.compared, b.compared)) ask(a, b);
  }

  // ── notes and connections ──
  const noteWords = new Map<string, SetupNote>();
  const heldNotes = new Set((options.heldNotes ?? []).map((text) => comparable(text).plain));
  for (const item of ordered.filter((candidate) => candidate.kind === "note")) {
    const { text, marks } = cleaned(item.text, item, place);
    const words = `${scopeKey(item.scope)}\0${comparable(text).plain}`;
    const sources = sourcesOf(item);
    if (heldNotes.has(comparable(text).plain)) {
      leaveOut("note", "already-here", { title: item.name, text, scope: item.scope, sources, marks });
      continue;
    }
    const twin = noteWords.get(words);
    if (twin) {
      addSources(twin.sources, sources);
      leaveOut("note", "repeat", { title: item.name, text, scope: item.scope, sources, keptAs: twin.id });
      continue;
    }
    const title = redactNeverSave(item.description || item.name).text;
    const note: SetupNote = { id: idOf("note", item.scope, item.path, text), scope: item.scope, sources, marks, title, text };
    noteWords.set(words, note);
    plan.notes.push(note);
  }
  for (const item of ordered.filter((candidate) => candidate.kind === "connection")) leaveOut("connection", "connection", { title: item.name, text: "", scope: item.scope, sources: sourcesOf(item) });
  return plan;
}

/** The plan as the person answered its questions: the side that does not hold
 * is left out, also where it is one line of a skill. */
export function answered(plan: SetupPlan, answers: Readonly<Record<string, SetupAnswer>>): SetupPlan {
  const out = { ...plan, rules: [...plan.rules], skills: [...plan.skills] };
  for (const question of plan.questions) {
    const answer = answers[question.id];
    if (answer !== "first" && answer !== "second") continue;
    const drop = answer === "first" ? 1 : 0;
    const [id, text] = [question.between[drop], question.texts[drop]];
    out.rules = out.rules.filter((rule) => rule.id !== id);
    out.skills = out.skills.flatMap((skill) => {
      if (skill.id !== id) return [skill];
      const line = [`- ${text}`, text].find((one) => skill.text.includes(one));
      const left = line === undefined ? skill.text : skill.text.replace(line, () => "").replace(/\n{3,}/g, "\n\n").trim();
      return pointsOf(left).length ? [{ ...skill, text: left }] : [];
    });
  }
  return out;
}

/** A description is one line of at most DESCRIPTION_MAX: a longer one is kept
 * whole at the head of the text. */
function asSkill(from: Omit<SetupSkill, "description"> & { description: string; appliesTo: readonly string[] }): SetupSkill {
  const { appliesTo, ...skill } = from;
  const about = appliesTo.length ? ` For files: ${appliesTo.join(", ")}.` : "";
  const line = `${skill.description.replace(/\s+/g, " ").trim()}${about}`;
  if (line.length <= DESCRIPTION_MAX) return { ...skill, description: line };
  return { ...skill, description: `${line.slice(0, 300).replace(/\s+\S*$/, "")} ...`, text: `When to use this: ${line}\n\n${skill.text}` };
}

/** Points that are not read always, as one skill in their own order. */
function groupSkill(group: readonly Draft[], scope: SetupScope, takeName: (wanted: string, ...more: string[]) => string): SetupSkill {
  const first = group[0]!;
  const where = scope.kind === "project" ? basename(scope.path) : "";
  const topic = first.topic.split(" / ")[0]!;
  const file = basename(first.from.name).replace(/\.\w+$/, "");
  const sources: SetupSource[] = [];
  const marks: SetupMark[] = [];
  const lines: string[] = [];
  const parts = new Set<string>();
  let heading = "";
  for (const draft of group) {
    addSources(sources, draft.sources);
    marks.push(...draft.marks);
    if (draft.topic !== heading && draft.topic) {
      heading = draft.topic;
      const titles = heading.split(" / ");
      if (titles.length > 1) parts.add(titles.at(-1)!);
      lines.push(`${"#".repeat(Math.min(titles.length, 6))} ${titles.at(-1)!}`);
    }
    lines.push(draft.text.includes("\n") ? draft.text : `- ${draft.text}`);
  }
  const subject = topic || file;
  const description = `The person's own guidance on ${subject}${where ? ` in ${where}` : ""}${parts.size ? `: ${[...parts].join(", ")}` : ""}. Read it before work this touches.`;
  return asSkill({ id: idOf("skill", scope, ...group.map((draft) => draft.text)), name: takeName(slug([where, subject].filter(Boolean).join(" "))), was: "instructions",
    scope, sources, marks, files: [], text: lines.join("\n\n"), description, appliesTo: first.appliesTo });
}
