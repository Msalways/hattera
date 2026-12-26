// A spot in Settings that a link asked for (shared/app-paths.ts settingsPath:
// the part after `#`), such as one engine's permission check or one model in
// the pool. Opening the link opens Settings on its section; the section's
// views load their data on their own, so the spot is held here until a view
// that renders it has drawn it, which then brings it into view once.
import { useEffect, useSyncExternalStore } from "react";

let pending: string | null = null;
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

function setPending(id: string | null): void {
  pending = id;
  for (const listener of listeners) listener();
}

/** Ask for a spot to be brought into view when it is drawn. */
export function requestSettingsSpot(id: string): void {
  setPending(id);
}

/** The spot still asked for, for a view that keeps part of its list folded:
 * it opens that part so the spot is drawn. */
export function useAskedSpot(): string | null {
  return useSyncExternalStore(subscribe, () => pending, () => null);
}

/** The route part and the spot of an app link: "/?settings=routing#x" is
 * "/?settings=routing" and "x". */
export function splitSpot(link: string): { path: string; spot: string | null } {
  const at = link.indexOf("#");
  if (at < 0) return { path: link, spot: null };
  const raw = link.slice(at + 1);
  let spot: string | null = null;
  try {
    spot = decodeURIComponent(raw) || null;
  } catch {
    spot = null;
  }
  return { path: link.slice(0, at), spot };
}

/** How long a spot stays marked once brought into view. */
export const SETTINGS_SPOT_MARK_MS = 4_000;

/** In a view that draws spots: once `drawn` (its data is on screen), bring
 * the asked-for spot into view if this view drew it, and mark it with
 * `data-settings-spot` for a few seconds so it stands out. */
export function useSettingsSpot(drawn: boolean): void {
  const asked = useAskedSpot();
  useEffect(() => {
    if (!drawn || !asked) return;
    const element = document.getElementById(asked);
    if (!element) return;
    setPending(null);
    element.setAttribute("data-settings-spot", "");
    element.scrollIntoView?.({ block: "center", behavior: "smooth" });
    // Not undone with the effect: the spot is consumed above, which runs
    // this effect's cleanup at once.
    window.setTimeout(() => element.removeAttribute("data-settings-spot"), SETTINGS_SPOT_MARK_MS);
  }, [drawn, asked]);
}
