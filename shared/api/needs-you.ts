// Needs you (UI-07): one list of what only the owner can do now, built on the
// server from the sources that exist today (server/needs-you), read whole from
// GET /api/needs-you and kept current by `needs_you.changed` frames. The tray
// that shows it is UI-M2; filtering by Personal or Code is SV-06.
//
// Shapes of item. A bot item belongs to a bot and, mostly, a thread: an
// approval, a question, a discussion, a failed routine, a run's result, a
// failed run. A setup item belongs to no bot: it is about an engine or a
// model the owner set up (model facts), and names it as its `subject`: a
// hand-admitted model whose free price changed, an engine whose permission
// check failed or could not tell, a model a sign-in refusal blocks. A memory
// item counts what waits for review; a health item says Hattera's routing
// spine did not start or keeps failing. These three link to their place in
// Settings.
//
// Read state (seen, later) is the only thing stored about an item. Everything
// else is read from its source each time, so an item answered elsewhere (the
// approval resolved in its thread, the question answered, the discussion moved
// on, the failed routine acknowledged, the failed run redone, the price back
// to free or kept, the check passed or the engine vouched for, the sign-in
// check through, the spine started or working again) leaves the list on its
// own.
//
// Owner-only: `text` (an approval's command, a question, a routine's error, a
// lead's question to the owner, a lead's recommendation on a request, a
// permission check's finding, a run's result summary or failure), and every
// setup, memory and health item whole. A teammate's stream and answer get the
// kind, bot, place, link and time of bot items for bots they may see, never
// the text (needsYouForPeer), and none of the owner's own items.
import type { ModelMention } from "../routing.ts";
import { z } from "zod";
import { route } from "./contract.ts";
import { NO_GATE_REASONS, type NoGateReason } from "../check-state.ts";
import { PROJECT_COMMAND_KINDS, type ProjectCommandKind } from "../projects.ts";
import type { EnforcementResult, PoolPriceChange } from "../routing.ts";

/** Bot kinds. `closed_by_restart`: a v1 approval whose live request a server
 * restart dropped; it is listed until seen. `lead_review`: an approval the
 * lead reviewed and was unsure about (SV-12); its owner-only text is the
 * lead's recommendation. `result`: a run of work out of the owner's sight (a
 * delegation, not a chat or room turn) ended with its worker's result in
 * (P2-11); `run_failed`: such a run failed or was interrupted (P2-07) and
 * nothing redoes it. Both inform, are listed until seen, and carry `run`.
 * `cut_by_restart`: a turn a restart cut off that nothing goes on with, listed
 * until seen or until the person writes in that conversation; its owner-only
 * text names the calls that may or may not have been carried out. */
export const NEEDS_YOU_BOT_KINDS = ["approval", "question", "discussion", "routine_failed", "closed_by_restart", "lead_review", "result", "run_failed", "cut_by_restart"] as const;
export type NeedsYouBotKind = (typeof NEEDS_YOU_BOT_KINDS)[number];

/** Setup kinds (model facts), about an engine or a model, not a bot:
 * - `price_change`: a model the owner admitted by hand was listed free and
 *   is not any more; it leaves when it is listed free again or the owner
 *   keeps or removes it.
 * - `permission_check`: an engine that can run did not pass its permission
 *   check (it acted without asking, or the check could not tell), or was
 *   updated since the owner decided for it and has not passed since
 *   (Re-check needed), so its models are kept out of roles that write code;
 *   it leaves when a check passes or the owner decides for the engine.
 * - `sign_in_blocked`: a model in the pool that a run or Hattera's sign-in
 *   check found refused for a missing or bad key or sign-in; it leaves when
 *   a run or a sign-in check gets through on it.
 * - `model_change`: a model the owner admitted by hand now runs another
 *   model under the same name, by what its engine says (an alias an update
 *   moved); it leaves when the owner keeps or removes it. */
export const NEEDS_YOU_SETUP_KINDS = ["price_change", "permission_check", "sign_in_blocked", "model_change"] as const;
export type NeedsYouSetupKind = (typeof NEEDS_YOU_SETUP_KINDS)[number];

/** Memory kinds (knowledge K-15), about what the owner's knowledge store
 * holds, not a bot or the setup:
 * - `memory_review`: once a day while proposed facts, entity merges or
 *   conflicts wait for the owner's review, "n memory items to review",
 *   linking to the review in Settings. None when nothing waits. */
export const NEEDS_YOU_MEMORY_KINDS = ["memory_review"] as const;
export type NeedsYouMemoryKind = (typeof NEEDS_YOU_MEMORY_KINDS)[number];

/** Health kinds, about Hattera itself, not a bot or the setup:
 * - `health`: the routing spine (P2-01) did not start (`not_started`, with
 *   the reason and the way back in Settings), or a hattera.db read or write
 *   behind it keeps failing (`failing`). It leaves when the spine starts or
 *   every failing operation worked again; the same trouble later is a new
 *   item. Or hattera.db did not open while model routing is off
 *   (`not_opened`), or cannot be read or written now (`failing`, until it
 *   works again). Or this server restarted after an internal error (`restarted`),
 *   which only informs and leaves once seen. */
export const NEEDS_YOU_HEALTH_KINDS = ["health"] as const;
export type NeedsYouHealthKind = (typeof NEEDS_YOU_HEALTH_KINDS)[number];

/** Workspace kinds (P2-21), about the owner's code workspaces, not a bot:
 * - `workspace_notice`: an owner notice the outbox delivered (a workspace
 *   missing on disk at boot, the janitor's daily count of workspaces that
 *   can go). It informs; seen, it leaves the list. */
export const NEEDS_YOU_WORKSPACE_KINDS = ["workspace_notice"] as const;
export type NeedsYouWorkspaceKind = (typeof NEEDS_YOU_WORKSPACE_KINDS)[number];

/** What a workspace notice is about:
 * - `missing`: a workspace's folder was gone at boot;
 * - `janitor`: the daily count of workspaces that can be removed;
 * - `no_checks`: integrate merged into a component that has no check
 *   commands, so nothing was checked (once per component), and
 *   `checks_proposed`: a teammate proposed check commands for a component.
 *   Neither is listed: both show as the component's `checks_setup` item
 *   (NEEDS_YOU_CHECK_KINDS);
 * - `review_waiting`: kept for notices an earlier version delivered (once
 *   per reason) about reviews waiting; none is written now. A review that
 *   waits on the owner (no usable reviewer, no model in the pool) is a
 *   blocking `review_waiting` item instead (NEEDS_YOU_REVIEW_KINDS),
 *   derived from the chains;
 * - `reviews_missing`: delegated work went on unreviewed, since nobody
 *   else could review it, and what would make reviews possible (once
 *   per install and cause);
 * - `leftovers`: files found in an integration worktree after its checks
 *   were set aside, and where;
 * - `merge_stuck`: a merge that did not pass could not be taken back, so the
 *   integration worktree takes no more until the owner puts it right;
 * - `models`: about the owner's models, not a workspace: what a program's
 *   own choice turned out to be, or what takes the work of a level whose
 *   models are not offered any more (server/routing/pool.ts);
 * - `own_checks`: a piece of work ended or was merged after it changed what
 *   judges it, and no review of it passed. Derived, never written: one for
 *   the work with its reworks and redos, gone once a review passes
 *   (server/needs-you/own-checks.ts). */
export const WORKSPACE_NOTICE_TOPICS = ["missing", "janitor", "no_checks", "checks_proposed", "review_waiting", "reviews_missing", "leftovers", "merge_stuck", "own_checks", "models"] as const;
export type WorkspaceNoticeTopic = (typeof WORKSPACE_NOTICE_TOPICS)[number];

/** Check kinds, about a component of a project, not a bot:
 * - `checks_setup`: work ran in a component that has no test command in
 *   use, so nothing tests it. One blocking item per component, saying why
 *   (none saved, none tried yet, the last try did not pass), with the
 *   distinct commands teammates proposed for it, linking to the project in
 *   Settings. Derived from the project, its runs and its proposals; it
 *   leaves when a test command is in use: it passed a try on the default
 *   branch. */
export const NEEDS_YOU_CHECK_KINDS = ["checks_setup"] as const;
export type NeedsYouCheckKind = (typeof NEEDS_YOU_CHECK_KINDS)[number];

/** Review kinds (reviewer lookup plan 4.3), about delegated work's reviews,
 * not one bot:
 * - `review_waiting`: one blocking item per waiting reason only the owner
 *   can end, while any review chain waits for it (`no_reviewer`: no bot of
 *   the verifier role can review for its lead; `no_model`: no model in the
 *   pool can serve it now). Derived from the waiting
 *   chains, so it cannot be spent, expire or be missed after a restart; it
 *   leaves when no chain waits for that reason. */
export const NEEDS_YOU_REVIEW_KINDS = ["review_waiting"] as const;
export type NeedsYouReviewKind = (typeof NEEDS_YOU_REVIEW_KINDS)[number];

/** The waiting reasons a `review_waiting` item is about: those only the
 * owner can end (review-chain.ts OWNER_WAITS). `no_reviewer`: no bot of
 * the reviewing role is usable (the owner binds one); `no_model`: no model
 * in the pool can serve the reviewing role now (the owner edits the pool);
 * `no_independent_model`: a rule of the role asks for another vendor, account
 * or model than the work's, and none can (the owner adds one, or lifts the
 * rule); `makers_unknown`: nobody recorded made some of its commits, so no
 * reviewer can be known to be another bot (the owner reads the work). The same names say why work went on
 * unreviewed where another reviewer was only preferred (NeedsYouBotItem
 * `run.unreviewedFor`). */
export const NEEDS_YOU_REVIEW_WAITS = ["no_reviewer", "no_model", "no_independent_model", "makers_unknown"] as const;
export type NeedsYouReviewWait = (typeof NEEDS_YOU_REVIEW_WAITS)[number];

/** Archive kinds, about bots the person put away, not one bot:
 * - `archived_still_on`: bots archived before archiving switched routines
 *   and webhooks off, and what of theirs is still on. It informs; seen, it
 *   leaves the list, and it leaves when none is on any more. */
export const NEEDS_YOU_ARCHIVE_KINDS = ["archived_still_on"] as const;
export type NeedsYouArchiveKind = (typeof NEEDS_YOU_ARCHIVE_KINDS)[number];

export const NEEDS_YOU_KINDS = [...NEEDS_YOU_BOT_KINDS, ...NEEDS_YOU_SETUP_KINDS, ...NEEDS_YOU_MEMORY_KINDS, ...NEEDS_YOU_HEALTH_KINDS, ...NEEDS_YOU_WORKSPACE_KINDS, ...NEEDS_YOU_CHECK_KINDS, ...NEEDS_YOU_REVIEW_KINDS, ...NEEDS_YOU_ARCHIVE_KINDS] as const;
export type NeedsYouKind = (typeof NEEDS_YOU_KINDS)[number];

export const isNeedsYouSetupKind = (kind: NeedsYouKind): kind is NeedsYouSetupKind =>
  (NEEDS_YOU_SETUP_KINDS as readonly string[]).includes(kind);

export const isNeedsYouMemoryKind = (kind: NeedsYouKind): kind is NeedsYouMemoryKind =>
  (NEEDS_YOU_MEMORY_KINDS as readonly string[]).includes(kind);

export const isNeedsYouHealthKind = (kind: NeedsYouKind): kind is NeedsYouHealthKind =>
  (NEEDS_YOU_HEALTH_KINDS as readonly string[]).includes(kind);
export const isNeedsYouWorkspaceKind = (kind: NeedsYouKind): kind is NeedsYouWorkspaceKind =>
  (NEEDS_YOU_WORKSPACE_KINDS as readonly string[]).includes(kind);
export const isNeedsYouCheckKind = (kind: NeedsYouKind): kind is NeedsYouCheckKind =>
  (NEEDS_YOU_CHECK_KINDS as readonly string[]).includes(kind);
export const isNeedsYouReviewKind = (kind: NeedsYouKind): kind is NeedsYouReviewKind =>
  (NEEDS_YOU_REVIEW_KINDS as readonly string[]).includes(kind);

export const isNeedsYouArchiveKind = (kind: NeedsYouKind): kind is NeedsYouArchiveKind =>
  (NEEDS_YOU_ARCHIVE_KINDS as readonly string[]).includes(kind);

/** Kinds that name no bot: the owner's own, never shown to a teammate. */
export const isNeedsYouOwnerKind = (kind: NeedsYouKind): boolean => isNeedsYouSetupKind(kind) || isNeedsYouMemoryKind(kind) || isNeedsYouHealthKind(kind) || isNeedsYouWorkspaceKind(kind)
  || isNeedsYouCheckKind(kind) || isNeedsYouReviewKind(kind) || isNeedsYouArchiveKind(kind);

/** Kinds that only inform and leave the list once seen. */
export const isNeedsYouSeenOnceKind = (kind: NeedsYouKind): boolean => kind === "closed_by_restart" || kind === "cut_by_restart" || kind === "result" || kind === "run_failed" || kind === "workspace_notice" || kind === "archived_still_on";

/** The same for an item: a health item about a restart is over, one about
 * trouble that goes on is not. */
export const isNeedsYouSeenOnce = (item: { kind: NeedsYouKind; health?: NeedsYouHealth }): boolean =>
  isNeedsYouSeenOnceKind(item.kind) || item.health?.status === "restarted";

/** Which side of the app an item shows in: a bot's or room's Personal or
 * Code tag (SV-10). Every bot and room is "both" until that tag exists. */
export const NEEDS_YOU_MODES = ["personal", "code", "both"] as const;
export type NeedsYouMode = (typeof NEEDS_YOU_MODES)[number];

/** "new" is the absence of a stored state. */
export const NEEDS_YOU_READ = ["new", "seen", "later"] as const;
export type NeedsYouRead = (typeof NEEDS_YOU_READ)[number];

/** A bot's own thread, or a room's thread. */
export type NeedsYouWhere = { threadId: string; roomId?: string };

interface NeedsYouItemBase {
  /** Stable across restarts: the source's name, then its own ids. A setup
   * item's id also names when its condition began, so the same condition
   * coming back later is a new item, never one the owner already saw. */
  id: string;
  /** An app path the router opens (src/lib/router/routes.ts). A setup item's
   * ends in `#` and the Settings spot it is about (settingsPath). */
  link: string;
  /** Epoch ms the item opened. */
  createdAt: number;
  mode: NeedsYouMode;
  /** Something waits on the owner (counted by the tray badge); a failure or
   * a restart notice only informs. */
  blocking: boolean;
  /** false for a v1 card: its live request is held in memory and a restart
   * drops it. Durable approvals come with phase 3 step 5. */
  durable: boolean;
  read: NeedsYouRead;
  /** Owner-only. */
  text?: string;
  /** What the model ids in `text` stand for. Owner-only. */
  models?: ModelMention[];
}

export interface NeedsYouBotItem extends NeedsYouItemBase {
  kind: NeedsYouBotKind;
  botId: string;
  /** null when the item has no conversation (a routine run that never ran). */
  where: NeedsYouWhere | null;
  subject?: undefined;
  /** An open card's live request (`approval`, `lead_review`, `question`):
   * the tray answers through it on the card's own thread
   * (POST /api/threads/:threadId/respond), the same answer the thread's
   * card sends, so either place settles both. Absent on a restart notice:
   * its request is gone. */
  requestId?: string;
  /** An `approval` to change a file (SV-06): the tray can answer it with the
   * other open edits of its turn, "Apply all in this turn" or "Skip all"
   * (POST /api/threads/:threadId/answer-turn with `turnId`). */
  edit?: { turnId: string };
  /** False when the engine offers no one-time yes: the tray opens the card,
   * where the lasting choices are named, instead of offering Allow once. */
  allowOnce?: false;
  /** `routine_failed`: the routine the tray runs again, and the failed or
   * missed run that answers. */
  routine?: { routineId: string; runId: string };
  /** `result` and `run_failed`: the run (the runs list in Settings shows it
   * as `settingsSpot.run`). `review`: where the review of a `result`'s work
   * stands, when it was reviewed (0082): `pending` reads "in review", not
   * done. `accept`: a high-risk review that ended blocked or unreviewed
   * waits on the owner (assurance routing D5): the item is blocking, and
   * its Accept takes a reason (POST /api/routing/runs/:id/accept-review).
   * The same holds at any risk while a finding that breaks the run's brief
   * is open anywhere in the run's lineage (A1, L6): `breaks` then lists
   * the brief lines it quotes, so the owner sees what they accept, and
   * `awaits` says when its own chain under way will still answer them (a
   * group's new head, or its review). `unreviewedFor`: its work was not
   * reviewed because nobody else could review it, and why.
   * `changedChecks`: why it waits for the Accept, beside high risk.
   * `reviewerUnknown`: its review passed, and is not known to be another bot's. */
  run?: { runId: string; review?: NeedsYouRunReview; unreviewedFor?: NeedsYouReviewWait; accept?: true; changedChecks?: NeedsYouChangedChecks; reviewerUnknown?: true; breaks?: string[]; awaits?: "new_head" | "review" };
}

/** Work that changed the checks it started with: it does not pass them, or
 * nothing showed whether it does (server/routing/risk.ts changedChecks). It
 * must be read, so it waits for another bot's review or the owner. */
export const NEEDS_YOU_CHANGED_CHECKS = ["failed", "no_verdict"] as const;
export type NeedsYouChangedChecks = (typeof NEEDS_YOU_CHANGED_CHECKS)[number];

/** The review states a run item shows. `grouped`: its review was deferred
 * to its review group and no group review covers it yet (0083): its work
 * reads unreviewed until the lead requests that review. */
export const NEEDS_YOU_RUN_REVIEWS = ["pending", "passed", "blocked", "unreviewed", "grouped"] as const;
export type NeedsYouRunReview = (typeof NEEDS_YOU_RUN_REVIEWS)[number];

/** The engine or model a setup item is about. */
export interface NeedsYouSubject {
  instanceId: string;
  /** The engine's name, as Settings shows it. */
  engine: string;
  /** The model, for `price_change`, `sign_in_blocked` and `model_change`. */
  model?: string;
  /** `price_change`: what the free price became. */
  became?: PoolPriceChange["to"];
  /** `model_change`: what the model's name ran and runs now, in its
   * engine's own words. */
  ran?: string;
  runs?: string;
  /** `permission_check`: it acted without asking (`fail`), or the check
   * could not tell (`error`); absent when it has not been checked yet. */
  check?: Exclude<EnforcementResult, "pass">;
  /** `permission_check`: the version the owner decided for before the
   * engine was updated; that choice does not carry over (Re-check needed). */
  recheck?: string;
}

/** Owner-only, whole: about the owner's own setup, never a bot. */
export interface NeedsYouSetupItem extends NeedsYouItemBase {
  kind: NeedsYouSetupKind;
  botId?: undefined;
  where: null;
  subject: NeedsYouSubject;
  requestId?: undefined;
  edit?: undefined;
  routine?: undefined;
  run?: undefined;
}

/** Owner-only, whole: about the owner's own memory, never a bot. Its counts
 * are all it says; the review itself is in Settings. `count` is everything
 * the review holds, `waiting` what waits on the owner (the badge counts it). */
export interface NeedsYouMemoryItem extends NeedsYouItemBase {
  kind: NeedsYouMemoryKind;
  botId?: undefined;
  where: null;
  subject?: undefined;
  memory: { count: number; waiting?: number };
  requestId?: undefined;
  edit?: undefined;
  routine?: undefined;
  run?: undefined;
}

/** What a health item is about: the routing spine, the store, or the server
 * itself. */
export type NeedsYouHealth = { component: "spine"; status: "not_started" | "failing" } | { component: "store"; status: "not_opened" | "failing" } | { component: "server"; status: "restarted" };

/** Owner-only, whole: about Hattera itself, never a bot. Its owner-only
 * text is the reason (a failed start) or the last failure's message. */
export interface NeedsYouHealthItem extends NeedsYouItemBase {
  kind: NeedsYouHealthKind;
  botId?: undefined;
  where: null;
  subject?: undefined;
  health: NeedsYouHealth;
  requestId?: undefined;
  edit?: undefined;
  routine?: undefined;
  run?: undefined;
}

/** Owner-only, whole: about the owner's workspaces, never a bot. */
export interface NeedsYouWorkspaceItem extends NeedsYouItemBase {
  kind: NeedsYouWorkspaceKind;
  botId?: undefined;
  where: null;
  subject?: undefined;
  workspace: {
    topic: WorkspaceNoticeTopic;
    /** The workspace it is about; null for a count or a project. */
    workspaceId: string | null;
    /** The line for the owner, written by the server. */
    message: string;
  };
  requestId?: undefined;
  edit?: undefined;
  routine?: undefined;
  run?: undefined;
}

/** What a `checks_setup` item says. */
export interface NeedsYouCheckSetup {
  /** The project's name, with the component when it has several. */
  project: string;
  /** Why no test command is in use, as the check state says it. */
  why: NoGateReason;
  /** The distinct commands waiting for the owner's decision, the most
   * proposed first, each with how many proposals hold it. */
  proposed: { kind: ProjectCommandKind; command: string; times: number }[];
}

/** Owner-only, whole: about a component of the owner's project, never a bot. */
export interface NeedsYouCheckItem extends NeedsYouItemBase {
  kind: NeedsYouCheckKind;
  botId?: undefined;
  where: null;
  subject?: undefined;
  checks: NeedsYouCheckSetup;
  requestId?: undefined;
  edit?: undefined;
  routine?: undefined;
  run?: undefined;
}

/** A bot the owner may bind to the waiting role, as information only: no
 * bot is preselected. */
export interface NeedsYouReviewer {
  botId: string;
  /** Runs of the role the waiting chains' leads gave this bot (named or
   * by role), not counting review chain steps. */
  delegations: number;
  /** It did some of the work held for review, which it never reviews: listed
   * last. */
  didHeldWork: boolean;
  /** What binding it also changes, checked against today's roles:
   * - `sessionRole`: its own chats would route as the role, instead of
   *   `from` (the role they route as now);
   * - `stopsDelegating`: no role it would serve may delegate, so it would
   *   stop delegating from its own chats;
   * - `botIdOnly`: a delegation that names only this bot would route as
   *   the role, read-only (`as_role`), or would then need a role named
   *   (`needs_role`, it would serve several). */
  binding: { sessionRole?: { from: string }; stopsDelegating?: true; botIdOnly?: "as_role" | "needs_role" };
}

/** A piece of work a review is waited for; `changedChecks` says why it does
 * not go on without one. */
export interface NeedsYouHeldWork {
  runId: string;
  title: string | null;
  changedChecks?: NeedsYouChangedChecks;
}

/** What a `review_waiting` item says. */
export interface NeedsYouReviewWaiting {
  reason: NeedsYouReviewWait;
  /** What the owner does: bind a bot to the role (`bind`, `bots` lists the
   * candidates), or edit the pool (`pool`, in Settings, Model routing,
   * Pool; `bots` is empty), or read the work (`read`). */
  remedy: "bind" | "pool" | "read";
  /** The role a bot would be bound to: verifier, which reads (it reviews
   * without changing the work). */
  roleId: string;
  /** Runs whose work is held for review for this reason, and the chains. */
  held: number;
  chains: number;
  /** Live runs whose review will wait for this reason if they need one
   * (ahead of need): no chain yet. */
  ahead: number;
  /** There is no reviewing role (missing, or it does not read): no bot can
   * be offered; the owner fixes the role in Settings. */
  roleMissing?: true;
  /** The held work, oldest first: the owner may accept each without a
   * review, with a reason (POST /api/routing/runs/:id/accept-review). */
  work: NeedsYouHeldWork[];
  /** Bots that would be usable if bound (not a waiting chain's lead, nor a
   * bot that did all of the held work), one that did some of it last. Bind: POST /api/routing/roles/:roleId/bots. */
  bots: NeedsYouReviewer[];
}

/** Owner-only, whole: about delegated work's reviews, never one bot. */
export interface NeedsYouReviewItem extends NeedsYouItemBase {
  kind: NeedsYouReviewKind;
  botId?: undefined;
  where: null;
  subject?: undefined;
  review: NeedsYouReviewWaiting;
  requestId?: undefined;
  edit?: undefined;
  routine?: undefined;
  run?: undefined;
}

/** Owner-only, whole: about archived bots. */
export interface NeedsYouArchiveItem extends NeedsYouItemBase {
  kind: NeedsYouArchiveKind;
  botId?: undefined;
  where: null;
  subject?: undefined;
  /** Each bot, with the names of its routines and webhooks that are on. */
  archived: { bots: { name: string; on: string[] }[] };
  requestId?: undefined;
  edit?: undefined;
  routine?: undefined;
  run?: undefined;
}

export type NeedsYouItem = NeedsYouBotItem | NeedsYouSetupItem | NeedsYouMemoryItem | NeedsYouHealthItem | NeedsYouWorkspaceItem | NeedsYouCheckItem | NeedsYouReviewItem | NeedsYouArchiveItem;

/** What a teammate may see of a bot item. */
export function needsYouForPeer(item: NeedsYouBotItem): NeedsYouBotItem {
  const { text: _text, models: _models, ...rest } = item;
  return rest;
}

const itemBase = {
  id: z.string(),
  link: z.string(),
  createdAt: z.number(),
  mode: z.enum(NEEDS_YOU_MODES),
  blocking: z.boolean(),
  durable: z.boolean(),
  read: z.enum(NEEDS_YOU_READ),
  text: z.string().optional(),
  models: z.array(z.object({ id: z.string(), instanceId: z.string(), model: z.string(), variant: z.string().optional() })).optional(),
};

export const needsYouItemSchema: z.ZodType<NeedsYouItem> = z.union([
  z.object({
    ...itemBase,
    kind: z.enum(NEEDS_YOU_BOT_KINDS),
    botId: z.string(),
    where: z.object({ threadId: z.string(), roomId: z.string().optional() }).nullable(),
    requestId: z.string().optional(),
    edit: z.object({ turnId: z.string() }).optional(),
    allowOnce: z.literal(false).optional(),
    routine: z.object({ routineId: z.string(), runId: z.string() }).optional(),
    run: z.object({ runId: z.string(), review: z.enum(NEEDS_YOU_RUN_REVIEWS).optional(), unreviewedFor: z.enum(NEEDS_YOU_REVIEW_WAITS).optional(), accept: z.literal(true).optional(), changedChecks: z.enum(NEEDS_YOU_CHANGED_CHECKS).optional(), reviewerUnknown: z.literal(true).optional(), breaks: z.array(z.string()).optional(),
      awaits: z.enum(["new_head", "review"]).optional() }).optional(),
  }),
  z.object({
    ...itemBase,
    kind: z.enum(NEEDS_YOU_SETUP_KINDS),
    where: z.null(),
    subject: z.object({
      instanceId: z.string(),
      engine: z.string(),
      model: z.string().optional(),
      became: z.enum(["metered", "subscription", "unknown", "gone"]).optional(),
      ran: z.string().optional(),
      runs: z.string().optional(),
      check: z.enum(["fail", "error"]).optional(),
      recheck: z.string().optional(),
    }),
  }),
  z.object({
    ...itemBase,
    kind: z.enum(NEEDS_YOU_MEMORY_KINDS),
    where: z.null(),
    memory: z.object({ count: z.number(), waiting: z.number().optional() }),
  }),
  z.object({
    ...itemBase,
    kind: z.enum(NEEDS_YOU_HEALTH_KINDS),
    where: z.null(),
    health: z.discriminatedUnion("component", [
      z.object({ component: z.literal("spine"), status: z.enum(["not_started", "failing"]) }),
      z.object({ component: z.literal("store"), status: z.enum(["not_opened", "failing"]) }),
      z.object({ component: z.literal("server"), status: z.literal("restarted") }),
    ]),
  }),
  z.object({
    ...itemBase,
    kind: z.enum(NEEDS_YOU_WORKSPACE_KINDS),
    where: z.null(),
    workspace: z.object({ topic: z.enum(WORKSPACE_NOTICE_TOPICS), workspaceId: z.string().nullable(), message: z.string() }),
  }),
  z.object({
    ...itemBase,
    kind: z.enum(NEEDS_YOU_CHECK_KINDS),
    where: z.null(),
    checks: z.object({ project: z.string(), why: z.enum(NO_GATE_REASONS), proposed: z.array(z.object({ kind: z.enum(PROJECT_COMMAND_KINDS), command: z.string(), times: z.number() })) }),
  }),
  z.object({
    ...itemBase,
    kind: z.enum(NEEDS_YOU_ARCHIVE_KINDS),
    where: z.null(),
    archived: z.object({ bots: z.array(z.object({ name: z.string(), on: z.array(z.string()) })) }),
  }),
  z.object({
    ...itemBase,
    kind: z.enum(NEEDS_YOU_REVIEW_KINDS),
    where: z.null(),
    review: z.object({
      reason: z.enum(NEEDS_YOU_REVIEW_WAITS),
      remedy: z.enum(["bind", "pool", "read"]),
      roleId: z.string(),
      held: z.number(),
      chains: z.number(),
      ahead: z.number(),
      roleMissing: z.literal(true).optional(),
      work: z.array(z.object({ runId: z.string(), title: z.string().nullable(), changedChecks: z.enum(NEEDS_YOU_CHANGED_CHECKS).optional() })),
      bots: z.array(z.object({
        botId: z.string(),
        delegations: z.number(),
        didHeldWork: z.boolean(),
        binding: z.object({
          sessionRole: z.object({ from: z.string() }).optional(),
          stopsDelegating: z.literal(true).optional(),
          botIdOnly: z.enum(["as_role", "needs_role"]).optional(),
        }),
      })),
    }),
  }),
]);

export interface NeedsYouResponse {
  /** Newest first. */
  items: NeedsYouItem[];
}

export interface NeedsYouReadRequest {
  itemIds: string[];
  read: NeedsYouRead;
}

const list: z.ZodType<NeedsYouResponse> = z.object({ items: z.array(needsYouItemSchema) });

export const needsYouRoutes = {
  /** Every open item the caller may see, trimmed to what the caller may read. */
  list: route()("GET", "/api/needs-you", list),
  /** The owner marks items seen, for later, or new again; answers the list. */
  read: route<NeedsYouReadRequest>()("PUT", "/api/needs-you/read", list),
} as const;
