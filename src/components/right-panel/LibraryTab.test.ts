// UI-18: the Library tab. What the bot saved, newest first; a saved draft
// sits at the top and opens (preview and download) once a reply shares it.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { BotEditorStore, initialState, type AppState, type Bot, type Message, type useStore } from "@/state/store";
import type { ToolEvent } from "../../../shared/tool-events";

vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
});
vi.mock("../DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("../DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ ready: true, capabilities: { host: { homeDir: "/Users/me", packaged: true, platform: "darwin" } } }),
}));

const { LibraryTab, savedFiles } = await import("./LibraryTab");

const saved = (id: string, path: string, startedAt: number): ToolEvent =>
  ({ id, turnId: "turn", type: "file_saved", path, lines: 12, status: "done", startedAt } as ToolEvent);
const reply = (id: string, text: string, parentId?: string): Message => ({ id, role: "bot", kind: "text", text, at: 1, parentId } as Message);
const bot = (messages: Message[]): Bot => ({
  id: "pepper", threadId: "t1", name: "Pepper", messages, activeLeafId: messages.at(-1)?.id,
  modelSelection: { instanceId: "x", model: "m" }, cwd: "/Users/me/work", tasks: [{ threadId: "t1", title: "", createdAt: 1 }],
} as unknown as Bot);
const draft = "/Users/me/work/boiler-email-draft.txt";
const events = [saved("f1", "/Users/me/work/notes.md", 1), saved("f2", draft, 2)];

function render(forBot: Bot, toolEvents: ToolEvent[]) {
  const value = { state: { ...initialState, toolEvents: { t1: toolEvents } } as AppState, dispatch: vi.fn() } as unknown as ReturnType<typeof useStore>;
  return renderToStaticMarkup(createElement(BotEditorStore, { value, children: createElement(LibraryTab, { bot: forBot }) }));
}

describe("Library tab", () => {
  it("puts the newest saved file at the top, once each", () => {
    expect(savedFiles(bot([]), [...events, saved("f3", draft, 3)]).map((file) => file.name)).toEqual(["boiler-email-draft.txt", "notes.md"]);
  });

  it("opens a saved draft that a reply shares", () => {
    const shared = bot([reply("m1", "Done."), reply("m2", `I saved the draft: [boiler-email-draft.txt](${draft})`, "m1")]);
    const html = render(shared, events);
    const first = html.indexOf("data-library-item=");
    expect(html.slice(first, first + 80)).toContain(draft);
    // the shared file's chip: download and preview, under the reply's grant
    expect(html).toContain('aria-label="Save a copy of boiler-email-draft.txt"');
    expect(html).toContain("Preview boiler-email-draft.txt");
  });

  it("says when a saved file has not been shared yet instead of offering a dead button", () => {
    const html = render(bot([reply("m1", "Done.")]), events);
    expect(html).toContain("Not shared yet");
    expect(html).not.toContain('aria-label="Save a copy of notes.md"');
  });

  it("keeps the files changed in this chat and the folder below", () => {
    const html = render(bot([]), []);
    expect(html).toContain("Files Pepper saves in this chat show up here, newest first.");
    expect(html).toContain('data-testid="computer-files"');
  });
});
