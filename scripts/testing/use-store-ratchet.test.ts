// The UI may not gain readers of the whole app state (UI-05, F3). useStore()
// re-renders its caller for every change to any part of the state, a live
// frame for any bot or a streamed token on any thread included. A new view
// reads what it shows through useAppSelector() or the resource hooks in
// src/state/resources.ts, and sends through useStoreActions().
// Counted per call in src/ (tests excluded, the store module itself
// excluded). The count must equal the number here, so a change that moves
// a view off useStore() lowers it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SRC = join(ROOT, "src");
const STORE_MODULE = "src/state/store.tsx";

// 202 calls in 153 files before UI-05.
const EXACT = { useStoreCalls: 99 };

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith(".d.ts") ? [path] : [];
  });
}

function countUseStoreCalls(files: string[]): { useStoreCalls: number; where: string[] } {
  const where: string[] = [];
  for (const file of files) {
    const name = relative(ROOT, file).split("\\").join("/");
    if (name === STORE_MODULE) continue;
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "useStore") {
        where.push(`${name}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { useStoreCalls: where.length, where };
}

describe("the UI gains no readers of the whole app state", () => {
  it("counts useStore() calls exactly as written here", () => {
    const { useStoreCalls } = countUseStoreCalls(sourceFiles(SRC));
    const written = EXACT.useStoreCalls;
    const changed = useStoreCalls > written
      ? [`useStore(): ${useStoreCalls} calls, more than ${written}. Read what the view shows with useAppSelector() or src/state/resources.ts, and send with useStoreActions()`]
      : useStoreCalls < written ? [`useStore(): ${useStoreCalls} calls. Lower its number here to ${useStoreCalls}`] : [];
    expect(changed, "See src/state/app-store.ts").toEqual([]);
  });

  it("finds calls in any position, and not other names", () => {
    const sample = join(ROOT, "scripts/testing/fixtures/use-store-ratchet-sample.tsx");
    expect(countUseStoreCalls([sample]).useStoreCalls).toBe(2);
  });
});
