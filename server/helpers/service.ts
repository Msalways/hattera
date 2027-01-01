// Helpers as the server runs them: which task starts when, what its asker is
// told, and that all of it ends with the turn that asked.
//
// A board stays with its conversation. A bot starts with the one or two
// questions it has now and grows the board from what they showed: new tasks
// that build on answers, or one asked again, whose answer is then replaced in
// place. So there is one newest answer for each question, and nobody has to
// plan everything before the first thing is known.
import { HELPERS_AT_ONCE, helperLive, type HelperBoard } from "../../shared/helpers.ts";
import { runHelper } from "./helper.ts";
import { lookAt, type LookFolder } from "./look.ts";
import type { HelperModel } from "./models.ts";
import { boardText, readPlan, type TaskAsk } from "./plan.ts";
import type { HelperStore, StoredTask, TaskResult } from "./store.ts";
import type { BookedUsage } from "../one-text-call.ts";

/** Over all conversations: each may be a process of an engine. */
const ALL_AT_ONCE = 6;
/** One turn starts at most this many, asked again or not. */
export const HELPERS_PER_TURN = 24;
/** Shorter than the shortest time an engine waits for a tool. */
const WAIT_MS = 45_000;

export interface HelperCaller {
  botId: string;
  threadId: string;
  /** The turn that asks. */
  generation: string;
  /** The delegated run it is a turn of: the job pays for its helpers. */
  runId?: string;
}

export interface HelperServiceDeps {
  /** Null while routing is off: there are no levels to choose a model by. */
  store(): HelperStore | null;
  folder(botId: string, threadId: string): LookFolder | null;
  model(level: TaskAsk["level"]): Promise<HelperModel>;
  /** Books one call to the asking bot; what it cost, when that is known. */
  book(caller: HelperCaller, model: HelperModel, usage: BookedUsage): number | null;
  changed(threadId: string): void;
  now?(): number;
  waitMs?: number;
}

export interface HelperReply {
  status: number;
  body: Record<string, unknown>;
}

interface Running { boardId: string; caller: HelperCaller; stop: AbortController }

export function createHelpers(deps: HelperServiceDeps) {
  const now = deps.now ?? Date.now;
  const running = new Map<string, Running>();
  /** The boards with tasks still to come, each with the turn that waits. */
  const open = new Map<string, HelperCaller>();
  const waiting = new Map<string, Set<() => void>>();
  const startedBy = new Map<string, number>();
  const key = (boardId: string, name: string) => `${boardId}\n${name}`;
  const reply = (status: number, body: Record<string, unknown>): HelperReply => ({ status, body });

  function settle(store: HelperStore, boardId: string, threadId: string): void {
    if (!store.tasks(boardId).some((task) => helperLive(task.state))) {
      open.delete(boardId);
      for (const wake of waiting.get(boardId) ?? []) wake();
    }
    deps.changed(threadId);
  }

  function end(store: HelperStore, boardId: string, task: StoredTask, state: "failed" | "stopped" | "skipped", problem: string): void {
    store.update(boardId, task.ask.name, state, { ...task.result, problem, endedAt: now() });
  }

  /** Starts what can start: its inputs are there and a place is free. */
  function pump(): void {
    const store = deps.store();
    if (!store) return;
    for (const [boardId, caller] of open) {
      const tasks = store.tasks(boardId);
      const byName = new Map(tasks.map((task) => [task.ask.name, task]));
      let skipped = false;
      for (const task of tasks) {
        if (task.state !== "waiting") continue;
        const inputs = task.ask.after.map((name) => byName.get(name)).filter((input) => input !== undefined);
        const without = inputs.find((input) => input.state !== "done" && !helperLive(input.state));
        if (without) {
          end(store, boardId, task, "skipped", `"${without.ask.name}", which it builds on, has no answer`);
          skipped = true;
          continue;
        }
        if (inputs.some((input) => input.state !== "done")) continue;
        const here = [...running.values()].filter((run) => run.boardId === boardId).length;
        if (here >= HELPERS_AT_ONCE || running.size >= ALL_AT_ONCE) continue;
        void work(store, boardId, caller, task, inputs);
      }
      if (skipped) {
        settle(store, boardId, caller.threadId);
        // What builds on a skipped task is skipped with it.
        if (open.has(boardId)) queueMicrotask(pump);
      }
    }
  }

  async function work(store: HelperStore, boardId: string, caller: HelperCaller, task: StoredTask, inputs: readonly StoredTask[]): Promise<void> {
    const { ask } = task;
    const stop = new AbortController();
    const id = key(boardId, ask.name);
    running.set(id, { boardId, caller, stop });
    const result: TaskResult = { looked: [], startedAt: now() };
    // A stop has already said how this task ended.
    const save = (state: "working" | "done" | "failed") => { if (!stop.signal.aborted) store.update(boardId, ask.name, state, result); };
    save("working");
    deps.changed(caller.threadId);
    try {
      const model = await deps.model(ask.level);
      stop.signal.throwIfAborted();
      result.model = { instanceId: model.instanceId, model: model.model, ...(model.variant ? { variant: model.variant } : {}) };
      save("working");
      deps.changed(caller.threadId);
      const folder = deps.folder(caller.botId, caller.threadId);
      const answer = await runHelper({
        question: ask.question, files: ask.files, ...(ask.form ? { form: ask.form } : {}), ...(ask.given ? { given: ask.given } : {}),
        inputs: inputs.map((input) => ({ name: input.ask.name, answer: input.result.answer ?? "", ...(input.result.missing ? { missing: input.result.missing } : {}) })),
      }, {
        signal: stop.signal,
        text: (prompt) => model.call(prompt, stop.signal, (usage) => {
          const cost = deps.book(caller, model, usage);
          const before = result.tokens;
          result.tokens = { input: (before?.input ?? 0) + (usage.input ?? 0), output: (before?.output ?? 0) + (usage.output ?? 0), cachedInput: (before?.cachedInput ?? 0) + (usage.cachedInput ?? 0) };
          if (cost !== null) result.costUsd = (result.costUsd ?? 0) + cost;
        }),
        look: (look) => lookAt(folder, look, stop.signal),
        looked: (words) => {
          result.looked.push(words);
          save("working");
          deps.changed(caller.threadId);
        },
      });
      Object.assign(result, answer, { endedAt: now() });
      save("done");
    } catch (error) {
      Object.assign(result, { problem: (error instanceof Error ? error.message : String(error)).slice(0, 500), endedAt: now() });
      save("failed");
    } finally {
      // A stopped one's tokens were spent all the same: they stay on the board.
      if (stop.signal.aborted && result.tokens) {
        const ended = store.tasks(boardId).find((other) => other.ask.name === ask.name);
        if (ended?.state === "stopped") store.update(boardId, ask.name, "stopped", { ...ended.result, tokens: result.tokens, ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}) });
      }
      // Asked again meanwhile, its place is the new one's.
      if (running.get(id)?.stop === stop) running.delete(id);
      settle(store, boardId, caller.threadId);
      pump();
    }
  }

  /** Resolves when the board has nothing left at work, or the time is up. */
  function settled(boardId: string): Promise<void> {
    if (!open.has(boardId)) return Promise.resolve();
    return new Promise((done) => {
      const waiters = waiting.get(boardId) ?? new Set();
      waiting.set(boardId, waiters);
      const wake = () => {
        clearTimeout(timer);
        waiters.delete(wake);
        if (!waiters.size) waiting.delete(boardId);
        done();
      };
      const timer = setTimeout(wake, deps.waitMs ?? WAIT_MS);
      waiters.add(wake);
    });
  }

  /** Ends every task still to come of the boards `of` picks. */
  function stop(of: (caller: HelperCaller) => boolean, problem: string): number {
    const store = deps.store();
    let stopped = 0;
    if (!store) return stopped;
    for (const [boardId, caller] of open) {
      if (!of(caller)) continue;
      for (const task of store.tasks(boardId)) {
        if (!helperLive(task.state)) continue;
        running.get(key(boardId, task.ask.name))?.stop.abort();
        end(store, boardId, task, "stopped", problem);
        stopped++;
      }
      settle(store, boardId, caller.threadId);
    }
    return stopped;
  }

  return {
    /** run_helpers: put tasks on a board, or wait for the ones there. */
    async run(caller: HelperCaller, body: unknown): Promise<HelperReply> {
      const store = deps.store();
      if (!store) return reply(409, { error: "helpers need model routing, which is off" });
      const asked = (body && typeof body === "object" ? body : {}) as { board?: unknown; tasks?: unknown };
      const named = typeof asked.board === "string" ? asked.board.trim() : "";
      const mine = (board: HelperBoard | null) => board && board.botId === caller.botId && board.threadId === caller.threadId ? board : null;
      const board = named ? mine(store.board(named)) : null;
      if (named && !board) return reply(404, { error: `there is no board ${named} in this conversation` });
      const plan = readPlan(asked.tasks ?? [], board?.tasks ?? []);
      if (!plan.ok) return reply(400, { error: plan.error });
      if (!board && !plan.tasks.length) return reply(400, { error: "tasks is required: at least one, with a name and a question" });
      const busy = plan.tasks.find((task) => board?.tasks.some((other) => other.name === task.name && helperLive(other.state)));
      if (busy) return reply(409, { error: `"${busy.name}" is still at work; wait for it before you ask it again` });
      const started = (startedBy.get(caller.generation) ?? 0) + plan.tasks.length;
      if (started > HELPERS_PER_TURN) return reply(429, { error: `one turn asks at most ${HELPERS_PER_TURN} helpers; go on with what you have` });
      const boardId = board?.id ?? store.create(caller.botId, caller.threadId);
      if (plan.tasks.length) {
        startedBy.set(caller.generation, started);
        store.ask(boardId, plan.tasks);
        open.set(boardId, caller);
        deps.changed(caller.threadId);
        pump();
      }
      await settled(boardId);
      const after = store.board(boardId);
      if (!after) return reply(404, { error: "the board is gone" });
      const fresh = store.tasks(boardId).filter((task) => !task.told && !helperLive(task.state)).map((task) => task.ask.name);
      store.tell(boardId, fresh);
      return reply(200, { text: boardText(after, new Set(fresh)) });
    },
    /** The turn is over: nobody waits for its helpers any more. */
    turnEnded(threadId: string, generation: string): void {
      startedBy.delete(generation);
      stop((caller) => caller.threadId === threadId && caller.generation === generation, "the turn that asked ended");
    },
    /** The person's Stop on the Helpers tab. */
    stopThread: (threadId: string): number => stop((caller) => caller.threadId === threadId, "stopped by the person"),
    boards: (threadId: string): HelperBoard[] => deps.store()?.forThread(threadId) ?? [],
  };
}

export type Helpers = ReturnType<typeof createHelpers>;
