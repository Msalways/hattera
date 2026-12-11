// Chat links opened from outside the app (#2383): openmausbot://thread/… and
// openmausbot://bot/…, handed over by the desktop shell. Subscribed from the
// always-mounted shell, not a view: the sidebar is not mounted on every page,
// and a link must work from any of them. A link opens through the router, by
// its route, like a pasted URL (use-route-sync).
import { useEffect, useState } from "react";
import { chatLinkRoute } from "@/components/ThreadRefs";
import { showChatNotice } from "@/lib/router/app-routes";
import { navigate } from "@/lib/router/history";
import type { Action, AppState } from "@/state/store";

export function useExternalChatLinks(state: AppState, dispatch: (action: Action) => void): void {
  const [link, setLink] = useState<string | null>(null);
  useEffect(() => window.ogb?.onChatLink?.(setLink), []);
  // One that arrives at launch waits until the bots have loaded, so it can
  // find its chat; a newer link replaces one still waiting.
  useEffect(() => {
    if (!link || !state.hydrated) return;
    setLink(null);
    // The shortcuts list is a modal over the chat: the link's chat, or its
    // notice, would open behind it. Settings closes as part of the route,
    // which has none. Dialogs that hold unsaved input (New Bot, a trigger
    // draft) stay open.
    if (state.shortcutsOpen) dispatch({ type: "toggleShortcuts", open: false });
    const route = chatLinkRoute(link, state);
    if (route) navigate(route);
    else showChatNotice(dispatch, state, { kind: "thread-gone", botName: null });
  }, [link, state, dispatch]);
}
