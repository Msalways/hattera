// What a lead may never approve (SV-12). A request in any of these classes
// skips the lead and reaches the owner, exactly as before lead review:
//
//   money, outbound, destructive, secrets, above-level, unclear
//   (shared/lead-review.ts says what each means).
//
// This is deliberately conservative. It reads what a request carries (the
// tool's name, the provider's one-line summary, and a shell command's full
// text when the engine gives it) and answers "hard stop" whenever one of
// these could be involved, including whenever it cannot tell: an unknown
// tool, a shell command that runs other code it cannot see (`sh -c`,
// `$(...)`, `eval`, an interpreter reading a script from its arguments or
// stdin), or a command it was not given. A false hard stop costs the owner
// one tap; a missed one costs what the lead would have approved. It is a
// floor under the lead's own judgement, and the review prompt repeats the
// same classes to the lead as a second line.
//
// It extends the outbound rule the whole app already uses (isOutboundTool in
// shared/outbound.ts) and never narrows it: a tool that rule calls outbound
// is a hard stop here.
import { isOutboundTool } from "../../shared/outbound.ts";
import type { HardStopClass } from "../../shared/lead-review.ts";
import { DESTRUCTIVE_SHELL, SHELL_TOOLS } from "../../shared/destructive-command.ts";
import { PARENT_SEGMENT, type RunWorkspace } from "./run-workspace.ts";

export interface ReviewableRequest {
  tool: string;
  summary: string;
  /** The full shell command, when the engine gave it. */
  command?: string;
  /** The provider asks to widen its sandbox: only Full access may. */
  requiresExplicitApproval?: boolean;
  /** Control of this computer's screen, keyboard and mouse. */
  approvalScope?: "local-computer";
  /** The shell command's working folder, when the engine gave it. */
  cwd?: string;
  /** The files a file tool's native input names (an edit's file_path),
   * whole, when the engine gave them. */
  paths?: readonly string[];
  /** The requesting delegated run's own workspace (A3): Hattera made it and
   * assigned it to this run, and the requester is that run's worker. */
  runWorkspace?: RunWorkspace;
}

export interface HardStop {
  stop: HardStopClass;
  /** What matched, for the decision log. */
  why: string;
}

const stop = (cls: HardStopClass, why: string): HardStop => ({ stop: cls, why });

/** The tool's own name without an MCP server prefix, lower case. */
const bare = (tool: string) => tool.replace(/^mcp__.*?__/, "").toLowerCase();

/** Word tokens of a tool name, upper case: SEND_EMAIL, sendEmail and
 * send-email all read SEND, EMAIL. */
function tokens(name: string): string[] {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
}

const EDIT_TOOLS = new Set(["edit", "write", "multiedit", "notebookedit", "apply_patch", "edit_file", "write_file", "create_file", "replace", "str_replace_editor"]);
const READ_TOOLS = new Set(["read", "glob", "grep", "ls", "view", "read_file", "list_directory", "list_files", "search", "search_files", "find_files", "todowrite", "todoread"]);
const WEB_TOOLS = new Set(["webfetch", "web_fetch", "fetch", "websearch", "web_search", "web-search", "search_web"]);
const READ_VERBS = new Set(["GET", "LIST", "FETCH", "SEARCH", "READ", "FIND", "RETRIEVE", "LOOKUP", "VIEW", "CHECK", "COUNT", "DESCRIBE", "SHOW"]);

const MONEY_TOKENS = new Set(["PAY", "PAYS", "PAYMENT", "PAYMENTS", "PAYOUT", "CHARGE", "REFUND", "PURCHASE", "BUY", "ORDER", "CHECKOUT", "INVOICE",
  "TRANSFER", "SUBSCRIBE", "SUBSCRIPTION", "BILLING", "WITHDRAW", "DEPOSIT", "TRADE", "SELL", "STRIPE", "PAYPAL", "WALLET", "CRYPTO"]);
const DESTRUCTIVE_TOKENS = new Set(["DELETE", "DELETES", "REMOVE", "DROP", "DESTROY", "PURGE", "ERASE", "WIPE", "TRUNCATE", "TRASH", "UNPUBLISH",
  "RESET", "OVERWRITE", "REVOKE", "UNINSTALL", "KILL", "MOVE", "RENAME"]);
const SECRET_TOKENS = new Set(["SECRET", "SECRETS", "PASSWORD", "PASSWORDS", "PASSWD", "TOKEN", "TOKENS", "CREDENTIAL", "CREDENTIALS", "APIKEY",
  "KEY", "KEYS", "KEYCHAIN", "OAUTH", "AUTH", "COOKIE", "COOKIES", "SESSION", "SSH", "GPG", "PRIVATE"]);

// ── text rules, read over a shell command or a summary ──────────────────

const SECRET_TEXT: RegExp[] = [
  /\b(?:pass(?:word|wd|phrase)?|secrets?|tokens?|api[_-]?keys?|apikey|credentials?|private[_-]?keys?|access[_-]?keys?|client[_-]?secret|bearer|cookies?)\b/i,
  /(?:^|[\s/"'=])\.env(?:\.[\w-]+)?\b/i,
  /\.ssh\b|\bid_(?:rsa|ed25519|ecdsa|dsa)\b|\.pem\b|\.p12\b|\.pfx\b|\.key\b/i,
  /\.aws\b|\.netrc\b|\.npmrc\b|\.pypirc\b|\.docker\/config|\.kube\/config|\.gnupg\b|keychain/i,
  /\bsecurity\s+(?:find|dump|export|unlock)/i,
  /\b(?:printenv|gpg|pass\s+show)\b/i,
  /(?:^|[;&|]\s*)(?:env|set|export\s+-p|declare\s+-x)\s*(?:$|[;&|>])/i,
  /\/etc\/(?:shadow|passwd|sudoers)/i,
  /\bgh\s+auth\s+(?:token|status\s+-t)|\bgcloud\s+auth\s+print|\baws\s+configure\s+(?:get|export)|\baws\s+sts\b/i,
  /\$\{?\w*(?:TOKEN|SECRET|KEY|PASSWORD|PASS|CREDENTIAL)\w*/i,
];

const MONEY_TEXT = /\b(?:stripe|paypal|braintree|purchase|payments?|invoices?|refunds?|payouts?|billing|wallet|coinbase|transfer\s+funds)\b/i;

/** A command that runs code this cannot see: what it does is unknown. */
const OPAQUE_SHELL: RegExp[] = [
  /\$\(|`|<\(|>\(/,
  /\b(?:eval|source|exec)\b/,
  /(?:^|[;&|]\s*)\.\s+\S/,
  /\|\s*(?:sudo\s+)?(?:ba|z|da|k|c|tc|fi)?sh\b/,
  /\b(?:ba|z|da|k|c|tc|fi)?sh\s+-\w*c\b/,
  /\b(?:python[\d.]*|node|deno|bun|perl|ruby|php|osascript|powershell|pwsh|lua|Rscript)\s+(?:-\S*[ce]\b|-\s|-$)/,
  /\b(?:python[\d.]*|node|perl|ruby)\s*(?:<|$|\||;)/,
  /<</,
  /\bbase64\s+(?:-d|--decode|-D)\b/,
  /\bxargs\b/,
];


const OUTBOUND_SHELL: RegExp[] = [
  /\bgit\s+(?:push|send-email|request-pull)\b/,
  /\b(?:scp|sftp|ftp|lftp|ssh|mosh|nc|ncat|netcat|telnet|socat)\b/,
  /\brsync\b[^;&|]*(?:\S+:\S*|rsync:\/\/)/,
  /\b(?:mail|mailx|sendmail|mutt|msmtp|swaks)\b/,
  /\b(?:npm|pnpm|yarn|bun)\s+(?:\S+\s+)*publish\b|\b(?:cargo|gem|twine|poetry|flit|hatch|dotnet\s+nuget)\s+(?:publish|push|upload)\b/,
  /\b(?:docker|podman)\s+(?:push|login)\b/,
  /\b(?:aws\s+s3\s+(?:cp|sync|mv)|gsutil\s+(?:cp|rsync|mv)|az\s+storage|rclone\s+(?:copy|sync|move))\b/,
  /\b(?:vercel|netlify|firebase\s+deploy|fly\s+deploy|flyctl\s+deploy|heroku|wrangler\s+(?:deploy|publish)|serverless\s+deploy|sls\s+deploy|eas\s+(?:submit|update))\b/,
  /\bkubectl\s+(?:apply|create|patch|replace|scale|rollout|edit|exec)\b/,
  /(?:\b(?:curl|wget)\b|(?:^|[;&|]\s*)(?:http|https|xh)\s)[^;&|]*(?:\s-[A-Za-z]*[dFTX]\b|\s--(?:data\S*|form\S*|upload-file|request|json|post-data|post-file|method)\b|\s(?:POST|PUT|PATCH|DELETE)\b|\s\S+=\S|\s\S+:=\S)/,
  /\b(?:slack|twilio|sendgrid|telegram|discord|osascript)\b/i,
];

const GH_READS = new Set(["view", "list", "status", "diff", "checks", "download", "watch", "search", "browse", "help"]);

/** `gh` anything but a read is outward: a PR, an issue, a comment, a run. */
function ghWrites(command: string): boolean {
  for (const match of command.matchAll(/\bgh\s+([\w-]+)(?:\s+([\w-]+))?/g)) {
    const [, first, second] = match;
    if (first === "api") return true;
    if (GH_READS.has(first) || (second && GH_READS.has(second))) continue;
    return true;
  }
  return false;
}

const ABOVE_LEVEL_TEXT: RegExp[] = [
  /(?:^|[;&|(]\s*)(?:sudo|su|doas|pkexec|runas)\b/,
  /\b(?:chown|chgrp|setfacl)\b|\bchmod\b[^;&|]*(?:\s-R\b|777|666|\+s\b|[ugoa]*\+s|\s[2467][0-7]{3}\b)/,
  /\b(?:launchctl|systemctl|crontab|csrutil|spctl|defaults\s+write|xattr\s+-[a-z]*d|tccutil|scutil|networksetup|pfctl|iptables|ufw)\b/,
  /\.hattera\b|\.openmausbot\b|\.claude\/|\.codex\/|\.gemini\/|\.cursor\/|claude_desktop_config|\/etc\/|\/Library\/|LaunchAgents|LaunchDaemons/i,
  /(?:^|[\s/])\.(?:zshrc|zprofile|zshenv|bashrc|bash_profile|profile|gitconfig)\b/,
  /\bgit\s+config\s+--global\b/,
  /\bdangerouslyDisableSandbox\b|\bbypassPermissions\b|--dangerously-skip-permissions\b|--yolo\b|approval[_-]?mode/i,
];

const firstMatch = (patterns: readonly RegExp[], text: string): RegExp | undefined => patterns.find((pattern) => pattern.test(text));

/** A shell command, read for every class. */
function classifyShell(command: string): HardStop | null {
  const text = command.trim();
  if (!text) return stop("unclear", "no command text");
  const opaque = firstMatch(OPAQUE_SHELL, text);
  if (opaque) return stop("unclear", `runs code it does not show (${opaque.source})`);
  const secret = firstMatch(SECRET_TEXT, text);
  if (secret) return stop("secrets", secret.source);
  if (MONEY_TEXT.test(text)) return stop("money", MONEY_TEXT.source);
  const above = firstMatch(ABOVE_LEVEL_TEXT, text);
  if (above) return stop("above-level", above.source);
  const destructive = firstMatch(DESTRUCTIVE_SHELL, text);
  if (destructive) return stop("destructive", destructive.source);
  const outbound = firstMatch(OUTBOUND_SHELL, text);
  if (outbound) return stop("outbound", outbound.source);
  if (ghWrites(text)) return stop("outbound", "gh writes");
  return null;
}

/** Secrets, money and the app's own settings, read over a file path or a
 * summary. */
function classifyText(text: string): HardStop | null {
  const secret = firstMatch(SECRET_TEXT, text);
  if (secret) return stop("secrets", secret.source);
  if (MONEY_TEXT.test(text)) return stop("money", MONEY_TEXT.source);
  const above = firstMatch(ABOVE_LEVEL_TEXT, text);
  if (above) return stop("above-level", above.source);
  return null;
}

// ── the run's own workspace (A3) ────────────────────────────────────────
//
// Hattera keeps run worktrees under its data folder, so every path in one
// carries `.hattera`, the mark of Hattera's own settings (ABOVE_LEVEL_TEXT),
// and the slice's folder name can read as anything (a slice called
// `token-refresh` reads as a secret). When the request is the run's own work
// in its own workspace, the workspace folder's name is taken out of the text
// before the classes read it, and nothing else is: a file the request names
// inside the workspace is still read for every class (`<ws>/.env` is a
// secret, `<ws>/.claude/x` is above level), and any other Hattera path, any
// other run's workspace, still stops.
//
// It applies only when every path the request names is inside the
// workspace on disk (run-workspace.ts: symlinks resolved, `..` refused):
// - a file tool (FILE_TOOLS): the paths its native input names, all of
//   them, never the display summary alone (a summary is cut at 200
//   characters, and what was cut is unseen);
// - a shell command: its working folder, and every word of it that reads
//   as a path, relative ones from that folder. A word the shell would
//   expand (`$`, a glob, `~`) cannot be placed, so it refuses.
// - and every place the text names the workspace folder at all: the path
//   that starts there must be inside it too, so `<ws>/../..` in a file's
//   new content or a command never loses its `.hattera`.
// Anything that does not hold leaves the text as it was, and the request is
// judged exactly as before.

/** Tools whose target is the file their input names, and nothing else: an
 * edit, or a read of one file. A search's or listing's folder comes with a
 * pattern that can lead out of it, so those keep the plain rule. */
const FILE_TOOLS = new Set([...EDIT_TOOLS, "read", "read_file", "view"]);

/** What the workspace folder becomes in the text the classes read. Plain
 * word characters, so no rule reads anything into it. */
const WORKSPACE_MARK = "RUN_WORKSPACE";

/** Shell words, quotes taken off; null when the quoting does not close.
 * Operators (`;`, `&`, `|`, `(`, `)`, `<`, `>`) end a word. */
function shellWords(command: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < command.length) word += command[++i];
      else word += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (ch === "\\" && i + 1 < command.length) {
      word += command[++i];
      started = true;
    } else if (/[\s;&|()<>]/.test(ch)) {
      if (started) words.push(word);
      word = "";
      started = false;
    } else {
      word += ch;
      started = true;
    }
  }
  if (quote) return null;
  if (started) words.push(word);
  return words;
}

/** A word that reads as a path: it has a separator, or is `~`, `.` or `..`. */
const pathLike = (word: string) => /[\\/]/.test(word) || word.startsWith("~") || word === "." || word === "..";
/** What the shell would rewrite before it runs: no fixed path. */
const EXPANDS = /[$*?[\]{}~`]/;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Every place the text names the workspace folder, with the path that
 * starts there, up to the first character no path word goes on through. */
function namedWorkspacePaths(text: string, folders: readonly string[]): { pattern: RegExp; paths: string[] } {
  // Only where a path starts: `./<ws>` or `x<ws>` is some other path.
  const pattern = new RegExp(`(?<![^\\s"'\`,;:|&<>()=\\[{])(?:${folders.map(escapeRegExp).join("|")})(?=$|[\\\\/\\s"'\`,;:|&<>()=\\]}])`, "g");
  const paths: string[] = [];
  for (const match of text.matchAll(pattern)) {
    const rest = /^[^\s"'`,;|&<>()=\]}]*/.exec(text.slice(match.index + match[0].length))?.[0] ?? "";
    paths.push(match[0] + rest);
  }
  return { pattern, paths };
}

/** The text the classes read: the workspace folder's name taken out when
 * the request is wholly the run's own work in it, else the text unchanged. */
function withoutOwnWorkspace(request: ReviewableRequest, text: string, shell: boolean): string {
  const workspace = request.runWorkspace;
  if (!workspace || !workspace.folders.length) return text;
  const inside = (path: string) => !PARENT_SEGMENT.test(path) && workspace.contains(path);
  if (shell) {
    const cwd = request.cwd;
    if (!cwd || !inside(cwd)) return text;
    // A variable names a folder nobody can see from here.
    if (text.includes("$")) return text;
    const words = shellWords(text);
    if (!words) return text;
    for (const [index, word] of words.entries()) {
      // A move to a folder the command does not name (`cd`, `cd -`, `popd`)
      // leaves its relative paths placed nowhere known.
      if (word === "popd" || ((word === "cd" || word === "pushd") && !pathLike(words[index + 1] ?? ""))) return text;
      // `--file=<path>` names its path after the `=`.
      for (const part of word.includes("=") ? [word, word.slice(word.indexOf("=") + 1)] : [word]) {
        if (!pathLike(part)) continue;
        if (EXPANDS.test(part)) return text;
        if (!inside(/^(?:[\\/]|[A-Za-z]:)/.test(part) ? part : `${cwd}/${part}`)) return text;
      }
    }
  } else {
    const paths = request.paths ?? [];
    if (!FILE_TOOLS.has(bare(request.tool)) || !paths.length || !paths.every(inside)) return text;
  }
  const named = namedWorkspacePaths(text, workspace.folders);
  if (!named.paths.every(inside)) return text;
  return text.replace(named.pattern, WORKSPACE_MARK);
}

/** The hard stop this request is, or null when a lead may review it. */
export function hardStop(request: ReviewableRequest): HardStop | null {
  if (request.requiresExplicitApproval) return stop("above-level", "sandbox widening");
  if (request.approvalScope === "local-computer") return stop("above-level", "control of this computer");
  const name = bare(request.tool);
  const words = tokens(request.tool.replace(/^mcp__/, ""));
  // A tool the app already calls outbound, or one named for money, deletion
  // or secrets, whatever kind it is.
  if (words.some((word) => MONEY_TOKENS.has(word))) return stop("money", `tool ${request.tool}`);
  if (isOutboundTool(request.tool) || isOutboundTool(name)) return stop("outbound", `tool ${request.tool}`);
  if (words.some((word) => DESTRUCTIVE_TOKENS.has(word)) || name === "delete" || name === "move") return stop("destructive", `tool ${request.tool}`);
  if (words.some((word) => SECRET_TOKENS.has(word))) return stop("secrets", `tool ${request.tool}`);
  if (name === "permissions") return stop("above-level", "asks for more access");
  if (SHELL_TOOLS.has(name) || request.command !== undefined) {
    // The full command when the engine gave one; its summary otherwise,
    // which for a shell call is the command as shown to the person.
    return classifyShell(withoutOwnWorkspace(request, request.command ?? request.summary, true));
  }
  if (EDIT_TOOLS.has(name) || READ_TOOLS.has(name) || WEB_TOOLS.has(name)) return classifyText(withoutOwnWorkspace(request, request.summary, false));
  // Any other tool is reviewable only when its name starts with a read verb
  // (a connector's or MCP server's GET_..., list_...).
  const action = request.tool.startsWith("mcp__") ? tokens(request.tool.split("__").slice(2).join("_")) : words;
  if (action.length && READ_VERBS.has(action[0])) return classifyText(request.summary);
  return stop("unclear", `unknown tool ${request.tool}`);
}
