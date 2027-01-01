// What a report says of a run's work beyond its counts, on fixture
// repositories in temporary folders.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { Hdb } from "../hdb/open.ts";
import { mainGit, workspaceFixture, worktreeGit } from "../testing/workspace-fixture.ts";
import { patchLines, resolveWorkspace, stampLine, type WorkspaceStamp } from "./delegated.ts";
import { workShown } from "./work-shown.ts";

const opened: Hdb[] = [];
afterEach(() => { for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close(); });

async function work(files: Record<string, string>) {
  const fixture = await workspaceFixture(opened, { setup: null });
  const deps = { projects: fixture.projects, workspaces: fixture.workspaces, gitKind: fixture.gitKind };
  const slice = await resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "one" }, { writerClass: "writer", relatedHeadSha: null });
  const path = fixture.gitKind.pathOf(slice.id);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
  worktreeGit(path, "add", "-A");
  worktreeGit(path, "commit", "-q", "-m", "work");
  const shown = async () => {
    const head = worktreeGit(path, "rev-parse", "HEAD").trim();
    const { totals } = await fixture.gitKind.diff(slice.id, { base: slice.baseSha! });
    return workShown(deps, slice, { base: slice.baseSha!, head, totals });
  };
  return { ...fixture, slice, path, shown };
}

describe("the change a report shows", () => {
  it("is the whole change when it is small", async () => {
    const { patch } = await (await work({ "a.txt": "first\nsecond\n", "b.txt": "third\n" })).shown();
    expect(patch).toContain("+first\n+second");
    expect(patch).toContain("b.txt");
  });

  it("is never a part of one: too many lines, too many bytes in a few, a file without lines, or a key", async () => {
    expect((await (await work({ "a.txt": "a\n", "b.bin": "\u0000\u0001\u0000" })).shown()).patch).toBeUndefined();
    expect((await (await work({ "a.txt": `key ghp_${"a1B2".repeat(9)}\n` })).shown()).patch).toBeUndefined();
    expect((await (await work({ "many.txt": "x\n".repeat(400) })).shown()).patch).toBeUndefined();
    expect((await (await work({ "wide.txt": `${"x".repeat(5_000)}\n` })).shown()).patch).toBeUndefined();
  });
});

describe("whether one piece of work has anything to be combined with", () => {
  it("has not while it holds the newest default branch, and has once that moved on", async () => {
    const { shown, repo, path } = await work({ "a.txt": "a\n" });
    expect((await shown()).holdsNewest).toBe("main");
    writeFileSync(join(repo, "theirs.txt"), "theirs\n");
    mainGit(repo, "add", "theirs.txt");
    mainGit(repo, "commit", "-q", "-m", "theirs");
    expect((await shown()).holdsNewest).toBeUndefined();
    worktreeGit(path, "merge", "-q", "--no-edit", "main");
    expect((await shown()).holdsNewest).toBe("main");
  });

  it("says nothing for a project with an integration branch of its own", async () => {
    const { shown, repo, projects, projectId } = await work({ "a.txt": "a\n" });
    mainGit(repo, "branch", "integration");
    await projects.editComponent(projectId, "app", { integrationBranch: "integration" });
    expect((await shown()).holdsNewest).toBeUndefined();
  });

  it("reads as one fact on the workspace line, and the change as a part of its own", () => {
    const stamp: WorkspaceStamp = { workspaceId: "w", purpose: "slice", branch: "hattera/one", headSha: "a".repeat(40), diff: { files: 1, added: 1, removed: 0 } };
    expect(stampLine(stamp, "w")).toBe("workspace: hattera/one [w] head aaaaaaaaaaaa · 1 file(s) +1 -0");
    expect(patchLines(stamp)).toEqual([]);
    expect(stampLine({ ...stamp, holdsNewest: "main" }, "w")).toContain("it held the newest main when it was handed in");
    expect(patchLines({ ...stamp, patch: "+a" })[0]).toMatch(/whole change[^]*\n\+a$/);
  });
});
