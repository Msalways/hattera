import { ClipboardList, Layers } from "lucide-react";

import { t } from "@/lib/i18n";
import { windowPercentText } from "@/lib/usage";
import type { Message } from "@/state/store";
import { QUIET_LINE } from "./EventLine";

/** The work digest as one quiet chip under a reply: how many tool calls the
 * turn made and how many files it changed, with the full digest text as the
 * tooltip. Shown under the same setting as tool chips (Settings → Tool
 * calls), because it is the summary of exactly those. */
export function DigestChip({ message }: { message: Message }) {
  const digest = message.digest;
  if (!digest) return null;
  const files = digest.files ? digest.files.changed.length + digest.files.added.length + digest.files.deleted.length + (digest.files.truncated ?? 0) : null;
  // Like the phone transcript, omit receipts for ordinary replies with no
  // observed work. Missing file capture does not itself imply any changes.
  if (!digest.tools.length && !digest.toolCalls && !digest.toolsDropped &&
      !files && !digest.memory.length && !digest.memoryDropped) return null;
  const tools = digest.toolCalls ?? `${digest.tools.reduce((n, tool) => n + tool.count, 0)}${digest.toolsDropped ? "+" : ""}`;
  const label = files === null
    ? t("chat.digestChipNoFiles", { tools })
    : t("chat.digestChip", { tools, files });
  return (
    <div className="flex justify-start" data-testid="digest-chip">
      <span
        title={message.text ?? t("chat.digestTitle")}
        className="ui-chip max-w-[min(480px,100%)] text-ink-secondary"
      >
        <ClipboardList size={12} />
        <span className="truncate">{label}</span>
      </span>
    </div>
  );
}

/** "Compacted: 62% to 18%. Pepper kept a summary." when the record knows
 * the window (SV-07); the plain line for records written before it did. */
export function compactionLabel(record: NonNullable<Message["compaction"]>, botName?: string): string {
  if (record.window && record.tokensAfter !== undefined) {
    const shares = { before: windowPercentText(record.tokensBefore, record.window), after: windowPercentText(record.tokensAfter, record.window) };
    return botName ? t("eventLine.compactedShare", { ...shares, name: botName }) : t("chat.compactionShare", shares);
  }
  return botName ? t("eventLine.compacted", { name: botName }) : t("chat.compactionTitle");
}

/** Context changes are visible even when ordinary tool chips are hidden:
 * one quiet line (UI-13) that opens to the summary the bot kept. */
export function CompactionChip({ message, botName }: { message: Message; botName?: string }) {
  if (!message.compaction) return null;
  return (
    <details className="group/event w-full max-w-[600px] text-[13px]" data-testid="compaction-chip">
      <summary className={QUIET_LINE}>
        <Layers size={13} aria-hidden="true" className="shrink-0" />
        <span className="min-w-0">{compactionLabel(message.compaction, botName)}</span>
      </summary>
      <div className="mb-1.5 ms-8 mt-1 text-[12px] text-ink-secondary">
        <p>{t("chat.compactionHint")}</p>
        <p className="mt-2 whitespace-pre-wrap break-words">{message.compaction.summary}</p>
      </div>
    </details>
  );
}
