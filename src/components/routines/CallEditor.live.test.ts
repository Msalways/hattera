// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import type { CalendarCall } from "@/lib/calendar-calls";
import { CallEditor } from "./CallEditor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const atlas = { id: "atlas", threadId: "m", name: "Atlas", color: "green", messages: [], modelSelection: { instanceId: "one", model: "alpha" } } as unknown as Bot;
const at = Date.now() + 7_200_000;

let host: HTMLDivElement;
let root: Root;
let sent: { path: string; method?: string; body: Record<string, unknown> }[];
beforeEach(() => {
  sent = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    sent.push({ path: String(input), method: init.method, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ call: { id: "c1" } }), { headers: { "content-type": "application/json" } });
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const show = (props: Partial<Parameters<typeof CallEditor>[0]> = {}) => act(async () => root.render(createElement(CallEditor, { at, bots: [atlas], onClose: vi.fn(), onSaved: vi.fn(), ...props })));
const press = (name: string) => act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === name)!.click());

it("asks for a name and somebody to talk to before it plans a call", async () => {
  await show();
  await press("Plan the call");
  expect(host.querySelector('[role="alert"]')!.textContent).toBe("Give it a name.");
  await act(async () => root.unmount());
  root = createRoot(host);
  await show({ typed: { name: "Standup", text: "" } });
  await press("Plan the call");
  expect(host.querySelector('[role="alert"]')!.textContent).toBe("Invite at least one bot.");
  expect(sent).toEqual([]);
});

it("plans a call with what was typed for a routine, and offers only the repeats a call has", async () => {
  const onSaved = vi.fn();
  await show({ typed: { name: "Standup", text: "Yesterday, today" }, botIds: ["atlas"], onSaved });
  expect([...host.querySelectorAll<HTMLSelectElement>("select")][0]!.options).toHaveLength(4);
  await press("Plan the call");
  expect(sent).toEqual([{ path: "/api/calendar-calls", method: "POST", body: expect.objectContaining({ name: "Standup", description: "Yesterday, today", botIds: ["atlas"], durationMinutes: 30 }) }]);
  expect(onSaved).toHaveBeenCalledWith({ id: "c1" });
});

it("saves a change of a call without moving its time", async () => {
  const schedule = { type: "once" as const, at: Date.now() - 60_000 };
  await show({ call: { id: "c1", name: "Standup", description: "", botIds: ["atlas"], schedule, durationMinutes: 45, attachments: [] } as unknown as CalendarCall });
  await press("Save");
  expect(sent[0]).toMatchObject({ path: "/api/calendar-calls/c1", method: "PATCH", body: { schedule, durationMinutes: 45 } });
});
