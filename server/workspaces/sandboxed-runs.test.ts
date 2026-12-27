// Which of Hattera's own runs go through the sandbox, and what happens where
// there is none: checks, "Try it" and setup, over fixture repositories. The
// sandbox here is a stand-in that notes how it was asked and starts the
// command as it is, so this holds on every system; what the real one stops
// is sandbox.mac.test.ts.
import { delimiter, dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import { childEnv, PROJECT_COMMAND } from "../child-env.ts";
import type { Hdb } from "../hdb/open.ts";
import { plantSecrets } from "../testing/planted-env.ts";
import { FIXTURE_INSTANCE, setGates, temp, workspaceFixture } from "../testing/workspace-fixture.ts";
import type { ComponentSandbox, ProjectCommand } from "../../shared/projects.ts";
import { createBlobStore } from "./blobs.ts";
import { checkStateText, roundState } from "./check-state.ts";
import { checksText, createChecks, directLaunch } from "./checks.ts";
import { createGitKind } from "./git-kind.ts";
import { createSandbox, hatteraPorts, sandboxEnv, type LeftBehind, type Sandbox, type SandboxRequest } from "./sandbox.ts";
import { readablePlaces, shellVariables } from "./readable-places.ts";
import { canonicalPath } from "./real-path.ts";
import { createSandboxedSetup } from "./sandboxed-setup.ts";
import { createCommandTries } from "./try-commands.ts";
import { WorkspaceError } from "./workspaces.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

const PASS: ProjectCommand = { kind: "test", cmd: [process.execPath, "-e", "console.log(process.env.IN_SANDBOX ?? 'plain')"], cwdRel: "" };

function standIn(refuses?: string, left: LeftBehind = { programs: [], planted: [] }) {
  const asked: SandboxRequest[] = [];
  let closed = 0;
  const installed: [string, readonly string[]][] = [];
  const sandbox: Pick<Sandbox, "open" | "installed"> = {
    installed: (folder, folders) => { installed.push([folder, folders]); },
    async open(request) {
      asked.push(request);
      if (refuses) throw new WorkspaceError(409, refuses);
      return { start: (argv) => ({ file: argv[0]!, args: argv.slice(1) }), env: { ...request.env, IN_SANDBOX: "confined" }, ended: async () => left, close: async () => { closed += 1; } };
    },
  };
  return { sandbox, asked, installed, closed: () => closed };
}

async function setUp(setting: ComponentSandbox | null, sandbox?: Pick<Sandbox, "open" | "installed">, setup: string[] | null = null) {
  const fixture = await workspaceFixture(opened, { setup });
  const { hdb, projects, projectId, workspaces, repo } = fixture;
  if (setting) await projects.editComponent(projectId, "app", { sandbox: setting });
  await setGates(projects, projectId, "app", [PASS]);
  const env = () => ({ PATH: dirname(process.execPath), NO_COLOR: "1" });
  const gitKind = createGitKind({ projects, workspaces, root: fixture.root, manifestDir: fixture.manifestDir, instanceId: FIXTURE_INSTANCE, hooksFolder: temp("omb-sandbox-hooks-"), ownGitFolder: temp("omb-sandbox-git-"),
    sandboxedSetup: sandbox ? createSandboxedSetup({ sandbox, env }) : null, ownerSetup: null });
  const checks = createChecks({ db: hdb.db, workspaces, projects, blobs: createBlobStore(hdb, join(temp("omb-blobs-"), "blobs")), pathOf: (id) => gitKind.pathOf(id), gitKind, env, launch: directLaunch,
    ...(sandbox ? { sandbox } : {}) });
  const slice = () => gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "hattera/one", sliceKey: "one" });
  const evidence = () => hdb.db.prepare("SELECT ran, confined FROM evidence").all();
  return { ...fixture, repo, gitKind, checks, slice, evidence };
}

const ON: ComponentSandbox = { on: true, setupNetwork: "none", readable: [] };

describe("a project whose commands run in the sandbox", () => {
  it("is off until the owner says otherwise, and another edit leaves the setting alone", async () => {
    const { projects, projectId, checks, slice, evidence } = await setUp(null);
    const setting = () => projects.get(projectId)!.components[0]!.sandbox;
    expect(setting()).toEqual({ on: false, setupNetwork: "none", readable: [] });
    const [result] = await checks.run({ workspaceId: (await slice()).id, runId: null });
    expect(result!.tail).toContain("plain");
    expect(result).not.toHaveProperty("confined");
    expect(evidence()).toEqual([{ ran: 1, confined: 0 }]);
    await projects.editComponent(projectId, "app", { sandbox: { on: true, setupNetwork: "open", readable: [] } });
    await projects.editComponent(projectId, "app", { riskAreas: [{ pattern: "a", risk: "high" }] });
    expect(setting()).toEqual({ on: true, setupNetwork: "open", readable: [] });
  });

  it("runs its checks there without a network, closes it, and says so in the result, the evidence and the state", async () => {
    const box = standIn();
    const { checks, slice, evidence, gitKind, repo } = await setUp({ on: true, setupNetwork: "open", readable: [] }, box.sandbox);
    const workspace = await slice();
    const results = await checks.run({ workspaceId: workspace.id, runId: null });
    expect(results[0]).toMatchObject({ outcome: "passed", confined: true, tail: ["confined"] });
    expect(box.asked).toEqual([expect.objectContaining({ folder: gitKind.pathOf(workspace.id), project: { folder: repo, gitDirName: ".pgit" }, readable: [], network: "local" })]);
    expect(box.closed()).toBe(1);
    expect(evidence()).toEqual([{ ran: 1, confined: 1 }]);
    const state = roundState("a".repeat(40), results);
    expect(state.commands[0]).toMatchObject({ outcome: "passed", confined: true });
    expect(checkStateText(state)).toContain("passed in the sandbox");
    expect(checksText(results)).toContain("in the sandbox");
  });

  it("runs nothing when it cannot be had: refused with the reason, no evidence", async () => {
    const mark = join(temp("omb-sandbox-mark-"), "ran");
    for (const sandbox of [standIn("no tool here").sandbox, undefined]) {
      const { checks, slice, evidence } = await setUp(ON, sandbox);
      const command: ProjectCommand = { kind: "test", cmd: [process.execPath, "-e", `require('fs').writeFileSync(${JSON.stringify(mark)}, '')`], cwdRel: "" };
      await expect(checks.run({ workspaceId: (await slice()).id, runId: null, commands: [command] })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(sandbox ? /no tool here/ : /sandbox only/) });
      expect(existsSync(mark)).toBe(false);
      expect(evidence()).toEqual([]);
    }
  });

  it("fails a command that passed but left a program running or planted a settings file, and says which", async () => {
    for (const [left, says] of [[{ programs: ["812 node"], planted: [] }, "left programs running that could still change the work copy: 812 node"], [{ programs: [], planted: [".mcp.json"] }, "made or changed .mcp.json in the work copy"]] as const) {
      const { checks, slice, hdb } = await setUp(ON, standIn(undefined, { programs: [...left.programs], planted: [...left.planted] }).sandbox);
      const results = await checks.run({ workspaceId: (await slice()).id, runId: null });
      expect(results[0]).toMatchObject({ outcome: "failed", exitCode: 1 });
      expect(checksText(results)).toContain(says);
      expect(roundState("a".repeat(40), results).kind).toBe("failed");
      expect(hdb.db.prepare("SELECT exit_code FROM evidence").get()).toEqual({ exit_code: 1 });
    }
  });

  it("names what the sandbox refused in a failed command's result, and nothing in one that passed", async () => {
    const { checks, slice } = await setUp(ON, standIn().sandbox);
    const workspaceId = (await slice()).id;
    const says = (code: number): ProjectCommand => ({ kind: "test", cmd: [process.execPath, "-e", `console.error("touch: /tmp/x: Operation not permitted");process.exit(${code})`], cwdRel: "" });
    const [failed, passes] = await checks.run({ workspaceId, runId: null, commands: [says(1), says(0)] });
    expect(checksText([failed!])).toContain("the sandbox refused: touch: /tmp/x: Operation not permitted");
    expect(JSON.stringify(passes)).not.toContain("the sandbox refused");
  });

  it("tries its commands there too", async () => {
    const box = standIn();
    const { checks, gitKind, projects, projectId, workspaces } = await setUp(ON, box.sandbox);
    const tries = createCommandTries({ projects, workspaces, gitKind, checks });
    tries.start(projectId, "app");
    await expect.poll(() => tries.latest(projectId, "app")?.state, { timeout: 20_000 }).toBe("finished");
    expect(tries.latest(projectId, "app")).toMatchObject({ commands: [{ outcome: "passed", output: ["confined"] }] });
    expect([box.asked.length, box.closed()]).toEqual([1, 1]);
  });
});

describe("the setup of a work copy in the sandbox", () => {
  const SETUP = [process.execPath, "-e", "require('fs').writeFileSync('setup-ran', process.env.IN_SANDBOX + (process.env.HOME ?? ' and none of the server environment'))"];

  it.each([["none", "local"], ["open", "open"]] as const)("network %s: is opened as %s, with the terminal's environment", async (setupNetwork, network) => {
    const box = standIn();
    const { slice, gitKind } = await setUp({ on: true, setupNetwork, readable: [] }, box.sandbox, SETUP);
    const workspace = await slice();
    expect(workspace.state).toBe("ready");
    const path = gitKind.pathOf(workspace.id);
    expect(readFileSync(join(path, "setup-ran"), "utf8")).toBe("confined and none of the server environment");
    expect(box.asked).toEqual([expect.objectContaining({ folder: path, network, fills: true })]);
    expect(box.closed()).toBe(1);
  });

  it("notes the folders it filled that git ignores, whatever they are called, and no others", async () => {
    const box = standIn();
    const fills = "const fs=require('fs');for(const d of ['.cache/lib','deps/a','src2'])fs.mkdirSync(d,{recursive:true});fs.writeFileSync('.cache/lib/x','');fs.writeFileSync('deps/a/x','');fs.writeFileSync('deps/.gitignore','*');fs.writeFileSync('src2/x','')";
    const { slice, gitKind } = await setUp(ON, box.sandbox, [process.execPath, "-e", fills]);
    const workspace = await slice();
    expect(box.installed).toEqual([[gitKind.pathOf(workspace.id), [".cache", "deps"]]]);
  });

  it("fails with its last words, and is not run where there is no sandbox", async () => {
    const failing = await setUp(ON, standIn().sandbox, [process.execPath, "-e", "console.error('no such package');process.exit(3)"]);
    expect(await failing.slice()).toMatchObject({ state: "setup-failed", stateReason: expect.stringMatching(/in the sandbox \(no network\): no such package/) });
    for (const sandbox of [standIn("no tool here").sandbox, undefined]) {
      const refused = await setUp(ON, sandbox, SETUP);
      const workspace = await refused.slice();
      expect(workspace.state).toBe("setup-failed");
      expect(existsSync(join(refused.gitKind.pathOf(workspace.id), "setup-ran"))).toBe(false);
    }
  });
});

describe("the sandbox's own parts", () => {
  it("knows Hattera's ports, moved ones too", () => {
    expect(hatteraPorts(8799, 8800, {})).toEqual([8799, 8800, 8810, 8811]);
    expect(hatteraPorts(1, 2, { OMB_COMPANION_PORT: "3", OMB_CONTROL_PORT: "x" })).toEqual([1, 2, 3, 8811]);
  });

  it("moves only the caches a tool must write when it cannot download them again", () => {
    const local = sandboxEnv({ PATH: "/bin" }, "/t", "/home/o", "local", "linux");
    expect(local).toMatchObject({ PATH: "/bin", TMPDIR: "/t", GOCACHE: join("/t", "cache", "go-build") });
    expect(local).not.toHaveProperty("XDG_CACHE_HOME");
    expect(local).toMatchObject({ GIT_CONFIG_GLOBAL: "/dev/null" });
    expect(sandboxEnv({}, "/t", "/home/o", "open", "linux")).toMatchObject({ XDG_CACHE_HOME: join("/t", "cache"), COREPACK_HOME: join("/home/o", ".cache", "node", "corepack") });
  });

  it("takes from the login shell PATH and the tools' homes, never another variable", () => {
    expect(shellVariables("OPENAI_API_KEY=x\nPATH=/a:/b\nnoise\nNVM_DIR=/n\nAWS_PROFILE=p\nGOPATH=\n")).toEqual({ PATH: "/a:/b", NVM_DIR: "/n" });
  });

  it("opens the tools on PATH, not the home folder, a shared place or one with a sign-in in it", () => {
    const home = canonicalPath(temp("omb-sandbox-home-"));
    const at = (name: string) => join(home, name);
    const env = { PATH: [".nvm/versions/node/v1/bin", "bin", ".local/bin", ".maestro/bin", ".claude/guard", ".gem/x/bin", "Library/pnpm"].map(at).concat("relative", "/usr/bin").join(delimiter), JAVA_HOME: at("jdk"), PNPM_HOME: at(".ssh") };
    expect(readablePlaces(env, home, () => true).filter((path) => path.startsWith(home)).filter((path) => [".nvm", "bin", ".local/bin", ".local", ".maestro", ".claude/guard", ".claude", "jdk", ".ssh", ".", "Library", ".cargo", ".cargo/bin", ".gem"].map(at).includes(path)).sort())
      .toEqual([".cargo/bin", ".local/bin", ".maestro", ".nvm", "bin", "jdk"].map(at).sort());
  });

  it("refuses a machine without a tool, by its reason", async () => {
    const temporary = realpathSync(temp("omb-sandbox-none-"));
    const sandbox = createSandbox({ dataDir: temporary, ports: [1], home: temporary, temp: temporary, machine: { tool: null, reason: "nothing here" } });
    expect(await sandbox.view()).toEqual({ available: false, reason: "nothing here" });
    await expect(sandbox.open({ folder: temporary, project: null, readable: [], network: "local", env: {}, unseen: null })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("nothing here") });
  });
});

// The sandbox itself, with a stand-in for the one program that confines:
// it drops the rules it is given and starts the command as it is.
describe.skipIf(process.platform === "win32")("what a command in the sandbox starts with", () => {
  it("is what it was opened with and what the login shell says of the tools, and none of this process's keys", async () => {
    const base = realpathSync(temp("omb-sandbox-env-"));
    const folder = join(base, "work");
    mkdirSync(folder);
    const file = join(base, "stand-in");
    writeFileSync(file, '#!/bin/sh\nwhile [ "$1" != "--chdir" ]; do shift; done\ncd "$2"; shift 3\nexec "$@"\n', { mode: 0o755 });
    const planted = plantSecrets();
    try {
      const sandbox = createSandbox({ dataDir: join(base, "data"), ports: [1], home: join(base, "home"), temp: base, machine: { tool: "bwrap", file },
        tools: async () => ({ env: { PATH: "/usr/bin:/bin", JAVA_HOME: "/opt/java" }, readable: [] }), foundTools: () => "/opt/found" });
      const run = await sandbox.open({ folder, project: null, readable: [], network: "local", env: childEnv({ pass: PROJECT_COMMAND, source: { ...process.env, HTTPS_PROXY: "http://proxy.example:3128" } }), unseen: null });
      const start = run.start(["/usr/bin/env"], folder);
      const printed = execFileSync(start.file, start.args, { cwd: folder, env: run.env, encoding: "utf8" });
      await run.close();
      expect(printed.split("\n")).toEqual(expect.arrayContaining(["PATH=/usr/bin:/bin:/opt/found", "JAVA_HOME=/opt/java", "HTTPS_PROXY=http://proxy.example:3128"]));
      expect(planted.leaked(printed)).toEqual([]);
      expect(planted.leaked(JSON.stringify(run.env))).toEqual([]);
    } finally {
      planted.restore();
    }
  });
});
