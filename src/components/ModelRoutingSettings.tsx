// P1-20: Settings, Model routing. Offered only while the routing spine runs
// (features.routingSpine): the model pool by tier, the roles, the lead's
// selection and backups, and the runs.
import { useCallback, useEffect, useState } from "react";
import { api } from "@/state/store";
import { t } from "@/lib/i18n";
import type { PoolResponse, RolesResponse } from "../../shared/routing";
import { ModelPoolSettings, errorText } from "./ModelPoolSettings";
import { LeadSelectionSettings, RoutingRolesSettings } from "./RoutingRolesSettings";
import { RoutingRunsSettings } from "./RoutingRunsSettings";
import { Card } from "./SettingsPrimitives";

export function ModelRoutingSettings() {
  const [pool, setPool] = useState<PoolResponse | null>(null);
  const [roles, setRoles] = useState<RolesResponse | null>(null);
  const [error, setError] = useState("");
  const loadRoles = useCallback(async () => setRoles(await api<RolesResponse>("/api/routing/roles")), []);
  useEffect(() => {
    let live = true;
    Promise.all([api<PoolResponse>("/api/routing/pool"), api<RolesResponse>("/api/routing/roles")])
      .then(([nextPool, nextRoles]) => {
        if (!live) return;
        setPool(nextPool);
        setRoles(nextRoles);
      })
      .catch((cause: unknown) => live && setError(errorText(cause)));
    return () => {
      live = false;
    };
  }, []);
  // A pool edit can change where the lead's selection and backups stand.
  const poolChanged = (next: PoolResponse) => {
    setPool(next);
    loadRoles().catch((cause: unknown) => setError(errorText(cause)));
  };
  if (!pool || !roles) {
    return (
      <Card title={t("settings.routing.pool.title")}>
        {error
          ? <p role="alert" className="text-[12px] text-danger">{t("settings.routing.loadError", { error })}</p>
          : <p className="text-[12px] text-ink-secondary">{t("settings.routing.loading")}</p>}
      </Card>
    );
  }
  return (
    <div className="space-y-4">
      {error && <p role="alert" className="text-[12px] text-danger">{t("settings.routing.loadError", { error })}</p>}
      <ModelPoolSettings pool={pool} onChange={poolChanged} />
      <RoutingRolesSettings roles={roles} onChange={setRoles} />
      <LeadSelectionSettings roles={roles} pool={pool} onChange={setRoles} />
      <RoutingRunsSettings />
    </div>
  );
}
