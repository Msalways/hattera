// The UI may not gain untyped calls to the server (UI-02, F2). A new call goes
// through a contract in shared/api and request() from src/lib/api.ts, which
// types the answer and checks it in development and tests.
// Counted per call in src/ (tests excluded). Each count must equal its number
// here, so a change that moves calls onto contracts lowers it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SRC = join(ROOT, "src");
/** The one place allowed to call fetch for the JSON API. */
const API_MODULE = "src/lib/api.ts";

const EXACT = {
  // api(path) with no type argument: the answer is `any`.
  untypedApi: 310,
  // fetch(...) anywhere in src/ but src/lib/api.ts: no contract, no check.
  // Some are not JSON API calls (blobs, data URLs, well-known files); they
  // count too, so a new one is a decision rather than a habit.
  rawFetch: 40,
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith(".d.ts") ? [path] : [];
  });
}

function countCalls(files: string[]): { untypedApi: number; rawFetch: number; where: { untypedApi: string[]; rawFetch: string[] } } {
  const where = { untypedApi: [] as string[], rawFetch: [] as string[] };
  for (const file of files) {
    const name = relative(ROOT, file).split("\\").join("/");
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const line = `${name}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
        if (node.expression.text === "api" && !node.typeArguments) where.untypedApi.push(line);
        if (node.expression.text === "fetch" && name !== API_MODULE) where.rawFetch.push(line);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { untypedApi: where.untypedApi.length, rawFetch: where.rawFetch.length, where };
}

describe("the UI gains no untyped server calls", () => {
  it("counts untyped api() calls and raw fetch calls exactly as written here", () => {
    const counted = countCalls(sourceFiles(SRC));
    const changed = (Object.keys(EXACT) as Array<keyof typeof EXACT>).flatMap((key) => {
      const n = counted[key];
      const written = EXACT[key];
      if (n > written) return [`${key}: ${n} calls, more than ${written}. Call the route through a contract in shared/api with request() from src/lib/api.ts`];
      if (n < written) return [`${key}: ${n} calls. Lower its number here to ${n}`];
      return [];
    });
    expect(changed, "See src/lib/api.ts").toEqual([]);
  });

  it("finds both kinds of call, typed or not, across lines", () => {
    const sample = join(ROOT, "scripts/testing/fixtures/api-call-ratchet-sample.ts");
    expect(countCalls([sample])).toMatchObject({ untypedApi: 2, rawFetch: 1 });
  });
});
