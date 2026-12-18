// @vitest-environment happy-dom
// UI-53, the first message: the first bot's empty chat greets the person by
// the bot's name and offers two "Try this" tasks. A task only fills the
// message box; it never sends. Once a first message exists, the hint is
// saved and empty chats go back to their usual suggestions (M12).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { EMPTY_ONBOARDING, WELCOME_VERSION } from "@/lib/onboarding";
import type { Bot } from "@/state/store";

const mocks = vi.hoisted(() => ({ append: vi.fn(), request: vi.fn(), dispatch: vi.fn(), changes: null as null | { tracked: boolean } }));
vi.mock("@/lib/drafts", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/drafts")>(), appendComposerDraft: mocks.append }));
vi.mock("@/lib/api", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/api")>(), request: mocks.request }));
vi.mock("@/state/changes", () => ({
  useThreadChanges: () => ({ state: mocks.changes ? { status: "ready", changes: mocks.changes } : { status: "loading" }, reload: () => {} }),
}));
vi.mock("../Avatar", () => ({ BotAvatar: () => null }));
const { BotEditorStore, initialState } = await import("@/state/store");
const { EmptyChat } = await import("./TranscriptRows");
const { useFirstTasksDone } = await import("./FirstTasks");
const { configRoutes } = await import("../../../shared/api/config");

const pepper = { id: "pepper", threadId: "t1", name: "Pepper", title: "", description: "", messages: [], modelSelection: { instanceId: "p1", model: "m" } } as unknown as Bot;
const juniper = { ...pepper, id: "juniper", name: "Juniper", threadId: "t2" } as unknown as Bot;
const finished = { ...EMPTY_ONBOARDING, completedAt: "2026-12-17T00:00:00.000Z", version: WELCOME_VERSION, outcome: "finished" as const };

let root: Root;
let host: HTMLDivElement;
function mount(view: ReturnType<typeof createElement>, onboarding: typeof finished | typeof EMPTY_ONBOARDING = finished) {
  const state = { ...initialState, bots: [pepper, juniper], config: { onboarding } };
  act(() => root.render(createElement(BotEditorStore, { value: { state, dispatch: mocks.dispatch } as never, children: view })));
}
const cards = () => Array.from(host.querySelectorAll<HTMLButtonElement>("[data-first-tasks] button"));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  setLocale("en");
  mocks.append.mockReset();
  mocks.request.mockReset();
  mocks.request.mockResolvedValue({ onboarding: finished });
  mocks.dispatch.mockReset();
  mocks.changes = null;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("the first message", () => {
  it("greets by the bot's name and offers two Personal tasks", () => {
    mount(createElement(EmptyChat, { bot: pepper }));
    expect(host.textContent).toContain("Hi, I'm Pepper. I can work with files on this computer, the web and your apps. Pick a first task below, or tell me what you need.");
    expect(cards().map((card) => card.textContent)).toEqual([
      "Try thisTidy my Downloads folderPepper looks, then asks before it moves anything.",
      "Try thisA morning brief, every weekdayPepper sets up a routine; you pick the topic.",
    ]);
  });

  it("offers the Code pair in a chat that works in a project folder", () => {
    mocks.changes = { tracked: true };
    mount(createElement(EmptyChat, { bot: pepper }));
    expect(cards().map((card) => card.querySelector("span:nth-child(2)")?.textContent)).toEqual(["Explain this project", "Find one failing test and fix it"]);
  });

  it("fills the message box and never sends", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    mount(createElement(EmptyChat, { bot: pepper }));
    for (const card of cards()) act(() => card.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
    expect(mocks.append.mock.calls.map(([draftId]) => draftId)).toEqual(["bot:pepper:t1", "bot:pepper:t1"]);
    expect(mocks.append.mock.calls[0]![1]).toContain("Tidy my Downloads folder");
    expect(mocks.append.mock.calls[1]![1]).toContain("morning brief every weekday");
    // nothing went to the server and no message was added
    expect(mocks.request).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it("is only the first bot's, and never before onboarding has ended", () => {
    mount(createElement(EmptyChat, { bot: juniper }));
    expect(host.querySelector("[data-first-tasks]")).toBeNull();
    expect(host.querySelector("[data-empty-suggestions]")).not.toBeNull();
    mount(createElement(EmptyChat, { bot: pepper }), EMPTY_ONBOARDING);
    expect(host.querySelector("[data-first-tasks]")).toBeNull();
  });

  it("goes back to the usual suggestions once the first message is saved as seen", () => {
    mount(createElement(EmptyChat, { bot: pepper }), { ...finished, hintsSeen: ["first.tasks"] });
    expect(host.querySelector("[data-first-tasks]")).toBeNull();
    expect(host.querySelector("[data-empty-suggestions]")).not.toBeNull();
  });

  it("saves the hint once the first bot's chat has a message", async () => {
    function Probe({ hasMessages }: { hasMessages: boolean }) {
      useFirstTasksDone(pepper, hasMessages);
      return null;
    }
    mount(createElement(Probe, { hasMessages: false }));
    expect(mocks.request).not.toHaveBeenCalled();
    mount(createElement(Probe, { hasMessages: true }));
    await act(async () => { await Promise.resolve(); });
    expect(mocks.request).toHaveBeenCalledWith(configRoutes.put, { body: { onboarding: { hintsSeen: ["first.tasks"] } } });
    expect(mocks.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: { onboarding: finished } });
  });
});
