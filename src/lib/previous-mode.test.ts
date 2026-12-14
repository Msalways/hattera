import { beforeEach, describe, expect, it, vi } from "vitest";

const memory = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: (key: string, value: string) => void memory.set(key, value),
  removeItem: (key: string) => void memory.delete(key),
});

const { previousModeFor, rememberModeBeforeFull } = await import("./previous-mode");

describe("the mode a thread had before Full access", () => {
  beforeEach(() => memory.clear());

  it("remembers the mode a thread left for Full access, per thread", () => {
    rememberModeBeforeFull("t1", "edits");
    rememberModeBeforeFull("t2", "auto");
    expect(previousModeFor("t1", ["ask", "edits", "auto", "full"])).toBe("edits");
    expect(previousModeFor("t2", ["ask", "edits", "auto", "full"])).toBe("auto");
  });

  it("never remembers Full itself, so Switch back cannot point at Full", () => {
    rememberModeBeforeFull("t1", "edits");
    rememberModeBeforeFull("t1", "full");
    expect(previousModeFor("t1", ["ask", "edits", "auto", "full"])).toBe("edits");
  });

  it("falls back to Ask when nothing is known or the remembered mode is not offered", () => {
    expect(previousModeFor("unknown", ["ask", "auto", "full"])).toBe("ask");
    rememberModeBeforeFull("t1", "edits");
    // the bot moved to an engine without Auto-accept edits
    expect(previousModeFor("t1", ["ask", "auto", "full"])).toBe("ask");
  });

  it("survives storage that refuses to read or write", () => {
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } });
    rememberModeBeforeFull("t9", "auto");
    expect(previousModeFor("t9", ["ask", "auto", "full"])).toBe("auto");
  });
});
