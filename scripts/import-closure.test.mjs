import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { importClosure, stage } from "./testing/import-closure.mjs";

const repository = join(dirname(fileURLToPath(import.meta.url)), "..");
const made = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A folder holding these files. */
function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "import-closure-"));
  made.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

describe("the files a script needs where it is copied to", () => {
  it("follows relative imports of every form, through the files they lead to", () => {
    const root = tree({
      "scripts/run.ts": 'import { a } from "../server/a.ts";\nimport "../server/side.ts";\nconst later = () => import("../server/later.ts");\n',
      "server/a.ts": 'import {\n  b,\n  type B,\n} from "./deep/b.ts";\nexport { c } from "./c.ts";\nexport const a = 1;\n',
      "server/deep/b.ts": 'import { join } from "node:path";\nexport const b = join("x");\n',
      "server/c.ts": "export const c = 1;\n",
      "server/side.ts": "export {};\n",
      "server/later.ts": "export {};\n",
      "server/unused.ts": "export {};\n",
    });
    expect(importClosure(["scripts/run.ts"], root).sort()).toEqual([
      "scripts/run.ts", "server/a.ts", "server/c.ts", "server/deep/b.ts", "server/later.ts", "server/side.ts",
    ]);
  });

  it("leaves out what only names types, and what a comment mentions", () => {
    const root = tree({
      "run.ts": 'import type { T } from "./types.ts";\nexport type { U } from "./more-types.ts";\n// import { x } from "./commented.ts";\n/* import "./blocked.ts"; */\nexport const n = 1;\n',
    });
    expect(importClosure(["run.ts"], root)).toEqual(["run.ts"]);
  });

  it("names the file that imports an installed package", () => {
    const root = tree({ "run.ts": 'import { a } from "./a.ts";\n', "a.ts": 'import ws from "ws";\nexport const a = ws;\n' });
    expect(() => importClosure(["run.ts"], root)).toThrow('a.ts imports the package "ws"');
  });

  it("names the file whose import does not exist", () => {
    const root = tree({ "run.ts": 'import { a } from "./gone.ts";\n' });
    expect(() => importClosure(["run.ts"], root)).toThrow("run.ts imports gone.ts, which does not exist");
  });

  it("gives the same paths on every system, whatever separator the entry was written with", () => {
    const root = tree({ "scripts/run.ts": 'import { a } from "../server/a.ts";\n', "server/a.ts": "export const a = 1;\n" });
    expect(importClosure([join("scripts", "run.ts")], root)).toEqual(["scripts/run.ts", "server/a.ts"]);
  });

  it("copies each file under its own path", () => {
    const root = tree({ "scripts/run.ts": 'import { a } from "../server/a.ts";\n', "server/a.ts": "export const a = 1;\n" });
    const dir = mkdtempSync(join(tmpdir(), "import-closure-staged-"));
    made.push(dir);
    stage(["scripts/run.ts"], dir, root);
    expect(readFileSync(join(dir, "server/a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(existsSync(join(dir, "scripts/run.ts"))).toBe(true);
  });
});

describe("what the image's smoke test copies into a container", () => {
  // These run inside the built image, which holds the bundled server and no
  // source. Each must stay a set of files that needs nothing installed.
  for (const entry of [
    "scripts/testing/verify-provider-process-stop.ts",
    "scripts/testing/verify-public-provider-installs.mjs",
    "scripts/testing/verify-public-provider-auth.mjs",
  ]) {
    it(`${entry} and what it imports can be copied whole`, () => {
      const files = importClosure([entry], repository);
      expect(files[0]).toBe(entry);
      for (const file of files) expect(existsSync(join(repository, file))).toBe(true);
    });
  }

  it("the process-stop check brings the file that starts processes and what that file needs", () => {
    const files = importClosure(["scripts/testing/verify-provider-process-stop.ts"], repository);
    expect(files).toContain("server/procs.ts");
    // Whatever procs.ts imports today is in the list, without anyone naming it.
    // What only names types is gone when it runs, so it is not copied.
    const direct = [...readFileSync(join(repository, "server/procs.ts"), "utf8").matchAll(/^import (?!type\b)[^;]*?from "(\.\/[^"]+)"/gm)].map((m) => `server/${m[1].slice(2)}`);
    expect(direct.length).toBeGreaterThan(0);
    for (const file of direct) expect(files).toContain(file);
  });
});
