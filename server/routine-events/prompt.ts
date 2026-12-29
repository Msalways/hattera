// What a run is told that text from outside reaches: the person's own words,
// and what started it as marked data, as a webhook's run is told
// (server/outside-text.ts bounds what such a run may do).
import { randomBytes } from "node:crypto";

import type { EventFields } from "../../shared/routine-conditions.ts";
import type { GotRead } from "../routine-reads/reader.ts";
import { cutWords } from "../../shared/routine-reads.ts";
import { outsideDataBlock, ROUTINE_INSTRUCTIONS } from "../../shared/outside-data.ts";

const MOST_CHARS = 48_000;

export interface EventForRun {
  /** The app and what happened there, in the routine's own words for them. */
  what: string;
  at: number;
  fields: EventFields;
  /** The fields of which only the first part is here. */
  cut?: readonly string[];
}

/** A name in braces stays a name: the value stands in the data below it. What
 * Hattera read for the run stands beside what started it, just as marked. It
 * was cut at whole items before, never here. */
export function outsideRunPrompt(text: string, events: readonly EventForRun[], got: readonly GotRead[] = []): string {
  return [
    `[${ROUTINE_INSTRUCTIONS}]\n${text}\n[/${ROUTINE_INSTRUCTIONS}]`,
    ...events.map(({ what, at, fields, cut }) => outsideDataBlock(randomBytes(16).toString("hex"), { received: new Date(at).toISOString(), event: what }, cut?.length ? { ...fields, "(only the first part is here)": cut } : fields, MOST_CHARS)),
    ...got.map(({ what, items, cut }) => outsideDataBlock(randomBytes(16).toString("hex"), { event: what, ...(cut ? { cut: cutWords(cut) } : {}) }, items, Number.POSITIVE_INFINITY)),
  ].join("\n\n");
}
