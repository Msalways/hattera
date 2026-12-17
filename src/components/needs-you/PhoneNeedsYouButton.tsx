// The needs-you count in a phone's one-row header (UI-61, plan 3.11): menu,
// mascot, name, status, and this. On a phone the sidebar waits behind the
// menu button, so its Needs you row is out of reach; this opens the same
// tray, full screen. Shown only below md, and only while something waits.
import { Inbox } from "lucide-react";
import { t } from "@/lib/i18n";
import { openNeedsYouTray, useNeedsYouCount } from "./NeedsYouTray";

export function PhoneNeedsYouButton() {
  const count = useNeedsYouCount();
  if (count === 0) return null;
  return (
    <button
      type="button"
      data-phone-needs-you=""
      onClick={openNeedsYouTray}
      aria-label={t("needsYou.rowAria", { count })}
      className="relative flex size-9 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink md:hidden"
    >
      <Inbox size={18} aria-hidden="true" />
      <span aria-hidden="true" className="absolute right-0.5 top-0.5 flex min-w-[16px] items-center justify-center rounded-full bg-accent px-1 text-[10px] font-semibold leading-[16px] text-accent-ink tabular-nums">
        {count > 99 ? "99+" : count}
      </span>
    </button>
  );
}
