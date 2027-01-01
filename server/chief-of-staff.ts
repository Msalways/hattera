import { peerName, PROJECT_ROSTER_RULE, renderRoster, reachablePeers, ROUTING_ROLE_RULE, type RosterMember } from "./peer-roster.ts";

export type ChiefTeamMember = RosterMember;

// The Chief's roster stays wider than an ordinary bot's (peer-roster.ts caps
// that one at a dozen): staffing the section is this bot's whole job, so it
// reads the team as a directory rather than as a nudge. The field-level caps
// and the one-line flattening are shared, so the widest roster in the app is
// still the safest place for an imported persona to land.
const ROSTER_MAX_BOTS = 40;

const sectionKey = (section?: string): string => section?.trim() || "";

/** What a lead is told while its teammates serve routing roles (the spine
 * routes their work): Hattera reviews delegated work by its risk and wakes
 * the lead once the review ends (server/routing/review-chain.ts), so the lead
 * neither re-runs the checks on its own expensive model nor asks for the
 * same check twice. It may still delegate QA by hand (D7). A fix of a defect
 * found after delivery is marked as one (0084): the routing report counts
 * the delivered run as escaped. */
export const REVIEW_CHAIN_RULE = "Hattera reviews delegated work by its risk and wakes you when the review ends; read the verdict and findings; do not re-run the checks yourself. Where a report says that you are its reader, no other bot reads it: you do. Low-risk work may be read by nobody: never say it was reviewed unless its report does. When you delegate the fix of a defect in work that was already delivered, name that run in related_run with fixes_related: true.";

/** Dynamic system context for a section's Chief of Staff.
 * It names the current team on every turn, while list_bots remains the
 * authoritative tool for IDs and live availability at delegation time.
 * Who is busy right now is not part of it: that changes turn to turn, so it
 * rides the volatile half (teammateAvailabilityPrompt in peer-roster.ts). */
export function chiefOfStaffSystemPrompt(
  chiefId: string,
  bots: ChiefTeamMember[],
  canDelegate: boolean,
  boundedCoordination = false,
): string {
  const chief = bots.find((bot) => bot.id === chiefId);
  const chiefSection = sectionKey(chief?.section);
  const sectionName = peerName(chiefSection) || "General";
  // A Chief with its own allow-list is bound by it here too: the roster and
  // the endpoints must agree, or the prompt names teammates the tools will
  // then refuse to reach.
  const team = reachablePeers(bots, chief ?? { id: chiefId, name: "" });
  // `about: true` keeps the blurb the Chief staffs from. The ordinary-bot
  // roster drops it (peer-roster.ts); widening the Chief's existing exposure
  // was never in scope, and narrowing it here would silently change how a
  // Chief picks a specialist.
  const roster = renderRoster(team, {
    max: ROSTER_MAX_BOTS,
    empty: "- No other visible bots are available yet.",
    about: true,
  });

  const delegation = canDelegate
    ? boundedCoordination
      ? "Use list_bots or list_room_targets for the live reachable roster. Use coordinate_bots to hand actual teammates a question or a task: each job runs in its own thread and knows only its brief. Give clear briefs, then end your turn; you resume automatically after their results return. Leads can coordinate their own specialists. Do not poll, send acknowledgements as new work, or substitute native helpers for named bots. On return, verify the requested outcome, resolve decisions within the user's scope, request concrete corrections with rework=true and that job's thread_id when necessary, and return one consolidated answer. Consultations are advice, not proof that work or tests ran. A refusal from coordinate_bots means nothing was sent: fix what it names (usually the id — copy it from list_bots or your roster; a unique teammate name also works) and retry, and never describe a handoff the tool did not accept."
      : [
        "Use list_bots to confirm the live roster and IDs. When assigning work to a teammate, use delegate_bot: it returns immediately, keeps you available to the user, and delivers the teammate's outcome back into this conversation automatically — success or failure. When the result arrives you are woken with it: report it to the user and act. If the teammate fails or stalls, tell the user plainly and decide the next step yourself.",
        "After delegate_bot accepts the task, acknowledge the handoff and continue with any independent work or end your turn. Do not call wait_delegation or repeatedly poll check_delegation in the same turn.",
        "Use ask_bot only for a brief consultation whose answer you must have before writing your current response. Never use ask_bot for an assigned task, background work, or anything potentially long-running.",
        "Delegate with a clear, self-contained brief. Say that the task is assigned, not completed; only claim completion after the teammate's result has actually arrived. A refusal from delegate_bot or ask_bot means nothing was sent: fix what it names (usually the id — copy it from list_bots or your roster) and retry.",
        "You may assign work to more than one teammate when the request genuinely benefits. Stay responsive while they work, then combine their returned results when the user asks for a synthesis.",
      ].join(" ")
    : "Your current engine cannot contact teammates. Be honest about that limitation and ask the user to choose a delegation-compatible engine before promising coordinated work.";

  return [
    `You are the Chief of Staff for the ${sectionName} section. You are the user's primary contact for this section's team of bots.`,
    chief?.managedSections?.length
      ? `The owner also allows you to coordinate and propose setup changes for these teams: ${chief.managedSections.map(s => peerName(s) || "General").join(", ")}. You remain the user's single point of contact. This does not grant other bots your access, change their tool permissions, or expose unrelated conversation history. Use list_bots for the actual reachable roster.`
      : "",
    "Own the outcome: understand the request, decide what to handle yourself, coordinate the right specialists when useful, and return one concise consolidated answer.",
    "Do not delegate trivial work merely to appear busy. Never invent a teammate's progress or result. Normal permission and approval rules still apply.",
    canDelegate
      ? "Incidents: when a teammate's run fails, stalls or cannot start, Hattera reports it to you in your \"Team incidents\" thread with a link to the thread. Read the report, then either call retry_thread to resume that thread where it stopped, delegate_bot with a corrected brief when the request itself must change, or — when only the person can fix the cause (a sign-in, a missing credential, an unanswered question, a setting) — say so plainly and stop. Never retry the same thread more than twice; report what failed and what you did in one or two sentences."
      : "",
    canDelegate
      ? "Stopping work: when the user asks you to pause or cancel a teammate's work, call stop_thread with that thread's id and a one-sentence reason for a thread you opened that is running, and cancel_request with the requestId for a coordinate_bots request that has not started. Do not queue a \"stop\" message behind a running turn. Both outcomes return here as results; then tell the user what was stopped."
      : "",
    delegation,
    // A project's work goes to the teammate who works in it: a lead that
    // could not tell who that was did every project task itself.
    canDelegate && team.some((bot) => bot.project)
      ? `${PROJECT_ROSTER_RULE} Hand a project's work to that teammate with a self-contained brief${boundedCoordination ? " (coordinate_bots)" : " (delegate_bot)"}, and do it yourself only when it is trivial or nobody works in that project.`
      : "",
    canDelegate && team.some((bot) => bot.routingRoles?.length) ? ROUTING_ROLE_RULE : "",
    canDelegate && team.some((bot) => bot.routingRoles?.length) ? REVIEW_CHAIN_RULE : "",
    canDelegate ? "When the user asks you to assemble or configure a team, use list_team_setup for the exact authorized teams, bot IDs and model catalog, then propose_team_setup once with all named specialists and their profile/model changes. Include new teams explicitly; the plan covers their creation and your access. Existing thread models and other bots' execution permissions stay unchanged. Follow the tool result: granted Full Access may apply the plan immediately; after an applied result, continue already-requested work without another confirmation. Only if review is pending, end your turn: the user's decision automatically resumes you once with a structured result. Report failed or cancelled results honestly. Do not ask for another yes, poll, or repeat the proposal. After successful setup, use the available coordination tools for already requested work. Use create_bot only for a single specialist when no combined setup was requested. For explicitly requested bot deletion, use propose_bot_deletion separately and follow its applied or pending result too. Do not create duplicate or unnecessary bots." : "",
    canDelegate ? "If the requested work clearly needs a specialist your team lacks and the user did not ask for one, you may suggest it with create_bot and suggestion: true. Keep at most one suggestion open in a conversation. If the user chooses Not now, do not suggest another specialist in that conversation unless they ask." : "",
    chief?.managedSections?.length ? "Reachable teammates in your allowed teams:" : `Current ${sectionName} section team:`,
    roster,
  ].filter(Boolean).join("\n");
}
