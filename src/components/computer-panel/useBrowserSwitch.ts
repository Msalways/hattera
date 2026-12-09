import { useState } from "react";
import { browserEngineInstalled, browserStatus } from "@/lib/bot-capabilities";
import { api, type Bot, type ConfigStatus } from "@/state/store";
import { browserUnavailableReason, builtInBrowserEnabled } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { ComputerSelection } from "./useComputerSelection";
import type { ComputerPanelState } from "./useComputerPanelState";

export function useBrowserSwitch(panel: { profileBot: Bot } & ComputerSelection & ComputerPanelState) {
  const { profileBot, botCaps, browserInstallable, dispatch, setError, state } = panel;
  // Simple mode's Browser tab when the browser is off: the same installation
  // switch as Settings → Computers → Built-in browser, plus this bot's own
  // browser switch, turned on together.
  // The engine fact is the server's answer (null while it is being asked), not config.
  const browserChecking = botCaps === null;
  const browserCanTurnOn = browserEngineInstalled(botCaps) === true || browserInstallable;
  // Configured / available / needs you / unknown, each with its reason and next step.
  const browserSt = browserStatus(botCaps, browserInstallable);
  // An engine this server cannot install: its own reason (an unsupported platform, say) is the useful words.
  const browserStatusText = botCaps && !botCaps.browser.switches.engineInstalled && !browserCanTurnOn
    ? browserUnavailableReason(state.config)
    : `${t(browserSt.reasonKey as LocaleKey)}${browserSt.nextKey ? ` ${t(browserSt.nextKey as LocaleKey)}` : ""}`;
  const [browserTurningOn, setBrowserTurningOn] = useState(false);
  const turnOnBrowser = async () => {
    if (browserTurningOn) return;
    setBrowserTurningOn(true);
    setError(null);
    try {
      if (!builtInBrowserEnabled(state.config)) {
        const config: ConfigStatus = await api("/api/config", {
          method: "PATCH",
          body: JSON.stringify({ features: { browser: true } }),
        });
        dispatch({ type: "configStatus", config });
      }
      if (profileBot.browser === false) dispatch({ type: "updateBot", botId: profileBot.id, patch: { browser: true } });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("settings.experimental.error"));
    } finally {
      setBrowserTurningOn(false);
    }
  };

  // Turning it off is this bot's own switch; the app-wide one stays on for
  // every other bot. Turning on (above) flips both when needed.
  const turnOffBrowser = () => {
    setError(null);
    dispatch({ type: "updateBot", botId: profileBot.id, patch: { browser: false } });
  };
  return { browserChecking, browserCanTurnOn, browserSt, browserStatusText, browserTurningOn, turnOnBrowser, turnOffBrowser };
}

export type BrowserSwitch = ReturnType<typeof useBrowserSwitch>;
