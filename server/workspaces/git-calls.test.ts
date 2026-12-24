// Every git call in the server names a git folder a worker cannot write
// (own-git.ts): the project's own, or the one Hattera makes for a call on a
// work copy. This reads the source for calls that name anything else, so a
// new one is looked at; what the calls do is in worker-settings.test.ts.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const SERVER = join(import.meta.dirname, "..");
/** Hattera's folder for one call (WorkCopyGit.gitDir). */
const OWN = ["git.gitDir", "own.gitDir"];
/** The project's git folder. */
const PROJECT = ["gitDir", "where.gitDir", "located.gitDir", "projectGitDir", "common", "join(project.folder, project.gitDirName)"];
/** Files that start git themselves, each with why no worker's settings are read. */
const STARTERS: Record<string, string> = {
  "workspaces/git.ts": "the runner the others use",
  "checkpoints.ts": "a shadow repository in Hattera's data folder, with settings of its own",
  "working-files.ts": "ls-files in a folder that is no work copy, with the file monitor off",
  "drivers/acp/opencode-go.ts": "a repository of Hattera's own, for listing models",
};

const sources = readdirSync(SERVER, { recursive: true, encoding: "utf8" }).map((name) => name.replaceAll("\\", "/"))
  .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.startsWith("testing/"))
  .map((name) => ({ name, text: readFileSync(join(SERVER, name), "utf8") }));

/** The first argument of the call whose arguments begin at `from`. */
function firstArgument(text: string, from: number): string {
  let depth = 0;
  let at = from;
  for (; depth > 0 || !",)".includes(text[at]!); at += 1) depth += "([{".includes(text[at]!) ? 1 : ")]}".includes(text[at]!) ? -1 : 0;
  return text.slice(from, at).trim();
}

it("git is started by the files known for it, and no others", () => {
  const starting = sources.filter(({ text }) => /\b(?:execFile|execFileSync|exec|spawn|spawnSync|run)\(\s*"git"/.test(text)).map(({ name }) => name);
  expect(starting.sort()).toEqual(Object.keys(STARTERS).sort());
});

it("each call on a repository names the project's git folder or Hattera's own", () => {
  const others: string[] = [];
  for (const { name, text } of sources) {
    // These have a runner of their own, which names no folder.
    if (name in STARTERS && name !== "workspaces/git.ts") continue;
    for (const call of text.matchAll(/(?<![\w.]|function )(?:runGit|runGitBytes|cloneShared)\(/g)) {
      const folder = firstArgument(text, call.index + call[0].length);
      if (![...OWN, ...PROJECT].includes(folder)) others.push(`${name}: ${folder}`);
    }
  }
  // `admin` in git-kind.ts is another name for Hattera's own, but for a
  // review's clone while Hattera makes it, before any reviewer is there.
  expect([...new Set(others)]).toEqual(["workspaces/git-kind.ts: admin"]);
  const { text } = sources.find(({ name }) => name === "workspaces/git-kind.ts")!;
  expect([...new Set([...text.matchAll(/const admin = ([^;\n]+);/g)].map((found) => found[1]))].sort()).toEqual(['join(path, ".git")', "own.gitDir"]);
  expect(text.match(/const admin = join\(path, "\.git"\);/g)).toHaveLength(1);
});
