// @vitest-environment happy-dom
// Once a bot is back, what archiving switched off goes on again by one
// button, just that, or is left off.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), state: {} as Record<string, unknown> }));
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => ({ state: fixture.state, dispatch: fixture.dispatch }) as never),
}));
const { SwitchedOffByArchive } = await import("./SwitchedOffByArchive");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const one = (id: string, name: string, botId: string, more = {}) => ({ id, name, botId, enabled: false, offByArchive: true, schedule: { type: "daily", time: "08:00", weekdays: [1] }, ...more });
let host: HTMLDivElement, root: Root, sent: { path: string; body: unknown }[], refuse: string | null;
beforeEach(() => {
  sent = [];
  refuse = null;
  fixture.state = {
    bots: [{ id: "mira", name: "Mira" }, { id: "juno", name: "Juno", hidden: true }, { id: "rosa", name: "Rosa" }],
    routines: [one("review", "Daily code review", "mira"), one("old", "Old report", "mira", { offByArchive: undefined }), one("family", "Family reminder", "juno"), one("birthday", "Birthday reminder", "rosa")],
    webhooks: [one("pull", "New pull request", "mira")],
  };
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const path = String(input), id = path.split("/").at(-1)!;
    sent.push({ path, body: JSON.parse(String(init.body)) });
    const headers = { "content-type": "application/json" };
    if (id === refuse) return new Response(JSON.stringify({ error: "Not now" }), { status: 409, headers });
    return new Response(JSON.stringify({ routine: one(id, id, "mira"), webhook: one(id, id, "mira") }), { headers });
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const show = (botId?: string) => act(async () => root.render(createElement(SwitchedOffByArchive, { botId })));
const press = (name: string) => act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === name)!.click());

it("names it per bot that is back, and switches on just that", async () => {
  await show();
  expect(host.textContent).toContain("Switched off when Mira was archived: Daily code review, New pull request.");
  expect(host.textContent).toContain("Switched off when Rosa was archived: Birthday reminder.");
  expect(host.textContent).not.toMatch(/Family reminder|Old report/);
  await press("Switch on again");
  expect(sent).toEqual([{ path: "/api/routines/review", body: { again: true } }, { path: "/api/webhooks/pull", body: { enabled: true } }]);
});

it("goes on with the others when one cannot be, and says which", async () => {
  refuse = "review";
  await show("mira");
  expect(host.textContent).not.toContain("Rosa");
  await press("Switch on again");
  expect(sent).toHaveLength(2);
  expect(host.querySelector('[role="alert"]')!.textContent).toBe("Daily code review: Not now");
});

it("leaves them off when the person wants that, and is not there with nothing to say", async () => {
  await show("rosa");
  await press("Leave off");
  expect(sent).toEqual([{ path: "/api/routines/birthday", body: { enabled: false } }]);
  await show("juno");
  expect(host.textContent).toBe("");
});
