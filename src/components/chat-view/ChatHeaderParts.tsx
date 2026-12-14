import { useState } from "react";
import { useAdvancedMode } from "@/lib/interface-mode";
import { Bug, Copy, Crown, Download, Gauge, ListChecks, MoreHorizontal, Pin, Route, Search, Wrench, X } from "lucide-react";
import { contextChip, contextDetail, contextShare, costCaption, formatUsd, hasFiniteCost, lastTurnDetail, usageChip, usageDetail } from "@/lib/usage";
import { api, type Bot, type Message, type AppState, type ConfigStatus } from "@/state/store";
import { showToolCallsEnabled } from "@/lib/feature-flags";
import { peerLine } from "@/lib/peer-message";
import { SidebarPopoverMenu, type SidebarMenuItem } from "../SidebarPopoverMenu";
import { ShortcutHint } from "../ShortcutHint";
import { copyTranscriptToClipboard, downloadMarkdownTranscript, formatTranscriptMarkdown, slugifyTranscriptFilename } from "@/lib/export-transcript";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { citationPreviewText } from "@/lib/citations";
import { useAppSelector, shallowEqual, useStoreActions } from "@/state/app-store";

/** The one pinned message, above the transcript: sender, one line, click to
 * jump, X to unpin. Resolves the pin id against the full message list; a
 * pin that no longer resolves renders nothing (edited away or deleted). */
export function PinnedBanner({
  bot,
  pinnedId,
  messages,
  onJump,
  onUnpin,
}: {
  bot: Bot;
  pinnedId?: string;
  messages: Message[];
  onJump: (messageId: string) => void;
  onUnpin?: () => void;
}) {
  const pinned = messages.find((m) => m.id === pinnedId);
  if (!pinned || pinned.kind !== "text") return null;
  const pinnedPeer = peerLine(pinned);
  const sender =
    pinned.role === "user" ? (pinnedPeer?.name ?? t("chat.you")) : (pinned.from?.name ?? bot.name);
  const text = citationPreviewText(pinnedPeer?.body ?? pinned.text ?? "").replace(/\s+/g, " ").trim();
  if (!text) return null;
  return (
    <div className="w-full px-5">
      <div className="mb-2 flex items-center gap-2 rounded-lg border border-accent/25 bg-accent/[0.07] px-3 py-1.5">
        <Pin size={12} className="shrink-0 text-accent" />
        <button
          onClick={() => onJump(pinned.id)}
          className="flex min-w-0 flex-1 items-baseline gap-2 text-left"
          title={t("chat.pinnedJump")}
        >
          <span className="shrink-0 text-[11.5px] font-medium text-accent">{sender}</span>
          <span dir="auto" className="truncate text-[12.5px] text-ink-secondary">{text}</span>
        </button>
        {onUnpin && <button
          onClick={onUnpin}
          aria-label={t("chat.unpinMessage")}
          title={t("chat.unpin")}
          className="shrink-0 rounded p-0.5 text-ink-secondary hover:bg-raised hover:text-ink"
        >
          <X size={13} />
        </button>}
      </div>
    </div>
  );
}

/** The chat header's bot pill: the model chip's shape and tint. */
export const CHATHEAD_PILL = "flex min-w-0 items-center gap-2 rounded-full border border-hairline/40 bg-control/60 py-0.5 pl-1.5 text-ink";

export function chiefOfStaffBadge(bot: Bot) {
  if (!bot.chiefOfStaff) return null;
  // One line, never shrinking with the name (it wrapped "Chief / of /
  // Staff", #1871); folds to the crown like the chips beside it do, so the
  // name keeps the room.
  return (
    <span title={t("chat.chiefOfStaff")} className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-accent/12 px-2 py-0.5 text-[11px] font-medium text-accent @max-4xl/chathead:px-1.5">
      <Crown size={11} aria-hidden="true" /> <span className="@max-4xl/chathead:sr-only">{t("chat.chiefOfStaff")}</span>
    </span>
  );
}

/** The thread's usage, folded to one figure for the header menu — cost when
 * the engine reports one, else new tokens — with the full breakdown as the
 * tooltip. Null while the thread has no usage yet. */
function usageSummary(bot: Bot, instances: AppState["instances"], advanced: boolean): { short: string; detail: string; tone?: "danger" | "warning" } | null {
  const usage = bot.tasks?.find((t) => t.threadId === bot.threadId)?.usage;
  if (!usage || !usageChip(usage)) return null;
  const billing = instances.find((i) => i.instanceId === bot.modelSelection.instanceId)?.snapshot.billing;
  const share = contextShare(usage);
  // Simple mode: the plain figure and, when the provider reports a charge, what
  // kind of charge it is. Token/cache breakdown and context are Advanced.
  const cost = hasFiniteCost(usage.costUsd) ? `${formatUsd(usage.costUsd)} ${costCaption(billing)}` : null;
  if (!advanced) return { short: usageChip(usage), detail: cost ?? "", tone: undefined };
  const detail = [
    usage.turns === 1 ? t("chat.usage.turnsOne") : t("chat.usage.turnsMany", { count: usage.turns }),
    usageDetail(usage),
    lastTurnDetail(usage),
    share?.percent !== undefined ? `${t("chat.usage.contextUsed", { percent: String(share.percent) })} ${t("chat.usage.contextUsedNote")}` : contextDetail(usage),
    // the whole thread rides along on every turn, so most of "in" is the
    // model re-reading what it already saw — say so, or the figure reads as
    // a bug (issue #527); past 80% of the window the fix is a new thread
    share?.tone === "danger" ? t("chat.usage.contextNudge") : null,
    cost,
  ]
    .filter(Boolean)
    .join("\n");
  // Keep the unit visible in the compact header too.
  const short = usageChip(usage);
  const ctx = contextChip(usage);
  return { short: ctx ? `${short} · ${ctx}` : short, detail, tone: share?.tone === "danger" ? "danger" : share?.tone === "warning" ? "warning" : undefined };
}

/** The header's "more" menu: find, export, usage and the inspector, behind
 * one button that opens on hover. */
export function ChatHeaderMenu({ bot, messages, findOpen, onFind, routeOpen = false, onRoute }: {
  bot: Bot;
  messages: readonly Message[];
  findOpen: boolean;
  onFind: () => void;
  /** The request route strip is open under the header. */
  routeOpen?: boolean;
  /** Show or hide the request route strip (Advanced, this computer only). */
  onRoute?: () => void;
}) {
  const state = useAppSelector((store) => ({ activityOpen: store.activityOpen, inspectorOpen: store.inspectorOpen, instances: store.instances, config: store.config }), shallowEqual);
  const { dispatch } = useStoreActions();
  // Tool steps: shown as event lines, or hidden (UI-13 moved the switch here
  // from Settings). The server keeps the choice for every chat and room.
  const toolSteps = showToolCallsEnabled(state.config);
  const [savingToolSteps, setSavingToolSteps] = useState(false);
  const toggleToolSteps = () => {
    if (savingToolSteps) return;
    setSavingToolSteps(true);
    void api<ConfigStatus>("/api/config", { method: "PATCH", body: JSON.stringify({ features: { showToolCalls: !toolSteps } }) })
      .then((config) => dispatch({ type: "configStatus", config }))
      .catch((cause) => dispatch({ type: "error", message: cause instanceof Error ? cause.message : t("settings.toolCalls.error") }))
      .finally(() => setSavingToolSteps(false));
  };
  const remoteClient = window.ogb?.remoteClient?.active === true;
  // Simple mode keeps the inspector in sight but locked, so people know where it
  // lives without being handed builder tools by default. Plain Usage stays open.
  const advanced = useAdvancedMode();
  const usage = usageSummary(bot, state.instances, advanced);
  const advancedOnly = advanced ? undefined : t("chat.advancedOnly");
  const [copyStatus, setCopyStatus] = useState<"copied" | "failed" | null>(null);
  const hasMessages = messages.length > 0;
  const transcript = () => formatTranscriptMarkdown({ title: bot.name, messages, botName: bot.name, isGroup: false });
  const items: SidebarMenuItem[] = [
    {
      key: "find",
      label: t("chat.find"),
      icon: <Search size={16} />,
      active: findOpen,
      trailing: <ShortcutHint id="find-conversation" />,
      onSelect: onFind,
    },
    {
      key: "copy",
      heading: t("chat.export.heading"),
      separatorBefore: true,
      label: t("chat.export.copy"),
      icon: <Copy size={16} />,
      disabled: !hasMessages,
      keepOpen: true,
      trailing: copyStatus && <span role="status" className="text-[11px] text-ink-secondary">{t(copyStatus === "copied" ? "chat.export.copied" : "chat.export.copyFailed")}</span>,
      onSelect: () => { void copyTranscriptToClipboard(transcript()).then((ok) => setCopyStatus(ok ? "copied" : "failed")); },
    },
    {
      key: "download",
      label: t("chat.export.download"),
      icon: <Download size={16} />,
      disabled: !hasMessages,
      onSelect: () => downloadMarkdownTranscript(slugifyTranscriptFilename(bot.name), transcript()),
    },
    {
      key: "toolSteps",
      label: t("chat.showToolSteps"),
      icon: <Wrench size={16} />,
      separatorBefore: true,
      active: toolSteps,
      disabled: savingToolSteps,
      keepOpen: true,
      trailing: <span className="text-[12px] text-ink-secondary">{t(toolSteps ? "chat.showToolSteps.on" : "chat.showToolSteps.off")}</span>,
      onSelect: toggleToolSteps,
    },
    ...(usage ? [{
      key: "usage",
      label: t("chat.usage.menu"),
      icon: <Gauge size={16} />,
      separatorBefore: true,
      trailing: <span title={usage.detail || undefined} data-testid="usage-chip" className={cn("tabular-nums text-[12px]", usage.tone === "danger" ? "text-danger" : usage.tone === "warning" ? "text-warning" : "text-ink-secondary")}>{usage.short}</span>,
      onSelect: () => dispatch({ type: "toggleSettings", open: true, section: "usage" }),
    } satisfies SidebarMenuItem] : []),
    ...(remoteClient ? [] : [{
      key: "activity",
      label: "Activity",
      icon: <ListChecks size={16} />,
      active: state.activityOpen,
      separatorBefore: !usage,
      onSelect: () => dispatch({ type: "toggleActivity" }),
    } satisfies SidebarMenuItem, ...(onRoute ? [{
      key: "route",
      label: t("chat.requestRoute"),
      icon: <Route size={16} />,
      active: routeOpen,
      onSelect: onRoute,
    } satisfies SidebarMenuItem] : []), {
      key: "inspector",
      label: t("chat.inspector"),
      icon: <Bug size={16} />,
      active: advanced && state.inspectorOpen,
      separatorBefore: true,
      heading: advancedOnly,
      disabled: !advanced,
      onSelect: () => dispatch({ type: "toggleInspector" }),
    } satisfies SidebarMenuItem]),
  ];
  return (
    <SidebarPopoverMenu
      items={items}
      ariaLabel={t("chat.more")}
      openOnHover
      placement="below"
      renderTrigger={({ open }) => (
        <span
          data-testid="chat-more"
          className={cn(
            "flex rounded-md p-1.5 hover:bg-raised",
            open || findOpen || routeOpen || state.inspectorOpen || state.activityOpen ? "text-accent" : "text-ink-secondary hover:text-ink",
          )}
          title={t("chat.more")}
        >
          <MoreHorizontal size={18} />
        </span>
      )}
    />
  );
}
