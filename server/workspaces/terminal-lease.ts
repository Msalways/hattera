// The Terminal tab in a workspace (SV-05): the writer lease as the terminal
// sees it. Typing needs the lease free or the owner's; Take over is the
// owner taking it (a run holding it pauses after its current turn, P2-18);
// Hand back is the owner releasing it, to the run they paused first.
import type { TerminalLease } from "../../shared/api/terminal.ts";
import type { TerminalWorkspace } from "../routes/terminal.ts";
import type { RunLeases } from "./run-leases.ts";
import type { WorkspaceStore } from "./workspaces.ts";

export function leaseView(workspaces: Pick<WorkspaceStore, "lease">, workspaceId: string): TerminalLease {
  const holder = workspaces.lease(workspaceId)?.holder ?? null;
  if (holder === null) return { workspaceId, holder: "free", writable: true };
  if (holder === "owner") return { workspaceId, holder: "owner", writable: true };
  return { workspaceId, holder: "run", runId: holder.slice("run:".length), writable: false };
}

export function terminalWorkspace(deps: { workspaces: Pick<WorkspaceStore, "lease" | "get">; leases: Pick<RunLeases, "ownerTake" | "ownerRelease"> }, workspaceId: string): TerminalWorkspace {
  return {
    workspaceId,
    lease: () => leaseView(deps.workspaces, workspaceId),
    takeOver() {
      if (deps.workspaces.lease(workspaceId)?.holder !== "owner") deps.leases.ownerTake(workspaceId, "the owner took over in the terminal");
      return leaseView(deps.workspaces, workspaceId);
    },
    handBack() {
      if (deps.workspaces.lease(workspaceId)?.holder === "owner") deps.leases.ownerRelease(workspaceId, "the owner handed back from the terminal");
      return leaseView(deps.workspaces, workspaceId);
    },
  };
}
