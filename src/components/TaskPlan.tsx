// The engine's task list as a checklist in the turn (K1): what it plans to
// do, what it is doing now and what is done, as the engine last said. One
// list per request, the newest; it updates in place as the engine revises it.
import { Check, Circle, CircleDot } from "lucide-react";
import type { PlanItem } from "@/lib/todo-plan";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

export function TaskPlan({ items }: { items: readonly PlanItem[] }) {
  const done = items.filter((item) => item.status === "completed").length;
  return (
    <section data-task-plan aria-label={t("taskPlan.aria")} className="w-full max-w-3xl rounded-xl border border-hairline/40 bg-panel/60 px-3 py-2.5">
      <div className="mb-1.5 flex items-baseline justify-between gap-3 text-[12px]">
        <span className="font-medium text-ink-secondary">{t("taskPlan.title")}</span>
        <span className="tabular-nums text-ink-tertiary">{t("taskPlan.progress", { done, count: items.length })}</span>
      </div>
      <ol className="flex flex-col gap-1">
        {items.map((item, index) => (
          <li key={index} data-status={item.status} className="flex items-start gap-2 text-[13px] leading-5">
            {item.status === "completed" ? (
              <Check size={14} className="mt-0.5 shrink-0 text-success" aria-hidden="true" />
            ) : item.status === "in_progress" ? (
              <CircleDot size={14} className="mt-0.5 shrink-0 text-accent-text" aria-hidden="true" />
            ) : (
              <Circle size={14} className="mt-0.5 shrink-0 text-ink-tertiary" aria-hidden="true" />
            )}
            <span className={cn("min-w-0 break-words", item.status === "completed" ? "text-ink-secondary" : item.status === "in_progress" ? "font-medium text-ink" : "text-ink")}>
              {item.text}
              <span className="sr-only"> ({t(`taskPlan.status.${item.status}`)})</span>
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}
