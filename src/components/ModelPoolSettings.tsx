// P1-20: the model pool, grouped by tier. Suggested tiers are marked and the
// ones to check come first in their tier (owner decisions A3/A4); the owner
// assigns tiers, removes entries and restores them, and sets or corrects an
// entry's vendor (A2). S1 admission: models an engine offers that are not
// free wait below the tiers, by engine, until the owner admits them, one at a
// time or every one of an engine at once (with a confirmation); one with no
// known price needs the owner's tier. Price never admits a model: "Admit
// all" can also remember the step as an admission rule for that engine's new
// models, and the rules are listed with Remove. An entry the owner admitted
// whose price left free is marked with what it became, with Keep and Remove;
// one a rule admitted goes back to the offered list on its own. While nothing
// is in the pool, its first-run step (PoolFirstRun) comes first: each engine's
// models in one step at their suggested tiers. Every name shown (engine, model, vendor) comes from the
// routing and engine APIs; vendor suggestions are the vendors already in the
// pool.
import { useState, type ReactNode } from "react";
import { request } from "@/lib/api";
import { routingRoutes } from "../../shared/api/routing";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { cn } from "@/lib/cn";
import type { AuthCheckOutcome, PoolAdmissionRule, PoolEntry, PoolEntryStatus, PoolPatch, PoolPriceChange, PoolResponse, PoolKey, PoolTierBasis, UnknownModel } from "../../shared/routing";
import { Card } from "./SettingsPrimitives";
import { ConfirmDialog } from "./ConfirmDialog";
import { useAppSelector, shallowEqual } from "@/state/app-store";
import { useSettingsSpot } from "@/lib/settings-spot";
import { settingsSpot } from "../../shared/app-paths";
import { PoolFirstRun } from "./PoolFirstRun";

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

/** What a remembered "Admit all" admits from now on: every new model of
 * the engine, only those its provider lists as free, or only those nobody
 * priced (an owner's own provider, say). */
type RememberScope = "all" | "free-listed" | "price-unknown";
const REMEMBER: Record<RememberScope, NonNullable<NonNullable<PoolPatch["admitAll"]>["remember"]>> = {
  all: {},
  "free-listed": { priceBasis: "free", priceSource: "provider-listed" },
  "price-unknown": { priceBasis: "unknown" },
};
const REMEMBER_KEYS: Record<RememberScope, LocaleKey> = {
  all: "settings.routing.pool.rememberAll",
  "free-listed": "settings.routing.pool.rememberFreeListed",
  "price-unknown": "settings.routing.pool.rememberPriceUnknown",
};
const REMEMBER_BODY_KEYS: Record<RememberScope, LocaleKey> = {
  all: "settings.routing.pool.admitAllBodyRuleAll",
  "free-listed": "settings.routing.pool.admitAllBodyRuleFreeListed",
  "price-unknown": "settings.routing.pool.admitAllBodyRulePriceUnknown",
};

const PRICE_CHANGE_KEYS: Record<PoolPriceChange["to"], LocaleKey> = {
  metered: "settings.routing.pool.priceChange.metered",
  subscription: "settings.routing.pool.priceChange.subscription",
  unknown: "settings.routing.pool.priceChange.unknown",
  gone: "settings.routing.pool.priceChange.gone",
};

const RULE_BASIS_KEYS: Record<NonNullable<PoolAdmissionRule["priceBasis"]>, LocaleKey> = {
  free: "settings.routing.pool.rules.basis.free",
  subscription: "settings.routing.pool.rules.basis.subscription",
  metered: "settings.routing.pool.rules.basis.metered",
  unknown: "settings.routing.pool.rules.basis.unknown",
};
const RULE_SOURCE_KEYS: Record<NonNullable<PoolAdmissionRule["priceSource"]>, LocaleKey> = {
  "provider-listed": "settings.routing.pool.rules.source.providerListed",
  observed: "settings.routing.pool.rules.source.observed",
  probed: "settings.routing.pool.rules.source.probed",
  owner: "settings.routing.pool.rules.source.owner",
};
const RULE_AUTH_KEYS: Record<NonNullable<PoolAdmissionRule["auth"]>, LocaleKey> = {
  none: "settings.routing.pool.rules.auth.none",
  present: "settings.routing.pool.rules.auth.present",
  missing: "settings.routing.pool.rules.auth.missing",
};

/** The facts a rule matches, in words; "every new model" when it names none. */
function ruleFacts(rule: PoolAdmissionRule): string {
  const facts = [
    rule.priceBasis === null ? null : t(RULE_BASIS_KEYS[rule.priceBasis]),
    rule.priceSource === null ? null : t(RULE_SOURCE_KEYS[rule.priceSource]),
    rule.auth === null ? null : t(RULE_AUTH_KEYS[rule.auth]),
  ].filter((fact): fact is string => fact !== null);
  return facts.length ? t("settings.routing.pool.rules.matching", { facts: facts.join(", ") }) : t("settings.routing.pool.rules.any");
}

const when = (at: number) => new Date(at).toLocaleString();

const LAST_CHECK_KEYS: Record<AuthCheckOutcome, LocaleKey> = {
  "signed-in": "settings.routing.pool.authCheck.signedIn",
  refused: "settings.routing.pool.authCheck.refused",
  error: "settings.routing.pool.authCheck.error",
};

/** A model that needs a key or sign-in: when it was refused, its last
 * sign-in check, and "Check sign-in" to ask again now (model facts, rule 3). */
function SignInCheck({ entry, checking, onCheck }: { entry: PoolEntry; checking: boolean; onCheck: () => void }) {
  const evidence = entry.authEvidence;
  const last = evidence?.lastCheck ?? null;
  const running = checking || evidence?.checking === true;
  return (
    <div data-pool-auth-check={`${entry.instanceId}/${entry.model}`} className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-ink-secondary">
      {evidence?.refusedAt != null && <span>{t("settings.routing.pool.authCheck.refusedAt", { time: when(evidence.refusedAt) })}</span>}
      <span title={last?.detail}>
        {last
          ? t(LAST_CHECK_KEYS[last.outcome], { time: when(last.checkedAt) }) + (last.automatic ? ` ${t("settings.routing.pool.authCheck.automatic")}` : "")
          : t("settings.routing.pool.authCheck.never")}
      </span>
      {running
        ? <span>{t("settings.routing.pool.authCheck.checking")}</span>
        : (
          <button type="button" onClick={onCheck} className="underline decoration-dotted underline-offset-2 hover:text-ink">
            {t("settings.routing.pool.authCheck.action")}
          </button>
        )}
    </div>
  );
}

const REMOVED = "removed";
const VENDOR_SUGGESTIONS = "pool-vendor-suggestions";

type Scope = "name" | "model";
type EntryChange = { tier: string } | { status: Exclude<PoolEntryStatus, "offered">; scope?: Scope } | { vendor: string | null } | { status: "in_pool"; tier: string; scope?: Scope };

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
  const tiers = [...pool.tiers, ...new Set(inPool.flatMap((entry) => (entry.tier !== null && !pool.tiers.includes(entry.tier) ? [entry.tier] : [])))];
  const groups = tiers.map((tier) => ({
    id: tier,
    label: tier,
    entries: inPool.filter((entry) => entry.tier === tier).sort((a, b) => Number(b.check) - Number(a.check)),
  }));
  const removed = pool.entries.filter((entry) => entry.status === "removed_by_owner");
  return removed.length ? [...groups, { id: REMOVED, label: t("settings.routing.pool.removed"), entries: removed }] : groups;
}

/** The spot a Needs you item about a model links to: the model's first entry
 * in the pool's tiers (its variants follow it), keyed by selectionKey. */
function modelSpots(groups: ReadonlyArray<{ id: string; entries: PoolEntry[] }>): Map<string, string> {
  const spots = new Map<string, string>();
  const taken = new Set<string>();
  for (const group of groups) {
    if (group.id === REMOVED) continue;
    for (const entry of group.entries) {
      const spot = settingsSpot.poolModel(entry.instanceId, entry.model);
      if (taken.has(spot)) continue;
      taken.add(spot);
      spots.set(selectionKey(entry), spot);
    }
  }
  return spots;
}

/** Offered models, by engine instance, in the pool's order. */
function offeredByEngine(pool: PoolResponse): Array<{ instanceId: string; entries: PoolEntry[] }> {
  const groups = new Map<string, PoolEntry[]>();
  for (const entry of pool.entries) if (entry.status === "offered") groups.set(entry.instanceId, [...(groups.get(entry.instanceId) ?? []), entry]);
  return [...groups].map(([instanceId, entries]) => ({ instanceId, entries }));
}

/** A tier to admit an entry at (its own, when it has one) and the button. */
function TierAdmit({ entry, tiers, busy, action, onAdmit, second }: { entry: PoolEntry; tiers: string[]; busy: boolean; action: string; onAdmit: (tier: string) => void;
  second?: { action: string; onAdmit: (tier: string) => void } }) {
  const [tier, setTier] = useState(entry.tier ?? "");
  return (
    <div className="flex shrink-0 items-center gap-2">
      <select value={tier} disabled={busy} aria-label={t("settings.routing.pool.tierLabel", { model: entry.model })} onChange={(event) => setTier(event.target.value)}
        className="cursor-pointer rounded-lg border border-hairline/40 bg-card px-2 py-1 text-[12px] text-ink disabled:opacity-50">
        {!tier && <option value="">{t("settings.routing.pool.pickTier")}</option>}
        {tiers.map((option) => <option key={option} value={option}>{option}</option>)}
      </select>
      <button type="button" disabled={busy || !tier} onClick={() => onAdmit(tier)} className="ui-button ui-button-sm rounded-lg">{action}</button>
      {second && <button type="button" disabled={busy || !tier} onClick={() => second.onAdmit(tier)} className="ui-button ui-button-sm rounded-lg">{second.action}</button>}
    </div>
  );
}

/** The entry's id now runs another model, in its engine's own words: a rule
 * that admitted it no longer does, and one the owner admitted stays but
 * says so, until the owner acts on it (migration 0041). */
function ModelChangeBadge({ entry }: { entry: PoolEntry }) {
  if (!entry.modelChange) return null;
  return (
    <span data-pool-model-change title={t("settings.routing.pool.modelChangeHint")} className="rounded bg-warning/15 px-1.5 text-warning">
      {t("settings.routing.pool.modelChange", { from: entry.modelChange.from, to: entry.modelChange.to })}
    </span>
  );
}

const UNKNOWN_MODEL_KEYS: Record<UnknownModel["why"], LocaleKey> = {
  "not-reported": "settings.routing.pool.identity.notReported",
  alias: "settings.routing.pool.identity.alias",
  "maker-unknown": "settings.routing.pool.identity.makerUnknown",
  "not-listed": "settings.routing.pool.identity.notListed",
  "not-recorded": "settings.routing.pool.identity.notRecorded",
};

/** Remove, which asks what is meant while the same model is in the pool under
 * another name or account: this name, or the model everywhere. */
function RemoveEntry({ entry, busy, label, onRemove }: { entry: PoolEntry; busy: boolean; label: (selection: PoolKey) => string; onRemove: (scope?: Scope) => void }) {
  const [asking, setAsking] = useState(false);
  const button = "ui-button ui-button-sm rounded-lg";
  if (!asking || !entry.sameInPool?.length) {
    return <button type="button" disabled={busy} onClick={() => (entry.sameInPool?.length ? setAsking(true) : onRemove())} className={button}>{t("settings.routing.pool.remove")}</button>;
  }
  return (
    <div data-pool-remove-asks="" className="flex max-w-md flex-wrap items-center gap-2 text-[11px] text-ink-secondary">
      <span>{t("settings.routing.pool.removeAsks", { entries: entry.sameInPool.map(label).join(", ") })}</span>
      <button type="button" disabled={busy} onClick={() => onRemove("name")} className={button}>{t("settings.routing.pool.removeName")}</button>
      <button type="button" disabled={busy} onClick={() => onRemove("model")} className={button}>{t("settings.routing.pool.removeModel")}</button>
      <button type="button" disabled={busy} onClick={() => setAsking(false)} className={button}>{t("settings.routing.pool.removeCancel")}</button>
    </div>
  );
}

/** Which model the name stands for, or why that is not known. On a removed
 * entry, what the removal covers. */
function IdentityLine({ entry, label }: { entry: PoolEntry; label: (selection: PoolKey) => string }) {
  const { identity } = entry;
  if (!identity) return null;
  return (
    <div data-pool-identity={identity.known ? "known" : identity.why} className="mt-0.5 text-[11px] text-ink-secondary">
      {identity.known ? t("settings.routing.pool.identity.known", { model: identity.id, maker: identity.maker }) : t(UNKNOWN_MODEL_KEYS[identity.why])}
      {entry.removedAs && <span data-pool-removed-as=""> {t("settings.routing.pool.identity.removedAs", { entry: label(entry.removedAs) })}</span>}
      {entry.removal && <span data-pool-removal={entry.removal}> {t(entry.removal === "model" ? "settings.routing.pool.removal.model" : "settings.routing.pool.removal.name")}</span>}
    </div>
  );
}

/** One offered model: its price as far as known, a tier and Admit. */
function OfferedEntry({ entry, tiers, busy, label, onAdmit, signIn }: {
  entry: PoolEntry; tiers: string[]; busy: boolean; label: string; onAdmit: (tier: string) => void; signIn: (entry: PoolEntry) => ReactNode;
}) {
  return (
    <li data-pool-offered={`${entry.instanceId}/${entry.model}`} className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-inset px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="truncate font-mono text-[12px] text-ink">{label}</div>
        <div className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-ink-secondary">
          <span>{entry.tier === null ? t("settings.routing.pool.priceUnknown") : t("settings.routing.pool.priceTier", { tier: entry.tier })}</span>
          {entry.auth?.value === "missing" && <span className="rounded bg-warning/15 px-1.5 text-warning">{t("settings.routing.pool.needsAuth")}</span>}
          <ModelChangeBadge entry={entry} />
        </div>
        <IdentityLine entry={entry} label={() => label} />
        {signIn(entry)}
      </div>
      <TierAdmit entry={entry} tiers={tiers} busy={busy} action={t("settings.routing.pool.admit")} onAdmit={onAdmit} />
    </li>
  );
}

/** The models an engine offers that are not in the pool yet. */
function OfferedSection({ pool, busy, label, engineName, onAdmit, onAdmitAll, signIn }: {
  pool: PoolResponse;
  busy: boolean;
  signIn: (entry: PoolEntry) => ReactNode;
  label: (entry: PoolEntry) => string;
  engineName: (instanceId: string) => string;
  onAdmit: (entry: PoolEntry, tier: string) => void;
  onAdmitAll: (instanceId: string, tier: string | undefined, remember: RememberScope | null) => Promise<boolean>;
}) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const [bulkTier, setBulkTier] = useState<Record<string, string>>({});
  const [remember, setRemember] = useState<Record<string, RememberScope | null>>({});
  const groups = offeredByEngine(pool);
  if (!groups.length) return null;
  const pending = groups.find((group) => group.instanceId === confirming);
  const unknownIn = (entries: PoolEntry[]) => entries.filter((entry) => entry.tier === null).length;
  return (
    <section data-pool-offered-section aria-label={t("settings.routing.pool.offeredTitle")}>
      <h4 className="text-[13px] font-medium text-ink">{t("settings.routing.pool.offeredTitle")}</h4>
      <p className="mt-1 text-[12px] text-ink-secondary">{t("settings.routing.pool.offeredHint")}</p>
      {groups.map((group) => {
        const unknown = unknownIn(group.entries);
        const tier = bulkTier[group.instanceId] ?? "";
        const scope = remember[group.instanceId] ?? null;
        // A remembered rule admits new models at a tier, so it needs one.
        const needsTier = unknown > 0 || scope !== null;
        return (
          <div key={group.instanceId} data-pool-offered-engine={group.instanceId} className="mt-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[12px] font-medium text-ink">{engineName(group.instanceId)} <span className="text-ink-secondary">({group.entries.length})</span></span>
              {needsTier && (
                <select value={tier} disabled={busy}
                  aria-label={t(scope === null ? "settings.routing.pool.bulkTierLabel" : "settings.routing.pool.ruleTierLabel", { engine: engineName(group.instanceId) })}
                  onChange={(event) => setBulkTier({ ...bulkTier, [group.instanceId]: event.target.value })}
                  className="cursor-pointer rounded-lg border border-hairline/40 bg-card px-2 py-1 text-[12px] text-ink disabled:opacity-50">
                  <option value="">{t(scope === null ? "settings.routing.pool.pickTierUnknown" : "settings.routing.pool.pickTier")}</option>
                  {pool.tiers.map((option) => <option key={option} value={option}>{option}</option>)}
                </select>
              )}
              <button type="button" disabled={busy || (needsTier && !tier)} onClick={() => setConfirming(group.instanceId)}
                className="ui-button ui-button-sm rounded-lg">{t("settings.routing.pool.admitAll", { engine: engineName(group.instanceId) })}</button>
            </div>
            <div data-pool-remember={group.instanceId} className="mt-2 flex flex-wrap items-center gap-2 text-[12px] text-ink-secondary">
              <label className="flex cursor-pointer items-center gap-1.5">
                <input type="checkbox" checked={scope !== null} disabled={busy}
                  onChange={(event) => setRemember({ ...remember, [group.instanceId]: event.target.checked ? "free-listed" : null })} />
                {t("settings.routing.pool.remember")}
              </label>
              {scope !== null && (
                <select value={scope} disabled={busy} aria-label={t("settings.routing.pool.rememberScopeLabel", { engine: engineName(group.instanceId) })}
                  onChange={(event) => setRemember({ ...remember, [group.instanceId]: event.target.value as RememberScope })}
                  className="cursor-pointer rounded-lg border border-hairline/40 bg-card px-2 py-1 text-[12px] text-ink disabled:opacity-50">
                  {(Object.keys(REMEMBER_KEYS) as RememberScope[]).map((option) => <option key={option} value={option}>{t(REMEMBER_KEYS[option])}</option>)}
                </select>
              )}
            </div>
            <ul className="mt-2 space-y-2">
              {group.entries.map((entry) => (
                <OfferedEntry key={selectionKey(entry)} entry={entry} tiers={pool.tiers} busy={busy} label={label(entry)} onAdmit={(chosen) => onAdmit(entry, chosen)} signIn={signIn} />
              ))}
            </ul>
          </div>
        );
      })}
      <ConfirmDialog
        open={pending !== undefined}
        title={t("settings.routing.pool.admitAllTitle", { count: pending?.entries.length ?? 0, engine: pending ? engineName(pending.instanceId) : "" })}
        body={[
          pending && unknownIn(pending.entries)
            ? t("settings.routing.pool.admitAllBodyUnknown", { count: unknownIn(pending.entries), tier: bulkTier[pending.instanceId] ?? "" })
            : t("settings.routing.pool.admitAllBody"),
          ...(pending && remember[pending.instanceId] ? [t(REMEMBER_BODY_KEYS[remember[pending.instanceId]!], {
            engine: engineName(pending.instanceId), tier: bulkTier[pending.instanceId] ?? "",
          })] : []),
        ].join(" ")}
        confirmLabel={t("settings.routing.pool.admit")}
        tone="neutral"
        pending={busy}
        onCancel={() => setConfirming(null)}
        onConfirm={() => {
          if (!pending) return;
          const scope = remember[pending.instanceId] ?? null;
          const tier = unknownIn(pending.entries) || scope !== null ? bulkTier[pending.instanceId] : undefined;
          void onAdmitAll(pending.instanceId, tier, scope).then((saved) => { if (saved) setConfirming(null); });
        }}
      />
    </section>
  );
}

/** The owner's admission rules, oldest first, each with Remove. Removing a
 * rule keeps the models it admitted. */
function AdmissionRules({ rules, busy, engineName, onRemove }: {
  rules: PoolAdmissionRule[];
  busy: boolean;
  engineName: (instanceId: string) => string;
  onRemove: (rule: PoolAdmissionRule) => void;
}) {
  return (
    <section data-pool-rules aria-label={t("settings.routing.pool.rules.title")}>
      <h4 className="text-[13px] font-medium text-ink">{t("settings.routing.pool.rules.title")}</h4>
      <p className="mt-1 text-[12px] text-ink-secondary">{t(rules.length ? "settings.routing.pool.rules.hint" : "settings.routing.pool.rules.empty")}</p>
      {rules.length > 0 && (
        <ul className="mt-2 space-y-2">
          {rules.map((rule) => (
            <li key={rule.id} data-pool-rule={rule.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-inset px-3 py-2">
              <span className="min-w-0 flex-1 text-[12px] text-ink">
                {t("settings.routing.pool.rules.rule", { engine: engineName(rule.instanceId), facts: ruleFacts(rule), tier: rule.tier })}
              </span>
              <button type="button" disabled={busy} onClick={() => onRemove(rule)} className="ui-button ui-button-sm shrink-0 rounded-lg">
                {t("settings.routing.pool.rules.remove")}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The owner's target share of premium runs, in percent; empty clears it. */
function PremiumTarget({ value, busy, onSave }: { value: number | null; busy: boolean; onSave: (share: number | null) => Promise<boolean> }) {
  const shown = value === null ? "" : String(Math.round(value * 1000) / 10);
  const [draft, setDraft] = useState(shown);
  const parsed = draft.trim() === "" ? null : Number(draft);
  const valid = parsed === null || (Number.isFinite(parsed) && parsed >= 0 && parsed <= 100);
  return (
    <form data-pool-premium-target className="mb-3 flex flex-wrap items-center gap-2 text-[12px]" title={t("settings.routing.pool.premiumTargetHint")}
      onSubmit={(event) => { event.preventDefault(); if (valid) void onSave(parsed === null ? null : parsed / 100); }}>
      <label className="flex items-center gap-2 text-ink-secondary">
        {t("settings.routing.pool.premiumTarget")}
        <input type="number" min={0} max={100} step={1} value={draft} disabled={busy} placeholder={t("settings.routing.pool.premiumTargetNone")}
          onChange={(event) => setDraft(event.target.value)} className="w-20 rounded-lg border border-hairline/40 bg-card px-2 py-1 text-ink" />
        %
      </label>
      <button type="submit" disabled={busy || !valid || draft === shown} className="ui-button ui-button-sm rounded-lg">{t("common.save")}</button>
    </form>
  );
}

/** How many candidates the lead reads in route_preview. */
function LeadListCap({ value, busy, onSave }: { value: number; busy: boolean; onSave: (cap: number) => Promise<boolean> }) {
  const [draft, setDraft] = useState(String(value));
  const parsed = Number(draft);
  const valid = Number.isInteger(parsed) && parsed >= 1 && parsed <= 50;
  return (
    <form data-pool-lead-list-cap className="mb-3 flex flex-wrap items-center gap-2 text-[12px]" title={t("settings.routing.pool.leadListCapHint")}
      onSubmit={(event) => { event.preventDefault(); if (valid) void onSave(parsed); }}>
      <label className="flex items-center gap-2 text-ink-secondary">
        {t("settings.routing.pool.leadListCap")}
        <input type="number" min={1} max={50} step={1} value={draft} disabled={busy} onChange={(event) => setDraft(event.target.value)}
          className="w-20 rounded-lg border border-hairline/40 bg-card px-2 py-1 text-ink" />
      </label>
      <button type="submit" disabled={busy || !valid || draft === String(value)} className="ui-button ui-button-sm rounded-lg">{t("common.save")}</button>
    </form>
  );
}

export function ModelPoolSettings({ pool, onChange }: { pool: PoolResponse; onChange: (next: PoolResponse) => void }) {
  const label = useSelectionLabel();
  const engines = useAppSelector((store) => ({ instances: store.instances }), shallowEqual);
  const engineName = (instanceId: string) => engines.instances.find((instance) => instance.instanceId === instanceId)?.displayName ?? instanceId;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  /** Whether the edit was saved. */
  const save = async (body: PoolPatch): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setError("");
    try {
      onChange(await request(routingRoutes.patchPool, { body }));
      return true;
    } catch (cause) {
      setError(errorText(cause));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const edit = (entry: PoolEntry, change: EntryChange) => save({ entries: [{ instanceId: entry.instanceId, model: entry.model, variant: entry.variant, ...change }] });
  // A sign-in check is one short model turn: it runs beside the pool's own
  // edits, and each model shows its own.
  const [checking, setChecking] = useState<ReadonlySet<string>>(new Set());
  const checkSignIn = async (entry: PoolEntry) => {
    const key = selectionKey(entry);
    if (checking.has(key)) return;
    setChecking((current) => new Set(current).add(key));
    setError("");
    try {
      onChange((await request(routingRoutes.checkPoolAuth, { body: { instanceId: entry.instanceId, model: entry.model, variant: entry.variant } })).pool);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setChecking((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };
  const signIn = (entry: PoolEntry) => entry.auth?.value === "missing"
    ? <SignInCheck entry={entry} checking={checking.has(selectionKey(entry))} onCheck={() => void checkSignIn(entry)} />
    : null;
  const anyMissing = pool.entries.some((entry) => entry.auth?.value === "missing");
  const groups = groupsOf(pool);
  const spots = modelSpots(groups);
  useSettingsSpot(true);
  const anyUnknown = pool.entries.some((entry) => entry.status === "in_pool" && entry.vendor === null);
  return (
    <Card title={t("settings.routing.pool.title")} subtitle={t("settings.routing.pool.subtitle")}>
      {error && <p role="alert" className="mb-3 text-[12px] text-danger">{error}</p>}
      <PremiumTarget value={pool.premiumTargetShare ?? null} busy={busy} onSave={(share) => save({ premiumTargetShare: share })} />
      {pool.leadListCap !== undefined && <LeadListCap value={pool.leadListCap} busy={busy} onSave={(cap) => save({ leadListCap: cap })} />}
      {anyMissing && pool.authAutoCheck === false && (
        <p data-pool-auth-auto-off className="mb-3 rounded-lg bg-inset px-3 py-2 text-[12px] text-ink-secondary">{t("settings.routing.pool.authCheck.autoOff")}</p>
      )}
      {anyUnknown && <p data-pool-unknown-note className="mb-3 rounded-lg bg-warning/10 px-3 py-2 text-[12px] text-ink-secondary">{t("settings.routing.pool.unknownNote")}</p>}
      <datalist id={VENDOR_SUGGESTIONS}>{vendorsOf(pool).map((vendor) => <option key={vendor} value={vendor} />)}</datalist>
      <div className="space-y-4">
        <PoolFirstRun pool={pool} busy={busy} engineName={engineName} onAdmit={(admitAll) => void save({ admitAll })} />
        {groups.map((group) => (
          <section key={group.id} data-pool-tier={group.id} aria-label={group.label}>
            <h4 className="text-[13px] font-medium text-ink">{group.label} <span className="text-ink-secondary">({group.entries.length})</span></h4>
            {group.entries.length === 0
              ? <p className="mt-1 text-[12px] text-ink-secondary">{t("settings.routing.pool.empty")}</p>
              : (
                <ul className="mt-2 space-y-2">
                  {group.entries.map((entry) => (
                    <li key={selectionKey(entry)} id={spots.get(selectionKey(entry))} data-pool-entry={`${entry.instanceId}/${entry.model}${entry.variant ? `/${entry.variant}` : ""}`}
                      className={cn("rounded-lg bg-inset px-3 py-2 data-[settings-spot]:ring-2 data-[settings-spot]:ring-accent", !entry.available && entry.status === "in_pool" && "opacity-80")}>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-mono text-[12px] text-ink">{label(entry)}</div>
                          <div className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-ink-secondary">
                            <VendorField entry={entry} busy={busy} onSave={(vendor) => edit(entry, { vendor })} />
                            <span>{t("settings.routing.pool.thisComputer")}</span>
                            {entry.auth?.value === "missing" && (
                              <span data-pool-needs-auth title={t("settings.routing.pool.needsAuthHint")} className="rounded bg-warning/15 px-1.5 text-warning">
                                {t("settings.routing.pool.needsAuth")}
                              </span>
                            )}
                            {entry.priceChange && entry.status === "in_pool" && (
                              <span data-pool-price-change={entry.priceChange.to} title={t("settings.routing.pool.priceChangeHint")} className="rounded bg-warning/15 px-1.5 text-warning">
                                {t(PRICE_CHANGE_KEYS[entry.priceChange.to])}
                              </span>
                            )}
                            {entry.status === "in_pool" && <ModelChangeBadge entry={entry} />}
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
                          <IdentityLine entry={entry} label={label} />
                          {signIn(entry)}
                        </div>
                        {entry.status === "in_pool" ? (
                          <div className="flex shrink-0 items-center gap-2">
                            <select value={entry.tier ?? ""} disabled={busy} aria-label={t("settings.routing.pool.tierLabel", { model: entry.model })}
                              onChange={(event) => void edit(entry, { tier: event.target.value })}
                              className="cursor-pointer rounded-lg border border-hairline/40 bg-card px-2 py-1 text-[12px] text-ink disabled:opacity-50">
                              {(entry.tier === null || pool.tiers.includes(entry.tier) ? pool.tiers : [...pool.tiers, entry.tier]).map((tier) => <option key={tier} value={tier}>{tier}</option>)}
                            </select>
                            {entry.check && entry.tier !== null && (
                              <button type="button" disabled={busy} onClick={() => void edit(entry, { tier: entry.tier! })}
                                className="ui-button ui-button-sm rounded-lg">{t("settings.routing.pool.keepTier")}</button>
                            )}
                            {(entry.priceChange || entry.modelChange) && (
                              <button type="button" disabled={busy} onClick={() => void edit(entry, { status: "in_pool" })}
                                className="ui-button ui-button-sm rounded-lg">{t("settings.routing.pool.keepAfterPriceChange")}</button>
                            )}
                            <RemoveEntry entry={entry} busy={busy} label={label} onRemove={(scope) => void edit(entry, { status: "removed_by_owner", ...(scope ? { scope } : {}) })} />
                          </div>
                        ) : entry.tier === null ? (
                          // Removed before it had a tier: restoring it needs one.
                          <TierAdmit entry={entry} tiers={pool.tiers} busy={busy} action={t(entry.removal === "model" ? "settings.routing.pool.restoreName" : "settings.routing.pool.restore")}
                            onAdmit={(tier) => void edit(entry, { status: "in_pool", tier, ...(entry.removal === "model" ? { scope: "name" as const } : {}) })}
                            {...(entry.removal === "model" ? { second: { action: t("settings.routing.pool.restoreModel"), onAdmit: (tier: string) => void edit(entry, { status: "in_pool", tier, scope: "model" }) } } : {})} />
                        ) : (
                          <div className="flex shrink-0 flex-wrap items-center gap-2">
                            <button type="button" disabled={busy} onClick={() => void edit(entry, { status: "in_pool", ...(entry.removal === "model" ? { scope: "name" as const } : {}) })}
                              className="ui-button ui-button-sm rounded-lg">{t(entry.removal === "model" ? "settings.routing.pool.restoreName" : "settings.routing.pool.restore")}</button>
                            {entry.removal === "model" && (
                              <button type="button" disabled={busy} onClick={() => void edit(entry, { status: "in_pool", scope: "model" })}
                                className="ui-button ui-button-sm rounded-lg">{t("settings.routing.pool.restoreModel")}</button>
                            )}
                            {entry.removal === "name" && entry.identity?.known && (
                              <button type="button" disabled={busy} onClick={() => void edit(entry, { status: "removed_by_owner", scope: "model" })}
                                className="ui-button ui-button-sm rounded-lg">{t("settings.routing.pool.removeModel")}</button>
                            )}
                          </div>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
          </section>
        ))}
        <OfferedSection pool={pool} busy={busy} label={label} engineName={engineName} signIn={signIn}
          onAdmit={(entry, tier) => void edit(entry, { status: "in_pool", tier })}
          onAdmitAll={(instanceId, tier, remember) => save({ admitAll: { instanceId, ...(tier ? { tier } : {}), ...(remember ? { remember: REMEMBER[remember] } : {}) } })} />
        {pool.rules !== undefined && (
          <AdmissionRules rules={pool.rules} busy={busy} engineName={engineName} onRemove={(rule) => void save({ rules: { remove: [rule.id] } })} />
        )}
      </div>
    </Card>
  );
}
