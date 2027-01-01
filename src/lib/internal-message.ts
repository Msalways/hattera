// The short line a person reads for a message Hattera wrote between bots: a
// brief handed on, a job's result, the end of a check, a note on a job that
// waited, stopped or never began. Those texts are written for the model that
// reads them (run ids, states, what it may do next) and stay exactly as they
// are; this only reads them for the screen, which keeps the whole text one
// click away. Anything it does not know is null and is drawn as it always was.
//
// Each shape is the client twin of one server writer, named beside it.
// internal-message.test.ts feeds it what those writers write, so a change of
// their words fails there.
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { Message } from "@/state/store";
import { failedTurnCause } from "../../shared/failed-turn";
import { peerLine } from "./peer-message";
import { replySnippet } from "./replies";

type Internal = Pick<Message, "role" | "kind" | "text" | "tool" | "from" | "turnId" | "peerAsk">;

const LIMIT = 180;
/** A cut at a sentence's end keeps at least this much. */
const ENOUGH = 40;

/** Words out of a report as part of one line: without the id of a run, and
 * cut after the last whole sentence that fits. */
function words(text: string): string {
  const plain = replySnippet(text.replace(/\b[Rr]un(?:'s)? [0-9A-HJKMNP-TV-Z]{26}\b/g, t("internalMessage.thatJob")), 10_000);
  if (plain.length <= LIMIT) return plain;
  const end = [...plain.slice(0, LIMIT).matchAll(/[.!?](?=\s)/g)].at(-1)?.index ?? 0;
  return end >= ENOUGH ? plain.slice(0, end + 1) : replySnippet(plain, LIMIT);
}

/** `key` with the words, or `bare` when the text carries none. */
const said = (key: LocaleKey, bare: LocaleKey, text: string | undefined, values: Record<string, string> = {}): string => {
  const found = text ? words(text) : "";
  return found ? t(key, { ...values, text: found }) : t(bare, values);
};

// ── What was found ──────────────────────────────────────────────────────

/** A finding's own words, without what the report adds after them. */
const findingWords = (text: string) => text.replace(/ (?:\[(?:breaks the brief:|for the lead:|answers:|repeats )|\((?:rework|evidence): ).*$/, "");

/** `first` finding in words, and how many more there are. */
function withFinding(key: LocaleKey, bare: LocaleKey, found: readonly string[], values: Record<string, string>): string {
  const line = said(key, bare, found[0] && findingWords(found[0]), values);
  return found.length > 1 ? t("internalMessage.andMore", { line, count: String(found.length - 1) }) : line;
}

/** The blocking findings of a check's end (review-chain.ts chainReport): those
 * still open, else all of them. */
function blocking(report: string): string[] {
  const all = [...report.matchAll(/^- \[[^\]\n]+\] round \d+ blocking, ([\w-]+): (.*)$/gm)];
  const open = all.filter((match) => match[1] === "open");
  return (open.length ? open : all).map((match) => match[2]!);
}

const notes = (report: string) => [...report.matchAll(/^- \[[^\]\n]+\] round \d+: (.*)$/gm)].map((match) => match[1]!);

// ── Reports that come back ──────────────────────────────────────────────

const RESULT: Record<string, readonly [LocaleKey, LocaleKey]> = {
  done: ["internalMessage.result.done", "internalMessage.result.doneBare"],
  done_unverified: ["internalMessage.result.noReport", "internalMessage.result.noReportBare"],
  partial: ["internalMessage.result.partial", "internalMessage.result.partialBare"],
  blocked: ["internalMessage.result.blocked", "internalMessage.result.blockedBare"],
  too_big: ["internalMessage.result.tooBig", "internalMessage.result.tooBigBare"],
  failed: ["internalMessage.result.failed", "internalMessage.result.failedBare"],
  unstructured: ["internalMessage.result.unstructured", "internalMessage.result.unstructuredBare"],
};

/** How a job ended that never reported. */
const CARD: Record<string, LocaleKey> = {
  succeeded: "internalMessage.result.doneBare",
  cancelled: "internalMessage.result.cancelled",
  interrupted: "internalMessage.interrupted.other",
};

const field = (report: string, name: string) => new RegExp(`^${name}: (.*)$`, "m").exec(report)?.[1];

/** A check's end, as the lead reads it (review-chain.ts chainReport). */
export function checkReportLine(report: string, name: string): string | null {
  const group = /^Review of group "(.+?)" (passed|blocked|did not finish)\b/.exec(report);
  if (group) {
    const values = { group: group[1]! };
    if (group[2] === "passed") return withFinding("internalMessage.group.passedNote", "internalMessage.group.passed", notes(report), values);
    if (group[2] === "blocked") return withFinding("internalMessage.group.blocked", "internalMessage.group.blockedBare", blocking(report), values);
    return t("internalMessage.group.unfinished", values);
  }
  if (/^Review passed: run \S+/.test(report)) return withFinding("internalMessage.check.passedNote", "internalMessage.check.passed", notes(report), { name });
  if (/^Review blocked: \d+ blocking finding/.test(report)) return withFinding("internalMessage.check.blocked", "internalMessage.check.blockedBare", blocking(report), { name });
  if (/^Unreviewed: run \S+ review did not finish/.test(report)) return t("internalMessage.check.unfinished", { name });
  if (report.startsWith("Not reviewed, and accepted without a review by ")) return t("internalMessage.check.accepted", { name });
  if (report.startsWith("Not reviewed: nobody else could review run ")) return t("internalMessage.check.nobody", { name });
  return null;
}

/** What comes back to the bot that handed a job on. `name`: who did it. */
function reportLine(report: string, name: string): string | null {
  // delegate.ts leadReport
  if (report.startsWith("Delegated run finished [run id: ")) {
    const [key, bare] = RESULT[/^status: (\w+)/m.exec(report)?.[1] ?? ""] ?? RESULT.done!;
    return said(key, bare, field(report, "summary"), { name });
  }
  if (/^Delegated run failed \([^)\n]*\) \[run id: /.test(report)) return said("internalMessage.result.failed", "internalMessage.result.failedBare", field(report, "failure"), { name });
  // delegate.ts interruptedReport
  const cut = /^Delegated run interrupted \(([^)\n]*)\) \[run id: /.exec(report);
  if (cut) {
    const restart = cut[1]!.startsWith("Hattera ");
    return said("internalMessage.interrupted.after", restart ? "internalMessage.interrupted.restart" : "internalMessage.interrupted.other", field(report, "summary"), { name });
  }
  if (report.startsWith("Delegated run could not recover")) return t("internalMessage.result.failedBare", { name });
  // runtime.ts deliverRequesterWake, one step of a check
  const step = /^(Review|Rework) run \S+ of review chain \S+ ended (\w+)(?: \(verdict (\w+)\))?;/.exec(report);
  if (step) {
    const ended = step[2] === "succeeded";
    if (step[1] === "Rework") return t(ended ? "internalMessage.rework.done" : "internalMessage.rework.failed", { name });
    if (!ended) return t("internalMessage.review.failed", { name });
    return t(step[3] === "approve" ? "internalMessage.review.approve" : step[3] === "changes" ? "internalMessage.review.changes" : "internalMessage.review.done", { name });
  }
  return checkReportLine(report, name);
}

// ── What is handed on ───────────────────────────────────────────────────

/** The first message of a job (delegate.ts briefText), with a check's or a
 * rework's orders in it (review-chain.ts reviewBundle, reworkText). */
function briefLine(text: string): string | null {
  const head = /^\[Delegated run \S+: (.+)\]$/m.exec(text.split("\n", 1)[0]!);
  if (!head) return null;
  const title = words(head[1]!.replace(/^(?:Review|Rework): /, ""));
  if (/^You review the (?:work of run|integration of review group) /m.test(text)) return t("internalMessage.brief.review", { title });
  if (/^Rework, round \d+ of \d+: /m.test(text)) {
    const found = [...text.matchAll(/^- \[[^\]\n]+\] (blocking|minor): (.*)$/gm)].filter((match) => match[1] === "blocking").map((match) => match[2]!);
    return withFinding("internalMessage.brief.rework", "internalMessage.brief.reworkBare", found, { title });
  }
  return t("internalMessage.brief.job", { title });
}

/** The notes a job's own thread or a bot's conversation gets. */
function noteLine(text: string): string | null {
  // failures.ts resumeNote, delegate.ts rerunNote, runtime.ts onLeaseGranted
  const again = /^\[Run \S+ (resumes: the account's usage window|runs again: Hattera restarted|goes on: its workspace)/.exec(text)?.[1];
  if (again) return t(again.startsWith("resumes") ? "internalMessage.again.limit" : again.startsWith("runs") ? "internalMessage.again.restart" : "internalMessage.again.folder");
  // runtime.ts retry_thread
  const retry = /^\[Retry requested by (.+?), your Chief of Staff, after this thread's last run stopped\.(?: Note from .+?: (.*?))? Continue the request above /.exec(text);
  if (retry) return said("internalMessage.retryNote", "internalMessage.retry", retry[2], { name: retry[1]! });
  // aside-queue.ts asideEnvelope
  const aside = /^\[aside from @(.+?) — peer context[^\]\n]*\]\n([\s\S]*?)\n\[end aside\]/.exec(text);
  if (aside) return t("internalMessage.aside", { name: aside[1]!, text: words(aside[2]!) });
  // incidents.ts incidentText
  const incident = /^\[Incident report from Hattera — [^\]\n]*\]\n(.+)/.exec(text);
  if (incident) return t("internalMessage.incident", { text: words(incident[1]!) });
  return null;
}

// ── Rows ────────────────────────────────────────────────────────────────

function rowLine(row: string, from: string): string | null {
  // runtime.ts reportUnstartedRun
  const never = /^Delegated run \S+ never started: (.*)/.exec(row);
  if (never) return said("internalMessage.neverStarted", "internalMessage.neverStartedBare", never[1]);
  // runtime.ts reportCancelledRuns
  const cancelled = /^Cancelled run [^\s:,]+(?:, and with it (\d+) more)?: (.*)/.exec(row);
  const stopped = cancelled ? null : /^Stopped (?:run \S+|(\d+) runs \([^)]*\)) delegated from here: (.*)/.exec(row);
  const ended = cancelled ?? stopped;
  if (ended) {
    const count = cancelled ? 1 + Number(ended[1] ?? 0) : Number(ended[1] ?? 1);
    return t(count === 1 ? "internalMessage.stoppedOne" : "internalMessage.stoppedMany", { count: String(count), text: words(ended[2]!) });
  }
  // review-chain.ts waitingNoticeText
  const waiting = /^(?:Run \S+ review|The review of group ".+?") \(review chain \S+\) is waiting(?:: ([^.;(]+))?/.exec(row);
  if (waiting) return said("internalMessage.waiting", "internalMessage.waitingBare", waiting[1]);
  // room-thread-runs.ts startLine, resumeLine
  const took = /^(.+) (?:took run \S+ on its own thread|(resumed) run \S+ after its account's quota reset)$/.exec(row);
  if (took) return t(took[2] ? "internalMessage.took.again" : "internalMessage.took.job", { name: took[1]! });
  // runtime.ts roomRunCardMessage: a result card's own row, in a preview
  const card = /^(.+): run \S+ ([a-z_]+)$/.exec(row);
  const ending = card && (CARD[card[2]!] ?? RESULT[card[2]!]?.[1]);
  if (ending) return t(ending, { name: card[1]! });
  // runtime.ts announceDelegatedTurn: the first line of a report, as a row
  const failed = /^(?:Delegation to @(.+?) failed|Send failed) — (.*)/.exec(row);
  return reportLine(failed ? failed[2]! : row, failed?.[1] ?? from);
}

/** The line a person reads for this message, or null for one that is drawn
 * as it stands: a person's own words, a bot's own, and every other row. */
export function internalMessageLine(message: Internal): string | null {
  const from = message.from?.name ?? t("room.fallbackBot");
  if (message.kind === "activity") {
    const row = message.tool?.name;
    return row ? rowLine(failedTurnCause(row) ?? row, from) : null;
  }
  const text = message.text ?? "";
  if (message.kind !== "text" || !text) return null;
  if (message.role === "user") {
    // Only what another bot or Hattera delivered here, never a person's line.
    const body = peerLine(message)?.body;
    return body ? briefLine(body) ?? noteLine(body) : null;
  }
  // A turn's own answer is the bot speaking.
  if (message.turnId) return null;
  const reply = /^@(.+?) replied to the delegated task:\n\n([\s\S]*)$/.exec(text);
  return reply ? reportLine(reply[2]!, message.from?.name ?? reply[1]!) : reportLine(text, from) ?? briefLine(text);
}
