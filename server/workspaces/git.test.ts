// The runner's one ref write at a time (git.ts). A hook git calls while it
// holds a ref's lock shows whether two calls were inside at once.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { plantSecrets } from "../testing/planted-env.ts";
import { fixtureRepo, mainGit, temp, worktreeGit } from "../testing/workspace-fixture.ts";
import { gitEnv, runGit, SIGNS } from "./git.ts";

it("ref writes of one repository never overlap, from its worktrees too, and one that fails holds up nothing", async () => {
  const repo = fixtureRepo({ setup: null });
  const gitDir = join(repo, ".pgit");
  const worktree = join(temp("omb-ref-writes-"), "w");
  mainGit(repo, "worktree", "add", "-q", "--detach", worktree);
  const head = mainGit(repo, "rev-parse", "HEAD").trim();
  mainGit(repo, "update-ref", "refs/hattera/review/one", head);
  const hooks = temp("omb-ref-hooks-");
  const log = join(hooks, "log");
  writeFileSync(log, "");
  mkdirSync(hooks, { recursive: true });
  const quoted = `'${log.replaceAll("\\", "/")}'`;
  writeFileSync(join(hooks, "reference-transaction"), `#!/bin/sh\n[ "$1" = prepared ] || exit 0\necho in >> ${quoted}\nsleep 0.3\necho out >> ${quoted}\n`, { mode: 0o755 });
  const options = { config: { "core.hooksPath": hooks } };
  const results = await Promise.allSettled([
    runGit(gitDir, ["update-ref", "-d", "refs/hattera/review/one"], options),
    runGit(gitDir, ["update-ref", "refs/hattera/review/broken", "not-a-commit"], options),
    runGit(worktreeGit(worktree, "rev-parse", "--absolute-git-dir").trim(), ["update-ref", "refs/hattera/review/two", head], options),
    runGit(gitDir, ["update-ref", "refs/hattera/review/three", head], options),
  ]);
  expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected", "fulfilled", "fulfilled"]);
  const steps = readFileSync(log, "utf8").trim().split("\n");
  expect(steps.length).toBeGreaterThanOrEqual(6);
  expect(steps).toEqual(steps.map((_step, index) => (index % 2 ? "out" : "in")));
  expect(mainGit(repo, "for-each-ref", "--format=%(refname)", "refs/hattera/review").trim().split("\n")).toEqual(["refs/hattera/review/three", "refs/hattera/review/two"]);
});

it("gives a filter named in the repository's settings none of the keys this process holds", async () => {
  const repo = fixtureRepo({ setup: null });
  const printed = join(temp("omb-filter-env-"), "printed").replaceAll("\\", "/");
  mainGit(repo, "config", "filter.spy.clean", `env > '${printed}'; cat`);
  writeFileSync(join(repo, ".gitattributes"), "*.txt filter=spy\n");
  writeFileSync(join(repo, "a.txt"), "changed\n");
  const planted = plantSecrets();
  try {
    await runGit(join(repo, ".pgit"), ["hash-object", "--path=a.txt", "a.txt"], { cwd: repo, workTree: repo });
    const env = readFileSync(printed, "utf8");
    expect(env).toMatch(/^PATH=/m);
    expect(planted.leaked(env)).toEqual([]);
    // Only the call that makes a commit may reach the agent that signs it.
    expect(gitEnv()).not.toHaveProperty("SSH_AUTH_SOCK");
    expect(gitEnv({}, SIGNS)).toMatchObject({ SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK });
  } finally {
    planted.restore();
  }
});
