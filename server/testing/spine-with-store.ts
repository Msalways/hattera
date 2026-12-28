// The routing spine with its store, as the runtime puts them together at boot
// and at exit, for tests that need a spine and not the split.
import { closeStore, openStore, type Store } from "../hdb/store.ts";
import { startRoutingSpine as startSpine, stopRoutingSpine as stopSpine, type RoutingSpine } from "../routing/spine.ts";

export function startRoutingSpine(options: Omit<Parameters<typeof startSpine>[0], "store"> & Omit<Parameters<typeof openStore>[0], "dataDir" | "now">): RoutingSpine {
  const { appVersion, timerAlarm, orphanGraceMs, processControl, ...spine } = options;
  let store: Store | null = null;
  try {
    store = openStore({ dataDir: options.dataDir, appVersion, ...(options.now ? { now: options.now } : {}), ...(timerAlarm ? { timerAlarm } : {}),
      ...(orphanGraceMs === undefined ? {} : { orphanGraceMs }), ...(processControl ? { processControl } : {}) });
  } catch {
    // The spine says why it did not start.
  }
  return startSpine({ ...spine, store });
}

export function stopRoutingSpine(): void {
  stopSpine();
  closeStore();
}
