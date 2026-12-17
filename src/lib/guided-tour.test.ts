import { describe, expect, it } from "vitest";
import { EMPTY_ONBOARDING } from "./onboarding";
import { currentStep, lastStep, stepNumber, TOUR_STEPS, withTourFinished, withTourReset } from "./guided-tour";

const withDone = (ids: string[]) => ({ ...EMPTY_ONBOARDING, hintsSeen: ids });

// The nine-step tour's ids, as a workspace that finished or skipped it saved them.
const OLD_TOUR = ["tour.composer", "tour.model", "tour.computer", "tour.computer-browser", "tour.tools", "tour.apps", "tour.apps-panel", "tour.automations", "tour.automations-page", "tour.done"];

describe("guided tour (UI-53)", () => {
  it("is three coach marks: the message box, the mode and model chips, the sidebar", () => {
    expect(TOUR_STEPS.map((s) => s.anchor)).toEqual(["composer", "mode-model", "sidebar"]);
    expect(currentStep(undefined)?.anchor).toBe("composer");
  });

  it("resumes at the first unfinished step", () => {
    expect(currentStep(withDone(["tour.composer"]))?.anchor).toBe("mode-model");
    expect(currentStep(withDone(TOUR_STEPS.map((s) => s.id)))).toBeNull();
    expect(currentStep(withDone(["spot.composer"]))?.id).toBe("tour.composer");
  });

  it("does not come back to a workspace that finished or skipped the old tour", () => {
    expect(currentStep(withDone(OLD_TOUR))).toBeNull();
  });

  it("numbers every step, and ends on the last", () => {
    expect(TOUR_STEPS.map(stepNumber)).toEqual([{ current: 1, total: 3 }, { current: 2, total: 3 }, { current: 3, total: 3 }]);
    expect(TOUR_STEPS.map(lastStep)).toEqual([false, false, true]);
  });

  it("resets and finishes without touching other hints", () => {
    const record = withDone(["spot.approval", "tour.composer"]);
    expect(withTourReset(record)).toEqual(["spot.approval"]);
    const finished = withTourFinished(record);
    expect(finished).toContain("spot.approval");
    for (const s of TOUR_STEPS) expect(finished).toContain(s.id);
    expect(new Set(finished).size).toBe(finished.length);
  });
});
