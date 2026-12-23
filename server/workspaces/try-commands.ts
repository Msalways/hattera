// "Try it" on the project page: a component's commands run in a fresh work
// copy of its default branch, after the project's own setup. A command that
// passes there is a gate from then on (projects.ts recordTries). One that
// fails before any change cannot tell good work from bad, so it is not.
//
// - The work copy is made, set up and checked the way a builder's is
//   (gitKind.create, checks.run), so what goes wrong here is what would go
//   wrong there: a failed setup, or files the setup leaves that are neither
//   committed nor ignored.
// - A command that takes the changed files gets those of the branch's last
//   commit.
// - The work copy is deleted afterwards. One a stopped Hattera left behind
//   goes when the component is next tried.
// - A try takes as long as the setup and the commands take, so `start`
//   answers at once and `latest` says how it goes. One at a time per
//   component. This is kept in memory; how each command ended is kept with
//   the command.
import type { CommandTry, ComponentTry, ProjectCommand, ProjectComponentView, TriedCommand, TryOutcome } from "../../shared/projects.ts";
import { lastCommitRange } from "./changed-files.ts";
import type { CheckResult, Checks } from "./checks.ts";
import { TRY_KEY, type GitKind } from "./git-kind.ts";
import { ProjectError, type ProjectStore } from "./projects.ts";
import type { WorkspaceState, WorkspaceStore } from "./workspaces.ts";

export interface CommandTriesDeps {
  projects: Pick<ProjectStore, "get" | "recordTries">;
  workspaces: Pick<WorkspaceStore, "list">;
  gitKind: Pick<GitKind, "create" | "status" | "pathOf" | "discardTry">;
  checks: Pick<Checks, "run">;
  now?: () => number;
}

export interface CommandTries {
  /** Starts a try, or answers the one already running. Throws ProjectError
   * for a component that is not there or has no commands. */
  start(projectId: string, componentId: string): ComponentTry;
  /** The latest try since Hattera started, or null. */
  latest(projectId: string, componentId: string): ComponentTry | null;
}

/** States of a work copy that is gone, or was never made. */
const GONE: ReadonlySet<WorkspaceState> = new Set(["removed", "archived", "failed"]);

function outcomeOf(result: CheckResult): TryOutcome {
  if (result.ran === false) return "no-files";
  if (result.timedOut) return "timed-out";
  return result.exitCode === 0 ? "passed" : "failed";
}

const triedCommand = (command: ProjectCommand, result: CheckResult): TriedCommand => ({
  kind: command.kind, command: result.command, outcome: outcomeOf(result), exitCode: result.exitCode, durationMs: result.durationMs,
  files: result.files ? [...result.files] : null, skippedFiles: [...(result.skippedFiles ?? [])], output: result.tail,
});

const notRun = (command: ProjectCommand): TriedCommand => ({
  kind: command.kind, command: command.cmd.join(" "), outcome: "setup-failed", exitCode: null, durationMs: 0, files: null, skippedFiles: [], output: [],
});

export function createCommandTries(deps: CommandTriesDeps): CommandTries {
  const now = deps.now ?? Date.now;
  const latest = new Map<string, ComponentTry>();
  const keyOf = (projectId: string, componentId: string) => `${projectId}/${componentId}`;

  async function tryIn(projectId: string, component: ProjectComponentView, startedAt: number): Promise<ComponentTry> {
    const { componentId, defaultBranch } = component;
    const commands = component.commands;
    for (const left of deps.workspaces.list({ projectId, componentId })) {
      if (left.sliceKey === TRY_KEY && !GONE.has(left.state)) await deps.gitKind.discardTry(left.id);
    }
    const workspace = await deps.gitKind.create({ projectId, componentId, purpose: "scratch", branch: `hattera/try/${componentId}`, freeBranch: true, sliceKey: TRY_KEY });
    const sha = workspace.baseSha!;
    let setupFailure: string | null = null;
    let leftFiles: string[] = [];
    let tried: TriedCommand[] = [];
    let kept: string | null = null;
    try {
      leftFiles = (await deps.gitKind.status(workspace.id)).paths;
      if (workspace.state === "setup-failed") {
        setupFailure = workspace.stateReason ?? "the setup failed";
        tried = commands.map(notRun);
      } else {
        const changed = await lastCommitRange(deps.gitKind.pathOf(workspace.id), sha);
        const results = await deps.checks.run({ workspaceId: workspace.id, runId: null, commands, changed });
        tried = results.map((result, index) => triedCommand(commands[index]!, result));
      }
    } finally {
      const after = await deps.gitKind.discardTry(workspace.id);
      if (after.state !== "removed") kept = after.stateReason ?? after.state;
    }
    const at = now();
    deps.projects.recordTries(projectId, componentId, commands.map((command, index) => {
      const { outcome, exitCode } = tried[index]!;
      const record: CommandTry = { outcome, at, sha, ...(outcome === "failed" ? { exitCode } : {}) };
      return { command, tried: record };
    }));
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
    latest: (projectId, componentId) => latest.get(keyOf(projectId, componentId)) ?? null,
  };
}
