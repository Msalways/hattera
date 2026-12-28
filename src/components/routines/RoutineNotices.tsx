// What a person should see once above their routines: the ones a bot had
// turned on by itself in an older Hattera, the ones that arrived off, and what
// archiving a bot switched off that is back now.
import { useState } from "react";
import { request } from "@/lib/api";
import { automationNames, offByArchive, shortNames, switchOnAgain, type BotAutomations } from "@/lib/archived-bots";
import { t } from "@/lib/i18n";
import { routineState } from "@/lib/routine-words";
import type { Routine } from "@/lib/routines";
import type { WebhookTrigger } from "@/lib/webhooks";
import { useStoreActions } from "@/state/app-store";
import type { Bot } from "@/state/store";
import { routineRoutes } from "../../../shared/api/routines";

const button = "rounded-lg px-2.5 py-1.5 text-[12px] font-medium text-accent-text hover:bg-raised disabled:opacity-40";

/** They came with a package or a backup and have not been on yet. */
const arrivedOff = (routine: Routine) => routineState(routine) === "off" && routine.neverOn === true && ["package", "backup"].includes(routine.madeFrom?.by ?? "");

export function RoutineNotices({ routines, webhooks = [], bots = [], onOpen }: { routines: Routine[]; webhooks?: WebhookTrigger[]; bots?: Bot[]; onOpen: (routine: Routine) => void }) {
  const { dispatch } = useStoreActions();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const look = routines.filter((routine) => routine.look);
  const arrived = routines.filter(arrivedOff);
  const restored = bots.filter((bot) => !bot.hidden).flatMap(({ id, name }) => {
    const off = offByArchive({ routines, webhooks }, [id]);
    return automationNames(off).length ? [{ id, name, off }] : [];
  });
  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await work(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  const looked = () => act(async () => {
    await request(routineRoutes.looked, { body: { ids: look.map(({ id }) => id) } });
    for (const { look: _seen, ...routine } of look) dispatch({ type: "routinePatched", routine });
  });
  const turnOnAll = () => act(async () => {
    const failed: string[] = [];
    for (const { id, name } of arrived) {
      try { dispatch({ type: "routinePatched", routine: (await request(routineRoutes.patch, { params: { id }, body: { enabled: true } })).routine }); }
      catch (cause) { failed.push(`${name}: ${cause instanceof Error ? cause.message : String(cause)}`); }
    }
    if (failed.length) throw new Error(failed.join("\n"));
  });
  const again = (off: BotAutomations) => act(() => switchOnAgain(off, dispatch));
  if (!look.length && !arrived.length && !restored.length && !error) return null;
  return <div className="space-y-2">
    {look.length > 0 && <section aria-label={t("routines.look.title")} className="rounded-xl bg-inset px-3.5 py-3 text-[12.5px] leading-relaxed text-ink">
      <p>{t("routines.look.text")}</p>
      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        {look.map((routine) => <button key={routine.id} type="button" onClick={() => onOpen(routine)} className="rounded-lg bg-card px-2.5 py-1.5 text-[12px] text-ink hover:bg-raised">{routine.name}</button>)}
        <button type="button" disabled={busy} onClick={() => void looked()} className={button}>{t("routines.look.done")}</button>
      </div>
    </section>}
    {restored.map(({ id, name, off }) => <section key={id} aria-label={t("routines.archived.title")} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-inset px-3.5 py-3 text-[12.5px] leading-relaxed text-ink">
      <p>{t("routines.archived.text", { bot: name, names: shortNames(automationNames(off)) })}</p>
      <button type="button" disabled={busy} onClick={() => void again(off)} className={button}>{t("sidebar.archived.switchOnAgain")}</button>
    </section>)}
    {arrived.length > 0 && <section aria-label={t("routines.arrived.title")} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-inset px-3.5 py-3 text-[12.5px] leading-relaxed text-ink">
      <p>{t("routines.arrived.text")}</p>
      <button type="button" disabled={busy} onClick={() => void turnOnAll()} className={button}>{arrived.length === 1 ? t("routines.turnOn") : t("routines.arrived.turnOnAll", { count: arrived.length })}</button>
    </section>}
    {error && <p role="alert" className="whitespace-pre-line rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger">{error}</p>}
  </div>;
}
