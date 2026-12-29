// What the screens ask about routines besides the list and its changes:
// POST /api/routines/preview (the next times of a schedule not saved yet),
// POST /api/routines/looked (the person has seen what a bot made by itself),
// POST /api/routines/switch-off-archived (what archived bots still have on),
// GET /api/routines/starts (what an app here can start a routine with), POST
// /api/routines/past (what such a start would have seen lately), GET /api/routines/:id/versions (the earlier ones) and GET
// /api/routines/:id/events (what became of what happened in its app). The
// contracts are in shared/api/routines.ts; who may see the routine itself is
// settled before any route runs (pathSubject, server/bot-visibility.ts).
import { routineVisible, type VisibleSet } from "../bot-visibility.ts";
import type { OfferedRead } from "../../shared/routine-reads.ts";
import { readAppStart, type AppStart, type OfferedStart, type RoutineEventRow } from "../../shared/routine-starts.ts";
import type { StartPast } from "../../shared/routine-tryout.ts";
import type { RequestAuth } from "../request-auth.ts";
import { previewRoutineTimes, type RoutineManager } from "../routines.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface RoutineRouteDeps {
  routines(): Pick<RoutineManager, "markLooked" | "pastVersions">;
  /** The latest events of a routine that starts from an app, and when a look
   * last found more than it could read. */
  events(routineId: string): { events: RoutineEventRow[]; missedAt?: number };
  /** The starts there are now, over every app that can be watched. */
  starts(): Promise<OfferedStart[]>;
  past(start: AppStart): Promise<StartPast>;
  /** What Hattera can read for a run now, over every app. */
  reads(): Promise<OfferedRead[]>;
  visibleFor(auth: RequestAuth): VisibleSet;
  /** Switches off the routines and webhooks of archived bots. Only for who
   * sees every bot (server/request-auth.ts). */
  switchOffArchived(): void;
}

const EVENTS = /^\/api\/routines\/([\w-]+)\/events$/;
const VERSIONS = /^\/api\/routines\/([\w-]+)\/versions$/;

export function createRoutineRoutes(deps: RoutineRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    // Worked out here, since a routine runs in this computer's time zone.
    if (path === "/api/routines/preview" && method === "POST") {
      return json(res, 200, previewRoutineTimes((await readBody(req))?.schedule, Date.now()));
    }
    // These three ask an app through its connection, so they are not in
    // CLIENT_ALLOW (request-auth.ts): only someone with all rights here asks.
    if (path === "/api/routines/starts" && method === "GET") return json(res, 200, { starts: await deps.starts() });
    if (path === "/api/routines/reads" && method === "GET") return json(res, 200, { reads: await deps.reads() });
    if (path === "/api/routines/past" && method === "POST") {
      const given: unknown = (await readBody(req))?.start;
      try {
        return json(res, 200, await deps.past(readAppStart((given && typeof given === "object" ? given : {}) as Record<string, unknown>, 0)));
      } catch (error) { return json(res, 400, { error: (error as Error).message }); }
    }
    if (path === "/api/routines/looked" && method === "POST") {
      const ids: unknown = (await readBody(req))?.ids;
      const shown = Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
      const visible = deps.visibleFor(auth);
      deps.routines().markLooked(shown, (routine) => routineVisible(routine, visible));
      return json(res, 200, { ok: true });
    }
    if (path === "/api/routines/switch-off-archived" && method === "POST") {
      deps.switchOffArchived();
      return json(res, 200, { ok: true });
    }
    const ofEvents = method === "GET" ? EVENTS.exec(path)?.[1] : undefined;
    if (ofEvents) return json(res, 200, deps.events(ofEvents));
    const id = method === "GET" ? VERSIONS.exec(path)?.[1] : undefined;
    if (!id) return PASS;
    const versions = deps.routines().pastVersions(id);
    if (!versions) return json(res, 404, { error: "no such routine" });
    // An earlier version may have been for a bot or a room this person cannot see.
    const visible = deps.visibleFor(auth);
    return json(res, 200, { versions: versions.filter(({ version }) => routineVisible(version.who, visible)) });
  };
}
