// After a stream gap each resource asks the server again on its own, and
// holds only its own frames until its answer lands (UI-05). Before, one
// loadAll held every frame until every snapshot had settled.
import { describe, expect, it } from "vitest";
import { createGapRefetch, type GapResource } from "./gap-refetch";

type Frame = { kind: string; n: number };
function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const flush = async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); };

function setup(overrides: Partial<Record<"conversations" | "routines" | "server", () => Promise<void>>> = {}) {
  const applied: string[] = [];
  const calls: Record<string, number> = { conversations: 0, routines: 0, server: 0 };
  const resource = (key: "conversations" | "routines" | "server", required = false): GapResource => ({
    key, required,
    refetch: () => { calls[key]!++; return overrides[key]?.() ?? Promise.resolve(); },
  });
  const gap = createGapRefetch<Frame>({
    resources: [resource("conversations", true), resource("routines"), resource("server")],
    ownerOf: (frame) => (frame.kind.startsWith("routine") ? "routines" : "conversations"),
    apply: (frame) => applied.push(`${frame.kind}:${frame.n}`),
  });
  return { gap, applied, calls };
}

describe("per-resource refetch after a stream gap", () => {
  it("holds every frame until the first snapshot of its resource", async () => {
    const chat = deferred();
    const routines = deferred();
    const { gap, applied } = setup({ conversations: () => chat.promise, routines: () => routines.promise });
    gap.receive({ kind: "message", n: 1 });
    gap.receive({ kind: "routine", n: 2 });
    expect(applied).toEqual([]);
    const ready = gap.refetchAfterGap();
    chat.resolve();
    await expect(ready).resolves.toBe(true);
    // the chat frames are applied as soon as the chat snapshot is in,
    // while the routines snapshot is still out
    expect(applied).toEqual(["message:1"]);
    gap.receive({ kind: "message", n: 3 });
    gap.receive({ kind: "routine", n: 4 });
    expect(applied).toEqual(["message:1", "message:3"]);
    routines.resolve();
    await flush();
    expect(applied).toEqual(["message:1", "message:3", "routine:2", "routine:4"]);
  });

  it("asks every resource again, once per gap, and resolves with the required one", async () => {
    const { gap, calls } = setup();
    await expect(gap.refetchAfterGap()).resolves.toBe(true);
    await expect(gap.refetchAfterGap()).resolves.toBe(true);
    expect(calls).toEqual({ conversations: 2, routines: 2, server: 2 });
  });

  it("runs a resource once more when another gap comes while it is out", async () => {
    let chat = deferred();
    const { gap, calls, applied } = setup({ conversations: () => chat.promise });
    const first = gap.refetchAfterGap();
    gap.receive({ kind: "message", n: 1 });
    const second = gap.refetchAfterGap();
    const pending = chat;
    chat = deferred();
    pending.resolve();
    await flush();
    expect(calls.conversations).toBe(2);
    expect(applied).toEqual([]);
    chat.resolve();
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    expect(applied).toEqual(["message:1"]);
  });

  it("keeps holding the required resource's frames when its snapshot fails", async () => {
    const { gap, applied } = setup({ conversations: () => Promise.reject(new Error("offline")) });
    gap.receive({ kind: "message", n: 1 });
    gap.receive({ kind: "routine", n: 2 });
    await expect(gap.refetchAfterGap()).resolves.toBe(false);
    expect(applied).toEqual(["routine:2"]);
  });

  it("drops held frames of an abandoned stream", async () => {
    const { gap, applied } = setup();
    gap.receive({ kind: "message", n: 1 });
    gap.discardHeld();
    await gap.refetchAfterGap();
    expect(applied).toEqual([]);
  });

  it("applies frames at once between gaps", async () => {
    const { gap, applied } = setup();
    await gap.refetchAfterGap();
    gap.receive({ kind: "routine", n: 1 });
    expect(applied).toEqual(["routine:1"]);
  });
});
