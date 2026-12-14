// The owner's admission step for fixtures (S1 routing): an engine's models
// that are not free wait as `offered` until the owner admits them, so a
// fixture that routes to them first does what the owner does in Settings:
// "Admit all from <engine>", with `tier` for the models whose price is
// unknown. Free models are in the pool already.
import type { PoolResponse } from "../../shared/routing.ts";

/** Admits every offered model of every engine through PATCH
 * /api/routing/pool. Returns the pool as it stands after. */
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
  return read();
}

/** The same step on a pool store, for tests without a server: every
 * offered model of every engine is admitted, those with no known price at
 * `tier`. */
export function admitOfferedInStore(pool: { list(engines: readonly never[]): PoolResponse; patch(patch: { admitAll: { instanceId: string; tier: string } }): number }, tier = "standard"): void {
  const offered = new Set(pool.list([]).entries.filter((entry) => entry.status === "offered").map((entry) => entry.instanceId));
  for (const instanceId of offered) pool.patch({ admitAll: { instanceId, tier } });
}
