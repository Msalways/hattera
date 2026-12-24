// P2-17 acceptance tests: the project record and the per-machine path
// registry, over a real hattera.db and fixture git repositories in temporary
// folders. The fixtures keep git in `.pgit` the way the owner's repos do;
// they are made with plain git and never pushed anywhere.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, join, parse } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { createProjectRoutes } from "../routes/projects.ts";
import { dispatchRoutes } from "../routes/table.ts";
import { createRunStore } from "../routing/runs.ts";
import type { ComponentTry, NewComponent, SandboxView } from "../../shared/projects.ts";
import { unbornRepo } from "../testing/workspace-fixture.ts";
import { createCheckProposals } from "./check-proposals.ts";
import { detectRepository, gitEnv } from "./git.ts";
import { createProjectStore, ProjectError } from "./projects.ts";
import { pathOnDisk } from "./real-path.ts";

const opened: Hdb[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const hdb of opened.splice(0)) hdb.close();
});

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

function openStore() {
  const hdb = openHdb({ dataDir: temp("omb-projects-db-"), appVersion: "9.9.9" });
  opened.push(hdb);
  return { hdb, projects: createProjectStore(hdb) };
}

/** A repository with one commit on `main` (and any extra branches), its git
 * dir renamed to `gitDirName`. */
function fixtureRepo(options: { gitDirName?: string; branches?: string[] } = {}): string {
  const root = temp("omb-projects-repo-");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: root, env: gitEnv(), stdio: "pipe" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(root, "README.md"), "fixture\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  for (const branch of options.branches ?? []) git("branch", branch);
  const gitDirName = options.gitDirName ?? ".pgit";
  if (gitDirName !== ".git") renameSync(join(root, ".git"), join(root, gitDirName));
  return root;
}

const component = (path: string, overrides: Partial<NewComponent> = {}): NewComponent => ({
  componentId: "app", path, gitDirName: ".pgit", defaultBranch: "main", ...overrides,
});

async function refusal(promise: Promise<unknown>): Promise<ProjectError> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(ProjectError);
  return error as ProjectError;
}

describe("projects and the path registry (P2-17)", () => {
  it("registers a repo whose git dir is .pgit: the record has no absolute path and the registry has one row", async () => {
    const { hdb, projects } = openStore();
    const root = fixtureRepo({ branches: ["v2/integration"] });
    const project = await projects.register({ name: "hattera", components: [component(root, {
      integrationBranch: "v2/integration",
      commands: [{ kind: "test", cmd: ["pnpm", "test"], cwdRel: "" }, { kind: "lint", cmd: ["pnpm", "lint"], cwdRel: "./server/" }],
      commitIdentity: { name: "Owner", email: "owner@example.invalid" },
    })] });
    expect(project.components).toEqual([expect.objectContaining({
      componentId: "app", gitDirName: ".pgit", defaultBranch: "main", integrationBranch: "v2/integration", path: root,
      commands: [{ kind: "test", cmd: ["pnpm", "test"], cwdRel: "", gate: false, lastTry: null }, { kind: "lint", cmd: ["pnpm", "lint"], cwdRel: "server", gate: false, lastTry: null }],
      commitIdentity: { name: "Owner", email: "owner@example.invalid" },
    })]);
    expect(hdb.db.prepare("SELECT place_id, abs_path FROM path_registry").all()).toEqual([expect.objectContaining({ place_id: "host", abs_path: root })]);
    const recordText = JSON.stringify([...hdb.db.prepare("SELECT * FROM projects").all(), ...hdb.db.prepare("SELECT * FROM project_components").all()]);
    expect(recordText).not.toContain(root);
    expect(projects.resolve(project.id, "app")).toBe(root);
    expect(projects.resolve(project.id, "app", "other-machine")).toBeNull();
  });

  it("refuses a path that is not a repository, a wrong git dir, a missing branch, a relative path, an escaping command folder, or a path registered twice, with the reason", async () => {
    const { projects } = openStore();
    const root = fixtureRepo();
    const plain = temp("omb-projects-plain-");
    expect((await refusal(projects.register({ name: "p", components: [component(plain)] }))).message).toMatch(/not a git repository with its git dir in \.pgit/);
    expect((await refusal(projects.register({ name: "p", components: [component(join(plain, "missing"))] }))).message).toMatch(/is not a folder/);
    expect((await refusal(projects.register({ name: "p", components: [component(root, { gitDirName: ".git" })] }))).message).toMatch(/not a git repository with its git dir in \.git/);
    expect((await refusal(projects.register({ name: "p", components: [component(root, { defaultBranch: "trunk" })] }))).message).toMatch(/default branch trunk does not exist/);
    expect((await refusal(projects.register({ name: "p", components: [component(root, { integrationBranch: "v2/phase-2" })] }))).message).toMatch(/integration branch v2\/phase-2 does not exist/);
    expect((await refusal(projects.register({ name: "p", components: [component("relative/repo")] }))).message).toMatch(/must be absolute/);
    expect((await refusal(projects.register({ name: "p", components: [component(root, { commands: [{ kind: "build", cmd: ["make"], cwdRel: "../elsewhere" }] })] }))).message).toMatch(/inside the component/);
    expect((await refusal(projects.register({ name: "p", components: [component(root, { commands: [{ kind: "build", cmd: ["make"], cwdRel: plain }] })] }))).message).toMatch(/inside the component/);
    expect(projects.list()).toEqual([]);
    await projects.register({ name: "first", components: [component(root)] });
    const twice = await refusal(projects.register({ name: "second", components: [component(root)] }));
    expect([twice.status, twice.message]).toEqual([409, expect.stringMatching(/already registered/)]);
    expect((await refusal(projects.register({ name: "first", components: [component(fixtureRepo())] }))).status).toBe(409);
  });

  it("edits a component: a new path is checked like a registration, and removing a project removes its registry rows", async () => {
    const { hdb, projects } = openStore();
    const project = await projects.register({ name: "factory", components: [component(fixtureRepo())] });
    const moved = fixtureRepo({ gitDirName: ".git", branches: ["develop"] });
    expect((await refusal(projects.editComponent(project.id, "app", { path: moved }))).message).toMatch(/git dir in \.pgit/);
    const edited = await projects.editComponent(project.id, "app", { path: moved, gitDirName: ".git", defaultBranch: "develop", commitIdentity: null });
    expect(edited.components[0]).toMatchObject({ path: moved, gitDirName: ".git", defaultBranch: "develop", commitIdentity: null });
    expect((await refusal(projects.editComponent(project.id, "nope", {}))).status).toBe(404);
    projects.remove(project.id);
    expect(hdb.db.prepare("SELECT count(*) AS n FROM path_registry").get()).toEqual(expect.objectContaining({ n: 0 }));
    expect(hdb.db.prepare("SELECT count(*) AS n FROM project_components").get()).toEqual(expect.objectContaining({ n: 0 }));
  });

  it("keeps a component's risk areas normalized, edits them as a whole list, and refuses absolute, escaping, malformed, repeated or too many patterns (slice 2)", async () => {
    const { hdb, projects } = openStore();
    const root = fixtureRepo();
    const project = await projects.register({ name: "hattera", components: [component(root, { riskAreas: [{ pattern: "./server/billing/", risk: "high" }, { pattern: "docs/*.md", risk: "normal" }] })] });
    expect(project.components[0]!.riskAreas).toEqual([{ pattern: "server/billing/**", risk: "high" }, { pattern: "docs/*.md", risk: "normal" }]);
    expect(projects.get(project.id)!.components[0]!.riskAreas).toEqual(project.components[0]!.riskAreas);
    // Left out of an edit, they stay; sent, they replace the list.
    expect((await projects.editComponent(project.id, "app", { commands: [] })).components[0]!.riskAreas).toHaveLength(2);
    expect((await projects.editComponent(project.id, "app", { riskAreas: [{ pattern: "migrations/**", risk: "high" }] })).components[0]!.riskAreas)
      .toEqual([{ pattern: "migrations/**", risk: "high" }]);
    for (const [pattern, why] of [["/etc/**", "absolute"], ["../up/**", ".."], ["src/**.ts", "** stands alone"], ["src/[ab].ts", "plain names only"], ["  ", "needs a pattern"]] as const) {
      const refused = await refusal(projects.editComponent(project.id, "app", { riskAreas: [{ pattern, risk: "high" }] }));
      expect(refused.status).toBe(400);
      expect(refused.message).toContain(why);
    }
    expect((await refusal(projects.editComponent(project.id, "app", { riskAreas: [{ pattern: "a/**", risk: "high" }, { pattern: "./a/", risk: "normal" }] }))).message).toContain("listed twice");
    expect((await refusal(projects.editComponent(project.id, "app", { riskAreas: Array.from({ length: 51 }, (_unused, index) => ({ pattern: `p${index}`, risk: "high" as const })) }))).message)
      .toContain("at most 50");
    expect((await refusal(projects.register({ name: "other", components: [component(fixtureRepo(), { riskAreas: [{ pattern: "/abs", risk: "high" }] })] }))).message).toContain("absolute");
    // Nothing refused was written.
    expect(hdb.db.prepare("SELECT risk_areas_json FROM project_components").all()).toEqual([{ risk_areas_json: '[{"pattern":"migrations/**","risk":"high"}]' }]);
  });

  it("registers a repository with no commits yet on its HEAD branch, and still refuses another branch there", async () => {
    const { projects } = openStore();
    const root = unbornRepo({ branch: "master" });
    const other = await refusal(projects.register({ name: "p", components: [component(root, { gitDirName: ".git", defaultBranch: "main" })] }));
    expect(other.message).toMatch(/default branch main does not exist/);
    expect((await refusal(projects.register({ name: "p", components: [component(root, { gitDirName: ".git", defaultBranch: "master", integrationBranch: "develop" })] }))).message)
      .toMatch(/integration branch develop does not exist/);
    const project = await projects.register({ name: "fresh", components: [component(root, { gitDirName: ".git", defaultBranch: "master" })] });
    expect(project.components[0]).toMatchObject({ path: root, gitDirName: ".git", defaultBranch: "master" });
  });

  it("static: no table other than path_registry holds an absolute path, by column name or by value", async () => {
    const { hdb, projects } = openStore();
    const root = fixtureRepo();
    await projects.register({ name: "hattera", components: [component(root, { commands: [{ kind: "check", cmd: ["pnpm", "check"], cwdRel: "server" }] })] });
    createRunStore(hdb).create({ kind: "lead_turn", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead" });
    const tables = (hdb.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((row) => row.name);
    const allowed = new Set(["path_registry.abs_path"]);
    // Named like a path but relative by construction (the data folder's
    // `workspaces/<bot>/...`, server/knowledge/import-legacy.ts); its values
    // are still checked below.
    const relativeByName = new Set(["legacy_import.source_path"]);
    const pathColumns: string[] = [];
    const pathValues: string[] = [];
    const absolute = /^(\/|[A-Za-z]:[\\/]|\\\\)/;
    for (const table of tables) {
      const columns = (hdb.db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((column) => column.name);
      for (const column of columns) {
        const where = `${table}.${column}`;
        if (/path|folder|dir$|_dir_/.test(column) && !column.endsWith("_rel") && column !== "git_dir_name" && !allowed.has(where) && !relativeByName.has(where)) pathColumns.push(where);
        if (allowed.has(where)) continue;
        for (const row of hdb.db.prepare(`SELECT "${column}" AS value FROM "${table}"`).all() as { value: unknown }[]) {
          if (typeof row.value === "string" && (absolute.test(row.value) || row.value.includes(root))) pathValues.push(`${where} = ${row.value}`);
        }
      }
    }
    expect(pathColumns).toEqual([]);
    expect(pathValues).toEqual([]);
  });
});

describe("which commands are gates", () => {
  const test = { kind: "test" as const, cmd: ["pnpm", "test"], cwdRel: "" };
  const lint = { kind: "lint" as const, cmd: ["pnpm", "lint"], cwdRel: "" };
  const passed = { outcome: "passed" as const, at: 5, sha: "a".repeat(40) };
  async function setUp() {
    const { hdb, projects } = openStore();
    const { id } = await projects.register({ name: "p", components: [component(fixtureRepo(), { commands: [test, lint] })] });
    const marks = () => projects.get(id)!.components[0]!.commands.map((command) => [command.kind, command.gate, command.lastTry?.outcome ?? null]);
    const on = () => projects.get(id)!.components[0]!;
    return { hdb, projects, id, marks, on };
  }

  it("a new command is not a gate until its try passes, a failed try ends it, and one that was not run changes nothing", async () => {
    const { projects, id, marks, on } = await setUp();
    expect(marks()).toEqual([["test", false, null], ["lint", false, null]]);
    projects.recordTries(id, "app", on(), [{ command: test, tried: passed }, { command: lint, tried: { outcome: "failed", at: 5, sha: null, exitCode: 2 } }]);
    expect(marks()).toEqual([["test", true, "passed"], ["lint", false, "failed"]]);
    for (const outcome of ["no-files", "setup-failed"] as const) {
      projects.recordTries(id, "app", on(), [test, lint].map((command) => ({ command, tried: { outcome, at: 6, sha: null } })));
      expect(marks()).toEqual([["test", true, outcome], ["lint", false, outcome]]);
    }
    for (const outcome of ["timed-out", "not-clean"] as const) {
      projects.recordTries(id, "app", on(), [{ command: test, tried: passed }]);
      projects.recordTries(id, "app", on(), [{ command: test, tried: { outcome, at: 7, sha: null } }]);
      expect(marks()[0]).toEqual(["test", false, outcome]);
    }
  });

  it("an edit keeps the mark of a command that runs the same thing and clears it when the arguments, folder or kind change", async () => {
    const { projects, id, marks, on } = await setUp();
    const mark = () => projects.recordTries(id, "app", on(), [{ command: test, tried: passed }]);
    mark();
    await projects.editComponent(id, "app", { commands: [lint, { ...test, timeoutMs: 60_000 }] });
    expect(marks()).toEqual([["lint", false, null], ["test", true, "passed"]]);
    await projects.editComponent(id, "app", { defaultBranch: "main" });
    expect(marks()[1]).toEqual(["test", true, "passed"]);
    for (const edited of [{ ...test, cmd: ["pnpm", "test", "--run"] }, { ...test, cwdRel: "web" }, { ...test, kind: "check" as const }]) {
      await projects.editComponent(id, "app", { commands: [test] });
      mark();
      await projects.editComponent(id, "app", { commands: [edited] });
      expect(marks()).toEqual([[edited.kind, false, null]]);
      // A try that began before the edit says nothing about the new command.
      mark();
      expect(marks()).toEqual([[edited.kind, false, null]]);
    }
  });

  it("another default branch or repository clears every mark, and a try that began before is refused", async () => {
    const { hdb, projects } = openStore();
    const { id } = await projects.register({ name: "p", components: [component(fixtureRepo({ branches: ["next"] }), { commands: [test] })] });
    const now = () => projects.get(id)!.components[0]!;
    const other = fixtureRepo({ gitDirName: ".git", branches: ["next"] });
    for (const patch of [{ defaultBranch: "next" }, { path: other, gitDirName: ".git" }]) {
      projects.recordTries(id, "app", now(), [{ command: test, tried: passed }]);
      const before = now();
      expect(before.commands[0]).toMatchObject({ gate: true });
      await projects.editComponent(id, "app", patch);
      expect(now().commands[0]).toMatchObject({ gate: false, lastTry: null });
      expect(() => projects.recordTries(id, "app", before, [{ command: test, tried: passed }])).toThrow(/changed while its commands were tried/);
      expect(now().commands[0]).toMatchObject({ gate: false, lastTry: null });
    }
    // One saved before tries existed starts over too: it was a gate for the other branch.
    hdb.db.prepare("UPDATE project_components SET commands_json = ?").run(JSON.stringify([test]));
    await projects.editComponent(id, "app", { defaultBranch: "main" });
    expect(now().commands[0]).toMatchObject({ gate: false });
  });

  it("a caller cannot send a mark", async () => {
    const { projects, id, marks } = await setUp();
    await projects.editComponent(id, "app", { commands: [{ ...test, cmd: ["true"], gate: true, lastTry: passed } as never] });
    expect(marks()).toEqual([["test", false, null]]);
  });

  it("a command saved before tries existed stays a gate, shown as never tried, also after its time limit changes", async () => {
    const { hdb, projects, id, marks } = await setUp();
    hdb.db.prepare("UPDATE project_components SET commands_json = ?").run(JSON.stringify([test]));
    expect(marks()).toEqual([["test", true, null]]);
    await projects.editComponent(id, "app", { commands: [{ ...test, timeoutMs: 60_000 }, lint] });
    expect(marks()).toEqual([["test", true, null], ["lint", false, null]]);
  });

  it("{changed} is refused unless it is one whole argument, and not the program", async () => {
    const { projects, id } = await setUp();
    const save = (cmd: string[]) => projects.editComponent(id, "app", { commands: [{ kind: "test", cmd, cwdRel: "" }] });
    expect((await save(["vitest", "related", "{changed}", "--run"])).components[0]!.commands[0]!.cmd).toEqual(["vitest", "related", "{changed}", "--run"]);
    expect((await refusal(save(["vitest", "{changed}", "{changed}"]))).message).toContain("more than once");
    expect((await refusal(save(["vitest", "--files={changed}"]))).message).toContain("must be an argument of its own");
    expect((await refusal(save(["{changed}"]))).message).toContain("as its program");
  });
});

describe("detecting the repository a folder is in", () => {
  it("names the root, the git dir and the HEAD branch, from the root or a folder inside it", async () => {
    const root = fixtureRepo();
    mkdirSync(join(root, "server", "api"), { recursive: true });
    expect(await detectRepository(root)).toEqual({ root, gitDirName: ".pgit", branch: "main", hasCommits: true });
    expect(await detectRepository(join(root, "server", "api"))).toEqual({ root, gitDirName: ".pgit", branch: "main", hasCommits: true });
  });

  it("reads an unborn HEAD branch, a detached HEAD, and nothing outside a repository", async () => {
    const fresh = unbornRepo({ branch: "trunk" });
    expect(await detectRepository(fresh)).toEqual({ root: fresh, gitDirName: ".git", branch: "trunk", hasCommits: false });
    const detached = fixtureRepo({ gitDirName: ".git" });
    execFileSync("git", ["checkout", "-q", "--detach"], { cwd: detached, env: gitEnv(), stdio: "pipe" });
    expect(await detectRepository(detached)).toEqual({ root: detached, gitDirName: ".git", branch: null, hasCommits: true });
    expect(await detectRepository(temp("omb-projects-plain-"))).toBeNull();
    expect(await detectRepository(join(temp("omb-projects-plain-"), "missing"))).toBeNull();
  });
});

describe("project routes (P2-17)", () => {
  const BOT = "Bearer bot-turn-capability";

  let lastHdb: Hdb | null = null;
  let checksChanged = 0;
  const running = { state: "running" as const, startedAt: 1 };
  let latestTry: ComponentTry | null = null;
  let machine: SandboxView = { available: true, openNetwork: true };
  async function serve(scopes: RequestAuth["scopes"] = ["admin", "client"], spineOn = true) {
    const hdb = openHdb({ dataDir: temp("omb-projects-route-"), appVersion: "9.9.9" });
    opened.push(hdb);
    lastHdb = hdb;
    checksChanged = 0;
    latestTry = null;
    const routes = [createProjectRoutes({ hdb: () => (spineOn ? hdb : null), fromBot: (req: IncomingMessage) => req.headers.authorization === BOT,
      workspaceRoot: () => (spineOn ? "/data/wt" : null), checksChanged: () => { checksChanged += 1; }, dataDir: temp("omb-projects-data-"), sandbox: () => ({ preparing: () => null, installed: () => {}, view: async () => machine, open: async () => { throw new Error("not opened here"); } }),
      tries: () => ({
        start: (_projectId, componentId) => {
          if (componentId !== "app") throw new ProjectError(404, `there is no component ${componentId}`);
          return running;
        },
        latest: () => latestTry,
        sweep: async () => [],
      }) })];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      try {
        const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: { kind: "loopback", scopes } as RequestAuth, json, readBody });
        if (!handled) json(res, 404, { from: "inline routes" });
      } catch (error) {
        json(res, 500, { error: String(error) });
      }
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  const call = (base: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  it("registers, lists, edits and removes a project for the owner only", async () => {
    const base = await serve();
    const root = fixtureRepo();
    const created = await call(base, "POST", "/api/projects", { name: "hattera", components: [component(root)] });
    expect(created.status).toBe(201);
    const { project } = await created.json() as { project: { id: string } };
    const edited = await call(base, "PATCH", `/api/projects/${project.id}/components/app`, { commands: [{ kind: "typecheck", cmd: ["pnpm", "exec", "tsc", "-b"] }] });
    expect(edited.status).toBe(200);
    const listed = await (await call(base, "GET", "/api/projects")).json() as { projects: { components: { commands: unknown[]; path: string }[] }[]; workspaceRoot: string };
    expect(listed.projects[0]!.components[0]).toMatchObject({ path: root, commands: [{ kind: "typecheck", cmd: ["pnpm", "exec", "tsc", "-b"], cwdRel: "" }] });
    expect(listed.workspaceRoot).toBe("/data/wt");
    // The time limit Settings edits (P2-22): kept, cleared, and bounded.
    const limited = await call(base, "PATCH", `/api/projects/${project.id}/components/app`, { commands: [{ kind: "typecheck", cmd: ["pnpm", "exec", "tsc", "-b"], cwdRel: "", timeoutMs: 1_200_000 }] });
    expect(((await limited.json()) as { projects: { components: { commands: unknown[] }[] }[] }).projects[0]!.components[0]!.commands).toEqual([{ kind: "typecheck", cmd: ["pnpm", "exec", "tsc", "-b"], cwdRel: "", timeoutMs: 1_200_000, gate: false, lastTry: null }]);
    expect((await call(base, "PATCH", `/api/projects/${project.id}/components/app`, { commands: [{ kind: "typecheck", cmd: ["tsc"], timeoutMs: 3 * 60 * 60 * 1000 }] })).status).toBe(400);
    const cleared = await call(base, "PATCH", `/api/projects/${project.id}/components/app`, { commands: [{ kind: "typecheck", cmd: ["pnpm", "exec", "tsc", "-b"], cwdRel: "" }] });
    expect(((await cleared.json()) as { projects: { components: { commands: unknown[] }[] }[] }).projects[0]!.components[0]!.commands).toEqual([{ kind: "typecheck", cmd: ["pnpm", "exec", "tsc", "-b"], cwdRel: "", gate: false, lastTry: null }]);
    // Slice 2: risk areas through the owner's route, checked by the store.
    const areas = await call(base, "PATCH", `/api/projects/${project.id}/components/app`, { riskAreas: [{ pattern: "server/billing/**", risk: "high" }] });
    expect(((await areas.json()) as { projects: { components: { riskAreas: unknown[] }[] }[] }).projects[0]!.components[0]!.riskAreas).toEqual([{ pattern: "server/billing/**", risk: "high" }]);
    expect((await call(base, "PATCH", `/api/projects/${project.id}/components/app`, { riskAreas: [{ pattern: "../x", risk: "high" }] })).status).toBe(400);
    expect((await call(base, "PATCH", `/api/projects/${project.id}/components/app`, { riskAreas: [{ pattern: "x/**", risk: "low" }] })).status).toBe(400);
    expect((await call(base, "POST", "/api/projects", { name: "x", components: [component(root, { defaultBranch: "--orphan" })] })).status).toBe(400);
    expect((await call(base, "POST", "/api/projects", { name: "x", components: [component(root)], extra: true })).status).toBe(400);
    expect((await call(base, "GET", "/api/projects", undefined, { authorization: BOT })).status).toBe(403);
    expect((await call(base, "DELETE", `/api/projects/${project.id}`)).status).toBe(200);
    expect(((await (await call(base, "GET", "/api/projects")).json()) as { projects: unknown[] }).projects).toEqual([]);
  });

  it("switches the sandbox on only where this machine has one, and off anywhere", async () => {
    const base = await serve();
    const { project } = await (await call(base, "POST", "/api/projects", { name: "boxed", components: [component(fixtureRepo())] })).json() as { project: { id: string } };
    const send = (sandbox: unknown) => call(base, "PATCH", `/api/projects/${project.id}/components/app`, { sandbox });
    const now = async () => (await (await call(base, "GET", "/api/projects")).json()) as { projects: { components: { sandbox: unknown }[] }[]; sandbox: unknown };
    expect(await now()).toMatchObject({ sandbox: { available: true, openNetwork: true }, projects: [{ components: [{ sandbox: { on: false, setupNetwork: "none", readable: [] } }] }] });
    expect((await send({ on: true, setupNetwork: "open" })).status).toBe(200);
    // Folders the owner opens: checked, kept on this machine, and left alone
    // by a change that does not name them.
    // Kept as the disk spells it, whatever name it was given by: a sandbox
    // rule holds for the real path.
    const folder = temp("omb-projects-open-");
    const link = join(temp("omb-projects-link-"), "open");
    symlinkSync(folder, link, "junction");
    expect((await send({ on: true, setupNetwork: "open", readable: [link] })).status).toBe(200);
    // The root the home folder is under: on Windows that of its own drive.
    expect((await send({ on: true, setupNetwork: "open", readable: [parse(homedir()).root] })).status).toBe(400);
    expect((await send({ on: true, setupNetwork: "open" })).status).toBe(200);
    expect((await now()).projects[0]!.components[0]!.sandbox).toEqual({ on: true, setupNetwork: "open", readable: [pathOnDisk(folder)] });
    expect(JSON.stringify(lastHdb!.db.prepare("SELECT * FROM project_components").all())).not.toContain(basename(folder));
    machine = { available: true, openNetwork: false };
    expect((await send({ on: true, setupNetwork: "open" })).status).toBe(409);
    machine = { available: false, reason: "no tool here" };
    try {
      const refused = await send({ on: true, setupNetwork: "none" });
      expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([409, "This machine has no sandbox to run commands in: no tool here"]);
      expect(await now()).toMatchObject({ sandbox: { available: false, reason: "no tool here" }, projects: [{ components: [{ sandbox: { on: true, setupNetwork: "open" } }] }] });
      expect((await send({ on: false, setupNetwork: "none" })).status).toBe(200);
      expect((await send({ on: true })).status).toBe(400);
    } finally {
      machine = { available: true, openNetwork: true };
    }
  });

  it("approves and dismisses a teammate's check proposal for the owner only, and lists the pending ones", async () => {
    const base = await serve();
    const created = await call(base, "POST", "/api/projects", { name: "checks", components: [component(fixtureRepo())] });
    const { project } = await created.json() as { project: { id: string } };
    const proposals = createCheckProposals({ db: lastHdb!.db, projects: createProjectStore(lastHdb!) });
    const propose = (argv: string[]) => proposals.propose({ projectId: project.id, componentId: "app", runId: "run-1", botId: "worker", commands: [{ kind: "test", argv, why: "Tests pass." }] });
    const kept = propose(["pnpm", "test"]);
    const dropped = propose(["npm", "test"]);
    type Listed = { projects: { components: { commands: unknown[] }[] }[]; proposals: { id: string }[] };
    expect(((await (await call(base, "GET", "/api/projects")).json()) as Listed).proposals.map((proposal) => proposal.id)).toEqual([kept.id, dropped.id]);
    // Not a bot's turn, and not a client session.
    expect((await call(base, "POST", `/api/projects/check-proposals/${kept.id}/approve`, undefined, { authorization: BOT })).status).toBe(403);
    expect((await call(await serve(["client"]), "POST", `/api/projects/check-proposals/${kept.id}/approve`)).status).toBe(403);
    expect(proposals.get(kept.id)?.status).toBe("pending");

    const approved = await call(base, "POST", `/api/projects/check-proposals/${kept.id}/approve`);
    expect(approved.status).toBe(200);
    const after = await approved.json() as Listed;
    expect(after.projects[0]!.components[0]!.commands).toEqual([{ kind: "test", cmd: ["pnpm", "test"], cwdRel: "", gate: false, lastTry: null }]);
    expect(after.proposals.map((proposal) => proposal.id)).toEqual([dropped.id]);
    const dismissed = await call(base, "POST", `/api/projects/check-proposals/${dropped.id}/dismiss`);
    expect(((await dismissed.json()) as Listed).proposals).toEqual([]);
    expect(checksChanged).toBe(2);
    expect((await call(base, "POST", `/api/projects/check-proposals/${dropped.id}/approve`)).status).toBe(409);
    expect((await call(base, "GET", `/api/projects/check-proposals/${dropped.id}/approve`)).status).toBe(405);
  });

  it("dismisses the proposals of one component the owner was looking at, and says a component's checks may have changed on every edit", async () => {
    const base = await serve();
    const created = await call(base, "POST", "/api/projects", { name: "checks", components: [component(fixtureRepo())] });
    const { project } = await created.json() as { project: { id: string } };
    const proposals = createCheckProposals({ db: lastHdb!.db, projects: createProjectStore(lastHdb!) });
    const propose = (file: string) => proposals.propose({ projectId: project.id, componentId: "app", runId: "run-1", botId: "worker", commands: [{ kind: "test", argv: ["pnpm", "test", file], why: "Tests pass." }] });
    const shown = [propose("a"), propose("b")].map((proposal) => proposal.id);
    const later = propose("c");
    const path = `/api/projects/${project.id}/components/app/dismiss-checks`;
    expect((await call(base, "POST", path, { proposalIds: shown }, { authorization: BOT })).status).toBe(403);
    expect((await call(base, "POST", path)).status).toBe(400);
    expect((await call(base, "POST", `/api/projects/${project.id}/components/web/dismiss-checks`, { proposalIds: shown })).status).toBe(404);
    expect(checksChanged).toBe(0);
    const dismissed = await call(base, "POST", path, { proposalIds: shown });
    expect(((await dismissed.json()) as { proposals: { id: string }[] }).proposals.map((proposal) => proposal.id)).toEqual([later.id]);
    expect(proposals.get(shown[0]!)?.status).toBe("dismissed");
    expect(checksChanged).toBe(1);
    await call(base, "PATCH", `/api/projects/${project.id}/components/app`, { commands: [{ kind: "test", cmd: ["pnpm", "test"] }] });
    expect(checksChanged).toBe(2);
    await call(base, "DELETE", `/api/projects/${project.id}`);
    expect(checksChanged).toBe(3);
  });

  it("starts a try and says how it goes, for the owner only", async () => {
    const path = (componentId: string) => `/api/projects/01J00000000000000000000000/components/${componentId}/try`;
    const base = await serve();
    const started = await call(base, "POST", path("app"));
    expect(started.status).toBe(202);
    expect(await started.json()).toEqual({ try: running, preparing: null });
    expect(await (await call(base, "GET", path("app"))).json()).toEqual({ try: null, preparing: null });
    expect((await call(base, "POST", path("web"))).status).toBe(404);
    expect((await call(base, "DELETE", path("app"))).status).toBe(405);
    expect((await call(base, "POST", path("app"), undefined, { authorization: BOT })).status).toBe(403);
    expect((await call(await serve(["client"]), "POST", path("app"))).status).toBe(403);
    expect(requiredScope("POST", path("app"))).toBe("admin");
  });

  it("answers a try with the results of the commands still saved only", async () => {
    const base = await serve();
    const created = await call(base, "POST", "/api/projects", { name: "tried", components: [component(fixtureRepo())] });
    const { project } = await created.json() as { project: { id: string } };
    const store = createProjectStore(lastHdb!);
    const [test, lint] = [{ kind: "test" as const, cmd: ["npm", "test"], cwdRel: "" }, { kind: "lint" as const, cmd: ["npm", "run", "lint"], cwdRel: "" }];
    const at = 77;
    const held = (await store.editComponent(project.id, "app", { commands: [test, lint] })).components[0]!;
    store.recordTries(project.id, "app", held, [test, lint].map((command) => ({ command, tried: { outcome: "passed" as const, at, sha: "s" } })));
    const ran = (command: typeof test | typeof lint) => ({ ...command, command: command.cmd.join(" "), outcome: "passed" as const, exitCode: 0, durationMs: 1,
      files: null, filesFrom: null, skippedFiles: [], leftFiles: [], movedTo: null, output: [] });
    latestTry = { state: "finished", startedAt: 1, finishedAt: at, branch: "main", sha: "s", setupFailure: null, leftFiles: [], commands: [ran(test), ran(lint)], kept: null };
    const shown = async () => ((await (await call(base, "GET", `/api/projects/${project.id}/components/app/try`)).json()) as { try: { commands: { kind: string }[] } | null }).try?.commands.map(({ kind }) => kind) ?? null;
    expect(await shown()).toEqual(["test", "lint"]);
    await call(base, "PATCH", `/api/projects/${project.id}/components/app`, { commands: [test] });
    expect(await shown()).toEqual(["test"]);
    await call(base, "PATCH", `/api/projects/${project.id}/components/app`, { commands: [lint] });
    expect(await shown()).toBeNull();
  });

  it("needs the admin scope for every project route, the check proposals' included", () => {
    for (const [method, path] of [["GET", "/api/projects"], ["PATCH", "/api/projects/01J00000000000000000000000/components/app"],
      ["POST", "/api/projects/check-proposals/01J00000000000000000000000/approve"], ["POST", "/api/projects/check-proposals/01J00000000000000000000000/dismiss"]] as const) {
      expect(requiredScope(method, path), path).toBe("admin");
    }
  });

  it("refuses a client session, and answers 409 while the spine is off", async () => {
    expect((await call(await serve(["client"]), "GET", "/api/projects")).status).toBe(403);
    expect((await call(await serve(["admin"], false), "GET", "/api/projects")).status).toBe(409);
    expect((await call(await serve(["client"]), "GET", "/api/projects/detect?folder=%2Ftmp")).status).toBe(403);
    expect((await call(await serve(["admin"], false), "GET", "/api/projects/detect?folder=%2Ftmp")).status).toBe(409);
  });

  it("detects the repository at a folder and whether it is registered, for the owner only", async () => {
    const base = await serve();
    const root = unbornRepo({ branch: "master" });
    mkdirSync(join(root, "web"));
    const detect = async (folder: string, headers: Record<string, string> = {}) => call(base, "GET", `/api/projects/detect?folder=${encodeURIComponent(folder)}`, undefined, headers);
    const before = await detect(join(root, "web"));
    expect(before.status).toBe(200);
    expect(await before.json()).toEqual({ folder: join(root, "web"), repository: { root, gitDirName: ".git", branch: "master", hasCommits: false }, registered: null });
    expect(await (await detect(temp("omb-projects-plain-"))).json()).toMatchObject({ repository: null, registered: null });
    expect((await detect("relative/folder")).status).toBe(400);
    expect((await call(base, "GET", "/api/projects/detect")).status).toBe(400);
    expect((await detect(root, { authorization: BOT })).status).toBe(403);
    const created = await call(base, "POST", "/api/projects", { name: "fresh", components: [component(root, { gitDirName: ".git", defaultBranch: "master" })] });
    expect(created.status).toBe(201);
    const { project } = await created.json() as { project: { id: string } };
    for (const folder of [root, join(root, "web")]) {
      expect((await (await detect(folder)).json() as { registered: unknown }).registered).toEqual({ projectId: project.id, projectName: "fresh", componentId: "app" });
    }
  });
});
