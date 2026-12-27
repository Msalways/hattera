// Whether one call to an app runs, is asked about, or is refused. A plain
// function: it knows no server, no clock and nothing that was asked before,
// only what it is given. Whatever it is given that it does not know is never
// "run". The level a bot has for files and commands is not among it, because
// that level does not decide about apps.
import type { AppRight, BotApps } from "../../shared/app-rights.ts";
import { allowsTool, canUseMcpServer, type ToolScope } from "../../shared/tool-scope.ts";
import { appKey, isRemoteMcpServer, type StoredMcpServer } from "../mcp-registry.ts";
import { type AnswerKey, isRecord, namesOperation, readCall } from "./call-reading.ts";
import type { AcceptedMessage } from "./frame.ts";
import { jsonValue } from "./json-text.ts";
import { REVIEWED_APPS, type ReviewedApp } from "./reviewed-tools.ts";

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
  /** Which app this is and who uses it (McpOAuthManager.fingerprint). While
   * that cannot be told, no answer holds and none can be kept. */
  fingerprint: string | undefined;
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
  /** Opening the connection, keeping it, what the protocol itself needs, or a
   * list of what the app has. */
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
  | "unknown-turn"
  /** Not a method of the protocol: nobody could say what a yes is to. */
  | "unknown-method";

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

/** Requests that only serve the protocol: suggestions while typing, news about
 * a resource, how much is written to the log. */
const SERVING: ReadonlySet<string> = new Set(["completion/complete", "resources/subscribe", "resources/unsubscribe", "logging/setLevel"]);

/** The reviewed app on this host: one company runs all of it, so its list holds
 * at each path. The address is parsed, so that no part of another one can pass
 * for it. */
function reviewedAt(server: StoredMcpServer): ReviewedApp | undefined {
  if (!isRemoteMcpServer(server) || !URL.canParse(server.url)) return undefined;
  const hostOf = (url: string) => new URL(url).hostname.replace(/\.+$/, "");
  return REVIEWED_APPS.find((app) => app.addresses.some((address) => hostOf(address) === hostOf(server.url)));
}

/** The first that knows the tool decides: the reviewed list of the app, then
 * what the call says of itself and the server's marks. Those are the app's own
 * words, so nothing more than reading is believed on them alone, not even that
 * where there is a list, and a mark never makes a call safer. */
export function knownOfTool(app: string, server: StoredMcpServer, tool: string, marks: ToolMarks = {}, reading = readCall(app, tool, undefined)): KnownOfTool {
  const list = reviewedAt(server);
  const whole = (["read", "change", "send", "delete"] as const).filter((right) => list?.[right].includes(tool));
  if (list && whole.length) {
    const operations = list.operations && Object.hasOwn(list.operations, tool) ? list.operations[tool]! : {};
    return {
      rights: reading.operation !== undefined && Object.hasOwn(operations, reading.operation) ? operations[reading.operation]! : whole,
      ...(list.runsAnything.includes(tool) ? { runsAnything: true } : {}),
      ...(list.readsThrough?.includes(tool) ? { readsThrough: true } : {}),
    };
  }
  const rights = reading.rights.filter((right) => right !== "read" || (!list && (marks.readOnly === undefined || marks.readOnly === true)));
  if (marks.destructive === undefined || marks.destructive === false) return rights.length ? { rights } : {};
  return { rights: [...rights.filter((right) => right === "send"), "delete"] };
}

/** Whether a person said no to this tool, or to the operation this call is. A
 * no to an operation is found by its value, so another name for the field does
 * not end it. */
function saidNo(tools: Readonly<Record<string, unknown>>, tool: string, says: ReadonlySet<string>): boolean {
  if (Object.hasOwn(tools, tool) && tools[tool] === "no") return true;
  return Object.entries(tools).some(([key, answer]) => {
    if (answer !== "no" || !key.startsWith(`[${JSON.stringify(tool)},`)) return false;
    const operations = jsonValue(key);
    // One that cannot be read is a no to the whole tool.
    return !Array.isArray(operations) || operations.slice(1).every((operation) => !Array.isArray(operation) || typeof operation[1] !== "string" || says.has(operation[1].trim().toLowerCase()));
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
  if (SERVING.has(method)) return { answer: "run", reason: "opening" };
  if (act.kind !== "tool" && act.kind !== "resource" && act.kind !== "prompt") return { answer: "refuse", reason: "unknown-method" };

  /** What a person's answers name. */
  const name = act.kind === "tool" ? act.name : method;
  const reading = act.kind === "tool" ? readCall(app, name, call.input, call.args) : undefined;
  const known: KnownOfTool = reading ? knownOfTool(app, server, name, call.marks, reading) : { rights: ["read"] };
  const pays = reading?.pays || (reading?.hasAmount && known.rights?.includes("send"));
  // Nothing says yet how much may go to whom, so each payment is asked about.
  const key = call.fingerprint && !pays ? reading?.lasting : undefined;
  const said = call.onlyChanges && Object.hasOwn(call.onlyChanges, appKey(server)) ? call.onlyChanges[appKey(server)] : undefined;
  // Asked only about a tool that nothing else tells anything of.
  const rights = known.rights ?? (key && isRecord(said) && said[key.name] === key.input ? ["change"] as const : undefined);
  const verdict = (answer: AppVerdict["answer"], reason: AppReason, lasting?: AnswerKey): AppVerdict =>
    ({ answer, reason, ...(rights ? { rights } : {}), ...(lasting && call.fingerprint ? { lasting: { ...lasting, for: call.fingerprint } } : {}) });
  /** It takes a person: with nobody there it is refused. */
  const ask = (reason: AppReason, lasting?: AnswerKey) => verdict(turn.began === "routine" ? "refuse" : "ask", reason, lasting);

  const tools: Readonly<Record<string, unknown>> = isRecord(record.tools) ? record.tools : {};
  if (saidNo(tools, name, reading?.says ?? new Set())) return verdict("refuse", "said-no");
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
