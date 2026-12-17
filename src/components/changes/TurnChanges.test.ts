// @vitest-environment happy-dom
// UI-15: Changes in this turn. The summary row counts what the turn still
// keeps; Undo all and Redo all call the checked routes and say a refusal in
// words; Review all opens the Changes tab in Code mode and an inline list in
// Personal, with View, Undo and Redo per file. Only fetch is substituted.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChangesTurn } from "../../../shared/api/changes";
import type { WorkMode } from "../../../shared/shows-in";
import { BotEditorStore, initialState, type useStore } from "@/state/store";
import { turnSummaryAnchors } from "@/lib/turn-summary";
import { TurnChanges } from "./TurnChanges";

let root: Root;
let host: HTMLDivElement;
const network = vi.fn<typeof fetch>();
const dispatch = vi.fn();
const reload = vi.fn();
const file = (path: string, added: number, removed: number) => ({ path, status: "changed" as const, added, removed, binary: false, undoable: true });
const turn = (undone: string[] = []): ChangesTurn => ({
  turnId: "turn-1", at: 1_000, undone,
  files: [file("src/total.ts", 8, 3), file("src/total.test.ts", 3, 1), file("README.md", 1, 0)],
});
const settle = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 20)); }); };
const button = (label: string, scope: ParentNode = host) => [...scope.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLButtonElement | undefined;
const posts = () => network.mock.calls.filter(([, init]) => init?.method === "POST").map(([url, init]) => [String(url), String(init?.body)]);

function mount(value: ChangesTurn, mode: WorkMode = "personal") {
  const store = { state: initialState, dispatch } as unknown as ReturnType<typeof useStore>;
  return act(() => root.render(createElement(BotEditorStore, { value: store, children: createElement(TurnChanges, { turn: value, botId: "pepper", threadId: "t1", mode, reload }) })));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", network);
  network.mockReset();
  dispatch.mockReset();
  reload.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("Changes in this turn", () => {
  it("sums what the turn keeps, with Review all and Undo all", async () => {
    await mount(turn());
    const row = host.querySelector("[data-turn-changes]")!;
    expect(row.textContent).toContain("Changes in this turn+12 -4");
    expect(button("Review all")).toBeDefined();
    expect(button("Undo all")).toBeDefined();
    expect(button("Redo all")).toBeUndefined();
  });

  it("after Undo all says no changes are kept and offers Redo all only", async () => {
    await mount(turn(["src/total.ts", "src/total.test.ts", "README.md"]));
    expect(host.querySelector("[data-turn-changes]")!.textContent).toContain("No changes kept in this turn");
    expect(host.querySelector("[data-turn-changes]")!.getAttribute("data-kept")).toBe("0");
    expect(button("Undo all")).toBeUndefined();
    expect(button("Redo all")).toBeDefined();
  });

  it("with one file undone counts the rest and offers both", async () => {
    await mount(turn(["src/total.ts"]));
    expect(host.querySelector("[data-turn-changes]")!.textContent).toContain("+4 -1");
    expect(button("Undo all")).toBeDefined();
    expect(button("Redo all")).toBeDefined();
  });

  it("Undo all and Redo all call the turn's routes, say what happened and reload", async () => {
    network.mockImplementation(async () => new Response(JSON.stringify({ restored: ["src/total.ts", "src/total.test.ts", "README.md"] })));
    await mount(turn());
    await act(() => button("Undo all")!.click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector('[role="status"]')?.textContent).toBe("Undid the changes to 3 files."); });
    expect(reload).toHaveBeenCalledTimes(1);
    await mount(turn(["src/total.ts", "src/total.test.ts", "README.md"]));
    await act(() => button("Redo all")!.click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector('[role="status"]')?.textContent).toBe("Redid the changes to 3 files."); });
    expect(posts()).toEqual([["/api/threads/t1/changes/turn-1/undo", "{}"], ["/api/threads/t1/changes/turn-1/redo", "{}"]]);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("says a refusal in words: changed since, and a turn no longer kept", async () => {
    network.mockImplementationOnce(async () => new Response(JSON.stringify({ error: "changed since; open in Changes", code: "changed_since", changed: ["README.md"] }), { status: 409 }));
    await mount(turn());
    await act(() => button("Undo all")!.click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector('[role="alert"]')?.textContent).toBe("Changed since that turn, so nothing was undone. Check the newer changes in Changes first."); });
    network.mockImplementationOnce(async () => new Response(JSON.stringify({ error: "changed since; open in Changes", code: "changed_since", changed: ["README.md"] }), { status: 409 }));
    await mount(turn(["README.md"]));
    await act(() => button("Redo all")!.click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector('[role="alert"]')?.textContent).toBe("Changed since the undo, so nothing was redone."); });
    network.mockImplementationOnce(async () => new Response(JSON.stringify({ error: "gone", code: "turn_gone" }), { status: 404 }));
    await act(() => button("Undo all")!.click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector('[role="alert"]')?.textContent).toBe("That turn's changes are no longer kept, so it can't be undone."); });
  });

  it("Review all opens the Changes tab in Code mode, with no inline list", async () => {
    await mount(turn(), "code");
    await act(() => button("Review all")!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "togglePanel", open: true, tab: "changes" });
    expect(host.querySelector("[data-turn-review-list]")).toBeNull();
  });

  it("Review all in Personal lists the files inline, each with View, Undo or Redo", async () => {
    network.mockImplementation(async (url, init) => {
      if (String(url).includes("/diff")) return new Response(JSON.stringify({ path: "src/total.ts", diff: "@@ -1 +1 @@\n-a\n+b\n", truncated: false, binary: false }));
      const body = JSON.parse(String(init?.body)) as { path: string };
      return new Response(JSON.stringify({ restored: [body.path] }));
    });
    await mount(turn(["README.md"]));
    await act(() => button("Review all")!.click());
    expect(dispatch).not.toHaveBeenCalled();
    const list = host.querySelector("[data-turn-review-list]")!;
    expect([...list.querySelectorAll("[data-turn-file]")].map((row) => row.getAttribute("data-turn-file"))).toEqual(["src/total.ts", "src/total.test.ts", "README.md"]);
    const readme = list.querySelector('[data-turn-file="README.md"]')!;
    expect(readme.textContent).toContain("undone");
    expect(readme.querySelector("[data-turn-file-redo]")).not.toBeNull();
    expect(readme.querySelector("[data-turn-file-undo]")).toBeNull();
    const total = list.querySelector('[data-turn-file="src/total.ts"]')!;
    expect(total.textContent).toContain("+8 -3");
    await act(() => button("View", total)!.click());
    await vi.waitFor(async () => { await settle(); expect(total.querySelector("[data-changes-diff]")).not.toBeNull(); });
    expect(String(network.mock.calls[0]![0])).toBe("/api/threads/t1/changes/turn-1/diff?path=src%2Ftotal.ts");
    await act(() => (total.querySelector("[data-turn-file-undo]") as HTMLButtonElement).click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector('[role="status"]')?.textContent).toBe("Undid the changes to src/total.ts."); });
    await act(() => (readme.querySelector("[data-turn-file-redo]") as HTMLButtonElement).click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector('[role="status"]')?.textContent).toBe("Redid the changes to README.md."); });
    expect(posts()).toEqual([["/api/threads/t1/changes/turn-1/undo", '{"path":"src/total.ts"}'], ["/api/threads/t1/changes/turn-1/redo", '{"path":"README.md"}']]);
    await act(() => button("Hide")!.click());
    expect(host.querySelector("[data-turn-review-list]")).toBeNull();
  });
});

describe("where the summary goes", () => {
  it("after the last message on screen of each kept turn, none for a turn off screen", () => {
    const a = turn();
    const b = { ...turn(), turnId: "turn-2" };
    const gone = { ...turn(), turnId: "turn-0" };
    const messages = [
      { id: "u1" }, { id: "m1", turnId: "turn-1" }, { id: "m2", turnId: "turn-1" },
      { id: "u2" }, { id: "m3", turnId: "turn-2" }, { id: "x", turnId: "other" },
    ];
    expect([...turnSummaryAnchors(messages, [b, a, gone])]).toEqual([["m2", a], ["m3", b]]);
  });
});
