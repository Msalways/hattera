// Needs you for bots that were archived before archiving switched their
// routines and webhooks off: which of them still have some on, with one
// button to switch those off. It informs once: dismissed, it stays away.
// Derived, never written: it leaves when nothing of an archived bot is on.
import { ROUTINES_PATH } from "../../shared/app-paths.ts";
import type { ArchivedStillOn } from "../archived-bots.ts";
import type { NeedsYouSource } from "./index.ts";

export const ARCHIVED_SOURCE = "archived";

export function createArchivedSource(deps: { stillOn(): readonly ArchivedStillOn[] | null; startedAt: number }): NeedsYouSource {
  return {
    name: ARCHIVED_SOURCE,
    items() {
      const bots = deps.stillOn();
      if (!bots) return null;
      if (!bots.length) return [];
      return [{
        id: `${ARCHIVED_SOURCE}:still_on`,
        kind: "archived_still_on",
        where: null,
        link: ROUTINES_PATH,
        createdAt: deps.startedAt,
        mode: "both",
        blocking: false,
        durable: true,
        archived: { bots: bots.map(({ name, on }) => ({ name, on: [...on] })) },
      }];
    },
  };
}
