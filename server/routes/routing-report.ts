// GET /api/routing/report?since=&until= (P1-25): the routing report over a
// window (room turn prompt size per thread kind included, M1b-C),
// read-only, from the live hattera.db and the usage ledger. The computation
// is server/routing/report.ts, the same one scripts/measure-routing.ts
// prints. Without `since` the window starts at
// the routing spine's first boot; without `until` it ends now.
//
// GET and PUT /api/routing/review-sampling { rate }: the share of low-risk
// lasting results Hattera reviews anyway (D6, sampling.ts), from 0 (never)
// to 1, 1 in 10 by default; the report shows what those reviews found. A
// change applies to runs that settle after it; a decision already taken is
// kept.
//
// Like the other routing routes it is the owner's: the session must hold the
// admin scope, and a request that carries a bot's turn capability is refused
// with 403 whatever scope its loopback origin gives it. It answers only
// while the routing spine is on (features.routingSpine).
import type { IncomingMessage } from "node:http";
import type { DatabaseSync } from "node:sqlite";

import { computeRoutingReport, parseReportTime, readHdbRecords, reportWindow } from "../routing/report.ts";
import { isSampleRate, readSampleRate, writeSampleRate } from "../routing/sampling.ts";
import type { UsageRow } from "../usage-ledger.ts";
import type { ReviewSamplingResponse, RoutingReportResponse } from "../../shared/routing.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface RoutingReportDeps {
  /** The spine's database, or null while the spine is off. */
  spine(): { hdb: { db: DatabaseSync } } | null;
  /** Usage rows booked inside the range. */
  usage(range: { from: Date; to: Date }): UsageRow[];
  /** The bots marked Chief of Staff: the lead until the owner binds the
   * lead role. */
  chiefBotIds(): string[];
  /** The request carries a bot's turn capability. */
  fromBot(req: IncomingMessage): boolean;
  now?: () => number;
}

const PATH = "/api/routing/report";
const SAMPLING_PATH = "/api/routing/review-sampling";
const SPINE_OFF = "The routing spine is off. Turn on features.routingSpine in config.json and restart Hattera to see the routing report.";
const USAGE = "since and until take a date or time (2026-12-01, 2026-12-01T09:00:00Z) or milliseconds since 1970.";

export function createRoutingReportRoutes(deps: RoutingReportDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    if (path === SAMPLING_PATH && (method === "GET" || method === "PUT")) {
      res.setHeader("cache-control", "no-store");
      if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
        return json(res, 403, { error: "Only the owner can read or set the low-risk review sample, from Settings or with an administrator session." });
      }
      const spine = deps.spine();
      if (!spine) return json(res, 409, { error: SPINE_OFF });
      if (method === "PUT") {
        const body = await readBody(req, 4 * 1024).catch(() => undefined) as { rate?: unknown } | undefined;
        const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : null;
        if (!keys || keys.length !== 1 || !isSampleRate(body!.rate)) {
          return json(res, 400, { error: "Send { rate }: the share of low-risk results that left a change to review anyway, from 0 (never) to 1 (every one); 0.1 is 1 in 10." });
        }
        writeSampleRate(spine.hdb.db, body!.rate);
      }
      const answer: ReviewSamplingResponse = { rate: readSampleRate(spine.hdb.db) };
      return json(res, 200, answer);
    }
    if (path !== PATH || method !== "GET") return PASS;
    res.setHeader("cache-control", "no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
      return json(res, 403, { error: "Only the owner can read the routing report, from Settings or with an administrator session." });
    }
    const spine = deps.spine();
    if (!spine) return json(res, 409, { error: SPINE_OFF });
    const given: { since?: number; until?: number } = {};
    for (const [name, value] of url.searchParams) {
      if (name !== "since" && name !== "until") return json(res, 400, { error: `Unknown parameter ${name}. ${USAGE}` });
      const at = parseReportTime(value);
      if (at === null) return json(res, 400, { error: `${name} is not a date: "${value}". ${USAGE}` });
      given[name] = at;
    }
    const records = readHdbRecords(spine.hdb.db, { chiefBotIds: deps.chiefBotIds() });
    const window = reportWindow(given, records.firstBootAt, (deps.now ?? Date.now)());
    if (window.since !== null && window.since > window.until) return json(res, 400, { error: "since is after until." });
    const usage = deps.usage({ from: new Date(window.since ?? window.until), to: new Date(window.until) });
    const body: RoutingReportResponse = computeRoutingReport(records, usage, window);
    return json(res, 200, body);
  };
}
