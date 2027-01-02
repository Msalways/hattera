import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { npmDescription, npmReadme } from "./npm-readme.mjs";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const page = npmReadme(readme, "9.8.7");
const headings = (text: string) => [...text.matchAll(/^## (.+)$/gm)].map((match) => match[1]);

describe("the page on npm", () => {
  it("has every section of the README, and says how to install, start and stop", () => {
    expect(headings(page)).toEqual(headings(readme));
    for (const command of ["npm install -g hattera", "hattera web", "hattera stop"]) expect(page).toContain(command);
  });

  it("has only full addresses, and no diagram npm cannot draw", () => {
    const targets = [...page.matchAll(/\]\(([^)]+)\)|<img src="([^"]+)"/g)].map((match) => match[1] ?? match[2]!);
    expect(targets.length).toBeGreaterThan(10);
    expect(targets.filter((target) => !target.startsWith("https://"))).toEqual([]);
    expect(page).not.toContain("mermaid");
  });

  // npm draws no diagram, and a screen reader or an AI tool sees no picture.
  it("says in words what its pictures show", () => {
    const pictures = [...readme.matchAll(/<img [^>]*>/g)].map((match) => match[0]);
    expect(pictures.length).toBeGreaterThan(1);
    expect(pictures.filter((picture) => !/ alt="[^"]{5,}"/.test(picture))).toEqual([]);
  });

  it("has the same figures in the token chart, its description and the table", () => {
    const chart = readFileSync(new URL("../docs/images/tokens-per-provider.svg", import.meta.url), "utf8");
    const drawn = (name: string) => [...chart.matchAll(new RegExp(`<text class="${name}"[^>]*>([^<]+)</text>`, "g"))].map((match) => match[1]!);
    const rows = [...readme.matchAll(/^\| [^|]+ \| ([\d,]+) \| ([\d,]+) \| (\d+% less) \|$/gm)].map((match) => match.slice(1, 4));
    expect(rows.length).toBe(4);
    expect(rows).toEqual(drawn("value").map((before, index) => [before, drawn("strong")[index], drawn("less")[index]]));
    const words = /tokens-per-provider\.svg"[^>]* alt="([^"]+)"/.exec(readme)![1]!;
    expect(chart).toContain(words);
    for (const [before, now, less] of rows) expect(words).toContain(`${before} to ${now} (${less})`);
  });

  it("says its own version, and the README names none by hand", () => {
    expect(page).toContain("This page is about version 9.8.7.");
    expect(page).not.toContain("<!--");
    expect(readme).not.toMatch(/\b\d+\.\d+\.\d+\b/);
    expect(() => npmReadme("# Hattera\n", "9.8.7")).toThrow("npm: version");
  });

  it("leaves no empty fold where a diagram was, and keeps the others", () => {
    expect(page).not.toMatch(/<\/summary>\s*<\/details>/);
    expect(page).toContain("<summary><b>Troubleshooting</b></summary>");
  });

  it("is the same from a checkout with Windows line ends", () => {
    expect(npmReadme(readme.replace(/\n/g, "\r\n"), "9.8.7")).toBe(page);
  });

  it("is described by what the README says first, in one plain line", () => {
    const line = npmDescription(readme);
    expect(readme.slice(0, readme.indexOf(line))).not.toMatch(/^## /m);
    expect(line).toMatch(/^Run the AI agents you already use .*\.$/);
    expect(line).not.toMatch(/[*\n\r]/);
    expect(npmDescription(readme.replace(/\n/g, "\r\n"))).toBe(line);
    // The script that writes the package takes it from there.
    expect(readFileSync(new URL("./build-npm-package.mjs", import.meta.url), "utf8")).toContain("description: npmDescription(readme),");
  });

  it("does not guess when the README has no first line", () => {
    expect(() => npmDescription("# Hattera\n")).toThrow("first line in bold");
  });
});
