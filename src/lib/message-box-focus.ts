// C2: the open chat's message box is where keyboard focus lives. An overlay
// (the command palette, the New chat picker, the welcome flow, a tour card)
// that closes unmounts the element that held focus, and the browser drops
// focus to the page body, so the person had to click the box before typing.
// Overlays hand focus back here when they close.
import { useEffect } from "react";

/** Marks the composer's textarea. */
export const MESSAGE_BOX_ATTRIBUTE = "data-message-box";

/** Touch screens keep focus where it is: focusing pops the on-screen keyboard. */
function touchScreen(win: Window): boolean {
  return Boolean(win.matchMedia?.("(hover: none) and (pointer: coarse)").matches);
}

/** Focus the open chat's message box now, caret at the end (not on touch screens). */
export function focusMessageBox(win: Window = window): void {
  if (touchScreen(win)) return;
  const box = win.document.querySelector<HTMLTextAreaElement>(`textarea[${MESSAGE_BOX_ATTRIBUTE}]:not(:disabled)`);
  if (!box) return;
  box.focus();
  box.setSelectionRange(box.value.length, box.value.length);
}

/**
 * Focus the open chat's message box, caret at the end, when focus has
 * fallen to the page. Anything that already holds focus (another dialog that
 * opened, a field the person clicked) keeps it. Runs a frame later, so a chat
 * the closing overlay just opened has mounted its box by then.
 */
export function returnFocusToMessageBox(win: Window = window): void {
  win.requestAnimationFrame(() => {
    const doc = win.document;
    const active = doc.activeElement;
    if (active && active !== doc.body && active !== doc.documentElement) return;
    focusMessageBox(win);
  });
}

/** While `open`, an overlay gives focus back to the message box when it closes or unmounts. */
export function useReturnFocusToMessageBox(open = true): void {
  useEffect(() => {
    if (!open) return;
    return () => returnFocusToMessageBox();
  }, [open]);
}
