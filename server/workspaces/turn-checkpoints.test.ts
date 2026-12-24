// SV-04b: the worktree checkpoint kind, on a fixture repository in a
// temporary folder (git in `.pgit`). A turn's two ends are kept in the
// workspace's own repository under refs/hattera/turns/*; a change a shell
// command made is listed and undone by Undo all; a file changed after the
// turn is refused. Also the terminal's history and lease view (SV-05).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { Hdb } from "../hdb/open.ts";
import { createTerminalHistory } from "../terminal/history.ts";
import { mainGit, workspaceFixture } from "../testing/workspace-fixture.ts";
import { leaseView } from "./terminal-lease.ts";
import { createWorktreeTurns, worktreeTurnRef } from "./turn-checkpoints.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

async function setUp() {
  const fixture = await workspaceFixture(opened, { setup: null });
  const workspace = await fixture.gitKind.create({ projectId: fixture.projectId, componentId: "app", purpose: "slice", branch: "v2/sv-04b" });
  const path = fixture.gitKind.pathOf(workspace.id);
  writeFileSync(join(path, "price.ts"), "export const total = price;\n");
  return { ...fixture, workspace, path, turns: createWorktreeTurns(fixture.gitKind) };
}

const sedInPlace = (file: string, script: string) =>
  execFileSync("sed", process.platform === "darwin" ? ["-i", "", script, file] : ["-i", script, file]);

describe("worktree turn checkpoints (SV-04b)", () => {
  it("a sed edit, a new file and a deleted file are listed and all undone by Undo all", async () => {
    const { turns, workspace, path, repo } = await setUp();
    const before = await turns.start(workspace.id);
    // The turn: a shell command edits, a file is written, one is removed.
    sedInPlace(join(path, "price.ts"), "s/price/price * qty/");
    writeFileSync(join(path, "new.ts"), "x\n");
    execFileSync("rm", [join(path, "README.md")]);
    const kept = await turns.keep(workspace.id, before, "thread-1:turn-1");
    expect(kept.files.map((file) => [file.path, file.status]).sort()).toEqual([["README.md", "deleted"], ["new.ts", "added"], ["price.ts", "changed"]]);
    // The ends are refs in the shared repository, on no branch.
    expect(mainGit(repo, "for-each-ref", "--format=%(refname)", "refs/hattera/turns/").trim().split("\n").sort())
      .toEqual([worktreeTurnRef("thread-1:turn-1", "end"), worktreeTurnRef("thread-1:turn-1", "start")].sort());
    expect(mainGit(repo, "branch", "--contains", kept.after).trim()).toBe("");
    expect((await turns.diff(workspace.id, kept, "price.ts"))?.diff).toContain("+export const total = price * qty;");

    const paths = kept.files.map((file) => file.path);
    const checked = await turns.check(workspace.id, kept, paths);
    expect([...checked!.values()]).toEqual(["same", "same", "same"]);
    for (const file of paths) expect(await turns.restore(workspace.id, kept, file)).toEqual({ status: "restored" });
    expect(readFileSync(join(path, "price.ts"), "utf8")).toBe("export const total = price;\n");
    expect(existsSync(join(path, "new.ts"))).toBe(false);
    expect(readFileSync(join(path, "README.md"), "utf8")).toBe("fixture\n");
  });

  it("Redo puts back what the turn left, shell edits included, only while the file is what the undo put back", async () => {
    const { turns, workspace, path } = await setUp();
    const before = await turns.start(workspace.id);
    sedInPlace(join(path, "price.ts"), "s/price/price * qty/");
    writeFileSync(join(path, "new.ts"), "x\n");
    const kept = await turns.keep(workspace.id, before, "thread-1:turn-redo");
    for (const file of ["price.ts", "new.ts"]) expect(await turns.restore(workspace.id, kept, file)).toEqual({ status: "restored" });
    expect([...(await turns.check(workspace.id, kept, ["price.ts", "new.ts"], "redo"))!.values()]).toEqual(["same", "same"]);
    expect(await turns.restore(workspace.id, kept, "price.ts", "redo")).toEqual({ status: "restored" });
    expect(await turns.restore(workspace.id, kept, "new.ts", "redo")).toEqual({ status: "restored" });
    expect(readFileSync(join(path, "price.ts"), "utf8")).toBe("export const total = price * qty;\n");
    expect(readFileSync(join(path, "new.ts"), "utf8")).toBe("x\n");
    // Redone already: the file is what the turn left, not what the undo put back.
    expect(await turns.restore(workspace.id, kept, "price.ts", "redo")).toEqual({ status: "changed" });
  });

  it("a file changed after the turn is refused and left alone; dropping the turn lets its refs go", async () => {
    const { turns, workspace, path, repo } = await setUp();
    const before = await turns.start(workspace.id);
    writeFileSync(join(path, "price.ts"), "export const total = price * qty;\n");
    const kept = await turns.keep(workspace.id, before, "thread-1:turn-2");
    writeFileSync(join(path, "price.ts"), "export const total = 0;\n");
    expect((await turns.check(workspace.id, kept, ["price.ts"]))?.get("price.ts")).toBe("changed");
    expect(await turns.restore(workspace.id, kept, "price.ts")).toEqual({ status: "changed" });
    expect(readFileSync(join(path, "price.ts"), "utf8")).toBe("export const total = 0;\n");
    expect(await turns.restore(workspace.id, kept, "../outside.ts")).toMatchObject({ status: "unavailable" });
    await turns.drop(workspace.id, "thread-1:turn-2");
    expect(mainGit(repo, "for-each-ref", "refs/hattera/turns/").trim()).toBe("");
  });
});

describe("the terminal in a workspace (SV-05)", () => {
  it("keeps agents' finished commands per folder, once each, newest kept", () => {
    const history = createTerminalHistory({ perFolder: 2 });
    const command = (id: string, status: "running" | "done" | "failed", exitCode?: number) =>
      ({ type: "command", command: `pnpm test ${id}`, id, status, startedAt: 1, ...(exitCode !== undefined ? { exitCode } : {}), tail: "1 failed" }) as const;
    expect(history.record("/ws", "builder", "t1", command("a", "running"))).toBe(false);
    expect(history.record("/ws", "builder", "t1", command("a", "failed", 1))).toBe(true);
    expect(history.record("/ws", "builder", "t1", command("a", "failed", 1))).toBe(false);
    history.record("/ws", "builder", "t1", command("b", "done", 0));
    history.record("/ws", "builder", "t1", command("c", "done", 0));
    expect(history.list("/ws").map((entry) => entry.command)).toEqual(["pnpm test b", "pnpm test c"]);
    expect(history.list("/other")).toEqual([]);
  });

  it("the lease view: free and owner may type, a run's lease makes it read-only", () => {
    const of = (holder: string | null) => leaseView({ lease: () => (holder ? { holder } : null) as never }, "ws-1");
    expect(of(null)).toEqual({ workspaceId: "ws-1", holder: "free", writable: true });
    expect(of("owner")).toEqual({ workspaceId: "ws-1", holder: "owner", writable: true });
    expect(of("run:r1")).toEqual({ workspaceId: "ws-1", holder: "run", runId: "r1", writable: false });
    // Hattera's merge job (C8): read-only, and no run id to show.
    expect(of("merge:j1")).toEqual({ workspaceId: "ws-1", holder: "merge", writable: false });
  });
});
