// How a connection's helper process (child.ts) is started: by supervisor.ts,
// and by the packaged smoke, which proves with it that the built copy runs.
import { fork, type ChildProcess } from "node:child_process";

import { NETWORK, childEnv } from "../child-env.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";

/** A helper never builds what is in an answer (mcp-message-text.ts), so it
 * needs a few times what ANSWERS_BYTES in child.ts lets it hold as text. */
const MEMORY_MB = 1_024;

/** What the helper needs to reach the internet the way the person's other
 * tools do: their proxy and certificates (NETWORK). Node's own proxy mode is
 * for https:// only: on Node 24 a plain http:// request sent through it hangs,
 * so the helper sends that one to the proxy itself (plainHttpProxyFetch). It
 * does not exempt this computer, so the exemption is added; Node matches an
 * IPv6 host in brackets. The same as networkEnv in mcp-gate-config.ts. */
function proxyMode(url: string): Record<string, string> {
  if (new URL(url).protocol !== "https:") return { NODE_USE_ENV_PROXY: "0" };
  if (!process.env.HTTPS_PROXY && !process.env.https_proxy && !process.env.HTTP_PROXY && !process.env.http_proxy) return {};
  const direct = [process.env.no_proxy, process.env.NO_PROXY, "localhost,127.0.0.1,::1,[::1]"].filter(Boolean).join(",");
  return { NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY || "1", NO_PROXY: direct, no_proxy: direct };
}

/** Forks a helper for an app at `url`. The address itself is not handed over
 * here: it only decides how the network is reached. `probe` is for a check of
 * a built copy: which one, where it runs, and that its errors are caught. */
export function forkConnectionChild(url: string, probe?: { entry: string; cwd: string }): ChildProcess {
  const entry = probe?.entry ?? SPAWNED_PROXIES.connection;
  return fork(entry, [], {
    ...(probe ? { cwd: probe.cwd } : {}),
    execPath: process.execPath,
    // Not the server's own flags; type stripping only for a .ts entry (dev).
    execArgv: [`--max-old-space-size=${MEMORY_MB}`, ...(entry.endsWith(".ts") ? ["--experimental-strip-types", "--no-warnings"] : [])],
    // In the desktop app process.execPath is Electron.
    env: childEnv({ pass: NETWORK, set: { ...proxyMode(url), ELECTRON_RUN_AS_NODE: "1" } }),
    serialization: "advanced",
    stdio: ["ignore", "ignore", probe ? "pipe" : "inherit", "ipc"],
  });
}
