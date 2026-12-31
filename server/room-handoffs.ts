import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { WireMessage } from "../shared/wire.ts";
import { writeFileAtomic } from "./atomic.ts";
import { workOriginSchema, type WorkOrigin } from "./peer-provenance.ts";

const nodeSchema = z.object({
  id: z.string(), rootId: z.string(), parentId: z.string().optional(),
  groupId: z.string().optional(), threadId: z.string(), botId: z.string(),
  key: z.string(), text: z.string(), createdAt: z.number(),
  requestBatchKey: z.string().optional(),
  status: z.enum(["source", "queued", "running", "waiting", "resume", "completed", "failed", "cancelled"]),
  result: z.string().default(""), reported: z.boolean().default(false),
  /** How it ended is written beside the request in the room it ran in
   * (settleRow). Absent on nodes saved before that was written. */
  rowSettled: z.literal(true).optional(),
  executions: z.number().int().nonnegative().default(0), startedAt: z.number().optional(),
  lastProgressAt: z.number().optional(),
  approvalGranted: z.boolean().default(false),
  kind: z.enum(["work", "assignment"]).default("work"),
  /** On a root: where the tree's work started (peer-provenance.ts). Every
   * node in the tree is framed by it; absent is outside. */
  origin: workOriginSchema.optional(),
  /** Turns of this node a restart cut and ran again in place. */
  restarts: z.number().int().nonnegative().default(0),
  /** Its next turn, or the one running now, follows a restart and says so:
   * "rerun" is its own cut turn run again; "cut", its own turn was cut after
   * handing out the work it now waits on; "teammates", only work it waits on
   * was cut. Cleared when that turn settles (a node ended another way keeps
   * it, inert). */
  restart: z.enum(["rerun", "cut", "teammates"]).optional(),
  /** A room lead's ask in a task thread (1b-04): its turn runs on the
   * selection the ask froze (server/routing/room-asks.ts), never on the
   * bot's default. */
  ask: z.literal(true).optional(),
  /** Work its requester took over itself, out of a room into a thread of its
   * own (server/room-jobs.ts): its result is the requester's answer there. */
  own: z.literal(true).optional(),
  /** What this thread is told of the job it takes over from an earlier
   * thread (server/job-threads.ts handoverText). */
  handover: z.string().optional(),
});
export type RoomHandoff = z.infer<typeof nodeSchema>;
export type RoomAddress = Pick<RoomHandoff, "groupId" | "threadId" | "botId">;
export const ROOM_HANDOFF_LIMITS = { depth: 4, requests: 24, executions: 48, lifetimeMs: 30 * 60_000, minRunwayMs: 10 * 60_000, queueMs: 60 * 60_000, hardCapMs: 4 * 60 * 60_000 };
/** A turn a restart cut runs again once; cut again, it ends with this. */
export const ROOM_HANDOFF_CUT_TWICE = "Interrupted by another Hattera restart after resuming once; not resumed again. Some of its steps may already have taken effect.";
/** Renders elapsed milliseconds as whole minutes, or seconds under one minute. */
const duration = (ms: number) => ms >= 60_000 ? `${Math.floor(ms / 60_000)}m` : `${Math.floor(ms / 1000)}s`;
const terminal = (n: RoomHandoff) => ["completed", "failed", "cancelled"].includes(n.status);

export interface RoomHandoffHooks {
  /** Recheck addresses and route permission immediately before every dispatch. */
  validate(node: RoomHandoff, parent?: RoomHandoff): string | undefined;
  busy(node: RoomHandoff): boolean;
  /** Why a queued node is given up on now (a lead's ask whose bot stayed
   * busy past the room's wait, 1b-04), or undefined. It ends failed with
   * that reason, reported to its requester. */
  expired?(node: RoomHandoff): string | undefined;
  /** The queued node waits its turn in the capacity queue for a busy bot
   * (a lead's ask, P2-12): the queue window does not end it; the tree's
   * hard cap still does. */
  waitsForCapacity?(node: RoomHandoff): boolean;
  run(node: RoomHandoff, resumed: boolean, signal: AbortSignal): Promise<{ ok: boolean; text: string }>;
  /** A settled child, to its requester; a root a restart ended, alone. */
  report(child: RoomHandoff, parent?: RoomHandoff): void;
  /** Once per settled child of a room, after its report: its row at the
   * request, in the room it ran in, says how it ended. */
  settleRow?(child: RoomHandoff): void;
  changed(groupIds: ReadonlySet<string>, directThreadIds: ReadonlySet<string>): void;
}

type RowLine = Pick<WireMessage, "role" | "kind" | "roomRequest" | "from" | "tool" | "at">;

/** The line that ends a settled child's row in the room it ran in. The room
 * draws a request as one row per bot it asked (UI-32), and a row ends on a
 * result line after the request, in the same thread. The report goes to the
 * requester, so it is that line only for work that did not go well in the
 * requester's own thread; every other row gets this one, which brings no
 * report and nothing to read. Null when the row has ended, or there is none:
 * the request line is not written yet, or is from before rows. */
export function handoffRowLine(child: RoomHandoff, requestId: string, thread: readonly Pick<WireMessage, "roomRequest" | "from" | "at">[],
  bot: { name: string; color: string } | null | undefined): RowLine | null {
  const asked = thread.findIndex(m => m.roomRequest?.phase === "request" && m.roomRequest.id === requestId && m.roomRequest.botIds?.includes(child.botId));
  if (asked < 0) return null;
  if (thread.slice(asked).some(m => m.roomRequest?.phase === "result" && m.roomRequest.id === child.id && m.from?.botId === child.botId)) return null;
  const status = child.status === "completed" || child.status === "cancelled" ? child.status : "failed";
  const name = bot?.name ?? "Teammate";
  return {
    role: "bot", kind: "activity",
    roomRequest: { id: child.id, phase: "result", requestId, status, rowOnly: true },
    from: { botId: child.botId, name, color: bot?.color ?? "blue" },
    tool: { name: `${name} — ${status}`, ok: status === "completed" },
    // No activity of its own: the thread keeps the time of its last message,
    // also when work done long ago gets its line after an update.
    at: thread.at(-1)!.at,
  };
}

/** A bounded tree of addressed room turns. Waiting for children never holds a
 * room/provider queue; reporting is data, and only the named parent is resumed.
 * A turn a restart cut runs again once, in place, told to check what it
 * already did (tools may have effects); its requester is told
 * (reconcileRestart).
 */
export class RoomHandoffs {
  readonly nodes = new Map<string, RoomHandoff>();
  private readonly controllers = new Map<string, AbortController>();
  private loadError?: string;
  private readonly file: string;
  private readonly hooks: RoomHandoffHooks;
  private readonly now: () => number;
  private readonly limits: typeof ROOM_HANDOFF_LIMITS;
  /** Clocks do not run while the server is down: every time budget of a
   * tree that outlived a restart starts again here. Counts carry on. */
  private readonly bootAt: number;
  /** Set by close(): shutdown has begun. */
  private closing = false;
  /** Per-root pause accounting for the tree lifetime clock. */
  private readonly pauses = new Map<string, { accumulatedMs: number; since?: number }>();
  /** Tick-local status updates. One fsync at the end, not one per node. */
  private batch: { dirty: boolean; groups: Set<string>; threads: Set<string> } | null = null;
  /** Settlements that resolve in the same turn share one fsync. */
  private settleDirty = false;
  private settleScheduled = false;
  private deferSettle = false;
  private readonly settleGroups = new Set<string>();
  private readonly settleThreads = new Set<string>();

  constructor(file: string, hooks: RoomHandoffHooks, now: () => number = Date.now,
    limits: Partial<typeof ROOM_HANDOFF_LIMITS> = {}) {
    this.file = file; this.hooks = hooks; this.now = now; this.bootAt = now();
    this.limits = { ...ROOM_HANDOFF_LIMITS, ...limits };
    try {
      const saved = z.array(nodeSchema).max(10_000).parse(JSON.parse(readFileSync(file, "utf8")));
      const ids = new Map(saved.map(n => [n.id, n]));
      if (ids.size !== saved.length || saved.some(n => !ids.has(n.rootId) || ids.get(n.rootId)?.parentId ||
        (n.parentId && (!ids.has(n.parentId) || ids.get(n.parentId)?.rootId !== n.rootId)))) throw new Error("Invalid room handoff tree");
      for (const n of saved) this.nodes.set(n.id, n);
      this.reconcileRestart();
      this.save();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.loadError = "Room handoff storage is unreadable; repair it before sending new work.";
    }
  }

  /** A restart cut every turn that was running. None ends silently and
   * none runs again more than once:
   * - a turn that had handed out work waits for it, and its resume says the
   *   turn was cut ("cut"); nothing of it runs again;
   * - any other cut turn runs again once, in place, in its retained session,
   *   told to check what it already did first ("rerun");
   * - a rerun cut too ends failed, reported to its requester (a root, in its
   *   own conversation).
   * A requester waiting on a cut turn hears what the restart did on its
   * next turn ("teammates"). Queued work and owed resumes go ahead. */
  private reconcileRestart() {
    for (const n of this.nodes.values()) {
      const fate = this.cutFate(n);
      if (!fate) continue;
      if (fate === "wait") {
        n.status = "waiting"; n.restart = "cut";
      } else if (fate === "end") {
        n.status = "failed"; n.result = ROOM_HANDOFF_CUT_TWICE; delete n.restart;
        if (!n.parentId) n.reported = false;
      } else {
        n.status = this.children(n.id).length ? "resume" : "queued"; n.restart = "rerun"; n.restarts++;
      }
      const parent = n.parentId ? this.nodes.get(n.parentId) : undefined;
      if (parent && !terminal(parent) && !parent.restart) parent.restart = "teammates";
    }
  }
  /** What the next boot does with this node if a restart cuts it now: "wait"
   * for the work its turn handed out, run that turn "again", or "end" it
   * (its one rerun was cut too); undefined when no turn of it is running. */
  private cutFate(n: RoomHandoff): "wait" | "again" | "end" | undefined {
    if (n.status !== "source" && n.status !== "running") return undefined;
    if (n.status === "source" || this.children(n.id).some(c => c.createdAt >= (n.startedAt ?? n.createdAt))) return "wait";
    return n.restart === "rerun" ? "end" : "again";
  }
  /** The turn running in this conversation is one the next start goes on
   * with (it waits on its work, or runs again), so a shutdown's line that it
   * was cut would be false; that start says what happened instead. In a room
   * the bot is named: others speak there too. */
  continuesAfterRestart(threadId: string, botId?: string): boolean {
    return [...this.nodes.values()].some(n => {
      const fate = (n.groupId ? n.botId === botId : true) && n.threadId === threadId ? this.cutFate(n) : undefined;
      return fate === "wait" || fate === "again";
    });
  }

  /** After a restart: whether something still goes on with the turn of this
   * bot that the restart cut here (it runs again, or waits on its work). */
  goesOnAfterRestart(threadId: string, botId: string): boolean {
    return [...this.nodes.values()].some(n => n.threadId === threadId && n.botId === botId && !terminal(n) &&
      (n.restart === "rerun" || n.restart === "cut"));
  }
  /** A restart ended this bot's own work here for good; its conversation is
   * told why through the report of it. */
  endedByRestart(threadId: string, botId: string): boolean {
    return [...this.nodes.values()].some(n => n.threadId === threadId && n.botId === botId && !n.parentId &&
      !n.reported && n.result === ROOM_HANDOFF_CUT_TWICE);
  }
  /** The turn this bot runs here now is work another bot waits for. */
  worksForAnother(threadId: string, botId: string): boolean {
    return [...this.nodes.values()].some(n => n.threadId === threadId && n.botId === botId && Boolean(n.parentId) && n.status === "running");
  }

  /** Shutdown has begun: dispatch nothing more, and leave a turn the
   * teardown fails (or the source turn it ends) as it is, for the next boot
   * to find cut. A quit then ends where a crash does, whatever the engine.
   * A turn that still finishes keeps its result. */
  close() { this.closing = true; }

  /** What a restart did to this node's turn and to the work it waits on, for
   * the first turn after it ("" when nothing): a cut turn runs again in its
   * own conversation, so it checks before it repeats, and a requester learns
   * which of its teammates ran again. Ends with a newline. */
  restartNote(node: RoomHandoff, nameOf: (botId: string) => string): string {
    if (!node.restart) return "";
    const own = node.restart === "rerun"
      ? "Hattera restarted while your previous turn here was running and cut it off; this turn continues it. First check what that turn already did (files, commits, messages, anything sent or started) and verify anything uncertain, so nothing is done twice; then finish and report as usual. A restart alone is not a blocker."
      : node.restart === "cut" ? "Hattera restarted before your previous turn here finished, after it sent work to teammates. Check what that turn already did before repeating any of it." : "";
    // Only a rerun that completed is known to have finished; any other end
    // (never started, start refused, stopped or expired mid-run) may leave
    // part of it done, and its result says how it ended.
    const cut = this.children(node.id).filter(child => child.restarts > 0).map(child => `${nameOf(child.botId)} (${
      child.result === ROOM_HANDOFF_CUT_TWICE ? "cut again while resuming, so not resumed a second time: it may be partly done"
        : child.status === "completed" ? "resumed once in place and told to check what it had already done"
        : `set to resume once but ended ${child.status} before finishing, so it may be partly done: see its result`})`);
    const teammates = cut.length ? `A restart cut these teammates' turns: ${cut.join("; ")}. Check their results as usual.` : "";
    return own || teammates ? `${[own, teammates].filter(Boolean).join(" ")}\n` : "";
  }

  private save() { writeFileAtomic(this.file, JSON.stringify([...this.nodes.values()]), { mode: 0o600 }); }
  private remember(nodes: readonly RoomHandoff[], groups: Set<string>, threads: Set<string>) {
    for (const node of nodes) {
      if (node.groupId) groups.add(node.groupId);
      else threads.add(node.threadId);
    }
  }
  private emit(groups: ReadonlySet<string>, threads: ReadonlySet<string>) {
    if (groups.size === 0 && threads.size === 0) return;
    this.hooks.changed(groups, threads);
  }
  /** Acceptance and caller-visible stops. The write finishes before return,
   * so a failed disk rolls the accept back and a crash keeps the accept. */
  private commit(...nodes: RoomHandoff[]) {
    this.save();
    if (this.batch) this.batch.dirty = false;
    this.settleDirty = false;
    const groups = new Set(this.settleGroups);
    const threads = new Set(this.settleThreads);
    this.settleGroups.clear();
    this.settleThreads.clear();
    this.remember(nodes, groups, threads);
    this.emit(groups, threads);
  }
  private publish(...nodes: RoomHandoff[]) {
    if (this.batch) {
      this.batch.dirty = true;
      this.remember(nodes, this.batch.groups, this.batch.threads);
      return;
    }
    if (this.deferSettle) {
      this.settleDirty = true;
      this.remember(nodes, this.settleGroups, this.settleThreads);
      this.scheduleSettleFlush();
      return;
    }
    this.commit(...nodes);
  }
  private scheduleSettleFlush() {
    if (this.settleScheduled) return;
    if (!this.settleDirty && this.settleGroups.size === 0 && this.settleThreads.size === 0) return;
    this.settleScheduled = true;
    queueMicrotask(() => {
      this.settleScheduled = false;
      if (this.settleDirty) {
        try {
          this.save();
          this.settleDirty = false;
        } catch (error) {
          // The next tick writes the same map. A throw here would be uncaught.
          console.error("room handoffs:", error);
          return;
        }
      }
      const groups = new Set(this.settleGroups);
      const threads = new Set(this.settleThreads);
      this.settleGroups.clear();
      this.settleThreads.clear();
      this.emit(groups, threads);
    });
  }
  /** Write what the open tick changed so far, now. Change notices still go
   * out once, at the end of the tick. */
  private saveBatch() {
    if (!this.batch || (!this.batch.dirty && !this.settleDirty)) return;
    this.save();
    this.batch.dirty = false;
    this.settleDirty = false;
  }
  private flushBatch() {
    const batch = this.batch;
    this.batch = null;
    if (!batch) return;
    // Keep failed tick writes in the same retry ledger as settlements. Do not
    // leave a batch open: user accepts/stops must still save immediately.
    for (const id of batch.groups) this.settleGroups.add(id);
    for (const id of batch.threads) this.settleThreads.add(id);
    this.settleDirty ||= batch.dirty;
    if (this.settleDirty) {
      this.save();
      this.settleDirty = false;
    }
    const groups = new Set(this.settleGroups);
    const threads = new Set(this.settleThreads);
    this.settleGroups.clear();
    this.settleThreads.clear();
    this.emit(groups, threads);
  }
  children(id: string) { return [...this.nodes.values()].filter(n => n.parentId === id); }
  /** What a node handed out in its latest turn. */
  private latest(n: RoomHandoff) { return this.children(n.id).filter(c => n.startedAt === undefined || c.createdAt >= n.startedAt); }
  /** This result is its requester's answer as it stands: work it took over
   * itself, with nothing handed to anyone else beside it. */
  isAnswer(child: RoomHandoff): boolean {
    const parent = child.parentId ? this.nodes.get(child.parentId) : undefined;
    if (!parent || !child.own || child.status !== "completed") return false;
    const latest = this.latest(parent);
    return latest.includes(child) && latest.every(c => c.own);
  }
  root(n: RoomHandoff) { return this.nodes.get(n.rootId)!; }
  path(n: RoomHandoff): RoomHandoff[] {
    const path: RoomHandoff[] = [];
    for (let cur: RoomHandoff | undefined = n; cur; cur = cur.parentId ? this.nodes.get(cur.parentId) : undefined) {
      if (path.some(p => p.id === cur!.id)) throw new Error("Invalid handoff ancestry");
      path.unshift(cur);
    }
    return path;
  }

  /** The tree lifetime clock pauses while any node in the tree is actively
   * executing: the budget bounds coordination sprawl, not the runtime of
   * dispatched work. Accounting is in-memory: no pause span survives a
   * restart, and none needs to, since a surviving tree's clocks start again
   * at boot (bootAt). */
  private trackExecutionPauses(): void {
    const now = this.now();
    const executing = new Set<string>();
    // Roots that still own unsettled nodes. A conversation stopped while a
    // dispatched teammate executes leaves a terminal root above live work;
    // pause accounting must survive that root until the whole tree settles.
    const unsettled = new Set<string>();
    for (const n of this.nodes.values()) {
      if (terminal(n)) continue;
      unsettled.add(n.rootId);
      if (n.status === "running") executing.add(n.rootId);
    }
    for (const rootId of executing) {
      const pause = this.pauses.get(rootId) ?? { accumulatedMs: 0 };
      pause.since ??= now;
      this.pauses.set(rootId, pause);
    }
    for (const [rootId, pause] of this.pauses) {
      if (pause.since != null && !executing.has(rootId)) {
        pause.accumulatedMs += now - pause.since;
        pause.since = undefined;
      }
      const root = this.nodes.get(rootId);
      if (!root || !unsettled.has(rootId)) this.pauses.delete(rootId);
    }
  }
  private pausedMs(root: RoomHandoff): number {
    const pause = this.pauses.get(root.id);
    if (!pause) return 0;
    return pause.accumulatedMs + (pause.since != null ? this.now() - pause.since : 0);
  }
  /** A clock anchor, never before this boot: downtime is nobody's budget. */
  private since(at: number): number {
    return Math.max(at, this.bootAt);
  }
  /** The lifetime budget consumed so far: wall clock minus paused time. */
  private effectiveAgeMs(root: RoomHandoff): number {
    return Math.max(0, this.now() - this.since(root.createdAt) - this.pausedMs(root));
  }
  /** The wall-clock cap is a stall window, not a total-age limit: it is
   * measured from the tree's creation or its last durable progress,
   * whichever is later. */
  private capOrigin(root: RoomHandoff): number {
    return this.since(root.lastProgressAt ?? root.createdAt);
  }
  /** Records durable progress on the root — a dispatch, a settlement, or a
   * cancellation — restarting the hard-cap stall window from now. */
  private stampProgress(root: RoomHandoff): void {
    root.lastProgressAt = Math.max(root.lastProgressAt ?? root.createdAt, this.now());
  }
  /** The earliest moment this node may be failed for lifetime: the tree
   * ceiling, a running node's own start plus a minimum runway, or, for work
   * parked in a busy teammate's queue, its own queue window (#1238), or
   * for an ask in the capacity queue only the hard cap (P2-12). The
   * wall-clock hard cap clamps every extension: a tree that never stops
   * executing still dies, so runway extensions cannot compound forever. */
  private deadline(n: RoomHandoff): number {
    const anchor = this.since(n.status === "running" ? n.startedAt ?? n.createdAt : n.createdAt);
    const root = this.root(n);
    const queuedFirst = n.status === "queued" && n.executions === 0;
    if (queuedFirst && this.hooks.waitsForCapacity?.(n)) return this.capOrigin(root) + this.limits.hardCapMs;
    const ceiling = queuedFirst
      ? anchor + this.limits.queueMs
      : this.since(root.createdAt) + this.limits.lifetimeMs + this.pausedMs(root);
    const normal = Math.min(Math.max(ceiling, anchor + this.limits.minRunwayMs), this.capOrigin(root) + this.limits.hardCapMs);
    // An in-flight synthesis turn keeps at least the runway its dispatch
    // promised even when the hard cap lands mid-run; the cap still clamps
    // the deadline, so a hung synthesis dies at that edge instead of
    // becoming immortal.
    if (n.status === "running" && this.owesOnlySynthesis(n)) {
      return Math.max(normal, anchor + this.limits.minRunwayMs);
    }
    return normal;
  }
  /** An ancestor past its ceiling is not failed while a descendant is still
   * running inside its own runway; cancelling would cascade into that work. */
  private protectsRunner(n: RoomHandoff): boolean {
    return this.children(n.id).some(c => !terminal(c) && ((c.status === "running" && this.now() <= this.deadline(c)) || this.protectsRunner(c)));
  }
  /** A parent still owes the follow-up execution that decides on its
   * children's results; the ceiling defers to that execution's own runway.
   * A child parked in a queue has produced nothing to decide on yet. */
  private owesFollowUp(n: RoomHandoff): boolean {
    if (n.status === "resume") return true;
    if (n.status !== "waiting") return false;
    const children = this.children(n.id);
    return (children.length > 0 && children.every(c => terminal(c))) ||
      children.some(c => this.owesFollowUp(c) || (c.status === "queued" && c.executions === 0));
  }
  /** A node whose children have all settled owes only its own synthesis
   * turn: the step that returns their results to the requester. The hard
   * cap must not kill that turn mid-flight or starve it of its dispatch.
   * A synthesis owed to a teammate who is permanently busy is a stall, not
   * progress, and stays subject to the cap. */
  private owesOnlySynthesis(n: RoomHandoff): boolean {
    const children = this.children(n.id);
    return children.length > 0 && children.every(c => terminal(c)) &&
      (n.status === "running" || (n.status === "resume" && !this.hooks.busy(n)));
  }
  /** Names the budget, the node's status, and the elapsed time. Work that
   * never started reports the queue window it waited out, not the tree's. */
  private lifetimeError(n: RoomHandoff): string {
    if (n.status === "queued" && n.executions === 0) {
      return `Room handoff queue budget exhausted: ${n.restart === "rerun" ? "not resumed after a restart" : "never started"} while waiting for a busy teammate after ${duration(this.now() - this.since(n.createdAt))} of the ${duration(this.limits.queueMs)} queue window`;
    }
    const root = this.root(n);
    return `Room handoff lifetime budget exhausted: node was ${n.status} after ${duration(this.effectiveAgeMs(root))} of the ${duration(this.limits.lifetimeMs)} tree lifetime`;
  }
  /** The wall-clock ceiling ignores pauses: it is what stops a tree whose
   * execution never pauses long enough to age its lifetime budget. */
  private hardCapError(n: RoomHandoff): string {
    const root = this.root(n);
    const first = `Room handoff hard cap exhausted: node was ${n.status} after ${duration(this.now() - this.since(root.createdAt))} of the ${duration(this.limits.hardCapMs)} wall-clock cap`;
    // Graceful expiry: settled children are real work the tree produced,
    // so the expiry still carries a bounded digest of their results. A
    // wide tree cannot turn the error into a dump: each result is tailed
    // to 512 chars and the digest to 4 KiB, with the elided count named.
    const settled = [...this.nodes.values()]
      .filter(x => x.rootId === root.id && x.parentId && terminal(x))
      .map(x => `${x.key} [${x.status}] ${x.result.slice(-512)}`);
    if (!settled.length) return first;
    const lines: string[] = [];
    let used = 0;
    for (const line of settled) {
      if (used + line.length + 1 > 4096) break;
      lines.push(line); used += line.length + 1;
    }
    const elided = settled.length - lines.length;
    return `${first}\n${lines.join("\n")}${elided ? `\n(+${elided} elided)` : ""}`;
  }

  enqueue(source: RoomAddress, generation: string, parentId: string | undefined,
    target: RoomAddress, key: string, text: string, approvalGranted = false,
    rework = false, sourceText = "", requestBatchKey?: string, origin?: WorkOrigin, options: { ask?: boolean; handover?: string; separate?: boolean; named?: boolean } = {}): { node: RoomHandoff; duplicate: boolean } {
    if (this.loadError) throw new Error(this.loadError);
    let parent = parentId ? this.nodes.get(parentId) : this.nodes.get(generation);
    if (parentId && (!parent || parent.status !== "running")) throw new Error("The originating room task is no longer running");
    if (parent && (parent.groupId !== source.groupId || parent.threadId !== source.threadId || parent.botId !== source.botId)) {
      throw new Error("The handoff belongs to a different room speaker");
    }
    const fresh = !parent;
    parent ??= { ...source, id: generation, rootId: generation, key: "root", text: sourceText.slice(0, 12_000), createdAt: this.now(), status: "source", result: "", reported: true, executions: 0, approvalGranted: false, kind: "work", restarts: 0,
      ...(origin ? { origin } : {}) };
    const kind = target.groupId && target.groupId === source.groupId ? "assignment" : "work";
    const path = this.path(parent);
    // A room's speaker may take work over itself, into a thread of its own.
    const own = Boolean(parent.groupId) && !target.groupId && parent.botId === target.botId;
    if (path.some(n => !(own && n === parent) && n.botId === target.botId && (!n.groupId || !target.groupId || n.groupId === target.groupId))) {
      throw new Error("Cannot assign work back to an ancestor; results return automatically");
    }
    // The same text to the same teammate and place under one parent is one
    // request, so a repeat lands on it. Only rework=true runs a finished or
    // failed one again. `named`: the request names its thread, so the same
    // words sent to another job's thread are another request.
    const existing = this.children(parent.id).findLast(n => n.botId === target.botId && n.groupId === target.groupId && n.text === text &&
      (!options.named || n.threadId === target.threadId));
    if (existing && !(rework && terminal(existing))) return { node: existing, duplicate: true };
    // `separate`: said to be a job of its own (coordinate_bots' job).
    if (!rework && !options.separate && this.children(parent.id).some(n => n.kind === kind &&
      n.groupId === target.groupId && n.botId === target.botId && n.status === "completed")) {
      throw new Error(`This agent already completed your assignment. Do not send acknowledgements or approvals as new work. Finish with your decision; results return automatically. Only use rework=true for concrete additional work on it${target.groupId ? "" : ", or job=true for a separate job"}.`);
    }
    if (kind === "work" && target.groupId && path.some(n => n.groupId === target.groupId)) throw new Error("A room request cannot return to an ancestor room; results are returned automatically");
    // The path includes the source root, so its work-node count is the
    // proposed edge depth: four edges are allowed; the fifth is refused.
    if (kind === "work" && path.filter(n => n.kind === "work").length > this.limits.depth) throw new Error("Room handoff depth limit reached");
    const root = fresh ? parent : this.root(parent);
    const count = [...this.nodes.values()].filter(n => n.rootId === parent!.rootId && n.parentId).length;
    if (count >= this.limits.requests) throw new Error("Room handoff budget exhausted");
    // Refuse work the tree's lifetime budget cannot honestly serve: a node
    // accepted in the root's last minutes would be doomed at enqueue time.
    // The wall-clock hard cap ignores pauses, so the runway actually
    // available is the shorter of the two remainders.
    const lifetimeRemaining = this.limits.lifetimeMs - this.effectiveAgeMs(root);
    const hardCapRemaining = this.capOrigin(root) + this.limits.hardCapMs - this.now();
    const remaining = Math.min(lifetimeRemaining, hardCapRemaining);
    if (remaining < this.limits.minRunwayMs) {
      throw new Error(`Room handoff budget exhausted: only ${duration(Math.max(remaining, 0))} of the ${duration(this.limits.lifetimeMs)} tree lifetime remains`);
    }
    // Retain a bounded audit history without evicting active requests.
    if (this.nodes.size >= 1000) {
      const oldRoots = [...this.nodes.values()].filter(n => !n.parentId && terminal(n)).sort((a, b) => a.createdAt - b.createdAt);
      for (const old of oldRoots) {
        if (this.nodes.size < 800) break;
        for (const n of this.nodes.values()) if (n.rootId === old.id) this.nodes.delete(n.id);
      }
      if (this.nodes.size >= 1000) throw new Error("Too many active room requests");
    }
    const node: RoomHandoff = { ...target, id: randomUUID(), rootId: parent.rootId, parentId: parent.id,
      key, text, createdAt: this.now(), status: "queued", result: "", reported: false, executions: 0, approvalGranted,
      kind, restarts: 0, ...(target.groupId && requestBatchKey ? { requestBatchKey } : {}), ...(target.groupId && options.ask ? { ask: true as const } : {}),
      ...(own ? { own: true as const } : {}), ...(options.handover ? { handover: options.handover } : {}) };
    const problem = this.hooks.validate(node, parent);
    if (problem) throw new Error(problem);
    if (fresh) this.nodes.set(parent.id, parent);
    this.nodes.set(node.id, node);
    try { this.commit(node, parent); } catch (e) { this.nodes.delete(node.id); if (fresh) this.nodes.delete(parent.id); throw e; }
    return { node, duplicate: false };
  }

  /** A room brief is displayed once; each recipient keeps its own execution and result. */
  sharedRequest(node: RoomHandoff): { id: string; botIds: string[] } {
    const batch = node.groupId && node.requestBatchKey && node.parentId
      ? this.children(node.parentId).filter(n => n.requestBatchKey === node.requestBatchKey &&
        n.groupId === node.groupId && n.threadId === node.threadId && n.text === node.text)
      : [node];
    return { id: batch[0]?.id ?? node.id, botIds: batch.map(n => n.botId) };
  }

  sourceSettled(generation: string, ok: boolean) {
    const node = this.nodes.get(generation);
    if (!node || node.status !== "source" || (!ok && this.closing)) return;
    // An accepted assignment belongs to the queue, not the provider that
    // submitted it. A failed/expired source turn must not erase that work.
    // Explicit Stop, deletion and revoked routes still cancel separately.
    if (!ok) node.result = "The originating turn ended before its teammates returned.";
    node.status = "waiting";
    this.publish(node);
  }

  cancelTree(node: RoomHandoff, reason: string, status: "failed" | "cancelled" = "cancelled") {
    for (const child of this.children(node.id)) if (!terminal(child)) this.cancelTree(child, reason, status);
    if (!terminal(node)) {
      node.status = status; node.result = reason;
      this.controllers.get(node.id)?.abort();
      this.stampProgress(this.root(node));
    }
    // Settlement closes the paused span now, not at the next periodic tick.
    this.trackExecutionPauses();
    this.publish(node);
  }
  /** A harness stop (a provider reload) passes its own cause and fails the
   * work, so a requester never reads it as the person's Stop. */
  cancelRoom(groupId: string, threadId?: string, reason = "Stopped by user", status: "failed" | "cancelled" = "cancelled") {
    for (const n of this.nodes.values()) {
      if (n.groupId === groupId && (!threadId || n.threadId === threadId) && !terminal(n)) this.cancelTree(n, reason, status);
    }
  }
  /** A turn of this room thread's work is running: a node of the thread
   * runs (or is the source turn), or waits on work of its own that does.
   * Work queued there but not started does not count. */
  runningIn(groupId: string, threadId: string): boolean {
    const live = (n: RoomHandoff): boolean => n.status === "running" || n.status === "source" || this.children(n.id).some(c => !terminal(c) && live(c));
    return [...this.nodes.values()].some(n => n.groupId === groupId && n.threadId === threadId && !terminal(n) && live(n));
  }
  /** Cancels the unsettled work of a room thread none of whose turns runs
   * (runningIn is false), each node with `reason` for its requester; how
   * many requests sent into the thread were cancelled (a source's own
   * waiting root is cancelled too, but is not a request). */
  cancelNotStarted(groupId: string, threadId: string, reason: string): number {
    if (this.runningIn(groupId, threadId)) throw new Error("A turn of this room thread is still running");
    const open = [...this.nodes.values()].filter(n => n.groupId === groupId && n.threadId === threadId && !terminal(n));
    for (const n of open) if (!terminal(n)) this.cancelTree(n, reason);
    return open.filter(n => n.parentId).length;
  }
  cancelDirect(threadId: string, reason = "Stopped by user") {
    for (const n of this.nodes.values()) {
      if (!n.groupId && n.threadId === threadId && !terminal(n)) this.cancelTree(n, reason);
    }
  }
  /** The person's Stop in a room thread. Its turns, and what they asked of
   * other rooms, stop; a job already running in a thread of its own goes on,
   * as after Stop in a chat (stopAwaitingDirect), and still reports here.
   * Returns those left running. */
  stopRoomTurns(groupId: string, threadId: string, reason = "Stopped by user"): RoomHandoff[] {
    const left: RoomHandoff[] = [];
    for (const node of this.nodes.values()) {
      if (node.groupId !== groupId || node.threadId !== threadId || terminal(node)) continue;
      for (const child of this.children(node.id)) {
        // The turns of this same thread are stopped by this loop itself.
        if (terminal(child) || (child.groupId === groupId && child.threadId === threadId)) continue;
        if (child.groupId) this.cancelTree(child, reason);
        else if (child.status === "queued") this.cancelTree(child, child.restart === "rerun" ? "Stopped before it resumed" : "Stopped before it started");
        else left.push(child);
      }
      this.endAlone(node, reason);
    }
    return left;
  }
  /** Ends one node and stops its own turn, not the work it handed out. */
  private endAlone(node: RoomHandoff, reason: string) {
    node.status = "cancelled"; node.result = reason;
    this.controllers.get(node.id)?.abort();
    this.trackExecutionPauses();
    this.publish(node);
  }
  activeDirect(threadId: string) {
    return [...this.nodes.values()].some(n => !n.groupId && n.threadId === threadId && !terminal(n));
  }
  /** The conversation that assigned the unsettled direct work running in
   * this thread, or undefined when nothing it does is awaited. */
  assignerOf(threadId: string): RoomHandoff | undefined {
    for (const node of this.nodes.values()) {
      if (terminal(node) || !node.parentId || node.groupId || node.threadId !== threadId) continue;
      const parent = this.nodes.get(node.parentId);
      if (parent) return parent;
    }
    return undefined;
  }
  /** Work this conversation handed out that has not settled yet. The
   * conversation's own node is not outstanding — only what it waits on. */
  outstandingDirect(threadId: string): RoomHandoff[] {
    return [...this.nodes.values()].filter(node => {
      if (terminal(node) || !node.parentId) return false;
      const parent = this.nodes.get(node.parentId);
      return Boolean(parent && !parent.groupId && parent.threadId === threadId);
    });
  }
  /** Teammate work that has not settled yet, as ids only: who asked, who is
   * working on it, and where. The request and result text stay out, so the
   * Team map can show the link without reading anyone's conversation. */
  liveEdges(): Array<{ sourceBotId: string; targetBotId: string; state: "queued" | "running"; threadId: string; groupId?: string }> {
    return [...this.nodes.values()].flatMap(node => {
      if (terminal(node) || !node.parentId) return [];
      const parent = this.nodes.get(node.parentId);
      if (!parent || parent.botId === node.botId) return [];
      return [{
        sourceBotId: parent.botId, targetBotId: node.botId,
        state: node.status === "queued" ? "queued" as const : "running" as const,
        threadId: node.threadId, ...(node.groupId ? { groupId: node.groupId } : {}),
      }];
    });
  }
  /** Stop this conversation without reaching into a teammate that is already
   * working. Its provider process is left alone: it finishes and its result
   * is still reported here. Work that never started is cancelled, because
   * nothing is lost, and so is a cut turn still owed its rerun: nothing of it
   * runs, and Stop means stop. This conversation stops being awaited either
   * way, so no teammate result resumes a stopped chat. Returns what was left
   * running. */
  stopAwaitingDirect(threadId: string, reason = "Stopped by user"): RoomHandoff[] {
    const left: RoomHandoff[] = [];
    for (const node of this.nodes.values()) {
      if (node.groupId || node.threadId !== threadId || terminal(node)) continue;
      for (const child of this.children(node.id)) {
        if (terminal(child)) continue;
        if (child.status === "queued") this.cancelTree(child, child.restart === "rerun" ? "Stopped before it resumed" : "Stopped before it started");
        else left.push(child);
      }
      this.endAlone(node, reason);
    }
    return left;
  }

  tick() {
    if (this.loadError || this.closing) return;
    this.batch = { dirty: false, groups: new Set(), threads: new Set() };
    try {
      this.tickBody();
    } finally {
      this.flushBatch();
    }
  }

  private tickBody() {
    this.trackExecutionPauses();
    // Validate and expire deepest nodes first so each one is failed with its
    // own status; an ancestor's cancellation then only sweeps what is left.
    // The hard cap overrides the runner and follow-up protections: it is the
    // bound that stops a tree whose execution never pauses. A tree whose only
    // remaining obligation is its own synthesis turn is spared, so settled
    // results are returned instead of dying inside a failed tree.
    for (const n of [...this.nodes.values()].reverse()) {
      if (terminal(n)) continue;
      const error = this.hooks.validate(n, n.parentId ? this.nodes.get(n.parentId) : undefined);
      const hardCapped = !this.owesOnlySynthesis(n) && this.now() >= this.capOrigin(this.root(n)) + this.limits.hardCapMs;
      if (error || hardCapped || (this.now() > this.deadline(n) && !this.protectsRunner(n) && !this.owesFollowUp(n))) {
        this.cancelTree(n, error ?? (hardCapped ? this.hardCapError(n) : this.lifetimeError(n)), "failed");
      }
    }
    for (const n of this.nodes.values()) {
      const parent = n.parentId ? this.nodes.get(n.parentId) : undefined;
      if (terminal(n) && !n.reported) {
        this.saveBatch();
        this.hooks.report(n, parent); n.reported = true; this.publish(...parent ? [n, parent] : [n]);
      }
      // Its own step, so nodes saved as reported before rows were settled get
      // theirs too.
      if (terminal(n) && parent && n.groupId && !n.rowSettled) {
        this.hooks.settleRow?.(n); n.rowSettled = true; this.publish(n);
      }
      if (n.status === "waiting") {
        const children = this.children(n.id);
        if (children.length && children.every(c => terminal(c) && c.reported)) {
          // Work the requester did itself came back as its own answer
          // (report): nothing is left for it to review or say.
          const latest = this.latest(n);
          if (latest.length && latest.every(c => c.own && c.status === "completed")) { n.status = "completed"; n.result = latest.at(-1)!.result; this.stampProgress(this.root(n)); }
          else n.status = "resume";
          this.publish(n);
        }
      }
      if (n.status !== "queued" && n.status !== "resume") continue;
      // Independent conversations can start as soon as work is accepted.
      // Same-room speakers still serialize; never overlap their shared chat.
      if (parent && (parent.status === "source" || parent.status === "running") &&
        (parent.threadId === n.threadId || n.own || (n.groupId && n.groupId === parent.groupId))) continue;
      // A stopped source stops waiting; only work that never started is
      // dropped with it. A teammate mid-turn keeps its process and reports,
      // and so does one the person left working that a restart then cut.
      if (parent && terminal(parent) && n.status === "queued" && n.startedAt === undefined) { this.cancelTree(n, "Originating request has ended"); continue; }
      const expired = n.status === "queued" ? this.hooks.expired?.(n) : undefined;
      if (expired) { this.cancelTree(n, expired, "failed"); continue; }
      if (this.hooks.busy(n)) continue;
      const root = this.root(n);
      const executionCost = 1;
      if (root.executions + executionCost > this.limits.executions) { this.cancelTree(n, "Room execution budget exhausted", "failed"); continue; }
      const resumed = n.status === "resume";
      const childCount = this.children(n.id).length;
      const before = { status: n.status, startedAt: n.startedAt, lastProgressAt: root.lastProgressAt,
        pause: this.pauses.get(root.id), since: this.pauses.get(root.id)?.since };
      root.executions += executionCost; n.status = "running"; n.startedAt = this.now();
      this.stampProgress(root);
      // Open the pause at the moment execution starts, not at the next tick:
      // the lifetime clock must not charge the gap before observation.
      const pause = this.pauses.get(root.id) ?? { accumulatedMs: 0 };
      pause.since ??= this.now();
      this.pauses.set(root.id, pause);
      this.publish(n, root);
      // The file must say running before the child starts. Everything this
      // tick changed so far shares this one write. If it fails, the node is
      // put back as it was and nothing starts; the next tick tries again.
      try {
        this.saveBatch();
      } catch (error) {
        root.executions -= executionCost;
        n.status = before.status;
        if (before.startedAt === undefined) delete n.startedAt; else n.startedAt = before.startedAt;
        if (before.lastProgressAt === undefined) delete root.lastProgressAt; else root.lastProgressAt = before.lastProgressAt;
        if (!before.pause) this.pauses.delete(root.id);
        else before.pause.since = before.since;
        throw error;
      }
      const controller = new AbortController();
      this.controllers.set(n.id, controller);
      void this.hooks.run(n, resumed, controller.signal).then(result => {
        this.deferSettle = true;
        try {
          if (terminal(n) || (!result.ok && this.closing)) return;
          delete n.restart;
          n.result = result.text.slice(0, 12_000);
          if (this.children(n.id).length > childCount) n.status = "waiting";
          else if (!result.ok) this.cancelTree(n, n.result || "Room agent failed", "failed");
          else { n.status = "completed"; this.stampProgress(root); }
          // Close the paused span with the settlement itself: work enqueued
          // before the next periodic tick must be admitted against the aged
          // budget, not the still-open pause's overstated runway.
          this.trackExecutionPauses();
          this.publish(n);
        } finally {
          this.deferSettle = false;
          this.scheduleSettleFlush();
        }
      }).catch(e => {
        this.deferSettle = true;
        try {
          if (terminal(n) || this.closing) return;
          delete n.restart;
          n.result = String(e).slice(0, 1000);
          if (this.children(n.id).length > childCount) {
            n.status = "waiting";
            this.trackExecutionPauses();
            this.publish(n);
          } else this.cancelTree(n, n.result, "failed");
        } finally {
          this.deferSettle = false;
          this.scheduleSettleFlush();
        }
      })
        .finally(() => this.controllers.delete(n.id));
    }
  }
}
