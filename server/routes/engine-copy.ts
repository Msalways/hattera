// Which copy of an engine's CLI runs: Hattera's own or the owner's
// (engine-copies.ts). POST /api/instances/:instanceId/engine-copy
// {copy: "app" | "own"}. The CLI is the instance's configured one, never
// from the request; running processes finish on the old binary and the next
// turn starts the chosen one.
import { PASS, type RouteHandler } from "./table.ts";

const ITEM = /^\/api\/instances\/([\w.-]+)\/engine-copy$/;

export interface EngineCopyDeps {
  /** False when the instance is unknown. */
  known(instanceId: string): boolean;
  /** False when there is no copy of Hattera's to choose, or the owner set the CLI. */
  choose(instanceId: string, copy: "app" | "own"): boolean;
  describe(): Promise<unknown[]>;
}

export function createEngineCopyRoutes(deps: EngineCopyDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const item = ITEM.exec(path);
    if (!item || method !== "POST") return PASS;
    if (!auth.scopes.includes("admin")) return json(res, 403, { error: "Only this installation's administrator can choose which copy of an engine runs." });
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return json(res, 415, { error: "content-type must be application/json" });
    const body = await readBody(req, 4096).catch(() => undefined) as { copy?: unknown } | undefined;
    const copy = body?.copy;
    if (copy !== "app" && copy !== "own") return json(res, 400, { error: "Send { copy: \"app\" | \"own\" }." });
    const instanceId = item[1]!;
    if (!deps.known(instanceId)) return json(res, 404, { error: "unknown instance" });
    if (!deps.choose(instanceId, copy)) return json(res, 409, { error: "Hattera has no copy of this engine to choose between, or you set its CLI yourself." });
    return json(res, 200, { instances: await deps.describe() });
  };
}
