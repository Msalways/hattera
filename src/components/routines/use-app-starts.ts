// What the form of a routine asks about starts in an app: which there are, and
// what those that were chosen would have seen lately. Both only read.
import { useEffect, useRef, useState } from "react";
import { request } from "@/lib/api";
import { routineRoutes } from "../../../shared/api/routines";
import type { OfferedRead } from "../../../shared/routine-reads";
import type { AppStart, OfferedStart } from "../../../shared/routine-starts";
import type { StartPast } from "../../../shared/routine-tryout";
import { startKey } from "../../../shared/routine-version";

/** What Hattera can read for a run. None while nothing here can, or when it
 * could not be asked: what a routine has already stays as it is. */
export function useOfferedReads(ask: boolean): OfferedRead[] {
  const [reads, setReads] = useState<OfferedRead[]>([]);
  useEffect(() => {
    if (!ask) return;
    let gone = false;
    request(routineRoutes.reads).then((answer) => { if (!gone) setReads(answer.reads); }).catch(() => {});
    return () => { gone = true; };
  }, [ask]);
  return reads;
}

/** What the form knows of the starts there are. None are offered while no app
 * here can be watched. Until the answer is there, and when there is none,
 * nothing is said about an app that is not in the list. */
export interface Offers { offers: OfferedStart[]; asked: "asking" | "yes" | "failed"; askAgain(): void }
export function useOfferedStarts(ask: boolean): Offers {
  const [known, setKnown] = useState<Pick<Offers, "offers" | "asked">>({ offers: [], asked: "asking" });
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!ask) return;
    let gone = false;
    request(routineRoutes.starts).then(({ starts }) => { if (!gone) setKnown({ offers: starts, asked: "yes" }); })
      .catch(() => { if (!gone) setKnown({ offers: [], asked: "failed" }); });
    return () => { gone = true; };
  }, [ask, round]);
  return { ...known, askAgain: () => { setKnown({ offers: [], asked: "asking" }); setRound((before) => before + 1); } };
}

export const offerOf = (offers: readonly OfferedStart[], { app, connection, start }: AppStart): OfferedStart | undefined =>
  offers.find((offer) => offer.app === app && offer.connection === connection && offer.start === start);

/** The settings this start still needs. */
export const missingSettings = (offer: OfferedStart, { settings }: AppStart) =>
  offer.settings.filter(({ key, required }) => required && (settings?.[key] === undefined || settings[key] === ""));

export type Lately = StartPast | { failed: string };
export const latelyFailed = (past: Lately): boolean => "failed" in past || Boolean(past.trouble);

/** What each start would have seen lately, by its startKey; without an entry
 * while the answer is on its way. `lookAgain` asks once more for those that
 * gave none, such as after a new sign-in. */
export function useLately(starts: readonly AppStart[], offers: readonly OfferedStart[]): { lately: Record<string, Lately>; lookAgain(): void } {
  const [known, setKnown] = useState<Record<string, Lately>>({});
  const asking = useRef(new Set<string>());
  const wanted = JSON.stringify(starts.filter((start) => {
    const offer = offerOf(offers, start);
    return offer && !missingSettings(offer, start).length && !Object.hasOwn(known, startKey(start));
    // How often to look later is no part of the question.
  }).map(({ everyMinutes: _later, ...start }) => start));
  useEffect(() => {
    const list = JSON.parse(wanted) as AppStart[];
    // A setting that is being typed is not asked about at every key.
    const timer = list.length ? setTimeout(() => {
      for (const start of list) {
        const key = startKey(start);
        if (asking.current.has(key)) continue;
        asking.current.add(key);
        request(routineRoutes.past, { body: { start } })
          .catch((cause: unknown): Lately => ({ failed: cause instanceof Error ? cause.message : String(cause) }))
          .then((answer) => { asking.current.delete(key); setKnown((before) => ({ ...before, [key]: answer })); });
      }
    }, 600) : undefined;
    return () => clearTimeout(timer);
  }, [wanted]);
  return { lately: known, lookAgain: () => setKnown((before) => Object.fromEntries(Object.entries(before).filter(([, past]) => !latelyFailed(past)))) };
}
