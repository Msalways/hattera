// The permission rules the Claude CLI may suggest with an ask, turned into
// lasting choices a card can name. The CLI's update types are addRules,
// replaceRules, removeRules, setMode, addDirectories and removeDirectories,
// each with a destination: session, or one that outlives it (userSettings,
// projectSettings, localSettings) or belongs to the launch (cliArg).
//
// Only a session suggestion is ever used, and it is never handed back to the
// CLI: Hattera applies the scope itself (scopeCovers), so what the card said
// is what runs, and it survives the CLI process being closed between turns.
// A suggestion whose scope cannot be said truthfully, or that would not cover
// the very action being asked about, is not offered.
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AllowScope, LastingAllow } from "../../shared/lasting-allow.ts";
import { stableJson } from "./action-key.ts";

export interface AskedAction {
  tool: string;
  input: Record<string, unknown>;
}

const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const MAX_CHOICES = 4;
const MAX_WORDS = 120;
/** Anything that can make one shell line run more than the one command, or
 * send its output somewhere: such a line is always asked about. */
const NOT_ONE_COMMAND = /[;&|<>`$()\r\n]/;

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** The path with its links followed, for a file that may not exist yet. */
function landing(path: string): string {
  const missing: string[] = [];
  for (let at = path; ; at = dirname(at)) {
    try {
      return join(realpathSync(at), ...missing);
    } catch {
      if (dirname(at) === at) return path;
      missing.unshift(basename(at));
    }
  }
}

function editsVisibleFileIn(folder: string, input: Record<string, unknown>): boolean {
  const named = input.file_path ?? input.notebook_path;
  if (typeof named !== "string" || !named || named.includes("\0")) return false;
  const inside = relative(landing(folder), landing(resolve(folder, named)));
  return Boolean(inside) && !isAbsolute(inside) && !inside.split(sep).some((part) => part.startsWith("."));
}

/** Whether a lasting yes of this scope answers this action. Leaving the
 * sandbox is its own request and no scope covers it. */
export function scopeCovers(scope: AllowScope, asked: AskedAction): boolean {
  if (asked.input.dangerouslyDisableSandbox === true) return false;
  switch (scope.kind) {
    case "tool": return asked.tool === scope.tool;
    case "command-prefix": {
      const command = asked.tool === "Bash" && typeof asked.input.command === "string" ? asked.input.command.trim() : "";
      return !NOT_ONE_COMMAND.test(command) && (command === scope.prefix || command.startsWith(`${scope.prefix} `));
    }
    case "site": {
      if (asked.tool !== "WebFetch" || typeof asked.input.url !== "string") return false;
      try {
        return new URL(asked.input.url).hostname === scope.host;
      } catch {
        return false;
      }
    }
    case "folder-edits": return EDIT_TOOLS.has(asked.tool) && editsVisibleFileIn(scope.folder, asked.input);
    // the exact action is matched by its key, and an agent's option is the agent's
    case "action": case "agent": return false;
  }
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
  const host = rule.toolName === "WebFetch" ? /^domain:([a-z0-9.-]+)$/i.exec(content)?.[1] : undefined;
  return host ? { kind: "site", host: host.toLowerCase() } : null;
}

/** The lasting choices the CLI's suggestions give for this action. */
export function suggestedAllows(suggestions: unknown, asked: AskedAction, cwd: string | undefined): LastingAllow[] {
  const scopes = (Array.isArray(suggestions) ? suggestions : []).flatMap((value): AllowScope[] => {
    const update = record(value);
    if (update?.destination !== "session") return [];
    if (update.type === "setMode") {
      return update.mode === "acceptEdits" && cwd ? [{ kind: "folder-edits", folder: cwd, visibleOnly: true }] : [];
    }
    if (update.type !== "addRules" || update.behavior !== "allow" || !Array.isArray(update.rules)) return [];
    return update.rules.flatMap((rule) => ruleScope(rule) ?? []);
  });
  const offered = new Map<string, LastingAllow>();
  for (const scope of scopes) {
    const id = stableJson(scope);
    if (offered.size < MAX_CHOICES && scopeCovers(scope, asked)) offered.set(id, { id, scope, lasts: "conversation" });
  }
  return [...offered.values()];
}
