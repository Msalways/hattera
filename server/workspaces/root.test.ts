// A3: where new worktrees go by default (outside Hattera's data folder), and
// where a workspace made before that keeps living.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hardStop } from "../lead-review/hard-stops.ts";
import { dataFolderGuard } from "../lead-review/data-folder.ts";
import { workspacePlaces } from "../routing/spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import { fixtureRepo, OWNER, temp } from "../testing/workspace-fixture.ts";
import { workspaceProcessEnv } from "./git-kind.ts";
import { defaultWorkspaceRoot, legacyWorkspaceRoot, workspaceFolder, workspaceRoot } from "./root.ts";

// On Windows the default roots are in this folder: never the machine's own.
beforeEach(() => {
  vi.stubEnv("LOCALAPPDATA", temp("omb-root-local-"));
});
afterEach(() => {
  stopRoutingSpine();
  vi.unstubAllEnvs();
});

/** The root of a workspace stored without one, before 0089. */
const rootBefore0089 = (dataDir: string) => (process.platform === "win32" ? join(process.env.LOCALAPPDATA!, "Hattera", "wt") : join(dataDir, "wt"));

describe("the default workspace root", () => {
  it("is ~/Hattera/worktrees for the product's own data folder, never inside it", () => {
    expect(defaultWorkspaceRoot("/Users/me/.hattera", "darwin", {}, "/Users/me")).toBe("/Users/me/Hattera/worktrees");
    expect(defaultWorkspaceRoot("/Users/me/.openmausbot", "darwin", {}, "/Users/me")).toBe("/Users/me/Hattera/worktrees");
    expect(defaultWorkspaceRoot("/home/me/.hattera", "linux", {}, "/home/me")).toBe("/home/me/Hattera/worktrees");
  });

  it("is beside an isolated data folder, so a rig never shares the owner's root", () => {
    expect(defaultWorkspaceRoot("/tmp/rig-1", "linux", {}, "/home/me")).toBe("/tmp/hattera-worktrees-rig-1");
    // A rig's data folder named like the product's, outside the home folder.
    expect(defaultWorkspaceRoot("/tmp/rig/.hattera", "linux", {}, "/home/me")).toBe("/tmp/rig/hattera-worktrees-hattera");
    const windows = { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" };
    expect(defaultWorkspaceRoot("D:\\rigs\\rig-1", "win32", windows, "C:\\Users\\me")).toBe("D:\\rigs\\hattera-worktrees-rig-1");
    expect(defaultWorkspaceRoot("D:\\rigs\\.hattera", "win32", windows, "C:\\Users\\me")).toBe("D:\\rigs\\hattera-worktrees-hattera");
  });

  it("keeps Windows' own folder, which is not in the data folder", () => {
    expect(defaultWorkspaceRoot("C:\\Users\\me\\.hattera", "win32", { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" }, "C:\\Users\\me")).toBe("C:\\Users\\me\\AppData\\Local\\Hattera\\wt");
    // The same folder, spelled in another case.
    expect(defaultWorkspaceRoot("c:\\users\\Me\\.hattera", "win32", { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" }, "C:\\Users\\me")).toBe("C:\\Users\\me\\AppData\\Local\\Hattera\\wt");
    expect(defaultWorkspaceRoot("C:\\Users\\me\\.hattera", "win32", {}, "C:\\Users\\me")).toBe("C:\\Users\\me\\Hattera\\worktrees");
  });

  it("takes the owner's configured root, absolute only", () => {
    expect(workspaceRoot("/Users/me/.hattera", "/Volumes/fast/wt", "darwin", {}, "/Users/me")).toBe("/Volumes/fast/wt");
    expect(() => workspaceRoot("/Users/me/.hattera", "relative", "darwin", {}, "/Users/me")).toThrow(/absolute/);
  });

  it("keeps a workspace made before stored roots under the root of that time", () => {
    expect(legacyWorkspaceRoot("/Users/me/.hattera", null, "darwin", {})).toBe("/Users/me/.hattera/wt");
    expect(legacyWorkspaceRoot("/Users/me/.hattera", "/Volumes/fast/wt", "darwin", {})).toBe("/Volumes/fast/wt");
    // On Windows every data folder had the one root, an isolated one too.
    expect(legacyWorkspaceRoot("D:\\rigs\\rig-1", null, "win32", { LOCALAPPDATA: "C:\\Local" })).toBe("C:\\Local\\Hattera\\wt");
    expect(legacyWorkspaceRoot("D:\\rigs\\rig-1", null, "win32", {})).toBe("D:\\rigs\\rig-1\\wt");
    expect(workspaceFolder({ root: null, pathRel: "p/w" }, "/Users/me/.hattera/wt")).toBe(join("/Users/me/.hattera/wt", "p", "w"));
    expect(workspaceFolder({ root: "/Users/me/Hattera/worktrees", pathRel: "p/w" }, "/Users/me/.hattera/wt")).toBe(join("/Users/me/Hattera/worktrees", "p", "w"));
  });

  it("names no folder a hard stop protects, so an edit in a workspace there reaches the lead", () => {
    const base = temp("omb-root-home-");
    const dataDir = join(base, ".hattera");
    mkdirSync(dataDir);
    const root = defaultWorkspaceRoot(dataDir, process.platform, {}, base);
    const file = join(root, "proj", "slice", "src", "app.ts");
    mkdirSync(join(root, "proj", "slice", "src"), { recursive: true });
    const dataFolders = dataFolderGuard({ dataFolders: [dataDir] });
    expect(hardStop({ tool: "Edit", summary: JSON.stringify({ file_path: file, old_string: "a", new_string: "b" }), paths: [file], dataFolders })).toBeNull();
    const cwd = join(root, "proj", "slice");
    const commit = `cd '${cwd}' && git add -A && git commit -m 'fix the parser'`;
    expect(hardStop({ tool: "Bash", summary: commit, command: commit, cwd, dataFolders })).toBeNull();
  });
});

describe("the spine's workspaces and the root", () => {
  async function setUp() {
    const dataDir = temp("omb-root-spine-");
    const spine = startRoutingSpine({ dataDir, appVersion: "9.9.9" });
    const project = await spine.projects.register({ name: "fixture", components: [{ componentId: "app", path: fixtureRepo({ setup: null }), gitDirName: ".pgit", defaultBranch: "main", commitIdentity: OWNER }] });
    return { dataDir, spine, project };
  }

  it("makes a new workspace under the new default root and stores that root", async () => {
    const { dataDir, spine, project } = await setUp();
    expect(spine.workspaceRoot).toBe(join(dirname(dataDir), `hattera-worktrees-${basename(dataDir)}`));
    const made = await spine.gitKind.create({ projectId: project.id, componentId: "app", purpose: "slice", branch: "hattera/a3", sliceKey: "a3" });
    expect(made.root).toBe(spine.workspaceRoot);
    expect(spine.gitKind.pathOf(made.id)).toBe(join(spine.workspaceRoot, project.id, made.id));
    expect(spine.gitKind.pathOf(made.id).startsWith(dataDir + sep)).toBe(false);
    // Git's empty hooks folder for Hattera's own git calls is in the data
    // folder, never under the worktree root a run can reach through a link.
    expect(existsSync(join(dataDir, "git-no-hooks"))).toBe(true);
    expect(readdirSync(spine.workspaceRoot)).toEqual([project.id]);
  });

  it("finds a workspace stored before 0089 under the root of that time, as before", async () => {
    const { dataDir, spine, project } = await setUp();
    const old = spine.workspaces.create({ projectId: project.id, componentId: "app", kind: "git_worktree", purpose: "slice", pathRel: `${project.id}/old-one`, branch: "v2/old" });
    const folder = join(rootBefore0089(dataDir), project.id, "old-one");
    expect(spine.gitKind.pathOf(old.id)).toBe(folder);
    // A process started in it still gets the component's commit identity.
    mkdirSync(join(folder, "src"), { recursive: true });
    const env = workspaceProcessEnv(spine.workspaces, spine.gitKind, legacyWorkspaceRoot(dataDir), join(folder, "src"), {});
    expect(env).toMatchObject({ GIT_CONFIG_COUNT: expect.any(String) });
  });
});

// A3: what the lead review's guard protects and frees, from the stored
// records only.
describe("the workspace places of a request", () => {
  it("frees only the requester's own live run's workspace, and protects every root and git folder", async () => {
    const dataDir = temp("omb-root-places-");
    const spine = startRoutingSpine({ dataDir, appVersion: "9.9.9" });
    const repo = fixtureRepo({ setup: null });
    const project = await spine.projects.register({ name: "fixture", components: [{ componentId: "app", path: repo, gitDirName: ".pgit", defaultBranch: "main", commitIdentity: OWNER }] });
    const mine = await spine.gitKind.create({ projectId: project.id, componentId: "app", purpose: "slice", branch: "hattera/mine", sliceKey: "mine" });
    const theirs = await spine.gitKind.create({ projectId: project.id, componentId: "app", purpose: "slice", branch: "hattera/theirs", sliceKey: "theirs" });
    const run = spine.runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead",
      roleId: "builder", botId: "bot-builder", threadId: "t-1", sessionKey: "s-1", workspaceId: mine.id });
    // Queued: not working yet, so nothing is its own.
    expect(workspacePlaces("t-1", "bot-builder")?.own).toEqual([]);
    spine.runs.transition(run.id, "running");
    const places = workspacePlaces("t-1", "bot-builder")!;
    expect(places.own).toEqual([spine.gitKind.pathOf(mine.id)]);
    expect(places.roots).toEqual([spine.workspaceRoot, rootBefore0089(dataDir)]);
    expect(places.gitPlaces).toEqual(expect.arrayContaining([join(repo, ".pgit"), join(spine.gitKind.pathOf(mine.id), ".git"), join(spine.gitKind.pathOf(theirs.id), ".git")]));
    // Another bot in that thread, or the worker in another thread: nothing.
    expect(workspacePlaces("t-1", "bot-other")?.own).toEqual([]);
    // A conversation's own worktree, when it is no delegated run.
    expect(workspacePlaces("t-chat", "bot-chat", theirs.id)?.own).toEqual([spine.gitKind.pathOf(theirs.id)]);
    expect(workspacePlaces("t-1", "bot-builder", theirs.id)?.own).toEqual([spine.gitKind.pathOf(mine.id)]);
  });
});
