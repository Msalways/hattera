// A Chief of Staff's control over the teammate work it started, called by its
// own turn through the agents proxy (internal capability, kind "agents"):
//
// POST /api/internal/stop-thread     stop_thread: stop a teammate's thread it opened
// POST /api/internal/cancel-request  cancel_request: withdraw a queued coordinate_bots request
import { canAccessTeam, peerAllowed, reachablePeers } from "../peer-roster.ts";
import type { RoomHandoffs } from "../room-handoffs.ts";
import type { BotRecord, Store } from "../store.ts";
import { PASS, type InternalRouteHandler } from "./table.ts";

export interface ChiefThreadControlDeps {
  store: Pick<Store, "bots" | "bot" | "taskByThread" | "appendMessage">;
  roomHandoffs: Pick<RoomHandoffs, "activeDirect" | "nodes" | "cancelTree" | "tick">;
  threadBusy(botId: string, threadId: string): boolean;
  /** The person's Stop on a direct thread, with the line it leaves. */
  interruptDirectThread(botId: string, threadId: string, options: { reason: string }): Promise<void>;
  /** Marks the thread's handoff as stopped by a person, so it settles as cancelled. */
  stoppedByPerson(threadId: string): void;
}

export function createChiefThreadControlRoutes(deps: ChiefThreadControlDeps): InternalRouteHandler {
  const { store, roomHandoffs } = deps;
  return async ({ path, method, res, json, sender: from, threadId: fromThreadId, readBody, requireActive }) => {
    if (method !== "POST") return PASS;
    // stop_thread: a Chief stops a teammate's thread it opened, the way the
    // person's Stop does (interruptDirectThread): the run ends, history and
    // files stay, and the thread says who stopped it and why. The handoff
    // node settles as cancelled with that same line, so the outcome reaches
    // the Chief's conversation through the ordinary result path and the
    // assignment stops being outstanding.
    if (path === "/api/internal/stop-thread") {
      const body = await readBody();
      if (!from.chiefOfStaff || from.hidden) return json(res, 403, { error: "only a Chief of Staff can stop a teammate's thread" });
      const threadId = typeof body.toThreadId === "string" ? body.toThreadId : "";
      const reason = typeof body.reason === "string" ? body.reason.replace(/\s+/g, " ").trim().slice(0, 300) : "";
      if (!threadId || !reason) return json(res, 400, { error: "thread_id and reason are required" });
      if (threadId === fromThreadId || store.taskByThread(from.id, threadId)) {
        return json(res, 400, { error: "that is one of your own threads — stop_thread only stops a teammate's thread you opened" });
      }
      const target: BotRecord | undefined = reachablePeers(store.bots, from).find((bot) => store.taskByThread(bot.id, threadId));
      const task = target ? store.taskByThread(target.id, threadId) : undefined;
      if (!target || !task) return json(res, 404, { error: "no such thread — call list_threads for the ones you can see" });
      if (target.hidden || !canAccessTeam(from, target.section) || !peerAllowed(from, target)) {
        return json(res, 403, { error: "that bot is not on this Chief's team — call list_bots for the ones you can reach" });
      }
      // A section is a hard boundary for this operation: two bots with no
      // section are not "the same team" (canAccessTeam treats blank as equal).
      if (!from.section?.trim() || !target.section?.trim()) {
        return json(res, 403, { error: "stop_thread needs the Chief and the target bot to be in a named section — a bot with no section is outside any team" });
      }
      if (task.openedBy?.botId !== from.id) {
        return json(res, 403, { error: "that thread is not yours to stop — only the Chief that opened it can" });
      }
      if (task.closedBy) return json(res, 409, { error: `#${task.title} is closed — there is nothing running to stop` });
      if (!deps.threadBusy(target.id, threadId) && !roomHandoffs.activeDirect(threadId)) {
        return json(res, 409, { error: `#${task.title} is idle — there is nothing running to stop` });
      }
      requireActive();
      const stopped = `Stopped by ${from.name} — ${reason}`;
      deps.stoppedByPerson(threadId);
      await deps.interruptDirectThread(target.id, threadId, { reason: stopped });
      store.appendMessage(threadId, {
        role: "bot",
        kind: "activity",
        from: { botId: from.id, name: from.name, color: from.color },
        tool: { name: stopped, ok: true },
      });
      store.appendMessage(fromThreadId, {
        role: "bot",
        kind: "activity",
        tool: { name: `Stopped ${target.name}'s thread #${task.title} — ${reason}`, ok: true },
        threadRef: { botId: target.id, threadId, title: task.title },
      });
      roomHandoffs.tick();
      return json(res, 200, { stopped: true, threadId, title: task.title, botName: target.name, message: `Stopped ${target.name}'s thread #${task.title}. Its history and files are kept. The outcome ("${stopped}") returns here as that assignment's result.` });
    }
    // cancel_request: withdraw a coordinate_bots request this Chief sent from
    // this conversation that has not started. Only a queued direct request
    // whose requester is this very conversation; running work is stop_thread.
    if (path === "/api/internal/cancel-request") {
      const body = await readBody();
      if (!from.chiefOfStaff || from.hidden) return json(res, 403, { error: "only a Chief of Staff can withdraw a request" });
      const requestId = typeof body.requestId === "string" ? body.requestId : "";
      if (!requestId) return json(res, 400, { error: "request_id is required" });
      const node = roomHandoffs.nodes.get(requestId);
      const parent = node?.parentId ? roomHandoffs.nodes.get(node.parentId) : undefined;
      if (!node || !parent || node.groupId || parent.groupId || parent.botId !== from.id || parent.threadId !== fromThreadId) {
        return json(res, 404, { error: "no such request from this conversation — use a requestId from your coordinate_bots receipt or outstanding assignments" });
      }
      if (["completed", "failed", "cancelled"].includes(node.status)) {
        return json(res, 409, { error: `that request already ${node.status} — nothing to withdraw` });
      }
      if (node.status !== "queued" || node.startedAt !== undefined) {
        return json(res, 409, { error: "that request has already started — use stop_thread on its thread to stop it" });
      }
      requireActive();
      const name = store.bot(node.botId)?.name ?? "the teammate";
      roomHandoffs.cancelTree(node, `Withdrawn by ${from.name} before it started`);
      roomHandoffs.tick();
      return json(res, 200, { cancelled: true, requestId, message: `Withdrew your queued request to ${name}; it had not started. It no longer counts as outstanding.` });
    }
    return PASS;
  };
}
