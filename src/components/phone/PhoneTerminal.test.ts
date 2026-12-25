// @vitest-environment happy-dom
// The phone's Terminal (UI-61): read-only rows of the commands this thread's
// bots ran, newest first, with exit code and tail; approval rows for the
// commands waiting in this thread only, whose Allow once and Deny send the
// card's own answer; no input anywhere; and the one-row header's status and
// needs-you count.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createAppStore, StateSourceContext, StoreActionsContext, type StoreActions } from "@/state/app-store";
import { initialState, reducer, type Action, type AppState, type Bot } from "@/state/store";
import type { NeedsYouBotItem, NeedsYouItem } from "../../../shared/api/needs-you";
import type { ToolEvent } from "../../../shared/tool-events";
import { PhoneTerminal, phoneTerminalRows } from "./PhoneTerminal";
import { phoneStatusOf } from "./PhoneStatus";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const item = (id: string, extra: Partial<NeedsYouBotItem> = {}): NeedsYouBotItem => ({
  id, kind: "approval", botId: "pepper", where: { threadId: "t-pepper" }, link: "/bot/pepper/thread/t-pepper",
  createdAt: 1, mode: "both", blocking: true, durable: false, read: "new", requestId: `r-${id}`, text: "pnpm test cart", ...extra,
});
const command = (id: string, startedAt: number, extra: Partial<ToolEvent> = {}): ToolEvent => ({
  id, type: "command", command: `run ${id}`, status: "done", startedAt, exitCode: 0, tail: `ok ${id}`, ...extra,
} as ToolEvent);

describe("phoneTerminalRows", () => {
  it("keeps this thread's waiting approvals and its commands, newest first", () => {
    const events: ToolEvent[] = [
      command("a", 10),
      { id: "e", type: "edit", path: "x.ts", added: 1, removed: 0, hunks: [], status: "done", startedAt: 20 },
      command("b", 30),
    ];
    const items: NeedsYouItem[] = [
      item("one"),
      item("other-thread", { where: { threadId: "t-scout" } }),
      item("question", { kind: "question" }),
      item("two"),
    ];
    const rows = phoneTerminalRows("t-pepper", events, items);
    expect(rows.commands.map((event) => event.id)).toEqual(["b", "a"]);
    // the list is newest first; the rows read oldest first
    expect(rows.waiting.map((row) => row.itemId)).toEqual(["two", "one"]);
    expect(rows.waiting[0]).toMatchObject({ itemId: "two", threadId: "t-pepper", requestId: "r-two", text: "pnpm test cart" });
    // one that takes no one-time yes is listed, marked as answered elsewhere
    const waiting = phoneTerminalRows("t-pepper", [], [item("three", { allowOnce: false })]).waiting;
    expect(waiting).toMatchObject([{ requestId: "r-three", notOnce: true }]);
    expect(phoneTerminalRows("t-pepper", undefined, null)).toEqual({ waiting: [], commands: [] });
  });
});

describe("phoneStatusOf", () => {
  it("says Needs you over Working, and nothing while idle or set aside", () => {
    expect(phoneStatusOf("pepper", true, [item("one")])).toBe("needsYou");
    expect(phoneStatusOf("pepper", true, [item("one", { read: "later" })])).toBe("working");
    expect(phoneStatusOf("pepper", false, [item("one", { botId: "scout" })])).toBeNull();
    expect(phoneStatusOf("pepper", false, [item("info", { blocking: false })])).toBeNull();
  });
});

describe("PhoneTerminal", () => {
  let host: HTMLDivElement;
  let root: Root;
  let sent: Action[];
  const bot = { id: "pepper", name: "Pepper", threadId: "t-pepper" } as Bot;

  async function render(extra: Partial<AppState>) {
    const store = createAppStore(reducer, { ...initialState, bots: [bot], ...extra });
    const actions: StoreActions = {
      dispatch: (action) => { sent.push(action); },
      flushBotPatches: async () => null,
      refreshInstances: async () => {},
      refreshModels: async () => {},
    };
    await act(async () => root.render(
      createElement(StoreActionsContext.Provider, { value: actions },
        createElement(StateSourceContext.Provider, { value: store }, createElement(PhoneTerminal, { bot })))));
  }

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

  it("shows the commands read only, with exit codes and tails, and no input", async () => {
    await render({
      toolEvents: { "t-pepper": [command("a", 10), command("b", 30, { exitCode: 1, status: "failed", tail: "FAIL cart.test.ts" }), command("c", 40, { status: "running", exitCode: undefined, tail: undefined })] },
      needsYou: [],
    });
    const rows = [...host.querySelectorAll<HTMLElement>("[data-phone-terminal-command]")];
    expect(rows.map((row) => row.dataset.phoneTerminalCommand)).toEqual(["c", "b", "a"]);
    expect(rows[0]!.textContent).toContain("$ run c");
    expect(rows[0]!.textContent).toContain("Running");
    expect(rows[1]!.textContent).toContain("exit 1");
    expect(rows[1]!.textContent).toContain("FAIL cart.test.ts");
    expect(rows[2]!.textContent).toContain("exit 0");
    // read only: nothing to type into
    expect(host.querySelectorAll("input, textarea, [contenteditable]")).toHaveLength(0);
    expect(host.textContent).toContain("read only");
  });

  it("answers a waiting command with the card's own Allow once and Deny", async () => {
    await render({ toolEvents: {}, needsYou: [item("one")] });
    const row = host.querySelector<HTMLElement>("[data-phone-terminal-approval]")!;
    expect(row.textContent).toContain("pnpm test cart");
    await act(async () => row.querySelector<HTMLButtonElement>("[data-phone-terminal-allow]")!.click());
    expect(sent.at(-1)).toMatchObject({ type: "decideRequest", threadId: "t-pepper", requestId: "r-one", behavior: "allow" });
    // the row waits for the answer to land; both buttons hold
    expect(row.querySelector<HTMLButtonElement>("[data-phone-terminal-deny]")!.disabled).toBe(true);
  });

  it("denies with the tray's words", async () => {
    await render({ toolEvents: {}, needsYou: [item("one")] });
    await act(async () => host.querySelector<HTMLButtonElement>("[data-phone-terminal-deny]")!.click());
    expect(sent.at(-1)).toMatchObject({ type: "decideRequest", requestId: "r-one", behavior: "deny", message: "Denied by the user." });
  });

  it("says so when nothing ran here yet", async () => {
    await render({ toolEvents: {}, needsYou: [] });
    expect(host.querySelector("[data-phone-terminal-empty]")?.textContent).toBe("No commands in this chat yet.");
  });
});
