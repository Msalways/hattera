// First-run state and the welcome flow's beat machine, kept pure so the
// decisions (show the tour? which beat is next? what to persist?) are unit
// tested without React. The record itself lives in the workspace config on
// the server, never in browser storage: clearing site data or opening a
// second profile must not replay the tour, and a phone paired later should
// see the same hints as already dismissed.

import { withTourFinished, withTourReset } from "@/lib/guided-tour";
import { SPOTLIGHTS } from "@/lib/first-conversation";

import type { OnboardingOutcome, OnboardingStatus } from "../../shared/api/config";
// Moved to shared/api/config.ts with the config contract (UI-02).
export type { OnboardingOutcome, OnboardingStatus };

/** Bump when the welcome flow changes enough that existing users should see
 * it again. Completions at an older version count as not done. */
export const WELCOME_VERSION = 1;

export const EMPTY_ONBOARDING: OnboardingStatus = {
  completedAt: "",
  version: 0,
  reelSeen: false,
  hintsSeen: [],
};

/** Who is opening the app, as far as first run cares. */
export interface WelcomeViewer {
  /** A hosted team workspace: its organisation's Admin assigns the models. */
  hosted: boolean;
  /** This session may write the workspace config. Finishing the welcome
   * flow is such a write, and `PUT /api/config` is admin-only. */
  canSave: boolean;
  /** An OMB Cloud home (docs/cloud-pro.md): its first run is the engine
   * sign-in, not the welcome flow, which describes the person's computer. */
  cloudHome?: boolean;
}

/** The desktop app's own window talking to its own server: never hosted,
 * always the owner. Known without asking, so its first run never waits. */
export const LOCAL_VIEWER: WelcomeViewer = { hosted: false, canSave: true };

/** A hosted workspace's member. The workspace config is its admins', so no
 * first-run surface that writes it (the flow, the spotlights) is offered;
 * the member gets a note instead. Anywhere else a session without admin
 * scope is often the owner's own paired browser, and nothing is added. */
export function hostedMember(viewer: WelcomeViewer | null): boolean {
  return Boolean(viewer?.hosted && !viewer.canSave);
}

/** First-conversation spotlights wait for the viewer to be known, and never
 * show to a hosted member, who could not dismiss them for good. */
export function spotlightsQuiet(viewer: WelcomeViewer | null): boolean {
  return viewer === null || hostedMember(viewer);
}

/** Read `GET /api/auth/session` defensively. A server that sends no scopes
 * reads as today (the owner); one that predates `hosted` reads as not
 * hosted, which is also what it always was to the welcome flow. */
export function welcomeViewer(session: unknown): WelcomeViewer {
  const record = session && typeof session === "object" ? (session as { hosted?: unknown; scopes?: unknown; cloudHome?: unknown }) : {};
  return {
    hosted: record.hosted === true,
    canSave: Array.isArray(record.scopes) ? record.scopes.includes("admin") : true,
    ...(record.cloudHome === true ? { cloudHome: true } : {}),
  };
}

/** Whether the welcome flow should open on launch. Null config means the
 * server has not answered yet; showing the tour on a guess would flash it at
 * every returning user, so the answer is no until the record arrives.
 *
 * A session that cannot save the workspace config never gets it: it would
 * fail to save and come back on every visit. On a hosted workspace the tour
 * waits until the session is known to be an admin's. A Cloud home opens on
 * its engine sign-in instead (cloudSignInDue); the flow can still be replayed
 * from Settings. Callers that pass none of these fields keep the old answer. */
export function welcomeDue(
  config: { onboarding?: OnboardingStatus } | null | undefined,
  options: { remoteClient: boolean; legacyDone: boolean; hosted?: boolean; canSave?: boolean; cloudHome?: boolean },
): boolean {
  if (options.remoteClient || options.cloudHome) return false;
  if (options.canSave === false) return false;
  if (options.hosted && options.canSave !== true) return false;
  if (!config) return false;
  const record = config.onboarding ?? EMPTY_ONBOARDING;
  if (record.completedAt && record.version >= WELCOME_VERSION) return false;
  // One release of grace for installs that finished the old localStorage
  // gate: they are not new, so they are not shown the new flow either.
  if (!record.completedAt && options.legacyDone) return false;
  return true;
}

/** How the welcome flow ended, or null while it has not. Records from before
 * `outcome` existed carry only `completedAt`: skipping was saved the same as
 * finishing, so they migrate to "finished" and keep today's behaviour. */
export function onboardingOutcome(record: Pick<OnboardingStatus, "completedAt" | "outcome"> | undefined): OnboardingOutcome | null {
  if (!record?.completedAt) return null;
  return record.outcome === "skipped" ? "skipped" : "finished";
}

/** True once the person skipped the welcome flow: no tour or spotlight starts. */
export function toursEnded(record: Pick<OnboardingStatus, "completedAt" | "outcome"> | undefined): boolean {
  return onboardingOutcome(record) === "skipped";
}

/** The config patch that marks the welcome flow done. Sent through the same
 * `PUT /api/config` path as the profile; sections merge server-side, so
 * hints already seen survive a replay. */
export function completionPatch(now: Date = new Date()): { onboarding: { completedAt: string; version: number; outcome: "finished" } } {
  return { onboarding: { completedAt: now.toISOString(), version: WELCOME_VERSION, outcome: "finished" } };
}

/** The patch for skipping the welcome flow: done, outcome "skipped", and every
 * guided-tour step and first-conversation spotlight marked seen, so clients
 * that predate `outcome` also stay quiet. */
export function skipPatch(
  record: OnboardingStatus | undefined,
  now: Date = new Date(),
): { onboarding: { completedAt: string; version: number; outcome: "skipped"; hintsSeen: string[] } } {
  const hintsSeen = [...new Set([...withTourFinished(record), ...SPOTLIGHTS])];
  return { onboarding: { completedAt: now.toISOString(), version: WELCOME_VERSION, outcome: "skipped", hintsSeen } };
}

/** An unanswered approval or question is waiting for the person in these
 * messages. No tour tip may sit over it: it would cover the command. */
export function personWaiting(
  messages: ReadonlyArray<{ kind?: string; card?: { requestId?: string; answered?: string; dismissed?: boolean; expired?: boolean } }> | undefined,
): boolean {
  return (messages ?? []).some((m) => m.kind === "options" && Boolean(m.card?.requestId) && !m.card?.answered && !m.card?.dismissed && !m.card?.expired);
}

export function hintSeen(record: OnboardingStatus | undefined, id: string): boolean {
  return (record?.hintsSeen ?? []).includes(id);
}

/** Null when nothing needs saving, so callers never issue a no-op write. */
export function hintSeenPatch(
  record: OnboardingStatus | undefined,
  id: string,
): { onboarding: { hintsSeen: string[] } } | null {
  if (hintSeen(record, id)) return null;
  return { onboarding: { hintsSeen: [...(record?.hintsSeen ?? []), id] } };
}

// ── beats ──────────────────────────────────────────────────────────────

/** The welcome flow's screens (UI-53): a short welcome, the AI providers,
 * the first bot. */
export type BeatId = "hello" | "providers" | "bot";

export interface BeatOptions {
  /** A hosted team workspace: nothing is installed or granted on this
   * computer. */
  hosted?: boolean;
}

/** Beats in order for this session (UI-53, artboard approved 2026-12-17):
 * the welcome, the providers, and the first bot. The microphone is asked
 * for the first time the mic button is pressed, not here; the phone is
 * paired from Settings; the tour is offered at the end, not started. The
 * exit beat is always last so the seeded bot is named even when everything
 * else was skipped. A hosted workspace gets the greeting and the bot: its
 * organisation assigns the models. */
export function beatsFor(options: BeatOptions = {}): BeatId[] {
  if (options.hosted) return ["hello", "bot"];
  return ["hello", "providers", "bot"];
}

export function nextBeat(beats: readonly BeatId[], current: BeatId): BeatId | null {
  const index = beats.indexOf(current);
  if (index < 0 || index + 1 >= beats.length) return null;
  return beats[index + 1]!;
}

export function previousBeat(beats: readonly BeatId[], current: BeatId): BeatId | null {
  const index = beats.indexOf(current);
  if (index <= 0) return null;
  return beats[index - 1]!;
}

/** How many screens stand between opening the app and the first message
 * (UI-53: at most 6). The welcome's beats, plus the tour's coach marks when
 * the person asked to be shown around. */
export function screensBeforeFirstMessage(options: BeatOptions & { tour: boolean }, tourSteps: number): number {
  return beatsFor(options).length + (options.tour ? tourSteps : 0);
}

/** The welcome card keeps one width for every beat (F13): a card that
 * resized between steps read as a different dialog each time. */
export const WELCOME_CARD_WIDTH = 460;

/** The config patch that ends the welcome flow with a finish (F13). The
 * guided tour is offered, not started: "Start chatting" marks its steps
 * seen so it stays away, "Show me around" clears them so it runs now. A
 * replay keeps its earlier outcome unless the tour was asked for, which
 * lifts an earlier skip as Settings' Replay app tour does. */
export function finishPatch(
  record: OnboardingStatus | undefined,
  options: { replay: boolean; tour: boolean },
  now: Date = new Date(),
): { onboarding: Partial<OnboardingStatus> } {
  const { completedAt, version, outcome } = completionPatch(now).onboarding;
  if (options.replay) {
    return options.tour
      ? { onboarding: { completedAt, version, outcome, hintsSeen: withTourReset(record) } }
      : { onboarding: { completedAt, version } };
  }
  return { onboarding: { completedAt, version, outcome, hintsSeen: options.tour ? withTourReset(record) : withTourFinished(record) } };
}

// ── engines and organisation sign-in ───────────────────────────────────

/** The Admin portal the welcome flow signs in to. Another address is an
 * advanced choice made in Settings → Organisation, never here. */
export const DEFAULT_ADMIN_ORIGIN = "https://admin.openmausbot.com";

/** The organisation sign-in bridge, when this window may offer it. Only the
 * packaged local desktop has one; a desktop acting as a remote client of
 * another server, a browser and a hosted workspace never do. */
export function organisationSignIn<Bridge>(
  ogb: { organization?: Bridge; remoteClient?: { active?: boolean } } | undefined,
  options: { hosted: boolean },
): Bridge | undefined {
  if (options.hosted || !ogb || ogb.remoteClient?.active === true) return undefined;
  return ogb.organization;
}

/** How many models the organisation approved for this computer. */
export function companyModelCount(state: { providers?: Array<{ configured: boolean; models: string[] }> } | null): number {
  return (state?.providers ?? []).reduce((total, provider) => total + (provider.configured ? provider.models.length : 0), 0);
}

interface ProviderRow {
  /** An organisation's policy keeps bots off this instance. */
  policy?: unknown;
  snapshot: { state: "available" | "unavailable"; authenticated?: boolean };
  install?: { server?: unknown; managed?: unknown; settings?: unknown };
}

/** How much is left to do before a provider that is not ready can run a
 * bot, from its own data, never its name (invariant 16): installed and only
 * waiting for a sign-in, then one the app installs itself, then one set up
 * with a key in Settings, then one that needs a terminal. */
export function setupEffort(instance: ProviderRow): 0 | 1 | 2 | 3 {
  if (instance.snapshot.state === "available") return 0;
  if (instance.install?.server || instance.install?.managed) return 1;
  if (instance.install?.settings) return 2;
  return 3;
}

/** The providers screen's rows (UI-53). `ready`: every provider that can
 * run a bot now, in the server's order. `quickest`: the three providers
 * this screen can set up with the least left to do (ties keep the server's order), and
 * `rest` behind "See all providers". A provider the organisation's policy
 * keeps bots off is never offered. */
export function providerChoices<Instance extends ProviderRow>(
  instances: readonly Instance[],
  ready: (instance: Instance) => boolean,
): { ready: Instance[]; quickest: Instance[]; rest: Instance[] } {
  const usable = instances.filter((instance) => !instance.policy);
  const readyRows = usable.filter(ready);
  const waiting = usable
    // only what can be set up from here: a company instance is signed in
    // through the organisation, an added provider is edited in Settings
    .filter((instance) => instance.install && !ready(instance))
    .map((instance, index) => ({ instance, index, effort: setupEffort(instance) }))
    .sort((a, b) => a.effort - b.effort || a.index - b.index)
    .map(({ instance }) => instance);
  return { ready: readyRows, quickest: waiting.slice(0, 3), rest: waiting.slice(3) };
}

/** Whether a Cloud home shows its engine sign-in in place of a chat: the
 * person connected from the desktop app (an admin session), and nothing there
 * can run a bot yet. The default bot then shows the sign-in card rather than
 * failing its first turn. Like the no-engines screen, this waits for the
 * first /api/instances answer rather than flashing on a guess. */
export function cloudSignInDue<Instance>(
  viewer: WelcomeViewer | null,
  state: { connected: boolean; instances: readonly Instance[] },
  ready: (instance: Instance) => boolean,
): boolean {
  return Boolean(viewer?.cloudHome && viewer.canSave) && state.connected && state.instances.length > 0 && !state.instances.some(ready);
}

// ── motion ─────────────────────────────────────────────────────────────

/** The OS preference, plus a dev hook the preview page uses to show the
 * reduced variant without changing system settings. */
export function reducedMotion(): boolean {
  if (typeof document !== "undefined" && document.documentElement.dataset.reducedMotion === "true") return true;
  return globalThis.window?.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}
