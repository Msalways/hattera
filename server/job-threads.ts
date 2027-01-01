// One thread per job.
//
// A thread belongs to a job, not to the teammate doing it. A conversation
// used to have one thread with each teammate, so every later job was done on
// top of the chat of all the earlier ones: it re-read them at each step, and
// it ran on the model the first of them had started on.
//
// Rules:
// - A request about a job goes into that job's thread: the thread it names,
//   else, for a repeat or rework, the one its earlier request went into.
// - Anything else is a new job and opens a thread of its own.
// - A job whose thread cannot take the work as it is (jobMove) goes on in a
//   new thread, which starts with a short handover in place of the old chat.
// - Two jobs one conversation gave the same teammate never run at once, nor
//   do two jobs of one room: they usually share files. The earlier goes
//   first (heldByOtherJob).
//
// Who does the job, and on which model, is decided elsewhere: this module
// only says which thread it runs in, whatever the engine or the kind of work.
import { DEFAULT_LEVEL, type Level } from "../shared/routing.ts";
import { withOpenPoints } from "./routing/levels.ts";
import { escapeNotes } from "./peer-provenance.ts";
import type { RoomHandoff } from "./room-handoffs.ts";

/** An earlier request to the same teammate under the same requester's turn. */
export interface SentRequest {
  text: string;
  threadId: string;
}

/** The thread of the job a request is about, or undefined for a new job.
 * `named`: the thread it names; `sent`: what this turn (and the turns that
 * resume it) already sent the teammate, oldest first; `newest`: the thread of
 * the newest job this conversation gave it. Pure. */
export function jobThreadOf(request: { text: string; rework: boolean; named?: string }, sent: readonly SentRequest[], newest?: string): string | undefined {
  if (request.named) return request.named;
  const same = sent.findLast((earlier) => earlier.text === request.text);
  if (same) return same.threadId;
  return request.rework ? sent.at(-1)?.threadId ?? newest : undefined;
}

/** Why a job goes on in a new thread: its own cannot take the work, or it is
 * a routed run sent again (each run has a thread of its own). */
export type JobMove = "archived" | "level" | "access" | "again";

/** Why the work cannot go on in the job's own thread, or null when it can.
 * `level`: how hard the work its model was chosen for was said to be, null
 * when routing did not choose that model (routing off, or the person did: a
 * person's choice stays). `asked`: how hard this request is said to be.
 * `wider`: the thread runs with more access than the conversation asking
 * allows. Pure. */
export function jobMove(thread: { archived: boolean; level: Level | null; wider: boolean }, asked?: Level): Exclude<JobMove, "again"> | null {
  if (thread.archived) return "archived";
  if (thread.wider) return "access";
  return asked !== undefined && thread.level !== null && thread.level !== asked ? "level" : null;
}

/** How hard a request for a job that has a thread is, to compare with the work
 * that thread's model was chosen for. Open points make it normal at least, but
 * not when it sends the same job back: the bot that did it goes on with it, in
 * the chat it did it in. */
export function askedLevel(ask: { level?: Level; openPoints: number; rework: boolean }, job: { said: Level; counted: Level } | null): Level | undefined {
  if (ask.level !== undefined && ask.level === job?.said && (ask.rework || !ask.openPoints)) return job.counted;
  if (ask.rework || !ask.openPoints) return ask.level;
  return withOpenPoints(ask.level ?? job?.counted ?? DEFAULT_LEVEL, ask.openPoints);
}

/** The level a routed pick was made for, when nobody said one. */
export const levelSaid = (level: Level | undefined): Level => level ?? DEFAULT_LEVEL;

const MOVED: Record<JobMove, string> = {
  archived: "the person archived its thread",
  level: "the work is now of another difficulty, so it moved to a model of that level",
  access: "its thread runs with more access than this request may use",
  again: "it was sent again, and each run has a thread of its own",
};

/** What a new thread is told of the job it takes over. */
export interface JobRecord {
  title: string;
  /** The requests the job's thread was given, oldest first. */
  asked: readonly string[];
  /** How its last request ended, and what came back. */
  last?: { status: string; text: string };
}

/** Why a job goes on in a new thread, for the bot that sent it. */
export const movedBecause = (move: JobMove): string => MOVED[move];

const ASKED_MAX = 1_500;
const RESULT_MAX = 3_000;
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const HOW_ENDED: Record<string, string> = { completed: "finished", failed: "failed", cancelled: "stopped" };

/** The short handover a job's new thread starts with: what was asked, what
 * came of it, and where it stands. Bot-written text in it is defused. Pure. */
export function handoverText(job: JobRecord, move: JobMove): string {
  const say = (text: string, max: number) => escapeNotes(clip(text.trim(), max));
  const first = job.asked[0];
  const latest = job.asked.length > 1 ? job.asked.at(-1) : undefined;
  return [
    `[Handover from the job's earlier thread ${JSON.stringify(clip(job.title, 80))}: ${MOVED[move]}. That chat is not here; this is where the job stands.]`,
    ...(first ? [`First asked: ${say(first, ASKED_MAX)}`] : []),
    ...(latest && latest !== first ? [`Last asked: ${say(latest, ASKED_MAX)}`] : []),
    job.last?.text.trim() ? `What came of it (${HOW_ENDED[job.last.status] ?? job.last.status}): ${say(job.last.text, RESULT_MAX)}` : "No result was reported.",
    "Look at the work itself as it is now before you change it.",
  ].join("\n");
}

/** One job of a conversation, as its bots are told of it. */
export interface JobLine {
  threadId: string;
  title: string;
  botName: string;
  /** The job is the reader's own. */
  own: boolean;
  state: string;
}

/** Jobs named in one turn; the rest are a list_threads call away. */
export const JOB_LINES_MAX = 8;

/** The jobs a conversation gave out, newest first, so a question or a change
 * goes to the thread that did the work. "" with none. Pure. */
export function jobsPrompt(jobs: readonly JobLine[]): string {
  if (!jobs.length) return "";
  const shown = jobs.slice(0, JOB_LINES_MAX).map((job) => ({ thread_id: job.threadId, job: clip(job.title, 80), by: job.own ? "you" : job.botName, state: job.state }));
  const more = jobs.length - shown.length;
  return ` Jobs of this conversation, newest first: ${JSON.stringify(shown)}.${more > 0 ? ` ${more} older: list_threads.` : ""} To ask about one of them or change it, send coordinate_bots its thread_id; only work that belongs to none of them is a new job, without thread_id. If it is not clear which job the person means, ask them.`;
}

type JobNode = Pick<RoomHandoff, "id" | "parentId" | "botId" | "groupId" | "threadId" | "status">;

/** Another job of the same conversation is running, and this one waits for
 * it: a job of the same teammate, or any job when a room gave them out. A job
 * waiting for its own teammates holds nobody. Pure. */
export function heldByOtherJob(node: JobNode, nodes: ReadonlyMap<string, JobNode>): boolean {
  const from = node.parentId ? nodes.get(node.parentId) : undefined;
  if (!from || node.groupId) return false;
  for (const other of nodes.values()) {
    if (other.id === node.id || other.status !== "running" || other.groupId || !other.parentId) continue;
    if (nodes.get(other.parentId)?.threadId === from.threadId && (from.groupId !== undefined || other.botId === node.botId)) return true;
  }
  return false;
}
