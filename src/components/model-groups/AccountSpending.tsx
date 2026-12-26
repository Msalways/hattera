// The one question about money: whether Hattera may spend it on an account
// that charges per use, or that nobody can say the billing of. It is asked
// for the whole account, never per model, and the yes can be taken back.
// Shown on the Models screen and, on a first run, on the providers screen.
import { t } from "@/lib/i18n";
import type { PoolAccount, PoolResponse } from "../../../shared/routing";

/** The accounts that wait for the owner's answer. */
export const accountsToAsk = (pool: PoolResponse): PoolAccount[] => pool.accounts.filter((account) => account.needsYes);
/** The accounts the owner said yes to. */
export const accountsAllowed = (pool: PoolResponse): PoolAccount[] => pool.accounts.filter((account) => account.yesAt !== null);

interface AccountProps {
  pool: PoolResponse;
  busy: boolean;
  accountName: (instanceId: string) => string;
  onAnswer: (account: PoolAccount, yes: boolean) => void;
}

export function AccountQuestions({ pool, busy, accountName, onAnswer }: AccountProps) {
  const asked = accountsToAsk(pool);
  if (!asked.length) return null;
  return (
    <ul className="space-y-2">
      {asked.map((account) => {
        const name = accountName(account.instanceId);
        const own = pool.entries.filter((entry) => entry.instanceId === account.instanceId);
        const waiting = own.filter((entry) => entry.whyNot === "needs-yes").length;
        // Models the owner had allowed one by one before accounts had a yes.
        const before = own.filter((entry) => entry.usable).length;
        return (
          <li key={account.instanceId} data-account-question={account.instanceId} className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg bg-inset px-3 py-2.5">
            <div className="min-w-0 flex-1 basis-56">
              <p className="text-[13px] font-medium text-ink [overflow-wrap:anywhere]">{t("settings.routing.models.money.question", { account: name })}</p>
              <p className="mt-0.5 text-[12px] text-ink-secondary">
                {t(account.billing === "per-use" ? "settings.routing.models.money.perUse" : "settings.routing.models.money.unknown")}{" "}
                {t(waiting === 1 ? "settings.routing.models.money.waitingOne" : "settings.routing.models.money.waiting", { count: waiting })}
                {before > 0 && <>{" "}{t(before === 1 ? "settings.routing.models.money.beforeOne" : "settings.routing.models.money.before", { count: before })}</>}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {before > 0 && (
                <button type="button" disabled={busy} onClick={() => onAnswer(account, false)} className="ui-button ui-button-md"
                  aria-label={t("settings.routing.models.money.stopAria", { account: name })}>{t("settings.routing.models.money.stop")}</button>
              )}
              <button type="button" disabled={busy} onClick={() => onAnswer(account, true)} className="ui-button ui-button-md"
                aria-label={t("settings.routing.models.money.yesAria", { account: name })}>{t("settings.routing.models.money.yes")}</button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export function AccountsAllowed({ pool, busy, accountName, onAnswer }: AccountProps) {
  const allowed = accountsAllowed(pool);
  if (!allowed.length) return null;
  return (
    <ul className="space-y-1">
      {allowed.map((account) => {
        const name = accountName(account.instanceId);
        return (
          <li key={account.instanceId} data-account-allowed={account.instanceId} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-ink-secondary">
            <span className="min-w-0 flex-1 basis-56 [overflow-wrap:anywhere]">
              {t("settings.routing.models.money.allowed", { account: name, date: new Date(account.yesAt!).toLocaleDateString() })}
            </span>
            <button type="button" disabled={busy} onClick={() => onAnswer(account, false)} className="ui-button ui-button-sm"
              aria-label={t("settings.routing.models.money.takeBackAria", { account: name })}>{t("settings.routing.models.money.takeBack")}</button>
          </li>
        );
      })}
    </ul>
  );
}
