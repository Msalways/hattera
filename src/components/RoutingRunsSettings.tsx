// P1-20: the runs list. Each run shows what it asked for and what the engine
// reported it ran; an engine that did not say shows "unknown", never the
// requested model. Read from GET /api/routing/runs and kept live by
// `run.changed` frames (UI-06), so it needs no Refresh. Below the list, the
// routing report over a window (P1-25, RoutingReportSettings). A delegated
// run that delivered work can be marked wrong, with a one-line reason, and
// the mark taken back (0084): the report counts it as an escape.
import { useState } from "react";
import { request } from "@/lib/api";
import { routingRoutes } from "../../shared/api/routing";
import { checkStateDetails, checkStateLabel } from "@/lib/check-state";
import { useModelNames } from "@/state/model-names";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { RUN_STATUSES, type RunActualSource, type RunSelectionSource, type RunStatusView, type RunView, type RunWaitKindView } from "../../shared/routing";
import { useRoutingRuns } from "@/state/routing-reads";
import { settingsSpot } from "../../shared/app-paths";
import { errorText } from "./ModelPoolSettings";
import { RoutingReportSettings } from "./RoutingReportSettings";
import { Card } from "./SettingsPrimitives";
import { WorkLevel } from "./WorkLevel";
import { useAppSelector, shallowEqual } from "@/state/app-store";

const STATUS_KEYS: Record<RunStatusView, LocaleKey> = {
  queued: "settings.routing.runs.status.queued",
  running: "settings.routing.runs.status.running",
  waiting: "settings.routing.runs.status.waiting",
  suspended: "settings.routing.runs.status.suspended",
  paused_by_human: "settings.routing.runs.status.paused_by_human",
  succeeded: "settings.routing.runs.status.succeeded",
  completed_with_held: "settings.routing.runs.status.completed_with_held",
  failed: "settings.routing.runs.status.failed",
  cancelled: "settings.routing.runs.status.cancelled",
  interrupted: "settings.routing.runs.status.interrupted",
};
const WAIT_KEYS: Record<RunWaitKindView, LocaleKey> = {
  decision: "settings.routing.runs.wait.decision",
  quota: "settings.routing.runs.wait.quota",
  budget: "settings.routing.runs.wait.budget",
  schedule: "settings.routing.runs.wait.schedule",
  lease: "settings.routing.runs.wait.lease",
  child: "settings.routing.runs.wait.child",
  storage: "settings.routing.runs.wait.storage",
};
const SOURCE_KEYS: Record<RunSelectionSource, LocaleKey> = {
  lead: "settings.routing.runs.source.lead",
  router_top: "settings.routing.runs.source.router_top",
  owner_override: "settings.routing.runs.source.owner_override",
  bot_default: "settings.routing.runs.source.bot_default",
  recovery: "settings.routing.runs.source.recovery",
};
const ACTUAL_SOURCE_KEYS: Record<Exclude<RunActualSource, "unknown">, LocaleKey> = {
  engine_reported: "settings.routing.runs.actualSource.engine_reported",
  switch_acknowledged: "settings.routing.runs.actualSource.switch_acknowledged",
};

function Field({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <span className="text-ink-secondary">{name}: </span>
      <span className="text-ink">{children}</span>
    </div>
  );
}

/** The owner's mark of a delivered result as wrong, and its undoing. The
 * list updates from the run's own change frame. */
export function MarkWrong({ run }: { run: Pick<RunView, "id" | "delivered" | "markedWrong"> }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const send = async (mark: boolean) => {
    setBusy(true);
    setError("");
    try {
      if (mark) await request(routingRoutes.markWrong, { params: { runId: run.id }, body: { reason: reason.trim() } });
      else await request(routingRoutes.unmarkWrong, { params: { runId: run.id } });
      setOpen(false);
      setReason("");
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  if (run.markedWrong) {
    return (
      <div data-run-marked-wrong="" className="mt-1 flex flex-wrap items-center gap-2 text-ink-secondary">
        <span>{t("settings.routing.runs.markedWrong", { reason: run.markedWrong.reason })}</span>
        <button type="button" className="ui-button ui-button-sm rounded-lg" disabled={busy} onClick={() => void send(false)}>{t("settings.routing.runs.markWrongUndo")}</button>
        {error && <span role="alert" className="text-danger">{error}</span>}
      </div>
    );
  }
  if (!run.delivered) return null;
  if (!open) {
    return <button type="button" data-run-mark-wrong="" className="ui-button ui-button-sm mt-1 rounded-lg" onClick={() => setOpen(true)}>{t("settings.routing.runs.markWrong")}</button>;
  }
  return (
    <div data-run-mark-wrong-form="" className="mt-1 flex flex-wrap items-center gap-2">
      <input type="text" value={reason} maxLength={500} aria-label={t("settings.routing.runs.markWrongReason")} placeholder={t("settings.routing.runs.markWrongPlaceholder")}
        onChange={(event) => setReason(event.target.value.replace(/[\r\n]/g, " "))}
        className="min-w-0 flex-1 rounded-lg border border-hairline/40 bg-inset px-2 py-1 text-ink" />
      <button type="button" className="ui-button ui-button-sm rounded-lg" disabled={busy || !reason.trim()} onClick={() => void send(true)}>{t("settings.routing.runs.markWrongSave")}</button>
      <button type="button" className="ui-button ui-button-sm rounded-lg" disabled={busy} onClick={() => setOpen(false)}>{t("settings.routing.runs.markWrongCancel")}</button>
      {error && <span role="alert" className="text-danger">{error}</span>}
    </div>
  );
}

function RunRow({ run, onChanged }: { run: RunView; onChanged: (run: RunView) => void }) {
  const state = useAppSelector((store) => ({ bots: store.bots }), shallowEqual);
  const { words: label, name } = useModelNames();
  const bot = run.botId ? state.bots.find((candidate) => candidate.id === run.botId)?.name ?? run.botId : null;
  return (
    <li id={settingsSpot.run(run.id)} data-run={run.id} className="rounded-lg bg-inset px-3 py-2 text-[12px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-ink">
          {t(STATUS_KEYS[run.status])}{run.failureClass ? ` (${run.failureClass})` : ""}
          {run.waitKind && <span data-run-wait="" className="font-normal text-ink-secondary"> {t(WAIT_KEYS[run.waitKind])}</span>}
          {run.resultReady && <span data-run-result="" className="font-normal text-ink-secondary"> {t("settings.routing.runs.resultReady")}</span>}
        </span>
        <time className="text-ink-secondary" dateTime={new Date(run.createdAt).toISOString()}>{new Date(run.createdAt).toLocaleString()}</time>
      </div>
      <div className="mt-1 grid grid-cols-1 gap-x-4 gap-y-0.5 sm:grid-cols-2">
        <Field name={t("settings.routing.runs.requested")}><span data-run-requested="">{label(run.requested)}</span></Field>
        <Field name={t("settings.routing.runs.actual")}>
          <span data-run-actual="">{run.actualSource === "unknown" || run.actualModel === null ? t("settings.routing.runs.unknown") : name({ instanceId: run.requested.instanceId, model: run.actualModel }).model}</span>
          {run.actualSource !== "unknown" && run.actualModel !== null && <span className="text-ink-secondary"> ({t(ACTUAL_SOURCE_KEYS[run.actualSource])})</span>}
        </Field>
        {run.work && <Field name={t("work.level.title")}><WorkLevel run={run} onChanged={onChanged} /></Field>}
        {bot && <Field name={t("settings.routing.runs.bot")}>{bot}</Field>}
        {run.roleId && <Field name={t("settings.routing.runs.role")}>{run.roleId}</Field>}
        <Field name={t("settings.routing.runs.selection")}>{t(SOURCE_KEYS[run.selectionSource])}</Field>
        <Field name={t("settings.routing.runs.tokens")}>
          {run.tokens ? t("settings.routing.runs.tokensValue", { input: run.tokens.input, output: run.tokens.output }) : t("settings.routing.runs.notReported")}
        </Field>
        {run.checkState && (
          <Field name={t("settings.routing.runs.checks")}>
            <span data-run-check={run.checkState.kind}>{[checkStateLabel(run.checkState), ...checkStateDetails(run.checkState)].join(" · ")}</span>
          </Field>
        )}
        {run.routeReason && <Field name={t("settings.routing.runs.reason")}>{run.routeReason}</Field>}
        {run.failureClass && <Field name={t("settings.routing.runs.failure")}>{run.failureClass}</Field>}
      </div>
      <MarkWrong run={run} />
    </li>
  );
}

export function RoutingRunsSettings() {
  const [status, setStatus] = useState<RunStatusView | "">("");
  const read = useRoutingRuns(status);
  const runs = read.data?.runs ?? null;
  const error = read.status === "error" ? errorText(read.error) : "";
  return (
    <>
      <Card title={t("settings.routing.runs.title")} subtitle={t("settings.routing.runs.subtitle")}>
        <div className="flex flex-wrap items-center gap-2">
          <select value={status} aria-label={t("settings.routing.runs.status")}
            onChange={(event) => setStatus(event.target.value as RunStatusView | "")}
            className="cursor-pointer rounded-lg border border-hairline/40 bg-inset px-2 py-1 text-[12px] text-ink">
            <option value="">{t("settings.routing.runs.allStatuses")}</option>
            {RUN_STATUSES.map((value) => <option key={value} value={value}>{t(STATUS_KEYS[value])}</option>)}
          </select>
        </div>
        {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
        {runs === null
          ? !error && <p className="mt-3 text-[12px] text-ink-secondary">{t("settings.routing.runs.loading")}</p>
          : runs.length === 0
            ? <p className="mt-3 text-[12px] text-ink-secondary">{t("settings.routing.runs.empty")}</p>
            : <ul className="mt-3 space-y-2">{runs.map((run) => <RunRow key={run.id} run={run} onChanged={(next) => read.set({ runs: runs.map((item) => (item.id === next.id ? next : item)) })} />)}</ul>}
      </Card>
      <RoutingReportSettings />
    </>
  );
}
