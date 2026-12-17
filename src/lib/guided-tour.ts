// The guided tour (UI-53): three coach marks on the live interface, each on
// something Simple mode shows: the message box (with the first tasks above
// it), the permission mode and model chips, and the sidebar. Next moves on;
// clicking the pointed-at control counts as Next too, and still does what
// the control does. Progress is a list of done step ids in the workspace's
// onboarding record, so a tour interrupted by a restart resumes where it
// stopped.
//
// The ids are the ones the nine-step tour used for its first, second and
// last steps, so a workspace that finished or skipped that tour (its record
// lists them all) does not see this one again unasked.
import type { OnboardingStatus } from "@/lib/onboarding";

export type TourStepId = "tour.composer" | "tour.model" | "tour.done";

export interface TourStep {
  id: TourStepId;
  /** `data-tour` id of the control this step points at. */
  anchor: string;
  placement: "above" | "below" | "right";
}

export const TOUR_STEPS: readonly TourStep[] = [
  // the message box; the first tasks sit just above it
  { id: "tour.composer", anchor: "composer", placement: "above" },
  // the permission mode chip and the model chip, side by side in the composer
  { id: "tour.model", anchor: "mode-model", placement: "above" },
  // Needs you, Rooms, Routines, Team map: the closing step, "Start chatting"
  { id: "tour.done", anchor: "sidebar", placement: "right" },
];

function stepDone(record: OnboardingStatus | undefined, id: TourStepId): boolean {
  return (record?.hintsSeen ?? []).includes(id);
}

/** The first step not yet done, or null when the tour is over or was skipped. */
export function currentStep(record: OnboardingStatus | undefined): TourStep | null {
  // a skipped welcome flow ends every tour (toursEnded in lib/onboarding.ts;
  // not imported here, which would make the two modules import each other)
  if (record?.completedAt && record.outcome === "skipped") return null;
  return TOUR_STEPS.find((step) => !stepDone(record, step.id)) ?? null;
}

/** 1-based position among the tour's steps. */
export function stepNumber(step: TourStep): { current: number; total: number } {
  return { current: TOUR_STEPS.indexOf(step) + 1, total: TOUR_STEPS.length };
}

/** The last step: its button starts chatting instead of moving on. */
export function lastStep(step: TourStep): boolean {
  return TOUR_STEPS.at(-1) === step;
}

/** The hint list with every tour step removed, for a replay from the start. */
export function withTourReset(record: OnboardingStatus | undefined): string[] {
  const ids = new Set<string>(TOUR_STEPS.map((s) => s.id));
  return (record?.hintsSeen ?? []).filter((id) => !ids.has(id));
}

/** The hint list with every tour step added, for a skip. */
export function withTourFinished(record: OnboardingStatus | undefined): string[] {
  const have = new Set(record?.hintsSeen ?? []);
  for (const step of TOUR_STEPS) have.add(step.id);
  return [...have];
}
