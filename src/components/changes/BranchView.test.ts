// @vitest-environment happy-dom
// UI-40: the Changes tab's branch view. In a chat that works in a git
// workspace: the branch and where it starts, "Its own folder" for the chat's
// own, the head, the total against the default branch, the checks row from
// run_checks evidence (passed, failed, stopped, and a run at an older commit
// marked), every file the branch changed with its diff against the merge
// base, other worktrees, and a 5,000-line diff drawn a page at a time.
// Without a workspace the tab is as before. Only fetch is substituted.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChangesResponse } from "../../../shared/api/changes";
import type { WorkspaceChangesWire, WorkspaceCheckWire } from "../../../shared/api/workspaces";
import type { ChangesState } from "@/state/changes";
import { BotEditorStore, initialState, type Bot, type useStore } from "@/state/store";
import { diffFixture } from "@/lib/diff-paging";
import { serveFakeApi } from "@/testing/fake-api";
import { ChangesTab } from "../right-panel/ChangesTab";
import { ChecksRow } from "./BranchView";

let root: Root;
let host: HTMLDivElement;
const bot = { id: "pepper", threadId: "t1", name: "Pepper", messages: [], modelSelection: { instanceId: "x", model: "m" } } as unknown as Bot;
const HEAD = "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b";
const BASE = "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432";
const tracked: ChangesResponse = {
  tracked: true, folder: "/ws/chat-t1",
  // A turn whose change a shell command made (sed) is listed like an edit.
  turns: [{ turnId: "turn-1", at: 1_000, files: [{ path: "src/total.ts", status: "changed", added: 1, removed: 1, binary: false, undoable: true }], undone: [] }],
};
const view: WorkspaceChangesWire = {
  workspace: { id: "ws-1", branch: "hattera/chat-t1", baseBranch: "main", head: HEAD, mergeBase: BASE, purpose: "scratch", chatOwn: true },
  totals: { files: 3, added: 12, removed: 4 },
  files: [
    { path: "src/total.ts", status: "changed", added: 10, removed: 4, binary: false },
    { path: "notes.md", status: "added", added: 2, removed: 0, binary: false },
    { path: "logo.png", status: "added", added: null, removed: null, binary: true },
  ],
  checks: [
    { kind: "build", ran: true, confined: false, noVerdict: null, exitCode: 0, timedOut: false, durationMs: 12_300, sha: HEAD, at: 3 },
    { kind: "test", ran: true, confined: false, noVerdict: null, exitCode: 1, timedOut: false, durationMs: 3_400, sha: HEAD, at: 4 },
    { kind: "lint", ran: true, confined: false, noVerdict: null, exitCode: 0, timedOut: false, durationMs: 900, sha: "0000000aaaa", at: 1 },
    { kind: "typecheck", ran: true, confined: false, noVerdict: null, exitCode: null, timedOut: true, durationMs: 600_000, sha: HEAD, at: 2 },
  ],
  others: [{ id: "ws-2", branch: "v2/cart-fix", purpose: "slice", state: "active" }],
};
const settle = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 20)); }); };
let calls: string[] = [];

function serve(workspace: unknown, diffText = "@@ -1 +1 @@\n-a\n+b\n") {
  calls = [];
  serveFakeApi((path) => {
    calls.push(path);
    if (path === "/api/threads/t1/workspace") return workspace;
    if (path.startsWith("/api/threads/t1/workspace/diff")) return { path: "src/total.ts", diff: diffText, truncated: false, binary: false, mergeBase: BASE, head: HEAD };
    throw new Error(`unexpected ${path}`);
  });
}

function mount(state: ChangesState) {
  const value = { state: { ...initialState }, dispatch: vi.fn() } as unknown as ReturnType<typeof useStore>;
  return act(() => root.render(createElement(BotEditorStore, { value, children: createElement(ChangesTab, { bot, state, reload: () => {} }) })));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const click = (selector: string) => act(() => (host.querySelector(selector) as HTMLElement).click());

describe("Changes tab, branch view (UI-40)", () => {
  it("shows the branch from main, the own worktree, the head and the total", async () => {
    serve(view);
    await mount({ status: "ready", changes: tracked });
    await vi.waitFor(async () => { await settle(); expect(host.querySelector("[data-branch-view]")).not.toBeNull(); });
    expect(host.querySelector("[data-branch-name]")!.textContent).toBe("hattera/chat-t1");
    expect(host.querySelector("[data-branch-view]")!.textContent).toContain("from main");
    expect(host.querySelector("[data-branch-own]")!.textContent).toBe("Its own folder, so your main checkout stays clean.");
    expect(host.querySelector("[data-branch-totals]")!.textContent).toBe("Head 1a2b3c4 · 3 files changed against main +12 -4");
    // The turns below say commands' changes are listed and undone too.
    expect(host.textContent).toContain("Changes made by commands are listed and undone like edits");
    expect(host.querySelector('[data-changes-file="src/total.ts"]')).not.toBeNull();
  });

  it("the checks row: passed, failed, stopped, and a run at an older commit marked", async () => {
    serve(view);
    await mount({ status: "ready", changes: tracked });
    await vi.waitFor(async () => { await settle(); expect(host.querySelector("[data-branch-checks]")).not.toBeNull(); });
    const row = (kind: string) => host.querySelector(`[data-branch-check="${kind}"]`)!;
    expect([...host.querySelectorAll("[data-branch-check]")].map((check) => check.getAttribute("data-branch-check"))).toEqual(["build", "test", "lint", "typecheck"]);
    expect(row("build").textContent).toBe("Buildpassed in 12.3s");
    expect(row("build").getAttribute("data-check-outcome")).toBe("passed");
    expect(row("test").textContent).toBe("Testsfailed in 3.4s");
    expect(row("typecheck").textContent).toBe("Typescould not run, stopped at its time limit after 600s");
    expect(row("lint").querySelector("[data-check-older]")!.textContent).toBe("(older commit)");
    expect(row("build").querySelector("[data-check-older]")).toBeNull();
    const words = (more: Partial<WorkspaceCheckWire>) => {
      const check: WorkspaceCheckWire = { kind: "test", ran: true, confined: false, noVerdict: null, exitCode: 0, timedOut: false, durationMs: 0, sha: null, at: 1, ...more };
      return renderToStaticMarkup(createElement(ChecksRow, { checks: [check], head: HEAD }));
    };
    expect(words({ confined: true })).toContain("in the sandbox");
    expect(words({})).not.toContain("sandbox");
    // Clean on work that changed what judges it: no pass, and no green.
    expect(words({ noVerdict: "own_checks", sha: HEAD })).toContain("no verdict, this work changed its own checks");
    expect(words({ noVerdict: "own_checks", sha: HEAD })).not.toMatch(/text-success|passed/);
    expect(words({ noVerdict: "own_checks", exitCode: 1 })).toContain("failed");
    expect(words({ noVerdict: "start_checks", sha: HEAD })).toContain("this work does not pass the checks it started with");
    expect(words({ noVerdict: "pending", sha: HEAD })).toContain("no verdict yet");
    expect(words({ noVerdict: "uncommitted", sha: HEAD })).toContain("no verdict, it ran with uncommitted changes");
    expect(words({ timedOut: true })).toContain("could not run, stopped at its time limit");
    // Neither passed nor failed: no file for it, and a command that is missing.
    expect(words({ ran: false, exitCode: null })).toContain("not run, it was given no changed file");
    for (const exitCode of [null, 126, 127]) {
      expect(words({ exitCode })).toContain("could not run");
      expect(words({ exitCode })).not.toContain("failed");
    }
  });

  it("lists every file the branch changed; a file opens its diff against the merge base", async () => {
    serve(view);
    await mount({ status: "ready", changes: tracked });
    await vi.waitFor(async () => { await settle(); expect(host.querySelector('[data-branch-toggle="files"]')).not.toBeNull(); });
    expect(host.querySelector('[data-branch-toggle="files"]')!.textContent).toBe("All changes on this branch (3)");
    expect(host.querySelector("[data-branch-file]")).toBeNull();
    await click('[data-branch-toggle="files"]');
    expect([...host.querySelectorAll("[data-branch-file]")].map((file) => file.getAttribute("data-branch-file"))).toEqual(["src/total.ts", "notes.md", "logo.png"]);
    expect(host.querySelector('[data-branch-file="logo.png"]')!.textContent).toContain("binary");
    await click('[data-branch-file="src/total.ts"] button');
    await vi.waitFor(async () => { await settle(); expect(host.querySelector('[data-branch-file="src/total.ts"] [data-changes-diff]')).not.toBeNull(); });
    expect(calls).toContain("/api/threads/t1/workspace/diff?path=src%2Ftotal.ts");
    expect(host.querySelector("[data-branch-diff-ends]")!.textContent).toBe("Against 9f8e7d6, head 1a2b3c4, uncommitted changes included");
  });

  it("lists the component's other worktrees", async () => {
    serve(view);
    await mount({ status: "ready", changes: tracked });
    await vi.waitFor(async () => { await settle(); expect(host.querySelector('[data-branch-toggle="others"]')).not.toBeNull(); });
    await click('[data-branch-toggle="others"]');
    expect(host.querySelector('[data-branch-other="ws-2"]')!.textContent).toBe("v2/cart-fixwork");
  });

  it("a 5,000-line diff opens with one page drawn; Show more draws the next", async () => {
    serve(view, diffFixture(5_000, "src/total.ts"));
    await mount({ status: "ready", changes: tracked });
    await vi.waitFor(async () => { await settle(); expect(host.querySelector('[data-branch-toggle="files"]')).not.toBeNull(); });
    await click('[data-branch-toggle="files"]');
    await click('[data-branch-file="src/total.ts"] button');
    await vi.waitFor(async () => { await settle(); expect(host.querySelector("[data-changes-diff]")).not.toBeNull(); });
    const drawn = () => host.querySelectorAll("[data-changes-diff] > span").length;
    expect(drawn()).toBe(420);
    expect(host.querySelector("[data-diff-more]")!.textContent).toBe("Show 420 more lines (4580 left)");
    await click("[data-diff-more]");
    expect(drawn()).toBe(840);
  });

  it("without a workspace the tab is as before, and nothing more is asked", async () => {
    serve({ absent: "no_workspace" });
    await mount({ status: "ready", changes: { ...tracked, folder: "/Users/me/shop" } });
    await settle();
    expect(host.querySelector("[data-branch-view]")).toBeNull();
    expect(host.textContent).toContain("when the folder's snapshot saw them");
    expect(calls).toEqual(["/api/threads/t1/workspace"]);
  });

  it("is read again whenever the turns reload, and not at all for an untracked chat", async () => {
    serve(view);
    await mount({ status: "ready", changes: tracked });
    await settle();
    await mount({ status: "ready", changes: { ...tracked } });
    await settle();
    expect(calls.filter((path) => path === "/api/threads/t1/workspace")).toHaveLength(2);
    calls.length = 0;
    await mount({ status: "ready", changes: { tracked: false, reason: "room", turns: [] } });
    await settle();
    expect(calls).toEqual([]);
  });
});
