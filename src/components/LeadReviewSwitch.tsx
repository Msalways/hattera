// SV-12: "Let the lead review risky requests" for a room, and "Let the Chief
// of Staff review risky requests" for one bot's own chats. On unless turned
// off; only an admin sees it. The room's or bot's live frame carries the new
// value back. The rules are the server's (server/lead-review).
import { useState } from "react";

import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { botRoutes } from "../../shared/api/bots";
import { roomRoutes } from "../../shared/api/rooms";
import { Switch } from "./SettingsPrimitives";

export function LeadReviewSwitch({ kind, id, on }: { kind: "room" | "bot"; id: string; on: boolean }) {
  const ownerOrAdmin = useOwnerOrAdmin();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  if (ownerOrAdmin !== true) return null;
  const title = kind === "room" ? t("leadReview.roomToggle") : t("leadReview.botToggle");
  const toggle = async () => {
    setSaving(true);
    setError("");
    try {
      if (kind === "room") await request(roomRoutes.setLeadReview, { params: { groupId: id }, body: { on: !on } });
      else await request(botRoutes.setLeadReview, { params: { botId: id }, body: { on: !on } });
    } catch (cause) {
      setError(t("leadReview.saveError", { error: cause instanceof Error ? cause.message : String(cause) }));
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="flex items-start justify-between gap-4 rounded-xl bg-card p-4">
      <div>
        <div className="text-[14px] font-medium text-ink">{title}</div>
        <div className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">
          {kind === "room" ? t("leadReview.roomToggleHelp") : t("leadReview.botToggleHelp")}
        </div>
        {error && <div role="alert" className="mt-1 text-[12px] text-danger">{error}</div>}
      </div>
      <Switch checked={on} disabled={saving} aria-label={title} onClick={() => void toggle()} />
    </div>
  );
}
