// @vitest-environment happy-dom
// C8: a bot's row says "Draft:" before its preview while unsent words or
// files wait in its open thread, and not while that chat is on screen (its
// message box shows them). The mark follows the draft as it fills and empties.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { initialState, type Bot } from "@/state/store";
import { hasDraft, setDraft, setDraftAttachments } from "@/lib/drafts";

vi.mock("../DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({}) }));

const { BotListItem, botRowProps } = await import("../Sidebar");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot = { avatarUrl: null, createdAt: 0, id: "atlas", threadId: "t-atlas", name: "Atlas", title: "", description: "",
  notifications: true, color: "green", unread: false, modelSelection: { instanceId: "claude", model: "m" },
  messages: [{ id: "m1", role: "bot", kind: "text", text: "All done.", at: 1 }] } as unknown as Bot;
const ID = "bot:atlas:t-atlas";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  setDraft(localStorage, ID, "");
  setDraftAttachments(localStorage, ID, []);
  host.remove();
});
const render = (selected: boolean) => act(async () => root.render(createElement(BotListItem,
  { ...botRowProps({ ...initialState, selectedId: selected ? "atlas" : "" }, vi.fn(), bot, { density: "comfortable", quiet: false, query: "", onMenu: vi.fn() }) })));
const mark = () => host.querySelector("[data-sidebar-draft]")?.textContent ?? null;

describe("the Draft mark", () => {
  it("shows while words wait, and leaves when they are sent or cleared", async () => {
    await render(false);
    expect(mark()).toBeNull();
    await act(async () => setDraft(localStorage, ID, "half a thought"));
    expect(mark()).toBe("Draft: ");
    // the unsent words stand in for the last reply
    expect(host.querySelector("[data-sidebar-draft]")!.parentElement!.textContent).toBe("Draft: half a thought");
    await act(async () => setDraft(localStorage, ID, "   "));
    expect(mark()).toBeNull();
  });

  it("counts a waiting file, and hides on the open chat", async () => {
    setDraftAttachments(localStorage, ID, [{ kind: "file", name: "notes.txt", path: "/tmp/notes.txt", size: 3 } as never]);
    expect(hasDraft(localStorage, ID)).toBe(true);
    await render(false);
    expect(mark()).toBe("Draft: ");
    // only a file waits: the last reply stays the preview
    expect(host.querySelector("[data-sidebar-draft]")!.parentElement!.textContent).toBe("Draft: All done.");
    await render(true);
    expect(mark()).toBeNull();
  });
});
