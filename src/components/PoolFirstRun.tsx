// The model pool's first-run step. With model routing on, every chat runs on
// a model the router picks from the pool, and only the owner admits models
// to it: a fresh install's pool holds nothing, so no chat can start until
// they do. This step offers each engine's offered models in one step, at the
// tiers their listed prices suggest (the pool's own suggestions, from
// catalog data, never a name). A model with no known price has no suggested
// tier, so the owner picks one right in the row. "Also admit new models"
// stores an admission rule only when the owner ticks it; nothing is admitted
// without their click. Shown in Settings, Model routing (its spot is where a
// turn the router could not route links) and on the onboarding providers
// screen; it gives way to the pool once anything is in it. Every name comes
// from the pool and engine APIs.
import { useState } from "react";
import { t } from "@/lib/i18n";
import type { PoolEntry, PoolPatch, PoolResponse } from "../../shared/routing";
import { settingsSpot } from "../../shared/app-paths";

/** Nothing in the pool can serve yet, and some engine offers models. */
export function poolNeedsFirstRun(pool: PoolResponse): boolean {
  return !pool.entries.some((entry) => entry.status === "in_pool") && pool.entries.some((entry) => entry.status === "offered");
}

/** Offered models, by engine instance, in the pool's order. */
function offeredByEngine(pool: PoolResponse): Array<{ instanceId: string; entries: PoolEntry[] }> {
  const groups = new Map<string, PoolEntry[]>();
  for (const entry of pool.entries) if (entry.status === "offered") groups.set(entry.instanceId, [...(groups.get(entry.instanceId) ?? []), entry]);
  return [...groups].map(([instanceId, entries]) => ({ instanceId, entries }));
}

type Admit = NonNullable<PoolPatch["admitAll"]>;

function EngineRow({ instanceId, entries, tiers, engineName, busy, onAdmit }: {
  instanceId: string;
  entries: PoolEntry[];
  tiers: string[];
  engineName: string;
  busy: boolean;
  onAdmit: (admit: Admit) => void;
}) {
  const [tier, setTier] = useState("");
  const [remember, setRemember] = useState(false);
  const unknown = entries.filter((entry) => entry.tier === null).length;
  const suggested = entries.length - unknown;
  // A tier is the owner's to give for a model with no known price, and for
  // a remembered rule, which admits new models at one tier.
  const needsTier = unknown > 0 || remember;
  const summary = unknown === 0
    ? t("settings.routing.pool.firstRun.allSuggested", { count: entries.length })
    : t("settings.routing.pool.firstRun.someUnknown", { suggested, unknown });
  return (
    <li data-pool-first-run-engine={instanceId} className="rounded-lg bg-card px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12.5px] font-medium text-ink">{engineName}</div>
          <div className="text-[11.5px] text-ink-secondary">{summary}</div>
        </div>
        {needsTier && (
          <select value={tier} disabled={busy} aria-label={t("settings.routing.pool.firstRun.tierLabel", { engine: engineName })}
            onChange={(event) => setTier(event.target.value)}
            className="cursor-pointer rounded-lg border border-hairline/40 bg-card px-2 py-1 text-[12px] text-ink disabled:opacity-50">
            <option value="">{t(unknown > 0 ? "settings.routing.pool.pickTierUnknown" : "settings.routing.pool.pickTier")}</option>
            {tiers.map((option) => <option key={option} value={option}>{option}</option>)}
          </select>
        )}
        <button type="button" disabled={busy || (needsTier && !tier)}
          onClick={() => onAdmit({ instanceId, ...(needsTier && tier ? { tier } : {}), ...(remember ? { remember: {} } : {}) })}
          className="ui-button ui-button-sm rounded-lg border-transparent bg-ink text-app hover:brightness-110">
          {t("settings.routing.pool.firstRun.admit")}
        </button>
      </div>
      <label className="mt-1.5 flex cursor-pointer items-center gap-1.5 text-[11.5px] text-ink-secondary">
        <input type="checkbox" checked={remember} disabled={busy} onChange={(event) => setRemember(event.target.checked)} />
        {t("settings.routing.pool.firstRun.remember")}
      </label>
    </li>
  );
}

/** The first-run step: one row per engine that offers models. Renders
 * nothing once the pool holds a model (or no engine offers any). */
export function PoolFirstRun({ pool, busy, engineName, onAdmit }: {
  pool: PoolResponse;
  busy: boolean;
  engineName: (instanceId: string) => string;
  onAdmit: (admit: Admit) => void;
}) {
  if (!poolNeedsFirstRun(pool)) return null;
  return (
    <section id={settingsSpot.poolSetup} data-pool-first-run aria-label={t("settings.routing.pool.firstRun.title")}
      className="rounded-lg bg-inset px-3 py-3 data-[settings-spot]:ring-2 data-[settings-spot]:ring-accent">
      <h4 className="text-[13px] font-medium text-ink">{t("settings.routing.pool.firstRun.title")}</h4>
      <p className="mt-1 text-[12px] text-ink-secondary">{t("settings.routing.pool.firstRun.body")}</p>
      <ul className="mt-2.5 space-y-2">
        {offeredByEngine(pool).map((group) => (
          <EngineRow key={group.instanceId} instanceId={group.instanceId} entries={group.entries} tiers={pool.tiers}
            engineName={engineName(group.instanceId)} busy={busy} onAdmit={onAdmit} />
        ))}
      </ul>
    </section>
  );
}
