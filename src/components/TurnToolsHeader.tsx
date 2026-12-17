import { ChevronRight, Wrench } from "lucide-react";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";

/** The turn's header: how many tools it used, and a way to them. Rendered
 * only for a turn that has tools, at the top of the turn above its first row
 * (the rows themselves stay in stream order below). Not a second activity
 * card: it carries a count and one control, nothing else.
 *
 * With every step shown, the control jumps to the turn's first tool row.
 * In the quiet transcript (`onToggle`), it is the disclosure that shows or
 * folds the turn's finished steps; a failed or unfinished step is never
 * folded, so the line says how many failed. */
export function TurnToolsHeader({ count, failed = 0, open, onToggle }: { count: number; failed?: number; open?: boolean; onToggle?: () => void }) {
  if (count < 1) return null;
  const jump = (event: React.MouseEvent<HTMLButtonElement>) => {
    // The first tool row after this header in document order is the turn's
    // first tool, wherever the wrappers between them fall.
    const header = event.currentTarget.closest("[data-turn-tools]");
    if (!header) return;
    const row = [...header.ownerDocument.querySelectorAll<HTMLElement>("[data-tool-row]")].find(
      (node) => header.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
    if (!row) return;
    const target = row.querySelector<HTMLElement>("summary, button") ?? row;
    target.scrollIntoView({ block: "nearest" });
    target.focus();
  };
  const label = onToggle
    ? failed > 0
      ? t(count === 1 ? "toolRow.stepsFailedOne" : "toolRow.stepsFailed", { count, failed })
      : t(count === 1 ? "toolRow.stepsOne" : "toolRow.steps", { count })
    : t(count === 1 ? "toolRow.toolCountOne" : "toolRow.toolCount", { count });
  return (
    <div data-turn-tools className="flex justify-start">
      <button
        type="button"
        onClick={onToggle ?? jump}
        aria-expanded={onToggle ? open === true : undefined}
        className="flex min-h-11 items-center gap-1.5 rounded-full px-3 text-[12px] text-ink-secondary hover:bg-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        <Wrench size={12} aria-hidden="true" />
        <span>{label}</span>
        {onToggle && <ChevronRight size={12} className={cn("opacity-60 rtl:rotate-180", open && "rotate-90")} aria-hidden="true" />}
      </button>
    </div>
  );
}
