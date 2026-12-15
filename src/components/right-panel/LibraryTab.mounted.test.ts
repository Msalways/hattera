// @vitest-environment happy-dom
// UI-18 in a real React tree: the list is read from the server, an entry
// opens inline (no dialog), a saved copy says so and offers the current file,
// and a chat card's ask opens and marks its file. Only fetch is substituted.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LibraryEntry } from "../../../shared/api/library";
import { BotEditorStore, initialState, type AppState, type Bot, type useStore } from "@/state/store";

vi.mock("../DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("../DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ ready: true, capabilities: { host: { homeDir: "/Users/me", packaged: true, platform: "darwin" } } }),
}));
const { LibraryTab } = await import("./LibraryTab");

let root: Root;
let host: HTMLDivElement;
const network = vi.fn<typeof fetch>();
const bot = { id: "pepper", threadId: "t1", name: "Pepper", messages: [], modelSelection: { instanceId: "x", model: "m" }, cwd: "/Users/me/work", tasks: [{ threadId: "t1", title: "", createdAt: 1 }] } as unknown as Bot;
const report: LibraryEntry = { key: "/Users/me/work/report.md", path: "/Users/me/work/report.md", name: "report.md", at: 2, saved: true, snapshot: { id: "copy-1", savedAt: 1_700_000_000_000, bytes: 9, evicted: false } };
const notes: LibraryEntry = { key: "/Users/me/work/notes.txt", path: "/Users/me/work/notes.txt", name: "notes.txt", at: 1, saved: true };
const settle = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 20)); }); };

function mount(state: Partial<AppState> = {}) {
  const value = { state: { ...initialState, ...state }, dispatch: vi.fn() } as unknown as ReturnType<typeof useStore>;
  return act(() => root.render(createElement(BotEditorStore, { value, children: createElement(LibraryTab, { bot }) })));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", network);
  network.mockReset();
  network.mockImplementation(async (url, init) => {
    if (String(url) === "/api/threads/t1/library") return new Response(JSON.stringify({ files: [report, notes] }));
    const body = JSON.parse(String(init?.body ?? "{}")) as { version?: string };
    if (String(url) === "/api/threads/t1/library/copy-1/file") {
      return body.version === "current"
        ? new Response("# Now", { headers: { "x-hattera-file-source": "current" } })
        : new Response("# Report", { headers: { "x-hattera-file-source": "saved", "x-hattera-file-saved-at": "1700000000000", "x-hattera-file-current": "1" } });
    }
    return new Response("{}", { status: 404 });
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("Library tab, mounted", () => {
  it("lists the server's files and previews one inline, saying it is a saved copy", async () => {
    await mount();
    await vi.waitFor(async () => { await settle(); expect(host.querySelectorAll("[data-library-item]")).toHaveLength(2); });
    await act(() => (host.querySelector("[data-library-item] > button") as HTMLButtonElement).click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector("[data-library-preview] .chat-md")?.textContent).toContain("Report"); }, { timeout: 10_000 });
    expect(document.querySelector("dialog")).toBeNull();
    expect(host.querySelector('[data-file-source="saved"]')?.textContent).toContain("The file has changed since it was shared.");
    await act(() => (host.querySelector('[data-file-source="saved"] button') as HTMLButtonElement).click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector("[data-library-preview] .chat-md")?.textContent).toContain("Now"); }, { timeout: 10_000 });
    expect(host.querySelector('[data-file-source="saved"]')).toBeNull();
  });

  it("says why a file saved but never shared cannot open", async () => {
    await mount();
    await vi.waitFor(async () => { await settle(); expect(host.querySelectorAll("[data-library-item]")).toHaveLength(2); });
    await act(() => (host.querySelectorAll("[data-library-item] > button")[1] as HTMLButtonElement).click());
    expect(host.querySelector('[data-library-preview="closed"]')?.textContent).toContain("can't be opened here");
  });

  it("opens and marks the file a chat card asked for", async () => {
    await mount({ libraryFocus: { threadId: "t1", path: "/Users/me/work/./report.md", at: 1 } });
    await vi.waitFor(async () => { await settle(); expect(host.querySelector("[data-library-focused]")?.getAttribute("data-library-item")).toBe("/Users/me/work/report.md"); });
    expect(host.querySelector("[data-library-focused] [data-library-preview]")).not.toBeNull();
  });
});
