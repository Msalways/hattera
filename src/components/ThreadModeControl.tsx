// The permission mode of one bot conversation: the chip by the message box
// (UI-12) and the list in the right panel's Details tab (UI-16) are this one
// control, so both change the thread's mode by the same rules and warnings.
import { useState } from "react";
import type { Bot } from "@/state/store";
import { useAppSelector, useStoreActions } from "@/state/app-store";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { rememberModeBeforeFull } from "@/lib/previous-mode";
import { approvalModeFor, type ApprovalMode } from "../../shared/approval-mode";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { ApprovalModeSelector } from "./ApprovalModeSelector";
import { CommandAllowlistDialog } from "./CommandAllowlistDialog";
import { FullAccessWarning } from "./FullAccessWarning";
import { LocalComputerAutoWarning } from "./LocalComputerAutoWarning";

export function ThreadModeControl({ bot, menuDirection = "up", wide = false }: {
  bot: Bot;
  menuDirection?: "up" | "down";
  wide?: boolean;
}) {
  const { dispatch } = useStoreActions();
  const engine = useAppSelector((state) => state.instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId));
  const ownerOrAdmin = useOwnerOrAdmin();
  const { capabilities } = useDesktopCapabilities();
  const remoteClient = window.ogb?.remoteClient?.active === true;
  const trustedThreadAccess = Boolean(!remoteClient && window.ogb?.approvals && capabilities.host.packaged);
  const [warning, setWarning] = useState<{ mode: "auto" | "full"; botId: string; threadId: string } | null>(null);
  const [allowlistTarget, setAllowlistTarget] = useState<{ botId: string; botName: string; threadId: string } | null>(null);
  if (!engine || remoteClient) return null;

  const select = (mode: ApprovalMode) => {
    if (mode === approvalModeFor(bot)) return;
    // Full and Custom are the trusted desktop grant and wait for the bot to
    // be idle; Ask, Edits and Auto reach the running turn (or apply after
    // this step) and say which in the notice under the composer.
    if (bot.busy && (mode === "full" || mode === "custom")) return;
    if ((mode === "full" || mode === "custom") && !trustedThreadAccess) return;
    if (mode === "full") {
      // Full access offers "Switch back to <this mode>" in its banner (UI-12).
      rememberModeBeforeFull(bot.threadId, approvalModeFor(bot));
      setWarning({ mode, botId: bot.id, threadId: bot.threadId });
      return;
    }
    // Safe Auto still needs its dedicated warning when it can drive the host.
    if (mode === "auto" && bot.computer === "local") {
      setWarning({ mode: "auto", botId: bot.id, threadId: bot.threadId });
      return;
    }
    dispatch({ type: "updateTask", botId: bot.id, threadId: bot.threadId, patch: { approvalMode: mode } });
  };

  return (
    <>
      <ApprovalModeSelector
        approvalMode={bot.approvalMode}
        autoApprove={bot.autoApprove}
        providerName={engine.displayName}
        botName={bot.name}
        driverKind={engine.driverKind}
        onSelect={select}
        menuDirection={menuDirection}
        wide={wide}
        busy={Boolean(bot.busy)}
        trustedModesAvailable={trustedThreadAccess}
        onManageCommandAllowlist={ownerOrAdmin === true ? () => setAllowlistTarget({ botId: bot.id, botName: bot.name, threadId: bot.threadId }) : undefined}
      />
      {allowlistTarget && <CommandAllowlistDialog
        key={`${allowlistTarget.botId}:${allowlistTarget.threadId}`}
        {...allowlistTarget}
        onClose={() => setAllowlistTarget(null)}
      />}
      <FullAccessWarning
        open={warning?.mode === "full"}
        scope="thread"
        onCancel={() => setWarning(null)}
        onConfirm={() => {
          const target = warning;
          setWarning(null);
          if (target?.mode !== "full" || !trustedThreadAccess) return;
          dispatch({ type: "updateTask", botId: target.botId, threadId: target.threadId, patch: { approvalMode: "full", confirmFullAccess: true } });
        }}
      />
      <LocalComputerAutoWarning
        open={warning?.mode === "auto"}
        onCancel={() => setWarning(null)}
        onConfirm={() => {
          if (warning?.mode === "auto") {
            dispatch({ type: "updateTask", botId: warning.botId, threadId: warning.threadId, patch: { approvalMode: "auto", acknowledgeLocalAuto: true } });
          }
          setWarning(null);
        }}
      />
    </>
  );
}
