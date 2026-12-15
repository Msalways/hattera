// The owner's own providers (Settings, Engines, Add provider): create, test,
// edit and remove. Each is its own instance; a create or an edit runs its
// permission check in the background, since its settings decide how it
// behaves. Only this installation's administrator may use these routes: a
// test starts the owner's own agent command or sends their key.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { customProviderInputSchema } from "../../shared/custom-provider.ts";
import type { InstanceConfigMap } from "../contracts.ts";
import { CustomProviderError, customProviderEntry, testCustomProvider } from "../custom-providers.ts";
import type { HostResolver } from "../provider-transport.ts";
import { PASS, type RouteHandler } from "./table.ts";

const testInput = z.object({ provider: customProviderInputSchema, instanceId: z.string().min(1).max(200).optional() }).strict();

export interface CustomProviderRouteDeps {
  dataDir: string;
  /** A hosted workspace's engines are managed elsewhere. */
  hosted: boolean;
  instances(): InstanceConfigMap;
  describe(): Promise<unknown[]>;
  persist(id: string, entries: InstanceConfigMap): Promise<void>;
  exclusive<T>(work: () => Promise<T>): Promise<T> | null;
  /** Why this instance cannot change now (a running turn, a bot or default
   * that uses it, for removal), or null. */
  blocked(instanceId: string, removing: boolean): Promise<string | null>;
  /** Saved: run the permission check for it in the background. */
  saved(instanceId: string): void;
  /** Where a test launch runs when the agent has no folder of its own. */
  testCwd(): string;
  /** Finds a plain-HTTP host's addresses (the system's DNS when absent). */
  resolve?: HostResolver;
}

/** The first validation message, said plainly. */
function invalid(error: z.ZodError): string {
  const issue = error.issues[0];
  return issue && issue.message && !/^Invalid|^Expected|^Too/.test(issue.message) ? issue.message : "Check the provider's settings: a field is missing or not valid.";
}

export function createCustomProviderRoutes(deps: CustomProviderRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== "/api/custom-providers" && !path.startsWith("/api/custom-providers/")) return PASS;
    if (!auth.scopes.includes("admin")) return json(res, 403, { error: "Only this installation's administrator can manage providers." });
    if (deps.hosted) return json(res, 403, { error: "This workspace's engines are managed by its host." });
    if (method !== "DELETE" && !String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return json(res, 415, { error: "content-type must be application/json" });
    res.setHeader("cache-control", "no-store");

    if (path === "/api/custom-providers/test" && method === "POST") {
      const parsed = testInput.safeParse(await readBody(req, 256 * 1024));
      if (!parsed.success) return json(res, 400, { error: invalid(parsed.error) });
      const previous = parsed.data.instanceId ? deps.instances()[parsed.data.instanceId] : undefined;
      if (parsed.data.instanceId && !previous?.customProvider) return json(res, 404, { error: "This provider is no longer available. Refresh and try again." });
      return json(res, 200, { result: await testCustomProvider(parsed.data.provider, previous, { cwd: deps.testCwd(), ...(deps.resolve ? { resolve: deps.resolve } : {}) }) });
    }

    const one = /^\/api\/custom-providers\/([\w.-]+)$/.exec(path);
    if (!(path === "/api/custom-providers" && method === "POST") && !(one && (method === "PATCH" || method === "DELETE"))) return PASS;
    const body = method === "DELETE" ? null : customProviderInputSchema.safeParse(await readBody(req, 256 * 1024));
    if (body && !body.success) return json(res, 400, { error: invalid(body.error) });

    const answer = deps.exclusive(async () => {
      const entries = deps.instances();
      if (!one) {
        const instanceId = `custom-${randomUUID()}`;
        try { entries[instanceId] = await customProviderEntry(body!.data!, undefined, deps.resolve); }
        catch (error) { if (error instanceof CustomProviderError) return json(res, error.status, { error: error.message }); throw error; }
        if (entries[instanceId].accountProfile === "isolated") mkdirSync(join(deps.dataDir, "providers", "accounts", instanceId, "home"), { recursive: true, mode: 0o700 });
        await deps.persist(instanceId, entries);
        deps.saved(instanceId);
        return json(res, 201, { instanceId, instances: await deps.describe() });
      }
      const instanceId = one[1]!;
      if (!Object.hasOwn(entries, instanceId) || !entries[instanceId]!.customProvider) return json(res, 404, { error: "This provider is no longer available. Refresh and try again." });
      const reason = await deps.blocked(instanceId, method === "DELETE");
      if (reason) return json(res, 409, { error: reason });
      if (method === "DELETE") {
        delete entries[instanceId];
        await deps.persist(instanceId, entries);
        return json(res, 200, { instances: await deps.describe() });
      }
      try { entries[instanceId] = await customProviderEntry(body!.data!, entries[instanceId], deps.resolve); }
      catch (error) { if (error instanceof CustomProviderError) return json(res, error.status, { error: error.message }); throw error; }
      await deps.persist(instanceId, entries);
      deps.saved(instanceId);
      return json(res, 200, { instanceId, instances: await deps.describe() });
    });
    if (!answer) return json(res, 409, { error: "Provider settings are already being updated. Try again shortly." });
    return answer;
  };
}
