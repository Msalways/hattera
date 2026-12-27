import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { RuntimeEvent } from "./contracts.ts";
import type { RoomHandoff } from "./room-handoffs.ts";
import type { Store } from "./store.ts";

/**
 * Automatic continuity: when a turn ends without a final answer and the work
 * is resumable (a budget cap), persist a structured handoff and
 * let the harness start a `Continue:` thread on the same bot — transparent to
 * the bot, which just sees a normal new thread seeded with the handoff.
 * Only work someone started on the bot itself is continued this way. Work a
 * teammate assigned returns to that requester with the stop and the handoff
 * (turn-outcome.ts), and the requester decides what to send next: a second,
 * unattended owner would redo the same steps beside the requester's own
 * re-send, and its result would never reach the requester.
 *
 * The handoff is written by the driver that has the full transcript in hand;
 * the continuation is driven by a bus subscriber in the harness (index.ts).
 */

/** Resolve the handoff directory the same way the server resolves its data
 * dir (server/cli.ts): OMB_DATA_DIR wins, else ~/.openmausbot. */
export function handoffDir(): string {
  return join(process.env.OMB_DATA_DIR || join(homedir(), ".openmausbot"), "handoffs");
}

export interface HandoffInput {
  threadId: string;
  turnId: string;
  model?: string;
  usage?: { input: number; output: number };
  hasUsage?: boolean;
  failure?: string;
  toolCalls: number;
  messages: Array<{
    role: string;
    content?: unknown;
    tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>;
  }>;
}

/** Persist a structured markdown handoff for a turn that ended without a
 * final answer. Returns the file path, or null when the write fails. */
export function writeTurnHandoff(input: HandoffInput): string | null {
  try {
    const dir = handoffDir();
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = join(dir, `cap-${String(input.threadId).slice(0, 8)}-${String(input.turnId).slice(0, 8)}-${stamp}.md`);
    const L: string[] = [];
    L.push("# Handoff - turn ended without a final answer", "");
    L.push(`- Thread: ${input.threadId}`);
    L.push(`- Turn: ${input.turnId}`);
    L.push(`- Model: ${input.model ?? "unknown"}`);
    L.push(`- Tool calls used: ${input.toolCalls}`);
    if (input.hasUsage && input.usage) L.push(`- Tokens this turn: ${input.usage.input} in / ${input.usage.output} out`);
    L.push(`- Stop reason: ${input.failure ?? "unknown"}`);
    L.push(`- Written at: ${new Date().toISOString()}`, "");
    L.push("## Original task (first user message)", "```");
    const firstUser = input.messages.find((m) => m.role === "user");
    const firstText = firstUser && typeof firstUser.content === "string"
      ? firstUser.content
      : JSON.stringify(firstUser?.content ?? null);
    L.push(String(firstText).slice(0, 8000), "```", "");
    L.push("## Work performed (tool calls in order)", "");
    let n = 0;
    for (const m of input.messages) {
      if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          n += 1;
          const args = String(tc.function?.arguments ?? "").replace(/\s+/g, " ").slice(0, 300);
          L.push(`${n}. ${tc.function?.name ?? "tool"} - ${args}`);
        }
      } else if (m.role === "tool") {
        let verdict = "?";
        try { verdict = JSON.parse(String(m.content)).ok ? "ok" : "FAILED"; } catch { /* keep "?" */ }
        L.push(`   result ${verdict}: ${String(m.content ?? "").replace(/\s+/g, " ").slice(0, 220)}`);
      }
    }
    if (n === 0) L.push("(none recorded)");
    L.push("", "## Last assistant text", "");
    let last: string | null = null;
    for (let i = input.messages.length - 1; i >= 0; i -= 1) {
      const c = input.messages[i].content;
      if (input.messages[i].role === "assistant" && typeof c === "string" && c.trim()) { last = c; break; }
    }
    L.push(last ? last.slice(0, 6000) : "(none)", "");
    L.push("## Instructions for whoever continues this task", "");
    L.push("1. Read this file completely.");
    L.push("2. Re-verify the current state of every file, branch, and PR mentioned above before acting - it may be stale.");
    L.push("3. Continue from the first unfinished step. Do not redo completed work.");
    L.push("4. If you get close to your own turn budget, append your progress to this file before stopping.");
    writeFileSync(file, L.join("\n"), { mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

/** The harness's own budget stops, in its own words: the chat driver's
 * "Stopped after 64 steps without a final answer…" and the older model-call
 * cap. Matched from the start of the failure, so a provider's error text can
 * never read as one: "upstream HTTP 429: Rate limit reached" is not a spent
 * budget. */
const CAP_STOP = /^(?:stopped after \d+ [a-z ]+ without a final answer|model-call limit reached)/i;

/** Classify a terminal turn as resumable. Returns the reason for the
 * continuation (`cap` = budget exhausted), or null when the turn must not be
 * auto-continued. Only a cap is continued. A provider error (a rate limit, a
 * quota, a rejected key, a model that cannot take the request) fails the same
 * way in a new thread: continuing would go straight back to the provider that
 * just refused. A tool error includes a person's or the approval policy's
 * denial, and a new unattended thread would retry what was refused. */
export function classifyContinuable(_stopReason: string | null | undefined, failure: string | undefined): "cap" | null {
  return failure && CAP_STOP.test(failure) ? "cap" : null;
}

/** The parts of a delegated turn's watch (runtime.ts delegationWatch) that
 * say who hears its end. */
export interface RequesterWatch {
  sourceThreadId?: string;
  sourceBotId?: string;
  /** Cross-bot send: the work is handed over. */
  oneWay?: boolean;
  /** An external runtime polls the receipt. */
  completionOwner?: "external";
}

/** What the harness knows about the turns in flight, read when asked. */
export interface RequesterView<W extends RequesterWatch = RequesterWatch> {
  store: Pick<Store, "botByThread" | "groupByThread" | "taskByThread">;
  watch: (threadId: string) => W | undefined;
  /** ask_bot callers still waiting on a thread's turn. */
  awaitedAsks: () => Iterable<{ threadId: string }>;
  roomHandoffs: () => Iterable<Pick<RoomHandoff, "status" | "threadId" | "parentId">>;
  /** A room task thread's lead is woken with this delegated run's card. */
  reportsToRoomThread: (threadId: string, watched: W) => boolean;
}

/** finalizeDelegationWatch's rule for who hears a delegation's end: an
 * external runtime polls its receipt, and a requester's own conversation is
 * woken with it (wakeDelegationSource). */
export function delegationReportsBack(watched: RequesterWatch, store: RequesterView["store"]): boolean {
  if (watched.oneWay) return false;
  if (watched.completionOwner === "external") return true;
  const sourceId = watched.sourceBotId ?? (watched.sourceThreadId ? store.botByThread(watched.sourceThreadId)?.id : undefined);
  return Boolean(sourceId && watched.sourceThreadId && !store.groupByThread(watched.sourceThreadId)
    && store.taskByThread(sourceId, watched.sourceThreadId));
}

/** Whether another bot awaits the result of the turn in flight on this
 * thread, and is handed it when the turn ends: a teammate's coordinated
 * assignment (its assigner resumes), a delegation whose requester is woken
 * or polls its receipt (a room task thread's lead too, wakeRoomThreadLead),
 * or an ask_bot caller still waiting. A one-way send hands the work over,
 * any other delegation made from a room or a group DM only lands in that
 * transcript (no one turn there is woken), and a Chief's resume answers its
 * person: each is owned like work a person started. */
export function turnOwedToRequester<W extends RequesterWatch>(threadId: string, view: RequesterView<W>): boolean {
  const watched = view.watch(threadId);
  return Boolean(watched && (delegationReportsBack(watched, view.store) || view.reportsToRoomThread(threadId, watched)))
    || [...view.awaitedAsks()].some((ask) => ask.threadId === threadId)
    || [...view.roomHandoffs()].some((node) => node.status === "running" && node.threadId === threadId && node.parentId !== undefined);
}

export interface CapContinuationDeps {
  store: Pick<Store, "botByThread" | "taskByThread" | "createTask" | "appendMessage">;
  startTurn: (botId: string, text: string, opts?: { threadId?: string; unattended?: boolean }) => Promise<unknown>;
  /** Whether the turn in flight on this thread owes its result to a
   * requester (a coordinated assignment, a delegation that reports back). */
  reportsToRequester: (threadId: string) => boolean;
  /** Whether work there may go on by itself in a new conversation. */
  mayContinue?: (threadId: string) => boolean;
  now?: () => number;
}

const CONTINUE_TITLE = /^Continue: /;
const MAX_PER_BOT_PER_HOUR = 5;
const WINDOW_MS = 3600e3;

/** Bus subscriber: on `cap.exhausted`, create a `Continue:` task on the same
 * bot and start a turn seeded with the handoff. Bounded — at most five
 * continuations per bot per hour, never a continuation of a continuation, and
 * never the same source thread twice. A failure escalates with an activity
 * message carrying the handoff path instead of silently recursing. A turn
 * that reports to a requester is never continued: read synchronously, while
 * that turn is still the thread's (cap.exhausted precedes turn.completed). */
export function makeCapContinuationSubscriber(deps: CapContinuationDeps): (event: RuntimeEvent) => void {
  const state = new Map<string, { last: number; count: number; continued: Set<string> }>();
  return (event: RuntimeEvent) => {
    if (event.type !== "cap.exhausted" || !event.handoffPath) return;
    if (deps.reportsToRequester(event.threadId) || deps.mayContinue?.(event.threadId) === false) return;
    void (async () => {
      const bot = deps.store.botByThread(event.threadId);
      if (!bot) return;
      const now = deps.now ? deps.now() : Date.now();
      let rec = state.get(bot.id);
      if (!rec || now - rec.last > WINDOW_MS || rec.continued.size > 100) {
        rec = { last: now, count: 0, continued: new Set() };
        state.set(bot.id, rec);
      }
      if (rec.count >= MAX_PER_BOT_PER_HOUR || rec.continued.has(event.threadId)) return;
      const deadTask = deps.store.taskByThread(bot.id, event.threadId);
      if (!deadTask) return;
      if (CONTINUE_TITLE.test(deadTask.title ?? "")) return;
      const approvalMode = deadTask.approvalMode === "ask" || deadTask.approvalMode === "full" ? deadTask.approvalMode : undefined;
      const contTask = deps.store.createTask(
        // Not activated: the person's open thread stays theirs, and their next
        // message goes where they were, not into the continuation.
        bot.id, `Continue: ${(deadTask.title ?? "task").slice(0, 90)}`, false,
        deadTask.projectId, undefined, approvalMode, deadTask.modelSelection,
      );
      if (!contTask) return;
      rec.count += 1;
      rec.last = now;
      rec.continued.add(event.threadId);
      const prompt = `[Auto-continuation] The task "${deadTask.title}" stopped because its turn ended without a final answer (${event.reason}). A handoff file with the full state was written to ${event.handoffPath}. Read that file first, re-verify the current state of anything it mentions, then continue the task from where it stopped. Do not redo completed work. If you cannot finish, append your progress to the handoff file and say exactly what is blocking.`;
      try {
        await deps.startTurn(bot.id, prompt, { threadId: contTask.threadId, unattended: true });
        deps.store.appendMessage(event.threadId, {
          role: "bot", kind: "activity",
          tool: { name: `Turn ended without a final answer — work continues in a new task (handoff: ${event.handoffPath})`, ok: true },
          threadRef: { botId: bot.id, threadId: contTask.threadId, title: contTask.title },
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error("[cap-continuation] failed:", msg);
        try {
          deps.store.appendMessage(event.threadId, {
            role: "bot", kind: "activity",
            tool: { name: `Turn ended without a final answer — auto-continuation failed (${String(msg).slice(0, 200)}). Handoff: ${event.handoffPath}. Start a new thread that reads it to continue.`, ok: false },
          });
        } catch { /* the escalation message itself failed; nothing else to do */ }
      }
    })();
  };
}
