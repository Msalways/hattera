import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { addsTo, makerIndex, MAKERS } from "./makers.ts";
import { publicMakers } from "../testing/public-list.ts";
import { trimModelsDevCatalog, unpackCatalog } from "./trim.ts";

const snapshot = JSON.parse(readFileSync(new URL("./models-dev.snapshot.json", import.meta.url), "utf8")) as { providers: unknown };
const providers = trimModelsDevCatalog(unpackCatalog(snapshot.providers));
const makers = makerIndex(providers);

describe("who makes a model, from the bundled catalog", () => {
  it("every listed provider exists there, and no model of theirs is claimed by two makers", () => {
    const claimed: string[] = [];
    for (const [provider, { others = [] }] of MAKERS) {
      expect(providers[provider], provider).toBeDefined();
      for (const id of others) expect(providers[provider]!.models[id], `${provider} no longer lists ${id}`).toBeDefined();
      for (const id of Object.keys(providers[provider]!.models)) if (!others.includes(id) && makers.lookup(provider, id) === "disputed") claimed.push(`${provider}/${id}`);
    }
    expect(claimed).toEqual([]);
  });

  it("a model that turns up under two makers' services is attributed to neither, however it is spelled, and is named", () => {
    const copy = structuredClone(providers.zai!.models["glm-5.3"]!);
    const refreshed = makerIndex({ ...providers, mistral: { ...providers.mistral!, models: { ...providers.mistral!.models, "glm-next": { ...copy, id: "glm-next", name: "GLM 5.3" } } } });
    expect(refreshed.lookup("mistral", "glm-next")).toBe("disputed");
    expect(refreshed.lookup("zai", "glm-5.3")).toBe("disputed");
    expect(refreshed.clashes).toEqual(["zai/glm-5.3 and mistral/glm-next"]);
    expect(makers.clashes).toEqual([]);
  });

  it("a reseller, a cloud and a gateway prove no maker", () => {
    for (const provider of ["openrouter", "amazon-bedrock", "google-vertex-anthropic", "github-copilot", "opencode", "no-such-provider"]) expect(makers.makerOf(provider), provider).toBeNull();
    expect(makers.lookup("mistral", "zai-glm-5-2")).toBe("disputed");
  });

  it("the dated id stands for its latest name where the catalog lists both, and a name it says nothing of is moving", () => {
    expect(makers.lookup("anthropic", "claude-opus-4-5")).toMatchObject({ id: "claude-opus-4-5-20251101" });
    expect(makers.lookup("anthropic", "claude-opus-4-5-20251101")).toMatchObject({ id: "claude-opus-4-5-20251101" });
    expect(makers.lookup("mistral", "codestral-latest")).toBe("moving");
    expect(makers.lookup("google", "gemini-flash-latest")).toBe("moving");
    expect(makers.lookup("anthropic", "opus")).toBe("unlisted");
  });

  it("a version is another model, and an added word may be a mode", () => {
    expect(addsTo("claude opus 5.5", "claude opus 5")).toBe(false);
    expect(addsTo("step 16", "step 1")).toBe(false);
    expect(addsTo("gpt 5 mini", "gpt 5")).toBe(true);
    expect(makers.lookup("openai", "gpt-5-mini")).toMatchObject({ base: "gpt 5" });
  });

  it("says what the list has of a maker's model: its name, line, date and list price", () => {
    const listed = publicMakers();
    expect(listed.facts("anthropic", "claude-opus-5-6")).toEqual({ title: "Claude Opus 5.6", family: "claude-opus", released: "2026-12-21", price: 24 });
    expect(listed.facts("google", "gemini-4-carbon")).toEqual({ title: "Gemini 4 Carbon", family: "gemini", released: "2026-11-10", price: 24 });
    expect(listed.facts("openai", "claude-opus-5-6")).toBeNull();
    // The bundled list is from before lines were kept.
    expect(makers.facts("anthropic", "claude-opus-5-5")).toMatchObject({ title: "Claude Opus 5.5", family: null });
  });
});
