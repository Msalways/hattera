// @vitest-environment happy-dom
// The one form of a routine in a live DOM: what each line says closed, what it
// saves, and what it does with a hold, a waiting change and a change by others.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as stubbedStore from "@/state/store";
import type { AppState, Bot, Group } from "@/state/store";
import type { Routine } from "../../../shared/routines";
import type { PoolResponse } from "../../../shared/routing";
import type { RoutineFormProps } from "./RoutineForm";

const fixture = vi.hoisted(() => ({ state: undefined as AppState | undefined, dispatch: vi.fn(), pool: undefined as PoolResponse | undefined }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: fixture.state ?? original.initialState, dispatch: fixture.dispatch }) };
});
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/routing-reads", async (importOriginal) => ({ ...await importOriginal<typeof import("@/state/routing-reads")>(), useRoutingPool: () => ({ data: fixture.pool }) }));

const { initialState } = await import("@/state/store");
const { RoutineForm } = await import("./RoutineForm");
const { readRoutineVersion } = await import("../../../shared/routine-version");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot = (id: string, name: string) => ({ avatarUrl: null, createdAt: 0, id, threadId: `${id}-main`, mainThreadId: `${id}-main`, name, title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages: [], tasks: [{ threadId: `${id}-news`, title: "News" }], modelSelection: { instanceId: "one", model: "alpha" } }) as unknown as Bot;
const atlas = bot("atlas", "Atlas");
const scout = bot("scout", "Scout");
const team = { id: "team", name: "Launch team", members: ["atlas", "scout"], botIds: ["atlas", "scout"] } as unknown as Group;
const routine = { id: "r1", name: "Morning brief", prompt: "Read the news.", target: "bot", botId: "atlas", runOn: "maus", enabled: true,
  schedule: { type: "daily", time: "08:00", weekdays: [1, 2, 3, 4, 5] }, durationMinutes: 30, createdAt: 1, updatedAt: 1, nextRunAt: Date.now() + 1_000_000,
  switchedOn: { by: "person", at: 1 } } as unknown as Routine;

let host: HTMLDivElement;
let root: Root;
let sent: { path: string; method: string; body: Record<string, unknown> }[];
let answer: (path: string, body: Record<string, unknown>) => { status?: number; body: unknown };
const onClose = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  fixture.dispatch.mockClear();
  fixture.pool = undefined;
  onClose.mockClear();
  sent = [];
  answer = (_path, body) => ({ body: { routine: { ...routine, ...body } } });
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "");
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (path.includes("preview")) return new Response(JSON.stringify({ next: [1, 2, 3, 4, 5].map((day) => Date.UTC(2027, 0, day, 8)), timeZone: "UTC" }), { headers: { "content-type": "application/json" } });
    sent.push({ path, method: init.method ?? "GET", body });
    const { status = 200, body: reply } = answer(path, body);
    return new Response(JSON.stringify(reply), { status, headers: { "content-type": "application/json" } });
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const show = async (props: Partial<RoutineFormProps> = {}, state: Partial<AppState> = {}) => {
  fixture.state = { ...initialState, bots: [atlas, scout], groups: [team], routines: props.routine ? [props.routine] : [], ...state };
  await act(async () => root.render(createElement(RoutineForm, { bots: [atlas, scout], onClose, ...props })));
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
};
const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((element) => (element.getAttribute("aria-label") ?? element.textContent) === name);
const press = (name: string) => act(async () => { const found = button(name); if (!found) throw new Error(`No button "${name}"`); found.click(); await vi.advanceTimersByTimeAsync(300); });
const line = (name: string) => [...host.querySelectorAll<HTMLButtonElement>("button[aria-controls]")].find((element) => element.firstElementChild?.textContent === name)!;
const open = (name: string) => act(async () => line(name).click());
const type = (selector: string, value: string) => act(async () => {
  const field = host.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(selector)!;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
  field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
});
const name = 'input[aria-label="Name"]';
const text = 'textarea[aria-label="Do"]';

describe("a new routine", () => {
  it("shows the lines of the card and nothing that cannot be chosen yet", async () => {
    await show({ botId: "scout" });
    expect([...host.querySelectorAll("button[aria-controls]")].map((element) => element.firstElementChild?.textContent)).toEqual(["When", "Who", "Do", "Then", "More"]);
    expect(host.textContent).not.toMatch(/only if|event|trigger|webhook|MAUS/i);
    expect(line("Who").textContent).toContain("Scout");
    expect(line("Then").textContent).toContain("Results go to Scout's main conversation");
    expect(host.textContent).toContain("Scout works with its normal rights.");
  });

  it("shows the next five runs of one that repeats", async () => {
    await show();
    expect(host.querySelector("[data-next-runs]")).toBeNull();
    await open("When");
    await type('select[aria-label="Repeat"]', "daily");
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(host.textContent).toContain("Next five runs once it is on");
    expect(host.querySelectorAll("[data-next-runs] time")).toHaveLength(5);
  });

  it("turns on only by the button that says so", async () => {
    await show();
    await type(name, "Brief");
    await type(text, "Read the news.");
    await press("Save without turning on");
    expect(sent.at(-1)).toMatchObject({ path: "/api/routines", method: "POST", body: { name: "Brief", prompt: "Read the news.", botId: "atlas", enabled: false } });
    expect(onClose).toHaveBeenCalledOnce();
    await press("Turn on");
    expect(sent.at(-1)!.body.enabled).toBe(true);
  });

  it("says what is missing at its line and sends nothing", async () => {
    await show();
    await press("Turn on");
    expect(sent).toEqual([]);
    expect([...host.querySelectorAll('[role="alert"]')].map((element) => element.textContent)).toEqual(["Give it a name.", "Say what should be done."]);
  });

  it("keeps what was typed when the server refuses it", async () => {
    answer = () => ({ status: 409, body: { error: "Not now" } });
    await show();
    await type(name, "Brief");
    await type(text, "Read the news.");
    await press("Turn on");
    expect(host.textContent).toContain("Not now");
    expect(host.querySelector<HTMLInputElement>(name)!.value).toBe("Brief");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("gives one that runs every few minutes a limit, unless the person chose", async () => {
    await show();
    await open("When");
    await type('select[aria-label="Repeat"]', "interval");
    expect(line("Then").textContent).toContain("stops after 30 min");
    await type('select[aria-label="Repeat"]', "daily");
    expect(line("Then").textContent).not.toContain("stops after");
  });
});

describe("who does it", () => {
  it("offers no levels without model routing", async () => {
    await show();
    await open("Who");
    expect(host.querySelector('input[name="routine-level"]')).toBeNull();
  });

  it("names the real models of each level, of several providers side by side", async () => {
    const entry = (instanceId: string, model: string, more = {}) => ({ instanceId, model, shownAs: { name: model }, alsoAs: [], usable: true, ...more });
    fixture.pool = { entries: [entry("one", "alpha"), entry("two", "beta"), entry("three", "gamma", { usable: false, whyNot: "needs-yes" })],
      groups: { extra_hard: [{ instanceId: "one", model: "alpha" }, { instanceId: "two", model: "beta" }], hard: [{ instanceId: "three", model: "gamma" }], normal: [], easy: [], very_easy: [] } } as unknown as PoolResponse;
    await show();
    await open("Who");
    const rows = [...host.querySelectorAll("fieldset label")].map((element) => element.textContent ?? "");
    expect(rows).toHaveLength(6);
    expect(rows[0]).toContain("Atlas's own model");
    expect(rows[1]).toMatch(/alpha.*beta/i);
    expect(rows[2]).toContain("needs your yes first");
    await act(async () => host.querySelectorAll<HTMLInputElement>('input[name="routine-level"]')[1]!.click());
    await type(name, "Brief");
    await open("Do");
    await type(text, "Read the news.");
    await press("Turn on");
    expect(sent.at(-1)!.body.level).toBe("extra_hard");
  });

  it("starts the results anew with another bot", async () => {
    await show({ routine: { ...routine, resultsThreadId: "atlas-news" } });
    expect(line("Then").textContent).toContain('Results go to "News"');
    await open("Who");
    await press("Scout");
    expect(line("Then").textContent).toContain("Scout's main conversation");
  });
});

describe("a routine that is there", () => {
  it("saves a change without touching on or off", async () => {
    await show({ routine });
    expect(button("Turn on")).toBeUndefined();
    await type(name, "Early brief");
    await press("Save");
    expect(sent.at(-1)).toMatchObject({ path: "/api/routines/r1", method: "PATCH", body: { name: "Early brief", schedule: routine.schedule } });
    expect(sent.at(-1)!.body).not.toHaveProperty("enabled");
  });

  it("asks for a person's word when it changed since it was turned on", async () => {
    await show({ routine: { ...routine, hold: { reason: "changed", fields: ["do"], since: 1 } } });
    expect(host.textContent).toContain("Changed since it was turned on: Do.");
    await press("Turn on");
    expect(sent.at(-1)!.body.enabled).toBe(true);
  });

  it("does not take a hold that ends by itself for one that needs a word", async () => {
    await show({ routine: { ...routine, level: "hard", hold: { reason: "no-model", since: 1 } } });
    expect(host.textContent).toContain("can run now");
    expect(button("Turn on")).toBeUndefined();
    expect(button("Save")).toBeDefined();
  });

  it("shows a waiting change next to what runs, and takes or drops it", async () => {
    const read = readRoutineVersion({ ...routine, prompt: "Read the sports pages." }, { now: Date.now(), saved: true });
    const waiting = { ...routine, proposed: read.ok ? read.version : undefined } as Routine;
    answer = () => ({ body: { routine } });
    await show({ routine: waiting });
    expect(host.textContent).toContain("Until you use it, nothing about this routine changes.");
    expect(host.textContent).toContain("Read the sports pages.");
    expect(line("Do").textContent).toContain("Read the news.");
    await press("Use the change");
    expect(sent.at(-1)!.body).toEqual({ proposed: "use" });
    await press("Throw it away");
    expect(sent.at(-1)!.body).toEqual({ proposed: "drop" });
  });

  it("takes a change by others when nothing was typed, and else asks", async () => {
    await show({ routine });
    const changed = { ...routine, prompt: "Read the weather.", updatedAt: 2 };
    await show({ routine }, { routines: [changed] });
    expect(line("Do").textContent).toContain("Read the weather.");
    await type(name, "Mine");
    await show({ routine }, { routines: [{ ...changed, prompt: "Read the tides.", updatedAt: 3 }] });
    expect(host.textContent).toContain("This routine changed while you were editing it.");
    expect(host.textContent).toContain("Read the tides.");
    expect(host.querySelector<HTMLInputElement>(name)!.value).toBe("Mine");
    await press("Keep what I typed");
    expect(host.textContent).not.toContain("This routine changed while");
    expect(host.querySelector<HTMLInputElement>(name)!.value).toBe("Mine");
  });

  it("goes back to an earlier version", async () => {
    const read = readRoutineVersion({ ...routine, prompt: "Read last week's news." }, { now: Date.now(), saved: true });
    answer = (path) => ({ body: path.includes("versions") ? { versions: [{ version: read.ok && read.version, until: 50 }] } : { routine } });
    await show({ routine: { ...routine, pastVersions: 1 } });
    await press("Earlier versions: 1");
    expect(host.textContent).toContain("Read last week's news.");
    await press("Go back to this");
    expect(sent.at(-1)!.body).toEqual({ goBackTo: 50 });
  });

  it("hands a change over to the bot in its conversation", async () => {
    await show({ routine });
    await press("Ask Atlas to change it");
    expect(fixture.dispatch).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });
});
