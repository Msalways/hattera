// The spine's health tells its listeners (UI-07's health source, the
// owner's health.changed frame) of each failure and each change of status
// or start, and keeps when the current spell of failures began.
import { afterEach, describe, expect, it } from "vitest";

import {
  onSpineHealthChanged, recordSpineFailure, recordSpineStarted, recordSpineStartFailed, recordSpineStopped, recordSpineSuccess,
  resetSpineHealth, spineFailingSince, spineHealth,
} from "./spine-health.ts";

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  resetSpineHealth();
  recordSpineStopped();
});

function listen() {
  const heard: string[] = [];
  stops.push(onSpineHealthChanged(() => heard.push(`${spineHealth().status}:${spineFailingSince() ?? "-"}`)));
  return heard;
}

describe("spine health listeners", () => {
  it("hear each failure, keep when the spell began, and hear it end once every operation worked again", () => {
    recordSpineStarted(1);
    const heard = listen();
    recordSpineFailure("run-settle", "must", "locked", 10);
    recordSpineFailure("usage-fields", "may", "locked", 20);
    // a success of an operation that was not failing changes nothing
    recordSpineSuccess("owns-thread", 25);
    recordSpineSuccess("run-settle", 30);
    expect(spineFailingSince()).toBe(10);
    recordSpineSuccess("usage-fields", 40);
    expect(heard).toEqual(["failing:10", "failing:10", "recovered:-"]);
    // a later spell starts anew
    recordSpineFailure("run-settle", "must", "disk", 50);
    expect(spineFailingSince()).toBe(50);
  });

  it("hear a start, a failed start and a stop", () => {
    const heard = listen();
    recordSpineStartFailed(new Error("newer schema"), "/data", 5);
    recordSpineStarted(6);
    recordSpineStopped();
    expect(heard).toEqual(["not_started:-", "ok:-", "ok:-"]);
  });

  it("keep going when a listener throws", () => {
    stops.push(onSpineHealthChanged(() => { throw new Error("listener broke"); }));
    const heard = listen();
    recordSpineStarted(1);
    expect(heard).toEqual(["ok:-"]);
  });
});
