import { t } from "@/lib/i18n";

/** A server failure shown in a form says what to do next: when the message
 * does not already suggest trying again, a short retry hint follows it. */
export function withRetryHint(message: string): string {
  const text = message.trim();
  if (/\b(try again|retry)\b/i.test(text)) return /[.!?]$/.test(text) ? text : `${text}.`;
  const hint = t("team.retryHint");
  return text ? `${text.replace(/[.!?]+$/, "")}. ${hint}` : hint;
}
