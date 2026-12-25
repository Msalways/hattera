// The container image's entry point (Dockerfile, deploy/podman/Containerfile).
// It runs the server (index.js beside it) and starts it again when the server
// asks to (server/restart.ts: after a copied workspace commits, or after an
// internal error), so the container never exits for that. A Caddy
// sharing its network (compose `network_mode: service:omb`) is cut off when
// the container restarts, until `docker compose up -d`; this keeps it served.
// SIGTERM and SIGINT are passed on, and the launcher exits with the server's
// own code, but never with one that asks to be started again: that is for the
// server to say to its launcher, not for a launcher to say to the next one.
import "../shared/product-compat.mjs";
import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GAVE_UP_EXIT_CODE, gaveUpRestarting, restarting, restartPolicy, restartReason } from "./restart.ts";

export function superviseServer(start: () => ChildProcess, options: { signals?: Pick<NodeJS.Process, "on" | "off">; now?: () => number } = {}): Promise<number> {
  const signals = options.signals ?? process, now = options.now ?? Date.now;
  return new Promise((done) => {
    let child: ChildProcess, stopping = false;
    let waiting: ReturnType<typeof setTimeout> | undefined;
    const policy = restartPolicy(now);
    const pass = (signal: NodeJS.Signals) => () => {
      stopping = true;
      if (!waiting) { child.kill(signal); return; }
      clearTimeout(waiting);
      finish(0);
    };
    const onTerm = pass("SIGTERM"), onInt = pass("SIGINT");
    const finish = (code: number) => { signals.off("SIGTERM", onTerm); signals.off("SIGINT", onInt); done(code); };
    const run = () => {
      child = start();
      child.once("error", () => finish(1));
      child.once("exit", (code, signal) => {
        const reason = restartReason(code);
        if (reason && policy.again(code, stopping)) {
          console.log(restarting(reason, policy.pauseMs()));
          if (policy.pauseMs()) waiting = setTimeout(() => { waiting = undefined; run(); }, policy.pauseMs());
          else run();
          return;
        }
        if (reason) {
          if (!stopping) console.error(gaveUpRestarting(reason, "The error is in the output above."));
          finish(stopping ? 0 : GAVE_UP_EXIT_CODE);
          return;
        }
        finish(code ?? (stopping && (signal === "SIGTERM" || signal === "SIGINT") ? 0 : 1));
      });
    };
    signals.on("SIGTERM", onTerm);
    signals.on("SIGINT", onInt);
    run();
  });
}

/** Run as the process's entry (`node dist-server/server-launcher.js`), not
 * imported. Node names the entry by its real path, so compare real paths: a
 * temporary folder on macOS is reached through a link. */
function isEntry(): boolean {
  try { return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]!))).href; } catch { return false; }
}

if (isEntry()) {
  const server = join(dirname(fileURLToPath(import.meta.url)), "index.js");
  void superviseServer(() => spawn(process.execPath, [server], { stdio: "inherit" })).then((code) => { process.exitCode = code; });
}
