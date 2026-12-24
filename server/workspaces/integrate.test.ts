// C8 acceptance tests: `integrate` merges a lead's finished slices into an
// integration workspace, Hattera's own job holding the merge lock. Fixture
// repositories in temporary folders (git in `.pgit`); the check commands are
// node one-liners; no engine and no server run. Nothing is pushed.
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Hdb } from "../hdb/open.ts";
import { createDelegateInternal, INTEGRATE_PATH } from "../routing/delegate-internal.ts";
import { createOutbox } from "../routing/outbox.ts";
import { createTimerService } from "../routing/timers.ts";
import { createRunQueue } from "../routing/queue.ts";
import { createReviewChains } from "../routing/review-chain.ts";
import type { BotRecord } from "../store.ts";
import type { Run } from "../routing/runs.ts";
import { fixtureRepo, mainGit, OWNER, setGates, temp, workspaceFixture, worktreeGit } from "../testing/workspace-fixture.ts";
import { createBlobStore } from "./blobs.ts";
import { CHECKS_TEXT_LIMIT, createChecks, directLaunch } from "./checks.ts";
import { integrate, integrateText, parseIntegrate, recoverMerges } from "./integrate.ts";
import { moveEntry, newAside, type GitKind, type GitKindDeps } from "./git-kind.ts";
import { outboxNotices } from "./notices.ts";
import { realPath } from "./real-path.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});
const settled = () => new Promise<void>((done) => setTimeout(done, 0));

/** Fails while the tree holds bad.txt. */
const CHECK = [process.execPath, "-e", "process.exit(require('fs').existsSync('bad.txt') ? 1 : 0)"];

async function setUp(options: { integrationBranch?: boolean; checks?: boolean; moveAside?: GitKindDeps["moveAside"] } = {}) {
  const fixture = await workspaceFixture(opened, { setup: null, ...(options.moveAside ? { moveAside: options.moveAside } : {}) });
  if (options.integrationBranch) {
    mainGit(fixture.repo, "branch", "integration");
    await fixture.projects.editComponent(fixture.projectId, "app", { integrationBranch: "integration" });
  }
  if (options.checks !== false) await setGates(fixture.projects, fixture.projectId, "app", [{ kind: "check", cmd: CHECK, cwdRel: "" }]);
  const blobs = createBlobStore(fixture.hdb, join(temp("omb-blobs-"), "blobs"));
  const checks = createChecks({ db: fixture.hdb.db, workspaces: fixture.workspaces, projects: fixture.projects, blobs, pathOf: (id) => fixture.gitKind.pathOf(id), gitKind: fixture.gitKind,
    env: () => ({ PATH: dirname(process.execPath), NO_COLOR: "1" }), launch: directLaunch });
  const deps = { db: fixture.hdb.db, blobs, runs: fixture.runs, workspaces: fixture.workspaces, leases: fixture.leases, gitKind: fixture.gitKind, projects: fixture.projects, checks };
  let threads = 0;
  /** A delegated run of the lead's that finished done in its own slice,
   * with `files` committed there (or left uncommitted). */
  async function slice(key: string, files: Record<string, string>, options: { commit?: boolean; lead?: string; risk?: Run["risk"]; prepare?: (path: string) => void } = {}) {
    const workspace = await fixture.gitKind.create({ projectId: fixture.projectId, componentId: "app", purpose: "slice", branch: `hattera/${key}`, sliceKey: key });
    const path = fixture.gitKind.pathOf(workspace.id);
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(path, name)), { recursive: true });
      writeFileSync(join(path, name), text);
    }
    if (options.commit !== false) {
      worktreeGit(path, "add", "-A");
      options.prepare?.(path);
      worktreeGit(path, "commit", "-q", "-m", key);
    }
    const run = fixture.runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", roleId: "builder",
      botId: "worker", threadId: `t-${++threads}`, sessionKey: `s-${threads}`, workspaceId: workspace.id, requester: { botId: options.lead ?? "lead", threadId: "lead-thread" },
      ...(options.risk ? { risk: options.risk } : {}) });
    fixture.runs.transition(run.id, "running");
    const headSha = await fixture.gitKind.head(workspace.id);
    fixture.runs.transition(run.id, "succeeded", { result: { status: "done", summary: key, artifacts: [], openQuestions: [], proposedSplit: [],
      workspace: { workspaceId: workspace.id, purpose: "slice", branch: workspace.branch, headSha, diff: { files: 1, added: 1, removed: 0 } } } });
    return { run: fixture.runs.get(run.id)!, workspace, path, headSha };
  }
  const mine = (lead = "lead") => fixture.runs.askedBy(lead, {});
  return { ...fixture, deps, checks, slice, mine };
}

describe("integrate (C8)", () => {
  it("two independent slices merge cleanly with --no-ff on a new hattera/integration branch, the checks run after each, and the default branch is untouched", async () => {
    const { deps, slice, mine, repo, gitKind, workspaces, hdb } = await setUp();
    const mainBefore = mainGit(repo, "rev-parse", "main").trim();
    const a = await slice("p-a", { "a.txt": "a\n" });
    const b = await slice("p-b", { "b.txt": "b\n" });
    const result = await integrate(deps, { runs: [a.run.id, b.run.id] }, mine());

    expect(result.branch).toBe(`hattera/integration/${a.run.rootRunId.toLowerCase()}`);
    expect(result.entries).toEqual([
      expect.objectContaining({ runId: a.run.id, outcome: "merged", checked: true, already: false }),
      expect.objectContaining({ runId: b.run.id, outcome: "merged", checked: true, already: false, head: result.head }),
    ]);
    const path = gitKind.pathOf(result.workspaceId);
    expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("a\n");
    expect(readFileSync(join(path, "b.txt"), "utf8")).toBe("b\n");
    // Two merge commits (--no-ff), each with the component's identity, the slices' exact heads as second parents.
    const merges = worktreeGit(path, "log", "--merges", "--format=%P|%an <%ae>", `${result.before}..HEAD`).trim().split("\n");
    expect(merges.map((line) => line.split("|")[1])).toEqual([`${OWNER.name} <${OWNER.email}>`, `${OWNER.name} <${OWNER.email}>`]);
    expect(merges.map((line) => line.split("|")[0]!.split(" ")[1]).sort()).toEqual([a.headSha, b.headSha].sort());
    expect(result.before).toBe(mainBefore);
    expect(mainGit(repo, "rev-parse", "main").trim()).toBe(mainBefore);
    expect(mainGit(repo, "status", "--porcelain")).toBe("");
    expect(workspaces.get(result.workspaceId)).toMatchObject({ purpose: "integration", headSha: result.head, branch: result.branch });
    expect(workspaces.get(a.workspace.id)).toMatchObject({ state: "merged" });
    expect(workspaces.get(b.workspace.id)).toMatchObject({ state: "merged" });
    expect(hdb.db.prepare("SELECT count(*) AS n FROM evidence WHERE workspace_id = ?").get(result.workspaceId)).toEqual({ n: 2 });
    // The merge lock was Hattera's job, taken and handed back; nobody holds it now.
    expect(workspaces.lease(result.workspaceId)).toBeNull();
    expect(workspaces.history(result.workspaceId).map((entry) => [entry.event, entry.holder])).toEqual([["granted", `merge:${result.jobId}`], ["released", `merge:${result.jobId}`]]);
    const text = integrateText(result);
    expect(text.length).toBeLessThan(CHECKS_TEXT_LIMIT);
    expect(text).toContain(`integrate into ${result.branch} [workspace ${result.workspaceId}]: 2 of 2 merged`);

    // Again for the same task: the same branch and workspace, nothing new.
    const again = await integrate(deps, { runs: [a.run.id, b.run.id] }, mine());
    expect(again).toMatchObject({ workspaceId: result.workspaceId, head: result.head });
    expect(again.entries.map((entry) => entry.outcome === "merged" && entry.already)).toEqual([true, true]);
  });

  it("a conflict is aborted and names the paths: the integration branch stays at its old head with no conflict marker, the rest are not tried", async () => {
    const { deps, slice, mine, gitKind, workspaces } = await setUp({ integrationBranch: true });
    const one = await slice("p-one", { "README.md": "one\n" });
    const two = await slice("p-two", { "README.md": "two\n" });
    const three = await slice("p-three", { "three.txt": "3\n" });
    const result = await integrate(deps, { runs: [one.run.id, two.run.id, three.run.id] }, mine());

    expect(result.branch).toBe("integration");
    expect(result.entries).toEqual([
      expect.objectContaining({ runId: one.run.id, outcome: "merged" }),
      { runId: two.run.id, outcome: "conflict", branch: "hattera/p-two", paths: ["README.md"] },
      { runId: three.run.id, outcome: "not-tried" },
    ]);
    const path = gitKind.pathOf(result.workspaceId);
    expect(worktreeGit(path, "rev-parse", "HEAD").trim()).toBe(result.head);
    expect(readFileSync(join(path, "README.md"), "utf8")).toBe("one\n");
    expect(worktreeGit(path, "show", "HEAD:README.md")).not.toMatch(/<<<<<<<|>>>>>>>|=======/);
    expect(await gitKind.status(result.workspaceId)).toEqual({ paths: [], merging: false });
    expect(existsSync(join(path, "three.txt"))).toBe(false);
    expect(workspaces.get(two.workspace.id)).toMatchObject({ state: "ready", stateReason: expect.stringMatching(/^conflict merging into integration: README.md/) });
    expect(workspaces.get(three.workspace.id)).toMatchObject({ state: "ready", stateReason: expect.stringMatching(/not merged: an earlier entry stopped/) });
    expect(integrateText(result)).toMatch(/2\. run \S+ \(hattera\/p-two\): conflict in README.md; aborted/);
  });

  it("a failing combined check takes the merge back: the integration head returns to before that merge, failed-integration with the check output", async () => {
    const { deps, slice, mine, gitKind, workspaces } = await setUp();
    const good = await slice("p-good", { "good.txt": "fine\n" });
    const bad = await slice("p-bad", { "bad.txt": "breaks the check\n" });
    const result = await integrate(deps, { runs: [good.run.id, bad.run.id] }, mine());

    const afterGood = result.entries[0]!.outcome === "merged" ? result.entries[0]!.head : "";
    expect(result.entries[1]).toMatchObject({ runId: bad.run.id, outcome: "failed-integration", output: expect.stringMatching(/^check: failed \(exit 1\)/) });
    expect(result.head).toBe(afterGood);
    const path = gitKind.pathOf(result.workspaceId);
    expect(worktreeGit(path, "rev-parse", "HEAD").trim()).toBe(afterGood);
    expect(existsSync(join(path, "bad.txt"))).toBe(false);
    expect(existsSync(join(path, "good.txt"))).toBe(true);
    expect(workspaces.get(result.workspaceId)?.headSha).toBe(afterGood);
    expect(workspaces.get(bad.workspace.id)).toMatchObject({ state: "ready", stateReason: expect.stringMatching(/^failed-integration/) });
    expect(integrateText(result)).toMatch(/failed-integration[\s\S]*checks:\ncheck: failed \(exit 1\)/);
  });

  it("a command that takes the changed files gets what each merge brought in, and a merge that left it none is unchecked without a notice", async () => {
    const { deps, slice, mine, projects, projectId, hdb } = await setUp();
    const outbox = createOutbox(hdb, createTimerService(hdb, { alarm: { set: () => null, clear: () => {} } }));
    await setGates(projects, projectId, "app", [{ kind: "check", cmd: [process.execPath, "-e", "process.exit(process.argv.length === 2 && process.argv[1] === './b.txt' ? 0 : 1)", "--", "{changed}"], cwdRel: "" }]);
    const a = await slice("p-only-b", { "b.txt": "b\n" });
    expect((await integrate(deps, { runs: [a.run.id] }, mine())).entries).toEqual([expect.objectContaining({ outcome: "merged", checked: true })]);
    // The next merge brings c.txt alone: b.txt is not handed over again.
    const c = await slice("p-only-c", { "c.txt": "c\n" });
    expect((await integrate(deps, { runs: [c.run.id] }, mine())).entries).toEqual([expect.objectContaining({ outcome: "failed-integration" })]);
    // One command has a file and passes, the other has none: the result says both.
    const d = await slice("p-only-d", { "d.txt": "d\n" });
    await setGates(projects, projectId, "app", [{ kind: "test", cmd: [process.execPath, "-e", "", "--", "{changed}"], cwdRel: "" }, { kind: "check", cmd: [process.execPath, "-e", "", "--", "{changed}"], cwdRel: "web" }]);
    const partly = await integrate(deps, { runs: [d.run.id] }, mine());
    expect(partly.entries).toEqual([expect.objectContaining({ outcome: "merged", checked: true, check: { full: expect.stringMatching(/check \(.*\) not run, it was given no changed file/), brief: "passed (1 of 2 commands not run)" } })]);
    expect(integrateText(partly)).toContain("; check state: passed (1 of 2 commands not run). Hattera's run on commit ");
    await setGates(projects, projectId, "app", [{ kind: "check", cmd: [process.execPath, "-e", "", "--", "{changed}"], cwdRel: "web" }]);
    const result = await integrate({ ...deps, notices: outboxNotices(outbox) }, { runs: [c.run.id] }, mine());
    expect(result.entries).toEqual([expect.objectContaining({ outcome: "merged", checked: false, check: expect.objectContaining({ brief: "unchecked: changes not covered" }) })]);
    expect(integrateText(result)).toContain("1 changed file was not covered: c.txt (outside the command's folder)");
    expect(hdb.db.prepare("SELECT count(*) AS n FROM outbox WHERE kind = 'notify_owner'").get()).toEqual({ n: 0 });
  });

  describe("checks that leave something, or move the head, prove nothing", () => {
    const write = (file: string) => `require('fs').writeFileSync('${file}', 'left');`;
    const git = (...args: string[]) => `require('child_process').execFileSync('git', ${JSON.stringify(args).replaceAll('"', "'")});`;
    const moves = git("-c", "user.name=F", "-c", "user.email=f@example.invalid", "commit", "-q", "--allow-empty", "-m", "by a check");
    const cases: [string, string, string][] = [["files and edits", write("README.md") + write("report.xml"), "README.md"], ["an edit under an index flag", `${git("update-index", "--skip-worktree", "README.md")}${write("README.md")}`, "README.md"], ["a moved head", moves, "moved from commit"]];
    it.each(cases)("%s: the merge is taken back, what they left is set aside, and nothing is merged on top", async (_name, script, named) => {
      const { deps, slice, mine, gitKind, projects, projectId } = await setUp({ checks: false });
      deps.checks = createChecks({ db: deps.db, workspaces: deps.workspaces, projects, blobs: deps.blobs, pathOf: (id) => gitKind.pathOf(id), gitKind,
        env: () => ({ PATH: [dirname(process.execPath), process.env.PATH].join(delimiter), NO_COLOR: "1" }), launch: directLaunch });
      await setGates(projects, projectId, "app", [{ kind: "check", cmd: [process.execPath, "-e", script], cwdRel: "" }]);
      const one = await slice("p-leaves", { "one.txt": "1\n" });
      const two = await slice("p-after", { "two.txt": "2\n" });
      const result = await integrate(deps, { runs: [one.run.id, two.run.id] }, mine());
      expect(result.entries).toEqual([expect.objectContaining({ outcome: "failed-integration", check: expect.objectContaining({ brief: expect.stringContaining(named) }) }), { runId: two.run.id, outcome: "not-tried" }]);
      expect(result.head).toBe(result.before);
      expect(integrateText(result)).toContain("then taken back; check state: no verdict on this commit: ");
      expect(await gitKind.uncommitted(result.workspaceId)).toEqual({ head: result.before, tracked: [], untracked: [], merging: false });
      expect(await gitKind.head(result.workspaceId)).toBe(result.before);
      // The next call is not stuck on what the checks left.
      await setGates(projects, projectId, "app", [{ kind: "check", cmd: CHECK, cwdRel: "" }]);
      expect((await integrate(deps, { runs: [one.run.id, two.run.id] }, mine())).entries.map((entry) => entry.outcome)).toEqual(["merged", "merged"]);
    });
  });

  it("a folder checks leave is named and set aside, with what a .gitignore of its own hides; ignored files that were there stay", async () => {
    const { deps, slice, mine, gitKind, projects, projectId } = await setUp({ checks: false });
    const first = await slice("p-first", { "first.txt": "1\n" });
    const { workspaceId } = await integrate(deps, { runs: [first.run.id] }, mine());
    const path = gitKind.pathOf(workspaceId);
    // Ignored by the fixture's .gitignore, and older than the checks.
    mkdirSync(join(path, "web"));
    writeFileSync(join(path, "web", ".env"), "kept\n");
    const script = "const fs = require('fs'); fs.mkdirSync('web/deep'); fs.writeFileSync('web/deep/x', '1'); fs.mkdirSync('sly'); fs.writeFileSync('sly/.gitignore', '*'); fs.writeFileSync('sly/y', '1')";
    await setGates(projects, projectId, "app", [{ kind: "check", cmd: [process.execPath, "-e", script], cwdRel: "" }]);
    const one = await slice("p-folder", { "one.txt": "1\n" });
    const result = await integrate(deps, { runs: [one.run.id], workspaceId }, mine());
    expect(result.entries).toEqual([expect.objectContaining({ outcome: "failed-integration", check: expect.objectContaining({ full: expect.stringMatching(/sly\/.*web\//) }) })]);
    expect(await gitKind.uncommitted(workspaceId)).toMatchObject({ head: result.before, tracked: [], untracked: [] });
    expect([existsSync(join(path, "sly")), existsSync(join(path, "web", "deep")), readFileSync(join(path, "web", ".env"), "utf8")]).toEqual([false, false, "kept\n"]);
  });

  describe("what checks leave is set aside, never deleted", () => {
    /** One merge whose check runs `script` and fails. */
    async function failing(script: string, files: Record<string, string>, prepare: (path: string) => void = () => {},
      more: { main?: Record<string, string>; first?: (path: string) => void; one?: (path: string) => void; exit?: number; wrap?: (gitKind: GitKind) => void; moveAside?: GitKindDeps["moveAside"] } = {}) {
      const all = await setUp({ checks: false, ...(more.moveAside ? { moveAside: more.moveAside } : {}) });
      const { deps, slice, mine, gitKind, projects, projectId, root } = all;
      deps.checks = createChecks({ db: deps.db, workspaces: deps.workspaces, projects, blobs: deps.blobs, pathOf: (id) => gitKind.pathOf(id), gitKind,
        env: () => ({ PATH: [dirname(process.execPath), process.env.PATH].join(delimiter), NO_COLOR: "1" }), launch: directLaunch });
      for (const [name, text] of Object.entries(more.main ?? {})) {
        mkdirSync(dirname(join(all.repo, name)), { recursive: true });
        writeFileSync(join(all.repo, name), text);
        mainGit(all.repo, "add", name);
        mainGit(all.repo, "commit", "-q", "-m", name);
      }
      const first = await slice("p-first", { "first.txt": "1\n" }, more.first ? { prepare: more.first } : {});
      const { workspaceId } = await integrate(deps, { runs: [first.run.id] }, mine());
      const path = gitKind.pathOf(workspaceId);
      prepare(path);
      await setGates(projects, projectId, "app", [{ kind: "check", cmd: [process.execPath, "-e", `const fs = require('fs'); ${script}; process.exit(${more.exit ?? 1})`], cwdRel: "" }]);
      const one = await slice("p-one", files, more.one ? { prepare: more.one } : {});
      const before = await gitKind.head(workspaceId);
      more.wrap?.(gitKind);
      const told: string[] = [];
      const result = await integrate({ ...deps, notices: (_key, notice) => { told.push(`${notice.topic}: ${notice.message}`); return "n"; } }, { runs: [one.run.id], workspaceId }, mine());
      return { ...all, told, before, one, workspaceId, path, result, text: integrateText(result), aside: join(realPath(root), "leftovers", workspaceId, result.jobId) };
    }
    const clean = { tracked: [], untracked: [], merging: false };

    it("a rewritten .gitignore costs no older ignored file: tracked files are restored first, their content kept", async () => {
      const { path, aside, text, workspaceId, gitKind, result, workspaces, one, told } = await failing(
        "fs.writeFileSync('.gitignore', 'nothing\\n'); fs.writeFileSync('report.xml', 'by the check')", { "one.txt": "1\n" }, (at) => writeFileSync(join(at, ".env"), "older\n"));
      expect(readFileSync(join(path, ".env"), "utf8")).toBe("older\n");
      expect(existsSync(join(aside, ".env"))).toBe(false);
      expect(readFileSync(join(path, ".gitignore"), "utf8")).toContain(".env");
      expect(readFileSync(join(aside, ".gitignore"), "utf8")).toBe("nothing\n");
      expect(readFileSync(join(aside, "report.xml"), "utf8")).toBe("by the check");
      expect(await gitKind.uncommitted(workspaceId)).toEqual({ ...clean, head: result.before });
      // The owner, the lead, the slice's state and the merge's history say where.
      expect(told).toEqual([`leftovers: fixture, ${result.branch}: 2 file(s) were set aside in ${aside}.`]);
      expect(text).toContain(`2 file(s) were set aside in ${aside}`);
      expect(workspaces.get(one.workspace.id)!.stateReason).toContain(aside);
      expect(workspaces.history(workspaceId).at(-1)!.reason).toContain(aside);
    });

    it("a link is moved as a link, and nothing beyond it is read, moved or changed", async () => {
      const outside = temp("omb-outside-");
      writeFileSync(join(outside, "theirs.txt"), "theirs\n");
      const { path, aside, workspaceId, gitKind, result } = await failing(
        `fs.symlinkSync(${JSON.stringify(outside).replaceAll('"', "'")}, 'out'); fs.rmSync('docs', { recursive: true }); fs.symlinkSync(${JSON.stringify(outside).replaceAll('"', "'")}, 'docs')`, { "one.txt": "1\n", "docs/theirs.txt": "ours\n" });
      expect([readlinkSync(join(aside, "out")), readlinkSync(join(aside, "docs"))]).toEqual([outside, outside]);
      expect(readFileSync(join(outside, "theirs.txt"), "utf8")).toBe("theirs\n");
      expect(existsSync(join(path, "docs"))).toBe(false);
      expect(await gitKind.uncommitted(workspaceId)).toEqual({ ...clean, head: result.before });
    });

    it("a folder only the merge's own .gitignore hides is set aside too, so the next merge is not refused", async () => {
      const { aside, workspaceId, gitKind, result, deps, one, mine, projects, projectId } = await failing(
        "fs.mkdirSync('coverage'); fs.writeFileSync('coverage/index.html', 'x')", { ".gitignore": ".env\n.cache/\nsetup-ran\ncoverage/\n" });
      expect(readFileSync(join(aside, "coverage", "index.html"), "utf8")).toBe("x");
      expect(await gitKind.uncommitted(workspaceId)).toEqual({ ...clean, head: result.before });
      await setGates(projects, projectId, "app", [{ kind: "check", cmd: CHECK, cwdRel: "" }]);
      expect((await integrate(deps, { runs: [one.run.id], workspaceId }, mine())).entries).toEqual([expect.objectContaining({ outcome: "merged" })]);
    });

    describe("git itself replaces ignored files, so they are copied first", () => {
      const read = (...parts: string[]) => readFileSync(join(...parts), "utf8");

      it("taking back a merge that stopped tracking a file, which the check then built", async () => {
        const { path, aside, result } = await failing("fs.mkdirSync('dist', { recursive: true }); fs.writeFileSync('dist/app.js', 'built')", { ".gitignore": ".env\n.cache/\nsetup-ran\ndist/\n" }, () => {},
          { main: { "dist/app.js": "committed" }, one: (at) => { worktreeGit(at, "rm", "-q", "--cached", "dist/app.js"); } });
        expect(result.entries).toEqual([expect.objectContaining({ outcome: "failed-integration" })]);
        expect([read(path, "dist", "app.js"), read(aside, "dist", "app.js")]).toEqual(["committed", "built"]);
      });

      it.each([["stands", 0], ["is taken back", 1]])("a merge that begins to track an older ignored file, when it %s", async (_name, exit) => {
        const { path, aside, text, told, result } = await failing("", {}, (at) => writeFileSync(join(at, ".env"), "older"),
          { exit, one: (at) => { writeFileSync(join(at, ".env"), "from the slice"); worktreeGit(at, "add", "-f", ".env"); } });
        expect(result.entries).toEqual([expect.objectContaining({ outcome: exit ? "failed-integration" : "merged" })]);
        expect(read(aside, ".env")).toBe("older");
        expect(existsSync(join(path, ".env")) ? read(path, ".env") : null).toBe(exit ? null : "from the slice");
        expect(text).toContain(`Set aside: 1 file(s) were set aside in ${aside}`);
        expect(told).toEqual([expect.stringContaining(aside)]);
      });

      it("a file in the way of a folder, and an ignored folder in the way of a file", async () => {
        const { aside } = await failing("", { "x/.env/deep.txt": "1\n" }, (at) => {
          mkdirSync(join(at, "x"));
          writeFileSync(join(at, "x", ".env"), "a file");
          mkdirSync(join(at, ".cache"));
          writeFileSync(join(at, ".cache", "big"), "in a folder");
        }, { one: (at) => {
          worktreeGit(at, "add", "-f", "x/.env/deep.txt");
          writeFileSync(join(at, ".cache"), "now a file");
          worktreeGit(at, "add", "-f", ".cache");
        } });
        expect([read(aside, "x", ".env"), read(aside, ".cache", "big")]).toEqual(["a file", "in a folder"]);
      });

      it("a check that commits its own .gitignore: the older ignored file stays where it is", async () => {
        const commit = "require('child_process').execFileSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-q', '-am', 'by a check'])";
        const { path, aside, result, workspaceId, gitKind } = await failing(`fs.writeFileSync('.gitignore', 'nothing'); ${commit}; fs.writeFileSync('left.txt', 'x')`, { "one.txt": "1\n" }, (at) => writeFileSync(join(at, ".env"), "older"));
        expect(read(path, ".env")).toBe("older");
        expect([existsSync(join(aside, ".env")), read(aside, "left.txt")]).toEqual([false, "x"]);
        expect(await gitKind.uncommitted(workspaceId)).toEqual({ ...clean, head: result.before });
      });

      it("a check that commits the older ignored file itself: its content is kept", async () => {
        const git = (...args: string[]) => `require('child_process').execFileSync('git', ${JSON.stringify(["-c", "user.name=F", "-c", "user.email=f@example.invalid", ...args]).replaceAll('"', "'")});`;
        const { aside } = await failing(git("add", "-f", ".env") + git("commit", "-q", "-m", "by a check"), { "one.txt": "1\n" }, (at) => writeFileSync(join(at, ".env"), "older"));
        expect(read(aside, ".env")).toBe("older");
      });

      it("a file a check put in the place of a submodule", async () => {
        const library = join(fixtureRepo({ setup: null }), ".pgit");
        const { path, aside, workspaceId, gitKind, result } = await failing("fs.rmSync('lib', { recursive: true }); fs.writeFileSync('lib', 'a file')", { "one.txt": "1\n" }, () => {},
          { first: (at) => { worktreeGit(at, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "lib"); } });
        expect(read(aside, "lib")).toBe("a file");
        expect(readdirSync(join(path, "lib"))).toEqual([]);
        expect(await gitKind.uncommitted(workspaceId)).toEqual({ ...clean, head: result.before });
      });
    });

    it.each(["a link", "a file"])("%s set aside earlier is never written through: what a check leaves under the same name goes beside it", async (what) => {
      const outside = temp("omb-beyond-");
      writeFileSync(join(outside, "deep.txt"), "theirs");
      const { aside, result, told, workspaceId, gitKind } = await failing("fs.writeFileSync('x/.env/deep.txt', 'by the check')", {}, (at) => {
        mkdirSync(join(at, "x"));
        if (what === "a link") symlinkSync(outside, join(at, "x", ".env"));
        else writeFileSync(join(at, "x", ".env"), "older");
      }, { one: (at) => {
        mkdirSync(join(at, "x", ".env"), { recursive: true });
        writeFileSync(join(at, "x", ".env", "deep.txt"), "from the slice");
        worktreeGit(at, "add", "-f", "x/.env/deep.txt");
      } });
      expect(result.entries).toEqual([expect.not.objectContaining({ stuck: expect.anything() })]);
      expect(readdirSync(outside)).toEqual(["deep.txt"]);
      expect(readFileSync(join(outside, "deep.txt"), "utf8")).toBe("theirs");
      expect(what === "a link" ? readlinkSync(join(aside, "x", ".env")) : readFileSync(join(aside, "x", ".env"), "utf8")).toBe(what === "a link" ? outside : "older");
      expect(readFileSync(join(aside, "2", "x", ".env", "deep.txt"), "utf8")).toBe("by the check");
      expect(told).toEqual([expect.stringContaining(`2 file(s) were set aside in ${aside}.`)]);
      expect(await gitKind.uncommitted(workspaceId)).toEqual({ ...clean, head: result.before });
    });

    it("a first pass that failed is not told once a second one cleared the rest", async () => {
      const { text, told, aside } = await failing("fs.writeFileSync('a.txt', 'a')", { "one.txt": "1\n" }, () => {}, { wrap: (gitKind) => {
        const { setLeftAside } = gitKind;
        let passes = 0;
        gitKind.setLeftAside = async (...args) => { if ((passes += 1) === 1) throw new Error("busy"); return setLeftAside(...args); };
      } });
      expect(readFileSync(join(aside, "a.txt"), "utf8")).toBe("a");
      for (const said of [text, told.join()]) {
        expect(said).toContain("1 file(s) were set aside in");
        expect(said).not.toContain("not everything");
      }
    });

    it("when setting aside fails halfway, what was moved, where, and what failed are all said", async () => {
      const { path, aside, text, told, result } = await failing("fs.writeFileSync('a.txt', 'a'); fs.mkdirSync('z'); fs.writeFileSync('z/x', 'x')", { "one.txt": "1\n" }, () => {}, {
        moveAside: async (from, to) => { if (basename(from) === "x") throw new Error("EACCES: permission denied"); await moveEntry(from, to); } });
      expect(readFileSync(join(aside, "a.txt"), "utf8")).toBe("a");
      expect(readFileSync(join(path, "z", "x"), "utf8")).toBe("x");
      expect(result.head).toBe(result.before);
      for (const said of [text, told.join("\n")]) {
        expect(said).toContain(`1 file(s) were set aside in ${aside}`);
        expect(said).toMatch(/not everything could be set aside: EACCES/);
      }
    });

    it("an unreadable worktree after the checks that cannot be taken back is told as that, never as not merged", async () => {
      const { text, told, result, workspaces, workspaceId, one, repo } = await failing("", { "one.txt": "1\n" }, () => {}, { exit: 0, wrap: (gitKind) => {
        const { uncommitted } = gitKind;
        const integration = gitKind.offBranch;
        let asked = 0;
        // Asked at the start, before the checks, then after them.
        gitKind.offBranch = async (id) => { asked += 1; return integration(id); };
        gitKind.uncommitted = async (id) => { if (asked >= 2) throw new Error("disk gone"); return uncommitted(id); };
        gitKind.moveBack = async () => { throw new Error("still gone"); };
      } });
      expect(result.entries).toEqual([expect.objectContaining({ outcome: "failed-integration", stuck: "still gone" })]);
      expect(text).toContain("the integration worktree could not be read: disk gone");
      expect(result.head).toBe(mainGit(repo, "rev-parse", result.branch).trim());
      expect(workspaces.get(workspaceId)!.state).toBe("failed");
      expect(workspaces.get(one.workspace.id)!.stateReason).not.toContain("not merged");
      expect(told[0]).toMatch(/^merge_stuck: /);
    });

    it("a commit the checks made is kept on a ref", async () => {
      const { repo, result, text, workspaceId, gitKind } = await failing(
        "require('child_process').execFileSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'by a check'])", { "one.txt": "1\n" });
      const ref = `refs/hattera/leftovers/${result.jobId}`;
      expect(mainGit(repo, "log", "-1", "--format=%s", ref).trim()).toBe("by a check");
      expect(text).toContain(ref);
      expect(await gitKind.head(workspaceId)).toBe(result.before);
    });

    it("checks that switch the branch: the merge is not called taken back, the workspace is marked failed, and nothing is moved", async () => {
      const { repo, result, text, workspaceId, workspaces, path, deps, one, mine, told } = await failing(
        "require('child_process').execFileSync('git', ['checkout', '-q', '-b', 'tmp']); fs.writeFileSync('left.txt', 'x')", { "one.txt": "1\n" });
      const branch = mainGit(repo, "rev-parse", result.branch).trim();
      expect(branch).not.toBe(result.before);
      expect(mainGit(repo, "rev-parse", "tmp").trim()).toBe(branch);
      expect(result.head).toBe(branch);
      expect(result.entries).toEqual([expect.objectContaining({ outcome: "failed-integration", stuck: expect.stringContaining(`is on tmp at ${branch.slice(0, 12)}, not on its branch ${result.branch}`) })]);
      expect(told[0]).toMatch(/^merge_stuck: fixture: a merge into .* could not be taken back: the worktree is on tmp/);
      expect(text).toContain("could NOT be taken back");
      expect(text).toContain("Next: tell the owner.");
      expect(workspaces.get(workspaceId)).toMatchObject({ state: "failed", stateReason: expect.stringContaining("could not be taken back") });
      expect(readFileSync(join(path, "left.txt"), "utf8")).toBe("x");
      await expect(integrate(deps, { runs: [one.run.id], workspaceId }, mine())).rejects.toThrow(/is failed/);
    });
  });

  it("a merge step that fails and cannot be undone says both, marks the workspace and tells the owner", async () => {
    const { deps, slice, mine, workspaces } = await setUp();
    const one = await slice("p-one", { "one.txt": "1\n" });
    const told: string[] = [];
    const gitKind = { ...deps.gitKind, merge: async () => { throw new Error("disk full"); }, moveBack: async () => { throw new Error("disk still full"); } };
    await expect(integrate({ ...deps, gitKind, notices: (_key, notice) => { told.push(notice.topic); return "n"; } }, { runs: [one.run.id] }, mine()))
      .rejects.toThrow(/^disk full\. It could not be undone either: disk still full\. .* may hold it/);
    expect(told).toEqual(["merge_stuck"]);
    expect(workspaces.get(one.workspace.id)!.stateReason).not.toContain("not merged");
    expect(workspaces.list().find((found) => found.purpose === "integration")).toMatchObject({ state: "failed" });
  });

  it("a notice that cannot be written is logged, and the merge lock is still handed back", async () => {
    const { deps, slice, mine, workspaces } = await setUp();
    const one = await slice("p-one", { "bad.txt": "1\n" });
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const gitKind = { ...deps.gitKind, moveBack: async () => { throw new Error("disk full"); } };
    const result = await integrate({ ...deps, gitKind, notices: () => { throw new Error("no outbox"); } }, { runs: [one.run.id] }, mine());
    expect(result.entries).toEqual([expect.objectContaining({ stuck: "disk full" })]);
    expect(workspaces.lease(result.workspaceId)).toBeNull();
    expect(said).toHaveBeenCalledWith(expect.stringMatching(/the owner could not be told \(merge_stuck.*no outbox/));
    said.mockRestore();
  });

  it("a merge only a lint checked says that no test ran", async () => {
    const { deps, slice, mine, projects, projectId } = await setUp({ checks: false });
    await setGates(projects, projectId, "app", [{ kind: "lint", cmd: CHECK, cwdRel: "" }]);
    const one = await slice("p-lint", { "one.txt": "1\n" });
    expect((await integrate(deps, { runs: [one.run.id] }, mine())).entries).toEqual([expect.objectContaining({ outcome: "merged", check: expect.objectContaining({ brief: "passed (no test command ran)" }) })]);
  });

  it("boot: a half merge on another branch is not touched; the workspace is marked failed and the owner told", async () => {
    const { deps, slice, mine, gitKind, workspaces, leases } = await setUp();
    const first = await slice("p-first", { "first.txt": "1\n" });
    const { workspaceId } = await integrate(deps, { runs: [first.run.id] }, mine());
    const path = gitKind.pathOf(workspaceId);
    const one = await slice("p-half", { "one.txt": "1\n" });
    leases.mergeTake(workspaceId, "job-cut");
    worktreeGit(path, "merge", "-q", "--no-ff", "--no-commit", one.headSha);
    worktreeGit(path, "branch", "tmp");
    worktreeGit(path, "symbolic-ref", "HEAD", "refs/heads/tmp");
    const told: string[] = [];
    const [report] = await recoverMerges({ ...deps, notices: (_key, notice) => { told.push(`${notice.topic}: ${notice.message}`); return "n"; } });
    expect(report).toMatchObject({ workspaceId, aborted: false, failed: expect.stringContaining("is on tmp") });
    expect(existsSync(join(path, "one.txt"))).toBe(true);
    expect(await gitKind.uncommitted(workspaceId)).toMatchObject({ merging: true });
    expect(workspaces.get(workspaceId)).toMatchObject({ state: "failed" });
    expect(told).toEqual([expect.stringMatching(/^merge_stuck: fixture: .*is on tmp/)]);
  });

  it("a worktree on another branch takes no merge, also when it is at the same commit", async () => {
    const { deps, slice, mine, gitKind } = await setUp();
    const first = await slice("p-first", { "first.txt": "1\n" });
    const { workspaceId } = await integrate(deps, { runs: [first.run.id] }, mine());
    worktreeGit(gitKind.pathOf(workspaceId), "checkout", "-q", "--detach");
    const one = await slice("p-one", { "one.txt": "1\n" });
    await expect(integrate(deps, { runs: [one.run.id], workspaceId }, mine())).rejects.toThrow(/is on no branch at .*; nothing was merged/);
    await expect(gitKind.moveBack(workspaceId, await gitKind.head(workspaceId), newAside())).rejects.toThrow(/not on its branch/);
  });

  it("a check that could not run is not told as failed", async () => {
    const { deps, slice, mine, projects, projectId } = await setUp({ checks: false });
    await setGates(projects, projectId, "app", [{ kind: "check", cmd: ["no-such-program"], cwdRel: "" }]);
    const one = await slice("p-missing", { "one.txt": "1\n" });
    const result = await integrate(deps, { runs: [one.run.id] }, mine());
    expect(result.entries).toEqual([expect.objectContaining({ outcome: "failed-integration" })]);
    const text = integrateText(result);
    expect(text).toContain("check state: not run: could not run (no-such-program did not start");
    expect(text).not.toMatch(/checks failed|check state: failed|check: failed/);
  });

  it("sets nothing aside outside a merge", async () => {
    const { slice, gitKind } = await setUp();
    const one = await slice("p-kept", { "loose.txt": "x\n" }, { commit: false });
    await expect(gitKind.setLeftAside(one.workspace.id, one.headSha, newAside())).rejects.toThrow(/not an integration workspace in a merge/);
    expect(existsSync(join(one.path, "loose.txt"))).toBe(true);
  });

  it("commands that never passed on the default branch do not check a merge, and the owner is told to try them", async () => {
    const { deps, slice, mine, projects, projectId, hdb } = await setUp({ checks: false });
    const outbox = createOutbox(hdb, createTimerService(hdb, { alarm: { set: () => null, clear: () => {} } }));
    await projects.editComponent(projectId, "app", { commands: [{ kind: "check", cmd: ["false"], cwdRel: "" }] });
    const one = await slice("p-untried", { "u.txt": "u\n" });
    const result = await integrate({ ...deps, notices: outboxNotices(outbox) }, { runs: [one.run.id] }, mine());
    expect(result.entries).toEqual([expect.objectContaining({ outcome: "merged", checked: false, check: expect.objectContaining({ brief: "unchecked: no check command in use: the project's are not tried yet on the default branch" }) })]);
    const { payload_json: payload } = hdb.db.prepare("SELECT payload_json FROM outbox WHERE kind = 'notify_owner'").get() as { payload_json: string };
    expect(JSON.parse(payload).message).toBe("fixture has no check command in use: the project's are not tried yet on the default branch, so Hattera merged without checking. Try them in Settings, Projects.");
  });

  it("with no check commands the merge stands, and the result says it is unchecked", async () => {
    const { deps, slice, mine } = await setUp({ checks: false });
    const one = await slice("p-unchecked", { "u.txt": "u\n" });
    const result = await integrate(deps, { runs: [one.run.id] }, mine());
    expect(result.entries).toEqual([expect.objectContaining({ outcome: "merged", checked: false })]);
    expect(integrateText(result)).toContain("; check state: unchecked: no check command");
  });

  it("tells the owner once per component that it merged without checks, and nothing once the component has checks", async () => {
    const unchecked = await setUp({ checks: false });
    const outbox = createOutbox(unchecked.hdb, createTimerService(unchecked.hdb, { alarm: { set: () => null, clear: () => {} } }));
    const notices = () => (unchecked.hdb.db.prepare("SELECT key, payload_json FROM outbox WHERE kind = 'notify_owner'").all() as { key: string; payload_json: string }[])
      .map((row) => ({ key: row.key, ...JSON.parse(row.payload_json) }));
    const deps = { ...unchecked.deps, notices: outboxNotices(outbox) };
    for (const key of ["p-first", "p-second"]) {
      const one = await unchecked.slice(key, { [`${key}.txt`]: "x\n" });
      await integrate(deps, { runs: [one.run.id] }, unchecked.mine());
    }
    // Two unchecked merges, and the same slice again (already merged): one notice.
    await integrate(deps, { runs: [unchecked.mine()[0]!.id] }, unchecked.mine());
    expect(notices()).toEqual([{
      key: `workspaces:no_checks:${unchecked.projectId}:app`, source: "workspaces", topic: "no_checks", workspaceId: null,
      message: "fixture has no check command, so Hattera merged without checking. Add one in Settings, Projects.",
    }]);

    const checked = await setUp();
    const checkedOutbox = createOutbox(checked.hdb, createTimerService(checked.hdb, { alarm: { set: () => null, clear: () => {} } }));
    const one = await checked.slice("p-checked", { "c.txt": "c\n" });
    await integrate({ ...checked.deps, notices: outboxNotices(checkedOutbox) }, { runs: [one.run.id] }, checked.mine());
    expect(checked.hdb.db.prepare("SELECT count(*) AS n FROM outbox WHERE kind = 'notify_owner'").get()).toEqual({ n: 0 });
  });

  it("a slice whose git files are not as Hattera made them is refused alone; those after it are merged", async () => {
    const { deps, slice, mine, workspaces } = await setUp();
    const [good, bad, last] = [await slice("good", { "good.txt": "x\n" }), await slice("bad", { "bad.txt": "x\n" }), await slice("last", { "last.txt": "x\n" })];
    writeFileSync(join(bad.path, ".git"), "gitdir: /nowhere\n");
    const result = await integrate(deps, { runs: [good.run.id, bad.run.id, last.run.id] }, mine());
    expect(result.entries).toMatchObject([{ outcome: "merged" }, { runId: bad.run.id, outcome: "refused", reason: expect.stringMatching(/could not be read: the work copy .* is not as Hattera made it: its \.git file names/) }, { outcome: "merged" }]);
    expect(workspaces.get(bad.workspace.id)).toMatchObject({ state: "ready", stateReason: expect.stringContaining("not as Hattera made it") });
  });

  it("an uncommitted slice, and one that moved after its result, are refused with why; nothing after them is tried", async () => {
    const { deps, slice, mine, workspaces } = await setUp();
    const loose = await slice("p-loose", { "loose.txt": "not committed\n" }, { commit: false });
    const after = await slice("p-after", { "after.txt": "x\n" });
    const first = await integrate(deps, { runs: [loose.run.id, after.run.id] }, mine());
    expect(first.entries).toEqual([
      { runId: loose.run.id, outcome: "refused", reason: expect.stringMatching(/uncommitted changes \(loose.txt\): the slice must commit its work/) },
      { runId: after.run.id, outcome: "not-tried" },
    ]);
    expect(first.head).toBe(first.before);
    expect(workspaces.get(loose.workspace.id)?.state).toBe("ready");

    const moved = await slice("p-moved", { "moved.txt": "1\n" });
    writeFileSync(join(moved.path, "moved.txt"), "2\n");
    worktreeGit(moved.path, "commit", "-q", "-am", "after the result");
    const second = await integrate(deps, { runs: [moved.run.id] }, mine());
    expect(second.entries).toEqual([{ runId: moved.run.id, outcome: "refused", reason: expect.stringMatching(/moved after its result: it is at \w+, its result was stamped at \w+/) }]);
  });

  it("a run the caller did not ask for is refused as missing; only another lead's runs refuse the whole call", async () => {
    const { deps, slice, mine } = await setUp();
    const own = await slice("p-own", { "own.txt": "o\n" });
    const theirs = await slice("p-theirs", { "theirs.txt": "t\n" }, { lead: "other-lead" });
    const result = await integrate(deps, { runs: [own.run.id, theirs.run.id] }, mine());
    expect(result.entries).toEqual([
      expect.objectContaining({ runId: own.run.id, outcome: "merged" }),
      { runId: theirs.run.id, outcome: "refused", reason: `there is no run ${theirs.run.id} among the runs you asked for` },
    ]);
    await expect(integrate(deps, { runs: [theirs.run.id] }, mine())).rejects.toThrow(/none of these runs is one of yours/);
    // Nor may a lead merge into another task's integration workspace.
    const other = await integrate(deps, { runs: [theirs.run.id] }, mine("other-lead"));
    await expect(integrate(deps, { runs: [own.run.id], workspaceId: other.workspaceId }, mine())).rejects.toThrow(/no integration workspace .* among your tasks'/);
  });

  it("the endpoint: a lead's call returns the compact text; a delegated run's worker cannot integrate", async () => {
    const fixture = await setUp();
    const one = await fixture.slice("p-endpoint", { "e.txt": "e\n" });
    const spine = { runs: fixture.runs, workspaces: fixture.workspaces, leases: fixture.leases, gitKind: fixture.gitKind, projects: fixture.projects, checks: fixture.checks,
      chains: createReviewChains({ db: fixture.hdb.db, runs: fixture.runs, outbox: createOutbox(fixture.hdb, createTimerService(fixture.hdb)), timers: createTimerService(fixture.hdb), queue: createRunQueue(fixture.hdb) }) };
    const handle = createDelegateInternal({ spine: () => spine } as never);
    const call = (body: unknown, delegatedRunId?: string) => handle("POST", INTEGRATE_PATH, async () => body,
      { threadId: "lead-thread", depth: 0, openedThreads: 0, ...(delegatedRunId ? { delegatedRunId } : {}) }, { id: "lead" } as BotRecord);
    const reply = await call({ runs: [one.run.id] });
    expect(reply).toMatchObject({ status: 200, body: { merged: 1, entries: 1, text: expect.stringMatching(/1 of 1 merged/) } });
    expect(await call({ runs: [one.run.id] }, one.run.id)).toMatchObject({ status: 403 });
    expect(await call({ runs: [] })).toMatchObject({ status: 400 });
    expect(await call({ runs: [one.run.id], command: "git merge" })).toMatchObject({ status: 400 });
    expect(parseIntegrate({ runs: ["a", "a"] })).toMatchObject({ ok: false, error: "runs names each run once" });
  });

  it("at high risk refuses the lead's accept_review and says the owner can accept it in Needs you; once the owner accepts it, integrate merges it (D5)", async () => {
    const fixture = await setUp();
    const one = await fixture.slice("p-high", { "h.txt": "h\n" }, { risk: { level: "high", source: "lead", reason: "moves money", raisedAt: null, area: null } });
    const outbox = createOutbox(fixture.hdb, createTimerService(fixture.hdb));
    const chains = createReviewChains({ db: fixture.hdb.db, runs: fixture.runs, outbox, timers: createTimerService(fixture.hdb), queue: createRunQueue(fixture.hdb) });
    expect(chains.startFor(one.run)).not.toBeNull();
    const spine = { runs: fixture.runs, workspaces: fixture.workspaces, leases: fixture.leases, gitKind: fixture.gitKind, projects: fixture.projects, checks: fixture.checks, chains };
    const handle = createDelegateInternal({ spine: () => spine } as never);
    const call = (body: unknown) => handle("POST", INTEGRATE_PATH, async () => body, { threadId: "lead-thread", depth: 0, openedThreads: 0 }, { id: "lead" } as BotRecord);
    expect(await call({ runs: [one.run.id] })).toMatchObject({ status: 200, body: { merged: 0, text: expect.stringContaining("at high risk only the owner can accept it, in Needs you") } });
    expect(await call({ runs: [one.run.id], acceptReview: { runId: one.run.id, reason: "ship it" } }))
      .toMatchObject({ status: 409, body: { error: expect.stringContaining("the owner can accept it in Needs you") } });
    expect(chains.ownerAccept(one.run.id, "checked the ledger by hand")).toEqual({ ok: true, chainId: one.run.id });
    expect(await call({ runs: [one.run.id] })).toMatchObject({ status: 200, body: { merged: 1 } });
    expect(chains.get(one.run.id)!.accepted).toMatchObject({ reason: "checked the ledger by hand", by: "owner" });
  });

  it("refuses a slice whose required review is pending, naming it; the lead's accept_review at normal risk lets it merge and is recorded (C13, D5)", async () => {
    const fixture = await setUp();
    const one = await fixture.slice("p-review", { "r.txt": "r\n" });
    const outbox = createOutbox(fixture.hdb, createTimerService(fixture.hdb));
    const chains = createReviewChains({ db: fixture.hdb.db, runs: fixture.runs, outbox, timers: createTimerService(fixture.hdb), queue: createRunQueue(fixture.hdb) });
    // A builder's done in a slice with a change, at normal risk: reviewed (lasting).
    expect(chains.startFor(one.run)).not.toBeNull();
    const spine = { runs: fixture.runs, workspaces: fixture.workspaces, leases: fixture.leases, gitKind: fixture.gitKind, projects: fixture.projects, checks: fixture.checks, chains };
    const handle = createDelegateInternal({ spine: () => spine } as never);
    const call = (body: unknown) => handle("POST", INTEGRATE_PATH, async () => body, { threadId: "lead-thread", depth: 0, openedThreads: 0 }, { id: "lead" } as BotRecord);
    const refused = await call({ runs: [one.run.id] });
    expect(refused).toMatchObject({ status: 200, body: { merged: 0, text: expect.stringContaining(`run ${one.run.id}'s required review is pending (round 1, no review run yet)`) } });
    expect(fixture.workspaces.get(one.workspace.id)?.state).toBe("ready");
    expect(await call({ runs: [one.run.id], acceptReview: { runId: one.run.id, reason: "" } })).toMatchObject({ status: 400 });
    expect(await call({ runs: [one.run.id], acceptReview: { runId: "other-run", reason: "r" } })).toMatchObject({ status: 400 });
    const accepted = await call({ runs: [one.run.id], acceptReview: { runId: one.run.id, reason: "the owner reviewed it by hand" } });
    expect(accepted).toMatchObject({ status: 200, body: { merged: 1 } });
    expect(chains.get(one.run.id)!.accepted).toMatchObject({ reason: "the owner reviewed it by hand", by: "lead lead" });
  });

  it("refuses the lead's override at high risk: only the owner may accept it", async () => {
    const fixture = await setUp();
    const one = await fixture.slice("p-high", { "h.txt": "h\n" });
    fixture.hdb.db.prepare("UPDATE runs SET risk = 'high', risk_source = 'lead', risk_reason = 'auth' WHERE id = ?").run(one.run.id);
    const chains = createReviewChains({ db: fixture.hdb.db, runs: fixture.runs, outbox: createOutbox(fixture.hdb, createTimerService(fixture.hdb)), timers: createTimerService(fixture.hdb), queue: createRunQueue(fixture.hdb) });
    expect(chains.startFor(fixture.runs.get(one.run.id)!)).not.toBeNull();
    const spine = { runs: fixture.runs, workspaces: fixture.workspaces, leases: fixture.leases, gitKind: fixture.gitKind, projects: fixture.projects, checks: fixture.checks, chains };
    const reply = await createDelegateInternal({ spine: () => spine } as never)("POST", INTEGRATE_PATH, async () => ({ runs: [one.run.id], acceptReview: { runId: one.run.id, reason: "ship it" } }),
      { threadId: "lead-thread", depth: 0, openedThreads: 0 }, { id: "lead" } as BotRecord);
    expect(reply).toMatchObject({ status: 409, body: { error: expect.stringContaining("only the owner can accept its review") } });
  });
});

describe("the merge lock (C8, P2-20, 0079)", () => {
  it("a run holding the integration workspace's lease blocks a merge, which says who holds it and merges nothing", async () => {
    const { deps, slice, mine, gitKind, runs, leases, projectId, workspaces } = await setUp({ integrationBranch: true });
    const one = await slice("p-blocked", { "blocked.txt": "b\n" });
    const target = await gitKind.integration(projectId, "app");
    const fixer = runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", roleId: "builder", workspaceId: target.id });
    expect(leases.begin(fixer.id)).toEqual({ granted: true });
    await expect(integrate(deps, { runs: [one.run.id] }, mine())).rejects.toThrow(new RegExp(`held by run ${fixer.id}; nothing was merged`));
    expect(workspaces.get(one.workspace.id)?.state).toBe("ready");
    expect(workspaces.lease(target.id)?.holder).toBe(`run:${fixer.id}`);
    await settled();
  });

  it("a run that asks while a merge holds the lease waits in line, gets it when the merge ends, and the owner cannot take it mid-merge", async () => {
    const { gitKind, runs, leases, projectId, workspaces, hdb } = await setUp({ integrationBranch: true });
    const target = await gitKind.integration(projectId, "app");
    expect(leases.mergeTake(target.id, "job-1")).toMatchObject({ granted: true, lease: { holder: "merge:job-1", expiresAt: null } });
    const run = runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", roleId: "builder", workspaceId: target.id });
    expect(leases.begin(run.id)).toEqual({ granted: false, heldBy: "merge:job-1", position: 1 });
    expect(runs.get(run.id)).toMatchObject({ status: "waiting", waitKind: "lease" });
    expect(() => leases.ownerTake(target.id)).toThrow(/Hattera is merging into workspace .* \(merge job-1\)/);
    // A second merge does not wait: it is refused, naming the holder.
    expect(leases.mergeTake(target.id, "job-2")).toMatchObject({ granted: false, heldBy: "merge:job-1", waiting: 1 });
    expect(leases.mergeRelease(target.id, "job-1", "done")).toEqual({ handedTo: run.id });
    expect(workspaces.lease(target.id)?.holder).toBe(`run:${run.id}`);
    // A merge never jumps the line: with the run holding it, refused again.
    expect(leases.mergeTake(target.id, "job-3")).toMatchObject({ granted: false, heldBy: `run:${run.id}` });
    expect(workspaces.history(target.id).map((entry) => [entry.event, entry.holder])).toEqual([
      ["granted", "merge:job-1"], ["queued", `run:${run.id}`], ["released", "merge:job-1"], ["granted", `run:${run.id}`],
    ]);
    // Only the merge kind carries a job, and the schema says so.
    expect(() => hdb.db.prepare("INSERT INTO workspace_lease_holders (workspace_id, holder_kind, since) VALUES (?, 'merge', 1)").run(target.id)).toThrow(/CHECK|UNIQUE|PRIMARY/);
    await settled();
  });

  it("boot: a merge holder an earlier process left stays through the lease reconcile, then the recovery aborts the half merge, takes back an unchecked merge commit, and releases it", async () => {
    const { deps, slice, gitKind, projectId, workspaces, leases } = await setUp({ integrationBranch: true });
    const one = await slice("p-crash-a", { "README.md": "a\n" });
    const two = await slice("p-crash-b", { "README.md": "b\n" });
    const target = await gitKind.integration(projectId, "app");
    const path = gitKind.pathOf(target.id);
    const checkedHead = await gitKind.head(target.id);
    workspaces.setHead(target.id, checkedHead);
    // The crashed job: lock taken, slices queued, one merge committed before
    // its checks ended, the next stopped half way on a conflict.
    expect(leases.mergeTake(target.id, "job-crashed").granted).toBe(true);
    workspaces.setState(one.workspace.id, "merging");
    workspaces.setState(two.workspace.id, "queued-for-merge");
    worktreeGit(path, "merge", "--no-ff", "-q", "-m", "merged before the crash", one.headSha);
    expect(() => worktreeGit(path, "merge", "--no-ff", "-q", "-m", "half", two.headSha)).toThrow();
    expect(existsSync(worktreeGit(path, "rev-parse", "--git-path", "MERGE_HEAD").trim())).toBe(true);

    // The lease reconcile at boot leaves it to the recovery.
    expect(workspaces.reconcile()).toEqual([]);
    expect(workspaces.lease(target.id)?.holder).toBe("merge:job-crashed");
    expect(await recoverMerges(deps)).toEqual([{ workspaceId: target.id, jobId: "job-crashed", aborted: true, failed: null }]);
    expect(worktreeGit(path, "rev-parse", "HEAD").trim()).toBe(checkedHead);
    expect(await gitKind.status(target.id)).toEqual({ paths: [], merging: false });
    expect(readFileSync(join(path, "README.md"), "utf8")).toBe("fixture\n");
    expect(workspaces.lease(target.id)).toBeNull();
    expect(workspaces.history(target.id).at(-1)).toMatchObject({ event: "reclaimed", holder: "merge:job-crashed" });
    expect(workspaces.get(one.workspace.id)).toMatchObject({ state: "ready", stateReason: expect.stringMatching(/cut short by a restart/) });
    expect(workspaces.get(two.workspace.id)?.state).toBe("ready");
    expect(await recoverMerges(deps)).toEqual([]);
  });
});
