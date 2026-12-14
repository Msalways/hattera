import { describe, expect, it } from "vitest";
import type { LibraryEntry } from "../../shared/api/library";
import type { ToolEvent } from "../../shared/tool-events";
import { libraryEntryFor, libraryItems } from "./library";

const entry = (path: string, at: number, extra: Partial<LibraryEntry> = {}): LibraryEntry =>
  ({ key: path, path, name: path.split("/").at(-1)!, at, saved: true, ...extra });
const saved = (id: string, path: string, startedAt: number): ToolEvent =>
  ({ id, turnId: "turn", type: "file_saved", path, lines: 1, status: "done", startedAt } as ToolEvent);

describe("the Library list", () => {
  it("adds a file saved just now that the server does not list yet, once, newest first", () => {
    const server = [entry("/work/notes.md", 10, { snapshot: { id: "c1", savedAt: 10, bytes: 3, evicted: false } })];
    const items = libraryItems(server, [saved("a", "/work//notes.md", 5), saved("b", "/work/draft.txt", 20), saved("c", "/work/./draft.txt", 21)]);
    expect(items.map((item) => item.path)).toEqual(["/work/draft.txt", "/work/notes.md"]);
    expect(items[1]!.snapshot?.id).toBe("c1");
  });

  it("finds the entry a chat card names by copy id, normalized path or exact link spelling, never by prefix", () => {
    const files = [
      entry("/work/report.md", 3, { snapshot: { id: "copy-1", savedAt: 3, bytes: 1, evicted: false } }),
      entry("/work/report.md.bak", 2, { link: { messageId: "m", href: "./report.md.bak" } }),
    ];
    expect(libraryEntryFor(files, { path: "ignored", snapshotId: "copy-1" })?.path).toBe("/work/report.md");
    expect(libraryEntryFor(files, { path: "/work/sub/../report.md" })?.path).toBe("/work/report.md");
    expect(libraryEntryFor(files, { path: "./report.md.bak" })?.path).toBe("/work/report.md.bak");
    expect(libraryEntryFor(files, { path: "/work/report" })).toBeUndefined();
    expect(libraryEntryFor(files, { path: "/work" })).toBeUndefined();
  });
});
