// Needs you as the server runs it (UI-07): the sources over the store, the
// routine scheduler, the room discussions, the approvals a lead was unsure
// about (server/lead-review/needs-you.ts), the owner's setup (engines and
// models, ./setup-notices.ts), memory to review (./memory-notice.ts), runs'
// results and failures (./runs.ts), the routing spine's health
// (./health.ts), workspace notices (./workspace-notices.ts), components with
// no test command in use (./check-setup.ts) and reviews waiting on the owner
// (./review-waiting.ts), the owner's read state in the data folder, and the changes
// marking which source to read again. server/runtime.ts builds it once and
// tells it when a routine run, a run, the spine's health or a workspace
// notice changes.
import type { ModelMention } from "../../shared/routing.ts";
import type { RoutineRun } from "../../shared/routines.ts";
import type { CaughtError } from "../../shared/last-resort.mjs";
import type { NeedsYouRead } from "../../shared/api/needs-you.ts";
import type { V2Frame, WireMessage } from "../../shared/wire.ts";
import type { StoreChange } from "../store.ts";
import { createNeedsYou } from "./index.ts";
import { createNeedsYouReadState } from "./read-state.ts";
import { createCardSource, createCutTurnSource, CUT_TURN_SOURCE, cutTurnItemId, createDiscussionSource, createPlaces, createRoutineSource, type OpenCutTurn, type PlaceStore, type WaitingDiscussion } from "./sources.ts";
import { createLeadReviewSource } from "../lead-review/needs-you.ts";
import { createSetupSource, SETUP_SOURCE, type SetupFacts } from "./setup-notices.ts";
import { createMemorySource, MEMORY_SOURCE } from "./memory-notice.ts";
import type { ReviewCounts } from "../knowledge/review.ts";
import { createRunSource, RUN_SOURCE, type RunAcceptState, type RunReader } from "./runs.ts";
import type { StoreFailure } from "../hdb/store.ts";
import { createHealthSource, errorRestartItems, HEALTH_SOURCE, type SpineHealthFacts } from "./health.ts";
import type { Run } from "../routing/runs.ts";
import { showsInOf, type ShowsIn } from "../../shared/shows-in.ts";
import { createWorkspaceNoticeSource, WORKSPACES_SOURCE } from "./workspace-notices.ts";
import { createReviewWaitingSource, REVIEWS_SOURCE, type ReviewWaitingFacts } from "./review-waiting.ts";
import { CHECK_SETUP_SOURCE, createCheckSetupSource, type CheckSetupFacts } from "./check-setup.ts";
import { ARCHIVED_SOURCE, createArchivedSource } from "./archived-bots.ts";
import type { ArchivedStillOn } from "../archived-bots.ts";
import type { DeliveredNotice } from "../workspaces/notices.ts";

export { createNeedsYouRoutes } from "../routes/needs-you.ts";

/** What the Personal / Code tag (SV-10) is read from. */
interface TaggedStore {
  group(groupId: string): { id: string; showsIn?: unknown } | null | undefined;
}

export interface ServerNeedsYouDeps {
  store: PlaceStore & TaggedStore & { onChange(listener: (change: StoreChange) => void): unknown };
  /** The read state file. */
  file: string;
  /** Request cards open in the transcripts now, read once at start. */
  openCardsAtStart(): Array<{ threadId: string; message: WireMessage }>;
  routineRuns(): readonly RoutineRun[] | null;
  routineReportsTo(run: RoutineRun): string | undefined;
  waitingOwner(): readonly WaitingDiscussion[] | null;
  /** The pool's and the permission checks' facts, or null while they cannot
   * be read (setup-notices.ts). */
  setupFacts(): SetupFacts | null;
  /** Calls the listener whenever those facts may have changed. */
  onSetupFactsChanged(listener: () => void): unknown;
  /** Knowledge items waiting for the owner's review, or null while
   * knowledge is off (memory-notice.ts). */
  memoryReviewCount?(): ReviewCounts | null;
  /** The routing spine's runs, or null while the spine is off (runs.ts). */
  runs?(): RunReader | null;
  /** Why a run ended, as its last transition says. */
  runEndReason?(run: Run): string | null;
  /** What the model ids in a run's text stand for (modelMentions). */
  runMentions?(text: string, run: Run): ModelMention[];
  /** Whether a run waits on the owner's acceptance, and what its item
   * shows (runs.ts). */
  runAcceptState?(run: Run): RunAcceptState;
  /** The routing spine's health, or null while features.routingSpine is
   * off (health.ts). */
  spineHealth?(): SpineHealthFacts | null;
  /** Why the store did not open, or null (hdb/store.ts). */
  storeFailure?(): StoreFailure | null;
  /** This server's last restart after an internal error (error-restart.ts). */
  errorRestart?: { last(): CaughtError | null; seen(): void };
  /** Turns a restart cut that the person still has to see (cut-turns.ts). */
  cutTurns?: { open(): readonly OpenCutTurn[]; seen(turn: OpenCutTurn): void };
  /** Workspace notices the outbox delivered since `since`, or null while the
   * routing spine is off (workspace-notices.ts). */
  workspaceNotices?(since: number): readonly DeliveredNotice[] | null;
  /** Components that need a test command in use, or null while the routing spine
   * is off (check-setup.ts). */
  checkSetup?(): readonly CheckSetupFacts[] | null;
  /** Reviews waiting on the owner, per reason, or null while the routing
   * spine is off (review-waiting.ts). */
  reviewWaiting?(): readonly ReviewWaitingFacts[] | null;
  /** Archived bots that still have routines or webhooks on
   * (archived-bots.ts). */
  archivedStillOn?(): readonly ArchivedStillOn[] | null;
  broadcast(frame: V2Frame): void;
  intervalMs?: number;
  /** The clock of the dated sources; tests pass a test clock. */
  now?: () => number;
}

export function createServerNeedsYou(deps: ServerNeedsYouDeps) {
  // An item in a room takes the room's tag; one in a bot's own chat, the bot's.
  const places = createPlaces(deps.store, (botId, roomId) =>
    roomId ? showsInOf(deps.store.group(roomId)) : showsInOf(deps.store.bot(botId)));
  // Bot changes are mostly busy and unread flips: only a new tag re-reads.
  const botTags = new Map<string, ShowsIn>();
  const cards = createCardSource({ places, openAtStart: deps.openCardsAtStart() });
  const leadReviews = createLeadReviewSource({ places });
  const needsYou = createNeedsYou({
    sources: [
      cards,
      leadReviews,
      createRoutineSource({ places, runs: deps.routineRuns, reportsTo: deps.routineReportsTo }),
      createDiscussionSource({ places, waitingOwner: deps.waitingOwner }),
      createCutTurnSource({ places, open: deps.cutTurns?.open ?? (() => []) }),
      createSetupSource({ facts: deps.setupFacts }),
      createMemorySource({ count: deps.memoryReviewCount ?? (() => null) }),
      createRunSource({ places, runs: deps.runs ?? (() => null), ...(deps.runEndReason ? { endReason: deps.runEndReason } : {}),
        ...(deps.runAcceptState ? { acceptState: deps.runAcceptState } : {}), ...(deps.runMentions ? { mentions: deps.runMentions } : {}) }),
      createHealthSource({ facts: deps.spineHealth ?? (() => null), ...(deps.storeFailure ? { storeFailure: deps.storeFailure } : {}), ...(deps.errorRestart ? { errorRestart: deps.errorRestart.last } : {}) }),
      createWorkspaceNoticeSource({ delivered: deps.workspaceNotices ?? (() => null), ...(deps.now ? { now: deps.now } : {}) }),
      createCheckSetupSource({ facts: deps.checkSetup ?? (() => null) }),
      createReviewWaitingSource({ facts: deps.reviewWaiting ?? (() => null) }),
      createArchivedSource({ stillOn: deps.archivedStillOn ?? (() => null), startedAt: (deps.now ?? Date.now)() }),
    ],
    readState: createNeedsYouReadState(deps.file),
    emit: deps.broadcast,
    ...(deps.intervalMs === undefined ? {} : { intervalMs: deps.intervalMs }),
  });
  deps.onSetupFactsChanged(() => needsYou.changed(SETUP_SOURCE));
  deps.store.onChange((change) => {
    switch (change.type) {
      case "message":
      case "message.patch":
        if (cards.message(change.threadId, change.message)) needsYou.changed("card");
        if (leadReviews.message(change.threadId, change.message)) needsYou.changed("lead_review");
        // A discussion moves on with its room thread's messages: the lead's
        // question or decision, the owner's reply, a grant of rounds.
        if (deps.store.groupByThread(change.threadId)) needsYou.changed("discussion");
        break;
      case "thread.deleted":
        cards.threadDeleted(change.threadId);
        leadReviews.threadDeleted(change.threadId);
        needsYou.changed();
        break;
      case "bot": {
        const tag = showsInOf(deps.store.bot(change.botId));
        if ((botTags.get(change.botId) ?? "both") !== tag) needsYou.changed();
        botTags.set(change.botId, tag);
        // A bot hidden, shown or given other peers changes who could review.
        needsYou.changed(REVIEWS_SOURCE);
        needsYou.changed(ARCHIVED_SOURCE);
        break;
      }
      // A bot or room that went, or moved, takes its items' places with it
      // (and a room's tag rides its group change).
      case "bot.deleted":
      case "group":
      case "group.deleted":
        needsYou.changed();
        break;
    }
  });
  return {
    list: needsYou.list,
    setRead(itemIds: readonly string[], state: NeedsYouRead): void {
      const restart = errorRestartItems(deps.errorRestart?.last() ?? null)[0]?.id;
      const cut = state === "seen" ? (deps.cutTurns?.open() ?? []).filter((turn) => itemIds.includes(cutTurnItemId(turn))) : [];
      needsYou.setRead(itemIds, state);
      for (const turn of cut) deps.cutTurns!.seen(turn);
      // Seen is the end of that notice everywhere, the health answer included.
      if (restart && state === "seen" && itemIds.includes(restart)) {
        deps.errorRestart!.seen();
        needsYou.changed(HEALTH_SOURCE);
      }
    },
    dispose: needsYou.dispose,
    /** A turn a restart cut was seen, answered or found. */
    cutTurnsChanged: () => needsYou.changed(CUT_TURN_SOURCE),
    routineRunChanged: () => needsYou.changed("routine"),
    /** What waits for memory review may have changed, or the day has. */
    memoryChanged: () => needsYou.changed(MEMORY_SOURCE),
    /** A run was written (routing/spine.ts onRunChanged). */
    runChanged: () => needsYou.changed(RUN_SOURCE),
    /** The routing spine's health changed (spine-health.ts). */
    healthChanged: () => needsYou.changed(HEALTH_SOURCE),
    /** The outbox delivered a workspace notice; one may say that work ran in
     * a component with no check command in use. */
    workspaceNoticesChanged: () => {
      needsYou.changed(WORKSPACES_SOURCE);
      needsYou.changed(CHECK_SETUP_SOURCE);
    },
    /** Work ran in a component, or its check commands, their tries or the
     * proposals for them changed (check-setup.ts). */
    checkSetupChanged: () => needsYou.changed(CHECK_SETUP_SOURCE),
    /** A review chain or the roles changed (review-waiting.ts). */
    reviewsChanged: () => needsYou.changed(REVIEWS_SOURCE),
    /** A routine or webhook went on, off or away. */
    archivedChanged: () => needsYou.changed(ARCHIVED_SOURCE),
  };
}

export type ServerNeedsYou = ReturnType<typeof createServerNeedsYou>;
