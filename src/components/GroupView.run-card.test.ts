// 1b-07: a delegated run's result card in a room task thread. The room shows
// the card (status, summary, requested and actual model, blockers) in place
// of the plain thread chip, it stays visible with tool calls hidden, and it
// is never folded into a run of tool steps.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Bot, Message } from "@/state/store";
import type { RoomRunCard } from "../../shared/routing";
import * as stubbedStore from "@/state/store";

const fixture = vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  return { bots: [] as Bot[] };
});
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, bots: fixture.bots },
    dispatch: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn(),
  }) };
});
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false, reasonCode: "x", message: "" } }, ready: true }),
  useCaptionChrome: () => ({}),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));

const { DecisionChip, RoomToolChip } = await import("./GroupView");
const { roomActivityVisible } = await import("@/lib/room-activity");
const { groupActivityRuns } = await import("@/lib/activity-runs");

fixture.bots = [{ id: "builder", name: "Builder", color: "green", modelSelection: { instanceId: "instance-a", model: "model-y" } } as Bot];

// Neutral placeholders: no real engine or model is named.
const card = (patch: Partial<RoomRunCard> = {}): Message => ({
  id: "card", role: "bot", kind: "activity", at: 2,
  tool: { name: "Builder: run R1 done", ok: true },
  from: { botId: "builder", name: "Builder", color: "green" },
  threadRef: { botId: "builder", threadId: "worker-1", title: "Export button" },
  runCard: {
    runId: "R1", runStatus: "succeeded", outcome: "done", failureClass: null, summary: "Built the export button.", truncated: false,
    requested: { instanceId: "instance-a", model: "model-y", effort: "high" }, actualModel: "model-y", blockers: [], report: "the lead's report",
    ...patch,
  },
});
const room = (message: Message) => renderToStaticMarkup(createElement(RoomToolChip, { message, roomId: "room" }));

describe("a delegated run's result card in a room thread (1b-07)", () => {
  it("shows the status, the summary and the requested and actual model, and links the run's thread; never the lead's report", () => {
    const markup = room(card());
    expect(markup).toContain('data-run-card="R1"');
    expect(markup).toContain("Builder · Export button");
    expect(markup).toContain("Done");
    expect(markup).toContain("Built the export button.");
    expect(markup).toContain("model-y, in instance-a · high");
    expect(markup).toContain("Ran on");
    expect(markup).toContain('title="Open the run&#x27;s thread"');
    expect(markup).not.toContain("Blockers");
    expect(markup).not.toContain("the lead&#x27;s report");
    expect(markup).not.toContain("data-thread-chip");
  });

  it("shows too_big, a cut summary, an unknown actual model and the blockers", () => {
    const markup = room(card({ runStatus: "failed", outcome: "too_big", failureClass: "worker_too_big", truncated: true, actualModel: null, blockers: ["CSV only?"] }));
    expect(markup).toContain("Too big, needs a split");
    expect(markup).toContain("Cut to the 1,500-character limit");
    expect(markup).toContain("Not reported");
    expect(markup).toContain("Blockers");
    expect(markup).toContain("CSV only?");
  });

  it("says how the check of the work went in one line, the full report closed under it", () => {
    const report = "Review blocked: 1 blocking finding(s) open on run R1. You decide: redo.\nfindings:\n- [f1] round 1 blocking, open: The button does nothing.";
    const markup = room(card({ report }));
    expect(markup).toContain("Builder&#x27;s work did not pass the check: The button does nothing.");
    expect(markup).toMatch(/<details (?![^>]*\bopen\b)[^>]*data-internal-message/);
    expect(markup).toContain("[f1] round 1 blocking");
  });

  it("says in words how the work was checked, and nothing on a card without a state", () => {
    expect(room(card())).not.toContain("data-run-check");
    const markup = room(card({ checkState: { kind: "passed", sha: "abcdef0123456789", commands: [{ kind: "test", command: "make check", outcome: "passed" }] } }));
    expect(markup).toContain('data-run-check="passed"');
    expect(markup).toContain("test: make check (passed)");
    expect(room(card({ checkState: { kind: "no_work_copy" } }))).toContain("Unchecked: no work copy");
  });

  it("names the failure class of a run that never reported, and how a cancelled run ended", () => {
    expect(room(card({ runStatus: "failed", outcome: null, failureClass: "auth", summary: "" }))).toContain("Failed (auth)");
    expect(room(card({ runStatus: "cancelled", outcome: null, summary: "" }))).toContain("Cancelled");
  });

  it("stays visible with tool calls hidden and is never folded with tool steps", () => {
    const message = card();
    expect(roomActivityVisible(message, false)).toBe(true);
    const step = (id: string): Message => ({ id, role: "bot", kind: "activity", at: 1, tool: { name: "Bash", ok: true } });
    const items = groupActivityRuns([step("a"), step("b"), message, step("c"), step("d")]);
    expect(items.some((item) => item.kind === "message" && item.message.id === "card")).toBe(true);
  });
});

describe("the decision chip on the lead's closing message (1b-05)", () => {
  it("names a decision, and a question for the owner", () => {
    const decided = renderToStaticMarkup(createElement(DecisionChip, { mark: { discussionId: "d-1", outcome: "decided" } }));
    expect(decided).toContain('data-decision="decided"');
    expect(decided).toContain(">Decision<");
    expect(renderToStaticMarkup(createElement(DecisionChip, { mark: { discussionId: "d-1", outcome: "ask_owner" } }))).toContain(">Question for you<");
  });
});
