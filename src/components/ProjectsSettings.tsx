// P2-17: the owner's projects, on the Model routing page while the spine
// runs (projects live in hattera.db). A plain list and a register form: each
// component is a git repository on this machine, named by its git dir
// (`.git`, or `.pgit`); the folder path is this machine's registry entry,
// never part of the project record. Check commands are added, edited and
// removed here; the arguments are typed one per line, so a command is a list
// from the start and no shell line is ever parsed. The
// card names this machine's workspace root, where the worktrees live. Check
// commands a teammate proposed (propose_checks) show under the component
// they are for, with Approve and Dismiss, and Dismiss all for several;
// nothing in them runs before that.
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
import { commandOutcome } from "../../shared/check-state";
import { leftOutText } from "@/lib/check-state";
import { settingsSpot } from "../../shared/app-paths";
import {
  AREA_RISKS, CHANGED_FILES_ARG, COMMAND_TIMEOUT_MS, PROJECT_COMMAND_KINDS, RISK_AREA_LIMITS, type AreaRisk, type CheckProposalView, type ComponentTry, type ComponentTryResponse, type NewProject, type ProjectCommand, type ProjectCommandKind,
  type ProjectCommandView, type ProjectsResponse, type ProjectView, type RiskArea, type ComponentSandbox, type SandboxView, SETUP_NETWORKS, type SetupNetwork, TRY_COMMIT_LIMIT, type TryOutcome,
} from "../../shared/projects";
import { useBots } from "@/state/resources";
import { useServerResource } from "@/state/server-cache";
import { useSettingsSpot } from "@/lib/settings-spot";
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
    const exitCode = tried.exitCode ?? null;
    if (exitCode === null) return t("settings.projects.try.couldNotStart");
    return t(commandOutcome({ ran: true, exitCode, timedOut: false }) === "could_not_run" ? "settings.projects.try.couldNotRun" : "settings.projects.try.failed", { code: exitCode });
  }
  if (tried.outcome === "no-files") return t("settings.projects.try.no-files", { count: TRY_COMMIT_LIMIT });
  return t(`settings.projects.try.${tried.outcome}`);
}

/** Whether Hattera checks work with the command, and why (not). */
export function commandStatusText({ gate, lastTry }: Pick<ProjectCommandView, "gate" | "lastTry">): string {
  const use = t(gate ? "settings.projects.try.inUse" : "settings.projects.try.notInUse");
  if (!lastTry) return `${use} · ${t("settings.projects.try.never")}`;
  return `${use} · ${tryOutcomeText(lastTry)}${lastTry.sha ? ` · ${t("settings.projects.try.onCommit", { sha: shortSha(lastTry.sha) })}` : ""}`;
}

const minutesText = (command: Pick<ProjectCommand, "timeoutMs">) => (command.timeoutMs === undefined ? "" : String(Math.round(command.timeoutMs / MINUTE_MS)));

/** A command's arguments as typed, one per line: empty lines and spaces
 * around a line are dropped, spaces inside it stay part of the argument. */
export const linesToArgs = (text: string): string[] => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
export const argsToLines = (cmd: readonly string[]): string => cmd.join("\n");
/** Whether the lines give back the same arguments. One with a line break in
 * it, or spaces around it, cannot be typed this way. */
export function argsFitLines(cmd: readonly string[]): boolean {
  const back = linesToArgs(argsToLines(cmd));
  return back.length === cmd.length && back.every((arg, index) => arg === cmd[index]);
}

export interface CommandDraft {
  kind: ProjectCommandKind;
  args: string;
  folder: string;
  minutes: string;
}

export const draftOf = (command: ProjectCommand | null): CommandDraft =>
  command ? { kind: command.kind, args: argsToLines(command.cmd), folder: command.cwdRel, minutes: minutesText(command) } : { kind: "test", args: "", folder: "", minutes: "" };

/** The command a draft stands for, or null while it has no argument or its
 * time limit cannot be read. What was not touched in an edit stays exactly
 * as it was, also when the form cannot show it exactly. */
export function draftToCommand(draft: CommandDraft, had: ProjectCommand | null): ProjectCommand | null {
  const same = had ? draftOf(had) : null;
  const cmd = had && draft.args === same!.args ? had.cmd : linesToArgs(draft.args);
  const timeoutMs = had && draft.minutes === same!.minutes ? had.timeoutMs ?? null : parseTimeLimit(draft.minutes);
  if (cmd.length === 0 || timeoutMs === undefined) return null;
  return { kind: draft.kind, cmd, cwdRel: draft.folder.trim(), ...(timeoutMs === null ? {} : { timeoutMs }) };
}

const plainCommand = ({ kind, cmd, cwdRel, timeoutMs }: ProjectCommand): ProjectCommand => ({ kind, cmd, cwdRel, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
/** The component's commands with one replaced, or added at the end when
 * `index` is null; and without one. The PATCH replaces the whole list. */
export const commandsWith = (commands: readonly ProjectCommand[], index: number | null, command: ProjectCommand): ProjectCommand[] =>
  (index === null ? [...commands.map(plainCommand), command] : commands.map((had, at) => (at === index ? command : plainCommand(had))));
export const commandsWithout = (commands: readonly ProjectCommand[], index: number): ProjectCommand[] => commands.filter((_command, at) => at !== index).map(plainCommand);

/** Sends the component's whole new list. Null once saved, else the
 * server's refusal. */
export type SaveCommands = (commands: ProjectCommand[]) => Promise<string | null>;

const FIELD = "rounded-lg border border-hairline/40 bg-inset px-2 py-0.5 text-[12px] text-ink disabled:opacity-50";

/** Adds a command, or edits `had`. A refused one stays in the form. */
export function CommandForm({ had, busy, onSave, onClose }: { had: ProjectCommand | null; busy: boolean; onSave: (command: ProjectCommand) => Promise<string | null>; onClose: () => void }) {
  const [draft, setDraft] = useState(() => draftOf(had));
  const [refused, setRefused] = useState("");
  const command = draftToCommand(draft, had);
  const typed = had === null || argsFitLines(had.cmd);
  const badLimit = draft.minutes.trim() !== "" && draft.minutes !== draftOf(had).minutes && parseTimeLimit(draft.minutes) === undefined;
  return (
    <form data-command-form className="mt-1 space-y-1 rounded-lg border border-hairline/40 px-2 py-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (!command) return;
        setRefused("");
        void onSave(command).then((why) => (why === null ? onClose() : setRefused(why)));
      }}>
      <label className="flex items-center gap-2">
        {t("settings.projects.command.kind")}
        <select value={draft.kind} disabled={busy} className={FIELD} onChange={(event) => setDraft({ ...draft, kind: event.target.value as ProjectCommandKind })}>
          {PROJECT_COMMAND_KINDS.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
        </select>
      </label>
      <label className="block">
        {t("settings.projects.command.args")}
        <textarea value={draft.args} rows={5} disabled={busy} readOnly={!typed} placeholder={"pnpm\ntest"} spellCheck={false} className={`${FIELD} block w-full font-mono`}
          onChange={(event) => setDraft({ ...draft, args: event.target.value })} />
      </label>
      <p>{typed ? t("settings.projects.command.argsHint", { changed: CHANGED_FILES_ARG }) : t("settings.projects.command.argsFixed")}</p>
      <label className="block">
        {t("settings.projects.command.folder")}
        <input value={draft.folder} disabled={busy} className={`${FIELD} block w-full font-mono`} onChange={(event) => setDraft({ ...draft, folder: event.target.value })} />
      </label>
      <label className="block">
        {t("settings.projects.command.minutes")}
        <input inputMode="numeric" value={draft.minutes} disabled={busy} placeholder={String(DEFAULT_TIME_LIMIT_MINUTES)} aria-invalid={badLimit} className={`${FIELD} block w-20 text-right`}
          onChange={(event) => setDraft({ ...draft, minutes: event.target.value })} />
      </label>
      {badLimit && <p role="alert" className="text-danger">{t("settings.projects.timeLimitInvalid", { min: TIME_LIMIT_MINUTES.min, max: TIME_LIMIT_MINUTES.max })}</p>}
      {refused && <p role="alert" className="break-words text-danger">{refused}</p>}
      <div className="flex gap-2">
        <button type="submit" className="ui-button ui-button-sm rounded-lg" disabled={busy || !command}>{t("settings.projects.command.save")}</button>
        <button type="button" className="ui-button ui-button-sm rounded-lg" disabled={busy} onClick={onClose}>{t("settings.projects.command.cancel")}</button>
      </div>
    </form>
  );
}

function CommandRow({ commands, index, busy, onSave }: { commands: readonly ProjectCommandView[]; index: number; busy: boolean; onSave: SaveCommands }) {
  const command = commands[index]!;
  const [editing, setEditing] = useState(false);
  const [refused, setRefused] = useState("");
  const [text, setText] = useState(minutesText(command));
  const parsed = parseTimeLimit(text);
  const changed = text !== minutesText(command) && parsed !== undefined && parsed !== (command.timeoutMs ?? null);
  const name = `${command.kind}: ${command.cmd.join(" ")}`;
  const save = (next: ProjectCommand[]) => {
    setRefused("");
    void onSave(next).then((why) => setRefused(why ?? ""));
  };
  if (editing) return <li data-command={command.kind}><CommandForm had={command} busy={busy} onSave={(next) => onSave(commandsWith(commands, index, next))} onClose={() => setEditing(false)} /></li>;
  return (
    <li data-command={command.kind} className="flex flex-wrap items-center gap-2">
      <span className="min-w-0 flex-1 truncate font-mono" title={name}>{name}</span>
      <label className="flex items-center gap-1">
        <input inputMode="numeric" value={text} disabled={busy} aria-label={t("settings.projects.timeLimit", { kind: command.kind })} placeholder={String(DEFAULT_TIME_LIMIT_MINUTES)}
          aria-invalid={parsed === undefined} className={`${FIELD} w-14 text-right`}
          onChange={(event) => setText(event.target.value)} />
        {t("settings.projects.minutes")}
      </label>
      <button type="button" className="ui-button ui-button-sm rounded-lg" disabled={busy || !changed} onClick={() => parsed !== undefined && save(commandsWithTimeLimit(commands, index, parsed))}>
        {t("settings.projects.saveLimit")}
      </button>
      <button type="button" className="ui-button ui-button-sm rounded-lg" disabled={busy} aria-label={t("settings.projects.command.editOf", { command: name })} onClick={() => setEditing(true)}>
        {t("settings.projects.command.edit")}
      </button>
      <button type="button" className="ui-button ui-button-sm rounded-lg" disabled={busy} aria-label={t("settings.projects.command.removeOf", { command: name })}
        onClick={() => save(commandsWithout(commands, index))}>
        {t("settings.projects.command.remove")}
      </button>
      {command.cwdRel && <span className="w-full break-words">{t("settings.projects.command.inFolder", { folder: command.cwdRel })}</span>}
      <span data-gate={command.gate} className="w-full break-words">{commandStatusText(command)}</span>
      {parsed === undefined && (
        <span role="alert" className="w-full text-danger">{t("settings.projects.timeLimitInvalid", { min: TIME_LIMIT_MINUTES.min, max: TIME_LIMIT_MINUTES.max })}</span>
      )}
      {refused && <span role="alert" className="w-full break-words text-danger">{refused}</span>}
    </li>
  );
}

function AddCommand({ commands, busy, onSave }: { commands: readonly ProjectCommand[]; busy: boolean; onSave: SaveCommands }) {
  const [open, setOpen] = useState(false);
  if (open) return <CommandForm had={null} busy={busy} onSave={(command) => onSave(commandsWith(commands, null, command))} onClose={() => setOpen(false)} />;
  return <button type="button" className="ui-button ui-button-sm mt-1 rounded-lg" disabled={busy} onClick={() => setOpen(true)}>{t("settings.projects.command.add")}</button>;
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
            {command.cwdRel && <div className="break-words">{t("settings.projects.command.inFolder", { folder: command.cwdRel })}</div>}
            <div className={command.outcome === "passed" || command.outcome === "no-files" ? undefined : "text-danger"}>{tryOutcomeText(command)}</div>
            {command.files && command.files.length > 0 && <FileList label={t("settings.projects.try.files", { count: command.files.length, sha: shortSha(command.filesFrom) })} files={command.files} />}
            {command.skippedFiles.length > 0 && <FileList label={t("settings.projects.try.skipped", { count: command.skippedFiles.length })} files={command.skippedFiles.map(leftOutText)} />}
            {command.movedTo && <div className="text-danger">{t("settings.projects.try.moved", { sha: shortSha(command.movedTo) })}</div>}
            {command.leftFiles.length > 0 && <FileList label={t("settings.projects.try.commandLeft", { count: command.leftFiles.length })} files={command.leftFiles} />}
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
export function TryCommands({ projectId, componentId, branch, commands, onEnded }: { projectId: string; componentId: string; branch: string; commands: readonly ProjectCommand[]; onEnded: () => void }) {
  const load = useCallback(() => request(projectRoutes.commandTry, { params: { projectId, componentId } }), [projectId, componentId]);
  const read = useServerResource<ComponentTryResponse>(`project-try:${projectId}:${componentId}`, load);
  const [error, setError] = useState("");
  const [asking, setAsking] = useState(false);
  const latest = read.data?.try ?? null;
  const running = latest?.state === "running";
  const preparing = read.data?.preparing ?? null;
  const following = running || preparing !== null;
  const { refetch } = read;
  useEffect(() => {
    if (!following) return;
    const timer = setInterval(() => void refetch(), TRY_POLL_MS);
    return () => clearInterval(timer);
  }, [following, refetch]);
  // The server answers for the commands saved now (shown-try.ts): once they
  // or the branch change, what is held here is about others.
  const about = JSON.stringify([branch, commands.map(({ kind, cmd, cwdRel }) => [kind, cmd, cwdRel])]);
  const asked = useRef(about);
  useEffect(() => {
    if (asked.current === about) return;
    asked.current = about;
    void refetch();
  }, [about, refetch]);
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
      {preparing && <p role="status" data-preparing>{t("settings.projects.sandbox.preparing", { done: preparing.done, files: preparing.files })}</p>}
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

/** What ordinary commands miss in the sandbox (server/workspaces/
 * sandbox-notes.ts names the same in a failed command's result). */
const SANDBOX_KNOWN = ["processes", "temp", "home", "user", "watch", "memory", "browsers", "background", "repositories", "packages"] as const;

/** The folders the owner opens to the component's commands, one a line. */
function SandboxFolders({ readable, busy, onSave }: { readable: readonly string[]; busy: boolean; onSave: (readable: string[]) => void }) {
  const saved = argsToLines(readable);
  const [text, setText] = useState(saved);
  useEffect(() => setText(saved), [saved]);
  const typed = linesToArgs(text);
  return (
    <div>
      <label className="block">
        {t("settings.projects.sandbox.folders")}
        <textarea value={text} rows={2} disabled={busy} spellCheck={false} placeholder="~/fixtures" className={`${FIELD} block w-full font-mono`} onChange={(event) => setText(event.target.value)} />
      </label>
      <p>{t("settings.projects.sandbox.foldersHint")}</p>
      <button type="button" className="ui-button ui-button-sm rounded-lg" disabled={busy || argsToLines(typed) === saved} onClick={() => onSave(typed)}>{t("settings.projects.sandbox.foldersSave")}</button>
    </div>
  );
}

/** Whether the component's commands run in a sandbox, and what its setup may
 * reach then. Where this machine has none it says why, and only switching
 * off is left. */
export function SandboxSetting({ sandbox, machine, busy, onSave }: { sandbox: ComponentSandbox; machine: SandboxView | null; busy: boolean; onSave: (sandbox: ComponentSandbox) => void }) {
  const available = machine?.available === true;
  const canOpen = machine?.available === true && machine.openNetwork;
  return (
    <div data-sandbox={sandbox.on ? "on" : "off"} className="mt-1 space-y-1">
      <label className="flex items-center gap-2 text-ink">
        <input type="checkbox" checked={sandbox.on} disabled={busy || (!available && !sandbox.on)} onChange={(event) => onSave({ ...sandbox, on: event.target.checked })} />
        {t("settings.projects.sandbox.on")}
      </label>
      {!available && (
        <p role={sandbox.on ? "alert" : undefined} className={sandbox.on ? "break-words text-danger" : "break-words"}>
          {t(sandbox.on ? "settings.projects.sandbox.refusing" : "settings.projects.sandbox.unavailable", { why: machine?.available === false ? machine.reason : t("settings.projects.sandbox.unknown") })}
        </p>
      )}
      <p>{t("settings.projects.sandbox.hint")}</p>
      {sandbox.on && (
        <>
          <p>{t("settings.projects.sandbox.tryAgain")}</p>
          <label className="flex items-center gap-2">
            {t("settings.projects.sandbox.setup")}
            <select value={sandbox.setupNetwork} disabled={busy} className={SELECT} onChange={(event) => onSave({ ...sandbox, setupNetwork: event.target.value as SetupNetwork })}>
              {SETUP_NETWORKS.map((network) => <option key={network} value={network} disabled={network === "open" && !canOpen}>{t(`settings.projects.sandbox.setup.${network}`)}</option>)}
            </select>
          </label>
          <p>{t("settings.projects.sandbox.setupHint")}</p>
          {available && !canOpen && <p>{t("settings.projects.sandbox.noOpen")}</p>}
          <SandboxFolders readable={sandbox.readable} busy={busy} onSave={(readable) => onSave({ ...sandbox, readable })} />
          <details>
            <summary>{t("settings.projects.sandbox.known")}</summary>
            <ul className="list-disc pl-5">
              {SANDBOX_KNOWN.map((what) => <li key={what}>{t(`settings.projects.sandbox.known.${what}`)}</li>)}
            </ul>
          </details>
        </>
      )}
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

export function ProjectRow({ project, busy, onRemove, onCommands, onTried, onRiskAreas, machine = null, onSandbox, proposals = [], botName = (botId) => botId, onApprove, onDismiss, onDismissAll }: {
  project: ProjectView;
  busy: boolean;
  onRemove: () => void;
  /** The component's whole new command list; null once saved, else why not. */
  onCommands: (componentId: string, commands: ProjectCommand[]) => Promise<string | null>;
  /** A try of a component's commands ended, so what is in use may have
   * changed. Without it, Try it is not shown. */
  onTried?: () => void;
  /** The component's whole new risk area list. Without it the areas are
   * not shown. */
  onRiskAreas?: (componentId: string, riskAreas: RiskArea[]) => void;
  /** What this machine has to run commands in. */
  machine?: SandboxView | null;
  /** Without it the sandbox is not shown. */
  onSandbox?: (componentId: string, sandbox: ComponentSandbox) => void;
  /** Pending check proposals; the row shows those for its components. */
  proposals?: readonly CheckProposalView[];
  botName?: (botId: string) => string;
  onApprove?: (proposalId: string) => void;
  onDismiss?: (proposalId: string) => void;
  /** Dismisses the component's proposals shown here, by id. */
  onDismissAll?: (componentId: string, proposalIds: string[]) => void;
}) {
  const proposalsFor = (componentId: string) => proposals.filter((proposal) => proposal.projectId === project.id && proposal.componentId === componentId);
  return (
    // The spot the component's Needs you item links to.
    <li id={settingsSpot.project(project.id)} data-project={project.id} className="rounded-lg bg-inset px-3 py-2">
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
                    <CommandRow key={JSON.stringify([index, command.kind, command.cmd, command.cwdRel, command.timeoutMs])} commands={component.commands} index={index} busy={busy}
                      onSave={(commands) => onCommands(component.componentId, commands)} />
                  ))}
                </ul>
                {!component.commands.some((command) => command.gate) && <div className="mt-1">{t("settings.projects.noneInUse")}</div>}
                {onTried && <TryCommands projectId={project.id} componentId={component.componentId} branch={component.defaultBranch} commands={component.commands} onEnded={onTried} />}
              </div>
            )}
            {component.commands.length === 0 && <div className="mt-1">{t("settings.projects.noCommands")}</div>}
            <AddCommand commands={component.commands} busy={busy} onSave={(commands) => onCommands(component.componentId, commands)} />
            {onSandbox && <SandboxSetting sandbox={component.sandbox} machine={machine} busy={busy} onSave={(sandbox) => onSandbox(component.componentId, sandbox)} />}
            {onRiskAreas && <RiskAreasEditor areas={component.riskAreas} busy={busy} onSave={(areas) => onRiskAreas(component.componentId, areas)} />}
            {proposalsFor(component.componentId).length > 0 && (
              <div className="mt-1">
                <div>{t("settings.projects.proposal.title")} {t("settings.projects.proposal.thenTry")}</div>
                <ul className="mt-1 space-y-1">
                  {proposalsFor(component.componentId).map((proposal) => (
                    <CheckProposal key={proposal.id} proposal={proposal} botName={botName(proposal.botId)} busy={busy}
                      onApprove={() => onApprove?.(proposal.id)} onDismiss={() => onDismiss?.(proposal.id)} />
                  ))}
                </ul>
                {proposalsFor(component.componentId).length > 1 && (
                  <button type="button" className="ui-button ui-button-sm mt-1 rounded-lg" disabled={busy}
                    onClick={() => onDismissAll?.(component.componentId, proposalsFor(component.componentId).map((proposal) => proposal.id))}>
                    {t("settings.projects.proposal.dismissAll")}
                  </button>
                )}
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
  // A project's row is drawn once the list is here: its spot is found then.
  useSettingsSpot(read.data !== undefined && read.data !== null);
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
  // A refusal of a command belongs beside the command, not above the list.
  const saveCommands = async (projectId: string, componentId: string, commands: ProjectCommand[]): Promise<string | null> => {
    setBusy(true);
    try {
      read.set(await request(projectRoutes.editComponent, { params: { projectId, componentId }, body: { commands } }));
      return null;
    } catch (cause) {
      return errorText(cause);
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
                onCommands={(componentId, commands) => saveCommands(project.id, componentId, commands)}
                onTried={() => void read.refetch()}
                onRiskAreas={(componentId, riskAreas) => void run(() => request(projectRoutes.editComponent, { params: { projectId: project.id, componentId }, body: { riskAreas } }))}
                machine={read.data?.sandbox ?? null}
                onSandbox={(componentId, sandbox) => void run(() => request(projectRoutes.editComponent, { params: { projectId: project.id, componentId }, body: { sandbox } }))}
                proposals={read.data?.proposals ?? []}
                botName={(botId) => bots.find((bot) => bot.id === botId)?.name ?? t("settings.projects.proposal.someone")}
                onApprove={(proposalId) => void run(() => request(projectRoutes.approveChecks, { params: { proposalId } }))}
                onDismiss={(proposalId) => void run(() => request(projectRoutes.dismissChecks, { params: { proposalId } }))}
                onDismissAll={(componentId, proposalIds) => void run(() => request(projectRoutes.dismissAllChecks, { params: { projectId: project.id, componentId }, body: { proposalIds } }))} />
            ))}
          </ul>
        )}
      <form className="mt-4 grid gap-2 sm:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          void run(async () => {
            const { projects: next, workspaceRoot, proposals, sandbox } = await request(projectRoutes.register, { body: draftToProject(draft) });
            return { projects: next, workspaceRoot, proposals, sandbox };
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
