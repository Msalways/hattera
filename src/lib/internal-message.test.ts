// The readable line of every message Hattera writes between bots, read off
// what the server's own writers write: a change of their words that this page
// would no longer understand fails here. The few texts runtime.ts writes in
// place are pinned to its source at the end.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import type { Message } from "@/state/store";
import { failedTurnTool } from "../../shared/failed-turn";
import { setLocale } from "./i18n";
import { checkReportLine, internalMessageLine } from "./internal-message";

// By glob, so the page's compiler never walks into server code.
const modules = import.meta.glob(["../../server/routing/{delegate,review-chain,failures,room-thread-runs}.ts", "../../server/{incidents,aside-queue,peer-provenance}.ts"]);
type Writers = Record<string, (...args: unknown[]) => string>;
let w: Writers;
beforeAll(async () => {
  setLocale("en");
  w = Object.assign({}, ...await Promise.all(Object.values(modules).map((load) => load()))) as Writers;
}, 60_000);

const RUN = "01MB8HAAAAAAAAAAAAAAAAAAAA";
const REVIEW = "01MB8HBBBBBBBBBBBBBBBBBBBB";
const CHAIN = "01MB8HCCCCCCCCCCCCCCCCCCCC";
const scout = { botId: "scout", name: "Scout", color: "blue" };
const result = (patch: object = {}) => ({ status: "done", summary: "The price list is in prices.csv. All 12 shops are in it.", artifacts: [], openQuestions: [], proposedSplit: [], ...patch });
const run = (patch: object = {}) => ({
  id: RUN, threadId: "thread-1", requested: { instanceId: "instance-a", model: "model-y" }, actualModel: null, modelIdentity: { known: false }, previousRunId: null,
  risk: { level: "normal", reason: "r", source: "policy" }, workspaceId: null, brief: { title: "Compare prices", brief: { goal: "Compare the prices", doneCheck: "a list" } }, result: result(), ...patch,
});
const finding = (patch: object = {}) => ({
  id: "f1", round: 1, severity: "blocking", reviewerSeverity: "blocking", text: "Two shops have last year's price.", evidence: "prices.csv:4", repeats: null, breaks: null, breaksVerified: false,
  forLead: null, fate: "open", fateReason: null, response: null, responseEvidence: null, ...patch,
});
const chain = (patch: object = {}) => ({ id: CHAIN, workRunId: RUN, anchorRunId: RUN, groupId: null, state: "passed", risk: "normal", round: 1, rounds: 2, sampled: false, accepted: null, unreviewedFor: null, endReason: "approved", ...patch });
const report = (c: object, found: object[] = [], group: object | null = null) =>
  w.chainReport!(chain(c), { get: () => run(), reviewedByAnother: () => true, changedChecks: () => null, leadJudges: () => null }, [], found, group);
const finished = (patch: object) => w.leadReport!(run(), { result: result(patch) }, { tokens: null, durationMs: null });

const text = (body: string, patch: Partial<Message> = {}) => internalMessageLine({ role: "bot", kind: "text", text: body, from: scout, ...patch });
/** As it comes back into the conversation of the bot that handed it on. */
const back = (body: string) => text(`@Scout replied to the delegated task:\n\n${body}`);
const row = (name: string) => internalMessageLine({ role: "bot", kind: "activity", tool: { name, ok: false }, from: scout });
/** As another bot's words land in a bot's own conversation. */
const delivered = (body: string) => internalMessageLine({ role: "user", kind: "text", text: body, peerAsk: { botId: "pepper", name: "Pepper" } });
const handedOn = (body: string) => delivered(w.withPeerProvenance!(body, { botName: "Pepper", delivery: "delegate_bot", origin: { kind: "user", request: "Compare prices" } } as never));

describe("a job's result", () => {
  it.each([
    ["done", "Scout finished the job: The price list is in prices.csv. All 12 shops are in it."],
    ["done_unverified", "Scout finished without a report of its own: The price list is in prices.csv. All 12 shops are in it."],
    ["partial", "Scout finished part of the job: The price list is in prices.csv. All 12 shops are in it."],
    ["blocked", "Scout is stuck: The price list is in prices.csv. All 12 shops are in it."],
    ["too_big", "Scout says the job is too big: The price list is in prices.csv. All 12 shops are in it."],
    ["failed", "Scout couldn't finish the job: The price list is in prices.csv. All 12 shops are in it."],
    ["unstructured", "Scout stopped without a report. Last words: The price list is in prices.csv. All 12 shops are in it."],
  ])("%s", (status, line) => {
    expect(back(finished({ status }))).toBe(line);
    // the copy in the two bots' own channel has no "replied" in front
    expect(text(finished({ status }))).toBe(line);
  });

  it("failed or interrupted, whole and as the first line a row keeps", () => {
    const failed = w.leadReport!(run(), { failureClass: "quota", failure: "The account has no credit left." }, { tokens: null, durationMs: null });
    expect(text(failed)).toBe("Scout couldn't finish the job: The account has no credit left.");
    expect(row(`Delegation to @Quill failed — ${failed.split("\n", 1)[0]}`)).toBe("Quill couldn't finish the job.");
    expect(row(failed.split("\n", 1)[0]!)).toBe("Scout couldn't finish the job.");
    expect(back(w.interruptedReport!(run(), "crash", null))).toBe("Scout's job was interrupted after it reported: The price list is in prices.csv. All 12 shops are in it.");
    expect(row(w.interruptedReport!(run({ result: null }), "upgrade", "so far").split("\n", 1)[0]!)).toBe("Scout's job was interrupted when Hattera stopped or restarted.");
    expect(row(w.interruptedReport!(run({ result: null }), "computer_lost", null).split("\n", 1)[0]!)).toBe("Scout's job was interrupted.");
  });

  it("is cut at a whole sentence and names no run", () => {
    const line = back(finished({ summary: `Run ${RUN} is the base; run ${RUN} was compared with it in full. ${"More words follow here. ".repeat(20)}` }))!;
    expect(line).not.toContain("01MB8H");
    expect(line.length).toBeLessThan(230);
    expect(line.endsWith("here.")).toBe(true);
  });
});

describe("a check", () => {
  it("passed, with and without a note", () => {
    expect(back(report({}))).toBe("Scout's work passed the check.");
    expect(back(report({}, [finding({ severity: "minor", text: "The list is not sorted." }), finding({ id: "f2", severity: "minor", text: "One name is cut." })])))
      .toBe("Scout's work passed the check, with a note: The list is not sorted. (and 1 more)");
  });

  it("not passed: the finding in words, the open one first, without the report's own marks", () => {
    const found = [finding({ fate: "fixed", text: "Was wrong before." }), finding({ id: "f2", breaks: "a list", breaksVerified: true, forLead: "unclear", response: "disputed" })];
    expect(back(report({ state: "blocked" }, found))).toBe("Scout's work did not pass the check: Two shops have last year's price.");
  });

  it("not finished, not possible, or not needed", () => {
    expect(back(report({ state: "unreviewed", endReason: "no verdict" }))).toBe("The check of Scout's work did not finish.");
    expect(back(report({ state: "unreviewed", unreviewedFor: "no_reviewer" }))).toBe("Scout's work was not checked: no other bot could do it.");
    expect(back(report({ state: "unreviewed", accepted: { reason: "fine", by: "lead", at: 1, runId: null } }))).toBe("Scout's work was accepted without a check.");
  });

  it("of a group's combined work", () => {
    const group = { label: "Price pages", covered: [RUN] };
    const of = { groupId: "g", workspaceId: "ws-1", headSha: "a".repeat(40) };
    expect(back(report(of, [], group))).toBe('The combined work of "Price pages" passed the check.');
    expect(back(report({ ...of, state: "blocked" }, [finding()], group))).toBe("The combined work of \"Price pages\" did not pass the check: Two shops have last year's price.");
    expect(back(report({ ...of, state: "unreviewed" }, [], group))).toBe('The check of the combined work of "Price pages" did not finish.');
  });

  it("one step of it, by the bot that did that step", () => {
    const step = (kind: string, ended: string, verdict = "") => `${kind} run ${REVIEW} of review chain ${CHAIN} ended ${ended}${verdict && ` (verdict ${verdict})`}; the chain's end reports it.`;
    expect(back(step("Review", "succeeded", "approve"))).toBe("Scout checked the work and approved it.");
    expect(back(step("Review", "succeeded", "changes"))).toBe("Scout checked the work and asked for changes.");
    expect(back(step("Review", "succeeded"))).toBe("Scout checked the work.");
    expect(back(step("Rework", "succeeded"))).toBe("Scout reworked the job and handed it in again.");
    expect(row(`Delegation to @Scout failed — ${step("Review", "failed")}`)).toBe("Scout couldn't finish checking the work.");
    expect(row(`Delegation to @Scout failed — ${step("Rework", "cancelled")}`)).toBe("Scout couldn't finish reworking the job.");
  });

  it("waiting for something only the person can settle", () => {
    for (const reason of ["no_model", "no_reviewer", "no_independent_model", "makers_unknown"]) {
      const line = row(w.waitingNoticeText!(chain(), reason, null))!;
      expect(line).toMatch(/^A check is waiting: .+\. See Needs you\.$/);
      expect(line).not.toMatch(/01MB8H|review chain/);
      expect(row(w.waitingNoticeText!(chain(), reason, "Price pages"))).toBe(line);
    }
  });

  it("is read off a result card only when the card tells of a check", () => {
    expect(checkReportLine(report({}), "Scout")).toBe("Scout's work passed the check.");
    expect(checkReportLine(finished({}), "Scout")).toBeNull();
  });
});

describe("a job handed on", () => {
  const brief = (title: string, step?: { step: string; text: string }) =>
    w.briefText!({ title, brief: { goal: "Compare the prices", doneCheck: "a list" }, ...(step ? { chain: step } : {}) }, RUN, true);

  it("a first job, in the bot's own conversation and in the channel of the two", () => {
    expect(handedOn(brief("Compare prices"))).toBe("Job: Compare prices");
    expect(text(brief("Compare prices"))).toBe("Job: Compare prices");
  });

  it("a check, and work that was sent back with what was found", () => {
    const bundle = w.reviewBundle!({ chain: chain(), work: run(), diff: null, checkout: null, earlier: [], reviewRole: "verifier" });
    expect(handedOn(brief("Review: Compare prices", { step: "review", text: bundle }))).toBe("Check this work: Compare prices");
    const rework = w.reworkText!(chain(), run(), { id: REVIEW }, [finding({ severity: "minor", text: "A note." }), finding(), finding({ id: "f3", text: "No totals." })]);
    expect(handedOn(brief("Rework: Compare prices", { step: "rework", text: rework }))).toBe("Sent back, Compare prices: Two shops have last year's price. (and 1 more)");
  });

  it("going on after a wait or a restart", () => {
    expect(handedOn(w.resumeNote!({ id: RUN }))).toBe("The job goes on: the usage limit has reset.");
    expect(handedOn(w.rerunNote!({ id: RUN }))).toBe("The job starts again: Hattera restarted.");
    expect(handedOn(`[Run ${RUN} goes on: its workspace is yours again. Carry on with the brief above.]`)).toBe("The job goes on: its folder is free again.");
  });
});

describe("notes into a conversation", () => {
  it("a retry, a word in passing and a report of trouble", () => {
    const retry = (note: string) => `[Retry requested by Pepper, your Chief of Staff, after this thread's last run stopped.${note} Continue the request above from where it stopped and finish it. If the same problem comes back, say exactly what is blocking and stop.]`;
    expect(delivered(retry(""))).toBe("Pepper asked to try again.");
    expect(delivered(retry(" Note from Pepper: Use the new key."))).toBe("Pepper asked to try again: Use the new key.");
    expect(delivered(w.asideEnvelope!("Pepper", "The shop list moved to shops.md."))).toBe("Note from Pepper: The shop list moved to shops.md.");
    const incident = w.incidentText!({ kind: "failed", bot: { id: "scout", name: "Scout" }, threadId: "thread-1", title: "Prices", detail: "no credit left" }, { count: 1, mayRetry: true, muted: false });
    expect(delivered(incident)).toBe('Something went wrong: Scout\'s run in its thread #Prices failed: "no credit left".');
  });

  it("a job that never started, was stopped, was taken or went on", () => {
    expect(row(failedTurnTool(`Delegated run ${RUN} never started: no free slot in a day\ncheck state: x`).name)).toBe("A job never started: no free slot in a day");
    expect(row(`Cancelled run ${RUN}: not needed any more`)).toBe("A job was stopped: not needed any more");
    expect(row(`Cancelled run ${RUN}, and with it 2 more: not needed any more`)).toBe("3 jobs were stopped: not needed any more");
    expect(row(`Stopped run ${RUN} delegated from here: the owner stopped the conversation that asked for it`)).toBe("A job was stopped: the owner stopped the conversation that asked for it");
    expect(row(`Stopped 2 runs (${RUN}, ${REVIEW}) delegated from here: the owner stopped it`)).toBe("2 jobs were stopped: the owner stopped it");
    expect(row(w.startLine!("Scout", RUN))).toBe("Scout took the job");
    expect(row(w.resumeLine!("Scout", RUN))).toBe("Scout went on with the job");
  });
});

describe("a room's result card, where its row is quoted", () => {
  it.each([
    ["done", "Scout finished the job."], ["too_big", "Scout says the job is too big."], ["failed", "Scout couldn't finish the job."],
    ["succeeded", "Scout finished the job."], ["cancelled", "Scout's job was stopped."], ["interrupted", "Scout's job was interrupted."],
  ])("%s", (status, line) => expect(row(`Scout: run ${RUN} ${status}`)).toBe(line));

  it("a job that could not be picked up again", () => {
    expect(row("Delegation to @Scout failed — Delegated run could not recover")).toBe("Scout couldn't finish the job.");
  });
});

describe("what stays as it is", () => {
  it("a person's words, a bot's own words, plain replies and ordinary rows", () => {
    const passed = report({});
    expect(internalMessageLine({ role: "user", kind: "text", text: passed })).toBeNull();
    expect(internalMessageLine({ role: "user", kind: "text", text: `[Delegated run ${RUN}: x]` })).toBeNull();
    expect(text(passed, { turnId: "turn-1" })).toBeNull();
    expect(text("Review passed, and here is what I found.")).toBeNull();
    expect(back("Here are the prices.")).toBeNull();
    expect(delivered("Can you check the prices?")).toBeNull();
    expect(row("Bash")).toBeNull();
    expect(row("error: The model is not available")).toBeNull();
    expect(row("Delegation to @Scout failed — the teammate was deleted")).toBeNull();
  });
});

// Texts runtime.ts writes in place, spelled out above: the words they are read by.
it("runtime.ts still writes the texts spelled out here", () => {
  const source = readFileSync(new URL("../../server/runtime.ts", import.meta.url), "utf8");
  for (const words of [
    "replied to the delegated task:\\n\\n${",
    "`Delegation to @${targetName} failed — ${failureChip}`",
    '`${wake.step === "review" ? "Review" : "Rework"} run ${run.id} of review chain ${wake.chainId} ended ${run.status}${verdict ? ` (verdict ${verdict})` : ""}; ',
    "`${worker.name}: run ${run.id} ${runCard.outcome ?? runCard.runStatus}`",
    '"Delegated run could not recover"',
    "`Delegated run ${run.id} never started: ${",
    "`Cancelled run ${wake.runId}${wake.stopped.length > 1 ? `, and with it ${wake.stopped.length - 1} more` : \"\"}: ${wake.reason}`",
    "`Stopped ${runs} delegated from here: ${wake.reason}`",
    "`${wake.stopped.length} runs (${wake.stopped.join(\", \")})`",
    "`[Run ${run.id} goes on: its workspace is yours again.",
    "`[Retry requested by ${peerName(from.name)}, your Chief of Staff, after this thread's last run stopped.${note ? ` Note from ${peerName(from.name)}: ",
  ]) expect(source).toContain(words);
});
