import { ArrowDown } from "lucide-react";
import { t } from "@/lib/i18n";

/** One tap back to the end of a transcript read in scrollback (S7). A small
 * round arrow just above the message box, its name in the tooltip: the wide
 * "Jump to latest" pill used to sit on whatever was under it, a code block's
 * Copy included. */
export function JumpToLatest({ onClick, dockHeight }: { onClick: () => void; dockHeight: number }) {
  return (
    <button
      type="button"
      data-jump-to-latest
      onClick={onClick}
      aria-label={t("chat.jumpToLatestAria")}
      title={t("chat.jumpToLatest")}
      className="animate-pop-in absolute left-1/2 z-10 flex size-8 -translate-x-1/2 items-center justify-center rounded-full border border-hairline/40 bg-raised text-ink shadow-lg hover:bg-raised-hover"
      style={{ bottom: dockHeight + 4 }}
    >
      <ArrowDown size={15} aria-hidden="true" />
    </button>
  );
}
