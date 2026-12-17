// Every package the server imports at runtime must be a production
// dependency. A devDependency works in a checkout and inside the bundle
// (scripts/bundle-server.mjs inlines it), but an install that resolves the
// server's imports from node_modules without dev packages breaks on it. `ws`
// was one such import (server/routes/terminal.ts).
import { readFileSync, readdirSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");

/** Imports that are not this package's to supply, with the reason. */
const SUPPLIED_ELSEWHERE: Record<string, string> = {
  // Loaded inside the pi process, which provides typebox; bundled with it
  // marked external (scripts/bundle-server.mjs).
  "server/drivers/pi-mcp-extension.ts typebox": "pi",
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "testing" || entry.name === "node_modules" ? [] : sourceFiles(path);
    return /\.(?:ts|mts|mjs)$/u.test(entry.name) && !/\.test\.|\.e2e\.|\.d\.ts$/u.test(entry.name) ? [path] : [];
  });
}

/** Package names a file loads at runtime: value imports and re-exports,
 * side-effect imports and dynamic imports. `import type` is erased. */
function runtimePackages(source: string): string[] {
  const specifiers = [
    ...source.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?!type\s)[^;]*?\sfrom\s*["']([^"']+)["']/gu),
    ...source.matchAll(/(?:^|\n)\s*import\s*["']([^"']+)["']/gu),
    ...source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/gu),
  ].map((match) => match[1]!);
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
      const path = relative(root, file);
      for (const name of runtimePackages(readFileSync(file, "utf8"))) {
        if (name === manifest.name || manifest.dependencies[name] || SUPPLIED_ELSEWHERE[`${path} ${name}`]) continue;
        missing.push(`${path}: ${name}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
