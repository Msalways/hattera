// P2-17 acceptance tests: the project record and the per-machine path
// registry, over a real hattera.db and fixture git repositories in temporary
// folders. The fixtures keep git in `.pgit` the way the owner's repos do;
// they are made with plain git and never pushed anywhere.
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createProjectRoutes } from "../routes/projects.ts";
import { dispatchRoutes } from "../routes/table.ts";
import { createRunStore } from "../routing/runs.ts";
import type { NewComponent } from "../../shared/projects.ts";
import { gitEnv } from "./git.ts";
import { createProjectStore, ProjectError } from "./projects.ts";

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
      commands: [{ kind: "test", cmd: ["pnpm", "test"], cwdRel: "" }, { kind: "lint", cmd: ["pnpm", "lint"], cwdRel: "server" }],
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

describe("project routes (P2-17)", () => {
  const BOT = "Bearer bot-turn-capability";

  async function serve(scopes: RequestAuth["scopes"] = ["admin", "client"], spineOn = true) {
    const hdb = openHdb({ dataDir: temp("omb-projects-route-"), appVersion: "9.9.9" });
    opened.push(hdb);
    const routes = [createProjectRoutes({ hdb: () => (spineOn ? hdb : null), fromBot: (req: IncomingMessage) => req.headers.authorization === BOT,
      workspaceRoot: () => (spineOn ? "/data/wt" : null) })];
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
    expect(((await limited.json()) as { projects: { components: { commands: unknown[] }[] }[] }).projects[0]!.components[0]!.commands).toEqual([{ kind: "typecheck", cmd: ["pnpm", "exec", "tsc", "-b"], cwdRel: "", timeoutMs: 1_200_000 }]);
    expect((await call(base, "PATCH", `/api/projects/${project.id}/components/app`, { commands: [{ kind: "typecheck", cmd: ["tsc"], timeoutMs: 3 * 60 * 60 * 1000 }] })).status).toBe(400);
    const cleared = await call(base, "PATCH", `/api/projects/${project.id}/components/app`, { commands: [{ kind: "typecheck", cmd: ["pnpm", "exec", "tsc", "-b"], cwdRel: "" }] });
    expect(((await cleared.json()) as { projects: { components: { commands: unknown[] }[] }[] }).projects[0]!.components[0]!.commands).toEqual([{ kind: "typecheck", cmd: ["pnpm", "exec", "tsc", "-b"], cwdRel: "" }]);
    expect((await call(base, "POST", "/api/projects", { name: "x", components: [component(root, { defaultBranch: "--orphan" })] })).status).toBe(400);
    expect((await call(base, "POST", "/api/projects", { name: "x", components: [component(root)], extra: true })).status).toBe(400);
    expect((await call(base, "GET", "/api/projects", undefined, { authorization: BOT })).status).toBe(403);
    expect((await call(base, "DELETE", `/api/projects/${project.id}`)).status).toBe(200);
    expect(((await (await call(base, "GET", "/api/projects")).json()) as { projects: unknown[] }).projects).toEqual([]);
  });

  it("refuses a client session, and answers 409 while the spine is off", async () => {
    expect((await call(await serve(["client"]), "GET", "/api/projects")).status).toBe(403);
    expect((await call(await serve(["admin"], false), "GET", "/api/projects")).status).toBe(409);
  });
});
