// The first device of a self-hosted server pairs with a one-time setup code.
//
// A self-hosted server does not treat requests from its own host as its
// owner (request-auth.ts resolveLoopbackTrust): on a shared machine "local"
// includes every bot's shell. So `docker compose exec omb hattera pair` can
// no longer mint the first pairing code. Instead, at boot, a server with no
// owner device and no configured owner sign-in opens one setup code and
// writes it to its own log, which only someone with access to the host or
// the container can read. The code is the proof, not the source address.
//
// The code is an ordinary admin pairing window (SessionRegistry.openSetupCode)
// redeemed where every pairing code is: the /pair page or POST /api/auth/pair.
// 120 bits, one hour, single use, kept only as a digest in memory, behind the
// same per-source lockout as every pairing code. A restart while still
// unpaired opens a new one and the old one is gone. Once an owner exists no
// code is opened, and an open one closes. This module logs the code exactly
// once; nothing else logs it, and no API returns it.
import type { LoopbackTrust } from "./request-auth.ts";
import { SETUP_CODE_LENGTH, SETUP_CODE_TTL_MS, type SessionRegistry } from "./sessions.ts";

export { SETUP_CODE_LENGTH, SETUP_CODE_TTL_MS };

export interface SetupCodeContext {
  /** The packaged desktop app: its owner is the person at the machine. */
  desktopManaged: boolean;
  /** A hosted team workspace: the workspace portal is its only sign-in. */
  hostedWorkspace: boolean;
  /** An OMB Cloud home: the Admin opens its pairing windows. */
  cloudHome: boolean;
  /** `hattera web`: the local CLI launcher, whose local requests are the owner. */
  localCli: boolean;
  loopbackTrust: LoopbackTrust;
  /** GitHub sign-in is configured: the GitHub owner signs in that way. */
  githubSignIn: boolean;
  /** At least one admin may sign in with an emailed code. */
  adminEmailSignIn: boolean;
}

/** Self-hosted, in the sense that matters here: local requests are not the
 * owner, and there is no other way for an owner to sign in. */
export function setupCodeEligible(context: SetupCodeContext): boolean {
  if (context.desktopManaged || context.hostedWorkspace || context.cloudHome || context.localCli) return false;
  if (context.loopbackTrust !== "service") return false;
  return !context.githubSignIn && !context.adminEmailSignIn;
}

/** At boot: open the setup code if this server needs one, and log it once.
 * Returns whether a code was opened. */
export function announceSetupCode(input: { sessions: SessionRegistry; context: SetupCodeContext; log: (line: string) => void }): boolean {
  if (!setupCodeEligible(input.context)) return false;
  const opened = input.sessions.openSetupCode();
  if (!opened) return false;
  const until = new Date(opened.expiresAt).toISOString();
  input.log(
    `first device: no owner device is paired yet. One-time setup code: ${opened.code} ` +
    `(works once, until ${until}). Open /pair on this server's address and enter it to pair your first device as the owner. ` +
    "If it expires, restart the server for a new one.",
  );
  return true;
}
