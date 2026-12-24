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
// One substitution, `"$(cat <<'EOF' ... EOF)"`, can only produce the text in
// it (fixed-text.ts), and two rules read it. The general rule loosens
// nothing beyond that syntax: the command is judged, by every pattern here,
// as if the text had been written there in quotes. The message rule is an
// allow list: a text that a listed command only stores (`git commit -m`), on
// a line with nothing but listed commands, is read for credentials alone.
//
// Besides what a request says, where its paths land (A3, data-folder.ts):
// a path the tool's own input names, or a shell command's words and folder,
// that resolves into a protected place (Hattera's data folder, another
// run's worktree, a repository's git folder) is above level whatever its
// text, and so is one whose landing place cannot be told.
//
// It extends the outbound rule the whole app already uses (isOutboundTool in
// shared/outbound.ts) and never narrows it: a tool that rule calls outbound
// is a hard stop here.
import { isOutboundTool } from "../../shared/outbound.ts";
import type { HardStopClass } from "../../shared/lead-review.ts";
import { knownSecretSpans, secretSpans } from "../../shared/redact.ts";
import { findNeverSave } from "../knowledge/never-save.ts";
import { DESTRUCTIVE_SHELL, SHELL_TOOLS } from "../../shared/destructive-command.ts";
import { fixedTextArguments, type FixedTextReading } from "./fixed-text.ts";
import { asReadLines, placeCommand, shellWords, type DataFolderGuard } from "./data-folder.ts";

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
  /** The paths the tool's own input names (an edit's file_path, a
   * search's folder), whole, when the engine gave them. */
  paths?: readonly string[];
  /** Where a path lands relative to Hattera's data folder (data-folder.ts).
   * Without it, only the text rules read the request. */
  dataFolders?: DataFolderGuard;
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
  // Commands that run a command given as text (A3, fourth review).
  /\b[gmn]?awk\b[\s\S]*(?:\bsystem\s*\(|\bgetline\b|\|\s*["'])/,
  /\bwatch\b/,
  /\b(?:flock|script)\b[^;&|\n]*\s-c\b/,
  /\benv\b[^;&|\n]*\s(?:-S|--split-string)\b/,
  /\bparallel\b/,
  /\b(?:vim?|nvim)\b[^;&|\n]*\s(?:-c\b|\+\S)/,
  /(?:^|[;&|(]\s*)ex\b/,
  // Any `git -c`: a setting given there can run a command (an alias with
  // `!`, core.pager, core.sshCommand, core.fsmonitor).
  /\bgit\b[^;&|\n]*\s-c/,
  // Settings that name a command git or a program runs.
  /(?:^|[\s;&|(])(?:PAGER|GIT_PAGER|EDITOR|VISUAL|GIT_SSH_COMMAND|GIT_EDITOR|GIT_SEQUENCE_EDITOR)=/,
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
  // A repository's own config can run code (core.hooksPath, core.fsmonitor,
  // aliases); in a worktree it is the main checkout's shared config. Only
  // its plain reads are left to the lead.
  /\bgit(?:\s+(?:-[cC]\s+\S+|--[\w-]+(?:=\S+)?))*\s+config\b(?![^;&|]*\s(?:--get(?:-all|-regexp|-urlmatch)?|--list|-l|--show-origin|--show-scope)\b)/,
  /\bdangerouslyDisableSandbox\b|\bbypassPermissions\b|--dangerously-skip-permissions\b|--yolo\b|approval[_-]?mode/i,
];

const firstMatch = (patterns: readonly RegExp[], text: string): RegExp | undefined => patterns.find((pattern) => pattern.test(text));

/** The command read with its substitutions of fixed text as that text
 * (fixed-text.ts). Only over a full command: a summary may be cut short. */
const fixedText = (request: ReviewableRequest): FixedTextReading | null =>
  (request.command === undefined ? null : fixedTextArguments(request.command));

/** A credential stated in words: its name, `:`, `=` or `is`, and a value.
 * Groups: a password's name or another credential's, what stands between,
 * the value, and what follows it on the line. */
const STATED_CREDENTIAL = new RegExp([
  /\b(?:(\w*(?:password|passwd|passphrase|passcode)|(?:\w*_)?(?:pwd|pw))|(?:\w*_)?(?:secret|token|credential|authorization|(?:api|access|private|secret)[ _-]?key))s?\b/,
  // "password (prod)", "password for the test server"
  /(?:\s*\([^()\n]{0,40}\)|\s+(?:for|to|of|on|at|in|with)\b[^\n.:=]{0,36}?)?["'`]?/,
  /(\s*(?:=>|[:=])\s*|\s+(?:is|are|was|were)\s+)(?:(?:basic|bearer)\s+)?(["'`]?[^\s"'`]+)([^\n]*)/,
].map(({ source }) => source).join(""), "gi");

/** Whether a stated value is one, and not a word or a name in code.
 *
 * A name in code never is: `store.token`, `getToken()`, `$TOKEN`,
 * `AWS_REGION`. Otherwise, a password's value is one when it has a digit, a
 * symbol or mixed case, or is a lone word given to it (`password: swordfish`
 * to the line's end, or `=` with no spaces): a real one kept in history is
 * worse than a tap for nothing. A token's or a key's needs a digit among its
 * letters, or to be given with `=` and no spaces, at 8 characters or more;
 * after `token:` a sentence often just goes on. */
function isStatedValue(password: boolean, between: string, raw: string, after: string): boolean {
  const value = raw.replace(/^["'`]/, "").replace(/[.,;:!?\]]+$/, "");
  if (/^[$<({[]|[()]|^[A-Z]+(?:_[A-Z]+)+$|^[A-Za-z_]+(?:\.[A-Za-z_]+)+$/.test(value)) return false;
  const assigned = between === "=";
  if (!password) return value.length >= 6 && ((/\d/.test(value) && /[A-Za-z]/.test(value)) || (assigned && value.length >= 8));
  if (value.length < 4) return false;
  if (!/^(?:[a-z]+|[A-Z]+)(?:[-/][a-z]+)*$/.test(value)) return true;
  return assigned || (/[:=]/.test(between) && /^["'`]?[\s.,;]*$/.test(after));
}

/** A credential's value in a message, which is stored and passed on: by its
 * known format, by a private key's first line, by a random look, or stated.
 * What still passes: one written with no such sign ("log in with hunter2",
 * "the password is swordfish"), a token or key of letters only after a colon,
 * a format not known here, one split up, or encoded. */
function holdsCredential(message: string): boolean {
  if (/-----BEGIN [A-Z ]*PRIVATE KEY/.test(message) || /\bpin(?:\s+code)?(?:\s*[:=]|\s+is)\s*\d{4,8}\b/i.test(message) || knownSecretSpans(message).length) return true;
  if ([...message.matchAll(STATED_CREDENTIAL)].some(([, password, between, value, after]) => isStatedValue(password !== undefined, between, value, after))) return true;
  // A link's path often holds a random id (a session, a document), and a
  // checksum is random by design.
  const plain = message.replace(/\bhttps?:\/\/[^\s?#@]*|\bsha(?:256|384|512)-[A-Za-z0-9+/]+={0,2}/g, "");
  const named = new Set(secretSpans(plain).map(({ start, end }) => `${start}:${end}`));
  return findNeverSave(plain).some(({ kind, start, end }) => kind === "key" && !named.has(`${start}:${end}`));
}

/** A shell command, read for every class. */
function classifyShell(command: string, fixed: FixedTextReading | null): HardStop | null {
  if (!command.trim()) return stop("unclear", "no command text");
  // With the fixed text in place; without it, as text between a command and
  // its options must not part them (`curl "...;..." -d x`); and with a text
  // that is itself a subcommand or an option read as one (`git "push"`). Each
  // also with its lines as the shell reads them (`r\\<newline>m -rf`).
  const readings = [...new Set((fixed ? [fixed.literal, fixed.masked, fixed.bare] : [command]).flatMap((reading) => [reading, asReadLines(reading)]))];
  const opaque = readings.map((reading) => firstMatch(OPAQUE_SHELL, reading.trim())).find(Boolean);
  if (opaque) return stop("unclear", `runs code it does not show (${opaque.source})`);
  // A message does nothing, so what the patterns below look for, an action,
  // is not in it. A credential's value in one would be stored and passed on.
  if (fixed?.messages.some(holdsCredential)) return stop("secrets", "a credential's value in a message");
  return readings.map(classifyShellText).find(Boolean) ?? null;
}

/** Every class but the hidden-code one, over the command and over its words
 * as the shell reads them, quotes taken off: `.hatt""era` is `.hattera` to
 * the shell. */
function classifyShellText(command: string): HardStop | null {
  const text = command.trim();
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
  return classifyText(shellWords(command)?.join(" ") ?? "");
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

/** Tools that search or list a folder: a folder that holds a protected one
 * is protected for them (data-folder.ts `contains`). */
const FOLDER_TOOLS = new Set(["grep", "glob", "ls", "list_directory", "list_files", "search", "search_files", "find_files"]);

/** The paths the tool's own input names, read whole (the summary the text
 * rules read is cut at 200 characters), and placed on disk (A3). */
function classifyPaths(request: ReviewableRequest, name: string): HardStop | null {
  for (const path of request.paths ?? []) {
    const text = classifyText(path);
    if (text) return text;
    const place = request.dataFolders?.place(path, { contains: FOLDER_TOOLS.has(name), write: EDIT_TOOLS.has(name) });
    if (place === "protected") return stop("above-level", "lands in a protected folder");
    if (place === "unknown") return stop("above-level", "where it lands cannot be told");
  }
  return null;
}

/** A shell command whose paths, or folder, land in Hattera's data folder
 * whatever its text says (A3). */
function classifyCommandPlace(request: ReviewableRequest): HardStop | null {
  if (!request.dataFolders) return null;
  const command = fixedText(request)?.literal ?? request.command ?? request.summary;
  const found = placeCommand(command, request.cwd, request.dataFolders);
  return found.place === "free" ? null : stop("above-level", found.why);
}

/** The hard stop this request is, or null when a lead may review it. A
 * request that cannot be read to the end is one. */
export function hardStop(request: ReviewableRequest): HardStop | null {
  try {
    return classify(request);
  } catch (error) {
    return stop("unclear", `could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The rules over what the request says, then where its paths land. */
function classify(request: ReviewableRequest): HardStop | null {
  const name = bare(request.tool);
  const said = textStop(request);
  if (said) return said;
  if (SHELL_TOOLS.has(name) || request.command !== undefined) {
    const placed = classifyCommandPlace(request);
    if (placed) return placed;
  }
  return classifyPaths(request, name);
}

function textStop(request: ReviewableRequest): HardStop | null {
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
    const command = request.command ?? request.summary;
    return classifyShell(command, fixedText(request));
  }
  if (EDIT_TOOLS.has(name) || READ_TOOLS.has(name) || WEB_TOOLS.has(name)) return classifyText(request.summary);
  // Any other tool is reviewable only when its name starts with a read verb
  // (a connector's or MCP server's GET_..., list_...).
  const action = request.tool.startsWith("mcp__") ? tokens(request.tool.split("__").slice(2).join("_")) : words;
  if (action.length && READ_VERBS.has(action[0])) return classifyText(request.summary);
  return stop("unclear", `unknown tool ${request.tool}`);
}
