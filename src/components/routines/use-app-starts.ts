// What the form of a routine asks about starts in an app: which there are, and
// what those that were chosen would have seen lately. Both only read.
import { useEffect, useRef, useState } from "react";
import { request } from "@/lib/api";
import { routineRoutes } from "../../../shared/api/routines";
import type { AppStart, OfferedStart } from "../../../shared/routine-starts";
import type { StartPast } from "../../../shared/routine-tryout";
import { startKey } from "../../../shared/routine-version";

/** Every start there is. None while no app here can be watched, and for
 * someone who may not choose one: then the form does not speak of them. */
export function useOfferedStarts(ask: boolean): OfferedStart[] {
  const [starts, setStarts] = useState<OfferedStart[]>([]);
  useEffect(() => {
    if (!ask) return;
    let gone = false;
    request(routineRoutes.starts).then((answer) => { if (!gone) setStarts(answer.starts); }).catch(() => {});
    return () => { gone = true; };
  }, [ask]);
  return starts;
}

export const offerOf = (offers: readonly OfferedStart[], { app, connection, start }: AppStart): OfferedStart | undefined =>
  offers.find((offer) => offer.app === app && offer.connection === connection && offer.start === start);

/** The settings this start still needs. */
export const missingSettings = (offer: OfferedStart, { settings }: AppStart) =>
  offer.settings.filter(({ key, required }) => required && (settings?.[key] === undefined || settings[key] === ""));

export type Lately = StartPast | { failed: string };

/** What each start would have seen lately, by its startKey; without an entry
 * while the answer is on its way. */
export function useLately(starts: readonly AppStart[], offers: readonly OfferedStart[]): Record<string, Lately> {
  const [known, setKnown] = useState<Record<string, Lately>>({});
  const asking = useRef(new Set<string>());
  const wanted = JSON.stringify(starts.filter((start) => {
    const offer = offerOf(offers, start);
    return offer && !missingSettings(offer, start).length && !Object.hasOwn(known, startKey(start));
  }));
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
  return known;
}
