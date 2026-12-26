// @vitest-environment happy-dom
// The app opens one live stream. A computer's live screen and raw runtime
// events reach the panel that reads them straight from that stream; the app
// store neither keeps them nor re-renders for them. The one thing a screen
// frame still tells the store: a computer that was setting up is up.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "../../shared/runtime-events";
import type { RunsResponse, RunView } from "../../shared/routing";
import type { ServerFrame } from "../../shared/wire";
import type { AppState, WireBot } from "./store";

/** GET /api/bots as every server answers it (shared/api/bots.ts BotsSnapshot):
 * each bot with its page and tasks, and every section the snapshot carries. */
const snapshotOf = (bots: object[], groups: object[] = []) => ({
  bots: bots.map((bot) => ({ tasks: [], messages: [], ...bot })),
  groups: groups.map((group) => ({ messages: [], ...group })),
  sections: [], computerControl: {}, botQueuedMessages: {},
});


class FixtureEventSource {
  static opened: FixtureEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  constructor(readonly url: string) { FixtureEventSource.opened.push(this); }
  close() {}
  send(frame: object, id?: string) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: id }); }
}

const bot: WireBot = { avatarUrl: null, createdAt: 0,
  id: "bot", threadId: "thread", name: "Fixture", title: "", description: "",
  notifications: true, unread: false, color: "green",
  modelSelection: { instanceId: "fake", model: "m" },
  tasks: [{ threadId: "thread", title: "Thread", createdAt: 1, approvalMode: "ask" }],
};
const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body)));
const runView = (status: RunView["status"], more: Partial<RunView> = {}): RunView => ({
  id: "run-1", rootRunId: "run-1", parentRunId: null, previousRunId: null, kind: "delegation", botId: "bot", roleId: null,
  requested: { instanceId: "fake", model: "m" }, actualModel: null, actualSource: "unknown", selectionSource: "lead",
  chosenBy: null, routeReason: null, status, waitKind: null, failureClass: null, resultReady: false, delivered: false, markedWrong: null, tokens: null, work: null, createdAt: 1, updatedAt: 1, ...more,
});
const answers: Record<string, unknown> = {
  "/api/routing/runs": { runs: [runView("running")] } satisfies RunsResponse,
  "/api/instances": { instances: [] },
  "/api/config": {},
  "/api/routines": { routines: [], runs: [] },
  "/api/webhooks": { webhooks: [], attempts: [] },
  "/api/presence": { presence: [{ botId: "bot", state: "idle", since: 1, where: null, last: null }] },
};

const { StoreProvider, useStore } = await import("./store");
const { listenLiveFrames } = await import("@/lib/live-events");
const { useRoutingRuns } = await import("./routing-reads");

let renders = 0;
let seen!: AppState;
function Probe() {
  seen = useStore().state;
  renders++;
  return null;
}
/** The runs list as a view reads it (Settings, Model routing, Runs). */
let runsShown: RunView[] | undefined;
let runReads = 0;
function RunsProbe() {
  runsShown = useRoutingRuns("").data?.runs;
  return null;
}
let root: Root;
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const stream = () => FixtureEventSource.opened[0];
let cursor = 0;
const send = async (frame: ServerFrame) => {
  stream().send(frame, `run:${++cursor}`);
  await settle();
};

beforeAll(async () => {
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("fetch", (path: string) => {
    if (path === "/api/routing/runs") runReads++;
    return path.startsWith("/api/bots?") ? json(snapshotOf([bot])) : json(answers[path] ?? {});
  });
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root.render(createElement(StoreProvider, null, createElement(Probe), createElement(RunsProbe))));
  await settle();
  stream().send({ kind: "hello", resumed: false, cursor: "run:0" });
  await settle();
});
afterAll(() => {
  root.unmount();
  vi.unstubAllGlobals();
});

describe("live frames the store does not keep", () => {
  it("come from the app's one stream", () => {
    expect(seen.bots.map((candidate) => candidate.id)).toEqual(["bot"]);
    expect(FixtureEventSource.opened.map((source) => source.url)).toEqual(["/api/events"]);
  });

  it("hand a screen frame to its listener without touching app state", async () => {
    const heard: ServerFrame[] = [];
    const stop = listenLiveFrames({ onFrame: (frame) => heard.push(frame) });
    const before = seen;
    const rendered = renders;
    await send({ kind: "screen", botId: "bot", threadId: "thread", png: "AAAA", mime: "image/jpeg" });
    stop();
    expect(heard).toEqual([{ kind: "screen", botId: "bot", threadId: "thread", png: "AAAA", mime: "image/jpeg" }]);
    expect(renders).toBe(rendered);
    expect(seen).toBe(before);
    expect("screens" in seen).toBe(false);
  });

  it("clear a computer's setting-up state with the first screen frame", async () => {
    await send({ kind: "computer", botId: "bot", state: "provisioning" });
    expect(seen.computerStarts.bot).toEqual({ state: "provisioning" });
    const mascot = seen.mascotMotion;
    await send({ kind: "screen", botId: "bot", threadId: "thread", png: "BBBB" });
    expect(seen.computerStarts.bot).toBeUndefined();
    expect(seen.mascotMotion).toBe(mascot);
    // and every later frame is news only to the panel
    const before = seen;
    await send({ kind: "screen", botId: "bot", threadId: "thread", png: "CCCC" });
    expect(seen).toBe(before);
  });

  it("keep a cloud computer's start or wake until its first frame, or until the turn ends", async () => {
    await send({ kind: "computer", botId: "bot", state: "waking", place: "cloud" });
    expect(seen.computerStarts.bot).toEqual({ state: "waking", place: "cloud" });
    await send({ kind: "screen", botId: "bot", threadId: "thread", png: "DDDD" });
    expect(seen.computerStarts.bot).toBeUndefined();
    // A start that failed sends no frame: the line goes when the turn ends.
    await send({ kind: "bot", bot: { ...bot, busy: true } } as ServerFrame);
    await send({ kind: "computer", botId: "bot", state: "provisioning", place: "cloud" });
    expect(seen.computerStarts.bot).toEqual({ state: "provisioning", place: "cloud" });
    await send({ kind: "bot", bot: { ...bot, busy: false } } as ServerFrame);
    expect(seen.computerStarts.bot).toBeUndefined();
  });

  it("hand runtime events to listeners as they arrive", async () => {
    const heard: ServerFrame[] = [];
    const stop = listenLiveFrames({ onFrame: (frame) => heard.push(frame) });
    const event: RuntimeEvent = { type: "item.started", eventId: "e1", provider: "codex", threadId: "thread", createdAt: "2026-10-04T00:00:00.000Z", itemId: "i1", itemType: "tool", title: "ls" };
    await send({ kind: "runtime", event });
    stop();
    expect(heard).toEqual([{ kind: "runtime", event }]);
  });

  it("tell listeners when the stream could not replay what it missed", async () => {
    const missed = vi.fn();
    const stop = listenLiveFrames({ onFrame: () => {}, onMissedFrames: missed });
    stream().send({ kind: "hello", resumed: false, cursor: "run:99" });
    await settle();
    stop();
    expect(missed).toHaveBeenCalledTimes(1);
    expect(FixtureEventSource.opened).toHaveLength(1);
  });
});

// Every section GET /api/config answers; a frame carries the same, spread flat.
const CONFIG = {
  composio: { configured: false, mode: "unavailable" as const }, box: { configured: false }, vps: { configured: false, sshAlias: "" },
  rooms: { turnTimeoutMinutes: 30 }, localVm: { mode: "shared" as const, maxInstances: 1, idleTimeoutMinutes: 30 },
  profile: { name: "Desk", email: "desk@example.test", aboutMe: "" }, features: { skillAuthoring: false },
  newBots: { effort: "high" as const }, decisions: { retentionDays: 90 }, signIn: { admins: ["desk@example.test"], members: [] },
  membership: { authority: "portal" as const, pairingCodes: false, peopleUrl: "https://admin.example.test/people" },
};

describe("live frames checked at the stream boundary", () => {
  it("report a frame that breaks its contract and keep it out of the store", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const heard: ServerFrame[] = [];
    const stop = listenLiveFrames({ onFrame: (frame) => heard.push(frame) });
    const before = seen;
    let reported: unknown[];
    try {
      stream().send({ kind: "bot", bot: { id: "bot", name: "No thread" } }, `run:${++cursor}`);
      stream().send({ kind: "routing.unknown", runId: "r1" }, `run:${++cursor}`);
      await settle();
      reported = errors.mock.calls.map(([error]) => error);
    } finally {
      stop();
      errors.mockRestore();
    }
    expect(reported).toHaveLength(2);
    expect(reported.every((error) => error instanceof Error && error.name === "FrameContractError")).toBe(true);
    expect(String(reported[0])).toContain("bot");
    expect(heard).toEqual([]);
    expect(seen).toBe(before);
  });

  it("keep every config section a frame carries, so Settings still reads the new-bot effort", async () => {
    await send({ kind: "config", ...CONFIG, seq: 41 });
    expect(seen.config?.newBots?.effort).toBe("high");
    expect(seen.config?.decisions).toEqual({ retentionDays: 90 });
    expect(seen.config?.signIn).toEqual({ admins: ["desk@example.test"], members: [] });
    expect(seen.config?.membership).toEqual(CONFIG.membership);
    expect(seen.config).not.toHaveProperty("kind");
    expect(seen.config).not.toHaveProperty("seq");
  });

  it("take a member's trimmed config frame as it comes", async () => {
    const trimmed = { ...CONFIG, profile: { name: "Desk", email: "" }, signIn: { admins: [], members: [] }, edition: { edition: "oss" as const, features: [] } };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    let reported: unknown[];
    try {
      await send({ kind: "config", ...trimmed });
      reported = errors.mock.calls.map(([error]) => error);
    } finally {
      errors.mockRestore();
    }
    expect(reported).toEqual([]);
    expect(seen.config?.profile).toEqual({ name: "Desk", email: "" });
    expect(seen.config?.edition).toEqual({ edition: "oss", features: [] });
    expect(seen.config?.newBots?.effort).toBe("high");
  });
});


describe("v2 live frames (UI-06)", () => {
  it("start from GET /api/presence", () => {
    expect(seen.presence.bot).toMatchObject({ state: "idle" });
  });

  it("fold a presence frame into that bot's presence, and keep an equal one as it was", async () => {
    const presence = { botId: "bot", state: "working" as const, since: 5, where: { threadId: "thread" }, last: null, line: { kind: "tool" as const, tool: "read" as const, subject: "cart.ts" } };
    await send({ kind: "presence.changed", presence });
    expect(seen.presence.bot).toEqual(presence);
    const before = seen;
    await send({ kind: "presence.changed", presence: { ...presence } });
    expect(seen).toBe(before);
  });

  it("keep a thread's tool events in order, a later event replacing its running one", async () => {
    const running = { id: "tu-1", status: "running" as const, startedAt: 1, type: "command" as const, command: "pnpm test" };
    await send({ kind: "tool.event", botId: "bot", threadId: "thread", event: running });
    await send({ kind: "tool.event", botId: "bot", threadId: "thread", event: { id: "tu-2", status: "running", startedAt: 2, type: "read", paths: ["a.ts"] } });
    await send({ kind: "tool.event", botId: "bot", threadId: "thread", event: { ...running, status: "failed", exitCode: 1, durationMs: 30 } });
    expect(seen.toolEvents.thread!.map((event) => [event.id, event.status])).toEqual([["tu-1", "failed"], ["tu-2", "running"]]);
  });

  it("keep a thread's turn changes for the Changes tab, a turn's later frame replacing its earlier one", async () => {
    const file = { path: "a.ts", status: "changed" as const, added: 1, removed: 0, binary: false, undoable: true };
    await send({ kind: "turn.changes", threadId: "thread", turnId: "turn", files: [file] });
    await send({ kind: "turn.changes", threadId: "thread", turnId: "turn", files: [file, { ...file, path: "b.ts" }] });
    expect(seen.turnChanges.thread!.map((frame) => [frame.turnId, frame.files.length])).toEqual([["turn", 2]]);
  });

  it("follow a run through its frames in the runs list, with no Refresh", async () => {
    expect(runsShown?.map((run) => run.status)).toEqual(["running"]);
    const before = runReads;
    answers["/api/routing/runs"] = { runs: [runView("waiting", { waitKind: "quota" })] };
    await send({ kind: "run.changed", runId: "run-1", botId: "bot", threadId: "thread", status: "waiting", waitKind: "quota", resultReady: false });
    expect(runsShown?.map((run) => [run.status, run.waitKind])).toEqual([["waiting", "quota"]]);
    answers["/api/routing/runs"] = { runs: [runView("succeeded", { resultReady: true })] };
    await send({ kind: "run.changed", runId: "run-1", botId: "bot", threadId: "thread", status: "succeeded", resultReady: true });
    expect(runsShown?.map((run) => [run.status, run.resultReady])).toEqual([["succeeded", true]]);
    expect(runReads - before).toBe(2);
  });

  it("ask the runs list once more for a burst of run frames, not once per frame", async () => {
    const before = runReads;
    answers["/api/routing/runs"] = { runs: [runView("succeeded"), runView("queued", { id: "run-2" })] };
    for (const status of ["queued", "running", "waiting"] as const) {
      stream().send({ kind: "run.changed", runId: "run-2", status, resultReady: false, ...(status === "waiting" ? { waitKind: "child" } : {}) }, `run:${++cursor}`);
    }
    await settle();
    // the first frame starts a read; the later ones ask for one more after it
    expect(runReads - before).toBe(2);
    expect(runsShown?.map((run) => run.id)).toEqual(["run-1", "run-2"]);
  });

  it("accept the frames the app state does not keep without changing it", async () => {
    const before = seen;
    // a run frame asks the runs list again, which lives outside the state
    await send({ kind: "run.changed", runId: "run", status: "running", resultReady: false });
    await send({ kind: "health.changed", component: "spine", status: "ok" });
    expect(seen).toBe(before);
  });
});
