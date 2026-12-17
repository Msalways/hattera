import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, RefreshCw, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import type { AppState, Bot, TaskUsage } from "@/state/store";
import {
  contextChip,
  contextDetail,
  contextShare,
  costCaption,
  formatTokens,
  formatUsageTokens,
  formatUsd,
  hasFiniteCost,
  lastTurnDetail,
  tokensColumnLabel,
  usageDetail,
} from "@/lib/usage";
import { AccountReportingView } from "./AccountReporting";
import { LegacyProviderWindows } from "./PlanUsageWindows";
import { planProviderForInstance } from "./planUsageReport";
import { usePlanUsageReport } from "./usePlanUsageReport";

export function taskUsageForThread(bot: Bot): TaskUsage | undefined {
  return bot.tasks?.find((task) => task.threadId === bot.threadId)?.usage;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-secondary">{title}</h3>
      {children}
    </section>
  );
}

function MetricRow({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-3 text-[13px]">
      <span className="text-ink-secondary">{label}</span>
      <span className="min-w-0 text-right tabular-nums text-ink" title={detail}>{value}</span>
    </div>
  );
}

type ContextShare = ReturnType<typeof contextShare>;

/** How full the conversation is, in words: Simple mode's reading of the
 * same share Advanced gives as a number. A share without a window has no
 * fullness to name. */
/** "12k of 200k", or "12k" when the window is not known. */
function contextSize(share: NonNullable<ContextShare>): string {
  return share.window
    ? t("chat.usage.contextSizeOf", { tokens: formatTokens(share.tokens), window: formatTokens(share.window) })
    : formatTokens(share.tokens);
}

function contextLevel(share: ContextShare): string {
  if (!share || share.percent === undefined) return t("chat.usage.contextLevel.unknown");
  if (share.tone === "danger") return t("chat.usage.contextLevel.nearlyFull");
  if (share.tone === "warning") return t("chat.usage.contextLevel.filling");
  return t("chat.usage.contextLevel.roomy");
}

/** The context ring: a small circle filled as far as the conversation's
 * context is. Drawn in both modes; the number beside it is Advanced only. */
function ContextRing({ share }: { share: ContextShare }) {
  const radius = 5.5;
  const length = 2 * Math.PI * radius;
  // Something in the context always shows as a sliver, never an empty ring.
  const filled = share?.percent !== undefined ? Math.max(0.03, Math.min(100, share.percent) / 100) : 0;
  const tone = share?.tone === "danger" ? "text-danger" : share?.tone === "warning" ? "text-warning" : "text-success";
  return (
    <svg data-context-ring width={14} height={14} viewBox="0 0 14 14" aria-hidden className={cn("shrink-0 -rotate-90", tone)}>
      <circle cx={7} cy={7} r={radius} fill="none" strokeWidth={2} className="stroke-hairline" />
      {filled > 0 && <circle cx={7} cy={7} r={radius} fill="none" strokeWidth={2} stroke="currentColor" strokeLinecap="round" strokeDasharray={`${filled * length} ${length}`} />}
    </svg>
  );
}

export function ContextOccupancy({ usage, numbers }: { usage: TaskUsage | undefined; numbers: boolean }) {
  const share = usage ? contextShare(usage) : null;
  if (!usage || usage.turns === 0 && usage.input + usage.output === 0) {
    return <p className="text-[13px] leading-relaxed text-ink-secondary">{t("chat.usage.details.noTelemetry")}</p>;
  }
  if (!share) {
    return <p className="text-[13px] leading-relaxed text-ink-secondary">{t("chat.usage.details.contextUnavailable")}</p>;
  }
  const tone = share.tone === "danger" ? "text-danger" : share.tone === "warning" ? "text-warning" : "text-ink";
  return (
    <div className="flex flex-col gap-2">
      {numbers ? <div className="flex items-baseline justify-between gap-3">
        <span className={cn("text-[15px] font-semibold tabular-nums", tone)}>{share.percentText !== undefined ? `${share.percentText}%` : contextChip(usage)}</span>
        <span className="text-[12px] text-ink-secondary">{share.percentText !== undefined ? t("chat.usage.contextUsed", { percent: share.percentText }) : contextDetail(usage)}</span>
      </div> : <div className="flex items-baseline justify-between gap-3">
        <span className={cn("text-[14px] font-semibold", tone)}>{contextLevel(share)}</span>
        {/* the level alone over a near-empty bar says nothing: the size too */}
        <span className="text-[12px] tabular-nums text-ink-secondary" data-context-size>{contextSize(share)}</span>
      </div>}
      {share.window && share.percent !== undefined && (
        <div className="h-1.5 overflow-hidden rounded-full bg-inset" role="meter" aria-label={t("chat.usage.details.contextOccupancy")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.max(0, share.percent))}>
          <div className={cn("h-full rounded-full", share.tone === "danger" ? "bg-danger" : share.tone === "warning" ? "bg-warning" : "bg-success")} style={{ width: `${Math.min(100, Math.max(0, share.percent))}%` }} />
        </div>
      )}
      <p className="text-[12px] leading-relaxed text-ink-secondary">{t("chat.usage.contextUsedNote")}</p>
    </div>
  );
}

export function Ledger({ usage, instances, bot }: { usage: TaskUsage | undefined; instances: AppState["instances"]; bot: Bot }) {
  if (!usage || usage.turns === 0 && usage.input + usage.output === 0) {
    return <p className="text-[13px] leading-relaxed text-ink-secondary">{t("chat.usage.details.noLedger")}</p>;
  }
  const billing = instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId)?.snapshot.billing;
  const last = lastTurnDetail(usage);
  return (
    <div className="flex flex-col gap-1.5">
      <MetricRow label={t("usage.colTurns")} value={String(usage.turns)} />
      <MetricRow label={tokensColumnLabel(usage)} value={formatUsageTokens(usage)} detail={usageDetail(usage)} />
      <MetricRow label={t("usage.colCost")} value={hasFiniteCost(usage.costUsd) ? `${formatUsd(usage.costUsd)} ${costCaption(billing)}` : "—"} />
      {last && <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{last}</p>}
      <p className="text-[12px] leading-relaxed text-ink-secondary">{t("chat.usage.details.ledgerNote")}</p>
    </div>
  );
}

export function AccountAllowance({ instanceId, instanceName, open, engineSignedIn = false }: {
  instanceId: string | undefined;
  instanceName: string;
  open: boolean;
  /** The engine itself reports a working sign-in (chats run). A sign-in
   * failure of the allowance check is then about that check alone, not an
   * action to take (P7). */
  engineSignedIn?: boolean;
}) {
  const { report, loading, error, now, load } = usePlanUsageReport({ enabled: open });
  const provider = planProviderForInstance(report, instanceId);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <p className="min-w-0 truncate text-[12px] text-ink-secondary">{instanceName || instanceId || t("chat.usage.details.unknownAccount")}</p>
        <button type="button" onClick={() => void load(true)} disabled={loading || !open} aria-label={t("planUsage.refresh")} title={t("planUsage.refresh")} className="rounded-md p-2 text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-50 min-h-11 min-w-11 flex items-center justify-center">
          {loading ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
        </button>
      </div>
      {loading && !report && <p role="status" className="text-[13px] text-ink-secondary">{t("planUsage.loading")}</p>}
      {report?.refreshing && <p role="status" className="text-[12px] text-ink-secondary">{t("accountUsage.refreshing")}</p>}
      {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
      {!loading && report && !provider && <p className="text-[13px] leading-relaxed text-ink-secondary">{t("chat.usage.details.allowanceUnavailable")}</p>}
      {provider?.reporting ? <AccountReportingView reporting={provider.reporting} now={now} /> : provider?.ok ? (
        <LegacyProviderWindows provider={provider} now={now} />
      ) : provider?.errorKind === "sign-in" && engineSignedIn ? (
        <p className="text-[13px] leading-relaxed text-ink-secondary" data-allowance-check-refused>{t("chat.usage.details.allowanceCheckRefused", { name: instanceName || provider.name })}</p>
      ) : provider ? (
        <p className="text-[13px] text-danger">{provider.error || t("chat.usage.details.allowanceUnavailable")}</p>
      ) : null}
    </div>
  );
}

/** The conversation's context, its ledger and the account's allowance: the
 * usage dialog's body, and the right panel's Details tab reads it too. */
export function ChatUsageSections({ bot, instances, open = true }: {
  bot: Bot;
  instances: AppState["instances"];
  /** The allowance loads only while shown. */
  open?: boolean;
}) {
  const advanced = useAdvancedMode();
  const usage = taskUsageForThread(bot);
  const instanceId = bot.modelSelection.instanceId;
  const instance = instances.find((candidate) => candidate.instanceId === instanceId);
  const instanceName = instance?.displayName ?? instanceId;
  return (
    <div className="flex flex-col gap-5">
      {/* The context meter shows in both modes; its numbers and the token
          ledger are diagnostics, Advanced only. */}
      <Section title={t("chat.usage.details.contextOccupancy")}>
        <ContextOccupancy usage={usage} numbers={advanced} />
      </Section>
      {advanced && <Section title={t("chat.usage.details.ledger")}>
        <Ledger usage={usage} instances={instances} bot={bot} />
      </Section>}
      <Section title={t("chat.usage.details.allowance")}>
        <AccountAllowance instanceId={instanceId} instanceName={instanceName} open={open} engineSignedIn={instance?.snapshot.authenticated === true} />
      </Section>
    </div>
  );
}

export function ChatUsageDetailsDialog({
  open,
  bot,
  instances,
  onClose,
}: {
  open: boolean;
  bot: Bot;
  instances: AppState["instances"];
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalDialog(dialogRef, onClose);
  const advanced = useAdvancedMode();

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-end justify-center bg-black/40 p-3 sm:items-center" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="chat-usage-details-title"
        tabIndex={-1}
        className="max-h-[min(85vh,40rem)] w-full max-w-[28rem] overflow-y-auto rounded-2xl border border-hairline/50 bg-panel p-4 shadow-2xl outline-none"
      >
        <div className="mb-3 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id="chat-usage-details-title" className="text-[15px] font-semibold text-ink">{t(advanced ? "chat.usage.details.title" : "chat.usage.details.titleSimple")}</h2>
            <p className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">{t(advanced ? "chat.usage.details.subtitle" : "chat.usage.details.subtitleSimpleContext")}</p>
          </div>
          <button type="button" onClick={onClose} aria-label={t("common.close")} className="rounded-md p-2 text-ink-secondary hover:bg-control hover:text-ink min-h-11 min-w-11 flex items-center justify-center shrink-0">
            <X size={16} />
          </button>
        </div>
        <ChatUsageSections bot={bot} instances={instances} open={open} />
      </div>
    </div>,
    document.body,
  );
}

export function ChatUsageEntry({ bot, instances, compact: ring = false, onOpenDetails }: {
  bot: Bot;
  instances: AppState["instances"];
  /** Where the ring leads instead of the usage dialog: the Details tab. */
  onOpenDetails?: () => void;
  /** Only the context ring, as a round chip by the message box (UI-12); the
   * level and figures ride the tooltip and the details it opens. */
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const advanced = useAdvancedMode();
  const usage = taskUsageForThread(bot);
  const share = usage ? contextShare(usage) : null;
  const hasUsage = Boolean(usage && (usage.turns > 0 || usage.input + usage.output > 0));
  const compact = share?.percentText !== undefined
    ? t("chat.usage.contextShort", { value: `${share.percentText}%` })
    : share
      ? contextChip(usage!)
      : hasUsage
        ? t("chat.usage.menu")
        : t(advanced ? "chat.usage.details.title" : "chat.usage.details.titleSimple");
  const tone = share?.tone === "danger" ? "text-danger border-danger/30" : share?.tone === "warning" ? "text-warning border-warning/30" : "text-ink-secondary border-hairline/40 hover:text-ink";
  const labelText = advanced && share ? compact : t("chat.usage.menu");
  const level = contextLevel(share);

  if (ring) {
    const figure = advanced && share?.percentText !== undefined ? t("chat.usage.contextUsed", { percent: share.percentText }) : level;
    // The ring opens the right panel's Details tab, where the context sits
    // with its actions and the usage (UI-16).
    return (
      <>
        <button
          type="button"
          data-testid="chat-usage-entry"
          data-context-chip
          onClick={() => (onOpenDetails ? onOpenDetails() : setOpen(true))}
          className="flex size-8 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-control hover:text-ink"
          title={figure}
          aria-label={t("chat.composer.context", { level: figure })}
        >
          <ContextRing share={share} />
        </button>
        {open && <ChatUsageDetailsDialog open={open} bot={bot} instances={instances} onClose={() => setOpen(false)} />}
      </>
    );
  }
  return (
    <>
      <button
        type="button"
        data-testid="chat-usage-entry"
        onClick={() => setOpen(true)}
        className={cn("flex min-h-11 items-center gap-1.5 rounded-full border bg-raised/60 px-3 text-[12px] hover:bg-raised", advanced ? tone : "text-ink-secondary border-hairline/40 hover:text-ink")}
        title={advanced ? t("chat.usage.details.title") : level}
        aria-label={t(advanced ? "chat.usage.details.openAria" : "chat.usage.details.openAriaSimple")}
      >
        <ContextRing share={share} />
        <span className="tabular-nums">{labelText}</span>
        {!advanced && <span className="sr-only">{level}</span>}
      </button>
      {open && <ChatUsageDetailsDialog open={open} bot={bot} instances={instances} onClose={() => setOpen(false)} />}
    </>
  );
}
