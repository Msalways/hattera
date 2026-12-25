// The server refuses to raise what a working bot may do unless the request
// proves a person made it (server/request-auth.ts widenNeedsPerson). Its
// answer names the bots at work and carries the ways to sign
// in that the server has; this words it in the person's language, with the ways out that
// exist: sign this browser in, or stop the bot.
import { browserSignInCommand, readSignInWays, signInWay } from "../../shared/browser-sign-in";
import { t } from "./i18n";

const CODE = "widen_needs_person";
const WAY_KEYS = {
  "terminal-or-open": "approval.widenNeedsPerson.signIn.terminalOrOpen",
  terminal: "approval.widenNeedsPerson.signIn.terminal",
  open: "approval.widenNeedsPerson.signIn.open",
} as const;

function bodyOf(error: unknown): Record<string, unknown> | undefined {
  if (!error || typeof error !== "object") return undefined;
  const body: unknown = Reflect.get(error, "body");
  return body && typeof body === "object" ? (body as Record<string, unknown>) : undefined; // SAFETY: fields read with typeof checks below
}

/** The refusal's words, or null when the error is some other refusal. */
export function widenRefusalText(error: unknown, language = typeof document === "undefined" ? "en" : document.documentElement.lang || "en"): string | null {
  const body = bodyOf(error);
  if (body?.code !== CODE) return null;
  const names = Array.isArray(body.workingBots) ? body.workingBots.filter((name): name is string => typeof name === "string" && name.trim() !== "") : [];
  const bots = names.length ? new Intl.ListFormat(language, { type: "conjunction" }).format(names) : t("approval.widenNeedsPerson.aBot");
  const many = names.length > 1;
  const why = t(many ? "approval.widenNeedsPerson.many" : "approval.widenNeedsPerson.one", { bots });
  const ways = readSignInWays(body.signIn);
  const way = signInWay(ways);
  // No way to sign in, or none this server told us of: only stopping the bots is sure to work.
  if (way === "none" || way === "unknown") return `${why} ${t(many ? "approval.widenNeedsPerson.stop.many" : "approval.widenNeedsPerson.stop.one")}`;
  const signIn = t(WAY_KEYS[way], { command: browserSignInCommand(ways?.port) });
  return `${why} ${signIn} ${t(many ? "approval.widenNeedsPerson.orStop.many" : "approval.widenNeedsPerson.orStop.one")}`;
}

/** What to show for a failed change: the refusal in words, else the error's own message. */
export function errorText(error: unknown): string {
  return widenRefusalText(error) ?? (error instanceof Error ? error.message : String(error));
}
