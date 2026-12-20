// P2-17: the owner's projects, on the Model routing page while the spine
// runs (projects live in hattera.db). A plain list and a register form: each
// component is a git repository on this machine, named by its git dir
// (`.git`, or `.pgit`); the folder path is this machine's registry entry,
// never part of the project record. Commands are registered through the
// API; each command's run_checks time limit (P2-22) is edited here, and the
// card names this machine's workspace root, where the worktrees live. Check
// commands a teammate proposed (propose_checks) show under the component
// they are for, with Approve and Dismiss; nothing in them runs before that.
import { useState } from "react";
import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { projectRoutes } from "../../shared/api/projects";
import { settingsSpot } from "../../shared/app-paths";
import { COMMAND_TIMEOUT_MS, type CheckProposalView, type NewProject, type ProjectCommand, type ProjectsResponse, type ProjectView } from "../../shared/projects";
import { useBots } from "@/state/resources";
import { useServerResource } from "@/state/server-cache";
import { errorText } from "./ModelPoolSettings";
import { Card } from "./SettingsPrimitives";

const INPUT = "w-full rounded-lg border border-hairline/40 bg-inset px-2 py-1 text-[12px] text-ink disabled:opacity-50";
const loadProjects = () => request(projectRoutes.list);

interface Draft {
  name: string;
  path: string;
  gitDirName: string;
  defaultBranch: string;
  integrationBranch: string;
  commitName: string;
  commitEmail: string;
}

const EMPTY: Draft = { name: "", path: "", gitDirName: ".git", defaultBranch: "main", integrationBranch: "", commitName: "", commitEmail: "" };

/** The register request for one-component projects, the common case. */
export function draftToProject(draft: Draft): NewProject {
  const identity = draft.commitName.trim() && draft.commitEmail.trim() ? { name: draft.commitName.trim(), email: draft.commitEmail.trim() } : null;
  return {
    name: draft.name.trim(),
    components: [{
      componentId: "app",
      path: draft.path.trim(),
      gitDirName: draft.gitDirName.trim(),
      defaultBranch: draft.defaultBranch.trim(),
      integrationBranch: draft.integrationBranch.trim() || null,
      commitIdentity: identity,
    }],
  };
}

const MINUTE_MS = 60_000;
/** run_checks' limit when a command sets none (server/workspaces/checks.ts). */
export const DEFAULT_TIME_LIMIT_MINUTES = 10;
export const TIME_LIMIT_MINUTES = { min: Math.ceil(COMMAND_TIMEOUT_MS.min / MINUTE_MS), max: Math.floor(COMMAND_TIMEOUT_MS.max / MINUTE_MS) } as const;

/** A time limit typed in minutes: null for empty (the default), the
 * milliseconds when a whole number in bounds, else undefined (refused). */
export function parseTimeLimit(text: string): number | null | undefined {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) return undefined;
  const minutes = Number(trimmed);
  if (minutes < TIME_LIMIT_MINUTES.min || minutes > TIME_LIMIT_MINUTES.max) return undefined;
  return minutes * MINUTE_MS;
}

/** The component's commands with one command's time limit set (or left to
 * the default when null): the PATCH replaces the whole list. */
export function commandsWithTimeLimit(commands: readonly ProjectCommand[], index: number, timeoutMs: number | null): ProjectCommand[] {
  return commands.map((command, at) => {
    if (at !== index) return command;
    const { timeoutMs: _old, ...rest } = command;
    return timeoutMs === null ? rest : { ...rest, timeoutMs };
  });
}

const minutesText = (command: ProjectCommand) => (command.timeoutMs === undefined ? "" : String(Math.round(command.timeoutMs / MINUTE_MS)));

function CommandLimit({ command, busy, onSave }: { command: ProjectCommand; busy: boolean; onSave: (timeoutMs: number | null) => void }) {
  const [text, setText] = useState(minutesText(command));
  const parsed = parseTimeLimit(text);
  const changed = parsed !== undefined && parsed !== (command.timeoutMs ?? null);
  const label = t("settings.projects.timeLimit", { kind: command.kind });
  return (
    <li data-command={command.kind} className="flex flex-wrap items-center gap-2">
      <span className="min-w-0 flex-1 truncate font-mono">{`${command.kind}: ${command.cmd.join(" ")}`}</span>
      <label className="flex items-center gap-1">
        <input inputMode="numeric" value={text} disabled={busy} aria-label={label} placeholder={String(DEFAULT_TIME_LIMIT_MINUTES)}
          aria-invalid={parsed === undefined} className="w-14 rounded-lg border border-hairline/40 bg-inset px-2 py-0.5 text-right text-[12px] text-ink disabled:opacity-50"
          onChange={(event) => setText(event.target.value)} />
        {t("settings.projects.minutes")}
      </label>
      <button type="button" className="ui-button ui-button-sm rounded-lg" disabled={busy || !changed} onClick={() => parsed !== undefined && onSave(parsed)}>
        {t("settings.projects.saveLimit")}
      </button>
      {parsed === undefined && (
        <span role="alert" className="w-full text-danger">{t("settings.projects.timeLimitInvalid", { min: TIME_LIMIT_MINUTES.min, max: TIME_LIMIT_MINUTES.max })}</span>
      )}
    </li>
  );
}

/** One teammate's proposed check commands, for the owner to decide. */
export function CheckProposal({ proposal, botName, busy, onApprove, onDismiss }: {
  proposal: CheckProposalView;
  botName: string;
  busy: boolean;
  onApprove: () => void;
  onDismiss: () => void;
}) {
  return (
    <li data-proposal={proposal.id} className="rounded-lg border border-hairline/40 px-2 py-1">
      <div>{t("settings.projects.proposal.from", { bot: botName })}</div>
      <ul className="mt-1 space-y-0.5">
        {proposal.commands.map((command, index) => (
          <li key={index}>
            <span className="font-mono text-ink">{`${command.kind}: ${command.cmd.join(" ")}`}</span>
            {` · ${command.why}`}
          </li>
        ))}
      </ul>
      <div className="mt-1 flex gap-2">
        <button type="button" className="ui-button ui-button-sm rounded-lg" disabled={busy} onClick={onApprove}>{t("settings.projects.proposal.approve")}</button>
        <button type="button" className="ui-button ui-button-sm rounded-lg" disabled={busy} onClick={onDismiss}>{t("settings.projects.proposal.dismiss")}</button>
      </div>
    </li>
  );
}

export function ProjectRow({ project, busy, onRemove, onCommands, proposals = [], botName = (botId) => botId, onApprove, onDismiss }: {
  project: ProjectView;
  busy: boolean;
  onRemove: () => void;
  onCommands: (componentId: string, commands: ProjectCommand[]) => void;
  /** Pending check proposals; the row shows those for its components. */
  proposals?: readonly CheckProposalView[];
  botName?: (botId: string) => string;
  onApprove?: (proposalId: string) => void;
  onDismiss?: (proposalId: string) => void;
}) {
  return (
    <li data-project={project.id} className="rounded-lg bg-inset px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-[13px] font-medium text-ink">{project.name}</div>
        <button type="button" className="ui-button ui-button-sm rounded-lg" disabled={busy} onClick={onRemove}>{t("settings.projects.remove")}</button>
      </div>
      <ul className="mt-1 space-y-1">
        {project.components.map((component) => (
          <li key={component.componentId} className="text-[12px] text-ink-secondary">
            <div className="font-mono text-ink">{component.path ?? t("settings.projects.notOnThisMachine")}</div>
            <div>
              {t("settings.projects.componentLine", { gitDir: component.gitDirName, branch: component.defaultBranch })}
              {component.integrationBranch ? ` · ${t("settings.projects.integration", { branch: component.integrationBranch })}` : ""}
            </div>
            <div>
              {component.commitIdentity
                ? t("settings.projects.identity", { name: component.commitIdentity.name, email: component.commitIdentity.email })
                : t("settings.projects.noIdentity")}
            </div>
            {component.commands.length > 0 && (
              <div className="mt-1">
                <div>{t("settings.projects.timeLimitHint", { minutes: DEFAULT_TIME_LIMIT_MINUTES })}</div>
                <ul className="mt-1 space-y-1">
                  {component.commands.map((command, index) => (
                    <CommandLimit key={`${index}:${command.kind}:${command.timeoutMs ?? ""}`} command={command} busy={busy}
                      onSave={(timeoutMs) => onCommands(component.componentId, commandsWithTimeLimit(component.commands, index, timeoutMs))} />
                  ))}
                </ul>
              </div>
            )}
            {component.commands.length === 0 && <div className="mt-1">{t("settings.projects.noCommands")}</div>}
            {proposals.some((proposal) => proposal.projectId === project.id && proposal.componentId === component.componentId) && (
              <div className="mt-1">
                <div>{t("settings.projects.proposal.title")}</div>
                <ul className="mt-1 space-y-1">
                  {proposals.filter((proposal) => proposal.projectId === project.id && proposal.componentId === component.componentId).map((proposal) => (
                    <CheckProposal key={proposal.id} proposal={proposal} botName={botName(proposal.botId)} busy={busy}
                      onApprove={() => onApprove?.(proposal.id)} onDismiss={() => onDismiss?.(proposal.id)} />
                  ))}
                </ul>
              </div>
            )}
          </li>
        ))}
      </ul>
    </li>
  );
}

/** Where Hattera makes this machine's worktrees; read only here. */
export function WorkspaceRootLine({ root }: { root: string | null }) {
  if (!root) return null;
  return (
    <p data-workspace-root className="mb-2 text-[12px] text-ink-secondary">
      {t("settings.projects.workspaceRoot")} <span className="font-mono text-ink">{root}</span>
    </p>
  );
}

export function ProjectsSettings() {
  const read = useServerResource<ProjectsResponse>("projects", loadProjects);
  const bots = useBots();
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (action: () => Promise<ProjectsResponse>, after?: () => void) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      read.set(await action());
      after?.();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  const field = (key: keyof Draft, label: string, placeholder?: string) => (
    <label className="block text-[12px] text-ink-secondary">
      {label}
      <input value={draft[key]} disabled={busy} placeholder={placeholder} aria-label={label} className={INPUT}
        onChange={(event) => setDraft({ ...draft, [key]: event.target.value })} />
    </label>
  );
  const projects = read.data?.projects ?? [];
  const ready = draft.name.trim() && draft.path.trim() && draft.gitDirName.trim() && draft.defaultBranch.trim();
  return (
    // The spot Needs you's notices about check commands link to.
    <div id={settingsSpot.projects}>
    <Card title={t("settings.projects.title")} subtitle={t("settings.projects.subtitle")}>
      <WorkspaceRootLine root={read.data?.workspaceRoot ?? null} />
      {read.status === "error" && <p role="alert" className="text-[12px] text-danger">{errorText(read.error)}</p>}
      {error && <p role="alert" className="mb-2 text-[12px] text-danger">{error}</p>}
      {projects.length === 0
        ? <p className="text-[12px] text-ink-secondary">{t("settings.projects.none")}</p>
        : (
          <ul className="space-y-2">
            {projects.map((project) => (
              <ProjectRow key={project.id} project={project} busy={busy}
                onRemove={() => void run(() => request(projectRoutes.remove, { params: { projectId: project.id } }))}
                onCommands={(componentId, commands) => void run(() => request(projectRoutes.editComponent, { params: { projectId: project.id, componentId }, body: { commands } }))}
                proposals={read.data?.proposals ?? []}
                botName={(botId) => bots.find((bot) => bot.id === botId)?.name ?? t("settings.projects.proposal.someone")}
                onApprove={(proposalId) => void run(() => request(projectRoutes.approveChecks, { params: { proposalId } }))}
                onDismiss={(proposalId) => void run(() => request(projectRoutes.dismissChecks, { params: { proposalId } }))} />
            ))}
          </ul>
        )}
      <form className="mt-4 grid gap-2 sm:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          void run(async () => {
            const { projects: next, workspaceRoot, proposals } = await request(projectRoutes.register, { body: draftToProject(draft) });
            return { projects: next, workspaceRoot, proposals };
          }, () => setDraft(EMPTY));
        }}>
        {field("name", t("settings.projects.name"))}
        {field("path", t("settings.projects.path"), t("settings.projects.pathPlaceholder"))}
        {field("gitDirName", t("settings.projects.gitDir"))}
        {field("defaultBranch", t("settings.projects.defaultBranch"))}
        {field("integrationBranch", t("settings.projects.integrationBranch"))}
        <div />
        {field("commitName", t("settings.projects.commitName"))}
        {field("commitEmail", t("settings.projects.commitEmail"))}
        <p className="text-[11px] text-ink-secondary sm:col-span-2">{t("settings.projects.identityHint")}</p>
        <div className="sm:col-span-2">
          <button type="submit" className="ui-button ui-button-sm rounded-lg" disabled={busy || !ready}>{t("settings.projects.register")}</button>
        </div>
      </form>
    </Card>
    </div>
  );
}
