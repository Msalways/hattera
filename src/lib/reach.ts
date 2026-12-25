// What a yes covers and how long it lasts, in the reader's language: the
// same words on the approval card's buttons and in Settings, Activity.
import type { DecisionReach } from "../../shared/lasting-allow";
import { t } from "./i18n";

export function coversText(covers: DecisionReach["covers"]): string {
  switch (covers.kind) {
    case "action": return t("approval.covers.action");
    case "tool": return t("approval.covers.tool", { tool: covers.tool });
    case "command-prefix": return t("approval.covers.commandPrefix", { prefix: covers.prefix });
    case "site": return t("approval.covers.site", { host: covers.host });
    case "folder-edits": return t(covers.visibleOnly ? "approval.covers.visibleFolderEdits" : "approval.covers.folderEdits", { folder: covers.folder });
    case "agent": return covers.label ?? t("approval.covers.agent");
    case "command": return t("approval.covers.command");
    case "proposal": return t("approval.covers.proposal");
  }
}

export function lastsText(lasts: DecisionReach["lasts"]): string {
  return t(`approval.lasts.${lasts}`);
}
