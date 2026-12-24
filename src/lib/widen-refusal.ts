// The server refuses to raise what a working bot may do unless the request
// proves a person made it (server/request-auth.ts widenNeedsPerson). Its
// answer names the bots at work and says whether the server has a terminal to
// sign in from; this words it in the person's language, with the ways out that
// exist: sign this browser in, or stop the bot.
import { browserSignInCommand } from "../../shared/browser-sign-in";
import { t } from "./i18n";

const CODE = "widen_needs_person";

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
  // A server from before this field may have a terminal: only a plain false says it has none.
  const key = body.servingTerminal === false
    ? many ? "approval.widenNeedsPerson.noTerminal.many" as const : "approval.widenNeedsPerson.noTerminal.one" as const
    : many ? "approval.widenNeedsPerson.many" as const : "approval.widenNeedsPerson.one" as const;
  return t(key, { bots, command: browserSignInCommand(typeof body.port === "number" ? body.port : undefined) });
}

/** What to show for a failed change: the refusal in words, else the error's own message. */
export function errorText(error: unknown): string {
  return widenRefusalText(error) ?? (error instanceof Error ? error.message : String(error));
}
