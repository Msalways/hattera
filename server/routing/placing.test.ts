// How a new model joins the levels (placing.ts), over real entries of the
// public list and two accounts throughout.
import { describe, expect, it } from "vitest";

import { publicMakers } from "../testing/public-list.ts";
import { LEVELS, perLevel, type Level, type PlacedBy, type PoolKey } from "../../shared/routing.ts";
import { replaces, type DraftModel } from "./draft.ts";
import { join, putBack, settled, standsAt, without, type Arrangement, type Lines } from "./placing.ts";

const makers = publicMakers();
const OF: Record<string, string> = { a: "anthropic", g: "google", x: "xai" };
const facts = (key: PoolKey): DraftModel => {
  const found = makers.lookup(OF[key.instanceId]!, key.model);
  if (typeof found === "string") throw new Error(`${key.model}: ${found}`);
  return { key, identity: { known: true, ...found, source: "maker-catalog" }, facts: makers.facts(found.maker, found.id) };
};
const lines: Lines = { replaces: (newer, older) => newer.instanceId === older.instanceId && replaces(facts(newer), facts(older)), released: (key) => facts(key).facts!.released! };
/** "a/model", "a/model!" when the owner placed it, "a/older<newer". */
const key = (text: string): PoolKey => ({ instanceId: text.split("/")[0]!, model: text.split("/")[1]!.replace(/[!<].*$/, ""), variant: "" });
const levels = (of: Partial<Record<Level, string>>): Arrangement => perLevel((level) => (of[level]?.split(" ") ?? []).map((text) => {
  const by: PlacedBy = text.includes("!") ? "owner" : "hattera";
  const newer = text.split("<")[1];
  return { key: key(text), by, olderThan: newer ? { ...key(text), model: newer } : null };
}));
const shown = (of: Arrangement) => Object.fromEntries(LEVELS.filter((level) => of[level].length).map((level) => [level,
  of[level].map((item) => `${item.key.instanceId}/${item.key.model}${item.by === "owner" ? "!" : ""}${item.olderThan ? `<${item.olderThan.model}` : ""}`).join(" ")]));

describe("a new model", () => {
  it("takes the position of the older one Hattera placed, which stands right behind it with what stood behind that", () => {
    const joined = join(levels({ hard: "g/gemini-4-neon a/claude-opus-5-5 a/claude-opus-5<claude-opus-5-5 x/grok-4.7" }), key("a/claude-opus-5-6"), lines, "normal")!;
    expect(shown(joined.levels)).toEqual({ hard: "g/gemini-4-neon a/claude-opus-5-6 a/claude-opus-5-5<claude-opus-5-6 a/claude-opus-5<claude-opus-5-5 x/grok-4.7" });
    expect(joined).toMatchObject({ level: "hard", replaced: { model: "claude-opus-5-5" }, moved: [] });
  });

  it("brings the older ones of other levels along, and says from where", () => {
    const joined = join(levels({ hard: "a/claude-opus-5-5 x/grok-4.7", normal: "g/gemini-3.8-flash a/claude-opus-5" }), key("a/claude-opus-5-6"), lines, null)!;
    expect(shown(joined.levels)).toEqual({ hard: "a/claude-opus-5-6 a/claude-opus-5-5<claude-opus-5-6 a/claude-opus-5<claude-opus-5-6 x/grok-4.7", normal: "g/gemini-3.8-flash" });
    expect(joined.moved).toEqual([{ key: key("a/claude-opus-5"), level: "normal", at: 1 }]);
  });

  it("goes last in its drafted level when it replaces nothing, or only what the owner placed: that one is never moved or folded", () => {
    expect(shown(join(levels({ normal: "x/grok-4.7 g/gemini-3.8-flash" }), key("a/claude-opus-5-6"), lines, "normal")!.levels)).toEqual({ normal: "x/grok-4.7 g/gemini-3.8-flash a/claude-opus-5-6" });
    const joined = join(levels({ hard: "a/claude-opus-5-5!", normal: "x/grok-4.7" }), key("a/claude-opus-5-6"), lines, "normal")!;
    expect(shown(joined.levels)).toEqual({ hard: "a/claude-opus-5-5!", normal: "x/grok-4.7 a/claude-opus-5-6" });
    expect(joined.replaced).toBeNull();
    expect(join(levels({ normal: "x/grok-4.7" }), key("a/claude-opus-5-6"), lines, null)).toBeNull();
  });

  it("that is older than one already there goes behind it, in the order of their dates", () => {
    const joined = join(levels({ hard: "a/claude-opus-5-6! a/claude-opus-5<claude-opus-5-6 x/grok-4.7" }), key("a/claude-opus-5-5"), lines, "normal")!;
    expect(shown(joined.levels)).toEqual({ hard: "a/claude-opus-5-6! a/claude-opus-5-5<claude-opus-5-6 a/claude-opus-5<claude-opus-5-5 x/grok-4.7" });
    expect(joined).toMatchObject({ level: "hard", replaced: null, moved: [] });
  });

  it("of one account never touches the same line in another", () => {
    const two = levels({ hard: "x/grok-4.6 a/claude-opus-5-5" });
    expect(shown(join(two, { instanceId: "x", model: "grok-4.7", variant: "" }, lines, null)!.levels)).toEqual({ hard: "x/grok-4.7 x/grok-4.6<grok-4.7 a/claude-opus-5-5" });
  });
});

describe("a newer version that goes", () => {
  it("leaves its position to the older one behind it, and the ones after that stay behind", () => {
    const left = settled(without(levels({ hard: "x/grok-4.7 a/claude-opus-5-6 a/claude-opus-5-5<claude-opus-5-6 a/claude-opus-5<claude-opus-5-6 g/gemini-4-neon" }), key("a/claude-opus-5-6")), lines);
    expect(shown(left)).toEqual({ hard: "x/grok-4.7 a/claude-opus-5-5 a/claude-opus-5<claude-opus-5-5 g/gemini-4-neon" });
  });

  it("an entry of the owner's is a row of its own once what it stood behind is gone", () => {
    const left = settled(without(levels({ hard: "a/claude-opus-5-6 a/claude-opus-5-5!<claude-opus-5-6 a/claude-opus-5!<claude-opus-5-6", normal: "x/grok-4.7" }), key("a/claude-opus-5-6")), lines);
    expect(shown(left)).toEqual({ hard: "a/claude-opus-5-5! a/claude-opus-5!", normal: "x/grok-4.7" });
  });

  it("puts an entry back where it stood, as near as that place still goes", () => {
    const now = levels({ hard: "x/grok-4.7 a/claude-opus-5", normal: "g/gemini-3.8-flash" });
    const stood = { key: key("a/claude-opus-5"), level: "normal" as const, at: 4 };
    expect(shown(putBack(now, stood, { key: stood.key, by: "owner", olderThan: null }))).toEqual({ hard: "x/grok-4.7", normal: "g/gemini-3.8-flash a/claude-opus-5!" });
    expect(standsAt(now, stood.key)).toMatchObject({ level: "hard", at: 1 });
  });
});
