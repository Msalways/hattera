// The app's route table: every view the main window can show, as a URL.
// History mode (spike S-UI-1, rnd/spikes/s-ui-1-router.md): the renderer is
// always loaded over http (the Hattera server, the Vite dev server, or a
// remote server the desktop app attached to), and the server answers any
// GET outside /api/ with the app (server/runtime.ts serveStatic).
//
//   /                                   the conversation this device had open
//   /bot/:botId                         a bot's current conversation
//   /bot/:botId/thread/:threadId        one of a bot's threads
//   /room/:roomId                       a room's current thread
//   /room/:roomId/thread/:threadId      one of a room's threads
//   /routines                           the routines calendar
//   /team-map                           the team map
//   ?settings=<section>                 Settings, open on that section, over any of them
//   ?panel=<tab>                        the right panel open on that tab, beside a bot
//
// /pair and /desktop-viewer are separate pages chosen in main.tsx and are not
// in this table. Other query parameters (one-shot desktop requests such as
// ?desktop-settings=) belong to their own readers and are left alone.
import type { AppSettingsSection } from "@/state/store";
import { isPanelTab, PANEL_PARAM, type PanelTab } from "@/lib/right-panel";
import { botPath, roomPath } from "../../../shared/app-paths";

export type View =
  | { kind: "home" }
  | { kind: "bot"; botId: string; threadId?: string }
  | { kind: "room"; roomId: string; threadId?: string }
  | { kind: "routines" }
  | { kind: "team-map" };

export interface Route {
  view: View;
  /** Settings is a modal over the view, so it is a query parameter. */
  settings?: AppSettingsSection;
  /** The right panel's tab, beside a bot's conversation (UI-11). */
  panel?: PanelTab;
}

export const SETTINGS_PARAM = "settings";

export const APP_SETTINGS_SECTIONS = [
  "general", "desktopWorkspaces", "organization", "cloudAccount", "appearance", "experimental", "connections",
  "decisionModel", "engines", "routing", "companion", "remote", "computer", "usage", "people", "activity",
  "backups", "workspaces", "bringSetup", "skills", "newBots", "permissions", "apps", "advanced",
] as const satisfies readonly AppSettingsSection[];
// A section added to AppSettingsSection must be added above too: this fails to compile until it is.
const everySection: Record<Exclude<AppSettingsSection, (typeof APP_SETTINGS_SECTIONS)[number]>, never> = {};
void everySection;

const isSection = (value: string | null): value is AppSettingsSection =>
  APP_SETTINGS_SECTIONS.some((section) => section === value);

function decodeSegments(pathname: string): string[] | null {
  const trimmed = pathname.replace(/\/+$/, "");
  if (!trimmed) return [];
  try {
    return trimmed.slice(1).split("/").map((segment) => decodeURIComponent(segment));
  } catch {
    return null;
  }
}

function parseView(pathname: string): View | null {
  const parts = decodeSegments(pathname);
  if (!parts) return null;
  if (parts.some((part) => !part)) return null;
  const [head, id, threadWord, threadId, ...rest] = parts;
  if (rest.length) return null;
  if (head === undefined) return { kind: "home" };
  if ((head === "routines" || head === "team-map") && id === undefined) return { kind: head };
  if ((head !== "bot" && head !== "room") || id === undefined) return null;
  if (threadWord !== undefined && (threadWord !== "thread" || threadId === undefined)) return null;
  return head === "bot"
    ? { kind: "bot", botId: id, ...(threadId === undefined ? {} : { threadId }) }
    : { kind: "room", roomId: id, ...(threadId === undefined ? {} : { threadId }) };
}

/** The route a URL names, or null for a path outside the table. */
export function parseRoute(pathname: string, search: string): Route | null {
  const view = parseView(pathname);
  if (!view) return null;
  const params = new URLSearchParams(search);
  const settings = params.get(SETTINGS_PARAM);
  const panel = params.get(PANEL_PARAM);
  return {
    view,
    ...(isSection(settings) ? { settings } : {}),
    ...(view.kind === "bot" && isPanelTab(panel) ? { panel } : {}),
  };
}

function viewPath(view: View): string {
  switch (view.kind) {
    case "home":
      return "/";
    case "bot":
      return botPath(view.botId, view.threadId);
    case "room":
      return roomPath(view.roomId, view.threadId);
    case "routines":
    case "team-map":
      return `/${view.kind}`;
  }
}

/** The path and route query of a route, e.g. /bot/scout/thread/t1?settings=engines&panel=details. */
export function formatRoute(route: Route): string {
  const query = [
    route.settings && `${SETTINGS_PARAM}=${encodeURIComponent(route.settings)}`,
    route.panel && `${PANEL_PARAM}=${route.panel}`,
  ].filter(Boolean).join("&");
  return viewPath(route.view) + (query ? `?${query}` : "");
}

export function sameView(a: View, b: View): boolean {
  return viewPath(a) === viewPath(b);
}

export function sameRoute(a: Route, b: Route): boolean {
  return formatRoute(a) === formatRoute(b);
}

/** The bot or room a URL names, for the first snapshot to open on. */
export function conversationInUrl(pathname: string): string | null {
  const view = parseView(pathname);
  return view?.kind === "bot" ? view.botId : view?.kind === "room" ? view.roomId : null;
}
