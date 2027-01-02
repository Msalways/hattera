// How strongly a run's work is checked (assurance-routing plan, sections
// 4.2 and 5.4; owner decisions D3 and D4). Pure rules; the review chain
// (review-chain.ts) acts on them.
//
// - A role's definition carries an assurance policy per task risk (0082):
//   review off, only for a lasting result, or always; the rework rounds a
//   blocking review buys; another bot's review preferred (with none, the work
//   goes on and says so) or required (it waits). A delegated root run freezes its role's policy at creation,
//   so an owner edit never changes a live chain.
// - Seeds: a doing role is not reviewed at low risk, is reviewed at normal
//   risk only when its result is lasting (one rework round, another bot's
//   review preferred), and always at high risk (two rounds, one required). A reviewing role (writer class `reader`) and
//   the knowledge role are never reviewed: reviews are not reviewed.
// - "Lasting" in v1: the run worked in a writing workspace and left a
//   non-empty change there (the workspace stamp its result carries). A
//   result with no workspace (an answer, a draft, a file outside a
//   workspace) is not known to be lasting: v1 has no record of what such a
//   run wrote (the write log is not built). So it is reviewed only where
//   review is `always`, which the seeds set at high risk.
// - Easy work is read by the lead (leadReads): at normal risk, where the seeds
//   ask for a review of a lasting change, a second bot is not sent for when
//   the lead's own report already holds the whole change and the project's
//   tests passed on it. Somebody else than its maker still reads it, and the
//   lead is told that it is the one.
// - A chain starts on a `done` result, a `done_unverified` one (a worker
//   with no submit_result whose commits passed Hattera's checks, C12), or a
//   `partial` one that left a change in its workspace (C10). Nothing is
//   reviewed that delivered nothing (blocked, too_big, failed) or whose
//   text alone came back (unstructured: no workspace, or no commits; the
//   lead reads it).
import { createHash } from "node:crypto";

import { DOING_ASSURANCE, UNCHECKED_ASSURANCE, type AssurancePolicy, type AssuranceStep, type Level, type WriterClass } from "../../shared/routing.ts";
import type { DelegatedResult } from "./delegate.ts";
import { matterLines } from "./matters.ts";
import type { Risk } from "./risk.ts";
import type { Run } from "./runs.ts";
import { isUnsettled, type OwnCheckReason, type OwnChecks } from "../../shared/check-state.ts";
import { namedFiles, ownCheckNames } from "../workspaces/check-state.ts";

export { DOING_ASSURANCE, UNCHECKED_ASSURANCE };

const KNOWLEDGE_ROLE_ID = "knowledge";

/** The policy a role gets when it is made, or when its writer class
 * changes (roles.ts): its class's seed. */
export function seedAssurance(roleId: string, writerClass: WriterClass): AssurancePolicy {
  return writerClass === "reader" || roleId === KNOWLEDGE_ROLE_ID ? UNCHECKED_ASSURANCE : DOING_ASSURANCE;
}

/** A stored policy read back; null when it is not one. */
export function parseAssurance(value: unknown): AssurancePolicy | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const step = (found: unknown): AssuranceStep | null => {
    const item = found as Partial<AssuranceStep> | null;
    if (!item || typeof item !== "object") return null;
    if (item.review !== "off" && item.review !== "lasting" && item.review !== "always") return null;
    if (!Number.isInteger(item.rounds) || (item.rounds as number) < 0) return null;
    if (item.diversity !== "preferred" && item.diversity !== "required") return null;
    return { review: item.review, rounds: item.rounds as number, diversity: item.diversity };
  };
  const low = step(raw.low);
  const normal = step(raw.normal);
  const high = step(raw.high);
  return low && normal && high ? { low, normal, high } : null;
}

/** Whether a result is lasting in v1: a change left in a writing
 * workspace (its stamp). See the file comment for the limit. */
export function isLasting(result: Pick<DelegatedResult, "workspace"> | null): boolean {
  const stamp = result?.workspace;
  return stamp !== undefined && stamp.purpose !== "review" && stamp.diff.files > 0;
}

/** Whether a result delivered work a review can judge: `done`,
 * `done_unverified` (C12), or a `partial` that left a change (C10). */
export function deliveredWork(result: Pick<DelegatedResult, "status" | "workspace"> | null): boolean {
  return result !== null && (result.status === "done" || result.status === "done_unverified" || (result.status === "partial" && isLasting(result)));
}

/** What a chain start reads of the ended run. */
export interface ChainStartInput {
  policy: AssurancePolicy | null;
  risk: Risk;
  result: DelegatedResult | null;
}

/** Why the run's work is reviewed, with its round limit and diversity, or
 * null when it is not. */
export function reviewDue(input: ChainStartInput): { step: AssuranceStep; lasting: boolean; why: string } | null {
  const { policy, result } = input;
  if (!policy || !result) return null;
  const lasting = isLasting(result);
  // C10: a partial result is reviewed when it left a change; nothing is
  // reviewed that delivered nothing.
  if (!deliveredWork(result)) return null;
  const step = policy[input.risk];
  if (step.review === "off") return null;
  if (step.review === "lasting" && !lasting) return null;
  const why = step.review === "always" ? `risk ${input.risk}: always reviewed` : `risk ${input.risk}: the result left a lasting change`;
  return { step, lasting, why };
}

/** Whether a run's work can require a review when it ends: a root run
 * whose frozen policy does not turn review off at its risk. Ahead of need
 * (reviewer lookup plan 4.4): the delegate reply's note and Needs you's
 * item read it, before any chain exists. */
export function reviewPossible(run: { parentRunId: string | null; assurance: AssurancePolicy | null; risk: { level: Risk } }): boolean {
  return run.parentRunId === null && run.assurance !== null && run.assurance[run.risk.level].review !== "off";
}

/** Whether the lead is the one who reads this work, in place of a second bot.
 * Every one of these must be known to hold; what is not known sends for the
 * second bot, as before.
 * - It was easy, by the level it was handed out at. What learning from
 *   results or the risk raised is above that.
 * - Normal risk, where the policy asks for a review of a lasting change. High
 *   risk, and a policy that always asks, stay as they are.
 * - A first try that says it is done: what was sent back once, or fixes work
 *   that was already delivered, is read by another bot.
 * - Another bot than the one that did the run asked for it (whoever else made
 *   some of it: review-chain.ts leadIsReader), and its report holds the whole
 *   change. A change too long for that, or one Hattera cannot show all of,
 *   would have to be opened first.
 * - The project's tests ran on this very commit and passed, and they cover it.
 * - Of what judges it, the work changed at most the text of tests, which is in
 *   the report like the rest. Ordinary work does: a rename reaches its test.
 *   Where a test is gone or off, or the command or its settings are others, a
 *   reader of the change does not see what no longer runs. */
export function leadReads(run: Pick<Run, "botId" | "requester" | "previousRunId" | "fixesRunId" | "reviewGroupId" | "risk">, result: DelegatedResult | null, step: AssuranceStep, level: Level | null): boolean {
  if (level !== "easy" && level !== "very_easy") return false;
  if (run.risk.level !== "normal" || step.review !== "lasting") return false;
  if (run.previousRunId !== null || run.fixesRunId !== null || run.reviewGroupId || result?.status !== "done") return false;
  if (!run.requester || !run.botId || run.requester.botId === run.botId) return false;
  const stamp = result.workspace;
  if (!stamp?.patch || stamp.purpose !== "slice") return false;
  const state = result.checkState;
  if (state?.kind !== "passed" && !isUnsettled(state)) return false;
  if (state.sha !== stamp.headSha || !state.commands.some((command) => command.kind === "test" && command.outcome === "passed")) return false;
  if (state.notCovered || state.coverageUnknown || (state.kind === "passed" && state.onlyChecks !== false)) return false;
  return !state.ownChecks || seenInChange(state.ownChecks);
}

/** What a reader of the change sees of a changed test. One that moved may be
 * where, or under a name, its runner no longer looks, which the change does
 * not show. */
const READABLE: ReadonlySet<OwnCheckReason> = new Set(["edited", "extended", "new"]);

/** Whether all the work did to what judges it is in the change to read. */
export const seenInChange = (own: OwnChecks): boolean =>
  own.unread === undefined && own.count > 0 && own.count === own.files.length && own.files.every((file) => READABLE.has(file.why));

/** The changed tests that the lead has to judge. `failed`: with those tests as
 * they were, the work does not pass. */
export interface ChangedTests {
  failed: boolean;
  ownChecks: OwnChecks;
}

/** What a word about them is kept under: another commit, or another test that
 * turns up, is not what was judged. */
export const judgedTests = (run: Pick<Run, "result">, { ownChecks }: ChangedTests): string =>
  `changed tests ${createHash("sha256").update(JSON.stringify([(run.result as DelegatedResult | null)?.workspace?.headSha ?? null, ...ownChecks.files.map((file) => file.path).sort()])).digest("hex")}`;

/** What the lead is told of tests its work changed, in the report and again
 * where the work is held for its word. */
export const changedTestsLine = (runId: string, changed: ChangedTests): string =>
  `It changed tests that judge it: ${namedFiles(ownCheckNames(changed.ownChecks), changed.ownChecks.count)}. ${changed.failed ? "With those tests as they were, it does not pass" : "Nothing shows that it passes those tests as they were"}. So read their lines first: does each still ask for what the person wants, or was it changed to let the work through? If the work and its tests are right, call request_review with only run_id ${runId} before you say it is done; until then it cannot be merged.`;

/** What the lead is told of work it is the reader of. */
export const leadReadsLine = (runId: string, matters?: readonly string[], changed: ChangedTests | null = null): string => [
  `No second bot reads this work: it was easy, the project's tests passed on its commit, and the whole change is in this report. You are its reader. Compare the change with what you asked before you pass it on. If it is not that, redo it with previous_run ${runId}; if you cannot tell, have a reviewer look at it with related_run ${runId}.`,
  ...(changed ? [changedTestsLine(runId, changed)] : []),
  ...matterLines(matters),
].join("\n");
