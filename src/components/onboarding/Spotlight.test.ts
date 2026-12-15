// F7: the tour's spotlight follows the corners of what it lights. A square
// cutout and ring around the round message box read as another control.
import { describe, expect, it } from "vitest";
import { cutout, litRect } from "./Spotlight";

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
