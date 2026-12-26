// What a model's row keeps behind Details: which model the name stands for,
// who serves it, what its price became, and its sign-in check. Every name comes from the routing and engine APIs.
import { useId, useState } from "react";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { AuthCheckOutcome, ModelIdentity, PoolEntry, PoolPriceChange, UnknownModel } from "../../../shared/routing";

const FIELD = "rounded-lg border border-hairline/40 bg-card px-2 py-1 text-[12px] text-ink focus:border-accent";
const when = (at: number) => new Date(at).toLocaleString();

const UNKNOWN_MODEL_KEYS: Record<UnknownModel["why"], LocaleKey> = {
  "not-reported": "settings.routing.pool.identity.notReported",
  alias: "settings.routing.pool.identity.alias",
  "maker-unknown": "settings.routing.pool.identity.makerUnknown",
  "not-listed": "settings.routing.pool.identity.notListed",
  "not-recorded": "settings.routing.pool.identity.notRecorded",
};

/** Which model a name stands for, or why that is not known, in words. */
export const identityInWords = (identity: ModelIdentity): string =>
  (identity.known ? t("settings.routing.pool.identity.known", { model: identity.id, maker: identity.maker }) : t(UNKNOWN_MODEL_KEYS[identity.why]));

function IdentityLine({ entry }: { entry: PoolEntry }) {
  const { identity } = entry;
  if (!identity) return null;
  return (
    <p data-pool-identity={identity.known ? "known" : identity.why}>
      {identityInWords(identity)}
    </p>
  );
}

const LAST_CHECK_KEYS: Record<AuthCheckOutcome, LocaleKey> = {
  "signed-in": "settings.routing.pool.authCheck.signedIn",
  refused: "settings.routing.pool.authCheck.refused",
  error: "settings.routing.pool.authCheck.error",
};

/** A model that needs a key or sign-in: when it was refused, its last
 * sign-in check, and "Check sign-in" to ask again now (model facts, rule 3). */
function SignInCheck({ entry, automatic, checking, onCheck }: { entry: PoolEntry; automatic: boolean; checking: boolean; onCheck: () => void }) {
  const evidence = entry.authEvidence;
  const last = evidence?.lastCheck ?? null;
  return (
    <div data-pool-auth-check={`${entry.instanceId}/${entry.model}`}>
      <p>{t("settings.routing.pool.needsAuthHint")}</p>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
        {evidence?.refusedAt != null && <span>{t("settings.routing.pool.authCheck.refusedAt", { time: when(evidence.refusedAt) })}</span>}
        <span title={last?.detail}>
          {last
            ? t(LAST_CHECK_KEYS[last.outcome], { time: when(last.checkedAt) }) + (last.automatic ? ` ${t("settings.routing.pool.authCheck.automatic")}` : "")
            : t("settings.routing.pool.authCheck.never")}
        </span>
        {checking || evidence?.checking === true
          ? <span role="status">{t("settings.routing.pool.authCheck.checking")}</span>
          : <button type="button" onClick={onCheck} className="ui-button ui-button-sm">{t("settings.routing.pool.authCheck.action")}</button>}
      </div>
      {!automatic && <p data-pool-auth-auto-off className="mt-1">{t("settings.routing.pool.authCheck.autoOff")}</p>}
    </div>
  );
}

/** Who serves the model, who said so, and the owner's field to correct it. */
function VendorLine({ entry, vendors, busy, onSave }: { entry: PoolEntry; vendors: readonly string[]; busy: boolean; onSave: (vendor: string | null) => Promise<boolean> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const suggestions = useId();
  const save = async () => {
    const value = draft?.trim() ?? "";
    if (!value || value === entry.vendor || await onSave(value)) setDraft(null);
  };
  if (draft !== null) {
    return (
      <form className="flex flex-wrap items-center gap-1.5" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <datalist id={suggestions}>{vendors.map((vendor) => <option key={vendor} value={vendor} />)}</datalist>
        <input autoFocus value={draft} disabled={busy} list={suggestions} maxLength={60}
          aria-label={t("settings.routing.pool.vendorLabel", { model: entry.model })}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setDraft(null); } }}
          className={`${FIELD} w-40`} />
        <button type="submit" disabled={busy || !draft.trim()} className="ui-button ui-button-sm">{t("common.save")}</button>
        <button type="button" disabled={busy} onClick={() => setDraft(null)} className="ui-button ui-button-sm">{t("common.cancel")}</button>
      </form>
    );
  }
  return (
    <div data-pool-vendor={entry.vendor ?? ""} className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span>
        {entry.vendor === null
          ? t("settings.routing.pool.vendorUnknown")
          : t(entry.vendorSource === "owner" ? "settings.routing.pool.vendorByOwner" : "settings.routing.pool.vendorFromEngine", { vendor: entry.vendor })}
      </span>
      <button type="button" disabled={busy} onClick={() => setDraft(entry.vendor ?? "")} className="ui-button ui-button-sm">{t("settings.routing.pool.vendorEdit")}</button>
      {entry.vendorSource === "owner" && (
        <button type="button" disabled={busy} onClick={() => void onSave(null)} className="ui-button ui-button-sm">{t("settings.routing.pool.vendorReset")}</button>
      )}
    </div>
  );
}

const PRICE_CHANGE_KEYS: Record<PoolPriceChange["to"], LocaleKey> = {
  metered: "settings.routing.pool.priceChange.metered",
  subscription: "settings.routing.pool.priceChange.subscription",
  unknown: "settings.routing.pool.priceChange.unknown",
  gone: "settings.routing.pool.priceChange.gone",
};

export function ModelDetails({ entry, name, vendors, busy, automaticChecks, checking, onKeep, onCheck, onVendor }: {
  entry: PoolEntry;
  name: string;
  vendors: readonly string[];
  busy: boolean;
  automaticChecks: boolean;
  checking: boolean;
  onKeep: () => void;
  onCheck: () => void;
  onVendor: (vendor: string | null) => Promise<boolean>;
}) {
  return (
    <div data-model-details className="space-y-2 px-3 pt-1 pb-3 text-[12px] leading-relaxed text-ink-secondary sm:ps-[5.25rem]">
      {name !== entry.model && <p className="[overflow-wrap:anywhere]">{t("settings.routing.models.listedAs", { id: entry.model })}</p>}
      <IdentityLine entry={entry} />
      {entry.alsoAs.length > 0 && <p data-model-also-as>{t("settings.routing.models.alsoAs", { names: entry.alsoAs.join(", ") })}</p>}
      {entry.placedBy && <p data-model-placed-by={entry.placedBy}>{t(entry.placedBy === "owner" ? "settings.routing.models.placedByOwner" : "settings.routing.models.placedByHattera")}</p>}
      {entry.modelChange && <p>{t("settings.routing.pool.modelChangeHint")}</p>}
      {entry.priceChange && (
        <div data-pool-price-change={entry.priceChange.to} className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <p>{t(PRICE_CHANGE_KEYS[entry.priceChange.to])}. {t("settings.routing.pool.priceChangeHint")}</p>
          {!entry.modelChange && <button type="button" disabled={busy} onClick={onKeep} className="ui-button ui-button-sm">{t("settings.routing.pool.keepAfterPriceChange")}</button>}
        </div>
      )}
      {entry.auth?.value === "missing" && <SignInCheck entry={entry} automatic={automaticChecks} checking={checking} onCheck={onCheck} />}
      <VendorLine entry={entry} vendors={vendors} busy={busy} onSave={onVendor} />
    </div>
  );
}
