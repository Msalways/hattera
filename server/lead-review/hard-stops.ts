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

export interface ReviewableRequest {
  tool: string;
  summary: string;
  /** The full shell command, when the engine gave it. */
  command?: string;
  /** The provider asks to widen its sandbox: only Full access may. */
  requiresExplicitApproval?: boolean;
  /** Control of this computer's screen, keyboard and mouse. */
  approvalScope?: "local-computer";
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

const SHELL_TOOLS = new Set(["bash", "shell", "exec_command", "execute", "run_shell_command", "local_shell", "terminal", "run_terminal_cmd", "command"]);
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

const DESTRUCTIVE_SHELL: RegExp[] = [
  /(?:^|[;&|(]\s*|\b(?:sudo|xargs|exec)\s+)(?:rm|rmdir|unlink|shred|srm|trash)\b/,
  /\bfind\b[^;&|]*\s-(?:delete|exec\s+rm|execdir\s+rm)\b/,
  /\bgit\s+(?:rm\b|reset\s+--hard|clean\b|checkout\s+(?:--|\.)|restore\b|stash\s+(?:drop|clear)|filter-(?:branch|repo)|update-ref\s+-d|reflog\s+expire|gc\s+--prune|rebase\b|branch\s+(?:\S+\s+)*(?:-[dD]\b|--delete\b)|tag\s+(?:-d|--delete)\b)/,
  /\bgit\s+push\b[^;&|]*(?:\s--force\b|\s-f\b|\s--force-with-lease\b|\s--delete\b|\s-d\b|\s\+\S|\s:\S|--mirror\b|--prune\b)/,
  /\b(?:drop\s+(?:table|database|schema|index|view|collection|user)|truncate\s+table|delete\s+from|dropdatabase|flushall|flushdb)\b/i,
  /\b(?:dropdb|dropuser)\b/,
  /(?:^|[;&|]\s*)(?:dd|mkfs\S*|fdisk|diskutil\s+(?:erase|zero|reformat|partition)|truncate)\b/,
  /\bdocker\s+(?:rm|rmi|kill|system\s+prune|volume\s+(?:rm|prune)|image\s+prune|container\s+prune|network\s+rm|compose\s+down\s+-v)\b/,
  /\b(?:kubectl\s+delete|terraform\s+(?:destroy|apply)|helm\s+(?:uninstall|delete)|npm\s+unpublish|gh\s+repo\s+delete|pulumi\s+destroy)\b/,
  /\bmv\b[^;&|]*\s\/dev\/null\b|>\s*\/dev\/(?:sd|disk|nvme)/,
  /\b(?:pkill|killall)\b|(?:^|[;&|]\s*)kill\s+-9\b/,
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

const firstMatch = (patterns: RegExp[], text: string): RegExp | undefined => patterns.find((pattern) => pattern.test(text));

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
    return classifyShell(request.command ?? request.summary);
  }
  if (EDIT_TOOLS.has(name) || READ_TOOLS.has(name) || WEB_TOOLS.has(name)) return classifyText(request.summary);
  // Any other tool is reviewable only when its name starts with a read verb
  // (a connector's or MCP server's GET_..., list_...).
  const action = request.tool.startsWith("mcp__") ? tokens(request.tool.split("__").slice(2).join("_")) : words;
  if (action.length && READ_VERBS.has(action[0])) return classifyText(request.summary);
  return stop("unclear", `unknown tool ${request.tool}`);
}
