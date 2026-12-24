import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Leaves a fixture home's Grok signed in, as fake-grok-login-cli.ts does:
 * the driver reads the sign-in from this file, and a turn on a signed-out
 * engine never starts (turn-engine-check.ts). Not a credential. */
export function signInFakeGrok(home: string): void {
  mkdirSync(join(home, ".grok"), { recursive: true });
  writeFileSync(join(home, ".grok", "auth.json"), "{\"fixture\":\"offline, not a credential\"}\n", { mode: 0o600 });
}
