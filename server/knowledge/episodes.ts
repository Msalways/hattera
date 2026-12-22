// K-03: episodes from new chats, and the batches knowledge jobs learn from.
//
// When a turn of the owner's 1:1 lane, or a tailnet peer's turn on the
// owner's bot, finishes, its two lines become episodes at once (durable, so
// a restart loses nothing): the person's message, said by the owner or the
// peer, and the bot's reply, said by the bot. They are kept apart so a
// sentence only the bot said is never read as the person's own words (the
// trust rule K-05 applies). Each lane is a source; when it has been quiet
// for the same quiet spell as memory upkeep, the episodes past its
// watermark are queued as one job. At start, a lane that went quiet while
// the server was down is queued straight away.
//
// Who said it, and who may see it (knowledge-and-store 3.1, KS4):
// - the owner: principal `owner`, trust `owner`, scope `personal:owner`,
//   or `project:<id>` when the conversation's bot works in a project's
//   folder (the turn's `project`), audience {owner};
// - a tailnet peer: principal `peer:<key>`, trust `peer`, scope
//   `peer:<key>`, audience {peer, owner} (audience.ts speakerOf, K-09);
// - the bot's reply: principal `bot:<botId>`, trust `bot`, in the scope and
//   audience of the turn's person.
// Anyone else (another signed-in person of a shared workspace) is neither:
// nothing is written.
//
// A job's episodes share one scope (extract.ts). A lane whose scope changes
// (its bot's folder moved into or out of a project) queues what it holds in
// the old scope before the first episode in the new one is written.
//
// Scope at flush (rnd/project-scope-plan.md 4.5): a conversation with no
// project folder (a lead's) works in projects by delegating. Its batch gets
// its project when it is flushed, not when its turns finished: the
// intake's `projectOf` names the project of the batch's turns at that
// moment (run-project.ts knowledgeProjectOf: the folder, else the one
// project the batch's own turns delegated in, else the thread's single
// project), read from stored records only, so a batch queued at start
// (queueBacklog) gets the same answer. A batch wholly in the owner's
// personal scope is then moved to that project before it is queued (the
// one move 0087 admits: nothing of it was extracted yet, so nothing the
// owner has is rewritten). A peer's batch and a folder project's batch keep
// their scope. Extraction still files what is about the owner (a
// preference, a personal remark) under the owner's scopes (extract.ts
// factScope). A batch flushed before any delegation stays personal: the
// stated known limit.
//
// The salience gate (W1, rules only): a batch with no owner or peer line,
// or whose owner and peer lines are all acknowledgements (shorter than
// RECALL_MIN_CHARS, or only words like "ok" and "thanks"), is queued as
// `skipped` with the reason, so no model call is spent on it.
import type { DatabaseSync } from "node:sqlite";

import { RECALL_MIN_CHARS } from "../recall.ts";
import { inTransaction } from "../routing/transaction.ts";
import { speakerOf } from "./audience.ts";
import { neverSaveValues } from "./never-save.ts";
import type { KnowledgeJobs } from "./jobs.ts";
import type { KnowledgeActor, KnowledgeStore } from "./store.ts";
import type { KnowledgeTrust } from "../../shared/knowledge.ts";

/** The intake's actor on the knowledge ledger. */
export const INTAKE_ACTOR: KnowledgeActor = "system:knowledge-intake";

export interface TurnLine {
  /** The transcript message id. */
  messageId: string;
  text: string;
  at: number;
}

export interface KnowledgeTurn {
  botId: string;
  threadId: string;
  turnId: string;
  /** The person's message; `senderId` is null for the owner's own. */
  person: TurnLine & { senderId: string | null };
  bot: TurnLine;
  /** The project the conversation is in, if any (its bot works in a
   * registered project's folder, or the chat in that project's worktree). */
  project?: string | null;
}

/** Who the person of a turn is (audience.ts, the one place audiences are
 * decided). */
export { speakerOf };

/** One lane of one bot: the unit a job learns from. */
export const sourceOf = (botId: string, threadId: string) => `chat:${botId}:${threadId}`;

/** Words that only acknowledge. Rules only; a later slice may add novelty. */
const ACKNOWLEDGEMENTS = new Set([
  "ok", "okay", "k", "kk", "thanks", "thank", "you", "thx", "ty", "cheers", "cool", "great", "nice", "good", "perfect", "yes", "yep", "yeah", "no", "nope",
  "sure", "got", "it", "fine", "alright", "right", "done", "lol", "haha", "wow", "awesome", "much", "so", "very", "sounds",
]);

/** A line that carries nothing to learn: a nod, not a statement. */
export function isAcknowledgement(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < RECALL_MIN_CHARS) return true;
  const words = trimmed.toLowerCase().normalize("NFC").replace(/[^\p{L}\p{N}\s']/gu, " ").split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every((word) => ACKNOWLEDGEMENTS.has(word));
}

/** Why a batch has nothing to learn, or null when it may. */
export function salienceSkip(lines: readonly { trust: KnowledgeTrust; text: string }[]): string | null {
  const said = lines.filter((line) => line.trust === "owner" || line.trust === "peer");
  if (!said.length) return "no owner or peer lines";
  if (said.every((line) => isAcknowledgement(line.text))) return "only acknowledgements";
  return null;
}

export interface KnowledgeIntake {
  /** Writes a finished turn's episodes; false when it is not learned from. */
  noteTurn(turn: KnowledgeTurn): boolean;
  /** Queue a lane's waiting episodes now, without the quiet spell. */
  flush(sourceId: string): void;
  /** Queue every lane with episodes past its watermark (at start). */
  queueBacklog(): void;
  stop(): void;
}

/** The turns a flushed batch covers, for `projectOf`: the lane's bot and
 * thread, and when the batch's first and last lines were said. */
export interface FlushedTurns {
  botId: string;
  threadId: string;
  from: number;
  to: number;
}

/** The scope a lane's owner lines take when it has no project folder. */
const PERSONAL = "personal:owner";

export interface KnowledgeIntakeDeps {
  db: DatabaseSync;
  store: Pick<KnowledgeStore, "addEpisode" | "rescopeEpisodes">;
  /** The project a flushed batch's turns belong to now, or null (4.5).
   * Without it a batch keeps the scope its turns were written in. */
  projectOf?: (turns: FlushedTurns) => string | null;
  jobs: Pick<KnowledgeJobs, "queue" | "watermark">;
  quietMs: () => number;
  log?: (line: string) => void;
}

export function createKnowledgeIntake(deps: KnowledgeIntakeDeps): KnowledgeIntake {
  const { db } = deps;
  const log = deps.log ?? (() => {});
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  /** Episodes of a source past its watermark, oldest first. */
  const waiting = (sourceId: string) => db.prepare(`SELECT id, trust, scope, text, occurred_at,
      json_extract(kind_data_json, '$.botId') AS bot_id, json_extract(kind_data_json, '$.threadId') AS thread_id
    FROM episode WHERE json_extract(kind_data_json, '$.source') = ? AND id > ? ORDER BY id`)
    .all(sourceId, deps.jobs.watermark(sourceId)) as {
      id: number; trust: KnowledgeTrust; scope: string; text: string; occurred_at: number; bot_id: string | null; thread_id: string | null;
    }[];

  /** The project a batch wholly in the owner's personal scope moves to, or
   * null when it keeps its scope. */
  function flushProject(episodes: ReturnType<typeof waiting>): string | null {
    if (!deps.projectOf || episodes.some((episode) => episode.scope !== PERSONAL)) return null;
    const { bot_id: botId, thread_id: threadId } = episodes[0]!;
    if (!botId || !threadId) return null;
    const times = episodes.map((episode) => Number(episode.occurred_at));
    return deps.projectOf({ botId, threadId, from: Math.min(...times), to: Math.max(...times) });
  }

  function flush(sourceId: string): void {
    const timer = timers.get(sourceId);
    if (timer) clearTimeout(timer);
    timers.delete(sourceId);
    const episodes = waiting(sourceId);
    if (!episodes.length) return;
    const project = flushProject(episodes);
    const episodeIds = episodes.map((episode) => Number(episode.id));
    const skipReason = salienceSkip(episodes);
    inTransaction(db, () => {
      if (project) deps.store.rescopeEpisodes(episodeIds, `project:${project}`, INTAKE_ACTOR);
      deps.jobs.queue({ sourceId, episodeIds, ...(skipReason ? { skipReason } : {}) });
    });
  }

  const known = (sourceId: string, messageId: string) => Boolean(db.prepare(
    "SELECT 1 FROM episode WHERE source_ref = ? AND json_extract(kind_data_json, '$.source') = ? LIMIT 1").get(messageId, sourceId));

  return {
    noteTurn(turn) {
      const speaker = speakerOf(turn.person.senderId, turn.project);
      if (!speaker) return false;
      const sourceId = sourceOf(turn.botId, turn.threadId);
      const held = waiting(sourceId);
      if (held.length && held.at(-1)!.scope !== speaker.scope) flush(sourceId);
      const lines = [
        { line: turn.person, role: "person", principal: speaker.principal, trust: speaker.trust },
        { line: turn.bot, role: "bot", principal: `bot:${turn.botId}`, trust: "bot" as const },
      ];
      // A secret one line states, the other may only repeat ("4471#, noted"):
      // both lines are kept with it masked (never-save.ts, M3).
      const neverSave = neverSaveValues(lines.map(({ line }) => line.text));
      for (const { line, role, principal, trust } of lines) {
        if (!line.text.trim() || known(sourceId, line.messageId)) continue;
        deps.store.addEpisode({
          kind: "message", kindData: { source: sourceId, botId: turn.botId, threadId: turn.threadId, turnId: turn.turnId, role },
          sourceRef: line.messageId, principal, trust, scope: speaker.scope, occurredAt: line.at, text: line.text, audience: speaker.audience, neverSave,
        }, INTAKE_ACTOR);
      }
      const previous = timers.get(sourceId);
      if (previous) clearTimeout(previous);
      const timer = setTimeout(() => {
        try {
          flush(sourceId);
        } catch (error) {
          log(`knowledge: could not queue ${sourceId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }, deps.quietMs());
      timer.unref?.();
      timers.set(sourceId, timer);
      return true;
    },
    flush,
    queueBacklog() {
      const rows = db.prepare(`SELECT DISTINCT json_extract(e.kind_data_json, '$.source') AS source FROM episode e
        WHERE e.kind = 'message' AND json_extract(e.kind_data_json, '$.source') IS NOT NULL
          AND e.id > coalesce((SELECT w.last_episode_id FROM extraction_watermark w WHERE w.source_id = json_extract(e.kind_data_json, '$.source')), 0)`)
        .all() as { source: string }[];
      for (const { source } of rows) {
        if (timers.has(source)) continue;
        flush(source);
      }
    },
    stop() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
