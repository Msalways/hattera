// @vitest-environment happy-dom
// SB1: with thread lists off, the open bot's row lists its few most recent
// other conversations, so a new chat never hides the earlier ones; one click
// opens one. Nothing shows when there is no other conversation.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Action, Bot } from "@/state/store";
import { RecentConversations } from "./RecentConversations";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.now();
const task = (threadId: string, title: string, updatedAt: number, extra: Record<string, unknown> = {}) => ({ threadId, title, createdAt: updatedAt, updatedAt, ...extra });
const bot = (tasks: unknown[]) => ({ id: "pepper", name: "Pepper", threadId: "t-open", tasks }) as unknown as Bot;

let host: HTMLDivElement;
let root: Root;
let sent: Action[];
beforeEach(() => {
  sent = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
const render = (value: Bot) => act(async () => root.render(createElement(RecentConversations, { bot: value, dispatch: (action: Action) => { sent.push(action); } })));

describe("recent conversations under the open bot", () => {
  it("lists up to three others, newest first, and opens one with a click", async () => {
    await render(bot([
      task("t-open", "Open one", NOW),
      task("t-1", "First", NOW - 4 * 60_000),
      task("t-2", "Second", NOW - 3 * 60_000, { unread: true }),
      task("t-3", "", NOW - 2 * 60_000),
      task("t-4", "Fourth", NOW - 60_000),
      task("t-gone", "Archived", NOW, { archivedAt: NOW }),
    ]));
    const rows = [...host.querySelectorAll<HTMLButtonElement>("[data-sidebar-recent-conversations] button")];
    expect(rows.map((row) => row.textContent)).toEqual(["Fourth1 min ago", "New thread2 min ago", "Second3 min ago"]);
    expect(rows[2]!.querySelector('[aria-label="Unread"]')).not.toBeNull();
    expect(host.querySelector("ul")!.getAttribute("aria-label")).toBe("Pepper's recent threads");
    await act(async () => rows[1]!.click());
    expect(sent).toEqual([{ type: "switchTask", botId: "pepper", threadId: "t-3" }]);
  });

  it("shows nothing with no other conversation", async () => {
    await render(bot([task("t-open", "Open one", NOW)]));
    expect(host.innerHTML).toBe("");
  });
});
