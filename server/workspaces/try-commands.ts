// "Try it" on the project page: a component's commands run in a fresh work
// copy of its default branch, after the project's own setup. A command that
// passes there is a gate from then on (projects.ts recordTries). One that
// fails before any change cannot tell good work from bad, so it is not.
//
// - The work copy is made, set up and checked the way a builder's is
//   (gitKind.create, checks.run), so what goes wrong here is what would go
//   wrong there: a failed setup, or files the setup leaves that are neither
//   committed nor ignored.
// - A command that takes the changed files gets those of the branch's latest
//   commit that has one for it, among the last TRY_COMMIT_LIMIT.
// - A "done" needs the work copy clean and at the same commit before and
//   after the checks. So a command that passes but leaves changes there, or
//   moves it, is no gate: it would refuse every "done". What is left is read
//   with GitKind.uncommitted, as the "done" gate reads it (check-gate.ts), so
//   the two agree. A file the setup or an earlier command left is not held
//   against a command, unless it changed that file again.
// - The work copy is deleted afterwards. One a stopped Hattera left behind
//   goes at the next boot (`sweep`), or else when the component is next
//   tried.
// - A try takes as long as the setup and the commands take, so `start`
//   answers at once and `latest` says how it goes. One at a time per
//   component. This is kept in memory; how each command ended is kept with
//   the command.
import { CHANGED_FILES_ARG, TRY_COMMIT_LIMIT, type CommandTry, type ComponentTry, type ProjectCommand, type ProjectComponentView, type TriedCommand, type TryOutcome } from "../../shared/projects.ts";
import { latestChangeFor } from "./changed-files.ts";
import type { CheckResult, Checks } from "./checks.ts";
import { diskEntry, TRY_KEY, type GitKind } from "./git-kind.ts";
import { ProjectError, type ProjectStore } from "./projects.ts";
import type { Workspace, WorkspaceState, WorkspaceStore } from "./workspaces.ts";

export interface CommandTriesDeps {
  projects: Pick<ProjectStore, "get" | "recordTries">;
  workspaces: Pick<WorkspaceStore, "list">;
  gitKind: Pick<GitKind, "create" | "uncommitted" | "head" | "pathOf" | "discardTry">;
  checks: Pick<Checks, "run">;
  /** How a component's commands ended was kept, so what is in use may have
   * changed. */
  recorded?(): void;
  now?: () => number;
}

export interface CommandTries {
  /** Starts a try, or answers the one already running. Throws ProjectError
   * for a component that is not there or has no commands. */
  start(projectId: string, componentId: string): ComponentTry;
  /** The latest try since Hattera started, or null. */
  latest(projectId: string, componentId: string): ComponentTry | null;
  /** Boot: discards the work copies of tries an earlier Hattera did not
   * finish; the ids discarded. A try started meanwhile waits for it. */
  sweep(): Promise<string[]>;
}

/** States of a work copy that is gone, or was never made. */
const GONE: ReadonlySet<WorkspaceState> = new Set(["removed", "archived", "failed"]);

function outcomeOf(result: CheckResult, clean: boolean): TryOutcome {
  if (result.outcome === "not-run") return "no-files";
  if (result.outcome === "failed") return result.timedOut ? "timed-out" : "failed";
  return clean ? "passed" : "not-clean";
}

const notRun = (command: ProjectCommand): TriedCommand => ({
  kind: command.kind, command: command.cmd.join(" "), outcome: "setup-failed", exitCode: null, durationMs: 0, files: null, filesFrom: null, skippedFiles: [],
  leftFiles: [], movedTo: null, output: [],
});

export function createCommandTries(deps: CommandTriesDeps): CommandTries {
  const now = deps.now ?? Date.now;
  const latest = new Map<string, ComponentTry>();
  const keyOf = (projectId: string, componentId: string) => `${projectId}/${componentId}`;

  let sweeping: Promise<unknown> = Promise.resolve();

  /** Discards the try copies among `found`; the ids of those that are gone. */
  async function discardLeft(found: readonly Workspace[]): Promise<string[]> {
    const gone: string[] = [];
    for (const left of found) {
      if (left.sliceKey === TRY_KEY && !GONE.has(left.state) && (await deps.gitKind.discardTry(left.id)) === null) gone.push(left.id);
    }
    return gone;
  }

  async function tryOne(workspaceId: string, sha: string, command: ProjectCommand): Promise<TriedCommand> {
    const path = deps.gitKind.pathOf(workspaceId);
    const change = command.cmd.includes(CHANGED_FILES_ARG) ? await latestChangeFor(path, sha, command.cwdRel, TRY_COMMIT_LIMIT) : null;
    /** The head, and each path its commit does not have as it is, with what
     * is there now. */
    const state = async () => {
      const held = await deps.gitKind.uncommitted(workspaceId);
      const files = new Map<string, string>();
      for (const file of [...held.tracked, ...held.untracked]) files.set(file, JSON.stringify(await diskEntry(path, file)));
      if (held.merging) files.set("MERGE_HEAD", "a merge stopped half way");
      return { head: await deps.gitKind.head(workspaceId), files };
    };
    const before = await state();
    const [result] = await deps.checks.run({ workspaceId, runId: null, commands: [command], ...(change ? { changed: { files: change.files } } : {}) });
    const after = await state();
    const leftFiles = [...after.files].filter(([file, now]) => before.files.get(file) !== now).map(([file]) => file).sort();
    const movedTo = after.head === before.head ? null : after.head;
    return {
      kind: command.kind, command: result!.command, outcome: outcomeOf(result!, leftFiles.length === 0 && movedTo === null), exitCode: result!.exitCode,
      durationMs: result!.durationMs, files: result!.files ? [...result!.files] : null, filesFrom: change?.commit ?? null,
      skippedFiles: [...(result!.skippedFiles ?? [])], leftFiles, movedTo, output: result!.tail,
    };
  }

  async function tryIn(projectId: string, component: ProjectComponentView, startedAt: number): Promise<ComponentTry> {
    const { componentId, defaultBranch } = component;
    const commands = component.commands;
    await sweeping;
    await discardLeft(deps.workspaces.list({ projectId, componentId }));
    const workspace = await deps.gitKind.create({ projectId, componentId, purpose: "scratch", branch: `hattera/try/${componentId}`, freeBranch: true, sliceKey: TRY_KEY });
    const sha = workspace.baseSha!;
    let setupFailure: string | null = null;
    let leftFiles: string[] = [];
    let tried: TriedCommand[] = [];
    let kept: string | null = null;
    try {
      const held = await deps.gitKind.uncommitted(workspace.id);
      leftFiles = [...held.tracked, ...held.untracked];
      if (workspace.state === "setup-failed") {
        setupFailure = workspace.stateReason ?? "the setup failed";
        tried = commands.map(notRun);
      } else {
        for (const command of commands) tried.push(await tryOne(workspace.id, sha, command));
      }
    } finally {
      kept = await deps.gitKind.discardTry(workspace.id);
    }
    const at = now();
    deps.projects.recordTries(projectId, componentId, component, commands.map((command, index) => {
      const { outcome, exitCode } = tried[index]!;
      const record: CommandTry = { outcome, at, sha, ...(outcome === "failed" ? { exitCode } : {}) };
      return { command, tried: record };
    }));
    deps.recorded?.();
    return { state: "finished", startedAt, finishedAt: at, branch: defaultBranch, sha, setupFailure, leftFiles, commands: tried, kept };
  }

  return {
    start(projectId, componentId) {
      const key = keyOf(projectId, componentId);
      const component = deps.projects.get(projectId)?.components.find((found) => found.componentId === componentId);
      if (!component) throw new ProjectError(404, `there is no component ${componentId} in project ${projectId}`);
      const current = latest.get(key);
      if (current?.state === "running") return current;
      if (component.commands.length === 0) throw new ProjectError(409, `component ${componentId} has no check commands to try`);
      const startedAt = now();
      const running: ComponentTry = { state: "running", startedAt };
      latest.set(key, running);
      void tryIn(projectId, component, startedAt)
        .catch((error: unknown): ComponentTry => ({ state: "error", startedAt, finishedAt: now(), error: error instanceof Error ? error.message : String(error) }))
        .then((ended) => latest.set(key, ended));
      return running;
    },
    sweep() {
      // Listed now, before any try of this process can make one.
      const swept = discardLeft(deps.workspaces.list());
      sweeping = swept.catch(() => undefined);
      return swept;
    },
    latest: (projectId, componentId) => latest.get(keyOf(projectId, componentId)) ?? null,
  };
}
