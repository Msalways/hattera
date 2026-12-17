// Run frames (UI-06): one `run.changed` per run write, built from the run as
// that write left it (server/routing/runs.ts announces each once it
// commits, in order). The frame names the run and what a list shows at a
// glance (status, what it waits on, whether its result is in); the runs list
// asks again for the rest. Who may hear it is decided per stream
// (bot-visibility.ts frameForMember): a member hears only of runs in threads
// and of bots they may see.
import type { Run } from "../routing/runs.ts";
import type { V2Frame } from "../../shared/wire.ts";

export function runFrame(run: Run): Extract<V2Frame, { kind: "run.changed" }> {
  return {
    kind: "run.changed",
    runId: run.id,
    ...(run.threadId ? { threadId: run.threadId } : {}),
    ...(run.botId ? { botId: run.botId } : {}),
    status: run.status,
    ...(run.waitKind ? { waitKind: run.waitKind } : {}),
    resultReady: run.result !== null,
  };
}
