// @vitest-environment happy-dom
// UI-42: the file open in the Changes tab goes with the next message as a
// reference (dataContext { file }), never pasted into the words. Only while
// the Changes tab is the one showing, and only to the bot of that chat.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot } from "@/state/store";
import * as stubbedStore from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), app: {} as Partial<AppState> }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, bots: [bot], instances: [{
      instanceId: "fake", driverKind: "claude", displayName: "Fake",
      capabilities: { agentsMcp: true },
    }], ...fixture.app },
    dispatch: fixture.dispatch,
  }) };
});
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => false }));
vi.mock("./CallView", () => ({ CallButton: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));

import { Composer } from "./Composer";

const bot: Bot = { avatarUrl: null, createdAt: 0,
  id: "pepper", threadId: "t1", name: "Pepper", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "fake", model: "fake" },
};
const draftId = `bot:${bot.id}:${bot.threadId}`;
const codeView = { botId: "pepper", threadId: "t1", file: { path: "src/total.ts", line: 14 } };

describe("the open Changes file as the next message's reference (UI-42)", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    fixture.app = {};
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function send(text: string) {
    flushSync(() => root.render(createElement(Composer, { bot })));
    flushSync(() => restoreComposerDraft(draftId, { text, attachments: [] }));
    const input = container.querySelector("textarea")!;
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    return fixture.dispatch.mock.calls.map(([action]) => action).find((action) => action.type === "send");
  }

  it("sends the file and line beside the words, which stay as typed", () => {
    fixture.app = { computerOpen: true, panelTab: "changes", codeView };
    expect(send("why does this add price twice?")).toMatchObject({
      type: "send", botId: "pepper", text: "why does this add price twice?", dataContext: { file: { path: "src/total.ts", line: 14 } },
    });
  });

  it("sends nothing when another tab shows, or the panel is closed", () => {
    fixture.app = { computerOpen: true, panelTab: "terminal", codeView };
    expect(send("hello")?.dataContext).toBeUndefined();
    fixture.dispatch.mockClear();
    fixture.app = { computerOpen: false, panelTab: "changes", codeView };
    expect(send("hello")?.dataContext).toBeUndefined();
  });
});
