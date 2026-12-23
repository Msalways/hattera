// Opening an app link the server handed over (shared/app-paths.ts): a
// conversation, the routines calendar, or a spot in Settings (a link ending
// in `#spot`, brought into view once its section draws it). Needs you items
// and a failed turn's next step both open theirs here.
import { dropAddressSpot, navigate } from "@/lib/router/history";
import { parseRoute } from "@/lib/router/routes";
import { requestSettingsSpot, splitSpot } from "@/lib/settings-spot";

/** Ask for the spot an app link names, if it opens Settings and names one.
 * The one way a link's spot is asked for, whether the link was clicked in
 * the app (openAppLink) or is the address itself (use-route-sync.ts). */
export function requestLinkSpot(link: string): void {
  const { path, spot } = splitSpot(link);
  if (spot && new URL(path, window.location.origin).searchParams.has("settings")) requestSettingsSpot(spot);
}

export function openAppLink(link: string): void {
  const { path } = splitSpot(link);
  const url = new URL(path, window.location.origin);
  const route = parseRoute(url.pathname, url.search);
  if (!route) return;
  dropAddressSpot();
  requestLinkSpot(link);
  navigate(route);
}
