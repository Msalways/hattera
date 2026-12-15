import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SendKey } from "@/lib/send-key";

const fixture = vi.hoisted(() => ({ sendKey: "enter" as SendKey }));
vi.mock("@/lib/send-key", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/send-key")>(),
  useSendKey: () => fixture.sendKey,
}));

import { KeyboardShortcutsModal } from "./KeyboardShortcutsModal";
import { setLocale } from "@/lib/i18n";
import { locales } from "@/locales";

/** The keycaps drawn beside a row. */
function keys(html: string, description: string): string[] {
  const row = html.slice(html.indexOf(`>${description}</span>`)).split("</div>")[0]!;
  return [...row.matchAll(/<kbd[^>]*>([^<]*)<\/kbd>/g)].map((match) => match[1]!);
}

describe("KeyboardShortcutsModal", () => {
  it("uses a labeled native dialog with search and dismiss controls", () => {
    const html = renderToStaticMarkup(createElement(KeyboardShortcutsModal, { open: true, onClose: vi.fn() }));
    expect(html).toContain('<dialog aria-labelledby="shortcuts-dialog-title"');
    expect(html).toContain('aria-label="Search shortcuts"');
    expect(html).toContain('aria-label="Close keyboard shortcuts"');
    expect(html).toContain("Done");
    expect(html).not.toContain("Double-click");
    expect(html).not.toContain("from anywhere");
  });

  // F17: rows, headings and the sheet's own words come from the language pack.
  it("shows the sheet in the app's language", () => {
    const german = locales.de!;
    locales.de = { ...german, "shortcuts.title": "Tastenkürzel", "shortcuts.item.sendMessage": "Nachricht senden", "shortcuts.group.navigation": "Navigation (de)", "shortcuts.openHint": "Drücke {key} zum Öffnen" };
    try {
      setLocale("de");
      const html = renderToStaticMarkup(createElement(KeyboardShortcutsModal, { open: true, onClose: vi.fn() }));
      expect(html).toContain(">Tastenkürzel<");
      expect(html).toContain(">Nachricht senden</span>");
      expect(html).toContain(">Navigation (de)<");
      expect(html).toMatch(/Drücke <kbd[^>]*>\?<\/kbd> zum Öffnen/);
      // untranslated rows fall back to English
      expect(html).toContain(">Find in conversation</span>");
    } finally {
      locales.de = german;
      setLocale("en");
    }
  });

  it.each([
    ["enter", ["Enter"], ["Shift", "Enter"]],
    ["shift-enter", ["Shift", "Enter"], ["Enter"]],
    ["mod-enter", ["Ctrl", "Enter"], ["Enter"]],
  ] as const)("shows the send key chosen in Settings (%s)", (sendKey, send, newLine) => {
    fixture.sendKey = sendKey;
    const html = renderToStaticMarkup(createElement(KeyboardShortcutsModal, { open: true, onClose: vi.fn() }));
    expect(keys(html, "Send message")).toEqual(send);
    expect(keys(html, "Insert new line without sending")).toEqual(newLine);
    fixture.sendKey = "enter";
  });

  it("does not render when closed", () => {
    expect(renderToStaticMarkup(createElement(KeyboardShortcutsModal, { open: false, onClose: vi.fn() }))).toBe("");
  });
});
