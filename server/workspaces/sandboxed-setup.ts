// The setup command of a new work copy, run in the project's sandbox
// (sandbox.ts). The command comes from the commit the work copy starts at,
// and what it installs runs code of its own, so it is confined as the checks
// are, and started as they are, with the terminal's allowlisted environment
// instead of Hattera's own, which holds its keys. Its network is the component's choice: none, or open. A list of
// hosts it may reach would need a proxy that filters; there is none yet.
import type { ProjectComponentView } from "../../shared/projects.ts";
import { MAX_OUTPUT_BYTES, runOne } from "./checks.ts";
import { identityEnv, type GitIdentity } from "./git.ts";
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

export function createSandboxedSetup(deps: { sandbox: Pick<Sandbox, "open">; env(): NodeJS.ProcessEnv }): SandboxedSetup {
  return async ({ path, command, component, identity, timeoutMs }) => {
    const box = await deps.sandbox.open({ folder: path, project: component.path === null ? null : { folder: component.path, gitDirName: component.gitDirName }, readable: component.sandbox.readable, network: component.sandbox.setupNetwork === "open" ? "open" : "local",
      env: identityEnv(identity, deps.env()), fills: true });
    try {
      const ran = await runOne((argv) => box.start(argv, path), command, path, box.env,
        { leftMs: timeoutMs, limitMs: timeoutMs }, MAX_OUTPUT_BYTES, Date.now, true);
      // What it left running is ended; its files are what it was run for.
      await box.ended();
      if (ran.exitCode === 0) return null;
      const output = ran.output.toString("utf8");
      const said = [output.trim().slice(-TOLD) || `exit ${ran.exitCode}`, ...refusals(output).map((what) => `the sandbox refused: ${what}`)].join("; ");
      return `setup ${command.join(" ")} failed in the sandbox (${component.sandbox.setupNetwork === "open" ? "open network" : "no network"}): ${said}`;
    } finally {
      await box.close();
    }
  };
}
