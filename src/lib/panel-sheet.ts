// The right panel as a phone's bottom sheet (UI-60, docs ui-plan 3.2 and
// 3.11): three heights, peek, half and full. Peek leaves most of the chat in
// view with the tabs and the top of the tab showing; full covers the chat
// but its header. The height is this device's preference, like the panel's
// width on a laptop, so the sheet opens again where it was left.

export const SHEET_HEIGHTS = ["peek", "half", "full"] as const;
export type SheetHeight = (typeof SHEET_HEIGHTS)[number];

export const SHEET_HEIGHT_KEY = "omb-right-panel-sheet-height";
export const DEFAULT_SHEET_HEIGHT: SheetHeight = "half";

/** Each height as a share of the screen's height (CSS `dvh`). */
export const SHEET_FRACTION: Record<SheetHeight, number> = { peek: 0.32, half: 0.56, full: 0.92 };

/** A pointer that moves less than this is a tap on the handle, not a drag. */
export const SHEET_TAP_SLOP_PX = 8;

export function isSheetHeight(value: unknown): value is SheetHeight {
  return SHEET_HEIGHTS.some((height) => height === value);
}

type Storage = Pick<globalThis.Storage, "getItem" | "setItem">;

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function readSheetHeight(from: Storage | null = storage()): SheetHeight {
  try {
    const stored = from?.getItem(SHEET_HEIGHT_KEY);
    return isSheetHeight(stored) ? stored : DEFAULT_SHEET_HEIGHT;
  } catch {
    return DEFAULT_SHEET_HEIGHT;
  }
}

export function writeSheetHeight(height: SheetHeight, to: Storage | null = storage()): void {
  try {
    to?.setItem(SHEET_HEIGHT_KEY, height);
  } catch {
    /* storage blocked: the height lives for this session */
  }
}

/** One step taller or shorter, stopping at either end (arrow keys). */
export function stepSheetHeight(height: SheetHeight, direction: 1 | -1): SheetHeight {
  const index = SHEET_HEIGHTS.indexOf(height) + direction;
  return SHEET_HEIGHTS[Math.min(SHEET_HEIGHTS.length - 1, Math.max(0, index))]!;
}

/** A tap on the handle: one step taller, and from full back to peek. */
export function nextSheetHeight(height: SheetHeight): SheetHeight {
  return SHEET_HEIGHTS[(SHEET_HEIGHTS.indexOf(height) + 1) % SHEET_HEIGHTS.length]!;
}

/** Where a drag of the handle settles: the height nearest to where the
 * finger let go, or closed when it was pulled well below peek. `deltaY` is
 * the finger's travel in px, down positive. */
export function settleSheetDrag(start: SheetHeight, deltaY: number, viewportHeight: number): SheetHeight | "closed" {
  const released = SHEET_FRACTION[start] * viewportHeight - deltaY;
  if (released < SHEET_FRACTION.peek * viewportHeight * 0.6) return "closed";
  let nearest: SheetHeight = start;
  for (const height of SHEET_HEIGHTS) {
    if (Math.abs(SHEET_FRACTION[height] * viewportHeight - released) < Math.abs(SHEET_FRACTION[nearest] * viewportHeight - released)) nearest = height;
  }
  return nearest;
}

/** The sheet's height while a finger drags it, in px, kept between a little
 * under peek and full so it never leaves the screen or covers the header. */
export function draggedSheetPx(start: SheetHeight, deltaY: number, viewportHeight: number): number {
  const px = SHEET_FRACTION[start] * viewportHeight - deltaY;
  return Math.round(Math.min(SHEET_FRACTION.full * viewportHeight, Math.max(SHEET_FRACTION.peek * viewportHeight * 0.5, px)));
}
