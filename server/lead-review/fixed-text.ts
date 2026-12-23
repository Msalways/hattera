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
// one. hard-stops.ts then reads the command as if that text had been written
// there as a quoted literal.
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
// - That the text is an argument, and not one its command runs as code
//   (RUNS_ITS_ARGUMENT, CODE_OPTION).
import { COMMAND_CHARS } from "./prompt.ts";

export interface FixedTextReading {
  /** Each construct as a neutral word: what the outer command itself says. */
  masked: string;
  /** Each construct as its text in quotes: what the program receives. */
  literal: string;
  /** As `masked`, but each argument that is one word, or an option, stands
   * as the shell passes it, unquoted: `git "$(... push ...)"` is a push. */
  bare: string;
}

const PLACEHOLDER = "text";
const OPENING = /\$\([ \t]*cat[ \t]+<<(-?)(?:'(\w+)'|"(\w+)")[ \t]*\n/y;
const CLOSING = /[ \t\n]*\)/y;
/** Control characters some shells drop or use themselves. */
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\0-\x08\x0b-\x1f\x7f]/;

/** Words (a path's last name counts) that define or replace a command, or
 * set a variable by its name, so could change what `cat` runs. `cat` itself
 * is one: `ln -s /bin/sh ~/bin/cat`. */
const CHANGES_CAT = new Set(["cat", "alias", "autoload", "builtin", "coproc", "declare", "emulate", "enable", "export", "fc", "float", "for", "foreach", "function", "getopts",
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
  /^--?(?:[\w-]*-)?(?:eval|expr|expression|exec|execute|command|cmd|program|shell|script|pager|editor|run|call|action|hook|filter|print|pack|extcmd)(?:[-=]|$)/i];
/** Words a command may follow in the same segment. */
const BEFORE_COMMAND = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "time", "command", "builtin", "noglob", "nocorrect", "nohup", "-"]);

interface Construct {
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

/** Reads the words of one command after another, and says when one makes a
 * construct's text more than fixed text given as an argument. */
function wordRules() {
  /** Words of this command so far, redirect targets left out. */
  let earlier: string[] = [];
  let named = false;
  let redirected = false;
  let target = false;
  return {
    /** `;`, `&`, `|` or a newline: another command starts. */
    next() {
      earlier = [];
      named = redirected = target = false;
    },
    redirect() {
      redirected = target = true;
    },
    allows(word: Word): boolean {
      const { value } = word;
      const isTarget = target;
      target = false;
      const assigns = /^\w+\+?=/.test(value);
      const isCommand = !isTarget && !named && !assigns && !BEFORE_COMMAND.has(value) && !(value.startsWith("-") && earlier.length > 0);
      const name = value.split("/").pop()!.toLowerCase();
      if (CHANGES_CAT.has(name) && !(name === "cat" && isCommand)) return false;
      if (SETS_CAT.test(value)) return false;
      if (value.startsWith("-v") && earlier.some((word) => /(?:^|\/)printf$/i.test(word))) return false;
      // A command named by a pattern could be any of the above.
      if (isCommand && word.glob && value !== "[" && value !== "[[") return false;
      if (word.before !== null) {
        // The command itself, a setting before it, or a file it writes.
        if (!named || redirected) return false;
        if (earlier.some((word) => RUNS_ITS_ARGUMENT.test(word.split("/").pop()!))) return false;
        if ([...earlier, word.before].some((word) => CODE_OPTION.some((option) => option.test(word)))) return false;
      }
      if (isCommand) named = true;
      if (!isTarget) earlier.push(value);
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
    if (done.before !== null) holders.push({ start: done.start, end: at, text: /^-\S|^\S*$/.test(done.passed) ? done.passed : PLACEHOLDER });
    return rules.allows(done);
  };
  let quote: "'" | '"' | null = null;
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
      continue;
    }
    // `>&`, `<&`, `&>` and `>|` are redirects, not the end of a command.
    if ((ch === "&" && (/[<>]/.test(command[i - 1] ?? "") || command[i + 1] === ">")) || (ch === "|" && command[i - 1] === ">")) {
      if (!wordEnds()) return null;
      continue;
    }
    if (";&|\n".includes(ch)) {
      if (!wordEnds()) return null;
      rules.next();
      continue;
    }
    if ("*?[".includes(ch)) current().glob = true;
    add(ch);
  }
  at = command.length;
  if (quote || !wordEnds() || !constructs.length) return null;
  // After a body bash 3.2 may read on from, a later `)` would end that read
  // and the command would run out of step. With none, it is refused whole.
  const open = constructs.find(({ body }) => leavesOpen(body));
  if (open && command.includes(")", open.end)) return null;
  return {
    masked: replaced(command, constructs.map((construct) => ({ ...construct, text: PLACEHOLDER }))),
    literal: replaced(command, constructs.map((construct) => ({ ...construct, text: `"${quoted(construct.body)}"` }))),
    bare: replaced(command, holders),
  };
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
