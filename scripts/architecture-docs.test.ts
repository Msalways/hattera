import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The README sends developers to pages that name the files doing the work. A
// file that moves takes its link along, or this fails.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const folder = join(root, "docs", "architecture");
const architecture = readdirSync(folder).filter((name) => name.endsWith(".md")).map((name) => join(folder, name));
const pages = [join(root, "README.md"), join(root, "docs", "guide.md"), ...architecture];
const read = (file: string) => readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const anchors = (text: string) => new Set([...text.matchAll(/^#{1,6} (.+)$/gm)].map((match) =>
  match[1]!.toLowerCase().replace(/[^\p{L}\p{N}_\- ]/gu, "").trim().replaceAll(" ", "-")));

describe("the README and the pages behind it", () => {
  it.each(pages.map((file) => [relative(root, file), file]))("%s links only to what is there", (_name, file) => {
    const text = read(file);
    const broken = [...text.matchAll(/\]\(([^)\s]+)\)|<img src="([^"]+)"/g)].map((match) => match[1] ?? match[2]!)
      .filter((target) => !/^(?:https?:|mailto:)/.test(target))
      .filter((target) => {
        const [path, anchor] = target.split("#") as [string, string?];
        const to = path ? join(dirname(file), path) : file;
        if (!existsSync(to)) return true;
        return anchor !== undefined && !(statSync(to).isFile() && anchors(read(to)).has(anchor));
      });
    expect(broken).toEqual([]);
  });

  it.each(architecture.map((file) => [relative(folder, file), file]))("architecture/%s has a diagram and can be reached from the README", (name, file) => {
    expect(read(file)).toContain("```mermaid\n");
    expect(read(pages[0]!)).toContain(`](docs/architecture/${name})`);
  });
});
