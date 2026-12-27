import { readOutsideMessage } from "../../shared/outside-data";

export interface WebhookMessageView {
  task: string;
  payload?: string;
}

/** Convert the model-safe webhook prompt into the smaller view shown in chat.
 * The stored message stays untouched, preserving the trust boundary for model
 * context and follow-up turns. */
export function webhookMessageView(text: string): WebhookMessageView | null {
  const read = readOutsideMessage(text);
  return read && { task: read.task, payload: read.payload };
}
