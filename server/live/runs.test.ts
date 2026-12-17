// UI-06 run frames: each run write becomes one `run.changed` frame once it
// is on disk, in the order of the writes (status, what it waits on, its
// result); a write that rolled back is never told; and a teammate's stream
// hears only of runs in threads and of bots it may see.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { createRunStore, type NewRun } from "../routing/runs.ts";
import { frameForMember, type FrameContext, type VisibleSet } from "../bot-visibility.ts";
import type { V2Frame } from "../../shared/wire.ts";
import { clientPayload } from "./audience.ts";
import { runFrame } from "./runs.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function world() {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-run-frames-")), appVersion: "9.9.9" });
  opened.push(hdb);
  const frames: V2Frame[] = [];
  const runs = createRunStore(hdb, undefined, { changed: (run) => frames.push(runFrame(run)) });
  return { hdb, runs, frames };
}

// Neutral placeholders: no real engine, vendor or model.
const delegation: NewRun = {
  kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "router_top",
  botId: "bot-1", threadId: "thread-1", sessionKey: "bot-1:thread-1",
};

describe("run frames", () => {
  it("follow a fixture run in order: queued, running, waiting on quota, running again, its result, succeeded", () => {
    const { runs, frames } = world();
    const run = runs.create(delegation);
    runs.transition(run.id, "running");
    runs.transition(run.id, "waiting", { waitKind: "quota" });
    runs.transition(run.id, "running");
    runs.recordActual(run.id, { actualModel: "model-y-2026", actualSource: "engine_reported" });
    runs.recordResult(run.id, { status: "done", summary: "secret words of the result" });
    runs.transition(run.id, "succeeded");
    expect(frames.map((frame) => frame.kind === "run.changed" && [frame.status, frame.waitKind ?? null, frame.resultReady])).toEqual([
      ["queued", null, false],
      ["running", null, false],
      ["waiting", "quota", false],
      ["running", null, false],
      ["running", null, false],
      ["running", null, true],
      ["succeeded", null, true],
    ]);
    expect(frames[0]).toEqual({ kind: "run.changed", runId: run.id, threadId: "thread-1", botId: "bot-1", status: "queued", resultReady: false });
    // a frame says the result is in, never what it says
    expect(JSON.stringify(frames)).not.toContain("secret words");
  });

  it("are told only once the transaction they belong to commits", () => {
    const { runs, frames } = world();
    const run = runs.create(delegation);
    frames.length = 0;
    runs.atomic(() => {
      runs.transition(run.id, "running");
      runs.transition(run.id, "waiting", { waitKind: "child" });
      expect(frames).toEqual([]);
    });
    expect(frames.map((frame) => frame.kind === "run.changed" && frame.status)).toEqual(["running", "waiting"]);
  });

  it("are never told for a write that rolled back", () => {
    const { runs, frames } = world();
    const run = runs.create(delegation);
    frames.length = 0;
    expect(() => runs.atomic(() => {
      runs.transition(run.id, "running");
      throw new Error("the work after the status change failed");
    })).toThrow("failed");
    expect(frames).toEqual([]);
    expect(runs.get(run.id)!.status).toBe("queued");
    // and nothing held back leaks into the next commit
    runs.transition(run.id, "cancelled");
    expect(frames.map((frame) => frame.kind === "run.changed" && frame.status)).toEqual(["cancelled"]);
  });

  it("leave out a thread and a bot the run does not have", () => {
    const { runs, frames } = world();
    runs.create({ kind: "lead_turn", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead" });
    expect(Object.keys(frames[0]!).sort()).toEqual(["kind", "resultReady", "runId", "status"]);
  });
});

describe("run frames on a teammate's stream", () => {
  const visible = {
    everything: false,
    bot: (id: string) => id === "bot-1",
    thread: (id: string) => id === "thread-1" || id === "room-thread",
    group: () => false,
    sections: (names: string[]) => names,
  } as unknown as VisibleSet;
  const ctx: FrameContext = { visible, webhookBot: () => undefined, freshBot: () => undefined, freshGroup: () => undefined };
  const seen = () => ({ bots: new Set<string>(), groups: new Set<string>() });
  const frame = (more: object) => ({ kind: "run.changed", runId: "r", status: "running", resultReady: false, ...more });

  it("carry a run of a bot and thread the member may see, unchanged", () => {
    const shared = clientPayload(frame({ threadId: "thread-1", botId: "bot-1" }))!;
    expect(frameForMember(shared, ctx, seen())).toBe(shared);
  });

  it("never carry a run with no thread, in a hidden thread, or of a hidden bot in a visible thread", () => {
    for (const more of [{}, { botId: "bot-1" }, { threadId: "thread-2", botId: "bot-1" }, { threadId: "room-thread", botId: "bot-hidden" }]) {
      expect(frameForMember(clientPayload(frame(more))!, ctx, seen())).toBeUndefined();
    }
  });
});
