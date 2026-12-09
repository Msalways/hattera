// Who decides who may use this workspace, as GET /api/config reports it
// (server/enterprise.ts workspaceMembership). Settings → People and Remote
// access read it to stop offering controls the server would ignore or refuse.
import type { ConfigStatus } from "../../shared/api/config";

/** Who decides who may use the workspace (GET /api/config `membership`). */
export interface Membership {
  authority: "local" | "portal";
  /** False on a hosted workspace: sign-in goes through the portal. */
  pairingCodes: boolean;
  /** Admin → People for this workspace; https only. */
  peopleUrl: string | null;
}

/** An older server sends no `membership` and means "this list decides",
 * which is what it always meant there; no config at all reads the same. The
 * People link is offered only over https. */
export function readMembership(config: Pick<ConfigStatus, "membership"> | null | undefined): Membership {
  const membership = config?.membership;
  if (!membership) return { authority: "local", pairingCodes: true, peopleUrl: null };
  return { authority: membership.authority, pairingCodes: membership.pairingCodes, peopleUrl: httpsUrl(membership.peopleUrl) };
}

function httpsUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}
