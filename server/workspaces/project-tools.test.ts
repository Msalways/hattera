// Where a project's own commands find their tools: a setup and a check are
// started alike, through the owner's login shell, and also find what only
// Hattera's look into the interactive shell and the usual places found.
// A stand-in account and home; no server, and no profile of this computer's.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { childEnv } from "../child-env.ts";
import { projectToolPath, registerPathDir, resetPathCacheForTests, unregisterPathDir } from "../env-path.ts";
import type { Hdb } from "../hdb/open.ts";
import { plantSecrets } from "../testing/planted-env.ts";
import { setGates, temp, workspaceFixture } from "../testing/workspace-fixture.ts";
import { createBlobStore } from "./blobs.ts";
import { checksLaunch, createChecks } from "./checks.ts";
import { createOwnerSetup } from "./owner-setup.ts";

const opened: Hdb[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  resetPathCacheForTests();
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

function tool(folder: string, name: string, body: string): string {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return folder;
}
const found = (...folders: string[]) => {
  vi.stubEnv("PATH", [...folders, process.env.PATH].join(delimiter));
  resetPathCacheForTests();
};

describe.skipIf(process.platform === "win32")("a project's command", () => {
  // The second line is what Debian's /etc/profile does: PATH is set anew.
  const profile = (home: string, first: string) => writeFileSync(join(home, ".profile"), `PATH=${first}:/usr/bin:/bin\nexport PATH\n`);

  it.each(["/bin/sh", "/usr/bin/fish"])("is found on the PATH Hattera found, by a setup and by a check, with none of its keys (%s)", async (shell) => {
    const home = temp("omb-tools-home-");
    const own = tool(join(home, "own"), "which-one", "echo profile");
    profile(home, own);
    // Only the folder Hattera found has the tool; both have `which-one`.
    const nvm = tool(join(home, "nvm"), "only-found", "/usr/bin/env\nwhich-one\n/usr/bin/env > printed-env");
    tool(nvm, "which-one", "echo found");
    found(nvm);
    const planted = plantSecrets();
    try {
      const env = () => childEnv({ account: { username: "owner", homedir: home, shell } });
      // As routing/spine.ts wires them: one launch for both. A shell that does
      // not read the fixed script is not asked to: /bin/sh is.
      const launch = checksLaunch("linux", () => shell);
      expect(launch(["x"]).file).toBe("/bin/sh");
      const fixture = await workspaceFixture(opened, { setup: ["only-found"], ownerSetup: createOwnerSetup({ env, launch }) });
      await setGates(fixture.projects, fixture.projectId, "app", [{ kind: "test", cmd: ["only-found"], cwdRel: "" }]);
      const workspace = await fixture.gitKind.create({ projectId: fixture.projectId, componentId: "app", purpose: "slice", branch: "hattera/tools" });
      expect(workspace).toMatchObject({ state: "ready" });
      expect(planted.leaked(readFileSync(join(fixture.gitKind.pathOf(workspace.id), "printed-env"), "utf8"))).toEqual([]);

      const blobs = createBlobStore(fixture.hdb, join(temp("omb-blobs-"), "blobs"));
      const checks = createChecks({ db: fixture.hdb.db, workspaces: fixture.workspaces, projects: fixture.projects, blobs, pathOf: (id) => fixture.gitKind.pathOf(id), gitKind: fixture.gitKind, env: (id) => fixture.gitKind.processEnv(id, env()), launch });
      const [result] = await checks.run({ workspaceId: workspace.id, runId: null });
      expect(result).toMatchObject({ outcome: "passed" });
      const { blob_sha: sha } = fixture.hdb.db.prepare("SELECT blob_sha FROM evidence WHERE id = ?").get(result!.evidenceId) as { blob_sha: string };
      const printed = blobs.read(sha)!.toString("utf8");
      expect(planted.leaked(printed)).toEqual([]);
      // The copy the owner's profile picks still wins over the found one.
      expect(printed.trim().split("\n").at(-1)).toBe("profile");
    } finally {
      planted.restore();
    }
  });

  it("looks in no relative folder, no package runner's folder and none of Hattera's own", () => {
    const base = temp("omb-tools-path-");
    const good = tool(join(base, "good"), "t", "");
    const runner = tool(join(base, "project", "node_modules", ".bin"), "t", "");
    const app = tool(join(base, "app"), "t", "");
    registerPathDir(app, "ahead");
    try {
      found("node_modules/.bin", ".", runner, join(base, "gone"), good);
      const folders = projectToolPath().split(delimiter);
      expect(folders[0]).toBe(good);
      for (const folder of ["node_modules/.bin", ".", runner, app, join(base, "gone")]) expect(folders).not.toContain(folder);
    } finally {
      unregisterPathDir(app);
    }
  });
});
