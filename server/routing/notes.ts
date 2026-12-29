// The notes of a review: its minor findings still open when its chain ended
// (review-chain.ts openNotes). The work goes on with them, and nothing has to
// be done about one. So that the choice is not between a job and a review for
// a small thing and leaving it for good, Hattera gives each to one later job
// that works on that code anyway:
//
// - The job's work copy holds the commit the note is about, as git says.
// - Where the job's brief names files and the note does too, one of the
//   note's files is among them. A note of files the job does not name waits
//   for another.
// - Who got a note is written on it (0109 given_run_id), and nobody else gets
//   it, unless that run failed and no other try of it is under way or done.
//
// The worker is told in its first message, its reviewer in the bundle, so
// that settling a note is not taken for work outside the brief. Both read the
// record, as a try on another model does.
import { basename } from "node:path/posix";

import { isBehind } from "../workspaces/commit-makers.ts";
import { GitError } from "../workspaces/git.ts";
import type { Workspace } from "../workspaces/workspaces.ts";
import { stampOfWork, type Finding } from "./review-chain.ts";
import { NOT_DONE, runsBefore, type Run } from "./runs.ts";
import type { RoutingSpine } from "./spine.ts";

/** The most one job is given; the others wait for the next. */
const NOTES_PER_JOB = 5;
const TEXT_CHARS = 300;
const EVIDENCE_CHARS = 200;

type Note = Pick<Finding, "text" | "evidence">;

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The files of the work copy a note speaks of: those whose path it gives,
 * else those whose name it gives. */
export function filesOfNote(note: Note, tracked: readonly string[]): string[] {
  const said = `${note.evidence}\n${note.text}`.replaceAll("\\", "/");
  const gives = (name: string) => said.includes(name) && new RegExp(`(?<![\\w.-])${escaped(name)}(?![\\w-]|[./]\\w)`).test(said);
  const byPath = tracked.filter((path) => path.includes("/") && gives(path));
  return byPath.length ? byPath : tracked.filter((path) => gives(basename(path)));
}

/** Whether a brief's `files` take in the path: the file itself, a folder it
 * is in, or a pattern whose fixed start it has. */
export function namesFile(files: readonly string[], path: string): boolean {
  return files.some((given) => {
    const file = given.trim().replaceAll("\\", "/").replace(/^\.\//, "");
    const star = file.indexOf("*");
    if (star >= 0) return path.startsWith(file.slice(0, star));
    const folder = file.replace(/\/+$/, "");
    return folder === "" || folder === "." || path === folder || path.startsWith(`${folder}/`);
  });
}

/** The ids of the free notes a job in that work copy can settle on its way,
 * the newest first. A job never waits or fails for them. */
export async function notesFor(spine: Pick<RoutingSpine, "chains" | "runs" | "gitKind">, workspace: Workspace, files: readonly string[]): Promise<string[]> {
  if (workspace.purpose === "review") return [];
  const free = spine.chains.freeNotes(workspace.projectId, workspace.componentId);
  if (!free.length) return [];
  try {
    const head = await spine.gitKind.head(workspace.id);
    const tracked = files.length ? await spine.gitKind.listFiles(workspace.id) : [];
    return await spine.gitKind.withGit(workspace.id, async (git) => {
      const held = new Map<string, boolean>();
      const fit: string[] = [];
      for (const note of free) {
        const review = spine.runs.get(note.reviewRunId);
        const judged = review ? stampOfWork(review)?.headSha : undefined;
        if (!judged) continue;
        // A commit this repository does not have is not in the copy either.
        if (!held.has(judged)) held.set(judged, await isBehind(git, judged, head).catch((error: unknown) => {
          if (error instanceof GitError) return false;
          throw error;
        }));
        if (!held.get(judged)) continue;
        const about = filesOfNote(note, tracked);
        if (about.length && !about.some((path) => namesFile(files, path))) continue;
        fit.push(note.id);
        if (fit.length === NOTES_PER_JOB) break;
      }
      return fit;
    });
  } catch (error) {
    console.error(`[notes] the notes for work in ${workspace.id} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

/** The notes of a run that is tried again on another model: its own, and
 * those of the tries before it. */
export function notesOfTries(spine: Pick<RoutingSpine, "chains" | "runs">, run: Run): Finding[] {
  const before = runsBefore(spine.runs, run);
  const done = before.findIndex((earlier) => !NOT_DONE.includes(earlier.status));
  return spine.chains.notesGiven([run, ...(done < 0 ? before : before.slice(0, done))].map((tried) => tried.id));
}

const noteLine = (note: Note) => `- ${note.text.slice(0, TEXT_CHARS)} (${note.evidence.slice(0, EVIDENCE_CHARS)})`;

/** What a worker reads about the notes its run was given; "" for none. */
export const notesText = (notes: readonly Note[]): string => (notes.length ? [
  "Notes of an earlier review of this code. They hold nothing up, and your task and its scope come first. Settle one only in code your task changes anyway, leave the others, and name in your summary those you settled. One may be settled already:",
  ...notes.map(noteLine),
].join("\n") : "");

/** The same for the work's reviewer. */
export const notesOfWork = (notes: readonly Note[]): string[] => (notes.length ? ["",
  "The work was also given these notes of an earlier review, to settle in code it changes anyway. Settling one is part of its task, and leaving one is no fault:",
  ...notes.map(noteLine),
] : []);
