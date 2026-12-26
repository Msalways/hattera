// Hattera's draft of the levels, over real entries of the public list
// (testing/public-list.ts): two accounts of different makers at least, and
// what the makers' own naming, dating and pricing does to it.
import { describe, expect, it } from "vitest";

import { publicList, publicMakers } from "../testing/public-list.ts";
import { LEVELS, type ModelIdentity, type PoolGroups } from "../../shared/routing.ts";
import { draftOf, keyText, levelsBySize, replaces, type DraftModel } from "./draft.ts";
import { notKnown } from "./model-identity.ts";

const makers = publicMakers();
const list = publicList();
const model = (account: string, provider: string, id: string, more: Partial<DraftModel> = {}): DraftModel => {
  const found = makers.lookup(provider, id);
  const identity: ModelIdentity = typeof found === "string" ? notKnown(found === "moving" ? "alias" : "not-listed") : { known: true, ...found, source: "maker-catalog" };
  return { key: { instanceId: account, model: id, variant: "" }, identity, facts: identity.known ? makers.facts(identity.maker, identity.id) : null, ...more };
};
const account = (name: string, provider: string, ids: readonly string[] = Object.keys(list[provider]!.models)) => ids.map((id) => model(name, provider, id));
/** Each level as "account/model", an older version in brackets. */
const shown = (draft: ReturnType<typeof draftOf>, groups: PoolGroups = draft.groups) => Object.fromEntries(LEVELS.filter((level) => groups[level].length)
  .map((level) => [level, groups[level].map((key) => (draft.olderThan.has(keyText(key)) ? `(${key.model})` : `${key.instanceId}/${key.model}`)).join(" ")]));

const CLAUDE = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2", "claude-haiku-5-5"];
const GROK = ["grok-4.7", "grok-4.6"];

describe("sizes", () => {
  it("one model is ordinary work, more spread out from it, and the extra ones in the middle stay ordinary", () => {
    expect([0, 1, 2, 3, 4, 5, 7].map((count) => levelsBySize(count).join(" "))).toEqual(["", "normal", "hard normal", "hard normal easy", "extra_hard hard normal easy",
      "extra_hard hard normal easy very_easy", "extra_hard hard normal normal normal easy very_easy"]);
  });
});

describe("the draft", () => {
  it("places each account by itself, so providers stand side by side in the order the accounts were added", () => {
    const draft = draftOf([account("a", "xai", GROK), account("b", "anthropic", CLAUDE), account("c", "openai", ["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6-luna"])]);
    expect(shown(draft)).toEqual({
      extra_hard: "b/claude-fable-5-2",
      hard: "b/claude-opus-5-6 c/gpt-6.3-astra",
      normal: "a/grok-4.7 (grok-4.6) b/claude-sonnet-5-6 c/gpt-6.2-sol",
      easy: "b/claude-haiku-5-5 c/gpt-6-luna",
    });
    expect(draft.notPlaced).toEqual([]);
  });

  it("the biggest stays current beside newer, smaller ones: they are of other lines", () => {
    const draft = draftOf([account("a", "anthropic", CLAUDE), account("b", "xai", GROK)]);
    // Two of the others came out after it, and all are cheaper.
    expect(shown(draft).extra_hard).toBe("a/claude-fable-5-2");
    expect(["claude-opus-5-6", "claude-sonnet-5-6"].map((id) => replaces(model("a", "anthropic", id), model("a", "anthropic", "claude-fable-5-2")))).toEqual([false, false]);
  });

  it("older versions stand right behind their newer one, newest first, each behind the next", () => {
    const draft = draftOf([account("a", "anthropic", ["claude-opus-5", "claude-opus-5-6", "claude-opus-5-5"]), account("b", "xai")]);
    expect(shown(draft).normal!.split(" ").slice(0, 3)).toEqual(["a/claude-opus-5-6", "(claude-opus-5-5)", "(claude-opus-5)"]);
    expect(draft.olderThan.get(keyText({ instanceId: "a", model: "claude-opus-5", variant: "" }))?.model).toBe("claude-opus-5-5");
  });

  it("one line that holds several sizes: a much cheaper newer one replaces nothing, and in one level the newer comes first", () => {
    const newer = model("b", "google", "gemini-helium");
    expect(newer.facts).toMatchObject({ family: "gemini", price: 9 });
    expect(replaces(newer, model("b", "google", "gemini-4-neon"))).toBe(false);
    expect(replaces(newer, model("b", "google", "gemini-4-carbon"))).toBe(false);
    expect(replaces(newer, model("b", "google", "gemini-4-hydrogen"))).toBe(true);
    const ids = ["gemini-4-neon", "gemini-helium", "gemini-3.8-flash", "gemini-3.1-pro-preview", "gemini-3.5-flash-lite", "gemini-3.1-flash-live-preview"];
    expect(shown(draftOf([account("a", "xai", GROK), account("b", "google", ids)]))).toMatchObject({ extra_hard: "b/gemini-4-neon", hard: "b/gemini-3.1-pro-preview" });
  });

  it("a special variant of a model shares its line, date and price, and is no newer version of it", () => {
    const [plain, special] = [model("a", "openai", "gpt-6.1-terra"), model("a", "openai", "gpt-6.1-terra-healthcare")];
    expect(special.facts).toMatchObject({ family: plain.facts!.family, price: plain.facts!.price });
    expect(special.facts!.released! > plain.facts!.released!).toBe(true);
    expect(replaces(special, plain)).toBe(false);
    expect(draftOf([[plain, special], account("b", "xai", GROK)]).olderThan.has(keyText(plain.key))).toBe(false);
  });

  it("without a line, a date or a price on either side neither replaces the other", () => {
    const [newer, older] = [model("a", "anthropic", "claude-opus-5-6"), model("a", "anthropic", "claude-opus-5-5")];
    expect(replaces(newer, older)).toBe(true);
    for (const missing of ["family", "released", "price"] as const) {
      expect(replaces({ ...newer, facts: { ...newer.facts!, [missing]: null } }, older), missing).toBe(false);
      expect(replaces(newer, { ...older, facts: { ...older.facts!, [missing]: null } }), missing).toBe(false);
    }
  });

  it("modes of one model count once and stand side by side, each older version behind the same mode", () => {
    const long = (id: string): DraftModel => ({ ...model("a", "anthropic", id), key: { instanceId: "a", model: `${id}[1m]`, variant: "" }, mode: "[1m]" });
    const draft = draftOf([[...account("a", "anthropic", ["claude-opus-5-6", "claude-opus-5-5", "claude-haiku-5-5"]), long("claude-opus-5-6"), long("claude-opus-5-5")], account("b", "xai", GROK)]);
    expect(shown(draft)).toEqual({ hard: "a/claude-opus-5-6 (claude-opus-5-5) a/claude-opus-5-6[1m] (claude-opus-5-5[1m])", normal: "a/claude-haiku-5-5 b/grok-4.7 (grok-4.6)" });
  });

  it("what it cannot place is named with the reason, and does not count for the sizes of the others", () => {
    const unlisted = model("b", "anthropic", "claude-opus-9");
    const draft = draftOf([account("a", "xai", GROK), [
      ...account("b", "anthropic", ["claude-opus-5-6"]), unlisted, model("b", "google", "gemini-flash-latest"),
      { ...model("b", "anthropic", "claude-sonnet-5-6"), facts: { ...model("b", "anthropic", "claude-sonnet-5-6").facts!, price: null } },
      model("b", "anthropic", "claude-haiku-5-5", { leftOut: "Said by the caller." }),
    ]]);
    expect(shown(draft)).toEqual({ normal: "a/grok-4.7 (grok-4.6) b/claude-opus-5-6" });
    expect(draft.notPlaced.map(({ key, why }) => [key.model, why])).toEqual([
      ["claude-opus-9", "The public list of models does not have it yet."],
      ["gemini-flash-latest", "Its name moves to whatever is newest, and its program does not say which model that is now."],
      ["claude-sonnet-5-6", "The public list has no price for it, so Hattera cannot tell its size."],
      ["claude-haiku-5-5", "Said by the caller."],
    ]);
  });
});
