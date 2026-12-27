// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RoutineEventRow } from "../../../shared/routine-starts";
import { WhatCameIn } from "./WhatCameIn";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let answer: { events: RoutineEventRow[]; missedAt?: number } | null;
const asked = vi.fn();
beforeEach(() => {
  answer = { events: [] };
  asked.mockClear();
  vi.stubGlobal("fetch", async (input: string) => {
    asked(String(input));
    return new Response(JSON.stringify(answer ?? { error: "no" }), { status: answer ? 200 : 500, headers: { "content-type": "application/json" } });
  });
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); vi.unstubAllGlobals(); });
const show = (news = 0, onOpenRun: (id: string) => (() => void) | undefined = () => undefined) => act(async () => root.render(createElement(WhatCameIn, { routineId: "r1", news, onOpenRun })));
const event = (id: string, outcome: RoutineEventRow["outcome"], more: Partial<RoutineEventRow> = {}): RoutineEventRow => ({ id, at: 1_700_000_000_000, savedAt: 1, outcome, ...more });

it("says of each thing whether it started the routine, and if not, why", async () => {
  const opened = vi.fn();
  answer = { events: [event("a", "started", { runId: "run-1" }), event("b", "started", { runId: "run-gone" }), event("c", "filtered", { reason: "mail_subject" }), event("d", "late"), event("e", "before")] };
  await show(0, (id) => id === "run-1" ? opened : undefined);
  expect(asked).toHaveBeenCalledWith("/api/routines/r1/events");
  expect([...host.querySelectorAll("li")].map((line) => line.lastElementChild!.textContent)).toEqual(["Started it", "Started it", 'Left out by "mail subject"', "Too old to start it"]);
  const buttons = host.querySelectorAll("button");
  expect(buttons).toHaveLength(1);
  await act(async () => buttons[0]!.click());
  expect(opened).toHaveBeenCalledOnce();
});

it("says that something may be missing, that nothing came, and that it could not ask", async () => {
  answer = { events: [], missedAt: Date.now() - 1_000 };
  await show();
  expect(host.textContent).toContain("did not see everything that happened");
  expect(host.textContent).toContain("Nothing new since it went on.");
  answer = null;
  await show(1);
  expect(host.textContent).toBe("Hattera could not ask what came in.");
  expect(asked).toHaveBeenCalledTimes(2);
});

it("asks again while it is open, and forgets what was missed long ago", async () => {
  vi.useFakeTimers();
  try {
    answer = { events: [], missedAt: Date.now() - 8 * 24 * 60 * 60_000 };
    await show();
    expect(host.textContent).toBe("Nothing new since it went on.");
    answer = { events: [event("a", "filtered", { reason: "subject" })] };
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(host.querySelectorAll("li")).toHaveLength(1);
  } finally { vi.useRealTimers(); }
});
