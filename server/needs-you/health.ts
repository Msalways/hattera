// Needs you for Hattera's own health (UI-07 over P2-01): the routing spine's
// health as Settings, Model routing shows it (routing/spine-health.ts).
//
// - not_started: features.routingSpine is on but the spine did not start
//   (a database this build cannot open, a failed migration). Blocking: the
//   owner restores or installs, then restarts. The reason is the text.
// - failing: a hattera.db read or write behind the spine keeps failing. It
//   informs; the last failure's message is the text.
// - not_opened: the store (hdb/store.ts) did not open while model routing is
//   off; with routing on, its own not_started says so. It informs, and its id
//   names the reason and not the time, so what the owner saw stays seen over
//   restarts until the store opened once.
// - failing, of the store: it cannot be read or written now (a full disk),
//   and routing does not say so already. It informs, and leaves once the
//   store works again.
// - restarted: this server restarted after an internal error (error-restart.ts).
//   It only informs, and leaves once seen; the error in one line is the text.
//
// The item leaves when the spine starts or every failing operation worked
// again. Its id names when the trouble began (the failed start, the first
// failure of this spell), so the same trouble later is new to the owner.
// Owner-only, whole: it names no bot. It links to the health notice in
// Settings, Model routing. The runtime marks the source changed on every
// change of the spine's health (spine-health.ts onSpineHealthChanged).
import { settingsPath, settingsSpot } from "../../shared/app-paths.ts";
import type { CaughtError } from "../../shared/last-resort.mjs";
import type { SpineHealthResponse } from "../../shared/routing.ts";
import { HdbOpenError } from "../hdb/open.ts";
import type { StoreFailure } from "../hdb/store.ts";
import { boundText } from "../live/tool-events.ts";
import type { NeedsYouOpen, NeedsYouSource } from "./index.ts";
import { storeWords } from "../hdb/damage.ts";
import { NEEDS_YOU_TEXT_CHARS } from "./sources.ts";

export const HEALTH_SOURCE = "health";

/** The item for a store that did not open, or that fails now; or none. */
export function storeFailureItems(failure: StoreFailure | null): NeedsYouOpen[] {
  if (!failure) return [];
  const { status, error, at } = failure;
  const words = (error instanceof Error ? error.message : String(error)).trim();
  return [{
    id: `${HEALTH_SOURCE}:store:${status}:${status === "failing" ? at : error instanceof HdbOpenError ? error.code : "error"}`,
    kind: "health",
    where: null,
    health: { component: "store", status },
    link: settingsPath("advanced"),
    createdAt: at,
    mode: "both",
    blocking: false,
    durable: true,
    ...(words ? { text: boundText(storeWords(words), NEEDS_YOU_TEXT_CHARS) } : {}),
  }];
}

export interface SpineHealthFacts {
  health: SpineHealthResponse;
  /** When the operations failing now began to fail, or null. */
  failingSince: number | null;
}

/** The item for the spine's health now, or none while it is well. */
export function spineHealthItems(facts: SpineHealthFacts): NeedsYouOpen[] {
  const { health, failingSince } = facts;
  const notStarted = health.start.state === "failed";
  const since = health.start.state === "failed" ? health.start.at : health.status === "failing" ? failingSince : null;
  if (since === null) return [];
  const status = notStarted ? "not_started" : "failing";
  const words = health.start.state === "failed" ? health.start.reason : health.lastMessage;
  return [{
    id: `${HEALTH_SOURCE}:spine:${status}:${since}`,
    kind: "health",
    where: null,
    health: { component: "spine", status },
    link: settingsPath("routing", settingsSpot.routingHealth),
    createdAt: since,
    mode: "both",
    blocking: notStarted,
    durable: true,
    ...(words?.trim() ? { text: boundText(storeWords(words.trim()), NEEDS_YOU_TEXT_CHARS) } : {}),
  }];
}

/** The item for the last restart after an internal error, if there was one. */
export function errorRestartItems(last: CaughtError | null): NeedsYouOpen[] {
  if (!last) return [];
  return [{
    id: `${HEALTH_SOURCE}:server:restarted:${last.at}`,
    kind: "health",
    where: null,
    health: { component: "server", status: "restarted" },
    link: settingsPath("advanced"),
    createdAt: Date.parse(last.at),
    mode: "both",
    blocking: false,
    durable: true,
    text: boundText(last.error, NEEDS_YOU_TEXT_CHARS),
  }];
}

export function createHealthSource(deps: {
  /** The last restart after an internal error, or null. */
  errorRestart?(): CaughtError | null;
  /** The spine's health, or null while features.routingSpine is off. */
  facts(): SpineHealthFacts | null;
  /** Why the store did not open or fails now, or null. */
  storeFailure?(): StoreFailure | null;
}): NeedsYouSource {
  return {
    name: HEALTH_SOURCE,
    items() {
      const facts = deps.facts();
      const spine = facts ? spineHealthItems(facts) : [];
      // One item for one trouble: routing's own says it with routing on.
      return [...(spine.length ? spine : storeFailureItems(deps.storeFailure?.() ?? null)), ...errorRestartItems(deps.errorRestart?.() ?? null)];
    },
  };
}
