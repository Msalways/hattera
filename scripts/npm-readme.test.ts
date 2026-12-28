import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { npmReadme } from "./npm-readme.mjs";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const page = npmReadme(readme);
const headings = (text: string) => [...text.matchAll(/^## (.+)$/gm)].map((match) => match[1]);

describe("the page on npm", () => {
  it("has every section of the README, and the commands", () => {
    expect(headings(page).filter((heading) => heading !== "Commands")).toEqual(headings(readme));
    expect(headings(page)).toContain("Commands");
  });

  it("has only full addresses, and no diagram npm cannot draw", () => {
    const targets = [...page.matchAll(/\]\(([^)]+)\)|<img src="([^"]+)"/g)].map((match) => match[1] ?? match[2]!);
    expect(targets.length).toBeGreaterThan(10);
    expect(targets.filter((target) => !target.startsWith("https://"))).toEqual([]);
    expect(page).not.toContain("mermaid");
  });

  it("leaves no empty fold where a diagram was, and keeps the others", () => {
    expect(page).not.toMatch(/<\/summary>\s*<\/details>/);
    expect(page).toContain("<summary>Stop Hattera</summary>");
  });

  it("is the same from a checkout with Windows line ends", () => {
    expect(npmReadme(readme.replace(/\n/g, "\r\n"))).toBe(page);
  });

  it("does not guess when the README has no License heading", () => {
    expect(() => npmReadme("# Hattera\n")).toThrow("License heading");
  });
});
