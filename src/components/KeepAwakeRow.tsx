// P2-14 (Q4, phase-2 open point 6): the owner's "keep awake while runs are
// active" switch, under Advanced, Limits and upkeep. Off by default. When
// nothing here can hold the machine awake (no desktop app and no built-in
// helper on this platform) the row says it is not available here and offers
// no switch. The server holds or releases as soon as it is changed.
import { useState } from "react";
import { useStore } from "@/state/store";
import { request } from "@/lib/api";
import { configRoutes } from "../../shared/api/config";
import { keepAwakeAvailable, keepAwakeWhileRunningOn } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
import { SettingRow, Switch } from "./SettingsPrimitives";

export function KeepAwakeSwitch({ on, available, saving, error, onToggle }: {
  on: boolean;
  available: boolean;
  saving: boolean;
  error: string;
  onToggle: () => void;
}) {
  return (
    <SettingRow
      title={t("settings.keepAwake.title")}
      subtitle={t("settings.keepAwake.subtitle")}
      message={error ? <p role="alert" className="text-danger">{error}</p> : null}
    >
      {available
        ? (
          <Switch checked={on} aria-label={t("settings.keepAwake.aria")} disabled={saving} onClick={onToggle}
            className="disabled:cursor-wait disabled:opacity-50" />
        )
        : <span data-keep-awake-unavailable className="text-[12px] text-ink-secondary">{t("settings.keepAwake.unavailable")}</span>}
    </SettingRow>
  );
}

export function KeepAwakeRow() {
  const { state, dispatch } = useStore();
  const on = keepAwakeWhileRunningOn(state.config);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const toggle = async () => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const config = await request(configRoutes.patch, { body: { features: { keepAwakeWhileRunning: !on } } });
      dispatch({ type: "configStatus", config });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("settings.keepAwake.error"));
    } finally {
      setSaving(false);
    }
  };
  return <KeepAwakeSwitch on={on} available={keepAwakeAvailable(state.config)} saving={saving} error={error} onToggle={() => void toggle()} />;
}
