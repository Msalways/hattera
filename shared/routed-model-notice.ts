// The note a conversation gets when model routing picks its model at the
// first message (A6). The server writes it as a status row so phones and the
// conversation's history say which model ran; the desktop app shows the same
// fact on the model chip ("Auto · model", with this sentence as its tooltip),
// so its transcript leaves the row out instead of saying it twice (M11).

const MARK = ", picked by model routing for ";

/** The stored activity name for a routed pick. */
export function routedModelNoticeName(model: string, botName: string): string {
  return `notice: This conversation runs on ${model}${MARK}${botName}. Switch it for this conversation in the model menu.`;
}

/** Whether an activity name is that note. */
export function isRoutedModelNotice(name: string): boolean {
  return name.startsWith("notice: This conversation runs on ") && name.includes(MARK);
}
