// The routing report's assurance part (assurance-routing plan, section 7;
// L6, L7, L8; D6): is checking paying for itself, judged from normal use,
// with no benchmark loop. Read from hattera.db and the usage ledger only:
// - spend per step (the executor's own work, reviews, reworks, and the
//   reviews the lead asked for itself outside a chain), in dollars
//   and tokens, from the same usage rows and costs the rest of the report
//   reads (UsageRow.costUsd: reported, or estimated from list prices; a
//   row with none is counted as unpriced, never as $0);
// - what reviews found and what became of it (review_findings' severity
//   and fate, and how many broke the brief by a verified quote, A1), and
//   how chains ended, per risk level;
// - the share of delegated runs at each risk level per project, who set
//   it, and the lead's reasons for low risk, bounded (L7);
// - escapes: delivered runs a later fix or the owner marked wrong
//   (escapes.ts), each counted once, per risk level; a review the lead
//   asked for is delivered only when it left a lasting change;
// - the low-risk sample (D6): the rate, the decisions taken, what the
//   sampled reviews found, and the samples skipped for want of a reviewer
//   (R5), kept apart from every other review.
// report.ts calls it; GET /api/routing/report and scripts/measure-routing.ts
// show it.
//
// A hattera.db from before a migration lacks its records: chains and
// findings read as none before 0082, projects as none before 0072, and a
// run before 0084 has no sampling decision and is not escaped.
import type { DatabaseSync } from "node:sqlite";

import { hasColumn, tablesOf } from "../hdb/sql.ts";
import type { UsageRow } from "../usage-ledger.ts";
import {
  REPORT_RISKS, REPORT_STEPS, type ReportAssurance, type ReportChainEnds, type ReportFindings, type ReportRisk, type ReportRiskShare, type ReportSpend,
  type ReportStep, type ReportWindow,
} from "../../shared/routing.ts";
import { deliveredByRun, leadAskedReview } from "./escapes.ts";
import { OWNER_ACCEPTS } from "./review-chain.ts";
import { RUN_PROJECT_SQL, type Run } from "./runs.ts";
import { DEFAULT_SAMPLE_RATE, readSampleRate } from "./sampling.ts";

/** Low-risk reasons shown per project, newest first. */
export const LOW_REASONS_SHOWN = 10;
/** A low-risk reason is cut at this many characters. */
export const LOW_REASON_CHARS = 200;

interface ChainFacts {
  id: string;
  risk: ReportRisk;
  state: "pending" | "passed" | "blocked" | "unreviewed";
  sampled: boolean;
  /** Ended as a skipped sample (0086). */
  skipped: boolean;
  acceptedBy: string | null;
  createdAt: number;
  /** The run whose root holds the chain's runs: its executor, or a group
   * chain's anchor. */
  anchorRunId: string;
}

export interface AssuranceRecords {
  chains: ChainFacts[];
  /** Each review and rework run's chain and step. */
  steps: Map<string, { chainId: string; step: "review" | "rework"; verdict: "approve" | "changes" | null }>;
  findings: Array<{ chainId: string; severity: "blocking" | "minor"; fate: "open" | "fixed" | "disputed" | "accepted-open"; breaksBrief: boolean; fixedByAnswer: boolean }>;
  /** Each run's project (run_project), when it has one. */
  projects: Map<string, string>;
  /** The low-risk sampling rate in force. */
  sampleRate: number;
}

/** Reads only. */
export function readAssuranceRecords(db: DatabaseSync): AssuranceRecords {
  const present = tablesOf(db, ["review_chains", "review_runs", "review_findings", "run_project", "pool_meta"]);
  const chainRows = present.has("review_chains")
    ? db.prepare("SELECT * FROM review_chains").all() as Array<{ id: string; risk: ReportRisk; state: ChainFacts["state"]; sampled?: number; skipped_for?: string | null; accepted_by: string | null; accepted_at: number | null; created_at: number; anchor_run_id?: string | null }>
    : [];
  return {
    chains: chainRows.map((row) => ({
      id: row.id, risk: row.risk, state: row.state, sampled: Number(row.sampled ?? 0) === 1, skipped: (row.skipped_for ?? null) !== null, acceptedBy: row.accepted_at === null ? null : row.accepted_by,
      createdAt: Number(row.created_at), anchorRunId: row.anchor_run_id ?? row.id,
    })),
    steps: new Map(present.has("review_runs")
      ? (db.prepare("SELECT run_id, chain_id, step, verdict FROM review_runs").all() as Array<{ run_id: string; chain_id: string; step: "review" | "rework"; verdict: "approve" | "changes" | null }>)
        .map((row) => [row.run_id, { chainId: row.chain_id, step: row.step, verdict: row.verdict }])
      : []),
    // A finding from before 0088 broke no brief that was checked.
    findings: present.has("review_findings")
      ? (db.prepare(`SELECT f.chain_id, f.severity, f.fate, ${hasColumn(db, "review_findings", "breaks_verified") ? "f.breaks_verified" : "0"} AS breaks_verified,
          ${tablesOf(db, ["review_answers"]).has("review_answers") ? "EXISTS (SELECT 1 FROM review_answers a WHERE a.finding_id = f.id AND a.kind = 'fixed')" : "0"} AS fixed_by_answer
          FROM review_findings f`).all() as Array<{ chain_id: string; severity: "blocking" | "minor"; fate: AssuranceRecords["findings"][number]["fate"]; breaks_verified: number; fixed_by_answer: number }>)
        .map((row) => ({ chainId: row.chain_id, severity: row.severity, fate: row.fate, breaksBrief: Number(row.breaks_verified) === 1, fixedByAnswer: Number(row.fixed_by_answer) === 1 }))
      : [],
    // A run's project as the lead's views read it (runs.ts RUN_PROJECT_SQL).
    projects: new Map(present.has("run_project") ? (db.prepare(`SELECT id AS run_id, project FROM (SELECT r.id, ${RUN_PROJECT_SQL} AS project FROM runs r) WHERE project IS NOT NULL`).all() as Array<{ run_id: string; project: string }>).map((row) => [row.run_id, row.project]) : []),
    sampleRate: present.has("pool_meta") && hasColumn(db, "pool_meta", "low_risk_sample_rate") ? readSampleRate(db) : DEFAULT_SAMPLE_RATE,
  };
}

export const emptyAssuranceRecords = (): AssuranceRecords => ({ chains: [], steps: new Map(), findings: [], projects: new Map(), sampleRate: DEFAULT_SAMPLE_RATE });

const inWindow = (at: number, window: ReportWindow) => (window.since === null || at >= window.since) && at <= window.until;

function spendOf(rows: readonly UsageRow[]): ReportSpend {
  let costUsd = 0;
  let unpricedTurns = 0;
  for (const row of rows) {
    if (row.costUsd === null || row.costUsd === undefined) unpricedTurns += 1;
    else costUsd += row.costUsd;
  }
  return {
    turns: rows.length,
    input: rows.reduce((total, row) => total + row.input, 0),
    output: rows.reduce((total, row) => total + row.output, 0),
    cachedInput: rows.reduce((total, row) => total + (row.cachedInput ?? 0), 0),
    costUsd,
    unpricedTurns,
  };
}

function findingsOf(chains: readonly ChainFacts[], records: AssuranceRecords): ReportFindings {
  const ids = new Set(chains.map((chain) => chain.id));
  const found = records.findings.filter((finding) => ids.has(finding.chainId));
  const reviews = [...records.steps.values()].filter((step) => ids.has(step.chainId) && step.step === "review" && step.verdict !== null).length;
  const fate = (name: AssuranceRecords["findings"][number]["fate"]) => found.filter((finding) => finding.fate === name).length;
  return {
    reviews,
    findings: found.length,
    blocking: found.filter((finding) => finding.severity === "blocking").length,
    minor: found.filter((finding) => finding.severity === "minor").length,
    breaksBrief: found.filter((finding) => finding.breaksBrief).length,
    breaksFixedByAnswer: found.filter((finding) => finding.breaksBrief && finding.fixedByAnswer).length,
    fates: { open: fate("open"), fixed: fate("fixed"), disputed: fate("disputed"), acceptedOpen: fate("accepted-open") },
    perReview: reviews ? found.length / reviews : null,
  };
}

function endsOf(chains: readonly ChainFacts[]): ReportChainEnds {
  const state = (name: ChainFacts["state"]) => chains.filter((chain) => chain.state === name).length;
  return {
    chains: chains.length,
    pending: state("pending"),
    passed: state("passed"),
    blocked: state("blocked"),
    unreviewed: state("unreviewed"),
    acceptedByLead: chains.filter((chain) => chain.acceptedBy !== null && chain.acceptedBy !== OWNER_ACCEPTS).length,
    acceptedByOwner: chains.filter((chain) => chain.acceptedBy === OWNER_ACCEPTS).length,
  };
}

/** The assurance figures over `window`. `allRuns` is every run (a fix made
 * in the window may name a run delivered before it, and the other way
 * round); `rows` are the usage rows already in the window. */
export function computeAssurance(records: AssuranceRecords, allRuns: readonly Run[], rows: readonly UsageRow[], window: ReportWindow): ReportAssurance {
  const runsById = new Map(allRuns.map((run) => [run.id, run]));
  const chainsById = new Map(records.chains.map((chain) => [chain.id, chain]));
  const stepOf = (runId: string) => records.steps.get(runId) ?? null;

  // Spend: each usage row of a delegated run, by its place in a chain; a
  // review the lead asked for outside one is its own step.
  const placed: Array<{ row: UsageRow; step: ReportStep; risk: ReportRisk; sampled: boolean }> = [];
  for (const row of rows) {
    const run = row.runId ? runsById.get(row.runId) : undefined;
    if (!run || run.kind !== "delegation") continue;
    const step = stepOf(run.id);
    const chain = step ? chainsById.get(step.chainId) : undefined;
    if (step && chain) placed.push({ row, step: step.step, risk: chain.risk, sampled: chain.sampled });
    else placed.push({ row, step: leadAskedReview(run, null) ? "lead-asked review" : "executor", risk: run.risk.level, sampled: false });
  }
  const spend: ReportAssurance["spend"] = {
    byStep: REPORT_STEPS.map((step) => ({ step, ...spendOf(placed.filter((item) => item.step === step).map((item) => item.row)) })),
    byStepAndRisk: REPORT_STEPS.flatMap((step) => REPORT_RISKS.map((risk) => ({ step, risk, ...spendOf(placed.filter((item) => item.step === step && item.risk === risk).map((item) => item.row)) })))
      .filter((cell) => cell.turns > 0),
  };

  // Chains started in the window: the sampled ones apart.
  const chains = records.chains.filter((chain) => inWindow(chain.createdAt, window));
  const ordinary = chains.filter((chain) => !chain.sampled);
  const sampledChains = chains.filter((chain) => chain.sampled);
  const reviews = REPORT_RISKS.map((risk) => {
    const level = ordinary.filter((chain) => chain.risk === risk);
    return { risk, ends: endsOf(level), ...findingsOf(level, records) };
  });

  // The lead's delegated work: every delegated run that is no chain step,
  // created in the window (a review the lead asked for included).
  const work = allRuns.filter((run) => run.kind === "delegation" && stepOf(run.id) === null && inWindow(run.createdAt, window));

  // Escapes: a fix or a mark names a run; one that names a rework counts
  // for the work the rework was part of (the chain's executor or anchor).
  const workOf = (runId: string): string => {
    const step = stepOf(runId);
    const chain = step?.step === "rework" ? chainsById.get(step.chainId) : undefined;
    return chain ? chain.anchorRunId : runId;
  };
  const byFix = new Set<string>();
  const byOwner = new Set<string>();
  for (const run of allRuns) {
    if (run.fixesRunId && run.createdAt <= window.until) byFix.add(workOf(run.fixesRunId));
    if (run.markedWrong && run.markedWrong.at <= window.until) byOwner.add(workOf(run.id));
  }
  const delivered = work.filter((run) => deliveredByRun(run, null));
  const escaped = (run: Pick<Run, "id">) => byFix.has(run.id) || byOwner.has(run.id);
  const escapes = REPORT_RISKS.map((risk) => {
    const level = delivered.filter((run) => run.risk.level === risk);
    const out = level.filter(escaped).length;
    return {
      risk, delivered: level.length, escaped: out,
      byFix: level.filter((run) => byFix.has(run.id)).length, byOwner: level.filter((run) => byOwner.has(run.id)).length,
      rate: level.length ? out / level.length : null,
    };
  });

  // Risk shares per project; the no-project group last.
  const projectOf = (run: Run) => records.projects.get(run.id) ?? null;
  const projects = [...new Set(work.map(projectOf))].sort((a, b) => (a === null ? 1 : 0) - (b === null ? 1 : 0) || (a ?? "").localeCompare(b ?? ""));
  const riskShares: ReportAssurance["riskShares"] = projects.map((project) => {
    const mine = work.filter((run) => projectOf(run) === project);
    const levels: ReportRiskShare[] = REPORT_RISKS.map((risk) => {
      const level = mine.filter((run) => run.risk.level === risk);
      const source = (name: Run["risk"]["source"]) => level.filter((run) => run.risk.source === name).length;
      return {
        risk, runs: level.length, share: mine.length ? level.length / mine.length : null,
        sources: { lead: source("lead"), area: source("area"), checks: source("checks"), owner: source("owner"), default: source("default") },
        withReason: level.filter((run) => !!run.risk.reason).length,
        escaped: level.filter((run) => deliveredByRun(run, null) && escaped(run)).length,
      };
    });
    const low = mine.filter((run) => run.risk.level === "low" && run.risk.reason).sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
    return {
      project, runs: mine.length, levels,
      lowReasons: {
        shown: low.slice(0, LOW_REASONS_SHOWN).map((run) => ({ runId: run.id, reason: run.risk.reason!.slice(0, LOW_REASON_CHARS), createdAt: run.createdAt })),
        more: Math.max(0, low.length - LOW_REASONS_SHOWN),
      },
    };
  });

  // The sample, for one kind of work that no second bot has to read: the
  // decisions taken on it in the window, by rate. Low-risk work is read by
  // nobody, easy work by the lead; a finding says something else of each.
  const sampleOf = (low: boolean) => {
    const decided = work.filter((run) => run.sample !== null && (run.risk.level === "low") === low);
    const drawn = sampledChains.filter((chain) => (chain.risk === "low") === low);
    const rates = [...new Set(decided.map((run) => run.sample!.rate))].sort((a, b) => a - b);
    return {
      decided: decided.length,
      sampled: decided.filter((run) => run.sample!.sampled).length,
      byRate: rates.map((rate) => {
        const at = decided.filter((run) => run.sample!.rate === rate);
        return { rate, decided: at.length, sampled: at.filter((run) => run.sample!.sampled).length };
      }),
      ends: endsOf(drawn),
      skipped: drawn.filter((chain) => chain.skipped).length,
      findings: findingsOf(drawn, records),
      spend: spendOf(placed.filter((item) => item.sampled && (item.risk === "low") === low).map((item) => item.row)),
    };
  };
  return {
    spend,
    reviews,
    riskShares,
    escapes,
    sampling: { rate: records.sampleRate, ...sampleOf(true) },
    leadRead: { ...sampleOf(false), sentBack: work.filter((run) => run.leadRead === "sent_back").length },
  };
}
