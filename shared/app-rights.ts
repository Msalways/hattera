// What a bot may do in the apps it was given: the record of it, as it is kept
// on the bot. server/connections/rights.ts judges each call by it.

/** What a tool of an app can do. The first that fits, and one that can do
 * several has all of them:
 * delete: something can be gone, or not be put right again.
 * send: it addresses someone, lets people see or reach what they could not
 *   before, or takes effect outside the app.
 * change: it makes or alters a record inside the app, which can be put right
 *   again. It stays a change when the app itself tells others about it.
 * read: it only looks. */
export type AppRight = "read" | "change" | "send" | "delete";

/** A yes from now on. It holds only while all three are as they were shown. */
export interface AppYes {
  /** Which app, and signed in as whom (McpOAuthManager.fingerprint). */
  for: string;
  /** Everything the tool could do. One that can do more asks again. */
  can: readonly AppRight[];
  /** The shape of the tool's input (server/connections/call-reading.ts). */
  input: string;
}

/** What a person allowed one bot in one app. A tool that is not named follows
 * the rule for everybody: reading and changing run, sending and deleting ask. */
export interface BotAppRecord {
  /** By the tool's own name, or by the tool and one of its operations.
   * no: never. */
  tools?: Record<string, AppYes | "no">;
  /** The bot had this app before the rule was in use. */
  before?: true;
}
/** By the app's name, as in the bot's `mcpServers`. */
export type BotApps = Record<string, BotAppRecord>;

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** One record for each app on the list, and none for any other. Until the rule
 * is in use nobody has been told of it, so an app without a record counts as
 * one the bot had before. */
export function appRecords(names: readonly string[] | undefined, saved: unknown): BotApps {
  const own = isRecord(saved) ? saved : {};
  return Object.fromEntries((names ?? []).map((name): [string, BotAppRecord] => {
    const record = Object.hasOwn(own, name) ? own[name] : undefined;
    return [name, isRecord(record) ? record as BotAppRecord : { before: true }];
  }));
}
