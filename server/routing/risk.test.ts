// Assurance routing, slice 2: task risk on a run. The lead's fields, the
// old high_risk alias, declared risk areas and how they raise a run's risk
// (never lower it), and the redo floor.
import { describe, expect, it } from "vitest";

import {
  areaPath, areaPatternProblem, DEFAULT_RISK, dispatchRisk, doneRaise, HIGH_RISK_ALIAS_REASON, highestArea, matchesArea, normalizeAreaPattern, parseRiskAsk,
  riskLine, type RunRisk,
} from "./risk.ts";

describe("the lead's risk fields", () => {
  it("takes the three levels; low and high need a one-line reason, normal does not", () => {
    expect(parseRiskAsk({})).toEqual({ ok: true, value: undefined });
    expect(parseRiskAsk({ risk: "normal" })).toEqual({ ok: true, value: { risk: "normal" } });
    expect(parseRiskAsk({ risk: "high", riskReason: " moves money between accounts " })).toEqual({ ok: true, value: { risk: "high", reason: "moves money between accounts" } });
    expect(parseRiskAsk({ risk: "low", riskReason: "a typo in a comment" })).toEqual({ ok: true, value: { risk: "low", reason: "a typo in a comment" } });
    expect(parseRiskAsk({ risk: "high" })).toEqual({ ok: false, error: expect.stringContaining('risk "high" needs a one-line risk_reason') });
    expect(parseRiskAsk({ risk: "low", riskReason: "  " })).toEqual({ ok: false, error: expect.stringContaining('risk "low" needs a one-line risk_reason') });
    expect(parseRiskAsk({ risk: "high", riskReason: "two\nlines" })).toMatchObject({ ok: false, error: expect.stringContaining("one line") });
    expect(parseRiskAsk({ risk: "high", riskReason: "x".repeat(301) })).toMatchObject({ ok: false, error: expect.stringContaining("at most 300") });
  });

  it("refuses an unknown level, a reason without a level, and a reason that is not text", () => {
    for (const risk of ["medium", "HIGH", "", 2, true]) expect(parseRiskAsk({ risk, riskReason: "r" })).toEqual({ ok: false, error: "risk is low, normal or high: how costly a mistake in this work would be" });
    expect(parseRiskAsk({ riskReason: "billing" })).toMatchObject({ ok: false, error: expect.stringContaining("risk_reason goes with risk") });
    expect(parseRiskAsk({ risk: "high", riskReason: 5 })).toMatchObject({ ok: false, error: "risk_reason is one line of text" });
  });

  it("reads the old high_risk: true as risk high with a fixed reason, for one release", () => {
    expect(parseRiskAsk({ highRisk: true })).toEqual({ ok: true, value: { risk: "high", reason: HIGH_RISK_ALIAS_REASON } });
    // With risk high too, the lead's own reason wins.
    expect(parseRiskAsk({ highRisk: true, risk: "high", riskReason: "auth" })).toEqual({ ok: true, value: { risk: "high", reason: "auth" } });
    expect(parseRiskAsk({ highRisk: false })).toEqual({ ok: true, value: undefined });
    expect(parseRiskAsk({ highRisk: true, risk: "low", riskReason: "r" })).toMatchObject({ ok: false, error: expect.stringContaining("contradicts") });
    expect(parseRiskAsk({ highRisk: "yes" })).toMatchObject({ ok: false, error: expect.stringContaining("high_risk is true or false") });
  });
});

describe("risk area patterns", () => {
  it("match * within one folder, ** across any number of folders, and the rest literally", () => {
    expect(matchesArea("server/billing/**", "server/billing/charge.ts")).toBe(true);
    expect(matchesArea("server/billing/**", "server/billing/deep/a/b.ts")).toBe(true);
    expect(matchesArea("server/billing/**", "server/billingx/a.ts")).toBe(false);
    expect(matchesArea("server/*.ts", "server/a.ts")).toBe(true);
    expect(matchesArea("server/*.ts", "server/sub/a.ts")).toBe(false);
    expect(matchesArea("**/migrations/*.sql", "migrations/0001.sql")).toBe(true);
    expect(matchesArea("**/migrations/*.sql", "db/core/migrations/0001.sql")).toBe(true);
    expect(matchesArea("**/migrations/*.sql", "db/core/migrations/0001.ts")).toBe(false);
    expect(matchesArea("src/*auth*/**", "src/oauth-flow/token.ts")).toBe(true);
    expect(matchesArea("package.json", "package.json")).toBe(true);
    expect(matchesArea("package.json", "web/package.json")).toBe(false);
    expect(matchesArea("a*b*c", "abc")).toBe(true);
    expect(matchesArea("a*b*c", "aXbYc")).toBe(true);
    expect(matchesArea("a*b*c", "acb")).toBe(false);
    // A trailing slash is everything under that folder.
    expect(matchesArea("migrations/", "migrations/0001.sql")).toBe(true);
  });

  it("read paths relative to the component: ./ and empty steps go, .. and paths outside the root match nothing", () => {
    expect(areaPath("./server//billing/a.ts")).toBe("server/billing/a.ts");
    expect(areaPath("server\\billing\\a.ts")).toBe("server/billing/a.ts");
    expect(areaPath("../other/server/billing/a.ts")).toBeNull();
    expect(areaPath("server/../billing/a.ts")).toBeNull();
    expect(areaPath("/repo/app/server/billing/a.ts", "/repo/app")).toBe("server/billing/a.ts");
    expect(areaPath("/repo/app/server/billing/a.ts", "/repo/app/")).toBe("server/billing/a.ts");
    expect(areaPath("/repo/apple/server/a.ts", "/repo/app")).toBeNull();
    expect(areaPath("/repo/app/server/a.ts")).toBeNull();
    expect(areaPath("  ")).toBeNull();
  });

  it("refuse an absolute pattern, a step out with .., a ** inside a name and glob syntax the matcher does not take", () => {
    expect(areaPatternProblem("server/billing/**")).toBeNull();
    expect(areaPatternProblem("**/*.sql")).toBeNull();
    expect(areaPatternProblem("/etc/**")).toContain("absolute");
    expect(areaPatternProblem("C:/repo/**")).toContain("absolute");
    expect(areaPatternProblem("../secrets/**")).toContain("..");
    expect(areaPatternProblem("server/**.ts")).toContain("** stands alone");
    expect(areaPatternProblem("server/?.ts")).toContain("*, ** and plain names only");
    expect(areaPatternProblem("server/{a,b}/**")).toContain("*, ** and plain names only");
    expect(areaPatternProblem("server\\billing")).toContain("separate folders with /");
    expect(areaPatternProblem(" ")).toContain("needs a pattern");
    expect(areaPatternProblem("x".repeat(201))).toContain("at most 200");
    expect(normalizeAreaPattern(" ./server//billing/ ")).toBe("server/billing/**");
  });

  it("the highest area any path matches wins, with the first path that matched it", () => {
    const areas = [{ pattern: "docs/**", risk: "normal" as const }, { pattern: "server/billing/**", risk: "high" as const }];
    expect(highestArea(areas, ["docs/a.md", "server/billing/charge.ts", "server/billing/refund.ts"]))
      .toEqual({ area: areas[1], path: "server/billing/charge.ts" });
    expect(highestArea(areas, ["docs/a.md"])).toEqual({ area: areas[0], path: "docs/a.md" });
    expect(highestArea(areas, ["src/a.ts", "../server/billing/x.ts"])).toBeNull();
  });
});

describe("a run's risk at dispatch", () => {
  const areas = [{ pattern: "server/billing/**", risk: "high" as const }, { pattern: "docs/**", risk: "normal" as const }];
  const lead = (level: RunRisk["level"], reason?: string): RunRisk => ({ level, source: "lead", reason: reason ?? null, raisedAt: null, area: null });

  it("is normal from default when nothing sets it, and the lead's own level with its reason", () => {
    expect(dispatchRisk({})).toEqual(DEFAULT_RISK);
    expect(dispatchRisk({ ask: { risk: "low", reason: "a typo" } })).toEqual(lead("low", "a typo"));
  });

  it("is raised by an area the brief's files match, naming the pattern and the file", () => {
    expect(dispatchRisk({ ask: { risk: "low", reason: "small" }, areas, files: ["server/billing/charge.ts"] })).toEqual({
      level: "high", source: "area", reason: "the brief names server/billing/charge.ts, in risk area server/billing/** (high)", raisedAt: "dispatch", area: "server/billing/**",
    });
    // An absolute file inside the component's root counts; one outside does not.
    expect(dispatchRisk({ areas, files: ["/repo/app/server/billing/charge.ts"], root: "/repo/app" }).level).toBe("high");
    expect(dispatchRisk({ areas, files: ["/elsewhere/server/billing/charge.ts"], root: "/repo/app" })).toEqual(DEFAULT_RISK);
  });

  it("is never lowered by an area below it", () => {
    expect(dispatchRisk({ ask: { risk: "high", reason: "auth" }, areas, files: ["docs/a.md"] })).toEqual(lead("high", "auth"));
    expect(dispatchRisk({ ask: { risk: "normal" }, areas, files: ["docs/a.md"] })).toEqual(lead("normal"));
  });

  it("on a redo keeps the earlier run's risk when the lead sets none, may be raised by the lead, and never goes below what an area set", () => {
    const fromArea: RunRisk = { level: "high", source: "area", reason: "the change touches server/billing/a.ts, in risk area server/billing/** (high)", raisedAt: "done", area: "server/billing/**" };
    expect(dispatchRisk({ previous: lead("high", "auth") })).toEqual(lead("high", "auth"));
    expect(dispatchRisk({ previous: fromArea })).toEqual(fromArea);
    // The lead lowers its own earlier judgement ...
    expect(dispatchRisk({ ask: { risk: "low", reason: "only a comment now" }, previous: lead("high", "auth") })).toEqual(lead("low", "only a comment now"));
    // ... but not what an area set.
    expect(dispatchRisk({ ask: { risk: "low", reason: "only a comment now" }, previous: fromArea })).toEqual(fromArea);
    expect(dispatchRisk({ ask: { risk: "normal" }, previous: { ...fromArea, level: "normal" } })).toEqual(lead("normal"));
    // An area minimum still applies on a redo.
    expect(dispatchRisk({ ask: { risk: "low", reason: "small" }, previous: lead("low", "small"), areas, files: ["server/billing/x.ts"] }).level).toBe("high");
  });
});

describe("a raise at done", () => {
  const areas = [{ pattern: "migrations/**", risk: "high" as const }, { pattern: "docs/**", risk: "normal" as const }];

  it("is recorded only when the change touches an area above the run's risk", () => {
    expect(doneRaise("normal", areas, ["src/a.ts", "migrations/0002.sql"])).toEqual({
      level: "high", source: "area", reason: "the change touches migrations/0002.sql, in risk area migrations/** (high)", raisedAt: "done", area: "migrations/**",
    });
    expect(doneRaise("low", areas, ["docs/readme.md"])).toMatchObject({ level: "normal", raisedAt: "done", area: "docs/**" });
    expect(doneRaise("normal", areas, ["docs/readme.md"])).toBeNull();
    expect(doneRaise("high", areas, ["migrations/0002.sql"])).toBeNull();
    expect(doneRaise("low", [], ["migrations/0002.sql"])).toBeNull();
  });

  it("is named in the run's risk line", () => {
    expect(riskLine(doneRaise("normal", areas, ["migrations/0002.sql"])!))
      .toBe("risk: high (area, raised by a risk area at done: the change touches migrations/0002.sql, in risk area migrations/** (high))");
    expect(riskLine(DEFAULT_RISK)).toBe("risk: normal (default)");
  });
});
