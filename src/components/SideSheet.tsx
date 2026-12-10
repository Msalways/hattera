// A sheet that slides over the right edge of the window: room setup and the
// New task form. On a phone it takes the whole width. Portalled to <body>,
// like ConfirmDialog, so a header's stacking context (the glass bar) neither
// clips it nor lets the drawer button paint over it.
import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function SideSheet({ title, onClose, children, footer, testId, className }: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  testId?: string;
  className?: string;
}) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = panelRef.current;
    // The first field, so typing can start at once; else the first control.
    (panel?.querySelector<HTMLElement>("input, textarea, select") ?? panel?.querySelector<HTMLElement>(FOCUSABLE))?.focus();
    const onKey = (event: KeyboardEvent) => {
      // A menu inside the sheet that handled Escape keeps the sheet open.
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        close.current();
        return;
      }
      if (event.key !== "Tab" || !panel) return;
      const controls = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (!controls.length) return;
      const first = controls[0]!;
      const last = controls[controls.length - 1]!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    panel?.addEventListener("keydown", onKey);
    return () => {
      panel?.removeEventListener("keydown", onKey);
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/30"
      onMouseDown={(event) => event.target === event.currentTarget && close.current()}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid={testId}
        className={cn("flex h-full w-full flex-col border-l border-hairline/50 bg-card shadow-2xl sm:w-[420px]", className)}
      >
        <div className="flex items-center gap-2 border-b border-hairline/40 px-5 py-3">
          <h2 id={titleId} className="min-w-0 flex-1 truncate text-[15px] font-semibold text-ink">{title}</h2>
          <button
            type="button"
            onClick={() => close.current()}
            aria-label={t("common.close")}
            className="rounded-md p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <X size={16} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && <div className="border-t border-hairline/40 px-5 py-3">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}
