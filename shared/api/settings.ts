// Contracts for session and server settings: GET /api/auth/session (who
// this client is) and GET /api/settings/custom-domain.
import { z } from "zod";
import { route } from "./contract.ts";

export type SessionScope = "admin" | "client";

/** GET /api/auth/session. A request from this machine is "loopback"; any
 * other carries a session. */
export type AuthSession =
  | { kind: "loopback"; scopes: SessionScope[]; environmentId: string; trust?: "service" }
  | {
    kind: "session";
    id: string;
    label: string;
    scopes: SessionScope[];
    expiresAt: number;
    via: "bearer" | "cookie" | "ticket";
    environmentId: string;
    /** The account behind the session, when it came from a sign-in. */
    email?: string;
    /** Whose OMB Cloud a browser sign-in signed in to. */
    owner?: string;
    hosted?: true;
    cloudHome?: true;
    /** A device that is not one of the owner's on a Cloud home writes only
     * in the conversations it opened. */
    cloudGuest?: true;
    openedThreads?: string[];
  };

/** GET /api/settings/custom-domain. */
export interface CustomDomainStatus {
  publicUrl: string | null;
  customDomain: string | null;
  fallbackUrl: string | null;
  supported: boolean;
  appPort: number;
  webhookPort: number;
  serverIpv4?: string | null;
}

const scopes = z.array(z.enum(["admin", "client"]));
const session: z.ZodType<AuthSession> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("loopback"), scopes, environmentId: z.string(), trust: z.literal("service").optional() }),
  z.object({
    kind: z.literal("session"),
    id: z.string(),
    label: z.string(),
    scopes,
    expiresAt: z.number(),
    via: z.enum(["bearer", "cookie", "ticket"]),
    environmentId: z.string(),
    email: z.string().optional(),
    owner: z.string().optional(),
    hosted: z.literal(true).optional(),
    cloudHome: z.literal(true).optional(),
    cloudGuest: z.literal(true).optional(),
    openedThreads: z.array(z.string()).optional(),
  }),
]);
const customDomain: z.ZodType<CustomDomainStatus> = z.object({
  publicUrl: z.string().nullable(),
  customDomain: z.string().nullable(),
  fallbackUrl: z.string().nullable(),
  supported: z.boolean(),
  appPort: z.number(),
  webhookPort: z.number(),
  serverIpv4: z.string().nullable().optional(),
});

export const settingsRoutes = {
  session: route()("GET", "/api/auth/session", session),
  customDomain: route()("GET", "/api/settings/custom-domain", customDomain),
} as const;
