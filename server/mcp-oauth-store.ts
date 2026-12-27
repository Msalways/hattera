// Sign-in state for URL MCP servers, kept apart from config.json so a
// pasted or exported config never carries a token. One owner-only file:
// per server, the URL it was signed in for (a token never follows the
// entry to another address), the client it signed in as, and its tokens.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";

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

/** The file is there but cannot be read. Nothing is written over it. */
export class UnreadableSignIns extends Error {
  constructor() {
    super("The saved sign-ins cannot be read, so nothing was changed.");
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
    const record = recordFrom(this.read()?.servers[name]);
    return record?.url === url ? record : undefined;
  }

  /** Whether somebody is signed in under this name, at whatever URL. */
  holdsTokens(name: string): boolean {
    return recordFrom(this.read()?.servers[name])?.tokens !== undefined;
  }

  put(name: string, record: McpOAuthRecord): void {
    const data = this.toChange();
    data.servers[name] = recordSchema.parse(record);
    this.write(data);
  }

  /** The number of the sign-in there is now; one from before they had numbers
   * gets its own here. Undefined when nobody is signed in. */
  signInNumber(name: string, url: string): string | undefined {
    const { servers } = this.toChange();
    const record = recordFrom(servers[name]);
    if (!record && Object.hasOwn(servers, name)) throw new UnreadableSignIns();
    if (!record?.tokens || record.url !== url) return undefined;
    if (record.signIn) return record.signIn;
    const signIn = randomUUID();
    this.put(name, { ...record, signIn });
    return signIn;
  }

  salt(): string {
    const data = this.toChange();
    if (data.salt) return data.salt;
    const salt = randomBytes(32).toString("base64url");
    this.write({ ...data, salt });
    return salt;
  }

  delete(name: string): void {
    const data = this.toChange();
    if (!Object.hasOwn(data.servers, name)) return;
    delete data.servers[name];
    this.write(data);
  }

  // Read through on every call: the file is small, and another process
  // (the config CLI, a second window's server) may have changed it.
  // Undefined when it is there but cannot be read; only a missing one is empty.
  private read(): StoreFile | undefined {
    try {
      return fileSchema.safeParse(JSON.parse(readFileSync(this.file, "utf8"))).data;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? { servers: {} } : undefined;
    }
  }

  private toChange(): StoreFile {
    const data = this.read();
    if (!data) throw new UnreadableSignIns();
    return data;
  }

  private write(data: StoreFile): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileAtomic(this.file, JSON.stringify(data, null, 2), { mode: 0o600 });
  }
}
