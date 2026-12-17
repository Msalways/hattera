// @vitest-environment happy-dom
// SV-04: the Changes tab. Turns newest first with +n -m per file, a file's
// diff on click, Undo with a confirmation that restores or says it changed
// since, Redo for undone files (UI-15), and an edit line's View landing on its file. Only fetch is substituted.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChangesResponse } from "../../../shared/api/changes";
import { changedFileFor, type ChangesState } from "@/state/changes";
import { BotEditorStore, initialState, type AppState, type Bot, type useStore } from "@/state/store";
import { ChangesTab, lineCommentText, numberDiffLines } from "./ChangesTab";
import { getDraft } from "@/lib/drafts";

let root: Root;
let host: HTMLDivElement;
const network = vi.fn<typeof fetch>();
const bot = { id: "pepper", threadId: "t1", name: "Pepper", messages: [], modelSelection: { instanceId: "x", model: "m" } } as unknown as Bot;
const file = (path: string, added = 1, removed = 1) => ({ path, status: "changed" as const, added, removed, binary: false, undoable: true });
const tracked: ChangesResponse = {
  tracked: true, folder: "/Users/me/shop",
  turns: [
    { turnId: "turn-2", at: 2_000, files: [file("src/total.ts", 1, 1), { ...file("logo.png", 0, 0), status: "added", binary: true }], undone: [] },
    { turnId: "turn-1", at: 1_000, files: [file("README.md", 3, 0)], undone: [] },
  ],
};
const settle = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 20)); }); };
const reload = vi.fn();

const dispatch = vi.fn();

function mount(state: ChangesState, app: Partial<AppState> = {}) {
  const value = { state: { ...initialState, ...app }, dispatch } as unknown as ReturnType<typeof useStore>;
  return act(() => root.render(createElement(BotEditorStore, { value, children: createElement(ChangesTab, { bot, state, reload }) })));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", network);
  network.mockReset();
  reload.mockReset();
  dispatch.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("Changes tab", () => {
  it("says why a thread without a project folder has none", async () => {
    await mount({ status: "ready", changes: { tracked: false, reason: "no_project_folder", turns: [] } });
    expect(host.textContent).toContain("Pepper works in its own private folder in this chat");
  });

  it("lists turns newest first, each file with +n -m, and shows a file's diff on click", async () => {
    network.mockImplementation(async () => new Response(JSON.stringify({ path: "src/total.ts", diff: "diff --git a/src/total.ts b/src/total.ts\n@@ -1 +1 @@\n-a\n+b\n", truncated: false, binary: false })));
    await mount({ status: "ready", changes: tracked });
    expect([...host.querySelectorAll("[data-changes-turn]")].map((turn) => turn.getAttribute("data-changes-turn"))).toEqual(["turn-2", "turn-1"]);
    const row = host.querySelector('[data-changes-file="src/total.ts"]')!;
    expect(row.textContent).toContain("+1 -1");
    expect(host.querySelector('[data-changes-file="logo.png"]')!.textContent).toContain("binary");
    await act(() => (row.querySelector("button") as HTMLButtonElement).click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector("[data-changes-diff]")).not.toBeNull(); });
    expect(network.mock.calls.map(([url]) => String(url))).toContain("/api/threads/t1/changes/turn-2/diff?path=src%2Ftotal.ts");
    const lines = [...host.querySelectorAll("[data-changes-diff] span")].map((line) => [line.textContent, line.className.includes("bg-success/10") ? "+" : line.className.includes("bg-danger/10") ? "-" : " "]);
    expect(lines).toEqual([["@@ -1 +1 @@", " "], ["-a", "-"], ["+b", "+"]]);
  });

  it("K5: numbers diff lines by file line, the old file's for a removed one", () => {
    expect(numberDiffLines(["@@ -3,3 +3,4 @@", " a", "-b", "+c", "+d", " e"])).toEqual([
      { text: "@@ -3,3 +3,4 @@" }, { text: " a", line: 3 }, { text: "-b", line: 4 }, { text: "+c", line: 4 }, { text: "+d", line: 5 }, { text: " e", line: 6 },
    ]);
    expect(lineCommentText("src/total.ts", { text: "+b", line: 1 }, " keep the old name ")).toBe("src/total.ts, line 1:\n> +b\nkeep the old name");
  });

  it("K5: a comment on a diff line goes to this chat's message box with the line", async () => {
    network.mockImplementation(async () => new Response(JSON.stringify({ path: "src/total.ts", diff: "@@ -1 +1 @@\n-a\n+b\n", truncated: false, binary: false })));
    await mount({ status: "ready", changes: tracked });
    await act(() => (host.querySelector('[data-changes-file="src/total.ts"] button') as HTMLButtonElement).click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector("[data-line-comment]")).not.toBeNull(); });
    const plus = [...host.querySelectorAll<HTMLButtonElement>("[data-line-comment]")].find((button) => button.getAttribute("aria-label") === "Comment on line 1" && button.parentElement!.textContent === "+b")!;
    await act(() => plus.click());
    const box = host.querySelector<HTMLTextAreaElement>("[data-line-comment-box] textarea")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(box, "rename it back");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })));
    expect(getDraft(localStorage, "bot:pepper:t1")).toContain("src/total.ts, line 1:\n> +b\nrename it back");
    expect(host.querySelector("[data-line-comment-box]")).toBeNull();
  });

  it("undoes a file after confirming, and says when it changed since", async () => {
    network.mockImplementation(async (url, init) => {
      if (String(url).includes("/diff")) return new Response(JSON.stringify({ path: "src/total.ts", diff: "@@ -1 +1 @@\n-a\n+b\n", truncated: false, binary: false }));
      const body = JSON.parse(String(init?.body)) as { path?: string };
      return body.path
        ? new Response(JSON.stringify({ restored: [body.path] }))
        : new Response(JSON.stringify({ error: "changed since; open in Changes", code: "changed_since", changed: ["src/total.ts"] }), { status: 409 });
    });
    await mount({ status: "ready", changes: tracked });
    await act(() => (host.querySelector('[data-changes-file="src/total.ts"] button') as HTMLButtonElement).click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector("[data-changes-diff]")).not.toBeNull(); });
    const undoFile = [...host.querySelectorAll("button")].find((button) => button.textContent === "Undo this file")!;
    await act(() => undoFile.click());
    expect(document.body.textContent).toContain("Undo the changes to src/total.ts?");
    const confirm = [...document.querySelectorAll("button")].find((button) => button.textContent === "Undo")!;
    await act(() => confirm.click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector('[role="status"]')?.textContent).toBe("Undid the changes to src/total.ts."); });
    const post = network.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(String(post[0])).toBe("/api/threads/t1/changes/turn-2/undo");
    expect(reload).toHaveBeenCalled();

    await act(() => ([...host.querySelectorAll("button")].find((button) => button.textContent === "Undo turn") as HTMLButtonElement).click());
    await act(() => ([...document.querySelectorAll("button")].find((button) => button.textContent === "Undo") as HTMLButtonElement).click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector('[role="alert"]')?.textContent).toContain("Changed since that turn, so nothing was undone."); });
  });

  it("UI-15: marks undone files and redoes them without asking, the whole turn too", async () => {
    network.mockImplementation(async (url, init) => {
      if (String(url).includes("/diff")) return new Response(JSON.stringify({ path: "src/total.ts", diff: "@@ -1 +1 @@\n-a\n+b\n", truncated: false, binary: false }));
      const body = JSON.parse(String(init?.body)) as { path?: string };
      return new Response(JSON.stringify({ restored: body.path ? [body.path] : ["src/total.ts", "logo.png"] }));
    });
    const undone: ChangesResponse = { ...tracked, turns: [{ ...tracked.turns[0]!, undone: ["src/total.ts", "logo.png"] }, tracked.turns[1]!] };
    await mount({ status: "ready", changes: undone });
    const turn = host.querySelector('[data-changes-turn="turn-2"]')!;
    expect(turn.querySelector('[data-changes-file="src/total.ts"] [data-changes-undone]')?.textContent).toBe("undone");
    expect([...turn.querySelectorAll("button")].some((button) => button.textContent === "Undo turn")).toBe(false);
    await act(() => (turn.querySelector('[data-changes-file="src/total.ts"] button') as HTMLButtonElement).click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector("[data-changes-diff]")).not.toBeNull(); });
    await act(() => ([...host.querySelectorAll("button")].find((button) => button.textContent === "Redo this file") as HTMLButtonElement).click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector('[role="status"]')?.textContent).toBe("Redid the changes to src/total.ts."); });
    expect(document.body.textContent).not.toContain("Undo the changes to");
    await act(() => ([...turn.querySelectorAll("button")].find((button) => button.textContent === "Redo turn") as HTMLButtonElement).click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector('[role="status"]')?.textContent).toBe("Redid the changes to 2 files."); });
    const posts = network.mock.calls.filter(([, init]) => init?.method === "POST").map(([url, init]) => [String(url), String(init?.body)]);
    expect(posts).toEqual([["/api/threads/t1/changes/turn-2/redo", '{"path":"src/total.ts"}'], ["/api/threads/t1/changes/turn-2/redo", "{}"]]);
    // The other turn keeps its files: Undo turn, no undone mark.
    expect(host.querySelector('[data-changes-turn="turn-1"] [data-changes-undone]')).toBeNull();
  });

  it("opens the file an edit line's View names, newest turn first", async () => {
    network.mockImplementation(async () => new Response(JSON.stringify({ path: "src/total.ts", diff: "@@ -1 +1 @@\n-a\n+b\n", truncated: false, binary: false })));
    await mount({ status: "ready", changes: tracked }, { changesFocus: { threadId: "t1", path: "/Users/me/shop/src/./total.ts", at: 5 } });
    await vi.waitFor(async () => { await settle(); expect(host.querySelector("[data-changes-focused]")?.getAttribute("data-changes-file")).toBe("src/total.ts"); });
    expect(changedFileFor(tracked, "README.md")).toEqual({ turnId: "turn-1", path: "README.md" });
    expect(changedFileFor(tracked, "/Users/me/shop/src")).toBeNull();
  });

  it("UI-42: a link to a line opens the file's diff at that line, drawn and marked", async () => {
    network.mockImplementation(async () => new Response(JSON.stringify({ path: "src/total.ts", diff: "@@ -1,3 +1,4 @@\n a\n b\n+c\n d\n", truncated: false, binary: false })));
    await mount({ status: "ready", changes: tracked }, { changesFocus: { threadId: "t1", path: "src/total.ts", line: 3, at: 5 } });
    await vi.waitFor(async () => { await settle(); expect(host.querySelector("[data-diff-focused]")).not.toBeNull(); });
    expect(host.querySelector("[data-diff-focused]")!.textContent).toBe("+c");
    expect(host.querySelectorAll("[data-diff-focused]")).toHaveLength(1);
  });

  it("UI-42: the open file is the next message's reference while it is open, with its line", async () => {
    network.mockImplementation(async () => new Response(JSON.stringify({ path: "src/total.ts", diff: "@@ -1 +1 @@\n-a\n+b\n", truncated: false, binary: false })));
    await mount({ status: "ready", changes: tracked }, { changesFocus: { threadId: "t1", path: "src/total.ts", line: 1, at: 5 } });
    await settle();
    const views = () => dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === "codeView").map((action) => action.view);
    expect(views().at(-1)).toEqual({ botId: "pepper", threadId: "t1", file: { path: "src/total.ts", line: 1 } });
    // Closed, nothing is attached; another file opened is attached without a line.
    await act(() => (host.querySelector('[data-changes-file="src/total.ts"] button') as HTMLButtonElement).click());
    expect(views().at(-1)).toBeNull();
    await act(() => (host.querySelector('[data-changes-file="README.md"] button') as HTMLButtonElement).click());
    expect(views().at(-1)).toEqual({ botId: "pepper", threadId: "t1", file: { path: "README.md" } });
    act(() => root.unmount());
    expect(views().at(-1)).toBeNull();
    root = createRoot(host);
  });
});

