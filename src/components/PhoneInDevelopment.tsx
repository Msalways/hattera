import { useEffect, useRef } from "react";
import { Smartphone } from "lucide-react";

import { t } from "@/lib/i18n";
import { revealPhonePairing } from "@/lib/phone-pairing";

/** Settings → Remote access, in place of the phone setup while the phone app
 * is not there yet (shared/phone-ready.ts). `focusRequest` counts up when
 * "Connect your phone" opened Settings here: the card scrolls into view and
 * takes focus, so the click is answered. */
export function PhoneInDevelopment({ focusRequest = 0 }: { focusRequest?: number }) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focusRequest) revealPhonePairing(root.current);
  }, [focusRequest]);
  return (
    <div ref={root} tabIndex={-1} data-phone-in-development className="flex scroll-mt-4 items-start gap-3 rounded-xl bg-card p-4 focus:outline-none">
      <Smartphone size={18} aria-hidden="true" className="mt-0.5 shrink-0 text-ink-secondary" />
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[15px] font-medium text-ink">{t("phone.inDevelopment.title")}</span>
          <span className="rounded-full bg-control px-2 py-0.5 text-[11.5px] text-ink-secondary">{t("phone.inDevelopment.badge")}</span>
        </div>
        <p className="mt-0.5 text-[13px] leading-relaxed text-ink-secondary">{t("phone.inDevelopment.detail")}</p>
      </div>
    </div>
  );
}
