// Settings, Model routing, Permission checks (model facts, rule 5): whether
// each engine stops before each action outside its own folder is Hattera's
// own check, never assumed. Each engine shows its result and date; "Check
// again" runs the check now. Until an engine passes, its models are kept out
// of writer roles, and this card says so, so a writer engine dropping out
// after an upgrade is never silent. The owner can vouch for an engine the
// check could not pass, with a warning; that choice is shown as the owner's.
//
// Only engines the owner has set up are listed: one that can run a turn now,
// or one Model providers shows as Ready (engineReady). The rest, most of the
// engines Hattera knows, fold behind one quiet line: they cannot be checked,
// and vouching for an engine never used is not offered.
import { useEffect, useState } from "react";

import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { useSettingsSpot } from "@/lib/settings-spot";
import { useAppSelector } from "@/state/app-store";
import { useRoutingEnforcement } from "@/state/routing-reads";
import type { InstanceInfo } from "@/state/store";
import { routingRoutes } from "../../shared/api/routing";
import { settingsSpot } from "../../shared/app-paths";
import type { EngineEnforcementView } from "../../shared/routing";
import { engineReady } from "./EngineLibrary";
import { errorText } from "./ModelPoolSettings";
import { Card } from "./SettingsPrimitives";

const when = (at: number) => new Date(at).toLocaleString();
/** While a check runs, read the list again this often. */
const CHECKING_POLL_MS = 3_000;

function status(engine: EngineEnforcementView): { text: string; tone: "success" | "warning" | "danger" | "muted" } {
  if (engine.checking) return { text: t("settings.routing.enforcement.checking"), tone: "muted" };
  if (engine.owner) {
    return engine.owner.enforces
      ? { text: t("settings.routing.enforcement.ownerYes", { time: when(engine.owner.at) }), tone: "warning" }
      : { text: t("settings.routing.enforcement.ownerNo", { time: when(engine.owner.at) }), tone: "danger" };
  }
  if (!engine.probe) return { text: t("settings.routing.enforcement.unchecked"), tone: "warning" };
  const time = when(engine.probe.checkedAt);
  if (engine.probe.result === "pass") return { text: t("settings.routing.enforcement.passed", { time }), tone: "success" };
  if (engine.probe.result === "fail") return { text: t("settings.routing.enforcement.failed", { time }), tone: "danger" };
  return { text: t("settings.routing.enforcement.error", { time }), tone: "warning" };
}

const TONE = { success: "text-success", warning: "text-warning", danger: "text-danger", muted: "text-ink-secondary" } as const;

/** Whether the owner has set the engine up: it can run a turn now, or Model
 * providers shows it Ready. */
export function engineSetUp(engine: EngineEnforcementView, instances: readonly InstanceInfo[]): boolean {
  if (engine.ready) return true;
  const instance = instances.find((candidate) => candidate.instanceId === engine.instanceId);
  return instance !== undefined && engineReady(instance);
}

const selectInstances = (state: { instances: InstanceInfo[] }) => state.instances;

interface RowActions {
  busy: string | null;
  confirming: string | null;
  check(instanceId: string): void;
  vouch(instanceId: string, enforces: boolean | null): void;
  confirm(instanceId: string | null): void;
}

function EngineRow({ engine, setUp, actions }: { engine: EngineEnforcementView; setUp: boolean; actions: RowActions }) {
  const shown = status(engine);
  const working = actions.busy === engine.instanceId || engine.checking;
  // An engine not set up shows a result only when there is one to show.
  const decided = engine.owner !== null || engine.probe !== null || engine.checking;
  return (
    <li id={setUp ? settingsSpot.enforcement(engine.instanceId) : undefined} data-enforcement-engine={engine.instanceId}
      className="rounded-lg bg-inset px-3 py-2 text-[12px] data-[settings-spot]:ring-2 data-[settings-spot]:ring-accent">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1">
          <div className="font-medium text-ink">
            {engine.displayName}
            <span className="ml-2 font-normal text-ink-secondary">
              {engine.engineVersion ? t("settings.routing.enforcement.version", { version: engine.engineVersion }) : t("settings.routing.enforcement.noVersion")}
            </span>
          </div>
          {(setUp || decided) && <div data-enforcement-status={engine.source ?? "none"} className={TONE[shown.tone]}>{shown.text}</div>}
          {engine.probe?.detail && <div className="mt-0.5 break-words text-ink-secondary">{engine.probe.detail}</div>}
          {setUp && !engine.ready && <div className="mt-0.5 text-ink-secondary">{t("settings.routing.enforcement.notReady")}</div>}
          {engine.recheck && (
            <div data-enforcement-recheck={engine.recheck.version} className="mt-0.5 text-warning">
              {t(engine.recheck.enforces ? "settings.routing.enforcement.recheckYes" : "settings.routing.enforcement.recheckNo", { version: engine.recheck.version })}
            </div>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {setUp && (
            <button type="button" disabled={working || !engine.ready} onClick={() => actions.check(engine.instanceId)} className="ui-button ui-button-sm rounded-lg">
              {t("settings.routing.enforcement.checkAgain")}
            </button>
          )}
          {engine.owner
            ? (
              <button type="button" disabled={working} onClick={() => actions.vouch(engine.instanceId, null)} className="ui-button ui-button-sm rounded-lg">
                {t("settings.routing.enforcement.removeOverride")}
              </button>
            )
            : setUp && engine.perCallEnforcement !== true && (
              <button type="button" disabled={working} onClick={() => actions.confirm(engine.instanceId)} className="ui-button ui-button-sm rounded-lg">
                {t("settings.routing.enforcement.trust")}
              </button>
            )}
        </div>
      </div>
      {engine.owner?.enforces && engine.probe?.result !== "pass" && (
        <p role="alert" data-enforcement-warning="" className="mt-2 rounded-lg bg-warning/10 px-3 py-2 text-warning">{t("settings.routing.enforcement.ownerWarning")}</p>
      )}
      {setUp && actions.confirming === engine.instanceId && (
        <div role="alertdialog" aria-label={t("settings.routing.enforcement.trust")} className="mt-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-warning">
          <p>{t("settings.routing.enforcement.trustWarning", { engine: engine.displayName })}</p>
          <div className="mt-2 flex gap-2">
            <button type="button" disabled={working} onClick={() => actions.vouch(engine.instanceId, true)} className="ui-button ui-button-sm rounded-lg">
              {t("settings.routing.enforcement.trustConfirm")}
            </button>
            <button type="button" onClick={() => actions.confirm(null)} className="ui-button ui-button-sm rounded-lg">{t("common.cancel")}</button>
          </div>
        </div>
      )}
    </li>
  );
}

export function RoutingEnforcementSettings() {
  const read = useRoutingEnforcement();
  const data = read.status === "ready" ? read.data : null;
  const instances = useAppSelector(selectInstances);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [confirming, setConfirming] = useState<string | null>(null);
  const anyChecking = data?.engines.some((engine) => engine.checking) ?? false;
  useEffect(() => {
    if (!anyChecking) return;
    const timer = setInterval(() => void read.refetch(), CHECKING_POLL_MS);
    return () => clearInterval(timer);
  }, [anyChecking, read]);
  useSettingsSpot(data !== null);

  const act = async (instanceId: string, work: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(instanceId);
    setError("");
    try {
      await work();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(null);
      setConfirming(null);
      await read.refetch();
    }
  };
  const actions: RowActions = {
    busy,
    confirming,
    check: (instanceId) => void act(instanceId, () => request(routingRoutes.checkEnforcement, { params: { instanceId } })),
    vouch: (instanceId, enforces) =>
      void act(instanceId, () => request(routingRoutes.setEnforcementOverride, { params: { instanceId }, body: { enforces } })),
    confirm: setConfirming,
  };

  if (read.status === "error") {
    return (
      <Card title={t("settings.routing.enforcement.title")}>
        <p role="alert" className="text-[12px] text-danger">{t("settings.routing.loadError", { error: errorText(read.error) })}</p>
      </Card>
    );
  }
  if (!data) {
    return (
      <Card title={t("settings.routing.enforcement.title")}>
        <p className="text-[12px] text-ink-secondary">{t("settings.routing.loading")}</p>
      </Card>
    );
  }
  const setUp = data.engines.filter((engine) => engineSetUp(engine, instances));
  const notSetUp = data.engines.filter((engine) => !engineSetUp(engine, instances));
  // Engines that can run now but are kept from writer roles.
  const keptOut = data.engines.filter((engine) => engine.ready && engine.perCallEnforcement !== true);
  return (
    <Card title={t("settings.routing.enforcement.title")} subtitle={t("settings.routing.enforcement.subtitle")}>
      {error && <p role="alert" className="mb-3 text-[12px] text-danger">{error}</p>}
      {keptOut.length > 0 && (
        <p role="status" data-enforcement-kept-out="" className="mb-3 rounded-lg bg-warning/10 px-3 py-2 text-[12px] text-ink-secondary">
          {t("settings.routing.enforcement.keptOut", { engines: keptOut.map((engine) => engine.displayName).join(", ") })}
        </p>
      )}
      {!data.automatic && <p className="mb-3 text-[12px] text-ink-secondary">{t("settings.routing.enforcement.manualOnly")}</p>}
      {setUp.length === 0 && <p data-enforcement-none-set-up="" className="text-[12px] text-ink-secondary">{t("settings.routing.enforcement.noneSetUp")}</p>}
      {setUp.length > 0 && (
        <ul className="space-y-2">
          {setUp.map((engine) => <EngineRow key={engine.instanceId} engine={engine} setUp actions={actions} />)}
        </ul>
      )}
      {notSetUp.length > 0 && (
        <details data-enforcement-not-set-up="" className={cn("group/not-set-up text-[12px]", setUp.length > 0 && "mt-3")}>
          <summary className="cursor-pointer select-none text-ink-secondary hover:text-ink">
            {t(notSetUp.length === 1 ? "settings.routing.enforcement.notSetUpOne" : "settings.routing.enforcement.notSetUp", { count: notSetUp.length })}
          </summary>
          <p className="mt-2 text-ink-secondary">{t("settings.routing.enforcement.notSetUpHint")}</p>
          <ul className="mt-2 space-y-2">
            {notSetUp.map((engine) => <EngineRow key={engine.instanceId} engine={engine} setUp={false} actions={actions} />)}
          </ul>
        </details>
      )}
    </Card>
  );
}
