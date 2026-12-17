// @vitest-environment happy-dom
// UI-53, decision 1: onboarding no longer has a microphone step. The mic
// button asks for the microphone the first time it is pressed, before
// dictation starts; a choice already made is not asked again.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import * as stubbedStore from "@/state/store";
import { initialDesktopCapabilities } from "@/lib/desktop";
import { restoreComposerDraft } from "@/lib/drafts";
import { setLocale } from "@/lib/i18n";

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, bots: [bot], instances: [{ instanceId: "fake", driverKind: "fake", displayName: "Fake", capabilities: {} }] },
    dispatch: vi.fn(),
  }) };
});
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("./DesktopCapabilities", () => {
  const capabilities = initialDesktopCapabilities();
  return { useDesktopCapabilities: () => ({ capabilities: { ...capabilities, dictation: { ...capabilities.dictation, available: true } }, ready: true }) };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => false }));
vi.mock("./CallView", () => ({ CallButton: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));

const { Composer } = await import("./Composer");

const bot: Bot = { avatarUrl: null, createdAt: 0,
  id: "mic-bot", threadId: "mic-thread", name: "Atlas", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "fake", model: "fake" },
};

let root: Root;
let container: HTMLDivElement;
let bridge: { permStatus: ReturnType<typeof vi.fn>; permRequestMic: ReturnType<typeof vi.fn>; speechStart: ReturnType<typeof vi.fn>; speechStop: ReturnType<typeof vi.fn>; onSpeechTranscript: () => () => void; onSpeechEnd: () => () => void };

function mount() {
  restoreComposerDraft(`bot:${bot.id}:${bot.threadId}`, { text: "", attachments: [] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root.render(createElement(Composer, { bot })));
}
const mic = () => container.querySelector<HTMLButtonElement>('button[aria-label="Start dictation"]')!;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  // the composer's own reads (drafts, skills) answer empty; no network
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } })));
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  bridge = {
    permStatus: vi.fn(async () => ({ mic: "not-determined" })),
    permRequestMic: vi.fn(async () => true),
    speechStart: vi.fn(async () => {}),
    speechStop: vi.fn(async () => {}),
    onSpeechTranscript: () => () => {},
    onSpeechEnd: () => () => {},
  };
  vi.stubGlobal("ogb", bridge);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the mic button", () => {
  it("asks for the microphone the first time, then starts dictation", async () => {
    mount();
    flushSync(() => mic().click());
    await settle();
    await settle();
    expect(bridge.permRequestMic).toHaveBeenCalledOnce();
    expect(bridge.speechStart).toHaveBeenCalledOnce();
    expect(bridge.permRequestMic.mock.invocationCallOrder[0]!).toBeLessThan(bridge.speechStart.mock.invocationCallOrder[0]!);
  });

  it("does not ask again once the choice is made", async () => {
    bridge.permStatus.mockResolvedValue({ mic: "granted" });
    mount();
    flushSync(() => mic().click());
    await settle();
    await settle();
    expect(bridge.permRequestMic).not.toHaveBeenCalled();
    expect(bridge.speechStart).toHaveBeenCalledOnce();
  });
});
