// What the owner does in Settings before their models take work, for
// fixtures: a yes to each account that needs one, and the levels saved.
import type { SelectableInstance } from "../default-model-selection.ts";
import type { PoolStore } from "../routing/pool.ts";
import { DEFAULT_LEVEL, perLevel, type Level, type PoolEntry, type PoolResponse } from "../../shared/routing.ts";

/** Puts every model that is not removed in a level through PATCH
 * /api/routing/pool, normal unless `level` says another, after a yes to each
 * account that needs one. Returns the pool as it stands after. */
export async function placeEveryModel(base: string, options: { level?: (entry: PoolEntry) => Level; headers?: Record<string, string> } = {}): Promise<PoolResponse> {
  const headers = { "content-type": "application/json", ...options.headers };
  const pool = await (async () => {
    const res = await fetch(`${base}/api/routing/pool`, { headers });
    if (!res.ok) throw new Error(`GET /api/routing/pool answered ${res.status}: ${await res.text()}`);
    return (await res.json()) as PoolResponse;
  })();
  const patch = async (what: string, body: unknown): Promise<PoolResponse> => {
    const res = await fetch(`${base}/api/routing/pool`, { method: "PATCH", headers, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`${what} answered ${res.status}: ${await res.text()}`);
    return (await res.json()) as PoolResponse;
  };
  // A fixture engine does not say how it is paid for, so the owner says yes.
  for (const { instanceId } of pool.accounts.filter((account) => account.needsYes)) await patch(`the yes for ${instanceId}`, { accountYes: { instanceId, yes: true } });
  const levelOf = options.level ?? (() => DEFAULT_LEVEL);
  const used = pool.entries.filter((entry) => entry.status !== "removed_by_owner");
  return patch("placing the models", { groups: perLevel((level) => used.filter((entry) => levelOf(entry) === level).map(({ instanceId, model, variant }) => ({ instanceId, model, variant }))) });
}

/** The owner's yes on a pool store, for tests without a server: to each
 * account that needs one. */
export function sayYesToAll(pool: Pick<PoolStore, "list" | "patch">, engines: readonly SelectableInstance[]): void {
  for (const { instanceId } of pool.list(engines).accounts.filter((account) => account.needsYes)) pool.patch({ accountYes: { instanceId, yes: true } }, engines);
}

/** The owner saves their levels in a store: the entries of each level named,
 * by account and model, every other one in none. */
export function saveLevels(pool: Pick<PoolStore, "patch">, engines: readonly SelectableInstance[], levels: Partial<Record<Level, readonly (readonly [instanceId: string, model: string])[]>>): void {
  pool.patch({ groups: perLevel((level) => (levels[level] ?? []).map(([instanceId, model]) => ({ instanceId, model, variant: "" }))) }, engines);
}
