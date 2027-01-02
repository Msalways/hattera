// @vitest-environment happy-dom
// What came in for a routine that starts from an app: when, what became of it
// and why, and that some may be missing.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RoutineEventRow } from "../../../shared/routine-starts";
import type { RoutineRun } from "../../../shared/routines";
import { routineDateTime } from "@/lib/routine-display";
import { CameIn } from "./CameIn";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const AT = Date.UTC(2026, 11, 1, 8);
let host: HTMLDivElement;
let root: Root;
let answer: { events: RoutineEventRow[]; missedAt?: number } | null;
let asked: string[];
beforeEach(() => {
  asked = [];
  vi.stubGlobal("fetch", async (input: string) => {
    asked.push(String(input));
    return new Response(JSON.stringify(answer ?? { error: "Not now" }), { status: answer ? 200 : 500, headers: { "content-type": "application/json" } });
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const event = (id: string, outcome: RoutineEventRow["outcome"], more: Partial<RoutineEventRow> = {}): RoutineEventRow => ({ id, at: AT, savedAt: AT, outcome, ...more });
const run = { id: "run-1" } as RoutineRun;
const show = (onOpenRun = vi.fn()) => act(async () => root.render(createElement(CameIn, { routineId: "r1", runs: [run], onOpenRun, version: 1 })));
const lines = () => [...host.querySelectorAll("li")].map((line) => line.textContent);

it("says of each when it was, what became of it and why", async () => {
  answer = { events: [event("a", "started", { runId: "run-1" }), event("b", "filtered", { reason: "draft" }), event("c", "late"), event("d", "own"), event("e", "before"), event("f", "waiting")] };
  const open = vi.fn();
  await show(open);
  expect(asked).toEqual(["/api/routines/r1/events"]);
  const date = routineDateTime(AT);
  await act(async () => [...host.querySelectorAll("button")].at(-1)!.click());
  expect(lines()).toEqual([`Started a run${date}`, `Not started, because of the condition on "draft"${date}`, `Not started: it was more than 12 hours old when Hattera saw it${date}`,
    `Not started: your own doing${date}`, `Not started: it is from before this routine was turned on${date}`, `Waits to start${date}`]);
  await act(async () => host.querySelector("button")!.click());
  expect(open).toHaveBeenCalledWith(run);
  expect(host.textContent).not.toContain("missing");
});

it("names each one, as plain text", async () => {
  answer = { events: [event("a", "started", { runId: "run-1", name: "#7 Fix <b>it</b>" }), event("b", "late", { name: "#6 Older" })] };
  await show();
  const date = routineDateTime(AT);
  expect(lines()).toEqual([`#7 Fix <b>it</b>${date}Started a run`, `#6 Older${date}Not started: it was more than 12 hours old when Hattera saw it`]);
  expect(host.querySelector("b")).toBeNull();
});

it("says that some may be missing, also when nothing is listed", async () => {
  answer = { events: [], missedAt: AT };
  await show();
  expect(host.textContent).toContain("Nothing has come in yet.");
  expect(host.querySelector("[data-missed]")!.textContent).toBe(`On ${routineDateTime(AT)} Hattera could not read everything there, so some may be missing.`);
});

it("does not say that nothing came in when it could not be asked", async () => {
  answer = null;
  await show();
  expect(host.textContent).not.toContain("Nothing has come in");
  expect(host.querySelector("[role=alert]")!.textContent).toContain("Not now");
});

it("shows what came in meanwhile", async () => {
  vi.useFakeTimers();
  try {
    answer = { events: [] };
    await show();
    answer = { events: [event("a", "late")], missedAt: AT };
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(lines()).toHaveLength(1);
    expect(host.querySelector("[data-missed]")).not.toBeNull();
  } finally { vi.useRealTimers(); }
});

it("shows the first few, and all of them when asked", async () => {
  answer = { events: Array.from({ length: 9 }, (_, at) => event(`e${at}`, "late")) };
  await show();
  expect(lines()).toHaveLength(5);
  await act(async () => [...host.querySelectorAll("button")].at(-1)!.click());
  expect(lines()).toHaveLength(9);
});
