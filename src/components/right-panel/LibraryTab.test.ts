// UI-18: the Library tab. The list comes from the server (src/state/library.ts);
// an entry opens through its kept copy, else through the reply that links it,
// else it says why it cannot open.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { LibraryEntry } from "../../../shared/api/library";
import { BotEditorStore, initialState, type AppState, type Bot, type useStore } from "@/state/store";

vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
});
vi.mock("../DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("../DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ ready: true, capabilities: { host: { homeDir: "/Users/me", packaged: true, platform: "darwin" } } }),
}));
const library = vi.hoisted(() => ({ items: [] as LibraryEntry[], status: "ready" as "ready" | "loading" | "failed" }));
vi.mock("@/state/library", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/library")>(),
  useThreadLibrary: () => ({ items: library.items, status: library.status, retry: () => {} }),
}));

const { LibraryTab, libraryBadge, libraryTarget } = await import("./LibraryTab");

const bot = { id: "pepper", threadId: "t1", name: "Pepper", messages: [], modelSelection: { instanceId: "x", model: "m" }, cwd: "/Users/me/work", tasks: [{ threadId: "t1", title: "", createdAt: 1 }] } as unknown as Bot;
const file = (path: string, extra: Partial<LibraryEntry> = {}): LibraryEntry => ({ key: path, path, name: path.split("/").at(-1)!, at: 1, saved: true, ...extra });

function render(items: LibraryEntry[], status: typeof library.status = "ready") {
  library.items = items;
  library.status = status;
  const value = { state: { ...initialState } as AppState, dispatch: vi.fn() } as unknown as ReturnType<typeof useStore>;
  return renderToStaticMarkup(createElement(BotEditorStore, { value, children: createElement(LibraryTab, { bot }) }));
}

describe("Library tab", () => {
  it("opens an entry through its kept copy first, then the reply that links it", () => {
    const copy = { id: "copy-1", savedAt: 1, bytes: 1, evicted: false };
    const link = { messageId: "m1", href: "./a.md" };
    expect(libraryTarget("t1", file("/a.md", { snapshot: copy, link }))).toEqual({ kind: "library", threadId: "t1", id: "copy-1" });
    expect(libraryTarget("t1", file("/a.md", { snapshot: { ...copy, evicted: true }, link }))).toEqual({ kind: "message", threadId: "t1", messageId: "m1", path: "./a.md" });
    expect(libraryTarget("t1", file("/a.md"))).toBeNull();
  });

  it("says plainly what each entry has", () => {
    expect(libraryBadge(file("/a", { snapshot: { id: "c", savedAt: 1, bytes: 1, evicted: false } }))).toBe("Copy kept");
    expect(libraryBadge(file("/a", { snapshot: { id: "c", savedAt: 1, bytes: 1, evicted: true } }))).toBe("Copy removed");
    expect(libraryBadge(file("/a", { link: { messageId: "m", href: "/a" } }))).toBe("Shared");
    expect(libraryBadge(file("/a"))).toBe("Not shared yet");
  });

  it("lists the server's files with their folder, newest first", () => {
    const html = render([file("/Users/me/work/draft.txt"), file("/Users/me/work/notes.md")]);
    expect(html.indexOf("draft.txt")).toBeLessThan(html.indexOf("notes.md"));
    expect(html).toContain('data-library-item="/Users/me/work/draft.txt"');
    expect(html).toContain("~/work/draft.txt");
  });

  it("says it is loading, or empty, and keeps the changed files and folder below", () => {
    expect(render([], "loading")).toContain("Loading files…");
    const html = render([]);
    expect(html).toContain("Files Pepper saves in this chat show up here, newest first.");
    expect(html).toContain('data-testid="computer-files"');
  });
});
