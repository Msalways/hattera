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
  it("a reading that was given up leaves what came since unknown, beside everybody who could write", () => {
    const { commits } = store();
    commits.put(W, ["run:one"], at("a"));
    commits.put(W, ["run:two"], null);
    expect(commits.last("w")).toMatchObject({ head: "a", writers: ["run:one", "run:two", "unknown"], owed: true });
    commits.put(W, [], at("b"));
    expect(commits.last("w")).toMatchObject({ head: "b", writers: [], now: [], owed: false });
    expect(commits.stoodBy(W, 1)).toEqual(["a"]);
    expect(commits.stoodBy(W, 99).sort()).toEqual(["a", "b"]);
    expect(commits.stoodBy({ projectId: "p", componentId: "other" }, 99)).toEqual([]);
  });

  it("who wrote is what was written down when it changed, also where nobody read it meanwhile", () => {
    const { db, commits } = store();
    db.exec("INSERT INTO projects (id, name, created_at) VALUES ('p', 'p', 1)");
    db.exec("INSERT INTO project_components (project_id, component_id, git_dir_name, default_branch, commands_json, created_at, updated_at) VALUES ('p', 'app', '.git', 'main', '[]', 1, 1)");
    db.exec(`INSERT INTO workspaces (id, project_id, component_id, kind, purpose, state, path_rel, place_id, created_at, updated_at) VALUES ('w', 'p', 'app', 'git_worktree', 'slice', 'ready', 'w', 'host', 1, 1)`);
    expect(commits.owed()).toEqual([]);
    commits.writersNow("w", ["merge"], "a");
    commits.writersNow("w", ["merge"], "b");
    // It waits for the reading: what is there by then is not its work.
    expect(commits.last("w")).toMatchObject({ writers: [], now: ["merge"], owed: true });
    expect(commits.written()).toEqual(["w"]);
    commits.writersNow("w", [], "b");
    expect(commits.written()).toEqual([]);
    expect(commits.owed()).toEqual(["w"]);
    // Never read: it began where Hattera had last recorded it.
    const owed = commits.last("w")!;
    expect(owed).toMatchObject({ id: 0, head: "a", writers: ["merge"], now: [], owed: true, quiet: [{ from: 0 }, { to: null }] });
    commits.put(W, owed.now, { ...at("c"), covers: owed.covers });
    expect(commits.owed()).toEqual([]);
    // One that changed while a reading was under way is owed the next.
    commits.writersNow("w", ["run:one"], "c");
    commits.put(W, [], { ...at("c"), covers: owed.covers });
    expect(commits.owed()).toEqual(["w"]);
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
    expect(whoMade(db, "one").get("one")).toEqual({ runs: ["one"], owner: false, unknown: false });
    expect(whoMade(db).get("two")!.runs.sort()).toEqual(["one", "two"]);
    expect(whoMade(db, "gap").get("gap")).toMatchObject({ unknown: true });
    expect(whoMade(db, "never recorded").size).toBe(0);
  });
});
