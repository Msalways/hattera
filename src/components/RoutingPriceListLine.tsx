// Settings, Model routing: one line on the model price list (Hattera's copy
// of models.dev's catalog). Where it came from (the copy shipped with
// Hattera, OpenCode's catalog file, or Hattera's own fetch) and its date,
// how the last refresh went, and "Refresh now". A free price older than a
// day stops counting as free, so a list that has not been refreshed is worth
// seeing here. Where Hattera does not fetch it by itself the line says why.
import { useState } from "react";

import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { useRoutingPriceList } from "@/state/routing-reads";
import { routingRoutes } from "../../shared/api/routing";
import type { PriceListStatus } from "../../shared/routing";
import { errorText } from "./ModelPoolSettings";

const when = (at: number) => new Date(at).toLocaleString();

function lastRefresh(status: PriceListStatus): { text: string; failed: boolean } | null {
  if (status.refreshing) return { text: t("settings.routing.priceList.refreshing"), failed: false };
  const failure = status.lastFailure;
  if (failure && failure.at >= (status.lastSuccessAt ?? 0)) {
    return { text: t("settings.routing.priceList.failed", { time: when(failure.at), reason: failure.reason }), failed: true };
  }
  if (status.lastSuccessAt !== null) return { text: t("settings.routing.priceList.succeeded", { time: when(status.lastSuccessAt) }), failed: false };
  return null;
}

export function RoutingPriceListLine() {
  const read = useRoutingPriceList();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (read.status === "error") {
    return <p role="alert" className="text-[12px] text-danger">{t("settings.routing.loadError", { error: errorText(read.error) })}</p>;
  }
  const status = read.status === "ready" ? read.data : null;
  if (!status) return null;

  const refresh = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      read.set(await request(routingRoutes.refreshPriceList));
    } catch (cause) {
      setError(errorText(cause));
      await read.refetch();
    } finally {
      setBusy(false);
    }
  };

  const last = lastRefresh(status);
  return (
    <div data-price-list={status.source} className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-inset px-3 py-2 text-[12px]">
      <div className="min-w-0 flex-1 text-ink-secondary">
        <div className="text-ink">
          {status.updatedAt === null
            ? t("settings.routing.priceList.none")
            : t("settings.routing.priceList.line", { source: t(`settings.routing.priceList.source.${status.source}`), time: when(status.updatedAt) })}
        </div>
        {last && <div data-price-list-last={last.failed ? "failed" : "ok"} className={last.failed ? "text-warning" : undefined}>{last.text}</div>}
        {status.off !== null
          ? <div data-price-list-off={status.off}>{t(`settings.routing.priceList.off.${status.off}`)}</div>
          : status.nextAt !== null && !status.refreshing && <div>{t("settings.routing.priceList.next", { time: when(status.nextAt) })}</div>}
        {error && <div role="alert" className="text-danger">{error}</div>}
      </div>
      {status.off === null && (
        <button type="button" disabled={busy || status.refreshing} onClick={() => void refresh()} className="ui-button ui-button-sm rounded-lg">
          {t("settings.routing.priceList.refreshNow")}
        </button>
      )}
    </div>
  );
}
