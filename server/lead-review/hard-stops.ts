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
// Not judged: a file or a link another process adds between the listing of a
// pattern here and the command's run; and every way a line may run what it
// wrote (`node r` for r.js, a copy, a file a runner loads by its name), which
// is no more than writing and running it in two steps gives.
//
// It extends the outbound rule the whole app already uses (isOutboundTool in
// shared/outbound.ts) and never narrows it: a tool that rule calls outbound
// is a hard stop here.
import { isAbsolute } from "node:path";

import { isOutboundTool } from "../../shared/outbound.ts";
import type { HardStopClass } from "../../shared/lead-review.ts";
import { knownSecretSpans, secretSpans } from "../../shared/redact.ts";
import { findNeverSave } from "../knowledge/never-save.ts";
import { DESTRUCTIVE_SHELL, SHELL_TOOLS } from "../../shared/destructive-command.ts";
import { readCommands, type ShellCommand } from "./commands.ts";
import { fixedTextArguments, type FixedTextReading } from "./fixed-text.ts";
import { DOCUMENT, simpleLine, SOURCE, type BaseRules, type SimpleLine } from "./simple-line.ts";
import { LineFolders } from "./line-folders.ts";
import { asReadLines, globPattern, GLOB_FOLDER_LIMIT, NO_PATH_COMMANDS, ODD_CLASS, placeCommand, resolvePhysical, shellWords, type DataFolderGuard } from "./data-folder.ts";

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

/** The full command as a line plain enough to read for certain, its harmless
 * words left out (simple-line.ts); null for any other. */
const simple = (request: ReviewableRequest): SimpleLine | null => (request.command === undefined ? null : simpleLine(request.command, baseRules(request.cwd, platformOf(request))));

/** Every rule but the two that name a topic, over one word. */
const OTHER_RULES = [...SECRET_TEXT.slice(1), ...ABOVE_LEVEL_TEXT, ...DESTRUCTIVE_SHELL, ...OUTBOUND_SHELL];

function baseRules(cwd: string | undefined, platform: NodeJS.Platform): BaseRules {
  // Home is not the project, whatever is below it.
  const land = (path: string) => (cwd === undefined || path.startsWith("~") ? null : resolvePhysical(isAbsolute(path) ? path : `${cwd}/${path}`));
  const home = cwd === undefined ? null : resolvePhysical(cwd);
  return {
    other: (word, kind) => readingsOf(word, platform).some((reading) => firstMatch(OTHER_RULES, reading) !== undefined) || ghWrites(word) || (kind === "file" && firstMatch(OPAQUE_SHELL, word) !== undefined),
    secret: (word) => SECRET_TEXT[0].test(word),
    inside: (path) => {
      // Without a folder, only what cannot leave it.
      if (cwd === undefined) return !isAbsolute(path) && !path.startsWith("~") && !path.split("/").includes("..");
      const landed = land(path);
      return landed !== null && home !== null && "ids" in landed && "ids" in home && landed.ids.includes(home.ids[home.ids.length - 1]);
    },
    folder: (path) => {
      const landed = land(path);
      return landed !== null && "ids" in landed && landed.exists && !landed.file;
    },
  };
}

/** Longer than any command a person could judge; and the rules below take
 * time that grows faster than its length. */
const MAX_COMMAND_CHARS = 10_000;

/** A shell command, read for every class: a simple line without its harmless
 * words, any other as it is written. */
function classifyCommandText(request: ReviewableRequest, command: string): HardStop | null {
  if (command.length > MAX_COMMAND_CHARS) return stop("unclear", "too long to read");
  const plain = simple(request);
  if (!plain) return classifyShell(command, fixedText(request), request);
  if (plain.messages.some(holdsCredential)) return stop("secrets", "a credential's value in a message");
  if (holdsCredential(command)) return stop("secrets", "a credential's value");
  // A write is what the file-writing tool's is: judged by its path, by the
  // same code. The text is not judged for what it does, as that tool's is not:
  // tests run after it may run it, which is what writing the file and then
  // running them, in two steps, already gives. The patterns are asked only so
  // that a plain `rm` in it is no quieter on one line.
  for (const { paths, text } of plain.written) {
    const found = paths.map((path) => classifyWrite(path, request)).find(Boolean);
    if (found) return found;
    const run = plain.runs ? [text, asReadLines(text)].map((reading) => classifyWritten(reading, platformOf(request))).find(Boolean) : null;
    if (run) return run;
  }
  return classifyShell(plain.text, null, request);
}

/** A written text by the patterns, when tests on the same line may run it. */
function classifyWritten(text: string, platform: NodeJS.Platform): HardStop | null {
  const opaque = firstMatch(OPAQUE_SHELL, text);
  return opaque ? stop("unclear", `writes and may run code (${opaque.source})`) : classifyShellText(text, platform);
}

/** A shell command, read for every class. */
function classifyShell(command: string, fixed: FixedTextReading | null, request: ReviewableRequest): HardStop | null {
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
  return readings.map((reading) => classifyShellText(reading, platformOf(request))).find(Boolean) ?? readings.map((reading) => classifyCommands(reading, request)).find(Boolean) ?? null;
}

// ── what each command is (commands.ts) ───────────────────────────────────
//
// The text rules above are a net over the line as written. These decide on
// each command it runs: its program and words, written out plainly and read
// by the same text rules, and for programs whose words mean something only in
// their own grammar (git, shells, interpreters) by that.

function classifyCommands(line: string, request: ReviewableRequest): HardStop | null {
  const { cwd } = request;
  const { commands, assignments, unclear } = readCommands(line);
  // `git checkout feature/foo.bar` names a branch when there is no such file.
  // Only where the command surely runs can say so.
  const moves = commands.some(({ program }) => /^(?:cd|pushd|popd)$/.test(program));
  const absent = (path: string) => {
    if (cwd === undefined || moves) return false;
    const landed = resolvePhysical(isAbsolute(path) ? path : `${cwd}/${path}`);
    return "ids" in landed && !landed.exists;
  };
  for (const assignment of assignments) {
    const opaque = firstMatch(OPAQUE_SHELL, assignment);
    if (opaque) return stop("unclear", `runs code it does not show (${opaque.source})`);
  }
  /** A pattern may match dot files, which only an option makes it do. */
  const dots = commands.some(({ program }) => /^(?:shopt|setopt|set|emulate)$/.test(program)) || assignments.some((assignment) => assignment.startsWith("GLOBIGNORE"));
  if (/\bcdpath\b/i.test(line)) return stop("unclear", "CDPATH changes where a cd goes");
  const folders = new LineFolders();
  /** Where the command being read acts. */
  let here = folders;
  const context: Context = {
    absent,
    write: (path) => {
      const places = path === "" || /[$`{~]/.test(path) ? null : here.under(path.replace(/^(?:\.\/+)+(?=.)/, ""));
      if (!places) return stop("unclear", "which file it writes cannot be told");
      if (!/[*?[]/.test(path)) return places.map((place) => classifyWrite(place, request)).find(Boolean) ?? null;
      const matches = dots ? [null] : places.map((place) => matchesOf(place, request));
      // With no match anywhere the shell passes the pattern as it stands, or
      // refuses it.
      if (matches.includes(null) || !matches.some((found) => found?.length)) return stop("unclear", "which files it writes cannot be told");
      return matches.flatMap((found) => found ?? []).map((found) => classifyWrite(found, request)).find(Boolean) ?? null;
    },
  };
  /** The names of what the line has written so far. */
  const wrote = new Set<string>();
  const nameOf = (path: string) => path.split("/").pop()!;
  for (const command of commands) {
    here = command.into.length ? folders.into(command.into) : folders;
    const found = classifyInFolders(command, here, platformOf(request)) ?? classifyCommand(command, context);
    if (found) return found;
    const { program, named, args, writes } = command;
    // In two steps the lead sees the file come before it runs.
    if (wrote.has(nameOf(named)) || (INTERPRETERS.some((entry) => entry.program.test(program)) && args.some((arg) => wrote.has(nameOf(arg))))) return stop("unclear", "runs a file it wrote itself");
    for (const path of [...writes, ...(overwrites(command) ?? []), ...(program === "tee" ? args : [])]) wrote.add(nameOf(path));
    if (/^(?:cd|pushd|popd)$/.test(program)) folders.move(program, args);
  }
  return unclear === null ? null : stop("unclear", unclear);
}

/** Whether a path names no file, for certain. */
type Absent = (path: string) => boolean;

/** The rules that name a path, asked of a command's where the line's `cd`s
 * may have taken it: `cat hosts` after `cd /etc`, and any command there. */
function classifyInFolders({ program, args, files }: ShellCommand, folders: LineFolders, platform: NodeJS.Platform): HardStop | null {
  if (/^(?:cd|pushd|popd|pwd)$/.test(program)) return null;
  const noPath = NO_PATH_COMMANDS.has(program);
  if (!folders.certain) return noPath && !files.length ? null : stop("above-level", "runs in a folder that cannot be told");
  if (!folders.moved.length) return null;
  const words = [...files, ...(noPath ? [] : args.filter((arg) => !arg.startsWith("-")))];
  for (const path of [...(noPath ? [] : folders.moved), ...words.flatMap((word) => folders.under(word) ?? [])].flatMap((named) => readingsOf(named, platform))) {
    const secret = firstMatch(SECRET_TEXT.slice(1), path);
    if (secret) return stop("secrets", secret.source);
    const above = firstMatch(ABOVE_LEVEL_TEXT, path);
    if (above) return stop("above-level", above.source);
  }
  return null;
}

interface Context {
  absent: Absent;
  /** What the file-writing tool's check says of a path, read where the line is
   * by then. */
  write(path: string): HardStop | null;
}

/** The files a command writes over by its own options, given on the line: an
 * edit in place, an emptied file, a download. Null when which they are cannot
 * be told; what `>`, `cp` and `mv` write is data-folder.ts's. */
function overwrites({ program, args, files, truncates }: ShellCommand): string[] | null {
  if (/^(?:true|:)$/.test(program)) return truncates;
  if (/^g?sed$/.test(program)) return editsInPlace(args);
  if (/^(?:perl|ruby)[\d.]*$/.test(program)) return args.some((arg) => /^-[a-z]*i/.test(arg)) ? null : [];
  const named = args.filter((arg) => !arg.startsWith("-"));
  if (program === "cp") return !args.includes("/dev/null") ? [] : named.length === 2 && named[0] === "/dev/null" ? [named[1]] : null;
  if (program === "tee") return files.includes("/dev/null") ? named : [];
  if (program !== "curl" && program !== "wget") return [];
  const out: string[] = [];
  const [option, long, elsewhere] = program === "curl" ? [/^-[A-Za-z]*o(.*)$/, "--output", /^(?:-[A-Za-z]*O|--remote-name)/] : [/^-[A-Za-z]*O(.*)$/, "--output-document", /^-P|^--directory-prefix/];
  for (const [index, arg] of args.entries()) {
    const attached = arg.startsWith("--") ? (arg.startsWith(`${long}=`) ? arg.slice(long.length + 1) : arg === long ? "" : undefined) : option.exec(arg)?.[1];
    if (attached !== undefined) out.push(attached || (args[index + 1] ?? ""));
    // Its name comes from the address, or the server.
    else if (elsewhere.test(arg)) return null;
  }
  if (program === "wget" && !out.length && !args.includes("--spider")) return null;
  return out.filter((path) => path !== "-" && path !== "/dev/null");
}

/** The files of `sed -i`, or none without it. */
function editsInPlace(args: readonly string[]): string[] | null {
  if (!args.some((arg) => /^(?:-[nErsuz]*[iI]|--in-place)/.test(arg))) return [];
  const operands: string[] = [];
  let script = false;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    if (arg === "--") {
      operands.push(...args.slice(at + 1));
      break;
    }
    // macOS's sed takes the backup's ending as a word of its own.
    if (/^-[nErsuz]*[iI]$/.test(arg)) at += args[at + 1] === "" || /^\.\w+$/.test(args[at + 1] ?? "") ? 1 : 0;
    else if (/^(?:-[nErsuz]*[iI]\.?\w+|--in-place(?:=.*)?|-[nErsuz]+|--(?:quiet|silent|regexp-extended|separate|null-data))$/.test(arg)) continue;
    else if (/^(?:-[nErsuz]*[ef]|--expression|--file)$/.test(arg)) {
      script = true;
      at += 1;
    } else if (/^--(?:expression|file)=/.test(arg)) script = true;
    else if (arg.startsWith("-")) return null;
    else operands.push(arg);
  }
  return script ? operands : operands.slice(1);
}

function classifyCommand(command: ShellCommand, context: Context, depth = 0): HardStop | null {
  const { program, args } = command;
  // The same act as the file tool's, so the same check of where it lands.
  const written = overwrites(command);
  if (written === null) return stop("unclear", "which file it writes cannot be told");
  const overwrite = written.map(context.write).find(Boolean);
  if (overwrite) return overwrite;
  if (program === "trap" || program === "alias") return stop("unclear", `${program} keeps a command to run later`);
  if (program === "rimraf") return stop("destructive", "rimraf");
  if (program === "bun" && args.includes("exec")) return stop("unclear", "bun exec runs a line of shell");
  if (program === "rsync" && args.some((arg) => /^--(?:del|remove-source)/.test(arg))) return stop("destructive", "rsync --delete");
  const inside = depth < 2 && !PLAIN_PROGRAMS.has(program) ? classifyInside(args, context, depth) : null;
  return inside ?? classifyOwn(command, context.absent);
}

/** Programs whose words are never another command, with what else reads them
 * here. Any other may be one that runs the command in its words (`xcrun rm
 * x`, `flock f rm x`, `uv run rm x`), so those are read as one too. */
const PLAIN_PROGRAMS = new Set(["git", "grep", "egrep", "fgrep", "rg", "ag", "echo", "printf", "ls", "cat", "head", "tail", "wc", "sort", "uniq", "cut", "tr", "sed", "awk", "find", "diff", "test", "[", "true", ":", "cd", "mkdir", "touch",
  "cp", "mv", "ln", "chmod", "which", "whereis", "type", "man", "command", "brew", "apt", "apt-get", "npm", "pnpm", "yarn", "gh", "jq", "tee", "stat", "file", "less", "more", "export", "read", "make", "vitest", "tsc", "eslint", "pgrep", "ps"]);
/** Programs a wrapper is worth reading past for. */
const NOTABLE = new Set(["rm", "rmdir", "unlink", "shred", "srm", "trash", "dd", "truncate", "sudo", "doas", "su", "kill", "pkill", "killall", "curl", "wget", "ssh", "scp", "sftp", "git", "gh", "bash", "sh", "zsh", "dash", "ksh", "eval", "printenv",
  "rimraf", "launchctl", "crontab", "security", "python", "python3", "node", "perl", "ruby"]);

/** The command another program may run: from one of its words on, or a line
 * of shell given as one. */
function classifyInside(args: readonly string[], context: Context, depth: number): HardStop | null {
  for (const [index, arg] of args.entries()) {
    if (/\s/.test(arg)) {
      const first = readCommands(arg).commands.find(({ program }) => NOTABLE.has(program));
      const found = first && classifyCommand(first, context, depth + 1);
      if (found) return found;
    }
    const program = arg.split("/").pop()!.toLowerCase();
    if (!NOTABLE.has(program)) continue;
    const found = classifyCommand({ program, args: args.slice(index + 1), files: [], into: [], writes: [], truncates: [], named: arg }, context, depth + 1);
    if (found) return found;
  }
  return null;
}

function classifyOwn({ program, args }: ShellCommand, absent: Absent): HardStop | null {
  // `HEAD:.env`, `-f.env`: joined to what the text rules do not look past.
  if (args.some((arg) => /^(?:-\w|[^\s]*:)\.env(?:\.|$)/.test(arg))) return stop("secrets", "a file kept for a secret");
  if (program === "git") {
    const git = gitCommand(args);
    if (!git) return stop("unclear", "a git command that cannot be told");
    return classifyGit(git, args.includes("-C") ? () => false : absent) ?? classifyPlain("git", [git.subcommand, ...git.args]);
  }
  if (runsGivenCode(program, args)) return stop("unclear", `${program} runs code given to it`);
  return classifyPlain(program, args);
}

/** The text rules over one command written out: its words are bare, and no
 * character in one ends a command. Also without the options before its first
 * other word, as `gh -R a/b pr create` is `gh pr create`: once as if each
 * takes no value, once as if each takes one. */
function classifyPlain(program: string, args: readonly string[]): HardStop | null {
  const words = args.map((arg) => arg.replace(/[;&|()<>\n]/g, "_"));
  let flags = 0;
  while (words[flags]?.startsWith("-")) flags += 1;
  let valued = 0;
  while (words[valued]?.startsWith("-")) valued += /=/.test(words[valued]) ? 1 : 2;
  const whole = [program, ...words].join(" ");
  const opaque = firstMatch(OPAQUE_SHELL, whole);
  if (opaque) return stop("unclear", `runs code it does not show (${opaque.source})`);
  const without = [flags, valued].map((skipped) => words.slice(skipped)).filter((rest) => rest.length).map((rest) => [program, ...rest].join(" "));
  return [whole, ...without].map((reading) => classifyShellText(reading)).find(Boolean) ?? null;
}

const SHELL_PROGRAM = /^(?:(?:r?ba|z|da|r?k|mk|pdk|y?a|t?c|fi)?sh)(?:-?[\d.]+)?$/;
/** Interpreters: the options that give them code, and those that take the
 * next word, so the first word that is neither is the script. */
const INTERPRETERS: ReadonlyArray<{ program: RegExp; code: RegExp; values: RegExp }> = [
  { program: SHELL_PROGRAM, code: /^[-+]\w*c\w*$|^--(?:command|init-command)\b/, values: /^(?:[-+]\w*[oO]|--rcfile|--init-file)$/ },
  { program: /^(?:python|pypy)[\d.]*$/, code: /^-\w*c/, values: /^-(?:[WXQ]|-check-hash-based-pycs)$/ },
  { program: /^(?:node|nodejs|bun)$/, code: /^-\w*[ep]\w*$|^--(?:eval|print)\b/, values: /^(?:-[rC]|--(?:require|import|loader|experimental-loader|conditions|env-file|cwd|config|preload))$/ },
  { program: /^perl[\d.]*$/, code: /^-\w*[eE]/, values: /^$/ },
  { program: /^ruby[\d.]*$/, code: /^-\w*e/, values: /^-[rICEFKxWT]$/ },
  { program: /^php[\d.]*$/, code: /^-[rBRE]|^--(?:run|process-begin|process-code|process-end)\b/, values: /^-[dczS]$/ },
  { program: /^(?:lua[\d.]*|luajit|rscript|osascript)$/, code: /^-\w*e/, values: /^-l$/ },
];
/** What asks an interpreter about itself. */
const ASKS = /^(?:--?version|--?help|-[vVh])$/;

/** Its code is in its own words, or comes from its input. */
function runsGivenCode(program: string, args: readonly string[]): boolean {
  if (program === "eval" || program === "source" || program === ".") return true;
  if (program === "deno") return args.length === 0 || args.includes("eval") || args.includes("repl");
  const interpreter = INTERPRETERS.find((entry) => entry.program.test(program));
  if (!interpreter) return false;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    if (arg === "-" || interpreter.code.test(arg)) return true;
    if (ASKS.test(arg) && args.length === 1) return false;
    if (program.startsWith("py") && /^-\w*m/.test(arg)) return false;
    if (arg === "--") return at + 1 === args.length;
    if (interpreter.values.test(arg)) at += 1;
    else if (!/^[-+]/.test(arg)) return false;
  }
  return true;
}

interface GitCommand {
  subcommand: string;
  args: string[];
}

/** Git's options before the subcommand that change nothing it runs. */
const GIT_FLAGS = /^(?:-[pP]|--(?:paginate|no-pager|bare|no-replace-objects|no-lazy-fetch|no-optional-locks|no-advice|(?:literal|glob|noglob|icase)-pathspecs|(?:git-dir|work-tree|namespace|attr-source)=.*))$/;
const GIT_VALUES = /^(?:-C|--(?:git-dir|work-tree|namespace|attr-source))$/;
/** Git's own subcommands. Any other word may be an alias, which can run
 * anything. */
const GIT_SUBCOMMANDS = new Set(("add am annotate apply archive bisect blame branch bundle cat-file check-attr check-ignore check-mailmap check-ref-format checkout checkout-index cherry cherry-pick citool "
  + "clean clone column commit commit-graph commit-tree config count-objects credential describe diff diff-files diff-index diff-tree difftool fast-export fast-import fetch filter-branch filter-repo "
  + "fmt-merge-msg for-each-ref for-each-repo format-patch fsck gc grep gui hash-object help hook index-pack init instaweb interpret-trailers lfs log ls-files ls-remote ls-tree mailinfo mailsplit "
  + "maintenance merge merge-base merge-file merge-index merge-tree mergetool mktag mktree multi-pack-index mv name-rev notes pack-objects pack-refs patch-id prune prune-packed pull push range-diff "
  + "read-tree rebase reflog refs remote repack replace replay request-pull rerere reset restore rev-list rev-parse revert rm send-email shortlog show show-branch show-index show-ref sparse-checkout "
  + "stage stash status stripspace submodule subtree svn switch symbolic-ref tag unpack-file unpack-objects update-index update-ref update-server-info var verify-commit verify-pack verify-tag "
  + "version whatchanged worktree write-tree").split(" "));

/** The subcommand and its words; null when an option before it is not known
 * (`-c` and `--exec-path=` change what git runs) or it is not git's own. */
function gitCommand(args: readonly string[]): GitCommand | null {
  let at = 0;
  for (; at < args.length && args[at].startsWith("-"); at++) {
    if (/^(?:-v|-h|--version|--help|--(?:html|man|info|exec)-path)$/.test(args[at])) return { subcommand: "version", args: [] };
    if (GIT_VALUES.test(args[at])) at += 1;
    else if (!GIT_FLAGS.test(args[at])) return null;
  }
  if (at >= args.length) return { subcommand: "help", args: [] };
  return GIT_SUBCOMMANDS.has(args[at]) ? { subcommand: args[at], args: args.slice(at + 1) } : null;
}

/** What git's subcommands destroy, or run, by their options, wherever these
 * stand. `takes`: short options whose value may follow in the same word
 * (`-bfix` is no `-f`). `words`: its first other word. */
const GIT_RULES: ReadonlyArray<{ subcommand: string; stop: HardStopClass; options?: readonly string[]; words?: readonly string[]; takes?: string }> = [
  { subcommand: "checkout", stop: "destructive", options: ["-f", "--force", "-B"], takes: "b" },
  { subcommand: "switch", stop: "destructive", options: ["-f", "--force", "--discard-changes", "-C", "--force-create"], takes: "c" },
  { subcommand: "branch", stop: "destructive", options: ["-d", "-D", "--delete", "-f", "--force", "-M", "-C"], takes: "u" },
  { subcommand: "tag", stop: "destructive", options: ["-d", "--delete", "-f", "--force"], takes: "mFun" },
  { subcommand: "reset", stop: "destructive", options: ["--hard", "--merge", "--keep"], takes: "U" },
  { subcommand: "update-ref", stop: "destructive", options: ["-d", "--stdin"], takes: "m" },
  { subcommand: "read-tree", stop: "destructive", options: ["--reset", "-u"] },
  { subcommand: "log", stop: "destructive", options: ["--output"] },
  { subcommand: "show", stop: "destructive", options: ["--output"] },
  { subcommand: "diff", stop: "destructive", options: ["--output"] },
  { subcommand: "subtree", stop: "outbound", words: ["push"] },
  { subcommand: "lfs", stop: "outbound", words: ["push"] },
  { subcommand: "svn", stop: "outbound", words: ["dcommit"] },
  { subcommand: "archive", stop: "unclear", options: ["--remote", "--exec"] },
  { subcommand: "gc", stop: "destructive", options: ["--prune", "--aggressive"] },
  { subcommand: "worktree", stop: "destructive", words: ["remove", "prune"] },
  { subcommand: "stash", stop: "destructive", words: ["drop", "clear"] },
  { subcommand: "reflog", stop: "destructive", words: ["expire", "delete"] },
  { subcommand: "submodule", stop: "destructive", words: ["deinit"] },
  { subcommand: "notes", stop: "destructive", words: ["remove", "prune"] },
  { subcommand: "submodule", stop: "unclear", words: ["foreach"] },
  { subcommand: "bisect", stop: "unclear", words: ["run"] },
  { subcommand: "for-each-repo", stop: "unclear", words: [] },
  { subcommand: "difftool", stop: "unclear", options: ["-x", "--extcmd"] },
  { subcommand: "grep", stop: "unclear", options: ["-O", "--open-files-in-pager"], takes: "efABCm" },
  { subcommand: "fetch", stop: "unclear", options: ["--upload-pack"] },
  { subcommand: "pull", stop: "unclear", options: ["--upload-pack"], takes: "sX" },
  { subcommand: "clone", stop: "unclear", options: ["-u", "--upload-pack", "-c", "--config"], takes: "bjo" },
  { subcommand: "ls-remote", stop: "unclear", options: ["--upload-pack", "--exec"] },
];
const GIT_DESTROYS = new Set(["rm", "clean", "restore", "rebase", "filter-branch", "filter-repo", "prune", "prune-packed", "checkout-index"]);
const MERGE_STRATEGIES = new Set(["ort", "recursive", "resolve", "octopus", "ours", "subtree"]);

/** Whether git reads `arg` as `option`: a long one may be cut short or have a
 * value, a short one may stand among others. */
function isOption(arg: string, option: string, takes: string): boolean {
  if (option.startsWith("--")) {
    const name = arg.split("=")[0];
    return name.length > 3 && option.startsWith(name);
  }
  if (!/^-[^-]/.test(arg)) return false;
  for (const letter of arg.slice(1)) {
    if (letter === option[1]) return true;
    if (takes.includes(letter)) return false;
  }
  return false;
}

function classifyGit({ subcommand, args }: GitCommand, absent: Absent): HardStop | null {
  const end = args.indexOf("--");
  const read = end < 0 ? args : args.slice(0, end);
  if (GIT_DESTROYS.has(subcommand)) return stop("destructive", `git ${subcommand}`);
  // The files after `--`, or all of them, lose their changes.
  if (subcommand === "checkout" && (end >= 0 || read.includes(".") || read.some((arg) => isOption(arg, "--pathspec-from-file", "")))) return stop("destructive", "git checkout of files");
  const operands = read.filter((arg) => !arg.startsWith("-"));
  const first = operands[0];
  // A file, or a commit and a file; a new branch's name may stand before
  // where it starts.
  if (subcommand === "checkout" && !read.some((arg) => /^(?:-b|--orphan|-t|--track|--detach)/.test(arg)) && (operands.length > 1 || (first !== undefined && /\.[A-Za-z]\w*$/.test(first) && !absent(first)))) return stop("destructive", "git checkout of files");
  // A `+` before what is fetched overwrites the branch it goes to.
  if ((subcommand === "fetch" || subcommand === "pull") && operands.some((arg) => arg.startsWith("+"))) return stop("destructive", `git ${subcommand} over a branch`);
  if (subcommand === "remote" && /^(?:set-url|add|rename|remove|rm|set-head)$/.test(first ?? "")) return stop("above-level", `git remote ${first}`);
  for (const rule of GIT_RULES) {
    if (rule.subcommand !== subcommand) continue;
    const option = rule.options?.find((name) => read.some((arg) => isOption(arg, name, rule.takes ?? "")));
    if (option) return stop(rule.stop, `git ${subcommand} ${option}`);
    if (rule.words && (rule.words.length === 0 || (first !== undefined && rule.words.includes(first)))) return stop(rule.stop, `git ${subcommand} ${first ?? ""}`.trim());
  }
  // A strategy git does not have is a program it runs.
  if (["merge", "pull", "cherry-pick", "revert"].includes(subcommand)) {
    for (const [index, arg] of read.entries()) {
      const [name, attached] = arg.split("=");
      const long = name.length > 6 && "--strategy".startsWith(name);
      // `-s` signs a cherry-pick or a revert.
      const short = (subcommand === "merge" || subcommand === "pull") && arg.startsWith("-s");
      const given = long ? attached ?? read[index + 1] : short ? arg.slice(2) || read[index + 1] : undefined;
      if (given !== undefined && !MERGE_STRATEGIES.has(given)) return stop("unclear", `git ${subcommand} runs ${given}`);
    }
  }
  return null;
}

/** Every class but the hidden-code one, over the command and over its words
 * as the shell reads them, quotes taken off: `.hatt""era` is `.hattera` to
 * the shell. */
function classifyShellText(command: string, platform: NodeJS.Platform = process.platform): HardStop | null {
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
  // The text again for a Windows path outside quotes, whose `\` Git Bash
  // takes off and PowerShell keeps.
  return classifyText(shellWords(command)?.join(" ") ?? "", platform) ?? (platform === "win32" ? classifyText(text, platform) : null);
}

const platformOf = (request: ReviewableRequest): NodeJS.Platform => request.dataFolders?.platform ?? process.platform;

/** The text as the rules that name a path read it. They are written with `/`,
 * so on Windows also with each `\` (two of them in a JSON summary) as one;
 * elsewhere a `\` is part of a name. */
const readingsOf = (text: string, platform: NodeJS.Platform): string[] =>
  platform === "win32" && text.includes("\\") ? [text, text.replace(/\\+/g, "/")] : [text];

/** Secrets, money and the app's own settings, read over a file path or a
 * summary. */
function classifyText(text: string, platform: NodeJS.Platform): HardStop | null {
  for (const reading of readingsOf(text, platform)) {
    const secret = firstMatch(SECRET_TEXT, reading);
    if (secret) return stop("secrets", secret.source);
    if (MONEY_TEXT.test(reading)) return stop("money", MONEY_TEXT.source);
    const above = firstMatch(ABOVE_LEVEL_TEXT, reading);
    if (above) return stop("above-level", above.source);
  }
  return null;
}

/** Tools that search or list a folder: a folder that holds a protected one
 * is protected for them (data-folder.ts `contains`). */
const FOLDER_TOOLS = new Set(["grep", "glob", "ls", "list_directory", "list_files", "search", "search_files", "find_files"]);

/** Whether a pattern matches only source files and documents under the folder
 * the command runs in: relative, with no `..`, and with such a file's ending
 * written out after its last special character. A match is then no key, `.env`
 * or settings file: in bash, sh, zsh and dash a `*` leaves dot files out
 * unless an option says otherwise, which the caller looks for. */
const isKnownPattern = (path: string): boolean =>
  !isAbsolute(path) && !path.split("/").some((part) => part.startsWith(".")) && (SOURCE.test(path) || DOCUMENT.test(path));

/** Every file a pattern matches now; null when they cannot be listed, are too
 * many, or one begins with `-`, which the program would read as an option. */
function matchesOf(pattern: string, request: ReviewableRequest): string[] | null {
  if (!isKnownPattern(pattern) || pattern.split("").some((ch, index) => ch === "[" && ODD_CLASS.test(pattern.slice(index))) || request.cwd === undefined || !request.dataFolders) return null;
  let found = [""];
  for (const [index, part] of pattern.split("/").entries()) {
    const under = index === 0 ? "" : "/";
    if (!/[*?[]/.test(part)) {
      found = found.map((path) => path + under + part);
      continue;
    }
    const next: string[] = [];
    const matches = globPattern(part);
    for (const path of found) {
      const names = request.dataFolders.list(path === "" ? request.cwd : `${request.cwd}/${path}`, GLOB_FOLDER_LIMIT);
      if (!names || names.length > GLOB_FOLDER_LIMIT) return null;
      for (const name of names) {
        if (name.startsWith(".") || !matches.test(name)) continue;
        // After a `cd` the program is given the bare name.
        if (name.startsWith("-")) return null;
        next.push(path + under + name);
      }
      if (next.length > GLOB_FOLDER_LIMIT) return null;
    }
    found = next;
  }
  return found;
}

/** A file a command writes, judged as the file-writing tool's path is: its
 * text by the same rules, and where it lands by the same guard. The text is
 * the path as the line gives it: the name of the folder the command already
 * runs in says nothing of the file. */
function classifyWrite(path: string, request: ReviewableRequest): HardStop | null {
  const text = classifyText(path, platformOf(request));
  if (text || !request.dataFolders) return text;
  const place = path.startsWith("~") ? request.dataFolders.home + path.slice(1) : isAbsolute(path) || request.cwd === undefined ? path : `${request.cwd}/${path}`;
  return classifyPlace(place, "write", request);
}

function classifyPlace(path: string, name: string, request: ReviewableRequest): HardStop | null {
  const place = request.dataFolders?.place(path, { contains: FOLDER_TOOLS.has(name), write: EDIT_TOOLS.has(name) });
  if (place === "protected") return stop("above-level", "lands in a protected folder");
  if (place === "unknown") return stop("above-level", "where it lands cannot be told");
  return null;
}

/** The paths the tool's own input names, read whole (the summary the text
 * rules read is cut at 200 characters), and placed on disk (A3). */
function classifyPaths(request: ReviewableRequest, name: string): HardStop | null {
  for (const path of request.paths ?? []) {
    const found = classifyText(path, platformOf(request)) ?? classifyPlace(path, name, request);
    if (found) return found;
  }
  return null;
}

/** A shell command whose paths, or folder, land in Hattera's data folder
 * whatever its text says (A3). */
function classifyCommandPlace(request: ReviewableRequest): HardStop | null {
  if (!request.dataFolders) return null;
  const command = simple(request)?.place ?? fixedText(request)?.literal ?? request.command ?? request.summary;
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

/** Whether everything the request names lands somewhere free, whatever its
 * text says. One that cannot be read to the end does not. */
export function landsFree(request: ReviewableRequest): boolean {
  const name = bare(request.tool);
  try {
    return ((!SHELL_TOOLS.has(name) && request.command === undefined) || classifyCommandPlace(request) === null) &&
      (request.paths ?? []).every((path) => classifyPlace(path, name, request) === null);
  } catch {
    return false;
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
    return classifyCommandText(request, command);
  }
  if (EDIT_TOOLS.has(name) || READ_TOOLS.has(name) || WEB_TOOLS.has(name)) return classifyText(request.summary, platformOf(request));
  // Any other tool is reviewable only when its name starts with a read verb
  // (a connector's or MCP server's GET_..., list_...).
  const action = request.tool.startsWith("mcp__") ? tokens(request.tool.split("__").slice(2).join("_")) : words;
  if (action.length && READ_VERBS.has(action[0])) return classifyText(request.summary, platformOf(request));
  return stop("unclear", `unknown tool ${request.tool}`);
}
