// How a connection's helper process (child.ts) is started: by supervisor.ts,
// and by the packaged smoke, which proves with it that the built copy runs.
import { fork, type ChildProcess } from "node:child_process";

import { childEnv, DIRECT, NETWORK, TOOL_HOMES, TOOL_SETTINGS } from "../child-env.ts";
import { augmentedPath } from "../env-path.ts";
import { nodeProxyEnv } from "../proxy-env.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";

/** A helper never builds what is in an answer (mcp-message-text.ts), so it
 * needs a few times what ANSWERS_BYTES in child.ts lets it hold as text. */
const MEMORY_MB = 1_024;

/** Forks a helper for an app at `url`, or for one that is a program. Neither
 * the address nor the command is handed over here: the address only decides
 * how the network is reached. `probe` is for a check of a built copy: which
 * one, where it runs, and that its errors are caught. */
export function forkConnectionChild(url: string | undefined, probe?: { entry: string; cwd: string }): ChildProcess {
  const entry = probe?.entry ?? SPAWNED_PROXIES.connection;
  return fork(entry, [], {
    ...(probe ? { cwd: probe.cwd } : {}),
    execPath: process.execPath,
    // Not the server's own flags; type stripping only for a .ts entry (dev).
    execArgv: [`--max-old-space-size=${MEMORY_MB}`, ...(entry.endsWith(".ts") ? ["--experimental-strip-types", "--no-warnings"] : [])],
    // It reaches the internet the way the person's other tools do: through their
    // proxy and with their certificates (NETWORK). For a program it only needs
    // what the program is found by, and hands that on (program.ts). In the
    // desktop app process.execPath is Electron.
    env: url === undefined
      ? childEnv({ pass: [...DIRECT, ...TOOL_HOMES, ...TOOL_SETTINGS], set: { PATH: augmentedPath(), ELECTRON_RUN_AS_NODE: "1" } })
      : childEnv({ pass: NETWORK, set: { ...nodeProxyEnv(childEnv({ pass: NETWORK }), url), ELECTRON_RUN_AS_NODE: "1" } }),
    serialization: "advanced",
    stdio: ["ignore", "ignore", probe ? "pipe" : "inherit", "ipc"],
  });
}
