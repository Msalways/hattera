// The owner's model routing switch, at the top of Settings, Model routing:
// on or off for everyone, and per team a choice that holds whatever holds for
// everyone. The server reads the choices at each turn, so off holds at once;
// on needs a restart when nothing used routing at the last start, since the
// spine starts with the server.
import { useRef, useState } from "react";
import { useStoreDispatch } from "@/state/app-store";
import { useConfig, useSections } from "@/state/resources";
import { request } from "@/lib/api";
import { configRoutes, type ConfigPatchRequest } from "../../shared/api/config";
import { routingAwaitsRestart } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
import { Card, SettingRow, Switch } from "./SettingsPrimitives";

type TeamChoice = "on" | "off" | "follow";

function RestartNotice() {
  const [restarting, setRestarting] = useState(false);
  const [failed, setFailed] = useState(false);
  // Only the window of the app that runs this server can restart it.
  const relaunch = window.ogb?.remoteClient?.active ? undefined : window.ogb?.relaunch;
  const restart = async () => {
    if (!relaunch || restarting) return;
    setRestarting(true);
    setFailed(false);
    try {
      if (await relaunch()) return;
    } catch { /* said below */ }
    setRestarting(false);
    setFailed(true);
  };
  return (
    <div role="status" data-routing-restart className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-inset px-3 py-2 text-[13px] text-ink">
      <p className="min-w-0 flex-1">{t("settings.routing.switch.restart")}</p>
      {relaunch && (
        <button type="button" disabled={restarting} onClick={() => void restart()}
          className="shrink-0 cursor-pointer rounded-lg bg-accent px-3 py-1.5 text-[13px] font-medium text-accent-ink disabled:opacity-40">
          {restarting ? t("settings.updates.restartingShort") : t("settings.routing.switch.restartAction")}
        </button>
      )}
      {failed && <p role="alert" className="w-full text-[12px] text-danger">{t("settings.routing.switch.restartFailed")}</p>}
    </div>
  );
}

export function RoutingSwitchSettings() {
  const config = useConfig();
  const { sections } = useSections();
  const dispatch = useStoreDispatch();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const chosen = config?.routing;
  // A server from before this switch says nothing of it.
  if (!chosen) return null;
  const save = async (body: ConfigPatchRequest) => {
    if (lock.current) return;
    lock.current = true;
    setSaving(true);
    setError("");
    try {
      dispatch({ type: "configStatus", config: await request(configRoutes.patch, { body }) });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("settings.routing.switch.error"));
    } finally {
      lock.current = false;
      setSaving(false);
    }
  };
  const chooseTeam = (team: string, choice: TeamChoice) => {
    const { [team]: _before, ...others } = chosen.teams;
    void save({ routing: { teams: choice === "follow" ? others : { ...others, [team]: choice } } });
  };
  return (
    <Card title={t("settings.routing.switch.title")} subtitle={t("settings.routing.switch.subtitle")}>
      <div className="space-y-4">
        <SettingRow className="px-0" title={t("settings.routing.switch.everyone")} subtitle={t("settings.routing.switch.everyoneSubtitle")}>
          <Switch checked={chosen.everyone} aria-label={t("settings.routing.switch.aria")} disabled={saving}
            onClick={() => void save({ features: { routingSpine: !chosen.everyone } })} className="disabled:cursor-wait disabled:opacity-50" />
        </SettingRow>
        <div className="space-y-2 border-t border-hairline/30 pt-4">
          {["", ...(sections ?? [])].map((team) => {
            const name = team || t("teamLibrary.general");
            return (
              <SettingRow key={team} className="px-0" title={name}>
                <select data-routing-team={team} value={Object.hasOwn(chosen.teams, team) ? chosen.teams[team] : "follow"} disabled={saving}
                  aria-label={t("settings.routing.switch.teamAria", { team: name })}
                  onChange={(event) => chooseTeam(team, event.target.value as TeamChoice)}
                  className="cursor-pointer rounded-lg border border-hairline/40 bg-inset px-3 py-1.5 text-[13px] text-ink disabled:opacity-50">
                  <option value="follow">{t("settings.routing.switch.follow")}</option>
                  <option value="on">{t("settings.routing.switch.on")}</option>
                  <option value="off">{t("settings.routing.switch.off")}</option>
                </select>
              </SettingRow>
            );
          })}
        </div>
        {routingAwaitsRestart(config) && <RestartNotice />}
        {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
      </div>
    </Card>
  );
}
