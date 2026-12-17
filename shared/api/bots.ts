// Contracts for bot routes: the snapshot (GET /api/bots), settings and
// profile edits, a bot's skills, the new-bot defaults, and the bot's
// computer control and provisioning.
import { z } from "zod";
import type { NewBotDefaults } from "../new-bot-defaults.ts";
import type { ShowsIn } from "../shows-in.ts";
import type { ToolScope } from "../tool-scope.ts";
import type { BotQueuedMessages, ModelSelection, Surface, WireBot, WireGroup, WireMessage, WireTask } from "../wire.ts";
import { recordWith, route } from "./contract.ts";

/** One page of a thread's messages, as the snapshot and scrollback send it. */
export interface MessagePage {
  messages: WireMessage[];
  /** Older messages exist before this page. */
  hasMore?: boolean;
  activeLeafId?: string | null;
}

export type SnapshotBot = WireBot & MessagePage & { tasks: WireTask[] };
export type SnapshotGroup = WireGroup & MessagePage;

/** GET /api/bots: everything a client shows, filtered to what this session
 * may see. `?messages=` bounds each thread's page. */
export interface BotsSnapshot {
  bots: SnapshotBot[];
  botQueuedMessages: BotQueuedMessages;
  sections: string[];
  groups: SnapshotGroup[];
  computerControl: Record<string, { held: boolean; helpReason: string | null }>;
}

/** How a changed approval level took effect (PATCH /api/bots/:botId). */
export interface BotLevelChange {
  requested: string;
  effective: string;
  appliesAt: "now" | "next-turn" | "idle" | "new-chats";
  resolved: number;
  stillOpen?: number;
}

/** Fields of PATCH /api/bots/:botId. Each is optional; null clears the ones
 * that can be cleared. Profile fields go to /profile instead. A session that
 * is not an administrator may change only a few (server/request-auth.ts). */
export type BotPatchRequest = Partial<Pick<WireBot,
  | "modelSelection" | "approvalMode" | "autoApprove" | "alwaysAllow" | "cloudBackend" | "autoStartVps" | "browser"
  | "cwd" | "connectorTools" | "connectorScopes" | "composio" | "chiefOfStaff" | "peers" | "approvePeerComms"
  | "outbound" | "voiceNotes" | "parkDirectMessages" | "managedSections" | "visibility" | "unread" | "color" | "mascotExpression"
  | "pinned" | "hidden" | "memoryEnabled" | "memoryUpkeep" | "fallback"
>> & {
  computer?: Surface | "off" | null;
  /** null or "" clears the named profile: the bot's own session again. */
  browserProfile?: string | null;
  /** null clears the explicit list: every enabled MCP server again. */
  mcpServers?: string[] | null;
  section?: string | null;
  /** SV-10: personal, code, or both (null is both too). */
  showsIn?: ShowsIn | null;
  pinnedMessageId?: string | null;
  toolScope?: ToolScope | null;
  /** Refuse a model the engine does not list right now. */
  requireAvailableModel?: boolean;
  acknowledgeLocalAuto?: boolean;
  acknowledgePeerScope?: boolean;
};

/** Fields of PATCH /api/bots/:botId/profile; unknown keys are refused. */
export type BotProfilePatchRequest = Partial<Pick<WireBot,
  "name" | "title" | "description" | "soul" | "notifications" | "avatarCrop" | "avatarZoom" | "avatarFocusX" | "avatarFocusY" | "mascotBody" | "voice" | "speakReplies"
>> & {
  /** A stored image's URL; "" or null clears the picture. */
  avatarUrl?: string | null;
};

/** A skill as a bot reads it. `origin` is present only with the skills library on. */
export interface BotSkillListing {
  name: string;
  description: string;
  enabled: boolean;
  source: string;
  warnings: string[];
  origin?: "private" | "library";
}

/** A skill written during a turn, waiting for review. */
export interface StagedSkillSummary {
  id: string;
  name: string;
}

/** GET /api/bots/:botId/skills. `library` and `assignedSkills` come only with
 * the skills library on. */
export interface BotSkillsResponse {
  skills: BotSkillListing[];
  staged: StagedSkillSummary[];
  library?: Array<{ name: string; description: string }>;
  assignedSkills?: string[];
}

/** GET /api/bot-defaults: the new-bot template and what a new bot starts with. */
export interface BotDefaultsResponse {
  defaults: NewBotDefaults;
  modelSelection: ModelSelection;
  suggestedName: string;
}

/** Who holds a bot's computer. A request with a control lease adds whether
 * that lease owns, acquired or released it. */
export interface ComputerControlState {
  held: boolean;
  helpReason: string | null;
  heldSinceMs?: number | null;
  owned?: boolean;
  acquired?: boolean;
  released?: boolean;
}

export interface ComputerControlRequest {
  action: "take" | "release" | "check" | "dismiss-help";
  controlLeaseId?: string;
}

/** POST /api/bots/:botId/computer/provision: a cloud computer (Boat) or a
 * VPS container, by the bot's backend. */
export type ComputerProvisionResult =
  | { boxId: string; machineName: string; reused: boolean; state: string; joinUrl: string }
  | { configured: boolean; ready: boolean; container: "running" | "stopped" | "missing"; problem?: string | null };

const wireBot = recordWith<WireBot>("a bot", ["id", "name", "threadId", "modelSelection"]);
const snapshotBot = recordWith<SnapshotBot>("a bot with its message page", ["id", "name", "threadId", "modelSelection", "messages", "tasks"]);
const snapshotGroup = recordWith<SnapshotGroup>("a room with its message page", ["id", "name", "memberIds", "messages"]);
const snapshot: z.ZodType<BotsSnapshot> = z.object({
  bots: z.array(snapshotBot),
  botQueuedMessages: z.record(z.string(), z.array(z.object({ queueId: z.string(), text: z.string(), reason: z.enum(["capacity", "group-turn"]).optional() }))),
  sections: z.array(z.string()),
  groups: z.array(snapshotGroup),
  computerControl: z.record(z.string(), z.object({ held: z.boolean(), helpReason: z.string().nullable() })),
});
const levelChange: z.ZodType<BotLevelChange> = z.object({
  requested: z.string(), effective: z.string(), appliesAt: z.enum(["now", "next-turn", "idle", "new-chats"]), resolved: z.number(), stillOpen: z.number().optional(),
});
const skill: z.ZodType<BotSkillListing> = z.object({
  name: z.string(), description: z.string(), enabled: z.boolean(), source: z.string(), warnings: z.array(z.string()), origin: z.enum(["private", "library"]).optional(),
});
const skills: z.ZodType<BotSkillsResponse> = z.object({
  skills: z.array(skill),
  staged: z.array(z.object({ id: z.string(), name: z.string() })),
  library: z.array(z.object({ name: z.string(), description: z.string() })).optional(),
  assignedSkills: z.array(z.string()).optional(),
});
const modelSelection: z.ZodType<ModelSelection> = z.object({ instanceId: z.string(), model: z.string() });
const defaults: z.ZodType<BotDefaultsResponse> = z.object({
  defaults: recordWith<NewBotDefaults>("a new-bot template", ["profile"]),
  modelSelection,
  suggestedName: z.string(),
});
const control: z.ZodType<ComputerControlState> = z.object({
  held: z.boolean(),
  helpReason: z.string().nullable(),
  heldSinceMs: z.number().nullable().optional(),
  owned: z.boolean().optional(),
  acquired: z.boolean().optional(),
  released: z.boolean().optional(),
});
const provision: z.ZodType<ComputerProvisionResult> = z.union([
  z.object({ boxId: z.string(), machineName: z.string(), reused: z.boolean(), state: z.string(), joinUrl: z.string() }),
  z.object({ configured: z.boolean(), ready: z.boolean(), container: z.enum(["running", "stopped", "missing"]), problem: z.string().nullable().optional() }),
]);

/** Body of PATCH /api/bots/:botId/lead-review (SV-12), admin only: whether
 * the owner's Chief of Staff reviews this bot's risky requests in its own
 * chats under Approve for me. */
export interface LeadReviewSwitchRequest {
  on: boolean;
}

export const botRoutes = {
  setLeadReview: route<LeadReviewSwitchRequest>()("PATCH", "/api/bots/:botId/lead-review", z.object({ bot: wireBot })),
  snapshot: route<undefined, { messages?: number }>()("GET", "/api/bots", snapshot),
  patch: route<BotPatchRequest>()("PATCH", "/api/bots/:botId", z.object({ bot: wireBot, levelChange: levelChange.optional() })),
  patchProfile: route<BotProfilePatchRequest>()("PATCH", "/api/bots/:botId/profile", z.object({ bot: wireBot })),
  skills: route()("GET", "/api/bots/:botId/skills", skills),
  defaults: route()("GET", "/api/bot-defaults", defaults),
  computerControl: route<ComputerControlRequest>()("POST", "/api/bots/:botId/computer/control", control),
  computerProvision: route<Record<string, never>>()("POST", "/api/bots/:botId/computer/provision", provision),
  /** Summarize the thread's context now. A turn of its own: it shares turn
   * admission and Stop, keeps the full history, and runs no agent step. */
  compact: route<{ threadId: string }>()("POST", "/api/bots/:botId/compact", z.object({ ok: z.literal(true), threadId: z.string() })),
} as const;
