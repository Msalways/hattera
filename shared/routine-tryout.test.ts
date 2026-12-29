import { expect, it } from "vitest";
import type { RoutineCondition } from "./routine-conditions.ts";
import { tryOut, type PastEvent } from "./routine-tryout.ts";

const request = (key: string, at: number, author: string, more: Partial<PastEvent> = {}): PastEvent => ({ key, at, fields: { author, title: `Change ${key}` }, ...more });
const mail = (key: string, at: number, subject: string): PastEvent => ({ key, at, fields: { subject } });
const by = (...values: string[]): RoutineCondition => ({ field: "author", kind: "text", compare: "is", values });

it("says which past events would have started it, newest first, and what kept back the others", () => {
  const tried = tryOut([by("anna", "kofi")], [{ start: "request", events: [request("1", 10, "anna"), request("2", 30, "eve"), request("3", 20, "Kofi")] }]);
  expect(tried.events.map(({ event, stoppedBy }) => [event.key, stoppedBy])).toEqual([["2", 0], ["3", undefined], ["1", undefined]]);
  expect(tried).toMatchObject({ would: 2, of: 3, reach: ["some"] });
});

it("says of each condition alone whether it stops everything or nothing", () => {
  const events = [request("1", 1, "anna"), request("2", 2, "anna")];
  const tried = tryOut([by("anna"), by("nobody"), { field: "title", kind: "text", compare: "contains", values: ["change 1"] }], [{ start: "request", events }]);
  expect(tried).toMatchObject({ would: 0, of: 2, reach: ["all", "none", "some"] });
});

it("holds a condition only against the start it is for, and has nothing to say without events", () => {
  const conditions: RoutineCondition[] = [{ ...by("anna"), start: "request" }, { field: "subject", kind: "text", compare: "contains", values: ["invoice"], start: "mail" }];
  const pasts = [{ start: "request", events: [request("1", 1, "anna")] }, { start: "mail", events: [mail("m", 2, "Hello")] }];
  expect(tryOut(conditions, pasts)).toMatchObject({ would: 1, of: 2, reach: ["all", "none"] });
  expect(tryOut(conditions, [pasts[0]!, { start: "mail", events: [] }]).reach).toEqual(["all", null]);
});

it("counts no event the connected account made itself", () => {
  const tried = tryOut([], [{ start: "request", events: [request("1", 1, "me", { own: true }), request("2", 2, "anna")] }]);
  expect(tried).toMatchObject({ would: 1, of: 1 });
  expect(tried.events[1]!.stoppedBy).toBe("own");
});

it("does not take text for absent that may stand in the part cut off", () => {
  const condition: RoutineCondition = { field: "title", kind: "text", compare: "does-not-contain", values: ["draft"] };
  expect(tryOut([condition], [{ start: "request", events: [request("1", 1, "anna", { cut: ["title"] })] }])).toMatchObject({ would: 0, reach: ["none"] });
});
