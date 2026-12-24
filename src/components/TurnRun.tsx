// The commands of a turn (the "Commands" row): a bot's run in the current
// ask, drawn in the transcript as part of the turn's footer, under the
// turn's "Changes in this turn" row when it has one, in the same quiet
// style. One line says what ran ("2 steps · 1 failed"); Show steps opens
// the checklist (every command with its pass or fail mark, the control-CLI
// ones tagged verified) right there. Save as skill puts the run into the
// composer as a skill request for the person to annotate and send; the bot
// then writes the skill with skill_manage. Nothing floats over the
// conversation and nothing needs dismissing: the row scrolls with its turn.
import { BookmarkPlus, CheckCircle2, Loader2, SquareTerminal, XCircle } from "lucide-react";
import { useState } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { runSummary, type RunSkill, type RunStep } from "@/lib/verify-steps";
import { TURN_PILL } from "./changes/TurnChanges";

function StatusIcon({ status }: { status: RunStep["status"] }) {
  const className = "size-3.5 shrink-0";
  switch (status) {
    case "running":
      return <Loader2 aria-hidden="true" className={cn(className, "animate-spin text-accent")} />;
    case "passed":
      return <CheckCircle2 aria-hidden="true" className={cn(className, "text-success")} />;
    case "failed":
      return <XCircle aria-hidden="true" className={cn(className, "text-danger")} />;
  }
}

/** A run longer than this starts folded even when a step failed. */
const OPEN_LIMIT = 6;

/** The row renders whatever steps it is given; whether a run is worth a row
 * (`showRun`) and which message it follows are the caller's calls. It is
 * open only while a step has failed (and the run is short), so a failure is
 * seen without a click and a clean run stays one line; the caller keys it by
 * the run, so a new ask starts fresh. */
export function TurnRun({
  steps,
  canSave,
  skill,
  onSave,
}: {
  steps: RunStep[];
  /** The run can be saved now: skill authoring is on, the engine has the
   * agents tools, something passed, nothing is still running or busy. */
  canSave: boolean;
  /** A skill from this run already applied, or waits for the person. */
  skill: RunSkill;
  /** Fills the thread's composer with the run; nothing is sent. */
  onSave: () => void;
}) {
  const summary = runSummary(steps);
  // Until the person toggles it, the row follows the run: it opens when a
  // step fails, even one that fails after the row appeared.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? (summary.failed > 0 && steps.length <= OPEN_LIMIT);
  if (steps.length === 0) return null;
  return (
    <section aria-label={t("chat.verify.row")} data-turn-run className="w-full max-w-[840px] text-[13px]">
      <div className="flex min-h-8 flex-wrap items-center gap-x-2 gap-y-1 rounded-md px-2 py-1 text-ink-secondary">
        <SquareTerminal size={14} aria-hidden="true" className="shrink-0 opacity-70" />
        <span>{t("chat.verify.row")}</span>
        <span
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className={cn("text-[12px]", summary.failed > 0 ? "text-danger" : "text-ink-tertiary")}
        >
          {summary.label}
        </span>
        <span className="flex flex-wrap items-center gap-1">
          <button type="button" aria-expanded={open} onClick={() => setChosen(!open)} data-turn-run-toggle className={TURN_PILL}>
            {open ? t("chat.verify.hideSteps") : t("chat.verify.showSteps")}
          </button>
          {skill ? (
            <span className="px-2.5 text-[12px] text-ink-tertiary">{t(skill === "saved" ? "chat.verify.saved" : "chat.verify.staged")}</span>
          ) : canSave && (
            <button type="button" onClick={onSave} title={t("chat.verify.saveHint")} data-turn-run-save className={TURN_PILL}>
              <BookmarkPlus size={12} aria-hidden="true" />
              {t("chat.verify.save")}
            </button>
          )}
        </span>
      </div>
      {open && (
        <div className="mx-2 mt-1 flex flex-col rounded-xl bg-card px-3 py-1.5">
          <ol tabIndex={0} aria-label={t("chat.verify.steps")} className="max-h-56 min-h-0 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-accent/60">
            {steps.map((step) => (
              <li key={step.id} className="flex min-w-0 items-center gap-2 py-1">
                <StatusIcon status={step.status} />
                <span className="shrink-0 text-[13px] font-medium text-ink">{step.label}</span>
                {step.verified && (
                  <span className="shrink-0 text-[10.5px] uppercase tracking-wide text-success">{t("chat.verify.verifiedTag")}</span>
                )}
                <code className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink-secondary" title={step.command}>
                  {step.command}
                </code>
              </li>
            ))}
          </ol>
          {!skill && canSave && (
            <p className="border-t border-hairline/25 pt-1.5 pb-0.5 text-[12px] text-ink-tertiary">{t("chat.verify.saveHint")}</p>
          )}
        </div>
      )}
    </section>
  );
}
