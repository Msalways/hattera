import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const sharedDialog = readFileSync(new URL("./SharedDialog.tsx", import.meta.url), "utf8");

describe("shared dialog focus ring", () => {
  it("uses the spec Focus token on Hattera and Midnight, not the accent or error red", () => {
    expect(css).toMatch(/\[data-skin="hattera"\] \[data-shared-dialog\] \{ --color-focus: #1d4ed8; \}/i);
    expect(css).toMatch(/\[data-skin="midnight"\] \[data-shared-dialog\] \{ --color-focus: #93c5fd; \}/i);
  });
  it("marks the dialog surface so the token applies to every control inside it", () => {
    expect(sharedDialog).toContain('data-shared-dialog=""');
  });
});
