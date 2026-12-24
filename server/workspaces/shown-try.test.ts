// What the project page shows of a try once the commands changed.
import { describe, expect, it } from "vitest";

import type { ComponentTry, ProjectCommandView, TriedCommand, TryOutcome } from "../../shared/projects.ts";
import { tryOfSaved } from "./shown-try.ts";

const AT = 500;
const saved = (kind: ProjectCommandView["kind"], text: string, outcome: TryOutcome | null, more: Partial<ProjectCommandView> = {}): ProjectCommandView => ({
  kind, cmd: text.split(" "), cwdRel: "", gate: outcome === "passed", lastTry: outcome && { outcome, at: AT, sha: "s", ...(outcome === "failed" ? { exitCode: 1 } : {}) }, ...more,
});
const ran = (kind: TriedCommand["kind"], command: string, outcome: TryOutcome, output: string, more: Partial<TriedCommand> = {}): TriedCommand => ({
  kind, cmd: command.split(" "), cwdRel: "", command, outcome, exitCode: outcome === "failed" ? 1 : 0, durationMs: 1, files: null, filesFrom: null, skippedFiles: [], leftFiles: [], movedTo: null, output: [output], ...more,
});
const finished = (...commands: TriedCommand[]): ComponentTry => ({ state: "finished", startedAt: 1, finishedAt: AT, branch: "main", sha: "s", setupFailure: null, leftFiles: [], commands, kept: null });
const outputs = (shown: ComponentTry | null) => (shown?.state === "finished" ? shown.commands.map((command) => command.output[0]) : shown);

describe("the latest try, for the commands saved now", () => {
  const latest = finished(ran("test", "npm test", "passed", "a"), ran("lint", "npm run lint", "failed", "b"), ran("check", "npm test", "passed", "c"));

  it("leaves out commands removed, edited or saved again since, and is gone when none is left", () => {
    expect(outputs(tryOfSaved(latest, [saved("test", "npm test", "passed"), saved("lint", "npm run lint", "failed"), saved("check", "npm test", "passed")]))).toEqual(["a", "b", "c"]);
    expect(outputs(tryOfSaved(latest, [saved("test", "npm test", "passed")]))).toEqual(["a"]);
    // An edited command, and one removed and added again, carry no try.
    expect(outputs(tryOfSaved(latest, [saved("test", "npm test", null, { cwdRel: "web" }), saved("lint", "npm run lint", "failed")]))).toEqual(["b"]);
    expect(tryOfSaved(latest, [saved("test", "npm test", null)])).toBeNull();
    expect(tryOfSaved(latest, [])).toBeNull();
  });

  it("tells two apart that read alike, by folder and by argument list, when one is removed", () => {
    const twice = finished(ran("test", "npm test", "passed", "in a", { cwdRel: "a" }), ran("test", "npm test", "passed", "in b", { cwdRel: "b" }),
      ran("lint", "npm run lint", "passed", "three"), ran("lint", "npm run lint", "passed", "two", { cmd: ["npm", "run lint"] }));
    const [a, b, three, two] = [saved("test", "npm test", "passed", { cwdRel: "a" }), saved("test", "npm test", "passed", { cwdRel: "b" }), saved("lint", "npm run lint", "passed"),
      saved("lint", "npm run lint", "passed", { cmd: ["npm", "run lint"] })] as const;
    expect(outputs(tryOfSaved(twice, [a, b, three, two]))).toEqual(["in a", "in b", "three", "two"]);
    expect(outputs(tryOfSaved(twice, [b, two]))).toEqual(["in b", "two"]);
    expect(outputs(tryOfSaved(twice, [a, three]))).toEqual(["in a", "three"]);
  });

  it("passes on a try that runs, one that broke, and none", () => {
    const running: ComponentTry = { state: "running", startedAt: 1 };
    const broken: ComponentTry = { state: "error", startedAt: 1, finishedAt: 2, error: "x" };
    expect([running, broken, null].map((each) => tryOfSaved(each, []))).toEqual([running, broken, null]);
  });
});
