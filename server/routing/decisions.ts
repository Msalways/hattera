// What a request leaves open, settled before the work on it starts. Whoever
// hands work to a teammate says, with every hand-off, what in it could be done
// or read in more than one way and what they decided, with an example. The
// teammate that does the work and the one that checks it read the same lines,
// so neither has to guess, and a check never fails work over a choice nobody
// had made. An empty list is an answer: nothing is open.
//
// The list belongs to the job. A redo keeps what was settled before, and an
// open point that is settled again replaces its earlier answer.
//
// Pure, and read by the tool process too (server/drivers/agents-call.ts):
// nothing here imports the server.

/** One open point of a request, and how it was settled. */
export interface Decision {
  open: string;
  decided: string;
  /** One case and what comes out, which the other reading would not give. */
  example?: string;
}

/** The most points one hand-off settles: with more open, the work is not
 * ready to be handed out as one piece. */
export const MAX_DECISIONS = 5;
const MAX_DECISION_TEXT = 500;

/** What a sender that left the list out reads. */
export const DECISIONS_NEEDED = "decisions is required: list what the request leaves open that changes the result, what you decided about each, and an example ({open, decided, example}, at most "
  + `${MAX_DECISIONS}). When nothing is open, send an empty list.`;

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** The list as a sender gave it, checked. */
export function parseDecisions(value: unknown): { ok: true; value: Decision[] } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: false, error: DECISIONS_NEEDED };
  if (!Array.isArray(value)) return { ok: false, error: `decisions is a list of {open, decided, example}, or an empty list when nothing is open` };
  if (value.length > MAX_DECISIONS) return { ok: false, error: `decisions settles at most ${MAX_DECISIONS} points: with more open, split the work, or settle first what the rest depends on` };
  const decisions: Decision[] = [];
  for (const item of value as unknown[]) {
    const given = (item && typeof item === "object" && !Array.isArray(item) ? item : {}) as Record<string, unknown>;
    const [open, decided, example] = [text(given.open), text(given.decided), text(given.example)];
    if (!open || !decided) return { ok: false, error: "each decision needs open (what the request leaves open) and decided (what you decided)" };
    if ([open, decided, example].some((part) => part.length > MAX_DECISION_TEXT)) return { ok: false, error: `each part of a decision is at most ${MAX_DECISION_TEXT} characters` };
    if (decisions.some((earlier) => samePoint(earlier, { open }))) return { ok: false, error: `decisions settles "${open.slice(0, 80)}" twice: give it once` };
    decisions.push({ open, decided, ...(example ? { example } : {}) });
  }
  return { ok: true, value: decisions };
}

/** The list as a tool passed it on. The tools refuse a hand-off without one;
 * a caller of the server that sends none settled nothing. */
export const sentDecisions = (value: unknown): ReturnType<typeof parseDecisions> => (value === undefined ? { ok: true, value: [] } : parseDecisions(value));

const samePoint = (a: Pick<Decision, "open">, b: Pick<Decision, "open">): boolean =>
  a.open.toLowerCase().replace(/\s+/g, " ") === b.open.toLowerCase().replace(/\s+/g, " ");

/** What holds for a job that goes on: what was settled before, unless it is
 * settled again now, then what is settled now. */
export const carriedOver = (before: readonly Decision[] | undefined, now: readonly Decision[] | undefined): Decision[] =>
  [...(before ?? []).filter((earlier) => !(now ?? []).some((later) => samePoint(earlier, later))), ...(now ?? [])];

/** The points settled now that were not settled that way before. */
export const newlySettled = (before: readonly Decision[] | undefined, now: readonly Decision[] | undefined): Decision[] =>
  (now ?? []).filter((later) => !(before ?? []).some((earlier) => samePoint(earlier, later) && earlier.decided === later.decided && earlier.example === later.example));

/** One part as a sentence of its own, so a checker's quote of it is found
 * whole (brief-quote.ts). */
const sentence = (part: string): string => (/[.!?…]["')\]]*$/.test(part) ? part : `${part}.`);

/** What a check found that holds the work up and no rework can put right, so
 * the lead decides it: `unclear`, the brief can be read two ways and which one
 * holds decides whether the work is right; `outside`, a fault that was there at
 * the last check, which did not name it. A note is never one of them: it asks
 * nothing of anybody. */
export const FOR_LEAD = ["unclear", "outside"] as const;
export type ForLead = (typeof FOR_LEAD)[number];

export const SETTLED_HEAD = "Settled before the work starts, and binding for whoever does it and whoever checks it:";

/** One settled point as a teammate reads it. */
export const decisionLine = (found: Decision): string =>
  `${sentence(found.open)} Decided: ${sentence(found.decided)}${found.example ? ` Example: ${sentence(found.example)}` : ""}`;

/** The settled points as a teammate reads them; none for an empty list. */
export const decisionLines = (decisions: readonly Decision[] | undefined): string[] =>
  (decisions?.length ? [SETTLED_HEAD, ...decisions.map((found) => `- ${decisionLine(found)}`)] : []);

/** A message to a teammate whose hand-off is no run of its own, with what was
 * settled under it. */
export const withDecisions = (message: string, decisions: readonly Decision[] | undefined): string =>
  (decisions?.length ? `${message}\n\n${decisionLines(decisions).join("\n")}\nIf something else can be read two ways, say so in your answer, with the reading you took.` : message);
