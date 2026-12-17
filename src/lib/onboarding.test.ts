import { describe, expect, it } from "vitest";
import { SPOTLIGHTS } from "./first-conversation";
import { currentStep, TOUR_STEPS } from "./guided-tour";
import {
  beatsFor,
  cloudSignInDue,
  companyModelCount,
  completionPatch,
  finishPatch,
  EMPTY_ONBOARDING,
  hintSeen,
  hostedMember,
  spotlightsQuiet,
  hintSeenPatch,
  LOCAL_VIEWER,
  nextBeat,
  onboardingOutcome,
  organisationSignIn,
  personWaiting,
  skipPatch,
  toursEnded,
  previousBeat,
  providerChoices,
  screensBeforeFirstMessage,
  setupEffort,
  welcomeDue,
  welcomeViewer,
  WELCOME_CARD_WIDTH,
  WELCOME_VERSION,
} from "./onboarding";

const done = { completedAt: "2026-09-09T10:00:00.000Z", version: WELCOME_VERSION, reelSeen: false, hintsSeen: [] };

describe("welcomeDue", () => {
  it("waits for the server before deciding", () => {
    expect(welcomeDue(null, { remoteClient: false, legacyDone: false })).toBe(false);
    expect(welcomeDue(undefined, { remoteClient: false, legacyDone: false })).toBe(false);
  });

  it("shows the tour to a fresh workspace", () => {
    expect(welcomeDue({}, { remoteClient: false, legacyDone: false })).toBe(true);
    expect(welcomeDue({ onboarding: EMPTY_ONBOARDING }, { remoteClient: false, legacyDone: false })).toBe(true);
  });

  it("never shows it to a paired remote client", () => {
    expect(welcomeDue({}, { remoteClient: true, legacyDone: false })).toBe(false);
  });

  it("respects a completion at the current version", () => {
    expect(welcomeDue({ onboarding: done }, { remoteClient: false, legacyDone: false })).toBe(false);
  });

  it("re-shows a flow completed at an older version", () => {
    expect(welcomeDue({ onboarding: { ...done, version: WELCOME_VERSION - 1 } }, { remoteClient: false, legacyDone: false })).toBe(true);
  });

  it("honours the old localStorage gate for one release", () => {
    expect(welcomeDue({}, { remoteClient: false, legacyDone: true })).toBe(false);
    // but a server record, once present, wins over the browser
    expect(welcomeDue({ onboarding: { ...done, version: 0 } }, { remoteClient: false, legacyDone: true })).toBe(true);
  });

  it("decides who gets the tour on a fresh workspace", () => {
    const fresh = { onboarding: EMPTY_ONBOARDING };
    const cases = [
      // the desktop app's own window: exactly as before
      { who: "local desktop", options: { remoteClient: false, legacyDone: false, ...LOCAL_VIEWER }, due: true },
      { who: "remote client", options: { remoteClient: true, legacyDone: false, ...LOCAL_VIEWER }, due: false },
      { who: "hosted admin", options: { remoteClient: false, legacyDone: false, hosted: true, canSave: true }, due: true },
      // PUT /api/config is admin-only: a member could never finish it
      { who: "hosted member", options: { remoteClient: false, legacyDone: false, hosted: true, canSave: false }, due: false },
      { who: "member of a self-hosted server", options: { remoteClient: false, legacyDone: false, hosted: false, canSave: false }, due: false },
      // a hosted session that has not proved it may save waits
      { who: "hosted, scope unknown", options: { remoteClient: false, legacyDone: false, hosted: true }, due: false },
    ];
    for (const { who, options, due } of cases) expect(welcomeDue(fresh, options), who).toBe(due);
  });
});

describe("welcomeViewer", () => {
  it("reads the session defensively", () => {
    expect(welcomeViewer({ kind: "loopback", scopes: ["admin", "client"] })).toEqual({ hosted: false, canSave: true });
    expect(welcomeViewer({ kind: "session", scopes: ["admin", "client"], hosted: true })).toEqual({ hosted: true, canSave: true });
    expect(welcomeViewer({ kind: "session", scopes: ["client"], hosted: true })).toEqual({ hosted: true, canSave: false });
    expect(welcomeViewer({ kind: "session", scopes: ["client"] })).toEqual({ hosted: false, canSave: false });
    // a shared server's local service trust (no admin scope) cannot save either
    expect(welcomeViewer({ kind: "loopback", scopes: ["client"], trust: "service" })).toEqual({ hosted: false, canSave: false });
    // an answer without scopes is today's owner; only a literal true is hosted
    expect(welcomeViewer({})).toEqual(LOCAL_VIEWER);
    expect(welcomeViewer(null)).toEqual(LOCAL_VIEWER);
    expect(welcomeViewer({ scopes: ["admin"], hosted: "yes" })).toEqual({ hosted: false, canSave: true });
    // an OMB Cloud home says so; only a literal true counts
    expect(welcomeViewer({ kind: "session", scopes: ["admin", "client"], cloudHome: true })).toEqual({ hosted: false, canSave: true, cloudHome: true });
    expect(welcomeViewer({ kind: "session", scopes: ["admin", "client"], cloudHome: "yes" })).toEqual({ hosted: false, canSave: true });
  });

  it("calls only a hosted session without admin scope a hosted member", () => {
    expect(hostedMember({ hosted: true, canSave: false })).toBe(true);
    expect(hostedMember({ hosted: true, canSave: true })).toBe(false);
    // the owner's own paired browser on a personal server is not a team member
    expect(hostedMember({ hosted: false, canSave: false })).toBe(false);
    expect(hostedMember(LOCAL_VIEWER)).toBe(false);
    expect(hostedMember(null)).toBe(false);
    // spotlights wait for the answer, then stay as before except for hosted members
    expect(spotlightsQuiet(null)).toBe(true);
    expect(spotlightsQuiet({ hosted: true, canSave: false })).toBe(true);
    expect(spotlightsQuiet({ hosted: false, canSave: false })).toBe(false);
    expect(spotlightsQuiet(LOCAL_VIEWER)).toBe(false);
  });
});

describe("first run on an OMB Cloud home", () => {
  // What the machine's /api/auth/session answers the desktop app once
  // "Connect to my Cloud" has paired it (server/index.ts, cloud-home.ts).
  const connected = welcomeViewer({ kind: "session", scopes: ["admin", "client"], via: "cookie", cloudHome: true });
  const engine = (id: string, authenticated: boolean | undefined, state = "available") => ({ id, state, authenticated });
  const ready = (instance: ReturnType<typeof engine>) => instance.state === "available" && instance.authenticated !== false;
  const signedOut = [engine("claude", false), engine("codex", false), engine("opencodeGo", undefined, "unavailable")];

  it("routes the connected app to the engine sign-in, not the welcome flow", () => {
    expect(cloudSignInDue(connected, { connected: true, instances: signedOut }, ready)).toBe(true);
    expect(welcomeDue({ onboarding: EMPTY_ONBOARDING }, { remoteClient: false, legacyDone: false, ...connected })).toBe(false);
  });

  it("hands over to the chat once any engine can run", () => {
    for (const signedIn of [engine("claude", true), engine("codex", true), engine("anthropic-key", undefined)]) {
      expect(cloudSignInDue(connected, { connected: true, instances: [...signedOut, signedIn] }, ready)).toBe(false);
    }
  });

  it("waits for the server, and changes nothing anywhere else", () => {
    expect(cloudSignInDue(connected, { connected: false, instances: signedOut }, ready)).toBe(false);
    expect(cloudSignInDue(connected, { connected: true, instances: [] }, ready)).toBe(false);
    expect(cloudSignInDue(null, { connected: true, instances: signedOut }, ready)).toBe(false);
    // a paired phone without admin scope cannot sign engines in
    expect(cloudSignInDue({ ...connected, canSave: false }, { connected: true, instances: signedOut }, ready)).toBe(false);
    for (const viewer of [LOCAL_VIEWER, { hosted: true, canSave: true }, welcomeViewer({ kind: "session", scopes: ["admin", "client"] })]) {
      expect(cloudSignInDue(viewer, { connected: true, instances: signedOut }, ready)).toBe(false);
      expect(welcomeDue({ onboarding: EMPTY_ONBOARDING }, { remoteClient: false, legacyDone: false, ...viewer })).toBe(true);
    }
  });
});

describe("organisation sign-in in the providers beat", () => {
  const bridge = { begin: () => {} };

  it("is offered only by the packaged local desktop", () => {
    expect(organisationSignIn({ organization: bridge }, { hosted: false })).toBe(bridge);
    expect(organisationSignIn(undefined, { hosted: false })).toBeUndefined();
    expect(organisationSignIn({}, { hosted: false })).toBeUndefined();
    expect(organisationSignIn({ organization: bridge, remoteClient: { active: true } }, { hosted: false })).toBeUndefined();
    expect(organisationSignIn({ organization: bridge }, { hosted: true })).toBeUndefined();
    expect(organisationSignIn({ organization: bridge, remoteClient: { active: false } }, { hosted: false })).toBe(bridge);
  });

  it("counts the models the organisation approved", () => {
    expect(companyModelCount(null)).toBe(0);
    expect(companyModelCount({})).toBe(0);
    expect(companyModelCount({ providers: [
      { configured: true, models: ["a", "b"] },
      { configured: false, models: ["c"] },
      { configured: true, models: ["d"] },
    ] })).toBe(3);
  });
});

describe("providerChoices (UI-53)", () => {
  type Row = { id: string; ok: boolean; policy?: object; managed?: object; snapshot: { state: "available" | "unavailable"; authenticated?: boolean }; install?: { server?: object; managed?: object; settings?: string } };
  const ok = (row: Row) => row.ok;
  const row = (id: string, extra: Partial<Row> = {}): Row => ({ id, ok: false, snapshot: { state: "unavailable" }, install: {}, ...extra });
  const ids = (rows: Row[]) => rows.map((r) => r.id);

  it("lists every ready provider, in the server's order, and none a policy keeps bots off", () => {
    const rows = [row("a", { ok: true }), row("b"), row("c", { ok: true, managed: {}, install: undefined }), row("d", { ok: true, policy: {} })];
    expect(ids(providerChoices(rows, ok).ready)).toEqual(["a", "c"]);
  });

  it("offers the three with the least left to do, by their own setup data", () => {
    const rows = [
      row("terminal"),
      row("key", { install: { settings: "connections" } }),
      row("app-installs", { install: { server: {} } }),
      row("sign-in-only", { snapshot: { state: "available", authenticated: false } }),
      row("terminal-2"),
      row("company", { managed: {}, install: undefined }),
    ];
    const choices = providerChoices(rows, ok);
    expect(ids(choices.quickest)).toEqual(["sign-in-only", "app-installs", "key"]);
    // ties keep the server's order; a company instance is not set up here
    expect(ids(choices.rest)).toEqual(["terminal", "terminal-2"]);
  });

  it("ranks by setup effort only", () => {
    expect(setupEffort(row("x", { snapshot: { state: "available", authenticated: false } }))).toBe(0);
    expect(setupEffort(row("x", { install: { managed: {} } }))).toBe(1);
    expect(setupEffort(row("x", { install: { settings: "connections" } }))).toBe(2);
    expect(setupEffort(row("x"))).toBe(3);
  });
});

describe("persistence patches", () => {
  it("stamps completion with the current version", () => {
    expect(completionPatch(new Date("2026-09-09T12:34:56.000Z"))).toEqual({
      onboarding: { completedAt: "2026-09-09T12:34:56.000Z", version: WELCOME_VERSION, outcome: "finished" },
    });
  });

  it("records a skip as skipped and marks every tour seen", () => {
    const patch = skipPatch({ ...EMPTY_ONBOARDING, hintsSeen: ["spot.approval", "updates.2026"] }, new Date("2026-09-09T12:34:56.000Z"));
    expect(patch.onboarding).toMatchObject({ completedAt: "2026-09-09T12:34:56.000Z", version: WELCOME_VERSION, outcome: "skipped" });
    for (const id of [...TOUR_STEPS.map((s) => s.id), ...SPOTLIGHTS, "updates.2026"]) expect(patch.onboarding.hintsSeen).toContain(id);
    expect(new Set(patch.onboarding.hintsSeen).size).toBe(patch.onboarding.hintsSeen.length);
  });

  it("migrates a record saved without an outcome to finished", () => {
    const old = { ...EMPTY_ONBOARDING, completedAt: "2026-09-09T12:34:56.000Z", version: 1 };
    expect(onboardingOutcome(old)).toBe("finished");
    expect(toursEnded(old)).toBe(false);
    expect(currentStep(old)?.id).toBe("tour.composer");
    expect(onboardingOutcome({ ...old, outcome: "skipped" })).toBe("skipped");
    expect(onboardingOutcome(EMPTY_ONBOARDING)).toBeNull();
    expect(toursEnded({ ...EMPTY_ONBOARDING, outcome: "skipped" })).toBe(false);
  });

  it("a skip ends every tour while a finish still offers the next one", () => {
    const done = { ...EMPTY_ONBOARDING, completedAt: "2026-09-09T12:34:56.000Z", version: WELCOME_VERSION };
    expect(currentStep({ ...done, outcome: "skipped" })).toBeNull();
    expect(currentStep({ ...done, outcome: "finished" })?.id).toBe("tour.composer");
  });

  it("reports a waiting approval or question, and nothing once answered", () => {
    const card = { requestId: "r", tool: "Bash" } as { requestId: string; tool?: string; answered?: string; dismissed?: boolean; expired?: boolean };
    expect(personWaiting(undefined)).toBe(false);
    expect(personWaiting([{ kind: "text" }, { kind: "options", card: { options: ["a"] } as never }])).toBe(false);
    expect(personWaiting([{ kind: "options", card }])).toBe(true);
    expect(personWaiting([{ kind: "options", card: { requestId: "q" } }])).toBe(true);
    for (const done of [{ answered: "allow" }, { dismissed: true }, { expired: true }]) {
      expect(personWaiting([{ kind: "options", card: { ...card, ...done } }])).toBe(false);
    }
  });

  it("adds a hint once and never writes a no-op", () => {
    expect(hintSeen(undefined, "computer")).toBe(false);
    expect(hintSeenPatch(undefined, "computer")).toEqual({ onboarding: { hintsSeen: ["computer"] } });
    const record = { ...EMPTY_ONBOARDING, hintsSeen: ["computer"] };
    expect(hintSeen(record, "computer")).toBe(true);
    expect(hintSeenPatch(record, "computer")).toBeNull();
    expect(hintSeenPatch(record, "apps")).toEqual({ onboarding: { hintsSeen: ["computer", "apps"] } });
  });
});

describe("beat machine (UI-53)", () => {
  it("is the welcome, the providers and the first bot; the microphone is asked for on first use", () => {
    expect(beatsFor()).toEqual(["hello", "providers", "bot"]);
  });

  it("gives a hosted workspace a greeting and the bot, nothing about this computer", () => {
    expect(beatsFor({ hosted: true })).toEqual(["hello", "bot"]);
  });

  it("walks forward and back and stops at the ends", () => {
    const beats = beatsFor();
    expect(nextBeat(beats, "hello")).toBe("providers");
    expect(nextBeat(beats, "providers")).toBe("bot");
    expect(nextBeat(beats, "bot")).toBeNull();
    expect(previousBeat(beats, "providers")).toBe("hello");
    expect(previousBeat(beats, "hello")).toBeNull();
  });

  it("puts at most 6 screens before the first message: 3 without the tour, 6 with it", () => {
    expect(screensBeforeFirstMessage({ tour: false }, TOUR_STEPS.length)).toBe(3);
    expect(screensBeforeFirstMessage({ tour: true }, TOUR_STEPS.length)).toBe(6);
    expect(screensBeforeFirstMessage({ tour: true, hosted: true }, TOUR_STEPS.length)).toBe(5);
  });

  it("keeps one card width for every beat", () => {
    expect(WELCOME_CARD_WIDTH).toBe(460);
  });
});

describe("finishing the welcome flow (F13)", () => {
  const at = new Date("2026-09-09T12:34:56.000Z");
  const record = { ...EMPTY_ONBOARDING, hintsSeen: ["spot.approval", "tour.composer"] };
  const tourIds = TOUR_STEPS.map((step) => step.id);

  it("offers the tour instead of starting it: Start chatting marks it seen", () => {
    const patch = finishPatch(record, { replay: false, tour: false }, at);
    expect(patch.onboarding).toMatchObject({ completedAt: at.toISOString(), version: WELCOME_VERSION, outcome: "finished" });
    for (const id of [...tourIds, "spot.approval"]) expect(patch.onboarding.hintsSeen).toContain(id);
    expect(currentStep({ ...record, ...patch.onboarding } as typeof record)).toBeNull();
  });

  it("starts the tour from its first step when the person asks to be shown around", () => {
    const patch = finishPatch(record, { replay: false, tour: true }, at);
    expect(patch.onboarding.hintsSeen).toEqual(["spot.approval"]);
    expect(currentStep({ ...record, ...patch.onboarding } as typeof record)?.id).toBe("tour.composer");
  });

  it("leaves a replay's outcome and tour alone unless the tour is asked for", () => {
    expect(finishPatch(record, { replay: true, tour: false }, at)).toEqual({ onboarding: { completedAt: at.toISOString(), version: WELCOME_VERSION } });
    const shown = finishPatch({ ...record, outcome: "skipped" }, { replay: true, tour: true }, at);
    expect(shown.onboarding).toMatchObject({ outcome: "finished", hintsSeen: ["spot.approval"] });
  });
});
