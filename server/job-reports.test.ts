import { describe, expect, it } from "vitest";

import { coveredJobReports, type JobMark } from "./job-reports.ts";

const line = (id: string, job?: JobMark) => ({ id, ...(job ? { job } : {}) });
const full = (id: string): JobMark => ({ id, says: "full" });
const step = (id: string): JobMark => ({ id, says: "progress" });

describe("coveredJobReports", () => {
  it("leaves out what a job's newest full report says again", () => {
    expect([...coveredJobReports([line("asked"), line("result", full("j")), line("checked", step("j")), line("end", full("j")), line("thanks")])].sort())
      .toEqual(["checked", "result"]);
  });

  it("keeps a job whose end is not reported yet, and every step after its newest full report", () => {
    expect(coveredJobReports([line("result", full("j")), line("checked", step("j"))]).size).toBe(0);
  });

  it("never lets one job cover another, nor a line without a mark", () => {
    expect(coveredJobReports([line("a", full("a")), line("plain"), line("b", full("b"))]).size).toBe(0);
  });

  it("covers every earlier round of the same job", () => {
    expect([...coveredJobReports([line("r1", full("j")), line("s1", step("j")), line("r2", full("j")), line("s2", step("j")), line("r3", full("j"))])].sort())
      .toEqual(["r1", "r2", "s1", "s2"]);
  });
});
