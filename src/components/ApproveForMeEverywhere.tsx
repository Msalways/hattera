// "Approve for me everywhere" (SV-11): one switch in Settings, for the owner
// or an admin. On moves every bot and room on Ask or Auto-accept edits to
// Approve for me and makes it the level new bots and rooms start on; off
// lowers nothing. The rules are the server's (server/approve-for-me.ts); this
// shows them, asks for the local-computer warning once when something on this
// computer would move, and says what stayed where and why.
import { useCallback, useEffect, useState } from "react";

import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { errorText } from "@/lib/widen-refusal";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { approvalRoutes, type ApproveForMeEntry, type ApproveForMeStatus } from "../../shared/api/approvals";
import { LocalComputerAutoWarning } from "./LocalComputerAutoWarning";
import { Card, Switch } from "./SettingsPrimitives";

/** The lines under the switch: what moved, and each bot or room that stayed
 * with its reason. Exported for its test. */
export function approveForMeLines(status: ApproveForMeStatus): string[] {
  const kept = (entry: ApproveForMeEntry): string | null => {
    switch (entry.outcome) {
      case "no-engine": return t("settings.approveForMe.keptNoEngine", { name: entry.name });
      case "higher": return t("settings.approveForMe.keptHigher", { name: entry.name });
      case "confirming": return t("settings.approveForMe.keptConfirming", { name: entry.name });
      default: return null;
    }
  };
  const entries = [...status.bots, ...status.rooms];
  return entries.map(kept).filter((line): line is string => line !== null);
}

export function ApproveForMeEverywhere() {
  const allowed = useOwnerOrAdmin();
  const [status, setStatus] = useState<ApproveForMeStatus | null>(null);
  const [warning, setWarning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      setStatus(await request(approvalRoutes.approveForMe));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);
  useEffect(() => {
    if (allowed) void load();
  }, [allowed, load]);

  const save = async (on: boolean, acknowledgeLocalAuto = false) => {
    setSaving(true);
    setError("");
    try {
      setStatus(await request(approvalRoutes.setApproveForMe, { body: { on, ...(acknowledgeLocalAuto ? { acknowledgeLocalAuto: true } : {}) } }));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSaving(false);
    }
  };

  if (!allowed || !status) return null;
  const toggle = () => {
    if (status.on) return void save(false);
    // The local warning is confirmed once, before anything on this computer moves.
    if (status.needsLocalWarning) return setWarning(true);
    void save(true);
  };
  const lines = approveForMeLines(status);
  return (
    <Card title={t("settings.approveForMe.title")} subtitle={t("settings.approveForMe.subtitle")}>
      <div className="flex items-center justify-between gap-4">
        <span className="text-[13px] text-ink">{status.on ? t("settings.approveForMe.on") : t("settings.approveForMe.off")}</span>
        <Switch checked={status.on} disabled={saving} aria-label={t("settings.approveForMe.title")} onClick={toggle} />
      </div>
      <p className="mt-3 text-[12px] leading-relaxed text-ink-secondary">
        {status.on ? t("settings.approveForMe.offNote") : t("settings.approveForMe.onNote")}
      </p>
      {status.on && lines.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1 text-[12px] text-ink-secondary">
          {lines.map((line) => <li key={line}>{line}</li>)}
        </ul>
      )}
      {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
      <LocalComputerAutoWarning
        open={warning}
        onCancel={() => setWarning(false)}
        onConfirm={() => {
          setWarning(false);
          void save(true, true);
        }}
      />
    </Card>
  );
}
