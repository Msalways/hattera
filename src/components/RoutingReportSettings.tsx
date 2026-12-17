// P1-25: the routing report on the runs page. Read from
// GET /api/routing/report: the same figures scripts/measure-routing.ts
// prints, over a window that starts at the date the owner picks, or at the
// routing spine's first day. Engine, model, vendor and tier names all come
// from the API; a vendor the catalog does not name shows as unknown. Room
// turn prompt size (M1b-C) shows turns written before 1b-06 as not
// measured, never as zero bytes. Restarts and workspaces (P2-25) shows
// phase 2's durability figures, and what they cannot see.
import { useCallback, useEffect, useState } from "react";
import { request } from "@/lib/api";
import { routingRoutes } from "../../shared/api/routing";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type {
  ReportBytes, ReportDurability, ReportDurabilityGap, ReportPrefixReuse, ReportSelection, ReportSinceSource, RoomThreadKind, RoutingReportResponse,
} from "../../shared/routing";
import { errorText, useSelectionLabel } from "./ModelPoolSettings";
import { Card } from "./SettingsPrimitives";

const SINCE_KEYS: Record<ReportSinceSource, LocaleKey> = {
  given: "settings.routing.report.since.given",
  first_boot: "settings.routing.report.since.first_boot",
  none: "settings.routing.report.since.none",
};

const KIND_KEYS: Record<RoomThreadKind, LocaleKey> = {
  overview: "room.threads.kind.overview",
  task: "room.threads.kind.task",
  decision: "room.threads.kind.decision",
  question: "room.threads.kind.question",
};

const percent = (value: number | null) => (value === null ? t("settings.routing.report.noRate") : `${(value * 100).toFixed(1)}%`);
const day = (at: number) => new Date(at).toLocaleString();
const roleName = (roleId: string | null) => roleId ?? t("settings.routing.report.noRole");
const tierName = (tier: string | null) => tier ?? t("settings.routing.report.unknown");
const bytes = (value: ReportBytes | null) => (value === null
  ? t("settings.routing.report.notMeasured")
  : t("settings.routing.report.bytesPair", { median: value.median.toLocaleString(), p90: value.p90.toLocaleString() }));
const minutes = (ms: number) => t("settings.routing.report.minutes", { minutes: (ms / 60_000).toLocaleString(undefined, { maximumFractionDigits: 1 }) });

const GAP_KEYS: Record<ReportDurabilityGap, LocaleKey> = {
  "lease-wait-in-memory": "settings.routing.report.gap.lease-wait-in-memory",
  "terminal-history-in-memory": "settings.routing.report.gap.terminal-history-in-memory",
  "chat-worktrees-no-lease": "settings.routing.report.gap.chat-worktrees-no-lease",
  "workspace-state-not-history": "settings.routing.report.gap.workspace-state-not-history",
};

const reuse = (value: ReportPrefixReuse) => t("settings.routing.report.reuse", { same: value.sameStable, pairs: value.pairs, rate: percent(value.share) });

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-4">
      <h3 className="text-[13px] font-medium text-ink">{title}</h3>
      <div className="mt-1 text-[12px] text-ink">{children}</div>
    </section>
  );
}

function Table({ head, rows, name }: { head: string[]; rows: Array<Array<React.ReactNode>>; name: string }) {
  if (!rows.length) return <p className="text-ink-secondary">{t("settings.routing.report.none")}</p>;
  return (
    <table data-report-table={name} className="w-full text-left text-[12px]">
      <thead><tr>{head.map((cell) => <th key={cell} className="pr-3 font-normal text-ink-secondary">{cell}</th>)}</tr></thead>
      <tbody>{rows.map((row, index) => <tr key={index}>{row.map((cell, column) => <td key={column} className="pr-3 align-top">{cell}</td>)}</tr>)}</tbody>
    </table>
  );
}

function Durability({ figures }: { figures: ReportDurability }) {
  const { interrupted, timers, leaseWaits: lease, workspaces, cascades, checks } = figures;
  return (
    <Section title={t("settings.routing.report.durability")}>
      <div data-report-durability="" className="space-y-1">
        {figures.missingTables.length > 0 && <p data-report-durability-missing="" className="text-ink-secondary">
          {t("settings.routing.report.durabilityMissing", { tables: figures.missingTables.join(", ") })}</p>}
        <p>{t("settings.routing.report.interrupted", { runs: interrupted.runs, rerun: interrupted.rerunOnce, told: interrupted.reportedToLead, delivered: interrupted.reportDelivered })}</p>
        <p>{t("settings.routing.report.orphans", { reaped: figures.orphanProcesses.reaped, gone: figures.orphanProcesses.gone })}</p>
        <p>{timers.lateBy === null
          ? t("settings.routing.report.timers", { fired: timers.fired, late: timers.late })
          : t("settings.routing.report.timersLate", { fired: timers.fired, late: timers.late, median: minutes(timers.lateBy.median), max: minutes(timers.lateBy.max) })}</p>
        <p>{t("settings.routing.report.outbox", { ...figures.outbox })}</p>
        <p>{lease.waited === null
          ? t("settings.routing.report.leaseWaits", { waits: lease.waits, granted: lease.granted, left: lease.left, waiting: lease.waiting })
          : t("settings.routing.report.leaseWaited", { waits: lease.waits, granted: lease.granted, left: lease.left, waiting: lease.waiting,
            median: minutes(lease.waited.median), max: minutes(lease.waited.max) })}</p>
        <p>{t("settings.routing.report.workspaces", { ...workspaces })}</p>
        <p>{t("settings.routing.report.cascades", { stops: cascades.stops, runs: cascades.runsStopped, parent: cascades.throughParent })}</p>
        <p>{t("settings.routing.report.checks", { passed: checks.passed, runs: checks.runs, rate: percent(checks.rate) })}</p>
      </div>
      <Table name="checks" head={[t("settings.routing.runs.role"), t("settings.routing.report.checksRuns"), t("settings.routing.report.checksPassed"), t("settings.routing.report.rate")]}
        rows={checks.byRole.map((role) => [roleName(role.roleId), role.runs, role.passed, percent(role.rate)])} />
      <p className="mt-2 text-ink-secondary">{t("settings.routing.report.gaps")}</p>
      <ul data-report-gaps="" className="list-disc pl-5 text-ink-secondary">
        {figures.gaps.map((gap) => <li key={gap}>{t(GAP_KEYS[gap])}</li>)}
      </ul>
    </Section>
  );
}

export function RoutingReportSettings() {
  const label = useSelectionLabel();
  const [since, setSince] = useState("");
  const [report, setReport] = useState<RoutingReportResponse | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async (from: string) => {
    setError("");
    try {
      setReport(await request(routingRoutes.report, { query: { since: from || undefined } }));
    } catch (cause) {
      setError(errorText(cause));
    }
  }, []);
  useEffect(() => {
    void load(since);
  }, [load, since]);
  const selection = (item: ReportSelection) => `${label(item)} (${tierName(item.tier)})`;
  const outcome = (item: { status: string; failureClass: string | null; resultStatus: string | null }) =>
    [item.status, item.failureClass, item.resultStatus && t("settings.routing.report.workerSaid", { status: item.resultStatus })].filter(Boolean).join(", ");
  return (
    <Card title={t("settings.routing.report.title")} subtitle={t("settings.routing.report.subtitle")}>
      <div className="flex flex-wrap items-center gap-2 text-[12px]">
        <label className="flex items-center gap-2 text-ink-secondary">
          {t("settings.routing.report.since")}
          <input type="date" value={since} onChange={(event) => setSince(event.target.value)}
            className="rounded-lg border border-hairline/40 bg-inset px-2 py-1 text-ink" />
        </label>
        <button type="button" className="ui-button ui-button-sm rounded-lg" onClick={() => void load(since)}>{t("settings.routing.runs.refresh")}</button>
      </div>
      {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
      {!report
        ? !error && <p className="mt-3 text-[12px] text-ink-secondary">{t("settings.routing.report.loading")}</p>
        : (
          <div data-report="">
            <p data-report-window="" className="mt-3 text-[12px] text-ink-secondary">
              {t("settings.routing.report.window", {
                since: report.window.since === null ? t("settings.routing.report.firstRecord") : day(report.window.since),
                until: day(report.window.until),
                source: t(SINCE_KEYS[report.window.sinceSource]),
              })}
            </p>
            <Section title={t("settings.routing.report.summary")}>
              <p>{t("settings.routing.report.delegations", { runs: report.delegations.runs, briefs: report.delegations.briefs })}</p>
              <p data-report-success="">{t("settings.routing.report.success", {
                done: report.workerSuccess.firstTryDone, finished: report.workerSuccess.finished, rate: percent(report.workerSuccess.rate),
              })}</p>
              <p>{report.leadPrefix.meanStableTokens === null
                ? t("settings.routing.report.leadPrefixNone")
                : t("settings.routing.report.leadPrefix", { tokens: Math.round(report.leadPrefix.meanStableTokens), turns: report.leadPrefix.leadTurns })}</p>
            </Section>
            <Section title={t("settings.routing.report.limits")}>
              <Table name="limits" head={[t("settings.routing.report.week"), t("settings.routing.report.limitErrors"), t("settings.routing.report.quotaRuns")]}
                rows={report.limits.map((week) => [week.week, week.quotaLimitErrors, week.quotaFailedRuns])} />
            </Section>
            <Section title={t("settings.routing.report.roleTier")}>
              <Table name="role-tier" head={[t("settings.routing.runs.role"), t("settings.routing.report.tier"), t("settings.routing.report.runs"),
                t("settings.routing.runs.status.succeeded"), t("settings.routing.runs.status.failed"), t("settings.routing.report.other")]}
                rows={report.runsByRoleTier.map((row) => [roleName(row.roleId), tierName(row.tier), row.runs, row.succeeded, row.failed, row.other])} />
            </Section>
            <Section title={t("settings.routing.report.premium", { tier: report.premiumTier ?? t("settings.routing.report.unknown") })}>
              <p data-report-premium-share="">{t(report.premiumShare.target === null ? "settings.routing.report.premiumShareNoTarget" : "settings.routing.report.premiumShare", {
                premium: report.premiumShare.premiumRuns, runs: report.premiumShare.runs, share: percent(report.premiumShare.share),
                target: percent(report.premiumShare.target),
              })}</p>
              <Table name="premium" head={[t("settings.routing.runs.role"), t("settings.routing.report.selection"), t("settings.routing.runs.reason"), t("settings.routing.report.outcome")]}
                rows={report.premiumRuns.map((run) => [roleName(run.roleId), selection(run.selection), run.reason ?? t("settings.routing.report.noReason"), outcome(run)])} />
            </Section>
            <Section title={t("settings.routing.report.overrides", { overridden: report.overrides.overridden.length, decisions: report.overrides.decisions })}>
              <Table name="overrides" head={[t("settings.routing.runs.role"), t("settings.routing.report.top"), t("settings.routing.report.chosen"), t("settings.routing.runs.reason"), t("settings.routing.report.outcome")]}
                rows={report.overrides.overridden.map((item) => [item.roleId, item.top ? selection(item.top) : t("settings.routing.report.unknown"), selection(item.chosen), item.reason,
                  item.outcome ? outcome(item.outcome) : t("settings.routing.report.noRun")])} />
            </Section>
            <Section title={t("settings.routing.report.vendors")}>
              <Table name="vendors" head={[t("settings.routing.runs.role"), t("settings.routing.report.vendor"), t("settings.routing.report.turns"), t("settings.routing.report.turnShare"), t("settings.routing.report.tokenShare")]}
                rows={report.vendorShare.flatMap((role) => role.vendors.map((vendor) => [roleName(role.roleId), vendor.vendor ?? t("settings.routing.report.unknown"),
                  vendor.turns, percent(vendor.turnShare), percent(vendor.tokenShare)]))} />
            </Section>
            <Section title={t("settings.routing.report.successByRole")}>
              <Table name="success" head={[t("settings.routing.runs.role"), t("settings.routing.report.briefs"), t("settings.routing.report.ended"), t("settings.routing.report.firstTryDone"), t("settings.routing.report.rate")]}
                rows={report.workerSuccess.byRole.map((role) => [roleName(role.roleId), role.briefs, role.finished, role.firstTryDone, percent(role.rate)])} />
            </Section>
            <Section title={t("settings.routing.report.roomTurns")}>
              <p data-report-room-turns="" className="text-ink-secondary">{t("settings.routing.report.roomTurnsSummary", {
                turns: report.roomTurns.turns, notMeasured: report.roomTurns.notMeasured, reuse: reuse(report.roomTurns.reuse),
              })}</p>
              <Table name="room-turns" head={[t("settings.routing.report.threadKind"), t("settings.routing.report.turns"), t("settings.routing.report.notMeasuredTurns"),
                t("settings.routing.report.promptBytes"), t("settings.routing.report.turnTextBytes"), t("settings.routing.report.samePrefix")]}
                rows={report.roomTurns.byKind.map((kind) => [t(KIND_KEYS[kind.kind]), kind.turns, kind.notMeasured, bytes(kind.totalBytes), bytes(kind.turnBytes), reuse(kind.reuse)])} />
            </Section>
            <Durability figures={report.durability} />
          </div>
        )}
    </Card>
  );
}
