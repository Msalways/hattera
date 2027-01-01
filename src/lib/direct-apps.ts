// Apps that Hattera connects to itself: each runs its own MCP server and lets
// Hattera register there, so a person only signs in, in the browser. No key and
// no connection service is needed. Adding an app is adding a row; the card, the
// sign-in and the server list ask here and know no app by name.
//
// An app belongs here when its address answers 401 with its sign-in details
// (RFC 9728), and its sign-in server offers PKCE with S256 and a registration
// endpoint. Checked for every row without an account on 2027-01-01. One that
// only knows apps registered by hand is `registered`, and is offered once
// Hattera has its client ID there (shared/app-sign-in.ts).
import type { LocaleKey } from "@/locales";

import { appSignInClient, GITHUB_MCP_URL, plainAddress } from "../../shared/app-sign-in";

export interface DirectApp {
  /** The same id the marketplace uses, so that one app has one card. */
  slug: string;
  label: string;
  /** Its official address, for Streamable HTTP. */
  url: string;
  blurb: string;
  /** In place of `blurb`, where the text is translated. */
  blurbKey?: LocaleKey;
  domain: string;
  categories: string[];
  /** What a person should know before they sign in, where there is something. */
  noticeKey?: LocaleKey;
  /** Needs Hattera's own registration with the app. */
  registered?: true;
}

const ROWS: readonly DirectApp[] = [
  { slug: "whop", label: "Whop", url: "https://mcp.whop.com/mcp", blurb: "", blurbKey: "whop.description", domain: "whop.com", categories: ["Finance"], noticeKey: "whop.notice" },
  { slug: "notion", label: "Notion", url: "https://mcp.notion.com/mcp", blurb: "Pages and databases", domain: "notion.so", categories: ["Productivity"] },
  { slug: "linear", label: "Linear", url: "https://mcp.linear.app/mcp", blurb: "Issues and project tracking", domain: "linear.app", categories: ["Developer tools"] },
  { slug: "sentry", label: "Sentry", url: "https://mcp.sentry.dev/mcp", blurb: "Errors and alerts", domain: "sentry.io", categories: ["Developer tools"] },
  { slug: "jira", label: "Jira", url: "https://mcp.atlassian.com/v2/mcp", blurb: "Issues and sprints", domain: "atlassian.com", categories: ["Developer tools"] },
  { slug: "todoist", label: "Todoist", url: "https://ai.todoist.net/mcp", blurb: "Tasks and projects", domain: "todoist.com", categories: ["Productivity"] },
  { slug: "github", label: "GitHub", url: GITHUB_MCP_URL, blurb: "Repositories and issues", domain: "github.com", categories: ["Developer tools"], noticeKey: "github.notice", registered: true },
];

export const DIRECT_APPS: readonly DirectApp[] = ROWS.filter((app) => !app.registered || appSignInClient(app.url));

export const directAppBySlug = (slug: string): DirectApp | undefined => DIRECT_APPS.find((app) => app.slug === slug);

/** What of a saved server says which app it is, and whether it is usable. */
interface SavedServer {
  name: string;
  enabled?: boolean;
  url?: string;
  type?: string;
  auth?: "signed-in" | "needs-sign-in";
  headerKeys?: string[];
  /** the organization has not approved it, so no bot gets it */
  managedBy?: string;
}

/** The app a saved server belongs to, by its address and never by its name. */
export function directAppOf(server: { url?: string; type?: string }): DirectApp | undefined {
  if (server.type !== "http" || !server.url) return undefined;
  const address = plainAddress(server.url);
  return address === null ? undefined : DIRECT_APPS.find((app) => plainAddress(app.url) === address);
}

/** The person gave this server a key of their own, so it needs no sign-in. */
export const hasOwnKey = (server: SavedServer): boolean =>
  server.headerKeys?.some((key) => key.toLowerCase() === "authorization") ?? false;

/** On, allowed, and there is something to get in with. */
export const isDirectConnected = (server: SavedServer): boolean =>
  Boolean(server.enabled) && !server.managedBy && (server.auth === "signed-in" || (server.auth === undefined && hasOwnKey(server)));

/** The saved server an app's card speaks for: one that works before one that
 * does not. Any other stays in the list of MCP servers. */
export function directServerOf<Server extends SavedServer>(servers: readonly Server[] | null, app: DirectApp): Server | undefined {
  const own = servers?.filter((server) => directAppOf(server)?.slug === app.slug) ?? [];
  return own.find(isDirectConnected) ?? own[0];
}

/** Never overwrite an unrelated server that happens to have the app's name. */
export function freeServerName(servers: ReadonlyArray<{ name: string }>, wanted: string): string {
  const names = new Set(servers.map((server) => server.name));
  let name = wanted;
  for (let suffix = 2; names.has(name); suffix++) name = `${wanted}-${suffix}`;
  return name;
}
