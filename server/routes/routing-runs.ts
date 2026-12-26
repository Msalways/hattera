// GET /api/routing/runs: the owner reads runs, compact (phase 1 follow-up
// for P1-20). POST /api/routing/runs/:id/cancel: the owner cancels a run and
// the runs under it (P2-13). POST /api/routing/runs/:id/accept-review
// { reason }: the owner accepts the run's pending, blocked or unreviewed
// review, at any risk (assurance routing D5; the lead may only at normal
// risk): its open findings become accepted-open, the acceptance is
// recorded on the review chain, and integrate lets the run through.
// POST /api/routing/runs/:id/mark-wrong { reason }: the owner marks a
// delegated run's delivered result wrong (an escape, 0084; escapes.ts);
// DELETE on the same path takes the mark back. Answers only while the routing spine is on
// (features.routingSpine). Like the other routing routes it is the owner's:
// the session must hold the admin scope, and a request that carries a bot's
// turn capability is refused with 403 whatever scope its loopback origin
// gives it.
//
// The actual model is what the engine reported, or null with source
// `unknown`; it is never filled in from the requested selection. A run that
// asked for its program's own choice is shown as asking for the model the
// engine reported, since that choice names none. Tokens are
// summed from the usage rows booked to the run (P1-06), so they survive a
// restart.
import type { IncomingMessage } from "node:http";

import { askedFor, reportedBy } from "../routing/own-choice.ts";
import type { PoolStore } from "../routing/pool.ts";
import type { ChainStep } from "../routing/delegate.ts";
import { deliveredByRun, type MarkWrongOutcome } from "../routing/escapes.ts";
import type { ReviewChains } from "../routing/review-chain.ts";
import type { RouteDecision } from "../routing/route-decisions.ts";
import type { Run, RunFilter, RunStore } from "../routing/runs.ts";
import type { UsageRow } from "../usage-ledger.ts";
import type { RunCheckStates } from "../workspaces/check-gate.ts";
import type { CheckState } from "../../shared/check-state.ts";
import { isLevel, LEVELS, RUN_STATUSES, type Level, type RunStatusView, type RunsResponse, type RunView, type RunWork } from "../../shared/routing.ts";
import type { Hdb } from "../hdb/open.ts";
import { levelChangeOf, ownerLevelOf, type setOwnerLevel } from "../routing/work-so-far.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface RoutingRunsDeps {
  /** The spine's stores, or null while the spine is off. */
  spine(): { hdb: Pick<Hdb, "db">; runs: RunStore; routeDecisions: { get(id: string): RouteDecision | null }; chains?: Pick<ReviewChains, "stepOf">; checkStates?: Pick<RunCheckStates, "shown">; pool?: Pick<PoolStore, "isOwnChoice"> } | null;
  /** Usage rows booked inside the range. */
  usage(range: { from: Date; to: Date }): ReadonlyArray<Pick<UsageRow, "runId" | "input" | "output">>;
  /** The request carries a bot's turn capability. */
  fromBot(req: IncomingMessage): boolean;
  /** The owner says how hard the run's work is (work-so-far.ts), or takes it
   * back with null; null while the spine is off. */
  setLevel?(runId: string, level: Level | null): ReturnType<typeof setOwnerLevel> | null;
  /** Cancels the run and the runs under it (P2-13): what was stopped, or
   * null while the spine is off. */
  cancel(runId: string): { cancelled: Run[]; detached: Run[]; finishing: Run[] } | null;
  /** The owner's acceptance of the run's review (review-chain.ts
   * ownerAccept), or null while the spine is off. */
  acceptReview(runId: string, reason: string): { ok: true; chainId: string } | { ok: false; status: number; error: string } | null;
  /** The owner's mark of a delivered result as wrong, or with null its
   * undoing (escapes.ts markWrong); null while the spine is off. */
  markWrong?(runId: string, reason: string | null): MarkWrongOutcome | null;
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

function view(run: Run, decision: RouteDecision | null, firstReason: string | null, tokens: { input: number; output: number } | null, chainStep: ChainStep | null, checkState: CheckState | null, owner: Pick<RunWork, "ownerLevel" | "change">, isOwnChoice: PoolStore["isOwnChoice"]): RunView {
  const { frozen: _frozen, ...requested } = askedFor(run.requested, reportedBy(run), isOwnChoice);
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
    ...(checkState ? { checkState } : {}),
    delivered: deliveredByRun(run, chainStep),
    markedWrong: run.markedWrong,
    tokens,
    work: decision?.level ? { level: decision.level, said: decision.profile.level ?? null, reason: decision.profile.levelReason ?? null, why: decision.why, ...owner } : null,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

type Stores = NonNullable<ReturnType<RoutingRunsDeps["spine"]>>;

function viewOf(spine: Stores, run: Run, tokens: { input: number; output: number } | null): RunView {
  const decision = run.routeDecisionId ? spine.routeDecisions.get(run.routeDecisionId) : null;
  const step = spine.chains?.stepOf(run.id)?.step ?? null;
  const owner = decision?.level ? { ownerLevel: ownerLevelOf(spine, run), change: levelChangeOf(spine.runs, run, decision.level, step) } : { ownerLevel: null, change: null };
  return view(run, decision, spine.runs.transitions(run.id)[0]?.reason ?? null, tokens, step, spine.checkStates?.shown(run) ?? null, owner, spine.pool?.isOwnChoice ?? (() => false));
}

const CANCEL_PATH = /^\/api\/routing\/runs\/([0-9A-Za-z]{1,64})\/cancel$/;
const ACCEPT_PATH = /^\/api\/routing\/runs\/([0-9A-Za-z]{1,64})\/accept-review$/;
const WRONG_PATH = /^\/api\/routing\/runs\/([0-9A-Za-z]{1,64})\/mark-wrong$/;
const LEVEL_PATH = /^\/api\/routing\/runs\/([0-9A-Za-z]{1,64})\/level$/;
const MAX_REASON = 500;

export function createRoutingRunsRoutes(deps: RoutingRunsDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    const accept = method === "POST" ? ACCEPT_PATH.exec(path) : null;
    if (accept) {
      res.setHeader("cache-control", "no-store");
      if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
        return json(res, 403, { error: "Only the owner can accept a run's review, from Needs you or with an administrator session." });
      }
      const body = await readBody(req, 16 * 1024).catch(() => undefined) as { reason?: unknown } | undefined;
      const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
      if (!reason || reason.length > MAX_REASON || /[\r\n]/.test(reason)) {
        return json(res, 400, { error: `Send { reason }: one line of at most ${MAX_REASON} characters saying why you accept the review.` });
      }
      const accepted = deps.acceptReview(accept[1]!, reason);
      if (!accepted) return json(res, 409, { error: SPINE_OFF });
      if (!accepted.ok) return json(res, accepted.status, { error: accepted.error });
      return json(res, 200, { runId: accept[1]!, chainId: accepted.chainId, accepted: true });
    }
    const wrong = method === "POST" || method === "DELETE" ? WRONG_PATH.exec(path) : null;
    if (wrong) {
      res.setHeader("cache-control", "no-store");
      if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
        return json(res, 403, { error: "Only the owner can mark a delivered result wrong, from Settings or with an administrator session." });
      }
      let reason: string | null = null;
      if (method === "POST") {
        const body = await readBody(req, 16 * 1024).catch(() => undefined) as { reason?: unknown } | undefined;
        reason = typeof body?.reason === "string" ? body.reason.trim() : "";
        if (!reason || reason.length > MAX_REASON || /[\r\n]/.test(reason)) {
          return json(res, 400, { error: `Send { reason }: one line of at most ${MAX_REASON} characters saying what was wrong.` });
        }
      }
      const marked = deps.markWrong?.(wrong[1]!, reason) ?? null;
      if (!marked) return json(res, 409, { error: SPINE_OFF });
      if (!marked.ok) return json(res, marked.status, { error: marked.error });
      return json(res, 200, { runId: marked.run.id, markedWrong: marked.run.markedWrong });
    }
    const levelled = method === "POST" ? LEVEL_PATH.exec(path) : null;
    if (levelled) {
      // POST /api/routing/runs/:id/level: the owner says how hard the work is.
      // Before it starts its model is chosen again; after it ended the level
      // holds when it is handed out again.
      res.setHeader("cache-control", "no-store");
      if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
        return json(res, 403, { error: "Only the owner can set a run's level, from Settings or with an administrator session." });
      }
      const body = await readBody(req, 16 * 1024).catch(() => undefined) as { level?: unknown } | undefined;
      const level = body?.level;
      if (level !== null && !isLevel(level)) return json(res, 400, { error: `Send { level }: one of ${LEVELS.join(", ")}, or null to take it back.` });
      const spine = deps.spine();
      const set = deps.setLevel?.(levelled[1]!, level) ?? null;
      if (!spine || !set) return json(res, 409, { error: SPINE_OFF });
      if (!set.ok) return json(res, set.status, { error: set.error });
      const tokens = tokensByRun(deps.usage({ from: new Date(set.run.createdAt), to: new Date() }), new Set([set.run.id]));
      return json(res, 200, { run: viewOf(spine, set.run, tokens.get(set.run.id) ?? null) });
    }
    const cancel = method === "POST" ? CANCEL_PATH.exec(path) : null;
    if (cancel) {
      // POST /api/routing/runs/:id/cancel (P2-13): the owner stops a run and
      // the delegated work under it. A run that already ended is left as it
      // is: cancelling it again changes nothing.
      res.setHeader("cache-control", "no-store");
      if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
        return json(res, 403, { error: "Only the owner can cancel runs, from Settings or with an administrator session." });
      }
      const spine = deps.spine();
      if (!spine) return json(res, 409, { error: SPINE_OFF });
      const run = spine.runs.get(cancel[1]!);
      if (!run) return json(res, 404, { error: `There is no run ${cancel[1]}.` });
      const report = deps.cancel(run.id);
      if (!report) return json(res, 409, { error: SPINE_OFF });
      return json(res, 200, {
        runId: run.id,
        cancelled: report.cancelled.map((each) => each.id),
        detached: report.detached.map((each) => each.id),
        finishing: report.finishing.map((each) => each.id),
        ...(report.cancelled.length ? {} : { unchanged: `Run ${run.id} had already ended (${run.status}); nothing was cancelled.` }),
      });
    }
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
    const body: RunsResponse = { runs: runs.map((run) => viewOf(spine, run, tokens.get(run.id) ?? null)) };
    return json(res, 200, body);
  };
}
