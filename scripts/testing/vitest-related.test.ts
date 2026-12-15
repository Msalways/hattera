import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { relatedArgs } from "./vitest-related.mjs";

const script = fileURLToPath(new URL("./vitest-related.mjs", import.meta.url));

describe("a stacked PR's changed-only vitest shard", () => {
  it("passes each changed path to vitest related as its own argument", () => {
    expect(relatedArgs("3/8", JSON.stringify(["src/App.tsx", "server/a b.ts"]))).toEqual({
      related: ["src/App.tsx", "server/a b.ts"],
      args: ["related", "--run", "--shard=3/8", "--reporter=default", "--reporter=github-actions", "src/App.tsx", "server/a b.ts"],
    });
  });

  it.each([
    ["a missing list", "3/8", undefined],
    ["text that is not JSON", "3/8", "src/App.tsx"],
    ["an object", "3/8", "{}"],
    ["a path read as a flag", "3/8", JSON.stringify(["--watch"])],
    ["a path leaving the repo", "3/8", JSON.stringify(["../secret.ts"])],
    ["an absolute path", "3/8", JSON.stringify(["/etc/passwd"])],
    ["a control character", "3/8", JSON.stringify(["src/a\nb.ts"])],
    ["a bad shard", "3", "[]"],
    ["a shard flag", "--shard=1/8", "[]"],
  ])("refuses %s", (_, shard, related) => {
    expect(() => relatedArgs(shard, related)).toThrow();
  });

  it("passes with a clear message when no path has related tests", () => {
    const directory = mkdtempSync(join(tmpdir(), "omb-vitest-related-"));
    try {
      const summary = join(directory, "summary.md");
      const result = spawnSync(process.execPath, [script, "2/8"], {
        env: { ...process.env, OMB_VITEST_RELATED: "[]", OMB_PR_BASE_REF: "v2/below", GITHUB_STEP_SUMMARY: summary },
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Stacked PR onto v2/below: this run checks only the tests related to 0 changed path(s).");
      expect(result.stdout).toContain("No changed path has related tests, so there is nothing to run here.");
      expect(result.stdout).toContain("::notice title=Changed-only vitest run::");
      expect(readFileSync(summary, "utf8")).toContain("The full suite runs on the PR into main, in the merge queue and on main.");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
