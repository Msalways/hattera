// Every package the server imports at runtime must be a production
// dependency. A devDependency works in a checkout and inside the bundle
// (scripts/bundle-server.mjs inlines it), but an install that resolves the
// server's imports from node_modules without dev packages breaks on it. `ws`
// was one such import (server/routes/terminal.ts).
//
// Every relative import must also name a file, of a kind the server build
// ships: tsc emits TypeScript, scripts/built-server-imports.mjs copies the
// rest and checks the built tree.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, extname, join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { completeServerBuild, COPIED_EXTENSIONS, missingImports } from "../scripts/built-server-imports.mjs";
import { temp } from "./testing/workspace-fixture.ts";

const root = join(import.meta.dirname, "..");

/** Imports that are not this package's to supply, with the reason. */
const SUPPLIED_ELSEWHERE: Record<string, string> = {
  // Loaded inside the pi process, which provides typebox; bundled with it
  // marked external (scripts/bundle-server.mjs).
  "server/drivers/pi-mcp-extension.ts typebox": "pi",
};

/** A file's path in the repository, written with `/` on every system. */
const inRepository = (file: string) => relative(root, file).split(sep).join("/");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "testing" || entry.name === "node_modules" ? [] : sourceFiles(path);
    return /\.(?:ts|mts|mjs)$/u.test(entry.name) && !/\.test\.|\.e2e\.|\.d\.ts$/u.test(entry.name) ? [path] : [];
  });
}

/** What a file loads at runtime: value imports and re-exports, side-effect
 * imports and dynamic imports. `import type` is erased. */
function runtimeSpecifiers(source: string): string[] {
  return [
    ...source.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?!type\s)[^;]*?\sfrom\s*["']([^"']+)["']/gu),
    ...source.matchAll(/(?:^|\n)\s*import\s*["']([^"']+)["']/gu),
    ...source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/gu),
  ].map((match) => match[1]!);
}

/** The package names among them. */
function runtimePackages(source: string): string[] {
  const specifiers = runtimeSpecifiers(source);
  const builtins = new Set(builtinModules);
  return [...new Set(specifiers
    .filter((specifier) => !specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("node:"))
    .map((specifier) => specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0]!)
    .filter((name) => !builtins.has(name)))];
}

describe("server runtime dependencies", () => {
  it("reads value, side-effect and dynamic imports and skips type-only ones", () => {
    expect(runtimePackages([
      'import { WebSocketServer } from "ws";',
      'import type { Knex } from "knex";',
      'import {\n  type A,\n  b,\n} from "@scope/pkg/sub";',
      'export { c } from "re-export";',
      'import "side-effect";',
      'const lazy = await import("lazy-pkg");',
      'import { readFileSync } from "node:fs";',
      'import { join } from "path";',
      'import { local } from "./local.ts";',
    ].join("\n")).sort()).toEqual(["@scope/pkg", "lazy-pkg", "re-export", "side-effect", "ws"]);
  });

  it("resolves every server import to a production dependency", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name: string; dependencies: Record<string, string> };
    const missing: string[] = [];
    for (const file of [...sourceFiles(join(root, "server")), ...sourceFiles(join(root, "shared"))]) {
      const path = inRepository(file);
      for (const name of runtimePackages(readFileSync(file, "utf8"))) {
        if (name === manifest.name || manifest.dependencies[name] || SUPPLIED_ELSEWHERE[`${path} ${name}`]) continue;
        missing.push(`${path}: ${name}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("imports by path only files that exist and that the server build ships", () => {
    const wrong: string[] = [];
    for (const file of [...sourceFiles(join(root, "server")), ...sourceFiles(join(root, "shared"))]) {
      for (const specifier of runtimeSpecifiers(readFileSync(file, "utf8")).filter((name) => /^\.\.?\//.test(name))) {
        const target = join(dirname(file), specifier);
        const shipped = extname(target) === ".ts" || COPIED_EXTENSIONS.includes(extname(target));
        if (!existsSync(target) || !shipped) wrong.push(`${inRepository(file)}: ${specifier}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("packages every file the desktop shell imports from outside its own folder", () => {
    const packaged = new Set(readFileSync(join(root, "electron-builder.yml"), "utf8").split(/\r?\n/));
    const missing = sourceFiles(join(root, "electron")).filter((file) => !file.endsWith("-test.mjs")).flatMap((file) =>
      runtimeSpecifiers(readFileSync(file, "utf8")).filter((name) => /^\.\.?\//.test(name))
        .map((name) => inRepository(join(dirname(file), name)))
        .filter((path) => !path.startsWith("electron") && !packaged.has(`  - ${path}`)));
    expect(missing).toEqual([]);
  });

  it("completes a build with the plain files it imports, and fails on one that is nowhere", async () => {
    const base = temp("omb-built-imports-");
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(base, path)), { recursive: true });
      writeFileSync(join(base, path), text);
    };
    write("source/shared/list.mjs", 'export { a } from "./deeper.mjs";');
    write("source/shared/deeper.mjs", "export const a = 1;");
    write("built/shared/redact.js", 'import { a } from "./list.mjs";\nimport "a-package";\nexport const text = `import "./not-an-import.mjs"`;\nexport { a };');
    expect(await missingImports(join(base, "built"))).toEqual([{ file: "shared/list.mjs", importers: ["shared/redact.js"] }]);
    expect(await completeServerBuild(join(base, "built"), join(base, "source"))).toEqual(["shared/list.mjs", "shared/deeper.mjs"]);
    expect(await missingImports(join(base, "built"))).toEqual([]);
    write("built/server/late.js", 'const load = () => import("./gone.js");\nexport { load };');
    await expect(completeServerBuild(join(base, "built"), join(base, "source"))).rejects.toThrow(/server\/gone\.js \(from server\/late\.js\)/);
  });
});
