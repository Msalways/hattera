import { useState } from "react";
import { APPROVAL_MODES, supportsApprovalMode, type ApprovalMode } from "../../../shared/approval-mode";
import type { RoomMemberApproval } from "../../../shared/wire";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { shallowEqual, useAppSelector, useStoreActions } from "@/state/app-store";
import type { Group } from "@/state/store";
import { useDesktopCapabilities } from "../DesktopCapabilities";
import { ApprovalModeSelector } from "../ApprovalModeSelector";
import { FullAccessWarning } from "../FullAccessWarning";
import { LocalComputerAutoWarning } from "../LocalComputerAutoWarning";
import { LeadReviewSwitch } from "../LeadReviewSwitch";

const LEVEL_LABEL: Record<ApprovalMode, LocaleKey> = {
  ask: "approvalMode.ask.label",
  edits: "approvalMode.edits.label",
  auto: "approvalMode.auto.label",
  full: "approvalMode.full.label",
  custom: "approvalMode.custom.label",
};

const MISSING: Record<NonNullable<RoomMemberApproval["stepDown"]>, ApprovalMode> = {
  "no-edits": "edits",
  "no-full": "full",
  "no-custom": "custom",
};

/** "Scout asks here: its engine has no Auto-accept edits." */
export function memberStepDownLine(name: string, member: RoomMemberApproval): string | null {
  if (!member.stepDown) return null;
  const missing = t(LEVEL_LABEL[MISSING[member.stepDown]]);
  return member.mode === "ask"
    ? t("room.approval.stepDownAsk", { botName: name, missing })
    : t("room.approval.stepDown", { botName: name, level: t(LEVEL_LABEL[member.mode]), missing });
}

type MemberFacts = { id: string; name: string; local: boolean; driverKind: string | undefined }[];

/** What the room's level control reads: its members' names, whether any of
 * them works on this computer, and each one's engine. */
function useMemberFacts(group: Group): MemberFacts {
  return useAppSelector((state) => group.memberIds.map((id) => {
    const bot = state.bots.find((candidate) => candidate.id === id);
    return {
      id,
      name: bot?.name ?? id,
      local: bot?.computer === "local",
      driverKind: bot ? state.instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId)?.driverKind : undefined,
    };
  }), (a, b) => a.length === b.length && a.every((item, index) => shallowEqual(item, b[index])));
}

/** SV-08: the room's own level, as the same labelled chip the bot message box
 * has (QW-5). Only an admin changes it; Full access and Custom need Hattera
 * on this computer and the room stopped. A change applies from the next
 * turn. `wide` is the room setup sheet's variant. */
export function RoomApprovalControl({ group, wide = false }: { group: Group; wide?: boolean }) {
  const { dispatch } = useStoreActions();
  const ownerOrAdmin = useOwnerOrAdmin();
  const { capabilities } = useDesktopCapabilities();
  const members = useMemberFacts(group);
  const [warning, setWarning] = useState<"full" | "auto" | null>(null);
  const remoteClient = window.ogb?.remoteClient?.active === true;
  if (group.dm || remoteClient || ownerOrAdmin !== true) return null;
  const trustedModesAvailable = Boolean(window.ogb?.approvals?.setRoomMode && capabilities.host.packaged);
  const current = group.approvalMode ?? null;
  const busy = group.working === true;
  // Custom is listed only where a member's engine has it.
  const availableModes = APPROVAL_MODES.filter((mode) => mode !== "custom" ||
    members.some((member) => supportsApprovalMode(member.driverKind, "custom")));
  const send = (mode: ApprovalMode | null, extra: { acknowledgeLocalAuto?: boolean; confirmFullAccess?: boolean } = {}) =>
    dispatch({ type: "setRoomApprovalMode", groupId: group.id, mode, current, ...extra });
  const select = (mode: ApprovalMode) => {
    if (mode === current) return;
    if (mode === "full") return setWarning("full");
    if (mode === "auto" && members.some((member) => member.local)) return setWarning("auto");
    send(mode);
  };
  return (
    <>
      <ApprovalModeSelector
        approvalMode={current}
        providerName={t("room.approval.scope")}
        driverKind=""
        availableModes={availableModes}
        unset={{ label: t("room.approval.unset.label"), chip: t("room.approval.unset.chip"), description: t("room.approval.unset.desc") }}
        onClear={() => current !== null && send(null)}
        question={t("room.approval.question")}
        busyText={{ locked: t("room.approval.busy"), trusted: t("room.approval.busyTrusted") }}
        onSelect={select}
        busy={busy}
        // A turn sent at Full keeps it until it ends: leaving Full waits.
        disabled={busy && current === "full"}
        trustedModesAvailable={trustedModesAvailable}
        wide={wide}
        menuDirection={wide ? "down" : "up"}
      />
      <FullAccessWarning
        open={warning === "full"}
        scope="room"
        onCancel={() => setWarning(null)}
        onConfirm={() => {
          setWarning(null);
          if (trustedModesAvailable) send("full", { confirmFullAccess: true });
        }}
      />
      <LocalComputerAutoWarning
        open={warning === "auto"}
        onCancel={() => setWarning(null)}
        onConfirm={() => {
          setWarning(null);
          send("auto", { acknowledgeLocalAuto: true });
        }}
      />
    </>
  );
}

/** The room setup sheet's section: the control, and one line per member that
 * runs lower here because its engine has no such level. */
export function RoomApprovalSection({ group }: { group: Group }) {
  const members = useMemberFacts(group);
  const lines = (group.memberApproval ?? []).flatMap((member) => {
    const line = memberStepDownLine(members.find((facts) => facts.id === member.botId)?.name ?? member.botId, member);
    return line ? [{ botId: member.botId, line }] : [];
  });
  return (
    <div className="flex flex-col gap-2">
      <RoomApprovalControl group={group} wide />
      {lines.length > 0 && (
        <ul className="flex flex-col gap-1" data-testid="room-approval-step-downs">
          {lines.map(({ botId, line }) => <li key={botId} className="text-[12px] text-ink-secondary">{line}</li>)}
        </ul>
      )}
      {!group.dm && <LeadReviewSwitch kind="room" id={group.id} on={group.leadReview !== false} />}
    </div>
  );
}
