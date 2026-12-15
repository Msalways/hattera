// The shared pieces of a permission review (review-call.ts): the model it
// runs on is chosen by catalog data, and its temp folder never outlives it.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { inReviewFolder, REVIEW_FOLDER_PREFIX, REVIEW_MAX_CHARS, reviewAnswer, reviewModel, reviewModelCost } from "./review-call.ts";

const metered = (input: number, output: number) => ({ basis: "metered" as const, usdPerMTok: { input, output }, source: "provider-listed" as const });

describe("reviewModel", () => {
  it("picks the cheapest priced option, ignoring free and subscription bases", () => {
    const catalog = { default: "dear", options: [
      { id: "dear", label: "d", price: metered(10, 30) },
      { id: "local", label: "l", price: { basis: "free" as const, source: "provider-listed" as const } },
      { id: "plan", label: "p", price: { basis: "subscription" as const, source: "provider-listed" as const } },
      { id: "cheap", label: "c", price: metered(0.1, 0.4) },
      { id: "cheaper-later", label: "c2", price: metered(0.1, 0.4) },
    ] };
    expect(reviewModel(catalog)).toBe("cheap");
    expect(reviewModelCost(catalog)).toBeCloseTo(0.5);
  });

  it("falls back to the catalog's default, then its first option, then nothing", () => {
    expect(reviewModel({ default: "b", options: [{ id: "a", label: "a" }, { id: "b", label: "b" }] })).toBe("b");
    expect(reviewModel({ default: " ", options: [{ id: "", label: "" }, { id: "a", label: "a" }] })).toBe("a");
    expect(reviewModel({ default: "", options: [] })).toBe("");
    expect(reviewModelCost({ default: "a", options: [{ id: "a", label: "a" }] })).toBeUndefined();
  });
});

describe("inReviewFolder and reviewAnswer", () => {
  let scratch: string;
  const saved = process.env.TMPDIR;
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "omb-review-call-test-"));
    mkdirSync(join(scratch, "tmp"));
    process.env.TMPDIR = join(scratch, "tmp");
  });
  afterEach(async () => {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
    await removeTempDir(scratch);
  });

  it("gives an empty folder and removes it on success and on failure", async () => {
    let seen = "";
    await expect(inReviewFolder("Some Engine", async (cwd) => {
      seen = cwd;
      expect(readdirSync(cwd)).toEqual([]);
      writeFileSync(join(cwd, "left.txt"), "x");
      return "ok";
    })).resolves.toBe("ok");
    expect(seen.startsWith(join(scratch, "tmp", `${REVIEW_FOLDER_PREFIX}some-engine-`))).toBe(true);
    expect(existsSync(seen)).toBe(false);
    await expect(inReviewFolder("x", async (cwd) => { seen = cwd; throw new Error("boom"); })).rejects.toThrow("boom");
    expect(existsSync(seen)).toBe(false);
  });

  it("refuses an empty or oversized answer", () => {
    expect(reviewAnswer("  {}  ", "E")).toBe("{}");
    expect(() => reviewAnswer("  ", "E")).toThrow("E review returned no answer");
    expect(() => reviewAnswer("x".repeat(REVIEW_MAX_CHARS + 1), "E")).toThrow(/exceeded/);
  });
});
