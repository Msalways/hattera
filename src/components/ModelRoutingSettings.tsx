// P1-20: Settings, Model routing. The owner's switch, for everyone and per
// team (RoutingSwitchSettings.tsx), then, while the routing spine runs
// (features.routingSpine): the spine's health when hattera.db failed, the
// models by difficulty, the permission checks, the model price list's date and
// source, the roles, the lead's selection and backups, the runs, and the
// owner's projects (P2-17). When routing is on but the spine failed to start
// (A3, `startFailed`), the switch is followed by the notice saying why and
// the way out, and while it does not run (`running` false) by nothing, since
// the pool, roles and runs routes do not answer.
import { t } from "@/lib/i18n";
import type { PoolResponse } from "../../shared/routing";
import { useRoutingPool, useRoutingRoles } from "@/state/routing-reads";
import { ModelPoolSettings, errorText } from "./ModelPoolSettings";
import { ProjectsSettings } from "./ProjectsSettings";
import { WorkspaceCleanup } from "./WorkspaceCleanup";
import { LeadSelectionSettings, RoutingRolesSettings } from "./RoutingRolesSettings";
import { RoutingEnforcementSettings } from "./RoutingEnforcementSettings";
import { RoutingHealthNotice } from "./RoutingHealthNotice";
import { RoutingPriceListLine } from "./RoutingPriceListLine";
import { RoutingRunsSettings } from "./RoutingRunsSettings";
import { RoutingSwitchSettings } from "./RoutingSwitchSettings";
import { Card } from "./SettingsPrimitives";

export function ModelRoutingSettings({ startFailed = false, running = true }: { startFailed?: boolean; running?: boolean }) {
  return (
    <div className="space-y-4">
      <RoutingSwitchSettings />
      {startFailed ? <RoutingHealthNotice /> : running ? <RunningModelRoutingSettings /> : null}
    </div>
  );
}

function RunningModelRoutingSettings() {
  // Kept in the server cache: a room's model overrides read the same pool.
  const poolRead = useRoutingPool();
  const rolesRead = useRoutingRoles();
  const pool = poolRead.data ?? null;
  const roles = rolesRead.data ?? null;
  const failed = poolRead.status === "error" ? poolRead.error : rolesRead.status === "error" ? rolesRead.error : null;
  const error = failed ? errorText(failed) : "";
  // A pool edit can change where the lead's selection and backups stand.
  const poolChanged = (next: PoolResponse) => {
    poolRead.set(next);
    void rolesRead.refetch();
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
      <RoutingEnforcementSettings />
      <RoutingPriceListLine />
      <RoutingRolesSettings roles={roles} onChange={rolesRead.set} />
      <LeadSelectionSettings roles={roles} pool={pool} onChange={rolesRead.set} />
      <RoutingRunsSettings />
      <ProjectsSettings />
      <WorkspaceCleanup />
    </div>
  );
}
