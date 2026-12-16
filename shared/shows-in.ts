// SV-10: which side of the Personal / Code switch a bot or room shows on.
// Stored only when narrowed: an absent tag means both sides, so every bot
// and room made before the tag existed keeps showing everywhere.

export const SHOWS_IN = ["personal", "code", "both"] as const;
export type ShowsIn = (typeof SHOWS_IN)[number];

/** The side of the switch the app is on. */
export type WorkMode = Exclude<ShowsIn, "both">;

/** The tag a record carries, read safely: anything but a narrowed value
 * (absent, "both", or a value a newer or hand-edited file wrote) is both. */
export function showsInOf(record: { showsIn?: unknown } | null | undefined): ShowsIn {
  const value = record?.showsIn;
  return value === "personal" || value === "code" ? value : "both";
}

/** Whether a bot or room belongs on this side of the switch. */
export function showsInMode(record: { showsIn?: unknown } | null | undefined, mode: WorkMode): boolean {
  const tag = showsInOf(record);
  return tag === "both" || tag === mode;
}

/** A PATCH body's `showsIn`: one of the three values, or null for both.
 * The stored value is undefined for both, so "both" never lands on disk. */
export function parseShowsInPatch(value: unknown):
  | { ok: true; stored: WorkMode | undefined }
  | { ok: false; error: string } {
  if (value === null || value === "both") return { ok: true, stored: undefined };
  if (value === "personal" || value === "code") return { ok: true, stored: value };
  return { ok: false, error: "showsIn must be personal, code, both or null" };
}

/** `{ showsIn }` when the record is narrowed to one side, else nothing, for
 * copies (backups) that keep absence as both. */
export function narrowedShowsIn(record: { showsIn?: unknown }): { showsIn?: WorkMode } {
  const tag = showsInOf(record);
  return tag === "both" ? {} : { showsIn: tag };
}
