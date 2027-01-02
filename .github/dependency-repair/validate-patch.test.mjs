import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { validateStaged } from "./validate-patch.mjs";

function withRepo(fn) {
  const cwd = mkdtempSync(join(tmpdir(), "hattera-dependency-repair-"));
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
  const write = (name, text) => {
    const path = join(cwd, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  try {
    git("init", "-q");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Test");
    write("src/example.ts", "export const value = 1;\n");
    git("add", ".");
    git("commit", "-qm", "base");
    fn({ cwd, git, write });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("permits ordinary source and new tests", () => withRepo(({ cwd, git, write }) => {
  write("src/example.ts", "export const value = 2;\n");
  write("src/example.test.ts", "export const expected = 2;\n");
  git("add", ".");
  assert.match(validateStaged(cwd), /example.test.ts/);
}));
for (const path of [".github/workflows/ci.yml", "package.json", "src/package.json", "src/vitest.config.ts", "server/testing/helper.ts", "src/.hidden.ts"]) {
  test("rejects " + path, () => withRepo(({ cwd, git, write }) => {
    write(path, "changed\n");
    git("add", ".");
    assert.throws(() => validateStaged(cwd), /Disallowed/);
  }));
}
test("rejects deletion", () => withRepo(({ cwd, git }) => {
  git("rm", "src/example.ts");
  assert.throws(() => validateStaged(cwd), /Disallowed/);
}));
test("rejects symlinks", () => withRepo(({ cwd, git }) => {
  symlinkSync("example.ts", join(cwd, "src/link.ts"));
  git("add", ".");
  assert.throws(() => validateStaged(cwd), /Disallowed/);
}));
test("rejects empty patch", () => withRepo(({ cwd }) => {
  assert.throws(() => validateStaged(cwd), /No migration/);
}));
