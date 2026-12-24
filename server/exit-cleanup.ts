// Paths this process made for its own short-lived use (a private temp folder,
// a socket file) and must not leave behind when it ends.
//
// The owner removes each one as soon as it is done with it. When the process
// ends first (a graceful shutdown mid-turn calls process.exit; see
// gracefulShutdown in server/runtime.ts), the "exit" handler removes whatever
// is still listed. Some of these hold live credentials, an MCP config for
// one, so this is not only about disk space. A SIGKILL runs no handler at all;
// nothing in a process can cover that.
import { rmSync } from "node:fs";

const pending = new Set<string>();
let hooked = false;

function removeAll(): void {
  for (const path of pending) {
    try { rmSync(path, { recursive: true, force: true }); } catch { /* left for the OS */ }
  }
  pending.clear();
}

/** Remove `path` when this process exits, unless `release` is called first. */
export function removeAtExit(path: string): void {
  pending.add(path);
  if (!hooked) {
    hooked = true;
    process.once("exit", removeAll);
  }
}

/** The owner removed `path` itself (or handed it on): exit leaves it alone. */
export function release(path: string): void {
  pending.delete(path);
}

/** What exit would remove now, for tests. */
export function pendingAtExit(): readonly string[] {
  return [...pending];
}
