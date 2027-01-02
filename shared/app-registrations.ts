// Apps whose MCP servers take one and the same registration: a person registers
// once, and signs in to each. Only these addresses count, because a saved client
// secret is used for another server of its group without being asked for again.
const google = (product: string) => `https://${product}mcp.googleapis.com/mcp/v1self`;

/** "self": Google's servers for a client that cannot put a question of the
 * server's to the person. Hattera's gateway refuses such questions. */
export const GOOGLE_MCP = {
  gmail: google("gmail"), calendar: google("calendar"), drive: google("drive"), docs: google("docs"), sheets: google("sheets"),
} as const;

const GROUPS: ReadonlyArray<readonly string[]> = [Object.values(GOOGLE_MCP)];

const groupOf = (url: string) => GROUPS.find((group) => group.includes(url.replace(/\/$/, "")));

/** Whether one registration is good for both of these servers. Never true for a
 * server that has one of its own, not even with itself. */
export const shareRegistration = (one: string, other: string): boolean => {
  const group = groupOf(one);
  return group !== undefined && group === groupOf(other);
};

/** The callback path, on a loopback listener and on this server's own https
 * address alike. */
export const MCP_CALLBACK_PATH = "/mcp-oauth/callback";

/** A port derived from the server's address: the same on every attempt, so that
 * an app registered in advance can name it. One for a whole group. */
export function mcpCallbackPort(url: string): number {
  let hash = 0x811c9dc5;
  for (const char of groupOf(url)?.[0] ?? url) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return 20_000 + (hash % 20_000);
}

/** The redirect URI a sign-in for this server uses, to register with an app
 * made in advance for it. */
export const mcpOAuthRedirectUri = (url: string): string => `http://127.0.0.1:${mcpCallbackPort(url)}${MCP_CALLBACK_PATH}`;
