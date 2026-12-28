// What a project's commands start with through the wiring the server uses: the
// routing spine itself, as the runtime starts it, and this process's own
// environment with secrets planted in it. Not a server: the spine opens a
// database and no port. The login shell is this account's own, with the test's
// throwaway HOME, so it reads no profile of the owner's.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RoutingSpine } from "../routing/spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import { plantSecrets } from "../testing/planted-env.ts";
import { fixtureRepo, OWNER, setGates } from "../testing/workspace-fixture.ts";

let planted: ReturnType<typeof plantSecrets> | null = null;
let spine: RoutingSpine | null = null;
afterEach(() => {
  vi.unstubAllEnvs();
  planted?.restore();
  planted = null;
  if (spine) stopRoutingSpine();
  spine = null;
});

/** A project of the real spine whose setup and test print their environment. */
async function project(platform = process.platform) {
  const file = platform === "win32" ? "set > printed-env" : "/usr/bin/env > printed-env";
  const command = platform === "win32" ? ["cmd.exe", "/d", "/s", "/c", file] : ["/bin/sh", "-c", file];
  const made = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-project-commands-")), appVersion: "9.9.9" });
  spine = made;
  const { projects, gitKind, checks } = made;
  const registered = await projects.register({ name: "fixture", components: [{ componentId: "app", path: fixtureRepo({ setup: command }), gitDirName: ".pgit", defaultBranch: "main", commitIdentity: OWNER }] });
  await setGates(projects, registered.id, "app", [{ kind: "test", cmd: command, cwdRel: "" }]);
  const workspace = await gitKind.create({ projectId: registered.id, componentId: "app", purpose: "slice", branch: "hattera/env" });
  const printed = () => readFileSync(join(gitKind.pathOf(workspace.id), "printed-env"), "utf8");
  return { workspace, printed, check: () => checks.run({ workspaceId: workspace.id, runId: null }) };
}

describe("a project's commands, wired as the server wires them", () => {
  it("get none of the keys this process holds: a setup, then a check", async () => {
    planted = plantSecrets();
    const { workspace, printed, check } = await project();
    expect(workspace).toMatchObject({ state: "ready" });
    const setup = printed();
    expect(setup).toContain(OWNER.email);
    expect(planted.leaked(setup)).toEqual([]);
    expect((await check())[0]).toMatchObject({ outcome: "passed" });
    expect(planted.leaked(printed())).toEqual([]);
  });

  it("get the owner's proxy, certificates and tool homes, and still no key", async () => {
    // As a container or a service has them, with no login profile to say so.
    const wanted = { HTTPS_PROXY: "http://proxy.example:3128", SSL_CERT_FILE: "/etc/company.pem", NODE_USE_SYSTEM_CA: "0", VOLTA_HOME: "/opt/volta", JAVA_HOME: "/opt/java", NPM_CONFIG_PREFIX: "/opt/npm" };
    for (const [name, value] of Object.entries(wanted)) vi.stubEnv(name, value);
    vi.stubEnv("NPM_TOKEN", "planted-npm-token");
    planted = plantSecrets();
    const { printed, check } = await project();
    for (const at of ["setup", "check"]) {
      if (at === "check") await check();
      const lines = printed().split(/\r?\n/);
      expect(lines, at).toEqual(expect.arrayContaining(Object.entries(wanted).map(([name, value]) => `${name}=${value}`)));
      expect(planted.leaked(printed()), at).toEqual([]);
      expect(printed(), at).not.toContain("planted-npm-token");
    }
  });

  it.skipIf(process.platform === "win32")("get the HOME Hattera runs with where that is not the account's, and what is kept there", async () => {
    // As a container has it, with its HOME on a mounted folder.
    const home = homedir();
    expect(home).not.toBe(userInfo().homedir);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".profile"), "FROM_THIS_HOME=yes\nexport FROM_THIS_HOME\n");
    writeFileSync(join(home, ".zprofile"), "FROM_THIS_HOME=yes\nexport FROM_THIS_HOME\n");
    const { printed, check } = await project();
    for (const at of ["setup", "check"]) {
      if (at === "check") await check();
      expect(printed(), at).toContain(`HOME=${home}\n`);
      // The login shell reads its profile there too, as in that container.
      expect(printed(), at).toContain("FROM_THIS_HOME=yes\n");
    }
  });
});
