// @vitest-environment happy-dom
// A remote agent's profile edits go through PATCH /api/bots/:botId/profile,
// whose answer is the bot without its transcript (WireBot). The panel reads
// it through the route's contract: an answer that does not meet it is an
// error on the panel, never a bot folded into the store.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import * as stubbedStore from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
const agent: Bot = {
  avatarUrl: null, createdAt: 1, id: "remote", threadId: "remote-main", name: "Remote", title: "", description: "",
  notifications: true, color: "green", unread: false, messages: [], modelSelection: { instanceId: "remote-engine", model: "m" },
};
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, bots: [agent] }, dispatch: fixture.dispatch }) };
});
const { RemoteAgentSettingsPanel } = await import("./RemoteAgentSettingsPanel");

let root: Root;
let host: HTMLElement;
const answer = (body: unknown) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })));
const settle = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };

beforeEach(async () => {
  fixture.dispatch.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(RemoteAgentSettingsPanel, { bot: agent })));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const toggleNotifications = async () => {
  const toggle = host.querySelector<HTMLButtonElement>('[aria-label="Agent notifications"]');
  expect(toggle).not.toBeNull();
  await act(async () => toggle!.click());
  await settle();
};
const patched = () => fixture.dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === "botPatched");

describe("RemoteAgentSettingsPanel profile edits", () => {
  it("folds the server's bot, which carries no transcript, into the store", async () => {
    const { messages: _none, ...wire } = agent;
    answer({ bot: { ...wire, notifications: false } });
    await toggleNotifications();
    expect(patched()).toEqual([{ type: "botPatched", bot: { ...wire, notifications: false } }]);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("shows an answer that breaks the route's contract as an error and keeps it out of the store", async () => {
    answer({ bot: { id: "remote" } });
    await toggleNotifications();
    expect(patched()).toEqual([]);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("/api/bots/:botId/profile");
  });
});
