// A 1:1 chat's own worktree (ui-plan 8.2 Q2), contracts in
// shared/api/workspaces.ts chatWorktreeRoutes:
//   GET /api/threads/:t/worktree         the switch, and the worktree once made
//   PUT /api/threads/:t/worktree { on }  before the chat's first turn only
// Owner only (admin scope; a bot's capability is refused). The worktree
// itself is made at the chat's first turn (server/workspaces/chat-worktree.ts).
import type { IncomingMessage } from "node:http";
import { z } from "zod";

import type { ChatWorktreeWire } from "../../shared/api/workspaces.ts";
import { chatWorktreeState, type ChatWorktreeDeps, type ChatWorktreeTask } from "../workspaces/chat-worktree.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface ChatWorktreeRouteDeps {
  /** The 1:1 chat: its bot's folder and its task, with a setter; null for
   * no such chat (a room's thread is not one). */
  chat(threadId: string): { botFolder: string | null | undefined; task: ChatWorktreeTask; setOn(on: boolean): void } | null;
  /** The spine's project and workspace stores, or null while it is off. */
  spine(): Pick<ChatWorktreeDeps, "projects" | "workspaces"> | null;
  fromBot(req: IncomingMessage): boolean;
}

const ROUTE = /^\/api\/threads\/([\w-]+)\/worktree$/;
const body = z.strictObject({ on: z.boolean() });

export function createChatWorktreeRoutes(deps: ChatWorktreeRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const match = ROUTE.exec(path);
    if (!match || (method !== "GET" && method !== "PUT")) return PASS;
    res.setHeader("cache-control", "no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) return json(res, 403, { error: "Only the owner sets where a chat works." });
    const chat = deps.chat(match[1]!);
    if (!chat) return json(res, 404, { error: "no such chat" });
    const spine = deps.spine();
    const view = (): ChatWorktreeWire => spine
      ? chatWorktreeState(spine, chat.botFolder, chat.task)
      : { available: false, on: chat.task.ownWorktree !== false, started: chat.task.cwd !== undefined, workspace: null };
    if (method === "GET") return json(res, 200, view());
    const parsed = body.safeParse(await readBody(req, 1024).catch(() => undefined));
    if (!parsed.success) return json(res, 400, { error: "Send { on: true | false }" });
    if (chat.task.cwd !== undefined) return json(res, 409, { error: "This chat has already run in its folder; the switch applies to new chats." });
    chat.setOn(parsed.data.on);
    return json(res, 200, view());
  };
}
