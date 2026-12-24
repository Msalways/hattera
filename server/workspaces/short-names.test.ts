// A folder that reaches Hattera by its Windows short name, or by the long
// one while the short one is stored, is the same folder. The real lookups
// run as on Windows: with the short name the system gave the folder, or
// where it gives none, a link that plays it, which the plain realpath keeps
// and the native one writes out.
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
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

/** The short name Windows itself gave the folder, or null where there is
 * none: another system, or a volume with short names turned off. */
function systemShortName(folder: string): string | null {
  if (process.platform !== "win32") return null;
  // `%~sI` is the path in short names; the line goes to cmd as it is.
  const asked = spawnSync("cmd.exe", ["/d", "/s", "/c", `"for %I in ("${folder}") do @echo %~sI"`], { encoding: "utf8", windowsVerbatimArguments: true });
  if (asked.status !== 0 || !asked.stdout.trim()) throw new Error(`Windows did not name the folder: ${asked.error?.message ?? asked.stderr}`);
  const short = asked.stdout.trim();
  return basename(short).toLowerCase() === basename(folder).toLowerCase() ? null : short;
}

function names() {
  const root = temp("omb-short-names-");
  const long = join(root, "a-long-folder-name");
  mkdirSync(join(long, "place"), { recursive: true });
  let short = systemShortName(long);
  if (short === null) {
    short = join(root, "stand-in");
    symlinkSync(long, short);
  }
  expect(short).not.toBe(long);
  expect(realpathSync.native(short)).toBe(realpathSync.native(long));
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
