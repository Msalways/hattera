// UI-60: the phone sheet's three heights, what a drag of its handle settles
// on, and the stored preference that brings it back after a reload.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SHEET_HEIGHT, SHEET_HEIGHT_KEY, draggedSheetPx, nextSheetHeight, readSheetHeight, settleSheetDrag, stepSheetHeight, writeSheetHeight,
} from "./panel-sheet";

function memory(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => void values.set(key, value), values };
}

describe("the phone sheet's height", () => {
  it("opens at half until a height is stored, and ignores anything else stored", () => {
    expect(readSheetHeight(memory())).toBe("half");
    expect(DEFAULT_SHEET_HEIGHT).toBe("half");
    expect(readSheetHeight(memory({ [SHEET_HEIGHT_KEY]: "huge" }))).toBe("half");
    expect(readSheetHeight(null)).toBe("half");
  });

  it("reads back what it wrote, and survives storage that refuses", () => {
    const store = memory();
    writeSheetHeight("full", store);
    expect(readSheetHeight(store)).toBe("full");
    const refusing = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    expect(() => writeSheetHeight("peek", refusing)).not.toThrow();
    expect(readSheetHeight(refusing)).toBe("half");
  });

  it("steps with the arrow keys and stops at either end", () => {
    expect(stepSheetHeight("peek", 1)).toBe("half");
    expect(stepSheetHeight("half", 1)).toBe("full");
    expect(stepSheetHeight("full", 1)).toBe("full");
    expect(stepSheetHeight("half", -1)).toBe("peek");
    expect(stepSheetHeight("peek", -1)).toBe("peek");
  });

  it("goes one taller on a tap, and from full back to peek", () => {
    expect(nextSheetHeight("peek")).toBe("half");
    expect(nextSheetHeight("half")).toBe("full");
    expect(nextSheetHeight("full")).toBe("peek");
  });

  it("settles a drag on the nearest height, and closes when pulled well below peek", () => {
    const tall = 844;
    expect(settleSheetDrag("half", 0, tall)).toBe("half");
    expect(settleSheetDrag("half", -250, tall)).toBe("full");
    expect(settleSheetDrag("half", 150, tall)).toBe("peek");
    expect(settleSheetDrag("full", 300, tall)).toBe("half");
    expect(settleSheetDrag("peek", 60, tall)).toBe("peek");
    expect(settleSheetDrag("peek", 160, tall)).toBe("closed");
  });

  it("follows the finger while dragging, never past full or off the screen", () => {
    expect(draggedSheetPx("half", -100, 844)).toBe(Math.round(0.56 * 844 + 100));
    expect(draggedSheetPx("half", -2000, 844)).toBe(Math.round(0.92 * 844));
    expect(draggedSheetPx("peek", 2000, 844)).toBe(Math.round(0.32 * 844 * 0.5));
  });
});
