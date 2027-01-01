// The right panel's Helpers tab: what the bot of this chat asked its helpers
// (server/helpers/), newest board first. A board reads top to bottom the way
// it runs: the questions that start at once, then those that build on their
// answers. A row says in one line what its helper does now or found out; open,
// it shows the question, where it looked, the whole answer and what it cost.
import { useState } from "react";
import { Ban, Check, ChevronRight, Circle, CircleSlash, LoaderCircle, Square, TriangleAlert, type LucideIcon } from "lucide-react";
import { helperRoutes } from "../../../shared/api/helpers";
import { helperLive, type HelperBoard, type HelperState, type HelperTask } from "../../../shared/helpers";
import type { Bot } from "@/state/store";
import { useAppSelector } from "@/state/app-store";
import { useThreadHelpers } from "@/state/helpers";
import { useModelNames } from "@/state/model-names";
import { request } from "@/lib/api";
import { cn } from "@/lib/cn";
import { routingSpineRunning } from "@/lib/feature-flags";
import { formatRelativeDate } from "@/lib/display-format";
import { formatElapsed } from "@/lib/working-time";
import { formatTokens, formatUsd } from "@/lib/usage";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";

const STATE: Record<HelperState, { icon: LucideIcon; word: LocaleKey; tone: string }> = {
  waiting: { icon: Circle, word: "helpers.state.waiting", tone: "text-ink-tertiary" },
  working: { icon: LoaderCircle, word: "helpers.state.working", tone: "text-accent-text motion-safe:animate-spin" },
  done: { icon: Check, word: "helpers.state.done", tone: "text-success" },
  failed: { icon: TriangleAlert, word: "helpers.state.failed", tone: "text-warning" },
  stopped: { icon: Ban, word: "helpers.state.stopped", tone: "text-ink-tertiary" },
  skipped: { icon: CircleSlash, word: "helpers.state.skipped", tone: "text-ink-tertiary" },
};

/** The board's tasks by step: a task stands one step after the last one it
 * builds on. */
export function stepsOf(tasks: readonly HelperTask[]): HelperTask[][] {
  const byName = new Map(tasks.map((task) => [task.name, task]));
  const steps = new Map<string, number>();
  const stepOf = (task: HelperTask): number => {
    const known = steps.get(task.name);
    if (known !== undefined) return known;
    steps.set(task.name, 0);
    const step = Math.max(-1, ...task.after.map((name) => byName.get(name)).filter((input) => input !== undefined).map(stepOf)) + 1;
    steps.set(task.name, step);
    return step;
  };
  const rows: HelperTask[][] = [];
  for (const task of tasks) (rows[stepOf(task)] ??= []).push(task);
  return rows;
}

/** One line for a closed row: what it does now, or how it ended. */
function lineOf(task: HelperTask): string {
  if (task.state === "working") return task.looked.at(-1) ?? t("helpers.reading");
  if (task.state === "waiting") return task.after.length ? t("helpers.waitsFor", { names: task.after.join(", ") }) : t("helpers.waits");
  return (task.answer ?? task.problem ?? "").replace(/\s+/g, " ").slice(0, 200);
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-[11.5px] text-ink-tertiary">{label}</dt>
      <dd className="text-[12.5px] leading-5 break-words whitespace-pre-wrap text-ink">{children}</dd>
    </div>
  );
}

function TaskRow({ task }: { task: HelperTask }) {
  const [open, setOpen] = useState(false);
  const { words } = useModelNames();
  const { icon: Icon, word, tone } = STATE[task.state];
  const facts = [
    task.model ? words(task.model) : t(`settings.routing.models.level.${task.level}`),
    task.startedAt && task.endedAt ? formatElapsed(task.endedAt - task.startedAt) : null,
    task.tokens ? t("helpers.tokens", { tokens: formatTokens(task.tokens.input + task.tokens.output) }) : null,
    task.costUsd !== undefined ? formatUsd(task.costUsd) : null,
  ].filter(Boolean);
  return (
    <li data-helper-task={task.name} data-helper-state={task.state}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="group flex w-full items-start gap-2.5 rounded-lg px-2 py-1.5 text-left hover:bg-raised/60 focus-visible:outline-2 focus-visible:outline-focus"
      >
        <Icon size={15} aria-hidden className={cn("mt-0.5 shrink-0", tone)} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex items-baseline gap-2">
            <span className="truncate text-[13px] text-ink">{task.name}</span>
            <span className="sr-only">{t(word)}</span>
            {task.outdated && <span className="shrink-0 text-[11.5px] text-warning">{t("helpers.outdated")}</span>}
          </span>
          {!open && <span className="truncate text-[12px] leading-5 text-ink-secondary">{lineOf(task)}</span>}
        </span>
        <ChevronRight size={14} aria-hidden className={cn("mt-1 shrink-0 text-ink-tertiary transition-transform", open && "rotate-90")} />
      </button>
      {open && (
        <dl className="mt-1 mb-2 ml-[27px] flex flex-col gap-2.5 pr-2" data-helper-open>
          <Field label={t("helpers.question")}>{task.question}</Field>
          {task.after.length > 0 && <Field label={t("helpers.buildsOn")}>{task.after.join(", ")}</Field>}
          {task.looked.length > 0 && <Field label={t("helpers.looked")}><span className="text-ink-secondary">{task.looked.join("\n")}</span></Field>}
          {task.answer && <Field label={t("helpers.answer")}>{task.answer}</Field>}
          {task.missing && <Field label={t("helpers.missing")}>{task.missing}</Field>}
          {task.problem && <Field label={t(word)}>{task.problem}</Field>}
          <p className="text-[11.5px] tabular-nums text-ink-tertiary">{facts.join(" · ")}</p>
        </dl>
      )}
    </li>
  );
}

function Board({ board, threadId, newest }: { board: HelperBoard; threadId: string; newest: boolean }) {
  const live = board.tasks.some((task) => helperLive(task.state));
  const [opened, setOpened] = useState<boolean | null>(null);
  const [stopping, setStopping] = useState<"no" | "asked" | "failed">("no");
  const open = opened ?? (newest || live);
  const steps = stepsOf(board.tasks);
  const ended = board.tasks.filter((task) => !helperLive(task.state)).length;
  const tokens = board.tasks.reduce((sum, task) => sum + (task.tokens ? task.tokens.input + task.tokens.output : 0), 0);
  const priced = board.tasks.filter((task) => task.costUsd !== undefined);
  const facts = [
    live ? t("helpers.progress", { ended: String(ended), all: String(board.tasks.length) }) : formatRelativeDate(board.updatedAt),
    tokens ? t("helpers.tokens", { tokens: formatTokens(tokens) }) : null,
    priced.length ? formatUsd(priced.reduce((sum, task) => sum + task.costUsd!, 0)) : null,
  ].filter(Boolean);
  const stop = async () => {
    setStopping("asked");
    try {
      await request(helperRoutes.stop, { params: { threadId }, body: {} });
      setStopping("no");
    } catch {
      setStopping("failed");
    }
  };
  return (
    <section className="flex flex-col gap-1 border-b border-hairline/30 py-3 first:pt-1 last:border-b-0" data-helper-board={board.id}>
      <div className="flex items-center gap-2">
        <button type="button" aria-expanded={open} onClick={() => setOpened(!open)} className="flex min-w-0 flex-1 flex-col rounded-lg px-2 py-1 text-left hover:bg-raised/60 focus-visible:outline-2 focus-visible:outline-focus">
          <span className="w-full truncate text-[12.5px] font-semibold text-ink">{board.tasks.map((task) => task.name).join(", ")}</span>
          <span className="text-[12px] tabular-nums text-ink-tertiary">{facts.join(" · ")}</span>
        </button>
        {live && (
          <button type="button" onClick={() => void stop()} disabled={stopping === "asked"} data-helpers-stop className="flex min-h-8 shrink-0 items-center gap-1.5 rounded-lg bg-control px-2.5 py-1 text-[12.5px] text-ink hover:bg-raised-hover disabled:opacity-50">
            <Square size={11} aria-hidden />{t("helpers.stop")}
          </button>
        )}
      </div>
      {stopping === "failed" && <p role="alert" className="px-2 text-[12px] text-danger">{t("helpers.stopFailed")}</p>}
      {open && steps.map((tasks, index) => (
        <div key={index} className="flex flex-col" data-helper-step={index + 1}>
          {steps.length > 1 && <p className="px-2 pt-2 pb-0.5 text-[11.5px] text-ink-tertiary">{index === 0 ? t("helpers.firstStep") : t("helpers.laterStep", { step: String(index + 1) })}</p>}
          <ul className="flex flex-col">{tasks.map((task) => <TaskRow key={task.name} task={task} />)}</ul>
        </div>
      ))}
    </section>
  );
}

export function HelpersTab({ bot }: { bot: Bot }) {
  const { data, status, refetch } = useThreadHelpers(bot.threadId);
  const running = routingSpineRunning(useAppSelector((state) => state.config));
  const boards = data?.boards ?? [];
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3" data-helpers-tab>
      {status === "error" && (
        <p role="alert" className="flex items-center justify-between gap-3 px-2 pb-2 text-[12.5px] text-ink-secondary">
          {t("helpers.loadFailed")}
          <button type="button" onClick={() => void refetch()} className="rounded-lg bg-control px-2.5 py-1 text-ink hover:bg-raised-hover">{t("helpers.retry")}</button>
        </p>
      )}
      {boards.map((board, index) => <Board key={board.id} board={board} threadId={bot.threadId} newest={index === 0} />)}
      {status === "ready" && boards.length === 0 && (
        <div className="flex flex-col gap-1.5 px-2 pt-2 text-[12.5px] leading-5 text-ink-secondary">
          <p className="text-[13.5px] text-ink">{t("helpers.empty.title")}</p>
          <p>{running ? t("helpers.empty.body", { name: bot.name }) : t("helpers.empty.off")}</p>
        </div>
      )}
    </div>
  );
}
