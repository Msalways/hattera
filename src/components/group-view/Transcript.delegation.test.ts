// @vitest-environment happy-dom
// UI-32: the room conversation on the shared rows, over the scripted
// delegation (src/testing/room-delegation-fixture.ts). The lead's handoffs
// read as helper rows with their status and round, a teammate's result is
// folded into its row (and opens to its report), the option card offers its
// pills, and two open edits of one member's turn read as one card whose
// Apply all answers exactly those cards.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/state/store";
import * as stubbedStore from "@/state/store";
import { delegationMessages, delegationRoom, roomMembers } from "@/testing/room-delegation-fixture";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  const { roomMembers: bots } = await import("@/testing/room-delegation-fixture");
  return { ...original, useStore: () => ({
    state: { ...original.initialState, bots },
    dispatch: fixture.dispatch, refreshInstances: vi.fn(), refreshModels: vi.fn(),
  }) };
});
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { Transcript } = await import("./Transcript");

let root: Root;
let host: HTMLDivElement;
function draw(messages: Message[] = delegationMessages, room = delegationRoom(messages)) {
  return act(() => root.render(createElement(Transcript, {
    group: room, members: roomMembers, locale: "en", messages, transcript: messages, onReply: () => {},
  })));
}
// The line itself: a finished row's report sits in its closed details.
const rows = () => [...host.querySelectorAll("[data-helper-row]")].map((row) => [row.getAttribute("data-helper-row"), row.getAttribute("data-status"), row.querySelector("summary, div")!.textContent]);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.dispatch.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("the room conversation over a scripted delegation", () => {
  it("draws the lead's handoffs as helper rows with status and round, the result folded in", async () => {
    await draw();
    expect(rows()).toEqual([
      ["quill", "done", "Quill: write 3 headlines, Done"],
      ["scout", "working", "Scout: check 4 competitor sites, Working"],
    ]);
    expect([...host.querySelectorAll("[data-handoff-round]")].map((round) => round.textContent)).toEqual(["Round 1 of 3", "Round 2 of 3"]);
    // The request text and the "Quill replied" pill are not drawn again.
    expect(host.textContent).not.toContain("@Quill write 3 headlines");
    expect(host.textContent).not.toContain("Quill replied");
    expect(host.querySelector('[data-mid="res-1"]')).toBeNull();
    // A finished row opens to what the teammate reported.
    const quill = host.querySelector('[data-helper-row="quill"] details') as HTMLDetailsElement;
    await act(() => { quill.open = true; quill.dispatchEvent(new Event("toggle")); });
    expect(quill.querySelector("pre")!.textContent).toBe("1. Ship faster\n2. Less waiting\n3. Built for teams");
    // The working row has nothing to open.
    expect(host.querySelector('[data-helper-row="scout"] details')).toBeNull();
  });

  it("marks the bot that is done, failed or stopped from its result line", async () => {
    const results: Message[] = [
      ...delegationMessages,
      { id: "res-2", role: "bot", kind: "activity", at: 8, from: { botId: "scout", name: "Scout", color: "blue" },
        tool: { name: "Scout - cancelled: stopped by you", ok: false }, roomRequest: { id: "node-s", phase: "result", requestId: "node-s", status: "cancelled" } },
    ];
    await draw(results);
    expect(rows().map(([bot, status]) => [bot, status])).toEqual([["quill", "done"], ["scout", "stopped"]]);
    expect(host.textContent).toContain("Scout: check 4 competitor sites, Stopped");
  });

  it("numbers rounds only inside a discussion: a decision closes one; no discussion, no round", async () => {
    const decided: Message[] = [
      ...delegationMessages.slice(0, 4),
      { id: "decide", role: "bot", kind: "text", at: 5.5, from: { botId: "pepper", name: "Pepper", color: "green" }, text: "We use headline 1.", decision: { discussionId: "d0", outcome: "decided" } },
      ...delegationMessages.slice(4),
    ];
    await draw(decided);
    expect([...host.querySelectorAll("[data-handoff-round]")].map((round) => round.textContent)).toEqual(["Round 1", "Round 1 of 3"]);
    const plain = { ...delegationRoom(), tasks: [{ ...delegationRoom().tasks![0]!, discussion: undefined }] };
    await draw(delegationMessages, plain);
    expect(host.querySelectorAll("[data-handoff-round]")).toHaveLength(0);
    expect(rows()).toHaveLength(2);
  });

  it("keeps a request line from before the fields as the plain line it was", async () => {
    const old: Message[] = [{ id: "legacy", role: "bot", kind: "text", at: 1, from: { botId: "pepper", name: "Pepper", color: "green" }, text: "@Quill write 3 headlines", roomRequest: { id: "n", phase: "request" } }];
    await draw(old);
    expect(host.querySelectorAll("[data-helper-row]")).toHaveLength(0);
    expect(host.textContent).toContain("write 3 headlines");
  });

  it("offers the lead's option card with its pills", async () => {
    await draw();
    const card = host.querySelector('[data-mid="pick"]')!;
    expect(card.textContent).toContain("Which headline should we use?");
    for (const pill of ["Use this one", "Ask for 3 more", "Something else"]) expect(card.textContent).toContain(pill);
  });

  it("draws two open edits of one member's turn as one card; Apply all answers exactly those", async () => {
    await draw();
    const cards = host.querySelectorAll("[data-turn-edits]");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.getAttribute("data-turn-edits")).toBe("scout-1");
    expect(cards[0]!.textContent).toContain("notes/competitors.md");
    expect(cards[0]!.textContent).toContain("notes/sources.md");
    expect(host.querySelector('[data-mid="edit-2"]')).toBeNull();
    await act(() => (host.querySelector("[data-turn-edits-apply-all]") as HTMLButtonElement).click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "answerTurn", threadId: "task-1", turnId: "scout-1", behavior: "allow", requestIds: ["r-1", "r-2"] });
  });
});
