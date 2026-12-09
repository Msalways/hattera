// P1-20: Settings, Model routing. Offered while the routing spine runs
// (features.routingSpine): the spine's health when hattera.db failed, the
// model pool by tier, the roles, the lead's selection and backups, and the
// runs. Also offered when the flag is on but the spine failed to start
// (A3, `startFailed`): then the page is only the notice saying why and the
// way out, since the pool, roles and runs routes do not answer.
import { useCallback, useEffect, useState } from "react";
import { request } from "@/lib/api";
import { routingRoutes } from "../../shared/api/routing";
import { t } from "@/lib/i18n";
import type { PoolResponse, RolesResponse } from "../../shared/routing";
import { ModelPoolSettings, errorText } from "./ModelPoolSettings";
import { LeadSelectionSettings, RoutingRolesSettings } from "./RoutingRolesSettings";
import { RoutingHealthNotice } from "./RoutingHealthNotice";
import { RoutingRunsSettings } from "./RoutingRunsSettings";
import { Card } from "./SettingsPrimitives";

export function ModelRoutingSettings({ startFailed = false }: { startFailed?: boolean }) {
  return startFailed ? <RoutingHealthNotice /> : <RunningModelRoutingSettings />;
}

function RunningModelRoutingSettings() {
  const [pool, setPool] = useState<PoolResponse | null>(null);
  const [roles, setRoles] = useState<RolesResponse | null>(null);
  const [error, setError] = useState("");
  const loadRoles = useCallback(async () => setRoles(await request(routingRoutes.roles)), []);
  useEffect(() => {
    let live = true;
    Promise.all([request(routingRoutes.pool), request(routingRoutes.roles)])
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
  // The spine's health leads the page whether or not the rest loaded: a
  // hattera.db that cannot be read is the likely reason it did not.
  if (!pool || !roles) {
    return (
      <div className="space-y-4">
        <RoutingHealthNotice />
        <Card title={t("settings.routing.pool.title")}>
          {error
            ? <p role="alert" className="text-[12px] text-danger">{t("settings.routing.loadError", { error })}</p>
            : <p className="text-[12px] text-ink-secondary">{t("settings.routing.loading")}</p>}
        </Card>
      </div>
    );
  }
  return (
    <div className="space-y-4">
      <RoutingHealthNotice />
      {error && <p role="alert" className="text-[12px] text-danger">{t("settings.routing.loadError", { error })}</p>}
      <ModelPoolSettings pool={pool} onChange={poolChanged} />
      <RoutingRolesSettings roles={roles} onChange={setRoles} />
      <LeadSelectionSettings roles={roles} pool={pool} onChange={setRoles} />
      <RoutingRunsSettings />
    </div>
  );
}
