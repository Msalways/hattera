// P1-21: the owner's model for each bot in this group thread. Each member
// gets a select of in-pool models, plus "the bot's default". A change applies
// from that bot's next turn in the thread; a turn already running keeps its
// run's model. Shown only while the routing spine runs (the override lives
// in hattera.db); every name shown comes from the routing and engine APIs.
// QW-3: the list sits in room setup and names each model as the engine's
// catalog does, never by its id; the engine is added only where two engines
// offer a model of the same name.
import { useState } from "react";
import { type Bot } from "@/state/store";
import { request } from "@/lib/api";
import { routingRoutes } from "../../shared/api/routing";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import type { LeadSelection } from "../../shared/routing";
import { useRoomOverrides, useRoutingPool } from "@/state/routing-reads";
import { errorText, selectionKey } from "./ModelPoolSettings";
import { useAppSelector, shallowEqual } from "@/state/app-store";

const SELECT = "w-full min-w-0 rounded-md border border-hairline/40 bg-raised/60 px-2 py-1 text-[12.5px] text-ink outline-none focus:border-accent";
const DEFAULT = "";

type Selection = { instanceId: string; model: string; variant?: string };
type Engine = { instanceId: string; displayName: string; models?: { options: ReadonlyArray<{ id: string; label: string }> } };

/** Names models as the engine's catalog does, with the variant; the
 * engine's name is added only to a name that two engines among `offered`
 * share. A model the catalog does not list keeps its id: it has no other
 * name. */
function friendlyModelLabel(engines: readonly Engine[], offered: readonly Selection[]): (selection: Selection) => string {
  const engineOf = (selection: Selection) => engines.find((engine) => engine.instanceId === selection.instanceId);
  const nameOf = (selection: Selection) => engineOf(selection)?.models?.options.find((option) => option.id === selection.model)?.label ?? selection.model;
  const offeredBy = new Map<string, Set<string>>();
  for (const selection of offered) offeredBy.set(nameOf(selection), (offeredBy.get(nameOf(selection)) ?? new Set()).add(selection.instanceId));
  return (selection) => {
    const name = `${nameOf(selection)}${selection.variant ? ` (${selection.variant})` : ""}`;
    const shared = (offeredBy.get(nameOf(selection))?.size ?? 0) > 1;
    return shared ? `${name} · ${engineOf(selection)?.displayName ?? selection.instanceId}` : name;
  };
}

export function RoomModelOverrides({ threadId, members }: { threadId: string; members: Bot[] }) {
  const state = useAppSelector((store) => ({ instances: store.instances }), shallowEqual);
  // Read when shown, and again for another thread: an override is per
  // thread. The pool is the one Settings shows, from the server cache.
  const poolRead = useRoutingPool();
  const overridesRead = useRoomOverrides(threadId);
  const pool = poolRead.data ?? null;
  const overrides = overridesRead.data ?? null;
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState({ threadId, text: "" });
  const loadFailure = poolRead.status === "error" ? poolRead.error : overridesRead.status === "error" ? overridesRead.error : null;
  // A save's failure belongs to the thread it was made on.
  const error = (saveError.threadId === threadId ? saveError.text : "") || (loadFailure ? errorText(loadFailure) : "");
  const setError = (text: string) => setSaveError({ threadId, text });

  const offered = pool?.entries.filter((entry) => entry.status === "in_pool") ?? [];
  const byKey = new Map(offered.map((entry) => [selectionKey(entry), entry]));
  const label = friendlyModelLabel(state.instances, offered);
  const save = async (botId: string, key: string) => {
    if (busy) return;
    const entry = byKey.get(key);
    const selection: LeadSelection | null = entry ? { instanceId: entry.instanceId, model: entry.model, ...(entry.variant ? { variant: entry.variant } : {}) } : null;
    setBusy(true);
    setError("");
    try {
      overridesRead.set(await (selection
        ? request(routingRoutes.setRoomOverride, { params: { threadId, botId }, body: { selection } })
        : request(routingRoutes.clearRoomOverride, { params: { threadId, botId } })));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-room-models="">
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
              : current.poolStatus === "offered" ? t("settings.routing.lead.notAdmitted")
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
  );
}
