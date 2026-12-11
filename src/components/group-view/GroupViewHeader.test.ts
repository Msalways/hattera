// @vitest-environment happy-dom
// QW-3: the room header keeps five controls (room name, lead, threads,
// members, more). Turn limit, who answers, models, share, export and the
// working folder live in the room setup sheet, which the room name opens.
// The cost chip's place is held before the first turn, so nothing moves when
// it appears. Heavy neighbours (sharing, calls, the folder card, the model
// list) are stubbed: each has its own tests.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, ConfigStatus, Group } from "@/state/store";
import * as stubbedStore from "@/state/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({ config: null as unknown, dispatch: vi.fn() }));
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ state: { config: fixture.config, bots: [], groups: [], instances: [], pendingQueued: {} }, dispatch: fixture.dispatch }),
}));
vi.mock("../GroupSharing", () => ({ GroupSharing: () => createElement("button", { type: "button", "data-stub": "share" }, "Share") }));
vi.mock("../GroupCallView", () => ({ GroupCallButton: () => createElement("button", { type: "button", "data-stub": "call" }, "Call") }));
vi.mock("../RoomModelOverrides", () => ({ RoomModelOverrides: () => createElement("div", { "data-stub": "models" }) }));
vi.mock("./RoomWorkingFolder", () => ({ RoomWorkingFolder: () => createElement("div", { "data-stub": "folder" }) }));

const { GroupViewHeader } = await import("./GroupViewHeader");

const bot = (id: string, name: string): Bot => ({
  avatarUrl: null, createdAt: 0, id, name, color: "green", threadId: `${id}-main`, title: "", description: "",
  notifications: true, unread: false, busy: false, messages: [], modelSelection: { instanceId: "engine-1", model: "m" },
}) as Bot;
const members = [bot("pepper", "Pepper"), bot("scout", "Scout")];
const room = (patch: Partial<Group> = {}): Group => ({
  working: false, id: "room-1", name: "Launch site", threadId: "thread-hero", memberIds: ["pepper", "scout"],
  defaultResponder: { kind: "member", botId: "pepper" }, bulletin: "", createdAt: 1, unread: false, messages: [],
  tasks: [{ threadId: "thread-main", title: "Room chat", createdAt: 1 }, { threadId: "thread-hero", title: "Hero section copy", createdAt: 2 }],
  ...patch,
}) as Group;

/** The sections every server's config answer carries (configStatus in
 * server/runtime.ts), at a new workspace's defaults (server/config.ts). */
const SERVER_SECTIONS = {
  composio: { configured: false, mode: "unavailable" },
  box: { configured: false },
  vps: { configured: false, sshAlias: "" },
  rooms: { turnTimeoutMinutes: 5 },
  localVm: { mode: "shared", maxInstances: 2, idleTimeoutMinutes: 480 },
} satisfies Partial<ConfigStatus>;
const config = (routingSpine: boolean) => ({ ...SERVER_SECTIONS, features: { routingSpine } }) as ConfigStatus;

let host: HTMLDivElement;
let root: Root;
const controller = { setFindOpen: vi.fn(), setMembersOpen: vi.fn(), setFolderOpen: vi.fn() };

function render(group: Group, extra: Record<string, unknown> = {}) {
  const s = {
    state: { config: fixture.config }, remoteClient: false, headerDragProps: {}, headerNoDragStyle: undefined, controlsShiftStyle: undefined,
    ...controller, findOpen: false, membersTriggerRef: { current: null }, members, setupPending: false,
    memberMauses: members.map((member) => createElement("span", { key: member.id }, member.name[0])), group, ...extra,
  };
  return act(async () => root.render(createElement(GroupViewHeader, { s: s as never })));
}

const controls = () => [...host.querySelectorAll("[data-roomhead-control]")].map((node) => node.getAttribute("data-roomhead-control"));
const sheet = () => document.body.querySelector<HTMLElement>("[data-testid='room-setup-sheet']");
const button = (scope: ParentNode, name: string) =>
  [...scope.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === name || node.getAttribute("aria-label") === name);

beforeEach(() => {
  fixture.config = config(false);
  fixture.dispatch.mockClear();
  Object.values(controller).forEach((fn) => fn.mockClear());
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("the room header", () => {
  it("has five controls and none of the moved ones", async () => {
    await render(room());
    expect(controls()).toEqual(["name", "threads", "lead", "members", "more"]);
    expect(host.querySelector("[data-testid='conversation-turn-limit']")).toBeNull();
    expect(host.querySelector("[aria-label='Default responder']")).toBeNull();
    expect(host.querySelector("[aria-label='Export conversation']")).toBeNull();
    expect(host.querySelector("[data-stub]")).toBeNull();
  });

  it("names the lead and the open thread", async () => {
    await render(room());
    expect(host.querySelector("[data-roomhead-control='lead']")?.textContent).toBe("Lead: Pepper");
    expect(host.querySelector("[data-roomhead-control='threads']")?.textContent).toContain("Hero section copy");
  });

  it("holds the cost chip's place before the first turn", async () => {
    await render(room());
    const slot = host.querySelector<HTMLElement>("[data-testid='group-usage-slot']");
    expect(slot).not.toBeNull();
    expect(slot!.className).toMatch(/min-w-/);
    expect(slot!.querySelector("[data-testid='group-usage-chip']")).toBeNull();
    await render(room({ usage: { input: 10, output: 5, costUsd: 0.01, turns: 1 } }));
    expect(host.querySelector("[data-testid='group-usage-slot'] [data-testid='group-usage-chip']")?.textContent).toBe("$0.01");
  });

  it("opens room setup from the room name, with every moved control", async () => {
    fixture.config = config(true);
    await render(room());
    expect(sheet()).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-roomhead-control='name']")!.click());
    const panel = sheet()!;
    expect(panel.getAttribute("role")).toBe("dialog");
    expect(panel.querySelector("[aria-label='Default responder']")).not.toBeNull();
    expect(panel.querySelector("[data-testid='conversation-turn-limit']")).not.toBeNull();
    expect(panel.querySelector("[data-stub='models']")).not.toBeNull();
    expect(panel.querySelector("[data-stub='folder']")).not.toBeNull();
    expect(panel.querySelector("[data-stub='share']")).not.toBeNull();
    expect(panel.querySelector("[data-stub='call']")).not.toBeNull();
    expect(panel.querySelector("[aria-label='Export conversation']")).not.toBeNull();
    await act(async () => button(panel, "Manage members")!.click());
    expect(controller.setMembersOpen).toHaveBeenCalledWith(true);
    expect(sheet()).toBeNull();
  });

  it("leaves models out of room setup while the routing spine is off", async () => {
    await render(room());
    await act(async () => host.querySelector<HTMLButtonElement>("[data-roomhead-control='lead']")!.click());
    expect(sheet()!.querySelector("[data-stub='models']")).toBeNull();
  });

  it("offers search and room setup under More", async () => {
    await render(room());
    await act(async () => host.querySelector<HTMLButtonElement>("[data-roomhead-control='more']")!.click());
    await act(async () => button(host, "Search in room")!.click());
    expect(controller.setFindOpen).toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-roomhead-control='more']")!.click());
    await act(async () => button(host, "Room setup")!.click());
    expect(sheet()).not.toBeNull();
  });

  it("fits one row on a phone: quiet parts step aside, the drawer button keeps its corner", async () => {
    // QW-4: at 390 px the header used to wrap into four rows and the drawer
    // button (App.tsx, absolute at left-3 top-3 below md) had no room left.
    await render(room());
    const header = host.firstElementChild as HTMLElement;
    expect(header.className.split(" ")).toEqual(expect.arrayContaining(["@container/roomhead", "pl-12", "md:pl-5"]));
    expect(host.querySelector("[data-roomhead-row]")!.className).not.toMatch(/flex-wrap/);
    const narrowHidden = (node: Element | null) => node?.className.split(" ").includes("@max-xl/roomhead:hidden");
    expect(narrowHidden(host.querySelector("[data-testid='group-usage-slot']"))).toBe(true);
    expect(narrowHidden(host.querySelector("[data-roomhead-control='lead']"))).toBe(true);
    expect(narrowHidden(host.querySelector("[data-new-task] span"))).toBe(true);
    // The room's name and the open thread stay, and can only truncate.
    expect(host.querySelector("[data-roomhead-control='name']")!.className).toMatch(/min-w-\[4\.5rem\]/);
    expect(host.querySelector("[data-roomhead-control='name'] .truncate")?.textContent).toBe("Launch site");
  });

  it("keeps a remote client's header to what it may use", async () => {
    await render(room(), { remoteClient: true });
    expect(controls()).toEqual(["name", "threads", "members", "more"]);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-roomhead-control='name']")!.click());
    const panel = sheet()!;
    expect(panel.querySelector("[aria-label='Default responder']")).toBeNull();
    expect(panel.querySelector("[data-stub='share']")).toBeNull();
    expect(panel.querySelector("[data-stub='folder']")).toBeNull();
    expect(panel.querySelector("[data-testid='conversation-turn-limit']")).not.toBeNull();
  });
});
