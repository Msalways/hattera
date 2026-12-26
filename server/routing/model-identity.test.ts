// One identity for a model, over the bundled catalog: what can be known,
// what must read "not known", and how two compare.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { ModelCatalog } from "../contracts.ts";
import { makerIndex, MAKERS } from "../model-catalog/makers.ts";
import { trimModelsDevCatalog, unpackCatalog } from "../model-catalog/trim.ts";
import type { ModelIdentity } from "../../shared/routing.ts";
import { identifyName, identifyRun, notKnown, readIdentity, sameModel } from "./model-identity.ts";

const snapshot = JSON.parse(readFileSync(new URL("../model-catalog/models-dev.snapshot.json", import.meta.url), "utf8")) as { providers: unknown };
const providers = trimModelsDevCatalog(unpackCatalog(snapshot.providers));
const makers = makerIndex(providers);
type Option = ModelCatalog["options"][number];
const listed = (...options: Array<Partial<Option> & { id: string }>) => ({ options: options.map((option) => ({ label: option.id, ...option })) });
const name = (model: string, ...options: Parameters<typeof listed>) => identifyName({ listed: listed(...options), makers, model });
const own = (provider: string, id: string) => name(id, { id, vendor: provider });

describe("which model a name stands for", () => {
  it("the maker's own provider, with the dated id where there is one", () => {
    expect(own("anthropic", "claude-haiku-4-5")).toMatchObject({ known: true, maker: "anthropic", id: "claude-haiku-4-5-20251001", source: "maker-catalog" });
    expect(name("openai/gpt-5.5", { id: "openai/gpt-5.5", vendor: "openai" })).toMatchObject({ known: true, maker: "openai", id: "gpt-5.5" });
  });

  it("an alias by what the engine's listing says it runs, also when the catalog does not list that yet", () => {
    expect(name("opus", { id: "opus", vendor: "anthropic", resolvesTo: "claude-opus-5-5" })).toMatchObject({ known: true, id: "claude-opus-5-5", source: "engine-listing" });
    expect(name("opus", { id: "opus", vendor: "anthropic", resolvesTo: "claude-opus-9" })).toMatchObject({ known: true, id: "claude-opus-9", name: null });
  });

  it.each<[string, ModelIdentity, string]>([
    ["an alias nobody resolves", own("anthropic", "opus"), "not-listed"],
    ["a name for the newest", own("google", "gemini-flash-latest"), "alias"],
    ["a reseller's id, however much it looks like the maker's", own("openrouter", "anthropic/claude-opus-4.7"), "maker-unknown"],
    ["the same id on a gateway", own("opencode", "claude-opus-4-7"), "maker-unknown"],
    ["another maker's model on a maker's own service", own("mistral", "zai-glm-5-3"), "maker-unknown"],
    ["a custom endpoint", name("claude-opus-4-7", { id: "claude-opus-4-7", custom: true }), "maker-unknown"],
    ["an id the engine does not list", name("other", { id: "x", vendor: "anthropic" }), "not-listed"],
  ])("%s is not known", (_what, identity, why) => {
    expect(identity).toEqual(notKnown(why as never));
  });
});

describe("which model a run ran on", () => {
  const claude = listed({ id: "opus", vendor: "anthropic", resolvesTo: "claude-opus-5-5" }, { id: "opus-long", vendor: "anthropic", resolvesTo: "claude-opus-5-5[1m]", withoutMode: "claude-opus-5-5" });
  const ran = (requested: string, reported: string | null, options = claude) => identifyRun({ listed: options, makers, requested, reported });

  it("what the engine reported, never what was asked for", () => {
    expect(ran("opus", "claude-opus-5-5")).toMatchObject({ known: true, id: "claude-opus-5-5", source: "engine-reported" });
    expect(ran("opus", "claude-sonnet-5-5")).toMatchObject({ known: true, id: "claude-sonnet-5-5" });
    expect(ran("opus", null)).toEqual(notKnown("not-reported"));
  });

  it("a mode of the engine's is the model it lists it for", () => {
    expect(ran("opus-long", "claude-opus-5-5[1m]")).toMatchObject({ known: true, id: "claude-opus-5-5" });
  });

  it("an id nobody lists is known when the engine resolved it, not when it repeats what was asked", () => {
    expect(ran("opus", "claude-opus-9")).toMatchObject({ known: true, id: "claude-opus-9", name: null });
    expect(ran("someday", "someday")).toEqual(notKnown("not-listed"));
  });

  it("an engine with several providers says nothing by an id it does not list", () => {
    expect(ran("a", "claude-opus-5-5", listed({ id: "a", vendor: "anthropic" }, { id: "b", vendor: "openrouter" }))).toEqual(notKnown("maker-unknown"));
  });
});

describe("whether two are one model", () => {
  /** An id the bundled list has: one it dropped would compare as not known. */
  const known = (provider: string, id: string) => {
    const identity = own(provider, id);
    if (!identity.known) throw new Error(`${provider} does not list ${id} any more; compare another model`);
    return identity;
  };
  it.each<[string, ModelIdentity, ModelIdentity, string]>([
    ["the same id", known("anthropic", "claude-opus-5"), known("anthropic", "claude-opus-5"), "yes"],
    ["a latest name and its dated id", known("anthropic", "claude-haiku-4-5"), known("anthropic", "claude-haiku-4-5-20251001"), "yes"],
    ["one maker's two services", known("zai", "glm-5.3"), known("zhipuai", "glm-5.3"), "yes"],
    ["thinking on and off", known("xai", "grok-4.20-0309-reasoning"), known("xai", "grok-4.20-0309-non-reasoning"), "yes"],
    ["two versions", known("anthropic", "claude-opus-4-7"), known("anthropic", "claude-opus-4-8"), "no"],
    ["a version of a version", known("anthropic", "claude-opus-5"), known("anthropic", "claude-opus-5-5"), "no"],
    ["two lines of one maker", known("anthropic", "claude-opus-5-5"), known("anthropic", "claude-sonnet-5-5"), "no"],
    ["two makers", known("anthropic", "claude-opus-5-5"), known("openai", "gpt-5.5"), "no"],
    ["a faster mode, which reads like a smaller model", known("moonshotai", "kimi-k3.1-pro"), known("moonshotai", "kimi-k3.1-pro-highspeed"), "not-known"],
    ["a smaller model, which reads like a mode", known("openai", "gpt-5.4"), known("openai", "gpt-5.4-mini"), "not-known"],
    ["two of those", known("openai", "gpt-5.4-pro"), known("openai", "gpt-5.4-mini"), "not-known"],
    ["one not known", known("openai", "gpt-5.4"), notKnown("maker-unknown"), "not-known"],
    ["neither known", notKnown("alias"), notKnown("alias"), "not-known"],
  ])("%s", (_what, a, b, answer) => {
    expect([sameModel(a, b), sameModel(b, a)]).toEqual([answer, answer]);
  });

  it("two names the catalog gives one plain name are never called two models", () => {
    const wrong: string[] = [];
    const plain = (text: string) => text.toLowerCase().replace(/\(.*?\)/g, "").replace(/[^a-z0-9.]/g, "");
    const all = [...MAKERS.keys()].flatMap((provider) => Object.values(providers[provider]!.models).map((model) => ({ provider, model, identity: own(provider, model.id) })));
    for (const a of all) for (const b of all) {
      if (plain(a.model.name) === plain(b.model.name) && sameModel(a.identity, b.identity) === "no") wrong.push(`${a.provider}/${a.model.id} ${b.provider}/${b.model.id}`);
    }
    expect(all.length).toBeGreaterThan(100);
    expect(wrong).toEqual([]);
  });

  it("an id its maker has given to another model is not known to be one with itself from before", () => {
    const now = known("deepseek", "deepseek-flash");
    expect(sameModel(now, { ...now, name: "deepseek v5 flash", released: "2027-01-01" })).toBe("not-known");
    expect(sameModel(now, { ...now, name: null, base: null, released: null })).toBe("yes");
  });

  it("a provider whose address the person set is not its maker's service", () => {
    expect(name("claude-opus-5", { id: "claude-opus-5", vendor: "anthropic", ownAddress: true })).toEqual(notKnown("maker-unknown"));
  });

  it("reads back what was stored, and nothing from before", () => {
    const identity = known("openai", "gpt-5.4");
    expect(readIdentity(JSON.stringify(identity))).toEqual(identity);
    expect(readIdentity(JSON.stringify(notKnown("alias")))).toEqual(notKnown("alias"));
    expect(readIdentity(null)).toEqual(notKnown("not-recorded"));
  });
});

// How a caller that holds an id on an engine instance, and whether the engine
// reported it, asks: the id both as asked for and as reported.
describe("two ids an engine reported", () => {
  const claude = listed({ id: "opus", vendor: "anthropic", resolvesTo: "claude-opus-9" }, { id: "sonnet", vendor: "anthropic", resolvesTo: "claude-sonnet-9" });
  const side = (id: string, reported = true, options = claude) => identifyRun({ listed: options, makers, requested: id, reported: reported ? id : null });

  it("are compared across engines once both are known", () => {
    const other = listed({ id: "openai/gpt-5.5", vendor: "openai" }, { id: "anthropic/claude-opus-5-5", vendor: "anthropic" }, { id: "openrouter/anthropic/claude-opus-5.5", vendor: "openrouter" });
    expect(sameModel(side("claude-opus-5-5"), side("openai/gpt-5.5", true, other))).toBe("no");
    expect(sameModel(side("claude-opus-5-5"), side("anthropic/claude-opus-5-5", true, other))).toBe("yes");
    expect(sameModel(side("claude-opus-5-5"), side("openrouter/anthropic/claude-opus-5.5", true, other))).toBe("not-known");
    expect(sameModel(side("claude-opus-5-5"), side("claude-sonnet-5-5", false))).toBe("not-known");
  });

  it("the maker's catalog does not list yet are known, and not known to differ", () => {
    expect(side("claude-opus-9")).toMatchObject({ known: true, name: null });
    expect(sameModel(side("claude-opus-9"), side("claude-sonnet-9"))).toBe("not-known");
  });
});
