// Pairing codes, sessions and stream tickets for clients that are not on
// this machine. The shape the iOS companion already proved (short-lived
// pairing → durable per-device credential, hashed at rest), generalized.
//
// A pairing code is 12 characters from a 32-symbol alphabet with no 0/O/1/I
// (60 bits), single use, five minutes. Exchanging it yields an opaque
// session token (`omb_sess_…`, 256 bits) that lives 30 days, renewed on use
// up to 180 days from pairing (`renew`); only its sha256 is stored. A stream ticket is a 5-minute single-use credential for the SSE
// endpoint, because EventSource cannot set headers. Failed exchanges are
// counted per source: ten in a minute lock that source out for a minute.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";

export type Scope = "admin" | "client";
export const SCOPES: readonly Scope[] = ["admin", "client"];

export const PAIRING_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const PAIRING_CODE_LENGTH = 12;
export const PAIRING_CODE_TTL_MS = 5 * 60_000;
/** The first-device setup code (openSetupCode): 24 symbols, 120 bits, so it
 * cannot be guessed online in its hour however many sources an attacker
 * spreads the guesses over. */
export const SETUP_CODE_LENGTH = 24;
export const SETUP_CODE_TTL_MS = 60 * 60_000;
/** A whole number of days from an environment variable, as milliseconds.
 * Anything that is not a whole number of days between 1 and 3650 falls back
 * to the default rather than being clamped, so a typo is not silently
 * turned into a policy. */
export function daysMs(value: string | undefined, fallbackDays: number): number {
  const days = Number(value);
  const ok = Number.isInteger(days) && days >= 1 && days <= 3650;
  return (ok ? days : fallbackDays) * 24 * 60 * 60_000;
}
/** How long a session lives after its last renewal. A session used with half
 * the term or less left is renewed for the full term again (see `renew`), so
 * a device in regular use keeps working; one that goes quiet lapses.
 * OMB_SESSION_TTL_DAYS overrides the 30-day default. */
export const SESSION_TTL_MS = daysMs(process.env.OMB_SESSION_TTL_DAYS, 30);
/** The most a session may live from the day it was paired, however often it
 * is used. Renewal never pushes a session past this, so a stolen cookie has a
 * bounded life and every device re-pairs occasionally. OMB_SESSION_MAX_DAYS
 * overrides the 180-day default. */
export const SESSION_MAX_AGE_MS = daysMs(process.env.OMB_SESSION_MAX_DAYS, 180);
/** Renewal is due once half the term or less is left. */
export const SESSION_RENEW_WHEN_LEFT_MS = SESSION_TTL_MS / 2;

/** Max-Age for a cookie that should die with its session: whole seconds, at least one. */
export function cookieMaxAgeSeconds(session: { expiresAt: number }, now = Date.now()): number {
  return Math.max(1, Math.floor((session.expiresAt - now) / 1000));
}
export const STREAM_TICKET_TTL_MS = 5 * 60_000;
/** Per-source slow-down only. A 60-bit code cannot be guessed online in
 * five minutes whatever the rate, so the lock exists to make noise visible,
 * not to protect the secret; it is kept short because sources are shared
 * (an office NAT, a proxy) and a long lock would let one bad neighbour keep
 * everyone else from pairing. */
export const LOCKOUT = { failures: 10, windowMs: 60_000, lockMs: 60_000 } as const;
/** A consumed code presented again with the SAME attempt id within this
 * window gets the same answer, so a lost response does not strand the
 * device. The attempt id is a random value the client made up for that one
 * attempt: without it there is no replay, and sharing an address with the
 * device is not enough to obtain its token. */
export const EXCHANGE_REPLAY_MS = 60_000;
/** Outstanding stream tickets per session; issuing more retires the oldest. */
export const MAX_STREAM_TICKETS_PER_SESSION = 5;
const LAST_SEEN_WRITE_INTERVAL_MS = 60_000;

const scopeSchema = z.enum(["admin", "client"]);

const sessionSchema = z.object({
  id: z.string().min(1),
  tokenHash: z.string().length(64),
  label: z.string().max(80),
  scopes: z.array(scopeSchema).min(1),
  createdAt: z.number(),
  lastSeenAt: z.number(),
  expiresAt: z.number(),
  /** Set when the session came from an account sign-in rather than a code. */
  userId: z.string().max(256).optional(),
  email: z.string().max(320).optional(),
  /** Set only by the internal verified-portal issuance path, never by email or pairing input. */
  membershipAuthority: z.literal("portal").optional(),
  /** A browser sign-in (PairingCode `browser`): accepted only as its browser's cookie, never as a bearer token. */
  cookieOnly: z.literal(true).optional(),
  /** Whose OMB Cloud a browser sign-in signed in to (its PairingCode `owner`). */
  owner: z.string().max(254).optional(),
});

const fileSchema = z.object({ version: z.literal(1), sessions: z.array(sessionSchema) });

export type SessionRecord = z.infer<typeof sessionSchema>;

/** What the UI may see: never the hash. */
export interface PublicSession {
  id: string;
  label: string;
  scopes: Scope[];
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  /** The account that signed in, when it was an account and not a code. */
  email?: string;
  /** Whose OMB Cloud a browser sign-in signed in to. */
  owner?: string;
}

export interface PairingCode {
  id: string;
  codeHash: string;
  /** The same window, in the shape a native app scans. One window, two
   * encodings: whichever arrives first consumes it. */
  credentialHash: string;
  scopes: Scope[];
  label: string;
  createdAt: number;
  expiresAt: number;
  /** A browser sign-in (an OMB Cloud page's "Use in your browser"): only a
   * browser sign-in redeems it, only by its credential, and a browser sign-in
   * redeems no other window. */
  browser?: true;
  /** A browser sign-in's owner, the OMB Cloud account's email, which the
   * sign-in page shows before anything is redeemed. */
  owner?: string;
  /** The first-device setup code (openSetupCode): admin scope, redeemed
   * only by its typed code and only while no owner device exists. */
  setup?: true;
}

export interface PublicPairing {
  id: string;
  label: string;
  scopes: Scope[];
  createdAt: number;
  expiresAt: number;
}

export type ExchangeResult =
  | { ok: true; token: string; session: PublicSession }
  | { ok: false; status: 401 | 403 | 429; code: "pairing_locked" | "pairing_code_invalid" | "cloud_personal"; error: string };

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** A device's name as the sessions list shows it: what a client sent, less
 * control and bidirectional-formatting characters. */
function deviceLabel(value: string | undefined): string {
  return (value ?? "").replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "").trim();
}

function sameDigest(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** 12 symbols (or `length`), rejection-sampled so every symbol is equally likely. */
export function generatePairingCode(length = PAIRING_CODE_LENGTH): string {
  const limit = Math.floor(256 / PAIRING_CODE_ALPHABET.length) * PAIRING_CODE_ALPHABET.length;
  let code = "";
  while (code.length < length) {
    for (const byte of randomBytes(length)) {
      if (byte >= limit) continue;
      code += PAIRING_CODE_ALPHABET[byte % PAIRING_CODE_ALPHABET.length];
      if (code.length === length) break;
    }
  }
  return code;
}

/** The prefix that tells the two encodings apart on the wire. A credential is
 * matched byte for byte; only a typed code is normalized. */
export const PAIRING_CREDENTIAL_PREFIX = "omb_pair_";

/** The same pairing window as a 256-bit secret, for a QR a native app scans
 * rather than a code a person reads out. 9 + 43 characters: the Android
 * companion checks that length exactly (android/core Connection.kt). */
export function generatePairingCredential(): string {
  return `${PAIRING_CREDENTIAL_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function isPairingCredential(value: string): boolean {
  return value.startsWith(PAIRING_CREDENTIAL_PREFIX);
}

/** Accept what a human typed: dashes, spaces, lowercase, lookalikes. */
export function normalizePairingCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .replace(/0/g, "O")
    .replace(/1/g, "I");
}

/** XXXX-XXXX-XXXX, easier to read out loud. */
export function formatPairingCode(code: string): string {
  return code.match(/.{1,4}/g)?.join("-") ?? code;
}

function publicSession(record: SessionRecord): PublicSession {
  const view: PublicSession = {
    id: record.id,
    label: record.label,
    scopes: [...record.scopes],
    createdAt: record.createdAt,
    lastSeenAt: record.lastSeenAt,
    expiresAt: record.expiresAt,
  };
  if (record.email) view.email = record.email;
  if (record.owner) view.owner = record.owner;
  return view;
}

export type EmailScopesResolver = (email: string) => readonly Scope[] | null;
export interface SessionStoreOptions {
  file: string;
  now?: () => number;
  emailScopes?: EmailScopesResolver;
  /** One membership snapshot per revalidation pass, not per session. */
  emailScopesSnapshot?: () => EmailScopesResolver;
  portalMembership?: boolean;
  /** PostgreSQL mode loads before construction and saves through an async queue. */
  external?: {
    initial: unknown;
    restoreAccounts: boolean;
    save: (snapshot: { version: 1; sessions: SessionRecord[] }) => Promise<void>;
    close: () => Promise<void>;
  };
}

export class SessionRegistry {
  private sessions: SessionRecord[] = [];
  private pairings: PairingCode[] = [];
  private tickets = new Map<string, { sessionId: string; expiresAt: number }>();
  private failures = new Map<string, { count: number; windowStart: number; lockedUntil: number }>();
  private replays: Array<{ codeHash: string; attemptId: string; browser: boolean; result: ExchangeResult; expiresAt: number }> = [];
  private readonly onRevoked = new Set<(sessionId: string) => void>();
  private lastSeenWrites = new Map<string, number>();
  private readonly now: () => number;
  private readonly options: SessionStoreOptions;
  private readonly openMarker: string;
  private closed = false;
  private pendingSave: Promise<void> = Promise.resolve();
  private storageError: unknown = null;
  /** Set on an OMB Cloud home (requireAdmin): only admin scope, anywhere. */
  private adminOnly: string | null = null;

  // No parameter properties: the server runs this file under Node's
  // strip-only TypeScript mode, which only erases types.
  constructor(options: SessionStoreOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.openMarker = `${options.file}.open`;
    if (options.external) this.load(options.external.restoreAccounts);
    else {
      const unclean = existsSync(this.openMarker);
      try {
        mkdirSync(dirname(options.file), { recursive: true, mode: 0o700 });
        // Establish the guard before accepting any persisted bearer. Even if
        // every subsequent write fails, an unclean restart will see this marker.
        writeFileAtomic(this.openMarker, "Session registry is open.\n", { mode: 0o600 });
        this.syncDirectory();
      } catch {
        throw new Error("Could not establish safe session storage.");
      }
      this.load(!unclean);
    }
    this.revalidateEmailSessions();
  }

  private load(restoreAccounts: boolean): void {
    let raw: unknown;
    if (this.options.external) raw = this.options.external.initial;
    else {
      if (!existsSync(this.options.file)) return;
      try {
        raw = JSON.parse(readFileSync(this.options.file, "utf8"));
      } catch {
        return; // unreadable: start empty rather than refuse to boot; pairing again is cheap
      }
    }
    const parsed = fileSchema.safeParse(raw);
    if (this.options.external && raw !== undefined && !parsed.success) throw new Error("PostgreSQL session snapshot is invalid.");
    if (parsed.success) this.sessions = parsed.data.sessions.filter(session => restoreAccounts || (session.email === undefined && session.userId === undefined));
  }

  private syncDirectory(): void {
    // Windows does not expose directory fsync. The open marker still guards
    // normal process crashes; no stronger power-loss guarantee is claimed.
    if (process.platform === "win32") return;
    const fd = openSync(dirname(this.options.file), "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  /** Atomic write, owner-only, directory owner-only. */
  private persist(): void {
    if (this.closed) throw new Error("Session registry is closed.");
    if (this.options.external) {
      if (this.storageError) throw new Error("Session storage is unavailable.");
      const snapshot = { version: 1 as const, sessions: this.sessions.map((session) => ({ ...session, scopes: [...session.scopes] })) };
      this.pendingSave = this.pendingSave.then(() => this.options.external!.save(snapshot)).catch((error: unknown) => {
        this.storageError = error;
      });
      return;
    }
    const dir = dirname(this.options.file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(this.options.file, JSON.stringify({ version: 1, sessions: this.sessions }, null, 2) + "\n", { mode: 0o600 });
    this.syncDirectory();
  }

  /** Call after HTTP/stream shutdown. A failed close leaves the open marker,
   * so account sessions require fresh sign-in after restart. Paired devices
   * remain durable. Never remove the marker before the reduced set is saved. */
  close(): void {
    if (this.closed) return;
    if (this.options.external) throw new Error("PostgreSQL session storage must be closed asynchronously.");
    try {
      this.revalidateEmailSessions();
      this.persist();
      unlinkSync(this.openMarker);
      this.closed = true;
      // A marker deletion lost on power failure causes extra sign-in only;
      // the session file and its rename were fsynced before removal.
    } catch {
      throw new Error("Could not safely close session storage.");
    }
  }

  async flush(): Promise<void> {
    await this.pendingSave;
    if (this.storageError) throw new Error("Session storage is unavailable.");
  }

  async closeAsync(): Promise<void> {
    if (!this.options.external) { this.close(); return; }
    if (this.closed) return;
    this.revalidateEmailSessions();
    this.persist();
    await this.flush();
    await this.options.external.close();
    this.closed = true;
  }

  private prune(): void {
    if (this.storageError) throw new Error("Session storage is unavailable.");
    this.revalidateEmailSessions();
    const now = this.now();
    this.pairings = this.pairings.filter((p) => p.expiresAt > now);
    this.replays = this.replays.filter((r) => r.expiresAt > now);
    for (const [hash, ticket] of this.tickets) if (ticket.expiresAt <= now) this.tickets.delete(hash);
    for (const [source, entry] of this.failures) {
      if (entry.lockedUntil <= now && now - entry.windowStart > LOCKOUT.windowMs) this.failures.delete(source);
    }
    const expired = this.sessions.filter((s) => s.expiresAt <= now);
    if (expired.length) {
      this.sessions = this.sessions.filter((s) => s.expiresAt > now);
      for (const s of expired) this.forget(s.id);
      this.persist();
    }
  }

  /** Called with a session id whenever it stops being valid (revoked,
   * logged out, expired), so open streams can be closed. */
  onSessionRevoked(listener: (sessionId: string) => void): () => void {
    this.onRevoked.add(listener);
    return () => this.onRevoked.delete(listener);
  }

  private forget(sessionId: string): void {
    this.lastSeenWrites.delete(sessionId);
    for (const [hash, ticket] of this.tickets) if (ticket.sessionId === sessionId) this.tickets.delete(hash);
    for (const listener of this.onRevoked) listener(sessionId);
  }

  /** From now on no pairing window, sign-in or session without admin scope
   * is opened, redeemed, issued or accepted; `refusal` says why (an OMB
   * Cloud home is personal: server/cloud-owner.ts). Sessions stored without
   * it stop authenticating; the caller revokes them. */
  requireAdmin(refusal: string): void {
    this.adminOnly = refusal;
  }

  private personal(scopes: readonly Scope[]): boolean {
    return this.adminOnly !== null && !scopes.includes("admin");
  }

  private refusePersonal(scopes: readonly Scope[]): void {
    if (this.personal(scopes)) throw Object.assign(new Error(this.adminOnly!), { status: 403, code: "cloud_personal" });
  }

  // ── pairing ────────────────────────────────────────────────────────────

  openPairing(input: { scopes?: Scope[]; label?: string; ttlMs?: number; browser?: boolean; owner?: string } = {}): { id: string; code: string; credential: string; expiresAt: number } {
    this.prune();
    const now = this.now();
    const code = generatePairingCode();
    const credential = generatePairingCredential();
    const scopes = input.scopes?.length ? [...new Set(input.scopes)] : [...SCOPES];
    this.refusePersonal(scopes);
    const pairing: PairingCode = {
      id: randomUUID(),
      codeHash: sha256(code),
      credentialHash: sha256(credential),
      scopes,
      label: (input.label ?? "").trim().slice(0, 80),
      createdAt: now,
      expiresAt: now + (input.ttlMs ?? PAIRING_CODE_TTL_MS),
      ...(input.browser ? { browser: true as const, ...(input.owner ? { owner: input.owner } : {}) } : {}),
    };
    this.pairings.push(pairing);
    return { id: pairing.id, code, credential, expiresAt: pairing.expiresAt };
  }

  /** The first device's setup code on a self-hosted server
   * (server/setup-code.ts): one admin pairing window with a longer code
   * (SETUP_CODE_LENGTH symbols) and a longer life, opened only
   * while no owner device exists. Opening it again replaces the previous
   * one. Only its digest is kept, in memory; the caller shows the code once.
   * It closes as soon as any owner session exists, however that came about. */
  openSetupCode(input: { ttlMs?: number; length?: number } = {}): { code: string; expiresAt: number } | null {
    const ttlMs = input.ttlMs ?? SETUP_CODE_TTL_MS;
    this.prune();
    this.pairings = this.pairings.filter((p) => !p.setup);
    if (this.hasOwner()) return null;
    const now = this.now();
    const code = generatePairingCode(input.length ?? SETUP_CODE_LENGTH);
    this.pairings.push({
      id: randomUUID(),
      codeHash: sha256(code),
      // No native-app encoding: the code is typed from the server log. A
      // digest of a secret nobody holds keeps the record's shape.
      credentialHash: sha256(generatePairingCredential()),
      scopes: [...SCOPES],
      label: "",
      createdAt: now,
      expiresAt: now + ttlMs,
      setup: true,
    });
    return { code: formatPairingCode(code), expiresAt: now + ttlMs };
  }

  /** The setup code that was logged still works. */
  setupCodeOpen(): boolean {
    this.prune();
    return this.pairings.some((p) => p.setup === true);
  }

  /** A live session with admin scope exists: this server has an owner. */
  hasOwner(): boolean {
    this.prune();
    const now = this.now();
    return this.sessions.some((s) => s.expiresAt > now && s.scopes.includes("admin") && !this.personal(s.scopes));
  }

  /** Once anyone holds admin scope the setup code has done its job. */
  private closeSetupOnOwner(scopes: readonly Scope[]): void {
    if (scopes.includes("admin")) this.pairings = this.pairings.filter((p) => !p.setup);
  }

  openPairings(): PublicPairing[] {
    this.prune();
    // The setup code's window is not one an admin opened; it is not listed.
    return this.pairings.filter((p) => !p.setup).map((p) => ({ id: p.id, label: p.label, scopes: [...p.scopes], createdAt: p.createdAt, expiresAt: p.expiresAt }));
  }

  /** What a browser sign-in's page shows before anything is redeemed: whose
   * Cloud it signs in to. Only a browser sign-in's 256-bit credential can
   * match, so this consumes nothing and counts toward no lockout. */
  previewBrowserSignIn(credential: string): { owner: string | null; expiresAt: number } | null {
    this.prune();
    if (!isPairingCredential(credential)) return null;
    const presented = sha256(credential);
    const pairing = this.pairings.find((p) => p.browser === true && sameDigest(p.credentialHash, presented));
    return pairing ? { owner: pairing.owner ?? null, expiresAt: pairing.expiresAt } : null;
  }

  cancelPairing(id: string): boolean {
    const before = this.pairings.length;
    this.pairings = this.pairings.filter((p) => p.id !== id);
    return this.pairings.length !== before;
  }

  /** Sources with recent failures (for tests and diagnostics; never the codes). */
  failureSources(): string[] {
    this.prune();
    return [...this.failures.keys()];
  }

  private lockState(source: string): { locked: boolean; retryAfterMs: number } {
    const entry = this.failures.get(source);
    if (!entry) return { locked: false, retryAfterMs: 0 };
    const now = this.now();
    if (entry.lockedUntil > now) return { locked: true, retryAfterMs: entry.lockedUntil - now };
    return { locked: false, retryAfterMs: 0 };
  }

  private recordFailure(source: string): void {
    const now = this.now();
    const entry = this.failures.get(source) ?? { count: 0, windowStart: now, lockedUntil: 0 };
    if (now - entry.windowStart > LOCKOUT.windowMs) {
      entry.count = 0;
      entry.windowStart = now;
    }
    entry.count += 1;
    if (entry.count >= LOCKOUT.failures) {
      entry.lockedUntil = now + LOCKOUT.lockMs;
      entry.count = 0;
      entry.windowStart = now;
    }
    this.failures.set(source, entry);
  }

  /** Turn a pairing code into a session. `source` identifies the caller for
   * the lockout (an IP); `label` names the device in the sessions list. */
  /** `label` is what the client asked to be called; the code's own label
   * (set by whoever minted it) comes next; `fallbackLabel` (derived from the
   * user agent) last. `browser`: this is a browser sign-in (PairingCode
   * `browser`), which redeems only a window opened for one. */
  exchange(input: { code: string; label: string; source: string; fallbackLabel?: string; attemptId?: string; browser?: boolean }): ExchangeResult {
    this.prune();
    const now = this.now();
    // A credential is hashed as presented. Normalizing it would be actively
    // unsafe: normalizePairingCode folds 0 to O and 1 to I, which both
    // destroys a base64url secret and maps distinct secrets onto one digest.
    const presented = isPairingCredential(input.code)
      ? sha256(input.code)
      : sha256(normalizePairingCode(input.code));
    const browser = input.browser === true;
    const attemptId = typeof input.attemptId === "string" && /^[\w-]{8,64}$/.test(input.attemptId) ? input.attemptId : null;
    const replay = attemptId ? this.replays.find((r) => r.attemptId === attemptId && r.browser === browser && sameDigest(r.codeHash, presented)) : undefined;
    if (replay) return replay.result;
    const lock = this.lockState(input.source);
    if (lock.locked) {
      const seconds = Math.ceil(lock.retryAfterMs / 1000);
      return { ok: false, status: 429, code: "pairing_locked", error: `too many failed pairing attempts from your address; try again in ${seconds}s` };
    }
    const index = this.pairings.findIndex((p) => (p.browser === true) === browser &&
      ((!p.setup && sameDigest(p.credentialHash, presented)) || (!p.browser && sameDigest(p.codeHash, presented))));
    if (index < 0) {
      this.recordFailure(input.source);
      return { ok: false, status: 401, code: "pairing_code_invalid", error: "pairing code is wrong or has expired; create a new one on the server" };
    }
    const [pairing] = this.pairings.splice(index, 1); // single use
    this.failures.delete(input.source);
    if (this.personal(pairing.scopes)) return { ok: false, status: 403, code: "cloud_personal", error: this.adminOnly! };
    const token = `omb_sess_${randomBytes(32).toString("base64url")}`;
    const record: SessionRecord = {
      id: randomUUID(),
      tokenHash: sha256(token),
      label: (deviceLabel(input.label) || deviceLabel(pairing.label) || deviceLabel(input.fallbackLabel) || "Unnamed device").slice(0, 80),
      scopes: [...pairing.scopes],
      createdAt: now,
      lastSeenAt: now,
      // The absolute cap applies from the first term, so a TTL configured
      // longer than the cap does not hand out a session the cap forbids.
      expiresAt: now + Math.min(SESSION_TTL_MS, SESSION_MAX_AGE_MS),
      ...(pairing.browser ? { cookieOnly: true as const, ...(pairing.owner ? { owner: pairing.owner } : {}) } : {}),
    };
    this.sessions.push(record);
    this.lastSeenWrites.set(record.id, now); // the exchange itself was the first sighting
    this.closeSetupOnOwner(record.scopes);
    this.persist();
    const result: ExchangeResult = { ok: true, token, session: publicSession(record) };
    if (attemptId) this.replays.push({ codeHash: presented, attemptId, browser, result, expiresAt: now + EXCHANGE_REPLAY_MS });
    return result;
  }

  /** A session from a verified account sign-in (server/account-signin.ts)
   * rather than a pairing code: same token, same term, same gates. */
  issue(input: { label: string; scopes: Scope[]; userId?: string; email?: string }): { token: string; session: PublicSession } {
    return this.issueAccount(input);
  }

  /** Internal hosted-bridge seam: call only after consuming a verified,
   * workspace-bound PKCE grant. No HTTP route accepts this marker as input. */
  issuePortal(input: { email: string; grant: string; scopes: Scope[] }): { token: string; session: PublicSession } {
    if (!/^[A-Za-z0-9_-]{43}$/.test(input.grant) || !input.email) throw new Error("A verified portal identity is required");
    return this.issueAccount({ label: "Hosted workspace", email: input.email, userId: `portal:${input.grant}`, scopes: input.scopes }, "portal");
  }

  private issueAccount(input: { label: string; scopes: Scope[]; userId?: string; email?: string }, membershipAuthority?: "portal"): { token: string; session: PublicSession } {
    this.refusePersonal(input.scopes);
    this.prune();
    const now = this.now();
    const token = `omb_sess_${randomBytes(32).toString("base64url")}`;
    const record: SessionRecord = {
      id: randomUUID(),
      tokenHash: sha256(token),
      label: (deviceLabel(input.label) || "Unnamed device").slice(0, 80),
      scopes: [...new Set(input.scopes)],
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + Math.min(SESSION_TTL_MS, SESSION_MAX_AGE_MS),
    };
    if (input.userId) record.userId = input.userId;
    if (input.email) record.email = input.email;
    if (membershipAuthority) record.membershipAuthority = membershipAuthority;
    this.sessions.push(record);
    this.lastSeenWrites.set(record.id, now);
    this.closeSetupOnOwner(record.scopes);
    this.persist();
    return { token, session: publicSession(record) };
  }

  /** The pairing lockout, for other code-like exchanges on the same source. */
  attemptAllowed(source: string): { ok: true } | { ok: false; retryAfterMs: number } {
    const lock = this.lockState(source);
    return lock.locked ? { ok: false, retryAfterMs: lock.retryAfterMs } : { ok: true };
  }

  noteFailure(source: string): void {
    this.recordFailure(source);
  }

  clearFailures(source: string): void {
    this.failures.delete(source);
  }

  // ── sessions ───────────────────────────────────────────────────────────

  /** Email membership is live, not a thirty-day grant. Losing any issued
   * scope revokes the token and its streams; signing in again obtains the
   * new role. Promotions never widen existing credentials. Pairing sessions
   * have no email and remain independent of the hosted sign-in list. */
  revalidateEmailSessions(): void {
    if (this.closed) throw new Error("Session registry is closed.");
    const eligible = this.sessions.filter(session => session.email !== undefined && !(this.options.portalMembership && session.membershipAuthority === "portal"));
    if (!eligible.length) return;
    let resolveScopes = this.options.emailScopes;
    try {
      if (this.options.emailScopesSnapshot) resolveScopes = this.options.emailScopesSnapshot();
    } catch {
      resolveScopes = undefined; // Never fall back to stale membership after a failed snapshot.
    }
    const revoked = eligible.filter((session) => {
      try {
        const allowed = resolveScopes?.(session.email!);
        return !allowed || session.scopes.some((scope) => !allowed.includes(scope));
      } catch {
        return true; // missing or unreadable membership must fail closed
      }
    });
    if (!revoked.length) return;
    const ids = new Set(revoked.map((session) => session.id));
    this.sessions = this.sessions.filter((session) => !ids.has(session.id));
    for (const session of revoked) this.forget(session.id);
    try {
      this.persist();
    } catch {
      // Revocation stays effective in memory and streams close. The boot
      // marker prevents old account bearers from reviving after an unclean
      // restart, even if membership is later restored and all writes failed.
      console.error("Could not persist email session revocation.");
    }
  }

  authenticate(token: string | undefined): SessionRecord | null {
    if (!token) return null;
    if (this.storageError) throw new Error("Session storage is unavailable.");
    this.revalidateEmailSessions();
    const hash = sha256(token);
    const now = this.now();
    const record = this.sessions.find((s) => sameDigest(s.tokenHash, hash));
    if (!record || record.expiresAt <= now || this.personal(record.scopes)) return null;
    const lastWrite = this.lastSeenWrites.get(record.id) ?? 0;
    if (now - lastWrite >= LAST_SEEN_WRITE_INTERVAL_MS) {
      record.lastSeenAt = now;
      this.lastSeenWrites.set(record.id, now);
      this.persist();
    }
    return record;
  }

  /** Sliding expiry. Called by the request gate once a request has passed
   * the origin and scope checks (so a rejected request never extends
   * anything): a still-valid session with half its term or less left is
   * renewed for the full term, capped at SESSION_MAX_AGE_MS from pairing.
   * Nothing expired is revived. Writes at most once per half-term, so it
   * adds nothing to the last-seen traffic. Returns whether it renewed. */
  renew(sessionId: string): boolean {
    this.revalidateEmailSessions();
    const record = this.sessions.find((s) => s.id === sessionId);
    const now = this.now();
    if (!record || record.expiresAt <= now) return false;
    if (record.expiresAt - now > SESSION_RENEW_WHEN_LEFT_MS) return false;
    const next = Math.min(now + SESSION_TTL_MS, record.createdAt + SESSION_MAX_AGE_MS);
    if (next <= record.expiresAt) return false; // already at the absolute cap
    record.expiresAt = next;
    record.lastSeenAt = now;
    this.lastSeenWrites.set(record.id, now);
    this.persist();
    return true;
  }

  /** Still valid right now (prunes expiry first). */
  isLive(sessionId: string): boolean {
    this.prune();
    return this.sessions.some((s) => s.id === sessionId && !this.personal(s.scopes));
  }

  list(): PublicSession[] {
    this.prune();
    return this.sessions.map(publicSession);
  }

  revoke(id: string): boolean {
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((s) => s.id !== id);
    if (this.sessions.length === before) return false;
    this.forget(id);
    this.persist();
    return true;
  }

  /** A changed or removed GitHub owner must not keep a previous owner's grant. */
  revokeOtherGithubOwners(ownerId: string | null): void {
    const revoked = this.sessions.filter((session) => session.userId?.startsWith("github:") && session.userId !== (ownerId === null ? null : `github:${ownerId}`));
    if (!revoked.length) return;
    const ids = new Set(revoked.map((session) => session.id));
    this.sessions = this.sessions.filter((session) => !ids.has(session.id));
    for (const session of revoked) this.forget(session.id);
    this.persist();
  }

  // ── stream tickets ─────────────────────────────────────────────────────

  issueStreamTicket(sessionId: string): { ticket: string; expiresAt: number } {
    this.prune();
    const mine = [...this.tickets].filter(([, t]) => t.sessionId === sessionId).sort((a, b) => a[1].expiresAt - b[1].expiresAt);
    for (const [hash] of mine.slice(0, Math.max(0, mine.length - (MAX_STREAM_TICKETS_PER_SESSION - 1)))) this.tickets.delete(hash);
    const ticket = `omb_tick_${randomBytes(24).toString("base64url")}`;
    const expiresAt = this.now() + STREAM_TICKET_TTL_MS;
    this.tickets.set(sha256(ticket), { sessionId, expiresAt });
    return { ticket, expiresAt };
  }

  /** Single use: a reconnecting client asks for a fresh ticket first. */
  redeemStreamTicket(ticket: string): SessionRecord | null {
    this.prune();
    const hash = sha256(ticket);
    const entry = this.tickets.get(hash);
    if (!entry) return null;
    this.tickets.delete(hash);
    const now = this.now();
    const record = this.sessions.find((s) => s.id === entry.sessionId);
    return record && record.expiresAt > now && !this.personal(record.scopes) ? record : null;
  }
}
