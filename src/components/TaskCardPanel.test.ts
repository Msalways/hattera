// @vitest-environment happy-dom
// 1b-01: the task card above a room thread's messages, and the collapsed
// Closed list. The card panel reads the room's threads and renders the
// shown thread's card; editing it sends the new card. The closed list hides
// closed threads until the owner expands it. Every request goes to an
// in-process fake of the routing API.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { serveFakeApi } from "@/testing/fake-api";
import type { RoomThreadsResponse, RoomThreadView } from "../../shared/routing";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const server = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; method: string; body: unknown }>,
  handle: (_path: string, _method: string, _body: any): unknown => ({}),
}));

serveFakeApi((path, method, body) => {
  server.calls.push({ path, method, body });
  return server.handle(path, method, body);
});

const { ClosedThreadList, TaskCardPanel, roomThreadFields } = await import("./TaskCardPanel");

const CARD = { brief: "Add the export button", doneCheck: "pnpm test passes", openQuestions: ["Which formats?"] };
const thread = (patch: Partial<RoomThreadView> = {}): RoomThreadView => ({
  threadId: "thread-t", title: "Export", kind: "task", status: "open", card: CARD, cardVersion: 1, sliceId: null,
  createdBy: "owner", createdAt: 1, closedAt: null, closedBy: null, closeNote: null, recorded: true, ...patch,
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  server.calls.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("roomThreadFields", () => {
  it("reads the fields only when the server sent a kind", () => {
    expect(roomThreadFields({ threadId: "t", title: "x", createdAt: 1 })).toBeNull();
    expect(roomThreadFields({ threadId: "t", title: "x", createdAt: 1, kind: "task", status: "closed", hasCard: true, cardVersion: 3 })).toEqual({ kind: "task", status: "closed", hasCard: true, cardVersion: 3 });
  });
});

describe("TaskCardPanel", () => {
  it("renders the shown thread's card and saves an edit", async () => {
    let current = thread();
    server.handle = (path, method, body) => {
      if (method === "GET") return { groupId: "room-1", threads: [thread({ threadId: "thread-o", kind: "overview", card: null }), current] } satisfies RoomThreadsResponse;
      if (method === "PATCH" && path === "/api/routing/rooms/room-1/threads/thread-t") {
        current = thread({ card: body.card, cardVersion: 2 });
        return { thread: current };
      }
      throw new Error(`unexpected ${method} ${path}`);
    };
    await act(async () => root.render(createElement(TaskCardPanel, { groupId: "room-1", threadId: "thread-t", fields: { kind: "task", status: "open", hasCard: true, cardVersion: 1 } })));
    const panel = host.querySelector("[data-task-card='thread-t']")!;
    expect(panel.querySelector("[data-thread-kind='task']")?.textContent).toBe("Task");
    expect(panel.textContent).toContain("Add the export button");
    expect(panel.textContent).toContain("pnpm test passes");
    expect(panel.textContent).toContain("Which formats?");

    const edit = [...panel.querySelectorAll("button")].find((button) => button.textContent === "Edit card")!;
    await act(async () => edit.click());
    const brief = panel.querySelector("textarea")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(brief, "Add the CSV export button");
      brief.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const save = [...panel.querySelectorAll("button")].find((button) => button.textContent === "Save card")!;
    await act(async () => save.click());
    expect(server.calls.at(-1)).toEqual({ path: "/api/routing/rooms/room-1/threads/thread-t", method: "PATCH", body: { card: { ...CARD, brief: "Add the CSV export button" } } });
    expect(panel.textContent).toContain("Add the CSV export button");
  });

  it("offers Reopen on a closed thread", async () => {
    server.handle = (_path, method) => (method === "GET" ? { groupId: "room-1", threads: [thread({ status: "closed", closedAt: 2 })] } : { thread: thread() });
    await act(async () => root.render(createElement(TaskCardPanel, { groupId: "room-1", threadId: "thread-t", fields: { kind: "task", status: "closed", hasCard: true, cardVersion: 1 } })));
    const reopen = [...host.querySelectorAll("button")].find((button) => button.textContent === "Reopen")!;
    await act(async () => reopen.click());
    expect(server.calls.at(-1)).toMatchObject({ path: "/api/routing/rooms/room-1/threads/thread-t/reopen", method: "POST" });
  });
});

describe("Mark done (UI-31)", () => {
  const fields = { kind: "task" as const, status: "open" as const, hasCard: true, cardVersion: 1 };
  const markDone = () => host.querySelector<HTMLButtonElement>("[data-mark-done]");

  it("appears only when the done check is met, and closes the thread", async () => {
    server.handle = (path, method) => {
      if (method === "GET") return { groupId: "room-1", threads: [thread()] } satisfies RoomThreadsResponse;
      if (method === "POST" && path === "/api/routing/rooms/room-1/threads/thread-t/close") return { thread: thread({ status: "closed", closedAt: 3 }) };
      throw new Error(`unexpected ${method} ${path}`);
    };
    await act(async () => root.render(createElement(TaskCardPanel, { groupId: "room-1", threadId: "thread-t", fields })));
    expect(markDone()).toBeNull();
    await act(async () => root.render(createElement(TaskCardPanel, { groupId: "room-1", threadId: "thread-t", fields, doneMet: true })));
    expect(markDone()?.textContent).toBe("Mark done");
    await act(async () => markDone()!.click());
    expect(server.calls.at(-1)).toEqual({ path: "/api/routing/rooms/room-1/threads/thread-t/close", method: "POST", body: {} });
  });

  it("is not offered on a closed thread", async () => {
    server.handle = () => ({ groupId: "room-1", threads: [thread({ status: "closed", closedAt: 2 })] });
    await act(async () => root.render(createElement(TaskCardPanel, { groupId: "room-1", threadId: "thread-t", fields: { ...fields, status: "closed" }, doneMet: true })));
    expect(markDone()).toBeNull();
  });
});

describe("the discussion line (1b-05)", () => {
  const discussion = { discussionId: "d-1", status: "open" as const, roundsUsed: 3, budget: 3 };

  it("reads the discussion from the wire task, and none when the task has none", () => {
    const task = { threadId: "t", title: "x", createdAt: 1, kind: "task" as const, status: "open" as const, hasCard: true, cardVersion: 1 };
    expect(roomThreadFields({ ...task, discussion })).toMatchObject({ discussion });
    expect(roomThreadFields(task)).not.toHaveProperty("discussion");
  });

  it("shows the round and the owner's grant, and sends the grant", async () => {
    server.handle = (path, method) => {
      if (method === "GET") return { groupId: "room-1", threads: [thread()] } satisfies RoomThreadsResponse;
      if (method === "POST" && path === "/api/routing/rooms/room-1/threads/thread-t/discussion/grant") return { discussion: { ...discussion, budget: 6 } };
      throw new Error(`unexpected ${method} ${path}`);
    };
    await act(async () => root.render(createElement(TaskCardPanel, { groupId: "room-1", threadId: "thread-t",
      fields: { kind: "task", status: "open", hasCard: true, cardVersion: 1, discussion: { ...discussion, status: "waiting_owner" } } })));
    const line = host.querySelector("[data-discussion='d-1']")!;
    expect(line.querySelector("[data-discussion-round]")?.textContent).toBe("Round 3 of 3");
    expect(line.textContent).toContain("The lead is waiting for your answer");
    const grant = [...line.querySelectorAll("button")].find((button) => button.textContent === "Grant 3 more rounds")!;
    await act(async () => grant.click());
    expect(server.calls.at(-1)).toEqual({ path: "/api/routing/rooms/room-1/threads/thread-t/discussion/grant", method: "POST", body: undefined });
  });

  it("shows no discussion line without a discussion", async () => {
    server.handle = () => ({ groupId: "room-1", threads: [thread()] });
    await act(async () => root.render(createElement(TaskCardPanel, { groupId: "room-1", threadId: "thread-t", fields: { kind: "task", status: "open", hasCard: true, cardVersion: 1 } })));
    expect(host.querySelector("[data-discussion]")).toBeNull();
  });
});

describe("ClosedThreadList", () => {
  it("hides closed threads until expanded", async () => {
    const onSwitch = vi.fn();
    const tasks = [{ threadId: "thread-c", title: "Old task", kind: "task" as const }, { threadId: "thread-d", title: "Old question", kind: "question" as const }];
    await act(async () => root.render(createElement(ClosedThreadList, { tasks, activeThreadId: "thread-a", onSwitch })));
    const toggle = host.querySelector<HTMLButtonElement>("[data-closed-threads] button")!;
    expect(toggle.textContent).toBe("Closed (2)");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector("[data-closed-thread]")).toBeNull();
    await act(async () => toggle.click());
    expect([...host.querySelectorAll("[data-closed-thread]")].map((row) => row.textContent)).toEqual(["Old taskTask", "Old questionQuestion"]);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-closed-thread='thread-c']")!.click());
    expect(onSwitch).toHaveBeenCalledWith("thread-c");
  });

  it("renders nothing with no closed threads", async () => {
    await act(async () => root.render(createElement(ClosedThreadList, { tasks: [], activeThreadId: "thread-a", onSwitch: () => {} })));
    expect(host.innerHTML).toBe("");
  });
});
