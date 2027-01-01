// The apps Hattera is registered with in advance, by the address of their MCP
// server. Most apps let Hattera register itself when a person signs in and need
// nothing here; some only know apps that were registered by hand. A client ID
// is public and ships with Hattera. A secret never belongs here: an app that
// cannot do without one cannot be connected this way.
export interface AppSignInClient {
  clientId: string;
  /** what to ask for, in place of everything the app's server lists */
  scopes: string[];
  /** sign in by entering a code on the app's page (RFC 8628), for an app that
   * takes a browser's return only from a client with a secret */
  device?: true;
}

export const GITHUB_MCP_URL = "https://api.githubcopilot.com/mcp/";

/** An empty client ID: Hattera is not registered there yet, so it is as if the
 * app were not here, and its card is not offered. */
const APP_CLIENTS: ReadonlyArray<AppSignInClient & { url: string }> = [
  { url: GITHUB_MCP_URL, clientId: "", scopes: ["repo", "read:org", "read:user", "project", "notifications"], device: true },
];

/** One form for the same address, with or without its last slash; null for
 * one that says more than where the server is. */
export function plainAddress(value: string): string | null {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.search || url.hash || url.username || url.password) return null;
  return `${url.origin}${url.pathname.replace(/\/$/, "")}`;
}

/** Hattera's own registration for the server at this address, if it has one. */
export function appSignInClient(address: string, clients = APP_CLIENTS): AppSignInClient | undefined {
  const plain = plainAddress(address);
  const found = plain === null ? undefined : clients.find((client) => client.clientId && plainAddress(client.url) === plain);
  return found && { clientId: found.clientId, scopes: found.scopes, ...(found.device ? { device: true } : {}) };
}
