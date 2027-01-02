import { approvalCardOutcome } from "../ApprovalCard";
import { type Bot, type InstanceInfo, type Message } from "@/state/store";
import { internalMessageLine } from "@/lib/internal-message";
import { peerLine } from "@/lib/peer-message";
import { lastNonReceipt } from "@/lib/receipts";
import { activityPreview, botEngine } from "@/lib/failed-turn";
import { failedTurnCause } from "../../../shared/failed-turn";
import { isStoppedTurnName } from "../../../shared/client-cancel";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { BOT_CHATS_SECTION_ID, BOTS_SECTION_ID, CHANNELS_SECTION_ID, PINNED_SECTION_ID, sidebarConnectorPreview, sidebarSectionLabel } from "@/lib/sidebar-layout";
import { citationPreviewText } from "@/lib/citations";
import { plainPreviewText } from "@/lib/plain-preview";
import { isClientCancellation } from "../../../shared/client-cancel";

/** Vertical centre of the macOS traffic lights, in CSS px from the window
 * top: electron/window-chrome.mjs sets trafficLightPosition.y = 16 and the
 * buttons are 14px tall. The sidebar's top row is twice this tall so its
 * centred controls sit on the lights' line. */
export const MAC_TRAFFIC_LIGHT_CENTER_Y = 23;

const SECTION_LABEL_KEYS: Record<string, LocaleKey> = {
  [PINNED_SECTION_ID]: "sidebar.section.pinned",
  [CHANNELS_SECTION_ID]: "sidebar.section.channels",
  [BOT_CHATS_SECTION_ID]: "sidebar.section.botChats",
  [BOTS_SECTION_ID]: "sidebar.section.bots",
};

/** The four built-in section names come from the catalog; a section someone
 * named themselves is their text and stays exactly as typed. */
export function sectionLabel(id: string): string {
  const key = SECTION_LABEL_KEYS[id];
  return key ? t(key) : sidebarSectionLabel(id);
}

/** `visible` is the bot's visible branch (visibleMessages), which the row
 * already works out once per transcript. */
export function preview(bot: Bot, visible: Message[], instances: InstanceInfo[]): string {
  if (bot.activity === "waiting-on-you") return t("sidebar.preview.waiting");
  if (bot.waitingForTeammates) return t("sidebar.preview.waitingOnTeammate");
  if (bot.busy) return t("sidebar.preview.working");
  // the visible branch's tail — bot.messages holds every fork, so its last
  // entry can belong to a version the user switched away from — read past
  // the harness's receipts (digest, compaction) and the turn's plain tool
  // steps and notices to the reply a person reads (QW-7)
  // a failed turn is not what the conversation says: the row keeps the last
  // real message and marks the failure with its warning dot (M7)
  const last = lastNonReceipt(visible.filter((message) => !plainStep(message) && !failedTurnRow(message)));
  if (!last) return "";
  // a settled approval card says what happened, as the card itself does;
  // its title is the question it asked, which nobody is waiting on now
  if (last.kind === "options" && last.card) {
    return (last.card.requestId && last.card.tool && !last.card.questionRequest && approvalCardOutcome(last.card)) || last.card.title;
  }
  // a failed turn reads as the chat row says it, never "error: …"
  if (last.kind === "activity" && last.tool) return activityPreview(last.tool, botEngine(bot, instances), last.dataResult);
  if (last.kind === "screen") return t("sidebar.preview.screenFrame");
  if (last.kind === "connector" && last.connector) return sidebarConnectorPreview(last.connector, t);
  // one line of what the reply says, never the Markdown that draws it
  // (`**[repo](https://…)**` reads as "repo")
  const internal = internalMessageLine(last);
  if (internal) return internal;
  const peer = peerLine(last);
  if (peer) return `${peer.name}: ${plainPreviewText(peer.body)}`;
  if (last.role !== "user" && isClientCancellation(last.text ?? "")) return t("chat.turnStopped");
  return plainPreviewText(citationPreviewText(last.text ?? ""));
}

/** A failed turn's row ("error: …"), a client abort excepted: that is a stop. */
function failedTurnRow(message: Message): boolean {
  if (message.kind !== "activity" || !message.tool) return false;
  const cause = failedTurnCause(message.tool.name);
  return cause !== null && !isClientCancellation(cause);
}

/** What the warning dot says when the conversation last ended on a failed
 * turn (the chat row's plain line), or null when it did not. */
export function lastTurnFailure(bot: Bot, visible: Message[], instances: InstanceInfo[]): string | null {
  const last = lastNonReceipt(visible.filter((message) => !plainStep(message)));
  if (!last || !failedTurnRow(last) || !last.tool) return null;
  return t("sidebar.preview.failed", { reason: activityPreview(last.tool, botEngine(bot, instances)) });
}

/** A tool step that went through, or a notice: the chat's working detail,
 * not a line the conversation ends on. A failed or stopped turn and a data
 * result still say what happened. */
function plainStep(message: Message): boolean {
  if (message.kind !== "activity" || !message.tool || message.dataResult) return false;
  return failedTurnCause(message.tool.name) === null && !isStoppedTurnName(message.tool.name);
}

export interface MenuState {
  botId: string;
  x: number;
  y: number;
}

/** The same point the bot row's context menu and "more" button already use. */
export function openBotContextMenu(onMenu: (menu: MenuState) => void, botId: string, event: React.MouseEvent) {
  event.preventDefault();
  onMenu({ botId, x: event.clientX, y: event.clientY });
}
