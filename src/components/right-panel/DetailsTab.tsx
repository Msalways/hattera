// The right panel's Details tab (UI-16, docs ui-plan 3.2): this
// conversation's settings and numbers in one place, top to bottom in the
// order people reach for them. On a phone (UI-60) the same sections are a
// list of rows, each opening as its own page with a way back. Every control is the one used elsewhere (the
// composer's mode and model chips, the usage figures of Settings, the
// working folder card), so a change here is the same change there.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Bell, ChevronDown, ChevronRight, Loader2, Minimize2, Plus } from "lucide-react";
import { currentTaskBot, visibleMessages, type Bot } from "@/state/store";
import { shallowEqual, useAppSelector, useStoreActions } from "@/state/app-store";
import { useThreadToolEvents } from "@/state/resources";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { PHONE_SCREEN, useMediaQuery } from "@/lib/use-media-query";
import { requestNotificationPermission } from "@/lib/notify";
import { api, request } from "@/lib/api";
import { routineState } from "@/lib/routine-words";
import { scheduleLabel } from "@/lib/schedule-label";
import { botUsage, formatTokens, formatUsd, hasFiniteCost } from "@/lib/usage";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { botRoutes } from "../../../shared/api/bots";
import { contextRoutes, type ContextBreakdown, type ContextPart } from "../../../shared/api/context";
import type { CommandAllowlistResponse, CommandAllowRule } from "../../../shared/command-allowlist";
import { AccountAllowance, ContextOccupancy, Ledger, taskUsageForThread } from "../ChatUsageDetails";
import { WorkingFolderCard } from "../ComputerFilesPane";
import { ModelPicker } from "../ModelPicker";
import { ThreadModeControl } from "../ThreadModeControl";
import { CommandAllowlistDialog } from "../CommandAllowlistDialog";
import { Switch } from "../SettingsPrimitives";
import { NextRequestStrip } from "../chat-view/ChatStrips";

function Section({ title, children, hint }: { title: string; hint?: string; children?: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 border-b border-hairline/30 py-4 first:pt-1 last:border-b-0">
      <h3 className="text-[12px] font-semibold text-ink-secondary">{title}</h3>
      {hint && <p className="-mt-1 text-[12px] leading-5 text-ink-tertiary">{hint}</p>}
      {children}
    </section>
  );
}

type DetailsSection = { id: string; title: string; hint?: string; summary?: string; body: ReactNode };

/** The last part of a folder's path, the part people recognise. */
function folderName(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || path;
}

/** Phone: every section as one row with its title and a short summary. The
 * row last opened gets the focus back on return. */
function DetailsIndex({ sections, onOpen, returnTo }: { sections: DetailsSection[]; onOpen: (id: string) => void; returnTo: string | null }) {
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (returnTo) list.current?.querySelector<HTMLButtonElement>(`[data-details-row="${returnTo}"]`)?.focus();
  }, [returnTo]);
  return (
    <ul ref={list} className="-mx-1 flex flex-col" data-details-index>
      {sections.map((section) => (
        <li key={section.id} className="border-b border-hairline/30 last:border-b-0">
          <button
            type="button"
            data-details-row={section.id}
            onClick={() => onOpen(section.id)}
            className="flex min-h-12 w-full items-center gap-3 rounded-lg px-1 py-2.5 text-left hover:bg-raised/60"
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="text-[13.5px] text-ink">{section.title}</span>
              {section.summary && <span className="truncate text-[12px] text-ink-tertiary">{section.summary}</span>}
            </span>
            <ChevronRight size={16} aria-hidden className="shrink-0 text-ink-tertiary" />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Phone: one section as its own page, with Back to the list. */
function DetailsPage({ section, onBack }: { section: DetailsSection; onBack: () => void }) {
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => back.current?.focus(), [section.id]);
  return (
    <div className="flex flex-col gap-2" role="group" aria-labelledby={`details-page-${section.id}`}>
      <button ref={back} type="button" onClick={onBack} data-details-back className="-ml-1 flex min-h-9 w-fit items-center gap-1.5 rounded-lg px-1.5 text-[12.5px] text-ink-secondary hover:bg-raised/60 hover:text-ink">
        <ArrowLeft size={15} aria-hidden />{t("details.back")}
      </button>
      <h3 id={`details-page-${section.id}`} className="text-[15px] font-semibold text-ink">{section.title}</h3>
      {section.hint && <p className="text-[12px] leading-5 text-ink-tertiary">{section.hint}</p>}
      <div className="flex flex-col gap-2 pt-1">{section.body}</div>
    </div>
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

const PART_LABEL: Record<ContextPart, Parameters<typeof t>[0]> = {
  instructions: "details.context.kind.instructions",
  memory: "details.context.kind.memory",
  files: "details.context.kind.files",
  transcript: "details.context.kind.transcript",
  tools: "details.context.kind.tools",
};

/** "What is in it" (SV-07): the server's estimate by part, and how rough it
 * is next to what the engine measured. */
function ContextBreakdownList({ breakdown }: { breakdown: ContextBreakdown }) {
  const total = Math.max(1, breakdown.estimatedTokens);
  return (
    <div className="flex flex-col gap-1.5" data-details-breakdown>
      <ul className="flex flex-col gap-1">
        {breakdown.parts.map(({ part, tokens }) => (
          <li key={part} className="flex flex-col gap-0.5" data-context-part={part}>
            <div className="flex items-baseline justify-between gap-3 text-[12.5px]">
              <span className="text-ink-secondary">{t(PART_LABEL[part])}</span>
              <span className="tabular-nums text-ink">{t("details.context.about", { tokens: formatTokens(tokens) })}</span>
            </div>
            <div className="h-1 overflow-hidden rounded-full bg-inset" aria-hidden>
              <div className="h-full rounded-full bg-ink-tertiary/60" style={{ width: `${Math.round((tokens / total) * 100)}%` }} />
            </div>
          </li>
        ))}
      </ul>
      <p className="text-[12px] leading-5 text-ink-tertiary">
        {breakdown.differsByPercent === null
          ? t("details.context.estimateUnmeasured")
          : t("details.context.estimate", { percent: String(breakdown.differsByPercent) })}
        {!breakdown.promptKnown && ` ${t("details.context.promptUnknown")}`}
      </p>
    </div>
  );
}

/** The exact commands this bot runs without asking, as the allowlist keeps
 * them (owner or admin, on this computer). Read again when the dialog
 * closes and when a card in this chat was answered with Always allow. */
function useCommandRules(botId: string, threadId: string, enabled: boolean, revision: string): CommandAllowRule[] {
  const [rules, setRules] = useState<CommandAllowRule[]>([]);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void api<CommandAllowlistResponse>(`/api/bots/${encodeURIComponent(botId)}/command-allowlist?threadId=${encodeURIComponent(threadId)}`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setRules(result.rules); })
      // The rules are a convenience here; the dialog shows any error.
      .catch(() => { if (!controller.signal.aborted) setRules([]); });
    return () => controller.abort();
  }, [botId, threadId, enabled, revision]);
  return enabled ? rules : [];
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
  const [freshing, setFreshing] = useState(false);
  const [freshError, setFreshError] = useState<string | null>(null);
  const [breakdown, setBreakdown] = useState<ContextBreakdown | null>(null);
  const [breakdownError, setBreakdownError] = useState<string | null>(null);
  const [rulesRevision, setRulesRevision] = useState(0);
  // UI-60: on a phone, the open Details page (null: the list of rows), and
  // the row to focus on the way back.
  const phone = useMediaQuery(PHONE_SCREEN, false);
  const [pageId, setPageId] = useState<string | null>(null);
  const [returnTo, setReturnTo] = useState<string | null>(null);
  const usage = taskUsageForThread(bot);
  const instanceId = bot.modelSelection.instanceId;
  const instance = state.instances.find((candidate) => candidate.instanceId === instanceId);
  const instanceName = instance?.displayName ?? instanceId;
  const engineSignedIn = instance?.snapshot.authenticated === true;
  const allowed = bot.alwaysAllow ?? [];
  const helpers = [...new Set((events ?? []).flatMap((event) => (event.type === "helper" ? [event.agent || event.task] : [])))];
  const routines = state.routines.filter((routine) => routine.botId === bot.id);

  const remembered = visibleMessages(bot).filter((message) => message.card?.commandAllowlist && message.card.answered === "allow").length;
  const commandRules = useCommandRules(bot.id, bot.threadId, ownerOrAdmin === true && !remoteClient, `${rulesRevision}:${remembered}`);

  // A new thread that starts from a summary of this one and links back.
  const fresh = async () => {
    setFreshError(null);
    setFreshing(true);
    try {
      const made = await request(contextRoutes.fresh, { params: { threadId: bot.threadId }, body: {} });
      dispatch({ type: "switchTask", botId: made.botId, threadId: made.threadId });
    } catch (cause) {
      setFreshError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setFreshing(false);
    }
  };

  const toggleParts = async () => {
    const open = !showParts;
    setShowParts(open);
    if (!open) return;
    setBreakdownError(null);
    try {
      setBreakdown(await request(contextRoutes.breakdown, { params: { threadId: bot.threadId } }));
    } catch (cause) {
      setBreakdownError(cause instanceof Error ? cause.message : String(cause));
    }
  };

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

  const task = bot.tasks?.find((candidate) => candidate.threadId === bot.threadId);
  const folder = task?.cwd === undefined ? bot.cwd : task.cwd;
  const candidates: (DetailsSection | false)[] = [
    !remoteClient && {
      id: "model",
      title: t("details.model"),
      summary: instanceName,
      body: <div className="flex"><ModelPicker key={bot.threadId} bot={bot} threadId={bot.threadId} menuDirection="down" /></div>,
    },
    !remoteClient && {
      id: "mode",
      title: t("details.mode"),
      hint: t("details.modeHint", { name: bot.name }),
      body: <div className="flex"><ThreadModeControl bot={bot} menuDirection="down" wide /></div>,
    },
    {
      id: "allowed",
      title: t("details.allowed"),
      summary: allowed.length + commandRules.length ? t("details.allowed.count", { count: String(allowed.length + commandRules.length) }) : t("details.allowed.none"),
      body: (
        <>
          {allowed.length || commandRules.length ? (
            <ul className="flex flex-col gap-1" data-always-allowed>
              {allowed.map((key) => <li key={key} className="truncate rounded-md bg-inset px-2.5 py-1.5 font-mono text-[12px] text-ink" title={key}>{key}</li>)}
              {commandRules.map((rule) => (
                <li key={rule.id} className="flex min-w-0 flex-col rounded-md bg-inset px-2.5 py-1.5" data-command-rule={rule.id}>
                  <span className="truncate font-mono text-[12px] text-ink" title={rule.command}>{rule.command}</span>
                  <span className="truncate text-[11.5px] text-ink-tertiary" title={rule.cwd}>{t("details.allowedCommandIn", { cwd: rule.cwd })}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[12.5px] leading-5 text-ink-secondary">{t("details.allowedEmpty")}</p>
          )}
          {ownerOrAdmin === true && !remoteClient && (
            <div><button type="button" className={ACTION} onClick={() => setAllowlistOpen(true)}>{t("commandAllowlist.manage")}</button></div>
          )}
        </>
      ),
    },
    {
      id: "context",
      title: t("details.context"),
      body: (
        <>
          <ContextOccupancy usage={usage} numbers={advanced} />
          <p className="text-[12px] leading-5 text-ink-tertiary">{t("details.context.near", { name: bot.name })}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={ACTION} onClick={() => void compact()} disabled={compacting || Boolean(bot.busy)} title={bot.busy ? t("details.context.compactBusy") : t("details.context.compactHint", { name: bot.name })} data-details-compact>
              {compacting ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <Minimize2 size={13} aria-hidden />}
              {t("details.context.compact")}
            </button>
            <button type="button" className={ACTION} onClick={() => void fresh()} disabled={freshing} title={t("details.context.freshHint", { name: bot.name })} data-details-fresh>
              {freshing ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <Plus size={13} aria-hidden />}{t("details.context.fresh")}
            </button>
            <button type="button" className={ACTION} aria-expanded={showParts} onClick={() => void toggleParts()} data-details-parts>
              <ChevronDown size={13} aria-hidden className={cn("transition-transform", showParts && "rotate-180")} />{t("details.context.what")}
            </button>
          </div>
          {compactError && <p role="alert" className="text-[12.5px] text-danger">{compactError}</p>}
          {freshError && <p role="alert" className="text-[12.5px] text-danger">{freshError}</p>}
          {showParts && (breakdownError
            ? <p role="alert" className="text-[12.5px] text-danger">{breakdownError}</p>
            : breakdown
              ? <ContextBreakdownList breakdown={breakdown} />
              : <p role="status" className="text-[12.5px] text-ink-secondary">{t("details.context.counting")}</p>)}
        </>
      ),
    },
    {
      id: "usage",
      title: t("details.usage"),
      summary: usageLine(bot),
      body: (
        <>
          <p className="text-[13px] text-ink" data-details-usage>{usageLine(bot)}</p>
          {/* UI-55: every bot's usage and the plan live on one page in
              Settings; a remote client has no Settings Usage page. */}
          {!remoteClient && (
            <div>
              <button type="button" className={ACTION} data-details-usage-open onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "usage" })}>
                {t("details.usage.open")}
              </button>
            </div>
          )}
          {advanced && <Ledger usage={usage} instances={state.instances} bot={bot} />}
          <AccountAllowance instanceId={instanceId} instanceName={instanceName} open engineSignedIn={engineSignedIn} />
        </>
      ),
    },
    {
      id: "lineage",
      title: t("details.lineage"),
      summary: helpers.length ? t("details.lineage.count", { count: String(helpers.length) }) : t("details.lineage.aloneShort"),
      body: (
        <p className="text-[12.5px] leading-5 text-ink-secondary">
          {helpers.length ? t("details.lineage.helpers", { name: bot.name, helpers: helpers.join(", ") }) : t("details.lineage.alone", { name: bot.name })}
        </p>
      ),
    },
    {
      id: "routines",
      title: t("details.routines"),
      summary: routines.length ? t("details.routines.count", { count: String(routines.length) }) : t("details.routines.noneShort"),
      body: (
        <>
          {routines.length ? (
            <ul className="flex flex-col gap-1">
              {routines.slice(0, 5).map((routine) => (
                <li key={routine.id} className="flex min-w-0 items-center gap-2 text-[12.5px]">
                  <span className={cn("size-1.5 shrink-0 rounded-full", routineState(routine) === "on" ? "bg-success" : "bg-hairline")} aria-hidden />
                  <span className="min-w-0 flex-1 truncate text-ink">{routine.name}</span>
                  <span className="shrink-0 text-ink-tertiary">{scheduleLabel(routine.schedule)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[12.5px] leading-5 text-ink-secondary">{t("details.routines.none", { name: bot.name })}</p>
          )}
          <div><button type="button" className={ACTION} onClick={() => dispatch({ type: "showRoutines", botId: bot.id })}>{t("details.routines.open")}</button></div>
        </>
      ),
    },
    {
      id: "notifications",
      title: t("details.notifications"),
      summary: bot.notifications ? t("details.notifications.on") : t("details.notifications.off"),
      body: (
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
      ),
    },
    {
      id: "folder",
      title: t("details.folder"),
      summary: folder ? folderName(folder) : undefined,
      body: <WorkingFolderCard bot={bot} className="bg-inset" />,
    },
    advanced && !remoteClient && {
      id: "advanced",
      title: t("details.advanced"),
      hint: t("details.advanced.route"),
      body: <NextRequestStrip bot={bot} />,
    },
  ];
  const sections = candidates.filter((section): section is DetailsSection => section !== false);
  const page = phone ? sections.find((section) => section.id === pageId) : undefined;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-6 pt-3" data-details-tab data-details-page={page?.id}>
      {!phone ? (
        sections.map((section) => <Section key={section.id} title={section.title} hint={section.hint}>{section.body}</Section>)
      ) : page ? (
        <DetailsPage section={page} onBack={() => { setReturnTo(page.id); setPageId(null); }} />
      ) : (
        <DetailsIndex sections={sections} onOpen={setPageId} returnTo={returnTo} />
      )}

      {allowlistOpen && <CommandAllowlistDialog botId={bot.id} botName={bot.name} threadId={bot.threadId} onClose={() => { setAllowlistOpen(false); setRulesRevision((value) => value + 1); }} />}
    </div>
  );
}
