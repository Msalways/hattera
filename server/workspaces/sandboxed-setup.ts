// The setup command of a new work copy, run in the project's sandbox
// (sandbox.ts). The command comes from the commit the work copy starts at,
// and what it installs runs code of its own, so it is confined as the checks
// are, and started as they are, with the terminal's allowlisted environment
// instead of Hattera's own, which holds its keys. Its network is the component's choice: none, or open. A list of
// hosts it may reach would need a proxy that filters; there is none yet.
//
// The folders it fills that git ignores (installed packages, whatever a
// project calls them, and what the setup built) are noted: a check may read
// them and not change them.
import type { ProjectComponentView } from "../../shared/projects.ts";
import { MAX_OUTPUT_BYTES, runOne } from "./checks.ts";
import { identityEnv, runGit, type GitIdentity } from "./git.ts";
import { worktreeAdminDir } from "./git-kind.ts";
import { refusals } from "./sandbox-notes.ts";
import type { Sandbox } from "./sandbox.ts";

export interface SetupRun {
  path: string;
  command: readonly string[];
  component: ProjectComponentView;
  identity: GitIdentity;
  timeoutMs: number;
}
/** Why the setup failed, or null. Rejects when it could not be confined. */
export type SandboxedSetup = (setup: SetupRun) => Promise<string | null>;

/** The end of the output a failure is told with. */
const TOLD = 400;

/** The work copy's folders that git ignores as a whole, the outermost of each:
 * what a setup puts there is in no commit, and no clean check sees a change
 * in it. */
async function ignoredFolders(path: string): Promise<string[]> {
  const listed = await runGit(worktreeAdminDir(path), ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], { cwd: path, workTree: path, config: { "core.fsmonitor": "false" } });
  const folders = listed.split("\0").filter((name) => name.endsWith("/"));
  return folders.filter((name) => !folders.some((other) => other !== name && name.startsWith(other))).map((name) => name.slice(0, -1));
}

export function createSandboxedSetup(deps: { sandbox: Pick<Sandbox, "open" | "installed">; env(): NodeJS.ProcessEnv }): SandboxedSetup {
  return async ({ path, command, component, identity, timeoutMs }) => {
    const box = await deps.sandbox.open({ folder: path, project: component.path === null ? null : { folder: component.path, gitDirName: component.gitDirName }, readable: component.sandbox.readable, network: component.sandbox.setupNetwork === "open" ? "open" : "local",
      env: identityEnv(identity, deps.env()), fills: true });
    try {
      const had = new Set(await ignoredFolders(path));
      const ran = await runOne((argv) => box.start(argv, path), command, path, box.env,
        { leftMs: timeoutMs, limitMs: timeoutMs }, MAX_OUTPUT_BYTES, Date.now, true);
      // What it left running is ended; its files are what it was run for.
      await box.ended();
      if (ran.exitCode === 0) {
        deps.sandbox.installed(path, (await ignoredFolders(path)).filter((folder) => !had.has(folder)));
        return null;
      }
      const output = ran.output.toString("utf8");
      const said = [output.trim().slice(-TOLD) || `exit ${ran.exitCode}`, ...refusals(output).map((what) => `the sandbox refused: ${what}`)].join("; ");
      return `setup ${command.join(" ")} failed in the sandbox (${component.sandbox.setupNetwork === "open" ? "open network" : "no network"}): ${said}`;
    } finally {
      await box.close();
    }
  };
}
