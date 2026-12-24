// The one place that touches the browser's History API for app routes, so
// the router can be swapped for a library later without touching callers
// (rnd/spikes/s-ui-1-router.md).
import { formatRoute, parseRoute, SETTINGS_PARAM, type Route } from "./routes";
import { PANEL_PARAM } from "@/lib/right-panel";

/** The route the address bar shows, or null for a path outside the table. */
export function readRoute(): Route | null {
  return parseRoute(window.location.pathname, window.location.search);
}

/** Show a route in the address bar. Query parameters that are not the
 * router's (one-shot desktop requests read by their own components, such as
 * ?desktop-settings= or ?share-computer=) and the hash are kept: their
 * readers remove them once used. A hash that names a spot in Settings goes
 * when the address moves to another section or closes Settings. */
export function writeRoute(route: Route, mode: "push" | "replace"): void {
  const target = new URL(formatRoute(route), window.location.origin);
  const kept = new URLSearchParams(window.location.search);
  kept.delete(SETTINGS_PARAM);
  kept.delete(PANEL_PARAM);
  for (const [key, value] of kept) target.searchParams.append(key, value);
  const from = readRoute()?.settings;
  const hash = from && from !== route.settings ? "" : window.location.hash;
  const url = `${target.pathname}${target.search}${hash}`;
  if (mode === "push") window.history.pushState(null, "", url);
  else window.history.replaceState(null, "", url);
}

/** The address as an app link, with the spot in Settings its hash names. */
export const addressLink = (): string => `${window.location.pathname}${window.location.search}${window.location.hash}`;

/** Forget the spot the address names: another one was opened from inside
 * the app, and a reload must not go back to the old one. */
export function dropAddressSpot(): void {
  if (readRoute()?.settings && window.location.hash) window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
}

/** Back and forward. */
export function onHistoryMove(listener: () => void): () => void {
  window.addEventListener("popstate", listener);
  return () => window.removeEventListener("popstate", listener);
}

type NavigateListener = (route: Route) => void;
const navigateListeners = new Set<NavigateListener>();

/** Open a route from inside the app (a chat link, a notification click).
 * The router resolves it against what this window knows, opens what it
 * finds, and records the result as a new history entry. */
export function navigate(route: Route): void {
  for (const listener of navigateListeners) listener(route);
}

export function onNavigate(listener: NavigateListener): () => void {
  navigateListeners.add(listener);
  return () => navigateListeners.delete(listener);
}
