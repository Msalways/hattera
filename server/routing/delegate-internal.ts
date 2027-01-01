// The lead's routing tools behind /api/internal (phase 1):
//   POST /api/internal/route-preview              route_preview  (P1-14) the ranked candidates for a slice
//   POST /api/internal/delegate                   delegate       (P1-08) a handoff into a fresh thread on a teammate
//   POST /api/internal/delegated-run/result       submit_result  a delegated run's worker reports its result
//   POST /api/internal/runs/list                  list_runs      (P2-11) the runs the lead asked for, from records
//   POST /api/internal/runs/get                   get_run        (P2-11) one of them, in detail
//   POST /api/internal/run-checks                 run_checks     (P2-22) the project's own commands in a workspace
//   POST /api/internal/integrate                  integrate      (C8) Hattera merges finished slices into an integration workspace
//   POST /api/internal/propose-checks             propose_checks a delegated run's worker proposes check commands for the owner
//   POST /api/internal/request-review             request_review one review of a review group's integration head (0083)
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
import { briefText, checkRedo, checkTarget, fixTargetRefusal, OWN_CHAT, parseDelegateRequest, parseSubmittedResult, redoHandover, routeSelection, type DelegateRequest, type EngineFacts } from "./delegate.ts";
import { candidateId, parsePreviewAsk, policyFor, previewRoute, relatedRunOf } from "./lead-routing.ts";
import { botsOf, factsOf, madeBy, makerNamesOf, NOT_KNOWN_ANOTHER, standingOf } from "./independence.ts";
import { MADE_THE_WORK, pickRoleBot, runsTodayOf, usableRoleBots, type RoleBotRefusal } from "./role-target.ts";
import { REVIEW_ROLE, servedRolesDelegationRefusal } from "./roles.ts";
import { getRunText, listRunsText, parseListRuns, placeText, readableBy, type RunsView } from "./run-tools.ts";
import { crossProjectRefusal, projectCountLine, projectLabels, projectName, resolveProject, threadProject, type ProjectRegistry, type RunProjectStore } from "./run-project.ts";
import { CHECKS_TEXT_LIMIT, checksText, doneRefusal, parseRunChecks } from "../workspaces/checks.ts";
import { changedMeanwhile, closeRound, errorText, ownChecksAt, ranChecks, readWorkCopy, runCommands, runGate } from "../workspaces/check-gate.ts";
import { namedFiles, noGate, noVerdictText, ownChecksText, roundState } from "../workspaces/check-state.ts";
import { workBase } from "../workspaces/work-base.ts";
import { workShown } from "../workspaces/work-shown.ts";
import { WorkspaceError, type Workspace } from "../workspaces/workspaces.ts";
import type { ReviewCheck } from "../workspaces/git-kind.ts";
import { askedComponent, askedProject, resolveWorkspace, runProject, type WorkspaceStamp } from "../workspaces/delegated.ts";
import { dispatchRisk, doneRaise, ownChecksRaise, type RunRisk } from "./risk.ts";
import { integrate, integrateText, parseIntegrate } from "../workspaces/integrate.ts";
import { createCheckProposals, parseProposeChecks } from "../workspaces/check-proposals.ts";
import { outboxNotices, type NoticeOwner } from "../workspaces/notices.ts";
import { ProjectError } from "../workspaces/projects.ts";
import type { DelegatedResult } from "./delegate.ts";
import { carriedOver, newlySettled, type Decision } from "./decisions.ts";
import { mattersFor } from "./matters.ts";
import { checkDelegateSource, startLine } from "./room-thread-runs.ts";
import type { Candidates, QueueEntry, QueuePlan, QueueTarget } from "./queue.ts";
import { reviewPossible, testsToRead } from "./assurance.ts";
import { willBeJudged } from "./judged.ts";
import { heldBack } from "./hold.ts";
import { MAX_TELL } from "./hand-in.ts";
import { notesFor, notesText } from "./notes.ts";
import { raisedText } from "./levels.ts";
import { levelOfRuns, workSoFar } from "./work-so-far.ts";
import { wakeKey } from "./reconcile.ts";
import type { Run } from "./runs.ts";
import type { RoomThreadHost } from "./room-threads.ts";
import type { RelatedRun, RouterWorld } from "./router.ts";
import { chainLines, findingText, reviewRoleOf } from "./review-chain.ts";
import { parseRequestReview, readRunOf, requestReview, requestReviewText } from "./review-groups.ts";
import type { RoutingSpine } from "./spine.ts";

/** Why a routed hand-off (F1) is refused for its sender, and what to do. */
export const HANDOFF_NOT_ROUTABLE = "Nothing was sent. A hand-off to a teammate that serves a routing role is a routed run, and this sender may not start one. Do the work or answer the question yourself, or tell the lead or the owner what you need so they hand it on.";

/** submit_result's route: with run_checks', the only ones a delegated run's
 * worker may call. */
export const DELEGATED_RESULT_PATH = "/api/internal/delegated-run/result";
/** run_checks (P2-22). */
export const RUN_CHECKS_PATH = "/api/internal/run-checks";
/** integrate (C8): a lead's call only. */
export const INTEGRATE_PATH = "/api/internal/integrate";
/** propose_checks: a delegated run's worker's call only. */
export const PROPOSE_CHECKS_PATH = "/api/internal/propose-checks";
/** request_review (0083): a lead's call only. */
export const REQUEST_REVIEW_PATH = "/api/internal/request-review";
/** run_helpers (helpers/service.ts). */
export const HELPERS_PATH = "/api/internal/helpers";
/** The routes a delegated run's worker may call. */
export const DELEGATED_RUN_PATHS: ReadonlySet<string> = new Set([DELEGATED_RESULT_PATH, RUN_CHECKS_PATH, PROPOSE_CHECKS_PATH, HELPERS_PATH]);

/** The owner's workspace notices, each delivered as it is written: Needs
 * you shows a delivered notice, and the same key twice is one notice. */
function deliveredNotices(spine: RoutingSpine): NoticeOwner {
  const notify = outboxNotices(spine.outbox);
  return (key, notice) => {
    const id = notify(key, notice);
    spine.outbox.deliver(id);
    return id;
  };
}

/** Whether the run works in a project workspace whose component has no test
 * command saved: its brief then asks for a proposal. One that is saved but
 * not in use is the owner's to try, not a worker's to propose again. */
export function lacksTestCommand(spine: RoutingSpine, workspaceId: string | null | undefined): boolean {
  const workspace = workspaceId ? spine.workspaces.get(workspaceId) : null;
  if (!workspace) return false;
  const component = spine.projects.get(workspace.projectId)?.components.find((found) => found.componentId === workspace.componentId);
  return component !== undefined && noGate(component.commands, ["test"]) === "none";
}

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
  /** The target's own thread it goes on in, in place of a new one. */
  continueIn?: string;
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
  /** It waits for a usage limit to end before it waits for a slot (hold.ts). */
  held?: true;
  /** It fixes the run before it for the first time, on the same model: the
   * bot that did the work takes it first, in the chat it did it in
   * (ownChatOf). While that bot has no room, another of the role does. */
  ownChat?: true;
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

/** What a lead does when the bot it named cannot check a piece of work. */
const CHECK_NEEDS_ANOTHER = "Give the check to another teammate; with none, the work goes on, and you say it was not checked.";

/** How the capacity queue reaches bots for a run's requester: the bot
 * record, or null when it is gone; and usableRoleBots' refusal for that
 * requester (the runtime's peerHandoffRefusal). */
export interface QueueAccess {
  bot(botId: string): { id: string } | null;
  refusal(requesterBotId: string): RoleBotRefusal;
}

/** The bots a run waiting in the capacity queue may start on now, or why
 * none ever can, with the kind of cause (queue.ts UnservableCause). A run
 * waiting on a role may start on the role's usable bots for its requester
 * (usableRoleBots), the rule every pick of a role's bot follows; a check
 * of work, never on a bot that made it (its decision's RelatedRun.made). */
export function queuedRunCandidates(spine: Pick<RoutingSpine, "runs" | "routeDecisions" | "headroom">, entry: QueueEntry, roles: readonly RolePolicy[], access: QueueAccess): Candidates {
  const found = usableFor(spine, entry, roles, access);
  const hold = found.bots.length ? heldBack(spine, entry) : null;
  // Its lead hears that it did not run, and decides again.
  if (hold === "over") return { bots: [], why: "every model that may do it is still at its usage limit, hours after the limit was to end" };
  return hold ? { ...found, held: true } : found;
}
function usableFor(spine: Pick<RoutingSpine, "runs" | "routeDecisions">, entry: QueueEntry, roles: readonly RolePolicy[], access: QueueAccess): Candidates {
  const run = spine.runs.get(entry.ref);
  if (run?.status !== "queued") return { bots: [], why: "the run is no longer queued", cause: "not_queued" };
  const lead = run.requester ? access.bot(run.requester.botId) : null;
  if (!lead) return { bots: [], why: "the delegating lead is gone", cause: "lead_gone" };
  const refusal = access.refusal(lead.id);
  if (entry.target.kind === "bot") {
    const refused = refusal(entry.target.id);
    return refused ? { bots: [], why: `the teammate it waits for cannot take it: ${refused}`, cause: "no_usable_bot" } : { bots: [entry.target.id] };
  }
  const roleId = entry.target.id;
  const role = roles.find((candidate) => candidate.roleId === roleId);
  if (!role) return { bots: [], why: `there is no role ${roleId} any more`, cause: "role_gone" };
  const decision = run.routeDecisionId ? spine.routeDecisions.get(run.routeDecisionId) : null;
  const makers = decision?.constraints.related?.flatMap((related) => related.made?.bots ?? []) ?? [];
  const bots = usableRoleBots(role, lead.id, refusal, makers).usable;
  const first = queuedPayloadOf(entry.payload)?.ownChat && run.previousRunId ? spine.runs.get(run.previousRunId)?.botId : null;
  return bots.length ? { bots, ...(first ? { first } : {}) } : { bots: [], why: `no bot that serves the role ${roleId} can take it any more`, cause: "no_usable_bot" };
}

/** What the capacity queue's drain does with entries nothing can serve any
 * more. A review chain's review that no usable bot can take leaves the
 * line and its chain waits for a reviewer, using no attempt (review-chain.ts
 * reviewLeavesLine; reviewer lookup plan 4.2). Any other cause (the lead
 * gone, the role gone), and any other run, fails and its lead hears why.
 * An entry whose run is no longer queued just leaves the line. */
export function settleUnservable(spine: RoutingSpine, unservable: QueuePlan["unservable"]): void {
  for (const { entry, why, cause } of unservable) {
    const run = entry.kind === "run" ? spine.runs.get(entry.ref) : null;
    if (run?.status !== "queued") {
      spine.queue.remove(entry.kind, entry.ref);
      continue;
    }
    if (cause === "no_usable_bot" && spine.chains.reviewLeavesLine(run.id)) continue;
    failQueuedRun(spine, run, why);
  }
}

/** One model on one account, with the variant; the effort may differ. */
const sameSelection = (a: { instanceId: string; model: string; variant?: string }, b: { instanceId: string; model: string; variant?: string }): boolean =>
  a.instanceId === b.instanceId && a.model === b.model && (a.variant ?? "") === (b.variant ?? "");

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
  /** Whether a person wrote in the conversation since then: what the lead
   * hands out after that may be a new wish, not its own verdict. */
  personSpokeSince(threadId: string, at: number): boolean;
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
  /** The accounts of the asks `botId` made in this room thread that have not
   * ended: they share the level's accounts with what it delegates. */
  askedAccounts?(botId: string, threadId: string): string[];
  engineFacts(instanceId: string, model: string): EngineFacts | null;
  /** The turn's capability is still live. */
  live(caller: C): boolean;
  /** The engine instance's driver mounts the agents MCP (submit_result). */
  canSubmit(instanceId: string): boolean;
  /** The caller's result was taken: its engine is asked to end the turn
   * there (hand-in.ts). Whether it will. */
  handedIn?(caller: C, result: DelegatedResult): Promise<boolean>;
  /** The caller's last hand-off was taken with what the person is told: its
   * engine is asked to end the turn there. Whether it will. */
  told?(caller: C, words: string): Promise<boolean>;
  /** A hand-off of the caller's turn was refused, in words for the person. */
  handOffRefused?(caller: C, what: string): void;
  openHandoff(caller: C, from: BotRecord, fromThreadId: string, owner: O, target: BotRecord, opts: DelegateHandoffOptions): DelegateInternalReply;
  /** The worker's thread works in this folder (P2-20: its workspace). */
  pinWorkingFolder?(botId: string, threadId: string, folder: string): void;
  /** Where the calling turn's work started, kept with a run that waits in
   * the capacity queue (P2-12) and handed back to openQueuedHandoff. */
  origin(caller: C): unknown;
  /** The engine turn the calling turn is in, or null when it is unknown
   * or the caller is no person's turn (a worker's). Kept with the run
   * (0087): what the conversation's memory matches a batch's delegations
   * by (run-project.ts knowledgeProjectOf, knowledge/turn-match.ts). */
  askingTurn?(caller: C): string | null;
  /** The person must approve the handoff from this conversation first. */
  approvalRequired(from: BotRecord, fromThreadId: string): boolean;
  /** A run waiting in the capacity queue starts (P2-12): the lead's turn is
   * over, so the thread and handoff are opened from what the run kept. */
  openQueuedHandoff(from: BotRecord, fromThreadId: string, owner: O, target: BotRecord, opts: QueuedHandoffOptions): { ok: true; handoffId: string } | { ok: false; error: string };
  /** Whether a teammate's thread can take more work from this conversation as
   * it is: still there, not archived, on that model, and with no more access
   * than a new one would get. Left out: never. */
  canGoOnIn?(from: BotRecord, fromThreadId: string, target: BotRecord, threadId: string, selection: ModelSelection): boolean;
  /** Something was queued: drain the capacity queue soon. */
  queueChanged(): void;
  /** The run's knowledge section (knowledge K-12), built once for its first
   * message under the run's own audience and role; "" for none. */
  knowledgeEnvelope?(input: KnowledgeEnvelopeInput): string;
}

/** What the run's knowledge section is built from. */
export interface KnowledgeEnvelopeInput {
  runId: string;
  /** The bot the run is given to (its memory grants, M8). */
  botId: string;
  roleId: string | undefined;
  audience: readonly string[];
  request: DelegateRequest;
  /** The delegating conversation, whose session short ids the brief may use. */
  fromBotId: string;
  fromThreadId: string;
  /** The worker's engine mounts the agents tools (where the knowledge tools
   * are), as for submit_result. */
  agentsTools: boolean;
}

const reply = (status: number, body: Record<string, unknown>): DelegateInternalReply => ({ status, body });

/** The handler, or null for a request that is not its own. `readBody` is the
 * internal route's reader, which checks the capability is still live. */
/** What is settled for a redo: what was settled for the work before it, and
 * what the lead settles now. Work that waits for the lead to say which reading
 * of its brief holds is not redone without that: the next check could only
 * find the same. Nor is a job its checks found not ready three times in a row:
 * the lead decides how it goes on. */
export function settledForRedo(spine: Pick<RoutingSpine, "chains">, before: Pick<Run, "id" | "brief">, now: readonly Decision[] | undefined): { ok: true; value: Decision[] } | { ok: false; error: string } {
  const earlier = before.brief?.brief.decisions;
  const open = spine.chains.unsettled(before.id);
  if (open.length && !newlySettled(earlier, now).length) {
    return { ok: false, error: `the check of run ${before.id} found that its brief can be read two ways, and nobody has settled which reading holds: ${open.map((finding) => `${finding.id} (${findingText(finding)})`).join("; ")}. Send it again with that in decisions, and an example; or, if the work already does what you mean, accept it with accept_review.` };
  }
  const failed = spine.chains.failedChecks(before.id);
  if (failed.spent && !newlySettled(earlier, now).length) {
    return { ok: false, error: `${failed.count} checks in a row found this job not ready (run ${before.id}), so the same is not sent once more. Decide how it goes on: settle in decisions what keeps failing, with an example, and send it again; split what is left into smaller jobs, without previous_run; have it accepted as it is; or ask the person.` };
  }
  return { ok: true, value: carriedOver(earlier, now) };
}

export function createDelegateInternal<C extends DelegateCaller, O extends DelegateOwner>(deps: DelegateInternalDeps<C, O>) {
  const queueAccess: QueueAccess = {
    bot: (botId) => deps.bot(botId),
    refusal: (requesterBotId) => {
      const requester = deps.bot(requesterBotId);
      return (botId) => (requester ? deps.handoffRefusal(requester, deps.bot(botId)) : "the requesting bot is gone");
    },
  };
  /** The runs whose work a lead's own check is about: the one its
   * related_run names, and its runs delivered at the commit a review
   * workspace names. None when the slice is no check: only the reviewing
   * role's is. */
  function checkedRuns(spine: RoutingSpine, ask: { role?: string; toBotId?: string; relatedRun?: string; workspace?: DelegateRequest["workspace"] }, leadId: string): string[] {
    const policy = policyFor({ ...(ask.role ? { role: ask.role } : {}), ...(ask.toBotId ? { botId: ask.toBotId } : {}) }, deps.roles(spine));
    if (!policy.ok || policy.value?.roleId !== REVIEW_ROLE) return [];
    const sha = ask.workspace && "purpose" in ask.workspace && ask.workspace.purpose === "review" ? ask.workspace.sha : undefined;
    const atHead = sha ? spine.runs.askedBy(leadId, {}).filter((run) => stampOf(run)?.headSha === sha).map((run) => run.id) : [];
    return [...new Set([...(ask.relatedRun && spine.runs.get(ask.relatedRun) ? [ask.relatedRun] : []), ...atHead])];
  }

  /** The related run as the router reads it: for a check, with who made that
   * work and how hard it was, so no bot that did it checks it, and its model
   * is one of that level, another than theirs when there is one. */
  function withMakers(spine: RoutingSpine, world: RouterWorld, related: RelatedRun | undefined, checked: readonly string[]): RelatedRun | undefined {
    if (!checked.length) return related;
    const makers = checked.flatMap((runId) => spine.chains.makersOfRun(runId, factsOf(world)));
    const standing = standingOf(world.pool.entries, makers, spine.chains.names);
    const made = { ...madeBy(world.pool.entries, makers, standing), level: levelOfRuns(spine, checked.flatMap((runId) => spine.runs.get(runId) ?? [])), makers: makerNamesOf(makers) };
    return { ...(related ?? { roleId: "", instanceId: "", model: "", vendor: null }), made };
  }

  async function routePreview(readBody: () => Promise<unknown>, caller: C, from: BotRecord): Promise<DelegateInternalReply> {
    const spine = deps.spine();
    if (!spine) return reply(409, { error: "route_preview needs the routing spine, which is off (features.routingSpine)" });
    const parsed = parsePreviewAsk(await readBody());
    if (!parsed.ok) return reply(400, { error: parsed.error });
    if (!deps.owner(from.id, caller.threadId)) return reply(403, { error: "source conversation does not belong to sender" });
    // The same project checks as delegate, so a preview never shows a link
    // that delegate refuses.
    const asked = parsed.value.project ? resolveProject(parsed.value.project, spine.projects) : null;
    if (asked && !asked.ok) return reply(404, { error: asked.error });
    const linkRefused = linkRefusal(spine, parsed.value, asked ? asked.value : null, null);
    if (linkRefused) return reply(409, { error: linkRefused });
    const world = await deps.world(spine);
    const related = parsed.value.relatedRun ? relatedRunOf(parsed.value.relatedRun, spine.runs.get(parsed.value.relatedRun), world.pool) : null;
    if (related && !related.ok) return reply(409, { error: related.error });
    const target = parsed.value.toBotId ? deps.bot(parsed.value.toBotId) : null;
    const preview = previewRoute(world, deps.roles(spine), parsed.value, deps.leadSelection(from, caller.threadId), withMakers(spine, world, related?.value, checkedRuns(spine, parsed.value, from.id)),
      deps.runApprovalMode(from, caller.threadId, target));
    return preview.ok ? reply(200, { text: preview.value }) : reply(409, { error: preview.error });
  }

  async function delegate(readBody: () => Promise<unknown>, caller: C, from: BotRecord): Promise<DelegateInternalReply> {
    if (!deps.spine()) return reply(409, { error: "delegate needs the routing spine, which is off (features.routingSpine)" });
    const body = await readBody();
    const answer = await delegated(body, caller, from);
    if (answer.status !== 201) {
      const title = (body as { title?: unknown } | null)?.title;
      deps.handOffRefused?.(caller, `Not handed over${typeof title === "string" && title.trim() ? `, "${title.trim().slice(0, 80)}"` : ""}: ${String(answer.body.error ?? "it was refused")}`);
      return answer;
    }
    const tell = (body as { tell?: string }).tell?.trim();
    if (!tell) return answer;
    // What the lead has to read, or to add to its words, keeps the turn going.
    const more = ["heldUntil", "reviewNote", "reviewerNote"].some((key) => answer.body[key] !== undefined);
    return reply(answer.status, { ...answer.body, told: !more && await deps.told?.(caller, tell) === true });
  }

  async function delegated(body: unknown, caller: C, from: BotRecord): Promise<DelegateInternalReply> {
    const parsed = parseDelegateRequest(body);
    if (!parsed.ok) return reply(400, { error: parsed.error });
    const { tell } = body as { tell?: unknown };
    if (tell !== undefined && (typeof tell !== "string" || tell.trim().length > MAX_TELL)) return reply(400, { error: `tell is a text of at most ${MAX_TELL} characters` });
    return delegateRequest(parsed.value, caller, from);
  }

  /** A routed hand-off (F1, handoffs.ts): coordinate_bots, send_to_bot or
   * start_thread to a teammate that serves a routing role, outside a room.
   * It is delegate's run, from the same checks on: routed on the role's
   * tier, its thread frozen on the routed model, reviewed under the role's
   * assurance, and its result back to the sender as delegate's is. */
  async function handOff(caller: C, from: BotRecord, request: DelegateRequest): Promise<DelegateInternalReply> {
    if (!deps.spine()) return reply(409, { error: "a routed hand-off needs the routing spine, which is off (features.routingSpine)" });
    return delegateRequest(request, caller, from, true);
  }

  /** What one call chose counts for the requester's other calls until its run
   * is kept or its start has failed (in-use.ts). */
  async function delegateRequest(request: DelegateRequest, caller: C, from: BotRecord, handoff = false): Promise<DelegateInternalReply> {
    let giveBack = () => {};
    try {
      return await openRun(request, caller, from, handoff, (release) => { giveBack = release; });
    } finally {
      giveBack();
    }
  }

  async function openRun(given: DelegateRequest, caller: C, from: BotRecord, handoff: boolean, holds: (release: () => void) => void): Promise<DelegateInternalReply> {
    const spine = deps.spine();
    if (!spine) return reply(409, { error: "delegate needs the routing spine, which is off (features.routingSpine)" });
    let request = given;
    const fromThreadId = caller.threadId;
    const owner = deps.owner(from.id, fromThreadId);
    if (!owner) return reply(403, { error: "source conversation does not belong to sender" });
    // 1b-07: from a room, only the lead delegates, and only from an open task thread.
    const source = checkDelegateSource({ group: Boolean(owner.group), records: deps.roomThreads.records(), room: deps.roomThreads.roomOfThread(fromThreadId),
      leadBots: deps.leadBots, botId: from.id, threadId: fromThreadId });
    if (!source.ok) return reply(409, { error: source.error });
    const roomThreadId = source.roomThreadId;
    if (caller.depth >= deps.maxDepth) return reply(403, { error: handoff ? `${HANDOFF_NOT_ROUTABLE} This turn is already a teammate's hand-off, and its hand-offs cannot be routed further.` : "a delegated run cannot delegate further" });
    const right = delegationRight(spine, deps.roles(spine), caller, from);
    if (right) return reply(403, { error: handoff ? `${HANDOFF_NOT_ROUTABLE} Here ${right}.` : right });
    if (caller.openedThreads >= deps.maxThreadsOpened) {
      return reply(429, { error: `You have already opened ${deps.maxThreadsOpened} threads this turn, which is the limit. Do not retry: finish your turn and delegate the rest next time.` });
    }
    const targetCheck = checkTarget(request);
    if (!targetCheck.ok) return reply(400, { error: targetCheck.error });
    let target: BotRecord | null = null;
    // Where the run waits when no slot is free (P2-12): on the role, so the
    // first bound bot to free a slot takes it, or on the named bot.
    let waitOn: QueueTarget | null = null;
    // A check the lead asks for: nobody checks their own work here either.
    const checked = checkedRuns(spine, request, from.id);
    const makerBots = botsOf(checked.flatMap((runId) => spine.chains.makersOfRun(runId)));
    if ("botId" in targetCheck.value) {
      target = deps.bot(targetCheck.value.botId);
      if (!target) return reply(404, { error: "no such bot" });
      if (makerBots.includes(target.id)) return reply(409, { error: `That teammate cannot check this work: ${MADE_THE_WORK}. ${CHECK_NEEDS_ANOTHER}` });
    } else {
      // A role: Hattera picks a bound bot the lead may reach, by free capacity (P1-15).
      const roleId = targetCheck.value.role;
      const role = deps.roles(spine).find((candidate) => candidate.roleId === roleId);
      if (!role) return reply(404, { error: `There is no role ${roleId}; the roles are ${deps.roles(spine).map((candidate) => candidate.roleId).join(", ")}.` });
      const picked = pickRoleBot({ role, leadBotId: from.id, makers: makerBots, access: (botId) => deps.handoffRefusal(from, deps.bot(botId)),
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
    // A redo of work that the lead was to read itself is its verdict on it,
    // when the same lead asks in the same conversation, has not taken the work,
    // and nobody has written there since it was handed out: their words may
    // have changed what is wanted.
    const leadSendsBack = (run: Run) => (run.leadRead === "due" || run.leadRead === "approved") && run.requester?.botId === from.id && run.requester.threadId === fromThreadId
      && spine.runs.mergeOf(run.id) === null && !deps.personSpokeSince(fromThreadId, run.createdAt);
    // A run that starts now meets this check when its thread is opened.
    const refused = waitOn && target ? deps.handoffRefusal(from, target) : null;
    if (refused) return reply(403, { error: refused });
    const redo = request.previousRun ? checkRedo(request.previousRun, spine.runs, (run) => workSoFar(spine, run, leadSendsBack(run))) : null;
    if (redo && !redo.ok) return reply(409, { error: redo.error });
    const sentBack = redo && leadSendsBack(redo.value.run) ? redo.value.run.id : null;
    // Kept once the redo is a run, not when it was only asked for.
    const noteSentBack = () => { if (sentBack) spine.runs.setLeadRead(sentBack, "sent_back"); };
    if (redo) {
      const settled = settledForRedo(spine, redo.value.run, request.brief.decisions);
      if (!settled.ok) return reply(409, { error: settled.error });
      const matters = mattersFor(redo.value.run.brief?.brief.matters, request.brief.matters);
      request = { ...request, brief: { ...request.brief, ...(settled.value.length ? { decisions: settled.value } : {}), ...(matters.length ? { matters } : {}) } };
    }
    const world = await deps.world(spine);
    const related = request.relatedRun ? relatedRunOf(request.relatedRun, spine.runs.get(request.relatedRun), world.pool) : null;
    if (related && !related.ok) return reply(409, { error: related.error });
    // A fix mark (0084) names a run that delivered work: the report counts
    // that run's result as escaped.
    const fixRefused = request.fixesRelated && request.relatedRun ? fixTargetRefusal(request.relatedRun, spine.runs.get(request.relatedRun)) : null;
    if (fixRefused) return reply(409, { error: fixRefused });
    if (!redo && request.fixesRelated && request.relatedRun) {
      const matters = mattersFor(spine.runs.get(request.relatedRun)?.brief?.brief.matters, request.brief.matters);
      if (matters.length) request = { ...request, brief: { ...request.brief, matters } };
    }
    // A run's project is a registered project, kept by its id, and its
    // links stay in it (rnd/project-scope-plan.md 4.1, 4.3): checked before
    // any workspace is made.
    const asked = request.project ? resolveProject(request.project, spine.projects) : null;
    if (asked && !asked.ok) return reply(404, { error: asked.error });
    if (asked) request = { ...request, project: asked.value };
    const spaceProject = request.workspace ? askedProject({ projects: spine.projects, workspaces: spine.workspaces }, request.workspace) : null;
    if (asked && spaceProject && spaceProject !== asked.value) {
      return reply(409, { error: `project ${projectName(asked.value, spine.projects)} is not the project of the workspace the run works in (${projectName(spaceProject, spine.projects)})` });
    }
    const linkRefused = linkRefusal(spine, request, (asked ? asked.value : null) ?? spaceProject, redo?.value.run ?? null);
    if (linkRefused) return reply(409, { error: linkRefused });
    // The run's task risk before it is routed: the lead's, a redo's floor,
    // and the areas of its component the brief's files match.
    const risk = runRiskAtDispatch(spine, request, redo?.value.run ?? null);
    // A run that waits on a role has no bot yet: its approval level is what
    // the lead's own level guarantees (as route_preview by role).
    const judged = willBeJudged(spine, { ...request, risk: risk.level }, deps.roles(spine), from.id, (botId) => deps.handoffRefusal(from, deps.bot(botId)));
    const requesting = { botId: from.id, threadId: fromThreadId };
    const alongside = [...spine.runs.askedBy(from.id).filter((run) => run.requester?.threadId === fromThreadId && run.parentRunId === null && (run.status === "queued" || run.status === "running"))
      .map((run) => run.requested.instanceId), ...deps.askedAccounts?.(from.id, fromThreadId) ?? [], ...spine.inUse.taken(requesting)];
    const relatedRun = withMakers(spine, world, related?.value, checked);
    const selected = routeSelection({ ...request, risk: risk.level, judged }, world, deps.roles(spine), { botId: from.id, selection: deps.leadSelection(from, fromThreadId), alongside }, deps.engineFacts, redo?.value, relatedRun,
      deps.runApprovalMode(from, fromThreadId, target));
    // Only usage limits keep it from starting, and they end soon: the run is
    // kept and starts then, in place of a refusal the lead asks about again
    // and again (hold.ts).
    const held = selected.ok ? null : selected.held ?? null;
    if (!selected.ok && !held) return reply(409, { error: selected.error });
    const routed = { value: selected.ok ? selected.value : held! };
    if (held && !waitOn) {
      const away = target ? deps.handoffRefusal(from, target) : null;
      if (away) return reply(403, { error: away });
      // Whichever bot of the role is free then takes it.
      waitOn = "botId" in targetCheck.value ? { kind: "bot", id: targetCheck.value.botId } : { kind: "role", id: targetCheck.value.role };
      if (waitOn.kind === "role") target = null;
    }
    const selection = routed.value.selection;
    // The first fix of work a check found wrong, on the model that did it: the
    // bot that did it goes on in its own chat when it has room, unless the lead
    // named another.
    const fixed = redo && routed.value.decision?.constraints.fix?.runId === redo.value.run.id && sameSelection(redo.value.run.requested, selection) ? redo.value.run : null;
    const maker = fixed?.botId && fixed.threadId && !makerBots.includes(fixed.botId) && fixed.botId !== from.id ? deps.bot(fixed.botId) : null;
    const serves = maker !== null && ("botId" in targetCheck.value ? targetCheck.value.botId === maker.id
      : deps.roles(spine).find((role) => role.roleId === request.role)?.bots.includes(maker.id) === true);
    const ownChat = maker !== null && serves && deps.handoffRefusal(from, maker) === null;
    if (ownChat && !waitOn && deps.freeSlots(maker.id) > 0 && !waitingAhead(spine, { kind: "bot", id: maker.id })) target = maker;
    const modelKey = { instanceId: selection.instanceId, model: selection.model, variant: selection.variant ?? "" };
    holds(spine.inUse.take(requesting, [selection.instanceId]));
    // P2-20: the workspace the run works in, found or made before anything
    // else is written (making a worktree can take a while).
    let workspace: Workspace | null = null;
    let notes: string[] = [];
    if (request.workspace) {
      const roleId = routed.value.roleId ?? request.role;
      const writerClass = (roleId ? deps.roles(spine).find((role) => role.roleId === roleId)?.writerClass : undefined) ?? "writer";
      const relatedHeadSha = related?.value ? stampOf(spine.runs.get(request.relatedRun!))?.headSha ?? null : null;
      try {
        workspace = await resolveWorkspace({ projects: spine.projects, workspaces: spine.workspaces, gitKind: spine.gitKind }, request.workspace,
          { writerClass, relatedHeadSha, previousWorkspaceId: redo?.value.run.workspaceId ?? null });
        if (writerClass === "writer") notes = await notesFor(spine, workspace, request.brief.files ?? []);
      } catch (error) {
        if (error instanceof WorkspaceError) return reply(error.status, { error: error.message });
        throw error;
      }
    }
    // A4: a review checkout made for this call that no run took (the call
    // returned early or threw) is not left behind.
    const madeReview = workspace?.purpose === "review" && request.workspace && !("workspaceId" in request.workspace) ? workspace.id : null;
    try {
      const projected = runProject(asked ? asked.value : undefined, workspace);
      if (!projected.ok) return reply(409, { error: projected.error });
      // D7: the lead's own manual QA goes ahead, and it hears when Hattera
      // already reviews that work.
      const reviewNote = manualQaNote(spine, deps.roles(spine), routed.value.roleId ?? request.role, from.id, request.relatedRun ? spine.runs.get(request.relatedRun) : null, workspace);
      // Without a project of its own, nor a redone run's (which the run store
      // gives it), the run takes its related run's, when that is registered.
      const registered = (runId: string | undefined) => {
        const found = runId ? spine.runs.project(runId) : null;
        return found !== null && spine.projects.get(found) ? found : undefined;
      };
      const project = projected.value ?? (registered(redo?.value.run.id) ? undefined : registered(request.relatedRun));
      // Discovery can yield: the turn must still be live before anything is written.
      if (!deps.live(caller)) return reply(401, { error: "the internal turn capability has expired" });
      const canSubmit = deps.canSubmit(selection.instanceId);
      // The run sees only what everyone the delegating turn answers may see:
      // a delegated run's own audience, else the people in its thread.
      const audience = (caller.delegatedRunId ? spine.runs.audience(caller.delegatedRunId) : null) ?? turnAudience(deps.threadSenders(fromThreadId));
      const roleId = routed.value.roleId ?? request.role;
      // A worker's run asking for a child is no person's turn.
      const askedIn = caller.delegatedRunId ? null : deps.askingTurn?.(caller) ?? null;
      const runFields = {
        requested: selection, selectionSource: routed.value.source, audience, ...(roleId ? { roleId } : {}), ...(request.reason ? { reason: request.reason } : {}),
        request, ...(redo?.value ? { previousRunId: redo.value.run.id } : {}), requester: { botId: from.id, threadId: fromThreadId },
        ...(askedIn ? { requesterTurnId: askedIn } : {}),
        ...(request.onParentCancel ? { onParentCancel: request.onParentCancel } : {}),
        ...(workspace ? { workspaceId: workspace.id } : {}),
        ...(project ? { project } : {}),
        risk,
      };
      // The review group the lead names (0083), per its conversation; made
      // with the run that first names it.
      const groupOf = () => (request.reviewGroup ? { reviewGroupId: spine.chains.ensureGroup({ botId: from.id, threadId: fromThreadId }, request.reviewGroup).id } : {});
      const groupBody = request.reviewGroup ? { reviewGroup: request.reviewGroup } : {};
      // Only when Hattera raised the level: the answer says so in one line.
      const raised = raisedText(routed.value.decision?.raised);
      const raisedBody = raised ? { levelNote: raised.trim() } : {};
      if (waitOn) {
        const queueTarget = waitOn;
        // The run, its decision, its room thread link and its place in line
        // land together: a restart finds it waiting, or finds nothing.
        const run = spine.runs.atomic(() => {
          const decision = routed.value.decision ? spine.routeDecisions.record(routed.value.decision) : null;
          const waiting = spine.delegations.openWaiting({ ...runFields, ...(target ? { botId: target.id } : {}), ...(decision ? { routeDecisionId: decision.id } : {}), ...groupOf() });
          noteSentBack();
          spine.chains.giveNotes(waiting.id, notes);
          if (roomThreadId) spine.roomThreadRuns.link(roomThreadId, waiting.id);
          const payload: QueuedRunPayload = { title: request.title, request, depth: caller.depth, origin: deps.origin(caller), ...(roomThreadId ? { roomThreadId } : {}), ...(held ? { held: true as const } : {}), ...(ownChat ? { ownChat: true as const } : {}) };
          spine.queue.enqueue({ kind: "run", ref: waiting.id, target: queueTarget, payload });
          return waiting;
        });
        caller.openedThreads += 1;
        deps.queueChanged();
        const reviewerNote = noReviewerNote(run, deps.roles(spine), from.id, (botId) => deps.handoffRefusal(from, deps.bot(botId)));
        return reply(201, {
          runId: run.id, title: request.title, requested: selection, modelId: candidateId(modelKey), state: "waiting", risk: riskBody(risk), project: projectLabels(spine.runs, spine.projects, fromThreadId, [run.id]).get(run.id)!, ...(reviewNote ? { reviewNote } : {}), ...(reviewerNote ? { reviewerNote } : {}), ...raisedBody, ...groupBody,
          waitingOn: queueTarget.kind === "role" ? { role: queueTarget.id } : { botId: queueTarget.id, botName: target?.name ?? queueTarget.id },
          ...(target ? { botId: target.id, botName: target.name } : {}),
          position: spine.queue.position("run", run.id) ?? 1,
          ...(held ? { heldUntil: new Date(held.until).toISOString() } : {}),
          approvalRequired: deps.approvalRequired(from, fromThreadId),
          ...(roomThreadId ? { resultCard: true } : {}),
        });
      }
      const worker = target!;
      const goesOnIn = ownChat ? ownChatOf(spine, { previousRunId: redo!.value.run.id, requested: selection, workspaceId: workspace?.id ?? null, audience }, from, fromThreadId, worker) : undefined;
      let runId = "";
      let runRole: string | undefined;
      const opened = deps.openHandoff(caller, from, fromThreadId, owner, worker, {
        title: request.title,
        oneWay: false,
        modelSelection: selection,
        ...(goesOnIn ? { continueIn: goesOnIn } : {}),
        onThreadCreated: (task) => {
          const decision = routed.value.decision ? spine.routeDecisions.record(routed.value.decision) : null;
          runRole = roleId;
          runId = spine.delegations.open({ ...runFields, botId: worker.id, threadId: task.threadId, ...(decision ? { routeDecisionId: decision.id } : {}), ...groupOf() }).id;
          spine.chains.giveNotes(runId, notes);
          // The worker's engine starts in the workspace, never its bot's folder.
          if (workspace) deps.pinWorkingFolder?.(worker.id, task.threadId, spine.gitKind.pathOf(workspace.id));
          if (roomThreadId) spine.roomThreadRuns.link(roomThreadId, runId);
        },
        message: () => briefText(request, runId, canSubmit,
          deps.knowledgeEnvelope?.({ runId, botId: worker.id, roleId: runRole, audience, request, fromBotId: from.id, fromThreadId, agentsTools: canSubmit }) ?? "", lacksTestCommand(spine, workspace?.id), notesText(spine.chains.notesGiven([runId])), goesOnIn ? OWN_CHAT : redoHandover(request, spine.runs)),
        ...(roomThreadId ? { roomThreadStart: () => startLine(worker.name, runId) } : {}),
        onQueueRefused: (_task, error) => spine.delegations.abandon(runId, error),
      });
      // A handoff refused on a full queue leaves no redo, and no verdict.
      if (opened.status === 201) noteSentBack();
      if (opened.status === 201 && typeof opened.body.delegationId === "string") spine.delegations.bindHandoff(runId, opened.body.delegationId);
      const reviewerNote = opened.status === 201 ? noReviewerNote(spine.runs.get(runId), deps.roles(spine), from.id, (botId) => deps.handoffRefusal(from, deps.bot(botId))) : null;
      return reply(opened.status, opened.status === 201 ? { ...opened.body, runId, requested: selection, modelId: candidateId(modelKey), risk: riskBody(risk), project: projectLabels(spine.runs, spine.projects, fromThreadId, [runId]).get(runId)!, ...(roomThreadId ? { resultCard: true } : {}), ...(reviewNote ? { reviewNote } : {}),
        ...(reviewerNote ? { reviewerNote } : {}), ...raisedBody, ...groupBody,
        ...(workspace ? { workspace: { id: workspace.id, purpose: workspace.purpose, branch: workspace.branch, path: spine.gitKind.pathOf(workspace.id) } } : {}) } : opened.body);
    } finally {
      if (madeReview && spine.runs.list({ workspaceId: madeReview }).length === 0) await discardUnused(spine, madeReview);
    }
  }

  /** Entries already waiting that a new run for `target` must not pass
   * (first in, first out per target, P2-12): for a role, runs waiting on
   * it; for a bot, entries waiting on it and runs waiting on a role it
   * serves. */
  function waitingAhead(spine: RoutingSpine, target: QueueTarget): boolean {
    const roles = deps.roles(spine);
    // A run waiting on a role is ahead of this bot only when the bot is one
    // of that role's usable bots for its requester (queuedRunCandidates).
    // One held for a usage limit is behind whatever may start now.
    return spine.queue.entries().some((entry) => heldBack(spine, entry) !== null ? false : entry.target.kind === target.kind && entry.target.id === target.id
      || (target.kind === "bot" && entry.target.kind === "role" && entry.kind === "run" && queuedRunCandidates(spine, entry, roles, queueAccess).bots.includes(target.id)));
  }

  /** The thread the run before did its work in, when a fix of that work can go
   * on there: the same bot, model, work copy and people (whoever wrote in it
   * too), no other run has gone on in it since, and the thread itself can take
   * it (canGoOnIn). */
  function ownChatOf(spine: RoutingSpine, fix: { previousRunId: string | null; requested: ModelSelection; workspaceId: string | null; audience: readonly string[] | null }, from: BotRecord, fromThreadId: string, target: BotRecord): string | undefined {
    const before = fix.previousRunId ? spine.runs.get(fix.previousRunId) : null;
    if (!before?.threadId || before.botId !== target.id || before.workspaceId !== fix.workspaceId || !sameSelection(before.requested, fix.requested)) return undefined;
    const people = (audience: readonly string[] | null) => JSON.stringify([...(audience ?? [])].sort());
    const wrote = deps.threadSenders(before.threadId);
    if (people(spine.runs.audience(before.id)) !== people(fix.audience) || (wrote.length > 0 && people(turnAudience(wrote)) !== people(fix.audience))) return undefined;
    if (spine.runs.list({ threadId: before.threadId, kind: "delegation" }).at(-1)?.id !== before.id) return undefined;
    return deps.canGoOnIn?.(from, fromThreadId, target, before.threadId, fix.requested) ? before.threadId : undefined;
  }

  /** A run waiting in the capacity queue starts on `botId`, which has a
   * free slot (P2-12): its thread is created on that bot (a first fix goes on
   * in the thread of the work it fixes), the run gets the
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
    // The bot picked became unusable since the plan (gone, hidden, out of
    // reach): a review chain's review leaves the line and waits for a
    // reviewer, using no attempt (review-chain.ts reviewLeavesLine), as the
    // drain does for one no bot can take; any other run fails.
    const unusable = (why: string) => (spine.chains.reviewLeavesLine(run.id) ? null : fail(why));
    const target = deps.bot(botId);
    if (!target) return unusable("the teammate it waited for is gone");
    const refused = deps.handoffRefusal(lead, target);
    if (refused) return unusable(refused);
    const { frozen: _frozen, ...requested } = run.requested;
    const canSubmit = deps.canSubmit(requested.instanceId);
    const request = payload.request;
    const goesOnIn = payload.ownChat
      ? ownChatOf(spine, { previousRunId: run.previousRunId, requested: requested as ModelSelection, workspaceId: run.workspaceId, audience: spine.runs.audience(run.id) }, lead, leadThreadId, target) : undefined;
    const opened = deps.openQueuedHandoff(lead, leadThreadId, owner, target, {
      title: payload.title,
      ...(goesOnIn ? { continueIn: goesOnIn } : {}),
      modelSelection: requested as ModelSelection,
      depth: payload.depth,
      origin: payload.origin,
      onThreadCreated: (task) => {
        spine.runs.atomic(() => {
          spine.delegations.assign(run.id, target.id, task.threadId, request);
          spine.queue.remove("run", run.id);
        });
        // P2-20: a run that waited for a slot still works in its workspace.
        if (run.workspaceId) deps.pinWorkingFolder?.(target.id, task.threadId, spine.gitKind.pathOf(run.workspaceId));
      },
      message: () => briefText(request, run.id, canSubmit,
        deps.knowledgeEnvelope?.({ runId: run.id, botId: target.id, roleId: run.roleId ?? undefined, audience: spine.runs.audience(run.id) ?? [], request, fromBotId: lead.id, fromThreadId: leadThreadId, agentsTools: canSubmit }) ?? "",
        lacksTestCommand(spine, run.workspaceId), notesText(spine.chains.notesGiven([run.id])), goesOnIn ? OWN_CHAT : redoHandover(request, spine.runs)),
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
    // A review chain's review takes a verdict and findings, its rework the
    // answers to them; no other run sees those fields (review-chain.ts).
    const step = spine.chains.stepOf(caller.delegatedRunId);
    const parsed = parseSubmittedResult(await readBody(), step?.step);
    if (!parsed.ok) return reply(400, { error: parsed.error });
    if (spine.delegations.live(caller.threadId, from.id)?.id !== caller.delegatedRunId) {
      return reply(409, { error: "this run is no longer live" });
    }
    let result = parsed.value;
    // A1: a breaks quote that is no line of the brief goes back to the
    // reviewer once or twice, so it can fix the quote or say none in this
    // run; after that the submission is taken, the quote stored unverified.
    if (step?.step === "review" && result.review) {
      const refused = spine.chains.quoteRefusal(caller.delegatedRunId, result);
      if (refused) return reply(400, { error: refused });
    }
    if (step?.step === "rework" && result.findingResponses?.length) {
      const asked = new Set(spine.chains.findings(step.chainId).filter((finding) => finding.round === step.round).map((finding) => finding.id));
      const unknown = result.findingResponses.find((response) => !asked.has(response.findingId));
      if (unknown) return reply(400, { error: `finding ${unknown.findingId} is not one of the findings this rework was given (${[...asked].join(", ") || "none"})` });
    }
    // Q53: a run in a workspace says "done" only when the project's tests
    // pass there; Hattera runs them itself and stamps what it found.
    const run = spine.runs.get(caller.delegatedRunId);
    // A review checkout is thrown away and its run's work is the verdict:
    // no tests are owed there.
    const writes = run?.workspaceId ? spine.workspaces.get(run.workspaceId)?.purpose !== "review" : false;
    // A4: a review judges the commit it was given (reviewDoneRefusal). Only
    // its done waits on a readable check: partial and failed are taken as
    // they are. What its tools changed is named on the result, which the
    // chain report shows.
    const reviewing = Boolean(run?.workspaceId) && !writes;
    if (run?.workspaceId && reviewing) {
      let check: ReviewCheck | null = null;
      try {
        check = await spine.gitKind.reviewCheck(run.workspaceId);
      } catch (error) {
        if (result.status === "done") {
          return reply(error instanceof WorkspaceError ? error.status : 500, { error: `the review checkout could not be read, so "done" is not taken yet: ${error instanceof Error ? error.message : String(error)}` });
        }
      }
      if (check) {
        const refused = result.status === "done" ? reviewDoneRefusal(check, result.review?.verdict ?? null) : null;
        if (refused) return reply(409, { error: refused });
        const changed = [...check.tracked, ...check.untracked];
        if (changed.length) result = { ...result, checkoutChanged: changed.slice(0, CHECKOUT_CHANGED_LIMIT) };
      }
    }
    let testedHead: string | null = null;
    if (result.status === "done" && run?.workspaceId && writes) {
      const gate = await gateFor(spine, { runId: run.id, workspaceId: run.workspaceId });
      if ("refused" in gate) return gate.refused;
      testedHead = gate.head;
      if (gate.checks) result = { ...result, checks: gate.checks };
    }
    let raise: RunRisk | null = null;
    if (run?.workspaceId) {
      // Stamped by the harness from git, whatever the model said (P2-20).
      try {
        const stamped = await workspaceStamp(spine, run.workspaceId, run.id);
        // The stamp names the commit the gate saw, or the done is not taken.
        if (testedHead !== null && stamped.stamp.headSha !== testedHead) {
          return reply(409, { error: `"done" is refused: the work copy moved from commit ${testedHead.slice(0, 12)} to ${stamped.stamp.headSha.slice(0, 12)} after Hattera checked it. Submit again once nothing else changes it.` });
        }
        result = { ...result, workspace: stamped.stamp };
        // A writing run's done or partial change that touches a declared
        // risk area above the run's risk raises it, recorded with the
        // result (slice 2), before the review chain decides: a lasting
        // partial is reviewed too (C10).
        if ((result.status === "done" || result.status === "partial") && writes) {
          raise = doneRaise(run.risk.level, componentAreas(spine, run.workspaceId), stamped.paths)
            ?? ownChecksRaise(run.risk.level, ownChecksAt(spine.runs.checkRounds, run.id, stamped.stamp.headSha));
        }
      } catch (error) {
        // A review's partial or failed is taken unstamped (A4).
        if (!reviewing || result.status === "done") {
          return reply(error instanceof WorkspaceError ? error.status : 500, { error: `the workspace could not be read, so the result is not taken yet: ${error instanceof Error ? error.message : String(error)}` });
        }
      }
    }
    // The result and the raise land together, or neither does.
    const accepted = spine.runs.atomic(() => {
      const taken = spine.delegations.submit(caller.threadId, from.id, result);
      if (taken.ok && raise) spine.runs.raiseRisk(taken.value.id, raise);
      if (taken.ok && step?.step === "review") spine.chains.submissionTaken(taken.value.id);
      return taken;
    });
    if (!accepted.ok) return reply(409, { error: accepted.error });
    const endsTurn = await deps.handedIn?.(caller, result) === true;
    return reply(200, { runId: accepted.value.id, status: result.status, ...(endsTurn ? { endsTurn } : {}), ...(result.truncated ? { truncated: true } : {}), ...(result.checks ? { checked: result.checks.length } : {}) });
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
      // A run's own full round of tests is evidence for its commit, as the
      // gate's is (check-gate.ts); one a filter narrowed is not.
      const round = own && !filter && (!kinds || kinds.includes("test")) ? { runId: own.id, workspaceId } : null;
      const before = round ? await readWorkCopy(spine.gitKind, workspaceId) : null;
      const results = round && before ? await runCommands(spine, round, before, kinds)
        : await spine.checks.run({ workspaceId, runId: own?.id ?? null, ...(kinds ? { kinds } : {}), ...(filter ? { filter } : {}) });
      const after = round && before ? await closeRound(spine, round, before, results) : null;
      // Null: no command gave a verdict, so nothing passed or failed.
      const state = roundState(results[0]?.sha ?? "", results);
      const { kind } = state;
      // What a work copy held beside its commit was checked with it, whoever
      // asked: that says nothing about the commit, clean or not.
      const beside = results.find((result) => result.uncommitted)?.uncommitted;
      const unfit = beside ? `the work copy holds changes no commit has: ${namedFiles(beside)}` : before && after ? changedMeanwhile(before, after) : null;
      const second = results.find((result) => result.startResults)?.startResults;
      const judged = "ownChecks" in state && state.ownChecks ? `\n${ownChecksText(state.ownChecks, "startChecks" in state ? state.startChecks : undefined)}.${second ? `\n${checksText(second, CHECKS_TEXT_LIMIT / 2)}` : ""}` : "";
      return reply(200, { text: `${checksText(results)}${judged}${unfit === null ? "" : `\n${noVerdictText(unfit)}.`}`, passed: unfit !== null ? null : kind === "passed" ? true : kind === "failed" || kind === "start_checks_failed" ? false : null });
    } catch (error) {
      if (error instanceof WorkspaceError) return reply(error.status, { error: error.message });
      throw error;
    }
  }

  /** integrate: Hattera merges a lead's finished slices, in order, into an
   * integration workspace and runs the combined checks (C8). A lead's
   * tool: a delegated run's worker merges nothing. */
  async function integrateRuns(readBody: () => Promise<unknown>, caller: C, from: BotRecord): Promise<DelegateInternalReply> {
    const spine = deps.spine();
    if (!spine) return reply(409, { error: "integrate needs the routing spine, which is off" });
    if (caller.delegatedRunId) return reply(403, { error: "a delegated run does not integrate; its lead does" });
    const parsed = parseIntegrate(await readBody());
    if (!parsed.ok) return reply(400, { error: parsed.error });
    const mine = spine.runs.askedBy(from.id, {});
    // D5: the lead accepts a pending, blocked or unreviewed review only
    // below high risk (normal, or a sampled low-risk review), with a reason, run by run; the acceptance is recorded and
    // the run's open findings become accepted-open. At high risk only the
    // owner may (POST /api/routing/runs/:id/accept-review, Needs you's
    // Accept), so it is refused here, saying where the owner does it.
    for (const accept of parsed.value.acceptReview ?? []) {
      if (!parsed.value.runs.includes(accept.runId)) return reply(400, { error: `accept_review names run ${accept.runId}, which this call does not integrate` });
      if (!mine.some((run) => run.id === accept.runId)) return reply(404, { error: `there is no run ${accept.runId} among the runs you asked for` });
      const accepted = spine.chains.acceptReview(accept.runId, accept.reason, `lead ${from.id}`);
      if (!accepted.ok) return reply(409, { error: accepted.error });
    }
    try {
      const result = await integrate({ runs: spine.runs, workspaces: spine.workspaces, leases: spine.leases, gitKind: spine.gitKind, projects: spine.projects, checks: spine.checks,
        notices: deliveredNotices(spine), reviewRefusal: (run) => spine.chains.integrateRefusal(run) }, parsed.value, mine);
      return reply(200, {
        text: integrateText(result), workspaceId: result.workspaceId, branch: result.branch, head: result.head,
        merged: result.entries.filter((entry) => entry.outcome === "merged").length, entries: result.entries.length,
      });
    } catch (error) {
      if (error instanceof WorkspaceError) return reply(error.status, { error: error.message });
      throw error;
    }
  }

  /** request_review (0083): one review of a review group's integration
   * head, per component. A lead's tool: a delegated run's worker asks for
   * no review. */
  async function requestGroupReview(readBody: () => Promise<unknown>, caller: C, from: BotRecord): Promise<DelegateInternalReply> {
    const spine = deps.spine();
    if (!spine) return reply(409, { error: "request_review needs the routing spine, which is off" });
    if (caller.delegatedRunId) return reply(403, { error: "a delegated run does not request reviews; its lead does" });
    const body = await readBody();
    const read = readRunOf(body);
    if (read !== null) {
      const run = spine.runs.get(read);
      const mine = run?.requester?.botId === from.id && run.requester.threadId === caller.threadId;
      if (!run || !mine || (run.leadRead !== "due" && run.leadRead !== "approved") || testsToRead(run.result as DelegatedResult | null) === null) {
        return reply(409, { error: `run ${read} does not wait for your word: run_id is for work whose report says that you are its reader and that it changed tests` });
      }
      if (run.leadRead === "due") spine.runs.setLeadRead(run.id, "approved");
      return reply(200, { text: `Kept: you read run ${run.id}, its tests too, and it is right. It can be merged.` });
    }
    const parsed = parseRequestReview(body);
    if (!parsed.ok) return reply(400, { error: parsed.error });
    try {
      const outcome = await requestReview({ runs: spine.runs, chains: spine.chains, workspaces: spine.workspaces, gitKind: spine.gitKind, projects: spine.projects },
        { botId: from.id, threadId: caller.threadId }, parsed.value);
      if (!outcome.ok) return reply(outcome.status, { error: outcome.error });
      return reply(outcome.created ? 201 : 200, { text: requestReviewText(outcome), chainId: outcome.chain.id, state: outcome.chain.state, created: outcome.created });
    } catch (error) {
      if (error instanceof WorkspaceError) return reply(error.status, { error: error.message });
      throw error;
    }
  }

  /** propose_checks: a worker proposes check commands for the component it
   * works in, for the owner to approve. Stored only: nothing runs. */
  async function proposeChecks(readBody: () => Promise<unknown>, caller: C, from: BotRecord): Promise<DelegateInternalReply> {
    const spine = deps.spine();
    if (!spine || !caller.delegatedRunId) return reply(403, { error: "only a delegated run's worker proposes check commands" });
    const parsed = parseProposeChecks(await readBody());
    if (!parsed.ok) return reply(400, { error: parsed.error });
    const run = spine.runs.get(caller.delegatedRunId);
    const workspace = run?.workspaceId ? spine.workspaces.get(run.workspaceId) : null;
    if (!run || !workspace) return reply(409, { error: "this run works in no project workspace, so it has no component to propose check commands for" });
    // Only for the component the run works in: the one it ran commands in.
    const project = spine.projects.get(workspace.projectId);
    const asked = parsed.value;
    if (!project || (asked.project !== project.id && asked.project !== project.name)) {
      return reply(403, { error: `this run works in ${project?.name ?? workspace.projectId}; propose check commands for that project only` });
    }
    if (asked.component !== undefined && asked.component !== workspace.componentId) {
      return reply(403, { error: `this run works in component ${workspace.componentId}; propose check commands for that component only` });
    }
    try {
      const proposal = createCheckProposals({ db: spine.hdb.db, projects: spine.projects })
        .propose({ projectId: project.id, componentId: workspace.componentId, runId: run.id, botId: from.id, commands: asked.commands });
      const where = project.components.length > 1 ? `${project.name} (${workspace.componentId})` : project.name;
      deliveredNotices(spine)(`checks_proposed:${proposal.id}`, {
        topic: "checks_proposed", workspaceId: null, proposalId: proposal.id,
        message: `${from.name} proposes check commands for ${where}: ${proposal.commands.map((command) => command.cmd.join(" ")).join("; ")}. Approve or dismiss them in Settings, Projects.`,
      });
      return reply(201, { proposalId: proposal.id, commands: proposal.commands.length });
    } catch (error) {
      if (error instanceof ProjectError) return reply(error.status, { error: error.message });
      throw error;
    }
  }

  async function listRuns(readBody: () => Promise<unknown>, caller: C, from: BotRecord): Promise<DelegateInternalReply> {
    const spine = deps.spine();
    if (!spine) return reply(409, { error: "the routing spine is off" });
    const parsed = parseListRuns(await readBody());
    if (!parsed.ok) return reply(400, { error: parsed.error });
    const { root, status, since } = parsed.value;
    const project = parsed.value.project ? resolveProject(parsed.value.project, spine.projects) : null;
    if (project && !project.ok) return reply(404, { error: project.error });
    const runs = spine.runs.askedBy(from.id, { ...(root ? { rootRunId: root } : {}), ...(status ? { status } : {}), ...(since !== undefined ? { since } : {}),
      ...(project ? { project: project.value } : {}) });
    const counts = projectCountLine(spine.runs.askedByProjects(from.id), threadProject(spine.runs, caller.threadId), spine.projects);
    return reply(200, { text: listRunsText(runs, parsed.value, { ...runsView(spine, caller.threadId, runs, parsed.value.detailed), counts }) });
  }

  async function getRun(readBody: () => Promise<unknown>, caller: C, from: BotRecord): Promise<DelegateInternalReply> {
    const spine = deps.spine();
    if (!spine) return reply(409, { error: "the routing spine is off" });
    const body = await readBody();
    const runId = body && typeof body === "object" && typeof (body as { runId?: unknown }).runId === "string" ? (body as { runId: string }).runId.trim() : "";
    if (!runId) return reply(400, { error: "run_id is required" });
    const run = spine.runs.get(runId);
    // A run the lead did not ask for reads as missing, not as forbidden.
    if (!run || !readableBy(run, from.id, (id) => spine.runs.get(id))) return reply(404, { error: `there is no run ${runId} among the runs you asked for` });
    return reply(200, { text: getRunText(run, spine.runs.segments.list(run.id), chainLines(spine.chains, run), runsView(spine, caller.threadId, [run], true)) });
  }

  const handle = async function handle(method: string, path: string, readBody: () => Promise<unknown>, caller: C, sender: BotRecord): Promise<DelegateInternalReply | null> {
    if (method !== "POST") return null;
    if (path === "/api/internal/route-preview") return routePreview(readBody, caller, sender);
    if (path === "/api/internal/delegate") return delegate(readBody, caller, sender);
    if (path === DELEGATED_RESULT_PATH) return submitResult(readBody, caller, sender);
    if (path === "/api/internal/runs/list") return listRuns(readBody, caller, sender);
    if (path === "/api/internal/runs/get") return getRun(readBody, caller, sender);
    if (path === RUN_CHECKS_PATH) return runChecks(readBody, caller, sender);
    if (path === INTEGRATE_PATH) return integrateRuns(readBody, caller, sender);
    if (path === PROPOSE_CHECKS_PATH) return proposeChecks(readBody, caller, sender);
    if (path === REQUEST_REVIEW_PATH) return requestGroupReview(readBody, caller, sender);
    return null;
  };
  return Object.assign(handle, { dispatchQueued, handOff });
}

/** Why the new run may not name its previous_run or related_run: that run
 * is in another project than the new run's (`own`: the lead's project, else
 * its workspace's). A run with no project of its own takes its redone run's
 * (runs.ts), so its related_run is checked against that. */
export function linkRefusal(spine: { runs: Pick<RoutingSpine["runs"], "project">; projects: ProjectRegistry }, request: Pick<DelegateRequest, "relatedRun" | "fixesRelated">, own: string | null, previous: Pick<Run, "id"> | null): string | null {
  const previousProject = previous ? spine.runs.project(previous.id) : null;
  const redo = previous ? crossProjectRefusal("previous_run", previous.id, own, previousProject, spine.projects) : null;
  if (redo || !request.relatedRun) return redo;
  return crossProjectRefusal(request.fixesRelated ? "related_run (fixes_related)" : "related_run", request.relatedRun, own ?? previousProject, spine.runs.project(request.relatedRun), spine.projects);
}

/** What list_runs and get_run add to each run: its project relative to the
 * asking thread, how its work was checked and, detailed, its component and
 * branch. */
export function runsView(spine: { checkStates: Pick<RoutingSpine["checkStates"], "shown">; runs: RunProjectStore & Pick<RoutingSpine["runs"], "reviewedByAnother">; projects: ProjectRegistry; workspaces: Pick<RoutingSpine["workspaces"], "get"> }, threadId: string, runs: readonly Run[], detailed: boolean): RunsView {
  const projects = projectLabels(spine.runs, spine.projects, threadId, runs.map((run) => run.id));
  const checkState = (run: Run) => spine.checkStates.shown(run);
  const reviewedByAnother = (run: Run) => spine.runs.reviewedByAnother(run);
  if (!detailed) return { projects, checkState, reviewedByAnother };
  return { projects, checkState, reviewedByAnother, place: (run) => placeText(run, run.workspaceId ? spine.workspaces.get(run.workspaceId) : null) };
}

/** The workspace stamp on a run's result, if it has one. */
function stampOf(run: Run | null): WorkspaceStamp | null {
  return (run?.result as DelegatedResult | null | undefined)?.workspace ?? null;
}

/** A review checkout no run took is discarded; a failure is logged, and
 * the boot sweep tries again (review-checkouts.ts). */
async function discardUnused(spine: Pick<RoutingSpine, "gitKind">, workspaceId: string): Promise<void> {
  await spine.gitKind.remove(workspaceId).catch((error: unknown) =>
    console.error(`[delegate] could not discard review checkout ${workspaceId}: ${error instanceof Error ? error.message : String(error)}`));
}

/** Paths of a review checkout's changed files kept on the result. */
export const CHECKOUT_CHANGED_LIMIT = 20;

/** Why a review run's done is refused (A4), or null. A review judges the
 * commit it was given:
 * - HEAD must be that commit, detached: another commit or a branch there
 *   refuses any done;
 * - an approve (or a done with no verdict, a lead's own review) is refused
 *   while a tracked file differs from the manifest Hattera recorded at its
 *   checkout, a file was added to the index, or a new untracked file exists:
 *   it would approve other code. Files the repository's own .gitignore
 *   files ignore are not checked. A "changes" verdict
 *   stands, since its findings are evidence either way. */
export function reviewDoneRefusal(check: ReviewCheck, verdict: "approve" | "changes" | null): string | null {
  const sha = check.reviewed;
  if (check.moved) {
    const where = check.onBranch ? `a branch (at ${check.head.slice(0, 12)})` : check.head.slice(0, 12);
    return `your checkout's HEAD moved from the reviewed commit ${sha.slice(0, 12)} to ${where}, so a verdict from it would not be about the work you were given. `
      + `Put HEAD back with git checkout --detach ${sha}, judge that commit, and submit again. Do not commit or switch branches in a review checkout.`;
  }
  if (verdict === "changes") return null;
  const listed = (files: readonly string[]) => {
    const shown = files.slice(0, CHECKOUT_CHANGED_LIMIT);
    return `${shown.join(", ")}${files.length > shown.length ? `, and ${files.length - shown.length} more` : ""}`;
  };
  const parts: string[] = [];
  if (check.tracked.length) parts.push(`tracked files differ from it: ${listed(check.tracked)}`);
  if (check.untracked.length) parts.push(`new untracked files are there: ${listed(check.untracked)}`);
  if (!parts.length) return null;
  return `your checkout is not the reviewed commit ${sha.slice(0, 12)} as it was given, so an approval would be of other code: ${parts.join("; ")}. `
    + `Restore tracked files with git checkout ${sha} -- . (or put your changes aside with git stash -u), drop files you added to the index with git rm --cached <path>, `
    + `clear skip-worktree or assume-unchanged marks with git update-index --no-skip-worktree --no-assume-unchanged <path>, delete the new untracked files, and submit again. `
    + `Files the repository's own .gitignore files or the owner's global excludes file ignore are not checked.`;
}

/** The done gate for a worker's submit_result: the commit it passed on, with
 * the checks that ran there, or the refusal the worker reads. */
async function gateFor(spine: Pick<RoutingSpine, "gitKind" | "checks" | "runs">, at: { runId: string; workspaceId: string }): Promise<{ head: string; checks?: DelegatedResult["checks"] } | { refused: DelegateInternalReply }> {
  let gate;
  try {
    gate = await runGate(spine, at);
  } catch (error) {
    return { refused: reply(error instanceof WorkspaceError ? error.status : 500, { error: `the workspace could not be read, so "done" is not taken: ${errorText(error)}` }) };
  }
  if (gate.kind === "not_clean") return { refused: reply(409, { error: `"done" is refused: ${gate.why}. Then submit again.` }) };
  if (gate.kind === "could_not_run") {
    return { refused: reply(gate.error instanceof WorkspaceError ? gate.error.status : 500, { error: `the tests could not be run, so "done" is not taken: ${gate.why}` }) };
  }
  if (gate.kind === "no_commands") return { head: gate.head };
  const refused = doneRefusal(gate.results);
  if (refused) return { refused: reply(409, { error: gate.left ? `${refused}\nAlso, ${gate.left}.` : refused }) };
  return { head: gate.head, checks: ranChecks(gate.results) };
}

/** Where a workspace run's work stands: its head and its change, and the
 * paths that change touches (relative to the component's root). Which commits
 * it is, is recorded with it (commit-makers.ts). */
export async function workspaceStamp(spine: RoutingSpine, workspaceId: string, runId: string): Promise<{ stamp: WorkspaceStamp; paths: string[] }> {
  const workspace = spine.workspaces.get(workspaceId);
  if (!workspace) throw new WorkspaceError(404, `there is no workspace ${workspaceId}`);
  const headSha = await spine.gitKind.head(workspaceId);
  const from = workspace.purpose === "review" ? null : await workBase(spine, workspace, runId, headSha);
  const diff = await spine.gitKind.diff(workspaceId, from ? { base: from.base } : {});
  if (from) await spine.gitKind.noteWork(workspaceId, { id: runId, head: headSha, base: from.base, merged: from.merged, copies: [workspaceId] });
  spine.workspaces.setHead(workspaceId, headSha);
  const shown = from ? await workShown(spine, workspace, { base: from.base, head: headSha, totals: diff.totals }) : {};
  return { stamp: { workspaceId, purpose: workspace.purpose, branch: workspace.branch, headSha, ...(from ? { baseSha: from.base } : {}), diff: diff.totals, ...shown }, paths: diff.files.map((file) => file.path) };
}

/** The declared risk areas of the component a workspace belongs to. */
function componentAreas(spine: Pick<RoutingSpine, "workspaces" | "projects">, workspaceId: string) {
  const workspace = spine.workspaces.get(workspaceId);
  if (!workspace) return [];
  return spine.projects.get(workspace.projectId)?.components.find((found) => found.componentId === workspace.componentId)?.riskAreas ?? [];
}

/** A new delegated run's task risk (risk.ts dispatchRisk): the lead's ask,
 * the floor of the run it redoes, and the declared areas of the component
 * its workspace argument names, matched against the brief's files. */
export function runRiskAtDispatch(spine: Pick<RoutingSpine, "workspaces" | "projects">, request: DelegateRequest, previous: Run | null): RunRisk {
  const component = request.workspace ? askedComponent(spine, request.workspace) : null;
  const areas = component ? spine.projects.get(component.projectId)?.components.find((found) => found.componentId === component.componentId)?.riskAreas ?? [] : [];
  return dispatchRisk({
    ...(request.risk ? { ask: { risk: request.risk, ...(request.riskReason ? { reason: request.riskReason } : {}) } } : {}),
    previous: previous?.risk ?? null,
    areas,
    files: request.brief.files ?? [],
    root: component ? spine.projects.resolve(component.projectId, component.componentId) : null,
  });
}

/** Ahead of need (reviewer lookup plan 4.4): when the checking policy
 * frozen on the new run can ask for a review at its risk (a root run whose
 * policy's step at that risk is not off) and no bot of the reviewing role
 * could review this run's work for this lead (usableRoleBots, the run's own
 * bot never counting), one sentence for the delegate reply, by what happens
 * then: the review waits where one by another bot is required, else the work
 * goes on unreviewed. Null otherwise. The lead cannot name a reviewer (R2):
 * the owner binds one. */
export function noReviewerNote(run: Pick<Run, "parentRunId" | "assurance" | "risk" | "botId"> | null, roles: readonly RolePolicy[], leadId: string, refusal: RoleBotRefusal): string | null {
  if (!run || !reviewPossible(run)) return null;
  const role = reviewRoleOf(roles);
  if (role && usableRoleBots(role, leadId, refusal, run.botId ? [run.botId] : []).usable.length) return null;
  if (run.risk.level === "high" && run.assurance!.high.diversity !== "required") {
    return `No bot can review this work for you now (the ${REVIEW_ROLE} role has no bot Hattera may use for you), so if its result needs review at risk high, the review waits until the owner binds one, and Hattera asks the owner in Needs you then.`;
  }
  const then = run.assurance![run.risk.level].diversity === "required"
    ? "the review waits until the owner binds one or accepts the work without a review, and Hattera asks the owner in Needs you then"
    : "the work goes on without a review and its result says so, unless it changed the checks it started with and is not shown to pass them: then it waits for the owner";
  return `No bot can review this work for you now (the ${REVIEW_ROLE} role has no bot Hattera may use for you that does not do the work itself), so if its result needs review at risk ${run.risk.level}, ${then}.`;
}

/** Review states a manual check would repeat (D7). */
const REVIEWED: ReadonlySet<Run["reviewState"]> = new Set(["pending", "passed", "blocked"]);

/** When the lead hands a reviewing role (writer class reader) work that
 * relates to a run Hattera already reviews (its related_run, or a review
 * workspace at that run's stamped head), one line naming that review's
 * state and run: the lead can stop before paying twice. The delegation
 * still goes ahead (D7: manual QA stays). Null otherwise. */
export function manualQaNote(spine: Pick<RoutingSpine, "runs" | "chains">, roles: readonly RolePolicy[], roleId: string | undefined, leadId: string,
  related: Run | null, workspace: Pick<Workspace, "purpose" | "baseSha"> | null): string | null {
  if (!roleId || roles.find((role) => role.roleId === roleId)?.writerClass !== "reader") return null;
  const atHead = workspace?.purpose === "review" && workspace.baseSha
    ? spine.runs.askedBy(leadId, {}).filter((run) => stampOf(run)?.headSha === workspace.baseSha) : [];
  const reviewed = [...(related ? [related] : []), ...atHead].find((run) => REVIEWED.has(run.reviewState));
  if (!reviewed) return null;
  const chain = spine.chains.chainOfWork(reviewed.id);
  const last = chain ? spine.chains.steps(chain.id).filter((step) => step.step === "review").at(-1) : undefined;
  const state = reviewed.reviewState === "pending" ? "in review"
    : `review ${reviewed.reviewState}${reviewed.reviewState === "passed" && !spine.runs.reviewedByAnother(reviewed) ? `, ${NOT_KNOWN_ANOTHER}` : ""}`;
  return `Hattera already reviews run ${reviewed.id}'s work: ${state}${last ? ` (review run ${last.runId})` : ""}. This manual check goes ahead; if it only repeats that review, you need not pay for it twice.`;
}

/** The run's risk as the delegate reply carries it. */
const riskBody = (risk: RunRisk) => ({ level: risk.level, source: risk.source, ...(risk.reason ? { reason: risk.reason } : {}) });

/** Whether `from` may delegate (P2-16's may_delegate): the role of the run
 * the delegating turn belongs to decides, at the version that run started
 * with; with no such run, the roles the bot serves (any one that may). A
 * bot that serves no role keeps today's rule. Null when it may. */
export function delegationRight(spine: Pick<RoutingSpine, "runs" | "roles">, roles: readonly RolePolicy[], caller: DelegateCaller, from: { id: string }): string | null {
  const own = caller.delegatedRunId ? spine.runs.get(caller.delegatedRunId) : spine.runs.liveRunFor(caller.threadId, from.id);
  if (own?.roleId && own.roleVersion !== null) {
    const definition = spine.roles.versions(own.roleId).find((version) => version.version === own.roleVersion);
    if (definition && !definition.mayDelegate) return `role ${own.roleId} (version ${own.roleVersion}) may not delegate; its run does the work itself`;
    if (definition) return null;
  }
  return servedRolesDelegationRefusal(roles, from.id);
}
