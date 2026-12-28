import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { npmDescription, npmReadme } from "./npm-readme.mjs";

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

  it("is described by what the README says first, in one plain line", () => {
    const line = npmDescription(readme);
    expect(readme.slice(0, readme.indexOf(line))).not.toMatch(/^## /m);
    expect(line).toMatch(/^Run the coding agents you already use .*\.$/);
    expect(line).not.toMatch(/[*\n\r]/);
    expect(npmDescription(readme.replace(/\n/g, "\r\n"))).toBe(line);
    // The script that writes the package takes it from there.
    expect(readFileSync(new URL("./build-npm-package.mjs", import.meta.url), "utf8")).toContain("description: npmDescription(readme),");
  });

  it("does not guess when the README has no License heading or no first line", () => {
    expect(() => npmReadme("# Hattera\n")).toThrow("License heading");
    expect(() => npmDescription("# Hattera\n")).toThrow("first line in bold");
  });
});
