// The one-time setup code that pairs the first device of a self-hosted
// server (server/setup-code.ts, SessionRegistry.openSetupCode). Pure unit
// tests: a SessionRegistry on a temp file and an injected clock and log. No
// server, no child process.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LOCKOUT, normalizePairingCode, PAIRING_CODE_ALPHABET, SessionRegistry } from "./sessions.ts";
import { announceSetupCode, SETUP_CODE_LENGTH, SETUP_CODE_TTL_MS, setupCodeEligible, type SetupCodeContext } from "./setup-code.ts";

let dir: string;
let clock: number;
let registry: SessionRegistry;
let lines: string[];
const log = (line: string) => lines.push(line);
const file = () => join(dir, "sessions.json");

/** A plain self-hosted server: service trust by default, no owner sign-in. */
const SELF_HOSTED: SetupCodeContext = {
  desktopManaged: false, hostedWorkspace: false, cloudHome: false, localCli: false,
  loopbackTrust: "service", githubSignIn: false, adminEmailSignIn: false,
};

/** The code as the log shows it, or null. */
function loggedCode(): string | null {
  const match = /setup code: ([A-Z0-9-]+)/.exec(lines.join("\n"));
  return match ? match[1]! : null;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-setup-code-"));
  clock = 1_700_000_000_000;
  registry = new SessionRegistry({ file: file(), now: () => clock });
  lines = [];
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("who gets a setup code", () => {
  it("a self-hosted server with service trust and no owner sign-in", () => {
    expect(setupCodeEligible(SELF_HOSTED)).toBe(true);
  });

  it.each([
    ["the desktop app", { desktopManaged: true }],
    ["hattera web (the local CLI launcher)", { localCli: true }],
    ["a server whose local requests are the owner", { loopbackTrust: "owner" as const }],
    ["a hosted workspace", { hostedWorkspace: true }],
    ["an OMB Cloud home", { cloudHome: true }],
    ["a server with GitHub sign-in", { githubSignIn: true }],
    ["a server with admin email sign-in", { adminEmailSignIn: true }],
  ])("not %s", (_name, change) => {
    expect(setupCodeEligible({ ...SELF_HOSTED, ...change })).toBe(false);
  });
});

describe("announcing it at boot", () => {
  it("generates a code only while no owner device is paired, and logs it exactly once", () => {
    expect(announceSetupCode({ sessions: registry, context: SELF_HOSTED, log })).toBe(true);
    const code = loggedCode();
    expect(code).not.toBeNull();
    expect(lines.join("\n").split(code!).length - 1).toBe(1);
    expect(normalizePairingCode(code!)).toHaveLength(SETUP_CODE_LENGTH);
    expect([...normalizePairingCode(code!)].every((symbol) => PAIRING_CODE_ALPHABET.includes(symbol))).toBe(true);
  });

  it("generates nothing, and logs nothing, once an owner exists", () => {
    const owner = registry.exchange({ code: registry.openPairing().code, label: "Mac", source: "a" });
    expect(owner.ok).toBe(true);
    expect(announceSetupCode({ sessions: registry, context: SELF_HOSTED, log })).toBe(false);
    expect(lines).toEqual([]);
  });

  it("a device paired with chat scope only is not an owner", () => {
    registry.exchange({ code: registry.openPairing({ scopes: ["client"] }).code, label: "Phone", source: "a" });
    expect(announceSetupCode({ sessions: registry, context: SELF_HOSTED, log })).toBe(true);
  });

  it("generates nothing where it is not eligible", () => {
    expect(announceSetupCode({ sessions: registry, context: { ...SELF_HOSTED, localCli: true }, log })).toBe(false);
    expect(lines).toEqual([]);
  });

  it("an owner paired on an earlier boot is still an owner after a restart", () => {
    registry.exchange({ code: registry.openPairing().code, label: "Mac", source: "a" });
    registry.close();
    const restarted = new SessionRegistry({ file: file(), now: () => clock });
    expect(announceSetupCode({ sessions: restarted, context: SELF_HOSTED, log })).toBe(false);
  });

  it("a new boot while still unpaired gets a new code; the old one stops working", () => {
    announceSetupCode({ sessions: registry, context: SELF_HOSTED, log });
    const first = loggedCode()!;
    lines = [];
    announceSetupCode({ sessions: registry, context: SELF_HOSTED, log });
    const second = loggedCode()!;
    expect(second).not.toBe(first);
    expect(registry.exchange({ code: first, label: "Mac", source: "a" }).ok).toBe(false);
    expect(registry.exchange({ code: second, label: "Mac", source: "a" }).ok).toBe(true);
  });
});

describe("redeeming it", () => {
  const setup = () => {
    const opened = registry.openSetupCode();
    if (!opened) throw new Error("expected a setup code");
    return opened;
  };

  it("pairs the first device as the owner (admin scope), like an owner pairing code", () => {
    const { code } = setup();
    const paired = registry.exchange({ code, label: "Laptop", source: "203.0.113.5" });
    expect(paired.ok).toBe(true);
    if (!paired.ok) return;
    expect(paired.session.scopes).toEqual(["admin", "client"]);
    expect(registry.authenticate(paired.token)?.id).toBe(paired.session.id);
  });

  it("accepts what a person types: lowercase, spaces, no dashes", () => {
    const { code } = setup();
    expect(registry.exchange({ code: ` ${code.replace(/-/g, " ").toLowerCase()} `, label: "Laptop", source: "a" }).ok).toBe(true);
  });

  it("is single use", () => {
    const { code } = setup();
    expect(registry.exchange({ code, label: "Laptop", source: "a" }).ok).toBe(true);
    expect(registry.exchange({ code, label: "Thief", source: "b" })).toMatchObject({ ok: false, status: 401 });
  });

  it("expires after its lifetime", () => {
    const { code, expiresAt } = setup();
    expect(expiresAt).toBe(clock + SETUP_CODE_TTL_MS);
    clock += SETUP_CODE_TTL_MS;
    expect(registry.exchange({ code, label: "Laptop", source: "a" })).toMatchObject({ ok: false, status: 401 });
  });

  it("works until just before it expires", () => {
    const { code } = setup();
    clock += SETUP_CODE_TTL_MS - 1;
    expect(registry.exchange({ code, label: "Laptop", source: "a" }).ok).toBe(true);
  });

  it("stops working as soon as an owner pairs another way, and no new one opens", () => {
    const { code } = setup();
    registry.exchange({ code: registry.openPairing().code, label: "Mac", source: "a" });
    expect(registry.exchange({ code, label: "Late", source: "b" })).toMatchObject({ ok: false, status: 401 });
    expect(registry.openSetupCode()).toBeNull();
  });

  it("stops working when an owner signs in by email", () => {
    const { code } = setup();
    registry.issue({ label: "Mail", scopes: ["admin", "client"], email: "owner@example.test" });
    expect(registry.exchange({ code, label: "Late", source: "b" })).toMatchObject({ ok: false, status: 401 });
  });

  it("is not a browser sign-in window", () => {
    const { code } = setup();
    expect(registry.exchange({ code, label: "Laptop", source: "a", browser: true }).ok).toBe(false);
  });

  it("wrong codes are rate limited per source, and the lock holds even for the right code", () => {
    const { code } = setup();
    for (let i = 0; i < LOCKOUT.failures; i++) {
      expect(registry.exchange({ code: "WRONG-WRONG-WRONG-WRONG-WRONG-WRON", label: "x", source: "198.51.100.7" }).ok).toBe(false);
    }
    expect(registry.exchange({ code, label: "x", source: "198.51.100.7" })).toMatchObject({ ok: false, status: 429 });
    // Another source is not locked out by a bad neighbour, and the code survived the guessing.
    expect(registry.exchange({ code, label: "Laptop", source: "203.0.113.5" }).ok).toBe(true);
  });

  it("is stored hashed, never in plain text, and never written to disk", () => {
    const { code } = setup();
    const normalized = normalizePairingCode(code);
    const internals = JSON.stringify(registry);
    expect(internals).not.toContain(normalized);
    expect(internals).not.toContain(code);
    registry.exchange({ code: registry.openPairing({ scopes: ["client"] }).code, label: "persist", source: "a" });
    const onDisk = readFileSync(file(), "utf8");
    expect(onDisk).not.toContain(normalized);
  });

  it("is not listed among the open pairing windows (GET /api/auth/pairing)", () => {
    setup();
    expect(registry.openPairings()).toEqual([]);
    const ordinary = registry.openPairing({ label: "Kitchen iPad" });
    expect(registry.openPairings().map((pairing) => pairing.id)).toEqual([ordinary.id]);
  });
});
