// Apps that Hattera connects to itself: each runs its own MCP server and lets
// Hattera register there, so a person only signs in, in the browser. No key and
// no connection service is needed. Adding an app is adding a row; the card, the
// sign-in and the server list ask here and know no app by name.
//
// An app belongs here when its address answers 401 with its sign-in details
// (RFC 9728), and its sign-in server offers PKCE with S256 and a registration
// endpoint. Checked for every row without an account on 2027-01-01. One that
// only knows apps registered by hand has a `setup`: what the person does there
// once, shown on its card. Hattera ships no registration of its own.
import type { LocaleKey } from "@/locales";

/** How a person registers their own app where Hattera cannot do it itself. Only
 * for an app that signs in with a code, so that there is no secret to keep. */
export interface AppSetup {
  /** the app's page for a new registration */
  page: string;
  /** what to fill in there, by the names that page uses */
  fields: ReadonlyArray<readonly [name: string, value: string]>;
  /** open the page and fill it in; what else to set; what to bring back */
  steps: readonly [LocaleKey, LocaleKey, LocaleKey];
  /** what to ask for, in place of everything the app's server lists */
  scopes: readonly string[];
}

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
  /** Needs an app the person registered there. */
  setup?: AppSetup;
}

const GITHUB_SETUP: AppSetup = {
  page: "https://github.com/settings/applications/new",
  fields: [
    ["Application name", "Hattera"],
    ["Homepage URL", "https://github.com/Msalways/hattera"],
    // GitHub wants one; a sign-in with a code does not use it.
    ["Authorization callback URL", "http://127.0.0.1/mcp-oauth/callback"],
  ],
  steps: ["github.setup.fill", "github.setup.device", "github.setup.paste"],
  scopes: ["repo", "read:org", "read:user", "project", "notifications"],
};

export const DIRECT_APPS: readonly DirectApp[] = [
  { slug: "whop", label: "Whop", url: "https://mcp.whop.com/mcp", blurb: "", blurbKey: "whop.description", domain: "whop.com", categories: ["Finance"], noticeKey: "whop.notice" },
  { slug: "notion", label: "Notion", url: "https://mcp.notion.com/mcp", blurb: "Pages and databases", domain: "notion.so", categories: ["Productivity"] },
  { slug: "linear", label: "Linear", url: "https://mcp.linear.app/mcp", blurb: "Issues and project tracking", domain: "linear.app", categories: ["Developer tools"] },
  { slug: "sentry", label: "Sentry", url: "https://mcp.sentry.dev/mcp", blurb: "Errors and alerts", domain: "sentry.io", categories: ["Developer tools"] },
  { slug: "jira", label: "Jira", url: "https://mcp.atlassian.com/v2/mcp", blurb: "Issues and sprints", domain: "atlassian.com", categories: ["Developer tools"] },
  { slug: "todoist", label: "Todoist", url: "https://ai.todoist.net/mcp", blurb: "Tasks and projects", domain: "todoist.com", categories: ["Productivity"] },
  { slug: "github", label: "GitHub", url: "https://api.githubcopilot.com/mcp/", blurb: "Repositories and issues", domain: "github.com", categories: ["Developer tools"], noticeKey: "github.notice", setup: GITHUB_SETUP },
];

export const directAppBySlug = (slug: string): DirectApp | undefined => DIRECT_APPS.find((app) => app.slug === slug);

/** What of a saved server says which app it is, and whether it is usable. */
interface SavedServer {
  name: string;
  enabled?: boolean;
  url?: string;
  type?: string;
  auth?: "signed-in" | "needs-sign-in";
  headerKeys?: string[];
  /** the app the person registered for it */
  oauth?: { clientId: string };
  /** the organization has not approved it, so no bot gets it */
  managedBy?: string;
}

/** One form for the same address, with or without its last slash; null for
 * one that says more than where the server is. */
function plainAddress(value: string): string | null {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.search || url.hash || url.username || url.password) return null;
  return `${url.origin}${url.pathname.replace(/\/$/, "")}`;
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

/** The person still has to register an app before this one can be signed in to. */
export const needsSetup = (app: DirectApp, server: SavedServer | undefined): boolean =>
  app.setup !== undefined && !server?.oauth && !(server?.auth === undefined && server !== undefined && hasOwnKey(server));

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
