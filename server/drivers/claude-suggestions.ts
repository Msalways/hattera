// The permission rules the Claude CLI may suggest with an ask, turned into
// lasting choices a card can name. The CLI's update types are addRules,
// replaceRules, removeRules, setMode, addDirectories and removeDirectories,
// each with a destination: session, or one that outlives it (userSettings,
// projectSettings, localSettings) or belongs to the launch (cliArg).
//
// Only the scope of an addRules suggestion is used, never its destination:
// no suggestion is handed back to the CLI, so nothing reaches a settings file
// and a yes for this conversation cannot outlive it. Hattera applies the scope
// itself (kept-answers.ts) for the conversation, so what the card said is what
// runs, and it survives the CLI process being closed between turns.
// setMode and the directory updates change the engine's permission mode or the
// folders it may touch. That is not an answer to one request: never offered.
// A suggestion whose scope cannot be said truthfully, or that would not cover
// the very action being asked about, is not offered.
import type { AllowScope, LastingAllow } from "../../shared/lasting-allow.ts";
import { NOT_ONE_COMMAND, scopeCovers, type AskedAction } from "../kept-answers.ts";
import { stableJson } from "./action-key.ts";

const MAX_CHOICES = 4;
const MAX_WORDS = 120;
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** The folder of an edit rule that covers every file under an absolute one, as
 * this system writes it; null for any other rule. "//work/src/**" is the CLI's
 * spelling, and on Windows "//c/work/src/**": a slash for each separator and
 * the drive as the first name. Other patterns hang on where the rule is saved.
 * Every name in it must be a plain one, so that the folder on the card is the
 * one the rule names: no "." or "..", no empty name, no escape, and on Windows
 * no dot or space at the end, which it drops. A whole disk is not a folder. */
export function folderOfEditRule(content: string, platform: NodeJS.Platform = process.platform): string | null {
  const folder = /^\/(\/[^*?[\]{}!\r\n]*[^*?[\]{}!\r\n/])\/\*\*$/.exec(content)?.[1];
  if (!folder || folder.includes("\\") || folder.slice(1).split("/").some((name) => /^\.{0,2}$/.test(name))) return null;
  if (platform !== "win32") return folder;
  if (/[. ](?:\/|$)/.test(folder)) return null;
  const [, drive, rest] = /^\/([a-z])(\/[^:]+)$/i.exec(folder) ?? [];
  return drive && rest ? `${drive.toUpperCase()}:${rest.replaceAll("/", "\\")}` : null;
}

function ruleScope(value: unknown): AllowScope | null {
  const rule = record(value);
  if (!rule || typeof rule.toolName !== "string" || !/^[\w-]{1,120}$/.test(rule.toolName)) return null;
  const content = rule.ruleContent;
  if (content === undefined) return { kind: "tool", tool: rule.toolName };
  if (typeof content !== "string") return null;
  if (rule.toolName === "Bash") {
    // "npm test:*" and "npm test *" are the CLI's two spellings of a prefix
    const prefix = /^(.*\S)(?::| )\*$/.exec(content)?.[1];
    return prefix && prefix.length <= MAX_WORDS && !prefix.includes("*") && !NOT_ONE_COMMAND.test(prefix) ? { kind: "command-prefix", prefix } : null;
  }
  if (rule.toolName === "Edit") {
    const folder = folderOfEditRule(content);
    return folder && folder.length <= MAX_WORDS ? { kind: "folder-edits", folder, visibleOnly: true } : null;
  }
  const host = rule.toolName === "WebFetch" ? /^domain:([a-z0-9.-]+)$/i.exec(content)?.[1] : undefined;
  return host ? { kind: "site", host: host.toLowerCase() } : null;
}

type Asked = Pick<AskedAction, "tool" | "input" | "cwd">;

/** The wider lasting choices for this action: one Hattera can always offer,
 * because it rests on the tool and its input alone (every edit of a visible
 * file in the working folder), then what the CLI's suggestions describe. */
export function widerAllows(suggestions: unknown, asked: Asked, cwd: string | undefined): LastingAllow[] {
  const suggested = (Array.isArray(suggestions) ? suggestions : []).flatMap((value): AllowScope[] => {
    const update = record(value);
    if (update?.type !== "addRules" || update.behavior !== "allow" || !Array.isArray(update.rules)) return [];
    return update.rules.flatMap((rule) => ruleScope(rule) ?? []);
  });
  const offered = new Map<string, LastingAllow>();
  for (const scope of [...(cwd ? [{ kind: "folder-edits", folder: cwd, visibleOnly: true } as const] : []), ...suggested]) {
    const id = stableJson(scope);
    if (offered.size < MAX_CHOICES && scopeCovers(scope, asked)) offered.set(id, { id, scope, lasts: "conversation" });
  }
  return [...offered.values()];
}
