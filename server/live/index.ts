// The v2 live frames the server emits today (UI-06): structured tool events
// (SV-02), presence (SV-03), turn changes (SV-04) and runs. Built once by server/runtime.ts, which hands
// it every runtime event its fold accepts, after the `runtime` frame went
// out; it follows the store's bot and room changes on its own.
import type { ApprovalMode } from "../../shared/approval-mode.ts";
import type { Presence } from "../../shared/api/presence.ts";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import type { ToolEvent } from "../../shared/tool-events.ts";
import type { V2Frame } from "../../shared/wire.ts";
import type { Run } from "../routing/runs.ts";
import type { StoreChange } from "../store.ts";
import { createPresence, type PresenceBot } from "./presence.ts";
import { runFrame } from "./runs.ts";
import { createToolEvents } from "./tool-events.ts";

// What server/runtime.ts uses from server/live, in one place.
export { clientPayload } from "./audience.ts";
export { publicRuntimeEvent } from "./tool-events.ts";
export { createPresenceRoutes } from "../routes/presence.ts";

export interface LiveFrameDeps {
  broadcast(frame: V2Frame): void;
  /** The bot running turns in a thread: its owner, or a room's speaker. */
  botFor(threadId: string): string | undefined;
  modeFor(botId: string, threadId: string): ApprovalMode | undefined;
  /** Every structured tool event, after its frame went out. */
  onToolEvent?(botId: string, threadId: string, event: ToolEvent): void;
  store: {
    readonly bots: readonly PresenceBot[];
    bot(botId: string): PresenceBot | null | undefined;
    groupByThread(threadId: string): { id: string } | undefined;
    group(groupId: string): { memberIds: readonly string[] } | undefined;
    onChange(listener: (change: StoreChange) => void): unknown;
  };
  now?: () => number;
}

export function createLiveFrames(deps: LiveFrameDeps) {
  const now = deps.now ? { now: deps.now } : {};
  const toolEvents = createToolEvents({
    emit: (botId, threadId, event) => {
      deps.broadcast({ kind: "tool.event", botId, threadId, event });
      deps.onToolEvent?.(botId, threadId, event);
    },
    botFor: deps.botFor,
    modeFor: (threadId) => {
      const botId = deps.botFor(threadId);
      return botId ? deps.modeFor(botId, threadId) : undefined;
    },
    ...now,
  });
  const presence = createPresence({
    bot: (botId) => deps.store.bot(botId) ?? undefined,
    roomOf: (threadId) => deps.store.groupByThread(threadId)?.id,
    emit: (record) => deps.broadcast({ kind: "presence.changed", presence: record }),
    ...now,
  });
  deps.store.onChange((change) => {
    if (change.type === "bot") presence.botChanged(change.botId);
    else if (change.type === "bot.deleted") presence.forget(change.botId);
    // a room's busy speaker moved: its members' "where" may have
    else if (change.type === "group") for (const botId of deps.store.group(change.groupId)?.memberIds ?? []) presence.botChanged(botId);
  });
  return {
    runtimeEvent(event: RuntimeEvent): void {
      toolEvents.handle(event);
      const botId = deps.botFor(event.threadId);
      if (botId) presence.runtimeEvent(botId, event);
    },
    /** A run write committed (routing/spine.ts onRunChanged). */
    runChanged(run: Run): void {
      deps.broadcast(runFrame(run));
    },
    /** A turn's file changes settled (SV-04). */
    turnChanges(frame: Extract<V2Frame, { kind: "turn.changes" }>): void {
      deps.broadcast(frame);
    },
    /** Every bot's presence now, whole: the route trims it per caller. */
    presence(): Presence[] {
      return deps.store.bots.flatMap((bot) => presence.get(bot.id) ?? []);
    },
  };
}
