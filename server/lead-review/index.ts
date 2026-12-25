// Lead review of risky requests (SV-12).
//
// Under Approve for me the engine's own reviewer runs ordinary work unasked;
// a request it still leaves for a person used to become a card for the owner.
// Now, where the owner allows it, a lead looks first:
//
// - Who reviews. In a room: the room's lead. In a bot's own chat: the
//   owner's Chief of Staff for that bot's team. Nobody, or the requester
//   itself: the owner, as before.
// - What it reviews. Only a permission request the engine left for a person
//   (verdict source native-approval) on a turn running at Approve for me,
//   not driven by a Cloud guest, and only when the room's or the bot's
//   switch is on (on unless turned off). Never a question: a bot's question
//   always reaches the owner. Never a hard stop (hard-stops.ts): those go to
//   the owner unreviewed. The lead decides one action within the owner's
//   level and never raises it: a sandbox widening, this computer's control,
//   or anything a level above Approve for me would cover is a hard stop.
// - How. One bounded, tool-free review call (reviewPermission, which every
//   engine family implements: drivers/review-call.ts), outside the lead's
//   own conversation, with the request and its context passed as untrusted
//   data (prompt.ts). It runs on the lead's own engine; when that engine
//   cannot review (it is not ready, or its call fails before answering) it
//   runs on another connected engine, still as the lead: the lead's name,
//   role and standing instructions are in the prompt (reviewers.ts chooses
//   the engines). No answer in LEAD_REVIEW_TIMEOUT_MS, an answer in any
//   other shape, or an error on every engine tried: the owner's card,
//   saying the lead could not review it. Only when no engine anywhere can
//   review does the request go straight to the owner.
// - Outcomes. approve: the request is allowed and the conversation shows a
//   quiet line with the lead's reason. not_needed: the request is denied and
//   the requesting bot is told why, so it can adapt. unsure: the owner's
//   card, with the lead's recommendation, listed in Needs you as its own kind.
// - Every lead decision is a decision-log row (source lead-review, with the
//   reviewer and the engine it ran on), and a line or a card in the
//   conversation.
import type { ApprovalMode } from "../../shared/approval-mode.ts";
import type { LeadReviewFailure, LeadReviewNote } from "../../shared/lead-review.ts";
import type { AutoVerdictSource } from "../auto-approve.ts";
import { ONCE } from "../../shared/lasting-allow.ts";
import type { RequestOutcome } from "../contracts.ts";
import type { DecisionReviewer, NewDecisionRow } from "../decision-log.ts";
import { hardStop, type HardStop } from "./hard-stops.ts";
import { parseLeadVerdict, reviewPrompt, type LeadVerdict } from "./prompt.ts";
import type { DataFolderGuard } from "./data-folder.ts";

/** How long a lead has to answer. Long enough for a small model's one-shot
 * over a short prompt; short enough that a turn waiting on it does not look
 * stuck. Past it the owner decides. */
export const LEAD_REVIEW_TIMEOUT_MS = 30_000;
/** Reviews running at once; past it a request goes to the owner. */
export const LEAD_REVIEW_MAX_ACTIVE = 4;

/** The engine one review attempt runs on, as the decision log names it. */
export interface ReviewEngine {
  instanceId: string;
  name: string;
  /** Not the lead's own engine: another one reviewing as the lead. */
  fallback: boolean;
}

/** One engine's isolated, tool-free review call (reviewPermission). */
export interface LeadReviewer {
  engine: ReviewEngine;
  review: (prompt: string, signal: AbortSignal) => Promise<string>;
}

export interface LeadCandidate {
  id: string;
  name: string;
  /** The lead's title, as its profile says. */
  title?: string;
  /** The lead's standing instructions (its persona), bounded in the prompt. */
  instructions?: string;
  /** Engines to review on, in order: the lead's own first when it can,
   * then fallbacks. The next is tried only when one fails before answering. */
  reviewers?: readonly LeadReviewer[];
}

export interface LeadReviewRequest {
  threadId: string;
  requestId: string;
  tool: string;
  summary: string;
  command?: { command: string; cwd: string };
  /** The paths the tool's own input names, when the engine gave them. */
  paths?: readonly string[];
  /** Where a path lands relative to Hattera's data folder, for the
   * requester (hard-stops.ts, data-folder.ts). */
  dataFolders?: DataFolderGuard;
  requiresExplicitApproval?: boolean;
  /** False when the engine offers no one-time yes. A lead only ever allows
   * once, so such a request is the owner's. */
  allowOnce?: false;
  approvalScope?: "local-computer";
  /** A permission, not a question. */
  permission: boolean;
  guestDriven: boolean;
  /** The level the requesting turn runs at. */
  level: ApprovalMode;
  /** Why the app did not answer it itself (autoVerdict). */
  verdictSource: AutoVerdictSource | undefined;
  requester: { id: string; name: string; leadReview?: boolean };
  /** The room the request was made in, if any. */
  room?: { id: string; name: string; brief: string; leadReview?: boolean };
  /** The conversation's title, for a bot's own chat. */
  chatTitle?: string;
}

export type OwnerWhy = "question" | "guest" | "level" | "source" | "off" | "hard-stop" | "no-lead" | "self" | "no-review" | "busy" | "not-once";
export type LeadRoute =
  | { to: "owner"; why: OwnerWhy; hardStop?: HardStop }
  | { to: "lead"; lead: LeadCandidate & { reviewers: readonly LeadReviewer[] } };

export interface LeadReviewActions {
  /** The owner's card, as before lead review, with the lead's note and the
   * engine the review last ran on (for the decision log). */
  showCard(note?: LeadReviewNote, engine?: ReviewEngine): void;
  /** Answer the provider's request. */
  answer(decision: { behavior: "allow" | "deny"; message?: string }): Promise<RequestOutcome | "failed">;
  /** A quiet status line in the conversation. */
  line(text: string): void;
  /** The request still belongs to a live turn. */
  isCurrent(): boolean;
}

export interface LeadReviewDeps {
  /** The room's lead, or the requester's Chief of Staff outside a room. */
  leadFor(request: LeadReviewRequest): LeadCandidate | undefined;
  /** The conversation's recent messages, oldest first. */
  excerpt(threadId: string): Array<{ who: string; text: string }>;
  log(row: NewDecisionRow): void;
  timeoutMs?: number;
  maxActive?: number;
}

/** Who sees this request: the owner (and why), or a lead. Pure apart from
 * the lead lookup. */
export function leadRoute(request: LeadReviewRequest, leadFor: LeadReviewDeps["leadFor"], active = 0, maxActive = LEAD_REVIEW_MAX_ACTIVE): LeadRoute {
  if (!request.permission) return { to: "owner", why: "question" };
  if (request.guestDriven) return { to: "owner", why: "guest" };
  if (request.level !== "auto") return { to: "owner", why: "level" };
  if (request.verdictSource !== "native-approval") return { to: "owner", why: "source" };
  const on = request.room ? request.room.leadReview !== false : request.requester.leadReview !== false;
  if (!on) return { to: "owner", why: "off" };
  const stop = hardStop({
    tool: request.tool,
    summary: request.summary,
    command: request.command?.command,
    cwd: request.command?.cwd,
    paths: request.paths,
    dataFolders: request.dataFolders,
    requiresExplicitApproval: request.requiresExplicitApproval,
    approvalScope: request.approvalScope,
  });
  if (stop) return { to: "owner", why: "hard-stop", hardStop: stop };
  if (request.allowOnce === false) return { to: "owner", why: "not-once" };
  const lead = leadFor(request);
  if (!lead) return { to: "owner", why: "no-lead" };
  if (lead.id === request.requester.id) return { to: "owner", why: "self" };
  if (!lead.reviewers?.length) return { to: "owner", why: "no-review" };
  if (active >= maxActive) return { to: "owner", why: "busy" };
  return { to: "lead", lead: { ...lead, reviewers: lead.reviewers } };
}

/** The decision-log fields a card's note adds. */
export function reviewerOfNote(note: LeadReviewNote, engine?: ReviewEngine): DecisionReviewer {
  const on = engine ? { engine } : {};
  switch (note.outcome) {
    case "unsure": return { botId: note.leadId, botName: note.leadName, verdict: "unsure", recommendation: note.recommendation, reason: note.reason, ...on };
    case "failed": return { botId: note.leadId, botName: note.leadName, verdict: "failed", failure: note.failure, ...on };
    case "hard_stop": return { verdict: "hard_stop", stop: note.stop };
  }
}

const shortAction = (request: LeadReviewRequest) => {
  const text = (request.command?.command ?? request.summary).replace(/\s+/g, " ").trim().replace(/`/g, "'");
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
};

/** What the requesting bot is told when its lead turns a request down. */
export function deniedMessage(lead: string, verdict: Extract<LeadVerdict, { verdict: "not_needed" }>): string {
  return `${lead}, reviewing for the owner, says this is not needed: ${verdict.reason}${verdict.alternative ? ` Instead: ${verdict.alternative}` : ""} Change your approach rather than asking again for the same action.`;
}

class ReviewFailed extends Error {
  readonly failure: LeadReviewFailure;
  readonly engine: ReviewEngine | undefined;
  constructor(failure: LeadReviewFailure, engine?: ReviewEngine) {
    super(failure);
    this.failure = failure;
    this.engine = engine;
  }
}

type Lead = Extract<LeadRoute, { to: "lead" }>["lead"];

export function createLeadReview(deps: LeadReviewDeps) {
  const timeoutMs = deps.timeoutMs ?? LEAD_REVIEW_TIMEOUT_MS;
  const maxActive = deps.maxActive ?? LEAD_REVIEW_MAX_ACTIVE;
  /** Reviews running now, by `${threadId}:${requestId}`. */
  const pending = new Map<string, AbortController>();

  /** The verdict and the engine that gave it. One clock covers every
   * engine tried. An engine whose call fails (not signed in, not installed,
   * a refused request) hands over to the next; an answer in the wrong shape
   * is the lead's answer and is not asked again elsewhere. */
  async function ask(lead: Lead, request: LeadReviewRequest, controller: AbortController): Promise<{ verdict: LeadVerdict; engine: ReviewEngine }> {
    const prompt = reviewPrompt({
      leadName: lead.name,
      leadRole: request.room ? "room-lead" : "chief",
      ...(lead.title ? { leadTitle: lead.title } : {}),
      ...(lead.instructions ? { leadInstructions: lead.instructions } : {}),
      requesterName: request.requester.name,
      place: request.room ? "room" : "chat",
      placeName: request.room?.name ?? request.chatTitle ?? "",
      brief: request.room?.brief ?? "",
      request: { tool: request.tool, summary: request.summary, command: request.command?.command, cwd: request.command?.cwd },
      excerpt: deps.excerpt(request.threadId),
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopped = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new ReviewFailed("timeout"));
      }, timeoutMs);
      timer.unref?.();
      controller.signal.addEventListener("abort", () => reject(new ReviewFailed("timeout")), { once: true });
    });
    try {
      for (const [index, reviewer] of lead.reviewers.entries()) {
        let reply: string;
        try {
          reply = await Promise.race([reviewer.review(prompt, controller.signal), stopped]);
        } catch (error) {
          if (error instanceof ReviewFailed) throw new ReviewFailed(error.failure, reviewer.engine);
          if (controller.signal.aborted || index === lead.reviewers.length - 1) throw new ReviewFailed("error", reviewer.engine);
          continue;
        }
        const verdict = parseLeadVerdict(reply);
        if (!verdict) throw new ReviewFailed("malformed", reviewer.engine);
        return { verdict, engine: reviewer.engine };
      }
      throw new ReviewFailed("error");
    } finally {
      clearTimeout(timer);
      stopped.catch(() => {});
    }
  }

  async function run(lead: Lead, request: LeadReviewRequest, actions: LeadReviewActions, key: string, controller: AbortController) {
    const row = {
      threadId: request.threadId, requestId: request.requestId, botId: request.requester.id, botName: request.requester.name,
      tool: request.tool, summary: request.summary,
    };
    let verdict: LeadVerdict | undefined;
    let engine: ReviewEngine | undefined;
    let failure: LeadReviewFailure | undefined;
    try {
      ({ verdict, engine } = await ask(lead, request, controller));
    } catch (error) {
      failure = error instanceof ReviewFailed ? error.failure : "error";
      engine = error instanceof ReviewFailed ? error.engine : undefined;
    } finally {
      pending.delete(key);
    }
    // The request settled elsewhere (its turn stopped, the engine's own
    // timer): nothing is left to answer.
    if ((controller.signal.aborted && controller.signal.reason === "resolved") || !actions.isCurrent()) return;
    if (!verdict) {
      const note: LeadReviewNote = { outcome: "failed", leadId: lead.id, leadName: lead.name, failure: failure ?? "error" };
      // The card's own card-shown row carries this note (runtime).
      actions.showCard(note, engine);
      return;
    }
    const reviewer: DecisionReviewer = {
      botId: lead.id, botName: lead.name, verdict: verdict.verdict, reason: verdict.reason,
      ...(engine ? { engine } : {}),
      ...(verdict.verdict === "unsure" ? { recommendation: verdict.recommendation } : {}),
      ...(verdict.verdict === "not_needed" && verdict.alternative ? { alternative: verdict.alternative } : {}),
    };
    if (verdict.verdict === "unsure") {
      actions.showCard({ outcome: "unsure", leadId: lead.id, leadName: lead.name, recommendation: verdict.recommendation, reason: verdict.reason }, engine);
      return;
    }
    const allow = verdict.verdict === "approve";
    const outcome = await actions.answer(verdict.verdict === "approve" ? { behavior: "allow" } : { behavior: "deny", message: deniedMessage(lead.name, verdict) });
    if (!actions.isCurrent()) return;
    // The provider never took the answer: say so, and decide nothing more.
    if (outcome === "failed" || outcome === "unavailable") {
      if (outcome === "failed") actions.line(`notice: ${lead.name}'s review of ${request.requester.name}'s \`${shortAction(request)}\` could not be delivered to the engine.`);
      return;
    }
    if (allow && outcome !== "allowed-once") {
      actions.line(`notice: The engine rejected ${request.requester.name}'s \`${shortAction(request)}\` although ${lead.name} approved it.`);
      return;
    }
    deps.log({ ...row, decision: allow ? "auto-approved" : "auto-denied", source: "lead-review", reviewer, reach: ONCE });
    actions.line(allow
      ? `notice: ${lead.name} approved ${request.requester.name}'s \`${shortAction(request)}\`: ${verdict.reason}`
      : `notice: ${lead.name} turned down ${request.requester.name}'s \`${shortAction(request)}\`: ${verdict.reason}${verdict.verdict === "not_needed" && verdict.alternative ? ` Instead: ${verdict.alternative}` : ""}`);
  }

  return {
    /** Route one request the app did not answer itself: the owner's card
     * now (with a hard stop's note), or a lead's review that ends in an
     * answer, a line, or the owner's card. */
    consider(request: LeadReviewRequest, actions: LeadReviewActions): LeadRoute {
      const route = leadRoute(request, deps.leadFor, pending.size, maxActive);
      if (route.to === "owner") {
        actions.showCard(route.hardStop ? { outcome: "hard_stop", stop: route.hardStop.stop } : undefined);
        return route;
      }
      const key = `${request.threadId}:${request.requestId}`;
      const controller = new AbortController();
      pending.set(key, controller);
      void run(route.lead, request, actions, key, controller).catch((error) => {
        console.error("[lead-review] A review could not finish.", error);
      });
      return route;
    },
    /** The request settled without the lead (its turn stopped, the engine
     * timed it out): stop that review. */
    resolved(threadId: string, requestId: string): void {
      pending.get(`${threadId}:${requestId}`)?.abort("resolved");
    },
    /** Reviews running now. */
    active: () => pending.size,
  };
}

export type LeadReview = ReturnType<typeof createLeadReview>;
