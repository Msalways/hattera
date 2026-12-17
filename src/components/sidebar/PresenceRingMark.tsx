import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { PresenceRing } from "@/lib/presence-line";

/** UI-20 presence ring: green working, amber needs you, red failed, none
 * idle. The same ring on the sidebar row, the team map card and the room's
 * Right now strip. It sits just outside the portrait (the parent is
 * `relative`), so it reads on a photo and on a mascot alike, and it is the
 * activity signal in icons-only density, where the line is hidden. No
 * motion: the line moves. */
export function PresenceRingMark({ ring, failure }: { ring: PresenceRing | null; failure: string | null }) {
  if (!ring) return null;
  return (
    <span
      data-testid="presence-ring"
      data-ring={ring}
      {...(ring === "working" ? { "aria-hidden": true } : ring === "needs_you"
        ? { role: "status", "aria-label": t("sidebar.preview.waiting"), title: t("sidebar.preview.waiting") }
        : { role: "img", "aria-label": failure ?? undefined, title: failure ?? undefined })}
      className={cn(
        "pointer-events-none absolute -inset-[3px] rounded-full border-2",
        ring === "working" ? "border-success" : ring === "needs_you" ? "border-warning" : "border-danger",
      )}
    />
  );
}
