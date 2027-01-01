// What a model reads of the messages about one job.
//
// A job is told to the person as it goes: its result, that its review began
// and ended, the outcome. Each is a message of the conversation, and the
// person keeps them all. A model that reads the conversation needs the job as
// it stands, once: the newest full report says everything the ones before it
// said (review-chain.ts chainReport), so those are left out of what any engine
// is given: a resumed session, a replay, a summary, a room.
import type { WireMessage as Message } from "../shared/wire.ts";

/** What a message says about a job. `full`: the job as it stands, complete on
 * its own. `progress`: one step of it, which a later full report covers. */
export type JobMark = NonNullable<Message["job"]>;

/** The ids of the messages a later full report of the same job covers.
 * `messages` is one branch, oldest first. */
export function coveredJobReports(messages: readonly Pick<Message, "id" | "job">[]): Set<string> {
  const covered = new Set<string>();
  const reported = new Set<string>();
  for (const { id, job } of messages.toReversed()) {
    if (!job) continue;
    if (reported.has(job.id)) covered.add(id);
    else if (job.says === "full") reported.add(job.id);
  }
  return covered;
}
