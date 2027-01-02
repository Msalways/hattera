// @vitest-environment happy-dom
// The screens of "bring your setup" on the real steps behind them: a made-up
// person with four agent tools, the real route table, a stand-in model.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { AnyRoute } from "../../../shared/api/contract";
import type { RewriteModel } from "../../../shared/bring-setup";

type Call = (path: string, body?: unknown) => Promise<{ status: number; body: { error?: string } }>;
/** What this test uses of the server's own test helper. Loaded at run time:
 * the server's code is checked with the server's types, not the browser's. */
interface SetupPerson {
  startSetup(more?: { ask?: () => Promise<string>; models?: () => Promise<RewriteModel[]> }): Promise<{ home: string; call: Call; about(): string }>;
  closeSetupServers(): Promise<void>;
  treeOf(dir: string): string[];
}
const { closeSetupServers, startSetup, treeOf } = await vi.importActual<SetupPerson>("../../../server/testing/setup-person.ts");

const wire = vi.hoisted(() => ({ call: null as unknown as Call }));
vi.mock("@/lib/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api")>(),
  request: async (route: AnyRoute, args: { params?: Record<string, string>; body?: unknown } = {}) => {
    const path = route.path.replace("/api/bring-setup", "").replace(/:(\w+)/g, (_match, name: string) => args.params![name]!);
    const made = await wire.call(path, route.method === "GET" ? undefined : args.body ?? {});
    if (made.status >= 400) throw new Error(made.body.error);
    return route.response.parse(made.body);
  },
}));
const { BringSetup, BringSetupFirst, useSetupToBring } = await import("./BringSetup");

let root: Root;
let host: HTMLDivElement;
const buttons = (text: string, within: ParentNode = host) => Array.from(within.querySelectorAll("button")).filter((one) => one.textContent === text);
const press = async (text: string, within: ParentNode = host) => {
  const [button] = buttons(text, within);
  if (!button) throw new Error(`no button "${text}" in: ${host.textContent}`);
  expect(button.disabled, text).toBe(false);
  await act(async () => { button.click(); });
};
const tick = async (text: string) => {
  const row = Array.from(host.querySelectorAll("label")).find((one) => one.textContent!.includes(text) && !one.querySelector("label"));
  if (!row) throw new Error(`nothing to tick for "${text}"`);
  await act(async () => { row.querySelector<HTMLInputElement>("input")!.click(); });
};
const pick = (index: number, value: string) => act(async () => {
  const select = host.querySelectorAll("select")[index]!;
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
});
const until = async (what: () => boolean) => {
  for (let round = 0; round < 300 && !what(); round += 1) await act(async () => { await new Promise((done) => setTimeout(done, 15)); });
  if (!what()) throw new Error(`waited in vain; shown: ${host.textContent}`);
};
const shows = (text: string) => until(() => host.textContent!.includes(text));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); await closeSetupServers(); });

describe("bring your setup, in Settings", () => {
  it("shows what was found, keeps what is ticked, says it clearer, and takes it out", async () => {
    const person = await startSetup();
    wire.call = person.call;
    const before = treeOf(person.home);
    await act(async () => root.render(createElement(BringSetup)));
    await until(() => !buttons("Look for my setup")[0]!.disabled);
    await press("Look for my setup");
    await shows("Claude Code");
    for (const tool of ["Codex", "Gemini"]) expect(host.textContent).toContain(tool);

    // A folder is read only once it is ticked.
    expect(host.textContent).not.toContain("only in shop");
    // What was unticked before that stays so.
    await tick("Be kind.");
    await tick("Shop");
    await press("Look in these folders");
    await shows("only in shop");
    expect(host.textContent).toContain("already in the list");

    // Two rules that do not go together are decided first.
    expect(host.textContent).toContain("Answer the open questions first.");
    expect(buttons("Bring in 9")[0]!.disabled).toBe(true);
    await press("Keep the first");
    await press("Bring in 8");
    await shows("Kept. Rules: 5, skills: 2, notes: 1.");
    expect(person.about()).toContain("- Write dates as 3 May 2027.");
    expect(person.about()).not.toMatch(/4 May|Be kind/);

    // Said clearer: the cost first, then old and new, and only what is ticked.
    await until(() => host.querySelectorAll("select").length === 2);
    expect(buttons("Start")[0]!.disabled).toBe(true);
    await pick(0, "one\nm");
    expect(host.querySelector("[data-rewrite-cost]")!.textContent).toMatch(/Takes \d+ to \d+ calls.*It uses your One plan\.Your rules are sent to One\./);
    await tick("Also the lines");
    await press("Start");
    await until(() => buttons("Use 2").length === 1);
    expect(host.textContent).toContain("ALWAYS!!! use metric UNITS");
    expect(host.textContent).toContain("Left in your words, because the new ones were not surely the same: 1.");
    expect(person.about()).toContain("ALWAYS!!!");
    await tick("Reports: use this on Fridays.");
    await press("Use 1");
    await shows("Changed from your words (1)");
    expect(person.about()).toContain("- Always use metric units.");

    await press("Put my words back");
    await until(() => !host.textContent!.includes("Changed from your words"));
    expect(person.about()).toContain("ALWAYS!!! use metric UNITS");

    // Taken out again, after one more question.
    await press("Take it out");
    await press("Yes, take it out");
    await shows("Taken out again: 8.");
    expect(person.about()).toBe("I live in Utrecht.");
    expect(treeOf(person.home)).toEqual(before);
  });

  it("shows what was left out before, not ticked", async () => {
    const person = await startSetup();
    wire.call = person.call;
    await act(async () => root.render(createElement(BringSetup)));
    await until(() => !buttons("Look for my setup")[0]!.disabled);
    await press("Look for my setup");
    await shows("Be kind.");
    await tick("Be kind.");
    await press("Keep the first");
    await press("Bring in 7");
    await until(() => buttons("Look for my setup").length === 1);
    await press("Look for my setup");
    await shows("Be kind.");
    expect(host.textContent).toContain("0 of 2");
    expect(buttons("Bring in 0")[0]!.disabled).toBe(true);
  });

  it("counts the price of both models", async () => {
    const model = (instanceId: string, paid: RewriteModel["paid"], price: RewriteModel["price"]) => ({ instanceId, engine: instanceId, model: "m", label: "", paid, price });
    const person = await startSetup({ models: async () => [model("cheap", "use", { input: 0, output: 0 }), model("dear", "use", { input: 1_000, output: 1_000 }), model("plan", "plan", null), model("unsaid", "unknown", null)] });
    wire.call = person.call;
    await act(async () => root.render(createElement(BringSetup)));
    await until(() => !buttons("Look for my setup")[0]!.disabled);
    await press("Look for my setup");
    await shows("Be kind.");
    await press("Keep both");
    await press("Bring in 9");
    await until(() => host.querySelectorAll("select").length === 2);
    const cost = async (write: string, check: string) => { await pick(0, `${write}\nm`); await pick(1, `${check}\nm`); return host.querySelector("[data-rewrite-cost]")!.textContent!; };
    expect(await cost("cheap", "dear")).toMatch(/Costs about \$0\.00 to \$[1-9]/);
    expect(await cost("dear", "plan")).toMatch(/It uses your plan plan\.Costs about \$0\.00 to \$[1-9].*sent to dear and to plan\./);
    expect(await cost("cheap", "unsaid")).toContain("Hattera does not know what this model costs.");
  });

  it("says so when a rewrite fails or a step is refused", async () => {
    const person = await startSetup({ ask: async () => { throw new Error("the spending limit is reached"); } });
    wire.call = person.call;
    await act(async () => root.render(createElement(BringSetup)));
    await until(() => !buttons("Look for my setup")[0]!.disabled);
    await press("Look for my setup");
    await shows("Be kind.");
    await press("Keep both");
    await press("Bring in 9");
    await until(() => host.querySelectorAll("select").length === 2);
    await pick(0, "one\nm");
    await press("Start");
    await shows("It did not work: the spending limit is reached");
    wire.call = async () => ({ status: 409, body: { error: "A bot is working." } });
    await press("Take it out");
    await press("Yes, take it out");
    await shows("A bot is working.");
  });
});

describe("bring your setup, in the welcome", () => {
  const Welcome = ({ onDone }: { onDone: (kept: boolean) => void }) => {
    const found = useSetupToBring(true);
    return found ? createElement(BringSetupFirst, { found, onDone }) : null;
  };

  it("offers it once, and goes on after it is kept", async () => {
    const person = await startSetup();
    wire.call = person.call;
    const onDone = vi.fn<(kept: boolean) => void>();
    await act(async () => root.render(createElement(Welcome, { onDone })));
    await shows("Found in");
    await press("Keep the second");
    await press("Bring in 8");
    await shows("A model can also say your rules clearer");
    await press("Say it clearer");
    await until(() => host.querySelectorAll("select").length === 2);
    await press("Continue");
    expect(onDone).toHaveBeenCalledWith(true);

    // Brought in once: the welcome does not offer it again.
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(createElement(Welcome, { onDone })));
    await act(async () => { await new Promise((done) => setTimeout(done, 200)); });
    expect(host.textContent).toBe("");
  });
});
