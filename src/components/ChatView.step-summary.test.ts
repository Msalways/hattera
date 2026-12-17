// @vitest-environment happy-dom
import { createElement, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";
import type { ApprovalModeSelector } from "./ApprovalModeSelector";
import type { ModelPicker } from "./ModelPicker";
import * as stubbedStore from "@/state/store";

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
  showToolCalls: false,
}));
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, config: fixture.showToolCalls ? { features: { showToolCalls: true } } : null,
      instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available", authenticated: true }, models: { default: "thread-model", options: [] } } satisfies InstanceInfo] },
    dispatch: fixture.dispatch,
  }) };
});
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false, reasonCode: "x", message: "" } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/thread-preferences", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/thread-preferences")>(),
  useShowThreads: () => true,
}));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => true, setAdvancedMode: vi.fn() }));
vi.mock("./SidebarPopoverMenu", async (importOriginal) => ({
  ...await importOriginal<typeof import("./SidebarPopoverMenu")>(),
  SidebarPopoverMenu: (props: { renderTrigger: (state: { open: boolean }) => unknown }) => props.renderTrigger({ open: false }),
}));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => null }));
vi.mock("./CitationUI", async (importOriginal) => ({
  ...await importOriginal<typeof import("./CitationUI")>(),
  CitationSelectionToolbar: () => createElement("span"),
}));
vi.mock("./ModelPicker", () => ({ ModelPicker: (_props: ComponentProps<typeof ModelPicker>) => createElement("span") }));
vi.mock("./ApprovalModeSelector", () => ({ ApprovalModeSelector: (_props: ComponentProps<typeof ApprovalModeSelector>) => createElement("span") }));


const { ChatView } = await import("./ChatView");

const bot: Bot = { avatarUrl: null, createdAt: 0,
  id: "bot", threadId: "selected", name: "Pepper", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "test", model: "profile-default" },
  tasks: [{ threadId: "selected", title: "Selected", createdAt: 1, busy: false, activity: "idle",
    modelSelection: { instanceId: "test", model: "thread-model" }, approvalMode: "ask" }],
};
const ask = { id: "ask", role: "user" as const, kind: "text" as const, at: 1, text: "Fix the parser" };
const step = (id: string, name: string, ok: boolean | undefined, input: object) =>
  ({ id, role: "bot" as const, kind: "activity" as const, at: 2, turnId: "t1", tool: { name, ok, input: JSON.stringify(input) } });
const messages = [
  ask,
  step("read", "Read", true, { file_path: "src/parser.ts" }),
  { id: "note", role: "bot" as const, kind: "text" as const, at: 2, turnId: "t1", text: "Looking at the tests next." },
  step("bash", "Bash", true, { command: "pnpm test" }),
  step("grep", "Grep", false, { pattern: "parseLegacy" }),
  { id: "answer", role: "bot" as const, kind: "text" as const, at: 3, turnId: "t1", turnTerminal: true, text: "Fixed it." },
];

let host: HTMLDivElement;
let root: Root;
const render = (shown: Bot) => flushSync(() => root.render(createElement(ChatView, { bot: shown })));
const summary = () => [...host.querySelectorAll("[data-turn-tools] button")][0] as HTMLButtonElement | undefined;

beforeEach(() => {
  fixture.dispatch.mockClear();
  fixture.showToolCalls = false;
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } })));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("tool steps in the quiet transcript (the default)", () => {
  it("shows one step line per turn that names the failures, with the failed step always drawn", () => {
    render({ ...bot, messages });
    expect(summary()?.textContent).toBe("3 steps, 1 failed");
    expect(summary()?.getAttribute("aria-expanded")).toBe("false");
    expect(host.textContent).toContain("parseLegacy");
    expect(host.textContent).not.toContain("src/parser.ts");
    expect(host.textContent).not.toContain("pnpm test");
    // the progress narration folds with the steps; the answer stays
    expect(host.textContent).not.toContain("Looking at the tests next.");
    expect(host.textContent).toContain("Fixed it.");
    // no second "Worked" disclosure over the same turn
    expect(host.textContent).not.toMatch(/Worked/);
  });

  it("opens to every step and the narration in stream order, and folds again", () => {
    render({ ...bot, messages });
    flushSync(() => summary()!.click());
    expect(summary()?.getAttribute("aria-expanded")).toBe("true");
    const text = host.textContent ?? "";
    expect(text).toContain("src/parser.ts");
    expect(text.indexOf("src/parser.ts")).toBeLessThan(text.indexOf("Looking at the tests next."));
    expect(text.indexOf("Looking at the tests next.")).toBeLessThan(text.indexOf("pnpm test"));
    flushSync(() => summary()!.click());
    expect(host.textContent).not.toContain("pnpm test");
  });

  it("keeps an unfinished step in sight", () => {
    render({ ...bot, messages: [ask, step("read", "Read", true, { file_path: "src/a.ts" }), step("run", "Bash", undefined, { command: "pnpm build" })] });
    expect(summary()?.textContent).toBe("2 steps");
    expect(host.textContent).toContain("pnpm build");
    expect(host.textContent).not.toContain("src/a.ts");
  });

  it("with every step on, the header counts tools and nothing folds", () => {
    fixture.showToolCalls = true;
    render({ ...bot, messages });
    expect(summary()?.textContent).toBe("3 tools");
    expect(summary()?.hasAttribute("aria-expanded")).toBe(false);
    expect(host.textContent).toContain("src/parser.ts");
    expect(host.textContent).toContain("Looking at the tests next.");
  });
});

describe("the engine's task list (K1)", () => {
  const todo = (id: string, statuses: string[]) => ({ ...step(id, "TodoWrite", true, { todos: statuses.map((status, index) => ({ content: `Task ${index + 1}`, status, activeForm: "x" })) }) });
  it("draws the request's newest list as a checklist that is not counted or folded as a step", () => {
    render({ ...bot, messages: [ask, todo("p1", ["in_progress", "pending"]), step("read", "Read", true, { file_path: "a.ts" }), todo("p2", ["completed", "in_progress"])] });
    const plans = host.querySelectorAll("[data-task-plan]");
    expect(plans.length).toBe(1);
    expect([...plans[0]!.querySelectorAll("li")].map((li) => li.getAttribute("data-status"))).toEqual(["completed", "in_progress"]);
    expect(plans[0]!.textContent).toContain("1 of 2 done");
    expect(summary()?.textContent).toBe("1 step");
  });
});

describe("Changes in this turn (UI-15)", () => {
  it("draws the turn's summary once, after its last row, folded or open", async () => {
    const { ThreadChangesContext } = await import("@/state/changes");
    const changes = {
      reload: () => {},
      state: { status: "ready" as const, changes: { tracked: true, folder: "/p", turns: [{ turnId: "t1", at: 3, undone: [], files: [{ path: "src/parser.ts", status: "changed" as const, added: 4, removed: 2, binary: false, undoable: true }] }] } },
    };
    const draw = () => flushSync(() => root.render(createElement(ThreadChangesContext.Provider, { value: changes }, createElement(ChatView, { bot: { ...bot, messages } }))));
    draw();
    const rows = () => [...host.querySelectorAll("[data-mid], [data-turn-changes]")].map((node) => node.getAttribute("data-mid") ?? `changes:${node.getAttribute("data-turn-changes")}`);
    expect(rows().filter((row) => row.startsWith("changes:"))).toEqual(["changes:t1"]);
    expect(rows().at(-1)).toBe("changes:t1");
    expect(rows().indexOf("answer")).toBeLessThan(rows().indexOf("changes:t1"));
    expect(host.querySelector("[data-turn-changes]")!.textContent).toContain("+4 -2");
    flushSync(() => summary()!.click());
    draw();
    expect(rows().filter((row) => row.startsWith("changes:"))).toEqual(["changes:t1"]);
    expect(rows().at(-1)).toBe("changes:t1");
  });
});
