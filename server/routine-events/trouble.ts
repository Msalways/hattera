// What went wrong while Hattera asked an app something, in the few forms the
// screen has words for, and never in the app's own words.
import type { StoreTrouble, WatchTrouble } from "../../shared/routine-starts.ts";
import { redactSecretsInText } from "../redact.ts";
import { WatchProblem } from "./source.ts";
import { storeTroubleWords } from "./store-trouble.ts";

const LOOK_TIME_MS = 60_000;

/** What an app calls something, as one short line: it is shown outside the
 * marked data, in the form, on a card and in a notice. */
export const appWords = (text: unknown, otherwise: string): string =>
  (typeof text === "string" ? redactSecretsInText(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim().slice(0, 120).trimEnd() : "") || otherwise;

export const troubleOf = (error: unknown): WatchProblem => {
  if (error instanceof WatchProblem) return error;
  // Not its message, which may repeat what the app said.
  if (!(error instanceof DOMException)) console.error(`routine: asking an app failed (${error instanceof Error ? error.name : typeof error})`);
  return new WatchProblem("unreachable");
};

export async function inTime<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const signal = AbortSignal.timeout(LOOK_TIME_MS);
  return Promise.race([work(signal), new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(new WatchProblem("unreachable")), { once: true });
  })]);
}

/** Why an app did not answer, in a sentence for a person. `doing`: what was
 * tried. A read for one run is not tried again later. */
export function watchTroubleWords({ why, app, file }: { why: WatchTrouble; app: string; file?: StoreTrouble }, doing: "watch" | "read" = "watch"): string {
  switch (why) {
    case "signed-out": return `the sign-in to ${app} has ended. Sign in to it again.`;
    case "refused": return `${app} does not let Hattera read this.`;
    case "busy": return `${app} asks for fewer questions.${doing === "watch" ? " Hattera waits longer and tries again." : ""}`;
    case "unreachable": return `${app} cannot be reached.${doing === "watch" ? " Hattera tries again." : ""}`;
    case "error": return `${app} answered with an error.${doing === "watch" ? " Hattera tries again." : ""}`;
    case "changed": return `${app} answers in another way than before, so Hattera cannot read it.`;
    case "gone": return `the connection to ${app}, or what was ${doing === "watch" ? "watched" : "asked for"} there, is gone.`;
    case "unavailable": return `nothing here can ${doing} ${app}.`;
    case "no-store": return storeTroubleWords(app, file);
  }
}
