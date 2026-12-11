// Lead review of risky requests (SV-12): the shapes the server, the
// transcript and the app share. The rules are server/lead-review/.

/** What a lead may never approve: these always reach the owner, unreviewed.
 * - money: pays, buys, charges, refunds or moves money
 * - outbound: sends something outside (a message, a post, an upload, a push)
 * - destructive: deletes or overwrites something that cannot be restored
 * - secrets: reads, prints or moves passwords, keys, tokens or credentials
 * - above-level: needs more than the level the owner set (a sandbox
 *   widening, privilege, this computer's control, the app's own settings)
 * - unclear: the request cannot be read well enough to rule the rest out */
export const HARD_STOP_CLASSES = ["money", "outbound", "destructive", "secrets", "above-level", "unclear"] as const;
export type HardStopClass = (typeof HARD_STOP_CLASSES)[number];

/** Why a lead's review did not produce an answer: no answer in time, an
 * answer in the wrong shape, or the review call failed. */
export type LeadReviewFailure = "timeout" | "malformed" | "error";

/** What a card that reached the owner says about the lead's part in it. */
export type LeadReviewNote =
  /** The lead was not sure and says what it would do. */
  | { outcome: "unsure"; leadId: string; leadName: string; recommendation: "allow" | "deny"; reason: string }
  /** A request a lead may never approve; the lead was not asked. */
  | { outcome: "hard_stop"; stop: HardStopClass }
  /** The lead was asked and gave no usable answer. */
  | { outcome: "failed"; leadId: string; leadName: string; failure: LeadReviewFailure };
