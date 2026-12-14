import { ShieldAlert } from "lucide-react";
import { approvalModeFor, type ApprovalMode } from "../../../shared/approval-mode";
import { t } from "@/lib/i18n";
import { previousModeFor } from "@/lib/previous-mode";
import { useInstances } from "@/state/resources";
import { useStoreActions } from "@/state/app-store";
import type { Bot } from "@/state/store";
import { approvalModeOptions, approvalModeOptionsFor } from "../ApprovalModeSelector";
import { useDesktopCapabilities } from "../DesktopCapabilities";

/** Pinned under the header while a conversation runs in Full access (UI-12):
 * what that means, in one line, and one button back to the mode it had
 * before. Amber from the skin's warning tokens; no glow. Without
 * `onSwitchBack` (a remote client, a bot that cannot change mode now) the
 * words stay and the button does not. */
export function FullAccessBanner({ botName, previous, onSwitchBack, disabledReason }: {
  botName: string;
  previous: ApprovalMode;
  onSwitchBack?: (mode: ApprovalMode) => void;
  /** Why Switch back waits, when it does (Custom needs the bot idle). */
  disabledReason?: string;
}) {
  const label = approvalModeOptions().find((option) => option.mode === previous)?.label ?? previous;
  return (
    <div className="w-full px-3 sm:px-5">
      {/* An opaque ground under the tint: the transcript scrolls under the header. */}
      <div className="mb-2 rounded-lg bg-panel">
      <div
        role="status"
        data-full-access-banner
        className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-warning/35 bg-warning/10 px-3 py-2 text-[12.5px] text-ink"
      >
        <ShieldAlert size={14} aria-hidden="true" className="shrink-0 text-warning" />
        <span className="min-w-0 flex-1">{t("chat.fullAccess.banner", { name: botName })}</span>
        {onSwitchBack && (
          <button
            type="button"
            disabled={Boolean(disabledReason)}
            title={disabledReason}
            onClick={() => onSwitchBack(previous)}
            className="shrink-0 rounded-md border border-warning/40 px-2.5 py-1 text-[12.5px] font-medium text-ink hover:bg-warning/15 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t("chat.fullAccess.switchBack", { mode: label })}
          </button>
        )}
      </div>
      </div>
    </div>
  );
}

/** The banner for one bot conversation: shown only while its mode is Full
 * access, restoring the mode it had before (or Ask) through the same task
 * patch the composer's mode chip sends. */
export function ChatFullAccessBanner({ bot }: { bot: Bot }) {
  const instances = useInstances();
  const { dispatch } = useStoreActions();
  const { capabilities } = useDesktopCapabilities();
  if (approvalModeFor(bot) !== "full") return null;
  const remoteClient = window.ogb?.remoteClient?.active === true;
  const driverKind = instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId)?.driverKind ?? "";
  const trusted = Boolean(!remoteClient && window.ogb?.approvals && capabilities.host.packaged);
  const offered = approvalModeOptionsFor(driverKind, trusted).map((option) => option.mode);
  const previous = previousModeFor(bot.threadId, offered);
  // Custom is the trusted desktop grant: it waits for the bot to be idle.
  const waits = previous === "custom" && bot.busy;
  return (
    <FullAccessBanner
      botName={bot.name}
      previous={previous}
      disabledReason={waits ? t("chat.fullAccess.switchBackBusy", { name: bot.name }) : undefined}
      onSwitchBack={remoteClient ? undefined : (mode) => dispatch({ type: "updateTask", botId: bot.id, threadId: bot.threadId, patch: { approvalMode: mode } })}
    />
  );
}
