// P1-21: the owner's model for each bot in this group thread. Each member
// gets a select of in-pool models, plus "the bot's default". A change applies
// from that bot's next turn in the thread; a turn already running keeps its
// run's model. Shown only while the routing spine runs (the override lives
// in hattera.db); every name shown comes from the routing and engine APIs.
import { useEffect, useRef, useState } from "react";
import { ChevronDown, Cpu } from "lucide-react";
import type { Bot } from "@/state/store";
import { request } from "@/lib/api";
import { routingRoutes } from "../../shared/api/routing";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import type { LeadSelection, PoolResponse, RoomOverridesResponse } from "../../shared/routing";
import { errorText, selectionKey, useSelectionLabel } from "./ModelPoolSettings";

const SELECT = "w-full min-w-0 rounded-md border border-hairline/40 bg-raised/60 px-2 py-1 text-[12.5px] text-ink outline-none focus:border-accent";
const DEFAULT = "";

export function RoomModelOverrides({ threadId, members }: { threadId: string; members: Bot[] }) {
  const label = useSelectionLabel();
  const [open, setOpen] = useState(false);
  const [pool, setPool] = useState<PoolResponse | null>(null);
  const [overrides, setOverrides] = useState<RoomOverridesResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);

  // Read on open, and again for another thread: an override is per thread.
  useEffect(() => {
    if (!open) return;
    let live = true;
    setError("");
    Promise.all([request(routingRoutes.pool), request(routingRoutes.roomOverrides, { params: { threadId } })])
      .then(([nextPool, nextOverrides]) => {
        if (!live) return;
        setPool(nextPool);
        setOverrides(nextOverrides);
      })
      .catch((cause: unknown) => live && setError(errorText(cause)));
    return () => {
      live = false;
    };
  }, [open, threadId]);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target instanceof Node ? event.target : null)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => event.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", escape);
    };
  }, [open]);

  const offered = pool?.entries.filter((entry) => entry.status === "in_pool") ?? [];
  const byKey = new Map(offered.map((entry) => [selectionKey(entry), entry]));
  const save = async (botId: string, key: string) => {
    if (busy) return;
    const entry = byKey.get(key);
    const selection: LeadSelection | null = entry ? { instanceId: entry.instanceId, model: entry.model, ...(entry.variant ? { variant: entry.variant } : {}) } : null;
    setBusy(true);
    setError("");
    try {
      setOverrides(await (selection
        ? request(routingRoutes.setRoomOverride, { params: { threadId, botId }, body: { selection } })
        : request(routingRoutes.clearRoomOverride, { params: { threadId, botId } })));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  const count = overrides?.overrides.length ?? 0;

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-label={t("room.models.aria")}
        title={t("room.models.title")}
        className={cn("flex h-8 items-center gap-1 rounded-full border border-hairline/40 bg-raised/60 px-2.5 text-[12.5px] font-medium text-ink hover:bg-raised",
          open && "border-accent")}
      >
        <Cpu size={13} aria-hidden="true" />
        {count ? t("room.models.chipSet", { count }) : t("room.models.chip")}
        <ChevronDown size={13} aria-hidden="true" />
      </button>
      {open && (
        <div data-room-models="" className="absolute right-0 top-full z-30 mt-1 w-[320px] max-w-[calc(100vw-32px)] rounded-xl border border-hairline/40 bg-app p-3 shadow-lg">
          <p className="mb-2 text-[12px] text-ink-secondary">{t("room.models.hint")}</p>
          {error && <p role="alert" className="mb-2 text-[12px] text-danger">{error}</p>}
          {!pool || !overrides ? (
            !error && <p className="text-[12px] text-ink-secondary">{t("settings.routing.loading")}</p>
          ) : (
            <ul className="space-y-2">
              {members.map((member) => {
                const current = overrides.overrides.find((override) => override.botId === member.id);
                const value = current ? selectionKey(current.selection) : DEFAULT;
                const standing = !current ? null
                  : current.poolStatus === "not_in_pool" ? t("settings.routing.lead.notInPool")
                  : current.poolStatus === "removed_by_owner" ? t("settings.routing.lead.removedFromPool")
                  : current.available ? null : t("settings.routing.lead.unavailable");
                return (
                  <li key={member.id} data-room-model-bot={member.id}>
                    <label className="block text-[12px] text-ink-secondary">
                      {member.name}
                      <select value={value} disabled={busy} className={cn(SELECT, "mt-1")}
                        aria-label={t("room.models.botAria", { name: member.name })}
                        onChange={(event) => void save(member.id, event.target.value)}>
                        <option value={DEFAULT}>{member.modelSelection.model
                          ? t("room.models.botDefault", { model: label(member.modelSelection) })
                          : t("room.models.botDefaultNone")}</option>
                        {current && !byKey.has(value) && <option value={value}>{label(current.selection)}</option>}
                        {offered.map((entry) => <option key={selectionKey(entry)} value={selectionKey(entry)}>{label(entry)}</option>)}
                      </select>
                    </label>
                    {standing && <p className="mt-1 text-[11px] text-warning">{standing}</p>}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
