// P1-20: the model pool, grouped by tier. Suggested tiers are marked and the
// ones to check come first in their tier (owner decisions A3/A4); the owner
// assigns tiers, removes entries and restores them, and sets or corrects an
// entry's vendor (A2). Every name shown (engine, model, vendor) comes from the
// routing and engine APIs; vendor suggestions are the vendors already in the
// pool.
import { useState } from "react";
import { request } from "@/lib/api";
import { routingRoutes } from "../../shared/api/routing";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { cn } from "@/lib/cn";
import type { PoolEntry, PoolEntryStatus, PoolResponse, PoolTierBasis } from "../../shared/routing";
import { Card } from "./SettingsPrimitives";
import { useAppSelector, shallowEqual } from "@/state/app-store";

/** One selection as a stable string, for keys and select values. */
export function selectionKey(selection: { instanceId: string; model: string; variant?: string }): string {
  return `${selection.instanceId}/${selection.model}/${selection.variant ?? ""}`;
}

/** "Engine name · model (variant)", with the engine's own display name. */
export function useSelectionLabel(): (selection: { instanceId: string; model: string; variant?: string }) => string {
  const state = useAppSelector((store) => ({ instances: store.instances }), shallowEqual);
  return (selection) => {
    const engine = state.instances.find((instance) => instance.instanceId === selection.instanceId)?.displayName ?? selection.instanceId;
    return `${engine} · ${selection.model}${selection.variant ? ` (${selection.variant})` : ""}`;
  };
}

export function errorText(cause: unknown): string {
  return cause instanceof Error && cause.message ? cause.message : t("settings.routing.saveError");
}

const BASIS_KEYS: Record<Exclude<PoolTierBasis, "owner">, LocaleKey> = {
  free: "settings.routing.pool.basis.free",
  price: "settings.routing.pool.basis.price",
  no_price: "settings.routing.pool.basis.no_price",
};

const REMOVED = "removed";
const VENDOR_SUGGESTIONS = "pool-vendor-suggestions";

type EntryChange = { tier: string } | { status: PoolEntryStatus } | { vendor: string | null };

/** The vendors already in the pool, for the vendor field's suggestions. */
function vendorsOf(pool: PoolResponse): string[] {
  return [...new Set(pool.entries.flatMap((entry) => (entry.vendor ? [entry.vendor] : [])))].sort((a, b) => a.localeCompare(b));
}

/** An entry's vendor, who set it, and the owner's field to set or correct it. */
function VendorField({ entry, busy, onSave }: { entry: PoolEntry; busy: boolean; onSave: (vendor: string | null) => Promise<boolean> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const save = async () => {
    const value = draft?.trim() ?? "";
    if (!value || value === entry.vendor) return setDraft(null);
    if (await onSave(value)) setDraft(null);
  };
  if (draft !== null) {
    return (
      <form className="flex items-center gap-1.5" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <input autoFocus value={draft} disabled={busy} list={VENDOR_SUGGESTIONS} maxLength={60}
          aria-label={t("settings.routing.pool.vendorLabel", { model: entry.model })}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Escape") setDraft(null); }}
          className="w-36 rounded border border-hairline/40 bg-card px-1.5 py-0.5 text-[11px] text-ink" />
        <button type="submit" disabled={busy || !draft.trim()} className="ui-button ui-button-sm rounded-lg">{t("common.save")}</button>
        <button type="button" disabled={busy} onClick={() => setDraft(null)} className="ui-button ui-button-sm rounded-lg">{t("common.cancel")}</button>
      </form>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5" data-pool-vendor={entry.vendor ?? ""}>
      {entry.vendor
        ? <span title={entry.vendorSource === "engine" ? t("settings.routing.pool.vendorFromEngine") : undefined}>
          {entry.vendorSource === "owner" ? t("settings.routing.pool.vendorByOwner", { vendor: entry.vendor }) : entry.vendor}
        </span>
        : <span className="rounded bg-warning/15 px-1.5 text-warning">{t("settings.routing.pool.vendorUnknown")}</span>}
      <button type="button" disabled={busy} onClick={() => setDraft(entry.vendor ?? "")}
        aria-label={`${t("settings.routing.pool.vendorEdit")}: ${entry.model}`}
        className="underline decoration-dotted underline-offset-2 hover:text-ink disabled:opacity-50">{t("settings.routing.pool.vendorEdit")}</button>
      {entry.vendorSource === "owner" && (
        <button type="button" disabled={busy} onClick={() => void onSave(null)}
          className="underline decoration-dotted underline-offset-2 hover:text-ink disabled:opacity-50">{t("settings.routing.pool.vendorReset")}</button>
      )}
    </span>
  );
}

/** Tiers in the pool's order, then any tier an entry still names; inside a
 * tier, the suggestions to check first, otherwise as the pool lists them. */
function groupsOf(pool: PoolResponse): Array<{ id: string; label: string; entries: PoolEntry[] }> {
  const inPool = pool.entries.filter((entry) => entry.status === "in_pool");
  const tiers = [...pool.tiers, ...new Set(inPool.map((entry) => entry.tier).filter((tier) => !pool.tiers.includes(tier)))];
  const groups = tiers.map((tier) => ({
    id: tier,
    label: tier,
    entries: inPool.filter((entry) => entry.tier === tier).sort((a, b) => Number(b.check) - Number(a.check)),
  }));
  const removed = pool.entries.filter((entry) => entry.status === "removed_by_owner");
  return removed.length ? [...groups, { id: REMOVED, label: t("settings.routing.pool.removed"), entries: removed }] : groups;
}

export function ModelPoolSettings({ pool, onChange }: { pool: PoolResponse; onChange: (next: PoolResponse) => void }) {
  const label = useSelectionLabel();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  /** Whether the edit was saved. */
  const edit = async (entry: PoolEntry, change: EntryChange): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setError("");
    try {
      const body = { entries: [{ instanceId: entry.instanceId, model: entry.model, variant: entry.variant, ...change }] };
      onChange(await request(routingRoutes.patchPool, { body }));
      return true;
    } catch (cause) {
      setError(errorText(cause));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const anyUnknown = pool.entries.some((entry) => entry.status === "in_pool" && entry.vendor === null);
  return (
    <Card title={t("settings.routing.pool.title")} subtitle={t("settings.routing.pool.subtitle")}>
      {error && <p role="alert" className="mb-3 text-[12px] text-danger">{error}</p>}
      {anyUnknown && <p data-pool-unknown-note className="mb-3 rounded-lg bg-warning/10 px-3 py-2 text-[12px] text-ink-secondary">{t("settings.routing.pool.unknownNote")}</p>}
      <datalist id={VENDOR_SUGGESTIONS}>{vendorsOf(pool).map((vendor) => <option key={vendor} value={vendor} />)}</datalist>
      <div className="space-y-4">
        {groupsOf(pool).map((group) => (
          <section key={group.id} data-pool-tier={group.id} aria-label={group.label}>
            <h4 className="text-[13px] font-medium text-ink">{group.label} <span className="text-ink-secondary">({group.entries.length})</span></h4>
            {group.entries.length === 0
              ? <p className="mt-1 text-[12px] text-ink-secondary">{t("settings.routing.pool.empty")}</p>
              : (
                <ul className="mt-2 space-y-2">
                  {group.entries.map((entry) => (
                    <li key={selectionKey(entry)} data-pool-entry={`${entry.instanceId}/${entry.model}${entry.variant ? `/${entry.variant}` : ""}`}
                      className={cn("rounded-lg bg-inset px-3 py-2", !entry.available && entry.status === "in_pool" && "opacity-80")}>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-mono text-[12px] text-ink">{label(entry)}</div>
                          <div className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-ink-secondary">
                            <VendorField entry={entry} busy={busy} onSave={(vendor) => edit(entry, { vendor })} />
                            <span>{t("settings.routing.pool.thisComputer")}</span>
                            {entry.auth === "missing" && (
                              <span data-pool-needs-auth title={t("settings.routing.pool.needsAuthHint")} className="rounded bg-warning/15 px-1.5 text-warning">
                                {t("settings.routing.pool.needsAuth")}
                              </span>
                            )}
                            {entry.tierSource === "suggested" && entry.status === "in_pool" && (
                              <span title={entry.tierBasis === "owner" ? undefined : t(BASIS_KEYS[entry.tierBasis])}
                                className={cn("rounded px-1.5", entry.check ? "bg-warning/15 text-warning" : "bg-control text-ink-secondary")}>
                                {t(entry.check ? "settings.routing.pool.check" : "settings.routing.pool.suggested")}
                              </span>
                            )}
                            {!entry.available && (
                              <span className="text-danger">
                                {entry.unavailableReason ? t("settings.routing.pool.unavailable", { reason: entry.unavailableReason }) : t("settings.routing.pool.unavailableNoReason")}
                              </span>
                            )}
                          </div>
                        </div>
                        {entry.status === "in_pool" ? (
                          <div className="flex shrink-0 items-center gap-2">
                            <select value={entry.tier} disabled={busy} aria-label={t("settings.routing.pool.tierLabel", { model: entry.model })}
                              onChange={(event) => void edit(entry, { tier: event.target.value })}
                              className="cursor-pointer rounded-lg border border-hairline/40 bg-card px-2 py-1 text-[12px] text-ink disabled:opacity-50">
                              {(pool.tiers.includes(entry.tier) ? pool.tiers : [...pool.tiers, entry.tier]).map((tier) => <option key={tier} value={tier}>{tier}</option>)}
                            </select>
                            {entry.check && (
                              <button type="button" disabled={busy} onClick={() => void edit(entry, { tier: entry.tier })}
                                className="ui-button ui-button-sm rounded-lg">{t("settings.routing.pool.keepTier")}</button>
                            )}
                            <button type="button" disabled={busy} onClick={() => void edit(entry, { status: "removed_by_owner" })}
                              className="ui-button ui-button-sm rounded-lg">{t("settings.routing.pool.remove")}</button>
                          </div>
                        ) : (
                          <button type="button" disabled={busy} onClick={() => void edit(entry, { status: "in_pool" })}
                            className="ui-button ui-button-sm shrink-0 rounded-lg">{t("settings.routing.pool.restore")}</button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
          </section>
        ))}
      </div>
    </Card>
  );
}
