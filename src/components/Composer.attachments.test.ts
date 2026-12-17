// @vitest-environment happy-dom
// C12: what is attached to the next message sits as compact chips inside the
// message box's top edge, each named, with its remove button always shown.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import * as stubbedStore from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, bots: [idle, peer], instances: [{
      instanceId: "fake", driverKind: "claude", displayName: "Fake",
      capabilities: { agentsMcp: true },
    }] },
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

const idle: Bot = { avatarUrl: null, createdAt: 0,
  id: "esc-bot", threadId: "esc-thread", name: "Atlas", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "fake", model: "fake" },
};
const peer: Bot = { ...idle, id: "esc-peer", name: "Scout" };
const draftId = `bot:${idle.id}:${idle.threadId}`;

describe("attachment chips", () => {
  let root: Root;
  let container: HTMLDivElement;
  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("sit inside the box, named, with remove in sight, and remove what they name", () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    restoreComposerDraft(draftId, { text: "", attachments: [
      { id: "f1", kind: "file", path: "/work/notes.txt", name: "notes.txt", size: 120 },
      { id: "p1", kind: "paste", text: "a\nb\nc", lines: 3, size: 5 },
    ] as never });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root.render(createElement(Composer, { bot: idle })));
    const box = container.querySelector('[data-tour="composer"]')!;
    const chips = [...box.querySelectorAll("[data-attachment-chip]")];
    expect(chips.map((chip) => chip.getAttribute("data-attachment-chip"))).toEqual(["file", "paste"]);
    expect(chips[0]!.textContent).toContain("notes.txt");
    const remove = chips[0]!.querySelector<HTMLButtonElement>('button[aria-label="Remove notes.txt"]')!;
    expect(remove.className).not.toMatch(/opacity-0/);
    flushSync(() => remove.click());
    expect([...container.querySelectorAll("[data-attachment-chip]")].map((chip) => chip.getAttribute("data-attachment-chip"))).toEqual(["paste"]);
  });
});
