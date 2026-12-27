// Whether one call to an app runs, is asked about, or is refused. A plain
// function: it knows no server, no clock and nothing that was asked before,
// only what it is given. Whatever it is given that it does not know is never
// "run". The level a bot has for files and commands is not among it, because
// that level does not decide about apps.
import type { AppRight, BotApps } from "../../shared/app-rights.ts";
import { nameWords, READ_VERBS, wordsSend } from "../../shared/outbound.ts";
import { allowsTool, canUseMcpServer, type ToolScope } from "../../shared/tool-scope.ts";
import { appFingerprint, isRemoteMcpServer, type StoredMcpServer } from "../mcp-registry.ts";
import type { AcceptedMessage } from "./frame.ts";
import { REVIEWED_APPS } from "./reviewed-tools.ts";

/** The bot whose turn it is. In a room that is the bot that speaks, and for
 * work that was handed on the bot that does it: nobody lends it anything. */
export interface AppCaller {
  mcpServers?: readonly string[];
  apps?: BotApps;
  toolScope?: ToolScope;
}

/** What the app's own server says about a tool in its list. */
export interface ToolMarks {
  readOnly?: boolean;
  destructive?: boolean;
}

export interface AppCall {
  /** The app's name, as in the bot's list. */
  app: string;
  /** The app's own entry, with its own address; undefined when there is none. */
  server: StoredMcpServer | undefined;
  message: Pick<AcceptedMessage, "act" | "method">;
  marks?: ToolMarks;
}

export interface AppTurn {
  /** Who or what started the work. Work that was handed on, also through
   * several bots, began where the first of it did. */
  began: "person" | "guest" | "routine" | "webhook";
  /** The conversation holds text from outside. */
  outsideText: boolean;
  /** How many more sends that were allowed from now on the bot has today, over
   * all its apps. */
  sendsLeft: number;
}

export type AppReason =
  /** Opening the connection, keeping it, or a list of what the app has. */
  | "opening"
  /** It only reads or changes things. */
  | "within-app"
  /** It sends or deletes, and was allowed from now on. */
  | "allowed"
  /** Text from outside is in play: no apps at all. */
  | "outside"
  /** The bot does not have this app, or the app is switched off. */
  | "not-given"
  /** Not among the tools selected for this bot. */
  | "not-selected"
  /** A person said no to this tool. */
  | "said-no"
  /** Every call for a guest is the owner's to allow. */
  | "guest"
  /** It runs whatever it is told, so no answer about it can last. */
  | "runs-anything"
  /** It sends or deletes, and nobody allowed it from now on. */
  | "sends-or-deletes"
  /** Allowed from now on, but the day's number of sends is used up. */
  | "daily-number"
  /** Nobody can tell what it does. */
  | "unclear"
  /** How the turn began is not known. */
  | "unknown-turn";

export interface AppVerdict {
  answer: "run" | "ask" | "refuse";
  /** Why it runs, or why it does not simply run. */
  reason: AppReason;
  /** Everything the tool can do, for a question to name it all: a yes covers
   * all of it. Undefined while that is not known. A call that runs and has
   * "send" takes one from the day's number. */
  rights?: readonly AppRight[];
}

export interface KnownOfTool {
  rights?: readonly AppRight[];
  /** It runs whatever it is told: another tool by its name, code, a query, any
   * request. What is behind it cannot be seen here. */
  runsAnything?: true;
}

/** Notifications of the opening exchange, and those that keep a connection. */
const OPENING_NOTICES: ReadonlySet<string> = new Set(["notifications/initialized", "notifications/cancelled", "notifications/progress", "notifications/roots/list_changed"]);

/** Words in a name that say something will be gone, or not be as it was. */
const DELETE_WORDS: ReadonlySet<string> = new Set(["DELETE", "DELETES", "REMOVE", "DROP", "DESTROY", "PURGE", "ERASE", "WIPE", "TRUNCATE", "TRASH", "UNPUBLISH", "RESET", "OVERWRITE", "REVOKE", "UNINSTALL", "KILL", "MOVE", "RENAME"]);

/** A parsed address, so that no part of another one can pass for it. */
function place(address: string): string | undefined {
  if (!URL.canParse(address)) return undefined;
  const { origin, pathname } = new URL(address);
  return origin + pathname.replace(/\/+$/, "");
}

function reviewed(server: StoredMcpServer, tool: string): KnownOfTool | undefined {
  const at = isRemoteMcpServer(server) ? place(server.url) : undefined;
  const list = at === undefined ? undefined : REVIEWED_APPS.find((app) => app.addresses.some((address) => place(address) === at));
  const rights = (["read", "change", "send", "delete"] as const).filter((right) => list?.[right].includes(tool));
  if (!rights.length) return undefined;
  return { rights, ...(list!.runsAnything.includes(tool) ? { runsAnything: true } : {}) };
}

/** What is known of a tool; no rights when that cannot be told. The first that
 * knows it decides: a person, the reviewed list of the app, then the name and
 * the server's marks. Those two are the app's own words, so nothing more than
 * reading is believed on them alone, and a mark never makes a name safer. */
export function knownOfTool(app: string, server: StoredMcpServer, tool: string, marks: ToolMarks = {}): KnownOfTool {
  const listed = reviewed(server, tool);
  if (listed?.runsAnything) return listed;
  if (server.onlyChanges?.includes(tool)) return { rights: ["change"] };
  if (listed) return listed;
  const words = nameWords(tool);
  // Many names begin with the app's own.
  const own = nameWords(app);
  const action = own.length > 0 && own.every((word, at) => words[at] === word) ? words.slice(own.length) : words;
  const rights: AppRight[] = [];
  if (wordsSend(action)) rights.push("send");
  if (marks.destructive === true || words.some((word) => DELETE_WORDS.has(word))) rights.push("delete");
  if (!rights.length && action.length > 0 && READ_VERBS.has(action[0]!) && (marks.readOnly === undefined || marks.readOnly === true)) rights.push("read");
  return rights.length ? { rights } : {};
}

export function judgeAppCall(bot: AppCaller, call: AppCall, turn: AppTurn): AppVerdict {
  if (turn.outsideText !== false || turn.began === "webhook") return { answer: "refuse", reason: "outside" };
  if (turn.began !== "person" && turn.began !== "guest" && turn.began !== "routine") return { answer: "refuse", reason: "unknown-turn" };
  const { app, server } = call;
  const record = bot.apps && Object.hasOwn(bot.apps, app) ? bot.apps[app] : undefined;
  if (!record || !bot.mcpServers?.includes(app) || server?.enabled !== true) return { answer: "refuse", reason: "not-given" };

  const { act, method } = call.message;
  if (act.kind === "listing" || act.kind === "handshake" || (act.kind === "notification" && OPENING_NOTICES.has(method))) return { answer: "run", reason: "opening" };
  if (act.kind === "tool" ? !allowsTool(bot.toolScope, { kind: "mcp", server: app, name: act.name }) : !canUseMcpServer(bot.toolScope, app)) {
    return { answer: "refuse", reason: "not-selected" };
  }

  /** What a person's answers name: the tool, or a method nobody here knows. */
  const name = act.kind === "tool" ? act.name : method;
  const { rights, runsAnything }: KnownOfTool = act.kind === "tool" ? knownOfTool(app, server, name, call.marks)
    : act.kind === "resource" || act.kind === "prompt" ? { rights: ["read"] }
      : server.onlyChanges?.includes(name) ? { rights: ["change"] } : {};
  const verdict = (answer: AppVerdict["answer"], reason: AppReason): AppVerdict => ({ answer, reason, ...(rights ? { rights } : {}) });
  /** It takes a person: with nobody there it is refused. */
  const ask = (reason: AppReason) => verdict(turn.began === "routine" ? "refuse" : "ask", reason);

  const answered = record.tools && Object.hasOwn(record.tools, name) ? record.tools[name] : undefined;
  if (answered === "no") return verdict("refuse", "said-no");
  if (turn.began === "guest") return ask("guest");
  if (runsAnything) return ask("runs-anything");
  if (!rights) return ask("unclear");
  if (!rights.includes("send") && !rights.includes("delete")) return verdict("run", "within-app");
  if (answered !== "yes" || record.for !== appFingerprint(server)) return ask("sends-or-deletes");
  if (rights.includes("send") && !(turn.sendsLeft > 0)) return ask("daily-number");
  return verdict("run", "allowed");
}
