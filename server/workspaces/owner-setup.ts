// The setup command of a new work copy when the project wants no sandbox.
// The command comes from the commit the work copy starts at, a file a bot can
// write, so it gets what a check gets (checks.ts) and nothing more: it is
// started through the owner's login shell, with the allow-listed environment
// and the commit identity.
//
// The login shell adds what the owner's profile exports: PATH, and everything
// else in it, a token too. That is the owner's to say, and a check gets the
// same. It differs from the environment Hattera was started with: from the
// Finder that never had what .zprofile exports, and from a terminal it had
// more.
//
// Never with this server's own environment, nor a copy of it with names taken
// out: it holds the owner's saved provider keys (../child-env.ts).
import { MAX_OUTPUT_BYTES, runOne, type Launch } from "./checks.ts";
import { identityEnv } from "./git.ts";
import type { SetupRun } from "./sandboxed-setup.ts";

/** Why the setup failed, or null. */
export type OwnerSetup = (setup: Pick<SetupRun, "path" | "command" | "identity" | "timeoutMs">) => Promise<string | null>;

/** The end of the output a failure is told with. */
const TOLD = 400;

export function createOwnerSetup(deps: { env(): NodeJS.ProcessEnv; launch: Launch }): OwnerSetup {
  return async ({ path, command, identity, timeoutMs }) => {
    const ran = await runOne(deps.launch, command, path, identityEnv(identity, deps.env()), { leftMs: timeoutMs, limitMs: timeoutMs }, MAX_OUTPUT_BYTES, Date.now);
    if (ran.exitCode === 0) return null;
    return `setup ${command.join(" ")} failed: ${ran.output.toString("utf8").trim().slice(-TOLD) || `exit ${ran.exitCode}`}`;
  };
}
