// C11: the message box rides above a phone's on-screen keyboard.
//
// Chromium on Android honours the viewport's `interactive-widget=
// resizes-content` (index.html): the keyboard shrinks the layout viewport,
// the app's full-height shell shrinks with it, and the docked message box
// stays above the keys. iOS Safari ignores that key and lays the keyboard
// over the page instead, so only the visual viewport shrinks. There the
// part of the layout viewport the keyboard covers is published as
// `--keyboard-inset`, which the app shell pads its bottom by (styles.css,
// `[data-app-shell]`). Where the keyboard resizes the page, the two
// viewports agree and the inset stays 0, so nothing is counted twice.

/** Pixels of the layout viewport hidden under the on-screen keyboard. */
export function keyboardInset(layoutHeight: number, visual: { height: number; offsetTop: number } | null | undefined): number {
  if (!visual) return 0;
  const hidden = layoutHeight - visual.height - visual.offsetTop;
  // Sub-pixel rounding and a scrolled toolbar are not a keyboard.
  return hidden > 1 ? Math.round(hidden) : 0;
}

/** Keeps `--keyboard-inset` on the document current; returns the cleanup. */
export function trackKeyboardInset(win: Window = window): () => void {
  const visual = win.visualViewport;
  if (!visual) return () => {};
  const root = win.document.documentElement;
  const update = () => root.style.setProperty("--keyboard-inset", `${keyboardInset(win.innerHeight, visual)}px`);
  update();
  visual.addEventListener("resize", update);
  visual.addEventListener("scroll", update);
  return () => {
    visual.removeEventListener("resize", update);
    visual.removeEventListener("scroll", update);
    root.style.removeProperty("--keyboard-inset");
  };
}
