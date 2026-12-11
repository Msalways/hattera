// A team map card opens the bot's live work; its gear opens the bot's
// settings (ui-plan QW-6, gap audit G15).
import { Children, createElement, isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import * as stubbedStore from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), showThreads: true }));
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => fixture.showThreads }));
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: original.initialState, dispatch: fixture.dispatch }) };
});
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));
const { BotCard } = await import("./TeamCanvas");

type Props = { children?: ReactNode; onClick?: () => void; "aria-label"?: string; "data-bot-id"?: string };
function nodes(value: ReactNode): ReactElement<Props>[] {
  return Children.toArray(value).flatMap((child) => {
    if (!isValidElement(child)) return [];
    const node = child as ReactElement<Props>;
    return [node, ...nodes(node.props.children)];
  });
}
const bot = (extra: Partial<Bot> = {}): Bot => ({ avatarUrl: null, createdAt: 0,
  id: "pepper", threadId: "chat", name: "Pepper", title: "", description: "", notifications: true, color: "green", unread: false,
  messages: [], modelSelection: { instanceId: "fake", model: "test" },
  tasks: [{ threadId: "chat", title: "Chat", createdAt: 1 }, { threadId: "fix", title: "Fix the test", createdAt: 2, busy: true, turnStartedAt: 5 }], ...extra });

function render(card: Bot) {
  let tree: ReactNode;
  // The card is memoized (UI-05); its render function is what the tree is read from.
  function Capture() { tree = (BotCard as unknown as { type: (props: ComponentProps<typeof BotCard>) => ReactNode }).type({ bot: card, selected: false, moving: false, connected: false }); return tree; }
  const html = renderToStaticMarkup(createElement(Capture));
  return { html, all: nodes(tree) };
}
const dispatched = () => fixture.dispatch.mock.calls.map(([action]) => action);

beforeEach(() => { fixture.dispatch.mockClear(); fixture.showThreads = true; });

describe("a team map card", () => {
  it("opens the thread the bot is working in", () => {
    const { all } = render(bot());
    const card = all.find((node) => node.props["data-bot-id"] === "pepper")!;
    expect(card.props["aria-label"]).toBe("Open Pepper's work");
    card.props.onClick!();
    expect(dispatched()).toEqual([{ type: "select", id: "pepper" }, { type: "switchTask", botId: "pepper", threadId: "fix" }]);
  });

  it("opens an idle bot as its sidebar row would", () => {
    const { all } = render(bot({ tasks: [{ threadId: "chat", title: "Chat", createdAt: 1 }] }));
    all.find((node) => node.props["data-bot-id"] === "pepper")!.props.onClick!();
    expect(dispatched()).toEqual([{ type: "select", id: "pepper" }]);
  });

  it("opens the bot's settings from its gear, and no longer from the card", () => {
    const { all, html } = render(bot());
    expect(html).not.toContain("Open chat with Pepper");
    all.find((node) => node.props["aria-label"] === "Edit Pepper")!.props.onClick!();
    expect(dispatched()).toEqual([{ type: "toggleSettings", botId: "pepper", section: "identity", open: true }]);
  });
});
