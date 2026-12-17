// The lead's routing tools behind /api/internal (phase 1):
//   POST /api/internal/route-preview              route_preview  (P1-14) the ranked candidates for a slice
//   POST /api/internal/delegate                   delegate       (P1-08) a handoff into a fresh thread on a teammate
//   POST /api/internal/delegated-run/result       submit_result  a delegated run's worker reports its result
//   POST /api/internal/runs/list                  list_runs      (P2-11) the runs the lead asked for, from records
//   POST /api/internal/runs/get                   get_run        (P2-11) one of them, in detail
//   POST /api/internal/run-checks                 run_checks     (P2-22) the project's own commands in a workspace
//
// delegate: a handoff into a fresh thread on a teammate, frozen on a model
// the lead chose from the pool, recorded as a run. The checks are routing's
// (delegate.ts); the thread and the handoff queue are start_thread's, reached
// through deps.openHandoff.
//
// runtime.ts builds the handler once and calls it inside its /api/internal/
// block, after the turn capability is checked, with that turn's capability
// and its sender. Every runtime fact comes in through the deps.
import type { ApprovalMode } from "../../shared/approval-mode.ts";
import type { RolePolicy } from "../../shared/routing.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import { turnAudience } from "../knowledge/audience.ts";
import type { BotRecord, TaskRecord } from "../store.ts";
import { briefText, checkRedo, checkTarget, parseDelegateRequest, parseSubmittedResult, routeSelection, type DelegateRequest, type EngineFacts } from "./delegate.ts";
import { parsePreviewAsk, previewRoute, relatedRunOf } from "./lead-routing.ts";
import { pickRoleBot, runsTodayOf } from "./role-target.ts";
import { getRunText, listRunsText, parseListRuns, readableBy } from "./run-tools.ts";
import { checksText, doneRefusal, parseRunChecks, passed } from "../workspaces/checks.ts";
import { WorkspaceError } from "../workspaces/workspaces.ts";
import { checkDelegateSource, startLine } from "./room-thread-runs.ts";
import type { RoomThreadHost } from "./room-threads.ts";
import type { RouterWorld } from "./router.ts";
import type { RoutingSpine } from "./spine.ts";

/** submit_result's route: with run_checks', the only ones a delegated run's
 * worker may call. */
export const DELEGATED_RESULT_PATH = "/api/internal/delegated-run/result";
/** run_checks (P2-22). */
export const RUN_CHECKS_PATH = "/api/internal/run-checks";
/** The routes a delegated run's worker may call. */
export const DELEGATED_RUN_PATHS: ReadonlySet<string> = new Set([DELEGATED_RESULT_PATH, RUN_CHECKS_PATH]);

/** The calling turn's capability, as far as these routes read it. The object
 * is the turn's own and goes back to deps.openHandoff unchanged. */
export interface DelegateCaller {
  threadId: string;
  depth: number;
  openedThreads: number;
  delegatedRunId?: string;
}

/** The source conversation's owner as runtime.ts resolves it. */
export interface DelegateOwner {
  group?: unknown;
}

/** What deps.openHandoff takes besides the turn, sender and target. */
export interface DelegateHandoffOptions {
  title: string;
  oneWay: boolean;
  modelSelection: ModelSelection;
  message: (task: TaskRecord) => string;
  onThreadCreated: (task: TaskRecord) => void;
  onQueueRefused: (task: TaskRecord, error: string) => void;
  roomThreadStart?: (task: TaskRecord) => string;
}

export interface DelegateInternalReply {
  status: number;
  body: Record<string, unknown>;
}

export interface DelegateInternalDeps<C extends DelegateCaller, O extends DelegateOwner> {
  /** The routing spine, or null while it is off. */
  spine(): RoutingSpine | null;
  /** The router's world now: engines described, the pool synced. */
  world(spine: RoutingSpine): Promise<RouterWorld>;
  roles(spine: RoutingSpine): readonly RolePolicy[];
  /** The source conversation's owner when it belongs to the bot, else null. */
  owner(botId: string, threadId: string): O | null;
  /** The senders of the people's lines in the thread (null for the owner's
   * own), for the audience a delegated run inherits (knowledge K-09). */
  threadSenders(threadId: string): readonly (string | null)[];
  /** The selection the lead's turn runs on in that conversation. */
  leadSelection(bot: BotRecord, threadId: string): ModelSelection | undefined;
  /** The approval level a run `from` hands out from `threadId` will ask for
   * (P2-23), before its engine is chosen: the router keeps the run on
   * engines that have it. `target` is null when the bot is not known yet
   * (route_preview by role): the level is then what the sender's own level
   * guarantees, or undefined when nothing is known. */
  runApprovalMode(from: BotRecord, threadId: string, target: BotRecord | null): ApprovalMode | undefined;
  roomThreads: Pick<RoomThreadHost, "records" | "roomOfThread">;
  /** The bots bound to the lead role. Throws when the roles cannot be read. */
  leadBots(): readonly string[];
  /** The deepest a turn may be and still delegate. */
  maxDepth: number;
  /** Threads one turn may open. */
  maxThreadsOpened: number;
  bot(botId: string): BotRecord | null;
  /** Why `from` may not hand `target` a fresh thread, or null when it may. */
  handoffRefusal(from: BotRecord, target: BotRecord | null): string | null;
  /** Thread slots a bot has left for a new handoff. */
  freeSlots(botId: string): number;
  engineFacts(instanceId: string, model: string): EngineFacts | null;
  /** The turn's capability is still live. */
  live(caller: C): boolean;
  /** The engine instance's driver mounts the agents MCP (submit_result). */
  canSubmit(instanceId: string): boolean;
  openHandoff(caller: C, from: BotRecord, fromThreadId: string, owner: O, target: BotRecord, opts: DelegateHandoffOptions): DelegateInternalReply;
  /** The run's knowledge section (knowledge K-12), built once for its first
   * message under the run's own audience and role; "" for none. */
  knowledgeEnvelope?(input: KnowledgeEnvelopeInput): string;
}

/** What the run's knowledge section is built from. */
export interface KnowledgeEnvelopeInput {
  runId: string;
  roleId: string | undefined;
  audience: readonly string[];
  request: DelegateRequest;
  /** The delegating conversation, whose session short ids the brief may use. */
  fromBotId: string;
  fromThreadId: string;
}

const reply = (status: number, body: Record<string, unknown>): DelegateInternalReply => ({ status, body });

/** The handler, or null for a request that is not its own. `readBody` is the
 * internal route's reader, which checks the capability is still live. */
export function createDelegateInternal<C extends DelegateCaller, O extends DelegateOwner>(deps: DelegateInternalDeps<C, O>) {
  async function routePreview(readBody: () => Promise<unknown>, caller: C, from: BotRecord): Promise<DelegateInternalReply> {
    const spine = deps.spine();
    if (!spine) return reply(409, { error: "route_preview needs the routing spine, which is off (features.routingSpine)" });
    const parsed = parsePreviewAsk(await readBody());
    if (!parsed.ok) return reply(400, { error: parsed.error });
    if (!deps.owner(from.id, caller.threadId)) return reply(403, { error: "source conversation does not belong to sender" });
    const world = await deps.world(spine);
    const related = parsed.value.relatedRun ? relatedRunOf(parsed.value.relatedRun, spine.runs.get(parsed.value.relatedRun), world.pool) : null;
    if (related && !related.ok) return reply(409, { error: related.error });
    const target = parsed.value.toBotId ? deps.bot(parsed.value.toBotId) : null;
    const preview = previewRoute(world, deps.roles(spine), parsed.value, deps.leadSelection(from, caller.threadId), related?.value,
      deps.runApprovalMode(from, caller.threadId, target));
    return preview.ok ? reply(200, { text: preview.value }) : reply(409, { error: preview.error });
  }

  async function delegate(readBody: () => Promise<unknown>, caller: C, from: BotRecord): Promise<DelegateInternalReply> {
    const spine = deps.spine();
    if (!spine) return reply(409, { error: "delegate needs the routing spine, which is off (features.routingSpine)" });
    const parsed = parseDelegateRequest(await readBody());
    if (!parsed.ok) return reply(400, { error: parsed.error });
    const request = parsed.value;
    const fromThreadId = caller.threadId;
    const owner = deps.owner(from.id, fromThreadId);
    if (!owner) return reply(403, { error: "source conversation does not belong to sender" });
    // 1b-07: from a room, only the lead delegates, and only from an open task thread.
    const source = checkDelegateSource({ group: Boolean(owner.group), records: deps.roomThreads.records(), room: deps.roomThreads.roomOfThread(fromThreadId),
      leadBots: deps.leadBots, botId: from.id, threadId: fromThreadId });
    if (!source.ok) return reply(409, { error: source.error });
    const roomThreadId = source.roomThreadId;
    if (caller.depth >= deps.maxDepth) return reply(403, { error: "a delegated run cannot delegate further" });
    if (caller.openedThreads >= deps.maxThreadsOpened) {
      return reply(429, { error: `You have already opened ${deps.maxThreadsOpened} threads this turn, which is the limit. Do not retry: finish your turn and delegate the rest next time.` });
    }
    const targetCheck = checkTarget(request);
    if (!targetCheck.ok) return reply(400, { error: targetCheck.error });
    let targetId: string;
    if ("botId" in targetCheck.value) targetId = targetCheck.value.botId;
    else {
      // A role: Hattera picks a bound bot the lead may reach, by free capacity (P1-15).
      const roleId = targetCheck.value.role;
      const role = deps.roles(spine).find((candidate) => candidate.roleId === roleId);
      if (!role) return reply(404, { error: `There is no role ${roleId}; the roles are ${deps.roles(spine).map((candidate) => candidate.roleId).join(", ")}.` });
      const picked = pickRoleBot({ role, leadBotId: from.id, access: (botId) => deps.handoffRefusal(from, deps.bot(botId)),
        free: (botId) => deps.freeSlots(botId), runsToday: runsTodayOf(spine.runs.list({ kind: "delegation" }), Date.now()) });
      if (!picked.ok) return reply(409, { error: picked.error });
      targetId = picked.value.botId;
    }
    const target = deps.bot(targetId);
    if (!target) return reply(404, { error: "no such bot" });
    if (target.id === from.id) return reply(409, { error: "delegate hands work to a teammate; open a job on yourself with start_thread" });
    const redo = request.previousRun ? checkRedo(request.previousRun, spine.runs) : null;
    if (redo && !redo.ok) return reply(409, { error: redo.error });
    const world = await deps.world(spine);
    const related = request.relatedRun ? relatedRunOf(request.relatedRun, spine.runs.get(request.relatedRun), world.pool) : null;
    if (related && !related.ok) return reply(409, { error: related.error });
    const routed = routeSelection(request, world, deps.roles(spine), { botId: from.id, selection: deps.leadSelection(from, fromThreadId) }, deps.engineFacts, redo?.value, related?.value,
      deps.runApprovalMode(from, fromThreadId, target));
    if (!routed.ok) return reply(409, { error: routed.error });
    const selection = routed.value.selection;
    // Discovery can yield: the turn must still be live before anything is written.
    if (!deps.live(caller)) return reply(401, { error: "the internal turn capability has expired" });
    const canSubmit = deps.canSubmit(selection.instanceId);
    // The run sees only what everyone the delegating turn answers may see:
    // a delegated run's own audience, else the people in its thread.
    const audience = (caller.delegatedRunId ? spine.runs.audience(caller.delegatedRunId) : null) ?? turnAudience(deps.threadSenders(fromThreadId));
    let runId = "";
    let runRole: string | undefined;
    const opened = deps.openHandoff(caller, from, fromThreadId, owner, target, {
      title: request.title,
      oneWay: false,
      modelSelection: selection,
      onThreadCreated: (task) => {
        const decision = routed.value.decision ? spine.routeDecisions.record(routed.value.decision) : null;
        const roleId = routed.value.roleId ?? request.role;
        runRole = roleId;
        runId = spine.delegations.open({ botId: target.id, threadId: task.threadId, requested: selection, selectionSource: routed.value.source, audience,
          ...(decision ? { routeDecisionId: decision.id } : {}), ...(roleId ? { roleId } : {}), ...(request.reason ? { reason: request.reason } : {}),
          request, ...(redo?.value ? { previousRunId: redo.value.run.id } : {}), requester: { botId: from.id, threadId: fromThreadId } }).id;
        if (roomThreadId) spine.roomThreadRuns.link(roomThreadId, runId);
      },
      message: () => briefText(request, runId, canSubmit,
        deps.knowledgeEnvelope?.({ runId, roleId: runRole, audience, request, fromBotId: from.id, fromThreadId }) ?? ""),
      ...(roomThreadId ? { roomThreadStart: () => startLine(target.name, runId) } : {}),
      onQueueRefused: (_task, error) => spine.delegations.abandon(runId, error),
    });
    if (opened.status === 201 && typeof opened.body.delegationId === "string") spine.delegations.bindHandoff(runId, opened.body.delegationId);
    return reply(opened.status, opened.status === 201 ? { ...opened.body, runId, requested: selection, ...(roomThreadId ? { resultCard: true } : {}) } : opened.body);
  }

  async function submitResult(readBody: () => Promise<unknown>, caller: C, from: BotRecord): Promise<DelegateInternalReply> {
    const spine = deps.spine();
    if (!spine || !caller.delegatedRunId) return reply(403, { error: "only a delegated run's worker can submit a result" });
    const parsed = parseSubmittedResult(await readBody());
    if (!parsed.ok) return reply(400, { error: parsed.error });
    if (spine.delegations.live(caller.threadId, from.id)?.id !== caller.delegatedRunId) {
      return reply(409, { error: "this run is no longer live" });
    }
    let result = parsed.value;
    // Q53: a run in a workspace says "done" only when the project's tests
    // pass there; Hattera runs them itself and stamps what it found.
    const run = spine.runs.get(caller.delegatedRunId);
    if (result.status === "done" && run?.workspaceId && spine.checks.commandsFor(run.workspaceId, ["test"]).length > 0) {
      let checked;
      try {
        checked = await spine.checks.run({ workspaceId: run.workspaceId, runId: run.id, kinds: ["test"] });
      } catch (error) {
        return reply(error instanceof WorkspaceError ? error.status : 500, { error: `the tests could not be run, so "done" is not taken: ${error instanceof Error ? error.message : String(error)}` });
      }
      const refused = doneRefusal(checked);
      if (refused) return reply(409, { error: refused });
      result = { ...result, checks: checked.map((found) => ({ kind: found.kind, passed: passed(found), evidenceId: found.evidenceId, sha: found.sha })) };
    }
    const accepted = spine.delegations.submit(caller.threadId, from.id, result);
    if (!accepted.ok) return reply(409, { error: accepted.error });
    return reply(200, { runId: accepted.value.id, status: result.status, ...(result.truncated ? { truncated: true } : {}), ...(result.checks ? { checked: result.checks.length } : {}) });
  }

  /** run_checks: a worker checks its own run's workspace; a lead, the
   * workspace of a run it asked for. */
  async function runChecks(readBody: () => Promise<unknown>, caller: C, from: BotRecord): Promise<DelegateInternalReply> {
    const spine = deps.spine();
    if (!spine) return reply(409, { error: "run_checks needs the routing spine, which is off" });
    const parsed = parseRunChecks(await readBody());
    if (!parsed.ok) return reply(400, { error: parsed.error });
    const { kinds, filter } = parsed.value;
    const own = caller.delegatedRunId ? spine.runs.get(caller.delegatedRunId) : null;
    const asked = parsed.value.workspaceId;
    let workspaceId = asked ?? "";
    if (own) {
      if (!own.workspaceId) return reply(409, { error: "this run works in no workspace (it is not isolated), so there is nothing to check here" });
      if (asked && asked !== own.workspaceId) return reply(403, { error: "a run checks its own workspace only" });
      workspaceId = own.workspaceId;
    } else {
      if (!workspaceId) return reply(400, { error: "workspace_id is required: the workspace of one of your runs" });
      const mine = spine.runs.askedBy(from.id, {}).some((run) => run.workspaceId === workspaceId);
      if (!mine) return reply(404, { error: `there is no workspace ${workspaceId} among your runs' workspaces` });
    }
    try {
      const results = await spine.checks.run({ workspaceId, runId: own?.id ?? null, ...(kinds ? { kinds } : {}), ...(filter ? { filter } : {}) });
      return reply(200, { text: checksText(results), passed: results.every(passed) });
    } catch (error) {
      if (error instanceof WorkspaceError) return reply(error.status, { error: error.message });
      throw error;
    }
  }

  async function listRuns(readBody: () => Promise<unknown>, from: BotRecord): Promise<DelegateInternalReply> {
    const spine = deps.spine();
    if (!spine) return reply(409, { error: "the routing spine is off" });
    const parsed = parseListRuns(await readBody());
    if (!parsed.ok) return reply(400, { error: parsed.error });
    const { root, status, since } = parsed.value;
    const runs = spine.runs.askedBy(from.id, { ...(root ? { rootRunId: root } : {}), ...(status ? { status } : {}), ...(since !== undefined ? { since } : {}) });
    return reply(200, { text: listRunsText(runs, parsed.value) });
  }

  async function getRun(readBody: () => Promise<unknown>, from: BotRecord): Promise<DelegateInternalReply> {
    const spine = deps.spine();
    if (!spine) return reply(409, { error: "the routing spine is off" });
    const body = await readBody();
    const runId = body && typeof body === "object" && typeof (body as { runId?: unknown }).runId === "string" ? (body as { runId: string }).runId.trim() : "";
    if (!runId) return reply(400, { error: "run_id is required" });
    const run = spine.runs.get(runId);
    // A run the lead did not ask for reads as missing, not as forbidden.
    if (!run || !readableBy(run, from.id, (id) => spine.runs.get(id))) return reply(404, { error: `there is no run ${runId} among the runs you asked for` });
    return reply(200, { text: getRunText(run, spine.runs.segments.list(run.id)) });
  }

  return async function handle(method: string, path: string, readBody: () => Promise<unknown>, caller: C, sender: BotRecord): Promise<DelegateInternalReply | null> {
    if (method !== "POST") return null;
    if (path === "/api/internal/route-preview") return routePreview(readBody, caller, sender);
    if (path === "/api/internal/delegate") return delegate(readBody, caller, sender);
    if (path === DELEGATED_RESULT_PATH) return submitResult(readBody, caller, sender);
    if (path === "/api/internal/runs/list") return listRuns(readBody, sender);
    if (path === "/api/internal/runs/get") return getRun(readBody, sender);
    if (path === RUN_CHECKS_PATH) return runChecks(readBody, caller, sender);
    return null;
  };
}
