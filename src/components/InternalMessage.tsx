// A message Hattera wrote between bots, as one quiet line in plain words
// (src/lib/internal-message.ts). A click opens the whole text, as the bots
// read it. Same shape as the other quiet lines of a chat (UI-13).
import { useEffect, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/cn";
import { QUIET_LINE } from "./EventLine";

export function InternalMessage({ line, failed = false, reveal = false, children }: {
  line: string;
  failed?: boolean;
  /** A search hit is in the text: open it. */
  reveal?: boolean;
  /** The whole text. */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(reveal);
  useEffect(() => { if (reveal) setOpen(true); }, [reveal]);
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="group/event w-full max-w-full text-[13px]" data-internal-message>
      <summary role="button" aria-expanded={open} className={cn(QUIET_LINE, failed && "text-danger")}>
        <span dir="auto" className="min-w-0 break-words">{line}</span>
        <ChevronRight size={12} aria-hidden="true" className="shrink-0 opacity-50 group-open/event:rotate-90 rtl:rotate-180" />
      </summary>
      <div dir="auto" className="mx-2 mb-1.5 mt-1 max-h-96 overflow-auto rounded-md bg-inset p-2.5 text-[13px] break-words text-ink">{children}</div>
    </details>
  );
}

/** The whole text of a row, whose lines are its own. */
export function InternalText({ children }: { children: string }) {
  return <p className="whitespace-pre-wrap">{children}</p>;
}
