// P1-25: the routing report on the runs page. Read from
// GET /api/routing/report: the same figures scripts/measure-routing.ts
// prints, over a window that starts at the date the owner picks, or at the
// routing spine's first day. Engine, model and vendor names all come from
// the API; a vendor the catalog does not name shows as unknown. Room
// turn prompt size (M1b-C) shows turns written before 1b-06 as not
// measured, never as zero bytes. Restarts and workspaces (P2-25) shows
// phase 2's durability figures, and what they cannot see. Is checking paying
// for itself (assurance routing, section 7) shows spend per step, findings
// and their fates, risk per project, escapes, and the low-risk sample with
// the owner's rate (D6), set here.
import { useCallback, useEffect, useState } from "react";
import { request } from "@/lib/api";
import { routingRoutes } from "../../shared/api/routing";
import { useModelNames } from "@/state/model-names";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type {
  NotCheckedOutcome, ReportAssurance, ReportBytes, ReportChainEnds, ReportDurability, ReportDurabilityGap, ReportFindings, ReportModelRecord, ReportModelRecordRow, ReportPrefixReuse, ReportRisk, ReportRoleLevel, ReportSelection, ReportSinceSource,
  ReportSpend, ReportStep, RoomThreadKind, RoutingReportResponse,
} from "../../shared/routing";
import { NOT_CHECKED_OUTCOMES } from "../../shared/routing";
import { errorText } from "./ModelPoolSettings";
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
/** Runs per role: the report counts them per role and level, and only the
 * role is shown. */
function runsByRole(rows: readonly ReportRoleLevel[]) {
  const roles = new Map<string | null, Pick<ReportRoleLevel, "runs" | "succeeded" | "noVerdict" | "failed" | "other">>();
  for (const row of rows) {
    const sum = roles.get(row.roleId) ?? { runs: 0, succeeded: 0, noVerdict: 0, failed: 0, other: 0 };
    roles.set(row.roleId, { runs: sum.runs + row.runs, succeeded: sum.succeeded + row.succeeded, noVerdict: sum.noVerdict + row.noVerdict, failed: sum.failed + row.failed, other: sum.other + row.other });
  }
  return [...roles];
}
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
        <p>{t("settings.routing.report.checks", { passed: checks.passed, runs: checks.runs, rate: percent(checks.rate) })}{checks.noVerdict > 0 && ` ${t("settings.routing.report.checksNoVerdict", { count: checks.noVerdict })}`}</p>
      </div>
      <Table name="checks" head={[t("settings.routing.runs.role"), t("settings.routing.report.checksRuns"), t("settings.routing.report.checksPassed"), t("settings.routing.report.noVerdict"), t("settings.routing.report.rate")]}
        rows={checks.byRole.map((role) => [roleName(role.roleId), role.runs, role.passed, role.noVerdict, percent(role.rate)])} />
      <p className="mt-2 text-ink-secondary">{t("settings.routing.report.gaps")}</p>
      <ul data-report-gaps="" className="list-disc pl-5 text-ink-secondary">
        {figures.gaps.map((gap) => <li key={gap}>{t(GAP_KEYS[gap])}</li>)}
      </ul>
    </Section>
  );
}

const NOT_CHECKED_KEYS: Record<NotCheckedOutcome, LocaleKey> = {
  not_checked: "settings.routing.report.notChecked.not_checked",
  partial_work: "settings.routing.report.notChecked.partial_work",
  own_checks_not_seen: "settings.routing.report.notChecked.own_checks_not_seen",
  nothing_changed: "settings.routing.report.notChecked.nothing_changed",
  partly_tested: "settings.routing.report.notChecked.partly_tested",
  own_checks_changed: "settings.routing.report.notChecked.own_checks_changed",
  start_checks_failed: "settings.routing.report.notChecked.start_checks_failed",
  changes_asked: "settings.routing.report.notChecked.changes_asked",
  self_reviewed: "settings.routing.report.notChecked.self_reviewed",
  reviewer_unknown: "settings.routing.report.notChecked.reviewer_unknown",
  group_sent_back: "settings.routing.report.notChecked.group_sent_back",
  unreviewed: "settings.routing.report.notChecked.unreviewed",
};
/** The number, and how many of it for each reason. */
const notChecked = (row: ReportModelRecordRow): React.ReactNode => (
  <>
    {row.notChecked}
    {NOT_CHECKED_OUTCOMES.filter((why) => row.notCheckedWhy[why]).map((why) => (
      <span key={why} data-not-checked={why} className="block text-ink-secondary">{t(NOT_CHECKED_KEYS[why], { count: row.notCheckedWhy[why]! })}</span>
    ))}
  </>
);

/** The checked record per model and kind of work. A model that is not
 * known says so, beside what was asked for. */
function Models({ record }: { record: ReportModelRecord }) {
  const { words: label } = useModelNames();
  const date = (at: number) => new Date(at).toLocaleDateString();
  const model = (row: ReportModelRecordRow) =>
    (row.reportedModel === null
      ? t("settings.routing.report.modelsNotReported", { model: label({ instanceId: row.instanceId, variant: row.variant, model: row.requestedModel ?? "" }) })
      : label({ instanceId: row.instanceId, variant: row.variant, model: row.reportedModel }));
  const work = (row: ReportModelRecordRow) => [roleName(row.roleId), row.place ? `${row.place.project} / ${row.place.component}` : t("settings.routing.report.modelsNoCopy")].join(" · ");
  return (
    <Section title={t("settings.routing.report.models")}>
      <div data-report-models="">
        <p className="text-ink-secondary">{t("settings.routing.report.modelsAbout")}</p>
        <p data-report-models-since="" className="mt-1 text-ink-secondary">{record.testsKeptSince === null
          ? t("settings.routing.report.modelsNoTests")
          : t("settings.routing.report.modelsTestsSince", { date: date(record.testsKeptSince) })}</p>
        <p data-report-models-own-checks="" className="mt-1 text-ink-secondary">{record.ownChecksSeenSince === null
          ? t("settings.routing.report.modelsOwnChecksNotSeen")
          : t("settings.routing.report.modelsOwnChecksSince", { date: date(record.ownChecksSeenSince) })}</p>
        <div className="mt-1 overflow-x-auto">
          <Table name="models" head={[t("settings.routing.report.modelsModel"), t("settings.routing.report.modelsWork"), t("settings.routing.report.modelsPassed"), t("settings.routing.report.modelsFailed"),
            t("settings.routing.report.modelsBlocked"), t("settings.routing.report.modelsNotChecked"), t("settings.routing.report.modelsGaveUp"), t("settings.routing.report.modelsWhen")]}
            rows={record.rows.map((row) => [model(row), work(row),
              row.passedByReviewOnly ? t("settings.routing.report.modelsReviewOnly", { passed: row.passed, review: row.passedByReviewOnly }) : row.passed,
              row.failed, row.blocked,
              notChecked(row), row.workerFailed, [...new Set([date(row.firstAt), date(row.lastAt)])].join(" - ")])} />
        </div>
        <p data-report-models-left-out="" className="mt-1 text-ink-secondary">{t("settings.routing.report.modelsLeftOut", { open: record.underReview, other: record.notCounted })}</p>
      </div>
    </Section>
  );
}

const STEP_KEYS: Record<ReportStep, LocaleKey> = {
  executor: "settings.routing.report.step.executor",
  review: "settings.routing.report.step.review",
  rework: "settings.routing.report.step.rework",
  "lead-asked review": "settings.routing.report.step.leadAskedReview",
};
const RISK_KEYS: Record<ReportRisk, LocaleKey> = {
  low: "settings.routing.report.risk.low",
  normal: "settings.routing.report.risk.normal",
  high: "settings.routing.report.risk.high",
};
/** The sample rates offered: off, 1 in N, every one. */
export const SAMPLE_RATES = [0, 0.05, 0.1, 0.2, 0.5, 1] as const;
const rateLabel = (rate: number) => (rate <= 0 ? t("settings.routing.report.samplingOff") : rate >= 1 ? t("settings.routing.report.samplingAll")
  : Number.isInteger(1 / rate) ? t("settings.routing.report.samplingOneIn", { n: 1 / rate }) : percent(rate));
const dollars = (value: number) => `$${value.toFixed(2)}`;
const spendCells = (spend: ReportSpend) => [spend.turns, spend.input.toLocaleString(), spend.output.toLocaleString(), spend.cachedInput.toLocaleString(), dollars(spend.costUsd), spend.unpricedTurns];
const endsCell = (ends: ReportChainEnds) => `${ends.passed} / ${ends.blocked} / ${ends.unreviewed} / ${ends.pending}`;
const fatesCell = (found: ReportFindings) => `${found.fates.fixed} / ${found.fates.disputed} / ${found.fates.acceptedOpen} / ${found.fates.open}`;

/** The owner's share of low-risk lasting results reviewed anyway (D6). */
export function SamplingRate({ rate, onSaved }: { rate: number; onSaved: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const options: number[] = SAMPLE_RATES.includes(rate as (typeof SAMPLE_RATES)[number]) ? [...SAMPLE_RATES] : [...SAMPLE_RATES, rate].sort((a, b) => a - b);
  const save = async (next: number) => {
    setBusy(true);
    setError("");
    try {
      await request(routingRoutes.setReviewSampling, { body: { rate: next } });
      onSaved();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <label className="flex items-center gap-2 text-ink-secondary">
        {t("settings.routing.report.samplingRate")}
        <select data-report-sampling-rate="" value={String(rate)} disabled={busy} onChange={(event) => void save(Number(event.target.value))}
          className="cursor-pointer rounded-lg border border-hairline/40 bg-inset px-2 py-1 text-ink">
          {options.map((value) => <option key={value} value={String(value)}>{rateLabel(value)}</option>)}
        </select>
      </label>
      {error && <span role="alert" className="text-danger">{error}</span>}
    </div>
  );
}

function Assurance({ figures, onRateSaved }: { figures: ReportAssurance; onRateSaved: () => void }) {
  const { sampling, leadRead } = figures;
  const spendHead = [t("settings.routing.report.step"), t("settings.routing.report.risk"), t("settings.routing.report.turns"), t("settings.routing.report.input"),
    t("settings.routing.report.output"), t("settings.routing.report.cachedInput"), t("settings.routing.report.dollars"), t("settings.routing.report.unpriced")];
  return (
    <Section title={t("settings.routing.report.assurance")}>
      <div data-report-assurance="" className="space-y-3">
        <div>
          <p className="text-ink-secondary">{t("settings.routing.report.assuranceSpend")}</p>
          <Table name="assurance-spend" head={spendHead} rows={[
            ...figures.spend.byStep.map((row) => [t(STEP_KEYS[row.step]), t("settings.routing.report.risk.all"), ...spendCells(row)]),
            ...figures.spend.byStepAndRisk.map((row) => [t(STEP_KEYS[row.step]), t(RISK_KEYS[row.risk]), ...spendCells(row)]),
          ]} />
        </div>
        <div>
          <p className="text-ink-secondary">{t("settings.routing.report.reviewsByRisk")}</p>
          <Table name="assurance-reviews" head={[t("settings.routing.report.risk"), t("settings.routing.report.chains"), t("settings.routing.report.chainEnds"),
            t("settings.routing.report.accepted"), t("settings.routing.report.findings"), t("settings.routing.report.fates")]}
            rows={figures.reviews.map((row) => [t(RISK_KEYS[row.risk]), row.ends.chains, endsCell(row.ends), `${row.ends.acceptedByLead} / ${row.ends.acceptedByOwner}`,
              `${row.findings} (${row.blocking})`, fatesCell(row)])} />
        </div>
        <div>
          <p className="text-ink-secondary">{t("settings.routing.report.riskShares")}</p>
          <Table name="assurance-risk" head={[t("settings.routing.report.project"), t("settings.routing.report.runs"), t(RISK_KEYS.low), t(RISK_KEYS.normal), t(RISK_KEYS.high)]}
            rows={figures.riskShares.map((project) => [project.project ?? t("settings.routing.report.noProject"), project.runs,
              ...project.levels.map((level) => t("settings.routing.report.riskShare", { runs: level.runs, share: percent(level.share), reasons: level.withReason, escaped: level.escaped }))])} />
          {figures.riskShares.filter((project) => project.lowReasons.shown.length).map((project) => (
            <div key={project.project ?? ""} data-report-low-reasons={project.project ?? ""} className="mt-1">
              <p className="text-ink-secondary">{t("settings.routing.report.lowReasons", { project: project.project ?? t("settings.routing.report.noProject") })}</p>
              <ul className="list-disc pl-5">
                {project.lowReasons.shown.map((item) => <li key={item.runId}>{item.reason}</li>)}
                {project.lowReasons.more > 0 && <li className="text-ink-secondary">{t("settings.routing.report.lowReasonsMore", { more: project.lowReasons.more })}</li>}
              </ul>
            </div>
          ))}
        </div>
        <div>
          <p className="text-ink-secondary">{t("settings.routing.report.escapes")}</p>
          <Table name="assurance-escapes" head={[t("settings.routing.report.risk"), t("settings.routing.report.delivered"), t("settings.routing.report.escaped"),
            t("settings.routing.report.byFix"), t("settings.routing.report.byOwner"), t("settings.routing.report.rate")]}
            rows={figures.escapes.map((row) => [t(RISK_KEYS[row.risk]), row.delivered, row.escaped, row.byFix, row.byOwner, percent(row.rate)])} />
        </div>
        <div data-report-sampling="">
          <p className="text-ink-secondary">{t("settings.routing.report.sampling")}</p>
          <SamplingRate rate={sampling.rate} onSaved={onRateSaved} />
          <p>{t("settings.routing.report.samplingDecided", { decided: sampling.decided, sampled: sampling.sampled })}</p>
          <p>{t("settings.routing.report.samplingFound", { chains: sampling.ends.chains, findings: sampling.findings.findings, blocking: sampling.findings.blocking,
            fixed: sampling.findings.fates.fixed, disputed: sampling.findings.fates.disputed, accepted: sampling.findings.fates.acceptedOpen, open: sampling.findings.fates.open })}</p>
          <p data-report-sampling-skipped="">{t("settings.routing.report.samplingSkipped", { skipped: sampling.skipped })}</p>
          <p data-report-lead-read="">{t("settings.routing.report.leadRead", { decided: leadRead.decided - leadRead.sampled, sentBack: leadRead.sentBack, sampled: leadRead.sampled,
            findings: leadRead.findings.findings, blocking: leadRead.findings.blocking })}</p>
        </div>
      </div>
    </Section>
  );
}

export function RoutingReportSettings() {
  const { words: label } = useModelNames();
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
  const selection = (item: ReportSelection) => label(item);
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
            <Models record={report.modelRecord} />
            <Section title={t("settings.routing.report.limits")}>
              <Table name="limits" head={[t("settings.routing.report.week"), t("settings.routing.report.limitErrors"), t("settings.routing.report.quotaRuns")]}
                rows={report.limits.map((week) => [week.week, week.quotaLimitErrors, week.quotaFailedRuns])} />
            </Section>
            <Section title={t("settings.routing.report.byRole")}>
              <Table name="roles" head={[t("settings.routing.runs.role"), t("settings.routing.report.runs"),
                t("settings.routing.runs.status.succeeded"), t("settings.routing.report.noVerdict"), t("settings.routing.runs.status.failed"), t("settings.routing.report.other")]}
                rows={runsByRole(report.runsByRoleLevel).map(([roleId, row]) => [roleName(roleId), row.runs, row.succeeded, row.noVerdict, row.failed, row.other])} />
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
              <Table name="success" head={[t("settings.routing.runs.role"), t("settings.routing.report.briefs"), t("settings.routing.report.ended"), t("settings.routing.report.firstTryDone"), t("settings.routing.report.noVerdict"), t("settings.routing.report.rate")]}
                rows={report.workerSuccess.byRole.map((role) => [roleName(role.roleId), role.briefs, role.finished, role.firstTryDone, role.noVerdict, percent(role.rate)])} />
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
            <Assurance figures={report.assurance} onRateSaved={() => void load(since)} />
          </div>
        )}
    </Card>
  );
}
