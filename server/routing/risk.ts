// Task risk on a run (assurance-routing plan, slice 2, sections 4.1, 5.2
// and 5.3): how costly a mistake in the work would be. Risk decides how
// strongly Hattera checks the work, never which model does it (P2): the
// router reads it only to open a reviewing role's high-risk tiers.
//
// Rules:
// - Three levels, `low | normal | high`. The lead sets one with a one-line
//   reason for `low` and `high`; nothing set is `normal`.
// - `high_risk: true` is the old form of `risk: "high"`, accepted for one
//   release with a fixed reason.
// - A worker has no way to set it. Hattera raises it, never lowers it: a
//   declared risk area of the run's component (code projects, v1) raises it
//   when the brief's files match one at dispatch, or when the change a
//   `done` result left touches one. Work that changed what judges
//   it is raised too, at its result (ownChecksRaise).
// - A redo (previous_run) never goes below the earlier run's risk when an
//   area set that, nor below an area minimum; with no risk of its own it
//   keeps the earlier run's.
// - Task risk is not action risk (P9): what a tool call does is
//   risk-and-approvals' concern.
//
// Area patterns are path globs relative to the component's root: `*`
// matches within one path segment, a `**` segment matches any number of
// segments (none included), and everything else is literal.
import { unsettledOwnChecks, type CheckState, type OwnChecks } from "../../shared/check-state.ts";
import { RISK_AREA_LIMITS, type RiskArea } from "../../shared/projects.ts";

export const RISKS = ["low", "normal", "high"] as const;
export type Risk = (typeof RISKS)[number];
export const isRisk = (value: unknown): value is Risk => RISKS.includes(value as Risk);
/** Where a run's risk came from. `checks`: its work changed what judges it
 * (ownChecksRaise). `owner` is reserved for an owner's own
 * setting, which no surface writes yet. */
export const RISK_SOURCES = ["lead", "area", "checks", "owner", "default"] as const;
export type RiskSource = (typeof RISK_SOURCES)[number];
/** Where an area raised a run's risk: before it started, or at its done. */
export type RiskRaisedAt = "dispatch" | "done";


/** A run's risk as stored (0081). */
export interface RunRisk {
  level: Risk;
  source: RiskSource;
  /** Required for a lead-set low or high; an area's names its pattern and
   * the path that matched. */
  reason: string | null;
  /** Set when Hattera raised the level: an area, or `checks`. */
  raisedAt: RiskRaisedAt | null;
  /** The area pattern that raised it. */
  area: string | null;
}

export const DEFAULT_RISK: RunRisk = { level: "normal", source: "default", reason: null, raisedAt: null, area: null };

/** The fixed reason of a risk the old `high_risk: true` set. */
export const HIGH_RISK_ALIAS_REASON = "set with the old high_risk flag";

export const RISK_REASON_LIMIT = 300;

const rank = (risk: Risk) => RISKS.indexOf(risk);
export const riskAbove = (a: Risk, b: Risk) => rank(a) > rank(b);

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** What the lead asked for, before areas and a redo's floor. */
export interface RiskAsk {
  risk: Risk;
  reason?: string;
}

/** The lead's `risk`, `riskReason` and the old `highRisk` of an internal
 * body (camelCase); undefined when none was given. */
export function parseRiskAsk(raw: Record<string, unknown>): Parsed<RiskAsk | undefined> {
  if (raw.highRisk !== undefined && typeof raw.highRisk !== "boolean") return { ok: false, error: "high_risk is true or false; it is the old form of risk: \"high\"" };
  if (raw.risk !== undefined && !isRisk(raw.risk)) return { ok: false, error: "risk is low, normal or high: how costly a mistake in this work would be" };
  if (raw.riskReason !== undefined && typeof raw.riskReason !== "string") return { ok: false, error: "risk_reason is one line of text" };
  const reason = typeof raw.riskReason === "string" ? raw.riskReason.trim() : "";
  if (reason.length > RISK_REASON_LIMIT || /[\r\n]/.test(reason)) return { ok: false, error: `risk_reason is one line of at most ${RISK_REASON_LIMIT} characters` };
  const alias = raw.highRisk === true;
  if (alias && raw.risk !== undefined && raw.risk !== "high") return { ok: false, error: `high_risk is the old form of risk: "high" and contradicts risk: "${String(raw.risk)}"; send risk alone` };
  const risk = isRisk(raw.risk) ? raw.risk : alias ? "high" : undefined;
  if (risk === undefined) {
    if (reason) return { ok: false, error: "risk_reason goes with risk; set risk (low, normal or high) too" };
    return { ok: true, value: undefined };
  }
  if (risk !== "normal" && !reason && !alias) {
    return { ok: false, error: `risk "${risk}" needs a one-line risk_reason: what makes a mistake here ${risk === "high" ? "costly (money, auth, data loss, a migration)" : "cheap (easy to see and undo)"}` };
  }
  return { ok: true, value: { risk, ...(reason ? { reason } : alias && risk === "high" ? { reason: HIGH_RISK_ALIAS_REASON } : {}) } };
}

// ── Area patterns ───────────────────────────────────────────────────────

/** A path as an area sees it: relative to the component's root, `/`
 * separated, without `./` or empty steps; null when it cannot be one (it
 * steps out with `..`, or is absolute and outside `root`). */
export function areaPath(path: string, root?: string | null): string | null {
  let cleaned = path.trim().replaceAll("\\", "/");
  if (!cleaned) return null;
  if (cleaned.startsWith("/") || /^[A-Za-z]:\//.test(cleaned)) {
    const base = root ? `${root.replaceAll("\\", "/").replace(/\/+$/, "")}/` : null;
    if (!base || !cleaned.startsWith(base)) return null;
    cleaned = cleaned.slice(base.length);
  }
  const segments = cleaned.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (!segments.length || segments.includes("..")) return null;
  return segments.join("/");
}

/** Why a pattern cannot be an area, or null when it can. */
export function areaPatternProblem(pattern: string): string | null {
  if (!pattern.trim()) return "a risk area needs a pattern";
  if (pattern.length > RISK_AREA_LIMITS.patternLength) return `a risk area pattern is at most ${RISK_AREA_LIMITS.patternLength} characters`;
  if (pattern.startsWith("/") || pattern.startsWith("\\") || /^[A-Za-z]:/.test(pattern)) return `${JSON.stringify(pattern)} is absolute; a risk area pattern is relative to the component's root`;
  if (/[\\\r\n\t]/.test(pattern)) return `${JSON.stringify(pattern)} uses \\ or a control character; separate folders with /`;
  if (/[?[\]{}!]/.test(pattern)) return `${JSON.stringify(pattern)} uses ?, [ ], { } or !; a risk area pattern takes *, ** and plain names only`;
  const segments = pattern.split("/");
  if (segments.includes("..")) return `${JSON.stringify(pattern)} steps out of the component with ..`;
  if (segments.some((segment) => segment.includes("**") && segment !== "**")) return `${JSON.stringify(pattern)}: ** stands alone between slashes (as in server/**/billing.ts)`;
  return null;
}

/** The pattern as stored: trimmed, without `./` or empty steps, and a
 * trailing `/` read as everything under that folder. Call after
 * areaPatternProblem. */
export function normalizeAreaPattern(pattern: string): string {
  const trimmed = pattern.trim();
  const segments = trimmed.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (trimmed.endsWith("/")) segments.push("**");
  return segments.join("/");
}

/** One segment against a segment pattern with `*` wildcards. */
function segmentMatches(pattern: string, segment: string): boolean {
  const parts = pattern.split("*");
  if (parts.length === 1) return pattern === segment;
  const first = parts[0]!;
  const last = parts.at(-1)!;
  if (!segment.startsWith(first) || segment.length < first.length + last.length || !segment.endsWith(last)) return false;
  let at = first.length;
  const end = segment.length - last.length;
  for (const middle of parts.slice(1, -1)) {
    const found = segment.indexOf(middle, at);
    if (found === -1 || found + middle.length > end) return false;
    at = found + middle.length;
  }
  return true;
}

function segmentsMatch(pattern: readonly string[], path: readonly string[]): boolean {
  if (!pattern.length) return !path.length;
  const [head, ...rest] = pattern;
  if (head === "**") {
    for (let skip = 0; skip <= path.length; skip += 1) if (segmentsMatch(rest, path.slice(skip))) return true;
    return false;
  }
  return path.length > 0 && segmentMatches(head!, path[0]!) && segmentsMatch(rest, path.slice(1));
}

/** Whether a component-relative path (areaPath) matches an area pattern. */
export function matchesArea(pattern: string, path: string): boolean {
  return segmentsMatch(normalizeAreaPattern(pattern).split("/"), path.split("/"));
}

/** The highest area any of the paths matches, with the first path that
 * matched it; null when none does. Paths are taken through areaPath, so a
 * path outside the component matches nothing. */
export function highestArea(areas: readonly RiskArea[], paths: readonly string[], root?: string | null): { area: RiskArea; path: string } | null {
  let found: { area: RiskArea; path: string } | null = null;
  const cleaned = paths.map((path) => areaPath(path, root)).filter((path): path is string => path !== null);
  for (const area of areas) {
    if (found && !riskAbove(area.risk, found.area.risk)) continue;
    const path = cleaned.find((candidate) => matchesArea(area.pattern, candidate));
    if (path !== undefined) found = { area, path };
  }
  return found;
}

/** The reason an area raise is stored with. */
export const areaReason = (where: "brief" | "change", area: RiskArea, path: string) =>
  `${where === "brief" ? "the brief names" : "the change touches"} ${path}, in risk area ${area.pattern} (${area.risk})`;

// ── The run's risk at dispatch ──────────────────────────────────────────

/** What sets a new delegated run's risk: the lead's ask, the run it redoes
 * (previous_run), and the component's areas the brief's files match. */
export interface DispatchRiskInput {
  ask?: RiskAsk;
  previous?: RunRisk | null;
  areas?: readonly RiskArea[];
  files?: readonly string[];
  /** The component's root on this machine, to read absolute file paths. */
  root?: string | null;
}

/** The run's effective risk: the lead's level (or the redo's, when the lead
 * set none), raised to the redo's floor when an area set the earlier one,
 * then to the highest area the brief's files match. Never lowered. */
export function dispatchRisk(input: DispatchRiskInput): RunRisk {
  let risk: RunRisk = input.ask
    ? { level: input.ask.risk, source: "lead", reason: input.ask.reason ?? null, raisedAt: null, area: null }
    : input.previous ? { ...input.previous } : { ...DEFAULT_RISK };
  // The lead may raise a redo's risk, or lower its own earlier judgement,
  // but never below what an area set.
  if (input.previous?.source === "area" && riskAbove(input.previous.level, risk.level)) risk = { ...input.previous };
  const matched = input.areas?.length && input.files?.length ? highestArea(input.areas, input.files, input.root) : null;
  if (matched && riskAbove(matched.area.risk, risk.level)) {
    risk = { level: matched.area.risk, source: "area", reason: areaReason("brief", matched.area, matched.path), raisedAt: "dispatch", area: matched.area.pattern };
  }
  return risk;
}

/** The raise a `done` result's change calls for, or null when no area it
 * touches is above the run's risk. */
export function doneRaise(current: Risk, areas: readonly RiskArea[], changedPaths: readonly string[]): RunRisk | null {
  const matched = areas.length && changedPaths.length ? highestArea(areas, changedPaths) : null;
  if (!matched || !riskAbove(matched.area.risk, current)) return null;
  return { level: matched.area.risk, source: "area", reason: areaReason("change", matched.area, matched.path), raisedAt: "done", area: matched.area.pattern };
}

/** The raise for work that changed what judges it (check-own.ts), or may
 * have: at least `normal`, where the seeded policy reviews every lasting
 * change, so a low risk never lets it by unread. The reviewer then settles
 * whether the change to the checks was asked for. */
export function ownChecksRaise(current: Risk, own: OwnChecks | null): RunRisk | null {
  if (own === null || !riskAbove("normal", current)) return null;
  const path = own.files[0]?.path;
  return { level: "normal", source: "checks", reason: path === undefined ? "it is not known whether the change touches what judges it" : `the change touches ${path}, which judges it`, raisedAt: "done", area: null };
}

/** Whether the work changed what judges it and was not shown to pass the
 * checks it started with: it does not pass them (`failed`), or nothing told
 * (`no_verdict`, also when it is not known whether it changed any). Read from
 * its result: the raise says it only of work that was below `normal`. */
export function changedChecks(run: { result?: unknown }): "failed" | "no_verdict" | null {
  const state = (run.result as { checkState?: CheckState } | null | undefined)?.checkState;
  return unsettledOwnChecks(state) === null ? null : state!.kind === "start_checks_failed" ? "failed" : "no_verdict";
}

/** Work that must be read before it goes on, and why: high risk, or changed
 * checks (what ownChecksRaise raises for). An independent review reads it;
 * with none to be had it waits for the owner, who alone may accept it. Every
 * other work goes on without a review where nothing independent can do one. */
export function mustBeRead(run: { risk: Pick<RunRisk, "level">; result?: unknown }): "high" | "checks" | null {
  return run.risk.level === "high" ? "high" : changedChecks(run) !== null ? "checks" : null;
}

/** One line on a run's risk, as the lead reads it. */
export function riskLine(risk: RunRisk): string {
  const where = risk.raisedAt ? `, raised ${risk.source === "checks" ? "because the work changed its own checks" : "by a risk area"} at ${risk.raisedAt}` : "";
  return `risk: ${risk.level} (${risk.source}${where}${risk.reason ? `: ${risk.reason}` : ""})`;
}
