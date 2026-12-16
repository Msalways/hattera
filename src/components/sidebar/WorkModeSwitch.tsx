// The Personal / Code switch at the top of the sidebar (UI-21). One control
// for the whole app: the sidebar and the tray list that mode's bots, rooms
// and asks, a chat's panel tabs follow it, and the accent family changes.
// Layout and the open conversation stay. Cmd Shift M and the palette do the
// same. The mode is named in words, never by colour alone.
import { Code2, House } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { setWorkMode, useWorkMode } from "@/lib/work-mode";
import type { SidebarDensity } from "@/lib/sidebar-preferences";
import type { WorkMode } from "../../../shared/shows-in";

const MODES: ReadonlyArray<{ mode: WorkMode; label: "workMode.personal" | "workMode.code"; Icon: typeof House }> = [
  { mode: "personal", label: "workMode.personal", Icon: House },
  { mode: "code", label: "workMode.code", Icon: Code2 },
];

export function WorkModeSwitch({ density }: { density: SidebarDensity }) {
  const mode = useWorkMode();
  if (density === "icons") {
    const current = MODES.find((entry) => entry.mode === mode)!;
    const other = MODES.find((entry) => entry.mode !== mode)!;
    const label = t("workMode.switchTo", { mode: t(other.label) });
    return (
      <button
        type="button"
        data-work-mode-switch={mode}
        onClick={() => setWorkMode(other.mode)}
        aria-label={`${t("workMode.current", { mode: t(current.label) })}. ${label}`}
        title={label}
        className="mx-auto mb-1 flex size-[46px] shrink-0 items-center justify-center rounded-xl text-accent-text hover:bg-raised/50"
      >
        <current.Icon size={18} aria-hidden="true" />
      </button>
    );
  }
  return (
    <div className="px-3 pb-2">
      <div
        role="group"
        aria-label={t("workMode.aria")}
        data-work-mode-switch={mode}
        className="flex rounded-lg border border-hairline/40 bg-inset/40 p-0.5"
      >
        {MODES.map(({ mode: value, label, Icon }) => {
          const active = value === mode;
          return (
            <button
              key={value}
              type="button"
              aria-pressed={active}
              data-work-mode={value}
              onClick={() => { if (!active) setWorkMode(value); }}
              className={cn(
                "flex flex-1 items-center justify-center gap-1.5 rounded-md px-2 py-1 text-[12.5px] font-medium outline-none transition-colors focus-visible:ring-1 focus-visible:ring-accent/60",
                active ? "bg-raised text-accent-text shadow-[0_1px_2px_rgb(0_0_0/0.10)]" : "text-ink-secondary hover:text-ink",
              )}
            >
              <Icon size={13} aria-hidden="true" />
              {t(label)}
            </button>
          );
        })}
      </div>
    </div>
  );
}
