// The routing spine's process-wide handle: hattera.db and the records kept in
// it. The server starts it at boot only when features.routingSpine is on
// (config.ts routingSpineEnabled) and stops it at exit. While it is not
// started, currentRoutingSpine() is null and every hook is a no-op.
import { openHdb, type Hdb } from "../hdb/open.ts";

export interface RoutingSpine {
  readonly hdb: Hdb;
}

let current: RoutingSpine | null = null;

export function startRoutingSpine(options: { dataDir: string; appVersion: string }): RoutingSpine {
  if (current) throw new Error("The routing spine is already started.");
  const hdb = openHdb({ dataDir: options.dataDir, appVersion: options.appVersion });
  current = { hdb };
  return current;
}

export function currentRoutingSpine(): RoutingSpine | null {
  return current;
}

export function stopRoutingSpine(): void {
  const spine = current;
  current = null;
  spine?.hdb.close();
}
