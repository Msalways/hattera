// SB6: ⌘B / Ctrl+B alone folds the sidebar to its avatars and opens it again;
// with Shift, Alt, while composing, or already handled, it does nothing. The
// shortcut sheet lists it.
import { describe, expect, it } from "vitest";
import { isSidebarToggle, SHORTCUT_GROUPS } from "./keyboard-shortcuts";

const key = (extra: Partial<KeyboardEvent>) => ({ key: "b", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, defaultPrevented: false, ...extra });

describe("the sidebar toggle shortcut", () => {
  it("is ⌘B or Ctrl+B alone", () => {
    expect(isSidebarToggle(key({ metaKey: true }))).toBe(true);
    expect(isSidebarToggle(key({ ctrlKey: true, key: "B" }))).toBe(true);
    expect(isSidebarToggle(key({}))).toBe(false);
    expect(isSidebarToggle(key({ metaKey: true, shiftKey: true }))).toBe(false);
    expect(isSidebarToggle(key({ metaKey: true, altKey: true }))).toBe(false);
    expect(isSidebarToggle(key({ metaKey: true, isComposing: true }))).toBe(false);
    expect(isSidebarToggle(key({ metaKey: true, defaultPrevented: true }))).toBe(false);
    expect(isSidebarToggle(key({ metaKey: true, key: "n" }))).toBe(false);
  });

  it("is in the shortcut sheet", () => {
    const item = SHORTCUT_GROUPS.flatMap((group) => group.items).find((entry) => entry.id === "toggle-sidebar");
    expect(item?.macKeys).toEqual(["⌘", "B"]);
  });
});
