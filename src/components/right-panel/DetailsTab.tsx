// The right panel's Details tab (UI-16, docs ui-plan 3.2): this
// conversation's settings and numbers in one place, top to bottom in the
// order people reach for them. Every control is the one used elsewhere (the
// composer's mode and model chips, the usage figures of Settings, the
// working folder card), so a change here is the same change there.
import { useMemo, useState, type ReactNode } from "react";
import { Bell, ChevronDown, Loader2, Minimize2, Plus } from "lucide-react";
import { currentTaskBot, visibleMessages, type Bot } from "@/state/store";
import { shallowEqual, useAppSelector, useStoreActions } from "@/state/app-store";
import { useThreadToolEvents } from "@/state/resources";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { requestNotificationPermission } from "@/lib/notify";
import { request } from "@/lib/api";
import { scheduleLabel } from "@/lib/schedule-label";
import { botUsage, formatUsd, hasFiniteCost } from "@/lib/usage";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { botRoutes } from "../../../shared/api/bots";
import { AccountAllowance, ContextOccupancy, Ledger, taskUsageForThread } from "../ChatUsageDetails";
import { WorkingFolderCard } from "../ComputerFilesPane";
import { ModelPicker } from "../ModelPicker";
import { ThreadModeControl } from "../ThreadModeControl";
import { CommandAllowlistDialog } from "../CommandAllowlistDialog";
import { Switch } from "../SettingsPrimitives";
import { NextRequestStrip } from "../chat-view/ChatStrips";
import { botLibraryItems } from "../bot-settings/SimpleBotPanel";

function Section({ title, children, hint }: { title: string; hint?: string; children?: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 border-b border-hairline/30 py-4 first:pt-1 last:border-b-0">
      <h3 className="text-[12px] font-semibold text-ink-secondary">{title}</h3>
      {hint && <p className="-mt-1 text-[12px] leading-5 text-ink-tertiary">{hint}</p>}
      {children}
    </section>
  );
}

const ACTION = "flex min-h-8 items-center gap-1.5 rounded-lg bg-control px-2.5 py-1 text-[12.5px] text-ink hover:bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50";

/** The thread's usage in one line, in the figures Settings > Usage shows:
 * this chat's cost, and the bot's total over every thread. */
export function usageLine(bot: Bot): string {
  const chat = taskUsageForThread(bot);
  if (!chat || (chat.turns === 0 && chat.input + chat.output === 0)) return t("details.usage.none");
  const total = botUsage(bot);
  if (!hasFiniteCost(chat.costUsd)) return t("details.usage.turns", { count: String(chat.turns) });
  return t("details.usage.line", {
    chat: formatUsd(chat.costUsd),
    name: bot.name,
    total: hasFiniteCost(total.costUsd) ? formatUsd(total.costUsd) : formatUsd(chat.costUsd),
  });
}

/** The parts of the conversation the model reads each turn. Counts, not
 * sizes: the size of each part needs the server's breakdown (SV-07). */
function contextParts(bot: Bot): string[] {
  const messages = visibleMessages(bot);
  const said = messages.filter((message) => message.kind === "text").length;
  const steps = messages.filter((message) => message.kind === "activity").length;
  const files = botLibraryItems(bot).length;
  return [
    t("details.context.part.instructions", { name: bot.name }),
    t(said === 1 ? "details.context.part.messagesOne" : "details.context.part.messages", { count: String(said) }),
    ...(steps ? [t(steps === 1 ? "details.context.part.stepsOne" : "details.context.part.steps", { count: String(steps) })] : []),
    ...(files ? [t(files === 1 ? "details.context.part.filesOne" : "details.context.part.files", { count: String(files) })] : []),
  ];
}

export function DetailsTab({ bot: profile }: { bot: Bot }) {
  // The open thread's own model, mode and allowances, as the composer reads
  // them: a thread may differ from the bot's defaults.
  const bot = useMemo(() => currentTaskBot(profile), [profile]);
  const { dispatch } = useStoreActions();
  const state = useAppSelector((store) => ({ instances: store.instances, routines: store.routines }), shallowEqual);
  const events = useThreadToolEvents(bot.threadId);
  const advanced = useAdvancedMode();
  const ownerOrAdmin = useOwnerOrAdmin();
  const remoteClient = typeof window !== "undefined" && window.ogb?.remoteClient?.active === true;
  const [showParts, setShowParts] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [compactError, setCompactError] = useState<string | null>(null);
  const [allowlistOpen, setAllowlistOpen] = useState(false);
  const usage = taskUsageForThread(bot);
  const instanceId = bot.modelSelection.instanceId;
  const instance = state.instances.find((candidate) => candidate.instanceId === instanceId);
  const instanceName = instance?.displayName ?? instanceId;
  const engineSignedIn = instance?.snapshot.authenticated === true;
  const allowed = bot.alwaysAllow ?? [];
  const helpers = [...new Set((events ?? []).flatMap((event) => (event.type === "helper" ? [event.agent || event.task] : [])))];
  const routines = state.routines.filter((routine) => routine.botId === bot.id);

  const compact = async () => {
    setCompactError(null);
    setCompacting(true);
    try {
      await request(botRoutes.compact, { params: { botId: bot.id }, body: { threadId: bot.threadId } });
    } catch (cause) {
      setCompactError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCompacting(false);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-6 pt-3" data-details-tab>
      {!remoteClient && (
        <Section title={t("details.model")}>
          <div className="flex"><ModelPicker key={bot.threadId} bot={bot} threadId={bot.threadId} menuDirection="down" /></div>
        </Section>
      )}

      {!remoteClient && (
        <Section title={t("details.mode")} hint={t("details.modeHint", { name: bot.name })}>
          <div className="flex"><ThreadModeControl bot={bot} menuDirection="down" wide /></div>
        </Section>
      )}

      <Section title={t("details.allowed")}>
        {allowed.length ? (
          <ul className="flex flex-col gap-1" data-always-allowed>
            {allowed.map((key) => <li key={key} className="truncate rounded-md bg-inset px-2.5 py-1.5 font-mono text-[12px] text-ink" title={key}>{key}</li>)}
          </ul>
        ) : (
          <p className="text-[12.5px] leading-5 text-ink-secondary">{t("details.allowedEmpty")}</p>
        )}
        {ownerOrAdmin === true && !remoteClient && (
          <div><button type="button" className={ACTION} onClick={() => setAllowlistOpen(true)}>{t("commandAllowlist.manage")}</button></div>
        )}
      </Section>

      <Section title={t("details.context")}>
        <ContextOccupancy usage={usage} numbers={advanced} />
        <p className="text-[12px] leading-5 text-ink-tertiary">{t("details.context.near", { name: bot.name })}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={ACTION} onClick={() => void compact()} disabled={compacting || Boolean(bot.busy)} title={bot.busy ? t("details.context.compactBusy") : t("details.context.compactHint", { name: bot.name })} data-details-compact>
            {compacting ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <Minimize2 size={13} aria-hidden />}
            {t("details.context.compact")}
          </button>
          <button type="button" className={ACTION} onClick={() => dispatch({ type: "newTask", botId: bot.id })} title={t("details.context.freshHint")} data-details-fresh>
            <Plus size={13} aria-hidden />{t("details.context.fresh")}
          </button>
          <button type="button" className={ACTION} aria-expanded={showParts} onClick={() => setShowParts((open) => !open)} data-details-parts>
            <ChevronDown size={13} aria-hidden className={cn("transition-transform", showParts && "rotate-180")} />{t("details.context.what")}
          </button>
        </div>
        {compactError && <p role="alert" className="text-[12.5px] text-danger">{compactError}</p>}
        {showParts && (
          <ul className="flex list-disc flex-col gap-0.5 pl-5 text-[12.5px] leading-5 text-ink-secondary">
            {contextParts(bot).map((part) => <li key={part}>{part}</li>)}
          </ul>
        )}
      </Section>

      <Section title={t("details.usage")}>
        <p className="text-[13px] text-ink" data-details-usage>{usageLine(bot)}</p>
        {advanced && <Ledger usage={usage} instances={state.instances} bot={bot} />}
        <AccountAllowance instanceId={instanceId} instanceName={instanceName} open engineSignedIn={engineSignedIn} />
      </Section>

      <Section title={t("details.lineage")}>
        <p className="text-[12.5px] leading-5 text-ink-secondary">
          {helpers.length ? t("details.lineage.helpers", { name: bot.name, helpers: helpers.join(", ") }) : t("details.lineage.alone", { name: bot.name })}
        </p>
      </Section>

      <Section title={t("details.routines")}>
        {routines.length ? (
          <ul className="flex flex-col gap-1">
            {routines.slice(0, 5).map((routine) => (
              <li key={routine.id} className="flex min-w-0 items-center gap-2 text-[12.5px]">
                <span className={cn("size-1.5 shrink-0 rounded-full", routine.enabled ? "bg-success" : "bg-hairline")} aria-hidden />
                <span className="min-w-0 flex-1 truncate text-ink">{routine.name}</span>
                <span className="shrink-0 text-ink-tertiary">{scheduleLabel(routine.schedule)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[12.5px] leading-5 text-ink-secondary">{t("details.routines.none", { name: bot.name })}</p>
        )}
        <div><button type="button" className={ACTION} onClick={() => dispatch({ type: "showRoutines", botId: bot.id })}>{t("details.routines.open")}</button></div>
      </Section>

      <Section title={t("details.notifications")}>
        <div className="flex items-center justify-between gap-3">
          <span className="flex items-center gap-2 text-[12.5px] text-ink-secondary"><Bell size={13} aria-hidden />{t("details.notifications.hint", { name: bot.name })}</span>
          <Switch
            checked={bot.notifications}
            aria-label={t("details.notifications")}
            onClick={() => {
              const enabled = !bot.notifications;
              if (enabled) void requestNotificationPermission();
              dispatch({ type: "updateBot", botId: bot.id, patch: { notifications: enabled } });
            }}
          />
        </div>
      </Section>

      <Section title={t("details.folder")}>
        <WorkingFolderCard bot={bot} className="bg-inset" />
      </Section>

      {advanced && !remoteClient && (
        <Section title={t("details.advanced")} hint={t("details.advanced.route")}>
          <NextRequestStrip bot={bot} />
        </Section>
      )}

      {allowlistOpen && <CommandAllowlistDialog botId={bot.id} botName={bot.name} threadId={bot.threadId} onClose={() => setAllowlistOpen(false)} />}
    </div>
  );
}
