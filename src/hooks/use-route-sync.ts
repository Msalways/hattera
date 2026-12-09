// Keeps the address bar and the shown view in step (UI-01).
//
// Address to window: on the first snapshot, on Back and Forward, and for a
// route the app opens (navigate: a chat link, a notification click), the
// route is opened through the store (lib/router/app-routes openRoute).
// Window to address: whenever the window settles on another view, the URL
// follows. A move the person made here is a new history entry, so Back
// returns to the previous view. A correction is not: the address bar's own
// request landing somewhere else (a deleted thread), "/" taking the place it
// opens on, a Settings section change, or a thread another device switched
// this bot or room to.
import { useCallback, useEffect, useRef, useState } from "react";
import { openRoute, routeOfState } from "@/lib/router/app-routes";
import { onHistoryMove, onNavigate, readRoute, writeRoute } from "@/lib/router/history";
import { formatRoute, sameRoute, sameView, type Route, type View } from "@/lib/router/routes";
import type { Action, AppState } from "@/state/store";

const HOME: Route = { view: { kind: "home" } };

const sameConversation = (a: View, b: View) =>
  (a.kind === "bot" && b.kind === "bot" && a.botId === b.botId) ||
  (a.kind === "room" && b.kind === "room" && a.roomId === b.roomId);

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
  /** A switch this window asked for was under way since the URL was last
   * written: the thread that follows is the person's own move. */
  const switched = useRef(false);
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
    if (started.current) open(readRoute() ?? HOME, "address");
  }), [open]);
  useEffect(() => onNavigate((route) => {
    if (started.current) open(route, "app");
  }), [open]);

  useEffect(() => {
    if (!state.hydrated) return;
    if (!started.current) {
      started.current = true;
      const asked = readRoute();
      // The first snapshot already opened the URL's conversation (hydrate's
      // resumeId); this opens its thread, page or Settings.
      if (!asked || !shown || !sameRoute(asked, shown)) {
        open(asked ?? HOME, "address");
        return;
      }
    }
    if (!shown) {
      switched.current = true;
      return;
    }
    const correcting = fromAddress.current;
    const ownSwitch = switched.current;
    fromAddress.current = false;
    switched.current = false;
    const address = readRoute();
    if (address && sameRoute(address, shown)) return;
    const quiet = correcting || !address || address.view.kind === "home" ||
      (sameView(address.view, shown.view) && Boolean(address.settings) && Boolean(shown.settings)) ||
      (!ownSwitch && sameConversation(address.view, shown.view) && address.settings === shown.settings);
    writeRoute(shown, quiet ? "replace" : "push");
    // shownUrl stands for shown; opened re-runs this after an open that changed nothing.
  }, [state.hydrated, shownUrl, opened, open]); // eslint-disable-line react-hooks/exhaustive-deps
}
