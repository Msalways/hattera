// P2-17: the owner's projects, on the Model routing page while the spine
// runs (projects live in hattera.db). A plain list and a register form: each
// component is a git repository on this machine, named by its git dir
// (`.git`, or `.pgit`); the folder path is this machine's registry entry,
// never part of the project record. Commands are registered through the
// API; each command's run_checks time limit (P2-22) is edited here, and the
// card names this machine's workspace root, where the worktrees live. Check
// commands a teammate proposed (propose_checks) show under the component
// they are for, with Approve and Dismiss; nothing in them runs before that.
// Each command says whether Hattera uses it to check work, and why not; "Try
// it" runs a component's commands on its default branch, which decides that
// (server/workspaces/try-commands.ts), and shows what each one did.
// Each component's declared risk areas (path globs with a minimum task risk,
// server/routing/risk.ts) are listed next to its commands, with add, level
// and remove; each change sends the whole list, and the server checks it.
import { useCallback, useEffect, useRef, useState } from "react";
import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { projectRoutes } from "../../shared/api/projects";
import { settingsSpot } from "../../shared/app-paths";
import {
  AREA_RISKS, COMMAND_TIMEOUT_MS, RISK_AREA_LIMITS, type AreaRisk, type CheckProposalView, type ComponentTry, type ComponentTryResponse, type NewProject, type ProjectCommand,
  type ProjectCommandView, type ProjectsResponse, type ProjectView, type RiskArea, type TryOutcome,
} from "../../shared/projects";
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
 * the default when null): the PATCH replaces the whole list. Whether a
 * command is in use is the server's to say, so that is not sent. */
export function commandsWithTimeLimit(commands: readonly ProjectCommand[], index: number, timeoutMs: number | null): ProjectCommand[] {
  return commands.map(({ kind, cmd, cwdRel, timeoutMs: had }, at) => {
    const limit = at === index ? timeoutMs : had ?? null;
    return { kind, cmd, cwdRel, ...(limit === null ? {} : { timeoutMs: limit }) };
  });
}

const shortSha = (sha: string | null) => sha?.slice(0, 9) ?? "";

/** How a try of one command ended, in words. */
export function tryOutcomeText(tried: { outcome: TryOutcome; exitCode?: number | null }): string {
  if (tried.outcome === "failed") {
    return tried.exitCode === null || tried.exitCode === undefined ? t("settings.projects.try.couldNotStart") : t("settings.projects.try.failed", { code: tried.exitCode });
  }
  return t(`settings.projects.try.${tried.outcome}`);
}

/** Whether Hattera checks work with the command, and why (not). */
export function commandStatusText({ gate, lastTry }: Pick<ProjectCommandView, "gate" | "lastTry">): string {
  const use = t(gate ? "settings.projects.try.inUse" : "settings.projects.try.notInUse");
  if (!lastTry) return `${use} · ${t("settings.projects.try.never")}`;
  return `${use} · ${tryOutcomeText(lastTry)}${lastTry.sha ? ` · ${t("settings.projects.try.onCommit", { sha: shortSha(lastTry.sha) })}` : ""}`;
}

const minutesText = (command: ProjectCommand) => (command.timeoutMs === undefined ? "" : String(Math.round(command.timeoutMs / MINUTE_MS)));

function CommandLimit({ command, busy, onSave }: { command: ProjectCommandView; busy: boolean; onSave: (timeoutMs: number | null) => void }) {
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
      <span data-gate={command.gate} className="w-full break-words">{commandStatusText(command)}</span>
      {parsed === undefined && (
        <span role="alert" className="w-full text-danger">{t("settings.projects.timeLimitInvalid", { min: TIME_LIMIT_MINUTES.min, max: TIME_LIMIT_MINUTES.max })}</span>
      )}
    </li>
  );
}

function FileList({ label, files }: { label: string; files: readonly string[] }) {
  return (
    <details>
      <summary>{label}</summary>
      <ul className="max-h-40 overflow-auto pl-3 font-mono">
        {files.map((file) => <li key={file} className="break-all">{file}</li>)}
      </ul>
    </details>
  );
}

/** What the latest try did: trouble with the setup first, then each
 * command with its files and the last lines it printed. */
export function TryResult({ result }: { result: ComponentTry }) {
  if (result.state === "running") return <p role="status" className="mt-1">{t("settings.projects.try.running")}</p>;
  if (result.state === "error") return <p role="alert" className="mt-1 break-words text-danger">{t("settings.projects.try.error", { why: result.error })}</p>;
  return (
    <div data-try-result className="mt-1 space-y-1">
      <div>{t("settings.projects.try.ranOn", { branch: result.branch, sha: shortSha(result.sha) })}</div>
      {result.setupFailure && <p role="alert" className="break-words text-danger">{t("settings.projects.try.setupFailure", { why: result.setupFailure })}</p>}
      {result.leftFiles.length > 0 && (
        <div role="alert" className="text-danger">
          {t("settings.projects.try.leftFiles")}
          <FileList label={t("settings.projects.try.fileCount", { count: result.leftFiles.length })} files={result.leftFiles} />
        </div>
      )}
      {result.kept && <p role="alert" className="break-words text-danger">{t("settings.projects.try.kept", { why: result.kept })}</p>}
      <ul className="space-y-1">
        {result.commands.map((command, index) => (
          <li key={index} data-tried={command.outcome} className="rounded-lg border border-hairline/40 px-2 py-1">
            <div className="break-words font-mono text-ink">{`${command.kind}: ${command.command}`}</div>
            <div className={command.outcome === "passed" || command.outcome === "no-files" ? undefined : "text-danger"}>{tryOutcomeText(command)}</div>
            {command.files && command.files.length > 0 && <FileList label={t("settings.projects.try.files", { count: command.files.length })} files={command.files} />}
            {command.skippedFiles.length > 0 && <FileList label={t("settings.projects.try.skipped", { count: command.skippedFiles.length })} files={command.skippedFiles} />}
            {command.output.length > 0 && (
              <details open={command.outcome !== "passed"}>
                <summary>{t("settings.projects.try.output")}</summary>
                <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words font-mono">{command.output.join("\n")}</pre>
              </details>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

const TRY_POLL_MS = 2_000;

/** The Try it button of one component, and its latest try. A try runs on
 * the server, so it goes on when this page is left. */
function TryCommands({ projectId, componentId, branch, onEnded }: { projectId: string; componentId: string; branch: string; onEnded: () => void }) {
  const load = useCallback(() => request(projectRoutes.commandTry, { params: { projectId, componentId } }), [projectId, componentId]);
  const read = useServerResource<ComponentTryResponse>(`project-try:${projectId}:${componentId}`, load);
  const [error, setError] = useState("");
  const [asking, setAsking] = useState(false);
  const latest = read.data?.try ?? null;
  const running = latest?.state === "running";
  const { refetch } = read;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void refetch(), TRY_POLL_MS);
    return () => clearInterval(timer);
  }, [running, refetch]);
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) onEnded();
    wasRunning.current = running;
  }, [running, onEnded]);
  const start = async () => {
    setAsking(true);
    setError("");
    try {
      read.set(await request(projectRoutes.tryCommands, { params: { projectId, componentId } }));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setAsking(false);
    }
  };
  return (
    <div data-try className="mt-1">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1">{t("settings.projects.try.hint", { branch })}</span>
        <button type="button" className="ui-button ui-button-sm rounded-lg" disabled={asking || running} onClick={() => void start()}>{t("settings.projects.try.button")}</button>
      </div>
      {error && <p role="alert" className="text-danger">{error}</p>}
      {read.status === "error" && <p role="alert" className="text-danger">{errorText(read.error)}</p>}
      {latest && <TryResult result={latest} />}
    </div>
  );
}

/** The component's risk areas with one more at the end, or null when the
 * pattern is empty or already listed: the PATCH replaces the whole list. */
export function riskAreasWith(areas: readonly RiskArea[], pattern: string, risk: AreaRisk): RiskArea[] | null {
  const trimmed = pattern.trim();
  if (!trimmed || areas.some((area) => area.pattern === trimmed)) return null;
  return [...areas, { pattern: trimmed, risk }];
}

/** The component's risk areas with one area's level changed. */
export const riskAreasWithLevel = (areas: readonly RiskArea[], index: number, risk: AreaRisk): RiskArea[] =>
  areas.map((area, at) => (at === index ? { ...area, risk } : area));

/** The component's risk areas without one of them. */
export const riskAreasWithout = (areas: readonly RiskArea[], index: number): RiskArea[] => areas.filter((_area, at) => at !== index);

const SELECT = "rounded-lg border border-hairline/40 bg-inset px-2 py-0.5 text-[12px] text-ink disabled:opacity-50";

function RiskLevel({ value, label, busy, onChange }: { value: AreaRisk; label: string; busy: boolean; onChange: (risk: AreaRisk) => void }) {
  return (
    <select value={value} disabled={busy} aria-label={label} className={SELECT} onChange={(event) => onChange(event.target.value as AreaRisk)}>
      {AREA_RISKS.map((risk) => <option key={risk} value={risk}>{t(`settings.projects.riskAreas.level.${risk}`)}</option>)}
    </select>
  );
}

/** A component's declared risk areas: work whose files match one carries at
 * least that task risk, so Hattera checks it at least that strongly. */
export function RiskAreasEditor({ areas, busy, onSave }: { areas: readonly RiskArea[]; busy: boolean; onSave: (areas: RiskArea[]) => void }) {
  const [pattern, setPattern] = useState("");
  const [risk, setRisk] = useState<AreaRisk>("high");
  const added = riskAreasWith(areas, pattern, risk);
  const full = areas.length >= RISK_AREA_LIMITS.count;
  return (
    <div data-risk-areas className="mt-1">
      <div>{t("settings.projects.riskAreas.hint")}</div>
      {areas.length === 0 && <div className="mt-1">{t("settings.projects.riskAreas.none")}</div>}
      {areas.length > 0 && (
        <ul className="mt-1 space-y-1">
          {areas.map((area, index) => (
            <li key={area.pattern} data-risk-area={area.pattern} className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-mono">{area.pattern}</span>
              <RiskLevel value={area.risk} busy={busy} label={t("settings.projects.riskAreas.levelOf", { pattern: area.pattern })}
                onChange={(next) => onSave(riskAreasWithLevel(areas, index, next))} />
              <button type="button" className="ui-button ui-button-sm rounded-lg" disabled={busy} aria-label={t("settings.projects.riskAreas.removeOf", { pattern: area.pattern })}
                onClick={() => onSave(riskAreasWithout(areas, index))}>
                {t("settings.projects.riskAreas.remove")}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <input value={pattern} disabled={busy || full} aria-label={t("settings.projects.riskAreas.pattern")} placeholder={t("settings.projects.riskAreas.patternPlaceholder")}
          className="min-w-0 flex-1 rounded-lg border border-hairline/40 bg-inset px-2 py-0.5 font-mono text-[12px] text-ink disabled:opacity-50"
          onChange={(event) => setPattern(event.target.value)} />
        <RiskLevel value={risk} busy={busy || full} label={t("settings.projects.riskAreas.newLevel")} onChange={setRisk} />
        <button type="button" className="ui-button ui-button-sm rounded-lg" disabled={busy || full || added === null}
          onClick={() => {
            if (!added) return;
            onSave(added);
            setPattern("");
          }}>
          {t("settings.projects.riskAreas.add")}
        </button>
      </div>
    </div>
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

export function ProjectRow({ project, busy, onRemove, onCommands, onTried, onRiskAreas, proposals = [], botName = (botId) => botId, onApprove, onDismiss }: {
  project: ProjectView;
  busy: boolean;
  onRemove: () => void;
  onCommands: (componentId: string, commands: ProjectCommand[]) => void;
  /** A try of a component's commands ended, so what is in use may have
   * changed. Without it, Try it is not shown. */
  onTried?: () => void;
  /** The component's whole new risk area list. Without it the areas are
   * not shown. */
  onRiskAreas?: (componentId: string, riskAreas: RiskArea[]) => void;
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
                {!component.commands.some((command) => command.gate) && <div className="mt-1">{t("settings.projects.noneInUse")}</div>}
                {onTried && <TryCommands projectId={project.id} componentId={component.componentId} branch={component.defaultBranch} onEnded={onTried} />}
              </div>
            )}
            {component.commands.length === 0 && <div className="mt-1">{t("settings.projects.noCommands")}</div>}
            {onRiskAreas && <RiskAreasEditor areas={component.riskAreas} busy={busy} onSave={(areas) => onRiskAreas(component.componentId, areas)} />}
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
                onTried={() => void read.refetch()}
                onRiskAreas={(componentId, riskAreas) => void run(() => request(projectRoutes.editComponent, { params: { projectId: project.id, componentId }, body: { riskAreas } }))}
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
