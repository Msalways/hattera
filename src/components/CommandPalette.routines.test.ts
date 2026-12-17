// @vitest-environment happy-dom
// UI-54: the palette finds routines (by name, by their bot, or by typing
// "routine") and opens the one picked; "compact" compacts the open chat, as
// /compact does, and is not offered while its turn runs.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serveFakeApi } from "@/testing/fake-api";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), busy: false, calls: [] as Array<{ path: string; method: string; body: unknown }> }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  const routine = (id: string, name: string, botId: string, enabled = true) => ({ id, name, botId, enabled, prompt: "", target: "bot", runOn: "host", schedule: { type: "daily", time: "08:00" }, durationMinutes: 30 });
  return { ...original, useStore: () => ({
    state: {
      ...original.initialState,
      bots: [{ id: "pepper", name: "Pepper", title: "", threadId: "pepper-main", busy: fixture.busy }, { id: "scout", name: "Scout", title: "", threadId: "scout-main" }],
      groups: [], selectedId: "pepper", activeView: "chat",
      routines: [routine("r-brief", "Morning brief", "pepper"), routine("r-prices", "Check prices", "scout", false)],
    },
    dispatch: fixture.dispatch,
  }) };
});
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => false }));
serveFakeApi((path, method, body) => {
  fixture.calls.push({ path, method, body });
  if (path.startsWith("/api/search")) return { hits: [] };
  if (method === "POST" && path === "/api/bots/pepper/compact") return { ok: true, threadId: body.threadId };
  throw new Error(`unexpected ${method} ${path}`);
});

const { CommandPalette, openCommandPalette } = await import("./CommandPalette");
const { rankRoutines } = await import("@/lib/palette-rank");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  fixture.dispatch.mockClear();
  fixture.calls.length = 0;
  fixture.busy = false;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(CommandPalette)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const rows = () => [...host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].map((row) => row.textContent ?? "");
const row = (text: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((node) => node.textContent?.startsWith(text))!;
const type = (text: string) => act(async () => {
  const input = host.querySelector<HTMLInputElement>("input")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});

describe("routines in the palette", () => {
  it("'routine' finds every routine, and picking one opens it", async () => {
    await act(async () => openCommandPalette());
    await type("routine");
    expect(host.textContent).toContain("Routines");
    expect(rows()).toContain("Morning briefPepper");
    expect(rows()).toContain("Check pricesScout · Paused");
    await act(async () => row("Morning brief").click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "showRoutines", view: "list", routineId: "r-brief" });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it("finds a routine by its name and by its bot, and none on an empty query", () => {
    const routines = [{ id: "a", name: "Morning brief", botId: "pepper" }, { id: "b", name: "Check prices", botId: "scout" }];
    const context = { botName: (id: string) => ({ pepper: "Pepper", scout: "Scout" })[id], word: "routine" };
    expect(rankRoutines(routines, "brief", context).map((routine) => routine.id)).toEqual(["a"]);
    expect(rankRoutines(routines, "scout", context).map((routine) => routine.id)).toEqual(["b"]);
    expect(rankRoutines(routines, "rout", context).map((routine) => routine.id)).toEqual(["a", "b"]);
    expect(rankRoutines(routines, "my routines", context).map((routine) => routine.id)).toEqual(["a", "b"]);
    expect(rankRoutines(routines, "", context)).toEqual([]);
    expect(rankRoutines(routines, "zebra", context)).toEqual([]);
  });

  it("does not list routines before anything is typed", async () => {
    await act(async () => openCommandPalette());
    expect(rows().some((label) => label.startsWith("Morning brief"))).toBe(false);
  });
});

describe("Compact in the palette", () => {
  it("'compact' compacts the open chat", async () => {
    await act(async () => openCommandPalette());
    await type("compact");
    expect(rows()).toEqual(["Compact this chat"]);
    await act(async () => row("Compact this chat").click());
    expect(fixture.calls).toContainEqual({ path: "/api/bots/pepper/compact", method: "POST", body: { threadId: "pepper-main" } });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it("is not offered while the open chat's turn runs", async () => {
    fixture.busy = true;
    await act(async () => root.render(createElement(CommandPalette)));
    await act(async () => openCommandPalette());
    await type("compact");
    expect(rows()).toEqual([]);
  });
});
