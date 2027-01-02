// @vitest-environment happy-dom
// A message Hattera wrote between bots, drawn: one plain line in the lead's
// chat and in a room, the whole text one click away and unchanged, and every
// other message drawn as before. The lines are internal-message.test.ts's.
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { Message } from "@/state/store";
import * as stubbedStore from "@/state/store";
import { delegationRoom, roomMembers } from "@/testing/room-delegation-fixture";

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  const { roomMembers: bots } = await import("@/testing/room-delegation-fixture");
  return { ...original, useStore: () => ({ state: { ...original.initialState, bots }, dispatch: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() }) };
});
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { Transcript } = await import("./group-view/Transcript");
const { Bubble } = await import("./chat-view/Bubble");
const { ActivityChip } = await import("./chat-view/TranscriptRows");
const { FailedTurnRow } = await import("./chat-view/FailedRows");
const { ChatRowsContext } = await import("./chat-view/rows");
const { ReplyQuote } = await import("./ReplyQuote");
const { preview } = await import("./sidebar/shared");
const { activityPreview } = await import("@/lib/failed-turn");

const RUN = "01MB8HAAAAAAAAAAAAAAAAAAAA";
const scout = { botId: "scout", name: "Scout", color: "blue" } as const;
const blocked = [
  `Review blocked: 1 blocking finding(s) open on run ${RUN}. You decide: redo with previous_run ${RUN}.`,
  `[review chain ${RUN}] state blocked · risk normal`,
  "findings:",
  "- [f1] round 1 blocking, open: Two shops have last year's price.",
].join("\n");
const LINE = "Scout's work did not pass the check: Two shops have last year's price.";
const said = (text: string, patch: Partial<Message> = {}): Message => ({ id: "m1", role: "bot", kind: "text", at: 1, from: scout, text, ...patch });
const report = said(`@Scout replied to the delegated task:\n\n${blocked}`);
const row = (name: string): Message => ({ id: "r1", role: "bot", kind: "activity", at: 1, from: scout, tool: { name, ok: false } });

let root: Root;
let host: HTMLDivElement;
const chat = (view: ReactElement, focusMessage: unknown = null) => act(() => root.render(createElement(ChatRowsContext.Provider, {
  value: { botId: "pepper", threadId: "t1", botName: "Pepper", busy: false, bots: roomMembers, mentionPeers: roomMembers, focus: focusMessage, dispatch: vi.fn(), onBranch: vi.fn() } as never,
}, view)));
const bubble = (message: Message) => createElement(Bubble, {
  message, editing: false, pinned: false, onStartEdit: vi.fn(), onCancelEdit: vi.fn(), onSubmitEdit: vi.fn(), onReply: vi.fn(),
} as never);
const room = (messages: Message[]) => act(() => root.render(createElement(Transcript, {
  group: delegationRoom(messages), members: roomMembers, locale: "en", messages, transcript: messages, onReply: () => {},
})));
const line = () => host.querySelector<HTMLDetailsElement>("[data-internal-message]");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe.each([
  ["the lead's chat", (message: Message) => chat(bubble(message))],
  ["a room or the two bots' own channel", (message: Message) => room([message])],
])("a report in %s", (_place, draw) => {
  it("is one readable line, closed, with the whole text inside", async () => {
    await draw(report);
    expect(line()!.open).toBe(false);
    expect(line()!.querySelector("summary")!.textContent).toBe(LINE);
    const whole = line()!.querySelector("summary + div")!.textContent!;
    for (const part of [`run ${RUN}`, "state blocked", "[f1] round 1 blocking, open"]) expect(whole).toContain(part);
    // nothing of it is drawn outside the closed part
    line()!.querySelector("summary + div")!.remove();
    expect(host.textContent).not.toContain(RUN);
  });

  it("leaves a bot's own words as they are", async () => {
    await draw(said("The prices are in prices.csv."));
    expect(line()).toBeNull();
    expect(host.textContent).toContain("The prices are in prices.csv.");
  });
});

describe("rows", () => {
  const stopped = `Cancelled run ${RUN}, and with it 2 more: not needed any more`;
  it.each([
    ["the lead's chat", () => chat(createElement(ActivityChip, { message: row(stopped) }))],
    ["a room", () => room([row(stopped)])],
  ])("a stopped job in %s", async (_place, draw) => {
    await draw();
    expect(line()!.querySelector("summary")!.textContent).toBe("3 jobs were stopped: not needed any more");
    expect(line()!.querySelector("summary + div")!.textContent).toBe(stopped);
  });

  it("a job that took its own thread keeps the chip that opens it", async () => {
    await chat(createElement(ActivityChip, { message: { ...row(`Scout took run ${RUN} on its own thread`), threadRef: { botId: "scout", threadId: "t2", title: "Prices" } } }));
    expect(host.querySelector("button")!.textContent).toContain("Scout took the job");
    expect(host.textContent).not.toContain(RUN);
  });

  it("a job that never started: the line, with the stored text under Details", async () => {
    const tool = { name: `error: Delegated run ${RUN} never started: no free slot in a day`, ok: false };
    await chat(createElement(FailedTurnRow, { tool, engine: undefined }));
    expect(host.textContent).toContain("A job never started: no free slot in a day");
    expect(host.querySelector("details")!.textContent).toContain(RUN);
  });
});

describe("where a message is quoted", () => {
  it("the sidebar and a reply quote say the same line", async () => {
    expect(preview({ ...roomMembers[0]!, busy: false, messages: [report] }, [report], [])).toContain(LINE);
    expect(activityPreview({ name: `Cancelled run ${RUN}: done by hand`, ok: false }, undefined)).toBe("A job was stopped: done by hand");
    await act(() => root.render(createElement(ReplyQuote, { message: report, name: "Scout" } as never)));
    expect(host.textContent).toContain("Scout's work did not pass the check");
    expect(host.textContent).not.toContain(RUN);
  });
});
