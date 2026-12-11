// Live presence per bot (SV-03): its state, what it is doing now, where, on
// which model, and how its last turn ended. Sent as `presence.changed` frames
// (server/live/presence.ts) and read whole from GET /api/presence after a
// stream gap.
//
// Owner-only details: the "now doing" line, the model and the last result's
// words name files, commands and answers. Only the owner's streams carry them
// (an admin session or the desktop); a teammate's stream and answer get the
// state, where and when, and nothing else (presenceForPeer).
import { z } from "zod";
import { TOOL_EVENT_TYPES, type ToolEventType } from "../tool-events.ts";
import { route } from "./contract.ts";

export const PRESENCE_STATES = ["working", "needs_you", "idle", "failed", "done"] as const;
export type PresenceState = (typeof PRESENCE_STATES)[number];

/** The "now doing" line, as data: the client words it. `tool` is the step
 * running now (`subject` is its path, command or query); `ask` an open
 * question or approval; `result` the last turn's answer or failure. */
export type PresenceLine =
  | { kind: "tool"; tool: ToolEventType | "other"; subject: string }
  | { kind: "ask"; text: string }
  | { kind: "result"; text: string };

/** A bot works in one of its own threads, or in a room's thread. */
export type PresenceWhere = { threadId: string; roomId?: string };

export interface Presence {
  botId: string;
  state: PresenceState;
  /** Epoch ms the state began. */
  since: number;
  where: PresenceWhere | null;
  /** How the last turn ended; `text` is owner-only. */
  last: { ok: boolean; at: number; text?: string } | null;
  /** Owner-only. */
  line?: PresenceLine | null;
  /** Owner-only: the model the engine says ran, not the one asked for. */
  model?: string | null;
}

/** What a teammate may see of a bot's presence. */
export function presenceForPeer(presence: Presence): Presence {
  const { line: _line, model: _model, ...rest } = presence;
  return { ...rest, last: presence.last ? { ok: presence.last.ok, at: presence.last.at } : null };
}

const line: z.ZodType<PresenceLine> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("tool"), tool: z.enum([...TOOL_EVENT_TYPES, "other"]), subject: z.string() }),
  z.object({ kind: z.literal("ask"), text: z.string() }),
  z.object({ kind: z.literal("result"), text: z.string() }),
]);

export const presenceSchema: z.ZodType<Presence> = z.object({
  botId: z.string(),
  state: z.enum(PRESENCE_STATES),
  since: z.number(),
  where: z.object({ threadId: z.string(), roomId: z.string().optional() }).nullable(),
  last: z.object({ ok: z.boolean(), at: z.number(), text: z.string().optional() }).nullable(),
  line: line.nullable().optional(),
  model: z.string().nullable().optional(),
});

export interface PresenceResponse {
  presence: Presence[];
}

export const presenceRoutes = {
  /** Every bot the caller may see, trimmed to what the caller may read. */
  list: route()("GET", "/api/presence", z.object({ presence: z.array(presenceSchema) }) satisfies z.ZodType<PresenceResponse>),
};
