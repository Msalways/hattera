// A bot's status in a phone's one-row header (UI-61, plan 3.11): one short
// word after its name, and nothing while it is idle. "Needs you" wins over
// "Working": a bot blocked on the owner is the thing to see from a pocket.
import { t } from "@/lib/i18n";
import { useNeedsYou } from "@/state/resources";
import type { NeedsYouItem } from "../../../shared/api/needs-you";

export type PhoneStatusKind = "needsYou" | "working" | null;

export function phoneStatusOf(botId: string, busy: boolean, items: readonly NeedsYouItem[] | null): PhoneStatusKind {
  if ((items ?? []).some((item) => item.blocking && item.read !== "later" && item.botId === botId)) return "needsYou";
  return busy ? "working" : null;
}

export function PhoneStatus({ botId, busy }: { botId: string; busy: boolean }) {
  const status = phoneStatusOf(botId, busy, useNeedsYou());
  if (!status) return null;
  return (
    <span data-phone-status={status} className="flex shrink-0 items-center gap-1 text-[11.5px] text-ink-secondary md:hidden">
      <span aria-hidden="true" className={status === "needsYou" ? "size-1.5 rounded-full bg-warning" : "size-1.5 rounded-full bg-success"} />
      {t(status === "needsYou" ? "phone.status.needsYou" : "phone.status.working")}
    </span>
  );
}
