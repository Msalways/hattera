// @vitest-environment happy-dom
// C14: "@" lists files from the conversation's working folder after the
// bots, in their own group. Typing part of a path finds a file; picking one
// (Enter or Tab) attaches it like a dropped file and takes the "@query" out
// of the box; arrows move; Esc closes.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import * as stubbedStore from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";
import type { WorkingFileEntry } from "../../shared/api/working-files";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), request: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, bots: [atlas, scout], instances: [{ instanceId: "fake", driverKind: "claude", displayName: "Fake", capabilities: {} }] },
    dispatch: fixture.dispatch,
  }) };
});
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/lib/api", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/api")>(), request: fixture.request }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => false }));
vi.mock("./CallView", () => ({ CallButton: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));

import { Composer } from "./Composer";

const atlas: Bot = { avatarUrl: null, createdAt: 0,
  id: "files-bot", threadId: "files-thread", name: "Atlas", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "fake", model: "fake" },
};
const scout: Bot = { ...atlas, id: "files-peer", name: "Scout", title: "Researcher" };
const draftId = `bot:${atlas.id}:${atlas.threadId}`;
const files: WorkingFileEntry[] = [
  { path: "src/components/Composer.tsx", absolutePath: "/work/app/src/components/Composer.tsx", size: 120 },
  { path: "README.md", absolutePath: "/work/app/README.md", size: 40 },
];

/** Past the list's pause before it asks the server. */
const settle = () => new Promise((done) => setTimeout(done, 200));

describe("@ files", () => {
  let root: Root;
  let container: HTMLDivElement;
  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  async function mount(draft: string, answer: WorkingFileEntry[] = files) {
    fixture.request.mockImplementation(async () => ({ folder: "/work/app", files: answer, truncated: false }));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    // The mode chip reads the bot's capabilities; nothing here leaves the process.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    restoreComposerDraft(draftId, { text: draft, attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root.render(createElement(Composer, { bot: atlas })));
    const input = container.querySelector("textarea")!;
    input.setSelectionRange(draft.length, draft.length);
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keyup", { key: "a", bubbles: true })));
    await settle();
    return input;
  }
  const key = (input: HTMLTextAreaElement, name: string) =>
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));
  const groups = () => [...container.querySelectorAll('[role="listbox"] [role="group"]')].map((group) => ({
    label: container.querySelector(`[id="${group.getAttribute("aria-labelledby")}"]`)?.textContent,
    options: [...group.querySelectorAll('[role="option"]')].map((option) => option.querySelector(".font-medium")?.textContent),
  }));
  const selected = () => container.querySelector('[role="option"][aria-selected="true"] .font-medium')?.textContent;

  it("lists bots, then the working folder's files, each in its own group", async () => {
    await mount("@");
    expect(groups()).toEqual([
      { label: "Bots", options: ["Scout"] },
      { label: "Files", options: ["Composer.tsx", "README.md"] },
    ]);
    expect(fixture.request).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/api/threads/:threadId/files" }),
      expect.objectContaining({ params: { threadId: atlas.threadId }, query: expect.objectContaining({ q: "" }) }),
    );
  });

  it("asks for files with the text after @ and shows each file's folder", async () => {
    await mount("look at @src/comp", [files[0]!]);
    expect(fixture.request.mock.calls.at(-1)?.[1]).toEqual(expect.objectContaining({ query: expect.objectContaining({ q: "src/comp" }) }));
    expect(groups()).toEqual([{ label: "Files", options: ["Composer.tsx"] }]);
    expect(container.querySelector('[role="option"]')?.textContent).toContain("src/components");
  });

  it("moves with the arrows and attaches the picked file on Enter, taking the @query out", async () => {
    const input = await mount("see @");
    expect(selected()).toBe("Scout");
    key(input, "ArrowDown");
    expect(selected()).toBe("Composer.tsx");
    key(input, "Enter");
    expect(input.value).toBe("see ");
    expect(container.querySelector('[aria-label="Remove Composer.tsx"]')).not.toBeNull();
    expect(container.querySelector('[role="listbox"]:not([inert])')).toBeNull();
    // picking attaches; it never sends
    expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "send" }));
  });

  it("picks with Tab too, and attaches a file only once", async () => {
    const input = await mount("@READ", [files[1]!]);
    key(input, "Tab");
    expect(input.value).toBe("");
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "@READ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    input.setSelectionRange(5, 5);
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keyup", { key: "D", bubbles: true })));
    await settle();
    key(input, "Tab");
    expect(container.querySelectorAll('[aria-label="Remove README.md"]').length).toBe(1);
  });

  it("closes on Esc and keeps the text", async () => {
    const input = await mount("@");
    key(input, "Escape");
    expect(container.querySelector('[role="listbox"]:not([inert])')).toBeNull();
    expect(input.value).toBe("@");
  });

  it("does not look for files once the text after @ has a space", async () => {
    await mount("@Scout ");
    expect(fixture.request).not.toHaveBeenCalled();
  });
});
