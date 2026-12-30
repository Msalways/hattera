// @vitest-environment happy-dom
// The Needs you row and tray (UI-22): the badge counts blocking items only and
// not those put aside; each kind has its one main button and it acts (an
// approval's Allow once and Deny send the thread's own answer through the
// card's request; Answer and Open go to the item's place; Run again runs the
// routine and acknowledges the failed run; a setup notice opens its Settings
// spot); Later and Dismiss go through the read route; the tray follows the
// store as needs_you.changed frames land; it says all clear when empty; and
// it is driven by keyboard (focus on open, arrows, Escape back to the row,
// focus kept when an answered item leaves).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { serveFakeApi } from "@/testing/fake-api";
import { onNavigate } from "@/lib/router/history";
import type { Route } from "@/lib/router/routes";
import { createAppStore, StateSourceContext, StoreActionsContext, type AppStore, type StoreActions } from "@/state/app-store";
import { initialState, reducer, type Action, type AppState, type Bot } from "@/state/store";
import type { Presence } from "../../../shared/api/presence";
import type { NeedsYouBotItem, NeedsYouItem, NeedsYouReviewItem, NeedsYouSetupItem } from "../../../shared/api/needs-you";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const server = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; method: string; body: unknown }>,
  handle: (_path: string, _method: string, _body: unknown): unknown => ({}),
}));
serveFakeApi((path, method, body) => {
  server.calls.push({ path, method, body });
  return server.handle(path, method, body);
});

const spot = vi.hoisted(() => ({ asked: [] as string[] }));
vi.mock("@/lib/settings-spot", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/settings-spot")>(),
  requestSettingsSpot: (id: string) => { spot.asked.push(id); },
}));

const { NeedsYouRow } = await import("./NeedsYouTray");
const { setWorkMode } = await import("@/lib/work-mode");
const { trayGroups } = await import("./needs-you-items");

const NOW = 1_000_000;
const bot = (id: string, extra: Partial<NeedsYouBotItem> = {}): NeedsYouBotItem => ({
  id, kind: "approval", botId: "pepper", where: { threadId: "t-pepper" }, link: "/bot/pepper/thread/t-pepper",
  createdAt: NOW - 60_000, mode: "both", blocking: true, durable: false, read: "new", ...extra,
});
const setup = (id: string, kind: NeedsYouSetupItem["kind"], subject: NeedsYouSetupItem["subject"], link: string, extra: Partial<NeedsYouSetupItem> = {}): NeedsYouSetupItem => ({
  id, kind, where: null, subject, link, createdAt: NOW - 120_000, mode: "both", blocking: false, durable: true, read: "new", ...extra,
});

const approval = bot("card:t-pepper:a1", { requestId: "r1", text: "pnpm test cart" });
const review = bot("lead_review:t-cart:a2", { kind: "lead_review", botId: "scout", where: { threadId: "t-cart", roomId: "room-cart" }, link: "/room/room-cart/thread/t-cart", requestId: "r2", text: "Pepper is unsure and recommends denying it: a large new dependency" });
const question = bot("card:t-pepper:q1", { kind: "question", requestId: "q1", text: "Which export format?", mode: "code" });
const discussion = bot("discussion:d1", { kind: "discussion", where: { threadId: "t-home", roomId: "room-home" }, link: "/room/room-home/thread/t-home", durable: true, text: "CSV or JSON?", mode: "personal" });
const failed = bot("routine:run-1", { kind: "routine_failed", blocking: false, durable: true, where: null, link: "/routines", routine: { routineId: "brief", runId: "run-1" }, text: "Morning brief: the model refused" });
const restart = bot("card:t-pepper:lost", { kind: "closed_by_restart", blocking: false, text: "rm -rf build" });
const price = setup("setup:price_change:oc:beta:4", "price_change", { instanceId: "oc", engine: "OpenCode", model: "beta", became: "metered" }, "/?settings=routing#routing-pool-oc%2Fbeta");
const check = setup("setup:permission_check:pi:1:fail", "permission_check", { instanceId: "pi", engine: "pi", check: "fail" }, "/?settings=routing#routing-enforcement-pi");
const recheck = setup("setup:permission_check:cl:2.0.0:unchecked", "permission_check", { instanceId: "cl", engine: "Claude", recheck: "1.0.0" }, "/?settings=routing#routing-enforcement-cl");
const signIn = setup("setup:sign_in_blocked:oc:paid:7", "sign_in_blocked", { instanceId: "oc", engine: "OpenCode", model: "paid" }, "/?settings=routing#routing-pool-oc%2Fpaid");
const moved = setup("setup:model_change:cl:alias:8", "model_change", { instanceId: "cl", engine: "Claude", model: "alias", ran: "Fixture One", runs: "Fixture Two" }, "/?settings=routing#routing-pool-cl%2Falias");
const dismissed = setup("setup:price_change:oc:old:2", "price_change", { instanceId: "oc", engine: "OpenCode", model: "old", became: "gone" }, "/?settings=routing", { read: "seen" });

let host: HTMLDivElement;
let root: Root;
let store: AppStore;
let sent: Action[];
const routes: Route[] = [];
let stopNavigate: () => void;

const bots = [{ id: "pepper", name: "Pepper" }, { id: "scout", name: "Scout" }] as Bot[];

async function render(items: NeedsYouItem[] | null, extra: Partial<AppState> = {}, icon = false) {
  store = createAppStore(reducer, { ...initialState, bots, needsYou: items, ...extra });
  const actions: StoreActions = {
    // The tray's list changes reach the store; commands are recorded.
    dispatch: (action) => {
      sent.push(action);
      if (action.type === "needsYouHydrated" || action.type === "needsYouClosed") store.dispatch(action);
    },
    flushBotPatches: async () => null,
    refreshInstances: async () => {},
    refreshModels: async () => {},
  };
  await act(async () => root.render(
    createElement(StoreActionsContext.Provider, { value: actions },
      createElement(StateSourceContext.Provider, { value: store }, createElement(NeedsYouRow, { icon })))));
}

const rowButton = () => host.querySelector<HTMLButtonElement>("[data-needs-you-row]")!;
const tray = () => document.querySelector<HTMLElement>("[data-needs-you-tray]");
const items = () => [...(tray()?.querySelectorAll<HTMLElement>("[data-needs-you-item]") ?? [])];
const itemOf = (kind: string) => items().find((item) => item.dataset.needsYouItem === kind)!;
const main = (item: HTMLElement) => item.querySelector<HTMLButtonElement>("[data-needs-you-main]")!;
const button = (item: HTMLElement, label: string) => [...item.querySelectorAll("button")].find((entry) => entry.textContent === label)!;
const click = (element: HTMLElement) => act(async () => element.click());
const openTray = () => click(rowButton());
const key = (target: Element, name: string) => act(async () => {
  target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
});
const frame = (itemId: string) => act(async () => store.dispatch({ type: "needsYouClosed", itemId }));

beforeEach(() => {
  // the Code side of the switch (UI-21): Personal items wait behind its chip
  setWorkMode("code");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  server.calls.length = 0;
  server.handle = () => ({ items: [] });
  spot.asked.length = 0;
  routes.length = 0;
  sent = [];
  stopNavigate = onNavigate((route) => routes.push(route));
  host = document.createElement("div");
  host.setAttribute("data-sidebar", "");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  stopNavigate();
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("the tray by Personal / Code (UI-21)", () => {
  const homeAsk = bot("card:t-home:p1", { kind: "question", requestId: "p1", text: "Which birthday card?", mode: "personal" });
  const codeAsk = bot("card:t-cart:c1", { requestId: "c1", text: "pnpm test cart", mode: "code" });

  it("lists this mode's items and those in both first, and the other mode's behind a chip with its count", async () => {
    await render([homeAsk, codeAsk, approval, discussion]);
    await openTray();
    expect(items().map((item) => item.dataset.needsYouItem)).toEqual(["approval", "approval"]);
    const chip = tray()!.querySelector("[data-needs-you-other-chip]")!;
    expect(chip.textContent).toBe("Personal: 2");
    expect(tray()!.querySelector("[data-needs-you-other]")!.getAttribute("data-needs-you-other")).toBe("personal");
    await click(tray()!.querySelector<HTMLButtonElement>("[data-needs-you-other] button")!);
    expect(items().map((item) => item.textContent)).toEqual([
      expect.stringContaining("pnpm test cart"), expect.stringContaining("pnpm test cart"),
      expect.stringContaining("Which birthday card?"), expect.stringContaining("CSV or JSON?"),
    ]);
  });

  it("follows the switch: the other side's chip names Code once in Personal", async () => {
    await render([homeAsk, codeAsk]);
    await openTray();
    expect(tray()!.querySelector("[data-needs-you-other-chip]")!.textContent).toBe("Personal: 1");
    await act(async () => setWorkMode("personal"));
    expect(tray()!.querySelector("[data-needs-you-other-chip]")!.textContent).toBe("Code: 1");
    expect(items().map((item) => item.textContent)).toEqual([expect.stringContaining("Which birthday card?")]);
  });

  it("still counts the other mode's asks on the badge, and says All clear only when no mode waits", async () => {
    await render([homeAsk]);
    expect(host.querySelector("[data-needs-you-count]")!.textContent).toBe("1");
    await openTray();
    expect(tray()!.querySelector("[data-needs-you-empty]")).toBeNull();
    expect(tray()!.querySelector("[data-needs-you-other-chip]")!.textContent).toBe("Personal: 1");
  });
});

describe("the Needs you row", () => {
  it("counts blocking items only, not those put aside, and says so to a screen reader", async () => {
    await render([approval, question, failed, price, bot("card:t:later", { read: "later" })]);
    expect(host.querySelector("[data-needs-you-count]")!.textContent).toBe("2");
    expect(rowButton().getAttribute("aria-label")).toBe("Needs you: 2 waiting");
    expect(trayGroups([approval, failed, price, dismissed, bot("x", { read: "later" })]).count).toBe(1);
  });

  it("counts every memory item that waits on the owner, and keeps that notice listed once seen", async () => {
    const memory: NeedsYouItem = { id: "memory:memory_review", kind: "memory_review", where: null, memory: { count: 5, waiting: 3 },
      link: "/?settings=general#knowledge-review", createdAt: Date.now() - 60_000, mode: "personal", blocking: true, durable: true, read: "seen" };
    await render([approval, memory]);
    expect(host.querySelector("[data-needs-you-count]")!.textContent).toBe("4");
    expect(trayGroups([memory]).open.concat(trayGroups([memory]).other)).toEqual([memory]);
    // put aside, it leaves the badge as any item does
    expect(trayGroups([{ ...memory, read: "later" }]).count).toBe(0);
  });

  it("shows no badge when nothing blocks, before the list arrives too", async () => {
    await render([failed, price]);
    expect(host.querySelector("[data-needs-you-count]")).toBeNull();
    expect(rowButton().getAttribute("aria-label")).toBe("Needs you: nothing waiting");
    await render(null);
    expect(host.querySelector("[data-needs-you-count]")).toBeNull();
  });

  it("the avatar rail keeps the icon and badge, without the words", async () => {
    await render([approval], {}, true);
    expect(rowButton().textContent).toBe("1");
    expect(rowButton().title).toBe("Needs you: 1 waiting");
  });
});

describe("the tray", () => {
  it("lists every kind newest first, with its chip, bot, time, mode and one main button; a dismissed notice is gone", async () => {
    await render([approval, review, question, discussion, failed, restart, price, dismissed]);
    await openTray();
    expect(rowButton().getAttribute("aria-expanded")).toBe("true");
    expect(tray()!.getAttribute("role")).toBe("dialog");
    // the Personal discussion waits behind its counted chip, after Code's items
    await click(tray()!.querySelector<HTMLButtonElement>("[data-needs-you-other] button")!);
    expect(items().map((item) => [
      item.dataset.needsYouItem,
      item.querySelector("[data-needs-you-chip]")!.textContent,
      item.querySelector("[data-needs-you-mode]")?.textContent ?? null,
      main(item).textContent,
    ])).toEqual([
      ["approval", "Approval", null, "Allow once"],
      ["lead_review", "Approval", null, "Allow once"],
      ["question", "Question", "Code", "Answer"],
      ["routine_failed", "Failed", null, "Run again"],
      ["closed_by_restart", "Closed", null, "Open"],
      ["price_change", "Setup", null, "Open in Settings"],
      ["discussion", "Question", "Personal", "Answer"],
    ]);
    const first = items()[0]!;
    expect(first.textContent).toContain("Pepper");
    expect(first.textContent).toContain("1 min ago");
    expect(first.textContent).toContain("Pepper asks to go ahead.");
    expect(first.textContent).toContain("pnpm test cart");
    expect(itemOf("lead_review").textContent).toContain("Scout");
    // Blocking items have Later; items that only inform have Dismiss.
    expect(button(itemOf("approval"), "Later")).toBeTruthy();
    expect(button(itemOf("routine_failed"), "Dismiss")).toBeTruthy();
  });

  it("says each setup notice in words, with the engine and the model", async () => {
    await render([price, check, recheck, signIn, moved, dismissed]);
    await openTray();
    expect(items().map((item) => [item.dataset.needsYouItem, item.querySelector("button:not([data-needs-you-main])")!.textContent])).toEqual([
      ["price_change", "beta on OpenCode is no longer free: it is now paid per use."],
      ["permission_check", "pi acted without asking in its permission check, so it takes no role that writes code."],
      ["permission_check", "Claude was updated. Your choice for version 1.0.0 does not carry over, so it takes no role that writes code until it passes its check or you decide again."],
      ["sign_in_blocked", "paid on OpenCode was refused for a missing or bad key or sign-in."],
      ["model_change", "alias on Claude now runs Fixture Two, not Fixture One as before."],
    ]);
  });

  it("opens the card instead of offering Allow once when the engine takes no one-time yes", async () => {
    await render([bot("card:t-pepper:a1", { requestId: "r1", text: "pnpm test cart", allowOnce: false })]);
    await openTray();
    expect(main(itemOf("approval")).textContent).toBe("Open");
    expect(itemOf("approval").querySelector("[data-needs-you-deny]")).toBeNull();
  });

  it("Allow once and Deny send the thread's answer through the card's request; the frame takes the item away", async () => {
    await render([approval, review]);
    await openTray();
    await click(main(itemOf("approval")));
    expect(sent.at(-1)).toMatchObject({ type: "decideRequest", threadId: "t-pepper", requestId: "r1", behavior: "allow" });
    expect(main(itemOf("approval")).disabled).toBe(true);
    await click(itemOf("lead_review").querySelector<HTMLButtonElement>("[data-needs-you-deny]")!);
    expect(sent.at(-1)).toMatchObject({ type: "decideRequest", threadId: "t-cart", requestId: "r2", behavior: "deny", message: "Denied by the user." });
    // Answered (here or in the thread), the server's frame closes it.
    await frame(approval.id);
    expect(items().map((item) => item.dataset.needsYouItem)).toEqual(["lead_review"]);
    expect(host.querySelector("[data-needs-you-count]")!.textContent).toBe("1");
  });

  it("an answer that fails says why and lets the owner try again", async () => {
    await render([approval]);
    await openTray();
    await click(main(itemOf("approval")));
    const decide = sent.at(-1) as Extract<Action, { type: "decideRequest" }>;
    await act(async () => decide.onError!("The request is no longer open."));
    expect(tray()!.querySelector('[role="alert"]')!.textContent).toBe("Could not do that: The request is no longer open.");
    expect(main(itemOf("approval")).disabled).toBe(false);
  });

  it("Answer opens the question's place and closes the tray; the item is seen", async () => {
    setWorkMode("personal");
    await render([question, discussion]);
    await openTray();
    await click(main(itemOf("discussion")));
    expect(routes).toEqual([{ view: { kind: "room", roomId: "room-home", threadId: "t-home" } }]);
    expect(tray()).toBeNull();
    expect(server.calls).toContainEqual({ path: "/api/needs-you/read", method: "PUT", body: { itemIds: [discussion.id], read: "seen" } });
  });

  it("Run again runs the routine and acknowledges the failed run", async () => {
    await render([failed]);
    await openTray();
    await click(main(itemOf("routine_failed")));
    const run = sent.find((action) => action.type === "runRoutine") as Extract<Action, { type: "runRoutine" }>;
    expect(run.routineId).toBe("brief");
    await act(async () => { run.onStarted?.({} as never); run.onSettled?.(); });
    expect(sent).toContainEqual({ type: "markRoutineRunSeen", runId: "run-1" });
  });

  it("says that a restart cut a bot off, and which act nobody knows about", async () => {
    await render([
      bot("cut:t-pepper:pepper:1", { kind: "cut_by_restart", blocking: false, durable: true, text: "mail__send: to Eli" }),
      bot("cut:t-pepper:pepper:2", { kind: "cut_by_restart", blocking: false, durable: true }),
    ]);
    await openTray();
    expect(items()[0]!.textContent).toContain("A restart cut Pepper off. This may or may not have been carried out:");
    expect(items()[0]!.textContent).toContain("mail__send: to Eli");
    expect(items()[1]!.textContent).toContain("A restart cut Pepper off before it finished.");
    expect(button(items()[0]!, "Dismiss")).toBeTruthy();
    await click(main(items()[0]!));
    expect(routes).toEqual([{ view: { kind: "bot", botId: "pepper", threadId: "t-pepper" } }]);
  });

  it("Open on a restart notice goes to its thread", async () => {
    await render([restart]);
    await openTray();
    await click(main(itemOf("closed_by_restart")));
    expect(routes).toEqual([{ view: { kind: "bot", botId: "pepper", threadId: "t-pepper" } }]);
  });

  it("a memory notice says how many items wait and opens the review in Settings, General", async () => {
    const memory: NeedsYouItem = { id: "memory:memory_review:2026-12-15", kind: "memory_review", where: null, memory: { count: 3 },
      link: "/?settings=general#knowledge-review", createdAt: Date.now() - 60_000, mode: "personal", blocking: false, durable: true, read: "new" };
    setWorkMode("personal");
    await render([memory]);
    await openTray();
    expect(itemOf("memory_review").textContent).toContain("3 memory items to review");
    await click(main(itemOf("memory_review")));
    expect(spot.asked).toEqual(["knowledge-review"]);
    expect(routes).toEqual([{ view: { kind: "home" }, settings: "general" }]);
  });

  it("a run's result has Open result and goes to its conversation; without one, to the run in Model routing", async () => {
    const result = bot("run:result:r1", { kind: "result", blocking: false, durable: true, run: { runId: "r1" }, text: "Cart totals fixed and tested" });
    const loose = bot("run:result:r2", { kind: "result", botId: "scout", where: null, link: "/?settings=routing#routing-run-r2", blocking: false, durable: true, run: { runId: "r2" } });
    await render([result, loose]);
    await openTray();
    const [first, second] = items();
    expect([first!.dataset.needsYouItem, first!.querySelector("[data-needs-you-chip]")!.textContent, main(first!).textContent]).toEqual(["result", "Result", "Open result"]);
    expect(main(second!).textContent).toBe("Open result");
    await click(main(first!));
    expect(routes).toEqual([{ view: { kind: "bot", botId: "pepper", threadId: "t-pepper" } }]);
    expect(tray()).toBeNull();
    await render([loose]);
    await openTray();
    await click(main(itemOf("result")));
    expect(spot.asked).toEqual(["routing-run-r2"]);
    expect(routes.at(-1)).toEqual({ view: { kind: "home" }, settings: "routing" });
  });

  it("a high-risk review that ended blocked waits on the owner: Accept takes a reason and posts it to the run's accept route; the line opens the run", async () => {
    const waiting = bot("run:result:r9", { kind: "result", blocking: true, durable: true, where: null, link: "/?settings=routing#routing-run-r9",
      run: { runId: "r9", review: "blocked", accept: true }, text: "Moved the refunds to the new ledger" });
    server.handle = () => ({ runId: "r9", chainId: "r9", accepted: true });
    await render([waiting]);
    await openTray();
    const item = itemOf("result");
    expect(item.textContent).toContain("Pepper finished a high-risk task, and its review found problems that are still open. Only you can accept it.");
    expect(main(item).textContent).toBe("Accept");
    // No reason, no acceptance.
    expect(main(item).disabled).toBe(true);
    const reason = item.querySelector<HTMLInputElement>("[data-needs-you-reason]")!;
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setValue.call(reason, "refund path checked by hand");
      reason.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(main(item).disabled).toBe(false);
    await click(main(item));
    expect(server.calls.filter((call) => call.path.includes("accept-review"))).toEqual([
      { path: "/api/routing/runs/r9/accept-review", method: "POST", body: { reason: "refund path checked by hand" } },
    ]);
    // The badge counts it: it waits on the owner.
    expect(trayGroups([waiting]).count).toBe(1);
  });

  it("work that breaks its brief waits on the owner at any risk: its own line, the quoted brief lines shown, and a free reason", async () => {
    const waiting = bot("run:result:r8", { kind: "result", blocking: true, durable: true, where: null, link: "/?settings=routing#routing-run-r8",
      run: { runId: "r8", review: "blocked", accept: true, breaks: ["the lead is woken once for the whole group"] }, text: "Released the siblings" });
    await render([waiting]);
    await openTray();
    const item = itemOf("result");
    expect(item.textContent).toContain("Pepper finished a task, and its review found that the work breaks a line of its brief. Only you can accept it.");
    expect(item.textContent).not.toContain("high-risk");
    const quotes = item.querySelector("[data-needs-you-breaks]")!;
    expect(quotes.textContent).toContain("The lines of the brief it breaks:");
    expect(quotes.textContent).toContain("\u201Cthe lead is woken once for the whole group\u201D");
    expect(item.querySelector("[data-needs-you-reason]")).not.toBeNull();
    expect(main(item).textContent).toBe("Accept");
  });

  it("says what a break item still waits for: the review of a group's new head", async () => {
    const waiting = bot("run:result:r7", { kind: "result", blocking: true, durable: true, where: null, link: "/?settings=routing#routing-run-r7",
      run: { runId: "r7", review: "pending", accept: true, breaks: ["every record in the shared record format"], awaits: "new_head" }, text: "Wrote part a" });
    await render([waiting]);
    await openTray();
    expect(itemOf("result").textContent).toContain("Pepper's work breaks a line of its brief, waiting for the review of the new head. Only you can accept it.");
  });

  it("reviews waiting for a reviewer: one blocking item listing the bots with what binding each changes, none chosen; Bind posts the add-only bind", async () => {
    const waiting: NeedsYouReviewItem = {
      id: "reviews:no_reviewer", kind: "review_waiting", where: null, link: "/?settings=routing", createdAt: NOW - 60_000, mode: "both", blocking: true, durable: true, read: "new",
      review: { reason: "no_reviewer", remedy: "bind", roleId: "verifier", held: 2, chains: 2, ahead: 0, work: [], bots: [
        { botId: "scout", delegations: 3, didHeldWork: false, binding: { sessionRole: { from: "general" }, stopsDelegating: true, botIdOnly: "as_role" } },
        { botId: "pepper", delegations: 0, didHeldWork: true, binding: { botIdOnly: "needs_role" } },
      ] },
    };
    server.handle = () => ({ roleId: "verifier", botId: "scout", added: true });
    await render([waiting]);
    await openTray();
    const item = itemOf("review_waiting");
    expect(item.textContent).toContain("Reviews are waiting: no bot can review (the verifier role), and a bot never reviews its own work. Runs held: 2.");
    expect(item.textContent).toContain("None is chosen for you.");
    const listed = [...item.querySelectorAll<HTMLElement>("[data-needs-you-reviewer]")];
    expect(listed.map((entry) => entry.dataset.needsYouReviewer)).toEqual(["scout", "pepper"]);
    expect(listed[0]!.textContent).toContain("Scout");
    expect(listed[0]!.textContent).toContain("Runs as verifier its lead gave it: 3");
    expect(listed[0]!.textContent).toContain("Its own chats would run as the verifier role.");
    expect(listed[0]!.textContent).toContain("It would stop delegating from its own chats");
    expect(listed[0]!.textContent).toContain("Work handed to it by name alone would run as verifier, read-only.");
    expect(listed[1]!.textContent).toContain("It did some of the held work, which it never reviews.");
    expect(listed[1]!.textContent).toContain("would need a role named");
    await click(listed[0]!.querySelector<HTMLButtonElement>("[data-needs-you-bind]")!);
    expect(server.calls.filter((call) => call.path.includes("/bots"))).toEqual([{ path: "/api/routing/roles/verifier/bots", method: "POST", body: { botId: "scout" } }]);
    // The main action opens the roles in Model routing; the badge counts it.
    expect(main(item).textContent).toBe("Open in Settings");
    expect(trayGroups([waiting]).count).toBe(1);
  });

  it("archived bots with something still on: names them, and one button switches it off", async () => {
    server.handle = () => ({ ok: true });
    await render([{ id: "archived:still_on", kind: "archived_still_on", where: null, link: "/routines", createdAt: NOW - 60_000, mode: "both", blocking: false, durable: true, read: "new",
      archived: { bots: [{ name: "Mira", on: ["Daily code review"] }, { name: "Juno", on: ["Family reminder", "School mail"] }] } }]);
    await openTray();
    let item = itemOf("archived_still_on");
    expect(item.textContent).toContain("Archived bots still have routines or webhooks switched on.");
    expect(item.textContent).toContain("Mira: Daily code review");
    expect(item.textContent).toContain("Juno: Family reminder, School mail");
    expect(item.textContent).toContain("Dismiss");
    // Looking at it does not take its button away.
    await click([...item.querySelectorAll("button")].find((button) => button.textContent!.startsWith("Archived bots still"))!);
    expect(server.calls.filter((call) => call.path.includes("read"))).toEqual([]);
    await openTray();
    item = itemOf("archived_still_on");
    expect(main(item).textContent).toBe("Switch off");
    await click(main(item));
    expect(server.calls.filter((call) => call.path.includes("switch-off"))).toMatchObject([{ path: "/api/routines/switch-off-archived", method: "POST" }]);
  });

  it("no model can review: the item points to the pool and offers no bot", async () => {
    const noModel: NeedsYouReviewItem = {
      id: "reviews:no_model", kind: "review_waiting", where: null, link: "/?settings=routing", createdAt: NOW - 60_000, mode: "both", blocking: true, durable: true, read: "new",
      review: { reason: "no_model", remedy: "pool", roleId: "verifier", held: 1, chains: 1, ahead: 0, work: [], bots: [] },
    };
    await render([noModel]);
    await openTray();
    const item = itemOf("review_waiting");
    expect(item.textContent).toContain("Reviews are waiting: none of your models can do the verifier role's work now. Runs held: 1.");
    expect(item.textContent).toContain("Settings, Model routing, Models");
    expect(item.querySelectorAll("[data-needs-you-bind]")).toHaveLength(0);
    expect(trayGroups([noModel]).count).toBe(1);
  });

  it("nothing keeps the owner's own rule for the reviewing role: they may add a model, or accept the work without a review", async () => {
    const waiting: NeedsYouReviewItem = {
      id: "reviews:no_independent_model", kind: "review_waiting", where: null, link: "/?settings=routing", createdAt: NOW - 60_000, mode: "both", blocking: true, durable: true, read: "new",
      review: { reason: "no_independent_model", remedy: "pool", roleId: "verifier", held: 1, chains: 1, ahead: 0, work: [{ runId: "r1", title: "Refund flow", changedChecks: "failed" }], bots: [] },
    };
    server.handle = () => ({ runId: "r1", chainId: "r1", accepted: true });
    await render([waiting]);
    await openTray();
    const item = itemOf("review_waiting");
    expect(item.textContent).toContain("your rule for the verifier role asks for another provider, account or model than the work's, and none can.");
    expect(item.textContent).toContain("Settings, Model routing, Models");
    expect(item.textContent).toContain("Refund flow");
    expect(item.textContent).toContain("It changed the checks it started with and does not pass them, and no other bot can review it.");
    const accept = item.querySelector<HTMLButtonElement>('[data-needs-you-accept="r1"]')!;
    expect(accept.disabled).toBe(true);
    const reason = item.querySelector<HTMLInputElement>("[data-needs-you-reason]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(reason, "read by hand");
      reason.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(accept);
    expect(server.calls.filter((call) => call.path.includes("accept-review"))).toEqual([{ path: "/api/routing/runs/r1/accept-review", method: "POST", body: { reason: "read by hand" } }]);
  });

  it("commits nobody is known to have made: the owner reads the work, and is not sent to add a model", async () => {
    const waiting: NeedsYouReviewItem = {
      id: "reviews:makers_unknown", kind: "review_waiting", where: null, link: "/?settings=routing", createdAt: NOW - 60_000, mode: "both", blocking: true, durable: true, read: "new",
      review: { reason: "makers_unknown", remedy: "read", roleId: "verifier", held: 1, chains: 1, ahead: 0, work: [{ runId: "r1", title: "Refund flow" }], bots: [] },
    };
    await render([waiting, bot("run:result:r9", { kind: "result", blocking: false, durable: true, where: null, run: { runId: "r9", review: "unreviewed", unreviewedFor: "makers_unknown" }, text: "Wrote it" })]);
    await openTray();
    const item = itemOf("review_waiting");
    expect(item.textContent).toContain("it is not known who made some of the commits");
    expect(item.textContent).toContain("read the work yourself");
    expect(item.textContent).not.toContain("Add a model");
    expect(item.querySelector('[data-needs-you-accept="r1"]')).not.toBeNull();
    expect(itemOf("result").textContent).toContain("it is not known who made some of its commits. Read it yourself.");
  });

  it("a result nobody could review says so, and why", async () => {
    await render([bot("run:result:r8", { kind: "result", blocking: false, durable: true, where: null, run: { runId: "r8", review: "unreviewed", unreviewedFor: "no_independent_model" }, text: "Wrote it" })]);
    await openTray();
    expect(itemOf("result").textContent).toContain("Nobody reviewed it: your rule for the reviewing role asks for another provider, account or model than the work's, and none can.");
  });

  it("ahead of need it says reviews will wait, not that runs are held; with no reviewing role it says that", async () => {
    const ahead: NeedsYouReviewItem = {
      id: "reviews:no_reviewer", kind: "review_waiting", where: null, link: "/?settings=routing", createdAt: NOW - 60_000, mode: "both", blocking: true, durable: true, read: "new",
      review: { reason: "no_reviewer", remedy: "bind", roleId: "verifier", held: 0, chains: 0, ahead: 2, roleMissing: true, work: [], bots: [] },
    };
    await render([ahead]);
    await openTray();
    const item = itemOf("review_waiting");
    expect(item.textContent).toContain("Reviews will wait: no bot can review (the verifier role). Runs going that may need one: 2.");
    expect(item.textContent).not.toContain("Runs held");
    expect(item.textContent).toContain("The verifier role is missing or does not read");
    expect(item.querySelectorAll("[data-needs-you-reviewer]")).toHaveLength(0);
  });

  it("a failed run keeps the plain Open", async () => {
    await render([bot("run:failed:r3", { kind: "run_failed", blocking: false, durable: true, run: { runId: "r3" } })]);
    await openTray();
    expect(main(itemOf("run_failed")).textContent).toBe("Open");
  });

  it("a folder notice shows the server's line and opens Folder cleanup in Model routing", async () => {
    const notice: NeedsYouItem = { id: "workspace:notice:7", kind: "workspace_notice", where: null,
      workspace: { topic: "janitor", workspaceId: null, message: "2 own folders can be removed." },
      link: "/?settings=routing#routing-workspaces", createdAt: NOW - 60_000, mode: "code", blocking: false, durable: true, read: "new" };
    await render([notice]);
    await openTray();
    const item = itemOf("workspace_notice");
    expect(item.querySelector("[data-needs-you-chip]")!.textContent).toBe("Folder");
    expect(item.textContent).toContain("2 own folders can be removed.");
    expect(main(item).textContent).toBe("Open in Settings");
    expect(button(item, "Dismiss")).toBeTruthy();
    await click(main(item));
    expect(spot.asked).toEqual(["routing-workspaces"]);
    expect(routes).toEqual([{ view: { kind: "home" }, settings: "routing" }]);
  });

  it("a component with no test command says so, lists what teammates proposed and opens the project in Settings", async () => {
    const commands = ["pnpm test", "a", "b", "c", "d", "e", "f"].map((command, index) => ({ kind: "test" as const, command, times: index === 0 ? 3 : 1 }));
    const setup: NeedsYouItem = { id: "checks:p1:app", kind: "checks_setup", where: null, checks: { project: "fixture", why: "none", proposed: commands },
      link: "/?settings=routing#routing-project-p1", createdAt: NOW - 60_000, mode: "code", blocking: true, durable: true, read: "new" };
    await render([setup]);
    await openTray();
    const item = itemOf("checks_setup");
    expect(item.textContent).toContain("fixture has no test command, so work there is unchecked.");
    const listed = [...item.querySelectorAll("[data-needs-you-commands] li")].map((entry) => entry.textContent);
    expect(listed).toEqual(["test: pnpm testProposed 3 times", "test: a", "test: b", "test: c", "test: d"]);
    expect(item.textContent).toContain("And 2 more in Settings.");
    // It waits on the owner: it can be put aside, not dismissed.
    expect(button(item, "Later")).toBeTruthy();
    expect(button(item, "Dismiss")).toBeUndefined();
    await click(main(item));
    expect(spot.asked).toEqual(["routing-project-p1"]);
  });

  it("says when a component's test command is not tried yet, and when its last try did not pass", async () => {
    const setup = (why: "not_tried" | "try_failed"): NeedsYouItem => ({ id: `checks:p1:app:${why}`, kind: "checks_setup", where: null, checks: { project: "fixture", why, proposed: [] },
      link: "/?settings=routing#routing-project-p1", createdAt: NOW - 60_000, mode: "code", blocking: true, durable: true, read: "new" });
    await render([setup("not_tried"), setup("try_failed")]);
    await openTray();
    const [untried, red] = items();
    expect(untried!.textContent).toContain("fixture has a test command that is not in use yet, so work there is unchecked. Use Try it on the project page");
    expect(red!.textContent).toContain("the last try on its default branch did not pass");
    expect(untried!.querySelector("[data-needs-you-commands]")).toBeNull();
  });

  it("a setup notice opens Settings, Model routing, on its spot", async () => {
    await render([price, check]);
    await openTray();
    await click(main(itemOf("permission_check")));
    expect(spot.asked).toEqual(["routing-enforcement-pi"]);
    expect(routes).toEqual([{ view: { kind: "home" }, settings: "routing" }]);
  });

  it("Later puts an item aside with a count; Bring back returns it; Dismiss marks a notice seen", async () => {
    server.handle = (_path, _method, raw) => {
      const body = raw as { itemIds: string[]; read: NeedsYouItem["read"] };
      return { items: [approval, price].map((item) => (body.itemIds.includes(item.id) ? { ...item, read: body.read } : item)) };
    };
    await render([approval, price]);
    await openTray();
    await click(button(itemOf("approval"), "Later"));
    expect(server.calls.at(-1)).toEqual({ path: "/api/needs-you/read", method: "PUT", body: { itemIds: [approval.id], read: "later" } });
    expect(items().map((item) => item.dataset.needsYouItem)).toEqual(["price_change"]);
    expect(host.querySelector("[data-needs-you-count]")).toBeNull();
    expect(tray()!.querySelector("[data-needs-you-empty]")).toBeNull();
    const later = tray()!.querySelector<HTMLElement>("[data-needs-you-later] button")!;
    expect(later.textContent).toBe("Later (1)");
    await click(later);
    await click(button(itemOf("approval"), "Bring back"));
    expect(server.calls.at(-1)!.body).toEqual({ itemIds: [approval.id], read: "new" });

    server.handle = () => ({ items: [approval, { ...price, read: "seen" }] });
    await click(button(itemOf("price_change"), "Dismiss"));
    expect(server.calls.at(-1)!.body).toEqual({ itemIds: [price.id], read: "seen" });
    expect(items().map((item) => item.dataset.needsYouItem)).toEqual(["approval"]);
  });

  it("says when a read state could not be saved", async () => {
    server.handle = () => { throw new Error("The read state could not be saved."); };
    await render([price]);
    await openTray();
    await click(button(itemOf("price_change"), "Dismiss"));
    expect(tray()!.querySelector('[role="alert"]')!.textContent).toBe("Could not do that: The read state could not be saved.");
    expect(items()).toHaveLength(1);
  });

  it("follows the store: an item a frame opens appears, one it closes leaves", async () => {
    await render([price]);
    await openTray();
    await act(async () => store.dispatch({ type: "needsYouHydrated", items: [approval, price] }));
    expect(items().map((item) => item.dataset.needsYouItem)).toEqual(["approval", "price_change"]);
    expect(host.querySelector("[data-needs-you-count]")!.textContent).toBe("1");
    await frame(price.id);
    expect(items().map((item) => item.dataset.needsYouItem)).toEqual(["approval"]);
  });

  it("with only items put aside, it shows the Later group, not all clear", async () => {
    await render([bot("card:t:later", { read: "later" })]);
    await openTray();
    expect(tray()!.querySelector("[data-needs-you-empty]")).toBeNull();
    expect(tray()!.querySelector("[data-needs-you-later] button")!.textContent).toBe("Later (1)");
  });

  it("empty, it says all clear and how many things the team is working on", async () => {
    const working = (botId: string): Presence => ({ botId, state: "working", since: NOW } as Presence);
    await render([dismissed], { presence: { pepper: working("pepper"), scout: working("scout") } });
    await openTray();
    expect(tray()!.querySelector("[data-needs-you-empty]")!.textContent).toBe("All clear.Your team is working on 2 things.");
    await act(async () => root.render(null));
    await render([], { presence: {} });
    await openTray();
    expect(tray()!.querySelector("[data-needs-you-empty]")!.textContent).toBe("All clear.Nothing is waiting on you.");
  });

  it("marks the blocking items it showed as seen when it closes, never one that only informs", async () => {
    await render([approval, price]);
    await openTray();
    await click(rowButton());
    expect(server.calls).toContainEqual({ path: "/api/needs-you/read", method: "PUT", body: { itemIds: [approval.id], read: "seen" } });
    expect(server.calls.some((call) => (call.body as { itemIds: string[] }).itemIds.includes(price.id))).toBe(false);
  });
});

describe("keyboard", () => {
  it("opening focuses the first main button; arrows move between items; Escape closes back to the row", async () => {
    await render([approval, question, price]);
    rowButton().focus();
    await openTray();
    expect(document.activeElement).toBe(main(items()[0]!));
    await key(document.activeElement!, "ArrowDown");
    expect(document.activeElement).toBe(main(items()[1]!));
    await key(document.activeElement!, "ArrowDown");
    await key(document.activeElement!, "ArrowDown");
    expect(document.activeElement).toBe(main(items()[2]!));
    await key(document.activeElement!, "ArrowUp");
    expect(document.activeElement).toBe(main(items()[1]!));
    await key(document.activeElement!, "Escape");
    expect(tray()).toBeNull();
    expect(document.activeElement).toBe(rowButton());
    expect(rowButton().getAttribute("aria-expanded")).toBe("false");
  });

  it("empty, focus goes to Close", async () => {
    await render([]);
    await openTray();
    expect(document.activeElement).toBe(tray()!.querySelector("[data-needs-you-close]"));
  });

  it("when an answered item leaves, focus goes to the one that took its place", async () => {
    await render([approval, question]);
    await openTray();
    await click(main(itemOf("approval")));
    await frame(approval.id);
    expect(document.activeElement).toBe(main(itemOf("question")));
  });

  it("a press outside closes it", async () => {
    await render([approval]);
    await openTray();
    await act(async () => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    expect(tray()).toBeNull();
  });
});
