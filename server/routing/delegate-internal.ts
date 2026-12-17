// The lead's routing tools behind /api/internal (phase 1):
//   POST /api/internal/route-preview              route_preview  (P1-14) the ranked candidates for a slice
//   POST /api/internal/delegate                   delegate       (P1-08) a handoff into a fresh thread on a teammate
//   POST /api/internal/delegated-run/result       submit_result  a delegated run's worker reports its result
//   POST /api/internal/runs/list                  list_runs      (P2-11) the runs the lead asked for, from records
//   POST /api/internal/runs/get                   get_run        (P2-11) one of them, in detail
//
// delegate: a handoff into a fresh thread on a teammate, frozen on a model
// the lead chose from the pool, recorded as a run. The checks are routing's
// (delegate.ts); the thread and the handoff queue are start_thread's, reached
// through deps.openHandoff. A run that finds no free slot waits in the
// durable capacity queue (P2-12, queue.ts) without a thread, and the runtime
// starts it with dispatchQueued when a slot frees.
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
import { checkDelegateSource, startLine } from "./room-thread-runs.ts";
import type { QueueEntry, QueueTarget } from "./queue.ts";
import { wakeKey } from "./reconcile.ts";
import type { Run } from "./runs.ts";
import type { RoomThreadHost } from "./room-threads.ts";
import type { RouterWorld } from "./router.ts";
import type { RoutingSpine } from "./spine.ts";

/** submit_result's route: the only one a delegated run's worker may call. */
export const DELEGATED_RESULT_PATH = "/api/internal/delegated-run/result";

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

/** What openQueuedHandoff takes besides the lead, its thread and the target. */
export interface QueuedHandoffOptions extends Omit<DelegateHandoffOptions, "oneWay" | "onQueueRefused"> {
  /** The delegating turn's depth and origin, as the queue kept them. */
  depth: number;
  origin: unknown;
}

/** What a run waiting in the capacity queue keeps to start later (P2-12). */
export interface QueuedRunPayload {
  title: string;
  request: DelegateRequest;
  depth: number;
  origin: unknown;
  roomThreadId?: string;
}

/** A `wake_requester` row for a run that ended before it ever started: it
 * waited in the capacity queue and never got a bot or a thread. */
export interface NotStartedWake {
  kind: "not_started";
  runId: string;
  why: string;
}

/** Fails a run that waited in the capacity queue and never started, and
 * wakes its lead through the outbox in the same transaction. */
export function failQueuedRun(spine: RoutingSpine, run: Run, why: string): Run | null {
  return spine.runs.atomic(() => {
    const now = spine.runs.get(run.id);
    if (now?.status !== "queued") return null;
    const failed = spine.runs.transition(run.id, "failed", { failureClass: "not_started", reason: why.slice(0, 500) });
    if (run.requester) {
      const wake: NotStartedWake = { kind: "not_started", runId: run.id, why };
      spine.outbox.enqueue({ key: wakeKey(run.id), kind: "wake_requester", target: run.requester.botId, payload: wake });
    }
    return failed;
  });
}

function queuedPayloadOf(payload: unknown): QueuedRunPayload | null {
  if (!payload || typeof payload !== "object") return null;
  const value = payload as Partial<QueuedRunPayload>;
  const request = value.request;
  if (typeof value.title !== "string" || typeof value.depth !== "number" || !request || typeof request !== "object" || typeof request.title !== "string"
    || !request.brief || typeof request.brief.goal !== "string") return null;
  return value as QueuedRunPayload;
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
  /** Where the calling turn's work started, kept with a run that waits in
   * the capacity queue (P2-12) and handed back to openQueuedHandoff. */
  origin(caller: C): unknown;
  /** The person must approve the handoff from this conversation first. */
  approvalRequired(from: BotRecord, fromThreadId: string): boolean;
  /** A run waiting in the capacity queue starts (P2-12): the lead's turn is
   * over, so the thread and handoff are opened from what the run kept. */
  openQueuedHandoff(from: BotRecord, fromThreadId: string, owner: O, target: BotRecord, opts: QueuedHandoffOptions): { ok: true; handoffId: string } | { ok: false; error: string };
  /** Something was queued: drain the capacity queue soon. */
  queueChanged(): void;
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
    let target: BotRecord | null = null;
    // Where the run waits when no slot is free (P2-12): on the role, so the
    // first bound bot to free a slot takes it, or on the named bot.
    let waitOn: QueueTarget | null = null;
    if ("botId" in targetCheck.value) {
      target = deps.bot(targetCheck.value.botId);
      if (!target) return reply(404, { error: "no such bot" });
    } else {
      // A role: Hattera picks a bound bot the lead may reach, by free capacity (P1-15).
      const roleId = targetCheck.value.role;
      const role = deps.roles(spine).find((candidate) => candidate.roleId === roleId);
      if (!role) return reply(404, { error: `There is no role ${roleId}; the roles are ${deps.roles(spine).map((candidate) => candidate.roleId).join(", ")}.` });
      const picked = pickRoleBot({ role, leadBotId: from.id, access: (botId) => deps.handoffRefusal(from, deps.bot(botId)),
        free: (botId) => deps.freeSlots(botId), runsToday: runsTodayOf(spine.runs.list({ kind: "delegation" }), Date.now()) });
      if (!picked.ok) return reply(409, { error: picked.error });
      // No bound bot free, or earlier runs already wait on the role: in line.
      if (picked.value.queued || waitingAhead(spine, { kind: "role", id: roleId })) waitOn = { kind: "role", id: roleId };
      else {
        target = deps.bot(picked.value.botId);
        if (!target) return reply(404, { error: "no such bot" });
      }
    }
    if (target && target.id === from.id) return reply(409, { error: "delegate hands work to a teammate; open a job on yourself with start_thread" });
    if (target && (deps.freeSlots(target.id) <= 0 || waitingAhead(spine, { kind: "bot", id: target.id }))) waitOn = { kind: "bot", id: target.id };
    // A run that starts now meets this check when its thread is opened.
    const refused = waitOn && target ? deps.handoffRefusal(from, target) : null;
    if (refused) return reply(403, { error: refused });
    const redo = request.previousRun ? checkRedo(request.previousRun, spine.runs) : null;
    if (redo && !redo.ok) return reply(409, { error: redo.error });
    const world = await deps.world(spine);
    const related = request.relatedRun ? relatedRunOf(request.relatedRun, spine.runs.get(request.relatedRun), world.pool) : null;
    if (related && !related.ok) return reply(409, { error: related.error });
    // A run that waits on a role has no bot yet: its approval level is what
    // the lead's own level guarantees (as route_preview by role).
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
    const roleId = routed.value.roleId ?? request.role;
    const runFields = {
      requested: selection, selectionSource: routed.value.source, audience, ...(roleId ? { roleId } : {}), ...(request.reason ? { reason: request.reason } : {}),
      request, ...(redo?.value ? { previousRunId: redo.value.run.id } : {}), requester: { botId: from.id, threadId: fromThreadId },
      ...(request.onParentCancel ? { onParentCancel: request.onParentCancel } : {}),
    };
    if (waitOn) {
      const queueTarget = waitOn;
      // The run, its decision, its room thread link and its place in line
      // land together: a restart finds it waiting, or finds nothing.
      const run = spine.runs.atomic(() => {
        const decision = routed.value.decision ? spine.routeDecisions.record(routed.value.decision) : null;
        const waiting = spine.delegations.openWaiting({ ...runFields, ...(target ? { botId: target.id } : {}), ...(decision ? { routeDecisionId: decision.id } : {}) });
        if (roomThreadId) spine.roomThreadRuns.link(roomThreadId, waiting.id);
        const payload: QueuedRunPayload = { title: request.title, request, depth: caller.depth, origin: deps.origin(caller), ...(roomThreadId ? { roomThreadId } : {}) };
        spine.queue.enqueue({ kind: "run", ref: waiting.id, target: queueTarget, payload });
        return waiting;
      });
      caller.openedThreads += 1;
      deps.queueChanged();
      return reply(201, {
        runId: run.id, title: request.title, requested: selection, state: "waiting",
        waitingOn: queueTarget.kind === "role" ? { role: queueTarget.id } : { botId: queueTarget.id, botName: target?.name ?? queueTarget.id },
        ...(target ? { botId: target.id, botName: target.name } : {}),
        position: spine.queue.position("run", run.id) ?? 1,
        approvalRequired: deps.approvalRequired(from, fromThreadId),
        ...(roomThreadId ? { resultCard: true } : {}),
      });
    }
    const worker = target!;
    let runId = "";
    let runRole: string | undefined;
    const opened = deps.openHandoff(caller, from, fromThreadId, owner, worker, {
      title: request.title,
      oneWay: false,
      modelSelection: selection,
      onThreadCreated: (task) => {
        const decision = routed.value.decision ? spine.routeDecisions.record(routed.value.decision) : null;
        runRole = roleId;
        runId = spine.delegations.open({ ...runFields, botId: worker.id, threadId: task.threadId, ...(decision ? { routeDecisionId: decision.id } : {}) }).id;
        if (roomThreadId) spine.roomThreadRuns.link(roomThreadId, runId);
      },
      message: () => briefText(request, runId, canSubmit,
        deps.knowledgeEnvelope?.({ runId, roleId: runRole, audience, request, fromBotId: from.id, fromThreadId }) ?? ""),
      ...(roomThreadId ? { roomThreadStart: () => startLine(worker.name, runId) } : {}),
      onQueueRefused: (_task, error) => spine.delegations.abandon(runId, error),
    });
    if (opened.status === 201 && typeof opened.body.delegationId === "string") spine.delegations.bindHandoff(runId, opened.body.delegationId);
    return reply(opened.status, opened.status === 201 ? { ...opened.body, runId, requested: selection, ...(roomThreadId ? { resultCard: true } : {}) } : opened.body);
  }

  /** Entries already waiting that a new run for `target` must not pass
   * (first in, first out per target, P2-12): for a role, runs waiting on
   * it; for a bot, entries waiting on it and runs waiting on a role it
   * serves. */
  function waitingAhead(spine: RoutingSpine, target: QueueTarget): boolean {
    const roles = deps.roles(spine);
    return spine.queue.entries().some((entry) => entry.target.kind === target.kind && entry.target.id === target.id
      || (target.kind === "bot" && entry.target.kind === "role" && (roles.find((role) => role.roleId === entry.target.id)?.bots.includes(target.id) ?? false)));
  }

  /** A run waiting in the capacity queue starts on `botId`, which has a
   * free slot (P2-12): its thread is created on that bot, the run gets the
   * bot and thread and leaves the line in one transaction, and its handoff
   * is queued from the lead's conversation as at delegate time. A run that
   * can no longer start fails, and its lead hears why. */
  function dispatchQueued(entry: QueueEntry, botId: string): Run | null {
    const spine = deps.spine();
    if (!spine) return null;
    const run = spine.runs.get(entry.ref);
    if (run?.status !== "queued") {
      spine.queue.remove("run", entry.ref);
      return null;
    }
    const fail = (why: string) => failQueuedRun(spine, run, why);
    const payload = queuedPayloadOf(entry.payload);
    if (!payload) return fail("what the run kept to start later could not be read");
    const lead = run.requester ? deps.bot(run.requester.botId) : null;
    const leadThreadId = run.requester?.threadId ?? null;
    const owner = lead && leadThreadId ? deps.owner(lead.id, leadThreadId) : null;
    if (!lead || !leadThreadId || !owner) return fail("the delegating lead's conversation is gone");
    const target = deps.bot(botId);
    if (!target) return fail("the teammate it waited for is gone");
    const refused = deps.handoffRefusal(lead, target);
    if (refused) return fail(refused);
    const { frozen: _frozen, ...requested } = run.requested;
    const canSubmit = deps.canSubmit(requested.instanceId);
    const request = payload.request;
    const opened = deps.openQueuedHandoff(lead, leadThreadId, owner, target, {
      title: payload.title,
      modelSelection: requested as ModelSelection,
      depth: payload.depth,
      origin: payload.origin,
      onThreadCreated: (task) => spine.runs.atomic(() => {
        spine.delegations.assign(run.id, target.id, task.threadId, request);
        spine.queue.remove("run", run.id);
      }),
      message: () => briefText(request, run.id, canSubmit,
        deps.knowledgeEnvelope?.({ runId: run.id, roleId: run.roleId ?? undefined, audience: spine.runs.audience(run.id) ?? [], request, fromBotId: lead.id, fromThreadId: leadThreadId }) ?? ""),
      ...(payload.roomThreadId ? { roomThreadStart: () => startLine(target.name, run.id) } : {}),
    });
    if (!opened.ok) {
      // The thread may have been made and taken back: the run, assigned or
      // not, is still queued, and fails here.
      spine.queue.remove("run", run.id);
      return fail(opened.error);
    }
    spine.delegations.bindHandoff(run.id, opened.handoffId);
    return spine.runs.get(run.id);
  }

  async function submitResult(readBody: () => Promise<unknown>, caller: C, from: BotRecord): Promise<DelegateInternalReply> {
    const spine = deps.spine();
    if (!spine || !caller.delegatedRunId) return reply(403, { error: "only a delegated run's worker can submit a result" });
    const parsed = parseSubmittedResult(await readBody());
    if (!parsed.ok) return reply(400, { error: parsed.error });
    if (spine.delegations.live(caller.threadId, from.id)?.id !== caller.delegatedRunId) {
      return reply(409, { error: "this run is no longer live" });
    }
    const accepted = spine.delegations.submit(caller.threadId, from.id, parsed.value);
    if (!accepted.ok) return reply(409, { error: accepted.error });
    return reply(200, { runId: accepted.value.id, status: parsed.value.status, ...(parsed.value.truncated ? { truncated: true } : {}) });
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

  const handle = async function handle(method: string, path: string, readBody: () => Promise<unknown>, caller: C, sender: BotRecord): Promise<DelegateInternalReply | null> {
    if (method !== "POST") return null;
    if (path === "/api/internal/route-preview") return routePreview(readBody, caller, sender);
    if (path === "/api/internal/delegate") return delegate(readBody, caller, sender);
    if (path === DELEGATED_RESULT_PATH) return submitResult(readBody, caller, sender);
    if (path === "/api/internal/runs/list") return listRuns(readBody, sender);
    if (path === "/api/internal/runs/get") return getRun(readBody, sender);
    return null;
  };
  return Object.assign(handle, { dispatchQueued });
}
