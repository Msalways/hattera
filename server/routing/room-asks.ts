// The lead's ask in a room task thread (phase 1b, 1b-04; phase-1b-slices D2,
// D6).
//
// Rules:
// - With features.taskThreads on, only the room's lead (the bots bound to
//   the `lead` role) may call coordinate_bots into a thread that is not an
//   overview. Other bots ask nobody there.
// - Each asked bot is routed when the lead asks, with routeSelection
//   (delegate.ts): the bot's role, how hard the lead says the work is, its
//   optional selection and reason, and vendor neutrality against the lead's own selection. A
//   refusal goes back to the lead and nothing is enqueued.
// - The route decision is recorded and one append-only `room_asks` row is
//   written per asked bot, keyed by its room handoff node. The selection is
//   frozen there (invariant 2).
// - At dispatch the ask enters planRoomTurn as its LeadAsk: the owner's
//   override still wins (room-turns.ts). A selection no longer usable, or an
//   ask that cannot be read, fails the ask back to the lead with the reason.
//   The bot's default is never used instead.
// - An asked bot that is busy waits for a free slot in the capacity queue
//   (P2-12, queue.ts), in order and with no time cap; the 30-minute wait
//   and `capacity_wait_expired` are gone.
// - The lead may set the ask's task risk (risk.ts), with a reason for low
//   and high, as on delegate. It is kept on the ask's row and the run its
//   turn starts; `high` starts the work at hard at least.
// - The lead may mark the ask a fix of a delivered delegated run
//   (`related_run` with `fixes_related`, 0084): kept on the ask's row and
//   the run its turn starts, so the routing report counts that run as
//   escaped. A fix mark without the run, or a related_run without the mark
//   (a room ask has no other use for it), is refused.
// - The run an asked bot's turn starts is noted in `room_ask_runs`, in the
//   run's own transaction. `roundsRun` counts asks that reached a run: the
//   hook a discussion budget (1b-05) counts rounds with.
import type { DatabaseSync } from "node:sqlite";

import type { Level, PoolResponse, RolePolicy } from "../../shared/routing.ts";
import { entryOf, whyNotUsable } from "./usable.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import { difficultyOf, FIX_NEEDS_RELATED, routeSelection, type EngineFacts, type RouteRequesterInfo } from "./delegate.ts";
import { handoffRoleFor, routingRolesOf } from "./handoffs.ts";
import { leadLabel, type PickInput } from "./lead-routing.ts";
import { parseRiskAsk, type RiskAsk, type RunRisk } from "./risk.ts";
import type { Decision } from "./decisions.ts";
import type { RouteDecisionStore } from "./route-decisions.ts";
import type { RouteDecisionDraft, RouterWorld } from "./router.ts";
import type { LeadAsk } from "./room-turns.ts";
import { inTransaction } from "./transaction.ts";

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** How an ask's selection was made: the router's top candidate, or the
 * lead's own pick (with a reason when it is not the top). */
export type AskSelectionSource = "lead" | "router_top";

/** One asked bot's row. */
export interface RoomAsk {
  /** The bot's room handoff node. */
  nodeId: string;
  /** The coordinate_bots call this row belongs to: one ask, one round. */
  askId: string;
  groupId: string;
  threadId: string;
  botId: string;
  askedBy: string;
  selection: ModelSelection;
  selectionSource: AskSelectionSource;
  routeDecisionId: string | null;
  reason: string | null;
  /** The lead's risk for the ask; `normal` when it set none. */
  risk: RiskAsk;
  /** The delivered run the ask fixes (0084), or null. */
  fixesRunId: string | null;
  createdAt: number;
}

/** An ask to record; one with no risk is `normal`, one with no fix mark
 * fixes nothing. */
export type NewRoomAsk = Omit<RoomAsk, "routeDecisionId" | "createdAt" | "risk" | "fixesRunId"> & { risk?: RiskAsk; fixesRunId?: string };

export interface RoomAsks {
  /** Records the route decision, when the router made one, and the ask's
   * row in one transaction. */
  record(ask: NewRoomAsk, decision: RouteDecisionDraft | null): RoomAsk;
  get(nodeId: string): RoomAsk | null;
  /** The asked bot's room turn started this run. Called inside the run's
   * own transaction (room-turns.ts start), so an ask that ran always says
   * so. */
  noteStarted(nodeId: string, runId: string): void;
  /** Rounds for a discussion budget (1b-05): the asks into the thread made
   * at or after `since` that reached a run for at least one asked bot. An
   * ask counts once however many of its bots ran; one whose bots all
   * failed to start does not count. */
  roundsRun(threadId: string, since: number): number;
  /** The asks into the thread made at or after `since`, oldest first: the
   * nodes each one asked and whether any of them reached a run. */
  asksSince(threadId: string, since: number): AskRound[];
}

/** One coordinate_bots call into a thread, as a discussion counts it. */
export interface AskRound {
  askId: string;
  nodeIds: string[];
  ran: boolean;
}

interface AskRow {
  node_id: string;
  ask_id: string;
  group_id: string;
  thread_id: string;
  bot_id: string;
  asked_by: string;
  selection_json: string;
  selection_source: AskSelectionSource;
  route_decision_id: string | null;
  reason: string | null;
  risk: RiskAsk["risk"];
  risk_reason: string | null;
  fixes_run_id?: string | null;
  created_at: number;
}

function askOf(row: AskRow): RoomAsk {
  return {
    nodeId: row.node_id,
    askId: row.ask_id,
    groupId: row.group_id,
    threadId: row.thread_id,
    botId: row.bot_id,
    askedBy: row.asked_by,
    selection: JSON.parse(row.selection_json) as ModelSelection,
    selectionSource: row.selection_source,
    routeDecisionId: row.route_decision_id,
    reason: row.reason,
    risk: { risk: row.risk, ...(row.risk_reason ? { reason: row.risk_reason } : {}) },
    fixesRunId: row.fixes_run_id ?? null,
    createdAt: Number(row.created_at),
  };
}

export function createRoomAsks(db: DatabaseSync, decisions: Pick<RouteDecisionStore, "record">, now: () => number = Date.now): RoomAsks {
  const get = (nodeId: string): RoomAsk | null => {
    const row = db.prepare("SELECT * FROM room_asks WHERE node_id = ?").get(nodeId) as AskRow | undefined;
    return row ? askOf(row) : null;
  };
  return {
    record(ask, draft) {
      return inTransaction(db, () => {
        const decision = draft ? decisions.record(draft) : null;
        db.prepare(`INSERT INTO room_asks (node_id, ask_id, group_id, thread_id, bot_id, asked_by, selection_json, selection_source, route_decision_id, reason,
          risk, risk_reason, fixes_run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          ask.nodeId, ask.askId, ask.groupId, ask.threadId, ask.botId, ask.askedBy, JSON.stringify(ask.selection), ask.selectionSource,
          decision?.id ?? null, ask.reason, ask.risk?.risk ?? "normal", ask.risk?.reason ?? null, ask.fixesRunId ?? null, now(),
        );
        const written = get(ask.nodeId);
        if (!written) throw new Error(`the ask of node ${ask.nodeId} has no row after writing it`);
        return written;
      });
    },
    get,
    noteStarted(nodeId, runId) {
      db.prepare("INSERT INTO room_ask_runs (node_id, run_id, started_at) VALUES (?, ?, ?)").run(nodeId, runId, now());
    },
    roundsRun(threadId, since) {
      const row = db.prepare(`SELECT COUNT(DISTINCT a.ask_id) AS rounds FROM room_asks a JOIN room_ask_runs r ON r.node_id = a.node_id
        WHERE a.thread_id = ? AND a.created_at >= ?`).get(threadId, since) as { rounds: number | bigint };
      return Number(row.rounds);
    },
    asksSince(threadId, since) {
      const rows = db.prepare(`SELECT a.ask_id, a.node_id, r.run_id FROM room_asks a LEFT JOIN room_ask_runs r ON r.node_id = a.node_id
        WHERE a.thread_id = ? AND a.created_at >= ? ORDER BY a.created_at, a.node_id`).all(threadId, since) as Array<{ ask_id: string; node_id: string; run_id: string | null }>;
      const rounds = new Map<string, AskRound>();
      for (const row of rows) {
        const round = rounds.get(row.ask_id) ?? { askId: row.ask_id, nodeIds: [], ran: false };
        round.nodeIds.push(row.node_id);
        round.ran ||= row.run_id !== null;
        rounds.set(row.ask_id, round);
      }
      return [...rounds.values()];
    },
  };
}

/** The ask as planRoomTurn takes it. */
export function leadAskOf(ask: RoomAsk): LeadAsk {
  return {
    selection: ask.selection,
    askNodeId: ask.nodeId,
    ...(ask.routeDecisionId ? { routeDecisionId: ask.routeDecisionId } : {}),
    ...(ask.reason ? { reason: ask.reason } : {}),
    risk: askRisk(ask.risk),
    ...(ask.fixesRunId ? { fixesRunId: ask.fixesRunId } : {}),
  };
}

/** The risk the run an ask starts carries: the lead's, else the default. */
export function askRisk(ask: RiskAsk): RunRisk {
  return ask.risk === "normal" && !ask.reason
    ? { level: "normal", source: "default", reason: null, raisedAt: null, area: null }
    : { level: ask.risk, source: "lead", reason: ask.reason ?? null, raisedAt: null, area: null };
}

// ── The lead's ask ──────────────────────────────────────────────────────

/** What the lead may add to an ask (coordinate_bots difficulty, selection,
 * reason, risk and risk_reason), for every bot the call names. */
export interface AskRouting {
  /** The role the hand-off serves, for a teammate that serves several. */
  role?: string;
  difficulty?: Level;
  difficultyReason?: string;
  selection?: PickInput;
  reason?: string;
  risk?: RiskAsk;
  /** The delivered run the ask fixes (related_run with fixes_related). */
  fixesRunId?: string;
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const ASK_ROUTING_LIMIT = 500;

/** The internal body's routing fields (camelCase, as agents-call.ts sends
 * them); null when it has none. */
export function parseAskRouting(body: Record<string, unknown>): Parsed<AskRouting | null> {
  const difficulty = difficultyOf(body);
  const reason = text(body.reason);
  const role = text(body.role);
  if (reason.length > ASK_ROUTING_LIMIT || role.length > ASK_ROUTING_LIMIT) return { ok: false, error: `role and reason are at most ${ASK_ROUTING_LIMIT} characters` };
  let selection: PickInput | undefined;
  if (body.selection !== undefined) {
    const raw = body.selection;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "selection needs a candidate id from route_preview, or instance_id and model" };
    const sel = raw as Record<string, unknown>;
    const id = text(sel.id);
    const instanceId = text(sel.instanceId);
    const model = text(sel.model);
    if (!id && (!instanceId || !model)) return { ok: false, error: "selection needs a candidate id from route_preview, or instance_id and model" };
    const variant = text(sel.variant);
    selection = id ? { id } : { instanceId, model, ...(variant ? { variant } : {}) };
  }
  const risk = parseRiskAsk(body);
  if (!risk.ok) return risk;
  if (body.fixesRelated !== undefined && typeof body.fixesRelated !== "boolean") return { ok: false, error: "fixes_related is true or false" };
  const relatedRun = text(body.relatedRun);
  if (body.relatedRun !== undefined && (!relatedRun || relatedRun.length > ASK_ROUTING_LIMIT)) return { ok: false, error: "related_run is a run id" };
  if (body.fixesRelated === true && !relatedRun) return { ok: false, error: FIX_NEEDS_RELATED };
  if (relatedRun && body.fixesRelated !== true) {
    return { ok: false, error: "In a room ask, related_run names only the delivered run the ask fixes: add fixes_related: true, or leave related_run out." };
  }
  const fixesRunId = relatedRun || undefined;
  if (!role && !difficulty.difficulty && !reason && !selection && !risk.value && !fixesRunId) return { ok: true, value: null };
  return { ok: true, value: { ...(role ? { role } : {}), ...difficulty, ...(selection ? { selection } : {}), ...(reason ? { reason } : {}), ...(risk.value ? { risk: risk.value } : {}),
    ...(fixesRunId ? { fixesRunId } : {}) } };
}

/** One asked bot, routed. */
export interface RoutedAsk {
  botId: string;
  selection: ModelSelection;
  source: AskSelectionSource;
  decision: RouteDecisionDraft | null;
  /** The lead's risk for the ask, `normal` when it set none. */
  risk: RiskAsk;
}

export type FactsOf = (instanceId: string, model: string) => EngineFacts | null;

/** Every asked bot routed, or the first refusal, written for the lead. */
export function routeAsk(bots: ReadonlyArray<{ id: string; name: string }>, routing: AskRouting | null, world: RouterWorld, roles: readonly RolePolicy[],
  requester: RouteRequesterInfo, facts: FactsOf, decisions: readonly Decision[] = []): Parsed<RoutedAsk[]> {
  const routed: RoutedAsk[] = [];
  // Bots asked together share the accounts of the level (router.ts).
  const alongside = [...(requester.alongside ?? [])];
  for (const bot of bots) {
    // The role the ask serves (handoffs.ts): the one the bot serves, or the
    // one the asker named of several.
    const choice = handoffRoleFor(bot, roles, routing?.role);
    if (choice.kind === "refused") return { ok: false, error: `Asking ${bot.name}: ${choice.error}` };
    const role = choice.kind === "routed" ? choice.role : null;
    if (!role && !routing?.selection) {
      return { ok: false, error: `${bot.name} serves no routing role, so Hattera cannot route the ask: pass a selection, or ask the owner to bind ${bot.name} to a role.` };
    }
    const result = routeSelection({ toBotId: bot.id, ...(role ? { role: role.roleId } : {}), ...(routing?.difficulty ? { difficulty: routing.difficulty } : {}), ...(routing?.difficultyReason ? { difficultyReason: routing.difficultyReason } : {}), ...(routing?.selection ? { selection: routing.selection } : {}),
      ...(routing?.reason ? { reason: routing.reason } : {}), ...(routing?.risk ? { risk: routing.risk.risk } : {}), ...(decisions.length ? { brief: { decisions: [...decisions] } } : {}) }, world, roles, { ...requester, alongside }, facts);
    if (!result.ok) return { ok: false, error: `Asking ${bot.name}: ${result.error}` };
    alongside.push(result.value.selection.instanceId);
    routed.push({ botId: bot.id, selection: result.value.selection, source: result.value.source === "router_top" ? "router_top" : "lead", decision: result.value.decision,
      risk: routing?.risk ?? { risk: "normal" } });
  }
  return { ok: true, value: routed };
}

/** Who may ask in a thread that is not an overview. */
export function leadAskRefusal(senderId: string, leadBots: readonly string[]): string | null {
  return leadBots.includes(senderId) ? null
    : "Only the room's lead asks teammates in a task, decision or question thread. Answer here, or ask the lead to bring someone in.";
}

/** A coordinate_bots call into a room thread with the routing spine on. */
export interface LeadAskInput {
  threadId: string;
  senderId: string;
  /** The bots bound to the lead role, for a task, decision or question
   * thread: only the lead asks there, within the discussion budget, and
   * every asked bot is routed. Null for any other room thread (an
   * overview): anyone may ask, and only the asked bots that serve a routing
   * role are routed (F1, handoffs.ts); the others keep the plain path. */
  leadBots: readonly string[] | null;
  bots: ReadonlyArray<{ id: string; name: string }>;
  routing: AskRouting | null;
  /** The open points the ask settles. */
  decisions?: readonly Decision[];
  /** The router's world, read only once the sender may ask. */
  world: () => Promise<RouterWorld>;
  roles: readonly RolePolicy[];
  requester: RouteRequesterInfo;
  facts: FactsOf;
  /** The thread's discussion budget (1b-05, discussions.ts). */
  discussion: DiscussionGate;
  /** The accounts of the asker's work under way, read in the step that
   * chooses, and the hold on what it chooses (in-use.ts). */
  sharing?: { alongside(): readonly string[]; hold(accounts: readonly string[]): void };
}

/** The discussion budget as an ask sees it. */
export interface DiscussionGate {
  /** Why the ask is refused (the budget is spent), or null. */
  refusal(): string | null;
  /** The ask was accepted: open a discussion when none is open. */
  accepted(): void;
}

/** The ask hook of the coordinate_bots handler: whether the call is
 * accepted, with the asked bots it routes, or why not (the status to answer
 * with). Everything that may refuse an ask before it is enqueued belongs
 * here, so the handler keeps one site. In a task, decision or question
 * thread it is the lead's ask: the discussion budget (1b-05) refuses an ask
 * past it, and an accepted ask opens a discussion when none is open. In any
 * other room thread only the bots with a routing role are routed (F1). */
export async function admitLeadAsk(input: LeadAskInput): Promise<{ ok: true; value: RoutedAsk[] } | { ok: false; status: 403 | 409; error: string }> {
  if (input.leadBots) {
    const refusal = leadAskRefusal(input.senderId, input.leadBots);
    if (refusal) return { ok: false, status: 403, error: refusal };
    const spent = input.discussion.refusal();
    if (spent) return { ok: false, status: 409, error: spent };
  }
  const bots = input.leadBots ? input.bots : input.bots.filter((bot) => routingRolesOf(bot.id, input.roles).length > 0);
  if (!bots.length) return { ok: true, value: [] };
  const world = await input.world();
  // From here to the hold nothing waits, so no other call chooses in between.
  const routed = routeAsk(bots, input.routing, world, input.roles, { ...input.requester, alongside: input.sharing?.alongside() ?? [] }, input.facts, input.decisions);
  if (!routed.ok) return { ok: false, status: 409, error: routed.error };
  input.sharing?.hold(routed.value.map((ask) => ask.selection.instanceId));
  if (input.leadBots) input.discussion.accepted();
  return routed;
}

/** The routing fields of a job that is not a routed run: how hard it is
 * picks its model, and nothing else applies. */
export const JOB_ROUTING_ONLY_LEVEL = "Only difficulty and difficulty_reason apply to this job: role, selection, reason, risk, risk_reason, related_run and fixes_related belong to a routed hand-off. Leave them out.";
/** Whether routing fields say more than how hard the work is. */
export const saysMoreThanLevel = (routing: AskRouting): boolean => Object.keys(routing).some((field) => field !== "difficulty" && field !== "difficultyReason");

export const ROUTING_OUTSIDE_ASK = "role, difficulty, selection, reason, risk, risk_reason, related_run and fixes_related belong to a routed hand-off: a lead's ask in a task, decision or question thread, or a hand-off to a teammate that serves a routing role; leave them out here.";

// ── Dispatch ────────────────────────────────────────────────────────────

/** Why the ask's frozen selection cannot run now, or null when it can. */
export function askSelectionProblem(selection: { instanceId: string; model: string }, pool: PoolResponse): string | null {
  const label = leadLabel({ instanceId: selection.instanceId, model: selection.model, variant: "" });
  const why = whyNotUsable(entryOf(pool, { instanceId: selection.instanceId, model: selection.model }), { forLead: true });
  return why === null ? null : `${label} cannot answer: ${why}`;
}

/** The asked bot's line, and the result the lead reads, when its ask
 * cannot run. */
export const askFailedText = (botName: string, why: string) =>
  `The lead's ask for ${botName} failed: ${why}. ${botName}'s own model was not used instead; ask again.`;
