// A shell line read as the commands it runs: for each, the program and its
// words as the shell passes them. hard-stops.ts decides on these what a
// command is, so quotes (`'rm'`), a path (`/bin/rm`), a keyword before it
// (`then rm`), an assignment (`A=b rm`) or a program that runs another
// (`env rm`) change nothing.
//
// The words come from data-folder.ts shellTokens, the one reader of shell
// words here. What this cannot read for certain it says so (`unclear`), and
// that is a stop: a quote that does not close, a program named by a variable
// or a pattern, an option of a wrapper it does not know.
import { PREFIX_WORDS, shellTokens, type ShellToken } from "./data-folder.ts";

type WordToken = Extract<ShellToken, { type: "word" }>;

export interface ShellCommand {
  /** The program's own name, without its folder, in lower case. */
  program: string;
  /** The program as it was named, its folder too. */
  named: string;
  /** Its other words, quotes taken off. */
  args: string[];
  /** The files it reads from and writes to by `<` and `>`. */
  files: string[];
}

export interface ReadCommands {
  commands: ShellCommand[];
  /** Every `NAME=value` set for or before a command. */
  assignments: string[];
  /** Why part of the line could not be read for certain. */
  unclear: string | null;
}

/** Programs that run the command in their own words. `values`: their options
 * that take the next word; `operands`: how many words of their own come
 * before the command. */
const WRAPPERS: ReadonlyMap<string, { flags: RegExp; values?: RegExp; operands?: number }> = new Map([
  ["command", { flags: /^-p$/ }],
  ["builtin", { flags: /^$/ }],
  ["exec", { flags: /^-[cl]+$/, values: /^-a$/ }],
  ["noglob", { flags: /^$/ }],
  ["nocorrect", { flags: /^$/ }],
  ["nohup", { flags: /^$/ }],
  ["setsid", { flags: /^(?:-[cfw]+|--(?:ctty|fork|wait))$/ }],
  ["time", { flags: /^(?:-[pvlah]+|--(?:portability|verbose|append))$/, values: /^(?:-[fo]|--format|--output)$/ }],
  ["nice", { flags: /^(?:-\d+|-n-?\d+|--adjustment=-?\d+)$/, values: /^(?:-n|--adjustment)$/ }],
  ["ionice", { flags: /^(?:-[cn]\d|-t)$/, values: /^-[cn]$/ }],
  ["timeout", { flags: /^(?:-[vfp]+|--(?:foreground|preserve-status|verbose|kill-after=\S+|signal=\S+)|-[ks]\S+)$/, values: /^(?:-[ks]|--kill-after|--signal)$/, operands: 1 }],
  ["env", { flags: /^(?:-|-[i0v]+|--ignore-environment|--null|--(?:unset|chdir)=\S+|-[uC]\S+)$/, values: /^(?:-[uCP]|--unset|--chdir)$/ }],
  ["stdbuf", { flags: /^(?:-[ioe]\S+|--(?:input|output|error)=\S+)$/, values: /^-[ioe]$/ }],
  ["caffeinate", { flags: /^-[disum]+$/, values: /^-[tw]$/ }],
  ["npx", { flags: /^(?:-y|--yes|--no|--no-install|-q|--quiet|--package=\S+)$/, values: /^(?:-p|--package)$/ }],
  ["bunx", { flags: /^(?:--bun|--silent|--verbose)$/ }],
]);
const SAME_AS: Readonly<Record<string, string>> = { gtimeout: "timeout", genv: "env", gnice: "nice", gnohup: "nohup", gstdbuf: "stdbuf", gtime: "time" };

/** Package managers, whose `exec` (or `x`, `dlx`) runs the program after it. */
export const PACKAGE_MANAGERS: ReadonlySet<string> = new Set(["pnpm", "npm", "yarn", "bun"]);
const RUNS_PROGRAM = new Set(["exec", "x", "dlx"]);
/** Their options before a subcommand that take the next word. */
const MANAGER_VALUES = /^(?:-F|-C|-w|--(?:filter|dir|prefix|cwd|workspace))$/;

/** Where a package manager's subcommand stands in its words. */
export function managerSubcommand(args: readonly string[]): number {
  let at = 0;
  while (at < args.length && args[at].startsWith("-")) at += MANAGER_VALUES.test(args[at]) ? 2 : 1;
  return at;
}

interface Split {
  words: WordToken[];
  files: string[];
}

const ASSIGNMENT = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/;

/** A program's name, or null when it is only known as the shell runs it. A
 * folder may be a variable in quotes, `$HOME` or `$PWD`; the name may not. */
function programName(word: WordToken): string | null {
  const { value } = word;
  // zsh closes a group at a `}` joined to a word.
  if (value === "" || /[{}]$/.test(value)) return null;
  if (word.specials.length && value !== "[" && value !== "[[") {
    const home = /^\$(?:\{(?:HOME|PWD)\}|(?:HOME|PWD))(?=\/)/.exec(value)?.[0].length ?? 0;
    const rest = word.specials.filter((index) => index >= home);
    if (rest.length && (word.vars !== "quoted" || word.glob || word.brace || rest.some((index) => index > value.lastIndexOf("/")))) return null;
  }
  return value.split("/").pop()!.toLowerCase() || null;
}

/** The words of each command on the line, and the files it redirects. `joined`: `&>`
 * is one redirect (bash, zsh), not the end of a command (sh). Null when an
 * array's list does not close, or a word follows it. */
function splitCommands(tokens: readonly ShellToken[], joined: boolean): Split[] | null {
  const out: Split[] = [];
  let files: string[] = [];
  let words: WordToken[] = [];
  let depth = 0;
  let target = false;
  /** In the list of an array, `A=(a b)`: values, no command. */
  let list = false;
  const end = () => {
    if (words.length || files.length) out.push({ words, files });
    words = [];
    files = [];
    target = false;
  };
  for (const [index, token] of tokens.entries()) {
    if (list) {
      list = !(token.type === "op" && token.value === ")");
      // `A=(b)c`: joined to the list, or a command after it.
      if (!list && tokens[index + 1]?.type === "word") return null;
      continue;
    }
    if (token.type === "word") {
      if (target) files.push(token.value);
      else words.push(token);
      target = false;
      continue;
    }
    const before = tokens[index - 1];
    const next = tokens[index + 1];
    const redirects = (at: ShellToken | undefined) => at?.type === "op" && (at.value === ">" || at.value === "<");
    if (redirects(token)) {
      // The number of the stream it redirects.
      if (/^\d+$/.test(words[words.length - 1]?.value ?? "")) words.pop();
      target = true;
    } else if ((token.value === "&" || token.value === "|") && redirects(before)) {
      target = true;
    } else if (token.value === "&" && joined && redirects(next)) {
      continue;
    } else if (token.value === "(" && before?.type === "word" && /^\w+\+?=$/.test(before.value)) {
      list = true;
    } else if (token.value === ")" && depth === 0) {
      // Nothing opened it: a `case` pattern, which runs nothing.
      words = [];
      target = false;
    } else {
      depth += token.value === "(" ? 1 : token.value === ")" ? -1 : 0;
      end();
    }
  }
  end();
  return list ? null : out;
}

export function readCommands(line: string): ReadCommands {
  const read: ReadCommands = { commands: [], assignments: [], unclear: null };
  const tokens = shellTokens(line);
  if (!tokens) return { ...read, unclear: "a quote that does not close" };
  for (const joined of [true, false]) {
    const split = splitCommands(tokens, joined);
    if (!split) return { ...read, unclear: "an array's list" };
    for (const { words, files } of split) {
      const from = read.commands.length;
      peel(words, read);
      // A redirect with no program still writes its file.
      if (files.length && read.commands.length === from) read.commands.push({ program: "true", named: "true", args: [], files: [] });
      for (const command of read.commands.slice(from)) command.files = files;
    }
    if (!tokens.some((token, index) => token.type === "op" && token.value === "&" && tokens[index + 1]?.type === "op")) break;
  }
  return read;
}

/** Finds the program in one command's words. */
function peel(words: readonly WordToken[], read: ReadCommands): void {
  let at = 0;
  /** The wrapper last peeled off, for one that ends up alone. */
  let alone: ShellCommand | null = null;
  while (at < words.length) {
    const { value } = words[at];
    if (ASSIGNMENT.test(value)) {
      read.assignments.push(value);
      at += 1;
      continue;
    }
    if ((PREFIX_WORDS.has(value) || value === "esac" || value === "-") && !SAME_AS[value] && !WRAPPERS.has(value)) {
      at += 1;
      continue;
    }
    // `function f { rm x; }`, and zsh's `repeat 2 rm x`.
    if (value === "function" || value === "repeat") {
      at += 2;
      continue;
    }
    // Their words are names and values; what they run comes after `do`, `)`.
    if (value === "for" || value === "select" || value === "case" || value === "foreach") return;
    const program = programName(words[at]);
    if (program === null) {
      read.unclear ??= `which program ${value || "an empty word"} is cannot be told`;
      return;
    }
    const args = words.slice(at + 1);
    const wrapper = WRAPPERS.get(SAME_AS[program] ?? program);
    // `command -v x` only looks x up.
    if (!wrapper || (program === "command" && /^-[vV]+$/.test(args[0]?.value ?? ""))) {
      const runs = PACKAGE_MANAGERS.has(program) ? managerSubcommand(args.map((word) => word.value)) : -1;
      if (runs >= 0 && RUNS_PROGRAM.has(args[runs]?.value ?? "") && runs + 1 < args.length) {
        at += runs + 2;
        while (at < words.length && /^(?:--|-[yqs]|--(?:yes|quiet|silent|parallel|recursive|package=\S+))$/.test(words[at].value)) at += 1;
        if (words[at]?.value.startsWith("-")) {
          read.unclear ??= `${program} exec ${words[at].value} is not known`;
          return;
        }
        continue;
      }
      read.commands.push({ program, named: value, args: args.map((word) => word.value), files: [] });
      if (program === "find" || program === "gfind") peelFind(args, read);
      return;
    }
    alone = { program, named: value, args: args.map((word) => word.value), files: [] };
    at += 1;
    for (; at < words.length; at++) {
      const option = words[at];
      if (option.value === "--") {
        at += 1;
        break;
      }
      if (!option.value.startsWith("-")) break;
      if (wrapper.values?.test(option.value)) at += 1;
      else if (option.specials.length || !wrapper.flags.test(option.value)) {
        read.unclear ??= `${program} ${option.value} is not known`;
        return;
      }
    }
    at += wrapper.operands ?? 0;
    // For env any word with a `=` is a setting.
    if (wrapper === WRAPPERS.get("env")) {
      for (; words[at]?.value.includes("="); at++) read.assignments.push(words[at].value);
    }
  }
  if (alone) read.commands.push(alone);
}

/** `find ... -exec <command> ;` */
function peelFind(args: readonly WordToken[], read: ReadCommands): void {
  for (const [index, { value }] of args.entries()) {
    if (!/^-(?:exec|ok)(?:dir)?$/.test(value)) continue;
    const rest = args.slice(index + 1);
    const end = rest.findIndex((word) => word.value === ";" || word.value === "+");
    peel(end < 0 ? rest : rest.slice(0, end), read);
  }
}
