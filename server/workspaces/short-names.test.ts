// A folder that reaches Hattera by its Windows short name, or by the long
// one while the short one is stored, is the same folder. The real lookups
// run on a stand-in for Windows: a link plays the short name, which the
// plain realpath keeps and the native one writes out.
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { temp } from "../testing/workspace-fixture.ts";
import { componentAt, componentContaining } from "./chat-worktree.ts";
import { GIT_WORKTREE_KIND, workspaceProcessEnv } from "./git-kind.ts";
import type { PathSystem } from "./real-path.ts";

vi.mock("./real-path.ts", async (original) => {
  const module = await original<typeof import("./real-path.ts")>();
  const windows: PathSystem = { platform: "win32", real: (path) => path, native: (path) => realpathSync.native(path) };
  return { ...module, realPath: (path: string) => module.realPath(path, windows), canonicalPath: (path: string) => module.canonicalPath(path, windows),
    comparablePath: (path: string) => module.comparablePath(path, windows) };
});

function names() {
  const root = temp("omb-short-names-");
  const [long, short] = [join(root, "runneradmin"), join(root, "RUNNER~1")];
  mkdirSync(join(long, "place"), { recursive: true });
  symlinkSync(long, short);
  return [{ stored: short, given: long }, { stored: long, given: short }, { stored: short, given: short }];
}

describe("a folder under its short and its long name", () => {
  it("is found as the work copy an engine starts in, also in a folder that is not there yet", () => {
    const env = { PATH: "x" };
    for (const { stored, given } of names()) {
      const workspaces = { list: () => [{ id: "w", kind: GIT_WORKTREE_KIND, root: stored, pathRel: "place" }] } as never;
      const found = (cwd: string) => workspaceProcessEnv(workspaces, { processEnv: () => ({ IDENTITY: "owner" }) }, stored, cwd, env);
      for (const inside of [["place"], ["place", "src"], ["place", "src", "deep"]]) expect(found(join(given, ...inside))).toEqual({ IDENTITY: "owner" });
      for (const outside of [["placed"], ["other", "place"]]) expect(found(join(given, ...outside))).toBe(env);
    }
  });

  it("is found as a project's component, also from a folder inside it that is not there", () => {
    for (const { stored, given } of names()) {
      const projects = { list: () => [{ id: "p", components: [{ componentId: "app", path: join(stored, "place") }] }] } as never;
      const app = { projectId: "p", componentId: "app" };
      expect(componentAt(projects, join(given, "place"))).toEqual(app);
      for (const inside of [["place"], ["place", "inside"]]) expect(componentContaining(projects, join(given, ...inside))).toEqual(app);
      expect(componentContaining(projects, join(given, "elsewhere"))).toBeNull();
    }
  });
});
