// Sign-in state for URL MCP servers, kept apart from config.json so a
// pasted or exported config never carries a token. One owner-only file:
// per server, the URL it was signed in for (a token never follows the
// entry to another address), the client it signed in as, and its tokens.
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

import { renameWithRetry, writeFileAtomic } from "./atomic.ts";

const tokensSchema = z.object({
  access: z.string().min(1),
  refresh: z.string().min(1).optional(),
  expiresAt: z.number().optional(),
  scope: z.string().optional(),
});

const recordSchema = z.object({
  url: z.string(),
  state: z.enum(["needs-sign-in", "signed-in"]),
  issuer: z.string().optional(),
  clientId: z.string().optional(),
  /** How a pre-registered app with a secret proves itself at the token
   * endpoint. The secret stays in config.json; it is never kept here. */
  tokenAuth: z.enum(["client_secret_post", "client_secret_basic"]).optional(),
  redirectUri: z.string().optional(),
  tokenEndpoint: z.string().optional(),
  revocationEndpoint: z.string().optional(),
  tokens: tokensSchema.optional(),
  /** This sign-in's own number. It stays while the tokens are renewed; the
   * next sign-in, also to the same account, has another. */
  signIn: z.string().optional(),
});

/** The records are read one by one, and whatever is not known here is kept as
 * it was: a file from a later version comes back whole. */
const fileSchema = z.looseObject({
  servers: z.record(z.string(), z.unknown()).default({}),
  /** Goes into every fingerprint, so that no key can be guessed from one. */
  salt: z.string().min(1).optional(),
});

export type McpOAuthTokens = z.infer<typeof tokensSchema>;
export type McpOAuthRecord = z.infer<typeof recordSchema>;
type StoreFile = z.infer<typeof fileSchema>;

/** The file is there but cannot be read. Nothing is written over it. `damaged`:
 * it could be opened, and what is in it is no file of sign-ins. */
export class UnreadableSignIns extends Error {
  readonly damaged: boolean;

  constructor(damaged = false) {
    super("The saved sign-ins cannot be read, so nothing was changed.");
    this.damaged = damaged;
  }
}

const recordFrom = (value: unknown): McpOAuthRecord | undefined => recordSchema.safeParse(value).data;

export class McpOAuthStore {
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  /** The record for this server, only while it is still for this URL. */
  get(name: string, url: string): McpOAuthRecord | undefined {
    const record = recordFrom(this.readable()?.servers[name]);
    return record?.url === url ? record : undefined;
  }

  /** Whether somebody is signed in under this name, at whatever URL. */
  holdsTokens(name: string): boolean {
    return recordFrom(this.readable()?.servers[name])?.tokens !== undefined;
  }

  /** Whether somebody is signed in at one of these addresses under another name. */
  holdsTokensFor(urls: readonly string[], except: string): boolean {
    return urls.length > 0 && Object.entries(this.readable()?.servers ?? {}).some(([name, raw]) => {
      const record = name === except ? undefined : recordFrom(raw);
      return record?.tokens !== undefined && urls.includes(record.url);
    });
  }

  /** Whether there is anything to go by; a missing file is empty, not that. */
  isReadable(): boolean {
    return this.readable() !== undefined;
  }

  /** Keeps the sign-in a person has just made. For that, and for nothing else,
   * a damaged file is set aside and a new one started; true when it was. */
  signIn(name: string, record: McpOAuthRecord): boolean {
    let setAside = false;
    try {
      this.read();
    } catch (error) {
      if (!(error instanceof UnreadableSignIns) || !error.damaged) throw error;
      // It may still hold tokens. workspace-backup-policy.ts knows this name.
      chmodSync(this.file, 0o600);
      renameWithRetry(this.file, `${this.file}.damaged-${new Date().toISOString().replace(/[:.]/g, "-")}`);
      setAside = true;
    }
    this.put(name, record);
    return setAside;
  }

  put(name: string, record: McpOAuthRecord): void {
    const data = this.read();
    data.servers[name] = recordSchema.parse(record);
    this.write(data);
  }

  /** The number of the sign-in there is now; one from before they had numbers
   * gets its own here. Undefined when nobody is signed in. */
  signInNumber(name: string, url: string): string | undefined {
    const { servers } = this.read();
    const record = recordFrom(servers[name]);
    if (!record && Object.hasOwn(servers, name)) throw new UnreadableSignIns();
    if (!record?.tokens || record.url !== url) return undefined;
    if (record.signIn) return record.signIn;
    const signIn = randomUUID();
    this.put(name, { ...record, signIn });
    return signIn;
  }

  salt(): string {
    const data = this.read();
    if (data.salt) return data.salt;
    const salt = randomBytes(32).toString("base64url");
    this.write({ ...data, salt });
    return salt;
  }

  delete(name: string): void {
    const data = this.read();
    if (!Object.hasOwn(data.servers, name)) return;
    delete data.servers[name];
    this.write(data);
  }

  // Read through on every call: the file is small, and another process
  // (the config CLI, a second window's server) may have changed it.
  // Throws when it is there but cannot be read; only a missing one is empty.
  private read(): StoreFile {
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { servers: {} };
      throw new UnreadableSignIns();
    }
    try {
      return fileSchema.parse(JSON.parse(text));
    } catch {
      throw new UnreadableSignIns(true);
    }
  }

  private readable(): StoreFile | undefined {
    try {
      return this.read();
    } catch {
      return undefined;
    }
  }

  private write(data: StoreFile): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileAtomic(this.file, JSON.stringify(data, null, 2), { mode: 0o600 });
  }
}
