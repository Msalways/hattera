// The owner's admission step for fixtures (model facts): every model an
// engine offers, free or not, waits as `offered` until the owner admits it,
// so a fixture that routes to them first does what the owner does in
// Settings: "Admit all from <engine>", with `tier` for the models whose
// price is unknown, a yes to each account that needs one, and the levels
// saved: each model in the level its tier label stands for.
import type { SelectableInstance } from "../default-model-selection.ts";
import type { PoolStore } from "../routing/pool.ts";
import { levelFor } from "./pool-fixture.ts";
import { perLevel, type Level, type PoolResponse } from "../../shared/routing.ts";

/** Admits every offered model of every engine through PATCH
 * /api/routing/pool and places it in a level. Returns the pool as it stands
 * after. */
export async function admitOfferedModels(base: string, options: { tier?: string; headers?: Record<string, string> } = {}): Promise<PoolResponse> {
  const headers = { "content-type": "application/json", ...options.headers };
  const read = async () => {
    const res = await fetch(`${base}/api/routing/pool`, { headers });
    if (!res.ok) throw new Error(`GET /api/routing/pool answered ${res.status}: ${await res.text()}`);
    return (await res.json()) as PoolResponse;
  };
  const pool = await read();
  for (const instanceId of new Set(pool.entries.filter((entry) => entry.status === "offered").map((entry) => entry.instanceId))) {
    const res = await fetch(`${base}/api/routing/pool`, { method: "PATCH", headers, body: JSON.stringify({ admitAll: { instanceId, tier: options.tier ?? "standard" } }) });
    if (!res.ok) throw new Error(`admitting ${instanceId}'s models answered ${res.status}: ${await res.text()}`);
  }
  // A fixture engine does not say how it is paid for, so the owner says yes.
  for (const { instanceId } of pool.accounts.filter((account) => account.needsYes)) {
    const res = await fetch(`${base}/api/routing/pool`, { method: "PATCH", headers, body: JSON.stringify({ accountYes: { instanceId, yes: true } }) });
    if (!res.ok) throw new Error(`the yes for ${instanceId} answered ${res.status}: ${await res.text()}`);
  }
  const { entries } = await read();
  const groups = perLevel((level) => entries.filter((entry) => entry.status === "in_pool" && levelFor(entry.tier) === level).map(({ instanceId, model, variant }) => ({ instanceId, model, variant })));
  const placed = await fetch(`${base}/api/routing/pool`, { method: "PATCH", headers, body: JSON.stringify({ groups }) });
  if (!placed.ok) throw new Error(`placing the models answered ${placed.status}: ${await placed.text()}`);
  return read();
}

/** The same step on a pool store, for tests without a server: every
 * offered model of every engine is admitted, those with no known price at
 * `tier`, and the owner says yes to each account that needs it. */
export function admitOfferedInStore(pool: Pick<PoolStore, "list" | "patch">, engines: readonly SelectableInstance[], tier = "standard"): void {
  for (const { instanceId } of pool.list(engines).accounts.filter((account) => account.needsYes)) pool.patch({ accountYes: { instanceId, yes: true } }, engines);
  const offered = new Set(pool.list([]).entries.filter((entry) => entry.status === "offered").map((entry) => entry.instanceId));
  for (const instanceId of offered) pool.patch({ admitAll: { instanceId, tier } });
}

/** The owner saves their levels in a store: the entries of each level named,
 * by account and model, every other one in none. */
export function saveLevels(pool: Pick<PoolStore, "patch">, engines: readonly SelectableInstance[], levels: Partial<Record<Level, readonly (readonly [instanceId: string, model: string])[]>>): void {
  pool.patch({ groups: perLevel((level) => (levels[level] ?? []).map(([instanceId, model]) => ({ instanceId, model, variant: "" }))) }, engines);
}
