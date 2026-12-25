// The lasting yeses an engine's own permission request offers, as a card
// names them to the owner. A one-time yes never turns into one of these: the
// owner picks it by id, and only the picked one is sent (RespondRequest.lastingId).

export interface LastingAllow {
  /** What the answer names. Opaque: the engine's own option id, or the driver's. */
  id: string;
  /** Who keeps it, and for how much.
   * "tool": every call of this tool, whatever its input, until the session
   * ends. "agent": the agent keeps it on its own terms, so it may outlast the
   * session and cover more than the action asked about. */
  keeps: "tool" | "agent";
  /** The agent's own words for it. Shown as they are; absent when it gave none. */
  label?: string;
}

const LABEL_MAX = 160;

/** An engine's name for an option, fit for one line of a card. */
export function lastingLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const line = value.replace(/\s+/g, " ").trim();
  return line ? (line.length > LABEL_MAX ? `${line.slice(0, LABEL_MAX - 1)}…` : line) : undefined;
}
