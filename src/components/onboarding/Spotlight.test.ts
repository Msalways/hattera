// F7: the tour's spotlight follows the corners of what it lights. A square
// cutout and ring around the round message box read as another control.
import { describe, expect, it } from "vitest";
import { cardPlacement, cutout, litRect } from "./Spotlight";

describe("spotlight shape", () => {
  it("rounds the lit area like the anchor, grown by the padding", () => {
    // the message box: rounded-3xl (24px)
    expect(litRect({ left: 100, top: 700, width: 800, height: 82 }, 24)).toEqual({ x: 92, y: 692, w: 816, h: 98, r: 32 });
    // a square anchor still gets the padding's soft corner
    expect(litRect({ left: 0, top: 0, width: 40, height: 40 }, 0).r).toBe(8);
    // a pill (9999px) clamps to half its height
    expect(litRect({ left: 0, top: 0, width: 120, height: 32 }, 9999).r).toBe(24);
    expect(litRect({ left: 0, top: 0, width: 40, height: 40 }, Number.NaN).r).toBe(8);
  });

  it("cuts a rounded hole out of the dim layer", () => {
    const clip = cutout({ x: 10, y: 20, w: 100, h: 50, r: 12 }, 800, 600);
    expect(clip.startsWith('path(evenodd, "M0 0 H800 V600 H0 Z M22 20 ')).toBe(true);
    expect(clip.match(/A12 12 0 0 1/g)).toHaveLength(4);
    expect(clip).not.toContain("polygon");
  });

  it("dims the whole window when nothing is lit, and keeps one path shape for every hole so the browser eases between them", () => {
    expect(cutout(null, 800, 600)).toBe('path("M0 0 H800 V600 H0 Z")');
    const shape = (clip: string) => clip.replace(/-?\d+(\.\d+)?/g, "n");
    expect(shape(cutout({ x: 60, y: 45, w: 0, h: 0, r: 0 }, 800, 600))).toBe(shape(cutout({ x: 10, y: 20, w: 100, h: 50, r: 12 }, 800, 600)));
  });
});

describe("tip card placement", () => {
  it("sits inside a panel that fills the window at its bottom right, clear of the title at its top (F14)", () => {
    // the Apps dialog: 780 x 770 in a 1280 x 860 window
    const panel = litRect({ left: 250, top: 50, width: 780, height: 770 }, 24);
    const { transform, below } = cardPlacement(panel, "below", 1280, 860, 320);
    expect(below).toBe(false);
    expect(transform).toBe(`translate3d(${panel.x + panel.w - 320 - 24}px, calc(${panel.y + panel.h - 24}px - 100%), 0)`);
  });

  it("keeps a small anchor's card beside, below or above it", () => {
    const composer = litRect({ left: 400, top: 760, width: 800, height: 82 }, 24);
    expect(cardPlacement(composer, "above", 1280, 860, 320).transform).toBe(`translate3d(${Math.min(composer.x, 1280 - 320 - 12)}px, calc(${composer.y - 12}px - 100%), 0)`);
    const row = litRect({ left: 8, top: 680, width: 300, height: 40 }, 12);
    expect(cardPlacement(row, "right", 1280, 860, 320).beside).toBe(true);
  });
});
