// Contracts for the MCP servers this workspace mounts into its engines:
// GET /api/mcp/servers and PATCH /api/mcp/servers/:name (switch one on or off,
// or give it to bots made later: `newBots`).
import { z } from "zod";
import { route } from "./contract.ts";

/** A server this computer starts (a command) or one reached at a URL:
 * the two shapes the server stores. Secrets arrive as names only. */
export interface StdioMcpListing {
  name: string;
  command: string;
  args: string[];
  envKeys: string[];
  enabled: boolean;
}
export interface RemoteMcpListing {
  name: string;
  type: "http" | "sse";
  url: string;
  headerKeys: string[];
  enabled: boolean;
  /** present when the server uses OAuth sign-in */
  auth?: "signed-in" | "needs-sign-in";
  /** a sign-in app registered in advance; its secret arrives as a boolean */
  oauth?: McpOAuthClientListing;
}
export interface McpOAuthClientListing {
  clientId: string;
  scopes: string[];
  clientSecretConfigured: boolean;
  /** signs in with a code instead of a return to `redirectUri` */
  device?: true;
  redirectUri: string;
}
/** managedBy: the enrolled organisation has not approved this server, so it
 * stays configured but never reaches bots. */
export type McpServerListing = (StdioMcpListing | RemoteMcpListing) & {
  managedBy?: string;
  /** whether a bot made later starts with it */
  newBots?: boolean;
};

/** The list, and the enrolled organisation's allowlist when one applies. */
export interface McpServersResponse {
  servers: McpServerListing[];
  managed?: { organizationName: string; allowlist: string[] };
}

const listing: z.ZodType<McpServerListing> = z.union([
  z.object({ name: z.string(), command: z.string(), args: z.array(z.string()), envKeys: z.array(z.string()), enabled: z.boolean(), managedBy: z.string().optional(), newBots: z.boolean().optional() }),
  z.object({
    name: z.string(),
    type: z.enum(["http", "sse"]),
    url: z.string(),
    headerKeys: z.array(z.string()),
    enabled: z.boolean(),
    auth: z.enum(["signed-in", "needs-sign-in"]).optional(),
    oauth: z.object({ clientId: z.string(), scopes: z.array(z.string()), clientSecretConfigured: z.boolean(), device: z.literal(true).optional(), redirectUri: z.string() }).optional(),
    managedBy: z.string().optional(),
    newBots: z.boolean().optional(),
  }),
]);
const servers: z.ZodType<McpServersResponse> = z.object({
  servers: z.array(listing),
  managed: z.object({ organizationName: z.string(), allowlist: z.array(z.string()) }).optional(),
});

export const mcpRoutes = {
  list: route()("GET", "/api/mcp/servers", servers),
  setEnabled: route<{ enabled: boolean }>()("PATCH", "/api/mcp/servers/:name", servers),
} as const;
