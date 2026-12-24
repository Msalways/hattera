// A command substitution that can only produce fixed text is not hidden
// code. This recognises exactly one:
//
//   "... $(cat <<'WORD'      (or <<-, or "WORD")
//   any text
//   WORD
//   ) ..."
//
// The quoted delimiter means the shell expands nothing in the body, `cat`
// copies it, and inside double quotes the result is one argument, or part of
// one. Two rules follow:
//
// - The general rule: hard-stops.ts judges the command, by every pattern, as
//   if the text had been written there as a quoted literal, so only this
//   syntax itself is no longer read as hidden code.
// - The message rule, an allow list: a text that is the value of a listed
//   message option (MESSAGE_ARGUMENTS), on a line with only listed commands
//   beside it (COMPANIONS) and only listed characters around it (SAFE_LINE),
//   is only stored, so it is handed over apart and stands as a neutral word
//   in every reading.
//
// Not seen here, as for every program name: a `cat` or `git` that an earlier
// command put in the place of the usual one.
//
// It answers null, and the command is judged as it always was, whenever any
// of these is not certain:
//
// - The shape: one `cat` with no argument, one heredoc, nothing after the
//   delimiter's line but blank space and `)`, inside double quotes.
// - Where the text ends, in every shell. macOS's bash (3.2) counts quotes
//   and parentheses in the body and runs what follows an unmatched `)`;
//   bash and ksh also end the text at a line `WORD)`; bash 3.2 joins a line
//   ending in `\` to the next. Such bodies are refused (bodyIsPlain).
// - What surrounds it: the rest of the command must be plain text, with no
//   expansion, group, brace or other heredoc, or the quotes around the
//   construct could not be trusted.
// - That `cat` is the usual one: nothing in the command may define, alias or
//   place another (CHANGES_CAT).
// - That the text is an argument, and not one its command is known to run as
//   code (RUNS_ITS_ARGUMENT, CODE_OPTION). Those lists only add stops.
import { shellTokens } from "./data-folder.ts";
import { COMMAND_CHARS } from "./prompt.ts";

export interface FixedTextReading {
  /** Each construct as a neutral word: what the outer command itself says. */
  masked: string;
  /** Each construct as its text in quotes: what the program receives. */
  literal: string;
  /** As `masked`, but each argument that is one word, or an option, stands
   * as the shell passes it, unquoted: `git "$(... push ...)"` is a push. */
  bare: string;
  /** The texts that are messages, which the readings leave out. */
  messages: string[];
}

const PLACEHOLDER = "text";
const OPENING = /\$\([ \t]*cat[ \t]+<<(-?)(?:'(\w+)'|"(\w+)")[ \t]*\n/y;
const CLOSING = /[ \t\n]*\)/y;
/** Control characters some shells drop or use themselves. */
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\0-\x08\x0b-\x1f\x7f]/;

/** Words that define or replace a command, or set a variable by its name, so
 * could change what `cat` runs. A path that ends in `cat` counts too (`ln -s
 * /bin/sh ~/bin/cat`). None does as an argument of a command that puts
 * nothing in a program's place: `git add src/cat`. */
const CHANGES_CAT = new Set(["alias", "autoload", "builtin", "coproc", "declare", "emulate", "enable", "export", "fc", "float", "for", "foreach", "function", "getopts",
  "hash", "integer", "let", "local", "mapfile", "nameref", "print", "read", "readarray", "readonly", "sched", "select", "set", "trap", "typeset", "vared",
  "zformat", "zmodload", "zparseopts", "zregexparse", "zstyle"]);
/** An assignment to the command search path, or to an element of a table
 * (`functions[cat]=`, `BASH_CMDS[cat]=`). */
const SETS_CAT = /^(?:path\+?=|\w+\[)/i;

/** Programs that run code, or another program, named in their arguments. */
const RUNS_ITS_ARGUMENT = new RegExp(`^(?:${[
  "(?:r?ba|z|da|r?k|mk|pdk|y?a|t?c|fi|xon|o|elvi)?sh(?:-?[\\d.]+)?", "nu", "busybox",
  "eval", "exec", "command", "source", "\\.", "env", "nohup", "nice", "ionice", "timeout", "gtimeout", "time", "stdbuf", "setsid", "chroot", "unshare",
  "sudo", "doas", "su", "xargs", "parallel", "watch", "entr", "flock", "script", "expect", "tmux", "screen", "at", "batch", "find", "fd",
  "python[\\d.]*", "pypy[\\d.]*", "ipython[\\d.]*", "uv", "uvx", "pipx", "node", "nodejs", "deno", "bun", "bunx", "npx", "pnpx", "tsx", "ts-node", "zx",
  "perl[\\d.]*", "ruby[\\d.]*", "irb", "php[\\d.]*", "lua[\\d.]*", "luajit", "tclsh[\\d.]*", "wish", "rscript", "julia", "elixir", "iex", "erl", "escript", "scala", "groovy",
  "jshell", "swift", "ghci", "runghc", "ocaml", "osascript", "powershell", "pwsh", "cmd",
  "[gmn]?awk", "g?sed", "ed", "ex", "vim?", "nvim", "emacs", "gdb", "lldb", "m4", "g?make", "ninja", "just", "task", "sqlite3?", "psql", "mysql", "mariadb",
  // Subcommands that take a command: `npm exec`, `git bisect run`.
  "run", "foreach", "x", "dlx",
].join("|")})$`, "i");
/** An option whose value is code or a command: `-c`, `-lc`, `-e`,
 * `--command`, `--post-hook`. */
const CODE_OPTION = [/^-\w*[ce]$/,
  /^--?(?!no-)(?:[\w-]*-)?(?:eval|expr|expression|exec|execute|command|cmd|program|shell|script|pager|editor|run|call|action|hook|filter|print|pack|extcmd)(?:[-=]|$)/i];
/** Arguments known to be messages: the program stores the text, and neither
 * acts on it nor opens it as a path. An allow list, so what is not in it is
 * judged as any argument. `flags` are the options that take no value, or
 * only an attached one: with any other before it, which word is the message
 * would be a guess (`git commit -F -m <text>`).
 *
 * Sound for git because an alias cannot replace a built-in subcommand. Not
 * `revert` or `cherry-pick`, whose `-m` is a parent's number. */
const MESSAGE_ARGUMENTS: ReadonlyArray<{ program: string; subcommand: string; options: readonly string[]; flags: readonly string[] }> = [
  { program: "git", subcommand: "commit", options: ["-m", "--message"], flags: ["-a", "--all", "-s", "--signoff", "-q", "--quiet", "-v", "--verbose", "-n", "--no-verify", "--amend", "--no-edit", "--allow-empty", "-S", "--no-gpg-sign"] },
  { program: "git", subcommand: "tag", options: ["-m", "--message"], flags: ["-a", "--annotate", "-s", "--sign", "--no-sign", "-f", "--force"] },
  { program: "git", subcommand: "merge", options: ["-m", "--message"], flags: ["--no-ff", "--ff", "--ff-only", "--squash", "--no-squash", "--no-commit", "--no-edit", "-q", "--quiet", "-v", "--verbose", "--stat", "-n", "--no-stat", "--signoff", "-S", "--no-gpg-sign"] },
];
/** Options of theirs that take a value, given attached: no editor, no file. */
const VALUED_OPTION = /^--(?:author|date|cleanup)=/;
/** Options before the subcommand, with how many words each takes. */
const BEFORE_SUBCOMMAND = new Map([["-C", 2], ["--no-pager", 1]]);

/** The only other commands on a line with a message: what they do does not
 * depend on it, and they run nothing a message could be written into. `rest`
 * is what may follow the words: anything, or one path given plainly. */
const COMPANIONS: ReadonlyArray<{ words: readonly string[]; rest: "any" | "path" }> = [
  { words: ["cd"], rest: "path" },
  { words: ["git", "add"], rest: "any" },
  { words: ["git", "status"], rest: "any" },
];

/** All a line with a message may hold outside it. An allow list of
 * characters, not a reading of shell syntax: a reading can be wrong (it was:
 * `\\>&` is a `>` and then the end of a command), while these mean nothing to
 * any shell, so the words and the ends of commands are plain to see.
 *
 * - letters, digits, `_`, `-`, `.`, `/`: names, options and paths;
 * - `=`: an option's value; `:`, `@`, `,`, `+`: scoped folders (`@app/x`),
 *   branches, addresses, dates and times;
 * - the space; and quotes, around nothing but these;
 * - `&&`, `;` and a newline, which end a command.
 *
 * Where one of them does mean something, it is only at a word's start (`=x`,
 * `+1`, `a=b`), and the words are lists too. */
const SAFE_LINE = /^(?:[\w./=:@,+ -]|'[\w./=:@,+ -]*'|"[\w./=:@,+ -]*"|&&|;|\n)*$/;

/** Words a command may follow in the same segment. */
const BEFORE_COMMAND = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "time", "command", "builtin", "noglob", "nocorrect", "nohup", "-"]);

interface Construct {
  /** The program that stores it, when it is a message. */
  message?: true;
  start: number;
  /** Just past its `)`. */
  end: number;
  body: string;
}

/** The construct at `start`, whose shape is right to its last character. */
function constructAt(command: string, start: number): Construct | null {
  OPENING.lastIndex = start;
  const opening = OPENING.exec(command);
  if (!opening) return null;
  const strip = opening[1] === "-";
  const delimiter = opening[2] ?? opening[3];
  const lines: string[] = [];
  for (let at = OPENING.lastIndex; ;) {
    const newline = command.indexOf("\n", at);
    if (newline < 0) return null;
    const raw = command.slice(at, newline);
    const line = strip ? raw.replace(/^\t+/, "") : raw;
    at = newline + 1;
    if (line === delimiter) {
      CLOSING.lastIndex = at;
      if (!CLOSING.test(command) || !bodyIsPlain(lines, delimiter)) return null;
      // A substitution's final newlines are dropped.
      return { start, end: CLOSING.lastIndex, body: lines.join("\n").replace(/\n+$/, "") };
    }
    lines.push(line);
  }
}

/** An escape, or a `${` or `$[`: what bash 3.2 makes of one is not modelled
 * below. */
const ESCAPES_OR_OPENS = /\\[^\w\s]|\$[{[]/;

/** Every shell ends this body at its delimiter, or refuses the command. */
function bodyIsPlain(lines: readonly string[], delimiter: string): boolean {
  if (lines.some((line) => line.endsWith("\\"))) return false;
  // bash 3.2 also rewrites `$'...'` and `$"..."` in the body.
  if (lines.some((line) => /\$['"]/.test(line))) return false;
  if (lines.some((line) => line.trimStart().startsWith(delimiter) && line.includes(")"))) return false;
  const body = lines.join("\n");
  return !body.includes(")") || (!ESCAPES_OR_OPENS.test(body) && readByOldBash(body) !== "ends");
}

/** How bash 3.2 reads a body. It does not know it is in a heredoc: it looks
 * for the closing `)` through quotes, backticks and nested parentheses, once
 * to parse the command and once more, minding `#` comments, to run it.
 *
 * - `ends`: one of the two takes a `)` of the body for the closing one, and
 *   what follows it would run.
 * - `open`: one is inside a quote or a parenthesis at the end. It reads on,
 *   and refuses the command when no `)` comes.
 * - `whole`: both are where they started. */
function readByOldBash(body: string): "whole" | "open" | "ends" {
  let reading: "whole" | "open" = "whole";
  for (const comments of [false, true]) {
    /** What it is inside of, innermost last. */
    const inside: string[] = [];
    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      const top = inside[inside.length - 1] ?? "(";
      if (top === "'" || top === "`") {
        if (ch === top) inside.pop();
      } else if (top === '"') {
        if (ch === '"') inside.pop();
        else if (ch === "`") inside.push(ch);
        else if (ch === "$" && body[i + 1] === "(") inside.push(body[++i]);
      } else if (comments && ch === "#" && (i === 0 || /\s/.test(body[i - 1]))) {
        while (i + 1 < body.length && body[i + 1] !== "\n") i++;
      } else if (ch === ")") {
        if (!inside.length) return "ends";
        inside.pop();
      } else if ("('\"`".includes(ch)) inside.push(ch);
    }
    if (inside.length) reading = "open";
  }
  return reading;
}

/** A body bash 3.2 may read on from, past its own end. */
const leavesOpen = (body: string) => ESCAPES_OR_OPENS.test(body) || readByOldBash(body) !== "whole";

/** A word of the command around the constructs, quotes and escapes taken
 * off. */
interface Word {
  /** Where it starts in the command. */
  start: number;
  value: string;
  /** `value` with each construct as its text. */
  passed: string;
  /** It holds an unquoted `*`, `?` or `[`. */
  glob: boolean;
  /** What stands before its first construct; null when it holds none. */
  before: string | null;
}

/** Which of a command's words are messages the program stores, by index; null
 * when it is not one that stores any, or a word's part in it is not certain.
 * The words are read in order, as the program reads them. */
function messageWords(command: readonly Word[]): Set<number> | null {
  // A pattern may expand to an option.
  if (command.some(({ glob }) => glob)) return null;
  const words = command.map(({ passed }) => passed);
  let at = 1;
  while (BEFORE_SUBCOMMAND.has(words[at])) at += BEFORE_SUBCOMMAND.get(words[at])!;
  const entry = MESSAGE_ARGUMENTS.find(({ program, subcommand }) => words[0] === program && words[at] === subcommand);
  if (!entry) return null;
  const messages = new Set<number>();
  for (at += 1; at < words.length; at++) {
    const word = words[at];
    if (word === "--") break;
    if (entry.options.includes(word)) messages.add(at += 1);
    else if (entry.options.some((option) => option.startsWith("--") && word.startsWith(`${option}=`))) messages.add(at);
    else if (word.startsWith("-") && !entry.flags.includes(word) && !VALUED_OPTION.test(word)) return null;
  }
  return messages;
}

/** Whether `word`, right after the words `earlier` of the same command, is
 * one construct and nothing else, given as a message. */
function isMessage(earlier: readonly Word[], word: Word): boolean {
  const option = word.before ?? "";
  if (word.value !== option + PLACEHOLDER || (option !== "" && !option.endsWith("="))) return false;
  return messageWords([...earlier, { ...word, passed: word.value }])?.has(earlier.length) ?? false;
}

/** A command that may stand on a line with a message. */
function isCompanion(words: readonly Word[]): boolean {
  return COMPANIONS.some((companion) => {
    if (!companion.words.every((word, index) => words[index]?.passed === word && !words[index].glob)) return false;
    const rest = words.slice(companion.words.length);
    return companion.rest === "any" || (rest.length === 1 && rest[0].before === null && !rest[0].glob && /^[^-+=]/.test(rest[0].passed));
  });
}

/** Reads the words of one command after another, and says when one makes a
 * construct's text more than fixed text given as an argument. */
function wordRules() {
  /** Words of this command so far, redirect targets left out. */
  let earlier: Word[] = [];
  let named = false;
  let redirected = false;
  let target = false;
  let stores = false;
  /** Every command on the line is one that stores a message, at most one of
   * them, or a companion of it. */
  let stored = 0;
  let alone = true;
  /** Names a word other than the command's own ends in: a program one of
   * them may put in the usual one's place (`ln -s x ~/bin/git`). */
  const placed = new Set<string>();
  /** The same, of the command being read. */
  let names = new Set<string>();
  /** A command that may define or replace another. */
  let changes = false;
  let changing = false;
  return {
    changesCat: () => changes || placed.has("cat"),
    placed,
    isMessage: (word: Word) => !target && isMessage(earlier, word),
    /** Whether a message on this line stays one. */
    safeCompany: () => alone && stored === 1,
    /** `;`, `&&`, `||`, a newline or the end; or a pipe or a background `&`,
     * which join the command to others. */
    next(joined = false) {
      if (joined) alone = false;
      if (stores) {
        stored += 1;
        if (messageWords(earlier) === null) alone = false;
      } else if (earlier.length && !isCompanion(earlier)) {
        alone = false;
        for (const name of names) placed.add(name);
        changes ||= changing;
      }
      names = new Set();
      changing = false;
      earlier = [];
      named = redirected = target = stores = false;
    },
    redirect() {
      redirected = target = true;
      alone = false;
    },
    allows(word: Word, isMessage: boolean): boolean {
      const { value } = word;
      if (isMessage) stores = true;
      const passed = isMessage ? value : word.passed;
      const isTarget = target;
      target = false;
      const assigns = /^\w+\+?=/.test(value);
      const isCommand = !isTarget && !named && !assigns && !BEFORE_COMMAND.has(value) && !(value.startsWith("-") && earlier.length > 0);
      const name = passed.split("/").pop()!.toLowerCase();
      if (!isCommand) names.add(name);
      if (CHANGES_CAT.has(passed)) changing = true;
      if (SETS_CAT.test(value)) return false;
      if (passed.startsWith("-v") && earlier.some((word) => /(?:^|\/)printf$/i.test(word.passed))) return false;
      // A command named by a pattern could be any of the above.
      if (isCommand && word.glob && value !== "[" && value !== "[[") return false;
      if (word.before !== null) {
        // The command itself, a setting before it, or a file it writes.
        if (!named || redirected) return false;
      }
      if (word.before !== null && !isMessage) {
        if (earlier.some((word) => RUNS_ITS_ARGUMENT.test(word.passed.split("/").pop()!))) return false;
        if ([...earlier.map((word) => word.passed), word.before].some((word) => CODE_OPTION.some((option) => option.test(word)))) return false;
      }
      if (isCommand) named = true;
      if (!isTarget) earlier.push({ ...word, passed });
      return true;
    },
  };
}

/** `text` as one single-quoted literal. */
const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** The command read with every `$(cat <<'WORD' ...)` as the fixed text it
 * is, or null when it holds none, or when anything about one, or about the
 * command around it, is in doubt. */
export function fixedTextArguments(command: string): FixedTextReading | null {
  return read(command, true);
}

function read(command: string, withMessages: boolean): FixedTextReading | null {
  // Longer than the lead is shown: what follows the text could be unseen.
  if (!command.includes("$(") || command.length > COMMAND_CHARS || CONTROL.test(command)) return null;
  const constructs: Construct[] = [];
  const rules = wordRules();
  /** The words that hold a construct, as `bare` gives them. */
  const holders: Span[] = [];
  let word: Word | null = null;
  let at = 0;
  const current = () => (word ??= { start: at, value: "", passed: "", glob: false, before: null });
  const add = (text: string) => {
    current().value += text;
    current().passed += text;
  };
  const wordEnds = () => {
    const done = word;
    word = null;
    if (done === null) return true;
    if (done.before === null) return rules.allows(done, false);
    const message = withMessages && rules.isMessage(done);
    // A message is the whole of its argument: the one construct in it.
    if (message) constructs[constructs.length - 1].message = true;
    holders.push({ start: done.start, end: at, text: message ? done.value : /^-\S|^\S*$/.test(done.passed) ? done.passed : PLACEHOLDER });
    return rules.allows(done, message);
  };
  let quote: "'" | '"' | null = null;
  /** Where the last redirect's `<` or `>` stands. */
  let redirect = -2;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    at = i;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else add(ch);
      continue;
    }
    if (ch === "`") return null;
    if (ch === "\\") {
      const next = command[++i];
      if (next === undefined) return null;
      // An escaped newline joins two lines, inside a word too.
      if (next === "\n") continue;
      add(quote && !'$`"\\'.includes(next) ? `\\${next}` : next);
      continue;
    }
    if (ch === "$") {
      const found = quote ? constructAt(command, i) : null;
      if (!found) return null;
      const holder = current();
      holder.before ??= holder.value;
      holder.value += PLACEHOLDER;
      holder.passed += found.body;
      constructs.push(found);
      i = found.end - 1;
      continue;
    }
    if (ch === quote) {
      quote = null;
      continue;
    }
    if (quote) {
      add(ch);
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current();
      continue;
    }
    if ("(){}".includes(ch)) return null;
    if (ch === "#" && /['"\\]/.test(command.slice(i, command.indexOf("\n", i) < 0 ? undefined : command.indexOf("\n", i)))) return null;
    if (ch === " " || ch === "\t") {
      if (!wordEnds()) return null;
      continue;
    }
    if (ch === "<" || ch === ">") {
      if (ch === "<" && command[i + 1] === "<") return null;
      // A number right before it is the redirect's own.
      if (word && /^\d+$/.test((word as Word).value)) word = null;
      if (!wordEnds()) return null;
      rules.redirect();
      redirect = i;
      continue;
    }
    // `>&`, `<&`, `&>` and `>|` are redirects, not the end of a command.
    if ((ch === "&" && (redirect === i - 1 || command[i + 1] === ">")) || (ch === "|" && redirect === i - 1)) {
      if (!wordEnds()) return null;
      continue;
    }
    if (";&|\n".includes(ch)) {
      if (!wordEnds()) return null;
      const twice = (ch === "&" || ch === "|") && command[i + 1] === ch;
      if (twice) i++;
      rules.next((ch === "&" || ch === "|") && !twice);
      continue;
    }
    if ("*?[".includes(ch)) current().glob = true;
    add(ch);
  }
  at = command.length;
  if (quote || !wordEnds() || !constructs.length) return null;
  rules.next();
  if (rules.changesCat()) return null;
  // After a body bash 3.2 may read on from, a later `)` would end that read
  // and the command would run out of step. With none, it is refused whole.
  const open = constructs.find(({ body }) => leavesOpen(body));
  if (open && command.includes(")", open.end)) return null;
  const messages = constructs.filter(({ message }) => message);
  const masked = replaced(command, constructs.map((construct) => ({ ...construct, text: PLACEHOLDER })));
  if (messages.length && !(rules.safeCompany() && messages.length === constructs.length && SAFE_LINE.test(masked))) {
    // Another program put in the place of the one that stores it: in doubt.
    if (MESSAGE_ARGUMENTS.some(({ program }) => rules.placed.has(program))) return null;
    return read(command, false);
  }
  return {
    masked,
    literal: replaced(command, constructs.map((construct) => ({ ...construct, text: construct.message ? PLACEHOLDER : `"${quoted(construct.body)}"` }))),
    bare: replaced(command, holders),
    messages: messages.map(({ body }) => body),
  };
}

/** `cat > path <<'WORD'` (or `>>`) as a command of its own, its path written
 * plainly. */
const WRITE = /(?:^|&&|\|\||;|\n)[ \t]*(cat[ \t]+>{1,2}[ \t]*(?:[\w./@+,=:-]+|'[\w ./@+,=:-]+'|"[\w ./@+,=:-]+"))[ \t]+<<(-?)(?:'(\w+)'|"(\w+)")[ \t]*\n/g;

/** The command with each `cat > path <<'WORD' ... WORD` as `cat > path`, and
 * the texts written; null when it holds none, or one is in doubt. The quoted
 * delimiter means the shell expands nothing in the text, so the command
 * writes a fixed text to a file, as a file-writing tool does. hard-stops.ts
 * judges the path, and takes it only beside commands that do not run it. */
export function fixedWrites(command: string): { command: string; texts: string[] } | null {
  if (command.length > COMMAND_CHARS || CONTROL.test(command)) return null;
  let out = "";
  const texts: string[] = [];
  for (let at = 0; ;) {
    WRITE.lastIndex = at;
    const found = WRITE.exec(command);
    if (!found) return texts.length ? { command: out + command.slice(at), texts } : null;
    const start = found.index + found[0].indexOf(found[1]);
    const before = command.slice(at, start);
    // Not inside quotes, a comment or another heredoc, which could make the
    // text something else than one.
    if (/\$['"({]|`|<</.test(before) || before.slice(before.lastIndexOf("\n") + 1).includes("#") || shellTokens(before) === null) return null;
    const delimiter = found[3] ?? found[4];
    const lines: string[] = [];
    let line = WRITE.lastIndex;
    for (;;) {
      const newline = command.indexOf("\n", line);
      const end = newline < 0 ? command.length : newline;
      const raw = command.slice(line, end);
      const text = found[2] === "-" ? raw.replace(/^\t+/, "") : raw;
      if (text === delimiter) {
        out += before + found[1];
        at = end;
        break;
      }
      if (newline < 0) return null;
      lines.push(text);
      line = newline + 1;
    }
    texts.push(lines.join("\n"));
  }
}

interface Span {
  start: number;
  end: number;
  text: string;
}

function replaced(command: string, spans: readonly Span[]): string {
  let out = "";
  let at = 0;
  for (const { start, end, text } of spans) {
    out += command.slice(at, start) + text;
    at = end;
  }
  return out + command.slice(at);
}
