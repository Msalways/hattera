// One CI shard of a stacked PR's changed-only vitest run (docs/ci.md,
// "Stacked PRs"). scripts/ci-scope.mjs picks the changed paths; this hands
// them to `vitest related`, which runs every test file that is, or imports,
// one of them. The paths arrive as JSON in an environment variable and go to
// vitest as separate arguments, never through a shell: a PR names its files.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** A newline, tab or other control character in a path. */
const hasControlCharacter = (text) => [...text].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);

/** The `vitest related` arguments for one shard, or an error for input that
 * did not come from ci-scope.mjs. An empty list is valid: nothing to run. */
export function relatedArgs(shard, relatedJson) {
  if (typeof shard !== "string" || !/^[1-9]\d*\/[1-9]\d*$/.test(shard)) throw new Error(`Invalid shard ${JSON.stringify(shard)}`);
  let related;
  try {
    related = JSON.parse(relatedJson ?? "");
  } catch {
    throw new Error("OMB_VITEST_RELATED is not JSON");
  }
  if (!Array.isArray(related)) throw new Error("OMB_VITEST_RELATED is not a JSON array");
  for (const file of related) {
    // A leading dash would read as a vitest flag; a dot segment leaves the repo.
    if (typeof file !== "string" || !file || file.startsWith("-") || hasControlCharacter(file)
      || file.split("/").some((part) => !part || part === "." || part === "..")) {
      throw new Error(`Unexpected related path ${JSON.stringify(file)}`);
    }
  }
  return {
    related,
    args: ["related", "--run", `--shard=${shard}`, "--reporter=default", "--reporter=github-actions", ...related],
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { related, args } = relatedArgs(process.argv[2], process.env.OMB_VITEST_RELATED);
  const base = process.env.OMB_PR_BASE_REF || "its base branch";
  const lines = [
    `Stacked PR onto ${base}: this run checks only the tests related to ${related.length} changed path(s).`,
    "The full suite runs on the PR into main, in the merge queue and on main.",
  ];
  if (related.length === 0) lines.push("No changed path has related tests, so there is nothing to run here.");
  console.log(`${lines.join("\n")}\n${related.map((file) => `  ${file}`).join("\n")}`);
  console.log(`::notice title=Changed-only vitest run::${lines.join(" ")}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n\n")}\n`);
  if (related.length === 0) process.exit(0);
  // vitest prints "No test files found, exiting with code 0" when no test
  // relates to these paths, and the duration-sequencer line names this
  // shard's share of the related files.
  const vitest = join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");
  const result = spawnSync(process.execPath, [vitest, ...args], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
