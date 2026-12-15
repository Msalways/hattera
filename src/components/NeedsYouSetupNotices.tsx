// The owner's setup notices from Needs you (model facts): a hand-admitted
// model whose free price changed, an engine whose permission check did not
// pass, a model a sign-in refusal blocks. Shown near the top of the sidebar,
// the place the Needs you tray will take (UI-M2), so they are seen without
// opening Settings. Each opens its spot in Settings, Model routing; Dismiss
// marks it seen, which hides it here until its condition clears and comes
// back. Each also leaves on its own once its condition clears (the server's
// setup source reads it again).
//
// Only the owner's list carries setup items: a teammate sees nothing here.
import { useState } from "react";
import { TriangleAlert, X } from "lucide-react";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { navigate } from "@/lib/router/history";
import { parseRoute } from "@/lib/router/routes";
import { requestSettingsSpot, splitSpot } from "@/lib/settings-spot";
import { useNeedsYou, useSetNeedsYouRead } from "@/state/resources";
import { isNeedsYouSetupKind, type NeedsYouItem, type NeedsYouSetupItem } from "../../shared/api/needs-you";

const isSetup = (item: NeedsYouItem): item is NeedsYouSetupItem => isNeedsYouSetupKind(item.kind);

/** The setup items the owner has not dismissed, newest first. */
export function openSetupNotices(items: readonly NeedsYouItem[] | null): NeedsYouSetupItem[] {
  return (items ?? []).filter(isSetup).filter((item) => item.read !== "seen");
}

const PRICE: Record<NonNullable<NeedsYouSetupItem["subject"]["became"]>, LocaleKey> = {
  metered: "needsYou.setup.price.metered",
  subscription: "needsYou.setup.price.subscription",
  unknown: "needsYou.setup.price.unknown",
  gone: "needsYou.setup.price.gone",
};

/** The line the owner reads for one setup item. */
export function setupNoticeText(item: NeedsYouSetupItem): string {
  const { engine, model = "", became, check, recheck, ran = "", runs = "" } = item.subject;
  switch (item.kind) {
    case "price_change":
      return t(PRICE[became ?? "unknown"], { model, engine });
    case "permission_check":
      if (recheck !== undefined) return t("needsYou.setup.check.recheck", { engine, version: recheck });
      return t(check === "fail" ? "needsYou.setup.check.fail" : "needsYou.setup.check.error", { engine });
    case "sign_in_blocked":
      return t("needsYou.setup.signIn", { model, engine });
    case "model_change":
      return t("needsYou.setup.modelChange", { model, engine, ran, runs });
  }
}

/** Open Settings on the item's spot. */
function openSpot(link: string): void {
  const { path, spot } = splitSpot(link);
  const url = new URL(path, window.location.origin);
  const route = parseRoute(url.pathname, url.search);
  if (!route) return;
  if (spot) requestSettingsSpot(spot);
  navigate(route);
}

export function NeedsYouSetupNotices() {
  const notices = openSetupNotices(useNeedsYou());
  const setRead = useSetNeedsYouRead();
  const [error, setError] = useState("");
  if (!notices.length) return null;
  const dismiss = async (item: NeedsYouSetupItem) => {
    setError("");
    try {
      await setRead([item.id], "seen");
    } catch (cause) {
      setError(t("needsYou.setup.dismissFailed", { reason: cause instanceof Error ? cause.message : String(cause) }));
    }
  };
  return (
    <section data-needs-you-setup="" aria-label={t("needsYou.setup.title")}
      className="mx-2 mb-2 overflow-hidden rounded-lg border border-hairline/40 bg-inset/30">
      <div className="flex items-center gap-1.5 px-2.5 pb-1 pt-1.5 text-[11.5px] font-medium text-ink-secondary">
        <TriangleAlert size={12} aria-hidden="true" className="shrink-0 text-warning" />
        <span className="min-w-0 flex-1 truncate">{t("needsYou.setup.title")}</span>
        <span className="text-[10.5px] font-normal tabular-nums">{notices.length}</span>
      </div>
      {error && <p role="alert" className="px-2.5 pb-1 text-[11px] text-danger">{error}</p>}
      <ul className="max-h-56 overflow-y-auto pb-1">
        {notices.map((item) => (
          <li key={item.id} data-needs-you-item={item.kind} className="flex items-start gap-1 px-1.5">
            <button type="button" onClick={() => openSpot(item.link)} title={t("needsYou.setup.open")}
              className="min-w-0 flex-1 rounded-md px-1 py-1 text-left text-[11.5px] leading-snug text-ink hover:bg-raised">
              {setupNoticeText(item)}
            </button>
            <button type="button" onClick={() => void dismiss(item)} aria-label={t("needsYou.setup.dismiss")} title={t("needsYou.setup.dismiss")}
              className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded text-ink-secondary hover:bg-raised hover:text-ink">
              <X size={11} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
