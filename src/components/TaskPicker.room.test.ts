// @vitest-environment happy-dom
// QW-9: a room offers one "New task", beside the thread picker and once in
// its menu. While task threads are on it opens a side sheet; Create and open
// makes the thread and opens it, so a started task is two clicks plus
// typing. While they are off (or on a remote client) it starts a plain
// thread at once. Requests go to an in-process fake of the routing API.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Group } from "@/state/store";
import { serveFakeApi } from "@/testing/fake-api";
import type { RoomThreadView } from "../../shared/routing";
import * as stubbedStore from "@/state/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), calls: [] as Array<{ path: string; method: string; body: unknown }> }));
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ state: { bots: [], groups: [], pendingQueued: {} }, dispatch: fixture.dispatch }),
}));

const created = (patch: Partial<RoomThreadView>): RoomThreadView => ({
  threadId: "thread-new", title: "", kind: "task", status: "open", card: null, cardVersion: 1, sliceId: null,
  createdBy: "owner", createdAt: 3, closedAt: null, closedBy: null, closeNote: null, recorded: true, ...patch,
});
serveFakeApi((path, method, body) => {
  fixture.calls.push({ path, method, body });
  if (method === "POST" && path === "/api/routing/rooms/room-1/threads") return { thread: created({ title: body.title, kind: body.kind, card: body.card }) };
  throw new Error(`unexpected ${method} ${path}`);
});

const { GroupTaskPicker } = await import("./TaskPicker");

const room = (taskThreads: boolean): Group => ({
  working: false, id: "room-1", name: "Launch site", threadId: "thread-main", memberIds: [], defaultResponder: { kind: "everyone" },
  bulletin: "", createdAt: 1, unread: false, messages: [],
  tasks: [{ threadId: "thread-main", title: "Room chat", createdAt: 1, ...(taskThreads ? { kind: "overview" as const, status: "open" as const, hasCard: false, cardVersion: 0 } : {}) }],
}) as Group;

let host: HTMLDivElement;
let root: Root;
let clicks = 0;

beforeEach(() => {
  fixture.dispatch.mockClear();
  fixture.calls.length = 0;
  clicks = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const sheet = () => document.body.querySelector<HTMLElement>("[data-testid='new-task-sheet']");
const click = (node: HTMLElement | null | undefined) => {
  clicks += 1;
  return act(async () => node!.click());
};
const byText = (scope: ParentNode, text: string) => [...scope.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === text);
const type = (node: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
  const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(node, value);
  node.dispatchEvent(new Event("input", { bubbles: true }));
});
const field = (label: string) => [...sheet()!.querySelectorAll("label")].find((node) => node.textContent?.startsWith(label))!.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea")!;

describe("the room header's thread picker", () => {
  // A button sizes to its content: capped at 260px only, a long thread title
  // overflowed the narrow header slot and widened the page past a 390px phone
  // (scripts/verify-collaboration-ui.ts measures the real layout in CI).
  it("is capped by its header slot as well as by 260px, so a long title truncates", async () => {
    await act(async () => root.render(createElement(GroupTaskPicker, { group: room(true) })));
    const picker = host.querySelector<HTMLButtonElement>("[data-roomhead-control='threads']")!;
    expect(picker.className.split(/\s+/)).toContain("max-w-[min(260px,100%)]");
    expect(picker.querySelector("span")?.className).toContain("truncate");
  });
});

describe("New task in a room", () => {
  it("offers one New task in the thread menu", async () => {
    await act(async () => root.render(createElement(GroupTaskPicker, { group: room(true) })));
    await act(async () => host.querySelector<HTMLButtonElement>("[data-roomhead-control='threads']")!.click());
    const labels = [...host.querySelectorAll("button")].map((node) => node.textContent?.trim());
    expect(labels.filter((label) => label === "New task")).toHaveLength(2); // beside the picker, and in its menu
    expect(labels).not.toContain("New thread");
    expect(labels).not.toContain("New task thread");
  });

  it("starts a task in two clicks plus typing, and opens it", async () => {
    await act(async () => root.render(createElement(GroupTaskPicker, { group: room(true) })));
    await click(host.querySelector<HTMLButtonElement>("[data-new-task]"));
    expect(sheet()?.getAttribute("role")).toBe("dialog");
    await type(field("Task name"), "Hero section copy");
    await type(field("What should the team do?"), "Write three headline options");
    await type(field("Done when"), "You pick one");
    await click(byText(sheet()!, "Create and open"));
    expect(clicks).toBe(2);
    expect(fixture.calls).toEqual([{ path: "/api/routing/rooms/room-1/threads", method: "POST", body: {
      kind: "task", title: "Hero section copy", card: { brief: "Write three headline options", doneCheck: "You pick one", openQuestions: [] },
    } }]);
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "switchGroupTask", groupId: "room-1", threadId: "thread-new" });
    expect(sheet()).toBeNull();
  });

  it("keeps a plain thread one step away in the sheet", async () => {
    await act(async () => root.render(createElement(GroupTaskPicker, { group: room(true) })));
    await click(host.querySelector<HTMLButtonElement>("[data-new-task]"));
    await click(byText(sheet()!, "Start a plain thread instead"));
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "newGroupTask", groupId: "room-1" });
    expect(fixture.calls).toEqual([]);
    expect(sheet()).toBeNull();
  });

  it("starts a plain thread at once while task threads are off", async () => {
    await act(async () => root.render(createElement(GroupTaskPicker, { group: room(false) })));
    const button = host.querySelector<HTMLButtonElement>("[data-new-task]")!;
    expect(button.textContent?.trim()).toBe("New thread");
    await click(button);
    expect(sheet()).toBeNull();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "newGroupTask", groupId: "room-1" });
  });
});
