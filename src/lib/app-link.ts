// Opening an app link the server handed over (shared/app-paths.ts): a
// conversation, the routines calendar, or a spot in Settings (a link ending
// in `#spot`, brought into view once its section draws it). Needs you items
// and a failed turn's next step both open theirs here.
import { navigate } from "@/lib/router/history";
import { parseRoute } from "@/lib/router/routes";
import { requestSettingsSpot, splitSpot } from "@/lib/settings-spot";

export function openAppLink(link: string): void {
  const { path, spot } = splitSpot(link);
  const url = new URL(path, window.location.origin);
  const route = parseRoute(url.pathname, url.search);
  if (!route) return;
  if (spot) requestSettingsSpot(spot);
  navigate(route);
}
