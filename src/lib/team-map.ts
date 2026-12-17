import { t } from "./i18n";
import type { PresenceRing } from "./presence-line";
import type { Presence } from "../../shared/api/presence";

export interface TeamMapBot {
  id: string;
  name: string;
  hidden?: boolean;
  section?: string;
  chiefOfStaff?: boolean;
  busy?: boolean;
  activity?: "working" | "waiting-on-you" | "idle" | "no-signal" | "dead" | "parked.computer";
}

export interface TeamMapSnapshot {
  collaborations: Array<{ groupId: string; botIds: [string, string]; lastAt: number }>;
  queued: Array<{ sourceBotId: string; targetBotId: string; reason?: string; threadId?: string; groupId?: string }>;
  running: Array<{ sourceBotId: string; targetBotId: string; threadId: string; groupId?: string }>;
}

export interface TeamMapSection<T extends TeamMapBot = TeamMapBot> {
  /** Exact persisted section identity; empty string is the unsectioned team. */
  key: string;
  name: string;
  chiefs: T[];
  members: T[];
}

export type TeamMapEdge = {
  sourceBotId: string;
  targetBotId: string;
  state: "running" | "queued" | "connected";
  reason?: string;
  groupId?: string;
  /** The thread doing the work, when the server named one. */
  threadId?: string;
  lastAt?: number;
};

export const EMPTY_TEAM_MAP_SNAPSHOT: TeamMapSnapshot = {
  collaborations: [],
  queued: [],
  running: [],
};

export function buildTeamMapSections<T extends TeamMapBot>(bots: T[], names: string[] = []): TeamMapSection<T>[] {
  const sections = new Map<string, T[]>();
  for (const bot of bots) {
    if (bot.hidden) continue;
    const key = bot.section?.trim() || "";
    sections.set(key, [...(sections.get(key) ?? []), bot]);
  }
  for (const name of names) {
    const key = name.trim();
    if (key && !sections.has(key)) sections.set(key, []);
  }
  return [...sections].map(([key, sectionBots]) => ({
    key,
    name: key || "General",
    chiefs: sectionBots.filter((bot) => bot.chiefOfStaff),
    members: sectionBots.filter((bot) => !bot.chiefOfStaff),
  }));
}

/** One visible edge per pair. A running handoff outranks a queued one,
 * which outranks the durable connection left by an earlier conversation. */
export function buildTeamMapEdges(bots: TeamMapBot[], snapshot: TeamMapSnapshot): TeamMapEdge[] {
  const visible = new Set(bots.filter((bot) => !bot.hidden).map((bot) => bot.id));
  const edges = new Map<string, TeamMapEdge>();
  const key = (sourceBotId: string, targetBotId: string) => [sourceBotId, targetBotId].sort().join(":");
  for (const collaboration of snapshot.collaborations) {
    const [sourceBotId, targetBotId] = collaboration.botIds;
    if (!visible.has(sourceBotId) || !visible.has(targetBotId)) continue;
    edges.set(key(sourceBotId, targetBotId), {
      sourceBotId,
      targetBotId,
      state: "connected",
      groupId: collaboration.groupId,
      lastAt: collaboration.lastAt,
    });
  }
  for (const delegation of snapshot.queued) {
    if (!visible.has(delegation.sourceBotId) || !visible.has(delegation.targetBotId)) continue;
    edges.set(key(delegation.sourceBotId, delegation.targetBotId), {
      sourceBotId: delegation.sourceBotId,
      targetBotId: delegation.targetBotId,
      state: "queued",
      reason: delegation.reason,
      groupId: delegation.groupId,
      threadId: delegation.threadId,
    });
  }
  for (const delegation of snapshot.running) {
    if (!visible.has(delegation.sourceBotId) || !visible.has(delegation.targetBotId)) continue;
    edges.set(key(delegation.sourceBotId, delegation.targetBotId), {
      sourceBotId: delegation.sourceBotId,
      targetBotId: delegation.targetBotId,
      state: "running",
      groupId: delegation.groupId,
      threadId: delegation.threadId,
    });
  }
  return [...edges.values()].sort((a, b) => {
    const priority = { running: 0, queued: 1, connected: 2 } as const;
    return priority[a.state] - priority[b.state] || (b.lastAt ?? 0) - (a.lastAt ?? 0);
  });
}

/** The header's bot count: "1 bot", else "{count} bots". */
export function teamMapBotCount(count: number): string {
  return count === 1 ? t("canvas.botCountOne") : t("canvas.botCount", { count });
}

/** The thread a team map card opens: the bot's live work. A thread waiting
 * on the person comes first, then the one whose turn started last. An idle
 * bot has none, and the card opens the bot itself (openBot). */
export function teamMapLiveThread(bot: {
  tasks?: Array<{ threadId: string; activity?: TeamMapBot["activity"]; busy?: boolean; turnStartedAt?: number }>;
}): string | undefined {
  const tasks = bot.tasks ?? [];
  const waiting = tasks.find((task) => task.activity === "waiting-on-you");
  if (waiting) return waiting.threadId;
  const working = tasks.filter((task) => task.busy || task.activity === "working")
    .sort((a, b) => (b.turnStartedAt ?? 0) - (a.turnStartedAt ?? 0));
  return working[0]?.threadId;
}

// ── Live cards (UI-33) ───────────────────────────────────────────────

/** A card's status word, from the same ring the sidebar row wears. */
export function teamMapStatusLabel(ring: PresenceRing | null): string {
  if (ring === "needs_you") return t("canvas.status.needsYou");
  if (ring === "working") return t("canvas.status.working");
  if (ring === "failed") return t("canvas.status.failed");
  return t("canvas.status.idle");
}

/** The title line's counts: "2 working, 3 need you, 0 idle", plus failed
 * when any bot's last turn failed. */
export function teamMapCounts(rings: ReadonlyArray<PresenceRing | null>): string {
  const working = rings.filter((ring) => ring === "working").length;
  const needsYou = rings.filter((ring) => ring === "needs_you").length;
  const failed = rings.filter((ring) => ring === "failed").length;
  const idle = rings.filter((ring) => ring === null).length;
  const parts = [t("canvas.count.working", { count: working }), t("canvas.count.needsYou", { count: needsYou })];
  if (failed) parts.push(t("canvas.count.failed", { count: failed }));
  parts.push(t("canvas.count.idle", { count: idle }));
  return parts.join(", ");
}

/** The model a card names. The one the engine says ran comes first (SV-03,
 * owner-only). Without it, a bot whose conversations are routed has no
 * model of its own, so the card says Auto and never the bot's old fixed
 * model; otherwise the bot's own model. `label` turns a model id into the
 * name the model picker shows, when the engine lists it. */
export function teamMapModel(input: {
  actual: string | null | undefined;
  routed: boolean;
  fixed: string;
  label: (model: string) => string;
}): { text: string; source: "actual" | "auto" | "fixed" } {
  if (input.actual) return { text: input.label(input.actual), source: "actual" };
  if (input.routed) return { text: t("canvas.model.auto"), source: "auto" };
  return { text: input.label(input.fixed), source: "fixed" };
}

/** Where the bot works now: the room, or its own thread, by name. */
export function teamMapWhere(
  where: Presence["where"] | undefined,
  bot: { tasks?: ReadonlyArray<{ threadId: string; title: string }> },
  rooms: ReadonlyArray<{ id: string; name: string }>,
): string | null {
  if (!where) return null;
  if (where.roomId) {
    const room = rooms.find((candidate) => candidate.id === where.roomId);
    return room ? t("canvas.where", { place: room.name }) : null;
  }
  const thread = bot.tasks?.find((task) => task.threadId === where.threadId);
  return thread?.title ? t("canvas.where", { place: thread.title }) : null;
}

const LAST_CHARS = 70;

/** "Last: Found the cart bug, 2 min ago". A teammate's stream carries no
 * words, so it says only how the last turn ended. `ago` words the time. */
export function teamMapLast(last: Presence["last"] | undefined, ago: (at: number) => string): string | null {
  if (!last) return null;
  const words = last.text?.trim().split("\n")[0]?.trim();
  const text = words
    ? words.length > LAST_CHARS ? `${words.slice(0, LAST_CHARS)}…` : words
    : last.ok ? t("canvas.last.ok") : t("canvas.last.failed");
  return t("canvas.last", { text, ago: ago(last.at) });
}

/** The card's one button, by its ring. */
export function teamMapAction(ring: PresenceRing | null, name: string): string {
  if (ring === "needs_you") return t("canvas.action.answer", { name });
  if (ring === "working") return t("canvas.action.watch", { name });
  if (ring === "failed") return t("canvas.action.review", { name });
  return t("canvas.action.open", { name });
}
