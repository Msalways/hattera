// A fake macOS `security` for test processes: the belt to server/test-copy.ts's
// braces. A test copy of Hattera never reads the owner's login keychain, and
// if anything it starts still runs `security`, this fake answers first on
// PATH: it records the call and exits 1, and the setup or harness that put it
// there fails the run.
//
// Only on macOS, where `security` (/usr/bin/security) opens the real keychain.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

export interface FakeSecurity {
  /** The folder to put first on PATH. */
  dir: string;
  /** Every recorded call, one line of arguments each. */
  calls(): string[];
  /** Throws when anything ran `security`, naming the calls. */
  assertNeverCalled(who: string): void;
}

/** Install the fake under `parent`. Null off macOS. */
export function installFakeSecurity(parent: string, platform: NodeJS.Platform = process.platform): FakeSecurity | null {
  if (platform !== "darwin") return null;
  const dir = join(parent, "fake-security-bin");
  const log = join(parent, "fake-security-calls.log");
  if (log.includes("'")) throw new Error(`fake security cannot log to ${log}`);
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "security");
  writeFileSync(script, [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> '${log}'`,
    'echo "fake security: a test copy of Hattera must never read the macOS keychain" >&2',
    "exit 1",
    "",
  ].join("\n"));
  chmodSync(script, 0o755);
  const calls = () => {
    try {
      return readFileSync(log, "utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  return {
    dir,
    calls,
    assertNeverCalled(who) {
      const made = calls();
      if (made.length) {
        throw new Error(`${who} ran the macOS keychain tool \`security\` ${made.length} time(s): ${made.join(" | ")}. A test copy of Hattera must never read the keychain (server/test-copy.ts).`);
      }
    },
  };
}

/** `path` with the fake's folder first. */
export function pathWithFakeSecurity(fake: FakeSecurity | null, path: string | undefined): string | undefined {
  if (!fake) return path;
  return path ? `${fake.dir}${delimiter}${path}` : fake.dir;
}
