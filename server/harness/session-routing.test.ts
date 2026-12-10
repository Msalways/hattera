// P1-22: per-session calls reach a keyed turn's own session. A thread bound
// to a keyed turn resolves to its key; anything else passes through.
import { describe, expect, it, vi } from "vitest";

import type { ProviderAdapter } from "../contracts.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { ProviderRegistry } from "./registry.ts";
import { routeSessions, SessionBindingCollision, TurnSessions } from "./session-routing.ts";

function recordingAdapter() {
  const calls: Array<[string, string]> = [];
  const adapter = {
    capabilities: { queueing: true },
    sendTurn: vi.fn(),
    interruptTurn: async (key: string) => { calls.push(["interruptTurn", key]); },
    respondToRequest: async (key: string) => { calls.push(["respondToRequest", key]); return "answered" as const; },
    steer: async (key: string) => { calls.push(["steer", key]); return "steered" as const; },
    setApprovalMode: async (key: string) => { calls.push(["setApprovalMode", key]); return "applied" as const; },
    closeSession: async (key: string) => { calls.push(["closeSession", key]); },
    hasSession: (key: string) => { calls.push(["hasSession", key]); return key === "run-b"; },
    stopAll: async () => {},
    onEvent: () => () => {},
  } as unknown as ProviderAdapter;
  return { adapter, calls };
}

describe("session routing (P1-22)", () => {
  it("resolves a bound thread to its keyed turn's session for every per-session call", async () => {
    const sessions = new TurnSessions();
    const { adapter, calls } = recordingAdapter();
    const routed = routeSessions(adapter, (key) => sessions.resolve(key));
    sessions.bind("room-thread", "run-b");
    await routed.interruptTurn("room-thread");
    await routed.respondToRequest("room-thread", "ask-1", { behavior: "allow" });
    await routed.steer!("room-thread", "more");
    await routed.setApprovalMode!("room-thread", "ask");
    await routed.closeSession!("room-thread");
    expect(routed.hasSession("room-thread")).toBe(true);
    // A direct thread, and a key named outright, pass through.
    await routed.interruptTurn("direct-thread");
    await routed.interruptTurn("run-a");
    expect(calls).toEqual([
      ["interruptTurn", "run-b"], ["respondToRequest", "run-b"], ["steer", "run-b"], ["setApprovalMode", "run-b"], ["closeSession", "run-b"], ["hasSession", "run-b"],
      ["interruptTurn", "direct-thread"], ["interruptTurn", "run-a"],
    ]);
    // Everything else is the adapter's own, read live.
    expect(routed.capabilities).toBe(adapter.capabilities);
    expect(routed.sendTurn).toBe(adapter.sendTurn);
  });

  it("releases only its own binding; a newer keyed turn on the thread keeps its", () => {
    const sessions = new TurnSessions();
    sessions.bind("t", "run-a");
    sessions.release("t", "run-a");
    sessions.bind("t", "run-b");
    sessions.release("t", "run-a");
    expect(sessions.resolve("t")).toBe("run-b");
    sessions.release("t", "run-b");
    expect(sessions.resolve("t")).toBe("t");
    sessions.bind("t", "t");
    expect(sessions.resolve("t")).toBe("t");
  });

  it("a second keyed turn on a bound thread throws a named collision and leaves the first binding (1b-04)", () => {
    const sessions = new TurnSessions();
    sessions.bind("t", "run-a", "bot-a");
    sessions.bind("t", "run-a", "bot-a");
    let thrown: unknown;
    try {
      sessions.bind("t", "run-b", "bot-b");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SessionBindingCollision);
    expect(thrown).toMatchObject({ name: "SessionBindingCollision", threadId: "t", boundKey: "run-a", boundBotId: "bot-a", sessionKey: "run-b", botId: "bot-b" });
    expect((thrown as Error).message).toBe("Session binding collision in thread t: bot bot-a's turn is still bound to session run-a, so bot bot-b's turn in session run-b cannot start beside it. A room thread runs one speaker at a time.");
    expect(sessions.resolve("t")).toBe("run-a");
    // A turn whose session is the thread binds nothing, so it never collides.
    sessions.bind("t", "t");
    expect(sessions.resolve("t")).toBe("run-a");
  });

  it("offers no steer, approval change or session close the engine does not have", () => {
    const { adapter } = recordingAdapter();
    const bare = { ...adapter, steer: undefined, setApprovalMode: undefined, closeSession: undefined } as ProviderAdapter;
    const routed = routeSessions(bare, (key) => key);
    expect(routed.steer).toBeUndefined();
    expect(routed.setApprovalMode).toBeUndefined();
    expect(routed.closeSession).toBeUndefined();
  });

  it("the registry hands out routed adapters, keeping the instance's own fields", async () => {
    const sessions = new TurnSessions();
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver], { sessions: (key) => sessions.resolve(key) });
    await registry.load({ a: { driver: "fake" } });
    const instance = registry.get("a")!;
    sessions.bind("room-thread", "run-b");
    const seen: string[] = [];
    const original = Object.getPrototypeOf(instance.adapter) as ProviderAdapter;
    original.interruptTurn = async (key) => { seen.push(key); };
    await instance.adapter.interruptTurn("room-thread");
    expect(seen).toEqual(["run-b"]);
    expect(instance.models).toBeDefined();
    await registry.disposeAll();
  });
});
