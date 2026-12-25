/** Canonical runtime-event shapes, as they ride the live wire and the
 * inspector log. Single home in shared/ so the server contracts, the client
 * store, and the inspector panel cannot drift; server/contracts.ts and
 * server/thread-events.ts re-export these under their historical names. */
import type { AskQuestion } from "./ask-question.ts";
import type { LastingAllow } from "./lasting-allow.ts";
import type { ToolFacts, ToolResultFacts } from "./tool-events.ts";

export type DriverKind = string;
export type InstanceId = string;
export type ThreadId = string;
export type TurnId = string;

export interface ModelVariantOption {
  id: string;
  label: string;
}

export interface ModelVariantState {
  options: ModelVariantOption[];
  currentValue?: string;
}

// Subset of upstream's 49-member ProviderRuntimeEvent union — the ~12 types
// the recipe says to start with, sharing one base. `raw` carries the
// native protocol message when a consumer needs to see behind the
// normalization.
export interface RuntimeEventBase {
  eventId: string;
  provider: DriverKind;
  providerInstanceId?: InstanceId;
  threadId: ThreadId;
  createdAt: string;
  turnId?: TurnId;
  itemId?: string;
  requestId?: string;
  raw?: { source: string; payload: unknown };
  /** Text the provider's own client produced instead of the model (an API
   * error it reports as a reply). Rendered like any other item, but not a
   * sign that the model received or acted on the prompt. */
  synthetic?: boolean;
}

/** Text the provider's own client wrote instead of the model (an API error
 * it reports as a reply): RuntimeEventBase.synthetic. */
export function fromProviderClient(event: Pick<RuntimeEventBase, "synthetic">): boolean {
  return event.synthetic === true;
}

/** `engine`: the engine's own message named the model. `switch_ack`: the
 * engine accepted an explicit model switch without echoing the model, which
 * is then the id that was sent. `requested`: no engine answer; `model` is a
 * copy of what was asked, or absent. */
export type SessionModelSource = "engine" | "switch_ack" | "requested";

export type RuntimeEvent = RuntimeEventBase &
  (
    | {
        type: "session.started"; sessionId: string | null; model?: string | null;
        /** Where `model` came from (rnd/spikes/SP-3-actual-model.md). Absent
         * from a driver that does not say: read it as `requested`. */
        modelSource?: SessionModelSource;
        /** the provider refused the turn's resumeCursor and this new session
         * was started from the turn's recoveryText */
        rebuilt?: boolean;
      }
    | { type: "session.model-variants"; model: string; variants: ModelVariantState }
    | { type: "session.exited"; reason?: string }
    | { type: "turn.started" }
    | {
        type: "turn.retrying";
        /** 1-based: the retry about to be launched (1 = first relaunch). */
        attempt: number;
        delayMs: number;
        /** Why this failure was judged retry-worthy (classifyError's reason). */
        reason: string;
      }
    | {
        type: "turn.completed";
        ok: boolean;
        stopReason?: string | null;
        cost?: number | null;
        denials?: string[];
        /** THIS turn's token total, as the provider reports it at the end.
         * The one figure the harness accumulates — thread.token-usage.updated
         * is a live indicator whose meaning differs per driver (a per-call
         * delta, a thread total, a per-step figure) and must never be summed. */
        usage?: import("./token-usage.ts").TokenUsage;
      }
    | {
        /** A resumable terminal: the turn exhausted its model/tool budget,
         * and a structured handoff was persisted. The harness may start a
         * `Continue:` thread automatically; an assigned turn's requester gets
         * the handoff with the stop instead (server/turn-continuation.ts). */
        type: "cap.exhausted";
        /** Absolute path to the persisted handoff for the dead turn. */
        handoffPath: string;
        /** What stopped the turn without a final answer. */
        reason: "cap";
      }
    | {
        type: "turn.wait_started";
        /** The computer resource this turn queued behind (e.g. "computer:box:bx_…"). */
        resource: string;
        /** Where this turn sat in the resource's arrival-ordered waitlist when
         * the wait began (#1652). */
        position?: number;
        /** Who held the computer when the wait began, if the holder was known. */
        holder?: { name: string; task?: string };
      }
    | {
        type: "turn.wait_ended";
        resource: string;
        holder?: { name: string; task?: string };
        /** How long the turn actually waited. */
        waitedMs: number;
        /** acquired: the claim landed; stopped: the turn was stopped or
         * cancelled while waiting; parked: the wait ceiling settled the turn
         * for resume (#1651); gave_up: the pre-parking ceiling, kept so
         * recorded logs still replay. */
        outcome: "acquired" | "gave_up" | "parked" | "stopped";
      }
    | {
        type: "item.started";
        itemType: "tool" | "reasoning";
        title?: string;
        /** The shell command the call runs, on one redacted line of at most
         * 200 characters, for the chip and the Verify card. Absent for calls
         * that run no command (a Read, a fetch). */
        summary?: string;
        /** Bounded, redacted display preview; never raw tool arguments. */
        input?: string;
        /** What the call does, typed, when the driver maps this tool (SV-02).
         * Bounded and redacted. Absent: only the row above describes it. */
        tool?: ToolFacts;
      }
    | { type: "item.updated"; itemType: "tool" | "reasoning"; tokens?: number | null }
    | {
        type: "item.completed"; itemType: "tool"; ok: boolean; output?: string;
        /** The typed result of a mapped call (SV-02): exit code, tail, failures. */
        result?: ToolResultFacts;
      }
    | { type: "item.completed"; itemType: "assistant_text"; text: string }
    /** Provider-generated raster bytes. This event is folded into the
     * private attachment store and is never forwarded to renderer SSE: a
     * multi-megabyte base64 result belongs in one durable message URL, not
     * duplicated through every connected window. */
    | { type: "item.completed"; itemType: "assistant_image"; data: string; alt?: string }
    | { type: "content.delta"; streamKind: "assistant_text" | "reasoning_text"; delta: string }
    | {
        type: "request.opened";
        requestType: "permission" | "question";
        tool: string;
        summary: string;
        /** Complete native shell input and its effective working directory.
         * Used for exact-command grants; never reconstructed from a display
         * summary, tool title, or argv. Absent when either value is unknown. */
        command?: { command: string; cwd: string };
        /** The paths the tool's own input names (an edit's file_path, a
         * search's folder), whole and unredacted, for rules that judge where
         * an action lands (the lead review's hard stop). Never shown; absent
         * when the engine does not say. */
        paths?: string[];
        choices?: string[];
        /** A provider's structured ask (Claude's AskUserQuestion): the whole
         * set of questions, each with its own options, so the card can offer
         * them instead of an Allow/Deny a person cannot answer. */
        questions?: AskQuestion[];
        /** Where the ask came from: a harness tool call ("tool" — the
         * default, and what every event before this field implied), or a
         * block parsed out of model-authored final output ("output", only in
         * event logs the removed Computer engine wrote). Cards and logs can
         * badge the latter as agent-composed; untrusted-input rules apply
         * either way. */
        origin?: "tool" | "output";
        approvalScope?: "local-computer";
        /** Provider asks to widen its configured sandbox. Only explicit Full
         * access may answer this automatically; Auto/remembered grants may not. */
        requiresExplicitApproval?: boolean;
        /** Whether the provider's own automatic reviewer was running when it
         * raised this request. Only providers that can tell set it: Claude
         * reports the effective permission mode in its init frame, and starts
         * in Manual without a word when Auto is unavailable for the model.
         * "inactive" means this ask is not a reviewer's verdict, so the app's
         * own safe-Auto rules may answer it; unset means nobody knows. */
        nativeReview?: "active" | "inactive";
        /** False when the engine offers no one-time yes for this request:
         * it can be denied, or allowed through one of `lastingAllows` when
         * the owner picks it. Nothing may answer it with a plain yes. */
        allowOnce?: false;
        /** With `allowOnce: false`: who would hold the lasting yes, the agent
         * (Hattera can neither see nor remove it) or Hattera. */
        lastingHeldBy?: "agent" | "hattera";
        /** A lasting yes can be kept: one of `lastingAllows` when they are
         * named, otherwise this exact action for the rest of the session, by
         * the driver ("Always allow this session"). Unset when answers are
         * one-shot. */
        allowSession?: boolean;
        /** The lasting yeses this request can take, each its own choice. */
        lastingAllows?: LastingAllow[];
      }
    | {
        type: "request.resolved";
        behavior: "allow" | "deny" | "answer";
        /** who decided: a person, auto mode, the ask's own timeout, the
         * harness (turn ended / settings changed), or nobody — the answerer
         * was already gone and the action never ran */
        source: "user" | "auto" | "timeout" | "system" | "unavailable" | "peer";
        approvalScope?: "local-computer";
      }
    | {
        type: "thread.token-usage.updated"; input: number; output: number; cachedInput?: number;
        /** False when any token field or model step was unreported. */
        tokensReported?: boolean;
        /** What the model's window held on the most recent model call — the
         * whole prompt, cache reads included — and the window's size when the
         * driver knows it. The figure that predicts the next message's cost. */
        contextTokens?: number; contextWindow?: number;
      }
    // `setup: true` marks a failure the user fixes by installing or
    // configuring something, not by retrying — the UI offers setup instead.
    // `terminal: true` records failure of the complete turn, rather than a
    // transient error or a legacy provider's diagnostic during cancellation.
    // `claudeUpdate: true` narrows a setup failure to "this Claude Code is
    // too old for the model": the UI offers to run `claude update` for them.
    // `trialCredit`: the trial's Claude credit refused the call (used up, no
    // longer on this Cloud, paused for now, or too little left for this
    // request); its engine stops offering itself only when used up or gone
    // (server/cloud-credit-provider.ts).
    // `quotaResetsAt`: the account's usage limit refused the turn and the
    // engine reported when that window resets (epoch milliseconds); the
    // quota ledger keeps the account limited until then (P1-12).
    | { type: "runtime.error"; message: string; setup?: boolean; terminal?: boolean; claudeUpdate?: boolean; trialCredit?: "used_up" | "ended" | "paused" | "too_low"; quotaResetsAt?: number }
    /** Something the person should know that did not fail the turn — for
     * example, a saved model the engine no longer offers was replaced. */
    | { type: "runtime.notice"; message: string }
  );

export type RuntimeEventListener = (event: RuntimeEvent) => void;
