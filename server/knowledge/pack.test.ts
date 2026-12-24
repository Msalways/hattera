// K-07: packing a slice under the token budget (pure, no database).
import { describe, expect, it } from "vitest";

import { estimateTokens, OLD_NOTE_MAX_CHARS, packItems, renderEpisode, renderFact, roundRobin, scopeLabel, type PackFact } from "./pack.ts";

const fact = (id: number, entity: number, statement = `Fact number ${id} about entity ${entity} with a few more words.`): PackFact => ({
  kind: "fact", id, date: Date.UTC(2026, 10, 2), scope: "project:p1", statement, unconfirmed: false, was: null, conflict: false, outdated: false,
  entity: { id: entity, name: `Entity ${entity}` },
});

describe("packItems (K-07)", () => {
  it("takes one fact per entity in turn", () => {
    const ordered = roundRobin([fact(1, 7), fact(2, 7), fact(3, 7), fact(4, 8), fact(5, 9)]);
    expect(ordered.map((item) => item.id)).toEqual([1, 4, 5, 2, 3]);
  });

  it("stays within the token budget, pointer lines included, and names what it left out", () => {
    const items = [1, 2, 3, 4, 5, 6].map((id) => fact(id, id % 2 === 0 ? 7 : 8));
    for (const maxTokens of [30, 45, 60, 90]) {
      const packed = packItems(items, { maxFacts: 10, maxTokens });
      expect(packed.tokens).toBe(estimateTokens(packed.lines.join("\n")));
      if (packed.served.length > 0) expect(packed.tokens).toBeLessThanOrEqual(maxTokens);
      expect(packed.served.length + packed.overflow.length).toBe(items.length);
      const left = packed.overflow.length;
      if (left > 0) expect(packed.lines.filter((line) => line.startsWith("[more]")).length).toBeGreaterThan(0);
    }
  });

  it("renders marks for an unconfirmed fact, a change and a conflict on the one line", () => {
    const packed = packItems([{ ...fact(3, 7, "The owner lives in Porto."), unconfirmed: true, was: { value: "Lisbon", until: Date.UTC(2026, 11, 1) }, conflict: true }], { maxFacts: 1, maxTokens: 100 });
    expect(packed.lines).toEqual(["[f:3] 2026-11-02 project:p1: The owner lives in Porto. (unconfirmed) (was: Lisbon until 2026-12-01) (conflict)"]);
    expect(renderFact({ ...fact(4, 7, "The owner lives in Lisbon."), conflict: true, outdated: true })).toBe("[f:4] 2026-11-02 project:p1: The owner lives in Lisbon. (conflict) (possibly outdated)");
  });

  it("labels a peer's fact as the peer's, and takes a session short id", () => {
    const line = renderFact({ ...fact(5, 7, "Kim prefers async reviews."), scope: "peer:p1" }, "f2");
    expect(line).toBe("[f2] 2026-11-02 peer:p1 (the peer's, not the owner's): Kim prefers async reviews.");
  });

  it("names a project's fact by the project's name, and says when it is another project than the reader's (4.5)", () => {
    const scope = "project:01JAAAAAAAAAAAAAAAAAAAAAAA";
    expect(renderFact({ ...fact(6, 7, "The bench run passed."), scope, project: { name: "alpha", other: false } }, "f3"))
      .toBe("[f3] 2026-11-02 project alpha: The bench run passed.");
    expect(renderFact({ ...fact(6, 7, "The bench run passed."), scope, project: { name: "alpha", other: true } }))
      .toBe("[f:6] 2026-11-02 project alpha (another project): The bench run passed.");
    // A scope that never named a registered project keeps its raw form.
    expect(scopeLabel("project:p1", { name: null, other: true })).toBe("project:p1 (another project)");
    expect(scopeLabel("project:p1")).toBe("project:p1");
    expect(scopeLabel("personal:owner", { name: "alpha", other: true })).toBe("personal:owner");
  });

  it("cuts a long old note and marks the cut", () => {
    const line = renderEpisode({ kind: "episode", id: 4, date: Date.UTC(2026, 9, 1), text: "word ".repeat(200) });
    expect(line).toMatch(/ \[cut: knowledge_get ep:4\]$/);
    expect(line.length).toBeLessThan(OLD_NOTE_MAX_CHARS + 80);
  });
});
