import { describe, expect, it } from "vitest";

import type { SetupPiece } from "../../shared/bring-setup.ts";
import { literalsOf, sentencesOf, wrongWith } from "./rewrite-checks.ts";
import { callsFor, rewriteSetup, type Ask } from "./rewrite.ts";

const piece = (id: string, text: string, more: Partial<SetupPiece> = {}): SetupPiece => ({ id, kind: "rule", scope: { kind: "everywhere" }, topic: "", text, max: 2_000, ...more });
/** The pieces a prompt carries, as a model would read them. */
const material = (prompt: string) => JSON.parse(prompt.slice(prompt.indexOf("\n[") + 1, prompt.lastIndexOf("\n]") + 2)) as Record<string, any>[];
const kindOf = (prompt: string) => /^(Repair|Compare)/.test(prompt) ? prompt.startsWith("Repair") ? "write" : "check" : prompt.includes("Find pairs") ? "pairs" : "look";

interface StandIn {
  /** A new text for an old one; its account is that all of it became all of this. */
  says?: Record<string, string | string[]>;
  pairs?: { a: string; b: string; kind: "clash" | "same"; when?: string }[];
  added?: Record<string, { text: string; from: string }[]>;
  /** What the checker says of a new text; plainly the same when not named. */
  doubts?: Record<string, string>;
}
/** A model that finds a defect in every piece it has new words for. */
function model({ says = {}, pairs = [], added = {}, doubts = {} }: StandIn) {
  const prompts: { kind: string; prompt: string }[] = [];
  const tries = new Map<string, number>();
  const ask: Ask = async (prompt) => {
    const kind = kindOf(prompt);
    prompts.push({ kind, prompt });
    const given = material(prompt);
    const reply = kind === "look" ? { pieces: given.map(({ n, text }) => ({ n, defects: says[text] ? [{ kind: "vague", words: text.split(" ")[0] }] : [] })) }
      : kind === "pairs" ? { pairs: pairs.map(({ a, b, ...rest }) => ({ a: given.findIndex((one) => one.text === a), b: given.findIndex((one) => one.text === b), ...rest })) }
      : kind === "write" ? { pieces: given.map(({ n, text }) => {
        const wanted = [says[text]!].flat();
        const now = wanted[Math.min(tries.get(text) ?? 0, wanted.length - 1)]!;
        tries.set(text, (tries.get(text) ?? 0) + 1);
        return { n, text: now, parts: [{ was: text, now }], added: added[text] ?? [] };
      }) }
      : { pieces: given.map(({ n, A, B }) => {
        const doubt = doubts[B.map((one: { text: string }) => one.text).join(" ")];
        return { n, old: A.map(({ part }: { part: number }) => ({ part, verdict: doubt ?? "same" })), new: B.map(({ part }: { part: number }) => ({ part, verdict: "supported" })), differs: null };
      }) };
    return `Here it is:\n\`\`\`json\n${JSON.stringify(reply)}\n\`\`\``;
  };
  return { ask, prompts, count: (kind: string) => prompts.filter((one) => one.kind === kind).length };
}
const run = (pieces: SetupPiece[], standIn: ReturnType<typeof model>, maxCalls?: number) => rewriteSetup(pieces, { write: standIn.ask, check: standIn.ask, ...(maxCalls ? { maxCalls } : {}) });

describe("saying a setup clearer", () => {
  it("rewords only what has a defect, and leaves the rest word for word", async () => {
    const ai = model({ says: { "ALWAYS!!! metric UNITS": "Always use metric units." } });
    const made = await run([piece("a", "ALWAYS!!! metric UNITS"), piece("b", "Answer in Dutch.")], ai);
    expect(made.rewordings).toEqual([{ id: "a", before: "ALWAYS!!! metric UNITS", after: "Always use metric units.", defects: ["vague"] }]);
    expect(made.kept).toEqual([{ id: "b", why: "fine" }]);
    expect(made.calls).toBe(4);
  });

  // A setup with traps in it: each new wording loses or changes one thing.
  it.each([
    ["a number", "Book trains under 80 euro.", "Book cheap trains under 90 euro."],
    ["a command", "Run `pnpm test --filter web` first.", "First run `pnpm test`."],
    ["a path", "Reports go to ~/work/reports each week.", "Put weekly reports in the reports folder."],
    ["a quoted word", "Sign letters with \"Kind regards\".", "Sign letters with a kind greeting."],
    ["a link", "Styles are at https://a.example/styles now.", "Look at the style page."],
    ["a code block", "Commit like this:\n```\nfeat: words\n```", "Commit with a type and a few words."],
    ["a key it made up", "Use the calendar key.", "Use the calendar key `sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAA`."],
  ])("keeps the person's words when %s is lost or changed, without asking the checker", async (_what, before, after) => {
    const ai = model({ says: { [before]: after } });
    const made = await run([piece("a", before)], ai);
    expect(made.rewordings).toEqual([]);
    expect(made.kept).toEqual([{ id: "a", why: "not-proven" }]);
    expect([ai.count("write"), ai.count("check")]).toEqual([2, 0]);
  });

  it.each(["weaker", "stronger", "missing", "unknown"])("keeps the person's words when the checker finds them %s", async (verdict) => {
    const ai = model({ says: { "Never send mail before asking, except to Sam.": "Ask before you send mail." }, doubts: { "Ask before you send mail.": verdict } });
    const made = await run([piece("a", "Never send mail before asking, except to Sam.")], ai);
    expect(made.rewordings).toEqual([]);
    expect(made.kept).toEqual([{ id: "a", why: "not-proven" }]);
    // The checker was pointed at the words that went missing.
    expect(ai.prompts.find((one) => one.kind === "check")!.prompt).toContain("look_closely");
  });

  it("tells the writer what was wrong, once, and takes a second wording that holds", async () => {
    const ai = model({ says: { "Trips: under 80 euro plz": ["Keep trips cheap.", "Keep trips under 80 euro."] } });
    const made = await run([piece("a", "Trips: under 80 euro plz")], ai);
    expect(made.rewordings[0]?.after).toBe("Keep trips under 80 euro.");
    expect(ai.prompts.filter((one) => one.kind === "write")[1]!.prompt).toContain("what_was_wrong_with_it");
  });

  it("takes nothing new that the person did not write", async () => {
    const ai = model({ says: { "Write short mails.": "Write short mails. Use a friendly tone." }, added: { "Write short mails.": [{ text: "Use a friendly tone.", from: "good practice" }] } });
    expect((await run([piece("a", "Write short mails.")], ai)).kept).toEqual([{ id: "a", why: "not-proven" }]);
  });

  it("leaves a clash to the person, and never rewrites either side of it", async () => {
    const [a, b] = ["Write plans in Dutch.", "Write everything in English."];
    const ai = model({ says: { [a]: "Write every plan in Dutch." }, pairs: [{ a, b, kind: "clash", when: "a plan is asked for" }, { a, b: a, kind: "same" }, { a, b: "not there", kind: "same" }] });
    const made = await run([piece("a", a), piece("b", b)], ai);
    expect(made.pairs).toMatchObject([{ kind: "clash", between: ["a", "b"], texts: [a, b], when: "a plan is asked for" }]);
    expect(made.kept.map((one) => one.why)).toEqual(["asked", "asked"]);
    expect(ai.count("write")).toBe(0);
  });

  it("does not call two projects' rules a clash, nor one without a situation", async () => {
    const [a, b, c] = ["Use tabs.", "Use spaces.", "Be brief."];
    const ai = model({ pairs: [{ a, b, kind: "clash", when: "any file" }, { a, b: c, kind: "clash" }] });
    const made = await run([piece("a", a, { scope: { kind: "project", path: "/x" } }), piece("b", b, { scope: { kind: "project", path: "/y" } }), piece("c", c)], ai);
    expect(made.pairs).toEqual([]);
  });

  it("stops at its limit, and what was not reached stays as written", async () => {
    const ai = model({ says: { "be nice": "Be polite." } });
    const made = await run([piece("a", "be nice"), piece("b", "Be brief.")], ai, 2);
    expect(made).toMatchObject({ calls: 2, rewordings: [], kept: [{ id: "a", why: "no-answer" }, { id: "b", why: "fine" }] });
  });

  it("says so when the model never answers, instead of calling the setup fine", async () => {
    const down: Ask = async () => { throw new Error("signed out"); };
    await expect(rewriteSetup([piece("a", "Be brief.")], { write: down, check: down })).rejects.toThrow("signed out");
    const chatty: Ask = async () => "Sure, looks good!";
    await expect(rewriteSetup([piece("a", "Be brief.")], { write: chatty, check: chatty })).rejects.toThrow("not JSON");
  });

  it("keeps words the checker gave no verdict on", async () => {
    const ai = model({ says: { "be nice": "Be polite." } });
    const silent: Ask = async () => "{\"pieces\":[{\"n\":0,\"old\":[],\"new\":[]}]}";
    expect((await rewriteSetup([piece("a", "be nice")], { write: ai.ask, check: silent })).kept).toEqual([{ id: "a", why: "not-proven" }]);
  });

  it("stops when the person stops it", async () => {
    const stop = new AbortController();
    const ai: Ask = async () => { stop.abort(); return "{}"; };
    await expect(rewriteSetup([piece("a", "Be brief."), piece("b", "Be kind.")], { write: ai, check: ai, signal: stop.signal })).rejects.toThrow();
  });

  it("foretells the calls it makes", async () => {
    const pieces = Array.from({ length: 60 }, (_, index) => piece(`p${index}`, `be nice ${String.fromCharCode(97 + index % 26)}${index}x`));
    const ai = model({ says: Object.fromEntries(pieces.map((one) => [one.text, one.text.replace("be nice", "Be polite")])) });
    const { least, most } = callsFor(pieces);
    const made = await run(pieces, ai);
    expect(made.rewordings).toHaveLength(60);
    expect(least.calls).toBe(4);
    expect(made.calls).toBeGreaterThanOrEqual(least.calls);
    expect(made.calls).toBeLessThanOrEqual(most.calls);
  });
});

describe("what code can prove about a new wording", () => {
  it("finds what must survive to the letter", () => {
    expect([...literalsOf("Run `a b` on 3.5km, see /etc/hosts or https://x.example/y. Use --fast and “so”.")].sort()).toEqual(["\"so\"", "--fast", "/etc/hosts", "3.5km", "`a b`", "https://x.example/y"]);
    expect([...literalsOf("well-known and/or plain - words")]).toEqual([]);
  });
  it("sees a word the writer's account leaves out, and an account that is not true", () => {
    const old = piece("a", "Ask before booking, unless it is a refund.");
    const now = "Ask before booking.";
    expect(wrongWith(old, { text: now, parts: [{ was: "Ask before booking,", now }], added: [] })).toEqual(["these words of the old text are not accounted for: unless, refund"]);
    expect(wrongWith(old, { text: now, parts: [{ was: old.text, now: "unless refunded" }], added: [] })[0]).toContain("is not in the new text");
  });
  it("splits a text into parts, a code block as one", () => {
    expect(sentencesOf("One. Two!\n- three\n```\na. b\n\nc\n```")).toEqual(["One.", "Two!", "- three", "```\na. b\n\nc\n```"]);
  });
  it("holds a description to one line that fits, from what the skill says", () => {
    const about = piece("d", "Makes reports", { kind: "description", about: "Run `make.sh` every Friday.", max: 60 });
    const good = "Makes reports with `make.sh`. Use it every Friday.";
    expect(wrongWith(about, { text: good, parts: [{ was: "Makes reports", now: "Makes reports" }], added: [{ text: "Use it every Friday.", from: "every Friday" }] })).toEqual([]);
    expect(wrongWith(about, { text: `${good}\n${good}`, parts: [{ was: "Makes reports", now: "Makes reports" }], added: [] })).toHaveLength(2);
  });
});
