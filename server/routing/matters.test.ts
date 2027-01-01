import { describe, expect, it } from "vitest";

import { quoteTargets } from "./brief-quote.ts";
import { briefText, parseDelegateRequest, type DelegateRequest } from "./delegate.ts";
import { MAX_MATTER_TEXT, mattersFor, matterLines, parseMatters } from "./matters.ts";

const LINE = "An order that is already paid is never charged again";
const body = (matters?: unknown) => ({ title: "Retry payments", toBotId: "b", brief: { goal: "Retry failed payments", doneCheck: "pnpm test", ...(matters === undefined ? {} : { matters }) } });

describe("what matters in a job", () => {
  it("is kept with the brief, read by the one who does it, and a line a checker can hold the work to", () => {
    const parsed = parseDelegateRequest(body([` ${LINE} `, LINE]));
    expect(parsed).toMatchObject({ ok: true, value: { brief: { matters: [LINE] } } });
    const request = (parsed as { value: DelegateRequest }).value;
    expect(briefText(request, "r1", true)).toContain(`What matters here, for whoever does it and whoever checks it:\n- ${LINE}`);
    expect(quoteTargets(request.brief)).toContain(LINE);
  });

  it("is optional, and a brief without it says nothing about it", () => {
    const parsed = parseDelegateRequest(body()) as { value: DelegateRequest };
    expect(parsed.value.brief).not.toHaveProperty("matters");
    expect(briefText(parsed.value, "r1", true)).not.toContain("What matters");
    expect(matterLines([])).toEqual([]);
  });

  it("is few and short, or it is refused with what to do", () => {
    expect(parseMatters(["a", "b", "c", "d"])).toMatchObject({ ok: false, error: expect.stringContaining("at most 3 lines") });
    for (const bad of ["a", [1], [""], ["a\nb"], ["x".repeat(MAX_MATTER_TEXT + 1)]]) expect(parseMatters(bad).ok).toBe(false);
  });

  it("goes on with the job: a redo keeps the lines unless it is given others", () => {
    expect(mattersFor([LINE], undefined)).toEqual([LINE]);
    expect(mattersFor([LINE], [])).toEqual([LINE]);
    expect(mattersFor([LINE], ["Other"])).toEqual(["Other"]);
  });
});
