import { Switch } from "../SettingsPrimitives";
import { Globe } from "lucide-react";
import { BrowserPanel } from "../BrowserPanel";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { ComputerPanelModel } from "./model";

export function renderBrowserTab(panel: ComputerPanelModel) {
  const { bot, browserCanTurnOn, browserChecking, browserEnabled, browserSt, browserStatusText, browserSwitchedOn, browserTurningOn, errorText, turnOffBrowser, turnOnBrowser } = panel;
  const browserSwitchRow = (
    <div data-testid="browser-switch-row" className="mb-3 flex items-center gap-3 rounded-xl bg-card px-3 py-2.5">
      <Globe size={15} className="shrink-0 text-ink-secondary" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-ink">{t("computer.browserSwitch.title", { name: bot.name })}</div>
        {!browserSwitchedOn && <div data-testid="browser-switch-reason" className="text-[11.5px] text-ink-secondary">{browserChecking ? t(browserSt.titleKey as LocaleKey) : browserStatusText}</div>}
      </div>
      <Switch
        checked={browserSwitchedOn}
        disabled={browserTurningOn || browserChecking || (!browserSwitchedOn && !browserCanTurnOn)}
        aria-label={t("computer.browserSwitch.title", { name: bot.name })}
        onClick={() => (browserSwitchedOn ? turnOffBrowser() : void turnOnBrowser())}
      />
    </div>
  );
  return (
    browserEnabled ? (
      <div className="flex min-h-0 flex-1 flex-col px-4 pb-4">
        {browserSwitchRow}
        <BrowserPanel bot={bot} />
        {errorText && (
          <div role="alert" className="mt-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] text-danger">
            {errorText}
          </div>
        )}
      </div>
    ) : (
      <div className="flex-1 overflow-y-auto px-5 pb-5" data-testid="browser-off">
        {browserSwitchRow}
        <div className="mt-2 flex flex-col items-center gap-3 rounded-xl bg-card px-6 py-8 text-center">
          <Globe size={22} className="text-ink-secondary" aria-hidden="true" />
          <div className="text-[14px] font-medium text-ink" data-testid="browser-state-title">{t(browserSt.titleKey as LocaleKey)}</div>
          <p className="text-[12px] leading-5 text-ink-secondary" data-testid="browser-state-body">
            {browserSt.reason === "bot-off" || browserSt.reason === "workspace-off"
              ? (browserCanTurnOn ? t("computer.browserOff.body", { name: bot.name }) : browserStatusText)
              : browserStatusText}
          </p>
          {errorText && (
            <div role="alert" className="w-full rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] text-danger">
              {errorText}
            </div>
          )}
        </div>
      </div>
    )
  );
}
