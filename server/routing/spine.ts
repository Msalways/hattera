// The routing spine's process-wide handle: hattera.db and the records kept in
// it (runs). The server starts it at boot only when features.routingSpine is
// on (config.ts routingSpineEnabled) and stops it at exit; starting it runs
// the boot pass. While it is not started, currentRoutingSpine() is null and
// every hook is a no-op.
import { openHdb, type Hdb } from "../hdb/open.ts";
import { createRunStore, type RunStore } from "./runs.ts";

export interface RoutingSpine {
  readonly hdb: Hdb;
  readonly runs: RunStore;
}

let current: RoutingSpine | null = null;

export function startRoutingSpine(options: { dataDir: string; appVersion: string }): RoutingSpine {
  if (current) throw new Error("The routing spine is already started.");
  const hdb = openHdb({ dataDir: options.dataDir, appVersion: options.appVersion });
  try {
    const runs = createRunStore(hdb);
    const interrupted = runs.interruptStale();
    if (interrupted.length) console.log(`[routing-spine] ${interrupted.length} run(s) left unfinished by an earlier boot marked interrupted`);
    current = { hdb, runs };
    return current;
  } catch (error) {
    hdb.close();
    throw error;
  }
}

export function currentRoutingSpine(): RoutingSpine | null {
  return current;
}

export function stopRoutingSpine(): void {
  const spine = current;
  current = null;
  spine?.hdb.close();
}
