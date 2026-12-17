// GET /api/routing/runs: the owner reads runs, compact (phase 1 follow-up
// for P1-20). Answers only while the routing spine is on
// (features.routingSpine). Like the other routing routes it is the owner's:
// the session must hold the admin scope, and a request that carries a bot's
// turn capability is refused with 403 whatever scope its loopback origin
// gives it.
//
// The actual model is what the engine reported, or null with source
// `unknown`; it is never filled in from the requested selection. Tokens are
// summed from the usage rows booked to the run (P1-06), so they survive a
// restart.
import type { IncomingMessage } from "node:http";

import type { RouteDecision } from "../routing/route-decisions.ts";
import type { Run, RunFilter, RunStore } from "../routing/runs.ts";
import type { UsageRow } from "../usage-ledger.ts";
import { RUN_STATUSES, type RunStatusView, type RunsResponse, type RunView } from "../../shared/routing.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface RoutingRunsDeps {
  /** The spine's stores, or null while the spine is off. */
  spine(): { runs: RunStore; routeDecisions: { get(id: string): RouteDecision | null } } | null;
  /** Usage rows booked inside the range. */
  usage(range: { from: Date; to: Date }): ReadonlyArray<Pick<UsageRow, "runId" | "input" | "output">>;
  /** The request carries a bot's turn capability. */
  fromBot(req: IncomingMessage): boolean;
}

const PATH = "/api/routing/runs";
const SPINE_OFF = "The routing spine is off. Turn on features.routingSpine in config.json and restart Hattera to see runs.";
const FILTERS: Record<string, "status" | "botId" | "roleId" | "rootRunId"> = { status: "status", bot: "botId", role: "roleId", root: "rootRunId" };
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const USAGE = `Filter with status (${RUN_STATUSES.join(", ")}), bot, role or root, and limit (1 to ${MAX_LIMIT}).`;

type Query = { filter: RunFilter; limit: number };

function parseQuery(url: URL): Query | string {
  const filter: RunFilter = {};
  let limit = DEFAULT_LIMIT;
  for (const [name, value] of url.searchParams) {
    if (name === "limit") {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) return `limit must be an integer from 1 to ${MAX_LIMIT}.`;
      limit = parsed;
      continue;
    }
    const key = FILTERS[name];
    if (!key) return `Unknown filter ${name}. ${USAGE}`;
    if (!value) return `${name} needs a value. ${USAGE}`;
    if (key === "status") {
      if (!RUN_STATUSES.includes(value as RunStatusView)) return `Unknown status ${value}. ${USAGE}`;
      filter.status = value as RunStatusView;
    } else {
      filter[key] = value;
    }
  }
  return { filter, limit };
}

function tokensByRun(rows: ReadonlyArray<Pick<UsageRow, "runId" | "input" | "output">>, wanted: ReadonlySet<string>): Map<string, { input: number; output: number }> {
  const sums = new Map<string, { input: number; output: number }>();
  for (const row of rows) {
    if (!row.runId || !wanted.has(row.runId)) continue;
    const sum = sums.get(row.runId) ?? { input: 0, output: 0 };
    sums.set(row.runId, { input: sum.input + row.input, output: sum.output + row.output });
  }
  return sums;
}

function view(run: Run, decision: RouteDecision | null, firstReason: string | null, tokens: { input: number; output: number } | null): RunView {
  const { frozen: _frozen, ...requested } = run.requested;
  return {
    id: run.id,
    rootRunId: run.rootRunId,
    parentRunId: run.parentRunId,
    previousRunId: run.previousRunId,
    kind: run.kind,
    botId: run.botId,
    roleId: run.roleId,
    requested,
    actualModel: run.actualModel,
    actualSource: run.actualSource,
    selectionSource: run.selectionSource,
    chosenBy: decision?.chosenBy ?? null,
    routeReason: decision?.reason ?? firstReason,
    status: run.status,
    waitKind: run.waitKind,
    failureClass: run.failureClass,
    resultReady: run.result !== null,
    tokens,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

export function createRoutingRunsRoutes(deps: RoutingRunsDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json }) => {
    if (path !== PATH || method !== "GET") return PASS;
    res.setHeader("cache-control", "no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
      return json(res, 403, { error: "Only the owner can read runs, from Settings or with an administrator session." });
    }
    const spine = deps.spine();
    if (!spine) return json(res, 409, { error: SPINE_OFF });
    const query = parseQuery(url);
    if (typeof query === "string") return json(res, 400, { error: query });
    const runs = spine.runs.list(query.filter).reverse().slice(0, query.limit);
    const oldest = runs.reduce((min, run) => Math.min(min, run.createdAt), Date.now());
    const tokens = runs.length ? tokensByRun(deps.usage({ from: new Date(oldest), to: new Date() }), new Set(runs.map((run) => run.id))) : new Map();
    const body: RunsResponse = {
      runs: runs.map((run) => view(
        run,
        run.routeDecisionId ? spine.routeDecisions.get(run.routeDecisionId) : null,
        spine.runs.transitions(run.id)[0]?.reason ?? null,
        tokens.get(run.id) ?? null,
      )),
    };
    return json(res, 200, body);
  };
}
