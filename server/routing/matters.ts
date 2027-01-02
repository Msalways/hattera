// What matters in a job: what would make the work wrong for the person it is
// for, though its tests pass. The goal says what to do and the done check how
// to try it; neither says which mistake would hurt. The lead knows that from
// the conversation, and nobody else in the job sees that conversation.
//
// The one who does the work, the one who checks it and the lead that reads it
// back all read the same lines. They are part of the brief, so a finding that
// quotes one blocks (brief-quote.ts). They are few, so that they stay the
// things that matter, and optional: where the done check says it all, nothing
// is made up to fill them.
//
// They belong to the job: a redo, and the fix of delivered work, keep them
// unless given others.
//
// Pure, and read by the tool process too (server/drivers/agents-catalog.ts).

export const MAX_MATTERS = 3;
export const MAX_MATTER_TEXT = 200;

/** The list as a sender gave it, checked; none given is an empty list. */
export function parseMatters(value: unknown): { ok: true; value: string[] } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, value: [] };
  if (!Array.isArray(value)) return { ok: false, error: `brief.matters is a list of at most ${MAX_MATTERS} short lines` };
  if (value.length > MAX_MATTERS) return { ok: false, error: `brief.matters holds at most ${MAX_MATTERS} lines: keep the ones that would hurt the person most` };
  const lines: string[] = [];
  for (const item of value as unknown[]) {
    const line = typeof item === "string" ? item.trim() : "";
    if (!line || line.length > MAX_MATTER_TEXT || /[\r\n]/.test(line)) return { ok: false, error: `each line of brief.matters is one line of at most ${MAX_MATTER_TEXT} characters` };
    if (!lines.includes(line)) lines.push(line);
  }
  return { ok: true, value: lines };
}

/** What holds for a job that goes on: what it is given now, else what it was
 * given before. */
export const mattersFor = (before: readonly string[] | undefined, now: readonly string[] | undefined): string[] => [...(now?.length ? now : before ?? [])];

/** The lines as everybody in the job reads them. */
export const matterLines = (matters: readonly string[] | undefined): string[] =>
  (matters?.length ? ["What matters here, for whoever does it and whoever checks it:", ...matters.map((line) => `- ${line}`)] : []);
