// What the database half of commit-makers.ts answers from what was recorded.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { createCommitStore, whoMade } from "./commit-store.ts";

const opened: Hdb[] = [];
afterEach(() => { for (const hdb of opened.splice(0)) hdb.db.close(); });

function store() {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-commit-store-")), appVersion: "9.9.9" });
  opened.push(hdb);
  return { db: hdb.db, commits: createCommitStore(hdb.db, () => 1) };
}
const at = (head: string) => ({ head, defaults: [], uncommitted: null, leftBy: [], heads: [head] });
const W = { id: "w", projectId: "p", componentId: "app" };

describe("who made a commit", () => {
  it("a reading that failed keeps everybody who could write since the last good one", () => {
    const { commits } = store();
    commits.put(W, ["run:one"], at("a"));
    commits.put(W, ["run:two"], null);
    expect(commits.last("w")).toMatchObject({ head: "a", writers: ["run:one", "run:two"], now: ["run:two"], stale: true });
    commits.put(W, [], at("b"));
    expect(commits.last("w")).toMatchObject({ head: "b", writers: [], now: [], stale: false });
    expect(commits.stoodBy(W, 1)).toEqual(["a"]);
    expect(commits.stoodBy(W, 99).sort()).toEqual(["a", "b"]);
    expect(commits.stoodBy({ projectId: "p", componentId: "other" }, 99)).toEqual([]);
  });

  it("a copy has its original's makers, and the original not the copier's", () => {
    const { db, commits } = store();
    const read = (writer: `run:${string}` | null, head: string, sha?: string, maker?: `run:${string}`) => {
      const began = commits.last("w")?.id ?? 0;
      commits.put(W, writer === null ? [] : [writer], at(head), sha ? { began, made: [{ sha, patch: "same", makers: [maker!] }] } : undefined);
    };
    read("run:one", "base");
    read(null, "first", "first", "run:one");
    read("run:two", "first");
    read(null, "copy", "copy", "run:two");
    commits.setWork("one", { base: "base", head: "first", commits: ["first"] });
    commits.setWork("two", { base: "base", head: "copy", commits: ["copy"] });
    commits.setWork("gap", { base: "base", head: "copy", commits: ["copy", "nobody"] });
    expect(whoMade(db, "one").get("one")).toEqual({ commits: 1, runs: ["one"], owner: false, unknown: false });
    expect(whoMade(db).get("two")!.runs.sort()).toEqual(["one", "two"]);
    expect(whoMade(db, "gap").get("gap")).toMatchObject({ commits: 2, unknown: true });
    expect(whoMade(db, "never recorded").size).toBe(0);
  });
});
