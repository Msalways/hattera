// What a yes covers and how long it lasts, as one typed value. A card names
// every lasting choice from it, the driver applies exactly it, and the
// decision log keeps it, so the three can never say different things.
//
// A one-time yes never turns into a lasting one: the owner picks a lasting
// yes by id, and only the picked one is used (RespondRequest.lastingId).

/** What a yes covers.
 * "action": the one action asked about, input and all.
 * "tool": every use of one tool, whatever its input.
 * "command-prefix": a shell command that starts with these words and runs on
 * its own (nothing chained, piped, redirected or substituted).
 * "site": fetching pages from one host.
 * "folder-edits": every file edit under a folder; `visibleOnly` leaves out
 * hidden files and folders.
 * "agent": the agent's own option, in its own words when it gave any. Only
 * the agent knows what it covers. */
export type AllowScope =
  | { kind: "action" }
  | { kind: "tool"; tool: string }
  | { kind: "command-prefix"; prefix: string }
  | { kind: "site"; host: string }
  | { kind: "folder-edits"; folder: string; visibleOnly?: true }
  | { kind: "agent"; label?: string };

/** "conversation": Hattera applies it until the conversation starts over or
 * the server restarts. "turn": the same, for the running turn only.
 * "agent": the agent keeps it itself, where Hattera cannot see or end it. */
export type LastingDuration = "turn" | "conversation" | "agent";

export interface LastingAllow {
  /** What the answer names. Opaque: the engine's own option id, or the driver's. */
  id: string;
  scope: AllowScope;
  lasts: LastingDuration;
  /** The request carries a command: what it does is the command's to decide. */
  forCommand?: true;
}

/** How wide and how long an answer was, on its decision-log row. "saved":
 * Hattera keeps it until someone removes it (a saved command, an applied
 * proposal). */
export interface DecisionReach {
  covers: AllowScope | { kind: "command" } | { kind: "proposal" };
  lasts: "once" | "saved" | LastingDuration;
}

export const ONCE: DecisionReach = { covers: { kind: "action" }, lasts: "once" };

/** This exact action until the conversation starts over: the narrowest
 * lasting yes, applied by the driver. */
export const THIS_ACTION: LastingAllow = { id: "hattera:this-action", scope: { kind: "action" }, lasts: "conversation" };

/** What a yes covered and how long it lasts, given the choices on its card.
 * "Always" without a choice means this action, or the one scope an engine
 * that keeps a single one offers (a tool, on an API model). It never means an
 * option the agent would keep: "always" alone does not send that one. */
export function reachOfYes(
  choices: readonly LastingAllow[] | undefined,
  given: { savedCommand?: boolean; always?: boolean; lastingId?: string },
): DecisionReach {
  if (given.savedCommand) return { covers: { kind: "command" }, lasts: "saved" };
  const picked = given.lastingId !== undefined
    ? choices?.find((choice) => choice.id === given.lastingId)
    : given.always
      ? choices?.find((choice) => choice.id === THIS_ACTION.id) ?? (choices?.length === 1 && choices[0]!.lasts !== "agent" ? choices[0] : undefined)
      : undefined;
  return picked ? { covers: picked.scope, lasts: picked.lasts } : ONCE;
}

const LABEL_MAX = 160;

/** An engine's name for an option, fit for one line of a card. */
export function lastingLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const line = value.replace(/\s+/g, " ").trim();
  return line ? (line.length > LABEL_MAX ? `${line.slice(0, LABEL_MAX - 1)}…` : line) : undefined;
}

const LASTS: Record<DecisionReach["lasts"], string> = {
  once: "one time", turn: "until the turn ended", conversation: "for the conversation", saved: "until removed", agent: "kept by the agent",
};

function coversInEnglish(covers: DecisionReach["covers"]): string {
  switch (covers.kind) {
    case "action": return "this exact action";
    case "tool": return `every use of ${covers.tool}`;
    case "command-prefix": return `commands that start with ${covers.prefix}`;
    case "site": return `web pages from ${covers.host}`;
    case "folder-edits": return `every file edit in ${covers.folder}${covers.visibleOnly ? ", except hidden files" : ""}`;
    case "agent": return covers.label ?? "what the agent decides";
    case "command": return "this exact command";
    case "proposal": return "this change";
  }
}

/** For the exports, which are in English. An answer from before this was
 * kept reads "not recorded": nobody knows any more whether it was once. */
export function reachInEnglish(reach: DecisionReach | undefined): string {
  return reach ? `${coversInEnglish(reach.covers)}, ${LASTS[reach.lasts]}` : "not recorded";
}
