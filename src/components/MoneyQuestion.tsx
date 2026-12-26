// The question about money, where a choice needs it: the model was refused
// only because its account has no yes to spend money yet. One yes for the
// whole account, and the choice is made again at once.
import { useContext, useState } from "react";
import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { errorText } from "@/lib/routing-errors";
import { ROUTING_POOL_KEY } from "@/state/routing-reads";
import { ServerCacheContext } from "@/state/server-cache";
import { routingRoutes } from "../../shared/api/routing";

export function MoneyQuestion({ instanceId, account, onYes, onNo }: {
  instanceId: string;
  /** The account by the name the person gave it. */
  account: string;
  /** The yes is saved: make the choice again. */
  onYes: () => void;
  onNo: () => void;
}) {
  const cache = useContext(ServerCacheContext);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const yes = async () => {
    setBusy(true);
    setError("");
    try {
      const pool = await request(routingRoutes.patchPool, { body: { accountYes: { instanceId, yes: true } } });
      cache?.set(ROUTING_POOL_KEY, pool);
      onYes();
    } catch (cause) {
      setError(errorText(cause));
      setBusy(false);
    }
  };
  return (
    <div data-money-question={instanceId} role="alertdialog" aria-label={t("settings.routing.models.money.question", { account })} className="text-[13px] text-ink">
      <p className="font-medium [overflow-wrap:anywhere]">{t("settings.routing.models.money.question", { account })}</p>
      <p className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">{t("settings.routing.models.money.toUse")}</p>
      {error && <p role="alert" className="mt-1 text-[12px] text-danger">{error}</p>}
      <div className="mt-2 flex flex-wrap gap-1.5">
        <button type="button" autoFocus disabled={busy} onClick={onNo} className="ui-button ui-button-sm">{t("settings.routing.models.money.no")}</button>
        <button type="button" disabled={busy} onClick={() => void yes()} aria-label={t("settings.routing.models.money.yesAria", { account })} className="ui-button ui-button-sm">{t("settings.routing.models.money.yes")}</button>
      </div>
    </div>
  );
}
