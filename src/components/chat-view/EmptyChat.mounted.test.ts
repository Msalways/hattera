// @vitest-environment happy-dom
// M12: a new chat opens on its empty state, with a few things to ask, not on
// a greeting the bot never said. A suggestion goes into the message box to
// edit or send; it is never sent by itself.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotEditorStore, initialState, type Bot, type useStore } from "@/state/store";
import { emptyChatSuggestions } from "@/lib/empty-chat";
import { setLocale } from "@/lib/i18n";

const drafts = vi.hoisted(() => ({ append: vi.fn() }));
vi.mock("@/lib/drafts", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/drafts")>(), appendComposerDraft: drafts.append }));
vi.mock("../Avatar", () => ({ BotAvatar: () => null }));
const { EmptyChat } = await import("./TranscriptRows");

const pepper = { id: "pepper", threadId: "t1", name: "Pepper", title: "", description: "", messages: [], modelSelection: { instanceId: "claude", model: "m" } } as unknown as Bot;
let root: Root;
let host: HTMLDivElement;

function mount(bot: Bot, agentsMcp: boolean) {
  const instances = [{ instanceId: "claude", capabilities: { agentsMcp } }];
  const value = { state: { ...initialState, instances }, dispatch: vi.fn() } as unknown as ReturnType<typeof useStore>;
  act(() => root.render(createElement(BotEditorStore, { value, children: createElement(EmptyChat, { bot }) })));
}
const chips = () => Array.from(host.querySelectorAll("[data-empty-suggestions] button")).map((b) => b.textContent);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  drafts.append.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("the empty chat", () => {
  it("offers three things to ask, /setup where the bot's engine can run it", () => {
    mount(pepper, true);
    expect(chips()).toEqual(["What can you help me with?", "Set yourself up for a job I describe", "Help me plan my week"]);
    mount(pepper, false);
    expect(chips()).toEqual(["What can you help me with?", "Help me plan my week", "Explain something to me step by step"]);
  });

  it("asks from the bot's role when it has one", () => {
    expect(emptyChatSuggestions({ title: " Researcher " }, { setup: false })[0]).toEqual({ label: "How can you help me as Researcher?", text: "How can you help me as Researcher?" });
  });

  it("puts a suggestion in this chat's message box, never sends it", () => {
    mount(pepper, true);
    const setup = Array.from(host.querySelectorAll<HTMLButtonElement>("[data-empty-suggestions] button")).find((b) => b.textContent?.startsWith("Set yourself up"))!;
    act(() => setup.click());
    expect(drafts.append).toHaveBeenCalledWith("bot:pepper:t1", "/setup ");
  });
});
