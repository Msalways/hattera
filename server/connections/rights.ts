// Whether one call to an app runs, is asked about, or is refused. A plain
// function: it knows no server, no clock and nothing that was asked before,
// only what it is given. Whatever it is given that it does not know is never
// "run". The level a bot has for files and commands is not among it, because
// that level does not decide about apps.
import type { AppRight, BotApps } from "../../shared/app-rights.ts";
import { nameWords, READ_VERBS, SEND_VERBS, wordsSend } from "../../shared/outbound.ts";
import { allowsTool, canUseMcpServer, type ToolScope } from "../../shared/tool-scope.ts";
import { appKey, isRemoteMcpServer, type StoredMcpServer } from "../mcp-registry.ts";
import type { AcceptedMessage } from "./frame.ts";
import { jsonValue } from "./json-text.ts";
import { REVIEWED_APPS, type ReviewedApp } from "./reviewed-tools.ts";
import { type AnswerKey, answerKey, isRecord, namesOperation } from "./tool-input.ts";

/** The bot whose turn it is. In a room that is the bot that speaks, and for
 * work that was handed on the bot that does it: nobody lends it anything. */
export interface AppCaller {
  mcpServers?: readonly string[];
  apps?: BotApps;
  toolScope?: ToolScope;
}

/** What the app's own server says about a tool in its list, as it wrote it. */
export interface ToolMarks {
  readOnly?: unknown;
  destructive?: unknown;
}

export interface AppCall {
  /** The app's name, as in the bot's list. */
  app: string;
  /** The app's own entry, with its own address; undefined when there is none. */
  server: StoredMcpServer | undefined;
  /** Which app this is and who uses it (McpOAuthManager.fingerprint). */
  fingerprint: string;
  message: Pick<AcceptedMessage, "act" | "method">;
  marks?: ToolMarks;
  /** The input the tool takes, from the server's list, and what this call
   * gives it. Without the first no answer about the tool can last. */
  input?: unknown;
  args?: unknown;
  /** What persons said only changes things: `onlyChanges` in the settings. */
  onlyChanges?: Readonly<Record<string, unknown>>;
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
  /** Where an answer to this call would be kept, and what it would hold for:
   * a yes (AppYes) on the bot, "it only changes things" in the settings.
   * Without it the only answer is for this one call. */
  lasting?: AnswerKey & { for: string };
}

/** What is known of a tool; no rights when that cannot be told. */
export interface KnownOfTool {
  rights?: readonly AppRight[];
  /** It runs whatever it is told: another tool by its name, code, a query, any
   * request. What is behind it cannot be seen here. */
  runsAnything?: true;
  /** It reads through another tool that its input names. */
  readsThrough?: true;
}

/** Notifications of the opening exchange, and those that keep a connection. */
const OPENING_NOTICES: ReadonlySet<string> = new Set(["notifications/initialized", "notifications/cancelled", "notifications/progress", "notifications/roots/list_changed"]);

/** Words in a name that say something will be gone, or not be as it was. */
const DELETE_WORDS: ReadonlySet<string> = new Set(["DELETE", "DELETES", "REMOVE", "DROP", "DESTROY", "PURGE", "ERASE", "WIPE", "TRUNCATE", "TRASH", "UNPUBLISH", "RESET", "OVERWRITE", "REVOKE", "UNINSTALL", "KILL", "MOVE", "RENAME"]);
/** Words that say something runs, or that reading is not all it does. */
const MORE_WORDS: ReadonlySet<string> = new Set(["RUN", "EXECUTE", "EXEC", "EVAL", "INVOKE", "TRIGGER", "AND", "THEN", "OUT"]);

/** The reviewed app at this address. `exact` is false for another path of its
 * host, or another way to write the address: what is there was not read. The
 * address is parsed, so that no part of another one can pass for it. */
function reviewedAt(server: StoredMcpServer): { app: ReviewedApp; exact: boolean } | undefined {
  if (!isRemoteMcpServer(server) || !URL.canParse(server.url)) return undefined;
  const place = ({ origin, pathname }: URL) => origin + pathname.replace(/\/+$/, "");
  const host = ({ hostname }: URL) => hostname.replace(/\.+$/, "");
  const at = new URL(server.url);
  const find = (part: (url: URL) => string) => REVIEWED_APPS.find((app) => app.addresses.some((address) => part(new URL(address)) === part(at)));
  const exact = find(place);
  const app = exact ?? find(host);
  return app && { app, exact: exact !== undefined };
}

/** The first that knows the tool decides: the reviewed list of the app, then
 * the name and the server's marks. Those two are the app's own words, so
 * nothing more than reading is believed on them alone, not even that where
 * there is a list, and a mark never makes a name safer. */
export function knownOfTool(app: string, server: StoredMcpServer, tool: string, marks: ToolMarks = {}): KnownOfTool {
  const at = reviewedAt(server);
  if (at?.exact) {
    const rights = (["read", "change", "send", "delete"] as const).filter((right) => at.app[right].includes(tool));
    if (rights.length) {
      return {
        rights,
        ...(at.app.runsAnything.includes(tool) ? { runsAnything: true } : {}),
        ...(at.app.readsThrough?.includes(tool) ? { readsThrough: true } : {}),
      };
    }
  }
  // "HTMLDelete" is two words.
  const wordsOf = (name: string) => nameWords(name.replace(/([A-Z])([A-Z][a-z])/g, "$1_$2"));
  const words = wordsOf(tool);
  // Many names begin with the app's own. It is taken off only to find the verb.
  const own = wordsOf(app);
  const action = own.length > 0 && own.every((word, at) => words[at] === word) ? words.slice(own.length) : words;
  const rights: AppRight[] = [];
  const reading = action.length > 0 && READ_VERBS.has(action[0]!);
  if (wordsSend(action) || (!reading && wordsSend(words))) rights.push("send");
  if ((marks.destructive !== undefined && marks.destructive !== false) || words.some((word) => DELETE_WORDS.has(word))) rights.push("delete");
  // A reading word in front proves nothing when a later one sends or runs, nor
  // in a name with letters outside ASCII, whose words are not known here.
  const onlyReads = reading && !wordsSend(action.slice(1)) && !words.some((word) => SEND_VERBS.has(word) || MORE_WORDS.has(word)) && !/[^\x20-\x7e]/.test(tool);
  if (!rights.length && !at && onlyReads && (marks.readOnly === undefined || marks.readOnly === true)) rights.push("read");
  return rights.length ? { rights } : {};
}

/** Whether a person said no to this tool, or to the operation this call is. A
 * no to an operation is found by its value, so another name for the field does
 * not end it. */
function saidNo(tools: Readonly<Record<string, unknown>>, tool: string, args: unknown): boolean {
  if (Object.hasOwn(tools, tool) && tools[tool] === "no") return true;
  const texts = (value: unknown): string[] => typeof value === "string" ? [value.trim().toLowerCase()] : value !== null && typeof value === "object" ? Object.values(value).flatMap(texts) : [];
  return Object.entries(tools).some(([key, answer]) => {
    if (answer !== "no" || !key.startsWith(`[${JSON.stringify(tool)},`)) return false;
    const operations = jsonValue(key);
    const given = texts(args);
    // One that cannot be read is a no to the whole tool.
    return !Array.isArray(operations) || operations.slice(1).every((operation) => !Array.isArray(operation) || typeof operation[1] !== "string" || given.includes(operation[1].trim().toLowerCase()));
  });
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
  const known: KnownOfTool = act.kind === "tool" ? knownOfTool(app, server, name, call.marks)
    : act.kind === "resource" || act.kind === "prompt" ? { rights: ["read"] } : {};
  // Where a reviewed app may be something else, no answer about it lasts.
  const key = act.kind === "tool" && call.fingerprint && reviewedAt(server)?.exact !== false ? answerKey(name, call.input, call.args) : undefined;
  const said = call.onlyChanges && Object.hasOwn(call.onlyChanges, appKey(server)) ? call.onlyChanges[appKey(server)] : undefined;
  // Asked only about a tool that nothing else tells anything of.
  const rights = known.rights ?? (key && isRecord(said) && said[key.name] === key.input ? ["change"] as const : undefined);
  const verdict = (answer: AppVerdict["answer"], reason: AppReason, lasting?: AnswerKey): AppVerdict =>
    ({ answer, reason, ...(rights ? { rights } : {}), ...(lasting ? { lasting: { ...lasting, for: call.fingerprint } } : {}) });
  /** It takes a person: with nobody there it is refused. */
  const ask = (reason: AppReason, lasting?: AnswerKey) => verdict(turn.began === "routine" ? "refuse" : "ask", reason, lasting);

  const tools: Readonly<Record<string, unknown>> = isRecord(record.tools) ? record.tools : {};
  if (saidNo(tools, name, call.args)) return verdict("refuse", "said-no");
  if (turn.began === "guest") return ask("guest");
  if (known.runsAnything) return ask("runs-anything");
  if (known.readsThrough) {
    const named = Object.entries(isRecord(call.args) ? call.args : {}).filter(([field]) => namesOperation(field) || field.toLowerCase() === "name");
    const [, through] = named[0] ?? [];
    if (named.length !== 1 || typeof through !== "string" || through === name) return ask("runs-anything");
    const other = judgeAppCall(bot, { ...call, message: { act: { kind: "tool", name: through }, method }, marks: undefined, input: undefined }, turn);
    if (other.answer !== "run") return other;
  }
  if (!rights) return ask("unclear", key);
  if (!rights.includes("send") && !rights.includes("delete")) return verdict("run", "within-app");
  const yes = key && tools[key.name];
  if (!isRecord(yes) || yes.for !== call.fingerprint || yes.input !== key?.input || !Array.isArray(yes.can) || !rights.every((right) => (yes.can as unknown[]).includes(right))) {
    return ask("sends-or-deletes", key);
  }
  if (rights.includes("send") && !(turn.sendsLeft > 0)) return ask("daily-number");
  return verdict("run", "allowed");
}
