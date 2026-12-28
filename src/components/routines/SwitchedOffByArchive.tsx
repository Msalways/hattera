// What archiving a bot switched off, once the bot is back: on again with one
// button, just those, or left off.
import { useState } from "react";
import { automationNames, keepOff, offByArchive, shortNames, switchOnAgain, type BotAutomations } from "@/lib/archived-bots";
import { t } from "@/lib/i18n";
import { shallowEqual, useAppSelector, useStoreActions } from "@/state/app-store";

const button = "rounded-lg px-2.5 py-1.5 text-[12px] font-medium hover:bg-raised disabled:opacity-40";

/** For one bot, or for all of them. */
export function SwitchedOffByArchive({ botId }: { botId?: string }) {
  const state = useAppSelector((store) => ({ bots: store.bots, routines: store.routines, webhooks: store.webhooks }), shallowEqual);
  const { dispatch } = useStoreActions();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const restored = state.bots.filter((bot) => !bot.hidden && (!botId || bot.id === botId)).flatMap(({ id, name }) => {
    const off = offByArchive(state, [id]);
    return automationNames(off).length ? [{ id, name, off }] : [];
  });
  const act = async (work: typeof switchOnAgain, off: BotAutomations) => {
    setBusy(true);
    setError("");
    try { await work(off, dispatch); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  if (!restored.length && !error) return null;
  return <div className="space-y-2">
    {restored.map(({ id, name, off }) => <section key={id} aria-label={t("routines.archived.title")} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-inset px-3.5 py-3 text-[12.5px] leading-relaxed text-ink">
      <p>{t("routines.archived.text", { bot: name, names: shortNames(automationNames(off)) })}</p>
      <div className="flex items-center gap-1">
        <button type="button" disabled={busy} onClick={() => void act(switchOnAgain, off)} className={`${button} text-accent-text`}>{t("sidebar.archived.switchOnAgain")}</button>
        <button type="button" disabled={busy} onClick={() => void act(keepOff, off)} className={`${button} text-ink-secondary`}>{t("routines.archived.keepOff")}</button>
      </div>
    </section>)}
    {error && <p role="alert" className="whitespace-pre-line rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger">{error}</p>}
  </div>;
}
