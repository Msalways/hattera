import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { Bot } from "@/state/store";
import * as stubbedStore from "@/state/store";

vi.mock("../BotProfileAvatarCard", () => ({ BotProfileAvatarCard: () => createElement("div", { "data-avatar-card": true }) }));
vi.mock("./PackageProvenance", () => ({ PackageProvenance: () => null }));
vi.mock("./ProposalStatus", () => ({ ProposalStatus: () => null }));
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/store", async (importOriginal) => {
  const store = await importOriginal<typeof import("@/state/store")>();
  return { ...store, useStore: () => ({ state: store.initialState, dispatch: () => {} }) };
});
const { IdentitySection } = await import("./IdentitySection");

const bot = { id: "scout", threadId: "t", name: "Scout", title: "", description: "", soul: "", notifications: true,
  color: "green", unread: false, messages: [], createdAt: 0, avatarUrl: null, modelSelection: { instanceId: "", model: "" } } as Bot;
const order = (nameFirst?: boolean) => {
  const html = renderToStaticMarkup(createElement(IdentitySection, { bot, patch: () => {}, activeState: "idle", mascotMotion: null, nameFirst }));
  return [html.indexOf("data-bot-name-field"), html.indexOf("data-avatar-card")];
};

describe("Identity", () => {
  it("New bot puts the name first, in view on open, and the mascot second (QW-10)", () => {
    const [name, mascot] = order(true);
    expect(name).toBeGreaterThan(-1);
    expect(name).toBeLessThan(mascot);
  });

  it("a bot's settings keep the mascot first", () => {
    const [name, mascot] = order();
    expect(mascot).toBeLessThan(name);
  });
});
