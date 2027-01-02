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
import { ApiError } from "@/lib/api";
import type { OfferedRead } from "../../../shared/routine-reads";
import type { OfferedStart } from "../../../shared/routine-starts";
import type { StartPast } from "../../../shared/routine-tryout";
import type { RoutineFormProps } from "./RoutineForm";

const fixture = vi.hoisted(() => ({ state: undefined as AppState | undefined, dispatch: vi.fn(), pool: undefined as PoolResponse | undefined, poolStatus: undefined as string | undefined }));
const picked = vi.hoisted(() => ({ intake: undefined as undefined | (() => Promise<unknown>) }));
vi.mock("@/lib/composer-attachments", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/composer-attachments")>();
  return { ...original, intakeFiles: (...given: Parameters<typeof original.intakeFiles>) => picked.intake ? picked.intake() : original.intakeFiles(...given) };
});
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: fixture.state ?? original.initialState, dispatch: fixture.dispatch }) };
});
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/routing-reads", async (importOriginal) => ({ ...await importOriginal<typeof import("@/state/routing-reads")>(), useRoutingPool: () => ({ status: fixture.poolStatus ?? (fixture.pool ? "ready" : "error"), data: fixture.pool, error: fixture.pool || fixture.poolStatus ? undefined : new ApiError("off", 409) }) }));

const { initialState } = await import("@/state/store");
const { RoutineForm } = await import("./RoutineForm");
const { readRoutineVersion } = await import("../../../shared/routine-version");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot = (id: string, name: string) => ({ avatarUrl: null, createdAt: 0, id, threadId: `${id}-main`, mainThreadId: `${id}-main`, name, title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages: [], tasks: [{ threadId: `${id}-news`, title: "News" }], modelSelection: { instanceId: "one", model: "alpha" } }) as unknown as Bot;
const atlas = bot("atlas", "Atlas");
const scout = bot("scout", "Scout");
const team = { id: "team", name: "Launch team", memberIds: ["atlas", "scout"], defaultResponder: { kind: "none" } } as unknown as Group;
const routine = { id: "r1", name: "Morning brief", prompt: "Read the news.", target: "bot", botId: "atlas", runOn: "maus", enabled: true,
  schedule: { type: "daily", time: "08:00", weekdays: [1, 2, 3, 4, 5] }, durationMinutes: 30, createdAt: 1, updatedAt: 1, nextRunAt: Date.now() + 1_000_000,
  switchedOn: { by: "person", at: 1 } } as unknown as Routine;

const version = (of: Routine) => { const read = readRoutineVersion(of, { now: Date.now(), saved: true }); if (!read.ok) throw new Error("not a routine"); return read.version; };

let host: HTMLDivElement;
let root: Root;
let sent: { path: string; method: string; body: Record<string, unknown> }[];
let offers: OfferedStart[] | "failed";
let gets: OfferedRead[];
let past: (start: { app: string }) => StartPast;
let asked: unknown[];
let answer: (path: string, body: Record<string, unknown>) => { status?: number; body: unknown };
const onClose = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  fixture.dispatch.mockClear();
  fixture.pool = undefined;
  fixture.poolStatus = undefined;
  picked.intake = undefined;
  onClose.mockClear();
  sent = [];
  offers = [];
  asked = [];
  gets = [];
  past = () => ({ events: [] });
  answer = (_path, body) => ({ body: { routine: { ...routine, ...body } } });
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "");
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (path.includes("preview")) return new Response(JSON.stringify({ next: [1, 2, 3, 4, 5].map((day) => Date.UTC(2027, 0, day, 8)), timeZone: "UTC" }), { headers: { "content-type": "application/json" } });
    const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
    if (path === "/api/routines/starts") return offers === "failed" ? new Response(JSON.stringify({ error: "off" }), { status: 500 }) : json({ starts: offers });
    if (path === "/api/routines/reads") return json({ reads: gets });
    if (path === "/api/routines/past") { asked.push(body.start); return json(past(body.start as { app: string })); }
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
const type = (selector: string, value: string, at = 0) => act(async () => {
  const field = host.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(selector)[at]!;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
  field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
});
const name = 'input[aria-label="Name"]';
const text = 'textarea[aria-label="Do"]';

describe("what the person typed", () => {
  const changedByBot = { ...routine, prompt: "Read the papers.", updatedAt: 2 } as Routine;
  const others = async () => show({ routine }, { routines: [changedByBot] });

  it("is not saved over a change by someone else before they chose", async () => {
    await show({ routine });
    await type(name, "Mine");
    await others();
    await press("Save");
    expect(sent.filter(({ method }) => method === "PATCH")).toEqual([]);
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement?.textContent).toContain("changed while you were editing");
    await press("Keep what I typed");
    await press("Save");
    // Theirs stays wherever the person typed nothing.
    expect(sent.at(-1)!.body).toMatchObject({ name: "Mine", prompt: "Read the papers.", seen: 2 });
  });

  it("stays when a waiting change is thrown away, taken, or an earlier version comes back", async () => {
    const waiting = { ...routine, proposed: { ...version(routine), do: [{ text: "Read the papers." }] } } as Routine;
    answer = (_path, body) => ({ body: { routine: body.proposed === "use" ? { ...changedByBot, proposed: undefined } : routine } });
    for (const [button, prompt] of [["Throw it away", "Read the news."], ["Use the change", "Read the papers."]]) {
      await act(async () => root.render(null));
      await show({ routine: waiting });
      await type(name, "Mine");
      await press(button!);
      await open("Do");
      expect(host.querySelector<HTMLInputElement>(name)!.value).toBe("Mine");
      expect(host.querySelector<HTMLTextAreaElement>(text)!.value).toBe(prompt);
    }
  });

  it("keeps the keys in the dialog when the button that was pressed goes away", async () => {
    const waiting = { ...routine, proposed: { ...version(routine), do: [{ text: "Read the papers." }] } } as Routine;
    fixture.dispatch.mockImplementation((action: { type: string; routine?: Routine }) => { if (action.routine) fixture.state = { ...fixture.state!, routines: [action.routine] }; });
    await show({ routine: waiting });
    await act(async () => button("Use the change")!.focus());
    answer = () => ({ body: { routine: changedByBot } });
    await press("Use the change");
    expect(button("Use the change")).toBeUndefined();
    expect(host.querySelector('[role="dialog"]')!.contains(document.activeElement)).toBe(true);
    fixture.dispatch.mockReset();
  });

  it("is not left behind by asking the bot", async () => {
    await show({ routine });
    expect(button("Ask Atlas to change it")!.disabled).toBe(false);
    await type(name, "Mine");
    expect(button("Ask Atlas to change it")!.disabled).toBe(true);
    expect(host.textContent).toContain("Save first, then ask.");
  });
});

describe("on and off", () => {
  it("saves one that is off without saying off again, which would stop its run", async () => {
    await show({ routine: { ...routine, enabled: false } });
    await type(name, "Mine");
    await press("Save");
    expect(sent.at(-1)!.body).not.toHaveProperty("enabled");
  });

  it("does not turn on one whose only time has passed", async () => {
    await show({ routine: { ...routine, enabled: false, nextRunAt: null, schedule: { type: "once", at: Date.now() - 60_000 } } as Routine });
    await press("Turn on");
    expect(sent.filter(({ method }) => method === "PATCH")).toEqual([]);
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("This time has passed.");
    await type(name, "Mine");
    await press("Save");
    expect(sent.at(-1)!.body).toMatchObject({ name: "Mine" });
  });

  it("can save one that waits for the person's word without giving it", async () => {
    await show({ routine: { ...routine, hold: { reason: "changed", fields: ["do"], since: 1 } } as Routine });
    await type(name, "Mine");
    await press("Save");
    expect(sent.at(-1)!.body).not.toHaveProperty("enabled");
    await press("Save and turn on");
    expect(sent.at(-1)!.body.enabled).toBe(true);
  });
});

it("says which limits of an interval are gone", async () => {
  await show({ routine: { ...routine, schedule: { type: "interval", everyMinutes: 30, anchorAt: 1, weekdays: [1, 2], window: { start: "09:00", end: "17:00" }, endsAt: Date.now() + 10 * 86_400_000 } } as Routine });
  await open("When");
  for (const label of ["Only between these times", "Ends after a day"]) await act(async () => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!.click());
  await press("Save");
  expect(sent.at(-1)!.body.schedule).toMatchObject({ weekdays: [1, 2], window: null, endsAt: null });
});

it("waits with saving for files that are still being added", async () => {
  let finish = () => {};
  picked.intake = () => new Promise((resolve) => { finish = () => resolve({ attachments: [{ kind: "file", id: "f", name: "a.txt", path: "/a.txt", size: 1 }], notice: null }); });
  await show({ routine });
  await open("More");
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { value: [new File(["a"], "a.txt")] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  await open("More");
  expect(button("Save")!.disabled).toBe(true);
  await act(async () => finish());
  expect(button("Save")!.disabled).toBe(false);
  await press("Save");
  expect((sent.at(-1)!.body.attachments as unknown[]).length).toBe(1);
});

describe("who does it", () => {
  it("offers every bot of a room, also from the settings of one bot", async () => {
    await show({ routine: { ...routine, target: "room-goal", groupId: "team" } as Routine, bots: [atlas], lockedBotId: "atlas" });
    await open("Who");
    expect(host.querySelector("#routine-line-who")!.textContent).toContain("Scout");
  });

  it("does not say that routing is off before it knows", async () => {
    const levelled = { ...routine, level: "hard" } as Routine;
    fixture.poolStatus = "loading";
    await show({ routine: levelled });
    await open("Who");
    expect(host.textContent).not.toContain("Model routing is off");
  });

  it("speaks of a bot that has no name yet", async () => {
    await show({ bots: [bot("new", "")], lockedBotId: "new" });
    expect(line("Who").textContent).toContain("Bot");
    expect(line("Then").textContent).toContain("The bot's main conversation");
  });
});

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
    expect(sent.at(-1)!.body).toEqual({ proposed: "use", seen: 1 });
    await press("Throw it away");
    expect(sent.at(-1)!.body).toEqual({ proposed: "drop", seen: 1 });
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
    expect(sent.at(-1)!.body).toEqual({ goBackTo: 50, seen: 1 });
  });

  it("hands a change over to the bot in its conversation", async () => {
    await show({ routine });
    await press("Ask Atlas to change it");
    expect(fixture.dispatch).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("a routine that starts from an app", () => {
  const mails: OfferedStart = { app: "postbox", appName: "Postbox", connection: "post:mine", start: "mail-arrived", words: "a mail arrives", settings: [], looks: true,
    fields: [{ key: "subject", words: "Subject", kind: "text" }, { key: "from", words: "From", kind: "people" }] };
  const requests: OfferedStart = { app: "codehost", appName: "Code Host", connection: "code:team", account: "web team", start: "request-opened", words: "a request is opened", looks: false,
    settings: [{ key: "project", words: "Project", kind: "text", required: true }],
    fields: [{ key: "title", words: "Title", kind: "text" }, { key: "draft", words: "Draft", kind: "yes-no" }, { key: "author", words: "Author", kind: "text" }] };
  const closed: OfferedStart = { ...requests, start: "request-closed", words: "a request is closed" };
  const happened: Record<string, StartPast> = {
    postbox: { events: [{ key: "m2", at: 3_000, fields: { subject: "Invoice 7", from: ["Eve <eve@outside.example>"] } }, { key: "m1", at: 1_000, fields: { subject: "Lunch", from: ["kofi@home.example"] } }] },
    codehost: { events: [{ key: "r3", at: 4_000, fields: { title: "Fix the menu", draft: false, author: "anna" } }, { key: "r2", at: 2_000, fields: { title: "Try a colour", draft: true, author: "kofi" } }, { key: "r1", at: 500, fields: { title: "Mine", draft: false, author: "me" }, own: true }] },
  };
  const settle = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(700); }); };
  const pick = (label: string, value: string, at = 0) => type(`select[aria-label="${label}"]`, value, at);
  const lately = () => host.querySelector("[data-lately]")!;
  const last = () => sent.at(-1)!.body;
  beforeEach(() => { offers = [mails, requests, closed]; past = ({ app }) => happened[app]!; });

  it("is not spoken of while no app here can be watched", async () => {
    offers = [];
    await show();
    await open("When");
    expect(host.textContent).not.toMatch(/app/i);
  });

  it("takes the place of a time nobody chose, and is saved with its condition", async () => {
    await show();
    await type(name, "Mail");
    await type(text, "Sum it up.");
    await open("When");
    await press("Start from an app");
    expect(host.querySelector('select[aria-label="Repeat"]')).toBeNull();
    await pick("App", "post:mine");
    expect(line("When").textContent).toContain("Postbox: a mail arrives");
    await settle();
    expect(lately().textContent).toContain("2 of 2 since");
    await open("Only if");
    await press("Add a condition");
    await pick("How", "contains");
    await press("Invoice 7");
    expect(lately().textContent).toContain("1 of 2 since");
    expect([...lately().querySelectorAll("li")].map((row) => row.dataset.would)).toEqual(["true", "false"]);
    expect(asked).toHaveLength(1);
    await press("Turn on");
    expect(last()).toMatchObject({ enabled: true, resultsThreadId: null, continuity: false, runOn: "maus", attachments: [],
      starts: [{ kind: "app", app: "postbox", connection: "post:mine", start: "mail-arrived" }], onlyIf: [{ field: "subject", kind: "text", compare: "contains", values: ["Invoice 7"] }] });
    expect(last()).not.toHaveProperty("schedule");
  });

  it("asks for the app, then its settings, and looks at the past only once they are there", async () => {
    await show();
    await type(name, "Review");
    await type(text, "Review it.");
    await open("When");
    await press("Start from an app");
    await press("Turn on");
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Choose an app and what has to happen there.");
    await pick("App", "code:team");
    await pick("What has to happen", "request-opened");
    expect(line("When").parentElement!.textContent).toContain(`@${atlas.name} gets what is new in Code Host (web team).`);
    await settle();
    expect(asked).toEqual([]);
    await press("Turn on");
    expect(host.querySelector('[role="alert"]')!.textContent).toBe('Fill in "Project".');
    expect(sent).toEqual([]);
    await type('input[aria-label="Project"]', "web");
    await settle();
    expect(asked).toEqual([expect.objectContaining({ settings: { project: "web" } })]);
    expect(lately().textContent).toContain("Your own doing starts nothing");
    expect(lately().textContent).toContain("2 of 2 since");
    await press("Turn on");
    expect(last().starts).toEqual([expect.objectContaining({ settings: { project: "web" } })]);
  });

  it("says when a condition stops everything or nothing", async () => {
    await show({ routine: { ...routine, schedule: undefined, starts: [{ kind: "app", id: "r", app: "codehost", connection: "code:team", start: "request-opened", settings: { project: "web" } }],
      onlyIf: [{ field: "author", kind: "text", compare: "is", values: ["nobody"] }, { field: "title", kind: "text", compare: "is-not-empty" }] } as unknown as Routine });
    await settle();
    expect(lately().textContent).toContain("This condition stops all of them: Author is nobody");
    expect(lately().textContent).toContain("This condition stops none of them: Title is not empty");
  });

  it("keeps the meaning of a condition when another start or a time comes beside it", async () => {
    const saved = { ...routine, schedule: undefined, starts: [{ kind: "app", id: "m", app: "postbox", connection: "post:mine", start: "mail-arrived" }], onlyIf: [{ field: "subject", kind: "text", compare: "contains", values: ["Invoice"] }] } as unknown as Routine;
    await show({ routine: saved });
    await open("When");
    await press("Add a time");
    await pick("Repeat", "daily");
    await press("Start from an app");
    await pick("App", "code:team", 1);
    await pick("What has to happen", "request-closed", 1);
    await press("Save");
    expect(last()).toMatchObject({ schedule: { type: "daily" }, starts: [{ id: "m" }, { id: "start-1", start: "request-closed" }], onlyIf: [{ field: "subject", start: "m" }] });
  });

  it("gives a routine its time back when its last start goes, and says so to the server", async () => {
    const saved = { ...routine, schedule: undefined, starts: [{ kind: "app", id: "m", app: "postbox", connection: "post:mine", start: "mail-arrived" }], onlyIf: [{ field: "subject", kind: "text", compare: "contains", values: ["Invoice"] }], perHour: 3 } as unknown as Routine;
    await show({ routine: saved });
    expect(line("Then").textContent).toContain("at most 3 an hour");
    await open("When");
    await press("Remove this start");
    await pick("Repeat", "daily");
    await press("Save");
    expect(last()).toMatchObject({ schedule: { type: "daily" }, starts: null, onlyIf: null, perHour: null, perDay: null });
    expect(host.querySelector("[data-lately]")).toBeNull();
  });

  it("counts a value that was typed and not confirmed, and puts the name of a field into the text", async () => {
    await show({ routine: { ...routine, schedule: undefined, starts: [{ kind: "app", id: "m", app: "postbox", connection: "post:mine", start: "mail-arrived" }] } as unknown as Routine });
    await open("Only if");
    await press("Add a condition");
    await press("Save");
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Choose or type a value.");
    const field = host.querySelector<HTMLInputElement>('input[aria-label="Value"]')!;
    await type('input[aria-label="Value"]', "Invoice");
    await act(async () => { field.focus(); field.blur(); });
    await open("Do");
    await press("Subject");
    expect(host.querySelector<HTMLTextAreaElement>(text)!.value).toBe("Read the news. {subject}");
    await press("Save");
    expect(last()).toMatchObject({ prompt: "Read the news. {subject}", onlyIf: [{ values: ["Invoice"] }] });
  });

  it("says what is wrong with the app instead of showing that nothing happened", async () => {
    past = () => ({ events: [], trouble: { why: "signed-out", app: "Postbox" } });
    await show({ routine: { ...routine, schedule: undefined, starts: [{ kind: "app", id: "m", app: "postbox", connection: "post:mine", start: "mail-arrived" }] } as unknown as Routine });
    await settle();
    expect(lately().textContent).toContain("Sign in to Postbox again.");
    expect(lately().textContent).not.toMatch(/nothing/i);
  });

  it("keeps one whose app cannot be reached now as it is", async () => {
    offers = [];
    const starts = [{ kind: "app", id: "m", app: "postbox", connection: "post:mine", start: "mail-arrived", everyMinutes: 30 }], onlyIf = [{ field: "subject", kind: "text", compare: "contains", values: ["Invoice"] }];
    await show({ routine: { ...routine, schedule: undefined, starts, onlyIf } as unknown as Routine });
    await type(name, "Other name");
    await open("When");
    expect(host.textContent).toContain("Nothing here can watch postbox");
    await press("Save");
    expect(last()).toMatchObject({ name: "Other name", starts, onlyIf });
  });

  it("is only for a bot, and has nothing in it that such a run does not get", async () => {
    await show({ routine: { ...routine, schedule: undefined, starts: [{ kind: "app", id: "m", app: "postbox", connection: "post:mine", start: "mail-arrived" }] } as unknown as Routine }, { groups: [team] });
    await open("Who");
    expect(host.textContent).toContain("Only a bot's routine can start from an app");
    expect([...host.querySelectorAll("button")].map((button) => button.textContent)).not.toContain("Room");
    await open("Then");
    expect(host.textContent).not.toMatch(/Remember the last run|Send the results to/);
    await open("More");
    expect(host.textContent).not.toContain("Add files");
    expect(host.textContent).toContain("Anyone may have written what comes from an app.");
  });

  const mailRoutine = (extra: object = {}) => ({ ...routine, schedule: undefined, starts: [{ kind: "app", id: "m", app: "postbox", connection: "post:mine", start: "mail-arrived" }], ...extra }) as unknown as Routine;
  const labelled: OfferedStart = { ...requests, settings: [...requests.settings, { key: "label", words: "Label", kind: "text", required: false }] };

  it("keeps what was filled in when the connection is chosen anew, and on the way back from another start", async () => {
    offers = [mails, labelled, closed];
    const settings = { project: "web", label: "urgent" };
    await show({ routine: mailRoutine({ starts: [{ kind: "app", id: "r", app: "codehost", start: "request-opened", settings }] }) });
    await open("When");
    expect(host.textContent).toContain("Choose which connection to Code Host it uses.");
    expect(host.textContent).not.toContain("Nothing here can watch");
    await pick("App", "code:team");
    await pick("What has to happen", "request-closed");
    await pick("What has to happen", "request-opened");
    await press("Save");
    expect(last().starts).toEqual([{ kind: "app", id: "r", app: "codehost", connection: "code:team", start: "request-opened", settings }]);
  });

  it("tries a condition as a run gets it, not as it was typed", async () => {
    await show({ routine: mailRoutine({ onlyIf: [{ field: "from", kind: "people", compare: "includes-outside", values: ["@Home.Example"] }] }) });
    await settle();
    expect(lately().textContent).toContain("1 of 2 since");
  });

  it("says that an app is not here only once it knows", async () => {
    offers = "failed";
    await show({ routine: mailRoutine() });
    await open("When");
    expect(host.textContent).toContain("Hattera could not ask which apps can be watched.");
    expect(host.textContent).not.toMatch(/Nothing here can watch|Choose an app and what/);
    offers = [mails];
    await press("Look again");
    expect(host.textContent).not.toContain("could not ask");
    await settle();
    expect(lately().textContent).toContain("2 of 2 since");
  });

  it("looks again after a sign-in, and does not ask anew for how often to look", async () => {
    past = () => ({ events: [], trouble: { why: "signed-out", app: "Postbox" } });
    await show({ routine: mailRoutine() });
    await settle();
    past = ({ app }) => happened[app]!;
    await press("Look again");
    await settle();
    expect(lately().textContent).toContain("2 of 2 since");
    expect(button("Look again")).toBeUndefined();
    await open("When");
    await type('input[type="number"]', "1");
    await settle();
    expect(asked).toHaveLength(2);
    expect(asked[1]).not.toHaveProperty("everyMinutes");
  });

  it("keeps the keys in the form when what they were on goes away", async () => {
    await show({ routine: mailRoutine({ onlyIf: [{ field: "subject", kind: "text", compare: "is-not-empty" }] }) });
    for (const [where, what] of [["Only if", "Remove this condition"], ["When", "Add a time"], ["When", "Remove the time"], ["When", "Remove this start"]] as const) {
      if (line(where).getAttribute("aria-expanded") !== "true") await open(where);
      await act(async () => button(what)!.focus());
      await press(what);
      expect(host.contains(document.activeElement), what).toBe(true);
    }
  });

  it("takes the value that was ticked, not the letters typed to find it", async () => {
    await show({ routine: mailRoutine({ onlyIf: [{ field: "subject", kind: "text", compare: "contains", values: ["x"] }] }) });
    await settle();
    await open("Only if");
    const field = host.querySelector<HTMLInputElement>('input[aria-label="Value"]')!;
    await act(async () => field.focus());
    await type('input[aria-label="Value"]', "inv");
    const chip = button("Invoice 7")!;
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    await act(async () => { chip.dispatchEvent(down); });
    expect(down.defaultPrevented).toBe(true);
    await act(async () => chip.focus());
    await act(async () => chip.click());
    expect(field.value).toBe("");
    await press("Save");
    expect(last().onlyIf).toEqual([expect.objectContaining({ values: ["x", "Invoice 7"] })]);
  });

  it("adds no start or time that would make more conditions than it can have", async () => {
    await show({ routine: mailRoutine({ starts: [{ kind: "app", id: "m", app: "postbox", connection: "post:mine", start: "mail-arrived" }, { kind: "app", id: "r", app: "codehost", connection: "code:team", start: "request-closed", settings: { project: "web" } }],
      onlyIf: Array.from({ length: 6 }, (_, at) => ({ field: "subject", kind: "text", compare: "is-not", values: [`v${at}`] })) }) });
    await open("When");
    expect(button("Add a time")!.disabled).toBe(true);
    expect(button("Start from an app")!.disabled).toBe(true);
    expect(host.textContent).toContain("a routine has at most 10. Remove some conditions first.");
  });

  it("can add a condition for its second start while the first cannot be reached", async () => {
    offers = [mails];
    await show({ routine: mailRoutine({ starts: [{ kind: "app", id: "r", app: "codehost", connection: "code:team", start: "request-closed" }, { kind: "app", id: "m", app: "postbox", connection: "post:mine", start: "mail-arrived" }] }) });
    await open("Only if");
    await press("Add a condition");
    await pick("How", "is-not-empty");
    await press("Save");
    expect(last().onlyIf).toEqual([{ field: "subject", kind: "text", compare: "is-not-empty", start: "m" }]);
  });

  it("shows the list of a setting as it is after taking a newer version", async () => {
    offers = [{ ...mails, settings: [{ key: "folders", words: "Folders", kind: "words", required: false }] }];
    const of = (folders: string[], extra: object = {}) => mailRoutine({ starts: [{ kind: "app", id: "m", app: "postbox", connection: "post:mine", start: "mail-arrived", settings: { folders } }], ...extra });
    await show({ routine: of(["a"]) });
    await open("When");
    await type('input[aria-label="Folders"]', "a, mine, ");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Folders"]')!.value).toBe("a, mine, ");
    await show({ routine: of(["a"]) }, { routines: [of(["b"], { updatedAt: 2 })] });
    await press("Take the new version");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Folders"]')!.value).toBe("b");
  });

  it("keeps a time that was picked in the calendar", async () => {
    await show({ at: Date.UTC(2027, 0, 5, 8) });
    await open("When");
    await press("Start from an app");
    expect(host.querySelector('select[aria-label="Repeat"]')).not.toBeNull();
  });

  it("says that files do not go along, and can be turned on when its one time has passed", async () => {
    await show({ routine: mailRoutine({ enabled: false, schedule: { type: "once", at: Date.now() - 60_000 }, attachments: [{ id: "a", kind: "file", name: "a.txt", path: "/tmp/a.txt", size: 1 }] }) });
    await open("When");
    expect(host.textContent).toContain("are left out when you save");
    await press("Turn on");
    expect(last()).toMatchObject({ enabled: true, attachments: [] });
  });

  it("puts names of fields where the person is typing, one after another", async () => {
    await show({ routine: mailRoutine({ prompt: "Read and answer" }) });
    await open("Do");
    const area = host.querySelector<HTMLTextAreaElement>(text)!;
    await act(async () => area.setSelectionRange(4, 4));
    await press("Subject");
    await press("From");
    expect(area.value).toBe("Read {subject} {from} and answer");
  });

  it("says that the limits are not counted when they would matter", async () => {
    await show({ routine: mailRoutine({ perHour: 1 }) });
    await settle();
    expect(lately().textContent).toContain("At most 1 start it in an hour, and 50 in a day.");
  });
});

describe("something Hattera gets from an app", () => {
  const files: OfferedRead = { app: "codehost", appName: "Code Host", connection: "code:team", read: "files", words: "the changed files", items: "files",
    settings: [{ key: "project", words: "Project", kind: "text", required: true }, { key: "request", words: "Request", kind: "number", required: true }] };
  const today: OfferedRead = { app: "calendar", appName: "Calendar", connection: "cal:mine", read: "today", words: "the meetings of today", items: "meetings", settings: [] };
  const opened: OfferedStart = { app: "codehost", appName: "Code Host", connection: "code:team", start: "opened", words: "a request is opened", looks: true, settings: [],
    fields: [{ key: "number", words: "Number", kind: "number", identifier: true }, { key: "title", words: "Title", kind: "text" }] };
  const pick = (label: string, value: string) => type(`select[aria-label="${label}"]`, value);
  const last = () => sent.at(-1)!.body;

  it("is not spoken of while nothing can be read", async () => {
    await show({ routine });
    await open("Do");
    expect(host.textContent).not.toMatch(/also get/i);
    await type(name, "Other");
    await press("Save");
    expect(last()).not.toHaveProperty("reads");
  });

  it("goes with a routine that has only its time, and says what does not go along", async () => {
    gets = [files, today];
    await show({ routine: { ...routine, continuity: true } as Routine });
    await open("Do");
    await press("Also get something from an app");
    await press("Save");
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Choose what to get.");
    await pick("Also get", JSON.stringify(["cal:mine", "today"]));
    expect(host.textContent).toContain("are left out when you save");
    expect(host.textContent).toContain("Anyone may have written what comes from an app.");
    await press("Save");
    expect(last()).toMatchObject({ reads: [{ app: "calendar", connection: "cal:mine", read: "today" }], continuity: false });
    expect(last()).not.toHaveProperty("starts");
  });

  it("takes from what happened only what names one thing, and asks for the rest", async () => {
    gets = [files];
    offers = [opened];
    await show({ routine: { ...routine, enabled: false, schedule: undefined, starts: [{ kind: "app", id: "r", app: "codehost", connection: "code:team", start: "opened" }] } as unknown as Routine });
    await open("Do");
    await press("Also get something from an app");
    await pick("Also get", JSON.stringify(["code:team", "files"]));
    const from = host.querySelector<HTMLSelectElement>('select[aria-label="Request, from"]')!;
    expect([...from.options].map(({ textContent }) => textContent)).toEqual(["What I fill in here", "Number"]);
    // Anyone can write a title, so it is not among them, not even for a text.
    expect([...host.querySelector<HTMLSelectElement>('select[aria-label="Project, from"]')!.options].map(({ textContent }) => textContent)).toEqual(["What I fill in here", "Number"]);
    await pick("Request, from", "number");
    await press("Save and turn on");
    expect(host.querySelector('[role="alert"]')!.textContent).toBe('Fill in "Project".');
    await type('input[aria-label="Project"]', "web");
    await press("Save and turn on");
    expect(last()).toMatchObject({ enabled: true, reads: [{ app: "codehost", connection: "code:team", read: "files", args: { project: { value: "web" }, request: { field: "number" } } }] });
  });

  it("keeps and shows one that cannot be read now, and can take it out", async () => {
    const reads = [{ app: "calendar", connection: "cal:old", read: "today" }];
    await show({ routine: { ...routine, reads } as unknown as Routine });
    expect(line("Do").textContent).toContain("Also gets calendar: today");
    await type(name, "Other");
    await press("Save");
    expect(last()).toMatchObject({ reads });
    await open("Do");
    await press("Do not get this");
    await press("Save");
    expect(last()).toMatchObject({ reads: null });
  });
});
