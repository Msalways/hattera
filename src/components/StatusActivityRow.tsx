import { Info, RefreshCw } from "lucide-react";
import { statusActivity } from "@/lib/activity-runs";
import { systemNote } from "@/lib/event-lines";
import type { Message } from "@/state/store";
import { CancelledTurnRow } from "./CancelledTurnRow";
import { isRoutedModelNotice } from "../../shared/routed-model-notice";
import { QUIET_LINE } from "./EventLine";

/** An engine's own word about this conversation: automatic recovery moved it
 * to another engine, the engine runs another model than the one saved, or it
 * had to start a fresh session. Always shown, whatever Settings → Tool calls
 * says, as one quiet line (UI-13). A note in the engine's technical words
 * reads as a short plain line that opens to the original. A stopped turn is
 * the quiet stopped line. */
export function StatusActivityRow({ message }: { message: Message }) {
  const status = statusActivity(message);
  if (!status) return null;
  if (status.kind === "stopped") return <CancelledTurnRow />;
  // the model chip says this already ("Auto · model", and why in its tooltip)
  if (message.tool && isRoutedModelNotice(message.tool.name)) return null;
  const Icon = status.kind === "recovery" ? RefreshCw : Info;
  const note = systemNote(status.text);
  if (note) {
    return (
      <details role="status" data-system-note className="group/event w-full max-w-full text-[13px]">
        <summary role="button" className={QUIET_LINE}>
          <Icon size={13} aria-hidden="true" className="shrink-0" />
          <span className="min-w-0 break-words">{note.short}</span>
        </summary>
        <p className="mb-1.5 ms-8 mt-1 text-[12px] text-ink-secondary">{note.detail}</p>
      </details>
    );
  }
  return (
    <div role="status" data-system-note className="flex w-fit max-w-full items-start gap-2 px-2 py-1 text-[13px] text-ink-secondary">
      <Icon size={13} aria-hidden="true" className="mt-0.5 shrink-0" />
      <span className="min-w-0 break-words">{status.text}</span>
    </div>
  );
}
