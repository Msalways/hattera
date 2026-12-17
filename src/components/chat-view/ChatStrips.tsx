import { X } from "lucide-react";
import { formatModelName } from "@/lib/display-format";
import { type Bot } from "@/state/store";
import { t } from "@/lib/i18n";
import { useAppSelector, shallowEqual, useStoreActions } from "@/state/app-store";

/** "Next request: {server} · Account profile: {profile} · {model} · {group status}".
 * Real values only; the model reads as the provider's display name, with the
 * real ID kept in the tooltip. */
export function NextRequestStrip({ bot, onClose }: { bot: Bot; onClose?: () => void }) {
  const state = useAppSelector((store) => ({ groups: store.groups, instances: store.instances }), shallowEqual);
  const { dispatch } = useStoreActions();
  const instance = state.instances.find((candidate) => candidate.instanceId === bot.modelSelection.instanceId);
  const model = formatModelName(bot.modelSelection.model, instance?.models.options.find((option) => option.id === bot.modelSelection.model)?.label);
  const sharedGroups = state.groups.filter((group) => group.sharedGroupId);
  return (
    <div data-chat-route className="mx-3 mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-xs text-ink-secondary sm:mx-5">
      <span className="min-w-0 break-words" title={`${bot.modelSelection.instanceId} · ${model.id}`}>{t("execution.nextLocal", {
        server: t("execution.thisServer"),
        account: instance?.displayName ?? bot.modelSelection.instanceId,
        model: model.label,
      })}</span>
      <span aria-hidden>·</span>
      {sharedGroups.length ? sharedGroups.map(group =>
        <button key={group.id} type="button" onClick={() => dispatch({ type: "select", id: group.id })} className="min-w-0 break-words text-accent hover:underline">{t("execution.openTeam", { name: group.name })}</button>
      ) : <span>{t("execution.noGroups")}</span>}
      {onClose && <button type="button" onClick={onClose} aria-label={t("chat.requestRoute.close")} title={t("chat.requestRoute.close")} className="ml-auto shrink-0 rounded p-0.5 hover:bg-raised hover:text-ink">
        <X size={13} aria-hidden="true" />
      </button>}
    </div>
  );
}

/** In place of the composer, for a guest on an OMB Cloud home in a
 * conversation it did not open: it can only start its own. One click, no
 * dialog. */
export function NewConversationInstead({ onNew }: { onNew: () => void }) {
  return (
    <div className="pointer-events-auto mx-5 mb-4 flex items-center justify-between gap-3 rounded-2xl border border-hairline/60 bg-raised px-4 py-3" data-testid="cloud-guest-composer">
      <p className="text-[13px] text-ink-secondary">{t("chat.cloudGuest.notYours")}</p>
      <button type="button" onClick={onNew} className="shrink-0 rounded-full bg-accent px-3 py-1 text-[13px] font-medium text-white">
        {t("chat.cloudGuest.newConversation")}
      </button>
    </div>
  );
}
