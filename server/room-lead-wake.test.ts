// A room lead wake (1b-07) is held, not dropped: a run delegated from a room
// task thread ends while that thread still has a speaker (one still
// stopping, say) or while the lead has no free slot, and the lead is woken
// in the thread once it can be, however long that takes. The thread's Stop,
// the thread closing or the lead leaving drop it; each settled run wakes the
// lead exactly once. Runs the real functions from runtime.ts without a
// server (the managed-desktop-cleanup pattern), with the runtime's own state
// and the turn machinery stubbed.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { leadNotResumedLine, planRoomLeadWake } from "./routing/room-thread-runs.ts";

const source = readFileSync(new URL("./runtime.ts", import.meta.url), "utf8");

function section(start: string, end: string): string {
  const from = source.indexOf(`\n${start}`);
  const to = from < 0 ? -1 : source.indexOf(`\n${end}`, from + 1);
  if (from < 0 || to < 0) throw new Error(`runtime.ts section moved: ${start}`);
  return source.slice(from + 1, to);
}

const CODE = ts.transpileModule(
  section("function wakeRoomThreadLead(", "/** Consume one delegated-turn watch"),
  { compilerOptions: { target: ts.ScriptTarget.ESNext } },
).outputText;

const ROOM = "room-1";
const THREAD = "thread-task";

function fixture() {
  const lines: string[] = [];
  const turns: string[] = [];
  const speakers = new Map<string, { botId: string }>();
  const lead = { id: "lead", name: "Lead", color: "", hidden: false };
  const room = { id: ROOM, memberIds: ["lead", "builder"], dm: false, threadId: "overview", tasks: [{ threadId: THREAD }] };
  const state = { status: "open" as "open" | "closed", leadBusy: false, waitResult: "run" as string, cancelled: false, turnThrows: false, leadIds: ["lead"] as string[] };
  const operations: Array<{ cancelled: boolean }> = [];
  const budget = { left: Infinity };
  const context = vm.createContext({
    planRoomLeadWake, leadNotResumedLine,
    taskThreadsEnabled: () => true, cfg: {},
    store: {
      group: (id: string) => (id === ROOM ? room : undefined),
      bot: (id: string) => (id === "lead" ? lead : undefined),
      appendMessage: (_threadId: string, message: { tool: { name: string } }) => lines.push(message.tool.name),
      patchGroup() {},
    },
    roomThreadHost: { records: () => ({ get: () => ({ status: state.status }) }) },
    roomLeadBots: () => state.leadIds,
    delegationWakeBudget: { tryAcquire: () => budget.left-- > 0 },
    pendingRoomLeadWakes: new Map(), roomLeadWakesInFlight: new Set(),
    roomOwnsThread: (group: typeof room, threadId: string) => group.tasks.some((task) => task.threadId === threadId),
    groupSpeakers: speakers,
    groupThreadIsWorking: () => false,
    roomMemberBusy: () => state.leadBusy,
    buildDelegationRevivalPrompt: (name: string) => `revived:${name}`,
    buildDelegationFailurePrompt: (name: string, why: string) => `failed:${name}:${why}`,
    beginGroupTurnOperation: () => {
      const operation = { cancelled: state.cancelled };
      operations.push(operation);
      return operation;
    },
    finishGroupTurnOperation() {},
    groupQueues: new Map(),
    waitForChatRoomMember: async () => {
      if (state.waitResult === "throw") throw new Error("store unreadable");
      return state.waitResult;
    },
    runGroupMemberTurn: async (_groupId: string, threadId: string, botId: string, _depth: number, _seen: unknown, prompt: string) => {
      turns.push(`${botId}@${threadId}:${prompt}`);
      if (state.turnThrows) throw new Error("engine gone");
    },
    groupProviderHandshakeStarted() {}, groupProviderHandshakeSettled() {},
    console: { error() {} },
    queueMicrotask,
  });
  vm.runInContext(CODE, context, { filename: "runtime.ts (room lead wake fixture)" });
  /** Let every queued turn and its follow-up drain run. */
  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.all((context.groupQueues as Map<string, Promise<void>>).values()).then(() => new Promise((done) => setImmediate(done)));
  };
  return {
    lines, turns, speakers, state, operations, context, budget,
    wake: (worker = "Builder", failure: string | null = null) => context.wakeRoomThreadLead(room, THREAD, worker, failure),
    /** A lead or a room speaker settled: the drains runtime.ts runs then. */
    settled: async () => { context.drainRoomLeadWakes(); await settle(); },
    settle,
    held: () => (context.pendingRoomLeadWakes as Map<string, unknown[]>).get(THREAD)?.length ?? 0,
  };
}

describe("a room lead wake", () => {
  it("waits for a speaker still stopping in the thread, then wakes the lead once it settles", async () => {
    const f = fixture();
    f.speakers.set(THREAD, { botId: "builder" });
    f.wake();
    await f.settle();
    expect(f.turns).toEqual([]);
    expect(f.lines.filter((line) => line.includes("not resumed"))).toEqual([]);
    expect(f.held()).toBe(1);
    await f.settled();
    expect(f.turns).toEqual([]);
    f.speakers.delete(THREAD);
    await f.settled();
    expect(f.turns).toEqual(["lead@thread-task:revived:Builder"]);
  });

  it("waits for a lead at capacity past the room wait cap, then wakes it when a slot frees, saying once that it will", async () => {
    const f = fixture();
    f.state.leadBusy = true;
    f.wake();
    await f.settled();
    await f.settled();
    expect(f.turns).toEqual([]);
    expect(f.lines).toEqual(["Lead is finishing another conversation, and will read the result here when free"]);
    // A slot frees, but another turn takes it before the wake's turn starts
    // and the room's wait runs out: held again, not dropped.
    f.state.leadBusy = false;
    f.state.waitResult = "expired";
    await f.settled();
    expect(f.turns).toEqual([]);
    expect(f.held()).toBe(1);
    f.state.waitResult = "run";
    await f.settled();
    expect(f.turns).toEqual(["lead@thread-task:revived:Builder"]);
  });

  it("is dropped by the thread's Stop", async () => {
    const f = fixture();
    f.state.leadBusy = true;
    f.wake();
    f.context.dropRoomLeadWakes(THREAD);
    f.state.leadBusy = false;
    await f.settled();
    expect(f.turns).toEqual([]);
    // A Stop that cancels the wake's own queued turn drops it too.
    f.state.cancelled = true;
    f.wake();
    await f.settled();
    await f.settled();
    expect(f.turns).toEqual([]);
    expect(f.held()).toBe(0);
  });

  it("is dropped when the thread closes: a closed thread is read-only", async () => {
    const f = fixture();
    f.state.leadBusy = true;
    f.wake();
    f.state.status = "closed";
    f.state.leadBusy = false;
    await f.settled();
    expect(f.turns).toEqual([]);
    expect(f.held()).toBe(0);
  });

  it("wakes the lead exactly once per settled run, one after the other", async () => {
    const f = fixture();
    f.state.leadBusy = true;
    f.wake("Builder");
    f.wake("Tester", "it broke");
    f.state.leadBusy = false;
    await f.settled();
    await f.settled();
    await f.settled();
    expect(f.turns).toEqual(["lead@thread-task:revived:Builder", "lead@thread-task:failed:Tester:it broke"]);
  });

  it("holds a wake whose start threw, without retrying it at once, and says so when a started turn throws", async () => {
    const f = fixture();
    f.state.waitResult = "throw";
    f.wake();
    await f.settle();
    await f.settle();
    expect(f.turns).toEqual([]);
    expect(f.held()).toBe(1);
    // Retried at the next settle point, once.
    f.state.waitResult = "run";
    await f.settled();
    await f.settled();
    expect(f.turns).toEqual(["lead@thread-task:revived:Builder"]);
    // A turn that started and then threw is not sent again: the thread says why.
    f.state.turnThrows = true;
    f.wake("Tester");
    await f.settled();
    await f.settled();
    expect(f.turns).toHaveLength(2);
    expect(f.held()).toBe(0);
    // (The stub's Error is of the test's realm, so it prints with its name.)
    expect(f.lines.at(-1)).toMatch(/^The lead was not resumed with the result: (Error: )?engine gone$/);
  });

  it("says so in the thread when the lead left the room", async () => {
    const f = fixture();
    f.state.leadBusy = true;
    f.wake();
    (f.context.store as { group: (id: string) => unknown }).group = (id: string) => (id === ROOM ? { id: ROOM, memberIds: ["builder"], dm: false, tasks: [{ threadId: THREAD }] } : undefined);
    await f.settled();
    expect(f.turns).toEqual([]);
    expect(f.lines.at(-1)).toBe("The lead was not resumed with the result: it left the room");
  });

  // Phase 1b section 10: the "lead not resumed" lines had no test of their own.
  it("says so in the thread, and wakes no one, when no member serves the lead role", async () => {
    const f = fixture();
    f.state.leadIds = [];
    f.wake();
    await f.settled();
    expect(f.turns).toEqual([]);
    expect(f.held()).toBe(0);
    expect(f.lines).toEqual(["The lead was not resumed with the result: no active member of this room is bound to the lead role"]);
  });

  it("says so in the thread when the follow-up limit is spent, and wakes the lead for the runs before it", async () => {
    const f = fixture();
    f.budget.left = 1;
    f.wake("Builder");
    await f.settled();
    f.wake("Reviewer");
    await f.settled();
    expect(f.turns).toEqual([`lead@${THREAD}:revived:Builder`]);
    expect(f.lines).toEqual(["The lead was not resumed with the result: the delegation follow-up limit was reached; review the runs before delegating again"]);
  });

  it("says so in the thread when the roles cannot be read, and says nothing in a closed thread", async () => {
    const f = fixture();
    (f.context as { roomLeadBots: () => string[] }).roomLeadBots = () => {
      throw new Error("roles unreadable");
    };
    f.wake();
    expect(f.lines.at(-1)).toMatch(/^The lead was not resumed with the result: roles unreadable$/);
    const closed = fixture();
    closed.state.status = "closed";
    closed.wake();
    expect(closed.lines).toEqual([]);
  });
});

describe("the drops are wired where they happen", () => {
  it("the room's Stop and a thread closing drop its held wakes", () => {
    const stop = section("    m = path.match(/^\\/api\\/groups\\/([\\w-]+)\\/interrupt$/);", "    // emoji reactions");
    expect(stop).toContain("dropRoomLeadWakes(threadId)");
    expect(section("const roomThreadHost: RoomThreadHost = {", "const notWritable")).toMatch(/cancelQueued:[\s\S]*dropRoomLeadWakes\(threadId\)/);
    expect(section("function drainDelegationWakes(", "function wakeUndispatchedDelegation(")).toContain("drainRoomLeadWakes()");
  });
});
