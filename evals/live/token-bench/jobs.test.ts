// The jobs' own files: no model, no server.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { addChange, git, isJob, JOBS, requests, writeProject, type Job } from "./app.ts";

describe.each(Object.keys(JOBS) as Job[])("job %s", (job) => {
  it("counts its hidden checks right", async () => {
    const { default: checksOf } = (await import(`./jobs/${job}/checks.mjs`)) as { default: (tools: object) => Array<[number, string, unknown]> };
    const checks = checksOf({});
    expect([checks.filter(([stage]) => stage === 1).length, checks.length]).toEqual([...JOBS[job].checks]);
    expect(new Set(checks.map(([, name]) => name)).size).toBe(checks.length);
  });

  it("starts with the spec and gets the change later, both committed", () => {
    const folder = mkdtempSync(join(tmpdir(), "token-bench-job-"));
    writeProject(folder, job);
    expect(git(folder, "ls-files").trim().split("\n")).toEqual([".gitignore", "SPEC.md", "package.json", "test/project.test.js"]);
    addChange(folder, job);
    expect(readFileSync(join(folder, "CHANGE.md"), "utf8")).toMatch(/^# Changes\n/);
    expect(git(folder, "status", "--porcelain")).toBe("");
  });

  it("asks a team for the same result, and leaves the number of pieces to its lead", () => {
    const alone = requests(job, null);
    const team = requests(job, { builder: "Builder", verifier: "Verifier", folder: "/app", registered: true });
    for (const [index, text] of team.entries()) {
      expect(text.startsWith(alone[index]!)).toBe(true);
      expect(text).toContain("Decide yourself how many pieces");
    }
  });
});

it("knows its jobs by name only", () => {
  expect([isJob("trip"), isJob("notebook"), isJob("AD"), isJob("toString"), isJob(undefined)]).toEqual([true, true, false, false, false]);
});
