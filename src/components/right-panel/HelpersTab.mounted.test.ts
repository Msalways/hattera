// @vitest-environment happy-dom
// The Helpers tab in a real React tree: boards as the server lists them, step
// by step, a row's details on a click, Stop while one works, and a new read
// when a frame says the board changed. Only fetch is substituted.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HelperBoard, HelperTask } from "../../../shared/helpers";
import { helpersKey } from "@/state/helpers";
import { createServerCache, ServerCacheContext, type ServerCache } from "@/state/server-cache";
import { BotEditorStore, initialState, type AppState, type Bot, type useStore } from "@/state/store";
import { HelpersTab, stepsOf } from "./HelpersTab";

let root: Root, host: HTMLDivElement, cache: ServerCache, boards: HelperBoard[], stops: number;
const bot = { id: "pepper", threadId: "t1", name: "Pepper", messages: [], modelSelection: { instanceId: "x", model: "m" } } as unknown as Bot;
const task = (name: string, more: Partial<HelperTask> = {}): HelperTask => ({ name, question: `What about ${name}?`, after: [], level: "easy", state: "done", looked: [], answer: `All about ${name}`, ...more });
const board = (id: string, tasks: HelperTask[]): HelperBoard => ({ id, botId: "pepper", threadId: "t1", createdAt: Date.now(), updatedAt: Date.now(), tasks });
const settle = async () => { await act(async () => { await new Promise((done) => setTimeout(done, 20)); }); };
const row = (name: string) => host.querySelector<HTMLElement>(`[data-helper-task="${name}"]`)!;
const click = (element: Element) => act(() => (element as HTMLButtonElement).click());

async function mount(config: object | null = { features: { routingSpine: true } }) {
  const value = { state: { ...initialState, config: config as AppState["config"] }, dispatch: vi.fn() } as unknown as ReturnType<typeof useStore>;
  act(() => root.render(createElement(ServerCacheContext.Provider, { value: cache }, createElement(BotEditorStore, { value, children: createElement(HelpersTab, { bot }) }))));
  await settle();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stops = 0;
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/api/threads/t1/helpers") return new Response(JSON.stringify({ boards }));
    if (url === "/api/threads/t1/helpers/stop") { stops++; return new Response(JSON.stringify({ stopped: 1 })); }
    return new Response("{}", { status: 404 });
  });
  cache = createServerCache();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("Helpers tab", () => {
  it("says what helpers are for when there are none", async () => {
    boards = [];
    await mount();
    expect(host.textContent).toContain("No helpers in this chat yet");
    expect(host.textContent).toContain("When Pepper has a lot to look through");
  });

  it("shows a board step by step, and a row's whole story on a click", async () => {
    boards = [board("b1", [
      task("sum", { after: ["prices"], state: "waiting", answer: undefined }),
      task("prices", { looked: ["read a.ts"], missing: "the old ones", tokens: { input: 1200, output: 40 }, costUsd: 0.02, startedAt: 1_000, endedAt: 13_000 }),
    ])];
    await mount();
    expect([...host.querySelectorAll("[data-helper-step]")].map((step) => step.querySelector("[data-helper-task]")!.getAttribute("data-helper-task"))).toEqual(["prices", "sum"]);
    expect(row("sum").textContent).toContain("Waits for prices");
    expect(row("prices").textContent).toContain("All about prices");
    await click(row("prices").querySelector("button")!);
    for (const part of ["What about prices?", "read a.ts", "the old ones", "1.2k tokens", "$0.02", "12 sec"]) expect(row("prices").textContent).toContain(part);
  });

  it("offers Stop only while one works, and reads again when the board changes", async () => {
    boards = [board("b1", [task("a", { state: "working", answer: undefined, looked: ["listed src"] })])];
    await mount();
    expect(row("a").textContent).toContain("listed src");
    await click(host.querySelector("[data-helpers-stop]")!);
    await settle();
    expect(stops).toBe(1);
    boards = [board("b1", [task("a", { state: "stopped", answer: undefined, problem: "stopped by the person" })])];
    act(() => cache.invalidate((key) => key === helpersKey("t1")));
    await settle();
    expect(row("a").getAttribute("data-helper-state")).toBe("stopped");
    expect(host.querySelector("[data-helpers-stop]")).toBeNull();
  });

  it("keeps older boards closed and marks an answer that was left behind", async () => {
    boards = [board("b2", [task("new", { outdated: true })]), board("b1", [task("old")])];
    await mount();
    expect(row("new").textContent).toContain("Built on an older answer");
    expect(row("old")).toBeNull();
    await click(host.querySelector('[data-helper-board="b1"] button')!);
    expect(row("old")).not.toBeNull();
  });

  it("puts a task after the last one it builds on", () => {
    const names = (tasks: HelperTask[]) => stepsOf(tasks).map((step) => step.map(({ name }) => name));
    expect(names([task("c", { after: ["a", "b"] }), task("b", { after: ["a"] }), task("a"), task("d")])).toEqual([["a", "d"], ["b"], ["c"]]);
  });
});
