// The Changes tab's branch view (UI-40), above the turns when the chat works
// in a git workspace: the branch and where it starts ("hattera/chat-x from
// main"), whether it is the chat's own worktree, the head commit, the total
// against the merge base, the project checks Hattera ran there (run_checks
// evidence, P2-22), every file the branch changed with its diff, and the
// component's other worktrees. Read when the tab opens and again whenever the
// turns list reloads (a new turn, an undo), so it never lags the turns below.
// Read-only: Undo lives on the turns, which hold both ends of each change.
import { Check, ChevronDown, ChevronRight, Clock, GitBranch, LoaderCircle, Minus, X } from "lucide-react";
import { useEffect, useState } from "react";
import { commandOutcome, type NoVerdict } from "../../../shared/check-state";
import { workspaceChangesRoutes, type WorkspaceChangedFileWire, type WorkspaceChangesWire, type WorkspaceCheckWire, type WorkspaceFileDiffWire } from "../../../shared/api/workspaces";
import { request } from "@/lib/api";
import { appendComposerDraft } from "@/lib/drafts";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { DiffLines, lineCommentText } from "../right-panel/ChangesTab";

export const shortSha = (sha: string) => sha.slice(0, 7);

type BranchState = { status: "loading" } | { status: "absent" } | { status: "ready"; view: WorkspaceChangesWire } | { status: "failed" };

/** The branch view of `threadId`, read again whenever `version` changes;
 * nothing is asked while `version` is null (the turns are not read yet, or
 * the folder is not tracked). */
export function useBranchView(threadId: string, version: object | null): BranchState {
  const [answer, setAnswer] = useState<{ threadId: string; state: BranchState } | null>(null);
  useEffect(() => {
    if (version === null) return;
    const controller = new AbortController();
    request(workspaceChangesRoutes.get, { params: { threadId }, signal: controller.signal })
      .then((view) => setAnswer({ threadId, state: "absent" in view ? { status: "absent" } : { status: "ready", view } }))
      .catch(() => { if (!controller.signal.aborted) setAnswer({ threadId, state: { status: "failed" } }); });
    return () => controller.abort();
  }, [threadId, version]);
  return answer && answer.threadId === threadId ? answer.state : { status: "loading" };
}

const CHECK_WORD: Record<WorkspaceCheckWire["kind"], LocaleKey> = {
  build: "changes.branch.check.build",
  test: "changes.branch.check.test",
  lint: "changes.branch.check.lint",
  typecheck: "changes.branch.check.typecheck",
  check: "changes.branch.check.check",
};

/** A check's outcome as the row words it: the check state's own rule, with
 * the time limit told apart. */
const NO_VERDICT_WORD: Record<NoVerdict, LocaleKey> = {
  own_checks: "changes.branch.outcome.ownChecks",
  start_checks: "changes.branch.outcome.startChecks",
  pending: "changes.branch.outcome.pending",
  uncommitted: "changes.branch.outcome.uncommitted",
};

function outcomeWord(check: WorkspaceCheckWire): LocaleKey {
  const outcome = commandOutcome(check);
  if (outcome === "passed" && check.noVerdict) return NO_VERDICT_WORD[check.noVerdict];
  if (outcome === "could_not_run") return check.timedOut ? "changes.branch.outcome.timedOut" : "changes.branch.outcome.couldNotRun";
  return outcome === "skipped" ? "changes.branch.outcome.notRun" : `changes.branch.outcome.${outcome}`;
}

const PURPOSE_WORD: Record<string, LocaleKey> = {
  scratch: "changes.branch.purpose.chat",
  slice: "changes.branch.purpose.work",
  review: "changes.branch.purpose.review",
  integration: "changes.branch.purpose.integration",
};

const seconds = (ms: number) => `${Math.round(ms / 100) / 10}s`;

/** One line of checks: each kind's latest run, passed, failed, could not run or not run,
 * with how long it took; a run at an older commit than the head says so. */
export function ChecksRow({ checks, head }: { checks: readonly WorkspaceCheckWire[]; head: string }) {
  if (checks.length === 0) return null;
  return (
    <ul aria-label={t("changes.branch.checksAria")} className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[12px]" data-branch-checks>
      {checks.map((check) => {
        // Clean is no pass where it says nothing about the commit.
        const ran = commandOutcome(check);
        const outcome = ran === "passed" && check.noVerdict ? check.noVerdict : ran;
        const Icon = outcome === "passed" ? Check : outcome === "failed" ? X : outcome === "skipped" || outcome === check.noVerdict ? Minus : Clock;
        const older = check.sha !== null && check.sha !== head;
        return (
          <li key={check.kind} className={cn("flex items-center gap-1", older ? "text-ink-tertiary" : "text-ink-secondary")} data-branch-check={check.kind} data-check-outcome={outcome}
            title={check.sha ? t("changes.branch.checkAt", { sha: shortSha(check.sha) }) : undefined}>
            <Icon size={12} aria-hidden="true" className={cn(!older && outcome === "passed" && "text-success", !older && outcome !== "passed" && outcome !== "skipped" && outcome !== check.noVerdict && "text-danger")} />
            <span>{t(CHECK_WORD[check.kind])}</span>
            <span className="tabular-nums">{t(outcomeWord(check), { time: seconds(check.durationMs) })}</span>
            {check.confined && <span data-check-confined>{t("checkState.inSandbox")}</span>}
            {older && <span data-check-older>{t("changes.branch.olderCommit")}</span>}
          </li>
        );
      })}
    </ul>
  );
}

function BranchFileDiff({ botId, threadId, file }: { botId: string; threadId: string; file: WorkspaceChangedFileWire }) {
  const [state, setState] = useState<{ status: "loading" } | { status: "ready"; diff: WorkspaceFileDiffWire } | { status: "failed" }>({ status: "loading" });
  useEffect(() => {
    const controller = new AbortController();
    setState({ status: "loading" });
    request(workspaceChangesRoutes.diff, { params: { threadId }, query: { path: file.path }, signal: controller.signal })
      .then((diff) => setState({ status: "ready", diff }))
      .catch(() => { if (!controller.signal.aborted) setState({ status: "failed" }); });
    return () => controller.abort();
  }, [threadId, file.path]);
  if (state.status === "loading") return <div role="status" className="flex justify-center p-3 text-ink-secondary"><LoaderCircle size={14} className="animate-spin" /></div>;
  if (state.status === "failed") return <p role="alert" className="text-[12px] text-ink-secondary">{t("changes.diffFailed")}</p>;
  const { diff } = state;
  return (
    <>
      <p className="mb-1 font-mono text-[11px] text-ink-tertiary" data-branch-diff-ends>{t("changes.branch.diffEnds", { base: shortSha(diff.mergeBase), head: shortSha(diff.head) })}</p>
      {diff.binary
        ? <p className="text-[12px] text-ink-secondary">{t("changes.binary")}</p>
        : <DiffLines diff={diff.diff} onComment={(line, comment) => appendComposerDraft(`bot:${botId}:${threadId}`, lineCommentText(file.path, line, comment))} />}
      {diff.truncated && <p className="mt-1 text-[11.5px] text-ink-secondary">{t("changes.diffCut")}</p>}
    </>
  );
}

function Disclosure({ label, open, onToggle, data }: { label: string; open: boolean; onToggle: () => void; data: string }) {
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <button type="button" aria-expanded={open} onClick={onToggle} data-branch-toggle={data}
      className="flex w-full items-center gap-1 rounded-md px-1 py-1 text-left text-[12px] font-medium text-ink-secondary hover:bg-raised/60 hover:text-ink">
      <Chevron size={13} aria-hidden="true" />
      {label}
    </button>
  );
}

export function BranchView({ botId, threadId, state, onView }: { botId: string; threadId: string; state: BranchState; onView?: (path: string | null) => void }) {
  const [filesOpen, setFilesOpen] = useState(false);
  const [othersOpen, setOthersOpen] = useState(false);
  const [openFile, setOpenFile] = useState<string | null>(null);
  if (state.status !== "ready") return null;
  const { workspace, totals, files, checks, others } = state.view;
  return (
    <section aria-label={t("changes.branch.aria")} className="mb-3 rounded-xl bg-card p-3" data-branch-view={workspace.id}>
      <div className="flex min-w-0 items-center gap-1.5 px-1">
        <GitBranch size={14} aria-hidden="true" className="shrink-0 text-ink-secondary" />
        <span className="min-w-0 truncate font-mono text-[12.5px] text-ink" title={workspace.branch ?? undefined} data-branch-name>
          {workspace.branch ?? t("changes.branch.detached")}
        </span>
        {workspace.baseBranch && <span className="shrink-0 text-[12px] text-ink-tertiary">{t("changes.branch.from", { base: workspace.baseBranch })}</span>}
      </div>
      {workspace.chatOwn && <p className="mt-1 px-1 text-[12px] leading-5 text-ink-secondary" data-branch-own>{t("changes.branch.own")}</p>}
      <p className="mt-1 px-1 text-[12px] text-ink-secondary" data-branch-totals>
        {t("changes.branch.head", { sha: shortSha(workspace.head) })}
        {" · "}
        {t("changes.branch.totals", { count: totals.files, base: workspace.baseBranch || shortSha(workspace.mergeBase) })}{" "}
        <span className="font-mono tabular-nums"><span className="text-success">+{totals.added}</span> <span className="text-danger">-{totals.removed}</span></span>
      </p>
      <div className="px-1"><ChecksRow checks={checks} head={workspace.head} /></div>
      {files.length > 0 && (
        <div className="mt-2">
          <Disclosure label={t("changes.branch.allFiles", { count: files.length })} open={filesOpen} onToggle={() => setFilesOpen(!filesOpen)} data="files" />
          {filesOpen && (
            <ul className="mt-1 flex flex-col">
              {files.map((file) => {
                const expanded = openFile === file.path;
                return (
                  <li key={file.path} data-branch-file={file.path}>
                    <button type="button" aria-expanded={expanded} onClick={() => { setOpenFile(expanded ? null : file.path); onView?.(expanded ? null : file.path); }}
                      className="flex w-full min-w-0 items-center gap-2 rounded-lg px-1.5 py-1.5 text-left hover:bg-raised/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60">
                      <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink" title={file.path}>{file.path}</span>
                      <span className="shrink-0 text-[11px] text-ink-tertiary">{t(`changes.status.${file.status}`)}</span>
                      {file.binary ? (
                        <span className="shrink-0 text-[11px] text-ink-tertiary">{t("changes.binaryShort")}</span>
                      ) : (
                        <span className="shrink-0 font-mono text-[11.5px] tabular-nums">
                          <span className="text-success">+{file.added}</span> <span className="text-danger">-{file.removed}</span>
                        </span>
                      )}
                    </button>
                    {expanded && <div className="px-1.5 pb-2"><BranchFileDiff botId={botId} threadId={threadId} file={file} /></div>}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
      {others.length > 0 && (
        <div className="mt-1">
          <Disclosure label={t("changes.branch.others", { count: others.length })} open={othersOpen} onToggle={() => setOthersOpen(!othersOpen)} data="others" />
          {othersOpen && (
            <ul className="mt-1 flex flex-col gap-0.5 px-1.5">
              {others.map((other) => (
                <li key={other.id} className="flex min-w-0 items-center gap-2 text-[12px]" data-branch-other={other.id}>
                  <span className="min-w-0 flex-1 truncate font-mono text-ink">{other.branch ?? t("changes.branch.detached")}</span>
                  <span className="shrink-0 text-ink-tertiary">{t(PURPOSE_WORD[other.purpose] ?? "changes.branch.purpose.work")}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
