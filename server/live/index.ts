// The v2 live frames the server emits today (UI-06): structured tool events
// (SV-02). Built once by server/runtime.ts, which hands it every runtime
// event its fold accepts, after the `runtime` frame went out.
import type { ApprovalMode } from "../../shared/approval-mode.ts";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import type { V2Frame } from "../../shared/wire.ts";
import { createToolEvents } from "./tool-events.ts";

export interface LiveFrameDeps {
  broadcast(frame: V2Frame): void;
  /** The bot running turns in a thread: its owner, or a room's speaker. */
  botFor(threadId: string): string | undefined;
  modeFor(botId: string, threadId: string): ApprovalMode | undefined;
  now?: () => number;
}

export function createLiveFrames(deps: LiveFrameDeps) {
  const toolEvents = createToolEvents({
    emit: (botId, threadId, event) => deps.broadcast({ kind: "tool.event", botId, threadId, event }),
    botFor: deps.botFor,
    modeFor: (threadId) => {
      const botId = deps.botFor(threadId);
      return botId ? deps.modeFor(botId, threadId) : undefined;
    },
    ...(deps.now ? { now: deps.now } : {}),
  });
  return {
    runtimeEvent(event: RuntimeEvent): void {
      toolEvents.handle(event);
    },
  };
}
