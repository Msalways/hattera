// Keeps the address bar and the shown view in step (UI-01).
//
// Address to window: on the first snapshot, on Back and Forward, and for a
// route the app opens (navigate: a chat link, a notification click), the
// route is opened through the store (lib/router/app-routes openRoute).
// Window to address: whenever the window settles on another view, the URL
// follows. A move the person made here is a new history entry, so Back
// returns to the previous view. A correction is not: the address bar's own
// request landing somewhere else (a deleted thread), "/" taking the place it
// opens on, a Settings section change, or leaving a thread or chat that was
// deleted (Back must not lead to it).
//
// An address may name a spot in Settings (`#routing-project-...`): it is
// asked for as a clicked link's is, and the view that draws it brings it
// into view once its data is here (lib/settings-spot).
import { useCallback, useEffect, useRef, useState } from "react";
import { requestLinkSpot } from "@/lib/app-link";
import { openRoute, routeOfState, viewExists } from "@/lib/router/app-routes";
import { addressLink, onHistoryMove, onNavigate, readRoute, writeRoute } from "@/lib/router/history";
import { formatRoute, sameRoute, sameView, type Route } from "@/lib/router/routes";
import type { Action, AppState } from "@/state/store";

const HOME: Route = { view: { kind: "home" } };

/** Call before anything that can navigate() on the first snapshot (useExternalChatLinks):
 * a route opened before the address bar's own is read would be lost. */
export function useRouteSync(state: AppState, dispatch: (action: Action) => void, threadsShown: boolean): void {
  const shown = routeOfState(state);
  const shownUrl = shown && formatRoute(shown);
  const latest = useRef({ state, threadsShown });
  latest.current = { state, threadsShown };
  const started = useRef(false);
  /** The address bar asked for the route being opened: once the window
   * settles, the URL is corrected in place rather than pushed. */
  const fromAddress = useRef(false);
  const [opened, setOpened] = useState(0);

  const open = useCallback((route: Route, from: "address" | "app") => {
    const { state: now, threadsShown: threads } = latest.current;
    const current = routeOfState(now);
    if (current && sameRoute(current, route)) return;
    openRoute(dispatch, now, route, threads);
    fromAddress.current = from === "address";
    // Re-checks the window even when opening changed nothing in it.
    setOpened((count) => count + 1);
  }, [dispatch]);

  useEffect(() => onHistoryMove(() => {
    if (!started.current) return;
    requestLinkSpot(addressLink());
    open(readRoute() ?? HOME, "address");
  }), [open]);
  useEffect(() => onNavigate((route) => {
    if (started.current) open(route, "app");
  }), [open]);

  useEffect(() => {
    if (!state.hydrated) return;
    if (!started.current) {
      started.current = true;
      requestLinkSpot(addressLink());
      const asked = readRoute();
      // The first snapshot already opened the URL's conversation (hydrate's
      // resumeId); this opens its thread, page or Settings.
      if (!asked || !shown || !sameRoute(asked, shown)) {
        open(asked ?? HOME, "address");
        return;
      }
    }
    if (!shown) return;
    const correcting = fromAddress.current;
    fromAddress.current = false;
    const address = readRoute();
    if (address && sameRoute(address, shown)) return;
    // Opening, closing or switching the right panel's tab is not a move
    // Back should undo: it corrects the URL in place.
    const quiet = correcting || !address || address.view.kind === "home" ||
      (sameView(address.view, shown.view) && Boolean(address.settings) && Boolean(shown.settings)) ||
      (sameView(address.view, shown.view) && address.settings === shown.settings) ||
      !viewExists(state, address.view);
    writeRoute(shown, quiet ? "replace" : "push");
    // shownUrl stands for shown; opened re-runs this after an open that changed nothing.
  }, [state.hydrated, shownUrl, opened, open]); // eslint-disable-line react-hooks/exhaustive-deps
}
