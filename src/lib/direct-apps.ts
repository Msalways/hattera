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

import { GOOGLE_MCP, mcpOAuthRedirectUri, shareRegistration } from "../../shared/app-registrations";

/** How a person registers their own app where Hattera cannot do it itself. */
export interface AppSetup {
  /** who runs that page, where it is not the app by its own name */
  provider?: string;
  /** the app's page for a new registration */
  page: string;
  /** what to fill in there, by the names that page uses */
  fields: ReadonlyArray<readonly [name: string, value: string]>;
  /** that page's name for the address the sign-in returns to, where it asks for
   * it; the address itself goes by the server that is there (`setupFields`) */
  returnField?: string;
  /** The first goes with the page and its fields, the last says what to bring back. */
  steps: readonly LocaleKey[];
  /** what to ask for, in place of everything the app's server lists */
  scopes: readonly string[];
  /** signs in with a code on the app's page, without a return to Hattera */
  device?: true;
  /** the app gives a client secret and takes no sign-in without it */
  secret?: true;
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

/** Everything to fill in on the app's page, for a server at this address. */
export const setupFields = (setup: AppSetup, url: string): AppSetup["fields"] =>
  setup.returnField ? [...setup.fields, [setup.returnField, mcpOAuthRedirectUri(url)]] : setup.fields;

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
  device: true,
};

const SLACK_SCOPES = [
  "search:read.public", "search:read.private", "search:read.mpim", "search:read.im", "search:read.files", "search:read.users",
  "channels:read", "groups:read", "im:read", "mpim:read", "channels:history", "groups:history", "im:history", "mpim:history",
  "users:read", "chat:write", "reactions:read", "reactions:write", "files:read", "canvases:read", "canvases:write",
];
const SLACK_SETUP: AppSetup = {
  // Slack fills the form in from the link. An address without a port takes a
  // return to any port on it.
  page: `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify({
    display_information: { name: "Hattera" },
    oauth_config: { redirect_urls: ["http://127.0.0.1"], scopes: { user: SLACK_SCOPES } },
    settings: { is_mcp_enabled: true },
  }))}`,
  fields: [],
  steps: ["slack.setup.create", "slack.setup.enable", "slack.setup.paste"],
  scopes: SLACK_SCOPES,
  secret: true,
};

const HUBSPOT = "https://mcp.hubspot.com/";
const HUBSPOT_SETUP: AppSetup = {
  page: "https://app.hubspot.com/l/mcp-auth-apps/",
  fields: [],
  returnField: "Redirect URL",
  steps: ["hubspot.setup.create", "hubspot.setup.paste"],
  // HubSpot asks the person for the permissions itself
  scopes: [],
  secret: true,
};

const ASANA = "https://mcp.asana.com/v2/mcp";
const ASANA_SETUP: AppSetup = {
  page: "https://app.asana.com/0/my-apps",
  fields: [],
  returnField: "Redirect URL",
  steps: ["asana.setup.create", "asana.setup.distribute", "asana.setup.paste"],
  // Asana refuses every other than the one its server lists
  scopes: [],
  secret: true,
};

const DROPBOX = "https://mcp.dropbox.com/mcp";
const DROPBOX_SETUP: AppSetup = {
  page: "https://www.dropbox.com/developers/apps/",
  fields: [],
  returnField: "Redirect URIs",
  steps: ["dropbox.setup.create", "dropbox.setup.permissions", "dropbox.setup.paste"],
  scopes: [
    "account_info.read", "files.metadata.read", "files.content.read", "files.content.write",
    "sharing.read", "sharing.write", "file_requests.read", "file_requests.write",
  ],
  secret: true,
};

const X = "https://api.x.com/mcp";
const X_SETUP: AppSetup = {
  page: "https://console.x.com",
  provider: "X",
  fields: [["Website URL", "https://github.com/Msalways/hattera"]],
  returnField: "Callback URL",
  steps: ["x.setup.create", "x.setup.credits", "x.setup.paste"],
  scopes: ["tweet.read", "users.read", "bookmark.read", "bookmark.write", "offline.access"],
};

/** Google's quick setup makes the project, switches its services on and makes
 * the registration on one page. It is the same one for all five apps. */
const googleSetup = (...scopes: string[]): AppSetup => ({
  provider: "Google Cloud",
  page: "https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true",
  fields: [],
  returnField: "Authorized redirect URIs",
  steps: ["google.setup.create", "google.setup.agent", "google.setup.paste"],
  scopes: scopes.map((scope) => `https://www.googleapis.com/auth/${scope}`),
  secret: true,
});

export const DIRECT_APPS: readonly DirectApp[] = [
  { slug: "whop", label: "Whop", url: "https://mcp.whop.com/mcp", blurb: "", blurbKey: "whop.description", domain: "whop.com", categories: ["Finance"], noticeKey: "whop.notice" },
  { slug: "notion", label: "Notion", url: "https://mcp.notion.com/mcp", blurb: "Pages and databases", domain: "notion.so", categories: ["Productivity"] },
  { slug: "linear", label: "Linear", url: "https://mcp.linear.app/mcp", blurb: "Issues and project tracking", domain: "linear.app", categories: ["Developer tools"] },
  { slug: "sentry", label: "Sentry", url: "https://mcp.sentry.dev/mcp", blurb: "Errors and alerts", domain: "sentry.io", categories: ["Developer tools"] },
  { slug: "jira", label: "Jira", url: "https://mcp.atlassian.com/v2/mcp", blurb: "Issues and sprints", domain: "atlassian.com", categories: ["Developer tools"] },
  { slug: "todoist", label: "Todoist", url: "https://ai.todoist.net/mcp", blurb: "Tasks and projects", domain: "todoist.com", categories: ["Productivity"] },
  { slug: "github", label: "GitHub", url: "https://api.githubcopilot.com/mcp/", blurb: "Repositories and issues", domain: "github.com", categories: ["Developer tools"], noticeKey: "github.notice", setup: GITHUB_SETUP },
  { slug: "posthog", label: "PostHog", url: "https://mcp.posthog.com/mcp", blurb: "Analytics, feature flags, experiments", domain: "posthog.com", categories: ["Analytics"], noticeKey: "posthog.notice" },
  { slug: "zapier", label: "Zapier", url: "https://mcp.zapier.com/api/v1/connect", blurb: "Connect 9,000+ apps", domain: "zapier.com", categories: ["Automation"], noticeKey: "zapier.notice" },
  { slug: "stripe", label: "Stripe", url: "https://mcp.stripe.com/", blurb: "Payments and customers", domain: "stripe.com", categories: ["Finance"], noticeKey: "stripe.notice" },
  { slug: "airtable", label: "Airtable", url: "https://mcp.airtable.com/mcp", blurb: "Bases and records", domain: "airtable.com", categories: ["Productivity"], noticeKey: "airtable.notice" },
  { slug: "slack", label: "Slack", url: "https://mcp.slack.com/mcp", blurb: "Post updates and read channels", domain: "slack.com", categories: ["Communication"], noticeKey: "slack.notice", setup: SLACK_SETUP },
  { slug: "gmail", label: "Gmail", url: GOOGLE_MCP.gmail, blurb: "Read email and write drafts", domain: "gmail.com", categories: ["Communication"], noticeKey: "google.notice", setup: googleSetup("gmail.readonly", "gmail.compose", "gmail.modify") },
  { slug: "googlecalendar", label: "Google Calendar", url: GOOGLE_MCP.calendar, blurb: "Read and create events", domain: "calendar.google.com", categories: ["Productivity"], noticeKey: "google.notice", setup: googleSetup("calendar.calendarlist.readonly", "calendar.events.freebusy", "calendar.events.readonly", "calendar.events") },
  { slug: "googledrive", label: "Google Drive", url: GOOGLE_MCP.drive, blurb: "Browse and manage files", domain: "drive.google.com", categories: ["Files"], noticeKey: "google.notice", setup: googleSetup("drive.readonly", "drive.file") },
  { slug: "googledocs", label: "Google Docs", url: GOOGLE_MCP.docs, blurb: "Read and write documents", domain: "docs.google.com", categories: ["Productivity"], noticeKey: "google.notice", setup: googleSetup("drive.readonly", "drive.file", "documents.readonly", "documents") },
  { slug: "googlesheets", label: "Google Sheets", url: GOOGLE_MCP.sheets, blurb: "Read and update spreadsheets", domain: "sheets.google.com", categories: ["Productivity"], noticeKey: "google.notice", setup: googleSetup("drive.readonly", "drive.file", "spreadsheets.readonly", "spreadsheets") },
  { slug: "hubspot", label: "HubSpot", url: HUBSPOT, blurb: "CRM search & updates", domain: "hubspot.com", categories: ["Sales and CRM"], noticeKey: "hubspot.notice", setup: HUBSPOT_SETUP },
  { slug: "asana", label: "Asana", url: ASANA, blurb: "Tasks and projects", domain: "asana.com", categories: ["Productivity"], noticeKey: "asana.notice", setup: ASANA_SETUP },
  { slug: "dropbox", label: "Dropbox", url: DROPBOX, blurb: "Files and folders", domain: "dropbox.com", categories: ["Files"], noticeKey: "dropbox.notice", setup: DROPBOX_SETUP },
  { slug: "twitter", label: "X (Twitter)", url: X, blurb: "Read posts and keep bookmarks", domain: "x.com", categories: ["Social"], noticeKey: "x.notice", setup: X_SETUP },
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
  oauth?: { clientId: string; clientSecretConfigured?: boolean; scopes?: string[] };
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

/** The person still has to register an app, or to enter what it was given,
 * before this one can be signed in to. */
export const needsSetup = (app: DirectApp, server: SavedServer | undefined): boolean => {
  if (!app.setup || (server && server.auth === undefined && hasOwnKey(server))) return false;
  return app.setup.secret ? !server?.oauth?.clientSecretConfigured : !server?.oauth;
};

/** The client IDs whose secret is saved and good for this app: its own server's,
 * and those of servers that take the same registration, as Google's do. One that
 * somebody is signed in with comes first, because it works. */
export function savedClientIds(servers: readonly SavedServer[] | null, app: DirectApp): string[] {
  const own = servers ? directServerOf(servers, app) : undefined;
  const fitting = (servers ?? []).filter((server) => server.oauth?.clientSecretConfigured && server.url !== undefined
    && (server === own || shareRegistration(server.url, app.url)));
  const working = (server: SavedServer) => Number(server.auth === "signed-in");
  return [...new Set(fitting.sort((a, b) => working(b) - working(a)).map((server) => server.oauth!.clientId))];
}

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
