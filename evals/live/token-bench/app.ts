// The apps the token benchmark builds, and the two requests each run gets. The
// same files and the same words for every setup: what differs is only who does
// the work (claude-alone.ts, hattera.ts).
//
// Each job has its spec, its change and its hidden checks in jobs/<job>.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const JOBS = {
  /** Four small modules that lean on each other: an ordinary single task. */
  trip: { project: "trip-splitter", data: "trips.json", checks: [16, 22] },
  /** Seven modules that do not know each other and a server that joins them:
   * work a team can share out. */
  notebook: { project: "team-notebook", data: "notebook.json", checks: [27, 37] },
} as const;
export type Job = keyof typeof JOBS;
export const isJob = (name: string | undefined): name is Job => name !== undefined && Object.hasOwn(JOBS, name);

/** A text of the job, with the same line ends on every computer. */
const textOf = (job: Job, name: "SPEC.md" | "CHANGE.md"): string =>
  readFileSync(fileURLToPath(new URL(`./jobs/${job}/${name}`, import.meta.url)), "utf8").replaceAll("\r\n", "\n");

const filesOf = (job: Job): Record<string, string> => ({
  "package.json": `${JSON.stringify({ name: JOBS[job].project, version: "0.1.0", private: true, type: "module", scripts: { test: "node --test", start: "node src/server.js" } }, null, 2)}\n`,
  ".gitignore": `node_modules/\n${JOBS[job].data}\n`,
  "SPEC.md": textOf(job, "SPEC.md"),
  // One test from the start, so the project's test command passes on the
  // default branch before anybody works: Hattera checks work only with a
  // command that did.
  "test/project.test.js": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { readFileSync } from "node:fs";\n\ntest("the project is an ES module package", () => {\n  assert.equal(JSON.parse(readFileSync("package.json", "utf8")).type, "module");\n});\n`,
});

/** The benchmark's own commits, as the person who owns the project. */
export const OWNER = { name: "Bench Owner", email: "bench@example.invalid" };
export const git = (folder: string, ...args: string[]): string =>
  execFileSync("git", ["-C", folder, "-c", `user.name=${OWNER.name}`, "-c", `user.email=${OWNER.email}`, "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });

/** The project as it is before the first request, on branch main. */
export function writeProject(folder: string, job: Job): void {
  for (const [name, text] of Object.entries(filesOf(job))) {
    mkdirSync(join(folder, name, ".."), { recursive: true });
    writeFileSync(join(folder, name), text);
  }
  git(folder, "init", "-q", "-b", "main");
  git(folder, "add", "-A");
  git(folder, "commit", "-q", "-m", "Start with the spec");
}

/** What the owner does between the two requests: keeps the work, and adds the
 * description of the change. */
export function addChange(folder: string, job: Job): void {
  writeFileSync(join(folder, "CHANGE.md"), textOf(job, "CHANGE.md"));
  git(folder, "add", "-A");
  git(folder, "commit", "-q", "-m", "Keep the app; describe the change");
}

/** The two requests. A team is asked for the same result, and told who has
 * which work and where the code lives. How many pieces to make is the lead's
 * own choice: asking for a split would measure this text, not Hattera. */
export function requests(job: Job, team: { builder: string; verifier: string; folder: string; registered: boolean } | null): [string, string] {
  const build = "Build the app described in SPEC.md, with its README and tests. Finish only when all of it is there and npm test passes.";
  const change = "Now make the changes described in CHANGE.md. Finish only when all of them are there and npm test passes.";
  if (!team) return [build, change];
  const where = team.registered ? `The code is the project ${JOBS[job].project}, in ${team.folder}.` : `The code is in ${team.folder}.`;
  const how = `You lead a team: ${team.builder} does the building and ${team.verifier} checks finished work. Decide yourself how many pieces to hand over, one or more. The finished app has to be together in one place. Report back when everything is done.`;
  return [`${build} ${where} ${how}`, `${change} ${where} ${how}`];
}
