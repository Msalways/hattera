import { describe, expect, it } from "vitest";
import type { InstanceInfo } from "../../shared/api/instances";
import type { PoolEntry, ShownAs } from "../../shared/routing";
import { firstModel, modelsToOffer, nameInWords, nameModel } from "./model-name";

type Options = InstanceInfo["models"]["options"];
const instance = (instanceId: string, displayName: string, options: Options, first = options[0]?.id ?? "") => ({ instanceId, displayName, models: { default: first, options } }) as InstanceInfo;
const known = (name: string, exactId: string): ShownAs => ({ name, exactId, from: "run", disagrees: false });
const entry = (instanceId: string, model: string, shownAs: ShownAs, more: Partial<PoolEntry> = {}) => ({ instanceId, model, variant: "", shownAs, alsoAs: [], ...more }) as unknown as PoolEntry;

const alpha = instance("a", "Alpha", [{ id: "own", label: "Recommended", ownChoice: true }, { id: "short", label: "Short" }, { id: "exact-5", label: "Exact 5" }, { id: "other", label: "Other" }], "own");
const beta = instance("b", "Beta", [{ id: "exact-5", label: "exact five" }]);
const pool = { entries: [entry("a", "exact-5", known("Real Five", "exact-5"), { alsoAs: ["short"] }), entry("b", "exact-5", known("Real Five", "exact-5"))] };
const sources = { instances: [alpha, beta], pool };
const words = (instanceId: string, model: string, from = sources) => nameInWords(nameModel(from, { instanceId, model }));

describe("naming a model", () => {
  it("says the real model first, then the program, for an exact id and for a short name of it", () => {
    expect(words("a", "exact-5")).toBe("Real Five, in Alpha");
    expect(words("a", "short")).toBe("Real Five, in Alpha");
    expect(words("b", "exact-5")).toBe("Real Five, in Beta");
  });

  it("names what an engine reported by the same rule", () => {
    const moved = { ...sources, pool: { entries: [entry("a", "short", known("Real Six", "exact-6"))] } };
    expect(nameModel(moved, { instanceId: "a", model: "exact-6" }).model).toBe("Real Six");
  });

  it("falls back to the engine's list, then to the id as it stands", () => {
    expect(words("a", "other")).toBe("Other, in Alpha");
    expect(words("a", "gone-4")).toBe("gone-4, in Alpha");
    expect(words("lost", "gone-4")).toBe("gone-4, in lost");
    expect(nameModel(sources, { instanceId: "a", model: "exact-5", variant: "high" }).model).toBe("Real Five (high)");
  });

  it("says in words that a name says nothing, never the bare name", () => {
    const converted = { ...sources, instances: [instance("a", "Alpha", [{ id: "exact-5", label: "Exact 5" }], "own")] };
    expect(words("a", "own", converted)).toBe("Alpha: not known until its next run");
    expect(words("a", "own")).toBe("Alpha: not known until its next run");
    const moving = { ...sources, pool: { entries: [entry("a", "short", { name: "", exactId: null, from: null, disagrees: false }, { identity: { known: false, why: "alias" } })] } };
    expect(words("a", "short", moving)).toBe("Alpha: not known until its next run");
    // A model of the person's own that no maker lists keeps its listed name.
    const own = { ...sources, pool: { entries: [entry("a", "other", { name: "", exactId: null, from: null, disagrees: false }, { identity: { known: false, why: "not-listed" } })] } };
    expect(words("a", "other", own)).toBe("Other, in Alpha");
  });
});

describe("what a picker offers", () => {
  it("offers each model once, under its real name, and never the program's own choice", () => {
    expect(modelsToOffer(sources, alpha).map(({ id, label }) => [id, label])).toEqual([["exact-5", "Real Five"], ["other", "Other"]]);
    // A choice already made under the short name stays in the list.
    expect(modelsToOffer(sources, alpha, ["short"]).map((option) => option.id)).toEqual(["short", "exact-5", "other"]);
    expect(firstModel(alpha)).toBe("short");
  });

  it("offers one row for a program that lists nothing but its own choice", () => {
    const only = instance("c", "Gamma", [{ id: "own", label: "Recommended", ownChoice: true }]);
    expect(modelsToOffer({ instances: [only], pool: null }, only).map((option) => option.label)).toEqual(["the program picks the model itself"]);
    expect(firstModel(only)).toBe("own");
  });
});
