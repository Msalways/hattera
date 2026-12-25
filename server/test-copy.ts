// Whether this server is a test or fixture copy of Hattera, so it must never
// touch the owner's macOS login keychain.
//
// The login keychain belongs to the signed-in macOS user, not to HOME. Every
// test copy (the Vitest setup, spine-harness.ts and the other e2e harnesses,
// the control-hattera fixture, the verify-* scripts and the CI smokes) runs
// the real server code with a temporary HOME, and a temporary HOME does not
// isolate the keychain: `security` still opens the owner's own. So the rule is
// stated by the one thing every test launch already sets: a server whose HOME
// is not its login account's home folder is a copy. OMB_TEST_HARNESS=1, the
// harness's explicit statement, marks a copy too, whatever its HOME.
//
// This is not the place to refuse a server that a test run starts by accident.
// A real install run with a custom HOME is a copy by this rule, so a refusal
// here, or in server/index.ts behind it, could stop somebody's own Hattera.
// That guard sits with whatever starts the test copy
// (scripts/testing/may-start-servers.mjs).
//
// The owner's real Hattera (the desktop app, or `hattera serve` from their own
// shell) runs with the account's own HOME, so it is never a copy.
import { realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { resolve } from "node:path";

import { TEST_HARNESS_FLAG } from "./test-capability-key.ts";

/** The login account's home folder from the user database (not HOME), or
 * null when the platform cannot say. */
export function loginAccountHome(): string | null {
  try {
    return userInfo().homedir || null;
  } catch {
    return null;
  }
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** True for a test or fixture copy of Hattera: OMB_TEST_HARNESS=1, or a HOME
 * that is not the login account's home. An unset HOME is the account's own
 * (os.homedir() falls back to the user database). */
export function isTestCopy(env: NodeJS.ProcessEnv = process.env, accountHome: string | null = loginAccountHome()): boolean {
  if (env[TEST_HARNESS_FLAG] === "1") return true;
  const home = env.HOME?.trim();
  if (!home) return false;
  // Unknown account home: nothing proves this is the owner's own session.
  if (!accountHome) return true;
  return canonical(home) !== canonical(accountHome);
}
